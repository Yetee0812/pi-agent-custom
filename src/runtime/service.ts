import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Models } from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  section,
  type AgentChange,
  type ConversationId,
  type Extension,
  type HarnessSettings,
  type Registry,
  type SignalResult,
  type TaskId,
} from "@earendil-works/pi-durable";
import { createCodingTools } from "@earendil-works/pi-durable/tools";
import type { LoadedConfig } from "../config/loader.js";
import { ModelTierRouter } from "../models/router.js";
import { DockerClient } from "../sandbox/docker.js";
import { EnvironmentBuilder, validateEnvVars } from "../sandbox/env-builder.js";
import { LazyDockerExecutionEnv } from "../sandbox/execution-env.js";
import { LazySandboxManager } from "../sandbox/manager.js";
import { encryptSecret } from "../store/crypto.js";
import { MemoryService } from "../memory/service.js";
import { buildMemoryToolsExtension, MEMORY_TOOL_NAMES } from "../memory/agent-tools.js";
import { DialogFactSaver } from "../memory/agent-facts.js";
import {
  GatewayEntityAliasNormalizer,
  GatewayTextConflictJudge,
  unavailableTextConflictJudge,
  type TextConflictJudge,
} from "../memory/llm-judge.js";
import {
  GatewayReportExtractor,
  unavailableReportExtractor,
  type ReportExtractor,
} from "../memory/report-extract.js";
import {
  ADD_MEMBER_SKILL,
  buildPaSystemPrompt,
  formatInjectionBundle,
  PA_AGENT_BASE_PROMPT,
  PA_AGENT_NAME,
} from "../memory/pa-prompt.js";
import type { AgentSessionScope } from "../memory/types.js";
import { openSharedSqlite, type SharedSqliteBundle } from "../store/database.js";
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
  ModelTier,
  MultiagentConfig,
  PermissionPolicy,
  PersistedEventRecord,
  SessionOverrides,
  SessionRecord,
  SessionResourceMount,
  SkillDefinition,
} from "../store/types.js";
import {
  createGlobTool,
  createGrepTool,
  createListDirTool,
} from "../tools/builtin/sandbox-extra.js";
import { createTodoWriteTool } from "../tools/builtin/todo-write.js";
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

export interface RuntimeOptions {
  loadedConfig: LoadedConfig;
  customModels?: Models;
  dockerClient?: DockerClient;
  skipOrphanRecovery?: boolean;
  skipReaper?: boolean;
}

export class HarnessRuntimeService {
  readonly loadedConfig: LoadedConfig;
  readonly sqlite!: SharedSqliteBundle;
  readonly repo!: ControlPlaneRepository;
  readonly memory!: MemoryService;
  /** PA 健康 Agent 种子 ID（init 时按名字创建或复用；为 null 表示种子失败）。 */
  private paHealthAgentId: string | null = null;
  private paHealthEnvId: string | null = null;
  /** 对话事实落库（memory_save_fact / memory_link_feedback 背后的逻辑）。 */
  memoryFacts!: DialogFactSaver;
  /** 冲突判定器；测试注入 faux provider 时降级为永远低置信（一律交回用户）。 */
  memoryJudge!: TextConflictJudge;
  /** 体检报告识别提取（图片/文字 → 化验项）；测试环境降级为不可用。 */
  reportExtractor!: ReportExtractor;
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
  private readonly registeredDynamicExtensions = new Map<string, Extension>();
  private backupTimer: NodeJS.Timeout | null = null;
  private nightlyTimer: NodeJS.Timeout | null = null;

