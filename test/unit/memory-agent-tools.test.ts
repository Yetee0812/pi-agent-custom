import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { openSharedSqlite } from "../../src/store/database.js";
import type { ControlPlaneRepository } from "../../src/store/repositories.js";
import { MemoryService } from "../../src/memory/service.js";
import { DialogFactSaver, type DialogFactDeps } from "../../src/memory/agent-facts.js";
import { buildMemoryToolsExtension } from "../../src/memory/agent-tools.js";
import type { ConflictJudgeResult, TextConflictJudge } from "../../src/memory/llm-judge.js";
import type { AgentSessionScope } from "../../src/memory/types.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

function fakeJudge(overrides: Partial<ConflictJudgeResult> = {}): TextConflictJudge {
  return {
    judge: async () => ({
      contradict: [],
      same_fact: [],
      low_confidence: true,
      note: "fake",
      ...overrides,
    }),
  };
}

async function setup(judge?: TextConflictJudge, semanticSearch?: DialogFactDeps["semanticSearch"]) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-agent-"));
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
  const facts = new DialogFactSaver({
    health: memory.store,
    assertAccess: (s) => memory.assertAccess(s),
    judge: judge ?? fakeJudge(),
    semanticSearch,
  });
  return { memory, facts, op, fam, member, matter, scope };
}

