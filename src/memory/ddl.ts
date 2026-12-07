/**
 * F1: 家庭健康 PA 记忆服务 — 范围实体与访问关系表。
 * 真值记忆条目（F3+）后续再加；此处只建骨架与权限所需表。
 */
export const MEMORY_DDL = `
CREATE TABLE IF NOT EXISTS mem_operators (
  id TEXT PRIMARY KEY,
  display_name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mem_families (
  id TEXT PRIMARY KEY,
  name TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mem_family_access (
  operator_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  role TEXT NOT NULL DEFAULT 'caregiver',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (operator_id, family_id),
  FOREIGN KEY (operator_id) REFERENCES mem_operators(id),
  FOREIGN KEY (family_id) REFERENCES mem_families(id)
);

CREATE INDEX IF NOT EXISTS idx_mem_family_access_family ON mem_family_access(family_id);

CREATE TABLE IF NOT EXISTS mem_members (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  name TEXT NOT NULL,
  relation TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL,
  FOREIGN KEY (family_id) REFERENCES mem_families(id)
);

CREATE INDEX IF NOT EXISTS idx_mem_members_family ON mem_members(family_id);

CREATE TABLE IF NOT EXISTS mem_matters (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  title TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  FOREIGN KEY (family_id) REFERENCES mem_families(id),
  FOREIGN KEY (member_id) REFERENCES mem_members(id)
);

CREATE INDEX IF NOT EXISTS idx_mem_matters_member ON mem_matters(member_id);
CREATE INDEX IF NOT EXISTS idx_mem_matters_family ON mem_matters(family_id);

CREATE TABLE IF NOT EXISTS mem_member_aliases (
  member_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  alias TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (member_id, alias)
);

CREATE INDEX IF NOT EXISTS idx_mem_member_aliases_family ON mem_member_aliases(family_id, alias);

CREATE TABLE IF NOT EXISTS mem_files (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  filename TEXT NOT NULL,
  mime TEXT NOT NULL,
  storage_path TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_files_member ON mem_files(member_id);

CREATE TABLE IF NOT EXISTS mem_records (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  source_type TEXT NOT NULL,
  status TEXT NOT NULL,
  kind TEXT NOT NULL DEFAULT 'entry',
  body TEXT NOT NULL,
  file_id TEXT,
  question_id TEXT,
  supersedes_id TEXT,
  confirmed_by TEXT,
  valid_at INTEGER,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_records_member ON mem_records(member_id, status, created_at);
CREATE INDEX IF NOT EXISTS idx_mem_records_family ON mem_records(family_id, created_at);

CREATE TABLE IF NOT EXISTS mem_record_matters (
  record_id TEXT NOT NULL,
  matter_id TEXT NOT NULL,
  PRIMARY KEY (record_id, matter_id)
);

CREATE INDEX IF NOT EXISTS idx_mem_record_matters_matter ON mem_record_matters(matter_id);

CREATE TABLE IF NOT EXISTS mem_lab_items (
  id TEXT PRIMARY KEY,
  record_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  item_name TEXT NOT NULL,
  value_text TEXT NOT NULL DEFAULT '',
  unit TEXT NOT NULL DEFAULT '',
  ref_range TEXT NOT NULL DEFAULT '',
  observed_at INTEGER,
  certainty TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_lab_items_member ON mem_lab_items(member_id, item_name);
CREATE INDEX IF NOT EXISTS idx_mem_lab_items_record ON mem_lab_items(record_id);

CREATE TABLE IF NOT EXISTS mem_questions (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  text TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'open',
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_questions_matter ON mem_questions(matter_id, status);

CREATE TABLE IF NOT EXISTS mem_snapshots (
  id TEXT PRIMARY KEY,
  matter_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  operator_id TEXT NOT NULL,
  pin_json TEXT NOT NULL,
  question TEXT NOT NULL,
  file_ids_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_snapshots_matter ON mem_snapshots(matter_id, created_at);

CREATE TABLE IF NOT EXISTS mem_record_edges (
  src_id TEXT NOT NULL,
  dst_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (src_id, dst_id, kind)
);

CREATE INDEX IF NOT EXISTS idx_mem_record_edges_dst ON mem_record_edges(dst_id, kind);

CREATE TABLE IF NOT EXISTS mem_job_runs (
  job TEXT PRIMARY KEY,
  last_date TEXT NOT NULL,
  ran_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS mem_agent_sessions (
  session_id TEXT PRIMARY KEY,
  operator_id TEXT NOT NULL,
  family_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  matter_id TEXT,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_agent_sessions_scope
  ON mem_agent_sessions(operator_id, family_id, member_id, matter_id);

-- L0 原始原料（方案 §2.1）：每轮对话原文同步落库，只作抽取原料与溯源，不参与真值召回。
CREATE TABLE IF NOT EXISTS mem_l0_turns (
  id TEXT PRIMARY KEY,
  session_id TEXT,
  conversation_id TEXT,
  family_id TEXT NOT NULL,
  member_id TEXT NOT NULL,
  matter_id TEXT,
  role TEXT NOT NULL,
  text TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_l0_member ON mem_l0_turns(member_id, created_at);

-- 向量检索（方案 §1-1/§1-2）：表存正文与状态；向量只存切片。
-- channel 隔离真值（active）与草稿（draft）两套索引（方案 §7：真值向量与草稿检索隔离）。
CREATE TABLE IF NOT EXISTS mem_vec_chunks (
  id TEXT PRIMARY KEY,
  channel TEXT NOT NULL,
  member_id TEXT NOT NULL,
  ref_id TEXT NOT NULL,
  text TEXT NOT NULL,
  vector BLOB NOT NULL,
  dim INTEGER NOT NULL,
  model TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE (channel, ref_id)
);

CREATE INDEX IF NOT EXISTS idx_mem_vec_member ON mem_vec_chunks(channel, member_id);

-- 文档式记忆（LLM Wiki）：一主题一页，按成员隔离；更新追加 revision，不覆盖历史。
CREATE TABLE IF NOT EXISTS mem_wiki_pages (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  member_id TEXT,
  slug TEXT NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  source_file_id TEXT,
  revision INTEGER NOT NULL DEFAULT 1,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_wiki_scope
  ON mem_wiki_pages(family_id, ifnull(member_id, ''), slug);
CREATE INDEX IF NOT EXISTS idx_mem_wiki_member ON mem_wiki_pages(member_id, updated_at);

CREATE TABLE IF NOT EXISTS mem_wiki_revisions (
  id TEXT PRIMARY KEY,
  page_id TEXT NOT NULL,
  revision INTEGER NOT NULL,
  title TEXT NOT NULL,
  summary TEXT NOT NULL DEFAULT '',
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_mem_wiki_revisions_page ON mem_wiki_revisions(page_id, revision);

-- 领域实体别名（药物/病症）：商品名/俗称 → 通用名。seed 内置 + 写入时 LLM 学习，供召回扩展。
CREATE TABLE IF NOT EXISTS mem_entity_aliases (
  kind TEXT NOT NULL,
  alias TEXT NOT NULL,
  canonical TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'seed',
  created_at INTEGER NOT NULL,
  PRIMARY KEY (kind, alias)
);

-- 疑似同一人合并建议：规则预筛 + LLM 复核，档案页确认后才走 merge（禁止自动合并）。
CREATE TABLE IF NOT EXISTS mem_member_merge_suggestions (
  id TEXT PRIMARY KEY,
  family_id TEXT NOT NULL,
  member_a_id TEXT NOT NULL,
  member_b_id TEXT NOT NULL,
  score REAL,
  reason TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE UNIQUE INDEX IF NOT EXISTS idx_mem_merge_suggest_pair
  ON mem_member_merge_suggestions(family_id, member_a_id, member_b_id);
CREATE INDEX IF NOT EXISTS idx_mem_merge_suggest_status
  ON mem_member_merge_suggestions(family_id, status);
`;

