import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateConfig } from "../../src/config/loader.js";
import { DialogFactSaver } from "../../src/memory/agent-facts.js";
import type { ConflictJudgeResult, TextConflictJudge } from "../../src/memory/llm-judge.js";
import { HarnessRuntimeService } from "../../src/runtime/service.js";
import { createHttpApp } from "../../src/server/app.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs = 20_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error("waitFor timed out after " + timeoutMs + "ms");
}

function staticJudge(result: ConflictJudgeResult): TextConflictJudge {
  return { judge: async () => result };
}

function queueJudge(results: ConflictJudgeResult[]): TextConflictJudge {
  const pending = [...results];
  return {
    judge: async () =>
      pending.shift() ?? { contradict: [], same_fact: [], low_confidence: true, note: "兜底" },
  };
}

async function bootApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-agent-session-"));
  const faux = fauxProvider({
    provider: "faux",
    models: [
      {
        id: "text-only",
        name: "text-only",
        reasoning: false,
        input: ["text"],
        contextWindow: 128_000,
        maxTokens: 1024,
      },
    ],
  });
  const models = createModels();
  models.setProvider(faux.provider);
  const loadedConfig = loadOrCreateConfig({ dataDir: dir, skipDotEnv: true });
  // .env 里的 DEEPSEEK_* 会把默认模型指到公司网关；测试一律固定走 faux，防止真实外呼。
  loadedConfig.config.models.default_provider = "faux";
  loadedConfig.config.models.default_model_id = "text-only";
  loadedConfig.config.models.deepseek_model_id = undefined;
  loadedConfig.config.models.deepseek_base_url = undefined;
  const service = await HarnessRuntimeService.create({
    loadedConfig,
    customModels: models,
    skipOrphanRecovery: true,
    skipReaper: true,
  });
  cleanups.push(async () => {
    await service.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  const app = createHttpApp(service);
  const auth = {
    Authorization: "Bearer " + loadedConfig.apiKey,
    "Content-Type": "application/json",
  };
  return { app, auth, service, faux };
}

/** 会话扩展在建会话时捕获 memoryFacts，所以判定器必须在建会话前替换。 */
function installJudge(service: HarnessRuntimeService, judge: TextConflictJudge): void {
  service.memoryFacts = new DialogFactSaver({
    health: service.memory.store,
    assertAccess: (s) => service.memory.assertAccess(s),
    judge,
  });
}

type AppLike = ReturnType<typeof createHttpApp>;

async function seedFamily(app: AppLike, auth: Record<string, string>) {
  const opRes = await app.request("/v1/memory/operators", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ display_name: "女儿" }),
  });
  expect(opRes.status).toBe(201);
  const op = (await opRes.json()) as { id: string };

  const famRes = await app.request("/v1/memory/families", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ name: "张家" }),
  });
  expect(famRes.status).toBe(201);
  const fam = (await famRes.json()) as { id: string };

  const grantRes = await app.request("/v1/memory/families/" + fam.id + "/access", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ operator_id: op.id }),
  });
  expect(grantRes.status).toBe(201);

  const memRes = await app.request("/v1/memory/members", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ operator_id: op.id, family_id: fam.id, name: "父亲" }),
  });
  expect(memRes.status).toBe(201);
  const memBody = (await memRes.json()) as { created: boolean; member: { id: string } };
  expect(memBody.created).toBe(true);

  const matterRes = await app.request("/v1/memory/matters", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      family_id: fam.id,
      member_id: memBody.member.id,
      title: "血脂随访",
    }),
  });
  expect(matterRes.status).toBe(201);
  const matter = (await matterRes.json()) as { id: string };

  return { op, fam, member: memBody.member, matter };
}

type FamilyIds = Awaited<ReturnType<typeof seedFamily>>;

async function seedActiveRecord(
  app: AppLike,
  auth: Record<string, string>,
  ids: FamilyIds,
  body: string,
): Promise<string> {
  const noteRes = await app.request("/v1/memory/notes", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      operator_id: ids.op.id,
      family_id: ids.fam.id,
      member_id: ids.member.id,
      matter_ids: [ids.matter.id],
      source_type: "家属转述",
      body,
    }),
  });
  expect(noteRes.status).toBe(201);
  const note = (await noteRes.json()) as {
    discarded: boolean;
    record: { id: string } | null;
  };
  expect(note.discarded).toBe(false);
  expect(note.record).not.toBeNull();
  const recordId = note.record!.id;
  const confirmRes = await app.request("/v1/memory/records/" + recordId + "/confirm", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({ operator_id: ids.op.id, family_id: ids.fam.id }),
  });
  expect(confirmRes.status).toBe(200);
  return recordId;
}

async function listArchive(app: AppLike, auth: Record<string, string>, ids: FamilyIds) {
  const url =
    "/v1/memory/archive?operator_id=" + ids.op.id +
    "&family_id=" + ids.fam.id +
    "&member_id=" + ids.member.id;
  const res = await app.request(url, { headers: auth });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    items: Array<{ id: string; body: string; status: string; unconfirmed: boolean }>;
  };
}

