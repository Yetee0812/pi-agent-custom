import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import type { LazySandboxManager } from "../../sandbox/manager.js";
import type { ToolServerBridgeClient } from "../../sandbox/rpc-client.js";
import { decryptSecret } from "../../store/crypto.js";
import type { ControlPlaneRepository } from "../../store/repositories.js";
import type {
  CachedMcpTool,
  McpServerConfig,
  RemoteMcpServerConfig,
  StdioMcpServerConfig,
} from "../../store/types.js";

/**
 * Remote HTTP JSON-RPC MCP client (runs on Brain side, zero container needed).
 * Supports Vault credential injection into request headers without exposing secrets to LLM or sandbox.
 */
export class RemoteMcpClient {
  private nextId = 1;

  constructor(
    private readonly repo: ControlPlaneRepository,
    private readonly vaultKey: Buffer,
  ) {}

  private async buildHeaders(
    server: RemoteMcpServerConfig,
    vaultIds: string[],
  ): Promise<Record<string, string>> {
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      Accept: "application/json",
      ...(server.headers ?? {}),
    };
    const target = server.vault_credential_target ?? server.url;
    const creds = await this.repo.findVaultCredentialsForSession(vaultIds, target);
    for (const cred of creds) {
      const secret = decryptSecret(cred.encrypted_payload, this.vaultKey);
      headers[cred.header_name] = `${cred.header_prefix}${secret}`;
    }
    return headers;
  }

  private async rpc(
    server: RemoteMcpServerConfig,
    method: string,
    params: Record<string, unknown>,
    vaultIds: string[],
    signal?: AbortSignal,
  ): Promise<unknown> {
    const headers = await this.buildHeaders(server, vaultIds);
    const timeoutSig = AbortSignal.timeout(server.timeout_ms ?? 30_000);
    const combinedSig = signal ? AbortSignal.any([timeoutSig, signal]) : timeoutSig;

    const res = await fetch(server.url, {
      method: "POST",
      headers,
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: this.nextId++,
        method,
        params,
      }),
      signal: combinedSig,
    });
    if (!res.ok) {
      throw new Error(`Remote MCP "${server.name}" HTTP ${res.status}: ${await res.text()}`);
    }
    const payload = (await res.json()) as {
      result?: unknown;
      error?: { code: number; message: string };
    };
    if (payload.error) {
      throw new Error(`Remote MCP "${server.name}" error (${payload.error.code}): ${payload.error.message}`);
    }
    return payload.result;
  }

  async listTools(server: RemoteMcpServerConfig, vaultIds: string[] = []): Promise<CachedMcpTool[]> {
    const res = (await this.rpc(server, "tools/list", {}, vaultIds)) as {
      tools?: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
    };
    return (res?.tools ?? []).map((t) => ({
      name: `mcp__${sanitizeName(server.name)}__${sanitizeName(t.name)}`,
      original_name: t.name,
      server_name: server.name,
      description: t.description ?? `Remote MCP tool ${t.name} from ${server.name}`,
      input_schema: t.inputSchema ?? { type: "object", properties: {} },
    }));
  }

  async callTool(
    server: RemoteMcpServerConfig,
    originalName: string,
    args: Record<string, unknown>,
    vaultIds: string[],
    signal?: AbortSignal,
  ): Promise<{ text: string; isError: boolean }> {
    const res = (await this.rpc(
      server,
      "tools/call",
      { name: originalName, arguments: args },
      vaultIds,
      signal,
    )) as {
      content?: Array<{ type: string; text?: string }>;
      isError?: boolean;
    };
    const text = (res?.content ?? [])
      .map((c) => (c.type === "text" ? (c.text ?? "") : JSON.stringify(c)))
      .join("\n");
    return { text: text || JSON.stringify(res), isError: Boolean(res?.isError) };
  }
}

interface ActiveStdioSession {
  procId: string;
  containerId: string;
  client: ToolServerBridgeClient;
  buffer: string;
  nextId: number;
  pending: Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>;
  offNotification: () => void;
}

