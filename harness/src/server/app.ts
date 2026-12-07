import crypto from "node:crypto";
import fs from "node:fs";
import { Hono } from "hono";
import { cors } from "hono/cors";
import { streamSSE } from "hono/streaming";
import { z } from "zod";
import { DomainError, type HarnessRuntimeService } from "../runtime/service.js";
import { listWorkspaceTree, readWorkspaceFile, WorkspacePathError } from "../runtime/workspace.js";
import type {
  MemoryAutoLogStatus,
  MemoryDomain,
  MemoryEntityType,
  MemoryProposalStatus,
  MemoryReminderStatus,
  SessionStatus,
} from "../store/types.js";

function timingSafeEqualStr(a: string, b: string): boolean {
  const ab = Buffer.from(a);
  const bb = Buffer.from(b);
  if (ab.length !== bb.length) return false;
  return crypto.timingSafeEqual(ab, bb);
}

/**
 * Builds an RFC 5987 compliant Content-Disposition header whose value is strictly ASCII
 * (preventing Node.js Fetch ByteString TypeError on Chinese/UTF-8 filenames) while preserving
 * the exact UTF-8 filename for browsers via `filename*=UTF-8''...`.
 */
function buildContentDisposition(filename: string): string {
  const asciiFallback =
    filename
      .replace(/[\r\n]/g, "")
      .replace(/[^\x20-\x7E]/g, "_")
      .replace(/["\\]/g, "_")
      .trim() || "download";
  const encoded = encodeURIComponent(filename.replace(/[\r\n]/g, ""));
  return `attachment; filename="${asciiFallback}"; filename*=UTF-8''${encoded}`;
}

const EnvironmentCreateSchema = z.object({
  name: z.string().min(1),
  base_image: z.string().min(1).optional(),
  packages: z
    .object({
      apt: z.array(z.string()).optional(),
      pip: z.array(z.string()).optional(),
      npm: z.array(z.string()).optional(),
      go: z.array(z.string()).optional(),
      cargo: z.array(z.string()).optional(),
      gem: z.array(z.string()).optional(),
    })
    .optional(),
  init_script: z.string().nullable().optional(),
  exclude_init_script: z.boolean().optional(),
  environment: z.record(z.string()).optional(),
  networking: z
    .object({
      mode: z.enum(["none", "unrestricted", "limited"]),
      allowed_hosts: z.array(z.string()).optional(),
    })
    .optional(),
  spec: z
    .object({
      cpus: z.number().positive().optional(),
      memory_mb: z.number().int().positive().optional(),
      pids_limit: z.number().int().positive().optional(),
      disk_quota_mb: z.number().int().positive().optional(),
    })
    .optional(),
});

const EnvironmentVersionSchema = EnvironmentCreateSchema.omit({ name: true });

const BuiltinToolMountSchema = z.union([
  z.string(),
  z.object({
    name: z.string().min(1),
    provider: z.string().optional(),
    max_results: z.number().int().positive().optional(),
    allowed_domains: z.array(z.string()).optional(),
    blocked_domains: z.array(z.string()).optional(),
  }),
]);

const CustomToolSchema = z.object({
  name: z.string().min(1),
  description: z.string(),
  input_schema: z.record(z.unknown()),
  timeout_ms: z.number().int().positive().optional(),
});

const PermissionPolicySchema = z.object({
  require_confirmation_tools: z.array(z.string()).optional(),
  rules: z
    .array(
      z.object({
        tool: z.string(),
        command_pattern: z.string().optional(),
        action: z.enum(["allow", "ask", "deny"]),
        timeout_ms: z.number().int().positive().optional(),
      }),
    )
    .optional(),
  default_timeout_ms: z.number().int().positive().optional(),
});

const McpServerSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("remote"),
    name: z.string().min(1),
    url: z.string().url(),
    headers: z.record(z.string()).optional(),
    vault_credential_target: z.string().optional(),
    timeout_ms: z.number().int().positive().optional(),
  }),
  z.object({
    type: z.literal("stdio"),
    name: z.string().min(1),
    command: z.string().min(1),
    args: z.array(z.string()).optional(),
    env: z.record(z.string()).optional(),
    timeout_ms: z.number().int().positive().optional(),
  }),
]);

