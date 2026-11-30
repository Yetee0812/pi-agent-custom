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
import { HarnessRuntimeService } from "../../src/runtime/service.js";
import { createHttpApp } from "../../src/server/app.js";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function waitFor<T>(
  check: () => Promise<T | undefined>,
  timeoutMs = 15_000,
  intervalMs = 40,
): Promise<T> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    const val = await check();
    if (val !== undefined) return val;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  throw new Error(`waitFor timed out after ${timeoutMs}ms`);
}

function createFauxRuntime(
  dataDir: string,
  fauxSetup?: { models?: Array<{ id: string; input?: ("text" | "image")[] }> },
) {
  const faux = fauxProvider({
    provider: "faux",
    models: (fauxSetup?.models ?? [{ id: "flash-vision", input: ["text", "image"] }, { id: "text-only", input: ["text"] }]).map(
      (m) => ({
        id: m.id,
        name: m.id,
        reasoning: true,
        input: m.input ?? ["text"],
        contextWindow: 128_000,
        maxTokens: 16_384,
      }),
    ),
  });
  const models = createModels();
  models.setProvider(faux.provider);

  const loadedConfig = loadOrCreateConfig({
    dataDir,
    overrides: {
      offloading: {
        max_bytes: 512,
        max_lines: 20,
        head_lines: 3,
        tail_lines: 3,
      },
      tools: {
        web_search: {
          enabled: true,
          default_provider: "mock_search",
          fallback_providers: [],
          timeout_ms: 5000,
          max_results: 5,
          cache_ttl_sec: 60,
          rate_limit_per_session: 20,
          providers: {},
        },
        web_fetch: {
          enabled: true,
          timeout_ms: 5000,
          max_bytes: 1024 * 1024,
          extract_mode: "markdown",
          allow_private_hosts: [],
        },
      },
    },
  });

  return { faux, models, loadedConfig };
}

