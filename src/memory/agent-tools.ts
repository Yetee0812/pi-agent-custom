import fs from "node:fs";
import path from "node:path";
import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineTool,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import type { ControlPlaneRepository } from "../store/repositories.js";
import { CustomToolResultSignal } from "../tools/custom/registry.js";
import type { DialogFactSaver } from "./agent-facts.js";
import type { MemoryService } from "./service.js";
import { addShanghaiDays, relativeDayOffset, shanghaiDateKey, shanghaiDayStart } from "./time.js";
import type { AgentSessionScope } from "./types.js";

/** 注册进会话的工具名；createMemorySession 时据此开启。 */
export const MEMORY_TOOL_NAMES = [
  "memory_recall",
  "read_file",
  "wiki_write",
  "memory_compare_labs",
  "memory_save_fact",
  "memory_add_question",
  "memory_prepare_visit",
  "memory_link_feedback",
  "memory_link_related",
  "member_check_name",
  "member_create",
  "member_set_slots",
  "memory_request_choice",
] as const;

const CHOICE_TIMEOUT_MS = 10 * 60 * 1000;

export interface MemoryToolCallbacks {
  resolveSessionId(conversationId: string): Promise<string | undefined>;
  getScope(sessionId: string): Promise<AgentSessionScope | undefined>;
  onChoiceRequested(info: {
    sessionId: string;
    conversationId: string;
    taskId: string;
    toolUseId: string;
    toolName: string;
    input: Record<string, unknown>;
    deadlineMs: number;
  }): Promise<void>;
  onChoiceSettled(info: {
    sessionId: string;
    toolUseId: string;
    status: "resolved" | "expired" | "aborted";
  }): Promise<void>;
}

export interface MemoryToolsDeps {
  memory: MemoryService;
  facts: DialogFactSaver;
  repo: ControlPlaneRepository;
  callbacks: MemoryToolCallbacks;
}

function json(value: unknown) {
  return { output: [{ type: "text" as const, text: JSON.stringify(value) }] };
}

function err(code: string, message: string) {
  return {
    output: [{ type: "text" as const, text: JSON.stringify({ error: code, message }) }],
    isError: true,
  };
}

function argStr(args: unknown, key: string): string {
  if (!args || typeof args !== "object") return "";
  const value = (args as Record<string, unknown>)[key];
  return typeof value === "string" ? value : "";
}

function argStrList(args: unknown, key: string): string[] {
  if (!args || typeof args !== "object") return [];
  const value = (args as Record<string, unknown>)[key];
  if (!Array.isArray(value)) return [];
  return value.filter((item): item is string => typeof item === "string").map((item) => item.trim()).filter(Boolean);
}

const MAX_CONTENT_CHARS = 60_000;

/** 工具输出正文截断：防止超大附件撑爆上下文。 */
function clipForContext(text: string): string {
  if (text.length <= MAX_CONTENT_CHARS) return text;
  const suffix = "[内容过长已截断，原文共 " + String(text.length) + " 字]";
  return text.slice(0, MAX_CONTENT_CHARS) + "\n" + suffix;
}

const SAVE_HINTS: Record<string, string> = {
  saved: "已落为长期记忆。请在回复里顺带确认一句。",
  noop: "同一条事实已存在，未重复落库。回复里简单带过即可，不要假装新记了一条。",
  needs_user:
    "这条信息与已有记忆的关系判定不了：调用 memory_request_choice 出选项卡片问用户，不要自己猜。",
  rejected: "这段话像提问或为空，没有落库。如实回答即可，不要记成待核实问题。",
};

const LINK_HINTS: Record<string, string> = {
  saved: "医生的答复已记回原问题（来源：医生确认）。",
  noop: "该答复与已有结论重复，未重复落库。",
  needs_user: "无法确定该答复与已有记录的关系：调用 memory_request_choice 问用户。",
  rejected: "答复为空，没有落库。",
};

/**
 * PA 健康 Agent 的记忆工具扩展。
 * 前六个工具服务端直执行（带会话范围权限校验）；memory_request_choice 通过
 * custom_tool 挂起等待用户在对话卡片上作答（复用 pending interaction 机制）。
 */
