/**
 * 对话事实与已有记忆的冲突判定器（公司网关 / OpenAI 兼容 chat 协议）。
 * 语义（产品拍板）：确定的信息按冲突规则自动处理；判定器拿不准的一律视为不确定，交回用户。
 * 因此判定器的任何失败都降级为 low_confidence，绝不猜。
 */

import type { MemoryRecord } from "./types.js";

export interface ConflictJudgeResult {
  /** 与新事实矛盾、应被自动替代（supersede）的旧记录 ID。 */
  contradict: string[];
  /** 与新事实重复、无需落库的旧记录 ID。 */
  same_fact: string[];
  low_confidence: boolean;
  note: string;
}

export interface ConflictJudgeInput {
  fact: string;
  candidates: Array<Pick<MemoryRecord, "id" | "body" | "valid_at" | "source_type">>;
}

export interface TextConflictJudge {
  judge(input: ConflictJudgeInput): Promise<ConflictJudgeResult>;
}

interface JudgeOptions {
  baseUrl?: string;
  modelId?: string;
  apiKey?: string;
  timeoutMs?: number;
  fetchImpl?: typeof fetch;
}

const JUDGE_SYSTEM_PROMPT = [
  "你是家庭健康记忆系统的冲突判定器。",
  "根据新事实和已有有效记忆判断关系，只输出 JSON：",
  '{"contradict": ["旧记录ID"], "same_fact": ["旧记录ID"], "low_confidence": true|false, "note": "一句话理由"}',
  "规则：",
  "- contradict：同一成员同一事项下互斥的事实（数值、状态、时间线冲突），新事实应替代旧记录。",
  "- same_fact：语义重复的同一事实（允许措辞、精度差异），无需重复落库。",
  "- 无法确定互斥还是重复，或两者并存难以拆分时，把 low_confidence 设为 true。",
  "- 只依据给定文本判断，不做医学推理，不引入外部知识。",
].join("\n");

/** 判定结果允许的旧记录 ID 集合之外的输出一律丢弃。 */
function parseJudgeJson(content: string): {
  contradict: string[];
  same_fact: string[];
  low_confidence: boolean;
  note?: string;
} | null {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
    return {
      contradict: Array.isArray(raw.contradict) ? raw.contradict.map(String) : [],
      same_fact: Array.isArray(raw.same_fact) ? raw.same_fact.map(String) : [],
      low_confidence: raw.low_confidence === true,
      note: typeof raw.note === "string" ? raw.note : undefined,
    };
  } catch {
    return null;
  }
}

