import { getApiBase, getApiKey } from "./client";

export interface SSEFrame {
  id?: string;
  event: string;
  data: Record<string, unknown>;
}

export interface SSEConnectionOptions {
  sessionId: string;
  getAfterSeq: () => number;
  onFrame: (frame: SSEFrame) => void;
  onStatusChange: (status: "connecting" | "connected" | "reconnecting" | "disconnected") => void;
  onUnauthorized?: () => void;
}

/**
 * Custom fetch-based SSE client supporting `Authorization: Bearer` headers,
 * `Last-Event-ID` / `after_seq` zero-loss reconnection, and exponential backoff.
 */
export function connectSessionSSE(opts: SSEConnectionOptions): () => void {
  let disposed = false;
  let controller: AbortController | null = null;
  let retryAttempt = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;

  const scheduleReconnect = () => {
    if (disposed) return;
    opts.onStatusChange("reconnecting");
    const delay = Math.min(1000 * Math.pow(1.6, retryAttempt), 10_000);
    retryAttempt++;
    retryTimer = setTimeout(() => {
      void start();
    }, delay);
  };

  const start = async () => {
    if (disposed) return;
    controller = new AbortController();
    opts.onStatusChange(retryAttempt === 0 ? "connecting" : "reconnecting");

    const base = getApiBase();
    const apiKey = getApiKey();
    const afterSeq = opts.getAfterSeq();
    const url = `${base}/v1/sessions/${encodeURIComponent(opts.sessionId)}/events/stream?after_seq=${afterSeq}`;

    try {
      const headers: Record<string, string> = {
        Accept: "text/event-stream",
      };
      if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
      if (afterSeq > 0) headers["Last-Event-ID"] = String(afterSeq);

      const res = await fetch(url, {
        method: "GET",
        headers,
        signal: controller.signal,
      });

      if (res.status === 401) {
        opts.onStatusChange("disconnected");
        opts.onUnauthorized?.();
        return;
      }
      if (!res.ok || !res.body) {
        throw new Error(`SSE HTTP ${res.status}`);
      }

      retryAttempt = 0;
      opts.onStatusChange("connected");

      const reader = res.body.getReader();
      const decoder = new TextDecoder("utf-8");
      let buffer = "";

      while (!disposed) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });

        // Normalize CRLF and split SSE event blocks on blank line
        const normalized = buffer.replace(/\r\n/g, "\n");
        const blocks = normalized.split("\n\n");
        buffer = blocks.pop() ?? "";

        for (const block of blocks) {
          const lines = block.split("\n");
          let id: string | undefined;
          let eventName = "message";
          const dataLines: string[] = [];

          for (const line of lines) {
            if (!line || line.startsWith(":")) continue;
            if (line.startsWith("id:")) {
              id = line.slice(3).trim();
            } else if (line.startsWith("event:")) {
              eventName = line.slice(6).trim();
            } else if (line.startsWith("data:")) {
              dataLines.push(line.slice(5).trimStart());
            }
          }

          if (dataLines.length === 0) continue;
          try {
            const parsed = JSON.parse(dataLines.join("\n")) as Record<string, unknown>;
            opts.onFrame({ id, event: eventName, data: parsed });
          } catch {
            // ignore malformed JSON chunk
          }
        }
      }

      if (!disposed) {
        scheduleReconnect();
      }
    } catch (err) {
      if (disposed || (err instanceof DOMException && err.name === "AbortError")) return;
      scheduleReconnect();
    }
  };

  void start();

  return () => {
    disposed = true;
    if (retryTimer) clearTimeout(retryTimer);
    controller?.abort();
    opts.onStatusChange("disconnected");
  };
}
