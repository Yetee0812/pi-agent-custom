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