describe("对话事实落库（DialogFactSaver）", () => {
  it("确定且无冲突的事实直接落 active，不过草稿", async () => {
    const { memory, facts, member, matter, scope } = await setup();
    const result = await facts.saveFact({
      ...scope,
      body: "这几天容易累",
      source_type: "本人感受",
    });
    expect(result.status).toBe("saved");
    if (result.status !== "saved") return;
    expect(result.record.status).toBe("active");
    expect(result.record.body).toBe("这几天容易累");
    const actives = await memory.store.listRecords({
      member_id: member.id,
      matter_id: matter.id,
      status: "active",
    });
    expect(actives.map((r) => r.body)).toContain("这几天容易累");
  });

  it("标点不同的完全重复事实按 same_fact NOOP，不落库", async () => {
    const { facts, scope } = await setup();
    const first = await facts.saveFact({
      ...scope,
      body: "这几天容易累",
      source_type: "本人感受",
    });
    expect(first.status).toBe("saved");
    const again = await facts.saveFact({
      ...scope,
      body: "这几天，容易累！",
      source_type: "本人感受",
    });
    expect(again.status).toBe("noop");
    if (again.status === "noop") expect(again.reason).toBe("same_fact_exact");
  });

  it("高置信矛盾自动 supersede：新记录生效，旧记录作废并建 supersedes 边", async () => {
    let verdict: ConflictJudgeResult = {
      contradict: [],
      same_fact: [],
      low_confidence: true,
      note: "fake",
    };
    const { memory, facts, scope } = await setup({ judge: async () => verdict });
    const first = await facts.saveFact({
      ...scope,
      body: "在吃阿托伐他汀 20mg",
      source_type: "家属转述",
    });
    expect(first.status).toBe("saved");
    if (first.status !== "saved") return;
    const oldId = first.record.id;
    verdict = {
      contradict: [oldId],
      same_fact: [],
      low_confidence: false,
      note: "用药状态矛盾",
    };
    const second = await facts.saveFact({
      ...scope,
      body: "已经停用阿托伐他汀了",
      source_type: "家属转述",
    });
    expect(second.status).toBe("saved");
    if (second.status !== "saved") return;
    expect(second.superseded.map((r) => r.id)).toEqual([oldId]);
    expect(second.record.supersedes_id).toBe(oldId);
    const oldRow = await memory.store.getRecord(oldId);
    expect(oldRow?.status).toBe("superseded");
    expect(oldRow?.invalid_at).not.toBeNull();
    const edges = await memory.store.listEdgesForRecord(second.record.id);
    expect(edges.some((e) => e.kind === "supersedes" && e.dst_id === oldId)).toBe(true);
  });

  it("判定器低置信时返回 needs_user，不落任何记录", async () => {
    const { memory, facts, member, scope } = await setup();
    const first = await facts.saveFact({
      ...scope,
      body: "父亲说晚上睡不好",
      source_type: "家属转述",
    });
    expect(first.status).toBe("saved");
    const before = (await memory.store.listRecords({ member_id: member.id })).length;
    const second = await facts.saveFact({
      ...scope,
      body: "他好像睡眠也不太行",
      source_type: "家属转述",
    });
    expect(second.status).toBe("needs_user");
    if (second.status === "needs_user") {
      expect(second.candidates.length).toBeGreaterThan(0);
    }
    const after = (await memory.store.listRecords({ member_id: member.id })).length;
    expect(after).toBe(before);
  });

  it("高置信 same_fact 判定按 NOOP 处理", async () => {
    let verdict: ConflictJudgeResult = {
      contradict: [],
      same_fact: [],
      low_confidence: true,
      note: "fake",
    };
    const { facts, scope } = await setup({ judge: async () => verdict });
    const first = await facts.saveFact({
      ...scope,
      body: "父亲说晚上睡不好",
      source_type: "家属转述",
    });
    expect(first.status).toBe("saved");
    if (first.status !== "saved") return;
    verdict = {
      contradict: [],
      same_fact: [first.record.id],
      low_confidence: false,
      note: "同一件事",
    };
    const second = await facts.saveFact({
      ...scope,
      body: "他最近睡眠质量很差",
      source_type: "家属转述",
    });
    expect(second.status).toBe("noop");
    if (second.status === "noop") expect(second.reason).toBe("same_fact_judge");
  });

  it("像提问的话不落事实库", async () => {
    const { facts, scope } = await setup();
    const result = await facts.saveFact({
      ...scope,
      body: "需不需要复查血脂？",
      source_type: "本人感受",
    });
    expect(result.status).toBe("rejected");
  });

  it("无授权操作者不能落事实", async () => {
    const { memory, facts, fam, member, matter } = await setup();
    const stranger = await memory.createOperator("路人");
    await expect(
      facts.saveFact({
        operator_id: stranger.id,
        family_id: fam.id,
        member_id: member.id,
        matter_id: matter.id,
        body: "无权限写入",
        source_type: "本人感受",
      }),
    ).rejects.toThrow();
  });

  it("医生答复转述落 active 并关联原问题，但核实状态保持 open", async () => {
    const { memory, facts, scope } = await setup();
    const question = await memory.care.addQuestion({
      ...scope,
      text: "医生说的遗传因素具体指什么？",
    });
    const relay = await facts.saveDoctorRelay({
      ...scope,
      question_id: question.id,
      body: "医生说考虑家族性高胆固醇",
    });
    expect(relay.status).toBe("saved");
    if (relay.status !== "saved") return;
    expect(relay.record.source_type).toBe("医生确认");
    expect(relay.record.question_id).toBe(question.id);
    const q = await memory.store.getQuestion(question.id);
    expect(q?.status).toBe("open");
  });

  it("医生答复替换旧结论时走 supersede 批处理", async () => {
    const { memory, facts, scope } = await setup();
    const question = await memory.care.addQuestion({
      ...scope,
      text: "下次复查间隔多久？",
    });
    const first = await facts.saveDoctorRelay({
      ...scope,
      question_id: question.id,
      body: "医生说半年复查",
    });
    expect(first.status).toBe("saved");
    if (first.status !== "saved") return;
    const second = await facts.saveDoctorRelay({
      ...scope,
      question_id: question.id,
      body: "医生改口说三个月后复查",
      supersedes_record_id: first.record.id,
    });
    expect(second.status).toBe("saved");
    if (second.status !== "saved") return;
    const oldRow = await memory.store.getRecord(first.record.id);
    expect(oldRow?.status).toBe("superseded");
    expect(second.record.supersedes_id).toBe(first.record.id);
  });
});