  private constructor(options: RuntimeOptions) {
    this.loadedConfig = options.loadedConfig;
    this.docker = options.dockerClient ?? new DockerClient();
    this.modelRouter = new ModelTierRouter(options.loadedConfig.config, options.customModels);
    this.webSearch = new WebSearchService(options.loadedConfig.config.tools.web_search);
    this.webFetch = new WebFetchService(options.loadedConfig.config.tools.web_fetch);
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

    const memory = new MemoryService(sqlite.db, {
      filesDir: path.join(this.loadedConfig.dataDir, "memory-files"),
    });
    (this as { memory: MemoryService }).memory = memory;
    // 启动兜底对账（写入即入库的队列在重启后会丢）：Milvus 未配置/不可达时内部静默跳过。
    void memory.care.reconcileVectors().catch(() => {});
    const memoryJudge: TextConflictJudge = options.customModels
      ? unavailableTextConflictJudge()
      : new GatewayTextConflictJudge();
    const memoryFacts = new DialogFactSaver({
      health: memory.store,
      assertAccess: (scope) => memory.assertAccess(scope),
      judge: memoryJudge,
      // 写入侧语义候选预筛（方案 B）：Milvus 可用时新事实向量检索补候选；
      // customModels（单测/离线环境）跳过。失败返回空，落库降级纯时间窗。
      semanticSearch: options.customModels ? undefined : (q) => memory.semanticCandidates(q),
      // 写入侧别名学习：与判定器同一网关配置，测试环境（customModels）跳过。
      aliasNormalizer: options.customModels
        ? undefined
        : process.env.DEEPSEEK_API_KEY
          ? new GatewayEntityAliasNormalizer()
          : undefined,
    });
    this.memoryJudge = memoryJudge;
    this.memoryFacts = memoryFacts;
    const memoryExtractor = options.customModels
      ? unavailableReportExtractor()
      : new GatewayReportExtractor();
    this.reportExtractor = memoryExtractor;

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

    // Install base extensions in registry
    this.installCoreExtensions();

    // PA 健康 Agent 种子（失败不阻塞启动；创建会话时会报 PA_AGENT_NOT_READY）
    try {
      await this.ensurePaHealthBootstrap();
    } catch (err) {
      console.warn("[pa] agent bootstrap failed:", err);
    }

    // Re-hydrate dynamic extensions for existing active sessions (custom tools, MCP, skills, multiagent)
    const activeSessions = await repo.listActiveSessions();
    for (const s of activeSessions) {
      await this.ensureSessionExtensionsRegistered(s);
    }

    const settings: HarnessSettings = {
      retry: { enabled: true, maxRetries: 3, baseDelayMs: 1_000 },
      compaction: this.modelRouter.buildCompactionSettings(cfg.compaction),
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

    const projector = new EventProjector(harness, repo, this.bus, (sessionId, conversationId, text) => {
      void this.captureL0Turn(sessionId, conversationId, "assistant", text).catch(() => {});
    });
    (this as { projector: EventProjector }).projector = projector;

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

    // Resume unfinished durable tasks
    harness.resume();

    if (!options.skipReaper) {
      sandboxManager.startReaper(10_000);
      this.startDailyBackupAndCleanup();
      this.nightlyTimer = setInterval(() => {
        void this.memory.care.runNightlyIfDue(Date.now()).catch(() => {});
      }, 30_000);
      this.nightlyTimer.unref();
    }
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

    // 3. Brain-side built-in tools (web_search, web_fetch, todo_write)
    this.registry.install(
      defineExtension({
        name: "harness.brain-tools",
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
          // PA 必传块（方案 §1-6/§6.3）：短画像 + 第一层关键槽 + Pin 三格，每轮随上下文注入，不经 LLM 选路。
          section("memory_bundle", async (input) => {
            const session = await this.resolveSessionForConversation(String(input.conversationId));
            if (!session || !this.paHealthAgentId || session.agent_id !== this.paHealthAgentId) return undefined;
            const scope = await this.memory.store.getAgentSession(session.id);
            if (!scope) return undefined;
            const bundle = await this.memory.care.injectionBundle({
              operator_id: scope.operator_id,
              family_id: scope.family_id,
              member_id: scope.member_id,
              matter_id: scope.matter_id,
            });
            return formatInjectionBundle(bundle);
          }),
        ],
      }),
    );

    // 5. Core hooks (permission confirmation gate + large output offloading)
    this.registry.install(
      createCoreHooksExtension({
        repo: this.repo,
        offloading: this.loadedConfig.config.offloading,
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
      }),
    );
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
    const builtinTools = input.builtin_tools ?? ["bash", "read", "write", "edit", "grep", "glob", "list_dir", "todo_write"];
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

  // ==================== PA 健康 Agent（对话式记忆） ====================

  /** PA 健康 Agent 与默认环境的种子；按名字存在则复用。失败由 init 记 WARN。 */
  private async ensurePaHealthBootstrap(): Promise<void> {
    const agents = await this.repo.listAgents({ limit: 100 });
    const existing = agents.items.find((a) => a.name === PA_AGENT_NAME);
    if (existing) {
      this.paHealthAgentId = existing.id;
      // add_member skill 补挂：agent 版本里没有时升一版，并把未归档会话指到新版本（老会话也能用新 skill）。
      const currentVer = await this.repo.getAgentVersion(existing.id, existing.latest_version);
      if (currentVer && !currentVer.skills.some((s) => s.name === ADD_MEMBER_SKILL.name)) {
        const nextVer = await this.createAgentVersion(existing.id, {
          skills: [...currentVer.skills, ADD_MEMBER_SKILL],
        });
        for (const session of await this.repo.listActiveSessions()) {
          if (session.agent_id === existing.id) {
            await this.repo.updateSessionAgentVersion(session.id, nextVer.version);
          }
        }
      }
    } else {
      const agent = await this.createAgent({
        name: PA_AGENT_NAME,
        model_tier: "pro",
        system_prompt: PA_AGENT_BASE_PROMPT,
        builtin_tools: [],
        skills: [ADD_MEMBER_SKILL],
      });
      this.paHealthAgentId = agent.id;
    }
    const envs = await this.repo.listEnvironments({ limit: 100 });
    const env = envs.items.find((e) => e.name === "pa-health");
    if (env) {
      this.paHealthEnvId = env.id;
    } else {
      const created = await this.createEnvironment({ name: "pa-health" });
      this.paHealthEnvId = created.id;
    }
  }

  /** 为健康对话创建或复用 PA Agent 会话，并把会话绑定到记忆范围（权限随绑定走）。 */
  async createMemorySession(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id?: string | null;
    force_new?: boolean;
  }): Promise<{ session_id: string; agent_id: string; reused: boolean }> {
    if (!this.paHealthAgentId || !this.paHealthEnvId) {
      throw new DomainError(503, "PA_AGENT_NOT_READY", "PA 健康 Agent 尚未初始化完成，请稍后重试");
    }
    await this.memory.assertAccess({
      operator_id: input.operator_id,
      family_id: input.family_id,
      member_id: input.member_id,
      matter_id: input.matter_id ?? undefined,
    });
    const member = await this.memory.repo.getMember(input.member_id);
    if (!member || member.family_id !== input.family_id) {
      throw new DomainError(404, "MEMBER_NOT_FOUND", "成员不存在或不属于当前家庭");
    }
    let matterTitle: string | null = null;
    let matterGoal = "";
    let matterNext = "";
    if (input.matter_id) {
      const matter = await this.memory.store.getMatterDetail(input.matter_id);
      if (!matter || matter.family_id !== input.family_id || matter.member_id !== input.member_id) {
        throw new DomainError(404, "MATTER_NOT_FOUND", "健康事项不存在或不属于当前成员");
      }
      matterTitle = matter.title;
      matterGoal = matter.goal ?? "";
      matterNext = matter.next_step ?? "";
    }
    const matterId = input.matter_id ?? null;
    if (!input.force_new) {
      const existing = await this.memory.store.listAgentSessions({
        operator_id: input.operator_id,
        family_id: input.family_id,
        member_id: input.member_id,
        matter_id: matterId,
      });
      for (const row of existing) {
        const session = await this.repo.getSession(row.session_id);
        if (session && session.status !== "archived") {
          return { session_id: session.id, agent_id: session.agent_id, reused: true };
        }
      }
    }
    const profileRow = await this.memory.store.getMemberProfile(input.member_id);
    const session = await this.createSession({
      agent_id: this.paHealthAgentId,
      environment_id: this.paHealthEnvId,
      overrides: {
        system_prompt: buildPaSystemPrompt({
          memberName: member.name,
          profile: profileRow?.profile ?? "",
          allergies: profileRow?.allergies ?? "",
          chronic: profileRow?.chronic ?? "",
          taboo: profileRow?.taboo ?? "",
          medications: profileRow?.medications ?? "",
          matterTitle,
          matterGoal,
          matterNext,
        }),
        model_tier: "pro",
        builtin_tools: [],
      },
    });
    await this.memory.store.upsertAgentSession({
      session_id: session.id,
      operator_id: input.operator_id,
      family_id: input.family_id,
      member_id: input.member_id,
      matter_id: matterId,
    });
    return { session_id: session.id, agent_id: session.agent_id, reused: false };
  }

