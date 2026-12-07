import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { createModels, fauxProvider } from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateConfig } from "../../src/config/loader.js";
import { HarnessRuntimeService } from "../../src/runtime/service.js";
import { createHttpApp } from "../../src/server/app.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    await cleanups.pop()!().catch(() => {});
  }
});

async function bootApp() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "mem-api-"));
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
  const loadedConfig = loadOrCreateConfig({ dataDir: dir });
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
    Authorization: `Bearer ${loadedConfig.apiKey}`,
    "Content-Type": "application/json",
  };
  return { app, auth, service };
}

describe("Memory HTTP API (F1/F2)", () => {
  it("未带 API Key 访问 /v1/memory/health 返回 401", async () => {
    const { app } = await bootApp();
    const res = await app.request("/v1/memory/health");
    expect(res.status).toBe(401);
  });

  it("健康检查返回 tables_ok", async () => {
    const { app, auth } = await bootApp();
    const res = await app.request("/v1/memory/health", { headers: auth });
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      status: string;
      tables_ok: boolean;
      missing_tables: string[];
    };
    expect(body.status).toBe("ok");
    expect(body.tables_ok).toBe(true);
    expect(body.missing_tables).toEqual([]);
  });

  it("完整权限链路：授权通过 / 无授权 403", async () => {
    const { app, auth } = await bootApp();

    const opRes = await app.request("/v1/memory/operators", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ display_name: "女儿" }),
    });
    expect(opRes.status).toBe(201);
    const op = (await opRes.json()) as { id: string };

    const strangerRes = await app.request("/v1/memory/operators", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ display_name: "路人" }),
    });
    const stranger = (await strangerRes.json()) as { id: string };

    const famRes = await app.request("/v1/memory/families", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ name: "张家" }),
    });
    expect(famRes.status).toBe(201);
    const fam = (await famRes.json()) as { id: string };

    const grant = await app.request(`/v1/memory/families/${fam.id}/access`, {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ operator_id: op.id }),
    });
    expect(grant.status).toBe(201);

    const memRes = await app.request("/v1/memory/members", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ operator_id: op.id, family_id: fam.id, name: "父亲" }),
    });
    expect(memRes.status).toBe(201);
    // 成员创建走实体检查路由：同名/同别名返回候选，confirm_new 才新建（方案 §5.2）。
    const memBody = (await memRes.json()) as { created: boolean; member: { id: string } };
    expect(memBody.created).toBe(true);
    const member = memBody.member;

    const matterRes = await app.request("/v1/memory/matters", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        family_id: fam.id,
        member_id: member.id,
        title: "遗传跟进",
      }),
    });
    expect(matterRes.status).toBe(201);
    const matter = (await matterRes.json()) as { id: string };

    const ok = await app.request("/v1/memory/access/check", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        operator_id: op.id,
        family_id: fam.id,
        member_id: member.id,
        matter_id: matter.id,
      }),
    });
    expect(ok.status).toBe(200);
    expect(await ok.json()).toEqual({ allowed: true });

    const denied = await app.request("/v1/memory/access/check", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({
        operator_id: stranger.id,
        family_id: fam.id,
        member_id: member.id,
        matter_id: matter.id,
      }),
    });
    expect(denied.status).toBe(403);
    const deniedBody = (await denied.json()) as {
      allowed: boolean;
      error: { code: string };
    };
    expect(deniedBody.allowed).toBe(false);
    expect(deniedBody.error.code).toBe("NO_FAMILY_ACCESS");
  });

  it("校验参数缺失返回 400", async () => {
    const { app, auth } = await bootApp();
    const res = await app.request("/v1/memory/access/check", {
      method: "POST",
      headers: auth,
      body: JSON.stringify({ family_id: "x" }),
    });
    expect(res.status).toBe(400);
  });
});