describe("memory_request_choice 挂起交互", () => {
  function buildChoiceTool(memory: MemoryService, facts: DialogFactSaver, scope: AgentSessionScope) {
    const upsert = vi.fn(async () => {});
    const settleStatus = vi.fn(async () => {});
    const onChoiceRequested = vi.fn(async () => {});
    const onChoiceSettled = vi.fn(async () => {});
    const deps = {
      memory,
      facts,
      repo: {
        upsertPendingInteraction: upsert,
        updatePendingInteractionStatus: settleStatus,
      } as unknown as ControlPlaneRepository,
      callbacks: {
        resolveSessionId: async () => "ses_test",
        getScope: async () => scope,
        onChoiceRequested,
        onChoiceSettled,
      },
    };
    const ext = buildMemoryToolsExtension("test.memory", deps);
    const tools = (
      ext as unknown as {
        tools: Array<{
          name: string;
          execute: (args: unknown, api: unknown, context: unknown) => Promise<unknown>;
        }>;
      }
    ).tools;
    const choice = tools.find((t) => t.name === "memory_request_choice");
    if (!choice) throw new Error("memory_request_choice tool missing");
    return { choice, upsert, settleStatus, onChoiceRequested, onChoiceSettled };
  }

  it("首次调用挂起等待用户，登记 pending interaction", async () => {
    const { memory, facts, op, fam, member, matter } = await setup();
    const scope: AgentSessionScope = {
      session_id: "ses_test",
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
      created_at: Date.now(),
    };
    const { choice, upsert, onChoiceRequested } = buildChoiceTool(memory, facts, scope);
    const api = {
      conversationId: "conv-1",
      taskId: "task-1",
      callId: "call-1",
      now: () => Date.now(),
      wake: undefined,
      checkpoint: undefined,
      readSignal: async () => undefined,
      memo: async (_key: string, value: unknown) => value,
    };
    const parked = (await choice.execute(
      { question: "这句话指谁？", options: ["父亲", "母亲"] },
      api,
      {},
    )) as { kind?: string };
    expect(parked.kind).toBe("sleep");
    expect(upsert).toHaveBeenCalledTimes(1);
    expect(upsert.mock.calls[0]![0]).toMatchObject({
      kind: "custom_tool",
      tool_name: "memory_request_choice",
      session_id: "ses_test",
    });
    expect(onChoiceRequested).toHaveBeenCalledTimes(1);
  });

  it("用户作答后返回选项内容并结算 pending interaction", async () => {
    const { memory, facts, op, fam, member, matter } = await setup();
    const scope: AgentSessionScope = {
      session_id: "ses_test",
      operator_id: op.id,
      family_id: fam.id,
      member_id: member.id,
      matter_id: matter.id,
      created_at: Date.now(),
    };
    const { choice, settleStatus, onChoiceSettled } = buildChoiceTool(memory, facts, scope);
    const api = {
      conversationId: "conv-1",
      taskId: "task-1",
      callId: "call-1",
      now: () => Date.now(),
      wake: undefined,
      checkpoint: undefined,
      readSignal: async () => ({
        kind: "value",
        value: { content: "父亲", is_error: false },
      }),
      memo: async (_key: string, value: unknown) => value,
    };
    const result = (await choice.execute({}, api, {})) as {
      output?: Array<{ text?: string }>;
      isError?: boolean;
    };
    expect(result.isError).toBe(false);
    expect(JSON.stringify(result.output)).toContain("父亲");
    expect(settleStatus).toHaveBeenCalledWith("call-1", "resolved");
    expect(onChoiceSettled).toHaveBeenCalledWith({
      sessionId: "ses_test",
      toolUseId: "call-1",
      status: "resolved",
    });
  });
});

