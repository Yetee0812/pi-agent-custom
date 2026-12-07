export type SessionStatus = "idle" | "running" | "waiting_input" | "archived";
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

export interface EnvironmentVersion {
  environment_id: string;
  version: number;
  base_image: string;
  base_image_digest: string | null;
  packages: EnvironmentPackages;
  init_script: string | null;
  exclude_init_script: boolean;
  environment: Record<string, string>;
  networking: { mode: "none" | "unrestricted" | "limited"; allowed_hosts?: string[] };
  spec: { cpus: number; memory_mb: number; pids_limit: number; disk_quota_mb: number };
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
  id?: string;
  build_id?: string;
  environment_id: string;
  environment_version: number;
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

export interface PermissionPolicy {
  require_confirmation_tools?: string[];
  rules?: Array<{
    tool: string;
    command_pattern?: string;
    action: "allow" | "ask" | "deny";
    timeout_ms?: number;
  }>;
  default_timeout_ms?: number;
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
  mcp_servers: Array<Record<string, unknown>>;
  mcp_tools_cache: Record<string, Array<Record<string, unknown>>>;
  skills: Array<{ name: string; description: string; instructions: string; script_path?: string }>;
  multiagent: { enabled: boolean; subagents: Array<Record<string, unknown>> } | null;
  compaction: Record<string, unknown> | null;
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

export interface SessionRecord {
  id: string;
  agent_id: string;
  agent_version: number;
  environment_id: string;
  environment_version: number;
  conversation_id: string;
  overrides: Record<string, unknown>;
  resources: Array<{ file_id: string; target_name?: string }>;
  vault_ids: string[];
  status: SessionStatus;
  sandbox_status: SandboxStatus;
  stop_reason: string | null;
  usage: {
    models?: Record<string, ModelUsage>;
    tools?: Record<string, ModelUsage>;
  };
  workspace_dir: string;
  home_dir: string;
  created_at: number;
  updated_at: number;
  archived_at: number | null;
}

export interface ModelUsage {
  input?: number;
  output?: number;
  cacheRead?: number;
  cacheWrite?: number;
  reasoning?: number;
  totalTokens?: number;
  cost?: {
    input?: number;
    output?: number;
    cacheRead?: number;
    cacheWrite?: number;
    total?: number;
  };
}

export interface FileRecord {
  id: string;
  filename: string;
  size_bytes: number;
  sha256: string;
  mime_type: string;
  created_at: number;
}

export interface WorkspaceTreeEntry {
  name: string;
  path: string;
  kind: "file" | "directory";
  size_bytes: number;
  mtime_ms: number;
}

export interface PersistedEventRecord {
  id: string;
  session_id: string;
  thread_id: string;
  seq: number;
  type: string;
  payload: Record<string, unknown>;
  request_id: string | null;
  created_at: number;
}

export interface ToolProvidersInfo {
  web_search: {
    enabled: boolean;
    default_provider: string | null;
    fallback_providers: string[];
    providers: Array<{ name: string; type: string; is_default: boolean }>;
  };
  web_fetch: {
    enabled: boolean;
    extract_mode: string;
    max_bytes: number;
  };
  builtin_tools: string[];
}

export type TodoStatus = "pending" | "in_progress" | "completed" | "cancelled";

export interface TodoItem {
  id: string;
  content: string;
  status: TodoStatus;
  notes?: string;
  updated_at?: number;
}

export interface TodoCounts {
  total: number;
  pending: number;
  in_progress: number;
  completed: number;
  cancelled: number;
}

export interface CompactionStatusState {
  active: boolean;
  blocking: boolean;
  trigger?: "manual" | "threshold" | "overflow";
  attempt?: number;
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

export interface CompactSessionResponse {
  session_id: string;
  task_id: string;
  status: "accepted";
  duplicate?: boolean;
}

export interface PageResult<T> {
  items: T[];
  next_cursor: string | null;
}

// ==================== Family Long-Term Memory ====================

export type MemoryDomain = "health" | "family_life" | "schedule" | "assets" | "kids" | "home" | string;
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

export interface MemoryMetricKeySummary {
  entity_id: string;
  metric_key: string;
  metric_label: string;
  unit: string;
  domain: MemoryDomain;
  count: number;
  latest_measured_at: string;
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

export type MemoryOrigin = "agent" | "scribe" | "dreaming";
export type MemoryAutoLogStatus = "committed" | "reverted" | "merged" | "decayed";
export type MemoryDreamingTrigger = "scheduled" | "catchup" | "manual";
export type MemoryDreamingRunStatus = "running" | "completed" | "failed";
export type MemoryDreamingActionType = "HARVEST" | "MERGE" | "DECAY" | "PROPOSE" | "SUMMARY";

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
  origin?: MemoryOrigin;
  fingerprint?: string | null;
  idempotency_key?: string | null;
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
  origin?: MemoryOrigin;
  idempotency_key?: string | null;
  merged_into_id?: string | null;
}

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

export interface MemoryServiceHealth {
  reachable: boolean;
  graph_ready: boolean;
  status: string;
  backend?: string;
  database?: string;
  group_id?: string;
  embedding_model?: string;
  embedding_dim?: number;
  detail?: string;
}

export interface MemoryOverviewResponse {
  enabled: boolean;
  auto_commit_l0: boolean;
  dreaming_enabled?: boolean;
  dreaming_hour_local?: number;
  latest_dreaming_run?: MemoryDreamingRunRecord | null;
  scribe_jobs_pending?: number;
  today: string;
  entities: MemoryEntityRecord[];
  relations: MemoryRelationRecord[];
  redlines: MemoryFactRecord[];
  pending_proposals_count: number;
  upcoming_reminders: MemoryReminderRecord[];
  recent_auto_logs: MemoryAutoLogRecord[];
  outbox: { pending: number; synced: number; failed: number };
  graph_health: MemoryServiceHealth;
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

export interface MemoryGraphNode {
  uuid: string;
  name: string;
  labels: string[];
  summary: string;
  created_at: string | null;
}

export interface MemoryGraphEdge {
  uuid: string;
  name: string;
  fact: string;
  source_node_uuid: string;
  source_name: string;
  target_node_uuid: string;
  target_name: string;
  valid_at: string | null;
  invalid_at: string | null;
  created_at: string | null;
}

export interface MemoryGraphOverviewResponse {
  group_id: string;
  nodes: MemoryGraphNode[];
  edges: MemoryGraphEdge[];
}