const AgentCreateSchema = z.object({
  name: z.string().min(1),
  model_tier: z.enum(["lite", "pro", "max"]).nullable().optional(),
  model_ref: z.string().nullable().optional(),
  system_prompt: z.string().optional(),
  builtin_tools: z.array(BuiltinToolMountSchema).optional(),
  custom_tools: z.array(CustomToolSchema).optional(),
  permission_policy: PermissionPolicySchema.optional(),
  mcp_servers: z.array(McpServerSchema).optional(),
  mcp_tools_cache: z.record(z.array(z.any())).optional(),
  skills: z
    .array(
      z.object({
        name: z.string().min(1),
        description: z.string(),
        instructions: z.string(),
        script_path: z.string().optional(),
      }),
    )
    .optional(),
  multiagent: z
    .object({
      enabled: z.boolean(),
      subagents: z.array(
        z.object({
          name: z.string().min(1),
          description: z.string(),
          model_tier: z.enum(["lite", "pro", "max"]).optional(),
          model_ref: z.string().optional(),
          system_prompt: z.string().optional(),
          allowed_tools: z.array(z.string()).optional(),
        }),
      ),
    })
    .nullable()
    .optional(),
  compaction: z
    .object({
      enabled: z.boolean().optional(),
      soft_limit_tokens: z.number().int().positive().optional(),
      window_ratio_cap: z.number().min(0.1).max(0.98).optional(),
      keep_recent_tokens: z.number().int().nonnegative().optional(),
    })
    .nullable()
    .optional(),
  max_turns: z.number().int().positive().nullable().optional(),
});

const AgentVersionSchema = AgentCreateSchema.omit({ name: true });

const SessionCreateSchema = z.object({
  agent_id: z.string().min(1),
  agent_version: z.number().int().positive().optional(),
  environment_id: z.string().min(1),
  environment_version: z.number().int().positive().optional(),
  overrides: z
    .object({
      model_tier: z.enum(["lite", "pro", "max"]).optional(),
      model_ref: z.string().optional(),
      system_prompt: z.string().optional(),
      builtin_tools: z.array(BuiltinToolMountSchema).optional(),
      custom_tools: z.array(CustomToolSchema).optional(),
      permission_policy: PermissionPolicySchema.optional(),
      compaction: z
        .object({
          enabled: z.boolean().optional(),
          soft_limit_tokens: z.number().int().positive().optional(),
          window_ratio_cap: z.number().min(0.1).max(0.98).optional(),
          keep_recent_tokens: z.number().int().nonnegative().optional(),
        })
        .optional(),
      max_turns: z.number().int().positive().optional(),
    })
    .optional(),
  resources: z
    .array(
      z.object({
        file_id: z.string().min(1),
        target_name: z.string().optional(),
      }),
    )
    .optional(),
  vault_ids: z.array(z.string()).optional(),
});

const CompactSessionSchema = z.object({
  instructions: z.string().max(4000).optional(),
  request_id: z.string().min(1).max(200).optional(),
});

const MemoryEntityCreateSchema = z.object({
  entity_type: z.enum(["person", "pet", "asset", "device", "place", "org"]).default("person"),
  canonical_name: z.string().min(1),
  display_label: z.string().min(1).optional(),
  domain: z.string().min(1).optional(),
  core_summary: z.string().optional(),
  meta: z.record(z.unknown()).optional(),
  aliases: z.array(z.string()).optional(),
});

const MemoryEntityUpdateSchema = z.object({
  canonical_name: z.string().min(1).optional(),
  display_label: z.string().min(1).optional(),
  domain: z.string().min(1).optional(),
  core_summary: z.string().optional(),
  meta: z.record(z.unknown()).optional(),
  archived: z.boolean().optional(),
  aliases: z.array(z.string()).optional(),
});

const MemoryRelationCreateSchema = z.object({
  from_entity_id: z.string().min(1),
  relation_type: z.string().min(1),
  to_entity_id: z.string().min(1),
  valid_from: z.string().nullable().optional(),
  valid_until: z.string().nullable().optional(),
  meta: z.record(z.unknown()).optional(),
});

const MemoryMetricCreateSchema = z.object({
  entity_id: z.string().min(1),
  domain: z.string().default("health"),
  metric_key: z.string().min(1),
  metric_label: z.string().min(1).optional(),
  value_num: z.number(),
  unit: z.string().optional(),
  ref_low: z.number().nullable().optional(),
  ref_high: z.number().nullable().optional(),
  abnormal_flag: z.enum(["high", "low", "critical"]).nullable().optional(),
  measured_at: z.string().min(1),
  episode_id: z.string().nullable().optional(),
  file_id: z.string().nullable().optional(),
  notes: z.string().nullable().optional(),
});

const MemoryReminderCreateSchema = z.object({
  entity_id: z.string().nullable().optional(),
  domain: z.string().default("schedule"),
  title: z.string().min(1),
  notes: z.string().optional(),
  due_at: z.string().min(1),
  recurrence_rule: z.string().nullable().optional(),
  advance_notice_days: z.number().int().nonnegative().optional(),
});