/**
 * Container-side stdio MCP client: launches and reuses stdio MCP processes INSIDE the session's
 * Docker container via Tool Server `exec.start` + `exec.write`.
 * First tool invocation triggers `LazySandboxManager.acquire()` — never starts container prematurely.
 */
export class ContainerStdioMcpManager {
  private readonly active = new Map<string, ActiveStdioSession>();

  constructor(private readonly sandboxManager: LazySandboxManager) {}

  private key(sessionId: string, serverName: string): string {
    return `${sessionId}::${serverName}`;
  }

  private async ensureProcess(
    sessionId: string,
    server: StdioMcpServerConfig,
  ): Promise<ActiveStdioSession> {
    const k = this.key(sessionId, server.name);
    const handle = await this.sandboxManager.acquire(sessionId);
    const existing = this.active.get(k);
    if (existing && existing.containerId === handle.containerId) {
      return existing;
    }
    if (existing) {
      existing.offNotification();
      this.active.delete(k);
    }

    const procId = `mcp-${sanitizeName(server.name)}-${Date.now().toString(36)}`;
    const session: ActiveStdioSession = {
      procId,
      containerId: handle.containerId,
      client: handle.client,
      buffer: "",
      nextId: 1,
      pending: new Map(),
      offNotification: () => {},
    };

    session.offNotification = handle.client.onNotification((method, params) => {
      if (params.id !== procId) return;
      if (method === "exec.output" && params.stream === "stdout") {
        const chunk = Buffer.from(String(params.dataBase64 ?? ""), "base64").toString("utf8");
        session.buffer += chunk;
        let nlIdx = session.buffer.indexOf("\n");
        while (nlIdx !== -1) {
          const line = session.buffer.slice(0, nlIdx).trim();
          session.buffer = session.buffer.slice(nlIdx + 1);
          nlIdx = session.buffer.indexOf("\n");
          if (!line) continue;
          try {
            const msg = JSON.parse(line) as {
              id?: number;
              result?: unknown;
              error?: { code: number; message: string };
            };
            if (typeof msg.id === "number") {
              const waiter = session.pending.get(msg.id);
              if (waiter) {
                session.pending.delete(msg.id);
                if (msg.error) {
                  waiter.reject(new Error(`stdio MCP error (${msg.error.code}): ${msg.error.message}`));
                } else {
                  waiter.resolve(msg.result);
                }
              }
            }
          } catch {
            // ignore non-JSON log lines on stdout
          }
        }
      } else if (method === "exec.exit") {
        session.offNotification();
        this.active.delete(k);
        for (const [, waiter] of session.pending) {
          waiter.reject(new Error(`stdio MCP process "${server.name}" exited (code=${params.exitCode})`));
        }
        session.pending.clear();
      }
    });

    const argv = [server.command, ...(server.args ?? [])];
    await handle.client.call("exec.start", {
      id: procId,
      argv,
      cwd: "/workspace",
      env: server.env ?? {},
      background: true,
    });

    this.active.set(k, session);

    // MCP initialize handshake
    await this.sendRpc(
      session,
      "initialize",
      {
        protocolVersion: "2024-11-05",
        capabilities: {},
        clientInfo: { name: "local-agent-harness", version: "0.1.0" },
      },
      server.timeout_ms ?? 20_000,
    );
    await this.sendNotification(session, "notifications/initialized", {});

    return session;
  }

  private async sendNotification(
    session: ActiveStdioSession,
    method: string,
    params: Record<string, unknown>,
  ): Promise<void> {
    const payload = JSON.stringify({ jsonrpc: "2.0", method, params }) + "\n";
    await session.client.call("exec.write", {
      id: session.procId,
      dataBase64: Buffer.from(payload, "utf8").toString("base64"),
    });
  }