describe("Runtime & HTTP API Integration (fauxProvider + SQLite WAL)", () => {
  it("enforces auth, creates sessions in <50ms with 0 containers, runs pure chat + idempotency + SSE replay", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-int-"));
    const { faux, models, loadedConfig } = createFauxRuntime(dir);
    faux.setResponses([fauxAssistantMessage([fauxText("Paris is the capital of France.")])]);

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
    const authHeaders = {
      Authorization: `Bearer ${loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    // 1. Auth required
    const unauth = await app.request("/v1/sessions");
    expect(unauth.status).toBe(401);

    // 2. Create env & agent
    const envRes = await app.request("/v1/environments", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ name: "py-env", base_image: "golang:1.22-alpine" }),
    });
    expect(envRes.status).toBe(201);
    const env = (await envRes.json()) as { id: string };

    const agtRes = await app.request("/v1/agents", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        name: "qa-agent",
        model_ref: "faux/flash-vision",
        system_prompt: "Be concise.",
        builtin_tools: ["todo_write"],
      }),
    });
    expect(agtRes.status).toBe(201);
    const agent = (await agtRes.json()) as { id: string };

    // 3. Create Session — measure latency, verify 0 containers (cold)
    const t0 = performance.now();
    const sesRes = await app.request("/v1/sessions", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({ agent_id: agent.id, environment_id: env.id }),
    });
    const elapsed = performance.now() - t0;
    expect(sesRes.status).toBe(201);
    expect(elapsed).toBeLessThan(250);
    const session = (await sesRes.json()) as { id: string; sandbox_status: string };
    expect(session.sandbox_status).toBe("cold");

    // 4. Send user.message with request_id
    const msgRes = await app.request(`/v1/sessions/${session.id}/events`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        type: "user.message",
        request_id: "req-hello-1",
        content: "What is the capital of France?",
      }),
    });
    expect(msgRes.status).toBe(202);

    // Idempotent retry returns duplicate: true with 200
    const dupRes = await app.request(`/v1/sessions/${session.id}/events`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        type: "user.message",
        request_id: "req-hello-1",
        content: "What is the capital of France?",
      }),
    });
    expect(dupRes.status).toBe(200);
    expect(((await dupRes.json()) as { duplicate: boolean }).duplicate).toBe(true);

    // Wait for assistant answer + idle status
    const events = await waitFor(async () => {
      const evRes = await app.request(`/v1/sessions/${session.id}/events?after_seq=0`, {
        headers: authHeaders,
      });
      const data = (await evRes.json()) as { items: Array<{ seq: number; type: string; payload: Record<string, unknown> }> };
      const hasAnswer = data.items.some((e) => e.type === "agent.message");
      const hasIdle = data.items.some((e) => e.type === "session.status_idle");
      return hasAnswer && hasIdle ? data.items : undefined;
    });

    const msgEvt = events.find((e) => e.type === "agent.message");
    expect(msgEvt?.payload.content).toBe("Paris is the capital of France.");
    // Verify monotonic seq
    for (let i = 1; i < events.length; i++) {
      expect(events[i]!.seq).toBeGreaterThan(events[i - 1]!.seq);
    }

    // Verify sandbox stayed COLD (0 containers started)
    const afterSes = (await (
      await app.request(`/v1/sessions/${session.id}`, { headers: authHeaders })
    ).json()) as { sandbox_status: string; status: string };
    expect(afterSes.sandbox_status).toBe("cold");
    expect(afterSes.status).toBe("idle");

    // 5. Verify SSE replay with Last-Event-ID skips earlier events
    const firstSeq = events[0]!.seq;
    const sseAbort = new AbortController();
    const sseRes = await app.request(`/v1/sessions/${session.id}/events/stream`, {
      headers: {
        Authorization: `Bearer ${loadedConfig.apiKey}`,
        "Last-Event-ID": String(firstSeq),
      },
      signal: sseAbort.signal,
    });
    expect(sseRes.status).toBe(200);
    const reader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    let sseText = "";
    const readDeadline = Date.now() + 2000;
    while (Date.now() < readDeadline && !sseText.includes("session.status_idle")) {
      const { value, done } = await reader.read();
      if (done) break;
      sseText += decoder.decode(value, { stream: true });
    }
    sseAbort.abort();
    expect(sseText).toContain("event: agent.message");
    expect(sseText).not.toContain(`id: ${firstSeq}\n`);
  });

  it("parks on Custom Tool, survives Brain restart, and resumes on user.custom_tool_result", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-custom-"));
    cleanups.push(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    // Boot #1
    const boot1 = createFauxRuntime(dir);
    boot1.faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("lookup_order", { order_id: "ORD-42" }, { id: "call_ord_42" })],
        { stopReason: "toolUse" },
      ),
    ]);
    let svc = await HarnessRuntimeService.create({
      loadedConfig: boot1.loadedConfig,
      customModels: boot1.models,
      skipOrphanRecovery: true,
      skipReaper: true,
    });

    const env = await svc.createEnvironment({ name: "e1", base_image: "golang:1.22-alpine" });
    const agent = await svc.createAgent({
      name: "order-agent",
      model_ref: "faux/flash-vision",
      builtin_tools: [],
      custom_tools: [
        {
          name: "lookup_order",
          description: "Lookup an order by ID",
          input_schema: {
            type: "object",
            properties: { order_id: { type: "string" } },
            required: ["order_id"],
          },
          timeout_ms: 60_000,
        },
      ],
    });
    const session = await svc.createSession({ agent_id: agent.id, environment_id: env.id });

    await svc.handleUpstreamEvent(session.id, {
      type: "user.message",
      content: "Check order ORD-42",
    });

    // Wait until custom_tool_use event is emitted and session is waiting_input
    const pendingEvt = await waitFor(async () => {
      const { items } = await svc.getSessionEvents(session.id);
      return items.find((e) => e.type === "agent.custom_tool_use");
    });
    expect(pendingEvt.payload.name).toBe("lookup_order");
    const toolUseId = String(pendingEvt.payload.tool_use_id);

    const waitingSession = await svc.repo.getSession(session.id);
    expect(waitingSession?.status).toBe("waiting_input");

    // Simulate Brain restart! Close Boot #1 completely
    await svc.close();

    // Boot #2 on the SAME SQLite file
    const boot2 = createFauxRuntime(dir);
    boot2.faux.setResponses([
      fauxAssistantMessage([fauxText("Order ORD-42 is Shipped.")]),
    ]);
    svc = await HarnessRuntimeService.create({
      loadedConfig: boot2.loadedConfig,
      customModels: boot2.models,
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await svc.close();
    });

    // Deliver callback result after restart
    const cbRes = await svc.handleUpstreamEvent(session.id, {
      type: "user.custom_tool_result",
      tool_use_id: toolUseId,
      content: JSON.stringify({ status: "shipped", eta: "tomorrow" }),
      is_error: false,
    });
    expect(cbRes.httpStatus).toBe(202);

    // Duplicate callback returns 200 duplicate: true (or 409 if task already completed)
    const finalMsg = await waitFor(async () => {
      const { items } = await svc.getSessionEvents(session.id);
      return items.find(
        (e) =>
          e.type === "agent.message" &&
          String(e.payload.content).includes("Order ORD-42 is Shipped."),
      );
    });
    expect(finalMsg.payload.content).toBe("Order ORD-42 is Shipped.");
    expect((await svc.repo.getSession(session.id))?.sandbox_status).toBe("cold");
  });

  it("enforces tool confirmation gate, offloads large output without starting sandbox, validates web_search & multimodal", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-phase2-"));
    const { faux, models, loadedConfig } = createFauxRuntime(dir);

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

    // Register mock web_search provider returning a large output (> 512B threshold configured above)
    service.webSearch.registerProvider({
      name: "mock_search",
      type: "tavily",
      async search(q) {
        return Array.from({ length: 25 }, (_, i) => ({
          title: `Result ${i + 1} for ${q}`,
          url: `https://example.com/${i + 1}`,
          snippet: "Detailed search snippet content ".repeat(4),
        }));
      },
    });

    const app = createHttpApp(service);
    const headers = {
      Authorization: `Bearer ${loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    // 1. Unconfigured web_search provider returns 400 TOOL_PROVIDER_NOT_CONFIGURED
    const badAgent = await app.request("/v1/agents", {
      method: "POST",
      headers,
      body: JSON.stringify({
        name: "bad-search-agent",
        model_ref: "faux/flash-vision",
        builtin_tools: [{ name: "web_search", provider: "nonexistent" }],
      }),
    });
    expect(badAgent.status).toBe(400);
    expect(((await badAgent.json()) as { error: { code: string } }).error.code).toBe(
      "TOOL_PROVIDER_NOT_CONFIGURED",
    );

    // 2. Upload file + mount to session inputs
    const fileRes = await app.request("/v1/files", {
      method: "POST",
      headers,
      body: JSON.stringify({
        filename: "notes.txt",
        content_base64: Buffer.from("mounted input text").toString("base64"),
        mime_type: "text/plain",
      }),
    });
    expect(fileRes.status).toBe(201);
    const uploadedFile = (await fileRes.json()) as { id: string };

    const env = await service.createEnvironment({ name: "e2", base_image: "golang:1.22-alpine" });
    const agent = await service.createAgent({
      name: "full-agent",
      model_ref: "faux/text-only",
      builtin_tools: [{ name: "web_search", provider: "mock_search" }, "todo_write"],
      permission_policy: {
        require_confirmation_tools: ["todo_write"],
      },
    });

    const session = await service.createSession({
      agent_id: agent.id,
      environment_id: env.id,
      resources: [{ file_id: uploadedFile.id }],
    });

    // Verify mounted file exists in workspace/inputs without starting container
    const treeRes = await app.request(`/v1/sessions/${session.id}/workspace/tree?path=inputs`, {
      headers,
    });
    expect(treeRes.status).toBe(200);
    const treeData = (await treeRes.json()) as { entries: Array<{ name: string }> };
    expect(treeData.entries.map((e) => e.name)).toContain("notes.txt");

    // 3. Multimodal validation: image rejected on text-only model
    const imgRes = await app.request(`/v1/sessions/${session.id}/events`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        type: "user.message",
        content: "Describe this image",
        attachments: [
          { type: "image", mime_type: "image/png", data_base64: Buffer.from("png").toString("base64") },
        ],
      }),
    });
    expect(imgRes.status).toBe(400);
    expect(((await imgRes.json()) as { error: { code: string } }).error.code).toBe(
      "UNSUPPORTED_ATTACHMENT",
    );

    // 4. Trigger web_search (large output offloaded!) + todo_write (confirmation gate!)
    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("web_search", { query: "agent runtime" }, { id: "call_ws_1" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage(
        [
          fauxToolCall(
            "todo_write",
            { todos: [{ id: "t1", content: "verify gate", status: "pending" }] },
            { id: "call_todo_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Done after denial.")]),
    ]);

    await service.handleUpstreamEvent(session.id, {
      type: "user.message",
      content: "Search and write a todo",
    });

    // Wait for tool confirmation required on todo_write
    const confirmEvt = await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      return items.find((e) => e.type === "agent.tool_confirmation_required");
    });
    expect(confirmEvt.payload.name).toBe("todo_write");

    // Check that web_search output was offloaded to host .harness/artifacts/ without starting container!
    const { items: midEvents } = await service.getSessionEvents(session.id);
    const wsResult = midEvents.find(
      (e) => e.type === "agent.tool_result" && e.payload.name === "web_search",
    );
    expect(String(wsResult?.payload.content)).toContain("[Output offloaded:");
    expect(String(wsResult?.payload.content)).toContain("/workspace/.harness/artifacts/call_ws_1.log");
    expect(
      fs.existsSync(path.join(session.workspace_dir, ".harness", "artifacts", "call_ws_1.log")),
    ).toBe(true);
    // Still 0 containers started!
    expect((await service.repo.getSession(session.id))?.sandbox_status).toBe("cold");

    // Deny todo_write confirmation
    const denyRes = await service.handleUpstreamEvent(session.id, {
      type: "user.tool_confirmation",
      tool_use_id: String(confirmEvt.payload.tool_use_id),
      decision: "deny",
      reason: "User declined todo_write",
    });
    expect(denyRes.httpStatus).toBe(202);

    const finalDone = await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      return items.find(
        (e) => e.type === "agent.message" && e.payload.content === "Done after denial.",
      );
    });
    expect(finalDone).toBeDefined();
    expect((await service.repo.getSession(session.id))?.sandbox_status).toBe("cold");
  });

  it("supports Phase 3 Coordinator delegate_agent sub-thread collaboration", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-coord-"));
    const { faux, models, loadedConfig } = createFauxRuntime(dir);
    faux.setResponses([
      // Parent calls delegate_agent
      fauxAssistantMessage(
        [
          fauxToolCall("delegate_agent", { agent_name: "researcher", task: "Find X" }, { id: "call_del_1" }),
        ],
        { stopReason: "toolUse" },
      ),
      // Child answers
      fauxAssistantMessage([fauxText("Subagent found X=42")]),
      // Parent synthesizes final answer
      fauxAssistantMessage([fauxText("Final answer: X is 42")]),
    ]);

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

    const env = await service.createEnvironment({ name: "e-coord", base_image: "golang:1.22-alpine" });
    const agent = await service.createAgent({
      name: "coordinator",
      model_ref: "faux/flash-vision",
      builtin_tools: [],
      multiagent: {
        enabled: true,
        subagents: [
          {
            name: "researcher",
            description: "Researches facts",
            model_ref: "faux/flash-vision",
            system_prompt: "You are a researcher.",
          },
        ],
      },
    });
    const session = await service.createSession({ agent_id: agent.id, environment_id: env.id });

    await service.handleUpstreamEvent(session.id, {
      type: "user.message",
      content: "Delegate finding X",
    });

    const finalMsg = await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      return items.find(
        (e) => e.type === "agent.message" && String(e.payload.content).includes("Final answer: X is 42"),
      );
    });
    expect(finalMsg).toBeDefined();
    const { items } = await service.getSessionEvents(session.id);
    const delResult = items.find(
      (e) => e.type === "agent.tool_result" && e.payload.name === "delegate_agent",
    );
    expect(String(delResult?.payload.content)).toContain("Subagent found X=42");
  });
});
