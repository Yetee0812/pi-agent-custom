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
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-health-"));
  const sqlite = await openSharedSqlite(path.join(dir, "test.sqlite"));
  const memory = new MemoryService(sqlite.db, { filesDir: path.join(dir, "files") });
  cleanups.push(async () => {
    await sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const op = await memory.createOperator("女儿");
  const stranger = await memory.createOperator("路人");
  const fam = await memory.createFamily("张家");
  await memory.grantFamilyAccess(op.id, fam.id);
  const member = await memory.createMember(fam.id, "父亲");
  const matter = await memory.createMatter(fam.id, member.id, "血脂和甲功");
  const scope = {
    operator_id: op.id,
    family_id: fam.id,
    member_id: member.id,
    matter_id: matter.id,
  };
  return { memory, op, stranger, fam, member, matter, scope };
}

describe("报告核对后的三格写入", () => {
  it("能确定的字段直接进入已知，读不准的只进待核实", async () => {
    const { memory, scope } = await setup();
    const file = await memory.care.saveOriginal({
      ...scope,
      filename: "lab.png",
      mime: "image/png",
      content_base64: Buffer.from("png").toString("base64"),
    });
    const observed = shanghaiDayStart("2026-11-02");
    const saved = await memory.care.saveCheckedReport({
      ...scope,
      matter_ids: [scope.matter_id],
      file_id: file.id,
      observed_at: observed,
      items: [
        { item_name: "LDL", value_text: "3.4", unit: "mmol/L", ref_range: "<3.1", certainty: "determined" },
        { item_name: "看不清的项目", value_text: "", certainty: "uncertain" },
      ],
    });

    expect(saved.active_record?.status).toBe("active");
    expect(saved.active_record?.source_type).toBe("报告");
    expect(saved.draft_record?.status).toBe("draft");
    const drafts = await memory.store.listRecords({ member_id: scope.member_id, status: "draft" });
    expect(drafts.map((row) => row.id)).not.toContain(saved.active_record?.id);
    expect(drafts.map((row) => row.id)).toContain(saved.draft_record?.id);

    const pin = await memory.care.getPin(scope);
    expect(pin.known.some((item) => item.text.includes("LDL") && item.file_id === file.id)).toBe(true);
    expect(pin.to_verify.some((item) => item.text.includes("看不清的项目"))).toBe(true);
    expect(pin.known.some((item) => item.text.includes("看不清的项目"))).toBe(false);
  });

  it("本人感受和家属转述只进草稿，问句不落库", async () => {
    const { memory, scope } = await setup();
    const feeling = await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "本人感受",
      body: "这几天容易累",
    });
    const relay = await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "家属转述",
      body: "父亲说医生提到过遗传",
    });
    const question = await memory.care.saveNote({
      ...scope,
      source_type: "本人感受",
      body: "和上次相比有哪些变化？",
    });
    expect(feeling.record?.status).toBe("draft");
    expect(relay.record?.status).toBe("draft");
    expect(question.discarded).toBe(true);
    expect(question.record).toBeNull();
    const pin = await memory.care.getPin(scope);
    expect(pin.known.some((item) => item.text.includes("容易累"))).toBe(false);
    expect(pin.to_verify.some((item) => item.text.includes("容易累"))).toBe(true);
  });

  it("医生答复记回原问题，冲突时旧结论作废", async () => {
    const { memory, scope } = await setup();
    const old = await memory.care.saveCheckedReport({
      ...scope,
      matter_ids: [scope.matter_id],
      observed_at: shanghaiDayStart("2026-10-01"),
      items: [{ item_name: "LDL", value_text: "4.1", unit: "mmol/L", certainty: "determined" }],
    });
    const question = await memory.care.addQuestion({ ...scope, text: "遗传因素具体指什么？" });
    const reply = await memory.care.confirmDoctor({
      ...scope,
      question_id: question.id,
      body: "医生说暂不考虑遗传，先看生活方式。",
      verify_status: "verified",
      supersedes_record_id: old.active_record!.id,
    });
    expect(reply.record.question_id).toBe(question.id);
    expect(reply.record.status).toBe("active");
    const superseded = await memory.store.getRecord(old.active_record!.id);
    expect(superseded?.status).toBe("superseded");
    const pin = await memory.care.getPin(scope);
    expect(pin.known.some((item) => item.text.includes("暂不考虑遗传"))).toBe(true);
    expect(pin.to_verify.some((item) => item.text.includes("遗传因素具体指什么"))).toBe(false);
  });

  it("越权写入返回 403", async () => {
    const { memory, scope, stranger } = await setup();
    await expect(
      memory.care.saveNote({
        ...scope,
        operator_id: stranger.id,
        source_type: "本人感受",
        body: "这几天容易累",
      }),
    ).rejects.toMatchObject({ status: 403, code: "NO_FAMILY_ACCESS" });
  });
});

