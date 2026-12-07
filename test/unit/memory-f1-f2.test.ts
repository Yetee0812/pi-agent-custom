import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { checkMemoryAccess } from "../../src/memory/access.js";
import { MEMORY_REQUIRED_TABLES } from "../../src/memory/ddl.js";
import { MemoryService } from "../../src/memory/service.js";
import { openSharedSqlite } from "../../src/store/database.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function setupMemory() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-f1f2-"));
  const dbPath = path.join(dir, "test.sqlite");
  const sqlite = await openSharedSqlite(dbPath);
  const memory = new MemoryService(sqlite.db);
  cleanups.push(async () => {
    await sqlite.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { memory, sqlite };
}

describe("F1 记忆服务骨架", () => {
  it("启动后健康检查通过，且所需表全部存在", async () => {
    const { memory, sqlite } = await setupMemory();
    const health = await memory.health();
    expect(health.status).toBe("ok");
    expect(health.tables_ok).toBe(true);
    expect(health.missing_tables).toEqual([]);

    for (const table of MEMORY_REQUIRED_TABLES) {
      const row = await sqlite.db.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type='table' AND name=?`,
        table,
      );
      expect(row?.name).toBe(table);
    }
  });

  it("可创建操作者、家庭、授权、家人、事项", async () => {
    const { memory } = await setupMemory();
    const op = await memory.createOperator("女儿");
    const fam = await memory.createFamily("张家");
    await memory.grantFamilyAccess(op.id, fam.id);
    const member = await memory.createMember(fam.id, "父亲");
    const matter = await memory.createMatter(fam.id, member.id, "跟进遗传问题");

    expect(op.display_name).toBe("女儿");
    expect(fam.name).toBe("张家");
    expect(member.family_id).toBe(fam.id);
    expect(matter.member_id).toBe(member.id);
    expect(matter.title).toBe("跟进遗传问题");
  });

  it("家人不属于家庭时创建事项失败", async () => {
    const { memory } = await setupMemory();
    const famA = await memory.createFamily("A");
    const famB = await memory.createFamily("B");
    const memberB = await memory.createMember(famB.id, "外人");
    await expect(memory.createMatter(famA.id, memberB.id, "错挂事项")).rejects.toMatchObject({
      code: "MEMBER_FAMILY_MISMATCH",
      status: 400,
    });
  });
});

describe("F2 权限与范围校验", () => {
  async function seedHappyPath() {
    const ctx = await setupMemory();
    const op = await ctx.memory.createOperator("女儿");
    const stranger = await ctx.memory.createOperator("路人");
    const fam = await ctx.memory.createFamily("张家");
    await ctx.memory.grantFamilyAccess(op.id, fam.id);
    const member = await ctx.memory.createMember(fam.id, "父亲");
    const otherMember = await ctx.memory.createMember(fam.id, "母亲");
    const matter = await ctx.memory.createMatter(fam.id, member.id, "遗传跟进");
    return { ...ctx, op, stranger, fam, member, otherMember, matter };
  }

  it("有家庭权限：仅 family 通过", async () => {
    const { memory, op, fam } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: fam.id,
    });
    expect(r).toEqual({ allowed: true });
  });

  it("有家庭权限：family + member 通过", async () => {
    const { memory, op, fam, member } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
    });
    expect(r).toEqual({ allowed: true });
  });

  it("有家庭权限：family + member + matter 通过", async () => {
    const { memory, op, fam, member, matter } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
    });
    expect(r).toEqual({ allowed: true });
  });

  it("无家庭授权：拒绝 NO_FAMILY_ACCESS", async () => {
    const { memory, stranger, fam } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: stranger.id,
      family_id: fam.id,
    });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.code).toBe("NO_FAMILY_ACCESS");
  });

  it("操作者不存在：拒绝 OPERATOR_NOT_FOUND", async () => {
    const { memory, fam } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: "mop_not_exist",
      family_id: fam.id,
    });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.code).toBe("OPERATOR_NOT_FOUND");
  });

  it("家庭不存在：拒绝 FAMILY_NOT_FOUND", async () => {
    const { memory, op } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: "mfam_missing",
    });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.code).toBe("FAMILY_NOT_FOUND");
  });

  it("家人不存在：拒绝 MEMBER_NOT_FOUND", async () => {
    const { memory, op, fam } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: fam.id,
      member_id: "mmem_missing",
    });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.code).toBe("MEMBER_NOT_FOUND");
  });

  it("家人属于别的家庭：拒绝 MEMBER_FAMILY_MISMATCH", async () => {
    const { memory, op, fam } = await seedHappyPath();
    const otherFam = await memory.createFamily("李家");
    const otherMember = await memory.createMember(otherFam.id, "叔叔");
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: fam.id,
      member_id: otherMember.id,
    });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.code).toBe("MEMBER_FAMILY_MISMATCH");
  });

  it("事项不存在：拒绝 MATTER_NOT_FOUND", async () => {
    const { memory, op, fam, member } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: "mmat_missing",
    });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.code).toBe("MATTER_NOT_FOUND");
  });

  it("事项属于另一家人：拒绝 MATTER_SCOPE_MISMATCH", async () => {
    const { memory, op, fam, member, otherMember, matter } = await seedHappyPath();
    const r = await memory.checkAccess({
      operator_id: op.id,
      family_id: fam.id,
      member_id: otherMember.id,
      matter_id: matter.id,
    });
    expect(r.allowed).toBe(false);
    if (!r.allowed) expect(r.code).toBe("MATTER_SCOPE_MISMATCH");
    // matter 是父亲的，不能用母亲 id 访问
    expect(member.id).not.toBe(otherMember.id);
  });

  it("assertAccess 失败抛 403 DomainError", async () => {
    const { memory, stranger, fam } = await seedHappyPath();
    await expect(
      memory.assertAccess({ operator_id: stranger.id, family_id: fam.id }),
    ).rejects.toMatchObject({ status: 403, code: "NO_FAMILY_ACCESS" });
  });

  it("checkMemoryAccess 与 MemoryService.checkAccess 一致", async () => {
    const { memory, op, fam, member, matter } = await seedHappyPath();
    const scope = {
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
    };
    const a = await checkMemoryAccess(memory.repo, scope);
    const b = await memory.checkAccess(scope);
    expect(a).toEqual(b);
    expect(a.allowed).toBe(true);
  });
});
