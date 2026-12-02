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
  | "span.start"
  | "span.end";

export type EphemeralEventType =
  | "agent.message_delta"
  | "agent.thinking_delta"
  | "agent.message_snapshot"
  | "agent.tool_output_delta"
  | "session.compaction_status";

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
