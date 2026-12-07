import fs from "node:fs";
import path from "node:path";
import { DomainError } from "../runtime/service.js";
import { newId } from "../store/repositories.js";
import { getEmbedder } from "./embedding.js";
import type { MilvusVectorStore } from "./vector-store.js";
import type { HealthStore } from "./health-store.js";
import type { MergeAdvisor, RecallQueryRewriter, RecallReranker } from "./llm-judge.js";
import type { MemoryRepository } from "./repository.js";
import {
  addShanghaiDays,
  isQuestionText,
  shanghaiDateKey,
  shanghaiDayStart,
  shanghaiParts,
} from "./time.js";
import type {
  CreateMemberCheckedResult,
  EntityCandidate,
  InjectionBundle,
  LabItem,
  LabItemInput,
  MatterPin,
  MergeSuggestion,
  MemberProfile,
  MemoryAccessScope,
  MemoryRecord,
  PinItem,
  QuestionStatus,
  SourceType,
  WikiPage,
} from "./types.js";

export type CareContext = {
  repo: MemoryRepository;
  health: HealthStore;
  filesDir: string;
  assertAccess(scope: MemoryAccessScope): Promise<void>;
  /** 向量库（产品拍板 Milvus）：按成员+通道隔离检索；未配置/不可用时召回自动降级关键词通道。 */
  vectors?: MilvusVectorStore;
  /** 弱召回改写器（方案 §6.1 第 7 步）；未配置时跳过改写。 */
  rewriter?: RecallQueryRewriter;
  /** 召回重排器（借鉴 Graphiti rerank 层）：候选多且分数接近时精排；未配置时跳过。 */
  reranker?: RecallReranker;
  /** 疑似同一人合并复核器：规则预筛命中后 LLM 复核降误报；未配置时只留规则建议。 */
  mergeAdvisor?: MergeAdvisor;
};

function scopeOf(input: {
  operator_id: string;
  family_id: string;
  member_id?: string;
  matter_id?: string;
}): MemoryAccessScope {
  return {
    operator_id: input.operator_id,
    family_id: input.family_id,
    member_id: input.member_id,
    matter_id: input.matter_id,
  };
}

function labHasFact(item: LabItemInput): boolean {
  return Boolean(item.value_text?.trim() || item.unit?.trim() || item.ref_range?.trim() || item.observed_at);
}

/**
 * 指标名归一（方案 §5.1 同结论槽）：常见别名与单位后缀归并到同一键，
 * 「总胆固醇 TC」与「总胆固醇」按同一槽判定冲突/时序。
 */
const LAB_CANONICAL: Array<[RegExp, string]> = [
  [/低密度脂蛋白|ldl/i, "低密度脂蛋白胆固醇"],
  [/高密度脂蛋白|hdl/i, "高密度脂蛋白胆固醇"],
  [/总胆固醇|cholesterol/i, "总胆固醇"],
  [/甘油三酯|triglyceride/i, "甘油三酯"],
  [/空腹血糖|随机血糖|血糖/i, "血糖"],
  [/糖化血红蛋白|hba1c/i, "糖化血红蛋白"],
  [/尿酸|uric/i, "尿酸"],
  [/肌酐|creatinine/i, "肌酐"],
  [/同型半胱氨酸|hcy/i, "同型半胱氨酸"],
  [/收缩压|舒张压|血压/i, "血压"],
];

const LAB_UNIT_SUFFIX =
  /(mmo1|mmol)\/[lL]|μ?mol\/[lL]|mg\/d[lL]|g\/[lL]|μ?g\/[lL]|ng\/ml|pg\/ml|i?u\/l|10\^[0-9]+\/l|×\s*10\^[0-9]+\/l|%|mmHg/g;

function labKey(name: string): string {
  let s = name.trim().toLowerCase().replace(/[（(【].*?[)）】]/g, " ");
  for (const [re, canon] of LAB_CANONICAL) {
    if (re.test(s)) return canon;
  }
  s = s.replace(LAB_UNIT_SUFFIX, " ").replace(/[^a-z0-9\u4e00-\u9fff]+/g, "");
  return s;
}

function normalizeLab(item: LabItemInput): LabItemInput {
  const name = item.item_name.trim();
  const determined = item.certainty === "determined" && Boolean(name) && labHasFact(item);
  return { ...item, item_name: name, certainty: determined ? "determined" : "uncertain" };
}

export function formatLab(item: {
  item_name: string;
  value_text?: string;
  unit?: string;
  ref_range?: string;
  observed_at?: number | null;
}): string {
  const when = item.observed_at ? shanghaiDateKey(item.observed_at) : "日期待补";
  const value = [item.value_text, item.unit].filter(Boolean).join(" ") || "数值待补";
  const ref = item.ref_range ? `（参考 ${item.ref_range}）` : "";
  return `${when} ${item.item_name} ${value}${ref}`;
}

function normText(text: string): string {
  return text.trim().replace(/\s+/g, " ").toLowerCase();
}

/** 锚点事实（确诊/过敏/手术史/长期用药等）时间不衰减（方案 §6.2）。 */
function isAnchorRecord(record: MemoryRecord): boolean {
  return record.source_type === "医生确认" || /(确诊|过敏|手术史|长期用药|禁忌|慢病)/.test(record.body);
}

/**
 * 时间衰减（方案 §6.2 + 事件新鲜度衰减）：
 * - 锚点事实（确诊/过敏/手术史/长期用药等）不衰减；
 * - 期限类（复查/复诊/随访/截止/待办等带日期）过期按天线性衰减、下限 0.2，未过期不衰减；
 * - 其余事件类（测量/就诊/检查等带日期事实）按 valid_at（缺失退回 created_at）算年龄，
 *   指数半衰期 30 天、下限 0.3；未来日期不衰减。
 */
function recencyFactor(record: MemoryRecord, now: number): number {
  if (isAnchorRecord(record)) return 1;
  if (/(复查|复诊|随访|截止|待办|之前|以前)/.test(record.body)) {
    const m = record.body.match(/(\d{4}-\d{2}-\d{2})/);
    if (!m) return 1;
    const due = Date.parse(`${m[1]!}T23:59:59+08:00`);
    if (Number.isNaN(due) || now <= due) return 1;
    const overdueDays = (now - due) / 86_400_000;
    return Math.max(0.2, 1 - overdueDays / 30);
  }
  const anchorAt = record.valid_at ?? record.created_at;
  if (!anchorAt) return 1;
  const ageDays = (now - anchorAt) / 86_400_000;
  if (ageDays <= 0) return 1;
  return Math.max(0.3, Math.pow(0.5, ageDays / 30));
}

export class CareService {
  constructor(private readonly ctx: CareContext) {}

  private async requireMember(familyId: string, memberId: string) {
    const member = await this.ctx.health.getMemberProfile(memberId);
    if (!member) throw new DomainError(404, "MEMBER_NOT_FOUND", "家人不存在");
    if (member.family_id !== familyId) {
      throw new DomainError(400, "MEMBER_FAMILY_MISMATCH", "家人不属于该家庭");
    }
    return member;
  }

  private async requireMatter(familyId: string, memberId: string, matterId: string) {
    const matter = await this.ctx.health.getMatterDetail(matterId);
    if (!matter) throw new DomainError(404, "MATTER_NOT_FOUND", "事项不存在");
    if (matter.family_id !== familyId || matter.member_id !== memberId) {
      throw new DomainError(400, "MATTER_SCOPE_MISMATCH", "事项不属于该家人");
    }
    return matter;
  }

  async saveOriginal(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    filename: string;
    mime?: string;
    content_base64: string;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    const buf = Buffer.from(input.content_base64, "base64");
    if (buf.length === 0) throw new DomainError(400, "EMPTY_FILE", "原件是空的");
    const safe = input.filename.replace(/[^a-zA-Z0-9._\-\u4e00-\u9fff]/g, "_").slice(0, 80) || "report";
    const storage = path.join(this.ctx.filesDir, `${newId("bin")}_${safe}`);
    fs.mkdirSync(this.ctx.filesDir, { recursive: true });
    fs.writeFileSync(storage, buf);
    const file = await this.ctx.health.insertFile({
      family_id: input.family_id,
      member_id: input.member_id,
      filename: input.filename,
      mime: input.mime || "application/octet-stream",
      storage_path: storage,
    });
    return { id: file.id, filename: file.filename, mime: file.mime, created_at: file.created_at };
  }

  async readOriginal(input: { operator_id: string; family_id: string; file_id: string }) {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const file = await this.ctx.health.getFile(input.file_id);
    if (!file || file.family_id !== input.family_id) {
      throw new DomainError(404, "FILE_NOT_FOUND", "原件不存在");
    }
    if (!fs.existsSync(file.storage_path)) {
      throw new DomainError(404, "FILE_MISSING_ON_DISK", "原件文件丢失");
    }
    return { file, bytes: fs.readFileSync(file.storage_path) };
  }