export function buildMemoryToolsExtension(extName: string, deps: MemoryToolsDeps): Extension {
  const tools: ToolRegistration[] = [
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_recall",
      description:
        "检索当前成员在当前事项下的记忆：三格 pin（已知/待核实/下一步）+ 关键词命中的已确认记录与未确认草稿。",
      parameters: {
        type: "object",
        properties: {
          query: { type: "string", description: "检索关键词；不传则返回最近记录" },
        },
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const matterId = scope.matter_id ?? undefined;
        const recalled = await deps.memory.care.recall({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          member_id: scope.member_id,
          matter_id: matterId,
          query: argStr(args, "query"),
        });
        const pin = matterId
          ? await deps.memory.care
              .getPin({
                operator_id: scope.operator_id,
                family_id: scope.family_id,
                member_id: scope.member_id,
                matter_id: matterId,
              })
              .catch(() => null)
          : null;
        // date 字段：把 valid_at（缺省回退 created_at）格式化成北京时间的 YYYY-MM-DD，
        // 供 agent 对齐当前日期判断「今天/昨天」，避免按正文里的相对词字面理解。
        const dated = (r: { valid_at: number | null; created_at: number }) => ({
          ...r,
          date: shanghaiDateKey(r.valid_at ?? r.created_at),
        });
        return json({
          matter_id: matterId ?? null,
          pin,
          hits: recalled.hits.map(dated),
          draft_hits: recalled.draft_hits.map(dated),
          hint: "hits 是已确认记忆，可直接引用；draft_hits 只是未确认草稿，引用时必须说明未确认。判断时间以 date 字段为准。",
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_compare_labs",
      description: "对比当前事项下同一检查项目的历次已确认结果，指出缺项和不能直接对比的原因。",
      parameters: {
        type: "object",
        properties: {
          item_name: { type: "string", description: "项目名（如 甘油三酯）；不传则返回全部可比项目" },
        },
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const result = await deps.memory.care.compareLabs({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          member_id: scope.member_id,
          matter_id: scope.matter_id ?? undefined,
          item_name: argStr(args, "item_name") || undefined,
        });
        return json({
          ...result,
          hint: "只对比已确认的结果；gaps 说明缺什么，提醒用户补资料，不要编造数值。",
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_save_fact",
      description:
        "把用户在对话里亲口陈述且指向明确的事实落为长期记忆。来源默认家属转述，用户明确说是医生开的/医生说的才用医生确认。冲突由系统按规则自动处理；返回 needs_user 时用 memory_request_choice 问用户。",
      parameters: {
        type: "object",
        properties: {
          body: { type: "string", description: "要落为长期记忆的事实原话" },
          source_type: {
            type: "string",
            enum: ["本人感受", "家属转述", "医生确认", "报告"],
            description: "来源；用户说自己→本人感受，转述家人→家属转述，明确说医生开的/医生说的→医生确认，来自上传的报告原文→报告",
          },
          valid_at: {
            type: "string",
            description: "事实发生日期 YYYY-MM-DD；用户说「今天/昨天」等相对时间时换算成绝对日期传入",
          },
        },
        required: ["body"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const body = argStr(args, "body");
        const sourceType = argStr(args, "source_type");
        const validAtRaw = argStr(args, "valid_at");
        let validAt: number | null = null;
        if (/^\d{4}-\d{2}-\d{2}$/.test(validAtRaw)) {
          validAt = shanghaiDayStart(validAtRaw);
        }
        // 兜底：agent 忘了传 valid_at 而正文里有确定性相对日词时，按写入时刻换算落库。
        if (validAt === null) {
          const offset = relativeDayOffset(body);
          if (offset !== null) {
            validAt = shanghaiDayStart(addShanghaiDays(shanghaiDateKey(Date.now()), offset));
          }
        }
        const resolvedSource =
          sourceType === "本人感受" || sourceType === "医生确认" || sourceType === "报告"
            ? sourceType
            : "家属转述";
        const result = await deps.facts.saveFact({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          member_id: scope.member_id,
          matter_id: scope.matter_id,
          body,
          source_type: resolvedSource,
          valid_at: validAt,
        });
        return json({ ...result, hint: SAVE_HINTS[result.status] ?? "" });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_add_question",
      description:
        "把需要后续核实的事项记入当前事项的待核实清单：用户明确说「下次问医生/回头确认」的事，或已落库信息中悬而未决的点。用户的普通提问不记这里。",
      parameters: {
        type: "object",
        properties: {
          text: { type: "string", description: "问题原文" },
        },
        required: ["text"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        if (!scope.matter_id) return err("NO_MATTER", "当前会话没有绑定健康事项，无法记录待核实问题");
        const question = await deps.memory.care.addQuestion({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          member_id: scope.member_id,
          matter_id: scope.matter_id,
          text: argStr(args, "text"),
        });
        return json({ id: question.id, text: question.text, hint: "已记入待核实问题。" });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_prepare_visit",
      description: "为当前事项生成复诊清单草稿（关键变化、相关原报告、要问的问题）。",
      parameters: { type: "object", properties: {}, additionalProperties: false },
      replay: "safe",
      async execute(_args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        if (!scope.matter_id) return err("NO_MATTER", "当前会话没有绑定健康事项，无法生成就诊清单");
        const created = await deps.memory.care.draftVisitSheet({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          member_id: scope.member_id,
          matter_id: scope.matter_id,
        });
        const drafts = await deps.memory.store.listRecords({
          member_id: scope.member_id,
          matter_id: scope.matter_id,
          status: "draft",
        });
        const sheet =
          drafts
            .filter((r) => r.body.startsWith("【就诊清单草稿】"))
            .sort((a, b) => b.created_at - a.created_at)[0] ?? null;
        return json({
          created,
          sheet: sheet ? { id: sheet.id, body: sheet.body } : null,
          hint: "清单是草稿，用户确认后才进入档案；在回复里给出清单要点。",
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_link_feedback",
      description:
        "把用户转述的医生答复记回原问题（来源：医生确认）。先用卡片和用户核对答复内容，确认无误再记；用户明确说医生核实过才带 verify_status=verified，否则 partial。",
      parameters: {
        type: "object",
        properties: {
          question_id: { type: "string", description: "要回填的待核实问题 ID（可用 memory_recall 查到）" },
          body: { type: "string", description: "医生答复的原话或转述" },
          verify_status: { type: "string", enum: ["partial", "verified"], description: "核实状态：用户确认医生确实给过结论填 verified，只是记录待核实填 partial" },
          supersedes_record_id: { type: "string", description: "如需替换该问题下的旧结论，填旧记录 ID" },
        },
        required: ["question_id", "body"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        if (!scope.matter_id) return err("NO_MATTER", "当前会话没有绑定健康事项，无法回填医生答复");
        const result = await deps.facts.saveDoctorRelay({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          member_id: scope.member_id,
          matter_id: scope.matter_id,
          question_id: argStr(args, "question_id"),
          body: argStr(args, "body"),
          verify_status: argStr(args, "verify_status") === "verified" ? "verified" : argStr(args, "verify_status") === "partial" ? "partial" : null,
          supersedes_record_id: argStr(args, "supersedes_record_id") || undefined,
        });
        return json({ ...result, hint: LINK_HINTS[result.status] ?? "" });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_link_related",
      description:
        "把两条已确认记忆显式关联（方案 §3 related 边），如症状与检查结论、同一个人不同事项的联系。之后图扩边召回会把它们连起来。",
      parameters: {
        type: "object",
        properties: {
          record_id: { type: "string", description: "记录 ID（memory_recall 的 hits 里可查到）" },
          related_record_id: { type: "string", description: "要关联的另一条记录 ID" },
        },
        required: ["record_id", "related_record_id"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const recordId = argStr(args, "record_id");
        const relatedId = argStr(args, "related_record_id");
        if (!recordId || !relatedId) return err("BAD_ARGS", "需要两条记录 ID");
        const result = await deps.memory.care.linkRelatedRecords({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          record_id: recordId,
          related_record_id: relatedId,
        });
        return json({
          ...result,
          hint: "已挂 related 边；recall 的图扩边会按步数衰减把这两条连着召回。",
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "member_check_name",
      description:
        "建档前查重名：检查家庭内是否已有同名/同别名的成员。有候选时必须用 memory_request_choice 出卡片让用户确认，不能直接新建。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "要建档的名字或称呼" },
        },
        required: ["name"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const candidates = await deps.memory.care.resolveEntityCandidates(scope.family_id, argStr(args, "name"));
        return json({
          candidates,
          hint:
            candidates.length === 0
              ? "没有重名，可以继续建档。"
              : "有候选：用 memory_request_choice 出卡片让用户选『就是 TA』或『是另一个人（新建）』，选新建时 member_create 传 confirm_new=true。",
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "member_create",
      description:
        "创建家庭成员并建档（家庭级操作，不影响当前会话绑定）。必填 name 和 relation（与用户的关系，如 母亲/父亲/配偶/子女/其他）。返回 candidates 时先出卡片确认，用户拍板『新建』才传 confirm_new。",
      parameters: {
        type: "object",
        properties: {
          name: { type: "string", description: "成员名字或惯用称呼" },
          relation: { type: "string", description: "与用户的关系（母亲/父亲/配偶/子女/其他，可自由描述）" },
          aliases: { type: "array", items: { type: "string" }, description: "别名/称呼列表（如 老张、我妈）；可选" },
          confirm_new: { type: "boolean", description: "用户在重名确认后仍要新建时传 true" },
        },
        required: ["name", "relation"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const result = await deps.memory.care.createMemberChecked({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          name: argStr(args, "name"),
          relation: argStr(args, "relation"),
          aliases: argStrList(args, "aliases"),
          confirm_new: Boolean((args as Record<string, unknown> | null)?.confirm_new),
        });
        return json({
          ...result,
          hint: result.created
            ? "建档成功。留在当前会话，回复里一句话带过并提醒『顶栏切到 TA 就能开始聊』；用户当场给了过敏/慢病/用药就用 member_set_slots 写入，没给不追问。"
            : "重名未创建：用 memory_request_choice 出卡片让用户确认是『用现有档案』还是『新建』。",
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "member_set_slots",
      description:
        "写成员档案槽位（简介/过敏/慢病/禁忌/长期用药），手填语义视同确认。只写用户当场明确给的字段；不确定的不要猜。",
      parameters: {
        type: "object",
        properties: {
          member_id: { type: "string", description: "成员 ID（member_create 返回的 member.id）" },
          profile: { type: "string", description: "简介；可选，只写用户明确说的" },
          allergies: { type: "string", description: "过敏；可选" },
          chronic: { type: "string", description: "慢病；可选" },
          taboo: { type: "string", description: "禁忌；可选" },
          medications: { type: "string", description: "长期用药；可选" },
        },
        required: ["member_id"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const memberId = argStr(args, "member_id");
        if (!memberId) return err("BAD_ARGS", "需要 member_id");
        const row = await deps.memory.care.setMemberSlots({
          operator_id: scope.operator_id,
          family_id: scope.family_id,
          member_id: memberId,
          profile: argStr(args, "profile") || undefined,
          allergies: argStr(args, "allergies") || undefined,
          chronic: argStr(args, "chronic") || undefined,
          taboo: argStr(args, "taboo") || undefined,
          medications: argStr(args, "medications") || undefined,
        });
        return json({
          member: { id: row.id, name: row.name },
          hint: "档案槽位已写入。回复里一句话带过即可，不展开细节。",
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "read_file",
      description:
        "读本会话的附件文件（workspace/inputs/ 下）或文档记忆（wiki:<slug>）。不带 path 调用会列出全部可读内容。纯读，不落任何库。",
      parameters: {
        type: "object",
        properties: {
          path: {
            type: "string",
            description: "附件路径（/workspace/inputs/xxx.md）或 wiki:<slug>；不传则列出全部可读文件",
          },
        },
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const rawPath = argStr(args, "path").trim();
        // 文档记忆读取：wiki:<slug>，先成员级，回退家庭级。
        if (/^wiki:/i.test(rawPath)) {
          const slug = rawPath.slice(5).trim();
          if (!slug) return err("BAD_ARGS", "wiki: 后要带 slug；先不带 path 调用一次看列表");
          try {
            const page = await deps.memory.care.wikiRead({
              operator_id: scope.operator_id,
              family_id: scope.family_id,
              member_id: scope.member_id,
              slug,
            });
            return json({
              kind: "wiki",
              slug: page.slug,
              title: page.title,
              revision: page.revision,
              content: clipForContext(page.content),
            });
          } catch (error) {
            return err("READ_FAILED", error instanceof Error ? error.message : "文档读取失败");
          }
        }
        const session = await deps.repo.getSession(sessionId);
        if (!session) return err("NO_SESSION", "会话不存在");
        const inputsDir = path.resolve(session.workspace_dir, "inputs");
        if (!rawPath) {
          let files: string[] = [];
          try {
            files = fs.readdirSync(inputsDir).filter((name) => !name.startsWith(".")).sort();
          } catch {
            // 目录不存在说明本会话还没有附件
          }
          let wikiPages: Array<{ slug: string; title: string; summary: string; revision: number }> = [];
          try {
            wikiPages = await deps.memory.care.wikiList({
              operator_id: scope.operator_id,
              family_id: scope.family_id,
              member_id: scope.member_id,
            });
          } catch {
            // wiki 列表失败不影响附件列表
          }
          return json({
            kind: "listing",
            attachments: files.map((name) => "/workspace/inputs/" + name),
            wiki_pages: wikiPages,
            hint: "用 path 参数读具体内容：附件传 /workspace/inputs/<文件名>，文档记忆传 wiki:<slug>。",
          });
        }
        // 附件读取：路径规范化后必须落在 workspace/inputs/ 内，防目录穿越。
        const relative = rawPath.replace(/^\/workspace\//, "").replace(/^\/+/, "");
        const target = path.resolve(inputsDir, relative);
        if (target !== inputsDir && !target.startsWith(inputsDir + path.sep)) {
          return err("FORBIDDEN_PATH", "只能读本会话的附件（workspace/inputs/ 内）");
        }
        let stat: fs.Stats;
        try {
          stat = fs.statSync(target);
        } catch {
          return err("NOT_FOUND", "文件不存在：" + rawPath + "（先不带 path 调用一次看列表）");
        }
        if (!stat.isFile()) return err("NOT_A_FILE", "这个路径不是文件");
        const ext = path.extname(target).toLowerCase();
        if ([".png", ".jpg", ".jpeg", ".gif", ".webp", ".pdf", ".zip", ".doc", ".docx"].includes(ext)) {
          return err("UNSUPPORTED_TYPE", "该附件不是纯文本文件；图片直接贴在消息里即可，PDF/Word 暂不支持读取");
        }
        const MAX_BYTES = 200 * 1024;
        const readSize = Math.min(stat.size, MAX_BYTES);
        let content = "";
        const fd = fs.openSync(target, "r");
        try {
          const buf = Buffer.alloc(readSize);
          fs.readSync(fd, buf, 0, readSize, 0);
          content = buf.toString("utf8");
        } finally {
          fs.closeSync(fd);
        }
        return json({
          kind: "file",
          path: rawPath,
          size: stat.size,
          truncated: stat.size > MAX_BYTES,
          content: clipForContext(content),
        });
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "wiki_write",
      description:
        "把读到的文档知识（体检报告、就诊记录等）存成成员的文档记忆（LLM Wiki）。同一 slug 再次写入会追加 revision，不覆盖历史。存完 wiki 后，明确的关键事实仍要逐条 memory_save_fact 落结构化档案。",
      parameters: {
        type: "object",
        properties: {
          slug: {
            type: "string",
            description: "页面短标识，小写字母/数字/-_，如 report-2026-11-05；同 slug 再写即追加版本",
          },
          title: { type: "string", description: "页面标题（如：雷永康体检报告 2026-11-05）" },
          summary: { type: "string", description: "一句话摘要（进每轮注入的索引，务必概括关键点）" },
          content: {
            type: "string",
            description: "markdown 正文：报告关键项 + 数值 + 日期 + 原文件名；原文照抄不解读",
          },
          source_file_id: { type: "string", description: "原始文件 ID（可选，便于溯源）" },
        },
        required: ["slug", "title", "summary", "content"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api) {
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (!sessionId) return err("NO_SESSION", "这个会话没有绑定健康记忆");
        const scope = await deps.callbacks.getScope(sessionId);
        if (!scope) return err("NO_MEMORY_SCOPE", "这个会话没有绑定健康记忆范围");
        const slug = argStr(args, "slug");
        const title = argStr(args, "title");
        const summary = argStr(args, "summary");
        const content = argStr(args, "content");
        if (!slug || !title || !content) return err("BAD_ARGS", "slug、title、content 必填");
        try {
          const result = await deps.memory.care.wikiWrite({
            operator_id: scope.operator_id,
            family_id: scope.family_id,
            member_id: scope.member_id,
            slug,
            title,
            summary,
            content,
            source_file_id: argStr(args, "source_file_id") || null,
          });
          const updatedHint =
            "已更新文档记忆（revision " + String(result.revision) + "，历史版本保留）。关键事实照旧逐条 memory_save_fact 落档案。";
          return json({
            ...result,
            hint: result.created
              ? "已存入文档记忆。其中明确的关键事实（数值/用药/日期）逐条 memory_save_fact 落结构化档案，来源选「报告」。"
              : updatedHint,
          });
        } catch (error) {
          return err("WIKI_WRITE_FAILED", error instanceof Error ? error.message : "文档写入失败");
        }
      },
    }),
    defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: "memory_request_choice",
      description:
        "向用户出示选项卡片并等待作答（实体歧义、冲突判定不了、需要用户二选一时使用）。用户点击选项或输入文字后返回。",
      parameters: {
        type: "object",
        properties: {
          question: { type: "string", description: "要问用户的问题" },
          options: {
            type: "array",
            items: { type: "string" },
            description: "2-5 个候选选项；用户也可以自由输入",
          },
          context: { type: "string", description: "供用户理解的背景（可引用记录 ID）" },
        },
        required: ["question", "options"],
        additionalProperties: false,
      },
      replay: "safe",
      async execute(args, api, context) {
        const signalState = await api.readSignal(CustomToolResultSignal, "result", context);
        const toolUseId = await api.memo<string>("memory_choice.use_id", api.callId, context);
        const convIdStr = String(api.conversationId);
        const taskIdStr = String(api.taskId);
        const sessionId = await deps.callbacks.resolveSessionId(convIdStr);

        if (signalState?.kind === "value") {
          await deps.repo.updatePendingInteractionStatus(toolUseId, "resolved");
          if (sessionId) {
            await deps.callbacks.onChoiceSettled({ sessionId, toolUseId, status: "resolved" });
          }
          return {
            output: [{ type: "text", text: signalState.value.content }],
            isError: Boolean(signalState.value.is_error),
          };
        }
        if (signalState?.kind === "expired" || api.wake?.reason === "expired") {
          await deps.repo.updatePendingInteractionStatus(toolUseId, "expired");
          if (sessionId) {
            await deps.callbacks.onChoiceSettled({ sessionId, toolUseId, status: "expired" });
          }
          return {
            output: [{ type: "text", text: "choice_timeout" }],
            isError: true,
          };
        }

        const deadlineMs = await api.memo<number>(
          "memory_choice.deadline_ms",
          api.now() + CHOICE_TIMEOUT_MS,
          context,
        );
        const inputObj = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;
        if (sessionId) {
          await deps.repo.upsertPendingInteraction({
            tool_use_id: toolUseId,
            session_id: sessionId,
            conversation_id: convIdStr,
            task_id: taskIdStr,
            kind: "custom_tool",
            signal_key: "result",
            tool_name: "memory_request_choice",
            input: inputObj,
            deadline_ms: deadlineMs,
            status: "pending",
          });
          await deps.callbacks.onChoiceRequested({
            sessionId,
            conversationId: convIdStr,
            taskId: taskIdStr,
            toolUseId,
            toolName: "memory_request_choice",
            input: inputObj,
            deadlineMs,
          });
        }
        return {
          kind: "sleep",
          checkpoint: { tool_use_id: toolUseId },
          signals: [CustomToolResultSignal.key("result")],
          until: deadlineMs,
        };
      },
      async cancel(_args, api, context) {
        const cp = api.checkpoint as { tool_use_id?: string } | undefined;
        const toolUseId =
          cp?.tool_use_id ??
          (await api.memo<string>("memory_choice.use_id", context)) ??
          api.callId;
        await deps.repo.updatePendingInteractionStatus(toolUseId, "aborted").catch(() => {});
        const sessionId = await deps.callbacks.resolveSessionId(String(api.conversationId));
        if (sessionId) {
          await deps.callbacks.onChoiceSettled({ sessionId, toolUseId, status: "aborted" }).catch(() => {});
        }
      },
    }) as ToolRegistration,
  ];

  return defineExtension({
    name: extName,
    tools,
  });
}