export class GatewayTextConflictJudge implements TextConflictJudge {
  private readonly baseUrl: string;
  private readonly modelId: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: JudgeOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
    this.modelId = opts.modelId ?? process.env.DEEPSEEK_MODEL_ID ?? "deepseek-chat";
    this.apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY;
    // 冲突判定候选扩到 ≤50 条后 prompt 变长，超时从 15s 放宽到 20s 留余量。
    this.timeoutMs = opts.timeoutMs ?? 20_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async judge(input: ConflictJudgeInput): Promise<ConflictJudgeResult> {
    if (!this.apiKey || input.candidates.length === 0) {
      return { contradict: [], same_fact: [], low_confidence: true, note: "judge_unavailable" };
    }
    const candidates = input.candidates
      .map((c) => `- id=${c.id} 来源=${c.source_type} 日期=${c.valid_at ?? "未知"} 内容=${c.body}`)
      .join("\n");
    const user = `新事实：\n${input.fact}\n\n已有有效记忆：\n${candidates}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          messages: [
            { role: "system", content: JUDGE_SYSTEM_PROMPT },
            { role: "user", content: user },
          ],
          temperature: 0,
          max_tokens: 1500,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) {
        return { contradict: [], same_fact: [], low_confidence: true, note: `judge_http_${res.status}` };
      }
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload.choices?.[0]?.message?.content ?? "";
      const parsed = parseJudgeJson(content);
      if (!parsed) {
        return { contradict: [], same_fact: [], low_confidence: true, note: "judge_bad_json" };
      }
      const validIds = new Set(input.candidates.map((c) => c.id));
      return {
        contradict: parsed.contradict.filter((id) => validIds.has(id)),
        same_fact: parsed.same_fact.filter((id) => validIds.has(id)),
        low_confidence: Boolean(parsed.low_confidence),
        note: parsed.note ?? "",
      };
    } catch {
      return { contradict: [], same_fact: [], low_confidence: true, note: "judge_error" };
    }
  }
}

/** 永远低置信的兜底判定器（无网关配置或测试环境）：一律交给用户确认。 */
export function unavailableTextConflictJudge(note = "judge_unavailable"): TextConflictJudge {
  return {
    judge: async () => ({ contradict: [], same_fact: [], low_confidence: true, note }),
  };
}

/**
 * 弱召回查询改写器（方案 §6.1 第 7 步）：仅当召回命中为空/过少时调用一次，
 * 不是「每轮 LLM 前置选路」。任何失败都返回 null（调用方跳过改写，维持原查询结果）。
 */
export interface RecallQueryRewriter {
  rewrite(input: { query: string }): Promise<{ query: string; expand_scope: boolean } | null>;
}

const REWRITE_SYSTEM_PROMPT = [
  "你是家庭健康记忆检索的查询改写器。",
  "用户的检索词可能带口语、代词或过长的叙述，改写成适合在记忆库里做关键词/向量检索的短语。",
  "同时判断：如果按原范围（当前事项）大概率查不到、但信息属于该成员的整体健康情况，把 expand_scope 设为 true，表示允许扩大到该成员全部事项检索。",
  "只输出 JSON：{\"query\": \"改写后的检索短语\", \"expand_scope\": true|false}",
  "改写不确定时 expand_scope 一律 false；只做同义改写，不引入新事实。",
].join("\n");

export class GatewayQueryRewriter implements RecallQueryRewriter {
  private readonly baseUrl: string;
  private readonly modelId: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: JudgeOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
    this.modelId = opts.modelId ?? process.env.DEEPSEEK_MODEL_ID ?? "deepseek-chat";
    this.apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async rewrite(input: { query: string }): Promise<{ query: string; expand_scope: boolean } | null> {
    const query = input.query.trim();
    if (!this.apiKey || !query) return null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          messages: [
            { role: "system", content: REWRITE_SYSTEM_PROMPT },
            { role: "user", content: `检索词：${query}` },
          ],
          temperature: 0,
          max_tokens: 500,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload.choices?.[0]?.message?.content ?? "";
      const start = content.indexOf("{");
      const end = content.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      const raw = JSON.parse(content.slice(start, end + 1)) as {
        query?: unknown;
        expand_scope?: unknown;
      };
      const rewritten = typeof raw.query === "string" ? raw.query.trim() : "";
      if (!rewritten) return null;
      return { query: rewritten, expand_scope: raw.expand_scope === true };
    } catch {
      return null;
    }
  }
}

/**
 * 召回重排器（借鉴 Graphiti 的 rerank 层）：RRF 融合 + 图扩边给出的是无监督排序，
 * 候选多且分数接近时用一次轻量 LLM 调用精排。任何失败返回 null（调用方保持原序）。
 */
export interface RecallReranker {
  rerank(input: {
    query: string;
    candidates: Array<{ id: string; body: string; date: string | null }>;
  }): Promise<string[] | null>;
}

const RERANK_SYSTEM_PROMPT = [
  "你是家庭健康记忆检索的重排器。",
  "根据检索词和候选记忆，按与检索意图的相关性从高到低排序。",
  '只输出 JSON：{"order": ["候选ID", ...]}，必须包含全部候选 ID，不新增、不遗漏。',
  "排序依据：与检索主题的相关性、时间新近度作为次要因素。",
  "只依据给定文本判断，不做医学推理，不输出 JSON 以外的内容。",
].join("\n");

export class GatewayRecallReranker implements RecallReranker {
  private readonly baseUrl: string;
  private readonly modelId: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: JudgeOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
    this.modelId = opts.modelId ?? process.env.DEEPSEEK_MODEL_ID ?? "deepseek-chat";
    this.apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async rerank(input: {
    query: string;
    candidates: Array<{ id: string; body: string; date: string | null }>;
  }): Promise<string[] | null> {
    if (!this.apiKey || input.candidates.length === 0) return null;
    const validIds = new Set(input.candidates.map((c) => c.id));
    const lines = input.candidates
      .map((c) => `- id=${c.id} 日期=${c.date ?? "未知"} 内容=${c.body.slice(0, 300)}`)
      .join("\n");
    const user = `检索词：${input.query}\n\n候选记忆：\n${lines}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          messages: [
            { role: "system", content: RERANK_SYSTEM_PROMPT },
            { role: "user", content: user },
          ],
          temperature: 0,
          max_tokens: 2000,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload.choices?.[0]?.message?.content ?? "";
      const start = content.indexOf("{");
      const end = content.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      const raw = JSON.parse(content.slice(start, end + 1)) as { order?: unknown };
      if (!Array.isArray(raw.order)) return null;
      const ordered = raw.order.map(String).filter((id) => validIds.has(id));
      return ordered.length > 0 ? ordered : null;
    } catch {
      return null;
    }
  }
}

/**
 * 实体别名归一器：写入侧把文本中的药物商品名/俗称、病症口语归一到通用名，
 * 学到的映射落 mem_entity_aliases（source=llm），供后续召回扩展。失败返回 null。
 */
export interface EntityAliasNormalizer {
  normalize(input: { text: string }): Promise<Array<{ kind: "drug" | "condition"; alias: string; canonical: string }> | null>;
}

const ALIAS_SYSTEM_PROMPT = [
  "你是家庭健康记忆的实体归一器。",
  "从文本中找出药物（商品名、俗称）和病症（口语说法）的叫法，把每个叫法归一到通用名/规范名。",
  '只输出 JSON：{"aliases": [{"kind": "drug", "alias": "文本里的叫法", "canonical": "通用名"}]}。',
  "规则：alias 必须是文本中实际出现的叫法；已经是通用名的条目不要输出；不确定的一律不输出；没有就输出 aliases 为空数组。",
  "不做医学推理，不引入文本以外的叫法，不输出 JSON 以外的内容。",
].join("\n");

