import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Message, Models, Usage } from "@earendil-works/pi-ai";
import { calculateContextTokens, estimateMessageTokens } from "@earendil-works/pi-ai/utils/estimate";
import {
  createRegistry,
  defineExtension,
  Harness,
  LiveDoc,
  section,
  UsageDoc,
  type AgentChange,
  type ContextView,
  type ConversationId,
  type Extension,
  type HarnessSettings,
  type Registry,
  type SignalResult,
  type TaskId,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import type { LoadedConfig } from "../config/loader.js";
import { MemoryServiceClient } from "../memory/client.js";
import { MEMORY_TOOL_NAMES } from "../memory/context-section.js";
import { MemoryDreamingEngine, type DreamingRunOutcome } from "../memory/dreaming.js";
import { exportMemberMarkdown, type ExportFormat } from "../memory/exporter.js";
import { MemorySyncOutboxWorker } from "../memory/outbox.js";
import { MemoryScribeRunner } from "../memory/scribe-agent.js";
import { ModelTierRouter } from "../models/router.js";
import { DockerClient } from "../sandbox/docker.js";
import { EnvironmentBuilder, validateEnvVars } from "../sandbox/env-builder.js";
import { LazyDockerExecutionEnv } from "../sandbox/execution-env.js";
import { LazySandboxManager } from "../sandbox/manager.js";
import { encryptSecret } from "../store/crypto.js";
import { openSharedSqlite, type SharedSqliteBundle } from "../store/database.js";
import { MemoryRepository, type ResolveProposalResult } from "../store/memory-repository.js";
import { ControlPlaneRepository, newId } from "../store/repositories.js";
import type {
  AgentCompactionOverride,
  AgentRecord,
  AgentVersion,
  BuiltinToolMount,
  CachedMcpTool,
  CustomToolDefinition,
  EnvironmentBuildRecord,
  EnvironmentNetworking,
  EnvironmentPackages,
  EnvironmentRecord,
  EnvironmentSpec,
  EnvironmentVersion,
  FileRecord,
  McpServerConfig,
  MemoryAutoLogRecord,
  MemoryProposalRecord,
  MemoryScribeJobRecord,
  ModelTier,
  MultiagentConfig,
  PermissionPolicy,
  PersistedEventRecord,
  SessionOverrides,
  SessionRecord,
  SessionResourceMount,
  SkillDefinition,
  TodoItem,
} from "../store/types.js";
import {
  createGlobTool,
  createGrepTool,
  createListDirTool,
} from "../tools/builtin/sandbox-extra.js";
import { createTodoWriteTool, createWorkingTodosSection, SessionTodosDoc } from "../tools/builtin/todo-write.js";
import {
  createFamilyMemoryExtension,
  type MemoryCallerContext,
} from "../tools/builtin/family-memory.js";
import { createWebFetchTool, WebFetchService } from "../tools/builtin/web-fetch.js";
import { createWebSearchTool, WebSearchService } from "../tools/builtin/web-search.js";
import { buildCoordinatorExtension } from "../tools/coordinator/delegate-agent.js";
import { buildCustomToolsExtension, CustomToolResultSignal } from "../tools/custom/registry.js";
import { createCoreHooksExtension, ToolConfirmationSignal } from "../tools/hooks.js";
import {
  buildMcpToolsExtension,
  ContainerStdioMcpManager,
  RemoteMcpClient,
} from "../tools/mcp/client.js";
import { buildSkillsExtension } from "../tools/skills/loader.js";
import { SessionEventBus } from "./event-bus.js";
import { EventProjector } from "./projector.js";

export class DomainError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "DomainError";
  }
}

export interface SessionContextSnapshot {
  session_id: string;
  model: {
    provider: string;
    model_id: string;
    context_window: number | null;
  };
  context: {
    estimated_tokens: number;
    background_threshold_tokens: number | null;
    blocking_threshold_tokens: number | null;
    keep_recent_tokens: number;
    compaction_enabled: boolean;
    compacting: boolean;
  };
  todos: TodoItem[];
}

/**
 * Estimates active context token count from a `pi-durable` `ContextView`, mirroring
 * `pi-durable`'s internal `estimateContext()` using `@earendil-works/pi-ai/utils/estimate`.
 */
export function estimateContextViewTokens(view: ContextView): number {
  let measured: Message | undefined;
  const after = view.head?.id ?? Number.NEGATIVE_INFINITY;
  for (let i = view.entries.length - 1; i >= 0 && measured === undefined; i--) {
    if (view.entries[i]!.id <= after) continue;
    const contrib = view.contributions[i]!;
    for (let j = contrib.length - 1; j >= 0; j--) {
      const msg = contrib[j]!;
      if (msg.role === "assistant" && calculateContextTokens(msg.usage) > 0) {
        measured = msg;
        break;
      }
    }
  }
  const from = measured === undefined ? 0 : view.messages.lastIndexOf(measured) + 1;
  let tokens =
    measured !== undefined && measured.role === "assistant"
      ? calculateContextTokens(measured.usage)
      : 0;
  for (const msg of view.messages.slice(from)) {
    tokens += estimateMessageTokens(msg);
  }
  return tokens;
}

export interface RuntimeOptions {
  loadedConfig: LoadedConfig;
  customModels?: Models;
  dockerClient?: DockerClient;
  memoryFetch?: typeof fetch;
  skipOrphanRecovery?: boolean;
  skipReaper?: boolean;
}

export class HarnessRuntimeService {
  readonly loadedConfig: LoadedConfig;
  readonly sqlite!: SharedSqliteBundle;
  readonly repo!: ControlPlaneRepository;
  readonly memoryRepo!: MemoryRepository;
  readonly memoryClient: MemoryServiceClient;
  readonly memoryOutbox!: MemorySyncOutboxWorker;
  readonly memoryScribe!: MemoryScribeRunner;
  readonly memoryDreaming!: MemoryDreamingEngine;
  readonly docker: DockerClient;
  readonly builder!: EnvironmentBuilder;
  readonly sandboxManager!: LazySandboxManager;
  readonly modelRouter: ModelTierRouter;
  readonly webSearch: WebSearchService;
  readonly webFetch: WebFetchService;
  readonly remoteMcp!: RemoteMcpClient;
  readonly stdioMcp!: ContainerStdioMcpManager;
  readonly registry: Registry;
  readonly bus: SessionEventBus;
  readonly harness!: Harness;
  readonly projector!: EventProjector;

  // Map child (sub-agent) conversation IDs back to root session ID so sub-agents share the same sandbox
  private readonly childToParentConv = new Map<string, string>();
  // Map Scribe background conversation IDs back to their origin job/session
  private readonly scribeConvToJob = new Map<string, MemoryScribeJobRecord>();
  private readonly registeredDynamicExtensions = new Map<string, Extension>();
  private backupTimer: NodeJS.Timeout | null = null;

  private constructor(options: RuntimeOptions) {
    this.loadedConfig = options.loadedConfig;
    this.docker = options.dockerClient ?? new DockerClient();
    this.modelRouter = new ModelTierRouter(options.loadedConfig.config, options.customModels);
    this.webSearch = new WebSearchService(options.loadedConfig.config.tools.web_search);
    this.webFetch = new WebFetchService(options.loadedConfig.config.tools.web_fetch);
    this.memoryClient = new MemoryServiceClient(
      options.loadedConfig.config.memory,
      options.memoryFetch,
    );
    this.registry = createRegistry();
    this.bus = new SessionEventBus();
  }

  static async create(options: RuntimeOptions): Promise<HarnessRuntimeService> {
    const svc = new HarnessRuntimeService(options);
    await svc.init(options);
    return svc;
  }

  private async init(options: RuntimeOptions): Promise<void> {
    const cfg = this.loadedConfig.config;
    const dbPath = path.join(this.loadedConfig.dataDir, "harness.sqlite");
    const sqlite = await openSharedSqlite(dbPath);
    (this as { sqlite: SharedSqliteBundle }).sqlite = sqlite;

    const repo = new ControlPlaneRepository(sqlite.db);
    (this as { repo: ControlPlaneRepository }).repo = repo;

    const memoryRepo = new MemoryRepository(sqlite.db);
    (this as { memoryRepo: MemoryRepository }).memoryRepo = memoryRepo;

    const memoryOutbox = new MemorySyncOutboxWorker(memoryRepo, this.memoryClient, {
      pollIntervalMs: cfg.memory.outbox_poll_interval_ms,
    });
    (this as { memoryOutbox: MemorySyncOutboxWorker }).memoryOutbox = memoryOutbox;

    const builder = new EnvironmentBuilder(this.docker, repo);
    (this as { builder: EnvironmentBuilder }).builder = builder;

    const sandboxManager = new LazySandboxManager(
      this.docker,
      builder,
      repo,
      cfg.sandbox,
      this.loadedConfig.dataDir,
    );
    (this as { sandboxManager: LazySandboxManager }).sandboxManager = sandboxManager;

    const remoteMcp = new RemoteMcpClient(repo, this.loadedConfig.vaultKey);
    (this as { remoteMcp: RemoteMcpClient }).remoteMcp = remoteMcp;

    const stdioMcp = new ContainerStdioMcpManager(sandboxManager);
    (this as { stdioMcp: ContainerStdioMcpManager }).stdioMcp = stdioMcp;

    // One-time idempotent startup migration for legacy v1 `default-agent` missing memory_* tools
    await this.migrateDefaultAgentMemoryTools();

    // Install base extensions in registry
    this.installCoreExtensions();

    // Re-hydrate dynamic extensions for existing active sessions (custom tools, MCP, skills, multiagent)
    const activeSessions = await repo.listActiveSessions();
    for (const s of activeSessions) {
      await this.ensureSessionExtensionsRegistered(s);
    }

    const settings: HarnessSettings = {
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1_000 },
      compaction: this.modelRouter.buildHarnessCompactionSettings(cfg.compaction),
      progress: { partialIntervalMs: 60, outputIntervalMs: 80, persistWithinMs: 1_000 },
      toolExecution: "parallel",
      steeringMode: "one-at-a-time",
      followUpMode: "one-at-a-time",
      contextRetentionMs: cfg.context_retention_ms,
      restartLimit: cfg.restart_limit,
    };

