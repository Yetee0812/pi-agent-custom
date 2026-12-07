import { DomainError } from "../runtime/service.js";
import { isQuestionText } from "./time.js";
import type { HealthStore } from "./health-store.js";
import type { EntityAliasNormalizer, TextConflictJudge } from "./llm-judge.js";
import type { MemoryRecord, SourceType } from "./types.js";

export type FactSaveResult =
  | { status: "saved"; record: MemoryRecord; superseded: MemoryRecord[] }
  | { status: "noop"; reason: string }
  | {
      status: "needs_user";
      candidates: Array<{ id: string; body: string; source_type: string; valid_at: number | null }>;
      note: string;
    }
  | { status: "rejected"; reason: string };

export interface FactAccessScope {
  operator_id: string;
  family_id: string;
  member_id?: string;
  matter_id?: string;
}

export interface DialogFactDeps {
  health: HealthStore;
  assertAccess(scope: FactAccessScope): Promise<unknown>;
  judge: TextConflictJudge;
  /**
   * 语义候选预筛（写入方案 B）：新事实 embed 后搜同成员 active 记录向量 TopK，
   * 把时间窗外的久远相关记忆拉进冲突判定候选集。不可用/失败时跳过，纯时间窗兜底。
   */
  semanticSearch?: (input: {
    member_id: string;
    text: string;
    top_k: number;
  }) => Promise<Array<{ ref_id: string; score: number }>>;
  /** 实体别名归一器（写入侧学习药物/病症商品名→通用名）；未配置时跳过。 */
  aliasNormalizer?: EntityAliasNormalizer;
}

/** 时间窗：候选集主体取最新 N 条（写入方案 B），覆盖「最近在聊的话题」。 */
const TIME_WINDOW_SIZE = 40;
/** 语义预筛：新事实向量检索同成员 active 记录的条数，补充时间窗外的久远相关记忆。 */
const SEMANTIC_TOP_K = 10;
/** 合并上限：语义命中排前 + 时间窗补足，最终给 judge 的候选数。 */
const MAX_CANDIDATES = 50;

