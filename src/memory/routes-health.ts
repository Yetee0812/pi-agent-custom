import { Hono } from "hono";
import { z } from "zod";
import fs from "node:fs";
import { DomainError } from "../runtime/service.js";
import type { MemoryService } from "./service.js";
import type { ReportExtractor } from "./report-extract.js";
import { shanghaiDayStart } from "./time.js";

const SourceNote = z.enum(["本人感受", "家属转述"]);
const LabItemSchema = z.object({
  item_name: z.string().min(1),
  value_text: z.string().optional(),
  unit: z.string().optional(),
  ref_range: z.string().optional(),
  observed_at: z.number().int().nullable().optional(),
  certainty: z.enum(["determined", "uncertain"]),
});

const ScopeSchema = z.object({
  operator_id: z.string().min(1),
  family_id: z.string().min(1),
  member_id: z.string().min(1),
});

function revisitAt(value: string | null | undefined): number | null | undefined {
  if (value === undefined) return undefined;
  if (value === null || value === "") return null;
  if (!/^\d{4}-\d{2}-\d{2}$/.test(value)) {
    throw new DomainError(400, "BAD_DATE", "复诊日期格式应为 YYYY-MM-DD");
  }
  return shanghaiDayStart(value);
}

/** 家庭健康一期：档案、三格、确认、召回、凌晨整理、报告识别提取。 */
export function createHealthRoutes(memory: MemoryService, extractor: ReportExtractor): Hono {
  const app = new Hono();
  const care = memory.care;

  app.get("/home", async (c) => {
    const operatorId = c.req.query("operator_id") ?? "";
    const familyId = c.req.query("family_id") ?? "";
    return c.json(await care.home({ operator_id: operatorId, family_id: familyId }));
  });

  app.get("/members", async (c) => {
    const operatorId = c.req.query("operator_id") ?? "";
    const familyId = c.req.query("family_id") ?? "";
    await memory.assertAccess({ operator_id: operatorId, family_id: familyId });
    return c.json({ items: await memory.store.listMembers(familyId) });
  });

  app.patch("/members/:id", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
      profile: z.string(),
    }).parse(await c.req.json());
    const row = await care.setProfile({ ...body, member_id: c.req.param("id") });
    return c.json(row);
  });

  app.get("/matters", async (c) => {
    const operatorId = c.req.query("operator_id") ?? "";
    const familyId = c.req.query("family_id") ?? "";
    const memberId = c.req.query("member_id") || undefined;
    await memory.assertAccess({ operator_id: operatorId, family_id: familyId, member_id: memberId });
    return c.json({ items: await memory.store.listMatters(familyId, memberId) });
  });

  app.patch("/matters/:id", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
      member_id: z.string().min(1),
      title: z.string().min(1).optional(),
      goal: z.string().optional(),
      waiting: z.string().optional(),
      next_step: z.string().optional(),
      revisit_on: z.string().nullable().optional(),
    }).parse(await c.req.json());
    const row = await care.updateMatter({
      ...body,
      matter_id: c.req.param("id"),
      revisit_at: revisitAt(body.revisit_on),
    });
    return c.json(row);
  });

  app.post("/matters/:id/questions", async (c) => {
    const body = ScopeSchema.extend({ text: z.string().min(1) }).parse(await c.req.json());
    const row = await care.addQuestion({ ...body, matter_id: c.req.param("id") });
    return c.json(row, 201);
  });

  /** 成员创建先过实体冲突检查（方案 §5.2）：同名/同别名返回候选，confirm_new 才真正新建。 */
  app.post("/members", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
      name: z.string().min(1),
      relation: z.string().optional(),
      aliases: z.array(z.string().min(1)).optional(),
      confirm_new: z.boolean().optional(),
    }).parse(await c.req.json());
    const result = await care.createMemberChecked(body);
    if (result.created) {
      return c.json({ created: true, member: result.member }, 201);
    }
    return c.json({ created: false, entity_check: result.entity_check });
  });

  app.post("/members/:id/aliases", async (c) => {
    const body = ScopeSchema.extend({ alias: z.string().min(1) }).parse(await c.req.json());
    const row = await care.addMemberAlias({ ...body, member_id: c.req.param("id") });
    return c.json(row, 201);
  });

  app.post("/members/merge", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
      from_member_id: z.string().min(1),
      to_member_id: z.string().min(1),
    }).parse(await c.req.json());
    const row = await care.mergeMembers(body);
    return c.json(row);
  });

  /** 文档记忆索引（LLM Wiki）：标题+摘要，供前端展示与排查。 */
  app.get("/wiki", async (c) => {
    const operatorId = c.req.query("operator_id") ?? "";
    const familyId = c.req.query("family_id") ?? "";
    const memberId = c.req.query("member_id") ?? "";
    if (!memberId) return c.json({ error: { code: "MEMBER_REQUIRED", message: "需要 member_id" } }, 400);
    return c.json({
      items: await care.wikiList({ operator_id: operatorId, family_id: familyId, member_id: memberId }),
    });
  });

  /** 疑似同一人合并建议：member_id 缺省返回全家庭 pending。 */
  app.get("/merge-suggestions", async (c) => {
    const operatorId = c.req.query("operator_id") ?? "";
    const familyId = c.req.query("family_id") ?? "";
    const memberId = c.req.query("member_id") || undefined;
    return c.json({
      items: await care.listMergeSuggestions({
        operator_id: operatorId,
        family_id: familyId,
        member_id: memberId,
      }),
    });
  });

  app.post("/merge-suggestions/:id/dismiss", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
    }).parse(await c.req.json());
    return c.json(
      await care.dismissMergeSuggestion({ ...body, suggestion_id: c.req.param("id") }),
    );
  });

  app.get("/matters/:id/pin", async (c) => {
    const pin = await care.getPin({
      operator_id: c.req.query("operator_id") ?? "",
      family_id: c.req.query("family_id") ?? "",
      member_id: c.req.query("member_id") ?? "",
      matter_id: c.req.param("id"),
    });
    return c.json(pin);
  });

  app.post("/matters/:id/snapshot", async (c) => {
    const body = ScopeSchema.parse(await c.req.json());
    const row = await care.createSnapshot({ ...body, matter_id: c.req.param("id") });
    return c.json(row, 201);
  });

  app.get("/matters/:id/snapshots", async (c) => {
    const operatorId = c.req.query("operator_id") ?? "";
    const familyId = c.req.query("family_id") ?? "";
    const memberId = c.req.query("member_id") ?? "";
    await memory.assertAccess({
      operator_id: operatorId,
      family_id: familyId,
      member_id: memberId,
      matter_id: c.req.param("id"),
    });
    return c.json({ items: await memory.store.listSnapshots(c.req.param("id")) });
  });

  app.post("/matters/:id/visit-draft", async (c) => {
    const body = ScopeSchema.parse(await c.req.json());
    const created = await care.draftVisitSheet({ ...body, matter_id: c.req.param("id") });
    return c.json({ created });
  });

  app.post("/files", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
      member_id: z.string().min(1),
      filename: z.string().min(1),
      mime: z.string().optional(),
      content_base64: z.string().min(1),
    }).parse(await c.req.json());
    const row = await care.saveOriginal(body);
    return c.json(row, 201);
  });

  app.get("/files/:id", async (c) => {
    const opened = await care.readOriginal({
      operator_id: c.req.query("operator_id") ?? "",
      family_id: c.req.query("family_id") ?? "",
      file_id: c.req.param("id"),
    });
    return new Response(new Uint8Array(opened.bytes), {
      status: 200,
      headers: {
        "Content-Type": opened.file.mime,
        "Content-Disposition": `inline; filename="${opened.file.filename.replace(/"/g, "")}"`,
      },
    });
  });

  app.post("/reports", async (c) => {
    const body = ScopeSchema.extend({
      matter_ids: z.array(z.string()).optional(),
      file_id: z.string().nullable().optional(),
      summary: z.string().optional(),
      observed_at: z.number().int().nullable().optional(),
      items: z.array(LabItemSchema),
    }).parse(await c.req.json());
    const row = await care.saveCheckedReport(body);
    return c.json(row, 201);
  });


  /** 报告识别提取：上传图片或粘贴原文 → 化验项预填，以报告原文为准，核对后才保存。 */
  app.post("/reports/extract", async (c) => {
    const body = ScopeSchema.extend({
      file_id: z.string().optional(),
      text: z.string().optional(),
    }).parse(await c.req.json());
    await memory.assertAccess(body);
    let imageBase64: string | undefined;
    let imageMime: string | undefined;
    if (body.file_id) {
      const file = await memory.store.getFile(body.file_id);
      if (!file || file.member_id !== body.member_id) {
        throw new DomainError(400, "FILE_MEMBER_MISMATCH", "文件不属于该成员，请重新上传");
      }
      if (!file.mime.startsWith("image/")) {
        throw new DomainError(400, "UNSUPPORTED_FILE_TYPE", "PDF 请截图成图片上传，或直接粘贴报告原文");
      }
      imageBase64 = fs.readFileSync(file.storage_path).toString("base64");
      imageMime = file.mime;
    }
    if (!imageBase64 && !(body.text && body.text.trim())) {
      throw new DomainError(400, "NOTHING_TO_EXTRACT", "请上传报告图片或粘贴报告原文");
    }
    return c.json(await extractor.extract({ text: body.text, imageBase64, imageMime }));
  });
  app.post("/notes", async (c) => {
    const body = ScopeSchema.extend({
      matter_ids: z.array(z.string()).optional(),
      source_type: SourceNote,
      body: z.string().min(1),
      valid_at: z.number().int().nullable().optional(),
    }).parse(await c.req.json());
    const row = await care.saveNote(body);
    return c.json(row, 201);
  });

  app.post("/doctor-replies", async (c) => {
    const body = ScopeSchema.extend({
      matter_id: z.string().min(1),
      question_id: z.string().min(1),
      body: z.string().min(1),
      verify_status: z.enum(["partial", "verified"]),
      supersedes_record_id: z.string().nullable().optional(),
    }).parse(await c.req.json());
    const row = await care.confirmDoctor(body);
    return c.json(row, 201);
  });

  app.post("/records/:id/confirm", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
      supersedes_record_id: z.string().nullable().optional(),
    }).parse(await c.req.json());
    const row = await care.confirmDraft({ ...body, record_id: c.req.param("id") });
    return c.json(row);
  });

  /** supersedes 链双向查询：矛盾不删、历史可查（方案 §5.1/§8）。 */
  app.get("/records/:id/history", async (c) => {
    const row = await care.getRecordHistory({
      operator_id: c.req.query("operator_id") ?? "",
      family_id: c.req.query("family_id") ?? "",
      record_id: c.req.param("id"),
    });
    return c.json(row);
  });

  app.post("/recall", async (c) => {
    const body = ScopeSchema.extend({
      matter_id: z.string().optional(),
      query: z.string().optional(),
      max_hops: z.number().optional(),
    }).parse(await c.req.json());
    return c.json(await care.recall(body));
  });

  app.post("/compare", async (c) => {
    const body = ScopeSchema.extend({
      matter_id: z.string().optional(),
      item_name: z.string().optional(),
    }).parse(await c.req.json());
    return c.json(await care.compareLabs(body));
  });

  app.get("/archive", async (c) => {
    const source = c.req.query("source_type");
    const row = await care.listArchive({
      operator_id: c.req.query("operator_id") ?? "",
      family_id: c.req.query("family_id") ?? "",
      member_id: c.req.query("member_id") ?? "",
      source_type: source === "报告" || source === "本人感受" || source === "家属转述" || source === "医生确认"
        ? source
        : undefined,
    });
    return c.json({ items: row });
  });

  /** 成员档案（方案 §9 get_profile）：含 L3 第一层关键槽。 */
  app.get("/members/:id/profile", async (c) => {
    const row = await care.getMemberProfileChecked({
      operator_id: c.req.query("operator_id") ?? "",
      family_id: c.req.query("family_id") ?? "",
      member_id: c.req.param("id"),
    });
    return c.json(row);
  });

  /** L3 第一层关键槽手填（方案 §1-12）：手填视同确认，直接生效。 */
  app.patch("/members/:id/slots", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
      allergies: z.string().optional(),
      chronic: z.string().optional(),
      taboo: z.string().optional(),
      medications: z.string().optional(),
    }).parse(await c.req.json());
    const row = await care.setMemberSlots({ ...body, member_id: c.req.param("id") });
    return c.json(row);
  });

  /** 档案时间线（方案 §8）：就医/反馈/报告节点，经 source 溯源到原件。 */
  app.get("/members/:id/timeline", async (c) => {
    const row = await care.memberTimeline({
      operator_id: c.req.query("operator_id") ?? "",
      family_id: c.req.query("family_id") ?? "",
      member_id: c.req.param("id"),
    });
    return c.json(row);
  });

  /** 单条软作废（方案 §9 revoke）：无替代新条，历史可查。 */
  app.post("/records/:id/revoke", async (c) => {
    const body = z.object({
      operator_id: z.string().min(1),
      family_id: z.string().min(1),
    }).parse(await c.req.json());
    const row = await care.revokeRecord({ ...body, record_id: c.req.param("id") });
    return c.json(row);
  });

  /** 必传块调试接口（方案 §9 get_injection_bundle）。 */
  app.get("/injection-bundle", async (c) => {
    const row = await care.injectionBundle({
      operator_id: c.req.query("operator_id") ?? "",
      family_id: c.req.query("family_id") ?? "",
      member_id: c.req.query("member_id") ?? "",
      matter_id: c.req.query("matter_id") || null,
    });
    return c.json(row);
  });

  app.post("/agent/turn", async (c) => {
    const body = ScopeSchema.extend({
      matter_id: z.string().min(1),
      message: z.string(),
      source_type: SourceNote.optional(),
    }).parse(await c.req.json());
    return c.json(await care.agentTurn(body));
  });

  return app;
}
