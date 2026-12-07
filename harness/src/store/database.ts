import type { SqliteDatabase } from "@earendil-works/chord/sqlite";
import {
  NodeSqliteDatabase,
  openNodeSqliteDatabase,
  type NodeSqliteDatabaseOptions,
} from "@earendil-works/pi-durable/storage/sqlite/node";
import { SqliteStorage } from "@earendil-works/pi-durable/storage/sqlite";

export interface SharedSqliteBundle {
  db: NodeSqliteDatabase;
  piStorage: SqliteStorage;
  dbPath: string;
  close(): Promise<void>;
}

const CONTROL_PLANE_DDL = `
CREATE TABLE IF NOT EXISTS environments (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  latest_version INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS environment_versions (
  environment_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  base_image TEXT NOT NULL,
  base_image_digest TEXT,
  packages_json TEXT NOT NULL,
  init_script TEXT,
  exclude_init_script INTEGER NOT NULL DEFAULT 0,
  env_json TEXT NOT NULL,
  networking_json TEXT NOT NULL,
  spec_json TEXT NOT NULL,
  image_hash TEXT NOT NULL,
  image_tag TEXT NOT NULL,
  build_status TEXT NOT NULL DEFAULT 'NONE',
  last_build_id TEXT,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (environment_id, version),
  FOREIGN KEY (environment_id) REFERENCES environments(id)
);

CREATE INDEX IF NOT EXISTS idx_env_versions_hash ON environment_versions(image_hash);

CREATE TABLE IF NOT EXISTS environment_builds (
  id TEXT PRIMARY KEY,
  environment_id TEXT NOT NULL,
  environment_version INTEGER NOT NULL,
  image_hash TEXT NOT NULL,
  image_tag TEXT NOT NULL,
  status TEXT NOT NULL,
  logs TEXT NOT NULL DEFAULT '',
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_env_builds_env ON environment_builds(environment_id, started_at DESC);

CREATE TABLE IF NOT EXISTS agents (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  latest_version INTEGER NOT NULL DEFAULT 1,
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_versions (
  agent_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  model_tier TEXT,
  model_ref TEXT,
  system_prompt TEXT NOT NULL DEFAULT '',
  builtin_tools_json TEXT NOT NULL DEFAULT '[]',
  custom_tools_json TEXT NOT NULL DEFAULT '[]',
  permission_policy_json TEXT NOT NULL DEFAULT '{}',
  mcp_servers_json TEXT NOT NULL DEFAULT '[]',
  mcp_tools_cache_json TEXT NOT NULL DEFAULT '{}',
  skills_json TEXT NOT NULL DEFAULT '[]',
  multiagent_json TEXT,
  compaction_json TEXT,
  max_turns INTEGER,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (agent_id, version),
  FOREIGN KEY (agent_id) REFERENCES agents(id)
);

CREATE TABLE IF NOT EXISTS sessions (
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  agent_version INTEGER NOT NULL,
  environment_id TEXT NOT NULL,
  environment_version INTEGER NOT NULL,
  conversation_id TEXT NOT NULL UNIQUE,
  overrides_json TEXT NOT NULL DEFAULT '{}',
  resources_json TEXT NOT NULL DEFAULT '[]',
  vault_ids_json TEXT NOT NULL DEFAULT '[]',
  status TEXT NOT NULL DEFAULT 'idle',
  sandbox_status TEXT NOT NULL DEFAULT 'cold',
  stop_reason TEXT,
  usage_json TEXT NOT NULL DEFAULT '{}',
  workspace_dir TEXT NOT NULL,
  home_dir TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  archived_at INTEGER
);

CREATE INDEX IF NOT EXISTS idx_sessions_status ON sessions(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_sessions_conv ON sessions(conversation_id);

CREATE TABLE IF NOT EXISTS files (
  id TEXT PRIMARY KEY,
  filename TEXT NOT NULL,
  size_bytes INTEGER NOT NULL,
  storage_path TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mime_type TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS events (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  thread_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  request_id TEXT,
  source_key TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(session_id, seq)
);

CREATE INDEX IF NOT EXISTS idx_events_session_seq ON events(session_id, seq ASC);
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_source_key ON events(session_id, source_key) WHERE source_key IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS idx_events_request_id ON events(session_id, request_id) WHERE request_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS event_cursors (
  session_id TEXT PRIMARY KEY,
  last_entry_id TEXT,
  last_seq INTEGER NOT NULL DEFAULT 0,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS pending_interactions (
  tool_use_id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  task_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  signal_key TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  input_json TEXT NOT NULL,
  deadline_ms INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_pending_session ON pending_interactions(session_id, status);

CREATE TABLE IF NOT EXISTS vaults (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS vault_credentials (
  id TEXT PRIMARY KEY,
  vault_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  target TEXT NOT NULL,
  header_name TEXT NOT NULL DEFAULT 'Authorization',
  header_prefix TEXT NOT NULL DEFAULT 'Bearer ',
  encrypted_payload TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (vault_id) REFERENCES vaults(id)
);

CREATE INDEX IF NOT EXISTS idx_vault_creds_vault ON vault_credentials(vault_id);

CREATE TABLE IF NOT EXISTS idempotent_requests (
  session_id TEXT NOT NULL,
  scope TEXT NOT NULL,
  request_id TEXT NOT NULL,
  response_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (session_id, scope, request_id)
);

-- ==================== Family Long-Term Memory Tables ====================

CREATE TABLE IF NOT EXISTS memory_entities (
  id TEXT PRIMARY KEY,
  entity_type TEXT NOT NULL,
  canonical_name TEXT NOT NULL,
  display_label TEXT NOT NULL,
  domain TEXT NOT NULL DEFAULT 'family_life',
  core_summary TEXT NOT NULL DEFAULT '',
  meta_json TEXT NOT NULL DEFAULT '{}',
  archived INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS memory_entity_aliases (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  is_primary INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(entity_id, alias),
  FOREIGN KEY (entity_id) REFERENCES memory_entities(id)
);
CREATE INDEX IF NOT EXISTS idx_mem_aliases_alias ON memory_entity_aliases(alias);

CREATE TABLE IF NOT EXISTS memory_relations (
  id TEXT PRIMARY KEY,
  from_entity_id TEXT NOT NULL,
  relation_type TEXT NOT NULL,
  to_entity_id TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  valid_from TEXT,
  valid_until TEXT,
  meta_json TEXT NOT NULL DEFAULT '{}',
  source_episode_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (from_entity_id) REFERENCES memory_entities(id),
  FOREIGN KEY (to_entity_id) REFERENCES memory_entities(id)
);
CREATE INDEX IF NOT EXISTS idx_mem_rel_from ON memory_relations(from_entity_id, status);
CREATE INDEX IF NOT EXISTS idx_mem_rel_to ON memory_relations(to_entity_id, status);

CREATE TABLE IF NOT EXISTS memory_facts (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  category TEXT NOT NULL,
  fact_key TEXT NOT NULL,
  summary TEXT NOT NULL,
  payload_json TEXT NOT NULL DEFAULT '{}',
  is_redline INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'active',
  superseded_by TEXT,
  valid_from TEXT,
  valid_until TEXT,
  source_session_id TEXT,
  source_file_ids_json TEXT NOT NULL DEFAULT '[]',
  graphiti_episode_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  FOREIGN KEY (entity_id) REFERENCES memory_entities(id)
);
CREATE INDEX IF NOT EXISTS idx_mem_facts_entity_status ON memory_facts(entity_id, status, is_redline);
CREATE INDEX IF NOT EXISTS idx_mem_facts_key ON memory_facts(entity_id, fact_key, status);

CREATE TABLE IF NOT EXISTS memory_episodes (
  id TEXT PRIMARY KEY,
  domain TEXT NOT NULL,
  event_type TEXT NOT NULL,
  title TEXT NOT NULL,
  occurred_at TEXT NOT NULL,
  summary TEXT NOT NULL,
  detail_json TEXT NOT NULL DEFAULT '{}',
  participant_ids_json TEXT NOT NULL DEFAULT '[]',
  file_ids_json TEXT NOT NULL DEFAULT '[]',
  source_session_id TEXT,
  graphiti_episode_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mem_episodes_time ON memory_episodes(domain, occurred_at DESC);

CREATE TABLE IF NOT EXISTS memory_metrics (
  id TEXT PRIMARY KEY,
  entity_id TEXT NOT NULL,
  domain TEXT NOT NULL,
  metric_key TEXT NOT NULL,
  metric_label TEXT NOT NULL,
  value_num REAL NOT NULL,
  unit TEXT NOT NULL DEFAULT '',
  ref_low REAL,
  ref_high REAL,
  abnormal_flag TEXT,
  measured_at TEXT NOT NULL,
  episode_id TEXT,
  file_id TEXT,
  notes TEXT,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (entity_id) REFERENCES memory_entities(id)
);
CREATE INDEX IF NOT EXISTS idx_mem_metrics_series ON memory_metrics(entity_id, metric_key, measured_at DESC);

CREATE TABLE IF NOT EXISTS memory_reminders (
  id TEXT PRIMARY KEY,
  entity_id TEXT,
  domain TEXT NOT NULL,
  title TEXT NOT NULL,
  notes TEXT NOT NULL DEFAULT '',
  due_at TEXT NOT NULL,
  recurrence_rule TEXT,
  advance_notice_days INTEGER NOT NULL DEFAULT 7,
  status TEXT NOT NULL DEFAULT 'active',
  source_episode_id TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_mem_reminders_due ON memory_reminders(status, due_at ASC);

CREATE TABLE IF NOT EXISTS memory_proposals (
  id TEXT PRIMARY KEY,
  batch_id TEXT NOT NULL,
  session_id TEXT NOT NULL,
  source_entry_range_json TEXT NOT NULL DEFAULT '{}',
  kind TEXT NOT NULL,
  action TEXT NOT NULL,
  domain TEXT NOT NULL,
  risk_level TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL,
  target_entity_id TEXT,
  existing_snapshot_json TEXT,
  proposed_payload_json TEXT NOT NULL,
  clarification_question TEXT,
  confidence REAL NOT NULL DEFAULT 0.8,
  status TEXT NOT NULL DEFAULT 'pending',
  resolution_note TEXT,
  resolved_at INTEGER,
  created_at INTEGER NOT NULL,
  origin TEXT NOT NULL DEFAULT 'agent',
  fingerprint TEXT,
  idempotency_key TEXT
);
CREATE INDEX IF NOT EXISTS idx_mem_proposals_status ON memory_proposals(status, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_mem_proposals_session ON memory_proposals(session_id, batch_id);

CREATE TABLE IF NOT EXISTS memory_auto_logs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  summary TEXT NOT NULL,
  domain TEXT NOT NULL,
  graphiti_episode_id TEXT,
  status TEXT NOT NULL DEFAULT 'committed',
  created_at INTEGER NOT NULL,
  reverted_at INTEGER,
  origin TEXT NOT NULL DEFAULT 'agent',
  idempotency_key TEXT,
  merged_into_id TEXT
);
CREATE INDEX IF NOT EXISTS idx_mem_auto_logs_session ON memory_auto_logs(session_id, created_at DESC);

CREATE TABLE IF NOT EXISTS memory_distillation_cursors (
  session_id TEXT PRIMARY KEY,
  last_entry_id INTEGER NOT NULL DEFAULT 0,
  last_distilled_at INTEGER NOT NULL,
  status TEXT NOT NULL DEFAULT 'idle',
  last_error TEXT
);

CREATE TABLE IF NOT EXISTS memory_scribe_jobs (
  id TEXT PRIMARY KEY,
  session_id TEXT NOT NULL,
  conversation_id TEXT NOT NULL,
  from_entry_id INTEGER NOT NULL,
  to_entry_id INTEGER NOT NULL,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  scribe_conversation_id TEXT,
  attempts INTEGER NOT NULL DEFAULT 0,
  result_json TEXT NOT NULL DEFAULT '{}',
  last_error TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  finished_at INTEGER,
  UNIQUE(session_id, to_entry_id)
);
CREATE INDEX IF NOT EXISTS idx_mem_scribe_jobs_status ON memory_scribe_jobs(status, created_at ASC);
CREATE INDEX IF NOT EXISTS idx_mem_scribe_jobs_scribe_conv ON memory_scribe_jobs(scribe_conversation_id) WHERE scribe_conversation_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS memory_dreaming_runs (
  id TEXT PRIMARY KEY,
  trigger TEXT NOT NULL,
  status TEXT NOT NULL,
  window_start_at INTEGER NOT NULL,
  window_end_at INTEGER NOT NULL,
  stats_json TEXT NOT NULL DEFAULT '{}',
  actions_json TEXT NOT NULL DEFAULT '[]',
  summary TEXT NOT NULL DEFAULT '',
  error TEXT,
  heartbeat_at INTEGER NOT NULL,
  started_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mem_dreaming_runs_started ON memory_dreaming_runs(started_at DESC);

CREATE TABLE IF NOT EXISTS memory_sync_outbox (
  id TEXT PRIMARY KEY,
  op_type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'pending',
  attempts INTEGER NOT NULL DEFAULT 0,
  next_retry_at INTEGER NOT NULL,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  synced_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mem_outbox_pending ON memory_sync_outbox(status, next_retry_at ASC);

CREATE VIRTUAL TABLE IF NOT EXISTS memory_fts USING fts5(
  ref_type,
  ref_id,
  domain,
  title,
  body,
  tokenize = 'unicode61'
);
`;