    const harness = await Harness.open(
      sqlite.piStorage,
      {
        models: this.modelRouter.models,
        registry: this.registry,
        settings,
        env: async (target) => {
          const session = await this.resolveSessionForConversation(String(target.conversationId));
          if (!session) return undefined;
          // Lightweight proxy: starts ZERO containers until a sandbox tool actually calls fs/exec
          return new LazyDockerExecutionEnv(session.id, sandboxManager, target.cwd ?? "/workspace");
        },
        onReport: (report) => {
          if (report.kind === "storage_failed") {
            console.error("[harness] CRITICAL storage_failed:", report.error);
          } else {
            console.warn(`[harness] report (${report.kind}):`, report.error);
          }
        },
      },
      BACKGROUND_CONTEXT,
    );
    (this as { harness: Harness }).harness = harness;

    // No per-turn idle distillation in v2: primary agent writes directly in-turn
    const projector = new EventProjector(harness, repo, this.bus);
    (this as { projector: EventProjector }).projector = projector;

    const memoryScribe = new MemoryScribeRunner({
      config: cfg.memory,
      harness,
      registry: this.registry,
      modelRouter: this.modelRouter,
      memoryRepo,
      isSessionMemoryEnabled: async (sessionId) => this.isSessionMemoryEnabled(sessionId),
      onRegisterScribeConversation: (scribeConvId, job) => {
        this.scribeConvToJob.set(scribeConvId, job);
      },
      onScribeStatus: ({ sessionId, active, jobId }) => {
        this.bus.publishEphemeral({
          session_id: sessionId,
          thread_id: sessionId,
          type: "memory.distillation_status",
          payload: { active, session_id: sessionId, ...(jobId ? { job_id: jobId } : {}) },
          created_at: Date.now(),
        });
      },
      onScribeUsage: async ({ conversationId, usage }) => {
        await this.recordToolUsage(conversationId, "memory.scribe", usage);
      },
    });
    (this as { memoryScribe: MemoryScribeRunner }).memoryScribe = memoryScribe;

    const memoryDreaming = new MemoryDreamingEngine({
      config: cfg.memory,
      repo,
      memoryRepo,
      memoryClient: this.memoryClient,
      modelRouter: this.modelRouter,
      scribeRunner: memoryScribe,
      isSessionMemoryEnabled: async (sessionId) => this.isSessionMemoryEnabled(sessionId),
      onProposalsCreated: async ({ batchId, proposals }) => {
        this.bus.publishGlobal({
          type: "memory.proposals_created",
          payload: {
            batch_id: batchId,
            origin: "dreaming",
            count: proposals.length,
          },
          created_at: Date.now(),
        });
      },
      onDreamingCompleted: (run) => {
        this.bus.publishGlobal({
          type: "memory.dreaming_completed",
          payload: { run_id: run.id, status: run.status, summary: run.summary, stats: run.stats },
          created_at: Date.now(),
        });
      },
      flushOutbox: async () => {
        await memoryOutbox.flushOnce();
      },
    });
    (this as { memoryDreaming: MemoryDreamingEngine }).memoryDreaming = memoryDreaming;

    // Emit sandbox.status_changed persisted events
    sandboxManager.onStatusChange(async (sessionId, status, detail) => {
      await projector
        .emitPersisted(sessionId, "sandbox.status_changed", {
          sandbox_status: status,
          ...(detail ? { detail } : {}),
        })
        .catch(() => {});
    });

    // Attach projector to all active sessions before resuming unfinished runs
    for (const s of activeSessions) {
      await projector.attachSession(s.id, s.conversation_id).catch(() => {});
    }

    // Recover or clean up orphan containers from previous process
    if (!options.skipOrphanRecovery) {
      await sandboxManager.recoverOrphanContainers().catch(() => {});
    }

    // Resume unfinished durable tasks & recover pending/interrupted Scribe jobs
    harness.resume();
    await memoryScribe.start();