  async saveCheckedReport(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_ids?: string[];
    file_id?: string | null;
    summary?: string;
    observed_at?: number | null;
    items: LabItemInput[];
  }) {
    await this.ctx.assertAccess(scopeOf({ ...input, matter_id: input.matter_ids?.[0] }));
    await this.requireMember(input.family_id, input.member_id);
    for (const matterId of input.matter_ids ?? []) {
      await this.requireMatter(input.family_id, input.member_id, matterId);
    }
    if (input.file_id) {
      const file = await this.ctx.health.getFile(input.file_id);
      if (!file || file.member_id !== input.member_id) {
        throw new DomainError(400, "FILE_MEMBER_MISMATCH", "原件不属于该家人");
      }
    }
    const items = input.items.map(normalizeLab).filter((item) => item.item_name);
    const determined = items.filter((item) => item.certainty === "determined");
    const uncertain = items.filter((item) => item.certainty === "uncertain");
    const summary = input.summary?.trim() ?? "";
    const resolvedItems = determined.map((item) => ({
      ...item,
      observed_at: item.observed_at ?? input.observed_at ?? null,
    }));
    // 内容冲突判定（方案 §5.1）：同人 + 同日 + 同指标槽。值不同 → contradict（旧条被替代）；
    // 同值 → same_fact（合并/NOOP，不重复建）；不同日 → 兼容时序，只连 same_metric 边。
    const resolution = await this.resolveActiveLabConflicts(input.member_id, resolvedItems);
    const effDetermined = resolvedItems.filter((item) => !resolution.sameFactItemKeys.has(labKey(item.item_name)));
    if (determined.length === 0 && uncertain.length === 0 && !summary) {
      throw new DomainError(400, "REPORT_EMPTY", "没有可保存的摘录");
    }
    if (effDetermined.length === 0 && uncertain.length === 0 && !summary) {
      return { active_record: null, draft_record: null, noop: true, superseded_record_ids: [] as string[] };
    }

    let active: MemoryRecord | null = null;
    let draft: MemoryRecord | null = null;
    const supersededRecordIds: string[] = [];
    if (effDetermined.length > 0) {
      const lines = [
        summary,
        ...effDetermined.map((item) => formatLab(item)),
      ].filter(Boolean);
      active = await this.ctx.health.insertRecord({
        family_id: input.family_id,
        member_id: input.member_id,
        source_type: "报告",
        status: "active",
        kind: "entry",
        body: lines.join("\n"),
        file_id: input.file_id ?? null,
        confirmed_by: input.operator_id,
        valid_at: input.observed_at ?? null,
        matter_ids: input.matter_ids,
      });
      await this.ctx.health.insertLabs(
        active.id,
        input.member_id,
        effDetermined,
      );
      supersededRecordIds.push(...(await this.applyLabConflicts(active, resolution, effDetermined)));
    }
    if (uncertain.length > 0 || (summary && effDetermined.length === 0)) {
      const lines = [
        effDetermined.length === 0 ? summary : "",
        ...uncertain.map((item) => formatLab({ ...item, observed_at: item.observed_at ?? input.observed_at ?? null })),
      ].filter(Boolean);
      draft = await this.ctx.health.insertRecord({
        family_id: input.family_id,
        member_id: input.member_id,
        source_type: "报告",
        status: "draft",
        kind: "entry",
        body: lines.join("\n"),
        file_id: input.file_id ?? null,
        valid_at: input.observed_at ?? null,
        matter_ids: input.matter_ids,
      });
      await this.ctx.health.insertLabs(
        draft.id,
        input.member_id,
        uncertain.map((item) => ({ ...item, observed_at: item.observed_at ?? input.observed_at ?? null })),
      );
    }
    return { active_record: active, draft_record: draft, noop: false, superseded_record_ids: supersededRecordIds };
  }

  async saveNote(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_ids?: string[];
    source_type: Extract<SourceType, "本人感受" | "家属转述">;
    body: string;
    valid_at?: number | null;
  }) {
    await this.ctx.assertAccess(scopeOf({ ...input, matter_id: input.matter_ids?.[0] }));
    await this.requireMember(input.family_id, input.member_id);
    for (const matterId of input.matter_ids ?? []) {
      await this.requireMatter(input.family_id, input.member_id, matterId);
    }
    const body = input.body.trim();
    if (!body) throw new DomainError(400, "EMPTY_NOTE", "内容是空的");
    if (isQuestionText(body)) {
      return { discarded: true as const, record: null };
    }
    const record = await this.ctx.health.insertRecord({
      family_id: input.family_id,
      member_id: input.member_id,
      source_type: input.source_type,
      status: "draft",
      kind: "entry",
      body,
      valid_at: input.valid_at ?? null,
      matter_ids: input.matter_ids,
    });
    return { discarded: false as const, record };
  }

  async confirmDoctor(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id: string;
    question_id: string;
    body: string;
    verify_status: Extract<QuestionStatus, "partial" | "verified">;
    supersedes_record_id?: string | null;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMatter(input.family_id, input.member_id, input.matter_id);
    const question = await this.ctx.health.getQuestion(input.question_id);
    if (!question || question.matter_id !== input.matter_id) {
      throw new DomainError(404, "QUESTION_NOT_FOUND", "原问题不存在");
    }
    const body = input.body.trim();
    if (!body) throw new DomainError(400, "EMPTY_NOTE", "医生答复是空的");
    let supersedeTargetId: string | null = null;
    if (input.supersedes_record_id) {
      const old = await this.ctx.health.getRecord(input.supersedes_record_id);
      if (!old || old.member_id !== input.member_id) {
        throw new DomainError(404, "RECORD_NOT_FOUND", "要替换的旧结论不存在");
      }
      if (old.status !== "active") {
        throw new DomainError(400, "NOT_ACTIVE", "只能替换仍有效的结论");
      }
      // 方案 §5.1：同结论槽 = 同人 + 同事项；旧条必须挂在当前事项上（无事项旧条视为个人级结论）。
      const oldMatterIds = await this.ctx.health.listMatterIds(old.id);
      if (oldMatterIds.length > 0 && !oldMatterIds.includes(input.matter_id)) {
        throw new DomainError(400, "SUPERSEDE_MATTER_MISMATCH", "旧结论不属于当前事项");
      }
      supersedeTargetId = old.id;
    }
    const record = await this.ctx.health.insertRecord({
      family_id: input.family_id,
      member_id: input.member_id,
      source_type: "医生确认",
      status: "active",
      kind: "entry",
      body,
      question_id: question.id,
      supersedes_id: input.supersedes_record_id ?? null,
      confirmed_by: input.operator_id,
      valid_at: Date.now(),
      matter_ids: [input.matter_id],
    });
    if (supersedeTargetId) {
      // 先插入新结论再作废旧条（事务）：中途失败最多留下双 active，由夜间任务兜底。
      await this.ctx.health.applySupersedeBatch(record.id, [supersedeTargetId], record.valid_at ?? record.created_at);
    }
    await this.ctx.health.setQuestionStatus(question.id, input.verify_status);
    return { record, question_status: input.verify_status };
  }

  async confirmDraft(input: {
    operator_id: string;
    family_id: string;
    record_id: string;
    supersedes_record_id?: string | null;
  }) {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const record = await this.ctx.health.getRecord(input.record_id);
    if (!record || record.family_id !== input.family_id) {
      throw new DomainError(404, "RECORD_NOT_FOUND", "记录不存在");
    }
    if (record.status !== "draft") {
      throw new DomainError(400, "NOT_DRAFT", "只有草稿可以确认后进入已知");
    }
    if (record.kind === "suggestion") {
      // 建议不是事实：确认「建议」本身不产生任何替换动作（方案 §5.1/§5.2）。
      if (record.body.startsWith("【冲突建议】")) {
        throw new DomainError(
          409,
          "CONFLICT_SUGGESTION_NOT_CONFIRMABLE",
          "冲突建议只是提醒；请核对对应的草稿记录，并在确认时指定要替换的旧结论",
        );
      }
      if (record.body.startsWith("【合并建议】")) {
        throw new DomainError(409, "MERGE_SUGGESTION_NOT_CONFIRMABLE", "成员合并请核对后走成员合并接口");
      }
    }
    let supersedeTargetId: string | null = null;
    if (input.supersedes_record_id) {
      const old = await this.ctx.health.getRecord(input.supersedes_record_id);
      if (!old || old.member_id !== record.member_id) {
        throw new DomainError(404, "RECORD_NOT_FOUND", "要替换的旧结论不存在");
      }
      if (old.status !== "active") {
        throw new DomainError(400, "NOT_ACTIVE", "只能替换仍有效的结论");
      }
      supersedeTargetId = old.id;
    }
    const labs = await this.ctx.health.listLabsByRecord(record.id);
    const resolution = await this.resolveActiveLabConflicts(record.member_id, labs);
    // same_fact：同日同值的有效结论已存在，草稿里这项不再重复生效（方案 §5.1 NOOP）。
    const sameFactLabIds: string[] = [];
    for (const lab of labs) {
      if (resolution.sameFactItemKeys.has(labKey(lab.item_name)) && lab.value_text.trim()) {
        sameFactLabIds.push(lab.id);
      }
    }
    for (const labId of sameFactLabIds) {
      await this.ctx.health.deleteLab(labId);
    }
    const remainingLabs = labs.filter((lab) => !sameFactLabIds.includes(lab.id));
    const autoConflictIds = resolution.supersedeRecordIds.filter((id) => id !== supersedeTargetId);
    // 整张草稿都是同日重复值（正文也只是这些重复项的格式化文本）→ 按 NOOP 拒绝确认。
    const sameFactTexts = new Set(
      labs.filter((lab) => sameFactLabIds.includes(lab.id)).map((lab) => formatLab(lab)),
    );
    const bodyLines = record.body.split("\n").map((line) => line.trim()).filter(Boolean);
    const onlyDuplicates = bodyLines.length > 0 && bodyLines.every((line) => sameFactTexts.has(line));
    if (
      remainingLabs.length === 0 &&
      !supersedeTargetId &&
      autoConflictIds.length === 0 &&
      (!record.body.trim() || onlyDuplicates)
    ) {
      throw new DomainError(409, "SAME_FACT_ALREADY_ACTIVE", "同一天已有相同数值的有效结论，无需重复确认");
    }
    await this.ctx.health.setRecordStatus(record.id, "active", input.operator_id);
    await this.ctx.health.markLabsDetermined(record.id);
    // contradict 自动替代：同日同指标不同值的旧 active 被新条替代。
    const oldRows: MemoryRecord[] = [];
    for (const id of [...autoConflictIds, ...(supersedeTargetId ? [supersedeTargetId] : [])]) {
      const row = await this.ctx.health.getRecord(id);
      if (row) oldRows.push(row);
    }
    oldRows.sort((a, b) => a.created_at - b.created_at);
    if (supersedeTargetId) {
      // 显式指定的替换目标放在最后：supersedes_id 指针指向它。
      const explicit = oldRows.findIndex((row) => row.id === supersedeTargetId);
      if (explicit >= 0 && explicit !== oldRows.length - 1) {
        const picked = oldRows.splice(explicit, 1)[0];
        if (picked) oldRows.push(picked);
      }
    }
    const oldIds = oldRows.map((row) => row.id);
    // 被替代旧记录里、新条没覆盖的指标槽，搬进新条，避免整条作废丢掉别的结论。
    const keptKeys = new Set(remainingLabs.map((lab) => labKey(lab.item_name)));
    for (const oldId of oldIds) {
      const oldLabs = await this.ctx.health.listLabsByRecord(oldId);
      const carry = oldLabs.filter(
        // same_fact 的槽也要搬：旧条被替代后，这个结论仍要在新条里保持有效。
        (lab) => !keptKeys.has(labKey(lab.item_name)),
      );
      if (carry.length > 0) {
        await this.ctx.health.insertLabs(
          record.id,
          record.member_id,
          carry.map((lab) => ({
            item_name: lab.item_name,
            value_text: lab.value_text,
            unit: lab.unit,
            ref_range: lab.ref_range,
            observed_at: lab.observed_at,
            certainty: "determined" as const,
          })),
        );
        for (const lab of carry) keptKeys.add(labKey(lab.item_name));
      }
    }
    await this.ctx.health.applySupersedeBatch(record.id, oldIds, record.valid_at ?? Date.now());
    // 时序兼容的旧条（不同日）：连 same_metric 边，不替代。
    for (const oldId of resolution.seriesOldRecordIds) {
      if (!oldIds.includes(oldId)) {
        await this.ctx.health.insertEdge(oldId, record.id, "same_metric");
      }
    }
    if (record.kind === "suggestion" && record.body.includes("【就诊清单草稿】")) {
      const matterIds = await this.ctx.health.listMatterIds(record.id);
      for (const matterId of matterIds) {
        await this.ctx.health.updateMatter(matterId, { next_step: record.body });
      }
    }
    return {
      record: await this.ctx.health.getRecord(record.id),
      superseded_record_id: oldIds.length > 0 ? oldIds[oldIds.length - 1] : null,
    };
  }

  async addQuestion(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id: string;
    text: string;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMatter(input.family_id, input.member_id, input.matter_id);
    const text = input.text.trim();
    if (!text) throw new DomainError(400, "EMPTY_NOTE", "问题是空的");
    return this.ctx.health.insertQuestion({
      matter_id: input.matter_id,
      family_id: input.family_id,
      member_id: input.member_id,
      text,
    });
  }

  async updateMatter(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id: string;
    title?: string;
    goal?: string;
    waiting?: string;
    next_step?: string;
    revisit_at?: number | null;
    profile?: string;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMatter(input.family_id, input.member_id, input.matter_id);
    await this.ctx.health.updateMatter(input.matter_id, input);
    if (input.profile != null) await this.ctx.health.setProfile(input.member_id, input.profile);
    return this.ctx.health.getMatterDetail(input.matter_id);
  }

  async setProfile(input: { operator_id: string; family_id: string; member_id: string; profile: string }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    await this.ctx.health.setProfile(input.member_id, input.profile);
    return this.ctx.health.getMemberProfile(input.member_id);
  }

  async getPin(input: { operator_id: string; family_id: string; member_id: string; matter_id: string }): Promise<MatterPin> {
    await this.ctx.assertAccess(scopeOf(input));
    const matter = await this.requireMatter(input.family_id, input.member_id, input.matter_id);
    const records = await this.ctx.health.listRecords({ member_id: input.member_id, matter_id: input.matter_id });
    const labs = await this.ctx.health.listLabs({ member_id: input.member_id, matter_id: input.matter_id });
    const questions = await this.ctx.health.listQuestions(input.matter_id);
    const recordById = new Map(records.map((r) => [r.id, r]));

    const known: PinItem[] = [];
    const toVerify: PinItem[] = [];
    for (const record of records) {
      const item: PinItem = {
        id: record.id,
        kind: "record",
        text: record.body,
        source_type: record.source_type,
        file_id: record.file_id,
        record_id: record.id,
        unconfirmed: record.status === "draft",
      };
      if (record.status === "active") known.push(item);
      else if (record.status === "draft") toVerify.push(item);
    }
    for (const lab of labs) {
      const parent = recordById.get(lab.record_id);
      if (!parent || parent.status === "superseded") continue;
      const item: PinItem = {
        id: lab.id,
        kind: "lab",
        text: formatLab(lab),
        file_id: parent.file_id,
        record_id: parent.id,
        unconfirmed: lab.certainty !== "determined" || parent.status !== "active",
      };
      if (parent.status === "active" && lab.certainty === "determined") known.push(item);
      else toVerify.push(item);
    }
    for (const question of questions) {
      if (question.status === "open" || question.status === "partial") {
        toVerify.push({
          id: question.id,
          kind: "question",
          text: question.status === "partial" ? `仍待追问：${question.text}` : question.text,
          record_id: undefined,
        });
      }
    }

    const next: PinItem[] = [];
    if (matter.goal) next.push({ id: `${matter.id}:goal`, kind: "plan", text: `跟进目标：${matter.goal}` });
    if (matter.waiting) next.push({ id: `${matter.id}:waiting`, kind: "plan", text: `在等：${matter.waiting}` });
    if (matter.next_step) next.push({ id: `${matter.id}:next`, kind: "plan", text: matter.next_step });
    if (matter.revisit_at) {
      next.push({
        id: `${matter.id}:revisit`,
        kind: "plan",
        text: `已确认复诊：${shanghaiDateKey(matter.revisit_at)}`,
      });
    }
    return { known, to_verify: toVerify, next };
  }

  async recall(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id?: string;
    query?: string;
    max_hops?: number;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    const rawQuery = input.query?.trim() ?? "";
    const maxHops = input.max_hops === 3 ? 3 : 2;
    let result = await this.recallOnce(input, rawQuery, false, maxHops);
    let rewrittenQuery: string | null = null;
    let scopeExpanded = false;
    // 弱召回（方案 §6.1 第 7 步）：命中为空时 LLM 改写一次再查；
    // 只有改写器判断可扩范围才放宽到成员全部事项，默认锁定 member(+matter)。
    if (rawQuery && result.hits.length === 0 && this.ctx.rewriter) {
      const rewritten = await this.ctx.rewriter.rewrite({ query: rawQuery });
      if (rewritten && rewritten.query && rewritten.query !== rawQuery) {
        rewrittenQuery = rewritten.query;
        scopeExpanded = rewritten.expand_scope === true;
        result = await this.recallOnce(input, rewritten.query, scopeExpanded, maxHops);
      }
    }
    return {
      hits: result.hits,
      draft_hits: result.draft_hits,
      wiki_hits: result.wiki_hits,
      rewritten_query: rewrittenQuery,
      scope_expanded: scopeExpanded,
      hint: "hits 是已确认记忆，可直接引用；draft_hits 只是未确认草稿，引用时必须说明未确认。",
    };
  }

  /**
   * 单次召回（方案 §6.1 流水线 4~6 步）：
   * 关键词/表匹配 ∥ 向量 TopK 合并 → 图扩边（related/same_metric，步数越深权重越低）
   * → 期限项时间衰减（锚点不衰减）→ hits 与 draft_hits 双通道隔离。
   */
  private async recallOnce(
    input: { operator_id: string; family_id: string; member_id: string; matter_id?: string },
    rawQuery: string,
    expandMemberWide: boolean,
    maxHops = 2,
  ): Promise<{
    hits: Array<ReturnType<typeof publicRecord> & { score: number }>;
    draft_hits: Array<ReturnType<typeof publicRecord>>;
    wiki_hits: Array<{ slug: string; title: string; summary: string; score: number }>;
  }> {
    const now = Date.now();
    const records = await this.ctx.health.listRecords({
      member_id: input.member_id,
      matter_id: expandMemberWide ? undefined : input.matter_id,
      // 事项锁定时带上"无归属记录"兜底：合并迁入/无事项会话写的记忆不因
      // 没挂事项而在事项会话里消失（合并即时可见性）。
      include_unassigned: !expandMemberWide && Boolean(input.matter_id),
    });
    const byId = new Map(records.map((r) => [r.id, r] as const));
    const actives = records.filter((r) => r.status === "active" && r.kind === "entry");
    const drafts = records.filter((r) => r.status === "draft" && r.kind === "entry");

    if (!rawQuery) {
      return {
        hits: actives.slice(0, 20).map((r) => ({ ...publicRecord(r), score: 1 })),
        draft_hits: drafts.slice(0, 5).map(publicRecord),
        wiki_hits: [],
      };
    }

    const q = rawQuery.toLowerCase();

    // 别名扩展（mem_entity_aliases）：查询含商品名/俗称时补通用名（反向同理），
    // 让「络活喜」能命中写成「氨氯地平」的记录。
    const expansionTerms = new Set<string>();
    try {
      for (const row of await this.ctx.health.listEntityAliases()) {
        const aliasLower = row.alias.toLowerCase();
        const canonicalLower = row.canonical.toLowerCase();
        if (!aliasLower || !canonicalLower || aliasLower === canonicalLower) continue;
        if (q.includes(aliasLower)) expansionTerms.add(canonicalLower);
        else if (q.includes(canonicalLower)) expansionTerms.add(aliasLower);
      }
    } catch {
      // 别名表异常不影响主召回
    }
    const matchesExpanded = (bodyLower: string) =>
      bodyLower.includes(q) || [...expansionTerms].some((term) => bodyLower.includes(term));

    // 两路召回（方案 §6.1 第 4 步，Milvus 版）：关键词序 ∥ 向量序，RRF 融合（产品拍板）。
    // 关键词通道 = FTS5 bm25（Intl.Segmenter 中文预分词）∪ 子串匹配，FTS 命中排前。
    // 向量库按 member_id 分区 + channel 过滤，成员隔离在检索层强制，调用方无法绕过。
    const embedder = await getEmbedder();
    const substringIds = actives
      .filter((r) => matchesExpanded(r.body.toLowerCase()) || r.source_type.includes(rawQuery))
      .sort((a, b) => b.created_at - a.created_at)
      .map((r) => r.id);
    let ftsIds: string[] = [];
    try {
      ftsIds = (await this.ctx.health.searchFts(rawQuery)).filter(
        (id) => byId.has(id) && !substringIds.includes(id),
      );
    } catch {
      ftsIds = [];
    }
    const keywordRanked = [...ftsIds, ...substringIds];
    let vectorRanked: string[] = [];
    let draftVectorIds: Set<string> | null = null;
    let wikiRanked: Array<{ slug: string; title: string; summary: string; score: number }> = [];
    if (this.ctx.vectors && embedder) {
      const [queryVec] = await embedder.embed([rawQuery]);
      if (queryVec) {
        const trueHits = await this.ctx.vectors.search({
          member_id: input.member_id,
          channel: "true",
          vector: queryVec,
          top_k: 12,
        });
        vectorRanked = trueHits
          .filter((hit) => byId.get(hit.ref_id)?.status === "active")
          .map((hit) => hit.ref_id);
        const draftHits = await this.ctx.vectors.search({
          member_id: input.member_id,
          channel: "draft",
          vector: queryVec,
          top_k: 5,
        });
        draftVectorIds = new Set(draftHits.map((hit) => hit.ref_id));
        // 文档记忆通道（channel=wiki）：命中的 wiki 页单列，agent 用 read_file wiki:<slug> 读全文。
        try {
          const wikiVecHits = await this.ctx.vectors.search({
            member_id: input.member_id,
            channel: "wiki",
            vector: queryVec,
            top_k: 4,
          });
          if (wikiVecHits.length > 0) {
            const pages = await this.ctx.health.listWikiPages(input.family_id, input.member_id);
            const pageById = new Map(pages.map((p) => [p.id, p] as const));
            wikiRanked = wikiVecHits.flatMap((hit) => {
              const page = pageById.get(hit.ref_id);
              return page
                ? [{ slug: page.slug, title: page.title, summary: page.summary, score: Number(hit.score.toFixed(3)) }]
                : [];
            });
          }
        } catch {
          // wiki 通道失败不影响主召回
        }
      }
    }

    // RRF（倒数排名融合，k=60）：两路各按名次贡献 1/(60+名次)，双路命中自然排最前。
    const RRF_K = 60;
    const base = new Map<string, number>();
    const addRank = (ids: string[]) => {
      ids.forEach((id, index) => {
        base.set(id, (base.get(id) ?? 0) + 1 / (RRF_K + index + 1));
      });
    };
    addRank(keywordRanked);
    addRank(vectorRanked);

    // 图扩边（第 5 步）：邻居分 = 0.8 × 跳数权重 × 前沿最高分，保持「直接命中 > 扩边邻居」。
    const direct = [...base.keys()];
    const oneHop = await this.expandEdges(direct, byId, base, 0.6);
    const twoHop = oneHop.length > 0 ? await this.expandEdges(oneHop, byId, base, 0.35) : [];
    // max_hops=3（实验参数）：第三跳前沿权重 0.2，供两跳/三跳对比评估；默认关闭。
    if (maxHops >= 3 && twoHop.length > 0) await this.expandEdges(twoHop, byId, base, 0.2);

    const entries = [...base.entries()];
    const maxBase = entries.reduce((max, [, value]) => Math.max(max, value), 0) || 1;
    let hits = entries
      .map(([id, value]) => {
        const record = byId.get(id);
        if (!record || record.status !== "active" || record.kind !== "entry") return null;
        return {
          record,
          score: (value / maxBase) * recencyFactor(record, now),
        };
      })
      .filter((x): x is { record: MemoryRecord; score: number } => x !== null)
      .sort((a, b) => b.score - a.score)
      .slice(0, 12)
      .map((x) => ({ ...publicRecord(x.record), score: Number(x.score.toFixed(3)) }));

    // 条件触发重排（产品拍板 A）：候选多（≥8）或 top 分差小（<20%，排序不可信）才调 LLM，
    // 日常简单查询零额外延迟。失败/超时保持 RRF 原序。
    if (this.ctx.reranker && hits.length >= 2) {
      const top = hits[0]!.score;
      const second = hits[1]!.score;
      const closeGap = (top - second) / Math.max(top, 1e-9) < 0.2;
      if (hits.length >= 8 || closeGap) {
        const ordered = await this.ctx.reranker
          .rerank({
            query: rawQuery,
            candidates: hits.map((h) => ({
              id: h.id,
              body: h.body,
              date: shanghaiDateKey(h.valid_at ?? h.created_at),
            })),
          })
          .catch(() => null);
        if (ordered && ordered.length > 0) {
          const hitById = new Map(hits.map((h) => [h.id, h] as const));
          const reranked = ordered
            .map((id) => hitById.get(id))
            .filter((h): h is (typeof hits)[number] => Boolean(h));
          const seen = new Set(ordered);
          for (const h of hits) {
            if (!seen.has(h.id)) reranked.push(h);
          }
          hits = reranked.slice(0, 12);
        }
      }
    }

    const draftHits = drafts
      .filter((r) => r.body.toLowerCase().includes(q) || draftVectorIds?.has(r.id))
      .slice(0, 5)
      .map(publicRecord);

    return { hits, draft_hits: draftHits, wiki_hits: wikiRanked };
  }

  /** related/same_metric 邻居扩一跳；返回新增邻居 ID（步数越深权重越低由调用方传 weight）。 */
  private async expandEdges(
    frontierIds: string[],
    byId: Map<string, MemoryRecord>,
    base: Map<string, number>,
    weight: number,
  ): Promise<string[]> {
    if (frontierIds.length === 0) return [];
    const edges = await this.ctx.health.listEdgesTouching(frontierIds);
    let frontierMax = 0;
    for (const id of frontierIds) frontierMax = Math.max(frontierMax, base.get(id) ?? 0);
    const neighborScore = 0.8 * weight * frontierMax;
    const added: string[] = [];
    for (const edge of edges) {
      if (edge.kind !== "related" && edge.kind !== "same_metric") continue;
      const neighborId = frontierIds.includes(edge.src_id) ? edge.dst_id : edge.src_id;
      if (base.has(neighborId)) continue;
      const neighbor = byId.get(neighborId);
      if (!neighbor || neighbor.status !== "active" || neighbor.kind !== "entry") continue;
      base.set(neighborId, neighborScore);
      added.push(neighborId);
    }
    return added;
  }

  /**
   * 向量对账（夜间任务与启动兜底）：以 mem_records 为准，Milvus 缺的补、多删的删。
   * 同步队列靠进程内存，重启丢失的增量由此兜住；embedder 不可用时跳过本轮。
   */
  async reconcileVectors(now = Date.now()): Promise<{ upserted: number; removed: number; skipped: boolean }> {
    const vectors = this.ctx.vectors;
    if (!vectors) return { upserted: 0, removed: 0, skipped: true };
    const embedder = await getEmbedder();
    if (!embedder) return { upserted: 0, removed: 0, skipped: true };
    let upserted = 0;
    let removed = 0;
    for (const family of await this.ctx.health.listFamilyIds()) {
      for (const member of await this.ctx.health.listMembers(family.id)) {
        const records = (await this.ctx.health.listRecords({ member_id: member.id }))
          .filter((r) => r.kind === "entry" && (r.status === "active" || r.status === "draft"));
        const want = new Map<string, MemoryRecord>(
          records.map((r) => [`${r.status === "active" ? "true" : "draft"}:${r.id}`, r]),
        );
        const have = await vectors.listRefs(member.id);
        const stale = have.filter((row) => !want.has(`${row.channel}:${row.ref_id}`)).map((row) => row.ref_id);
        if (stale.length > 0) {
          await vectors.remove(stale);
          removed += stale.length;
        }
        const haveIds = new Set(have.map((row) => row.ref_id));
        const missing = [...want.values()].filter((r) => !haveIds.has(r.id));
        for (let i = 0; i < missing.length; i += 64) {
          const batch = missing.slice(i, i + 64);
          const vecs = await embedder.embed(batch.map((r) => r.body));
          await vectors.upsert(
            batch.map((record, index) => ({
              member_id: member.id,
              channel: record.status === "active" ? ("true" as const) : ("draft" as const),
              ref_id: record.id,
              model: embedder.model,
              vector: vecs[index] ?? new Float32Array(embedder.dim),
            })),
          );
          upserted += batch.length;
        }
      }
    }
    void now;
    return { upserted, removed, skipped: false };
  }

  /** 必传块（方案 §1-6/§6.3）：短画像 + 第一层关键槽 + Pin 三格，每轮注入 Agent 上下文。 */
  async injectionBundle(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id?: string | null;
  }): Promise<InjectionBundle> {
    const matterId = input.matter_id ?? undefined;
    await this.ctx.assertAccess(scopeOf({ ...input, matter_id: matterId }));
    const member = await this.requireMember(input.family_id, input.member_id);
    const matters = await this.ctx.health.listMatters(input.family_id, input.member_id);
    let pin: MatterPin | null = null;
    if (matterId) {
      const matter = await this.ctx.health.getMatterDetail(matterId);
      if (matter && matter.family_id === input.family_id && matter.member_id === input.member_id) {
        pin = await this.getPin({
          operator_id: input.operator_id,
          family_id: input.family_id,
          member_id: input.member_id,
          matter_id: matterId,
        });
      }
    }
    const wikiPages = await this.ctx.health
      .listWikiPages(input.family_id, input.member_id)
      .catch(() => []);
    return {
      member: { id: member.id, name: member.name, profile: member.profile },
      first_layer: {
        matters: matters.map((m) => ({ id: m.id, title: m.title, goal: m.goal })),
        slots: {
          allergies: member.allergies,
          chronic: member.chronic,
          taboo: member.taboo,
          medications: member.medications,
        },
      },
      pin,
      wiki: wikiPages.slice(0, 15).map((p) => ({
        slug: p.slug,
        title: p.title,
        summary: p.summary,
        updated_at: p.updated_at,
      })),
    };
  }

  /** 单条软作废（方案 §9 revoke）：无替代新条；历史可查，默认不再进真值召回。 */
  async revokeRecord(input: { operator_id: string; family_id: string; record_id: string }) {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const record = await this.ctx.health.getRecord(input.record_id);
    if (!record || record.family_id !== input.family_id) {
      throw new DomainError(404, "RECORD_NOT_FOUND", "记录不存在");
    }
    if (record.status !== "active") {
      throw new DomainError(400, "NOT_ACTIVE", "只有有效结论可以作废");
    }
    await this.ctx.health.revokeRecord(record.id, Date.now());
    return { record: await this.ctx.health.getRecord(record.id) };
  }

  /** 档案时间线（方案 §8）：就医/反馈/报告节点，经 source 溯源到原件。 */
  async memberTimeline(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    limit?: number;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    const records = await this.ctx.health.listRecords({
      member_id: input.member_id,
      include_superseded: true,
    });
    const files = await this.ctx.health.listFilesByMember(input.member_id);
    const fileById = new Map(files.map((f) => [f.id, f] as const));
    const events = records
      .filter((r) => r.kind === "entry")
      .map((r) => ({
        record_id: r.id,
        type: r.source_type,
        status: r.status,
        body: r.body,
        occurred_at: r.valid_at ?? r.created_at,
        file_id: r.file_id,
        file_name: r.file_id ? fileById.get(r.file_id)?.filename ?? null : null,
        supersedes_id: r.supersedes_id,
        invalid_at: r.invalid_at,
      }))
      .sort((a, b) => b.occurred_at - a.occurred_at)
      .slice(0, input.limit ?? 100);
    return {
      events,
      files: files.map((f) => ({ id: f.id, filename: f.filename, mime: f.mime, created_at: f.created_at })),
    };
  }

  async getMemberProfileChecked(input: { operator_id: string; family_id: string; member_id: string }) {
    await this.ctx.assertAccess(scopeOf(input));
    return this.requireMember(input.family_id, input.member_id);
  }

  /** L3 第一层关键槽手填（方案 §1-12）：手填视同确认，直接生效。 */
  async setMemberSlots(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    profile?: string;
    allergies?: string;
    chronic?: string;
    taboo?: string;
    medications?: string;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    if (typeof input.profile === "string") {
      await this.ctx.health.setProfile(input.member_id, input.profile);
    }
    await this.ctx.health.setMemberSlots(input.member_id, {
      allergies: input.allergies,
      chronic: input.chronic,
      taboo: input.taboo,
      medications: input.medications,
    });
    return this.requireMember(input.family_id, input.member_id);
  }

  /** 显式扩边（方案 §3 related）：同成员两条记录挂 related 双向边，供图扩边召回。 */
  async linkRelatedRecords(input: {
    operator_id: string;
    family_id: string;
    record_id: string;
    related_record_id: string;
  }) {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const a = await this.ctx.health.getRecord(input.record_id);
    const b = await this.ctx.health.getRecord(input.related_record_id);
    if (!a || !b || a.family_id !== input.family_id || b.family_id !== input.family_id) {
      throw new DomainError(404, "RECORD_NOT_FOUND", "记录不存在");
    }
    if (a.member_id !== b.member_id) {
      throw new DomainError(400, "RECORD_MEMBER_MISMATCH", "只能关联同一家人的记录");
    }
    if (a.id === b.id) {
      throw new DomainError(400, "RECORD_LINK_SAME", "不能关联记录自己");
    }
    await this.ctx.health.insertEdge(a.id, b.id, "related");
    await this.ctx.health.insertEdge(b.id, a.id, "related");
    return { record_id: a.id, related_record_id: b.id, kind: "related" };
  }

  async compareLabs(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id?: string;
    item_name?: string;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    const labs = await this.ctx.health.listLabs({ member_id: input.member_id, matter_id: input.matter_id });
    const records = await this.ctx.health.listRecords({
      member_id: input.member_id,
      matter_id: input.matter_id,
      include_superseded: true,
    });
    const recordById = new Map(records.map((r) => [r.id, r]));
    const wanted = input.item_name?.trim().toLowerCase();
    const groups = new Map<string, Array<LabItem & { file_id: string | null; status: string }>>();
    for (const lab of labs) {
      const parent = recordById.get(lab.record_id);
      if (!parent || parent.status !== "active" || lab.certainty !== "determined") continue;
      const key = lab.item_name.trim().toLowerCase();
      if (wanted && key !== wanted && !key.includes(wanted)) continue;
      const list = groups.get(key) ?? [];
      list.push({ ...lab, file_id: parent.file_id, status: parent.status });
      groups.set(key, list);
    }
    const items = [...groups.entries()].map(([name, rows]) => {
      rows.sort((a, b) => (a.observed_at ?? 0) - (b.observed_at ?? 0));
      const gaps: string[] = [];
      if (rows.length < 2) gaps.push("只有一次已确认结果，还不能对比变化");
      if (rows.some((r) => !r.value_text)) gaps.push("有一次缺数值");
      if (rows.some((r) => !r.unit)) gaps.push("有一次缺单位");
      if (rows.some((r) => !r.observed_at)) gaps.push("有一次缺检查日期");
      const units = new Set(rows.map((r) => r.unit).filter(Boolean));
      if (units.size > 1) gaps.push("单位不一致，不能直接比");
      return {
        item_name: rows[0]?.item_name ?? name,
        rows: rows.map((r) => ({
          id: r.id,
          record_id: r.record_id,
          file_id: r.file_id,
          observed_at: r.observed_at,
          date: r.observed_at ? shanghaiDateKey(r.observed_at) : null,
          value_text: r.value_text,
          unit: r.unit,
          ref_range: r.ref_range,
        })),
        gaps,
      };
    });
    return { items };
  }

  async listArchive(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    source_type?: SourceType;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    const records = await this.ctx.health.listRecords({
      member_id: input.member_id,
      source_type: input.source_type,
    });
    const labs = await this.ctx.health.listLabs({ member_id: input.member_id });
    return records.map((record) => ({
      ...publicRecord(record),
      labs: labs.filter((lab) => lab.record_id === record.id).map((lab) => ({
        ...lab,
        text: formatLab(lab),
      })),
    }));
  }

  async home(input: { operator_id: string; family_id: string }) {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const members = await this.ctx.health.listMembers(input.family_id);
    const matters = await this.ctx.health.listMatters(input.family_id);
    const memberViews = [];
    for (const member of members) {
      const recent = await this.ctx.health.listRecords({ member_id: member.id });
      memberViews.push({ ...member, recent: recent.slice(0, 5).map(publicRecord) });
    }
    const matterViews = [];
    for (const matter of matters) {
      const questions = await this.ctx.health.listQuestions(matter.id);
      matterViews.push({
        ...matter,
        open_questions: questions.filter((q) => q.status !== "verified"),
      });
    }
    return { members: memberViews, matters: matterViews };
  }

  async createSnapshot(input: { operator_id: string; family_id: string; member_id: string; matter_id: string }) {
    const pin = await this.getPin(input);
    const questions = await this.ctx.health.listQuestions(input.matter_id);
    const open = questions.find((q) => q.status !== "verified");
    const question = open?.text ?? pin.next.find((item) => item.id.endsWith(":goal"))?.text ?? "这次最需要向医生核实的问题还没写下";
    const fileIds = await this.ctx.health.fileIdsForMatter(input.matter_id);
    return this.ctx.health.insertSnapshot({
      matter_id: input.matter_id,
      family_id: input.family_id,
      member_id: input.member_id,
      operator_id: input.operator_id,
      pin,
      question,
      file_ids: fileIds,
    });
  }

  async draftVisitSheet(input: { operator_id: string; family_id: string; member_id: string; matter_id: string }) {
    await this.ctx.assertAccess(scopeOf(input));
    const matter = await this.requireMatter(input.family_id, input.member_id, input.matter_id);
    return this.insertVisitDraft(matter.id, matter.family_id, matter.member_id, matter.goal || matter.title);
  }

  /** 实体候选（方案 §5.2）：按名字或别名找同家庭的未合并成员。 */
  async resolveEntityCandidates(familyId: string, name: string): Promise<EntityCandidate[]> {
    const trimmed = name.trim();
    if (!trimmed) return [];
    const candidates = new Map<string, EntityCandidate>();
    for (const row of await this.ctx.health.findMembersByName(familyId, trimmed)) {
      candidates.set(row.id, {
        member_id: row.id,
        name: row.name,
        relation: row.relation ?? "",
        matched_by: "name",
        aliases: await this.ctx.health.listAliases(row.id),
      });
    }
    for (const row of await this.ctx.health.findMembersByAlias(familyId, trimmed)) {
      if (candidates.has(row.id)) continue;
      candidates.set(row.id, {
        member_id: row.id,
        name: row.name,
        relation: row.relation ?? "",
        matched_by: "alias",
        aliases: await this.ctx.health.listAliases(row.id),
      });
    }
    return [...candidates.values()];
  }

  /**
   * 创建成员前先做实体冲突检查：同名/同别名 → 返回候选供 UI 出澄清卡片，
   * 高置信（唯一同名）标记 matched；确认新建（confirm_new）后才真正创建。
   */
  async createMemberChecked(input: {
    operator_id: string;
    family_id: string;
    name: string;
    relation?: string;
    aliases?: string[];
    confirm_new?: boolean;
  }): Promise<CreateMemberCheckedResult> {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const name = input.name.trim();
    if (!name) throw new DomainError(400, "EMPTY_NOTE", "成员名字是空的");
    const candidates = await this.resolveEntityCandidates(input.family_id, name);
    if (candidates.length > 0 && !input.confirm_new) {
      const matched =
        candidates.length === 1 &&
        candidates[0]!.matched_by === "name" &&
        candidates[0]!.name === name;
      return {
        created: false,
        entity_check: { status: matched ? "matched" : "ambiguous", candidates },
      };
    }
    const member = await this.ctx.repo.createMember({
      family_id: input.family_id,
      name,
      relation: input.relation,
    });
    for (const alias of (input.aliases ?? []).map((item) => item.trim()).filter(Boolean)) {
      await this.ctx.health.addAlias(member.id, input.family_id, alias);
    }
    // 疑似同一人预筛（建档即算，LLM 复核异步）：建议落表后由档案页确认，对话里不直接合并。
    void this.computeMergeSuggestions({ family_id: input.family_id, member_id: member.id }).catch(() => {});
    return { created: true, member };
  }

  /** 写别名：同家庭内别名唯一，被别的成员占用时返回 409，由用户澄清。 */
  async addMemberAlias(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    alias: string;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    const alias = input.alias.trim();
    if (!alias) throw new DomainError(400, "EMPTY_NOTE", "别名是空的");
    const holders = await this.ctx.health.findMembersByAlias(input.family_id, alias);
    if (holders.some((row) => row.id !== input.member_id)) {
      throw new DomainError(409, "ALIAS_TAKEN", "这个称呼已经属于别的家人");
    }
    await this.ctx.health.addAlias(input.member_id, input.family_id, alias);
    void this.computeMergeSuggestions({ family_id: input.family_id, member_id: input.member_id }).catch(() => {});
    return {
      member_id: input.member_id,
      alias,
      aliases: await this.ctx.health.listAliases(input.member_id),
    };
  }

  /** 确认后的成员合并（方案 §5.2，禁止自动合并）。 */
  async mergeMembers(input: {
    operator_id: string;
    family_id: string;
    from_member_id: string;
    to_member_id: string;
  }) {
    await this.ctx.assertAccess({
      operator_id: input.operator_id,
      family_id: input.family_id,
    });
    const from = await this.requireMember(input.family_id, input.from_member_id);
    const to = await this.requireMember(input.family_id, input.to_member_id);
    if (from.id === to.id) throw new DomainError(400, "MEMBER_MERGE_SAME", "不能把成员合并给自己");
    if (from.merged_into) throw new DomainError(400, "MEMBER_ALREADY_MERGED", "源成员已经合并过");
    if (to.merged_into) throw new DomainError(400, "MEMBER_ALREADY_MERGED", "目标成员已经合并过");
    await this.ctx.health.mergeMemberData(from.id, to.id);
    // 相关的待确认合并建议标记 merged，档案页不再展示。
    await this.ctx.health.markMergeSuggestionsMergedFor(input.family_id, [from.id, to.id]);
    // 原名字留成别名，之后再提到它仍能对上合并后的档案。
    // 同名成员合并时不重复加。
    if (from.name !== to.name) {
      await this.ctx.health.addAlias(to.id, input.family_id, from.name);
    }
    // 向量层迁移（合并即时生效，不等夜间对账）：
    // 1) 删源成员分区的旧向量（member_id 还是源成员，属孤儿数据）；
    // 2) 异步对账按 mem_records 补嵌到目标成员分区，合并后立刻语义可搜。
    const vectors = this.ctx.vectors;
    if (vectors) {
      const stale = await vectors.listRefs(from.id);
      if (stale.length > 0) await vectors.remove(stale.map((row) => row.ref_id));
      void this.reconcileVectors().catch(() => {});
    }
    return this.ctx.health.getMemberProfile(to.id);
  }

  /** supersedes 链双向查询（方案 §5.1/§8：矛盾不删、历史可查）。 */
  // ==================== 文档式记忆（LLM Wiki） ====================

  /** 写文档页：slug 规则校验 + 追加 revision；向量同步 channel=wiki（失败不影响落库）。 */
  async wikiWrite(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    slug: string;
    title: string;
    summary?: string;
    content: string;
    source_file_id?: string | null;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    const slug = input.slug.trim().toLowerCase();
    if (!/^[a-z0-9][a-z0-9_-]{0,63}$/.test(slug)) {
      throw new DomainError(400, "BAD_SLUG", "slug 只能是小写字母、数字、连字符或下划线，最长 64 个字符");
    }
    const title = input.title.trim().slice(0, 120) || slug;
    const summary = (input.summary ?? "").trim().slice(0, 300);
    const content = input.content.trim();
    if (!content) throw new DomainError(400, "EMPTY_WIKI_CONTENT", "文档内容是空的");
    if (content.length > 60_000) throw new DomainError(400, "WIKI_TOO_LONG", "文档内容超过 6 万字上限，请拆成多个 slug 写入");
    const { page, created } = await this.ctx.health.upsertWikiPage({
      family_id: input.family_id,
      member_id: input.member_id,
      slug,
      title,
      summary,
      content,
      source_file_id: input.source_file_id ?? null,
    });
    // 文档向量化（channel=wiki）：语义查询能命中 wiki 页；失败静默，不影响落库。
    const vectors = this.ctx.vectors;
    if (vectors) {
      try {
        const embedder = await getEmbedder();
        if (embedder) {
          const [vec] = await embedder.embed([`${title}\n${summary}\n${content}`]);
          if (vec) {
            await vectors.upsert([
              {
                member_id: input.member_id,
                channel: "wiki",
                ref_id: page.id,
                model: embedder.model,
                vector: vec,
              },
            ]);
          }
        }
      } catch {
        // 向量同步失败不阻塞
      }
    }
    return { slug: page.slug, title: page.title, revision: page.revision, created, updated_at: page.updated_at };
  }

  /** 读文档页（read_file wiki:<slug> 用）：先成员级，回退家庭级。 */
  async wikiRead(input: { operator_id: string; family_id: string; member_id: string; slug: string }): Promise<WikiPage> {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    const page = await this.ctx.health.getWikiPageBySlug(
      input.family_id,
      input.member_id,
      input.slug.trim().toLowerCase(),
    );
    if (!page) {
      throw new DomainError(404, "WIKI_NOT_FOUND", "没有这篇文档记忆（可先无参调用 read_file 看列表）");
    }
    return page;
  }

  /** 文档索引（列表/注入用）：标题 + 摘要，不带正文。 */
  async wikiList(input: { operator_id: string; family_id: string; member_id: string }) {
    await this.ctx.assertAccess(scopeOf(input));
    await this.requireMember(input.family_id, input.member_id);
    const pages = await this.ctx.health.listWikiPages(input.family_id, input.member_id);
    return pages.map((p) => ({
      slug: p.slug,
      title: p.title,
      summary: p.summary,
      revision: p.revision,
      updated_at: p.updated_at,
    }));
  }

  // ==================== 疑似同一人合并建议 ====================

  /**
   * 疑似同一人预筛（事件触发：建档/加别名）：规则命中即落 pending 建议，
   * 再异步 LLM 复核调分——明确排除且高置信时撤回（dismissed），避免档案页噪声。
   */
  async computeMergeSuggestions(input: { family_id: string; member_id: string }): Promise<void> {
    const target = await this.ctx.health.getMemberProfile(input.member_id);
    if (!target || target.family_id !== input.family_id || target.merged_into) return;
    const others = (await this.ctx.health.listMembers(input.family_id)).filter((m) => m.id !== target.id);
    if (others.length === 0) return;
    const targetAliases = (await this.ctx.health.listAliases(target.id)).map((a) => a.trim()).filter(Boolean);
    // 档案名常带关系前缀（父亲 张建国、我妈 老王）：比对姓氏/名字前先剥掉。
    const stripRelationPrefix = (name: string) =>
      name.trim().replace(/^(我爸|我妈|我爷爷|我奶奶|我外公|我外婆|父亲|母亲|爸爸|妈妈|爷爷|奶奶|外公|外婆)/, "").trim();
    const surnameOf = (name: string) => {
      const trimmed = stripRelationPrefix(name);
      if (!/^[\u4e00-\u9fff]{2,4}$/.test(trimmed)) return null;
      // 老张/阿伟/小李这类前缀称呼，姓氏取第二个字。
      return /^[老阿小]/.test(trimmed) ? trimmed[1]! : trimmed[0]!;
    };
    for (const other of others) {
      const otherAliases = (await this.ctx.health.listAliases(other.id)).map((a) => a.trim()).filter(Boolean);
      const reasons: string[] = [];
      if (normText(stripRelationPrefix(target.name)) === normText(stripRelationPrefix(other.name))) reasons.push("名字相同");
      if (targetAliases.includes(other.name.trim()) || otherAliases.includes(target.name.trim())) {
        reasons.push("称呼与对方名字/别名互相对应");
      }
      const sharedAlias = targetAliases.find((a) => otherAliases.includes(a));
      if (sharedAlias) reasons.push(`共同称呼「${sharedAlias}」`);
      const targetSurname = surnameOf(target.name);
      const otherSurname = surnameOf(other.name);
      if (
        targetSurname &&
        otherSurname &&
        targetSurname === otherSurname &&
        (stripRelationPrefix(target.name).length <= 3 || stripRelationPrefix(other.name).length <= 3)
      ) {
        reasons.push(`同姓「${targetSurname}」且其中一个是短称呼`);
      }
      if (reasons.length === 0) continue;
      const { created, row } = await this.ctx.health.insertMergeSuggestionIfMissing({
        family_id: input.family_id,
        member_a_id: target.id,
        member_b_id: other.id,
        score: null,
        reason: `规则命中：${reasons.join("；")}`,
      });
      if (created && row) {
        this.refineMergeSuggestion(row, target, other, targetAliases, otherAliases);
      }
    }
  }

  /** LLM 复核：调分或撤回；fire-and-forget，失败保持纯规则建议。 */
  private refineMergeSuggestion(
    row: MergeSuggestion,
    a: MemberProfile,
    b: MemberProfile,
    aAliases: string[],
    bAliases: string[],
  ): void {
    const advisor = this.ctx.mergeAdvisor;
    if (!advisor) return;
    void advisor
      .advise({
        a: { name: a.name, relation: a.relation, aliases: aAliases, profile: a.profile, chronic: a.chronic, medications: a.medications },
        b: { name: b.name, relation: b.relation, aliases: bAliases, profile: b.profile, chronic: b.chronic, medications: b.medications },
      })
      .then(async (verdict) => {
        if (!verdict) return;
        if (verdict.same_person) {
          await this.ctx.health.updateMergeSuggestion(row.id, {
            score: verdict.confidence,
            reason: `规则 + LLM 复核：${verdict.reason}`,
          });
        } else if (verdict.confidence >= 0.8) {
          await this.ctx.health.updateMergeSuggestion(row.id, {
            score: verdict.confidence,
            reason: `规则命中但 LLM 复核排除：${verdict.reason}`,
            status: "dismissed",
          });
        } else {
          await this.ctx.health.updateMergeSuggestion(row.id, {
            score: verdict.confidence,
            reason: `规则命中，LLM 复核存疑：${verdict.reason}`,
          });
        }
      })
      .catch(() => {});
  }

  /** 档案页合并建议列表（带成员名，便于前端直接渲染）。 */
  async listMergeSuggestions(input: { operator_id: string; family_id: string; member_id?: string }) {
    await this.ctx.assertAccess(scopeOf(input));
    const rows = await this.ctx.health.listPendingMergeSuggestions(input.family_id, input.member_id);
    const members = await this.ctx.health.listMembers(input.family_id);
    const nameById = new Map(members.map((m) => [m.id, m.name] as const));
    return rows.map((row) => ({
      id: row.id,
      score: row.score,
      reason: row.reason,
      status: row.status,
      created_at: row.created_at,
      member_a_id: row.member_a_id,
      member_b_id: row.member_b_id,
      member_a_name: nameById.get(row.member_a_id) ?? row.member_a_id,
      member_b_name: nameById.get(row.member_b_id) ?? row.member_b_id,
    }));
  }

  /** 驳回建议（档案页「不是同一人」）：同对组合不再提示。 */
  async dismissMergeSuggestion(input: { operator_id: string; family_id: string; suggestion_id: string }) {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const row = await this.ctx.health.getMergeSuggestion(input.suggestion_id);
    if (!row || row.family_id !== input.family_id) {
      throw new DomainError(404, "SUGGESTION_NOT_FOUND", "合并建议不存在");
    }
    await this.ctx.health.updateMergeSuggestion(row.id, { status: "dismissed" });
    return { id: row.id, status: "dismissed" as const };
  }

  async getRecordHistory(input: { operator_id: string; family_id: string; record_id: string }) {
    await this.ctx.assertAccess({ operator_id: input.operator_id, family_id: input.family_id });
    const target = await this.ctx.health.getRecord(input.record_id);
    if (!target || target.family_id !== input.family_id) {
      throw new DomainError(404, "RECORD_NOT_FOUND", "记录不存在");
    }
    const previous: MemoryRecord[] = [];
    let cursor = target;
    while (cursor.supersedes_id && previous.length < 50) {
      const prev = await this.ctx.health.getRecord(cursor.supersedes_id);
      if (!prev) break;
      previous.push(prev);
      cursor = prev;
    }
    const later: MemoryRecord[] = [];
    let successor = await this.ctx.health.getSuccessorRecord(target.id);
    while (successor && later.length < 50) {
      later.push(successor);
      successor = await this.ctx.health.getSuccessorRecord(successor.id);
    }
    return {
      record: publicRecord(target),
      previous: previous.map(publicRecord),
      later: later.map(publicRecord),
    };
  }

  async runNightly(now = Date.now()) {
    const today = shanghaiDateKey(now);
    const yesterday = addShanghaiDays(today, -1);
    const tomorrow = addShanghaiDays(today, 1);
    const from = shanghaiDayStart(yesterday);
    const to = shanghaiDayStart(today);
    const families = await this.ctx.health.listFamilyIds();
    let deduped = 0;
    let suggestions = 0;
    let visitSheets = 0;
    for (const family of families) {
      const members = await this.ctx.health.listMembers(family.id);
      for (const member of members) {
        const drafts = await this.ctx.health.listRecords({
          member_id: member.id,
          status: "draft",
          created_from: from,
          created_to: to,
        });
        const seen = new Map<string, MemoryRecord>();
        const ordered = [...drafts].sort((a, b) => a.created_at - b.created_at);
        for (const draft of ordered) {
          if (draft.kind !== "entry") continue;
          // 两级去重（方案 §7）：T+1 先按 member + 文本合并；被合并草稿的事项链接并进保留条。
          const key = `${member.id}|${normText(draft.body)}`;
          const kept = seen.get(key);
          if (!kept) {
            seen.set(key, draft);
            continue;
          }
          const dupMatters = await this.ctx.health.listMatterIds(draft.id);
          if (dupMatters.length > 0) {
            await this.ctx.health.linkRecordMatters(kept.id, dupMatters);
          }
          await this.ctx.health.setRecordStatus(draft.id, "superseded");
          deduped += 1;
        }
        suggestions += await this.suggestConflicts(member.id, from, to);
      }
      // T+1 扫疑似重复成员：同名成对出合并建议草稿，确认后才走 merge（方案 §5.2）。
      suggestions += await this.suggestMemberMerges(family.id);
      const matters = await this.ctx.health.listMatters(family.id);
      for (const matter of matters) {
        if (!matter.revisit_at) continue;
        if (shanghaiDateKey(matter.revisit_at) !== tomorrow) continue;
        const created = await this.insertVisitDraft(matter.id, matter.family_id, matter.member_id, matter.goal || matter.title);
        if (created) visitSheets += 1;
      }
    }
    // 草稿治理（方案 §7）：30 天未确认草稿自动作废（历史可查）；L0 原料保留 90 天后清理。
    const expiredDrafts = await this.ctx.health.expireStaleDrafts(now - 30 * 86_400_000, now);
    const purgedL0 = await this.ctx.health.purgeL0Before(now - 90 * 86_400_000);
    // 向量对账（Milvus）：以 mem_records 为准补缺删多；兜住进程重启丢失的同步队列。
    const vectors = await this.reconcileVectors(now);
    return {
      date: today,
      deduped,
      suggestions,
      visit_sheets: visitSheets,
      expired_drafts: expiredDrafts,
      purged_l0: purgedL0,
      vectors,
    };
  }

  async runNightlyIfDue(now = Date.now()) {
    if (shanghaiParts(now).hour < 2) return { skipped: true as const };
    const today = shanghaiDateKey(now);
    const last = await this.ctx.health.getJobDate("t1");
    if (last === today) return { skipped: true as const, date: today };
    const result = await this.runNightly(now);
    await this.ctx.health.setJobDate("t1", today, now);
    return { skipped: false as const, ...result };
  }

  private async suggestMemberMerges(familyId: string): Promise<number> {
    const members = await this.ctx.health.listMembers(familyId);
    const groups = new Map<string, MemberProfile[]>();
    for (const member of members) {
      const key = member.name.trim().toLowerCase();
      const list = groups.get(key) ?? [];
      list.push(member);
      groups.set(key, list);
    }
    let count = 0;
    for (const [, group] of groups) {
      if (group.length < 2) continue;
      const first = group[0]!;
      const rest = group.slice(1);
      const existing = await this.ctx.health.listRecords({ member_id: first.id, status: "draft" });
      for (const other of rest) {
        const body = `【合并建议】「${first.name}」疑似同一个人：${first.id} 与 ${other.id}。请核对后走成员合并。`;
        if (existing.some((row) => row.body === body)) continue;
        await this.ctx.health.insertRecord({
          family_id: familyId,
          member_id: first.id,
          source_type: "家属转述",
          status: "draft",
          kind: "suggestion",
          body,
          matter_ids: [],
        });
        count += 1;
      }
    }
    return count;
  }

  private async suggestConflicts(memberId: string, from: number, to: number): Promise<number> {
    const labs = await this.ctx.health.listLabs({ member_id: memberId });
    const records = await this.ctx.health.listRecords({ member_id: memberId, include_superseded: true });
    const byId = new Map(records.map((r) => [r.id, r]));
    const activeByItem = new Map<string, LabItem>();
    for (const lab of labs) {
      const parent = byId.get(lab.record_id);
      if (!parent || parent.status !== "active" || lab.certainty !== "determined" || !lab.value_text) continue;
      activeByItem.set(lab.item_name.trim().toLowerCase(), lab);
    }
    let count = 0;
    for (const lab of labs) {
      const parent = byId.get(lab.record_id);
      if (!parent || parent.status !== "draft" || parent.created_at < from || parent.created_at >= to) continue;
      const active = activeByItem.get(lab.item_name.trim().toLowerCase());
      if (!active || !lab.value_text || active.value_text === lab.value_text) continue;
      const body = `【冲突建议】${lab.item_name} 草稿值 ${lab.value_text} 与已确认值 ${active.value_text} 不一致，请核对后再决定是否替换。`;
      const existing = records.find((r) => r.status === "draft" && r.body === body);
      if (existing) continue;
      const matterIds = await this.ctx.health.listMatterIds(parent.id);
      await this.ctx.health.insertRecord({
        family_id: parent.family_id,
        member_id: memberId,
        source_type: "家属转述",
        status: "draft",
        kind: "suggestion",
        body,
        matter_ids: matterIds,
      });
      count += 1;
    }
    return count;
  }

  /**
   * 检验指标的内容冲突判定（方案 §5.1，同人 + 同日 + 同结论槽）。
   * - 同日同值 → same_fact（键进 sameFactItemKeys，调用方做 NOOP）；
   * - 同日不同值 → contradict（旧 active 记录待替代）；
   * - 不同日 → 兼容时序（只连 same_metric 边，不替代）；
   * - 任一侧缺日期不判定，留待显式 supersedes。检验指标属于个人，跨事项同日矛盾同样按冲突处理。
   */
  private async resolveActiveLabConflicts(
    memberId: string,
    items: LabItemInput[],
  ): Promise<{ supersedeRecordIds: string[]; seriesOldRecordIds: string[]; sameFactItemKeys: Set<string> }> {
    const meaningful = items.filter((item) => item.value_text?.trim());
    if (meaningful.length === 0) {
      return { supersedeRecordIds: [], seriesOldRecordIds: [], sameFactItemKeys: new Set() };
    }
    const labs = await this.ctx.health.listLabs({ member_id: memberId });
    const records = await this.ctx.health.listRecords({ member_id: memberId });
    const recordById = new Map(records.map((row) => [row.id, row]));
    const activeLabs = labs.filter((lab) => recordById.get(lab.record_id)?.status === "active");
    const supersede = new Set<string>();
    const series = new Set<string>();
    const sameFact = new Set<string>();
    for (const item of meaningful) {
      const key = labKey(item.item_name);
      const value = item.value_text?.trim() ?? "";
      const unit = item.unit?.trim() ?? "";
      for (const lab of activeLabs) {
        if (labKey(lab.item_name) !== key) continue;
        const sameDay =
          item.observed_at != null &&
          lab.observed_at != null &&
          shanghaiDateKey(item.observed_at) === shanghaiDateKey(lab.observed_at);
        if (!sameDay) {
          if (item.observed_at != null && lab.observed_at != null) series.add(lab.record_id);
          continue;
        }
        if (lab.value_text.trim() === value && lab.unit.trim() === unit) {
          sameFact.add(key);
        } else {
          supersede.add(lab.record_id);
        }
      }
    }
    return {
      supersedeRecordIds: [...supersede],
      seriesOldRecordIds: [...series],
      sameFactItemKeys: sameFact,
    };
  }

  /** 应用冲突结果：搬未被覆盖的旧指标槽 → 事务里替代旧条 → 给时序旧条连边。返回被替代的旧记录 ID。 */
  private async applyLabConflicts(
    active: MemoryRecord,
    resolution: { supersedeRecordIds: string[]; seriesOldRecordIds: string[]; sameFactItemKeys: Set<string> },
    keptItems: LabItemInput[],
  ): Promise<string[]> {
    if (resolution.supersedeRecordIds.length === 0) {
      for (const oldId of resolution.seriesOldRecordIds) {
        await this.ctx.health.insertEdge(oldId, active.id, "same_metric");
      }
      return [];
    }
    const oldRows: MemoryRecord[] = [];
    for (const id of resolution.supersedeRecordIds) {
      const row = await this.ctx.health.getRecord(id);
      if (row) oldRows.push(row);
    }
    oldRows.sort((a, b) => a.created_at - b.created_at);
    const keptKeys = new Set(keptItems.map((item) => labKey(item.item_name)));
    for (const oldRow of oldRows) {
      const oldLabs = await this.ctx.health.listLabsByRecord(oldRow.id);
      const carry = oldLabs.filter(
        // same_fact 的槽也要搬：旧条被替代后，这个结论仍要在新条里保持有效。
        (lab) => !keptKeys.has(labKey(lab.item_name)),
      );
      if (carry.length > 0) {
        await this.ctx.health.insertLabs(
          active.id,
          active.member_id,
          carry.map((lab) => ({
            item_name: lab.item_name,
            value_text: lab.value_text,
            unit: lab.unit,
            ref_range: lab.ref_range,
            observed_at: lab.observed_at,
            certainty: "determined" as const,
          })),
        );
        for (const lab of carry) keptKeys.add(labKey(lab.item_name));
      }
    }
    await this.ctx.health.applySupersedeBatch(
      active.id,
      oldRows.map((row) => row.id),
      active.valid_at ?? active.created_at,
    );
    for (const oldId of resolution.seriesOldRecordIds) {
      if (!oldRows.some((row) => row.id === oldId)) {
        await this.ctx.health.insertEdge(oldId, active.id, "same_metric");
      }
    }
    return oldRows.map((row) => row.id);
  }

  private async insertVisitDraft(matterId: string, familyId: string, memberId: string, goal: string): Promise<boolean> {
    const existing = await this.ctx.health.listRecords({ member_id: memberId, matter_id: matterId, status: "draft" });
    if (existing.some((r) => r.kind === "suggestion" && r.body.startsWith("【就诊清单草稿】"))) return false;
    const questions = await this.ctx.health.listQuestions(matterId);
    const open = questions.find((q) => q.status !== "verified");
    const ask = open?.text ?? goal;
    const fileIds = await this.ctx.health.fileIdsForMatter(matterId);
    const names: string[] = [];
    for (const fileId of fileIds) {
      const file = await this.ctx.health.getFile(fileId);
      if (file) names.push(file.filename);
    }
    const body = `【就诊清单草稿】要问：${ask}\n要带的原件：${names.join("、") || "暂无原件"}`;
    await this.ctx.health.insertRecord({
      family_id: familyId,
      member_id: memberId,
      source_type: "家属转述",
      status: "draft",
      kind: "suggestion",
      body,
      matter_ids: [matterId],
    });
    return true;
  }

  async agentTurn(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id: string;
    message: string;
    source_type?: Extract<SourceType, "本人感受" | "家属转述">;
  }) {
    await this.ctx.assertAccess(scopeOf(input));
    const matter = await this.requireMatter(input.family_id, input.member_id, input.matter_id);
    const member = await this.requireMember(input.family_id, input.member_id);
    const message = input.message.trim();
    const question = isQuestionText(message);
    let drafted: MemoryRecord | null = null;
    let discarded = false;
    if (!message) {
      discarded = false;
    } else if (question) {
      discarded = true;
    } else if (/准备复诊|就诊清单|问医生/.test(message)) {
      await this.draftVisitSheet(input);
    } else {
      const saved = await this.saveNote({
        operator_id: input.operator_id,
        family_id: input.family_id,
        member_id: input.member_id,
        matter_ids: [input.matter_id],
        source_type: input.source_type ?? (message.includes("转述") || message.includes("家人说") ? "家属转述" : "本人感受"),
        body: message,
      });
      discarded = saved.discarded;
      drafted = saved.record;
    }
    const pin = await this.getPin(input);
    const recalled = await this.recall({ ...input, query: question ? message.replace(/[?？]/g, "") : message });
    const compare = /变化|对比|上次/.test(message)
      ? await this.compareLabs(input)
      : { items: [] };
    const reply = composeReply({
      memberName: member.name,
      profile: member.profile,
      matterTitle: matter.title,
      pin,
      hits: recalled.hits,
      draftHits: recalled.draft_hits,
      compare,
      drafted: Boolean(drafted),
      discarded,
    });
    return { reply, pin, recall: recalled, compare, drafted, discarded_question: discarded };
  }
}