describe("冲突判定候选集（时间窗 + 语义预筛，方案 B / 2B）", () => {
  it("时间窗外的久远相关记录经语义预筛进入候选并可被 supersede", async () => {
    let verdict: ConflictJudgeResult = { contradict: [], same_fact: [], low_confidence: false, note: "fake" };
    const seenIds: string[][] = [];
    const judge: TextConflictJudge = {
      judge: async (input) => {
        seenIds.push(input.candidates.map((c) => c.id));
        return verdict;
      },
    };
    let semanticResults: Array<{ ref_id: string; score: number }> = [];
    const semanticSearch = vi.fn(async () => semanticResults);
    const { facts, scope } = await setup(judge, semanticSearch);
    let oldestId = "";
    for (let i = 0; i < 45; i += 1) {
      const r = await facts.saveFact({
        ...scope,
        body: "历史记录第" + String(i) + "条：每日步行三十分钟",
        source_type: "家属转述",
      });
      expect(r.status).toBe("saved");
      if (r.status === "saved" && i === 0) oldestId = r.record.id;
    }
    // 第 46 次写入：语义预筛把最老一条（时间窗 40 之外）拉进候选并判定矛盾
    semanticResults = [{ ref_id: oldestId, score: 0.92 }];
    verdict = { contradict: [oldestId], same_fact: [], low_confidence: false, note: "与起始基线矛盾" };
    const final = await facts.saveFact({
      ...scope,
      body: "起始基线改为不再每日步行",
      source_type: "家属转述",
    });
    expect(final.status).toBe("saved");
    if (final.status !== "saved") return;
    const lastCall = seenIds[seenIds.length - 1]!;
    expect(lastCall).toContain(oldestId);
    expect(lastCall.length).toBeLessThanOrEqual(50);
    expect(final.superseded.map((r) => r.id)).toContain(oldestId);
  });

  it("无归属记录（未挂事项）也进入冲突判定候选（方案 2B）", async () => {
    let verdict: ConflictJudgeResult = { contradict: [], same_fact: [], low_confidence: false, note: "fake" };
    const seenIds: string[][] = [];
    const judge: TextConflictJudge = {
      judge: async (input) => {
        seenIds.push(input.candidates.map((c) => c.id));
        return verdict;
      },
    };
    const { facts, scope } = await setup(judge);
    const orphan = await facts.saveFact({
      operator_id: scope.operator_id,
      family_id: scope.family_id,
      member_id: scope.member_id,
      body: "氨氯地平每天 5mg",
      source_type: "家属转述",
    });
    expect(orphan.status).toBe("saved");
    if (orphan.status !== "saved") return;
    verdict = { contradict: [orphan.record.id], same_fact: [], low_confidence: false, note: "剂量矛盾" };
    const second = await facts.saveFact({
      ...scope,
      body: "氨氯地平加到每天 10mg",
      source_type: "家属转述",
    });
    expect(second.status).toBe("saved");
    if (second.status !== "saved") return;
    expect(seenIds[seenIds.length - 1]).toContain(orphan.record.id);
    expect(second.superseded.map((r) => r.id)).toContain(orphan.record.id);
  });

  it("语义预筛抛错时降级纯时间窗，落库不受影响", async () => {
    const judge: TextConflictJudge = {
      judge: async () => ({ contradict: [], same_fact: [], low_confidence: false, note: "fake" }),
    };
    const semanticSearch = vi.fn(async () => {
      throw new Error("milvus down");
    });
    const { facts, scope } = await setup(judge, semanticSearch);
    const first = await facts.saveFact({ ...scope, body: "基线：晨起血压 130/82", source_type: "家属转述" });
    expect(first.status).toBe("saved");
    const second = await facts.saveFact({ ...scope, body: "今天下午血压 135/85", source_type: "家属转述" });
    expect(second.status).toBe("saved");
    expect(semanticSearch).toHaveBeenCalled();
  });
});
