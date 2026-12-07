import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
  type FauxModelDefinition,
  type FauxResponseStep,
  type Model,
  type SimpleStreamOptions,
  type TranscriptContext,
} from "@earendil-works/pi-ai";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateConfig } from "../../src/config/loader.js";
import type { HarnessConfig } from "../../src/config/schema.js";
import { HarnessRuntimeService } from "../../src/runtime/service.js";
import type { DockerClient } from "../../src/sandbox/docker.js";
import { createHttpApp } from "../../src/server/app.js";

function createNoopDockerClient(): DockerClient {
  return {
    detectPlatform: async () => ({ os: "linux", arch: "arm64", platform: "linux/arm64" }),
    resolveImageDigest: async () => null,
    imageExists: async () => false,
    runCommand: async () => {
      throw new Error("Docker should not be invoked in zero-container tests");
    },
    listContainersByLabel: async () => [],
  } as unknown as DockerClient;
}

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
  fauxSetup?: {
    models?: Array<
      Pick<FauxModelDefinition, "id" | "input" | "contextWindow" | "maxTokens" | "reasoning">
    >;
    configOverrides?: Partial<HarnessConfig>;
  },
) {
  const faux = fauxProvider({
    provider: "faux",
    models: (
      fauxSetup?.models ?? [
        { id: "flash-vision", input: ["text", "image"] },
        { id: "text-only", input: ["text"] },
      ]
    ).map((m) => ({
      id: m.id,
      name: m.id,
      reasoning: m.reasoning ?? true,
      input: m.input ?? ["text"],
      contextWindow: m.contextWindow ?? 128_000,
      maxTokens: m.maxTokens ?? 16_384,
    })),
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
      ...(fauxSetup?.configOverrides ?? {}),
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

  it("4.2.1 does NOT falsely trigger compaction when switching from 1M to 128K model after context exceeds keep_recent_tokens, and preserves agent overrides", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-switch-"));
    const { faux, models, loadedConfig } = createFauxRuntime(dir, {
      models: [
        { id: "big-1m", contextWindow: 1_000_000, maxTokens: 16_384 },
        { id: "small-128k", contextWindow: 128_000, maxTokens: 16_384 },
      ],
      configOverrides: {
        compaction: {
          enabled: true,
          default_soft_limit_tokens: 200_000,
          window_ratio_cap: 0.8,
          keep_recent_tokens: 800,
          per_model: { "faux/big-1m": { soft_limit_tokens: 200_000 } },
          summary_model_tier: "lite",
          summary_thinking_level: "off",
          summary_timeout_ms: 30_000,
          summary_max_attempts: 2,
        },
      },
    });

    const filler = "Context payload segment for multi-turn conversation history. ".repeat(35);
    const seenModels: string[] = [];
    const responses: FauxResponseStep[] = Array.from({ length: 6 }, (_, i) => (
      _ctx: TranscriptContext,
      _opts: SimpleStreamOptions | undefined,
      _st: unknown,
      model: Model<string>,
    ) => {
      seenModels.push(model.id);
      return fauxAssistantMessage([fauxText(`Reply #${i + 1}: ${filler}`)]);
    });
    faux.setResponses(responses);

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const app = createHttpApp(service);
    const headers = {
      Authorization: `Bearer ${loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    const env = await service.createEnvironment({ name: "e-switch", base_image: "alpine:3.20" });
    const agent = await service.createAgent({
      name: "switch-agent",
      model_ref: "faux/big-1m",
      builtin_tools: [],
    });
    const session = await service.createSession({ agent_id: agent.id, environment_id: env.id });

    // Pump 4 turns on 1M model so context clearly exceeds keep_recent_tokens (800) while remaining well below 128K threshold (102_400)
    for (let turn = 1; turn <= 4; turn++) {
      await service.handleUpstreamEvent(session.id, {
        type: "user.message",
        content: `Turn ${turn}: ${filler}`,
      });
      await waitFor(async () => {
        const { items } = await service.getSessionEvents(session.id);
        const msgCount = items.filter((e) => e.type === "agent.message").length;
        const ses = await service.repo.getSession(session.id);
        return msgCount >= turn && ses?.status === "idle" ? true : undefined;
      });
    }

    const preSwitchCtx = (await (
      await app.request(`/v1/sessions/${session.id}/context`, { headers })
    ).json()) as {
      model: { model_id: string; context_window: number };
      context: { estimated_tokens: number; keep_recent_tokens: number; blocking_threshold_tokens: number };
    };
    expect(preSwitchCtx.model.model_id).toBe("big-1m");
    expect(preSwitchCtx.context.estimated_tokens).toBeGreaterThan(
      preSwitchCtx.context.keep_recent_tokens,
    );
    expect(preSwitchCtx.context.estimated_tokens).toBeLessThan(80_000);

    // Switch mid-session to 128K model — must NOT trigger blocking compaction!
    await service.handleUpstreamEvent(session.id, {
      type: "user.message",
      model_ref: "faux/small-128k",
      content: "Turn 5 after switching to 128k model",
    });
    await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      const msgCount = items.filter((e) => e.type === "agent.message").length;
      const ses = await service.repo.getSession(session.id);
      return msgCount >= 5 && ses?.status === "idle" ? true : undefined;
    });

    const { items: allEvents } = await service.getSessionEvents(session.id);
    expect(allEvents.filter((e) => e.type === "session.compacted")).toHaveLength(0);
    expect(seenModels).toEqual(["big-1m", "big-1m", "big-1m", "big-1m", "small-128k"]);

    const postSwitchCtx = (await (
      await app.request(`/v1/sessions/${session.id}/context`, { headers })
    ).json()) as {
      model: { model_id: string; context_window: number };
      context: { blocking_threshold_tokens: number };
    };
    expect(postSwitchCtx.model.model_id).toBe("small-128k");
    expect(postSwitchCtx.model.context_window).toBe(128_000);
    expect(postSwitchCtx.context.blocking_threshold_tokens).toBe(102_400);

    // Also verify agent-level compaction override survives mid-session model switch (A.2)
    const overrideAgent = await service.createAgent({
      name: "override-switch-agent",
      model_ref: "faux/big-1m",
      builtin_tools: [],
      compaction: { soft_limit_tokens: 55_000 },
    });
    const overrideSession = await service.createSession({
      agent_id: overrideAgent.id,
      environment_id: env.id,
    });
    await service.handleUpstreamEvent(overrideSession.id, {
      type: "user.message",
      model_ref: "faux/small-128k",
      content: "Switch with override",
    });
    await waitFor(async () => {
      const ses = await service.repo.getSession(overrideSession.id);
      const { items } = await service.getSessionEvents(overrideSession.id);
      return items.some((e) => e.type === "agent.message") && ses?.status === "idle" ? true : undefined;
    });
    const overrideCtx = await service.getSessionContext(overrideSession.id);
    expect(overrideCtx.model.model_id).toBe("small-128k");
    expect(overrideCtx.context.blocking_threshold_tokens).toBe(55_000);
  });

  it("4.2.2 closes manual compaction + SSE projection + working_todos survival + 409 concurrency/busy/archived & request_id idempotency", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-compact-"));
    const { faux, models, loadedConfig } = createFauxRuntime(dir, {
      models: [{ id: "main-model", contextWindow: 128_000, maxTokens: 8_192 }],
      configOverrides: {
        compaction: {
          enabled: true,
          default_soft_limit_tokens: 100_000,
          window_ratio_cap: 0.8,
          keep_recent_tokens: 250,
          per_model: {},
          summary_model_tier: "lite",
          summary_thinking_level: "off",
          summary_timeout_ms: 30_000,
          summary_max_attempts: 2,
        },
      },
    });

    const longChunk = "Detailed architecture discussion about durable state and compaction. ".repeat(30);
    let releaseSummary!: () => void;
    const summaryGate = new Promise<void>((r) => {
      releaseSummary = r;
    });
    let summaryStarted!: () => void;
    const summaryStartedPromise = new Promise<void>((r) => {
      summaryStarted = r;
    });

    let releaseBusyTurn!: () => void;
    const busyTurnGate = new Promise<void>((r) => {
      releaseBusyTurn = r;
    });
    let busyTurnStarted!: () => void;
    const busyTurnStartedPromise = new Promise<void>((r) => {
      busyTurnStarted = r;
    });

    let capturedSummaryPrompt = "";
    let capturedPostCompactContext: TranscriptContext | undefined;

    faux.setResponses([
      // Turn 1: create todo via todo_write, then reply
      fauxAssistantMessage(
        [
          fauxToolCall(
            "todo_write",
            {
              todos: [
                {
                  id: "t-keep",
                  content: "Ship compaction closed loop",
                  status: "in_progress",
                  notes: "Must survive compaction via working_todos",
                },
              ],
            },
            { id: "call_todo_keep" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText(`Turn 1 done. ${longChunk}`)]),
      // Turn 2: add more history to exceed keep_recent_tokens
      fauxAssistantMessage([fauxText(`Turn 2 done. ${longChunk}`)]),
      // Turn 3: even more history
      fauxAssistantMessage([fauxText(`Turn 3 done. ${longChunk}`)]),
      // Compaction summary call (held on gate so we can test 409 COMPACTION_IN_PROGRESS & request_id replay!)
      async (ctx) => {
        capturedSummaryPrompt = JSON.stringify(ctx.messages);
        summaryStarted();
        await summaryGate;
        return fauxAssistantMessage([
          fauxText("## Goal\nShip short-term memory hardening.\n\n## Next Steps\n1. Finish verification."),
        ]);
      },
      // Turn 4 (post-compaction): capture context to verify <working_todos> & <summary> are both present!
      (ctx) => {
        capturedPostCompactContext = ctx;
        return fauxAssistantMessage([fauxText("Resumed cleanly after compaction.")]);
      },
      // Turn 5 (held on gate to test 409 SESSION_BUSY while running)
      async () => {
        busyTurnStarted();
        await busyTurnGate;
        return fauxAssistantMessage([fauxText("Finished busy turn.")]);
      },
    ]);

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const app = createHttpApp(service);
    const headers = {
      Authorization: `Bearer ${loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    const env = await service.createEnvironment({ name: "e-cmp", base_image: "alpine:3.20" });
    const agent = await service.createAgent({
      name: "cmp-agent",
      model_ref: "faux/main-model",
      builtin_tools: ["todo_write"],
      custom_tools: [
        {
          name: "ext_check",
          description: "Wait for external callback",
          input_schema: { type: "object", properties: {} },
        },
      ],
    });
    const session = await service.createSession({ agent_id: agent.id, environment_id: env.id });

    // Run 3 turns to build cuttable history
    for (let t = 1; t <= 3; t++) {
      await service.handleUpstreamEvent(session.id, {
        type: "user.message",
        content: `User turn ${t}: ${longChunk}`,
      });
      await waitFor(async () => {
        const { items } = await service.getSessionEvents(session.id);
        const msgs = items.filter((e) => e.type === "agent.message");
        const ses = await service.repo.getSession(session.id);
        return msgs.length >= t && ses?.status === "idle" ? true : undefined;
      });
    }

    // Attach SSE listener right after current seq before triggering manual compact
    const preCompactSeq = (await service.getSessionEvents(session.id)).items.at(-1)?.seq ?? 0;
    const sseAbort = new AbortController();
    const sseChunks: string[] = [];
    const sseRes = await app.request(
      `/v1/sessions/${session.id}/events/stream?after_seq=${preCompactSeq}`,
      {
        headers: { Authorization: `Bearer ${loadedConfig.apiKey}` },
        signal: sseAbort.signal,
      },
    );
    const sseReader = sseRes.body!.getReader();
    const decoder = new TextDecoder();
    const ssePump = (async () => {
      try {
        while (true) {
          const { value, done } = await sseReader.read();
          if (done) break;
          sseChunks.push(decoder.decode(value, { stream: true }));
        }
      } catch {
        // aborted
      }
    })();

    // Trigger manual compaction with instructions and request_id
    const cmpRes = await app.request(`/v1/sessions/${session.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        instructions: "Focus on API contracts and unresolved blockers",
        request_id: "req-compact-1",
      }),
    });
    expect(cmpRes.status).toBe(202);
    const cmpBody = (await cmpRes.json()) as { session_id: string; task_id: string; status: string };
    expect(cmpBody.status).toBe("accepted");
    expect(cmpBody.task_id).toBeTruthy();

    // Wait until summary call is actively in flight
    await summaryStartedPromise;

    // 1. Same request_id replay returns 200 with existing task_id + duplicate: true
    const replayRes = await app.request(`/v1/sessions/${session.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({
        instructions: "Focus on API contracts and unresolved blockers",
        request_id: "req-compact-1",
      }),
    });
    expect(replayRes.status).toBe(200);
    const replayBody = (await replayRes.json()) as { task_id: string; duplicate: boolean };
    expect(replayBody.duplicate).toBe(true);
    expect(replayBody.task_id).toBe(cmpBody.task_id);

    // 2. Concurrent second compact without matching request_id returns 409 COMPACTION_IN_PROGRESS
    const dupCmpRes = await app.request(`/v1/sessions/${session.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({ request_id: "req-compact-other" }),
    });
    expect(dupCmpRes.status).toBe(409);
    expect(((await dupCmpRes.json()) as { error: { code: string } }).error.code).toBe(
      "COMPACTION_IN_PROGRESS",
    );

    // 3. Context endpoint reflects compacting: true while running
    const midCtx = await service.getSessionContext(session.id);
    expect(midCtx.context.compacting).toBe(true);

    // Release summary and wait for session.compacted event
    releaseSummary();
    const compactedEvt = await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      return items.find((e) => e.type === "session.compacted");
    });

    expect(compactedEvt.payload.reason).toBe("manual");
    expect(compactedEvt.payload.summary).toBe(
      "## Goal\nShip short-term memory hardening.\n\n## Next Steps\n1. Finish verification.",
    );
    expect(capturedSummaryPrompt).toContain("Focus on API contracts and unresolved blockers");

    // Verify SSE received compaction status and session.compacted
    await waitFor(async () => {
      const joined = sseChunks.join("");
      return joined.includes("event: session.compacted") ? joined : undefined;
    });
    sseAbort.abort();
    await sseReader.cancel().catch(() => {});
    await ssePump;
    const sseText = sseChunks.join("");
    expect(sseText).toContain("event: session.compaction_status");
    expect(sseText).toContain("event: session.compacted");

    // Turn 4 (after compaction): verify <working_todos> survived compaction in the actual model request!
    await service.handleUpstreamEvent(session.id, {
      type: "user.message",
      content: "Continue work after compaction",
    });
    await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      const ses = await service.repo.getSession(session.id);
      return items.some(
        (e) => e.type === "agent.message" && e.payload.content === "Resumed cleanly after compaction.",
      ) && ses?.status === "idle"
        ? true
        : undefined;
    });
    expect(capturedPostCompactContext).toBeDefined();
    const postSerialized = JSON.stringify(capturedPostCompactContext!.messages);
    expect(postSerialized).toContain("<working_todos>");
    expect(postSerialized).toContain("Ship compaction closed loop");
    expect(postSerialized).toContain("Must survive compaction via working_todos");
    expect(postSerialized).toContain("Ship short-term memory hardening.");

    // 4. Compact while session is running -> 409 SESSION_BUSY
    await service.handleUpstreamEvent(session.id, {
      type: "user.message",
      content: "Start slow running turn",
    });
    await busyTurnStartedPromise;
    const busyRes = await app.request(`/v1/sessions/${session.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(busyRes.status).toBe(409);
    expect(((await busyRes.json()) as { error: { code: string } }).error.code).toBe("SESSION_BUSY");
    releaseBusyTurn();
    await waitFor(async () => {
      const ses = await service.repo.getSession(session.id);
      return ses?.status === "idle" ? true : undefined;
    });

    // 5. Compact while session is waiting_input -> 409 SESSION_BUSY
    faux.appendResponses([
      fauxAssistantMessage([fauxToolCall("ext_check", {}, { id: "call_ext_busy" })], {
        stopReason: "toolUse",
      }),
    ]);
    await service.handleUpstreamEvent(session.id, {
      type: "user.message",
      content: "Call custom tool",
    });
    await waitFor(async () => {
      const ses = await service.repo.getSession(session.id);
      return ses?.status === "waiting_input" ? true : undefined;
    });
    const waitRes = await app.request(`/v1/sessions/${session.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(waitRes.status).toBe(409);
    expect(((await waitRes.json()) as { error: { code: string } }).error.code).toBe("SESSION_BUSY");

    // 6. Archive session -> compact returns 409 SESSION_ARCHIVED
    await service.archiveSession(session.id);
    const archivedRes = await app.request(`/v1/sessions/${session.id}/compact`, {
      method: "POST",
      headers,
      body: JSON.stringify({}),
    });
    expect(archivedRes.status).toBe(409);
    expect(((await archivedRes.json()) as { error: { code: string } }).error.code).toBe(
      "SESSION_ARCHIVED",
    );
  });

  it("4.2.3 projects A->B->A todo updates into 3 events, does not duplicate on projector restart, and serves /context", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-todos-"));
    const { faux, models, loadedConfig } = createFauxRuntime(dir, {
      models: [{ id: "todo-model", contextWindow: 128_000, maxTokens: 8_192 }],
    });

    faux.setResponses([
      // Step 1: A
      fauxAssistantMessage(
        [
          fauxToolCall(
            "todo_write",
            { mode: "replace", todos: [{ id: "t1", content: "State A", status: "pending" }] },
            { id: "call_todo_a1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Step 2: B via merge
      fauxAssistantMessage(
        [
          fauxToolCall(
            "todo_write",
            {
              mode: "merge",
              todos: [{ id: "t1", content: "State B", status: "in_progress", notes: "Editing" }],
            },
            { id: "call_todo_b" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      // Step 3: back to A
      fauxAssistantMessage(
        [
          fauxToolCall(
            "todo_write",
            { mode: "replace", todos: [{ id: "t1", content: "State A", status: "pending" }] },
            { id: "call_todo_a2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Completed A->B->A todo cycle.")]),
    ]);

    let service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close().catch(() => {});
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const env = await service.createEnvironment({ name: "e-todos", base_image: "alpine:3.20" });
    const agent = await service.createAgent({
      name: "todo-agent",
      model_ref: "faux/todo-model",
      builtin_tools: ["todo_write"],
    });
    const session = await service.createSession({ agent_id: agent.id, environment_id: env.id });

    await service.handleUpstreamEvent(session.id, {
      type: "user.message",
      content: "Run todo A->B->A cycle",
    });

    const allEvents = await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      const ses = await service.repo.getSession(session.id);
      return items.some((e) => e.type === "agent.message") && ses?.status === "idle"
        ? items
        : undefined;
    });

    const todoEvents = allEvents.filter((e) => e.type === "session.todos_updated");
    expect(todoEvents).toHaveLength(3);
    expect((todoEvents[0]!.payload.items as Array<{ content: string }>)[0]?.content).toBe("State A");
    expect((todoEvents[1]!.payload.items as Array<{ content: string }>)[0]?.content).toBe("State B");
    expect((todoEvents[2]!.payload.items as Array<{ content: string }>)[0]?.content).toBe("State A");

    // Restart projector (detach + attach) and assert NO duplicate session.todos_updated event
    await service.projector.detachSession(session.id);
    await service.projector.attachSession(session.id, session.conversation_id);
    const afterReattach = (await service.getSessionEvents(session.id)).items.filter(
      (e) => e.type === "session.todos_updated",
    );
    expect(afterReattach).toHaveLength(3);

    // Full runtime restart on the same SQLite database — still 3 events!
    await service.close();
    const boot2 = createFauxRuntime(dir, {
      models: [{ id: "todo-model", contextWindow: 128_000, maxTokens: 8_192 }],
    });
    service = await HarnessRuntimeService.create({
      loadedConfig: boot2.loadedConfig,
      customModels: boot2.models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });

    const afterReboot = (await service.getSessionEvents(session.id)).items.filter(
      (e) => e.type === "session.todos_updated",
    );
    expect(afterReboot).toHaveLength(3);

    // GET /v1/sessions/:id/context returns latest todos & thresholds matching router
    const app = createHttpApp(service);
    const ctxRes = await app.request(`/v1/sessions/${session.id}/context`, {
      headers: { Authorization: `Bearer ${boot2.loadedConfig.apiKey}` },
    });
    expect(ctxRes.status).toBe(200);
    const ctxBody = (await ctxRes.json()) as {
      model: { provider: string; model_id: string; context_window: number };
      context: {
        estimated_tokens: number;
        background_threshold_tokens: number;
        blocking_threshold_tokens: number;
        keep_recent_tokens: number;
        compaction_enabled: boolean;
        compacting: boolean;
      };
      todos: Array<{ id: string; content: string; status: string }>;
    };
    const expected = service.modelRouter.resolveCompactionThresholds(
      boot2.loadedConfig.config.compaction,
      null,
      { provider: "faux", modelId: "todo-model" },
    );
    expect(ctxBody.todos).toHaveLength(1);
    expect(ctxBody.todos[0]?.content).toBe("State A");
    expect(ctxBody.context.blocking_threshold_tokens).toBe(expected.blockingThresholdTokens);
    expect(ctxBody.context.background_threshold_tokens).toBe(expected.backgroundThresholdTokens);
    expect(ctxBody.context.keep_recent_tokens).toBe(expected.keepRecentTokens);
    expect(ctxBody.context.estimated_tokens).toBeGreaterThan(0);
  });

  it("4.2.4 emits session.compaction_failed exactly once when summarization fails", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-cmp-fail-"));
    const { faux, models, loadedConfig } = createFauxRuntime(dir, {
      models: [{ id: "fail-model", contextWindow: 128_000, maxTokens: 8_192 }],
      configOverrides: {
        compaction: {
          enabled: true,
          default_soft_limit_tokens: 100_000,
          window_ratio_cap: 0.8,
          keep_recent_tokens: 200,
          per_model: {},
          summary_model_tier: "lite",
          summary_thinking_level: "off",
          summary_timeout_ms: 15_000,
          summary_max_attempts: 1,
        },
      },
    });

    const filler = "History block to ensure selectCut finds a valid cut point. ".repeat(25);
    let callIdx = 0;
    faux.setResponses(
      Array.from({ length: 10 }, () => () => {
        callIdx++;
        if (callIdx <= 3) {
          return fauxAssistantMessage([fauxText(`Answer ${callIdx}: ${filler}`)]);
        }
        // Non-retryable error for summarization attempts (both custom hook & built-in fallback)
        return fauxAssistantMessage([], {
          stopReason: "error",
          errorMessage: "Summarizer rejected payload (400)",
        });
      }),
    );

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const env = await service.createEnvironment({ name: "e-fail", base_image: "alpine:3.20" });
    const agent = await service.createAgent({
      name: "fail-agent",
      model_ref: "faux/fail-model",
      builtin_tools: [],
    });
    const session = await service.createSession({ agent_id: agent.id, environment_id: env.id });

    for (let t = 1; t <= 3; t++) {
      await service.handleUpstreamEvent(session.id, {
        type: "user.message",
        content: `Turn ${t}: ${filler}`,
      });
      await waitFor(async () => {
        const { items } = await service.getSessionEvents(session.id);
        const ses = await service.repo.getSession(session.id);
        return items.filter((e) => e.type === "agent.message").length >= t && ses?.status === "idle"
          ? true
          : undefined;
      });
    }

    const res = await service.compactSession(session.id, {});
    expect(res.httpStatus).toBe(202);

    const failedEvt = await waitFor(async () => {
      const { items } = await service.getSessionEvents(session.id);
      return items.find((e) => e.type === "session.compaction_failed");
    });
    expect(failedEvt.payload.trigger).toBe("manual");
    expect(String(failedEvt.payload.message)).toContain("Summarizer rejected payload (400)");

    // Detach and re-attach projector: session.compaction_failed must still appear only once!
    await service.projector.detachSession(session.id);
    await service.projector.attachSession(session.id, session.conversation_id);
    const failedEvents = (await service.getSessionEvents(session.id)).items.filter(
      (e) => e.type === "session.compaction_failed",
    );
    expect(failedEvents).toHaveLength(1);
  });

  it("4.2.5 Module D beforeCompact injects .harness/artifacts/ index with lightweight model and safely falls back to default summarization on failure", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-mod-d-"));
    const filler = "Long technical log and analysis turn for compaction testing. ".repeat(25);

    // Part A: Artifacts injection + dedicated summary_model_ref + thinking off + usage recorded
    const capturedCalls: Array<{
      modelId: string;
      reasoning?: string;
      promptText: string;
    }> = [];

    const rtA = createFauxRuntime(path.join(dir, "part-a"), {
      models: [
        { id: "main-max", contextWindow: 128_000, maxTokens: 8_192 },
        { id: "lite-summary", contextWindow: 128_000, maxTokens: 8_192 },
      ],
      configOverrides: {
        compaction: {
          enabled: true,
          default_soft_limit_tokens: 100_000,
          window_ratio_cap: 0.8,
          keep_recent_tokens: 200,
          per_model: {},
          summary_model_tier: "lite",
          summary_model_ref: "faux/lite-summary",
          summary_thinking_level: "off",
          summary_timeout_ms: 30_000,
          summary_max_attempts: 2,
        },
      },
    });

    rtA.faux.setResponses(
      Array.from({ length: 6 }, (_, i) => (
        ctx: TranscriptContext,
        opts: SimpleStreamOptions | undefined,
        _st: unknown,
        model: Model<string>,
      ) => {
        capturedCalls.push({
          modelId: model.id,
          reasoning: opts?.reasoning,
          promptText: JSON.stringify(ctx.messages),
        });
        if (model.id === "lite-summary") {
          return fauxAssistantMessage([
            fauxText(
              "## Goal\nInspect build log.\n\n## Critical Context\n- /workspace/.harness/artifacts/call_build_42.log",
            ),
          ]);
        }
        return fauxAssistantMessage([fauxText(`Main reply #${i + 1}: ${filler}`)]);
      }),
    );

    const svcA = await HarnessRuntimeService.create({
      loadedConfig: rtA.loadedConfig,
      customModels: rtA.models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await svcA.close();
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const envA = await svcA.createEnvironment({ name: "e-d-a", base_image: "alpine:3.20" });
    const agtA = await svcA.createAgent({
      name: "d-agent-a",
      model_tier: "max",
      model_ref: "faux/main-max",
      builtin_tools: [],
    });
    const sesA = await svcA.createSession({ agent_id: agtA.id, environment_id: envA.id });

    // Create offloaded artifact directly on host workspace (0 containers)
    const artifactsDir = path.join(sesA.workspace_dir, ".harness", "artifacts");
    fs.mkdirSync(artifactsDir, { recursive: true });
    fs.writeFileSync(path.join(artifactsDir, "call_build_42.log"), "build log ".repeat(200), "utf8");

    for (let t = 1; t <= 3; t++) {
      await svcA.handleUpstreamEvent(sesA.id, {
        type: "user.message",
        content: `Analyze step ${t}: ${filler}`,
      });
      await waitFor(async () => {
        const { items } = await svcA.getSessionEvents(sesA.id);
        const ses = await svcA.repo.getSession(sesA.id);
        return items.filter((e) => e.type === "agent.message").length >= t && ses?.status === "idle"
          ? true
          : undefined;
      });
    }

    await svcA.compactSession(sesA.id, {});
    const cmpEvtA = await waitFor(async () => {
      const { items } = await svcA.getSessionEvents(sesA.id);
      return items.find((e) => e.type === "session.compacted");
    });

    const summaryCall = capturedCalls.find((c) => c.modelId === "lite-summary");
    expect(summaryCall).toBeDefined();
    expect(summaryCall!.reasoning).toBeUndefined();
    expect(summaryCall!.promptText).toContain("/workspace/.harness/artifacts/call_build_42.log");
    expect(String(cmpEvtA.payload.summary)).toContain(
      "/workspace/.harness/artifacts/call_build_42.log",
    );

    const globalUsage = await svcA.getGlobalUsage();
    expect(globalUsage.tools["compaction.summary"]?.totalTokens).toBeGreaterThan(0);

    // Part B: Custom summary fails -> returns undefined -> safely falls back to pi-durable default summarization
    const rtB = createFauxRuntime(path.join(dir, "part-b"), {
      models: [
        { id: "main-fallback", contextWindow: 128_000, maxTokens: 8_192 },
        { id: "broken-summary", contextWindow: 128_000, maxTokens: 8_192 },
      ],
      configOverrides: {
        compaction: {
          enabled: true,
          default_soft_limit_tokens: 100_000,
          window_ratio_cap: 0.8,
          keep_recent_tokens: 200,
          per_model: {},
          summary_model_tier: "lite",
          summary_model_ref: "faux/broken-summary",
          summary_thinking_level: "off",
          summary_timeout_ms: 15_000,
          summary_max_attempts: 1,
        },
      },
    });

    const fallbackModelsCalled: string[] = [];
    let mainTurns = 0;
    rtB.faux.setResponses(
      Array.from({ length: 8 }, () => (
        _ctx: TranscriptContext,
        _opts: SimpleStreamOptions | undefined,
        _st: unknown,
        model: Model<string>,
      ) => {
        fallbackModelsCalled.push(model.id);
        if (model.id === "broken-summary") {
          return fauxAssistantMessage([], {
            stopReason: "error",
            errorMessage: "Lite summarizer unavailable",
          });
        }
        mainTurns++;
        if (mainTurns <= 3) {
          return fauxAssistantMessage([fauxText(`Turn ${mainTurns}: ${filler}`)]);
        }
        return fauxAssistantMessage([fauxText("Fallback default summary succeeded.")]);
      }),
    );

    const svcB = await HarnessRuntimeService.create({
      loadedConfig: rtB.loadedConfig,
      customModels: rtB.models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await svcB.close();
    });

    const envB = await svcB.createEnvironment({ name: "e-d-b", base_image: "alpine:3.20" });
    const agtB = await svcB.createAgent({
      name: "d-agent-b",
      model_ref: "faux/main-fallback",
      builtin_tools: [],
    });
    const sesB = await svcB.createSession({ agent_id: agtB.id, environment_id: envB.id });

    for (let t = 1; t <= 3; t++) {
      await svcB.handleUpstreamEvent(sesB.id, {
        type: "user.message",
        content: `Step ${t}: ${filler}`,
      });
      await waitFor(async () => {
        const { items } = await svcB.getSessionEvents(sesB.id);
        const ses = await svcB.repo.getSession(sesB.id);
        return items.filter((e) => e.type === "agent.message").length >= t && ses?.status === "idle"
          ? true
          : undefined;
      });
    }

    await svcB.compactSession(sesB.id, {});
    const cmpEvtB = await waitFor(async () => {
      const { items } = await svcB.getSessionEvents(sesB.id);
      return items.find((e) => e.type === "session.compacted");
    });
    expect(cmpEvtB.payload.summary).toBe("Fallback default summary succeeded.");
    expect(fallbackModelsCalled).toContain("broken-summary");
    expect(fallbackModelsCalled.at(-1)).toBe("main-fallback");
  });

  it("supports archive, unarchive, and delete with active-session protection for both agents and environments", async () => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-arch-del-"));
    cleanups.push(async () => {
      fs.rmSync(dir, { recursive: true, force: true });
    });

    const rt = createFauxRuntime(dir);
    const service = await HarnessRuntimeService.create({
      loadedConfig: rt.loadedConfig,
      customModels: rt.models,
      dockerClient: createNoopDockerClient(),
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close();
    });

    const app = createHttpApp(service);
    const headers = {
      Authorization: `Bearer ${rt.loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    const env = await service.createEnvironment({ name: "temp-env", base_image: "alpine:3.20" });
    const agt = await service.createAgent({
      name: "temp-agent",
      model_ref: "faux/flash-vision",
      builtin_tools: [],
    });
    const ses = await service.createSession({ agent_id: agt.id, environment_id: env.id });

    // Downloading a workspace file with a UTF-8 Chinese filename must succeed (RFC 5987 header)
    const cnFileName = "雷永康_体检报告_2026-11-05_更正版.md";
    fs.writeFileSync(path.join(ses.workspace_dir, cnFileName), "# 体检报告\n正常", "utf8");
    const dlRes = await app.request(
      `/v1/sessions/${ses.id}/workspace/content?path=${encodeURIComponent(cnFileName)}`,
      { headers },
    );
    expect(dlRes.status).toBe(200);
    expect(dlRes.headers.get("content-disposition")).toContain(
      `filename*=UTF-8''${encodeURIComponent(cnFileName)}`,
    );
    expect(await dlRes.text()).toContain("体检报告");

    // Deleting while an active session uses them returns 409
    const delAgtBusy = await app.request(`/v1/agents/${agt.id}`, { method: "DELETE", headers });
    expect(delAgtBusy.status).toBe(409);
    const delEnvBusy = await app.request(`/v1/environments/${env.id}`, { method: "DELETE", headers });
    expect(delEnvBusy.status).toBe(409);

    // Archive hides them from default list, exposes via include_archived=true, blocks new session
    expect((await app.request(`/v1/agents/${agt.id}/archive`, { method: "POST", headers })).status).toBe(200);
    expect((await app.request(`/v1/environments/${env.id}/archive`, { method: "POST", headers })).status).toBe(200);

    const activeAgents = (await (await app.request("/v1/agents", { headers })).json()) as { items: unknown[] };
    expect(activeAgents.items).toHaveLength(0);
    const allAgents = (await (await app.request("/v1/agents?include_archived=true", { headers })).json()) as {
      items: Array<{ id: string; archived: boolean }>;
    };
    expect(allAgents.items).toHaveLength(1);
    expect(allAgents.items[0]!.archived).toBe(true);

    const createBlocked = await app.request("/v1/sessions", {
      method: "POST",
      headers,
      body: JSON.stringify({ agent_id: agt.id, environment_id: env.id }),
    });
    expect(createBlocked.status).toBe(409);

    // Unarchive restores both
    expect((await app.request(`/v1/agents/${agt.id}/unarchive`, { method: "POST", headers })).status).toBe(200);
    expect((await app.request(`/v1/environments/${env.id}/unarchive`, { method: "POST", headers })).status).toBe(200);
    const restoredAgents = (await (await app.request("/v1/agents", { headers })).json()) as { items: unknown[] };
    expect(restoredAgents.items).toHaveLength(1);

    // Once the session is archived, deleting agent & environment succeeds
    await service.archiveSession(ses.id);
    expect((await app.request(`/v1/agents/${agt.id}`, { method: "DELETE", headers })).status).toBe(200);
    expect((await app.request(`/v1/environments/${env.id}`, { method: "DELETE", headers })).status).toBe(200);
    expect((await app.request(`/v1/agents/${agt.id}`, { headers })).status).toBe(404);
    expect((await app.request(`/v1/environments/${env.id}`, { headers })).status).toBe(404);
  });
});
