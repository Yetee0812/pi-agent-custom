import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { MemoryRecord } from "../../src/memory/types.js";
import type { MilvusVectorStore } from "../../src/memory/vector-store.js";
import { MemoryService } from "../../src/memory/service.js";
import { openSharedSqlite } from "../../src/store/database.js";

// 嵌入模型用假实现：向量内容无所谓（向量库 stub 只按固定顺序返回 ref_id）。
vi.mock("../../src/memory/embedding.js", () => ({
  getEmbedder: async () => ({
    model: "fake-bge",
    dim: 8,
    embed: async (texts: string[]) => texts.map(() => new Float32Array(8)),
  }),
}));

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function setup() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-vec-recall-"));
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
  return { memory, op, fam, member, matter };
}

function insertActive(
  memory: MemoryService,
  famId: string,
  memberId: string,
  matterId: string,
  body: string,
): Promise<MemoryRecord> {
  return memory.store.insertRecord({
    family_id: famId,
    member_id: memberId,
    source_type: "家属转述",
    status: "active",
    kind: "entry",
    body,
    matter_ids: [matterId],
  });
}

/** 向量库 stub：true 通道按传入顺序返回 ref_id，draft 恒空。 */
function stubVectors(order: string[]): MilvusVectorStore {
  return {
    search: async ({ channel }: { channel: string }) =>
      channel === "true" ? order.map((ref_id) => ({ ref_id, score: 0.9 })) : [],
  } as unknown as MilvusVectorStore;
}

describe("recall：RRF 融合、图扩边与降级", () => {
  it("双路命中：关键词+向量都命中的记录得分最高，仅向量命中的也进 hits", async () => {
    const { memory, op, fam, member, matter } = await setup();
    const both = await insertActive(memory, fam.id, member.id, matter.id, "父亲开始服用氨氯地平，每天 5mg");
    const vecOnly = await insertActive(memory, fam.id, member.id, matter.id, "父亲对海鲜过敏");
    (memory.care as unknown as { ctx: { vectors?: MilvusVectorStore } }).ctx.vectors = stubVectors([
      vecOnly.id,
      both.id,
    ]);

    const result = await memory.care.recall({
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
      query: "氨氯地平",
    });
    const ids = result.hits.map((hit) => hit.id);
    expect(ids).toContain(both.id);
    expect(ids).toContain(vecOnly.id);
    expect(ids.indexOf(both.id)).toBeLessThan(ids.indexOf(vecOnly.id));
    expect(result.hits[0]!.score).toBeCloseTo(1, 2);
  });

  it("未配置向量库时降级：纯关键词通道照常工作且最高分为 1", async () => {
    const { memory, op, fam, member, matter } = await setup();
    await insertActive(memory, fam.id, member.id, matter.id, "父亲开始服用氨氯地平，每天 5mg");

    const result = await memory.care.recall({
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
      query: "氨氯地平",
    });
    expect(result.hits.length).toBeGreaterThan(0);
    expect(result.hits[0]!.score).toBe(1);
  });

  it("图扩边：直接命中的记录把 related 邻居带出来，且分数低于直接命中", async () => {
    const { memory, op, fam, member, matter } = await setup();
    const hit = await insertActive(memory, fam.id, member.id, matter.id, "父亲总胆固醇 6.5 mmol/L");
    const neighbor = await insertActive(memory, fam.id, member.id, matter.id, "父亲遵医嘱服用他汀类药物");
    await memory.store.insertEdge(hit.id, neighbor.id, "related");
    (memory.care as unknown as { ctx: { vectors?: MilvusVectorStore } }).ctx.vectors = stubVectors([]);

    const result = await memory.care.recall({
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
      query: "总胆固醇",
    });
    const ids = result.hits.map((x) => x.id);
    expect(ids).toContain(hit.id);
    expect(ids).toContain(neighbor.id);
    expect(ids.indexOf(neighbor.id)).toBeGreaterThan(ids.indexOf(hit.id));
  });

  it("成员隔离：向量检索调用带 member_id 与通道语义（回归保护）", async () => {
    const { memory, op, fam, member, matter } = await setup();
    await insertActive(memory, fam.id, member.id, matter.id, "父亲开始服用氨氯地平，每天 5mg");
    const seen: Array<{ member_id: string; channel: string }> = [];
    (memory.care as unknown as { ctx: { vectors?: MilvusVectorStore } }).ctx.vectors = {
      search: async (input: { member_id: string; channel: string }) => {
        seen.push({ member_id: input.member_id, channel: input.channel });
        return [];
      },
    } as unknown as MilvusVectorStore;

    await memory.care.recall({
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
      query: "氨氯地平",
    });
    expect(seen).toContainEqual({ member_id: member.id, channel: "true" });
    expect(seen).toContainEqual({ member_id: member.id, channel: "draft" });
  });
});
