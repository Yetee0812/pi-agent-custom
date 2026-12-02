import fs from "node:fs";
import path from "node:path";
import readline from "node:readline";
import { resolveDefaultRepoPath } from "../config/loader.js";

/**
 * Minimal developer CLI for verifying the Headless Agent Runtime API & SSE stream.
 * Usage:
 *   npm run cli -- --prompt "Hello"
 *   npm run cli -- --interactive
 */
async function main() {
  const args = process.argv.slice(2);
  const getArg = (flag: string): string | undefined => {
    const idx = args.indexOf(flag);
    return idx >= 0 ? args[idx + 1] : undefined;
  };

  const baseUrl = getArg("--url") ?? process.env.HARNESS_URL ?? "http://127.0.0.1:8787";
  let apiKey = getArg("--api-key") ?? process.env.HARNESS_API_KEY;
  if (!apiKey) {
    const cfgPath = path.resolve(
      process.env.HARNESS_DATA_DIR ?? resolveDefaultRepoPath("data"),
      "config.json",
    );
    if (fs.existsSync(cfgPath)) {
      const cfg = JSON.parse(fs.readFileSync(cfgPath, "utf8")) as { server?: { api_key?: string } };
      apiKey = cfg.server?.api_key;
    }
  }
  if (!apiKey) {
    console.error("Missing API key. Start server first or pass --api-key / HARNESS_API_KEY.");
    process.exit(1);
  }

  const headers = {
    Authorization: `Bearer ${apiKey}`,
    "Content-Type": "application/json",
  };

  const api = async <T>(method: string, route: string, body?: unknown): Promise<T> => {
    const res = await fetch(`${baseUrl}${route}`, {
      method,
      headers,
      body: body === undefined ? undefined : JSON.stringify(body),
    });
    const text = await res.text();
    if (!res.ok) throw new Error(`${method} ${route} -> ${res.status}: ${text}`);
    return JSON.parse(text) as T;
  };

  const env = await api<{ id: string }>("POST", "/v1/environments", {
    name: "cli-default-env",
    base_image: getArg("--image") ?? "alpine:3.20",
    networking: { mode: "none" },
  });

  const agent = await api<{ id: string }>("POST", "/v1/agents", {
    name: "cli-default-agent",
    model_tier: (getArg("--tier") as "lite" | "pro" | "max") ?? "pro",
    system_prompt: "You are a concise, helpful assistant.",
  });

  const session = await api<{ id: string }>("POST", "/v1/sessions", {
    agent_id: agent.id,
    environment_id: env.id,
  });

  console.log(`Created session: ${session.id}`);

  // Start SSE stream listener
  const abortController = new AbortController();
  const streamPromise = (async () => {
    const res = await fetch(`${baseUrl}/v1/sessions/${session.id}/events/stream?after_seq=0`, {
      headers: { Authorization: `Bearer ${apiKey}` },
      signal: abortController.signal,
    });
    if (!res.ok || !res.body) throw new Error(`SSE failed: ${res.status}`);
    const reader = res.body.getReader();
    const decoder = new TextDecoder();
    let buffer = "";
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      buffer += decoder.decode(value, { stream: true });
      const blocks = buffer.split("\n\n");
      buffer = blocks.pop() ?? "";
      for (const block of blocks) {
        const eventLine = block.split("\n").find((l) => l.startsWith("event:"));
        const dataLine = block.split("\n").find((l) => l.startsWith("data:"));
        if (!eventLine || !dataLine) continue;
        const eventType = eventLine.slice(6).trim();
        const data = JSON.parse(dataLine.slice(5).trim()) as { payload?: Record<string, unknown> };
        if (eventType === "agent.message_delta") {
          process.stdout.write(String(data.payload?.delta ?? ""));
        } else if (eventType === "agent.message") {
          process.stdout.write("\n");
        } else if (eventType === "agent.tool_use") {
          console.log(`\n[tool_use] ${data.payload?.name}(${JSON.stringify(data.payload?.input)})`);
        } else if (eventType === "agent.tool_result") {
          console.log(`[tool_result] ${data.payload?.name}: ${String(data.payload?.content ?? "").slice(0, 200)}`);
        } else if (eventType === "sandbox.status_changed") {
          console.log(`[sandbox] -> ${data.payload?.sandbox_status}`);
        } else if (eventType === "session.status_idle") {
          console.log(`[idle] stop_reason=${data.payload?.stop_reason}`);
        } else if (eventType === "session.error") {
          console.error(`[error] ${data.payload?.code}: ${data.payload?.message}`);
        }
      }
    }
  })().catch((err) => {
    if (!abortController.signal.aborted) console.error("SSE error:", err);
  });

  const singlePrompt = getArg("--prompt");
  if (singlePrompt) {
    await api("POST", `/v1/sessions/${session.id}/events`, {
      type: "user.message",
      content: singlePrompt,
    });
    // Wait until idle
    while (true) {
      await new Promise((r) => setTimeout(r, 400));
      const s = await api<{ status: string }>("GET", `/v1/sessions/${session.id}`);
      if (s.status === "idle") break;
    }
    abortController.abort();
    await streamPromise;
    return;
  }

  // Interactive REPL
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  console.log("Type messages (or /interrupt, /quit):");
  for await (const line of rl) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    if (trimmed === "/quit") break;
    if (trimmed === "/interrupt") {
      await api("POST", `/v1/sessions/${session.id}/events`, { type: "user.interrupt" });
      continue;
    }
    await api("POST", `/v1/sessions/${session.id}/events`, {
      type: "user.message",
      content: trimmed,
    });
  }
  abortController.abort();
  await streamPromise;
}

main().catch((err) => {
  console.error(err);
  process.exit(1);
});