describe("故事 1 到 6", () => {
  it("上传、随手记、对比、跟进、回填、交接", async () => {
    const { memory, scope } = await setup();
    const firstFile = await memory.care.saveOriginal({
      ...scope,
      filename: "october.png",
      mime: "image/png",
      content_base64: Buffer.from("one").toString("base64"),
    });
    await memory.care.saveCheckedReport({
      ...scope,
      matter_ids: [scope.matter_id],
      file_id: firstFile.id,
      observed_at: shanghaiDayStart("2026-10-01"),
      items: [{ item_name: "LDL", value_text: "4.1", unit: "mmol/L", ref_range: "<3.1", certainty: "determined" }],
    });
    const secondFile = await memory.care.saveOriginal({
      ...scope,
      filename: "november.png",
      mime: "image/png",
      content_base64: Buffer.from("two").toString("base64"),
    });
    await memory.care.saveCheckedReport({
      ...scope,
      matter_ids: [scope.matter_id],
      file_id: secondFile.id,
      observed_at: shanghaiDayStart("2026-11-02"),
      items: [
        { item_name: "LDL", value_text: "3.4", unit: "mmol/L", ref_range: "<3.1", certainty: "determined" },
        { item_name: "甲功", certainty: "uncertain" },
      ],
    });

    await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "本人感受",
      body: "这几天容易累",
    });

    const compared = await memory.care.compareLabs({ ...scope, item_name: "LDL" });
    expect(compared.items[0]?.rows.map((row) => row.value_text)).toEqual(["4.1", "3.4"]);
    expect(compared.items[0]?.gaps).toEqual([]);
    const missing = await memory.care.compareLabs({ ...scope, item_name: "甲功" });
    expect(missing.items).toEqual([]);

    await memory.care.updateMatter({
      ...scope,
      goal: "下次复诊问清医生提到的遗传因素",
      waiting: "下次复诊",
      revisit_at: shanghaiDayStart("2026-12-20"),
    });
    const question = await memory.care.addQuestion({ ...scope, text: "遗传因素具体指什么？" });
    const pinBefore = await memory.care.getPin(scope);
    expect(pinBefore.next.some((item) => item.text.includes("遗传因素"))).toBe(true);
    expect(pinBefore.to_verify.some((item) => item.text.includes("遗传因素具体指什么"))).toBe(true);

    await memory.care.confirmDoctor({
      ...scope,
      question_id: question.id,
      body: "医生说指的是父亲这边的家族史，还要再看一次血脂。",
      verify_status: "partial",
    });
    const pinAfter = await memory.care.getPin(scope);
    expect(pinAfter.known.some((item) => item.text.includes("家族史"))).toBe(true);
    expect(pinAfter.to_verify.some((item) => item.text.includes("仍待追问"))).toBe(true);

    const snap = await memory.care.createSnapshot(scope);
    expect(snap.file_ids.sort()).toEqual([firstFile.id, secondFile.id].sort());
    expect(snap.question).toContain("遗传");
    expect(snap.pin.known.some((item) => item.text.includes("家族史"))).toBe(true);

    const turn = await memory.care.agentTurn({
      ...scope,
      message: "和上次相比有哪些变化？",
    });
    expect(turn.discarded_question).toBe(true);
    expect(turn.drafted).toBeNull();
    expect(turn.reply).toContain("LDL");
    expect(turn.reply).toContain("没有写入记忆");
  });
});

describe("凌晨两点的整理", () => {
  it("只去重和出建议，不把草稿写成有效", async () => {
    const { memory, scope } = await setup();
    await memory.care.saveCheckedReport({
      ...scope,
      matter_ids: [scope.matter_id],
      observed_at: shanghaiDayStart("2026-10-01"),
      items: [{ item_name: "LDL", value_text: "4.1", unit: "mmol/L", certainty: "determined" }],
    });
    await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "家属转述",
      body: "父亲说 LDL 好像是 3.2",
    });
    const draftLab = await memory.care.saveCheckedReport({
      ...scope,
      matter_ids: [scope.matter_id],
      items: [{ item_name: "LDL", value_text: "3.2", unit: "mmol/L", certainty: "uncertain" }],
    });
    await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "本人感受",
      body: "这几天容易累",
    });
    await memory.care.saveNote({
      ...scope,
      matter_ids: [scope.matter_id],
      source_type: "本人感受",
      body: "这几天容易累",
    });

    const today = shanghaiDateKey(Date.now());
    const clock = shanghaiDayStart(addShanghaiDays(today, 1)) + 3 * 60 * 60 * 1000;
    await memory.care.updateMatter({
      ...scope,
      revisit_at: shanghaiDayStart(addShanghaiDays(today, 2)),
    });
    const activeBefore = await memory.store.listRecords({ member_id: scope.member_id, status: "active" });
    const result = await memory.care.runNightly(clock);

    const activeAfter = await memory.store.listRecords({ member_id: scope.member_id, status: "active" });
    expect(activeAfter.map((row) => row.id).sort()).toEqual(activeBefore.map((row) => row.id).sort());
    expect(result.deduped).toBe(1);
    expect(result.suggestions).toBeGreaterThanOrEqual(1);
    const drafts = await memory.store.listRecords({ member_id: scope.member_id, status: "draft" });
    expect(drafts.some((row) => row.body.includes("【冲突建议】") && row.body.includes("3.2"))).toBe(true);
    expect(drafts.some((row) => row.body.startsWith("【就诊清单草稿】"))).toBe(true);
    expect(drafts.some((row) => row.id === draftLab.draft_record?.id)).toBe(true);
    expect(draftLab.draft_record && activeAfter.some((row) => row.id === draftLab.draft_record?.id)).toBe(false);
  });

  it("两点前不跑，同一天只跑一次", async () => {
    const { memory } = await setup();
    const today = shanghaiDateKey(Date.now());
    const beforeTwo = shanghaiDayStart(today) + 60 * 60 * 1000;
    const afterTwo = shanghaiDayStart(today) + 3 * 60 * 60 * 1000;
    expect(await memory.care.runNightlyIfDue(beforeTwo)).toMatchObject({ skipped: true });
    const first = await memory.care.runNightlyIfDue(afterTwo);
    const second = await memory.care.runNightlyIfDue(afterTwo + 1000);
    expect(first.skipped).toBe(false);
    expect(second).toMatchObject({ skipped: true, date: today });
  });
});