function publicRecord(record: MemoryRecord) {
  return {
    id: record.id,
    source_type: record.source_type,
    status: record.status,
    kind: record.kind,
    body: record.body,
    file_id: record.file_id,
    question_id: record.question_id,
    supersedes_id: record.supersedes_id,
    valid_at: record.valid_at,
    invalid_at: record.invalid_at,
    created_at: record.created_at,
    unconfirmed: record.status === "draft",
  };
}

function composeReply(input: {
  memberName: string;
  profile: string;
  matterTitle: string;
  pin: MatterPin;
  hits: Array<{ id: string; body: string; source_type: string }>;
  draftHits: Array<{ id: string; body: string }>;
  compare: { items: Array<{ item_name: string; rows: Array<{ date: string | null; value_text: string; unit: string }>; gaps: string[] }> };
  drafted: boolean;
  discarded: boolean;
}): string {
  const lines = [
    `正在跟进${input.memberName}的「${input.matterTitle}」。`,
  ];
  if (input.profile.trim()) lines.push(`简介：${input.profile.trim()}`);
  lines.push(`已知：${slotText(input.pin.known)}`);
  lines.push(`待核实：${slotText(input.pin.to_verify)}`);
  lines.push(`下一步：${slotText(input.pin.next)}`);
  if (input.compare.items.length > 0) {
    for (const item of input.compare.items) {
      const series = item.rows.map((row) => `${row.date ?? "日期待补"} ${row.value_text} ${row.unit}`.trim()).join(" → ");
      lines.push(`${item.item_name}：${series || "没有已确认的两次结果"}`);
      if (item.gaps.length > 0) lines.push(`还缺：${item.gaps.join("；")}`);
    }
  }
  if (input.hits.length > 0) {
    lines.push(`依据：${input.hits.slice(0, 5).map((hit) => `${hit.id}（${hit.source_type}）`).join("、")}`);
  }
  if (input.draftHits.length > 0) {
    lines.push(`未确认参考：${input.draftHits.slice(0, 5).map((hit) => hit.id).join("、")}`);
  }
  if (input.discarded) lines.push("这是提问，没有写入记忆。");
  if (input.drafted) lines.push("这句话只记成未确认草稿，没有进入已知。");
  return lines.join("\n");
}

function slotText(items: PinItem[]): string {
  if (items.length === 0) return "暂无";
  return items.slice(0, 6).map((item) => item.text).join("；");
}