/** 已有库补列。重复执行时忽略 duplicate column。 */
export const MEMORY_ALTERS = [
  `ALTER TABLE mem_members ADD COLUMN relation TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_members ADD COLUMN allergies TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_members ADD COLUMN chronic TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_members ADD COLUMN taboo TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_members ADD COLUMN medications TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_members ADD COLUMN profile TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_matters ADD COLUMN goal TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_matters ADD COLUMN waiting TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_matters ADD COLUMN next_step TEXT NOT NULL DEFAULT ''`,
  `ALTER TABLE mem_matters ADD COLUMN revisit_at INTEGER`,
  `ALTER TABLE mem_records ADD COLUMN invalid_at INTEGER`,
  `ALTER TABLE mem_members ADD COLUMN merged_into TEXT`,
] as const;

/** 用于健康检查：这些表必须存在 */
export const MEMORY_REQUIRED_TABLES = [
  "mem_operators",
  "mem_families",
  "mem_family_access",
  "mem_members",
  "mem_matters",
  "mem_files",
  "mem_records",
  "mem_record_matters",
  "mem_lab_items",
  "mem_questions",
  "mem_snapshots",
  "mem_member_aliases",
  "mem_record_edges",
  "mem_job_runs",
  "mem_agent_sessions",
  "mem_l0_turns",
  "mem_vec_chunks",
] as const;
