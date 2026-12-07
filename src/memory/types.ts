export type MemoryOperator = {
  id: string;
  display_name: string;
  created_at: number;
};

export type MemoryFamily = {
  id: string;
  name: string;
  created_at: number;
};

export type MemoryMember = {
  id: string;
  family_id: string;
  name: string;
  relation: string;
  created_at: number;
};

export type MemoryMatter = {
  id: string;
  family_id: string;
  member_id: string;
  title: string;
  created_at: number;
};

export type MemoryAccessScope = {
  operator_id: string;
  family_id: string;
  member_id?: string;
  matter_id?: string;
};

export type MemoryAccessDeniedReason =
  | "OPERATOR_NOT_FOUND"
  | "FAMILY_NOT_FOUND"
  | "NO_FAMILY_ACCESS"
  | "MEMBER_NOT_FOUND"
  | "MEMBER_FAMILY_MISMATCH"
  | "MATTER_NOT_FOUND"
  | "MATTER_SCOPE_MISMATCH";

export type MemoryAccessCheckResult =
  | { allowed: true }
  | { allowed: false; code: MemoryAccessDeniedReason; message: string };

export type MemoryHealthStatus = {
  status: "ok" | "degraded";
  tables_ok: boolean;
  missing_tables: string[];
};

export type SourceType = "报告" | "本人感受" | "家属转述" | "医生确认";
export type RecordStatus = "draft" | "active" | "superseded";
export type RecordKind = "entry" | "suggestion";
export type RecordEdgeKind = "supersedes" | "same_metric" | "related";
export type LabCertainty = "determined" | "uncertain";
export type QuestionStatus = "open" | "partial" | "verified";

export type MatterDetail = MemoryMatter & {
  goal: string;
  waiting: string;
  next_step: string;
  revisit_at: number | null;
};

export type MemberProfile = MemoryMember & {
  profile: string;
  merged_into: string | null;
  allergies: string;
  chronic: string;
  taboo: string;
  medications: string;
};

/** L3 第一层关键槽（方案 §1-6/§1-12）：档案手填视同确认。 */
export type MemberSlots = {
  allergies: string;
  chronic: string;
  taboo: string;
  medications: string;
};

/** L0 原始原料（方案 §2.1）：每轮对话原文，短时底座、可溯源，不自动升格。 */
export type L0Turn = {
  id: string;
  session_id: string | null;
  conversation_id: string | null;
  family_id: string;
  member_id: string;
  matter_id: string | null;
  role: "user" | "assistant";
  text: string;
  created_at: number;
};

/** 每轮注入 Agent 的必传块（方案 §1-6/§6.3）：短画像 + 第一层关键槽 + Pin 三格。 */
export type InjectionBundle = {
  member: { id: string; name: string; profile: string };
  first_layer: {
    matters: Array<{ id: string; title: string; goal: string }>;
    slots: MemberSlots;
  };
  pin: MatterPin | null;
  /** 文档记忆索引（LLM Wiki）：每轮注入标题+摘要，全文按需 read_file wiki:<slug>。 */
  wiki: Array<{ slug: string; title: string; summary: string; updated_at: number }>;
};

export type MemoryFile = {
  id: string;
  family_id: string;
  member_id: string;
  filename: string;
  mime: string;
  storage_path: string;
  created_at: number;
};

export type MemoryRecord = {
  id: string;
  family_id: string;
  member_id: string;
  source_type: SourceType;
  status: RecordStatus;
  kind: RecordKind;
  body: string;
  file_id: string | null;
  question_id: string | null;
  supersedes_id: string | null;
  confirmed_by: string | null;
  valid_at: number | null;
  invalid_at: number | null;
  created_at: number;
};

/** 实体歧义候选（方案 §5.2）：高置信直接绑定，中置信出澄清卡片。 */
export type EntityCandidate = {
  member_id: string;
  name: string;
  relation: string;
  matched_by: "name" | "alias";
  aliases: string[];
};

export type EntityCheck =
  | { status: "new" }
  | { status: "matched"; candidates: EntityCandidate[] }
  | { status: "ambiguous"; candidates: EntityCandidate[] };

export type CreateMemberCheckedResult =
  | { created: true; member: MemoryMember }
  | { created: false; entity_check: EntityCheck };

export type LabItemInput = {
  item_name: string;
  value_text?: string;
  unit?: string;
  ref_range?: string;
  observed_at?: number | null;
  certainty: LabCertainty;
};

export type LabItem = {
  id: string;
  record_id: string;
  member_id: string;
  item_name: string;
  value_text: string;
  unit: string;
  ref_range: string;
  observed_at: number | null;
  certainty: LabCertainty;
  created_at: number;
};

export type MatterQuestion = {
  id: string;
  matter_id: string;
  family_id: string;
  member_id: string;
  text: string;
  status: QuestionStatus;
  created_at: number;
};

export type PinItem = {
  id: string;
  kind: "record" | "lab" | "question" | "plan";
  text: string;
  source_type?: SourceType;
  file_id?: string | null;
  record_id?: string;
  unconfirmed?: boolean;
};

export type MatterPin = {
  known: PinItem[];
  to_verify: PinItem[];
  next: PinItem[];
};

/** 文档式记忆（LLM Wiki）页面：一主题一页，更新追加 revision 不覆盖。 */
export type WikiPage = {
  id: string;
  family_id: string;
  member_id: string | null;
  slug: string;
  title: string;
  summary: string;
  content: string;
  source_file_id: string | null;
  revision: number;
  created_at: number;
  updated_at: number;
};

/** 疑似同一人合并建议：档案页确认后才合并，驳回过的不重复提示。 */
export type MergeSuggestion = {
  id: string;
  family_id: string;
  member_a_id: string;
  member_b_id: string;
  score: number | null;
  reason: string;
  status: "pending" | "dismissed" | "merged";
  created_at: number;
  updated_at: number;
};

export type DeliverySnapshot = {
  id: string;
  matter_id: string;
  family_id: string;
  member_id: string;
  operator_id: string;
  pin: MatterPin;
  question: string;
  file_ids: string[];
  created_at: number;
};

/** PA 对话会话与记忆范围（成员/事项）的绑定，供会话工具做权限校验与上下文注入。 */
export interface AgentSessionScope {
  session_id: string;
  operator_id: string;
  family_id: string;
  member_id: string;
  matter_id: string | null;
  created_at: number;
}