  private async sendRpc(
    session: ActiveStdioSession,
    method: string,
    params: Record<string, unknown>,
    timeoutMs: number,
  ): Promise<unknown> {
    const id = session.nextId++;
    const payload = JSON.stringify({ jsonrpc: "2.0", id, method, params }) + "\n";

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        if (session.pending.delete(id)) {
          reject(new Error(`stdio MCP RPC timeout after ${timeoutMs}ms: ${method}`));
        }
      }, timeoutMs);

      session.pending.set(id, {
        resolve: (v) => {
          clearTimeout(timer);
          resolve(v);
        },
        reject: (e) => {
          clearTimeout(timer);
          reject(e);
        },
      });

      session.client
        .call("exec.write", {
          id: session.procId,
          dataBase64: Buffer.from(payload, "utf8").toString("base64"),
        })
        .catch((err) => {
          clearTimeout(timer);
          session.pending.delete(id);
          reject(err);
        });
    });
  }

  async callTool(
    sessionId: string,
    server: StdioMcpServerConfig,
    originalName: string,
    args: Record<string, unknown>,
  ): Promise<{ text: string; isError: boolean }> {
    this.sandboxManager.beginOp(sessionId);
    try {
      const proc = await this.ensureProcess(sessionId, server);
      const res = (await this.sendRpc(
        proc,
        "tools/call",
        { name: originalName, arguments: args },
        server.timeout_ms ?? 30_000,
      )) as {
        content?: Array<{ type: string; text?: string }>;
        isError?: boolean;
      };
      const text = (res?.content ?? [])
        .map((c) => (c.type === "text" ? (c.text ?? "") : JSON.stringify(c)))
        .join("\n");
      return { text: text || JSON.stringify(res), isError: Boolean(res?.isError) };
    } finally {
      this.sandboxManager.endOp(sessionId);
    }
  }

  async stopForSession(sessionId: string): Promise<void> {
    for (const [k, session] of this.active.entries()) {
      if (k.startsWith(`${sessionId}::`)) {
        session.offNotification();
        await session.client.call("exec.kill", { id: session.procId }, 3_000).catch(() => {});
        this.active.delete(k);
      }
    }
  }
}

/**
 * Builds a `pi-durable` Extension exposing all cached MCP tools (remote + stdio)
 * for an Agent version without starting any session sandbox container.
 */
export function buildMcpToolsExtension(
  extensionName: string,
  servers: McpServerConfig[],
  toolsCache: Record<string, CachedMcpTool[]>,
  remoteClient: RemoteMcpClient,
  stdioManager: ContainerStdioMcpManager,
  resolveSessionInfo: (conversationId: string) => Promise<{
    sessionId: string;
    vaultIds: string[];
  } | undefined>,
): Extension {
  const serverByName = new Map(servers.map((s) => [s.name, s]));
  const tools = [];

  for (const [serverName, cachedTools] of Object.entries(toolsCache)) {
    const server = serverByName.get(serverName);
    if (!server) continue;

    for (const ct of cachedTools) {
      const schema =
        ct.input_schema && typeof ct.input_schema === "object"
          ? { type: "object", ...ct.input_schema }
          : { type: "object", properties: {} };

      tools.push(
        defineTool({
          name: ct.name,
          description: ct.description,
          parameters: schema,
          async execute(args, api, context) {
            const info = await resolveSessionInfo(String(api.conversationId));
            if (!info) throw new Error(`Session not found for conversation ${api.conversationId}`);
            const argObj = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;

            if (server.type === "remote") {
              const out = await remoteClient.callTool(
                server,
                ct.original_name,
                argObj,
                info.vaultIds,
                context.abortSignal,
              );
              return { output: [{ type: "text", text: out.text }], isError: out.isError };
            }

            // stdio MCP runs inside the container (triggers lazy sandbox startup on first call)
            const out = await stdioManager.callTool(info.sessionId, server, ct.original_name, argObj);
            return { output: [{ type: "text", text: out.text }], isError: out.isError };
          },
        }),
      );
    }
  }

  return defineExtension({
    name: extensionName,
    tools,
  });
}

function sanitizeName(value: string): string {
  return value.replace(/[^a-zA-Z0-9_-]/g, "_");
}