/** 去掉标点/空白后的精确重复判断，避免对明显重复还要跑一次 LLM 判定。 */
function normalizeFact(body: string): string {
  return body
    .toLowerCase()
    .replace(/[\s，。、；：！？,.:;!?'’"（）()【】\[\]-]+/g, "")
    .trim();
}

/**
 * 对话事实落库（产品拍板的语义）：
 * - 确定且无冲突 → 直接 active；
 * - 确定且冲突类型可判定 → 自动 supersede / NOOP；
 * - 判定不了或信息本身不确定 → needs_user，交给对话追问或选项卡片；
 * - 医生答复的转述另走 saveDoctorRelay，问题核实状态仍由用户在事项页确认。
 */
export class DialogFactSaver {
  constructor(private readonly deps: DialogFactDeps) {}

  async saveFact(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id?: string | null;
    body: string;
    source_type: SourceType;
    valid_at?: number | null;
  }): Promise<FactSaveResult> {
    const { health } = this.deps;
    await this.deps.assertAccess({
      operator_id: input.operator_id,
      family_id: input.family_id,
      member_id: input.member_id,
      matter_id: input.matter_id ?? undefined,
    });
    const body = input.body.trim();
    if (!body) return { status: "rejected", reason: "empty" };
    if (isQuestionText(body)) {
      return { status: "rejected", reason: "looks_like_question" };
    }
    const actives = await health.listRecords({
      member_id: input.member_id,
      matter_id: input.matter_id ?? undefined,
      // 坑 2（方案 2B）：无归属记录（合并迁入/未挂事项）也参与冲突判定，
      // 对齐召回路径的 include_unassigned 可见性；跨事项仍不互见。
      include_unassigned: true,
      status: "active",
    });
    const entryPool = actives.filter((r) => r.kind === "entry");
    const timeWindow = entryPool.slice(0, TIME_WINDOW_SIZE);
    let candidates = timeWindow;
    if (this.deps.semanticSearch && entryPool.length > 0) {
      try {
        const hits = await this.deps.semanticSearch({
          member_id: input.member_id,
          text: body,
          top_k: SEMANTIC_TOP_K,
        });
        const poolById = new Map(entryPool.map((r) => [r.id, r] as const));
        const semantic = hits
          .map((h) => poolById.get(h.ref_id))
          .filter((r): r is MemoryRecord => Boolean(r));
        const seen = new Set(semantic.map((r) => r.id));
        // 向量命中的排前（相关性高），时间窗按新旧补足，上限 MAX_CANDIDATES。
        candidates = [...semantic, ...timeWindow.filter((r) => !seen.has(r.id))].slice(0, MAX_CANDIDATES);
      } catch {
        // 语义预筛失败降级纯时间窗，绝不阻塞落库。
        candidates = timeWindow;
      }
    }

    const normalized = normalizeFact(body);
    const exactDup = candidates.find((r) => normalizeFact(r.body) === normalized);
    if (exactDup) {
      return { status: "noop", reason: "same_fact_exact" };
    }

    let supersedeIds: string[] = [];
    if (candidates.length > 0) {
      const verdict = await this.deps.judge.judge({
        fact: body,
        candidates: candidates.map((c) => ({
          id: c.id,
          body: c.body,
          valid_at: c.valid_at,
          source_type: c.source_type,
        })),
      });
      if (verdict.low_confidence) {
        return {
          status: "needs_user",
          candidates: candidates.slice(0, 5).map((c) => ({
            id: c.id,
            body: c.body,
            source_type: c.source_type,
            valid_at: c.valid_at,
          })),
          note: verdict.note,
        };
      }
      supersedeIds = verdict.contradict;
      if (supersedeIds.length === 0 && verdict.same_fact.length > 0) {
        return { status: "noop", reason: "same_fact_judge" };
      }
    }

    const validAt = input.valid_at ?? Date.now();
    const record = await health.insertRecord({
      family_id: input.family_id,
      member_id: input.member_id,
      source_type: input.source_type,
      status: "active",
      kind: "entry",
      body,
      valid_at: validAt,
      matter_ids: input.matter_id ? [input.matter_id] : [],
    });
    const superseded: MemoryRecord[] = [];
    let savedRecord = record;
    if (supersedeIds.length > 0) {
      const oldRows: MemoryRecord[] = [];
      for (const id of supersedeIds) {
        const row = await health.getRecord(id);
        if (row && row.status === "active" && row.member_id === input.member_id) {
          oldRows.push(row);
        }
      }
      oldRows.sort((a, b) => a.created_at - b.created_at);
      if (oldRows.length > 0) {
        await health.applySupersedeBatch(
          record.id,
          oldRows.map((r) => r.id),
          validAt,
        );
        superseded.push(...oldRows);
        // applySupersedeBatch 会回填新记录的 supersedes_id，重取一次保证返回最终状态。
        savedRecord = (await health.getRecord(record.id)) ?? record;
      }
    }
    this.learnAliases(body);
    return { status: "saved", record: savedRecord, superseded };
  }

  /**
   * 医生答复的转述：落 active 记录并关联原问题。
   * 不改问题的核实状态——「已核实」只由用户在事项页确认（确认门保留在这一处）。
   */
  async saveDoctorRelay(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id: string;
    question_id: string;
    body: string;
    verify_status?: "partial" | "verified" | null;
    supersedes_record_id?: string | null;
  }): Promise<FactSaveResult> {
    const { health } = this.deps;
    await this.deps.assertAccess({
      operator_id: input.operator_id,
      family_id: input.family_id,
      member_id: input.member_id,
      matter_id: input.matter_id,
    });
    const question = await health.getQuestion(input.question_id);
    if (!question || question.matter_id !== input.matter_id) {
      throw new DomainError(404, "QUESTION_NOT_FOUND", "原问题不存在或不在当前事项下");
    }
    const body = input.body.trim();
    if (!body) return { status: "rejected", reason: "empty" };
    let supersedeTarget: MemoryRecord | null = null;
    if (input.supersedes_record_id) {
      const old = await health.getRecord(input.supersedes_record_id);
      if (!old || old.member_id !== input.member_id || old.status !== "active") {
        throw new DomainError(400, "NOT_ACTIVE", "只能替换仍有效的结论");
      }
      supersedeTarget = old;
    }
    const record = await health.insertRecord({
      family_id: input.family_id,
      member_id: input.member_id,
      source_type: "医生确认",
      status: "active",
      kind: "entry",
      body,
      question_id: question.id,
      supersedes_id: supersedeTarget ? supersedeTarget.id : null,
      valid_at: Date.now(),
      matter_ids: [input.matter_id],
    });
    const superseded: MemoryRecord[] = [];
    if (supersedeTarget) {
      await health.applySupersedeBatch(record.id, [supersedeTarget.id], record.valid_at ?? Date.now());
      superseded.push(supersedeTarget);
    }
    if (input.verify_status) {
      await health.setQuestionStatus(question.id, input.verify_status);
    }
    this.learnAliases(body);
    return { status: "saved", record, superseded };
  }

  /**
   * 写入侧别名学习（借鉴 Graphiti 实体消歧）：把正文里的药物商品名/俗称、
   * 病症口语归一到通用名，落 mem_entity_aliases（source=llm），供召回扩展。
   * fire-and-forget：不阻塞落库，失败静默。
   */
  private learnAliases(body: string): void {
    const normalizer = this.deps.aliasNormalizer;
    if (!normalizer) return;
    // 便宜闸门：无药物/用药语境的短句不调 LLM。
    if (!/(片|胶囊|缓释|注射液|口服|每日|每天|服用|mg|用药|在吃|吃的药|禁用)/i.test(body)) return;
    void normalizer
      .normalize({ text: body })
      .then(async (pairs) => {
        if (!pairs || pairs.length === 0) return;
        for (const pair of pairs) {
          try {
            await this.deps.health.upsertEntityAlias({
              kind: pair.kind,
              alias: pair.alias,
              canonical: pair.canonical,
              source: "llm",
            });
          } catch {
            // 单条失败跳过
          }
        }
      })
      .catch(() => {});
  }
}