export class GatewayEntityAliasNormalizer implements EntityAliasNormalizer {
  private readonly baseUrl: string;
  private readonly modelId: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: JudgeOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
    this.modelId = opts.modelId ?? process.env.DEEPSEEK_MODEL_ID ?? "deepseek-chat";
    this.apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async normalize(input: { text: string }): Promise<Array<{ kind: "drug" | "condition"; alias: string; canonical: string }> | null> {
    if (!this.apiKey || !input.text.trim()) return null;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          messages: [
            { role: "system", content: ALIAS_SYSTEM_PROMPT },
            { role: "user", content: input.text.slice(0, 2000) },
          ],
          temperature: 0,
          max_tokens: 1500,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload.choices?.[0]?.message?.content ?? "";
      const start = content.indexOf("{");
      const end = content.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      const raw = JSON.parse(content.slice(start, end + 1)) as { aliases?: unknown };
      if (!Array.isArray(raw.aliases)) return null;
      const pairs: Array<{ kind: "drug" | "condition"; alias: string; canonical: string }> = [];
      for (const item of raw.aliases) {
        const row = item as Record<string, unknown>;
        const kind = row.kind === "drug" || row.kind === "condition" ? row.kind : null;
        const alias = typeof row.alias === "string" ? row.alias.trim() : "";
        const canonical = typeof row.canonical === "string" ? row.canonical.trim() : "";
        if (kind && alias && canonical && alias !== canonical) pairs.push({ kind, alias, canonical });
      }
      return pairs;
    } catch {
      return null;
    }
  }
}

/**
 * 疑似同一人合并复核器：规则预筛（同名/别名重叠/同姓短称呼）命中后，
 * 用一次 LLM 判断两人是否很可能是同一人，降低误报。失败返回 null（保留纯规则建议）。
 */
export type MemberSignal = {
  name: string;
  relation: string;
  aliases: string[];
  profile: string;
  chronic: string;
  medications: string;
};

export interface MergeAdvisor {
  advise(input: { a: MemberSignal; b: MemberSignal }): Promise<{ same_person: boolean; confidence: number; reason: string } | null>;
}

const MERGE_SYSTEM_PROMPT = [
  "你是家庭健康档案的实体消歧复核器。",
  "判断两位成员是否很可能是同一个人（同一个家人被建了两份档案）。",
  '只输出 JSON：{"same_person": true 或 false, "confidence": 0 到 1 的小数, "reason": "一句话理由"}。',
  "依据：称呼与名字的对应（如 老张 对 张建国）、与用户关系是否相容、简介/慢病/用药是否一致。",
  "信息不足或矛盾时 same_person=false 且 confidence 低于 0.5；不做医学推理，不输出 JSON 以外的内容。",
].join("\n");

export class GatewayMergeAdvisor implements MergeAdvisor {
  private readonly baseUrl: string;
  private readonly modelId: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: JudgeOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
    this.modelId = opts.modelId ?? process.env.DEEPSEEK_MODEL_ID ?? "deepseek-chat";
    this.apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.timeoutMs = opts.timeoutMs ?? 15_000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async advise(input: { a: MemberSignal; b: MemberSignal }): Promise<{ same_person: boolean; confidence: number; reason: string } | null> {
    if (!this.apiKey) return null;
    const describe = (m: MemberSignal) =>
      `名字=${m.name}；关系=${m.relation || "未知"}；别名=${m.aliases.join("、") || "无"}；简介=${m.profile || "无"}；慢病=${m.chronic || "无"}；长期用药=${m.medications || "无"}`;
    const user = `成员 A：${describe(input.a)}\n\n成员 B：${describe(input.b)}`;
    try {
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), this.timeoutMs);
      const res = await this.fetchImpl(`${this.baseUrl}/chat/completions`, {
        method: "POST",
        signal: controller.signal,
        headers: {
          "Content-Type": "application/json",
          Authorization: `Bearer ${this.apiKey}`,
        },
        body: JSON.stringify({
          model: this.modelId,
          messages: [
            { role: "system", content: MERGE_SYSTEM_PROMPT },
            { role: "user", content: user },
          ],
          temperature: 0,
          max_tokens: 800,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) return null;
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const content = payload.choices?.[0]?.message?.content ?? "";
      const start = content.indexOf("{");
      const end = content.lastIndexOf("}");
      if (start < 0 || end <= start) return null;
      const raw = JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
      const confidence = typeof raw.confidence === "number" ? Math.min(Math.max(raw.confidence, 0), 1) : 0;
      return {
        same_person: raw.same_person === true,
        confidence,
        reason: typeof raw.reason === "string" ? raw.reason.slice(0, 200) : "",
      };
    } catch {
      return null;
    }
  }
}
