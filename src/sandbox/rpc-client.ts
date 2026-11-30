import type { ChildProcess } from "node:child_process";
import readline from "node:readline";
import type { DockerClient } from "./docker.js";

export interface ToolServerError {
  code: number;
  message: string;
  data?: unknown;
}

export class ToolServerRpcError extends Error {
  constructor(
    public readonly code: number,
    message: string,
    public readonly data?: unknown,
  ) {
    super(message);
    this.name = "ToolServerRpcError";
  }
}

type NotificationHandler = (method: string, params: Record<string, unknown>) => void;

/**
 * Multiplexed JSON-RPC 2.0 client over `docker exec -i <container> /usr/local/bin/tool-server bridge`.
 * Works identically on macOS and Linux, even under `networking: none`.
 */
export class ToolServerBridgeClient {
  private proc: ChildProcess | null = null;
  private nextId = 1;
  private readonly pending = new Map<
    number,
    { resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private readonly listeners = new Set<NotificationHandler>();
  private closed = false;
  private connecting: Promise<void> | null = null;

  constructor(
    private readonly docker: DockerClient,
    public readonly containerId: string,
    private readonly toolServerPath = "/usr/local/bin/tool-server",
  ) {}

  async connect(): Promise<void> {
    if (this.proc && !this.closed && this.proc.exitCode === null) return;
    if (this.connecting) return this.connecting;

    this.connecting = (async () => {
      this.closed = false;
      const proc = this.docker.spawnExecBridge(this.containerId, [this.toolServerPath, "bridge"]);
      this.proc = proc;

      const rl = readline.createInterface({ input: proc.stdout! });
      rl.on("line", (line) => {
        if (!line.trim()) return;
        let msg: Record<string, unknown>;
        try {
          msg = JSON.parse(line) as Record<string, unknown>;
        } catch {
          return;
        }
        if ("id" in msg && msg.id !== undefined && msg.id !== null) {
          const id = Number(msg.id);
          const waiter = this.pending.get(id);
          if (!waiter) return;
          this.pending.delete(id);
          if (msg.error && typeof msg.error === "object") {
            const err = msg.error as ToolServerError;
            waiter.reject(new ToolServerRpcError(err.code, err.message, err.data));
          } else {
            waiter.resolve(msg.result);
          }
        } else if (typeof msg.method === "string") {
          const params = (msg.params ?? {}) as Record<string, unknown>;
          for (const listener of this.listeners) {
            try {
              listener(msg.method, params);
            } catch {
              // ignore listener errors
            }
          }
        }
      });

      const handleDisconnect = (reason: string) => {
        if (this.proc === proc) {
          this.proc = null;
        }
        for (const [, waiter] of this.pending) {
          waiter.reject(new Error(`tool-server bridge disconnected: ${reason}`));
        }
        this.pending.clear();
      };

      proc.on("error", (err) => handleDisconnect(err.message));
      proc.on("close", (code, sig) => handleDisconnect(`code=${code} signal=${sig}`));

      // Health probe to confirm daemon socket is reachable
      await this.call("health", {}, 10_000);
    })().finally(() => {
      this.connecting = null;
    });

    return this.connecting;
  }

  onNotification(handler: NotificationHandler): () => void {
    this.listeners.add(handler);
    return () => this.listeners.delete(handler);
  }

  async call<T = Record<string, unknown>>(
    method: string,
    params: Record<string, unknown> = {},
    timeoutMs = 30_000,
  ): Promise<T> {
    if (!this.proc || this.proc.exitCode !== null) {
      await this.connect();
    }
    const proc = this.proc;
    if (!proc || !proc.stdin || proc.stdin.destroyed) {
      throw new Error("tool-server bridge stdin is not writable");
    }

    const id = this.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

    return new Promise<T>((resolve, reject) => {
      const timer =
        timeoutMs > 0
          ? setTimeout(() => {
              if (this.pending.delete(id)) {
                reject(new Error(`tool-server RPC timeout after ${timeoutMs}ms: ${method}`));
              }
            }, timeoutMs)
          : undefined;

      this.pending.set(id, {
        resolve: (val) => {
          if (timer) clearTimeout(timer);
          resolve(val as T);
        },
        reject: (err) => {
          if (timer) clearTimeout(timer);
          reject(err);
        },
      });

      proc.stdin!.write(payload, (err) => {
        if (err) {
          if (timer) clearTimeout(timer);
          this.pending.delete(id);
          reject(err);
        }
      });
    });
  }

  close(): void {
    this.closed = true;
    if (this.proc) {
      try {
        this.proc.kill("SIGTERM");
      } catch {
        // ignore
      }
      this.proc = null;
    }
    for (const [, waiter] of this.pending) {
      waiter.reject(new Error("tool-server bridge closed"));
    }
    this.pending.clear();
  }
}
