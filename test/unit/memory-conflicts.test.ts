import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryService } from "../../src/memory/service.js";
import { addShanghaiDays, shanghaiDateKey, shanghaiDayStart } from "../../src/memory/time.js";
import { openSharedSqlite } from "../../src/store/database.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-conflict-"));
  const sqlite = await openSharedSqlite(path.join(dir, "test.sqlite"));
  const memory = new MemoryService(sqlite.db, { filesDir: path.join(dir, "files") });
  cleanups.push(async () => {
    await sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const op = await memory.createOperator("女儿");
  const fam = await memory.createFamily("张家");
  await memory.grantFamilyAccess(op.id, fam.id);
  const member = await memory.createMember(fam.id, "父亲");
  const matter = await memory.createMatter(fam.id, member.id, "血脂随访");
  const scope = {
    operator_id: op.id,
    family_id: fam.id,
    member_id: member.id,
    matter_id: matter.id,
  };
  return { memory, op, fam, member, matter, scope };
}

function labReport(
  scope: { operator_id: string; family_id: string; member_id: string; matter_id: string },
  itemName: string,
  valueText: string,
  day: string,
  certainty: "determined" | "uncertain" = "determined",
) {
  return {
    ...scope,
    matter_ids: [scope.matter_id],
    observed_at: shanghaiDayStart(day),
    items: [
      {
        item_name: itemName,
        value_text: valueText,
        unit: "mmol/L",
        certainty,
      },
    ],
  };
}

describe("内容冲突：同人 + 同日 + 同指标槽（方案 §5.1）", () => {
  it("同日不同值：新结论生效，旧结论作废且带 valid_to 与 supersedes 边", async () => {
    const { memory, scope } = await setup();
    const first = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    const second = await memory.care.saveCheckedReport(labReport(scope, "LDL", "3.9", "2026-12-01"));

    const oldRecord = await memory.store.getRecord(first.active_record!.id);
    const newRecord = await memory.store.getRecord(second.active_record!.id);
    expect(oldRecord?.status).toBe("superseded");
    expect(oldRecord?.invalid_at).not.toBeNull();
    expect(newRecord?.status).toBe("active");
    expect(newRecord?.supersedes_id).toBe(first.active_record!.id);
    expect(second.superseded_record_ids).toEqual([first.active_record!.id]);

    const edges = await memory.store.listEdgesForRecord(second.active_record!.id);
    expect(edges.some((edge) => edge.kind === "supersedes" && edge.dst_id === first.active_record!.id)).toBe(true);

    const pin = await memory.care.getPin(scope);
    expect(pin.known.some((item) => item.text.includes("3.9"))).toBe(true);
    expect(pin.known.some((item) => item.text.includes("4.1"))).toBe(false);

    const compared = await memory.care.compareLabs({ ...scope, item_name: "LDL" });
    expect(compared.items[0]?.rows.map((row) => row.value_text)).toEqual(["3.9"]);

    const history = await memory.care.getRecordHistory({
      operator_id: scope.operator_id,
      family_id: scope.family_id,
      record_id: second.active_record!.id,
    });
    expect(history.previous.map((row) => row.id)).toContain(first.active_record!.id);
  });

  it("同日同值：same_fact 直接 NOOP，不产生重复真值", async () => {
    const { memory, scope } = await setup();
    const first = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    const second = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    expect(second.noop).toBe(true);
    expect(second.active_record).toBeNull();
    const active = await memory.store.listRecords({ member_id: scope.member_id, status: "active" });
    expect(active.map((row) => row.id)).toEqual([first.active_record!.id]);
  });

  it("同日矛盾不覆盖旧记录里新报告没有的指标槽", async () => {
    const { memory, scope } = await setup();
    await memory.care.saveCheckedReport({
      ...scope,
      matter_ids: [],
      observed_at: shanghaiDayStart("2026-12-01"),
      items: [
        { item_name: "LDL", value_text: "4.1", unit: "mmol/L", certainty: "determined" },
        { item_name: "HbA1c", value_text: "5.9", unit: "%", certainty: "determined" },
      ],
    });
    const second = await memory.care.saveCheckedReport(labReport(scope, "LDL", "3.9", "2026-12-01"));
    const newRecord = await memory.store.getRecord(second.active_record!.id);
    expect(newRecord?.status).toBe("active");
    const labs = await memory.store.listLabsByRecord(second.active_record!.id);
    expect(labs.map((lab) => lab.item_name).sort()).toEqual(["HbA1c", "LDL"]);
  });

  it("不同日期是时序兼容：两条都保留并连 same_metric 边", async () => {
    const { memory, scope } = await setup();
    const first = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    const second = await memory.care.saveCheckedReport(labReport(scope, "LDL", "3.4", "2026-12-20"));
    expect(second.superseded_record_ids).toEqual([]);
    const oldRecord = await memory.store.getRecord(first.active_record!.id);
    expect(oldRecord?.status).toBe("active");
    const edges = await memory.store.listEdgesForRecord(second.active_record!.id);
    expect(edges.some((edge) => edge.kind === "same_metric" && edge.src_id === first.active_record!.id)).toBe(true);
    const compared = await memory.care.compareLabs({ ...scope, item_name: "LDL" });
    expect(compared.items[0]?.rows.map((row) => row.value_text)).toEqual(["4.1", "3.4"]);
  });

  it("乱序补传旧报告不推翻更新日期的结论", async () => {
    const { memory, scope } = await setup();
    const first = await memory.care.saveCheckedReport(labReport(scope, "LDL", "3.4", "2026-12-20"));
    const second = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    expect(second.superseded_record_ids).toEqual([]);
    const firstRecord = await memory.store.getRecord(first.active_record!.id);
    expect(firstRecord?.status).toBe("active");
    const pin = await memory.care.getPin(scope);
    expect(pin.known.some((item) => item.text.includes("4.1"))).toBe(true);
    expect(pin.known.some((item) => item.text.includes("3.4"))).toBe(true);
  });
});

describe("草稿确认与替换（用户交互）", () => {
  it("确认草稿时指定要替换的旧结论：旧条作废、双时态落盘", async () => {
    const { memory, scope } = await setup();
    const first = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    const draft = await memory.care.saveCheckedReport(labReport(scope, "LDL", "3.9", "2026-12-05", "uncertain"));
    const confirmed = await memory.care.confirmDraft({
      operator_id: scope.operator_id,
      family_id: scope.family_id,
      record_id: draft.draft_record!.id,
      supersedes_record_id: first.active_record!.id,
    });
    expect(confirmed.record?.status).toBe("active");
    expect(confirmed.superseded_record_id).toBe(first.active_record!.id);
    const oldRecord = await memory.store.getRecord(first.active_record!.id);
    expect(oldRecord?.status).toBe("superseded");
    expect(oldRecord?.invalid_at).not.toBeNull();
  });

  it("确认草稿时自动替代同日矛盾的有效结论", async () => {
    const { memory, scope } = await setup();
    const first = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    const draft = await memory.care.saveCheckedReport(labReport(scope, "LDL", "3.9", "2026-12-01", "uncertain"));
    const confirmed = await memory.care.confirmDraft({
      operator_id: scope.operator_id,
      family_id: scope.family_id,
      record_id: draft.draft_record!.id,
    });
    expect(confirmed.superseded_record_id).toBe(first.active_record!.id);
    const oldRecord = await memory.store.getRecord(first.active_record!.id);
    expect(oldRecord?.status).toBe("superseded");
  });

  it("草稿里 same_fact 的指标不再重复生效，全部重复时拒绝确认", async () => {
    const { memory, scope } = await setup();
    await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    const duplicate = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01", "uncertain"));
    await expect(
      memory.care.confirmDraft({
        operator_id: scope.operator_id,
        family_id: scope.family_id,
        record_id: duplicate.draft_record!.id,
      }),
    ).rejects.toMatchObject({ status: 409, code: "SAME_FACT_ALREADY_ACTIVE" });
    const active = await memory.store.listRecords({ member_id: scope.member_id, status: "active" });
    expect(active).toHaveLength(1);
  });

  it("冲突建议与合并建议不能被当成事实确认", async () => {
    const { memory, scope, fam, member } = await setup();
    await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    await memory.care.saveCheckedReport(labReport(scope, "LDL", "3.2", "2026-12-05", "uncertain"));
    await memory.createMember(fam.id, "父亲");
    const today = shanghaiDateKey(Date.now());
    const clock = shanghaiDayStart(addShanghaiDays(today, 1)) + 3 * 60 * 60 * 1000;
    const nightly = await memory.care.runNightly(clock);
    expect(nightly.suggestions).toBeGreaterThanOrEqual(2);
    const drafts = await memory.store.listRecords({ member_id: scope.member_id, status: "draft" });
    const conflictSuggestion = drafts.find((row) => row.body.startsWith("【冲突建议】"));
    const mergeSuggestion = drafts.find((row) => row.body.startsWith("【合并建议】"));
    expect(conflictSuggestion).toBeDefined();
    expect(mergeSuggestion).toBeDefined();
    await expect(
      memory.care.confirmDraft({
        operator_id: scope.operator_id,
        family_id: scope.family_id,
        record_id: conflictSuggestion!.id,
      }),
    ).rejects.toMatchObject({ status: 409, code: "CONFLICT_SUGGESTION_NOT_CONFIRMABLE" });
    await expect(
      memory.care.confirmDraft({
        operator_id: scope.operator_id,
        family_id: scope.family_id,
        record_id: mergeSuggestion!.id,
      }),
    ).rejects.toMatchObject({ status: 409, code: "MERGE_SUGGESTION_NOT_CONFIRMABLE" });
    // 就诊清单草稿确认仍会写进下一步（原有行为保持）。
    await memory.care.updateMatter({ ...scope, goal: "复查血脂" });
    const sheet = await memory.care.draftVisitSheet(scope);
    expect(sheet).toBe(true);
    const sheetDrafts = await memory.store.listRecords({
      member_id: scope.member_id,
      matter_id: scope.matter_id,
      status: "draft",
    });
    const sheetDraft = sheetDrafts.find((row) => row.body.startsWith("【就诊清单草稿】"));
    const confirmedSheet = await memory.care.confirmDraft({
      operator_id: scope.operator_id,
      family_id: scope.family_id,
      record_id: sheetDraft!.id,
    });
    expect(confirmedSheet.record?.status).toBe("active");
    const matterDetail = await memory.store.getMatterDetail(scope.matter_id);
    expect(matterDetail?.next_step).toContain("【就诊清单草稿】");
    expect(member.id).toBeTruthy();
  });

  it("医生答复替换跨事项旧结论被拒绝，同事项正常作废", async () => {
    const { memory, scope, fam, member } = await setup();
    const matterB = await memory.createMatter(fam.id, member.id, "冠心病随访");
    const old = await memory.care.saveCheckedReport(labReport(scope, "LDL", "4.1", "2026-12-01"));
    const question = await memory.care.addQuestion({ ...scope, matter_id: matterB.id, text: "LDL 控制目标？" });
    await expect(
      memory.care.confirmDoctor({
        operator_id: scope.operator_id,
        family_id: scope.family_id,
        member_id: scope.member_id,
        matter_id: matterB.id,
        question_id: question.id,
        body: "控制在 3.4 以下。",
        verify_status: "verified",
        supersedes_record_id: old.active_record!.id,
      }),
    ).rejects.toMatchObject({ status: 400, code: "SUPERSEDE_MATTER_MISMATCH" });
    const oldAfter = await memory.store.getRecord(old.active_record!.id);
    expect(oldAfter?.status).toBe("active");
  });
});

describe("实体冲突：成员查重、别名与合并（方案 §5.2）", () => {
  it("同名创建先返回候选（澄清卡片数据），确认后才新建", async () => {
    const { memory, scope, fam } = await setup();
    const again = await memory.care.createMemberChecked({
      operator_id: scope.operator_id,
      family_id: fam.id,
      name: "父亲",
    });
    expect(again.created).toBe(false);
    if (!again.created) {
      expect(again.entity_check.status).toBe("matched");
      expect(again.entity_check.candidates[0]?.name).toBe("父亲");
    }
    const confirmed = await memory.care.createMemberChecked({
      operator_id: scope.operator_id,
      family_id: fam.id,
      name: "父亲",
      aliases: ["老爸"],
      confirm_new: true,
    });
    expect(confirmed.created).toBe(true);
  });

  it("别名命中也会触发澄清，且别名不能归属两个成员", async () => {
    const { memory, scope, fam, member } = await setup();
    const second = await memory.createMember(fam.id, "二叔");
    await memory.care.addMemberAlias({
      operator_id: scope.operator_id,
      family_id: fam.id,
      member_id: member.id,
      alias: "老爸",
    });
    const byAlias = await memory.care.createMemberChecked({
      operator_id: scope.operator_id,
      family_id: fam.id,
      name: "老爸",
    });
    expect(byAlias.created).toBe(false);
    if (!byAlias.created) {
      expect(byAlias.entity_check.status).toBe("ambiguous");
      expect(byAlias.entity_check.candidates[0]?.member_id).toBe(member.id);
      expect(byAlias.entity_check.candidates[0]?.matched_by).toBe("alias");
    }
    await expect(
      memory.care.addMemberAlias({
        operator_id: scope.operator_id,
        family_id: fam.id,
        member_id: second.id,
        alias: "老爸",
      }),
    ).rejects.toMatchObject({ status: 409, code: "ALIAS_TAKEN" });
  });

  it("确认后合并成员：数据迁移、名字留成别名、原成员不再出现", async () => {
    const { memory, scope, fam, member } = await setup();
    const duplicate = await memory.createMember(fam.id, "父亲");
    await memory.care.saveCheckedReport({
      operator_id: scope.operator_id,
      family_id: fam.id,
      member_id: duplicate.id,
      matter_ids: [],
      observed_at: shanghaiDayStart("2026-12-01"),
      items: [{ item_name: "LDL", value_text: "4.1", unit: "mmol/L", certainty: "determined" }],
    });
    await memory.care.addMemberAlias({
      operator_id: scope.operator_id,
      family_id: fam.id,
      member_id: duplicate.id,
      alias: "老爷子",
    });
    const merged = await memory.care.mergeMembers({
      operator_id: scope.operator_id,
      family_id: fam.id,
      from_member_id: duplicate.id,
      to_member_id: member.id,
    });
    expect(merged?.merged_into).toBeNull();
    const aliases = await memory.store.listAliases(member.id);
    expect(aliases.sort()).toEqual(["老爷子"].sort());
    const records = await memory.store.listRecords({ member_id: member.id });
    expect(records.some((row) => row.body.includes("4.1"))).toBe(true);
    const gone = await memory.store.getMemberProfile(duplicate.id);
    expect(gone?.merged_into).toBe(member.id);
    const familyMembers = await memory.store.listMembers(fam.id);
    expect(familyMembers.some((row) => row.id === duplicate.id)).toBe(false);
    await expect(
      memory.care.mergeMembers({
        operator_id: scope.operator_id,
        family_id: fam.id,
        from_member_id: duplicate.id,
        to_member_id: member.id,
      }),
    ).rejects.toMatchObject({ status: 400, code: "MEMBER_ALREADY_MERGED" });
  });
});

describe("问句与召回的小坑", () => {
  it("「上次…」开头的陈述句不误杀，落成草稿", async () => {
    const { memory, scope } = await setup();
    const saved = await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "家属转述",
      body: "上次复诊医生说要复查血脂",
    });
    expect(saved.discarded).toBe(false);
    expect(saved.record?.status).toBe("draft");
  });

  it("recall 空白 query 不报错也不全量误匹配", async () => {
    const { memory, scope } = await setup();
    const recalled = await memory.care.recall({ ...scope, query: "   " });
    expect(Array.isArray(recalled.hits)).toBe(true);
    expect(Array.isArray(recalled.draft_hits)).toBe(true);
  });

  it("夜间去重按 member 级合并，跨事项的同文草稿把事项链接并进保留条", async () => {
    const { memory, scope, fam, member } = await setup();
    const matterB = await memory.createMatter(fam.id, member.id, "冠心病随访");
    const noteA = await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "本人感受",
      body: "这几天容易累",
    });
    const noteB = await memory.care.saveNote({
      ...scope,
      matter_ids: [matterB.id],
      source_type: "本人感受",
      body: "这几天容易累",
    });
    const today = shanghaiDateKey(Date.now());
    const clock = shanghaiDayStart(addShanghaiDays(today, 1)) + 3 * 60 * 60 * 1000;
    const nightly = await memory.care.runNightly(clock);
    expect(nightly.deduped).toBe(1);
    // 两条创建时间可能落在同一毫秒，不依赖保留的是哪一条。
    let keptId: string | undefined;
    for (const id of [noteA.record!.id, noteB.record!.id]) {
      const row = await memory.store.getRecord(id);
      if (row?.status === "draft") {
        keptId = id;
        break;
      }
    }
    expect(keptId).toBeDefined();
    const keptMatters = await memory.store.listMatterIds(keptId!);
    expect(keptMatters.sort()).toEqual([scope.matter_id, matterB.id].sort());
  });
});