async function getSession(app: AppLike, auth: Record<string, string>, sessionId: string) {
  const res = await app.request("/v1/sessions/" + sessionId, { headers: auth });
  expect(res.status).toBe(200);
  return (await res.json()) as { id: string; status: string };
}

async function listEvents(app: AppLike, auth: Record<string, string>, sessionId: string) {
  const res = await app.request("/v1/sessions/" + sessionId + "/events?after_seq=0&limit=200", {
    headers: auth,
  });
  expect(res.status).toBe(200);
  return (await res.json()) as {
    items: Array<{ seq: number; type: string; payload: Record<string, unknown> }>;
  };
}

async function createSession(
  app: AppLike,
  auth: Record<string, string>,
  ids: FamilyIds,
  operatorId = ids.op.id,
) {
  return app.request("/v1/memory/agent/sessions", {
    method: "POST",
    headers: auth,
    body: JSON.stringify({
      operator_id: operatorId,
      family_id: ids.fam.id,
      member_id: ids.member.id,
      matter_id: ids.matter.id,
    }),
  });
}

describe("PA 健康对话会话（HTTP + fauxProvider）", () => {
  it("创建会话并绑定记忆范围；同一范围复用同一会话", async () => {
    const { app, auth } = await bootApp();
    const ids = await seedFamily(app, auth);

    const createRes = await createSession(app, auth, ids);
    expect(createRes.status).toBe(201);
    const created = (await createRes.json()) as { session_id: string; reused: boolean };
    expect(created.reused).toBe(false);
    expect(created.session_id).toBeTruthy();

    const againRes = await createSession(app, auth, ids);
    expect(againRes.status).toBe(201);
    const again = (await againRes.json()) as { session_id: string; reused: boolean };
    expect(again.reused).toBe(true);
    expect(again.session_id).toBe(created.session_id);
  });

  it("无家庭权限的操作者创建会话返回 403", async () => {
    const { app, auth } = await bootApp();
    const ids = await seedFamily(app, auth);
    const strangerRes = await app.request("/v1/memory/operators", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ display_name: "路人" }),
    });
    const stranger = (await strangerRes.json()) as { id: string };

    const res = await createSession(app, auth, ids, stranger.id);
    expect(res.status).toBe(403);
    const body = (await res.json()) as { error?: { code?: string } };
    expect(body.error?.code).toBe("NO_FAMILY_ACCESS");
  });

  it("对话 save_fact 无冲突直接落 active，不需要草稿确认", async () => {
    const { app, auth, faux } = await bootApp();
    const ids = await seedFamily(app, auth);
    const sesRes = await createSession(app, auth, ids);
    expect(sesRes.status).toBe(201);
    const { session_id } = (await sesRes.json()) as { session_id: string };

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("memory_save_fact", {
            body: "最近开始服用阿托伐他汀 20mg",
            source_type: "家属转述",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("好的，已记下：最近开始服用阿托伐他汀 20mg。")]),
    ]);

    const msgRes = await app.request("/v1/sessions/" + session_id + "/events", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        type: "user.message",
        request_id: "msg-save-1",
        content: "爸爸最近开始吃阿托伐他汀了，一天 20 毫克",
      }),
    });
    expect(msgRes.status).toBe(202);

    await waitFor(async () => {
      const session = await getSession(app, auth, session_id);
      return session.status === "idle" ? session : undefined;
    });

    const archive = await listArchive(app, auth, ids);
    const saved = archive.items.find((r) => r.body.includes("阿托伐他汀"));
    expect(saved).toBeDefined();
    expect(saved!.status).toBe("active");
    expect(saved!.unconfirmed).toBe(false);

    const events = await listEvents(app, auth, session_id);
    const reply = events.items.find(
      (e) => e.type === "agent.message" && String(e.payload.content).includes("阿托伐他汀"),
    );
    expect(reply).toBeDefined();
  });

  it("判定器高置信矛盾：对话自动 supersede，旧记录作废且历史链可查", async () => {
    const { app, auth, service, faux } = await bootApp();
    const ids = await seedFamily(app, auth);
    const oldId = await seedActiveRecord(app, auth, ids, "父亲在服用阿托伐他汀 20mg");

    installJudge(
      service,
      staticJudge({
        contradict: [oldId],
        same_fact: [],
        low_confidence: false,
        note: "用药状态矛盾",
      }),
    );

    const sesRes = await createSession(app, auth, ids);
    expect(sesRes.status).toBe(201);
    const { session_id } = (await sesRes.json()) as { session_id: string };

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("memory_save_fact", {
            body: "父亲已经停用阿托伐他汀了",
            source_type: "家属转述",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("明白，已把用药状态更新为「已停用」。")]),
    ]);

    const msgRes = await app.request("/v1/sessions/" + session_id + "/events", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        type: "user.message",
        request_id: "msg-supersede-1",
        content: "爸爸已经把药停了",
      }),
    });
    expect(msgRes.status).toBe(202);

    await waitFor(async () => {
      const session = await getSession(app, auth, session_id);
      return session.status === "idle" ? session : undefined;
    });

    const archive = await listArchive(app, auth, ids);
    const active = archive.items.find((r) => r.body.includes("已经停用"));
    expect(active).toBeDefined();
    expect(active!.status).toBe("active");
    expect(active!.id).not.toBe(oldId);
    // 旧记录已被替代，不再出现在默认档案里
    expect(archive.items.some((r) => r.id === oldId)).toBe(false);

    const historyUrl =
      "/v1/memory/records/" + active!.id +
      "/history?operator_id=" + ids.op.id +
      "&family_id=" + ids.fam.id;
    const historyRes = await app.request(historyUrl, { headers: auth });
    expect(historyRes.status).toBe(200);
    const history = (await historyRes.json()) as {
      record: { supersedes_id: string | null };
      previous: Array<{ id: string; status: string; invalid_at: number | null }>;
    };
    expect(history.record.supersedes_id).toBe(oldId);
    expect(history.previous.map((r) => r.id)).toContain(oldId);
    const oldRow = history.previous.find((r) => r.id === oldId)!;
    expect(oldRow.status).toBe("superseded");
    expect(oldRow.invalid_at).not.toBeNull();
  });

  it("判定器低置信：save_fact 转 needs_user，agent 出选项卡片，用户作答后恢复", async () => {
    const { app, auth, service, faux } = await bootApp();
    const ids = await seedFamily(app, auth);
    const oldId = await seedActiveRecord(app, auth, ids, "父亲在服用阿托伐他汀 20mg");

    // 判定器必须在建会话前装好；先占位建一次会话再归档，让第二次创建拿到新判定器。
    const sesRes = await createSession(app, auth, ids);
    expect(sesRes.status).toBe(201);
    const first = (await sesRes.json()) as { session_id: string };
    installJudge(
      service,
      queueJudge([{ contradict: [], same_fact: [], low_confidence: true, note: "判定不了" }]),
    );
    const archiveSesRes = await app.request("/v1/sessions/" + first.session_id + "/archive", {
      method: "POST",
      headers: auth,
    });
    expect(archiveSesRes.status).toBe(200);

    const sesRes2 = await createSession(app, auth, ids);
    expect(sesRes2.status).toBe(201);
    const second = (await sesRes2.json()) as { session_id: string; reused: boolean };
    expect(second.reused).toBe(false);

    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("memory_save_fact", {
            body: "父亲已经停用阿托伐他汀了",
            source_type: "家属转述",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall("memory_request_choice", {
            question: "「在服用」和「已停用」矛盾，以哪个为准？",
            options: ["已停用", "仍在服用"],
            context: "已有记忆：父亲在服用阿托伐他汀 20mg",
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("好的，以你的选择为准：已停用。")]),
    ]);

    const msgRes = await app.request("/v1/sessions/" + second.session_id + "/events", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        type: "user.message",
        request_id: "msg-card-1",
        content: "其实爸爸已经把药停了",
      }),
    });
    expect(msgRes.status).toBe(202);

    // 等待挂起：会话进入 waiting_input，出现 custom_tool_use 事件
    const cardEvent = await waitFor(async () => {
      const session = await getSession(app, auth, second.session_id);
      if (session.status !== "waiting_input") return undefined;
      const events = await listEvents(app, auth, second.session_id);
      return (
        events.items.find(
          (e) => e.type === "agent.custom_tool_use" && e.payload.name === "memory_request_choice",
        ) ?? undefined
      );
    });
    const toolUseId = String(cardEvent.payload.tool_use_id);
    expect((cardEvent.payload.input as { options?: string[] }).options).toEqual([
      "已停用",
      "仍在服用",
    ]);

    // 用户点击卡片选项作答
    const answerRes = await app.request("/v1/sessions/" + second.session_id + "/events", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        type: "user.custom_tool_result",
        request_id: "card-answer-1",
        tool_use_id: toolUseId,
        content: "已停用",
      }),
    });
    expect(answerRes.status).toBe(202);

    await waitFor(async () => {
      const session = await getSession(app, auth, second.session_id);
      return session.status === "idle" ? session : undefined;
    });

    const events = await listEvents(app, auth, second.session_id);
    expect(events.items.some((e) => e.type === "user.custom_tool_result")).toBe(true);
    const reply = events.items.find(
      (e) => e.type === "agent.message" && String(e.payload.content).includes("已停用"),
    );
    expect(reply).toBeDefined();

    // 判定不了就不落库：档案里没有新记录，老记录仍是 active
    const archive = await listArchive(app, auth, ids);
    const stopRecords = archive.items.filter((r) => r.body.includes("已经停用"));
    expect(stopRecords).toHaveLength(0);
    expect(archive.items.some((r) => r.id === oldId && r.status === "active")).toBe(true);
  });
});
