/**
 * 体检报告识别提取：报告图片或粘贴原文 → 化验项列表（供核对保存）。
 * 与冲突判定器共用公司网关配置（DEEPSEEK_* 环境变量）。
 * 原则：以报告原文为准，数值原样照抄不换算；看不清的行标 uncertain，绝不推测。
 */

import { DomainError } from "../runtime/service.js";

export interface ExtractedLabItem {
  item_name: string;
  value_text?: string;
  unit?: string;
  ref_range?: string;
  certainty: "determined" | "uncertain";
}

export interface ReportExtractResult {
  /** 报告上标注的日期（YYYY-MM-DD）；找不到时为 null。 */
  observed_date: string | null;
  /** 体检小结/建议一句话，可为空。 */
  summary: string;
  items: ExtractedLabItem[];
}

export interface ReportExtractor {
  extract(input: { text?: string; imageBase64?: string; imageMime?: string }): Promise<ReportExtractResult>;
}

const EXTRACT_SYSTEM_PROMPT = [
  "你是体检报告解析器。从体检报告原文或图片中提取检查项目，只输出一个 JSON 对象：",
  '{"observed_date": "YYYY-MM-DD 或 null", "summary": "体检小结一句话，没有就空串", "items": [{"item_name": "项目名", "value_text": "结果原样", "unit": "单位", "ref_range": "参考区间", "uncertain": false}]}',
  "规则：",
  "- 只提取报告里真实出现的内容；数值、单位、参考区间原样照抄，不换算、不修正、不补全。",
  "- 血压写成 item_name=血压、value_text=146/92、unit=mmHg。",
  "- 图片或文字里模糊不清、缺角、互相矛盾的项，uncertain 设为 true。",
  "- observed_date 取报告上标注的体检日期或报告日期；找不到用 null。",
  "- 没有可提取的项目时 items 为空数组。不做医学解读，不输出 JSON 以外的内容。",
].join("\n");

interface ExtractOptions {
  baseUrl?: string;
  modelId?: string;
  apiKey?: string;
  timeoutMs?: number;
  maxTokens?: number;
  fetchImpl?: typeof fetch;
}

function parseExtractJson(content: string): ReportExtractResult | null {
  const start = content.indexOf("{");
  const end = content.lastIndexOf("}");
  if (start < 0 || end <= start) return null;
  try {
    const raw = JSON.parse(content.slice(start, end + 1)) as Record<string, unknown>;
    const rawItems = Array.isArray(raw.items) ? raw.items : [];
    const items: ExtractedLabItem[] = [];
    for (const item of rawItems) {
      const row = item as Record<string, unknown>;
      const itemName = typeof row.item_name === "string" ? row.item_name.trim() : "";
      if (!itemName) continue;
      items.push({
        item_name: itemName,
        value_text: typeof row.value_text === "string" ? row.value_text : undefined,
        unit: typeof row.unit === "string" ? row.unit : undefined,
        ref_range: typeof row.ref_range === "string" ? row.ref_range : undefined,
        certainty: row.uncertain === true ? "uncertain" : "determined",
      });
    }
    const observedDate =
      typeof raw.observed_date === "string" && /^\d{4}-\d{2}-\d{2}$/.test(raw.observed_date)
        ? raw.observed_date
        : null;
    return {
      observed_date: observedDate,
      summary: typeof raw.summary === "string" ? raw.summary.trim() : "",
      items,
    };
  } catch {
    return null;
  }
}

export class GatewayReportExtractor implements ReportExtractor {
  private readonly baseUrl: string;
  private readonly modelId: string;
  private readonly apiKey?: string;
  private readonly timeoutMs: number;
  private readonly maxTokens: number;
  private readonly fetchImpl: typeof fetch;

  constructor(opts: ExtractOptions = {}) {
    this.baseUrl = (opts.baseUrl ?? process.env.DEEPSEEK_BASE_URL ?? "https://api.deepseek.com").replace(/\/+$/, "");
    this.modelId = opts.modelId ?? process.env.DEEPSEEK_MODEL_ID ?? "deepseek-chat";
    this.apiKey = opts.apiKey ?? process.env.DEEPSEEK_API_KEY;
    this.timeoutMs = opts.timeoutMs ?? 90_000;
    // 网关模型默认带 reasoning，思考会消耗 token 预算，给足余量。
    this.maxTokens = opts.maxTokens ?? 4000;
    this.fetchImpl = opts.fetchImpl ?? fetch;
  }

  async extract(input: { text?: string; imageBase64?: string; imageMime?: string }): Promise<ReportExtractResult> {
    if (!this.apiKey) {
      throw new DomainError(503, "EXTRACTOR_UNAVAILABLE", "报告识别服务未配置（缺 DEEPSEEK_API_KEY）");
    }
    const content: Array<Record<string, unknown>> = [];
    if (input.imageBase64) {
      content.push({ type: "text", text: "从这张体检报告图片中提取检查项目。" });
      content.push({
        type: "image_url",
        image_url: { url: `data:${input.imageMime ?? "image/png"};base64,${input.imageBase64}` },
      });
    } else if (input.text && input.text.trim()) {
      content.push({ type: "text", text: `从这段体检报告原文中提取检查项目：\n${input.text.slice(0, 16000)}` });
    } else {
      throw new DomainError(400, "NOTHING_TO_EXTRACT", "没有可识别的内容");
    }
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
            { role: "system", content: EXTRACT_SYSTEM_PROMPT },
            { role: "user", content },
          ],
          temperature: 0,
          max_tokens: this.maxTokens,
        }),
      });
      clearTimeout(timer);
      if (!res.ok) {
        throw new DomainError(502, "EXTRACT_HTTP_ERROR", `识别服务返回错误（HTTP ${res.status}），请稍后重试或手动录入`);
      }
      const payload = (await res.json()) as {
        choices?: Array<{ message?: { content?: string } }>;
      };
      const text = payload.choices?.[0]?.message?.content ?? "";
      const parsed = parseExtractJson(text);
      if (!parsed) {
        throw new DomainError(502, "EXTRACT_BAD_JSON", "识别结果无法解析，请重试或手动录入");
      }
      return parsed;
    } catch (error) {
      if (error instanceof DomainError) throw error;
      throw new DomainError(502, "EXTRACT_FAILED", "识别服务调用失败，请稍后重试或手动录入");
    }
  }
}

export function unavailableReportExtractor(): ReportExtractor {
  return {
    extract: async () => {
      throw new DomainError(503, "EXTRACTOR_UNAVAILABLE", "报告识别服务未启用（未配置网关或测试环境）");
    },
  };
}