const MemoryReminderUpdateSchema = z.object({
  title: z.string().min(1).optional(),
  notes: z.string().optional(),
  due_at: z.string().min(1).optional(),
  recurrence_rule: z.string().nullable().optional(),
  advance_notice_days: z.number().int().nonnegative().optional(),
  status: z.enum(["active", "done", "snoozed", "cancelled"]).optional(),
});

const MemoryProposalResolveSchema = z.object({
  decision: z.enum(["approve", "edit_approve", "reject", "clarify"]),
  edited_payload: z.record(z.unknown()).optional(),
  edited_title: z.string().min(1).optional(),
  edited_summary: z.string().min(1).optional(),
  target_entity_id: z.string().nullable().optional(),
  resolution_note: z.string().optional(),
});

const MemoryProposalBatchResolveSchema = z.object({
  proposal_ids: z.array(z.string().min(1)).optional(),
  batch_id: z.string().min(1).optional(),
  decision: z.enum(["approve", "reject"]),
  resolution_note: z.string().optional(),
});

export function createHttpApp(service: HarnessRuntimeService): Hono {
  const app = new Hono();

  // Allow local frontend dev origins (decoupled SPA)
  app.use(
    "*",
    cors({
      origin: (origin) => {
        if (!origin) return "";
        if (
          origin.startsWith("http://127.0.0.1:") ||
          origin.startsWith("http://localhost:")
        ) {
          return origin;
        }
        return "";
      },
      allowMethods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowHeaders: ["Authorization", "Content-Type", "Last-Event-ID"],
    }),
  );

  // Global error handler returning uniform error payload
  app.onError((err, c) => {
    if (err instanceof DomainError) {
      return c.json({ error: { code: err.code, message: err.message } }, err.status as never);
    }
    if (err instanceof WorkspacePathError) {
      const status =
        err.code === "NOT_FOUND" ? 404 : err.code === "FORBIDDEN_PATH" ? 403 : 400;
      return c.json({ error: { code: err.code, message: err.message } }, status as never);
    }
    if (err instanceof z.ZodError) {
      return c.json(
        {
          error: {
            code: "VALIDATION_ERROR",
            message: err.issues.map((i) => `${i.path.join(".")}: ${i.message}`).join("; "),
          },
        },
        400,
      );
    }
    const msg = err instanceof Error ? err.message : String(err);
    return c.json({ error: { code: "INTERNAL_ERROR", message: msg } }, 500);
  });

  // Unauthenticated liveness probe
  app.get("/health", (c) => c.json({ status: "ok" }));

  // Bearer API Key authentication middleware for all /v1/* endpoints
  app.use("/v1/*", async (c, next) => {
    const authHeader = c.req.header("authorization") ?? "";
    const token = authHeader.startsWith("Bearer ") ? authHeader.slice(7).trim() : "";
    if (!token || !timingSafeEqualStr(token, service.loadedConfig.apiKey)) {
      return c.json(
        { error: { code: "UNAUTHORIZED", message: "Invalid or missing Bearer API key" } },
        401,
      );
    }
    await next();
  });

  // ==================== Environments ====================

  app.post("/v1/environments", async (c) => {
    const body = EnvironmentCreateSchema.parse(await c.req.json());
    const env = await service.createEnvironment(body);
    return c.json(env, 201);
  });

  app.get("/v1/environments", async (c) => {
    const cursor = c.req.query("cursor");
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
    const includeArchived = c.req.query("include_archived") === "true";
    const page = await service.repo.listEnvironments({ cursor, limit, includeArchived });
    return c.json(page);
  });

  app.get("/v1/environments/:id", async (c) => {
    const env = await service.repo.getEnvironment(c.req.param("id"));
    if (!env) {
      return c.json({ error: { code: "ENVIRONMENT_NOT_FOUND", message: "Environment not found" } }, 404);
    }
    return c.json(env);
  });

  app.post("/v1/environments/:id/versions", async (c) => {
    const body = EnvironmentVersionSchema.parse(await c.req.json());
    const ver = await service.createEnvironmentVersion(c.req.param("id"), body);
    return c.json(ver, 201);
  });

  app.post("/v1/environments/:id/build", async (c) => {
    let body: { version?: number; secrets?: Record<string, string> } = {};
    try {
      body = (await c.req.json()) as typeof body;
    } catch {
      // empty body allowed
    }
    const build = await service.buildEnvironment(c.req.param("id"), body.version, body.secrets);
    return c.json(build, 202);
  });

  app.get("/v1/environments/:id/builds/:build_id/logs", async (c) => {
    const build = await service.repo.getBuild(c.req.param("build_id"));
    if (!build || build.environment_id !== c.req.param("id")) {
      return c.json({ error: { code: "BUILD_NOT_FOUND", message: "Build not found" } }, 404);
    }
    return c.json({
      build_id: build.id,
      environment_id: build.environment_id,
      environment_version: build.environment_version,
      status: build.status,
      logs: build.logs,
      error: build.error,
      started_at: build.started_at,
      finished_at: build.finished_at,
    });
  });

  app.post("/v1/environments/:id/archive", async (c) => {
    const ok = await service.repo.archiveEnvironment(c.req.param("id"));
    if (!ok) {
      return c.json({ error: { code: "ENVIRONMENT_NOT_FOUND", message: "Environment not found" } }, 404);
    }
    return c.json({ id: c.req.param("id"), archived: true });
  });

  app.post("/v1/environments/:id/unarchive", async (c) => {
    const ok = await service.repo.unarchiveEnvironment(c.req.param("id"));
    if (!ok) {
      return c.json({ error: { code: "ENVIRONMENT_NOT_FOUND", message: "Environment not found" } }, 404);
    }
    return c.json({ id: c.req.param("id"), archived: false });
  });

  app.delete("/v1/environments/:id", async (c) => {
    await service.deleteEnvironment(c.req.param("id"));
    return c.json({ id: c.req.param("id"), deleted: true });
  });

  // ==================== Agents ====================

  app.post("/v1/agents", async (c) => {
    const body = AgentCreateSchema.parse(await c.req.json());
    const agent = await service.createAgent(body);
    return c.json(agent, 201);
  });

  app.get("/v1/agents", async (c) => {
    const cursor = c.req.query("cursor");
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
    const includeArchived = c.req.query("include_archived") === "true";
    const page = await service.repo.listAgents({ cursor, limit, includeArchived });
    return c.json(page);
  });

  app.get("/v1/agents/:id", async (c) => {
    const agent = await service.repo.getAgent(c.req.param("id"));
    if (!agent) {
      return c.json({ error: { code: "AGENT_NOT_FOUND", message: "Agent not found" } }, 404);
    }
    return c.json(agent);
  });

  app.post("/v1/agents/:id/versions", async (c) => {
    const body = AgentVersionSchema.parse(await c.req.json());
    const ver = await service.createAgentVersion(c.req.param("id"), body);
    return c.json(ver, 201);
  });

  app.post("/v1/agents/:id/archive", async (c) => {
    const ok = await service.repo.archiveAgent(c.req.param("id"));
    if (!ok) {
      return c.json({ error: { code: "AGENT_NOT_FOUND", message: "Agent not found" } }, 404);
    }
    return c.json({ id: c.req.param("id"), archived: true });
  });

  app.post("/v1/agents/:id/unarchive", async (c) => {
    const ok = await service.repo.unarchiveAgent(c.req.param("id"));
    if (!ok) {
      return c.json({ error: { code: "AGENT_NOT_FOUND", message: "Agent not found" } }, 404);
    }
    return c.json({ id: c.req.param("id"), archived: false });
  });

  app.delete("/v1/agents/:id", async (c) => {
    await service.deleteAgent(c.req.param("id"));
    return c.json({ id: c.req.param("id"), deleted: true });
  });

  // ==================== Tool Providers ====================

  app.get("/v1/tools/providers", (c) => {
    return c.json(service.listToolProviders());
  });

  // ==================== Files ====================

  app.post("/v1/files", async (c) => {
    const contentType = c.req.header("content-type") ?? "";
    if (contentType.includes("multipart/form-data")) {
      const form = await c.req.formData();
      const file = form.get("file");
      if (!file || !(file instanceof File)) {
        return c.json({ error: { code: "INVALID_FILE", message: "Missing multipart field 'file'" } }, 400);
      }
      const buf = Buffer.from(await file.arrayBuffer());
      const rec = await service.uploadFile({
        filename: file.name,
        content: buf,
        mime_type: file.type || "application/octet-stream",
      });
      return c.json(rec, 201);
    }

    const body = z
      .object({
        filename: z.string().min(1),
        content_base64: z.string(),
        mime_type: z.string().optional(),
      })
      .parse(await c.req.json());
    const rec = await service.uploadFile({
      filename: body.filename,
      content: Buffer.from(body.content_base64, "base64"),
      mime_type: body.mime_type,
    });
    return c.json(rec, 201);
  });

  app.get("/v1/files/:id", async (c) => {
    const rec = await service.repo.getFile(c.req.param("id"));
    if (!rec) {
      return c.json({ error: { code: "FILE_NOT_FOUND", message: "File not found" } }, 404);
    }
    if (c.req.query("download") === "true") {
      if (!fs.existsSync(rec.storage_path)) {
        return c.json({ error: { code: "FILE_MISSING_ON_DISK", message: "File missing on disk" } }, 404);
      }
      const data = fs.readFileSync(rec.storage_path);
      return new Response(data, {
        status: 200,
        headers: {
          "Content-Type": rec.mime_type,
          "Content-Disposition": buildContentDisposition(rec.filename),
        },
      });
    }
    return c.json(rec);
  });

  app.delete("/v1/files/:id", async (c) => {
    await service.deleteFile(c.req.param("id"));
    return c.json({ id: c.req.param("id"), deleted: true });
  });

  // ==================== Vaults (Phase 3) ====================

  app.post("/v1/vaults", async (c) => {
    const body = z.object({ name: z.string().min(1) }).parse(await c.req.json());
    const vault = await service.createVault(body.name);
    return c.json(vault, 201);
  });

  app.post("/v1/vaults/:id/credentials", async (c) => {
    const body = z
      .object({
        scope: z.string().min(1),
        target: z.string().min(1),
        secret: z.string().min(1),
        header_name: z.string().optional(),
        header_prefix: z.string().optional(),
      })
      .parse(await c.req.json());
    const cred = await service.addVaultCredential(c.req.param("id"), body);
    return c.json(cred, 201);
  });

  // ==================== Sessions ====================

  app.post("/v1/sessions", async (c) => {
    const body = SessionCreateSchema.parse(await c.req.json());
    const session = await service.createSession(body);
    return c.json(session, 201);
  });

  app.get("/v1/sessions", async (c) => {
    const statusParam = c.req.query("status") as SessionStatus | undefined;
    const cursor = c.req.query("cursor");
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
    const page = await service.repo.listSessions({ status: statusParam, cursor, limit });
    return c.json(page);
  });

  app.get("/v1/sessions/:id", async (c) => {
    const session = await service.repo.getSession(c.req.param("id"));
    if (!session) {
      return c.json({ error: { code: "SESSION_NOT_FOUND", message: "Session not found" } }, 404);
    }
    return c.json(session);
  });

  app.post("/v1/sessions/:id/archive", async (c) => {
    const flushParam = c.req.query("flush_memory");
    const flushMemory =
      flushParam === undefined ? undefined : flushParam !== "false" && flushParam !== "0";
    const session = await service.archiveSession(c.req.param("id"), {
      ...(flushMemory !== undefined ? { flush_memory: flushMemory } : {}),
    });
    return c.json(session);
  });

  app.post("/v1/sessions/:id/compact", async (c) => {
    let rawBody: unknown = {};
    const text = await c.req.text();
    if (text.trim().length > 0) {
      try {
        rawBody = JSON.parse(text);
      } catch {
        return c.json({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
      }
    }
    const body = CompactSessionSchema.parse(rawBody);
    const result = await service.compactSession(c.req.param("id"), body);
    return c.json(result.body, result.httpStatus as never);
  });

  app.get("/v1/sessions/:id/context", async (c) => {
    const ctx = await service.getSessionContext(c.req.param("id"));
    return c.json(ctx);
  });

  app.delete("/v1/sessions/:id", async (c) => {
    const flushParam = c.req.query("flush_memory");
    const flushMemory =
      flushParam === undefined ? true : flushParam !== "false" && flushParam !== "0";
    await service.deleteSession(c.req.param("id"), { flush_memory: flushMemory });
    return c.json({ id: c.req.param("id"), deleted: true, flush_memory: flushMemory });
  });

  // ==================== Workspace (Host-side, Zero Container Startup) ====================

  app.get("/v1/sessions/:id/workspace/tree", async (c) => {
    const session = await service.repo.getSession(c.req.param("id"));
    if (!session) {
      return c.json({ error: { code: "SESSION_NOT_FOUND", message: "Session not found" } }, 404);
    }
    const relPath = c.req.query("path") ?? "";
    const includeHidden = c.req.query("include_hidden") === "true";
    const entries = listWorkspaceTree(session.workspace_dir, relPath, includeHidden);
    return c.json({ path: relPath || "/", entries });
  });

  app.get("/v1/sessions/:id/workspace/content", async (c) => {
    const session = await service.repo.getSession(c.req.param("id"));
    if (!session) {
      return c.json({ error: { code: "SESSION_NOT_FOUND", message: "Session not found" } }, 404);
    }
    const relPath = c.req.query("path") ?? "";
    const file = readWorkspaceFile(session.workspace_dir, relPath);
    return new Response(new Uint8Array(file.buffer), {
      status: 200,
      headers: {
        "Content-Type": "application/octet-stream",
        "Content-Disposition": buildContentDisposition(file.filename),
        "Content-Length": String(file.size_bytes),
      },
    });
  });

  // ==================== Events & SSE Stream ====================

  app.post("/v1/sessions/:id/events", async (c) => {
    const body = (await c.req.json()) as Parameters<HarnessRuntimeService["handleUpstreamEvent"]>[1];
    const result = await service.handleUpstreamEvent(c.req.param("id"), body);
    return c.json(result.body, result.httpStatus as never);
  });

  app.get("/v1/sessions/:id/events", async (c) => {
    const afterSeq = c.req.query("after_seq") ? Number(c.req.query("after_seq")) : 0;
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 100;
    const page = await service.getSessionEvents(c.req.param("id"), {
      after_seq: afterSeq,
      limit,
    });
    return c.json(page);
  });

  app.get("/v1/sessions/:id/events/stream", async (c) => {
    const sessionId = c.req.param("id");
    const session = await service.repo.getSession(sessionId);
    if (!session) {
      return c.json({ error: { code: "SESSION_NOT_FOUND", message: "Session not found" } }, 404);
    }

    const lastEventIdHeader = c.req.header("last-event-id");
    const afterSeqQuery = c.req.query("after_seq");
    const afterSeq =
      afterSeqQuery !== undefined
        ? Math.max(0, Number(afterSeqQuery) || 0)
        : lastEventIdHeader !== undefined
          ? Math.max(0, Number(lastEventIdHeader) || 0)
          : 0;

    return streamSSE(c, async (stream) => {
      let lastSentSeq = afterSeq;
      const liveQueue: Array<() => Promise<void>> = [];
      let flushingBacklog = true;

      // Subscribe BEFORE reading backlog to guarantee zero missed events between replay and live stream
      const unsubscribe = service.bus.subscribe(sessionId, (envelope) => {
        const sendTask = async () => {
          if (envelope.persisted) {
            if (envelope.event.seq <= lastSentSeq) return;
            lastSentSeq = envelope.event.seq;
            await stream.writeSSE({
              id: String(envelope.event.seq),
              event: envelope.event.type,
              data: JSON.stringify(envelope.event),
            });
          } else {
            await stream.writeSSE({
              event: envelope.event.type,
              data: JSON.stringify(envelope.event),
            });
          }
        };

        if (flushingBacklog) {
          liveQueue.push(sendTask);
        } else {
          void sendTask().catch(() => {});
        }
      });

      try {
        // 1. Replay all persisted events with seq > afterSeq
        let cursor = afterSeq;
        while (true) {
          const batch = await service.repo.listEvents(sessionId, {
            after_seq: cursor,
            limit: 500,
          });
          for (const evt of batch.items) {
            if (evt.seq <= lastSentSeq) continue;
            lastSentSeq = evt.seq;
            await stream.writeSSE({
              id: String(evt.seq),
              event: evt.type,
              data: JSON.stringify(evt),
            });
          }
          if (!batch.has_more || batch.items.length === 0) break;
          cursor = batch.items[batch.items.length - 1]!.seq;
        }

        // 2. If a response is currently streaming, send `agent.message_snapshot` (ephemeral, no seq)
        const snapshot = service.bus.getInFlightSnapshot(sessionId);
        if (snapshot) {
          await stream.writeSSE({
            event: "agent.message_snapshot",
            data: JSON.stringify({
              session_id: sessionId,
              thread_id: sessionId,
              type: "agent.message_snapshot",
              payload: {
                content: snapshot.text,
                thinking: snapshot.thinking,
              },
              created_at: snapshot.updated_at,
            }),
          });
        }

        const compactionStatus = service.bus.getCompactionStatus(sessionId);
        if (compactionStatus?.active) {
          await stream.writeSSE({
            event: "session.compaction_status",
            data: JSON.stringify({
              session_id: sessionId,
              thread_id: sessionId,
              type: "session.compaction_status",
              payload: {
                active: compactionStatus.active,
                blocking: compactionStatus.blocking,
                ...(compactionStatus.trigger ? { trigger: compactionStatus.trigger } : {}),
                ...(compactionStatus.attempt !== undefined ? { attempt: compactionStatus.attempt } : {}),
              },
              created_at: compactionStatus.updated_at,
            }),
          });
        }

        // 3. Flush queued live events and switch to direct streaming
        flushingBacklog = false;
        while (liveQueue.length > 0) {
          const task = liveQueue.shift()!;
          await task();
        }

        // 4. Keep SSE connection open with periodic keep-alive comments until client disconnects
        await new Promise<void>((resolve) => {
          const heartbeat = setInterval(() => {
            void stream.write(": keep-alive\n\n").catch(() => {
              clearInterval(heartbeat);
              resolve();
            });
          }, 15_000);
          stream.onAbort(() => {
            clearInterval(heartbeat);
            resolve();
          });
        });
      } finally {
        unsubscribe();
      }
    });
  });

  // ==================== Global Usage (Phase 3) ====================

  app.get("/v1/usage", async (c) => {
    const usage = await service.getGlobalUsage();
    return c.json(usage);
  });

  // ==================== Family Long-Term Memory ====================

  app.get("/v1/memory/overview", async (c) => {
    const overview = await service.getMemoryOverview();
    return c.json(overview);
  });

  app.get("/v1/memory/entities", async (c) => {
    const entityType = c.req.query("entity_type") as MemoryEntityType | undefined;
    const domain = c.req.query("domain");
    const includeArchived = c.req.query("include_archived") === "true";
    const items = await service.memoryRepo.listEntities({
      entity_type: entityType,
      domain,
      include_archived: includeArchived,
    });
    return c.json({ items });
  });

  app.post("/v1/memory/entities", async (c) => {
    const body = MemoryEntityCreateSchema.parse(await c.req.json());
    const entity = await service.memoryRepo.createEntity({
      ...body,
      domain: body.domain as MemoryDomain | undefined,
    });
    return c.json(entity, 201);
  });

  app.patch("/v1/memory/entities/:id", async (c) => {
    const body = MemoryEntityUpdateSchema.parse(await c.req.json());
    const updated = await service.memoryRepo.updateEntity(c.req.param("id"), {
      ...body,
      domain: body.domain as MemoryDomain | undefined,
    });
    if (!updated) {
      return c.json({ error: { code: "ENTITY_NOT_FOUND", message: "Memory entity not found" } }, 404);
    }
    return c.json(updated);
  });

  app.delete("/v1/memory/entities/:id", async (c) => {
    const updated = await service.memoryRepo.updateEntity(c.req.param("id"), { archived: true });
    if (!updated) {
      return c.json({ error: { code: "ENTITY_NOT_FOUND", message: "Memory entity not found" } }, 404);
    }
    return c.json({ id: updated.id, archived: true });
  });

  app.get("/v1/memory/entities/:id/dossier", async (c) => {
    const dossier = await service.memoryRepo.getMemberDossier(c.req.param("id"));
    if (!dossier) {
      return c.json({ error: { code: "ENTITY_NOT_FOUND", message: "Memory entity not found" } }, 404);
    }
    return c.json(dossier);
  });

  app.get("/v1/memory/relations", async (c) => {
    const entityId = c.req.query("entity_id");
    const statusParam = c.req.query("status") as "active" | "ended" | undefined;
    const items = await service.memoryRepo.listRelations({
      entity_id: entityId,
      status: statusParam,
    });
    return c.json({ items });
  });

  app.post("/v1/memory/relations", async (c) => {
    const body = MemoryRelationCreateSchema.parse(await c.req.json());
    const rel = await service.memoryRepo.createRelation(body);
    return c.json(rel, 201);
  });

  app.delete("/v1/memory/relations/:id", async (c) => {
    const ended = await service.memoryRepo.endRelation(c.req.param("id"));
    if (!ended) {
      return c.json({ error: { code: "RELATION_NOT_FOUND", message: "Memory relation not found" } }, 404);
    }
    return c.json(ended);
  });

  app.get("/v1/memory/metrics", async (c) => {
    const entityId = c.req.query("entity_id");
    const metricKey = c.req.query("metric_key");
    const fromDate = c.req.query("from_date");
    const toDate = c.req.query("to_date");

    if (entityId && metricKey) {
      const series = await service.memoryRepo.queryMetricSeries({
        entity_id: entityId,
        metric_key: metricKey,
        from_date: fromDate,
        to_date: toDate,
      });
      return c.json(series);
    }
    const keys = await service.memoryRepo.listMetricKeys(entityId);
    return c.json({ keys });
  });

  app.post("/v1/memory/metrics", async (c) => {
    const body = MemoryMetricCreateSchema.parse(await c.req.json());
    const metric = await service.memoryRepo.recordMetric({
      ...body,
      domain: body.domain as MemoryDomain,
    });
    return c.json(metric, 201);
  });

  app.get("/v1/memory/reminders", async (c) => {
    const entityId = c.req.query("entity_id");
    const domain = c.req.query("domain");
    const statusParam = c.req.query("status") as MemoryReminderStatus | undefined;
    const dueBefore = c.req.query("due_before");
    const items = await service.memoryRepo.listReminders({
      entity_id: entityId,
      domain,
      status: statusParam,
      due_before: dueBefore,
    });
    return c.json({ items });
  });

  app.post("/v1/memory/reminders", async (c) => {
    const body = MemoryReminderCreateSchema.parse(await c.req.json());
    const rem = await service.memoryRepo.createReminder({
      ...body,
      domain: body.domain as MemoryDomain,
    });
    return c.json(rem, 201);
  });

  app.patch("/v1/memory/reminders/:id", async (c) => {
    const body = MemoryReminderUpdateSchema.parse(await c.req.json());
    const res = await service.memoryRepo.updateReminder(c.req.param("id"), body);
    if (!res) {
      return c.json({ error: { code: "REMINDER_NOT_FOUND", message: "Memory reminder not found" } }, 404);
    }
    return c.json(res);
  });

  app.get("/v1/memory/proposals", async (c) => {
    const statusParam = (c.req.query("status") ?? "pending") as MemoryProposalStatus | "all";
    const sessionId = c.req.query("session_id");
    const batchId = c.req.query("batch_id");
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
    const items = await service.memoryRepo.listProposals({
      status: statusParam,
      session_id: sessionId,
      batch_id: batchId,
      limit,
    });
    return c.json({ items });
  });

  app.post("/v1/memory/proposals/batch-resolve", async (c) => {
    const body = MemoryProposalBatchResolveSchema.parse(await c.req.json());
    const res = await service.batchResolveMemoryProposals(body);
    return c.json(res);
  });

  app.post("/v1/memory/proposals/:id/resolve", async (c) => {
    const body = MemoryProposalResolveSchema.parse(await c.req.json());
    const res = await service.resolveMemoryProposal(c.req.param("id"), body);
    return c.json(res);
  });

  app.get("/v1/memory/auto-logs", async (c) => {
    const sessionId = c.req.query("session_id");
    const statusParam = c.req.query("status") as MemoryAutoLogStatus | undefined;
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : undefined;
    const items = await service.memoryRepo.listAutoLogs({
      session_id: sessionId,
      status: statusParam,
      limit,
    });
    return c.json({ items });
  });

  app.post("/v1/memory/auto-logs/:id/revert", async (c) => {
    const log = await service.revertMemoryAutoLog(c.req.param("id"));
    return c.json(log);
  });

  app.post("/v1/sessions/:id/scribe", async (c) => {
    const result = await service.scribeSessionMemory(c.req.param("id"));
    return c.json(result);
  });

  app.post("/v1/sessions/:id/distill", async (c) => {
    const result = await service.distillSessionMemory(c.req.param("id"));
    return c.json(result);
  });

  app.post("/v1/memory/dreaming/run", async (c) => {
    let idleMinAgeMs: number | undefined;
    const text = await c.req.text();
    if (text.trim().length > 0) {
      try {
        const parsed = JSON.parse(text) as { idle_min_age_ms?: number };
        if (typeof parsed.idle_min_age_ms === "number" && parsed.idle_min_age_ms >= 0) {
          idleMinAgeMs = parsed.idle_min_age_ms;
        }
      } catch {
        return c.json({ error: { code: "INVALID_JSON", message: "Request body must be valid JSON" } }, 400);
      }
    }
    const outcome = await service.runMemoryDreaming({
      trigger: "manual",
      ...(idleMinAgeMs !== undefined ? { idleMinAgeMs } : {}),
    });
    if (!outcome.accepted && outcome.reason === "already_running") {
      return c.json(
        {
          error: {
            code: "DREAMING_IN_PROGRESS",
            message: "A dreaming consolidation run is already in progress",
          },
          active_run_id: outcome.active_run_id ?? null,
        },
        409,
      );
    }
    return c.json(outcome);
  });

  app.get("/v1/memory/dreaming/runs", async (c) => {
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 20;
    const items = await service.listMemoryDreamingRuns(limit);
    return c.json({ items });
  });

  app.get("/v1/memory/export/:entityId", async (c) => {
    const formatParam = c.req.query("format") === "full" ? "full" : "medical_brief";
    const exported = await service.exportMemoryMarkdown(c.req.param("entityId"), formatParam);
    if (c.req.query("download") === "true") {
      return new Response(exported.markdown, {
        status: 200,
        headers: {
          "Content-Type": "text/markdown; charset=utf-8",
          "Content-Disposition": buildContentDisposition(exported.filename),
        },
      });
    }
    return c.json(exported);
  });

  app.get("/v1/memory/graph/overview", async (c) => {
    const limit = c.req.query("limit") ? Number(c.req.query("limit")) : 200;
    const graph = await service.memoryClient.graphOverview(limit);
    return c.json(graph);
  });

  app.post("/v1/memory/admin/rebuild", async (c) => {
    const res = await service.rebuildMemoryGraph();
    return c.json(res);
  });

  return app;
}