    if (!options.skipReaper) {
      sandboxManager.startReaper(10_000);
      memoryOutbox.start();
      memoryDreaming.start();
      this.startDailyBackupAndCleanup();
    }
  }

  /**
   * Idempotent startup migration: appends the 7 `memory_*` tools to an unmodified legacy
   * `default-agent` (v1) created before v2, without touching user-edited agent versions.
   */
  private async migrateDefaultAgentMemoryTools(): Promise<void> {
    const rows = await this.sqlite.db.all<{ id: string; latest_version: number }>(
      `SELECT id, latest_version FROM agents WHERE name = 'default-agent' AND latest_version = 1 AND archived = 0`,
    );
    const memorySet = new Set<string>(MEMORY_TOOL_NAMES);
    for (const row of rows) {
      const ver = await this.repo.getAgentVersion(row.id, 1);
      if (!ver) continue;
      const existingNames = new Set(
        ver.builtin_tools.map((t) => (typeof t === "string" ? t : t.name)),
      );
      const hasAnyMemoryTool = [...existingNames].some((n) => memorySet.has(n));
      if (hasAnyMemoryTool) continue;
      const updatedTools = [...ver.builtin_tools, ...MEMORY_TOOL_NAMES];
      await this.sqlite.db.run(
        `UPDATE agent_versions SET builtin_tools_json = ? WHERE agent_id = ? AND version = 1`,
        JSON.stringify(updatedTools),
        row.id,
      );
    }
  }

  async isSessionMemoryEnabled(sessionId: string): Promise<boolean> {
    const session = await this.repo.getSession(sessionId);
    if (!session) {
      // Session was already deleted after job enqueue -> allow job to run
      return true;
    }
    const agtVer = await this.repo.getAgentVersion(session.agent_id, session.agent_version);
    const list = session.overrides.builtin_tools ?? agtVer?.builtin_tools ?? [];
    const memorySet = new Set<string>(MEMORY_TOOL_NAMES);
    return list.some((item) => memorySet.has(typeof item === "string" ? item : item.name));
  }

  private async resolveMemoryCallerContext(conversationId: string): Promise<MemoryCallerContext> {
    // 1. Check Scribe background conversation map (with SQLite fallback after process restart)
    let job = this.scribeConvToJob.get(conversationId);
    if (!job) {
      job = await this.memoryRepo.getScribeJobByScribeConversationId(conversationId);
      if (job) {
        this.scribeConvToJob.set(conversationId, job);
      }
    }
    if (job) {
      const originSession = await this.repo.getSession(job.session_id);
      return {
        origin: "scribe",
        sessionId: job.session_id,
        sessionExists: Boolean(originSession),
        sessionActive: Boolean(originSession && originSession.status !== "archived"),
        workspaceDir: originSession?.workspace_dir,
      };
    }

    // 2. Normal primary agent (or delegated sub-agent) conversation
    const session = await this.resolveSessionForConversation(conversationId);
    if (session) {
      return {
        origin: "agent",
        sessionId: session.id,
        sessionExists: true,
        sessionActive: session.status !== "archived",
        workspaceDir: session.workspace_dir,
      };
    }

    return {
      origin: "agent",
      sessionId: `conv_${conversationId}`,
      sessionExists: false,
      sessionActive: false,
    };
  }

  private installCoreExtensions(): void {
    // 1. pi-durable CodingTools (read, write, edit, bash)
    this.registry.install(createCodingTools());

    // 2. Extra sandbox tools (grep, glob, list_dir)
    this.registry.install(
      defineExtension({
        name: "harness.sandbox-extra",
        tools: [createListDirTool(), createGlobTool(), createGrepTool()],
      }),
    );

    // 3. Brain-side built-in tools (web_search, web_fetch, todo_write) + working_todos section
    this.registry.install(
      defineExtension({
        name: "harness.brain-tools",
        sections: [createWorkingTodosSection()],
        tools: [
          createWebSearchTool(this.webSearch, async (convId) => {
            const session = await this.resolveSessionForConversation(convId);
            if (!session) return { sessionId: convId };
            const mount = await this.findBuiltinMount(session, "web_search");
            return {
              sessionId: session.id,
              provider: mount?.provider,
              maxResults: mount?.max_results,
              allowedDomains: mount?.allowed_domains,
              blockedDomains: mount?.blocked_domains,
            };
          }),
          createWebFetchTool(this.webFetch, async (convId) => {
            const session = await this.resolveSessionForConversation(convId);
            if (!session) return {};
            const mount = await this.findBuiltinMount(session, "web_fetch");
            return {
              allowedDomains: mount?.allowed_domains,
              blockedDomains: mount?.blocked_domains,
            };
          }),
          createTodoWriteTool(),
        ],
      }),
    );

    // 4. Context Prompt section (environment info + mounted input files) — never compacted
    this.registry.install(
      defineExtension({
        name: "harness.context-prompt",
        sections: [
          section("context_environment", async (input) => {
            const session = await this.resolveSessionForConversation(String(input.conversationId));
            if (!session) return undefined;
            const envVer = await this.repo.getEnvironmentVersion(
              session.environment_id,
              session.environment_version,
            );
            const lines = [
              `Workspace directory: /workspace`,
              `Home directory: /home/agent`,
              `Sandbox network mode: ${envVer?.networking.mode ?? "none"}`,
            ];
            if (session.resources.length > 0) {
              const names = session.resources.map((r) => `/workspace/inputs/${r.target_name ?? r.file_id}`);
              lines.push(`Mounted input files:\n${names.map((n) => `- ${n}`).join("\n")}`);
            }
            return lines.join("\n");
          }),
        ],
      }),
    );

    // 5. Family Long-Term Memory extension (family_context section + 7 zero-container Brain tools)
    this.registry.install(
      createFamilyMemoryExtension({
        config: this.loadedConfig.config.memory,
        memoryRepo: this.memoryRepo,
        memoryClient: this.memoryClient,
        resolveCallerContext: async (convId) => this.resolveMemoryCallerContext(convId),
        onProposalsCreated: async ({
          sessionId,
          batchId,
          proposals,
          origin,
          sessionExists,
          sessionActive,
        }) => {
          if (sessionExists && sessionActive && this.projector) {
            await this.projector.emitPersisted(
              sessionId,
              "memory.proposals_created",
              {
                batch_id: batchId,
                source: origin,
                origin,
                count: proposals.length,
                proposals,
              },
              { sourceKey: `mem_proposals:${batchId}` },
            );
          } else {
            // Never write orphan rows to `events` for archived/deleted/global sessions
            this.bus.publishGlobal({
              type: "memory.proposals_created",
              payload: {
                batch_id: batchId,
                session_id: sessionId,
                origin,
                count: proposals.length,
              },
              created_at: Date.now(),
            });
          }
        },
        onAutoSaved: async ({ sessionId, logs, origin, sessionExists, sessionActive }) => {
          if (sessionExists && sessionActive && this.projector) {
            await this.projector.emitPersisted(sessionId, "memory.auto_saved", {
              count: logs.length,
              logs,
              origin,
            });
          } else {
            this.bus.publishGlobal({
              type: "memory.auto_saved",
              payload: {
                session_id: sessionId,
                origin,
                count: logs.length,
              },
              created_at: Date.now(),
            });
          }
        },
      }),
    );

    // 6. Core hooks (permission confirmation gate + large output offloading + compaction summary hook)
    this.registry.install(
      createCoreHooksExtension({
        repo: this.repo,
        offloading: this.loadedConfig.config.offloading,
        compaction: this.loadedConfig.config.compaction,
        modelRouter: this.modelRouter,
        resolveSessionByConversation: async (convId) => {
          const session = await this.resolveSessionForConversation(convId);
          if (!session) return undefined;
          const agtVer = await this.repo.getAgentVersion(session.agent_id, session.agent_version);
          const permissionPolicy: PermissionPolicy =
            session.overrides.permission_policy ?? agtVer?.permission_policy ?? {};
          return { session, permissionPolicy };
        },
        onConfirmationRequired: async (info) => {
          await this.repo.updateSessionStatus(info.sessionId, "waiting_input");
          await this.projector.emitPersisted(
            info.sessionId,
            "agent.tool_confirmation_required",
            {
              tool_use_id: info.toolUseId,
              name: info.toolName,
              input: info.input,
              deadline_ms: info.deadlineMs,
            },
            { sourceKey: `confirm_req:${info.toolUseId}` },
          );
          await this.projector.emitPersisted(info.sessionId, "session.status_waiting_input", {
            reason: "tool_confirmation",
            tool_use_id: info.toolUseId,
          });
        },
        onConfirmationSettled: async (info) => {
          const remaining = await this.repo.countPendingInteractions(info.sessionId);
          if (remaining === 0 && info.status === "resolved") {
            await this.repo.updateSessionStatus(info.sessionId, "running");
          }
        },
        onBeforeCompactEnqueue: async (info) => {
          const memCfg = this.loadedConfig.config.memory;
          if (!memCfg.enabled || !memCfg.scribe_on_compact || !this.memoryScribe) {
            return;
          }
          const memEnabled = await this.isSessionMemoryEnabled(info.sessionId);
          if (!memEnabled) return;
          const cursor = await this.memoryRepo.getDistillationCursor(info.sessionId);
          const prevLast = cursor?.last_entry_id ?? 0;
          if (info.maxCompactedEntryId <= prevLast) return;
          // Non-blocking durable enqueue (< 10ms); Scribe consumes asynchronously
          await this.memoryScribe.enqueueRange({
            sessionId: info.sessionId,
            conversationId: info.conversationId,
            fromEntryId: prevLast + 1,
            toEntryId: info.maxCompactedEntryId,
            trigger: "compact",
          });
        },
        onSummaryUsage: async (info) => {
          await this.recordToolUsage(info.conversationId, "compaction.summary", info.usage);
        },
      }),
    );
  }

  private async recordToolUsage(conversationId: string, key: string, usage: Usage): Promise<void> {
    if (!this.harness) return;
    const convId = Number(conversationId) as ConversationId;
    await this.harness
      .commit(async (tx) => {
        const doc = await tx.doc(UsageDoc, convId);
        const existing = Object.hasOwn(doc.tools, key) ? doc.tools[key] : undefined;
        if (!existing) {
          doc.tools[key] = {
            input: usage.input,
            output: usage.output,
            cacheRead: usage.cacheRead,
            cacheWrite: usage.cacheWrite,
            totalTokens: usage.totalTokens,
            ...(usage.reasoning !== undefined ? { reasoning: usage.reasoning } : {}),
            cost: {
              input: usage.cost.input,
              output: usage.cost.output,
              cacheRead: usage.cost.cacheRead,
              cacheWrite: usage.cost.cacheWrite,
              total: usage.cost.total,
            },
          };
        } else {
          existing.input += usage.input;
          existing.output += usage.output;
          existing.cacheRead += usage.cacheRead;
          existing.cacheWrite += usage.cacheWrite;
          existing.totalTokens += usage.totalTokens;
          if (usage.reasoning !== undefined) {
            existing.reasoning = (existing.reasoning ?? 0) + usage.reasoning;
          }
          existing.cost.input += usage.cost.input;
          existing.cost.output += usage.cost.output;
          existing.cost.cacheRead += usage.cost.cacheRead;
          existing.cost.cacheWrite += usage.cost.cacheWrite;
          existing.cost.total += usage.cost.total;
        }
      }, BACKGROUND_CONTEXT)
      .catch(() => {});
  }

  private async resolveSessionForConversation(conversationId: string): Promise<SessionRecord | undefined> {
    let cur = conversationId;
    const seen = new Set<string>();
    while (this.childToParentConv.has(cur) && !seen.has(cur)) {
      seen.add(cur);
      cur = this.childToParentConv.get(cur)!;
    }
    return this.repo.getSessionByConversationId(cur);
  }

  private async findBuiltinMount(
    session: SessionRecord,
    toolName: string,
  ): Promise<BuiltinToolMount | undefined> {
    const agtVer = await this.repo.getAgentVersion(session.agent_id, session.agent_version);
    const list = session.overrides.builtin_tools ?? agtVer?.builtin_tools ?? [];
    for (const item of list) {
      if (typeof item === "string" && item === toolName) return { name: item };
      if (typeof item === "object" && item.name === toolName) return item;
    }
    return undefined;
  }

  // ==================== Environments API ====================

  async createEnvironment(input: {
    name: string;
    base_image?: string;
    packages?: EnvironmentPackages;
    init_script?: string | null;
    exclude_init_script?: boolean;
    environment?: Record<string, string>;
    networking?: EnvironmentNetworking;
    spec?: Partial<EnvironmentSpec>;
  }): Promise<EnvironmentRecord> {
    const cfg = this.loadedConfig.config.sandbox;
    const baseImage = input.base_image ?? cfg.default_base_image;
    const packages = input.packages ?? {};
    const initScript = input.init_script ?? null;
    const excludeInit = Boolean(input.exclude_init_script);
    const envVars = input.environment ?? {};
    validateEnvVars(envVars);

    const networking: EnvironmentNetworking = input.networking ?? { mode: "none" };
    const spec: EnvironmentSpec = {
      cpus: input.spec?.cpus ?? cfg.default_cpus,
      memory_mb: input.spec?.memory_mb ?? cfg.default_memory_mb,
      pids_limit: input.spec?.pids_limit ?? cfg.default_pids_limit,
      disk_quota_mb: input.spec?.disk_quota_mb ?? cfg.default_disk_quota_mb,
    };

    const { base_image_digest, image_hash, image_tag } =
      await this.builder.resolveHashForDefinition({
        base_image: baseImage,
        packages,
        init_script: initScript,
        exclude_init_script: excludeInit,
      });

    const cached = await this.repo.findBuiltVersionByHash(image_hash);
    return this.repo.createEnvironment({
      name: input.name,
      base_image: baseImage,
      base_image_digest,
      packages,
      init_script: initScript,
      exclude_init_script: excludeInit,
      environment: envVars,
      networking,
      spec,
      image_hash,
      image_tag,
      build_status: cached ? "SUCCESS" : "NONE",
    });
  }

  async createEnvironmentVersion(
    environmentId: string,
    input: {
      base_image?: string;
      packages?: EnvironmentPackages;
      init_script?: string | null;
      exclude_init_script?: boolean;
      environment?: Record<string, string>;
      networking?: EnvironmentNetworking;
      spec?: Partial<EnvironmentSpec>;
    },
  ): Promise<EnvironmentVersion> {
    const existing = await this.repo.getEnvironment(environmentId);
    if (!existing || !existing.current) {
      throw new DomainError(404, "ENVIRONMENT_NOT_FOUND", `Environment not found: ${environmentId}`);
    }
    if (existing.archived) {
      throw new DomainError(409, "ENVIRONMENT_ARCHIVED", `Environment is archived: ${environmentId}`);
    }

    const prev = existing.current;
    const baseImage = input.base_image ?? prev.base_image;
    const packages = input.packages ?? prev.packages;
    const initScript = input.init_script !== undefined ? input.init_script : prev.init_script;
    const excludeInit = input.exclude_init_script ?? prev.exclude_init_script;
    const envVars = input.environment ?? prev.environment;
    validateEnvVars(envVars);

    const networking = input.networking ?? prev.networking;
    const spec: EnvironmentSpec = {
      cpus: input.spec?.cpus ?? prev.spec.cpus,
      memory_mb: input.spec?.memory_mb ?? prev.spec.memory_mb,
      pids_limit: input.spec?.pids_limit ?? prev.spec.pids_limit,
      disk_quota_mb: input.spec?.disk_quota_mb ?? prev.spec.disk_quota_mb,
    };

    const { base_image_digest, image_hash, image_tag } =
      await this.builder.resolveHashForDefinition({
        base_image: baseImage,
        packages,
        init_script: initScript,
        exclude_init_script: excludeInit,
      });

    const cached = await this.repo.findBuiltVersionByHash(image_hash);
    const created = await this.repo.addEnvironmentVersion(environmentId, {
      base_image: baseImage,
      base_image_digest,
      packages,
      init_script: initScript,
      exclude_init_script: excludeInit,
      environment: envVars,
      networking,
      spec,
      image_hash,
      image_tag,
      build_status: cached ? "SUCCESS" : "NONE",
    });
    if (!created) {
      throw new DomainError(404, "ENVIRONMENT_NOT_FOUND", `Environment not found: ${environmentId}`);
    }
    return created;
  }

  async buildEnvironment(
    environmentId: string,
    version?: number,
    buildSecrets?: Record<string, string>,
  ): Promise<EnvironmentBuildRecord> {
    const env = await this.repo.getEnvironment(environmentId);
    if (!env) {
      throw new DomainError(404, "ENVIRONMENT_NOT_FOUND", `Environment not found: ${environmentId}`);
    }
    const ver = await this.repo.getEnvironmentVersion(environmentId, version ?? env.latest_version);
    if (!ver) {
      throw new DomainError(404, "ENVIRONMENT_VERSION_NOT_FOUND", `Version not found`);
    }
    return this.builder.triggerBuild(ver, buildSecrets);
  }

  async deleteEnvironment(environmentId: string): Promise<void> {
    const env = await this.repo.getEnvironment(environmentId);
    if (!env) {
      throw new DomainError(404, "ENVIRONMENT_NOT_FOUND", `Environment not found: ${environmentId}`);
    }
    const activeCount = await this.repo.countActiveSessionsByEnvironment(environmentId);
    if (activeCount > 0) {
      throw new DomainError(
        409,
        "ENVIRONMENT_IN_USE",
        `仍有 ${activeCount} 个未归档会话正在使用该沙箱模板，请先归档或删除对应会话，或改为「归档」模板`,
      );
    }
    await this.repo.deleteEnvironment(environmentId);
  }

  // ==================== Agents API ====================

  private validateBuiltinTools(builtinTools: (string | BuiltinToolMount)[]): void {
    for (const item of builtinTools) {
      const mount: BuiltinToolMount = typeof item === "string" ? { name: item } : item;
      if (mount.name === "web_search") {
        if (!this.webSearch.hasProvider(mount.provider)) {
          throw new DomainError(
            400,
            "TOOL_PROVIDER_NOT_CONFIGURED",
            `web_search provider "${mount.provider ?? this.loadedConfig.config.tools.web_search.default_provider ?? "(default)"}" is not configured on the server`,
          );
        }
      }
      if (mount.name === "web_fetch" && !this.webFetch.isEnabled()) {
        throw new DomainError(
          400,
          "TOOL_PROVIDER_NOT_CONFIGURED",
          `web_fetch is disabled on the server`,
        );
      }
    }
  }

  private async discoverMcpToolsCache(
    servers: McpServerConfig[],
    providedCache?: Record<string, CachedMcpTool[]>,
  ): Promise<Record<string, CachedMcpTool[]>> {
    const cache: Record<string, CachedMcpTool[]> = { ...(providedCache ?? {}) };
    for (const server of servers) {
      if (cache[server.name]) continue;
      if (server.type === "remote") {
        try {
          cache[server.name] = await this.remoteMcp.listTools(server);
        } catch {
          cache[server.name] = [];
        }
      } else {
        // stdio MCP tool discovery cache: if not pre-supplied, keep empty array until discovered
        cache[server.name] = [];
      }
    }
    return cache;
  }

  async createAgent(input: {
    name: string;
    model_tier?: ModelTier | null;
    model_ref?: string | null;
    system_prompt?: string;
    builtin_tools?: (string | BuiltinToolMount)[];
    custom_tools?: CustomToolDefinition[];
    permission_policy?: PermissionPolicy;
    mcp_servers?: McpServerConfig[];
    mcp_tools_cache?: Record<string, CachedMcpTool[]>;
    skills?: SkillDefinition[];
    multiagent?: MultiagentConfig | null;
    compaction?: AgentCompactionOverride | null;
    max_turns?: number | null;
  }): Promise<AgentRecord> {
    const builtinTools = input.builtin_tools ?? [
      "bash",
      "read",
      "write",
      "edit",
      "grep",
      "glob",
      "list_dir",
      "todo_write",
      ...MEMORY_TOOL_NAMES,
    ];
    this.validateBuiltinTools(builtinTools);
    const mcpServers = input.mcp_servers ?? [];
    const mcpToolsCache = await this.discoverMcpToolsCache(mcpServers, input.mcp_tools_cache);

    return this.repo.createAgent({
      name: input.name,
      model_tier: input.model_tier ?? "pro",
      model_ref: input.model_ref ?? null,
      system_prompt: input.system_prompt ?? "",
      builtin_tools: builtinTools,
      custom_tools: input.custom_tools ?? [],
      permission_policy: input.permission_policy ?? {},
      mcp_servers: mcpServers,
      mcp_tools_cache: mcpToolsCache,
      skills: input.skills ?? [],
      multiagent: input.multiagent ?? null,
      compaction: input.compaction ?? null,
      max_turns: input.max_turns ?? null,
    });
  }

  async createAgentVersion(
    agentId: string,
    input: {
      model_tier?: ModelTier | null;
      model_ref?: string | null;
      system_prompt?: string;
      builtin_tools?: (string | BuiltinToolMount)[];
      custom_tools?: CustomToolDefinition[];
      permission_policy?: PermissionPolicy;
      mcp_servers?: McpServerConfig[];
      mcp_tools_cache?: Record<string, CachedMcpTool[]>;
      skills?: SkillDefinition[];
      multiagent?: MultiagentConfig | null;
      compaction?: AgentCompactionOverride | null;
      max_turns?: number | null;
    },
  ): Promise<AgentVersion> {
    const existing = await this.repo.getAgent(agentId);
    if (!existing || !existing.current) {
      throw new DomainError(404, "AGENT_NOT_FOUND", `Agent not found: ${agentId}`);
    }
    if (existing.archived) {
      throw new DomainError(409, "AGENT_ARCHIVED", `Agent is archived: ${agentId}`);
    }
    const prev = existing.current;
    const builtinTools = input.builtin_tools ?? prev.builtin_tools;
    this.validateBuiltinTools(builtinTools);
    const mcpServers = input.mcp_servers ?? prev.mcp_servers;
    const mcpToolsCache = await this.discoverMcpToolsCache(
      mcpServers,
      input.mcp_tools_cache ?? prev.mcp_tools_cache,
    );

    const created = await this.repo.addAgentVersion(agentId, {
      model_tier: input.model_tier !== undefined ? input.model_tier : prev.model_tier,
      model_ref: input.model_ref !== undefined ? input.model_ref : prev.model_ref,
      system_prompt: input.system_prompt ?? prev.system_prompt,
      builtin_tools: builtinTools,
      custom_tools: input.custom_tools ?? prev.custom_tools,
      permission_policy: input.permission_policy ?? prev.permission_policy,
      mcp_servers: mcpServers,
      mcp_tools_cache: mcpToolsCache,
      skills: input.skills ?? prev.skills,
      multiagent: input.multiagent !== undefined ? input.multiagent : prev.multiagent,
      compaction: input.compaction !== undefined ? input.compaction : prev.compaction,
      max_turns: input.max_turns !== undefined ? input.max_turns : prev.max_turns,
    });
    if (!created) {
      throw new DomainError(404, "AGENT_NOT_FOUND", `Agent not found: ${agentId}`);
    }
    return created;
  }

  async deleteAgent(agentId: string): Promise<void> {
    const agent = await this.repo.getAgent(agentId);
    if (!agent) {
      throw new DomainError(404, "AGENT_NOT_FOUND", `Agent not found: ${agentId}`);
    }
    const activeCount = await this.repo.countActiveSessionsByAgent(agentId);
    if (activeCount > 0) {
      throw new DomainError(
        409,
        "AGENT_IN_USE",
        `仍有 ${activeCount} 个未归档会话正在使用该 Agent，请先归档或删除对应会话，或改为「归档」该 Agent`,
      );
    }
    await this.repo.deleteAgent(agentId);
  }

  // ==================== Tool Providers Discovery ====================

  listToolProviders() {
    return {
      web_search: {
        enabled: this.webSearch.isEnabled(),
        default_provider: this.loadedConfig.config.tools.web_search.default_provider ?? null,
        fallback_providers: this.loadedConfig.config.tools.web_search.fallback_providers,
        providers: this.webSearch.listConfiguredProviders(),
      },
      web_fetch: {
        enabled: this.webFetch.isEnabled(),
        extract_mode: this.loadedConfig.config.tools.web_fetch.extract_mode,
        max_bytes: this.loadedConfig.config.tools.web_fetch.max_bytes,
      },
      builtin_tools: [
        "bash",
        "read",
        "write",
        "edit",
        "grep",
        "glob",
        "list_dir",
        "todo_write",
        "web_search",
        "web_fetch",
        ...MEMORY_TOOL_NAMES,
      ],
    };
  }

  // ==================== Files API ====================

  async uploadFile(input: {
    filename: string;
    content: Buffer;
    mime_type?: string;
  }): Promise<FileRecord> {
    const id = newId("fil");
    const safeName = path.basename(input.filename).replace(/[^a-zA-Z0-9._-]/g, "_") || "file";
    const storagePath = path.join(this.loadedConfig.dataDir, "files", `${id}_${safeName}`);
    fs.writeFileSync(storagePath, input.content);
    const sha256 = crypto.createHash("sha256").update(input.content).digest("hex");
    return this.repo.createFile({
      id,
      filename: input.filename,
      size_bytes: input.content.byteLength,
      storage_path: storagePath,
      sha256,
      mime_type: input.mime_type ?? "application/octet-stream",
    });
  }

  async deleteFile(fileId: string): Promise<void> {
    const file = await this.repo.getFile(fileId);
    if (!file) throw new DomainError(404, "FILE_NOT_FOUND", `File not found: ${fileId}`);
    fs.rmSync(file.storage_path, { force: true });
    await this.repo.deleteFile(fileId);
  }

  // ==================== Vaults API (Phase 3) ====================

  async createVault(name: string) {
    return this.repo.createVault(name);
  }

  async addVaultCredential(
    vaultId: string,
    input: {
      scope: string;
      target: string;
      secret: string;
      header_name?: string;
      header_prefix?: string;
    },
  ) {
    const vault = await this.repo.getVault(vaultId);
    if (!vault) throw new DomainError(404, "VAULT_NOT_FOUND", `Vault not found: ${vaultId}`);
    const encrypted = encryptSecret(input.secret, this.loadedConfig.vaultKey);
    const cred = await this.repo.addVaultCredential({
      vault_id: vaultId,
      scope: input.scope,
      target: input.target,
      header_name: input.header_name,
      header_prefix: input.header_prefix,
      encrypted_payload: encrypted,
    });
    // Never return encrypted payload or raw secret
    return {
      id: cred.id,
      vault_id: cred.vault_id,
      scope: cred.scope,
      target: cred.target,
      header_name: cred.header_name,
      header_prefix: cred.header_prefix,
      created_at: cred.created_at,
    };
  }

  // ==================== Sessions API ====================

  /**
   * Creates a Session in milliseconds with ZERO container startup (PRD FR-2 & FR-7).
   */
  async createSession(input: {
    agent_id: string;
    agent_version?: number;
    environment_id: string;
    environment_version?: number;
    overrides?: SessionOverrides;
    resources?: SessionResourceMount[];
    vault_ids?: string[];
  }): Promise<SessionRecord> {
    const agent = await this.repo.getAgent(input.agent_id);
    if (!agent) {
      throw new DomainError(404, "AGENT_NOT_FOUND", `Agent not found: ${input.agent_id}`);
    }
    if (agent.archived) {
      throw new DomainError(409, "AGENT_ARCHIVED", `Agent is archived: ${input.agent_id}`);
    }
    const agentVersionNum = input.agent_version ?? agent.latest_version;
    const agentVer = await this.repo.getAgentVersion(input.agent_id, agentVersionNum);
    if (!agentVer) {
      throw new DomainError(404, "AGENT_VERSION_NOT_FOUND", `Agent version not found`);
    }

    const env = await this.repo.getEnvironment(input.environment_id);
    if (!env) {
      throw new DomainError(
        404,
        "ENVIRONMENT_NOT_FOUND",
        `Environment not found: ${input.environment_id}`,
      );
    }
    if (env.archived) {
      throw new DomainError(
        409,
        "ENVIRONMENT_ARCHIVED",
        `Environment is archived: ${input.environment_id}`,
      );
    }
    const envVersionNum = input.environment_version ?? env.latest_version;
    const envVer = await this.repo.getEnvironmentVersion(input.environment_id, envVersionNum);
    if (!envVer) {
      throw new DomainError(404, "ENVIRONMENT_VERSION_NOT_FOUND", `Environment version not found`);
    }

    const overrides = input.overrides ?? {};
    if (overrides.builtin_tools) {
      this.validateBuiltinTools(overrides.builtin_tools);
    }

    const sessionId = newId("ses");
    const workspaceDir = path.join(this.loadedConfig.dataDir, "workspaces", sessionId);
    const homeDir = path.join(this.loadedConfig.dataDir, "homes", sessionId);
    fs.mkdirSync(workspaceDir, { recursive: true });
    fs.mkdirSync(homeDir, { recursive: true });

    // Copy mounted resource files directly into host `workspaces/<id>/inputs/` (0 container startup)
    const resources = input.resources ?? [];
    if (resources.length > 0) {
      const inputsDir = path.join(workspaceDir, "inputs");
      fs.mkdirSync(inputsDir, { recursive: true });
      for (const mount of resources) {
        const fileRec = await this.repo.getFile(mount.file_id);
        if (!fileRec) {
          throw new DomainError(404, "FILE_NOT_FOUND", `Resource file not found: ${mount.file_id}`);
        }
        const safeTarget = path.basename(mount.target_name ?? fileRec.filename);
        fs.copyFileSync(fileRec.storage_path, path.join(inputsDir, safeTarget));
      }
    }

    const { extensions, enabledToolNames, modelRoute, compaction, instructions, maxTurns } =
      this.prepareConversationConfig(sessionId, agentVer, overrides);

    // Create ownerless pi-durable conversation
    const conv = await this.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: modelRoute.modelRef,
          thinkingLevel: modelRoute.thinkingLevel,
          extensions,
          tools: this.resolveToolObjects(extensions, enabledToolNames),
          instructions: instructions || undefined,
          cwd: "/workspace",
          compaction,
          ...(maxTurns ? { maxTurns } : {}),
        },
      },
      BACKGROUND_CONTEXT,
    );

    const session = await this.repo.createSession({
      id: sessionId,
      agent_id: input.agent_id,
      agent_version: agentVersionNum,
      environment_id: input.environment_id,
      environment_version: envVersionNum,
      conversation_id: String(conv.id),
      overrides,
      resources,
      vault_ids: input.vault_ids ?? [],
      workspace_dir: workspaceDir,
      home_dir: homeDir,
    });

    await this.projector.attachSession(session.id, session.conversation_id);
    return session;
  }

  private async ensureSessionExtensionsRegistered(session: SessionRecord): Promise<void> {
    const agentVer = await this.repo.getAgentVersion(session.agent_id, session.agent_version);
    if (!agentVer) return;
    this.prepareConversationConfig(session.id, agentVer, session.overrides);
  }

  private prepareConversationConfig(
    sessionId: string,
    agentVer: AgentVersion,
    overrides: SessionOverrides,
  ) {
    const modelRoute = this.modelRouter.resolve({
      model_tier: overrides.model_tier ?? agentVer.model_tier,
      model_ref: overrides.model_ref ?? agentVer.model_ref,
    });

    const builtinMounts = overrides.builtin_tools ?? agentVer.builtin_tools;
    const builtinNames = builtinMounts.map((m) => (typeof m === "string" ? m : m.name));
    const customTools = overrides.custom_tools ?? agentVer.custom_tools;

    const extensions: Extension[] = [];
    const snap = this.registry.snapshot();
    for (const coreName of [
      "coding-tools",
      "harness.sandbox-extra",
      "harness.brain-tools",
      "harness.context-prompt",
      "harness.family-memory",
      "harness.core-hooks",
    ]) {
      const ext = snap.extension(coreName);
      if (ext) extensions.push(ext);
    }

    const enabledToolNames = new Set<string>(builtinNames);

    // Custom tools extension (per session)
    if (customTools.length > 0) {
      const extName = `harness.custom.${sessionId}`;
      const ext = buildCustomToolsExtension(extName, customTools, this.repo, {
        resolveSessionId: async (convId) => (await this.resolveSessionForConversation(convId))?.id,
        onCustomToolRequested: async (info) => {
          await this.repo.updateSessionStatus(info.sessionId, "waiting_input");
          await this.projector.emitPersisted(
            info.sessionId,
            "agent.custom_tool_use",
            {
              tool_use_id: info.toolUseId,
              name: info.toolName,
              input: info.input,
              deadline_ms: info.deadlineMs,
            },
            { sourceKey: `custom_req:${info.toolUseId}` },
          );
          await this.projector.emitPersisted(info.sessionId, "session.status_waiting_input", {
            reason: "custom_tool",
            tool_use_id: info.toolUseId,
          });
        },
        onCustomToolSettled: async (info) => {
          const remaining = await this.repo.countPendingInteractions(info.sessionId);
          if (remaining === 0 && info.status === "resolved") {
            await this.repo.updateSessionStatus(info.sessionId, "running");
          }
        },
      });
      this.registry.install(ext);
      this.registeredDynamicExtensions.set(extName, ext);
      extensions.push(ext);
      for (const ct of customTools) enabledToolNames.add(ct.name);
    }

    // MCP tools extension (uses pre-cached tool definitions; 0 container startup)
    const mcpCacheCount = Object.values(agentVer.mcp_tools_cache).reduce(
      (acc, arr) => acc + arr.length,
      0,
    );
    if (mcpCacheCount > 0) {
      const extName = `harness.mcp.${agentVer.agent_id}.v${agentVer.version}`;
      const ext = buildMcpToolsExtension(
        extName,
        agentVer.mcp_servers,
        agentVer.mcp_tools_cache,
        this.remoteMcp,
        this.stdioMcp,
        async (convId) => {
          const s = await this.resolveSessionForConversation(convId);
          return s ? { sessionId: s.id, vaultIds: s.vault_ids } : undefined;
        },
      );
      this.registry.install(ext);
      this.registeredDynamicExtensions.set(extName, ext);
      extensions.push(ext);
      for (const list of Object.values(agentVer.mcp_tools_cache)) {
        for (const t of list) enabledToolNames.add(t.name);
      }
    }

    // Skills extension
    if (agentVer.skills.length > 0) {
      const extName = `harness.skills.${agentVer.agent_id}.v${agentVer.version}`;
      const ext = buildSkillsExtension(extName, agentVer.skills);
      this.registry.install(ext);
      this.registeredDynamicExtensions.set(extName, ext);
      extensions.push(ext);
      enabledToolNames.add("run_skill");
    }

    // Multiagent Coordinator extension
    if (agentVer.multiagent?.enabled) {
      const extName = `harness.coordinator.${agentVer.agent_id}.v${agentVer.version}`;
      const ext = buildCoordinatorExtension(
        extName,
        agentVer.multiagent,
        this.modelRouter,
        (parentId, childId) => {
          this.childToParentConv.set(childId, parentId);
        },
      );
      this.registry.install(ext);
      this.registeredDynamicExtensions.set(extName, ext);
      extensions.push(ext);
      enabledToolNames.add("delegate_agent");
    }

    const compaction = this.modelRouter.buildCompactionSettings(
      this.loadedConfig.config.compaction,
      this.resolveCompactionOverride(agentVer, overrides),
      modelRoute.modelRef,
    );

    return {
      extensions,
      enabledToolNames,
      modelRoute,
      compaction,
      instructions: overrides.system_prompt ?? agentVer.system_prompt,
      maxTurns: overrides.max_turns ?? agentVer.max_turns ?? undefined,
    };
  }

  private resolveCompactionOverride(
    agentVer: AgentVersion | undefined,
    overrides: SessionOverrides,
  ): AgentCompactionOverride | null {
    const agentComp = agentVer?.compaction;
    const sessionComp = overrides.compaction;
    if (!agentComp && !sessionComp) return null;
    return {
      ...(agentComp ?? {}),
      ...(sessionComp ?? {}),
    };
  }

  private resolveToolObjects(extensions: Extension[], enabledNames: Set<string>) {
    const out = [];
    for (const ext of extensions) {
      for (const tool of ext.tools ?? []) {
        if (enabledNames.has(tool.name)) out.push(tool);
      }
    }
    return out;
  }

  async archiveSession(
    sessionId: string,
    opts?: { flush_memory?: boolean },
  ): Promise<SessionRecord> {
    const session = await this.repo.getSession(sessionId);
    if (!session) throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);

    const memCfg = this.loadedConfig.config.memory;
    const shouldFlush =
      memCfg.enabled && memCfg.scribe_on_archive && opts?.flush_memory !== false;
    if (shouldFlush && this.memoryScribe) {
      await this.memoryScribe
        .enqueueSessionTail({
          sessionId: session.id,
          conversationId: session.conversation_id,
          trigger: "archive",
        })
        .catch((err) => {
          console.warn(`[archiveSession] failed to enqueue scribe job for ${sessionId}:`, err);
        });
    }

    const conv = await this.harness.conversation(
      Number(session.conversation_id) as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (conv) {
      await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
    }
    await this.stdioMcp.stopForSession(sessionId).catch(() => {});
    await this.sandboxManager.destroy(sessionId, "session_archived").catch(() => {});
    await this.repo.abortPendingInteractionsForSession(sessionId);
    await this.repo.updateSessionStatus(sessionId, "archived");
    await this.projector.emitPersisted(sessionId, "session.status_archived", {});
    await this.projector.detachSession(sessionId);

    return (await this.repo.getSession(sessionId))!;
  }

  async deleteSession(
    sessionId: string,
    opts?: { flush_memory?: boolean },
  ): Promise<void> {
    const session = await this.repo.getSession(sessionId);
    if (!session) throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);

    const memCfg = this.loadedConfig.config.memory;
    // Default flush_memory=true unless explicitly disabled (?flush_memory=false)
    const shouldFlush = memCfg.enabled && opts?.flush_memory !== false;
    if (shouldFlush && this.memoryScribe) {
      await this.memoryScribe
        .enqueueSessionTail({
          sessionId: session.id,
          conversationId: session.conversation_id,
          trigger: "delete",
        })
        .catch((err) => {
          console.warn(`[deleteSession] failed to enqueue scribe job for ${sessionId}:`, err);
        });
    }

    const conv = await this.harness.conversation(
      Number(session.conversation_id) as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (conv) {
      await conv.abort(BACKGROUND_CONTEXT).catch(() => {});
    }
    await this.stdioMcp.stopForSession(sessionId).catch(() => {});
    await this.sandboxManager.destroy(sessionId, "session_deleted").catch(() => {});
    await this.projector.detachSession(sessionId);
    fs.rmSync(session.workspace_dir, { recursive: true, force: true });
    fs.rmSync(session.home_dir, { recursive: true, force: true });
    await this.repo.deleteSession(sessionId);
  }

  // ==================== Session Upstream Events ====================

  async handleUpstreamEvent(
    sessionId: string,
    body: {
      type: "user.message" | "user.interrupt" | "user.custom_tool_result" | "user.tool_confirmation";
      request_id?: string;
      payload?: Record<string, unknown>;
      // Allow flat fields as convenience in addition to nested payload
      content?: string;
      mode?: "normal" | "steer" | "follow_up";
      attachments?: Array<{
        type: "image" | "file";
        mime_type?: string;
        data_base64?: string;
        file_id?: string;
        filename?: string;
      }>;
      model_tier?: ModelTier;
      model_ref?: string;
      tool_use_id?: string;
      is_error?: boolean;
      decision?: "allow" | "deny";
      reason?: string;
    },
  ): Promise<{
    httpStatus: number;
    body: Record<string, unknown>;
  }> {
    const session = await this.repo.getSession(sessionId);
    if (!session) {
      throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }
    if (session.status === "archived") {
      throw new DomainError(409, "SESSION_ARCHIVED", `Session is archived: ${sessionId}`);
    }

    const p = { ...(body.payload ?? {}), ...body };

    // Request-level idempotency check
    if (body.request_id) {
      const existing = await this.repo.getEventByRequestId(sessionId, body.request_id);
      if (existing) {
        return {
          httpStatus: 200,
          body: { event: existing, duplicate: true },
        };
      }
    }

    const conv = await this.harness.conversation(
      Number(session.conversation_id) as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (!conv) {
      throw new DomainError(500, "CONVERSATION_MISSING", "Underlying conversation not found");
    }

    switch (body.type) {
      case "user.message": {
        const textContent = typeof p.content === "string" ? p.content : "";
        const attachments = Array.isArray(p.attachments) ? p.attachments : [];
        const mode = p.mode ?? "normal";

        // Optional mid-session model switch (PRD FR-6) — resync compaction settings for the target model
        if (p.model_tier || p.model_ref) {
          const currentAgent = await conv.agent(BACKGROUND_CONTEXT);
          const effectiveModelRef =
            p.model_ref ??
            (currentAgent.model
              ? `${currentAgent.model.provider}/${currentAgent.model.modelId}`
              : undefined);
          const route = this.modelRouter.resolve({
            model_tier: p.model_tier,
            model_ref: effectiveModelRef,
          });
          const agentVer = await this.repo.getAgentVersion(session.agent_id, session.agent_version);
          const compaction = this.modelRouter.buildCompactionSettings(
            this.loadedConfig.config.compaction,
            this.resolveCompactionOverride(agentVer, session.overrides),
            route.modelRef,
          );
          const change: AgentChange = {
            model: route.modelRef,
            thinkingLevel: p.model_tier ? route.thinkingLevel : currentAgent.thinkingLevel,
            compaction,
          };
          await conv.configure(change, BACKGROUND_CONTEXT);
        }

        const resolvedAgent = await conv.agent(BACKGROUND_CONTEXT);
        const currentModelRef = resolvedAgent.model;
        const modelContent: Array<
          | { type: "text"; text: string }
          | { type: "image"; data: string; mimeType: string }
        > = [];
        const nonImageHints: string[] = [];
        const attachedFileIds: string[] = [];

        for (const att of attachments) {
          if (att.type === "image") {
            if (currentModelRef && !this.modelRouter.supportsVision(currentModelRef)) {
              throw new DomainError(
                400,
                "UNSUPPORTED_ATTACHMENT",
                `Model ${currentModelRef.provider}/${currentModelRef.modelId} does not support image attachments`,
              );
            }
            let base64Data = att.data_base64;
            let mimeType = att.mime_type ?? "image/png";
            let resolvedFilename = att.filename ?? "image";
            if (att.file_id) {
              const fileRec = await this.repo.getFile(att.file_id);
              if (!fileRec) {
                throw new DomainError(404, "FILE_NOT_FOUND", `Attachment file not found: ${att.file_id}`);
              }
              if (!base64Data) {
                base64Data = fs.readFileSync(fileRec.storage_path).toString("base64");
              }
              mimeType = fileRec.mime_type;
              resolvedFilename = att.filename ?? fileRec.filename;
              attachedFileIds.push(att.file_id);
              nonImageHints.push(
                `[Attached image file_id=${att.file_id} filename=${resolvedFilename}]`,
              );
            }
            if (!base64Data) {
              throw new DomainError(400, "INVALID_ATTACHMENT", "Image attachment requires data_base64 or file_id");
            }
            modelContent.push({ type: "image", data: base64Data, mimeType });
          } else {
            // Non-image attachments are written to workspace/inputs/ with path hint (0 container startup)
            const inputsDir = path.join(session.workspace_dir, "inputs");
            fs.mkdirSync(inputsDir, { recursive: true });
            let targetName = att.filename ?? `attachment_${Date.now()}`;
            if (att.file_id) {
              const fileRec = await this.repo.getFile(att.file_id);
              if (!fileRec) {
                throw new DomainError(404, "FILE_NOT_FOUND", `Attachment file not found: ${att.file_id}`);
              }
              targetName = path.basename(att.filename ?? fileRec.filename);
              fs.copyFileSync(fileRec.storage_path, path.join(inputsDir, targetName));
              attachedFileIds.push(att.file_id);
              nonImageHints.push(
                `[Attached file file_id=${att.file_id} available at /workspace/inputs/${targetName}]`,
              );
            } else if (att.data_base64) {
              targetName = path.basename(targetName);
              fs.writeFileSync(
                path.join(inputsDir, targetName),
                Buffer.from(att.data_base64, "base64"),
              );
              nonImageHints.push(`[Attached file available at /workspace/inputs/${targetName}]`);
            }
          }
        }

        const fullText = [textContent, ...nonImageHints].filter(Boolean).join("\n\n");
        if (fullText) {
          modelContent.unshift({ type: "text", text: fullText });
        }
        if (modelContent.length === 0) {
          throw new DomainError(400, "EMPTY_MESSAGE", "user.message requires non-empty content or attachments");
        }

        const { event } = await this.repo.appendEvent({
          session_id: sessionId,
          type: "user.message",
          payload: {
            content: textContent,
            mode,
            attachments_count: attachments.length,
            ...(attachedFileIds.length > 0 ? { file_ids: attachedFileIds } : {}),
          },
          request_id: body.request_id ?? null,
        });
        this.bus.publishPersisted(event);

        const whenBusy = mode === "steer" ? "steer" : "followUp";
        const submission = await conv.submit(
          {
            type: "input",
            content: modelContent.length === 1 && modelContent[0]?.type === "text"
              ? modelContent[0].text
              : modelContent,
            whenBusy,
            ...(body.request_id ? { requestId: body.request_id } : {}),
          },
          BACKGROUND_CONTEXT,
        );

        return {
          httpStatus: 202,
          body: { event, submission_id: submission.id },
        };
      }

      case "user.interrupt": {
        const { event } = await this.repo.appendEvent({
          session_id: sessionId,
          type: "user.interrupt",
          payload: {},
          request_id: body.request_id ?? null,
        });
        this.bus.publishPersisted(event);

        // Immediately kill running process group in container + abort pi-durable conversation
        await Promise.all([
          this.sandboxManager.killActiveProcesses(sessionId).catch(() => {}),
          conv.abort(BACKGROUND_CONTEXT).catch(() => {}),
        ]);
        await this.repo.abortPendingInteractionsForSession(sessionId);

        return {
          httpStatus: 202,
          body: { event, interrupted: true },
        };
      }

      case "user.custom_tool_result": {
        const toolUseId = typeof p.tool_use_id === "string" ? p.tool_use_id : "";
        if (!toolUseId) {
          throw new DomainError(400, "INVALID_EVENT", "tool_use_id is required");
        }
        const interaction = await this.repo.getPendingInteraction(toolUseId);
        if (!interaction || interaction.session_id !== sessionId || interaction.kind !== "custom_tool") {
          throw new DomainError(404, "TOOL_USE_NOT_FOUND", `Custom tool use not found: ${toolUseId}`);
        }

        const content =
          typeof p.content === "string" ? p.content : JSON.stringify(p.content ?? "");
        const isError = Boolean(p.is_error);

        const sigResult: SignalResult = await this.harness.signal(
          Number(interaction.task_id) as TaskId,
          CustomToolResultSignal,
          interaction.signal_key,
          { content, is_error: isError },
          BACKGROUND_CONTEXT,
        );

        return this.mapSignalResultToResponse(sessionId, "user.custom_tool_result", sigResult, {
          tool_use_id: toolUseId,
          content,
          is_error: isError,
        }, body.request_id);
      }

      case "user.tool_confirmation": {
        const toolUseId = typeof p.tool_use_id === "string" ? p.tool_use_id : "";
        const decision = p.decision;
        if (!toolUseId || (decision !== "allow" && decision !== "deny")) {
          throw new DomainError(400, "INVALID_EVENT", "tool_use_id and decision (allow|deny) are required");
        }
        const interaction = await this.repo.getPendingInteraction(toolUseId);
        if (
          !interaction ||
          interaction.session_id !== sessionId ||
          interaction.kind !== "tool_confirmation"
        ) {
          throw new DomainError(404, "TOOL_USE_NOT_FOUND", `Pending tool confirmation not found: ${toolUseId}`);
        }

        const sigResult: SignalResult = await this.harness.signal(
          Number(interaction.task_id) as TaskId,
          ToolConfirmationSignal,
          interaction.signal_key,
          { decision, ...(typeof p.reason === "string" ? { reason: p.reason } : {}) },
          BACKGROUND_CONTEXT,
        );

        return this.mapSignalResultToResponse(sessionId, "user.tool_confirmation", sigResult, {
          tool_use_id: toolUseId,
          decision,
          ...(typeof p.reason === "string" ? { reason: p.reason } : {}),
        }, body.request_id);
      }

      default:
        throw new DomainError(400, "UNSUPPORTED_EVENT_TYPE", `Unsupported upstream event type: ${String(body.type)}`);
    }
  }

  private async mapSignalResultToResponse(
    sessionId: string,
    eventType: "user.custom_tool_result" | "user.tool_confirmation",
    sigResult: SignalResult,
    payload: Record<string, unknown>,
    requestId?: string,
  ): Promise<{ httpStatus: number; body: Record<string, unknown> }> {
    switch (sigResult) {
      case "delivered": {
        const { event } = await this.repo.appendEvent({
          session_id: sessionId,
          type: eventType,
          payload,
          request_id: requestId ?? null,
        });
        this.bus.publishPersisted(event);
        return { httpStatus: 202, body: { event, delivered: true } };
      }
      case "duplicate":
        return { httpStatus: 200, body: { duplicate: true } };
      case "closed":
        throw new DomainError(409, "TOOL_USE_CLOSED", "Tool use already timed out, completed, or aborted");
      case "invalid":
        throw new DomainError(400, "INVALID_SIGNAL_PAYLOAD", "Invalid signal payload");
      case "not_found":
        throw new DomainError(404, "TOOL_USE_NOT_FOUND", "Target tool task not found");
    }
  }

  async getSessionEvents(sessionId: string, opts?: { after_seq?: number; limit?: number }): Promise<{
    items: PersistedEventRecord[];
    has_more: boolean;
  }> {
    const session = await this.repo.getSession(sessionId);
    if (!session) throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    return this.repo.listEvents(sessionId, opts);
  }

  /**
   * Manually triggers context compaction for an idle session.
   * Rejects archived sessions (409), concurrent compactions (409 COMPACTION_IN_PROGRESS),
   * and running/waiting_input sessions (409 SESSION_BUSY). Supports request-level idempotency.
   */
  async compactSession(
    sessionId: string,
    input?: { instructions?: string; request_id?: string },
  ): Promise<{
    httpStatus: number;
    body: {
      session_id: string;
      task_id: string;
      status: "accepted";
      duplicate?: boolean;
    };
  }> {
    const session = await this.repo.getSession(sessionId);
    if (!session) {
      throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }
    if (session.status === "archived") {
      throw new DomainError(409, "SESSION_ARCHIVED", `Session is archived: ${sessionId}`);
    }

    if (input?.request_id) {
      const existing = await this.repo.getIdempotentRequest(
        sessionId,
        "compact",
        input.request_id,
      );
      if (existing) {
        return {
          httpStatus: 200,
          body: {
            session_id: String(existing.session_id ?? sessionId),
            task_id: String(existing.task_id ?? ""),
            status: "accepted",
            duplicate: true,
          },
        };
      }
    }

    const convId = Number(session.conversation_id) as ConversationId;
    const conv = await this.harness.conversation(convId, BACKGROUND_CONTEXT);
    if (!conv) {
      throw new DomainError(500, "CONVERSATION_MISSING", "Underlying conversation not found");
    }

    const live = await this.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT);
    if (live?.compactions && live.compactions.length > 0) {
      throw new DomainError(
        409,
        "COMPACTION_IN_PROGRESS",
        "A compaction task is already running for this session",
      );
    }

    const pendingCount = await this.repo.countPendingInteractions(sessionId);
    if (
      session.status === "running" ||
      session.status === "waiting_input" ||
      Boolean(live?.run) ||
      pendingCount > 0
    ) {
      throw new DomainError(
        409,
        "SESSION_BUSY",
        "Manual compaction is only allowed while the session is idle",
      );
    }

    const trimmedInstructions =
      typeof input?.instructions === "string" && input.instructions.trim().length > 0
        ? input.instructions.trim()
        : undefined;
    const taskId = await conv.compact(trimmedInstructions, BACKGROUND_CONTEXT);

    const responseBody = {
      session_id: sessionId,
      task_id: String(taskId),
      status: "accepted" as const,
    };

    if (input?.request_id) {
      await this.repo.saveIdempotentRequest(sessionId, "compact", input.request_id, responseBody);
    }

    return {
      httpStatus: 202,
      body: responseBody,
    };
  }

  /**
   * Returns a lightweight snapshot of the session's active model, estimated context
   * utilization vs compaction thresholds, and current structured todos. Zero container startup.
   */
  async getSessionContext(sessionId: string): Promise<SessionContextSnapshot> {
    const session = await this.repo.getSession(sessionId);
    if (!session) {
      throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }

    const convId = Number(session.conversation_id) as ConversationId;
    const conv = await this.harness.conversation(convId, BACKGROUND_CONTEXT);
    if (!conv) {
      throw new DomainError(500, "CONVERSATION_MISSING", "Underlying conversation not found");
    }

    const [resolvedAgent, contextView, live, todosDoc, agentVer] = await Promise.all([
      conv.agent(BACKGROUND_CONTEXT),
      conv.context(BACKGROUND_CONTEXT),
      this.harness.snapshot(LiveDoc, convId, BACKGROUND_CONTEXT),
      this.harness.snapshot(SessionTodosDoc, convId, BACKGROUND_CONTEXT),
      this.repo.getAgentVersion(session.agent_id, session.agent_version),
    ]);

    const modelRef =
      resolvedAgent.model ??
      this.modelRouter.resolve({
        model_tier: session.overrides.model_tier ?? agentVer?.model_tier,
        model_ref: session.overrides.model_ref ?? agentVer?.model_ref,
      }).modelRef;

    const compactionOverride = this.resolveCompactionOverride(agentVer, session.overrides);
    const thresholds = this.modelRouter.resolveCompactionThresholds(
      this.loadedConfig.config.compaction,
      compactionOverride,
      modelRef,
    );

    return {
      session_id: session.id,
      model: {
        provider: modelRef.provider,
        model_id: modelRef.modelId,
        context_window: thresholds.contextWindow,
      },
      context: {
        estimated_tokens: estimateContextViewTokens(contextView),
        background_threshold_tokens: thresholds.backgroundThresholdTokens,
        blocking_threshold_tokens: thresholds.blockingThresholdTokens,
        keep_recent_tokens: thresholds.keepRecentTokens,
        compaction_enabled: thresholds.enabled,
        compacting: Boolean(live?.compactions && live.compactions.length > 0),
      },
      todos: todosDoc?.items ?? [],
    };
  }

  async getGlobalUsage() {
    return this.harness.usage(BACKGROUND_CONTEXT);
  }

  // ==================== Family Long-Term Memory API ====================

  async getMemoryOverview() {
    const today = new Date().toISOString().slice(0, 10);
    const in30Days = new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
    const [
      entities,
      relations,
      redlines,
      pendingProposalsCount,
      upcomingReminders,
      autoLogs,
      outbox,
      graphHealth,
      dreamingRuns,
      pendingScribeJobs,
    ] = await Promise.all([
      this.memoryRepo.listEntities(),
      this.memoryRepo.listRelations({ status: "active" }),
      this.memoryRepo.listFacts({ status: "active", redline_only: true }),
      this.memoryRepo.countPendingProposals(),
      this.memoryRepo.listReminders({ status: "active", due_before: in30Days, limit: 50 }),
      this.memoryRepo.listAutoLogs({ limit: 30 }),
      this.memoryRepo.getOutboxStats(),
      this.memoryClient.health(),
      this.memoryRepo.listDreamingRuns(5),
      this.memoryRepo.listScribeJobs({ status: "pending", limit: 50 }),
    ]);

    return {
      enabled: this.loadedConfig.config.memory.enabled,
      auto_commit_l0: this.loadedConfig.config.memory.auto_commit_l0,
      dreaming_enabled: this.loadedConfig.config.memory.dreaming_enabled,
      dreaming_hour_local: this.loadedConfig.config.memory.dreaming_hour_local,
      latest_dreaming_run: dreamingRuns[0] ?? null,
      scribe_jobs_pending: pendingScribeJobs.length,
      today,
      entities,
      relations,
      redlines,
      pending_proposals_count: pendingProposalsCount,
      upcoming_reminders: upcomingReminders,
      recent_auto_logs: autoLogs,
      outbox,
      graph_health: graphHealth,
    };
  }

  async resolveMemoryProposal(
    proposalId: string,
    input: {
      decision: "approve" | "edit_approve" | "reject" | "clarify";
      edited_payload?: Record<string, unknown>;
      edited_title?: string;
      edited_summary?: string;
      target_entity_id?: string | null;
      resolution_note?: string;
    },
  ): Promise<ResolveProposalResult> {
    const result = await this.memoryRepo.resolveProposal(proposalId, input);
    if (!result) {
      throw new DomainError(404, "PROPOSAL_NOT_FOUND", `Memory proposal not found: ${proposalId}`);
    }

    const session = result.proposal.session_id
      ? await this.repo.getSession(result.proposal.session_id)
      : undefined;
    if (session && session.status !== "archived") {
      await this.projector.emitPersisted(
        session.id,
        "memory.proposal_resolved",
        {
          proposal_id: result.proposal.id,
          batch_id: result.proposal.batch_id,
          status: result.proposal.status,
          decision: input.decision,
          applied: result.applied ?? null,
        },
        { sourceKey: `mem_prp_res:${result.proposal.id}:${result.proposal.status}` },
      );
    }

    if (result.applied && this.memoryClient.isEnabled()) {
      void this.memoryOutbox.flushOnce().catch(() => {});
    }

    return result;
  }

  async batchResolveMemoryProposals(input: {
    proposal_ids?: string[];
    batch_id?: string;
    decision: "approve" | "reject";
    resolution_note?: string;
  }): Promise<{ resolved: ResolveProposalResult[]; count: number }> {
    let ids = input.proposal_ids ?? [];
    if (ids.length === 0 && input.batch_id) {
      const batch = await this.memoryRepo.listProposals({
        batch_id: input.batch_id,
        status: "pending",
      });
      ids = batch.map((p) => p.id);
    }
    const resolved: ResolveProposalResult[] = [];
    for (const id of ids) {
      const res = await this.resolveMemoryProposal(id, {
        decision: input.decision,
        resolution_note: input.resolution_note,
      });
      resolved.push(res);
    }
    return { resolved, count: resolved.length };
  }

  async revertMemoryAutoLog(logId: string) {
    const result = await this.memoryRepo.revertAutoLog(logId);
    if (!result) {
      throw new DomainError(404, "AUTO_LOG_NOT_FOUND", `Auto memory log not found: ${logId}`);
    }
    const session = result.log.session_id
      ? await this.repo.getSession(result.log.session_id)
      : undefined;
    if (session && session.status !== "archived") {
      await this.projector.emitPersisted(
        session.id,
        "memory.auto_reverted",
        {
          auto_log_id: result.log.id,
          graphiti_episode_id: result.log.graphiti_episode_id,
        },
        { sourceKey: `mem_auto_rev:${result.log.id}` },
      );
    }
    if (result.outbox_id && this.memoryClient.isEnabled()) {
      void this.memoryOutbox.flushOnce().catch(() => {});
    }
    return result.log;
  }

  async scribeSessionMemory(sessionId: string): Promise<{
    session_id: string;
    skipped: boolean;
    reason?: string;
    job: MemoryScribeJobRecord | null;
    proposals: MemoryProposalRecord[];
    auto_saved: MemoryAutoLogRecord[];
  }> {
    const session = await this.repo.getSession(sessionId);
    if (!session) {
      throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);
    }

    const beforeProposals = new Set(
      (await this.memoryRepo.listProposals({ session_id: sessionId, limit: 500 })).map((p) => p.id),
    );
    const beforeAutoLogs = new Set(
      (await this.memoryRepo.listAutoLogs({ session_id: sessionId, limit: 200 })).map((l) => l.id),
    );

    const enqueued = await this.memoryScribe.enqueueSessionTail({
      sessionId: session.id,
      conversationId: session.conversation_id,
      trigger: "manual",
      skipEnabledCheck: true,
    });
    if (!enqueued) {
      return {
        session_id: sessionId,
        skipped: true,
        reason: "no_new_dialogue",
        job: null,
        proposals: [],
        auto_saved: [],
      };
    }

    const settled = await this.memoryScribe.waitForJob(
      enqueued.job.id,
      this.loadedConfig.config.memory.scribe_timeout_ms + 15_000,
    );

    const newProposals = (
      await this.memoryRepo.listProposals({ session_id: sessionId, limit: 500 })
    ).filter((p) => !beforeProposals.has(p.id));
    const newAutoLogs = (
      await this.memoryRepo.listAutoLogs({ session_id: sessionId, limit: 200 })
    ).filter((l) => !beforeAutoLogs.has(l.id));

    return {
      session_id: sessionId,
      skipped: settled.status === "skipped",
      ...(settled.result.skipped_reason ? { reason: settled.result.skipped_reason } : {}),
      job: settled,
      proposals: newProposals,
      auto_saved: newAutoLogs,
    };
  }

  /** Backwards-compatible alias for `/v1/sessions/:id/distill` */
  async distillSessionMemory(sessionId: string) {
    return this.scribeSessionMemory(sessionId);
  }

  async runMemoryDreaming(opts?: {
    trigger?: "scheduled" | "catchup" | "manual";
    idleMinAgeMs?: number;
    now?: number;
  }): Promise<DreamingRunOutcome> {
    return this.memoryDreaming.runDreaming(opts);
  }

  async listMemoryDreamingRuns(limit = 20) {
    return this.memoryRepo.listDreamingRuns(limit);
  }

  async exportMemoryMarkdown(entityId: string, format: ExportFormat = "medical_brief") {
    const exported = await exportMemberMarkdown(this.memoryRepo, entityId, format);
    if (!exported) {
      throw new DomainError(404, "ENTITY_NOT_FOUND", `Memory entity not found: ${entityId}`);
    }
    return exported;
  }

  async rebuildMemoryGraph() {
    if (!this.memoryClient.isEnabled()) {
      throw new DomainError(400, "MEMORY_DISABLED", "Memory service is disabled");
    }
    const [episodes, roster] = await Promise.all([
      this.memoryRepo.buildRebuildEpisodes(),
      this.memoryRepo.buildEntityRoster(),
    ]);
    return this.memoryClient.rebuild({ episodes, entity_roster: roster });
  }

  // ==================== Maintenance: Backup & Retention ====================

  private startDailyBackupAndCleanup(): void {
    const DAY_MS = 24 * 60 * 60 * 1000;
    this.backupTimer = setInterval(() => {
      void this.runMaintenance().catch(() => {});
    }, DAY_MS);
    this.backupTimer.unref();
  }

  async runMaintenance(): Promise<void> {
    // 1. Clean expired archived session workspaces
    const retentionMs = this.loadedConfig.config.sandbox.workspace_retention_days * 24 * 60 * 60 * 1000;
    const expired = await this.repo.listExpiredArchivedSessions(Date.now() - retentionMs);
    for (const s of expired) {
      fs.rmSync(s.workspace_dir, { recursive: true, force: true });
      fs.rmSync(s.home_dir, { recursive: true, force: true });
    }

    // 2. Online SQLite backup snapshot
    const dateStamp = new Date().toISOString().slice(0, 10);
    const backupFile = path.join(
      this.loadedConfig.dataDir,
      "backups",
      `harness-${dateStamp}.sqlite`,
    );
    try {
      await this.sqlite.db.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`);
    } catch {
      // Fallback if backup file already exists today
    }

    // 3. Portable Family Memory Ledger JSON snapshot (enables deterministic Graphiti rebuild)
    try {
      const [episodes, roster] = await Promise.all([
        this.memoryRepo.buildRebuildEpisodes(),
        this.memoryRepo.buildEntityRoster(),
      ]);
      const memSnapshotFile = path.join(
        this.loadedConfig.dataDir,
        "backups",
        `family-memory-ledger-${dateStamp}.json`,
      );
      fs.writeFileSync(
        memSnapshotFile,
        JSON.stringify(
          {
            exported_at: new Date().toISOString(),
            entity_roster: roster,
            episodes,
          },
          null,
          2,
        ),
        "utf8",
      );
    } catch {
      // Best-effort JSON snapshot
    }
  }

  async close(): Promise<void> {
    if (this.backupTimer) {
      clearInterval(this.backupTimer);
      this.backupTimer = null;
    }
    this.memoryDreaming?.stop();
    this.memoryScribe?.stop();
    this.memoryOutbox?.stop();
    await this.projector.detachAll();
    await this.sandboxManager.shutdownAll();
    await this.harness.close(BACKGROUND_CONTEXT);
    await this.sqlite.close();
  }
}
