export type SessionStatus = "idle" | "running" | "waiting_input" | "archived";
export type StopReason = "end_turn" | "interrupted" | "error" | "max_turns" | "restart_limit";
export type SandboxStatus = "cold" | "starting" | "running" | "paused" | "destroyed" | "failed";
export type BuildStatus = "NONE" | "BUILDING" | "SUCCESS" | "FAILED";
export type ModelTier = "lite" | "pro" | "max";

export interface EnvironmentPackages {
  apt?: string[];
  pip?: string[];
  npm?: string[];
  go?: string[];
  cargo?: string[];
  gem?: string[];
}

export interface EnvironmentNetworking {
  mode: "none" | "unrestricted" | "limited";
  allowed_hosts?: string[];
}

export interface EnvironmentSpec {
  cpus: number;
  memory_mb: number;
  pids_limit: number;
  disk_quota_mb: number;
}

export interface EnvironmentVersion {
  environment_id: string;
  version: number;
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
  build_status: BuildStatus;
  last_build_id: string | null;
  created_at: number;
}

export interface EnvironmentRecord {
  id: string;
  name: string;
  latest_version: number;
  archived: boolean;
  created_at: number;
  updated_at: number;
  current?: EnvironmentVersion;
}

export interface EnvironmentBuildRecord {
  id: string;
  environment_id: string;
  environment_version: number;
  image_hash: string;
  image_tag: string;
  status: BuildStatus;
  logs: string;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

export interface BuiltinToolMount {
  name: string;
  provider?: string;
  max_results?: number;
  allowed_domains?: string[];
  blocked_domains?: string[];
}

export interface CustomToolDefinition {
  name: string;
  description: string;
  input_schema: Record<string, unknown>;
  timeout_ms?: number;
}

export interface PermissionRule {
  tool: string;
  command_pattern?: string;
  action: "allow" | "ask" | "deny";
  timeout_ms?: number;
}

export interface PermissionPolicy {
  require_confirmation_tools?: string[];
  rules?: PermissionRule[];
  default_timeout_ms?: number;
}

export interface RemoteMcpServerConfig {
  type: "remote";
  name: string;
  url: string;
  headers?: Record<string, string>;
  vault_credential_target?: string;
  timeout_ms?: number;
}

export interface StdioMcpServerConfig {
  type: "stdio";
  name: string;
  command: string;
  args?: string[];
  env?: Record<string, string>;
  timeout_ms?: number;
}

export type McpServerConfig = RemoteMcpServerConfig | StdioMcpServerConfig;

export interface CachedMcpTool {
  name: string;
  original_name: string;
  server_name: string;
  description: string;
  input_schema: Record<string, unknown>;
}

export interface SkillDefinition {
  name: string;
  description: string;
  instructions: string;
  script_path?: string;
}

export interface MultiagentSubagentConfig {
  name: string;
  description: string;
  model_tier?: ModelTier;
  model_ref?: string;
  system_prompt?: string;
  allowed_tools?: string[];
}

export interface MultiagentConfig {
  enabled: boolean;
  subagents: MultiagentSubagentConfig[];
}

export interface AgentCompactionOverride {
  enabled?: boolean;
  soft_limit_tokens?: number;
  window_ratio_cap?: number;
  keep_recent_tokens?: number;
}

export interface AgentVersion {
  agent_id: string;
  version: number;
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
  created_at: number;
}

export interface AgentRecord {
  id: string;
  name: string;
  latest_version: number;
  archived: boolean;
  created_at: number;
  updated_at: number;
  current?: AgentVersion;
}

export interface SessionResourceMount {
  file_id: string;
  target_name?: string;
}

export interface SessionOverrides {
  model_tier?: ModelTier;
  model_ref?: string;
  system_prompt?: string;
  builtin_tools?: (string | BuiltinToolMount)[];
  custom_tools?: CustomToolDefinition[];
  permission_policy?: PermissionPolicy;
  compaction?: AgentCompactionOverride;
  max_turns?: number;
}

export interface SessionRecord {
  id: string;
  agent_id: string;
  agent_version: number;
  environment_id: string;
  environment_version: number;
  conversation_id: string;
  overrides: SessionOverrides;
  resources: SessionResourceMount[];
  vault_ids: string[];
  status: SessionStatus;
  sandbox_status: SandboxStatus;
  stop_reason: StopReason | null;
  usage: Record<string, unknown>;
  workspace_dir: string;
  home_dir: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

export interface FileRecord {
  id: string;
  filename: string;
  size_bytes: number;
  storage_path: string;
  sha256: string;
  mime_type: string;
  created_at: number;
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export type TodoItem = {
  id: string;
  content: string;
  status: TodoStatus;
  notes?: string;
  updated_at?: number;
};

export type TodoCounts = {
  total: number;
  pending: number;
  in_progress: number;
  completed: number;
  cancelled: number;
};

export type PersistedEventType =
  | "user.message"
  | "user.interrupt"
  | "user.custom_tool_result"
  | "user.tool_confirmation"
  | "session.status_running"
  | "session.status_idle"
  | "session.status_waiting_input"
  | "session.status_archived"
  | "session.error"
  | "session.compacted"
  | "session.compaction_failed"
  | "session.todos_updated"
  | "agent.message"
  | "agent.thinking"
  | "agent.tool_use"
  | "agent.tool_result"
  | "agent.custom_tool_use"
  | "agent.tool_confirmation_required"
  | "sandbox.status_changed"
  | "memory.proposals_created"
  | "memory.proposal_resolved"
  | "memory.auto_saved"
  | "memory.auto_reverted"
  | "span.start"
  | "span.end";

export type EphemeralEventType =
  | "agent.message_delta"
  | "agent.thinking_delta"
  | "agent.message_snapshot"
  | "agent.tool_output_delta"
  | "session.compaction_status"
  | "memory.distillation_status";

export interface PersistedEventRecord {
  id: string;
  session_id: string;
  thread_id: string;
  seq: number;
  type: PersistedEventType;
  payload: Record<string, unknown>;
  request_id: string | null;
  created_at: number;
}

export interface EphemeralEventRecord {
  session_id: string;
  thread_id: string;
  type: EphemeralEventType;
  payload: Record<string, unknown>;
  created_at: number;
}

export interface PendingInteractionRecord {
  tool_use_id: string;
  session_id: string;
  conversation_id: string;
  task_id: string;
  kind: "custom_tool" | "tool_confirmation";
  signal_key: string;
  tool_name: string;
  input: Record<string, unknown>;
  deadline_ms: number;
  status: "pending" | "resolved" | "expired" | "aborted";
  created_at: number;
}

export interface VaultRecord {
  id: string;
  name: string;
  created_at: number;
}

export interface VaultCredentialRecord {
  id: string;
  vault_id: string;
  scope: string;
  target: string;
  header_name: string;
  header_prefix: string;
  encrypted_payload: string;
  created_at: number;
}

export interface PageResult<T> {
  items: T[];
  next_cursor: string | null;
}

// ==================== Family Long-Term Memory Types ====================

export type MemoryDomain = "health" | "family_life" | "schedule" | "assets" | "kids" | "home" | (string & {});
export type MemoryOrigin = "agent" | "scribe" | "dreaming";
export type MemoryEntityType = "person" | "pet" | "asset" | "device" | "place" | "org";
export type MemoryFactStatus = "active" | "superseded" | "retracted";
export type MemoryReminderStatus = "active" | "done" | "snoozed" | "cancelled";
export type MemoryProposalKind = "entity" | "relation" | "fact" | "episode" | "metric" | "reminder";
export type MemoryProposalAction = "create" | "update" | "supersede" | "retract";
export type MemoryProposalRiskLevel = "L1_high" | "L1_conflict" | "L1_ambiguous";
export type MemoryProposalStatus =
  | "pending"
  | "approved"
  | "edited_approved"
  | "rejected"
  | "clarifying";
export type MemoryAutoLogStatus = "committed" | "reverted" | "merged" | "decayed";
export type MemoryScribeTrigger = "compact" | "archive" | "delete" | "manual" | "dreaming_step0";
export type MemoryScribeJobStatus = "pending" | "running" | "completed" | "failed" | "skipped";
export type MemoryDreamingTrigger = "scheduled" | "catchup" | "manual";
export type MemoryDreamingRunStatus = "running" | "completed" | "failed";
export type MemoryOutboxOpType = "upsert_episode" | "delete_episode" | "sync_entity";
export type MemoryOutboxStatus = "pending" | "synced" | "failed";

export interface MemoryEntityAliasRecord {
  id: string;
  entity_id: string;
  alias: string;
  is_primary: boolean;
  created_at: number;
}

export interface MemoryEntityRecord {
  id: string;
  entity_type: MemoryEntityType;
  canonical_name: string;
  display_label: string;
  domain: MemoryDomain;
  core_summary: string;
  meta: Record<string, unknown>;
  archived: boolean;
  aliases: string[];
  created_at: number;
  updated_at: number;
}

export interface MemoryRelationRecord {
  id: string;
  from_entity_id: string;
  relation_type: string;
  to_entity_id: string;
  status: "active" | "ended";
  valid_from: string | null;
  valid_until: string | null;
  meta: Record<string, unknown>;
  source_episode_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemoryFactRecord {
  id: string;
  entity_id: string;
  domain: MemoryDomain;
  category: string;
  fact_key: string;
  summary: string;
  payload: Record<string, unknown>;
  is_redline: boolean;
  status: MemoryFactStatus;
  superseded_by: string | null;
  valid_from: string | null;
  valid_until: string | null;
  source_session_id: string | null;
  source_file_ids: string[];
  graphiti_episode_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemoryEpisodeRecord {
  id: string;
  domain: MemoryDomain;
  event_type: string;
  title: string;
  occurred_at: string;
  summary: string;
  detail: Record<string, unknown>;
  participant_ids: string[];
  file_ids: string[];
  source_session_id: string | null;
  graphiti_episode_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemoryMetricRecord {
  id: string;
  entity_id: string;
  domain: MemoryDomain;
  metric_key: string;
  metric_label: string;
  value_num: number;
  unit: string;
  ref_low: number | null;
  ref_high: number | null;
  abnormal_flag: "high" | "low" | "critical" | null;
  measured_at: string;
  episode_id: string | null;
  file_id: string | null;
  notes: string | null;
  created_at: number;
}

export interface MemoryMetricSeriesResult {
  entity_id: string;
  metric_key: string;
  metric_label: string;
  unit: string;
  ref_low: number | null;
  ref_high: number | null;
  count: number;
  latest: MemoryMetricRecord | null;
  min: number | null;
  max: number | null;
  avg: number | null;
  abnormal_count: number;
  points: MemoryMetricRecord[];
}

export interface MemoryReminderRecord {
  id: string;
  entity_id: string | null;
  domain: MemoryDomain;
  title: string;
  notes: string;
  due_at: string;
  recurrence_rule: string | null;
  advance_notice_days: number;
  status: MemoryReminderStatus;
  source_episode_id: string | null;
  created_at: number;
  updated_at: number;
}

export interface MemoryProposalRecord {
  id: string;
  batch_id: string;
  session_id: string;
  source_entry_range: Record<string, unknown>;
  kind: MemoryProposalKind;
  action: MemoryProposalAction;
  domain: MemoryDomain;
  risk_level: MemoryProposalRiskLevel;
  title: string;
  summary: string;
  target_entity_id: string | null;
  existing_snapshot: Record<string, unknown> | null;
  proposed_payload: Record<string, unknown>;
  clarification_question: string | null;
  confidence: number;
  status: MemoryProposalStatus;
  resolution_note: string | null;
  resolved_at: number | null;
  created_at: number;
  origin: MemoryOrigin;
  fingerprint: string | null;
  idempotency_key: string | null;
}

export interface MemoryAutoLogRecord {
  id: string;
  session_id: string;
  summary: string;
  domain: MemoryDomain;
  graphiti_episode_id: string | null;
  status: MemoryAutoLogStatus;
  created_at: number;
  reverted_at: number | null;
  origin: MemoryOrigin;
  idempotency_key: string | null;
  merged_into_id: string | null;
}

export interface MemoryScribeJobResult {
  proposals_created?: number;
  auto_saved?: number;
  skipped_reason?: string;
  tokens_used?: number;
}

export interface MemoryScribeJobRecord {
  id: string;
  session_id: string;
  conversation_id: string;
  from_entry_id: number;
  to_entry_id: number;
  trigger: MemoryScribeTrigger;
  status: MemoryScribeJobStatus;
  scribe_conversation_id: string | null;
  attempts: number;
  result: MemoryScribeJobResult;
  last_error: string | null;
  created_at: number;
  started_at: number | null;
  finished_at: number | null;
}

export type MemoryDreamingActionType = "HARVEST" | "MERGE" | "DECAY" | "PROPOSE" | "SUMMARY";

export interface MemoryDreamingAction {
  type: MemoryDreamingActionType;
  summary: string;
  detail: Record<string, unknown>;
  timestamp: number;
}

export interface MemoryDreamingStats {
  sessions_harvested: number;
  auto_logs_scanned: number;
  episodes_scanned: number;
  l0_merged: number;
  l0_decayed: number;
  proposals_created: number;
  summaries_updated: number;
  tokens_used: number;
}

export interface MemoryDreamingRunRecord {
  id: string;
  trigger: MemoryDreamingTrigger;
  status: MemoryDreamingRunStatus;
  window_start_at: number;
  window_end_at: number;
  stats: MemoryDreamingStats;
  actions: MemoryDreamingAction[];
  summary: string;
  error: string | null;
  heartbeat_at: number;
  started_at: number;
  finished_at: number | null;
}

export interface MemoryDistillationCursorRecord {
  session_id: string;
  last_entry_id: number;
  last_distilled_at: number;
  status: "idle" | "running" | "failed";
  last_error: string | null;
}

export interface MemorySyncOutboxRecord {
  id: string;
  op_type: MemoryOutboxOpType;
  payload: Record<string, unknown>;
  status: MemoryOutboxStatus;
  attempts: number;
  next_retry_at: number;
  last_error: string | null;
  created_at: number;
  synced_at: number | null;
}

export interface MemoryFtsMatch {
  ref_type: "entity" | "fact" | "episode" | "reminder";
  ref_id: string;
  domain: string;
  title: string;
  body: string;
  rank: number;
}

export interface MemoryMemberDossier {
  entity: MemoryEntityRecord;
  relations: Array<
    MemoryRelationRecord & {
      other_entity_id: string;
      other_canonical_name: string;
      other_display_label: string;
      direction: "outgoing" | "incoming";
    }
  >;
  active_facts: MemoryFactRecord[];
  historical_facts: MemoryFactRecord[];
  family_medical_history: Array<{
    relative_entity_id: string;
    relative_name: string;
    relation_type: string;
    fact: MemoryFactRecord;
  }>;
  recent_episodes: MemoryEpisodeRecord[];
  latest_metrics: MemoryMetricRecord[];
  active_reminders: MemoryReminderRecord[];
  linked_file_ids: string[];
}