async function ensureColumn(
  db: NodeSqliteDatabase,
  table: string,
  column: string,
  definition: string,
): Promise<void> {
  const cols = await db.all<{ name: string }>(`PRAGMA table_info(${table})`);
  if (!cols.some((c) => c.name === column)) {
    await db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definition}`);
  }
}

async function runIncrementalMigrations(db: NodeSqliteDatabase): Promise<void> {
  // v2 memory columns on pre-existing v1 databases
  await ensureColumn(db, "memory_proposals", "origin", "TEXT NOT NULL DEFAULT 'agent'");
  await ensureColumn(db, "memory_proposals", "fingerprint", "TEXT");
  await ensureColumn(db, "memory_proposals", "idempotency_key", "TEXT");

  await ensureColumn(db, "memory_auto_logs", "origin", "TEXT NOT NULL DEFAULT 'agent'");
  await ensureColumn(db, "memory_auto_logs", "idempotency_key", "TEXT");
  await ensureColumn(db, "memory_auto_logs", "merged_into_id", "TEXT");

  await db.exec(`
    CREATE INDEX IF NOT EXISTS idx_mem_proposals_fingerprint
      ON memory_proposals(fingerprint, status, resolved_at DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_proposals_idem
      ON memory_proposals(idempotency_key) WHERE idempotency_key IS NOT NULL;
    CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_auto_logs_idem
      ON memory_auto_logs(idempotency_key) WHERE idempotency_key IS NOT NULL;
  `);
}

/**
 * Opens a single SQLite WAL database shared between pi-durable (pi_ prefixed tables)
 * and the Harness control-plane tables.
 */
export async function openSharedSqlite(
  dbPath: string,
  options?: NodeSqliteDatabaseOptions,
): Promise<SharedSqliteBundle> {
  const db = await openNodeSqliteDatabase(dbPath, {
    busyTimeoutMs: 5000,
    ...options,
  });
  await db.exec(CONTROL_PLANE_DDL);
  await runIncrementalMigrations(db);
  const piStorage = await SqliteStorage.open(db as SqliteDatabase, { prefix: "pi_" });

  return {
    db,
    piStorage,
    dbPath,
    async close() {
      await piStorage.close({ abortSignal: undefined } as never);
    },
  };
}