  /** PA 健康对话：列出成员下未归档的 Agent 会话（含事项标题，供会话列表 UI），按创建时间倒序。 */
  async listMemorySessions(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
  }): Promise<{
    items: Array<{
      session_id: string;
      matter_id: string | null;
      matter_title: string | null;
      status: string;
      created_at: number;
    }>;
  }> {
    await this.memory.assertAccess({
      operator_id: input.operator_id,
      family_id: input.family_id,
      member_id: input.member_id,
    });
    const rows = await this.memory.store.listMemberAgentSessions(input);
    const items: Array<{
      session_id: string;
      matter_id: string | null;
      matter_title: string | null;
      status: string;
      created_at: number;
    }> = [];
    for (const row of rows) {
      const session = await this.repo.getSession(row.session_id);
      if (!session || session.status === "archived") continue;
      const matter = row.matter_id ? await this.memory.store.getMatterDetail(row.matter_id) : null;
      items.push({
        session_id: row.session_id,
        matter_id: row.matter_id,
        matter_title: matter?.title ?? null,
        status: session.status,
        created_at: row.created_at,
      });
      if (items.length >= 30) break;
    }
    return { items };
  }

  /** memory_request_choice 发起：置 waiting_input 并广播 custom_tool_use 事件（UI 出卡片）。 */
  private async emitChoiceRequest(info: {
    sessionId: string;
    conversationId: string;
    taskId: string;
    toolUseId: string;
    toolName: string;
    input: Record<string, unknown>;
    deadlineMs: number;
  }): Promise<void> {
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
      { sourceKey: "custom_req:" + info.toolUseId },
    );
    await this.projector.emitPersisted(info.sessionId, "session.status_waiting_input", {
      reason: "custom_tool",
      tool_use_id: info.toolUseId,
    });
  }

  /** memory_request_choice 结算：没有其余挂起交互时恢复 running。 */
  private async emitChoiceSettled(info: {
    sessionId: string;
    toolUseId: string;
    status: "resolved" | "expired" | "aborted";
  }): Promise<void> {
    const remaining = await this.repo.countPendingInteractions(info.sessionId);
    if (remaining === 0 && info.status === "resolved") {
      await this.repo.updateSessionStatus(info.sessionId, "running");
    }
  }

  /** L0 原文层（方案 §2.1）：PA 会话每轮对话原文落库，只作原料与溯源，不进真值召回。 */
  private async captureL0Turn(
    sessionId: string,
    conversationId: string,
    role: "user" | "assistant",
    text: string,
  ): Promise<void> {
    const trimmed = text.trim();
    if (!trimmed) return;
    const session = await this.repo.getSession(sessionId);
    if (!session || !this.paHealthAgentId || session.agent_id !== this.paHealthAgentId) return;
    const scope = await this.memory.store.getAgentSession(sessionId);
    if (!scope) return;
    await this.memory.store.insertL0Turn({
      session_id: sessionId,
      conversation_id: conversationId || String(session.conversation_id),
      family_id: scope.family_id,
      member_id: scope.member_id,
      matter_id: scope.matter_id,
      role,
      text: trimmed.slice(0, 4000),
    });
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

    // PA 健康 Agent：挂记忆工具（范围在 createMemorySession 时写入 mem_agent_sessions）
    if (this.paHealthAgentId && agentVer.agent_id === this.paHealthAgentId) {
      const memoryExtName = `harness.memory.${sessionId}`;
      let memoryExt = this.registeredDynamicExtensions.get(memoryExtName);
      if (!memoryExt) {
        memoryExt = buildMemoryToolsExtension(memoryExtName, {
          memory: this.memory,
          facts: this.memoryFacts,
          repo: this.repo,
          callbacks: {
            resolveSessionId: async (convId) => (await this.resolveSessionForConversation(convId))?.id,
            getScope: async (sid) => (await this.memory.store.getAgentSession(sid)) ?? undefined,
            onChoiceRequested: (info) => this.emitChoiceRequest(info),
            onChoiceSettled: (info) => this.emitChoiceSettled(info),
          },
        });
        this.registry.install(memoryExt);
        this.registeredDynamicExtensions.set(memoryExtName, memoryExt);
      }
      extensions.push(memoryExt);
      for (const name of MEMORY_TOOL_NAMES) enabledToolNames.add(name);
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
      overrides.compaction ?? agentVer.compaction,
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

  private resolveToolObjects(extensions: Extension[], enabledNames: Set<string>) {
    const out = [];
    for (const ext of extensions) {
      for (const tool of ext.tools ?? []) {
        if (enabledNames.has(tool.name)) out.push(tool);
      }
    }
    return out;
  }

  async archiveSession(sessionId: string): Promise<SessionRecord> {
    const session = await this.repo.getSession(sessionId);
    if (!session) throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);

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

  async deleteSession(sessionId: string): Promise<void> {
    const session = await this.repo.getSession(sessionId);
    if (!session) throw new DomainError(404, "SESSION_NOT_FOUND", `Session not found: ${sessionId}`);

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

        // 会话配置同步（幂等）：会话创建后新加的工具/skill（如 PA member 工具）在这里补进对话。
        // 工具列表在会话创建时快照，不主动同步的话老会话永远拿不到新工具；只在空闲时同步避免和运行中任务竞态。
        if (session.status === "idle") {
          const currentAgentVer = await this.repo.getAgentVersion(session.agent_id, session.agent_version);
          if (currentAgentVer) {
            const synced = this.prepareConversationConfig(sessionId, currentAgentVer, session.overrides);
            await conv
              .configure(
                {
                  extensions: synced.extensions,
                  tools: this.resolveToolObjects(synced.extensions, synced.enabledToolNames),
                  instructions: synced.instructions,
                },
                BACKGROUND_CONTEXT,
              )
              .catch(() => {});
          }
        }

        // Optional mid-session model switch (PRD FR-6)
        if (p.model_tier || p.model_ref) {
          const route = this.modelRouter.resolve({
            model_tier: p.model_tier,
            model_ref: p.model_ref,
          });
          const change: AgentChange = {
            model: route.modelRef,
            thinkingLevel: route.thinkingLevel,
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
        const attachmentNames: string[] = [];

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
            let displayName = att.filename ?? "图片";
            if (!base64Data && att.file_id) {
              const fileRec = await this.repo.getFile(att.file_id);
              if (!fileRec) {
                throw new DomainError(404, "FILE_NOT_FOUND", `Attachment file not found: ${att.file_id}`);
              }
              base64Data = fs.readFileSync(fileRec.storage_path).toString("base64");
              mimeType = fileRec.mime_type;
              if (!att.filename) displayName = fileRec.filename;
            }
            if (!base64Data) {
              throw new DomainError(400, "INVALID_ATTACHMENT", "Image attachment requires data_base64 or file_id");
            }
            modelContent.push({ type: "image", data: base64Data, mimeType });
            attachmentNames.push(displayName);
          } else {
            // Non-image attachments are written to workspace/inputs/ with path hint (0 container startup)
            const inputsDir = path.join(session.workspace_dir, "inputs");
            fs.mkdirSync(inputsDir, { recursive: true });
            let targetName = att.filename ?? `attachment_${Date.now()}`;
            let displayName = att.filename ?? "附件";
            if (att.file_id) {
              const fileRec = await this.repo.getFile(att.file_id);
              if (!fileRec) {
                throw new DomainError(404, "FILE_NOT_FOUND", `Attachment file not found: ${att.file_id}`);
              }
              targetName = path.basename(att.filename ?? fileRec.filename);
              if (!att.filename) displayName = fileRec.filename;
              fs.copyFileSync(fileRec.storage_path, path.join(inputsDir, targetName));
            } else if (att.data_base64) {
              targetName = path.basename(targetName);
              fs.writeFileSync(
                path.join(inputsDir, targetName),
                Buffer.from(att.data_base64, "base64"),
              );
            }
            nonImageHints.push(`[Attached file available at /workspace/inputs/${targetName}]`);
            attachmentNames.push(displayName);
          }
        }

        const fullText = [textContent, ...nonImageHints].filter(Boolean).join("\n\n");
        if (fullText) {
          modelContent.unshift({ type: "text", text: fullText });
        }
        if (modelContent.length === 0) {
          throw new DomainError(400, "EMPTY_MESSAGE", "user.message requires non-empty content or attachments");
        }
        // L0 原文层（方案 §2.1）：用户轮先落原文，再提交对话。
        await this
          .captureL0Turn(sessionId, String(session.conversation_id), "user", textContent || fullText)
          .catch(() => {});

        const { event } = await this.repo.appendEvent({
          session_id: sessionId,
          type: "user.message",
          payload: {
            content: textContent,
            mode,
            attachments_count: attachments.length,
            attachment_names: attachmentNames,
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

  async getGlobalUsage() {
    return this.harness.usage(BACKGROUND_CONTEXT);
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
    const backupFile = path.join(
      this.loadedConfig.dataDir,
      "backups",
      `harness-${new Date().toISOString().slice(0, 10)}.sqlite`,
    );
    try {
      await this.sqlite.db.exec(`VACUUM INTO '${backupFile.replace(/'/g, "''")}'`);
    } catch {
      // Fallback if backup file already exists today
    }
  }

  async close(): Promise<void> {
    if (this.backupTimer) {
      clearInterval(this.backupTimer);
      this.backupTimer = null;
    }
    if (this.nightlyTimer) {
      clearInterval(this.nightlyTimer);
      this.nightlyTimer = null;
    }
    await this.projector.detachAll();
    await this.sandboxManager.shutdownAll();
    await this.harness.close(BACKGROUND_CONTEXT);
    await this.sqlite.close();
  }
}
