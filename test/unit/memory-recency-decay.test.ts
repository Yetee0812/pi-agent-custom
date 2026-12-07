 import fs from "node:fs";
 import os from "node:os";
 import path from "node:path";
 import { afterEach, describe, expect, it, vi } from "vitest";
 import type { MilvusVectorStore } from "../../src/memory/vector-store.js";
 import { MemoryService } from "../../src/memory/service.js";
 import { openSharedSqlite } from "../../src/store/database.js";

 // 嵌入模型用假实现：衰减测试只走关键词通道，向量库 stub 恒空。
 vi.mock("../../src/memory/embedding.js", () => ({
   getEmbedder: async () => ({
     model: "fake-bge",
     dim: 8,
     embed: async (texts: string[]) => texts.map(() => new Float32Array(8)),
   }),
 }));

 const DAY = 86_400_000;
 const cleanups: Array<() => Promise<void>> = [];

 afterEach(async () => {
   while (cleanups.length > 0) {
     await cleanups.pop()!().catch(() => {});
   }
 });

 async function setup() {
   const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-decay-"));
   const sqlite = await openSharedSqlite(path.join(dir, "test.sqlite"));
   const memory = new MemoryService(sqlite.db, { filesDir: path.join(dir, "files") });
   cleanups.push(async () => {
     await sqlite.close();
     await fs.promises.rm(dir, { recursive: true, force: true });
   });
   const op = await memory.createOperator("女儿");
   const fam = await memory.createFamily("张家");
   await memory.grantFamilyAccess(op.id, fam.id);
   const member = await memory.createMember(fam.id, "父亲");
   const matter = await memory.createMatter(fam.id, member.id, "血压随访");
   return { memory, sqlite, op, fam, member, matter };
 }

 /** 插入唯一命中记录：目标记录是关键词通道第 1 名，score 恰等于 recencyFactor。 */
 async function insertDecayRecord(
   memory: MemoryService,
   famId: string,
   memberId: string,
   matterId: string,
   body: string,
   validAt?: number | null,
 ) {
   return memory.store.insertRecord({
     family_id: famId,
     member_id: memberId,
     source_type: "家属转述",
     status: "active",
     kind: "entry",
     body,
     valid_at: validAt ?? null,
     matter_ids: [matterId],
   });
 }

 function emptyVectors(): MilvusVectorStore {
   return { search: async () => [] } as unknown as MilvusVectorStore;
 }

 async function topScore(
   memory: MemoryService,
   opId: string,
   famId: string,
   memberId: string,
   matterId: string,
   query: string,
 ): Promise<number> {
   (memory.care as unknown as { ctx: { vectors?: MilvusVectorStore } }).ctx.vectors = emptyVectors();
   const result = await memory.care.recall({
     operator_id: opId,
     family_id: famId,
     member_id: memberId,
     matter_id: matterId,
     query,
   });
   expect(result.hits.length).toBeGreaterThan(0);
   return result.hits[0]!.score;
 }

 function isoDate(ms: number): string {
   return new Date(ms).toISOString().slice(0, 10);
 }

 describe("recall 时间衰减：锚点不衰减、事件类指数半衰期、期限类线性", () => {
   it("新鲜事件不衰减：score = 1", async () => {
     const { memory, op, fam, member, matter } = await setup();
     await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "父亲在家自测血压 135/85", Date.now());
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "自测血压")).toBeCloseTo(1, 5);
   });

   it("30 天前的测量：指数半衰期衰减到一半（0.5）", async () => {
     const { memory, op, fam, member, matter } = await setup();
     await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "父亲在家自测血压 150/95", Date.now() - 30 * DAY);
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "自测血压")).toBeCloseTo(0.5, 5);
   });

   it("60 天前的测量：衰减贴地下限 0.3，不会消失", async () => {
     const { memory, op, fam, member, matter } = await setup();
     await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "父亲在家自测血压 148/92", Date.now() - 60 * DAY);
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "自测血压")).toBeCloseTo(0.3, 5);
   });

   it("锚点事实（确诊/长期用药）四百天也不衰减", async () => {
     const { memory, op, fam, member, matter } = await setup();
     await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "父亲确诊高血压，长期用药氨氯地平", Date.now() - 400 * DAY);
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "氨氯地平")).toBeCloseTo(1, 5);
   });

   it("医生确认的记录不衰减", async () => {
     const { memory, sqlite, op, fam, member, matter } = await setup();
     const record = await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "父亲服用氨氯地平每天 10mg", Date.now() - 400 * DAY);
     await sqlite.db.run("UPDATE mem_records SET source_type = ? WHERE id = ?",
       "医生确认", record.id);
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "氨氯地平")).toBeCloseTo(1, 5);
   });

   it("无 valid_at 的记录退回 created_at 算年龄", async () => {
     const { memory, sqlite, op, fam, member, matter } = await setup();
     const record = await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "父亲头晕当天在家自测血压 162/98");
     expect(record.valid_at).toBeNull();
     await sqlite.db.run("UPDATE mem_records SET created_at = ? WHERE id = ?",
       Date.now() - 60 * DAY, record.id);
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "自测血压")).toBeCloseTo(0.3, 5);
   });

   it("未来日期的事件不衰减", async () => {
     const { memory, op, fam, member, matter } = await setup();
     await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "父亲计划下周自测血压", Date.now() + 7 * DAY);
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "自测血压")).toBeCloseTo(1, 5);
   });

   it("期限类过期仍走线性衰减、下限 0.2（与事件类 0.3 区分）", async () => {
     const { memory, op, fam, member, matter } = await setup();
     const overdue = isoDate(Date.now() - 60 * DAY);
     await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "医生要求 " + overdue + " 前复查血脂");
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "复查血脂")).toBeCloseTo(0.2, 5);
   });

   it("期限类未过期不衰减", async () => {
     const { memory, op, fam, member, matter } = await setup();
     const upcoming = isoDate(Date.now() + 10 * DAY);
     await insertDecayRecord(memory, fam.id, member.id, matter.id,
       "医生要求 " + upcoming + " 前复查血脂");
     expect(await topScore(memory, op.id, fam.id, member.id, matter.id, "复查血脂")).toBeCloseTo(1, 5);
   });
 });
