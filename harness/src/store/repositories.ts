import crypto from "node:crypto";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import type {
  AgentCompactionOverride,
  AgentRecord,
  AgentVersion,
  BuildStatus,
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
  PageResult,
  PendingInteractionRecord,
  PermissionPolicy,
  PersistedEventRecord,
  PersistedEventType,
  SandboxStatus,
  SessionOverrides,
  SessionRecord,
  SessionResourceMount,
  SessionStatus,
  SkillDefinition,
  StopReason,
  VaultCredentialRecord,
  VaultRecord,
} from "./types.js";

export function newId(prefix: string): string {
  return `${prefix}_${crypto.randomUUID().replace(/-/g, "").slice(0, 20)}`;
}

export class ControlPlaneRepository {
  constructor(private readonly db: NodeSqliteDatabase) {}

  // ==================== Environments ====================

  async createEnvironment(input: {
    id?: string;
    name: string;
    base_image: string;
    base_image_digest: string | null;
    packages: EnvironmentPackages;
    init_script: string | null;
    exclude_init_script: boolean;
    environment: Record<string, string>;
    networking: EnvironmentNetworking;
    spec: EnvironmentSpec;
    image_hash: string;
    image_tag: string;
    build_status?: BuildStatus;
  }): Promise<EnvironmentRecord> {
    const now = Date.now();
    const id = input.id ?? newId("env");
    const buildStatus = input.build_status ?? "NONE";
    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO environments (id, name, latest_version, archived, created_at, updated_at)
         VALUES (?, ?, 1, 0, ?, ?)`,
        id,
        input.name,
        now,
        now,
      );
      await tx.run(
        `INSERT INTO environment_versions (
          environment_id, version, base_image, base_image_digest, packages_json, init_script,
          exclude_init_script, env_json, networking_json, spec_json, image_hash, image_tag,
          build_status, last_build_id, created_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        id,
        input.base_image,
        input.base_image_digest,
        JSON.stringify(input.packages),
        input.init_script,
        input.exclude_init_script ? 1 : 0,
        JSON.stringify(input.environment),
        JSON.stringify(input.networking),
        JSON.stringify(input.spec),
        input.image_hash,
        input.image_tag,
        buildStatus,
        now,
      );
    });
    return (await this.getEnvironment(id))!;
  }

  async addEnvironmentVersion(
    environmentId: string,
    input: {
      base_image: string;
      base_image_digest: string | null;
      packages: EnvironmentPackages;
      init_script: string | null;
      exclude_init_script: boolean;
      environment: Record<string, string>;
      networking: EnvironmentNetworking;
      spec: EnvironmentSpec;
      image_hash: string;
      image_tag: string;
      build_status?: BuildStatus;
    },
  ): Promise<EnvironmentVersion | undefined> {
    const now = Date.now();
    let newVersion: number | undefined;
    await this.db.transaction(async (tx) => {
      const env = await tx.get<{ latest_version: number; archived: number }>(
        `SELECT latest_version, archived FROM environments WHERE id = ?`,
        environmentId,
      );
      if (!env || env.archived) return;
      newVersion = env.latest_version + 1;
      await tx.run(
        `UPDATE environments SET latest_version = ?, updated_at = ? WHERE id = ?`,
        newVersion,
        now,
        environmentId,
      );
      await tx.run(
        `INSERT INTO environment_versions (
          environment_id, version, base_image, base_image_digest, packages_json, init_script,
          exclude_init_script, env_json, networking_json, spec_json, image_hash, image_tag,
          build_status, last_build_id, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
        environmentId,
        newVersion,
        input.base_image,
        input.base_image_digest,
        JSON.stringify(input.packages),
        input.init_script,
        input.exclude_init_script ? 1 : 0,
        JSON.stringify(input.environment),
        JSON.stringify(input.networking),
        JSON.stringify(input.spec),
        input.image_hash,
        input.image_tag,
        input.build_status ?? "NONE",
        now,
      );
    });
    if (newVersion === undefined) return undefined;
    return this.getEnvironmentVersion(environmentId, newVersion);
  }

  async getEnvironment(id: string): Promise<EnvironmentRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM environments WHERE id = ?`,
      id,
    );
    if (!row) return undefined;
    const current = await this.getEnvironmentVersion(id, Number(row.latest_version));
    return {
      id: String(row.id),
      name: String(row.name),
      latest_version: Number(row.latest_version),
      archived: Number(row.archived) === 1,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      current,
    };
  }

  async getEnvironmentVersion(
    environmentId: string,
    version: number,
  ): Promise<EnvironmentVersion | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM environment_versions WHERE environment_id = ? AND version = ?`,
      environmentId,
      version,
    );
    if (!row) return undefined;
    return this.mapEnvironmentVersion(row);
  }

  async listEnvironments(opts?: {
    cursor?: string;
    limit?: number;
    includeArchived?: boolean;
  }): Promise<PageResult<EnvironmentRecord>> {
    const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
    const offset = opts?.cursor ? Math.max(0, Number(opts.cursor) || 0) : 0;
    const where = opts?.includeArchived ? "" : "WHERE archived = 0";
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM environments ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      limit + 1,
      offset,
    );
    const hasMore = rows.length > limit;
    const slice = rows.slice(0, limit);
    const items: EnvironmentRecord[] = [];
    for (const row of slice) {
      const current = await this.getEnvironmentVersion(
        String(row.id),
        Number(row.latest_version),
      );
      items.push({
        id: String(row.id),
        name: String(row.name),
        latest_version: Number(row.latest_version),
        archived: Number(row.archived) === 1,
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
        current,
      });
    }
    return {
      items,
      next_cursor: hasMore ? String(offset + limit) : null,
    };
  }

  async archiveEnvironment(id: string): Promise<boolean> {
    const count = await this.db.runCounted(
      `UPDATE environments SET archived = 1, updated_at = ? WHERE id = ?`,
      Date.now(),
      id,
    );
    return count > 0;
  }

  async unarchiveEnvironment(id: string): Promise<boolean> {
    const count = await this.db.runCounted(
      `UPDATE environments SET archived = 0, updated_at = ? WHERE id = ?`,
      Date.now(),
      id,
    );
    return count > 0;
  }

  async countActiveSessionsByEnvironment(environmentId: string): Promise<number> {
    const row = await this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM sessions WHERE environment_id = ? AND status != 'archived'`,
      environmentId,
    );
    return Number(row?.cnt ?? 0);
  }

  async deleteEnvironment(id: string): Promise<boolean> {
    let deleted = false;
    await this.db.transaction(async (tx) => {
      await tx.run(`DELETE FROM environment_builds WHERE environment_id = ?`, id);
      await tx.run(`DELETE FROM environment_versions WHERE environment_id = ?`, id);
      const count = await tx.runCounted(`DELETE FROM environments WHERE id = ?`, id);
      deleted = count > 0;
    });
    return deleted;
  }

  async updateEnvironmentBuildStatus(
    environmentId: string,
    version: number,
    buildStatus: BuildStatus,
    buildId?: string,
  ): Promise<void> {
    if (buildId) {
      await this.db.run(
        `UPDATE environment_versions SET build_status = ?, last_build_id = ? WHERE environment_id = ? AND version = ?`,
        buildStatus,
        buildId,
        environmentId,
        version,
      );
    } else {
      await this.db.run(
        `UPDATE environment_versions SET build_status = ? WHERE environment_id = ? AND version = ?`,
        buildStatus,
        environmentId,
        version,
      );
    }
  }

  async findBuiltVersionByHash(imageHash: string): Promise<EnvironmentVersion | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM environment_versions WHERE image_hash = ? AND build_status = 'SUCCESS' LIMIT 1`,
      imageHash,
    );
    return row ? this.mapEnvironmentVersion(row) : undefined;
  }

  async createBuild(input: {
    environment_id: string;
    environment_version: number;
    image_hash: string;
    image_tag: string;
  }): Promise<EnvironmentBuildRecord> {
    const id = newId("bld");
    const now = Date.now();
    await this.db.run(
      `INSERT INTO environment_builds (
        id, environment_id, environment_version, image_hash, image_tag, status, logs, error, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, 'BUILDING', '', NULL, ?, NULL)`,
      id,
      input.environment_id,
      input.environment_version,
      input.image_hash,
      input.image_tag,
      now,
    );
    return (await this.getBuild(id))!;
  }

  async appendBuildLog(buildId: string, chunk: string): Promise<void> {
    await this.db.run(
      `UPDATE environment_builds SET logs = logs || ? WHERE id = ?`,
      chunk,
      buildId,
    );
  }

  async finishBuild(
    buildId: string,
    status: "SUCCESS" | "FAILED",
    error?: string,
  ): Promise<void> {
    await this.db.run(
      `UPDATE environment_builds SET status = ?, error = ?, finished_at = ? WHERE id = ?`,
      status,
      error ?? null,
      Date.now(),
      buildId,
    );
  }

  async getBuild(buildId: string): Promise<EnvironmentBuildRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM environment_builds WHERE id = ?`,
      buildId,
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      environment_id: String(row.environment_id),
      environment_version: Number(row.environment_version),
      image_hash: String(row.image_hash),
      image_tag: String(row.image_tag),
      status: String(row.status) as BuildStatus,
      logs: String(row.logs ?? ""),
      error: row.error === null ? null : String(row.error),
      started_at: Number(row.started_at),
      finished_at: row.finished_at === null ? null : Number(row.finished_at),
    };
  }

  async listReferencedImageTags(): Promise<Set<string>> {
    const rows = await this.db.all<{ image_tag: string }>(
      `SELECT DISTINCT ev.image_tag
       FROM sessions s
       JOIN environment_versions ev
         ON s.environment_id = ev.environment_id AND s.environment_version = ev.version
       WHERE s.status != 'archived'`,
    );
    return new Set(rows.map((r) => r.image_tag));
  }

  private mapEnvironmentVersion(row: Record<string, unknown>): EnvironmentVersion {
    return {
      environment_id: String(row.environment_id),
      version: Number(row.version),
      base_image: String(row.base_image),
      base_image_digest: row.base_image_digest === null ? null : String(row.base_image_digest),
      packages: JSON.parse(String(row.packages_json)) as EnvironmentPackages,
      init_script: row.init_script === null ? null : String(row.init_script),
      exclude_init_script: Number(row.exclude_init_script) === 1,
      environment: JSON.parse(String(row.env_json)) as Record<string, string>,
      networking: JSON.parse(String(row.networking_json)) as EnvironmentNetworking,
      spec: JSON.parse(String(row.spec_json)) as EnvironmentSpec,
      image_hash: String(row.image_hash),
      image_tag: String(row.image_tag),
      build_status: String(row.build_status) as BuildStatus,
      last_build_id: row.last_build_id === null ? null : String(row.last_build_id),
      created_at: Number(row.created_at),
    };
  }

  // ==================== Agents ====================

  async createAgent(input: {
    id?: string;
    name: string;
    model_tier: ModelTier | null;
    model_ref: string | null;
    system_prompt: string;
    builtin_tools: (string | BuiltinToolMount)[];
    custom_tools: CustomToolDefinition[];
    permission_policy: PermissionPolicy;
    mcp_servers: McpServerConfig[];
    mcp_tools_cache: Record<string, CachedMcpTool[]>;
    skills: SkillDefinition[];
    multiagent: MultiagentConfig | null;
    compaction: AgentCompactionOverride | null;
    max_turns: number | null;
  }): Promise<AgentRecord> {
    const now = Date.now();
    const id = input.id ?? newId("agt");
    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO agents (id, name, latest_version, archived, created_at, updated_at)
         VALUES (?, ?, 1, 0, ?, ?)`,
        id,
        input.name,
        now,
        now,
      );
      await tx.run(
        `INSERT INTO agent_versions (
          agent_id, version, model_tier, model_ref, system_prompt, builtin_tools_json,
          custom_tools_json, permission_policy_json, mcp_servers_json, mcp_tools_cache_json,
          skills_json, multiagent_json, compaction_json, max_turns, created_at
        ) VALUES (?, 1, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.model_tier,
        input.model_ref,
        input.system_prompt,
        JSON.stringify(input.builtin_tools),
        JSON.stringify(input.custom_tools),
        JSON.stringify(input.permission_policy),
        JSON.stringify(input.mcp_servers),
        JSON.stringify(input.mcp_tools_cache),
        JSON.stringify(input.skills),
        input.multiagent ? JSON.stringify(input.multiagent) : null,
        input.compaction ? JSON.stringify(input.compaction) : null,
        input.max_turns,
        now,
      );
    });
    return (await this.getAgent(id))!;
  }

  async addAgentVersion(
    agentId: string,
    input: {
      model_tier: ModelTier | null;
      model_ref: string | null;
      system_prompt: string;
      builtin_tools: (string | BuiltinToolMount)[];
      custom_tools: CustomToolDefinition[];
      permission_policy: PermissionPolicy;
      mcp_servers: McpServerConfig[];
      mcp_tools_cache: Record<string, CachedMcpTool[]>;
      skills: SkillDefinition[];
      multiagent: MultiagentConfig | null;
      compaction: AgentCompactionOverride | null;
      max_turns: number | null;
    },
  ): Promise<AgentVersion | undefined> {
    const now = Date.now();
    let newVersion: number | undefined;
    await this.db.transaction(async (tx) => {
      const agt = await tx.get<{ latest_version: number; archived: number }>(
        `SELECT latest_version, archived FROM agents WHERE id = ?`,
        agentId,
      );
      if (!agt || agt.archived) return;
      newVersion = agt.latest_version + 1;
      await tx.run(
        `UPDATE agents SET latest_version = ?, updated_at = ? WHERE id = ?`,
        newVersion,
        now,
        agentId,
      );
      await tx.run(
        `INSERT INTO agent_versions (
          agent_id, version, model_tier, model_ref, system_prompt, builtin_tools_json,
          custom_tools_json, permission_policy_json, mcp_servers_json, mcp_tools_cache_json,
          skills_json, multiagent_json, compaction_json, max_turns, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        agentId,
        newVersion,
        input.model_tier,
        input.model_ref,
        input.system_prompt,
        JSON.stringify(input.builtin_tools),
        JSON.stringify(input.custom_tools),
        JSON.stringify(input.permission_policy),
        JSON.stringify(input.mcp_servers),
        JSON.stringify(input.mcp_tools_cache),
        JSON.stringify(input.skills),
        input.multiagent ? JSON.stringify(input.multiagent) : null,
        input.compaction ? JSON.stringify(input.compaction) : null,
        input.max_turns,
        now,
      );
    });
    if (newVersion === undefined) return undefined;
    return this.getAgentVersion(agentId, newVersion);
  }

  async getAgent(id: string): Promise<AgentRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM agents WHERE id = ?`,
      id,
    );
    if (!row) return undefined;
    const current = await this.getAgentVersion(id, Number(row.latest_version));
    return {
      id: String(row.id),
      name: String(row.name),
      latest_version: Number(row.latest_version),
      archived: Number(row.archived) === 1,
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      current,
    };
  }

  async getAgentVersion(agentId: string, version: number): Promise<AgentVersion | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM agent_versions WHERE agent_id = ? AND version = ?`,
      agentId,
      version,
    );
    if (!row) return undefined;
    return {
      agent_id: String(row.agent_id),
      version: Number(row.version),
      model_tier: row.model_tier === null ? null : (String(row.model_tier) as ModelTier),
      model_ref: row.model_ref === null ? null : String(row.model_ref),
      system_prompt: String(row.system_prompt ?? ""),
      builtin_tools: JSON.parse(String(row.builtin_tools_json)) as (string | BuiltinToolMount)[],
      custom_tools: JSON.parse(String(row.custom_tools_json)) as CustomToolDefinition[],
      permission_policy: JSON.parse(String(row.permission_policy_json)) as PermissionPolicy,
      mcp_servers: JSON.parse(String(row.mcp_servers_json)) as McpServerConfig[],
      mcp_tools_cache: JSON.parse(String(row.mcp_tools_cache_json)) as Record<string, CachedMcpTool[]>,
      skills: JSON.parse(String(row.skills_json)) as SkillDefinition[],
      multiagent: row.multiagent_json === null ? null : (JSON.parse(String(row.multiagent_json)) as MultiagentConfig),
      compaction: row.compaction_json === null ? null : (JSON.parse(String(row.compaction_json)) as AgentCompactionOverride),
      max_turns: row.max_turns === null ? null : Number(row.max_turns),
      created_at: Number(row.created_at),
    };
  }

  async listAgents(opts?: {
    cursor?: string;
    limit?: number;
    includeArchived?: boolean;
  }): Promise<PageResult<AgentRecord>> {
    const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
    const offset = opts?.cursor ? Math.max(0, Number(opts.cursor) || 0) : 0;
    const where = opts?.includeArchived ? "" : "WHERE archived = 0";
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM agents ${where} ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
      limit + 1,
      offset,
    );
    const hasMore = rows.length > limit;
    const items: AgentRecord[] = [];
    for (const row of rows.slice(0, limit)) {
      const current = await this.getAgentVersion(String(row.id), Number(row.latest_version));
      items.push({
        id: String(row.id),
        name: String(row.name),
        latest_version: Number(row.latest_version),
        archived: Number(row.archived) === 1,
        created_at: Number(row.created_at),
        updated_at: Number(row.updated_at),
        current,
      });
    }
    return {
      items,
      next_cursor: hasMore ? String(offset + limit) : null,
    };
  }

  async archiveAgent(id: string): Promise<boolean> {
    const count = await this.db.runCounted(
      `UPDATE agents SET archived = 1, updated_at = ? WHERE id = ?`,
      Date.now(),
      id,
    );
    return count > 0;
  }

  async unarchiveAgent(id: string): Promise<boolean> {
    const count = await this.db.runCounted(
      `UPDATE agents SET archived = 0, updated_at = ? WHERE id = ?`,
      Date.now(),
      id,
    );
    return count > 0;
  }

  async countActiveSessionsByAgent(agentId: string): Promise<number> {
    const row = await this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM sessions WHERE agent_id = ? AND status != 'archived'`,
      agentId,
    );
    return Number(row?.cnt ?? 0);
  }

  async deleteAgent(id: string): Promise<boolean> {
    let deleted = false;
    await this.db.transaction(async (tx) => {
      await tx.run(`DELETE FROM agent_versions WHERE agent_id = ?`, id);
      const count = await tx.runCounted(`DELETE FROM agents WHERE id = ?`, id);
      deleted = count > 0;
    });
    return deleted;
  }

  // ==================== Sessions ====================

  async createSession(input: {
    id: string;
    agent_id: string;
    agent_version: number;
    environment_id: string;
    environment_version: number;
    conversation_id: string;
    overrides: SessionOverrides;
    resources: SessionResourceMount[];
    vault_ids: string[];
    workspace_dir: string;
    home_dir: string;
  }): Promise<SessionRecord> {
    const now = Date.now();
    await this.db.run(
      `INSERT INTO sessions (
        id, agent_id, agent_version, environment_id, environment_version, conversation_id,
        overrides_json, resources_json, vault_ids_json, status, sandbox_status, stop_reason,
        usage_json, workspace_dir, home_dir, created_at, updated_at, archived_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'idle', 'cold', NULL, '{}', ?, ?, ?, ?, NULL)`,
      input.id,
      input.agent_id,
      input.agent_version,
      input.environment_id,
      input.environment_version,
      input.conversation_id,
      JSON.stringify(input.overrides),
      JSON.stringify(input.resources),
      JSON.stringify(input.vault_ids),
      input.workspace_dir,
      input.home_dir,
      now,
      now,
    );
    return (await this.getSession(input.id))!;
  }

  async getSession(id: string): Promise<SessionRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM sessions WHERE id = ?`,
      id,
    );
    return row ? this.mapSession(row) : undefined;
  }

  async getSessionByConversationId(conversationId: string): Promise<SessionRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM sessions WHERE conversation_id = ?`,
      conversationId,
    );
    return row ? this.mapSession(row) : undefined;
  }

  async listSessions(opts?: {
    status?: SessionStatus;
    cursor?: string;
    limit?: number;
  }): Promise<PageResult<SessionRecord>> {
    const limit = Math.min(Math.max(opts?.limit ?? 20, 1), 100);
    const offset = opts?.cursor ? Math.max(0, Number(opts.cursor) || 0) : 0;
    const rows = opts?.status
      ? await this.db.all<Record<string, unknown>>(
          `SELECT * FROM sessions WHERE status = ? ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
          opts.status,
          limit + 1,
          offset,
        )
      : await this.db.all<Record<string, unknown>>(
          `SELECT * FROM sessions ORDER BY created_at DESC, id DESC LIMIT ? OFFSET ?`,
          limit + 1,
          offset,
        );
    const hasMore = rows.length > limit;
    return {
      items: rows.slice(0, limit).map((r) => this.mapSession(r)),
      next_cursor: hasMore ? String(offset + limit) : null,
    };
  }

  async listActiveSessions(): Promise<SessionRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM sessions WHERE status != 'archived'`,
    );
    return rows.map((r) => this.mapSession(r));
  }

  async listExpiredArchivedSessions(cutoffMs: number): Promise<SessionRecord[]> {
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM sessions WHERE status = 'archived' AND archived_at IS NOT NULL AND archived_at < ?`,
      cutoffMs,
    );
    return rows.map((r) => this.mapSession(r));
  }

  async updateSessionStatus(
    sessionId: string,
    status: SessionStatus,
    stopReason?: StopReason | null,
  ): Promise<void> {
    const now = Date.now();
    const archivedAt = status === "archived" ? now : null;
    if (stopReason !== undefined) {
      await this.db.run(
        `UPDATE sessions SET status = ?, stop_reason = ?, updated_at = ?, archived_at = COALESCE(?, archived_at) WHERE id = ?`,
        status,
        stopReason,
        now,
        archivedAt,
        sessionId,
      );
    } else {
      await this.db.run(
        `UPDATE sessions SET status = ?, updated_at = ?, archived_at = COALESCE(?, archived_at) WHERE id = ?`,
        status,
        now,
        archivedAt,
        sessionId,
      );
    }
  }

  async updateSessionSandboxStatus(sessionId: string, sandboxStatus: SandboxStatus): Promise<void> {
    await this.db.run(
      `UPDATE sessions SET sandbox_status = ?, updated_at = ? WHERE id = ?`,
      sandboxStatus,
      Date.now(),
      sessionId,
    );
  }

  async updateSessionUsage(sessionId: string, usage: Record<string, unknown>): Promise<void> {
    await this.db.run(
      `UPDATE sessions SET usage_json = ?, updated_at = ? WHERE id = ?`,
      JSON.stringify(usage),
      Date.now(),
      sessionId,
    );
  }

  async deleteSession(sessionId: string): Promise<boolean> {
    let deleted = false;
    await this.db.transaction(async (tx) => {
      await tx.run(`DELETE FROM events WHERE session_id = ?`, sessionId);
      await tx.run(`DELETE FROM event_cursors WHERE session_id = ?`, sessionId);
      await tx.run(`DELETE FROM pending_interactions WHERE session_id = ?`, sessionId);
      await tx.run(`DELETE FROM idempotent_requests WHERE session_id = ?`, sessionId);
      const count = await tx.runCounted(`DELETE FROM sessions WHERE id = ?`, sessionId);
      deleted = count > 0;
    });
    return deleted;
  }

  private mapSession(row: Record<string, unknown>): SessionRecord {
    return {
      id: String(row.id),
      agent_id: String(row.agent_id),
      agent_version: Number(row.agent_version),
      environment_id: String(row.environment_id),
      environment_version: Number(row.environment_version),
      conversation_id: String(row.conversation_id),
      overrides: JSON.parse(String(row.overrides_json)) as SessionOverrides,
      resources: JSON.parse(String(row.resources_json)) as SessionResourceMount[],
      vault_ids: JSON.parse(String(row.vault_ids_json)) as string[],
      status: String(row.status) as SessionStatus,
      sandbox_status: String(row.sandbox_status) as SandboxStatus,
      stop_reason: row.stop_reason === null ? null : (String(row.stop_reason) as StopReason),
      usage: JSON.parse(String(row.usage_json)) as Record<string, unknown>,
      workspace_dir: String(row.workspace_dir),
      home_dir: String(row.home_dir),
      created_at: Number(row.created_at),
      updated_at: Number(row.updated_at),
      archived_at: row.archived_at === null ? null : Number(row.archived_at),
    };
  }

  // ==================== Files ====================

  async createFile(input: Omit<FileRecord, "created_at">): Promise<FileRecord> {
    const now = Date.now();
    await this.db.run(
      `INSERT INTO files (id, filename, size_bytes, storage_path, sha256, mime_type, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      input.id,
      input.filename,
      input.size_bytes,
      input.storage_path,
      input.sha256,
      input.mime_type,
      now,
    );
    return { ...input, created_at: now };
  }

  async getFile(id: string): Promise<FileRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM files WHERE id = ?`,
      id,
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      filename: String(row.filename),
      size_bytes: Number(row.size_bytes),
      storage_path: String(row.storage_path),
      sha256: String(row.sha256),
      mime_type: String(row.mime_type),
      created_at: Number(row.created_at),
    };
  }

  async deleteFile(id: string): Promise<boolean> {
    const count = await this.db.runCounted(`DELETE FROM files WHERE id = ?`, id);
    return count > 0;
  }

  // ==================== Events & Projector Cursors ====================

  async appendEvent(input: {
    session_id: string;
    thread_id?: string;
    type: PersistedEventType;
    payload: Record<string, unknown>;
    request_id?: string | null;
    source_key?: string | null;
  }): Promise<{ event: PersistedEventRecord; inserted: boolean }> {
    const now = Date.now();
    let result: { event: PersistedEventRecord; inserted: boolean } | undefined;

    await this.db.transaction(async (tx) => {
      if (input.source_key) {
        const existing = await tx.get<Record<string, unknown>>(
          `SELECT * FROM events WHERE session_id = ? AND source_key = ?`,
          input.session_id,
          input.source_key,
        );
        if (existing) {
          result = { event: this.mapEvent(existing), inserted: false };
          return;
        }
      }
      if (input.request_id) {
        const existing = await tx.get<Record<string, unknown>>(
          `SELECT * FROM events WHERE session_id = ? AND request_id = ?`,
          input.session_id,
          input.request_id,
        );
        if (existing) {
          result = { event: this.mapEvent(existing), inserted: false };
          return;
        }
      }

      const maxRow = await tx.get<{ max_seq: number | null }>(
        `SELECT MAX(seq) AS max_seq FROM events WHERE session_id = ?`,
        input.session_id,
      );
      const nextSeq = (maxRow?.max_seq ?? 0) + 1;
      const id = newId("evt");
      const threadId = input.thread_id ?? input.session_id;
      await tx.run(
        `INSERT INTO events (id, session_id, thread_id, seq, type, payload_json, request_id, source_key, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.session_id,
        threadId,
        nextSeq,
        input.type,
        JSON.stringify(input.payload),
        input.request_id ?? null,
        input.source_key ?? null,
        now,
      );
      await tx.run(
        `INSERT INTO event_cursors (session_id, last_entry_id, last_seq, updated_at)
         VALUES (?, NULL, ?, ?)
         ON CONFLICT(session_id) DO UPDATE SET last_seq = MAX(last_seq, excluded.last_seq), updated_at = excluded.updated_at`,
        input.session_id,
        nextSeq,
        now,
      );
      result = {
        event: {
          id,
          session_id: input.session_id,
          thread_id: threadId,
          seq: nextSeq,
          type: input.type,
          payload: input.payload,
          request_id: input.request_id ?? null,
          created_at: now,
        },
        inserted: true,
      };
    });

    return result!;
  }

  async getEventByRequestId(
    sessionId: string,
    requestId: string,
  ): Promise<PersistedEventRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM events WHERE session_id = ? AND request_id = ?`,
      sessionId,
      requestId,
    );
    return row ? this.mapEvent(row) : undefined;
  }

  async getLatestEventByType(
    sessionId: string,
    type: PersistedEventType,
  ): Promise<PersistedEventRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM events WHERE session_id = ? AND type = ? ORDER BY seq DESC LIMIT 1`,
      sessionId,
      type,
    );
    return row ? this.mapEvent(row) : undefined;
  }

  async getIdempotentRequest(
    sessionId: string,
    scope: string,
    requestId: string,
  ): Promise<Record<string, unknown> | undefined> {
    const row = await this.db.get<{ response_json: string }>(
      `SELECT response_json FROM idempotent_requests WHERE session_id = ? AND scope = ? AND request_id = ?`,
      sessionId,
      scope,
      requestId,
    );
    return row ? (JSON.parse(row.response_json) as Record<string, unknown>) : undefined;
  }

  async saveIdempotentRequest(
    sessionId: string,
    scope: string,
    requestId: string,
    response: Record<string, unknown>,
  ): Promise<void> {
    await this.db.run(
      `INSERT OR IGNORE INTO idempotent_requests (session_id, scope, request_id, response_json, created_at)
       VALUES (?, ?, ?, ?, ?)`,
      sessionId,
      scope,
      requestId,
      JSON.stringify(response),
      Date.now(),
    );
  }

  async listEvents(
    sessionId: string,
    opts?: { after_seq?: number; limit?: number },
  ): Promise<{ items: PersistedEventRecord[]; has_more: boolean }> {
    const afterSeq = Math.max(0, opts?.after_seq ?? 0);
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 1000);
    const rows = await this.db.all<Record<string, unknown>>(
      `SELECT * FROM events WHERE session_id = ? AND seq > ? ORDER BY seq ASC LIMIT ?`,
      sessionId,
      afterSeq,
      limit + 1,
    );
    const hasMore = rows.length > limit;
    return {
      items: rows.slice(0, limit).map((r) => this.mapEvent(r)),
      has_more: hasMore,
    };
  }

  async getEventCursor(sessionId: string): Promise<{ last_entry_id: string | null; last_seq: number }> {
    const row = await this.db.get<{ last_entry_id: string | null; last_seq: number }>(
      `SELECT last_entry_id, last_seq FROM event_cursors WHERE session_id = ?`,
      sessionId,
    );
    return row ?? { last_entry_id: null, last_seq: 0 };
  }

  async updateEventCursorEntry(sessionId: string, lastEntryId: string): Promise<void> {
    const now = Date.now();
    await this.db.run(
      `INSERT INTO event_cursors (session_id, last_entry_id, last_seq, updated_at)
       VALUES (?, ?, 0, ?)
       ON CONFLICT(session_id) DO UPDATE SET last_entry_id = excluded.last_entry_id, updated_at = excluded.updated_at`,
      sessionId,
      lastEntryId,
      now,
    );
  }

  private mapEvent(row: Record<string, unknown>): PersistedEventRecord {
    return {
      id: String(row.id),
      session_id: String(row.session_id),
      thread_id: String(row.thread_id),
      seq: Number(row.seq),
      type: String(row.type) as PersistedEventType,
      payload: JSON.parse(String(row.payload_json)) as Record<string, unknown>,
      request_id: row.request_id === null ? null : String(row.request_id),
      created_at: Number(row.created_at),
    };
  }

  // ==================== Pending Interactions (Custom Tools & Confirmations) ====================

  async upsertPendingInteraction(record: Omit<PendingInteractionRecord, "created_at">): Promise<void> {
    await this.db.run(
      `INSERT INTO pending_interactions (
        tool_use_id, session_id, conversation_id, task_id, kind, signal_key, tool_name, input_json, deadline_ms, status, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(tool_use_id) DO UPDATE SET status = excluded.status`,
      record.tool_use_id,
      record.session_id,
      record.conversation_id,
      record.task_id,
      record.kind,
      record.signal_key,
      record.tool_name,
      JSON.stringify(record.input),
      record.deadline_ms,
      record.status,
      Date.now(),
    );
  }

  async getPendingInteraction(toolUseId: string): Promise<PendingInteractionRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM pending_interactions WHERE tool_use_id = ?`,
      toolUseId,
    );
    return row ? this.mapPendingInteraction(row) : undefined;
  }

  async countPendingInteractions(sessionId: string): Promise<number> {
    const row = await this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM pending_interactions WHERE session_id = ? AND status = 'pending'`,
      sessionId,
    );
    return Number(row?.cnt ?? 0);
  }

  async updatePendingInteractionStatus(
    toolUseId: string,
    status: PendingInteractionRecord["status"],
  ): Promise<void> {
    await this.db.run(
      `UPDATE pending_interactions SET status = ? WHERE tool_use_id = ?`,
      status,
      toolUseId,
    );
  }

  async abortPendingInteractionsForSession(sessionId: string): Promise<void> {
    await this.db.run(
      `UPDATE pending_interactions SET status = 'aborted' WHERE session_id = ? AND status = 'pending'`,
      sessionId,
    );
  }

  private mapPendingInteraction(row: Record<string, unknown>): PendingInteractionRecord {
    return {
      tool_use_id: String(row.tool_use_id),
      session_id: String(row.session_id),
      conversation_id: String(row.conversation_id),
      task_id: String(row.task_id),
      kind: String(row.kind) as "custom_tool" | "tool_confirmation",
      signal_key: String(row.signal_key),
      tool_name: String(row.tool_name),
      input: JSON.parse(String(row.input_json)) as Record<string, unknown>,
      deadline_ms: Number(row.deadline_ms),
      status: String(row.status) as PendingInteractionRecord["status"],
      created_at: Number(row.created_at),
    };
  }

  // ==================== Vaults (Phase 3) ====================

  async createVault(name: string): Promise<VaultRecord> {
    const id = newId("vlt");
    const now = Date.now();
    await this.db.run(
      `INSERT INTO vaults (id, name, created_at) VALUES (?, ?, ?)`,
      id,
      name,
      now,
    );
    return { id, name, created_at: now };
  }

  async getVault(id: string): Promise<VaultRecord | undefined> {
    const row = await this.db.get<Record<string, unknown>>(
      `SELECT * FROM vaults WHERE id = ?`,
      id,
    );
    if (!row) return undefined;
    return {
      id: String(row.id),
      name: String(row.name),
      created_at: Number(row.created_at),
    };
  }

  async addVaultCredential(input: {
    vault_id: string;
    scope: string;
    target: string;
    header_name?: string;
    header_prefix?: string;
    encrypted_payload: string;
  }): Promise<VaultCredentialRecord> {
    const id = newId("crd");
    const now = Date.now();
    const headerName = input.header_name ?? "Authorization";
    const headerPrefix = input.header_prefix ?? "Bearer ";
    await this.db.run(
      `INSERT INTO vault_credentials (id, vault_id, scope, target, header_name, header_prefix, encrypted_payload, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.vault_id,
      input.scope,
      input.target,
      headerName,
      headerPrefix,
      input.encrypted_payload,
      now,
    );
    return {
      id,
      vault_id: input.vault_id,
      scope: input.scope,
      target: input.target,
      header_name: headerName,
      header_prefix: headerPrefix,
      encrypted_payload: input.encrypted_payload,
      created_at: now,
    };
  }

  async findVaultCredentialsForSession(
    vaultIds: string[],
    target?: string,
  ): Promise<VaultCredentialRecord[]> {
    if (vaultIds.length === 0) return [];
    const placeholders = vaultIds.map(() => "?").join(", ");
    const rows = target
      ? await this.db.all<Record<string, unknown>>(
          `SELECT * FROM vault_credentials WHERE vault_id IN (${placeholders}) AND target = ?`,
          ...vaultIds,
          target,
        )
      : await this.db.all<Record<string, unknown>>(
          `SELECT * FROM vault_credentials WHERE vault_id IN (${placeholders})`,
          ...vaultIds,
        );
    return rows.map((row) => ({
      id: String(row.id),
      vault_id: String(row.vault_id),
      scope: String(row.scope),
      target: String(row.target),
      header_name: String(row.header_name),
      header_prefix: String(row.header_prefix),
      encrypted_payload: String(row.encrypted_payload),
      created_at: Number(row.created_at),
    }));
  }
}
