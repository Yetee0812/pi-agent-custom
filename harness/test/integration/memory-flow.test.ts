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
import { MEMORY_TOOL_NAMES } from "../../src/memory/context-section.js";
import { HarnessRuntimeService } from "../../src/runtime/service.js";
import type { DockerClient } from "../../src/sandbox/docker.js";
import { createHttpApp } from "../../src/server/app.js";

function createNoopDockerClient(): DockerClient {
  return {
    detectPlatform: async () => ({ os: "linux", arch: "arm64", platform: "linux/arm64" }),
    resolveImageDigest: async () => null,
    imageExists: async () => false,
    runCommand: async () => {
      throw new Error("Docker must NOT be invoked for zero-container memory tools!");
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

function createMockMemoryFetch() {
  const graphEpisodes: Array<{ uuid: string; payload: Record<string, unknown> }> = [];
  const deletedEpisodeUuids: string[] = [];
  let rebuildCalls = 0;
  let graphOnline = true;

  const fetchImpl: typeof fetch = async (input, init) => {
    const url = String(input);
    const method = init?.method ?? "GET";

    if (!graphOnline) {
      return new Response("graph offline", { status: 503 });
    }

    if (url.endsWith("/health")) {
      return new Response(
        JSON.stringify({
          status: "ok",
          graph_ready: true,
          backend: "falkordb",
          database: "family_main",
          group_id: "family_main",
          embedding_model: "text-embedding-3-large",
          embedding_dim: 1536,
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.endsWith("/v1/episodes") && method === "POST") {
      const body = JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>;
      const uuid = `ep_mock_${graphEpisodes.length + 1}`;
      graphEpisodes.push({ uuid, payload: body });
      return new Response(
        JSON.stringify({ episode_uuid: uuid, nodes_count: 1, edges_count: 1, edges: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.includes("/v1/episodes/") && method === "DELETE") {
      const uuid = decodeURIComponent(url.split("/v1/episodes/")[1]!);
      deletedEpisodeUuids.push(uuid);
      return new Response(JSON.stringify({ episode_uuid: uuid, deleted: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    }

    if (url.endsWith("/v1/search") && method === "POST") {
      return new Response(
        JSON.stringify({
          query: "爸爸",
          group_id: "family_main",
          count: 1,
          results: [
            {
              uuid: "edge_graph_1",
              name: "PREFERS",
              fact: "张建国平时喜欢喝淡绿茶",
              source_node_uuid: "n1",
              target_node_uuid: "n2",
              valid_at: "2026-12-01T00:00:00Z",
              invalid_at: null,
              created_at: "2026-12-01T00:00:00Z",
              expired_at: null,
              episodes: ["ep_mock_1"],
              attributes: {},
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.includes("/v1/graph/overview") && method === "GET") {
      return new Response(
        JSON.stringify({
          group_id: "family_main",
          nodes: [],
          edges: [
            {
              uuid: "edge_graph_1",
              name: "PREFERS",
              fact: "张建国平时喜欢喝淡绿茶",
              source_name: "张建国",
              target_name: "淡绿茶",
            },
          ],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    if (url.endsWith("/v1/admin/rebuild") && method === "POST") {
      rebuildCalls++;
      const body = JSON.parse(String(init?.body ?? "{}")) as { episodes?: unknown[] };
      const count = body.episodes?.length ?? 0;
      return new Response(
        JSON.stringify({
          group_id: "family_main",
          total: count,
          ingested_count: count,
          failed_count: 0,
          ingested: [],
          failed: [],
        }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    }

    return new Response("not found", { status: 404 });
  };

  return {
    fetchImpl,
    graphEpisodes,
    deletedEpisodeUuids,
    getRebuildCalls: () => rebuildCalls,
    setOnline: (v: boolean) => {
      graphOnline = v;
    },
  };
}

describe("Family Long-Term Memory v2 Integration (Direct Write, Scribe Sub-Agent, Archive/Delete Flush & Dreaming)", () => {
  it("Phase 1: mounts all 7 memory_* tools + family_context by default, runs 0 idle LLM calls, supports memory_remember (+ health downgrade) & memory_propose + Outbox + Revert + Rebuild", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "family-mem-v2-p1-"));
    const mockGraph = createMockMemoryFetch();

    const faux = fauxProvider({
      provider: "faux",
      models: [
        {
          id: "main-vision",
          name: "main-vision",
          reasoning: false,
          input: ["text", "image"],
          contextWindow: 128_000,
          maxTokens: 8_192,
        },
        {
          id: "lite-scribe",
          name: "lite-scribe",
          reasoning: false,
          input: ["text"],
          contextWindow: 64_000,
          maxTokens: 4_096,
        },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const loadedConfig = loadOrCreateConfig({
      dataDir,
      overrides: {
        memory: {
          enabled: true,
          service_url: "http://127.0.0.1:8100",
          service_token: "secret-memory-token",
          request_timeout_ms: 5_000,
          scribe_on_compact: true,
          scribe_on_archive: true,
          scribe_model_tier: "lite",
          scribe_model_ref: "faux/lite-scribe",
          auto_commit_l0: true,
          l0_confidence_threshold: 0.85,
          outbox_poll_interval_ms: 60_000,
          max_context_tokens: 800,
          dreaming_enabled: false,
        },
      },
    });

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      memoryFetch: mockGraph.fetchImpl,
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const app = createHttpApp(service);
    const authHeaders = {
      Authorization: `Bearer ${loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    // Seed father entity + existing 5mg medication redline fact
    const father = await service.memoryRepo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
      aliases: ["爸", "老爸"],
    });
    await service.memoryRepo.upsertFact({
      entity_id: father.id,
      domain: "health",
      category: "medication",
      fact_key: "med:amlodipine",
      summary: "氨氯地平 5mg 每日一次（早餐后）",
      payload: { dosage: "5mg", frequency: "每日一次" },
      is_redline: true,
      valid_from: "2025-01-01",
    });

    // Upload a lab report image for multimodal file_id traceability
    const fileRes = await app.request("/v1/files", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        filename: "father-bp-report.png",
        mime_type: "image/png",
        content_base64: Buffer.from("fake-png-bytes").toString("base64"),
      }),
    });
    expect(fileRes.status).toBe(201);
    const uploadedFile = (await fileRes.json()) as { id: string };

    // Create default agent WITHOUT specifying builtin_tools -> must inherit all 7 memory_* tools!
    const env = await service.createEnvironment({ name: "family-env" });
    const defaultAgent = await service.createAgent({
      name: "family-default-agent",
      model_ref: "faux/main-vision",
    });
    const session = await service.createSession({
      agent_id: defaultAgent.id,
      environment_id: env.id,
    });

    // Verify pi-durable conversation actually received all 7 memory_* tools
    const conv = await service.harness.conversation(Number(session.conversation_id) as never, {
      abortSignal: undefined,
    } as never);
    const resolvedAgent = await conv!.agent({ abortSignal: undefined } as never);
    const mountedToolNames = new Set(resolvedAgent.tools.map((t) => t.name));
    for (const toolName of MEMORY_TOOL_NAMES) {
      expect(mountedToolNames.has(toolName)).toBe(true);
    }

    // Verify a coding agent that explicitly omits memory_* tools does NOT get them
    const codingAgent = await service.createAgent({
      name: "pure-coding-agent",
      model_ref: "faux/main-vision",
      builtin_tools: ["bash", "read", "write"],
    });
    const codingSession = await service.createSession({
      agent_id: codingAgent.id,
      environment_id: env.id,
    });
    expect(await service.isSessionMemoryEnabled(codingSession.id)).toBe(false);
    expect(await service.isSessionMemoryEnabled(session.id)).toBe(true);

    // Script main agent direct-write tool calls (Layer 1):
    // Turn 1: memory_recall + memory_remember (L0 family_life) + memory_remember (misclassified health -> server downgrade to L1!) + memory_propose (conflict med + metric + reminder)
    // Turn 2: final reply to user
    // Notice we only provide 2 responses; if v1 idle auto-distill still existed, it would fail or fire a 3rd LLM call!
    faux.setResponses([
      fauxAssistantMessage(
        [
          fauxToolCall("memory_recall", { query: "爸爸降压药", entity: "爸爸" }),
          fauxToolCall("memory_remember", {
            domain: "family_life",
            summary: "张建国最近喜欢晚饭后散步半小时",
            member: "爸爸",
            confidence: 0.94,
          }),
          fauxToolCall("memory_remember", {
            domain: "health",
            summary: "爸爸最近偶有轻微头晕",
            member: "爸爸",
            confidence: 0.95,
          }),
          fauxToolCall("memory_propose", {
            proposals: [
              {
                kind: "fact",
                action: "update",
                domain: "health",
                title: "爸爸降压药剂量调整",
                summary: "氨氯地平 10mg 每日一次（早餐后）",
                member: "老爸",
                confidence: 0.95,
                payload_json: JSON.stringify({
                  category: "medication",
                  fact_key: "med:amlodipine",
                  dosage: "10mg",
                  is_redline: true,
                  source_file_ids: [uploadedFile.id],
                }),
              },
              {
                kind: "metric",
                action: "create",
                domain: "health",
                title: "爸爸收缩压记录",
                summary: "今日早测收缩压 146 mmHg（偏高）",
                member: "爸爸",
                confidence: 0.96,
                payload_json: JSON.stringify({
                  metric_key: "bp_systolic",
                  metric_label: "收缩压",
                  value_num: 146,
                  unit: "mmHg",
                  ref_low: 90,
                  ref_high: 139,
                  measured_at: "2026-12-03",
                  file_id: uploadedFile.id,
                }),
              },
              {
                kind: "reminder",
                action: "create",
                domain: "health",
                title: "爸爸心内科复查血压",
                summary: "两周后复查血压和肾功能",
                member: "爸爸",
                confidence: 0.92,
                payload_json: JSON.stringify({
                  due_at: "2026-12-17",
                  notes: "携带本次血压记录表",
                }),
              },
            ],
          }),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxText("好的，已查阅爸爸之前的氨氯地平 5mg 用药记录，并已整理本次调整、血压数值与复查提醒。"),
      ]),
    ]);

    const msgRes = await app.request(`/v1/sessions/${session.id}/events`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        type: "user.message",
        content:
          "爸爸今天把氨氯地平改成 10mg 了，刚测收缩压 146，偶有轻微头晕，医生让 12 月 17 日复查。另外他最近喜欢晚饭后散步半小时。",
        attachments: [
          {
            type: "image",
            file_id: uploadedFile.id,
            filename: "father-bp-report.png",
          },
        ],
      }),
    });
    expect(msgRes.status).toBe(202);

    // Wait for session to settle to idle
    await waitFor(async () => {
      const s = await service.repo.getSession(session.id);
      return s?.status === "idle" ? true : undefined;
    });

    // Wait briefly and verify ZERO background idle LLM calls happened (faux.state.callCount === 2)
    await new Promise((r) => setTimeout(r, 250));
    expect(faux.state.callCount).toBe(2);

    // Verify L0 auto-saved directly to Graphiti & is revertable
    const autoLogs = await service.memoryRepo.listAutoLogs({ session_id: session.id });
    expect(autoLogs).toHaveLength(1);
    expect(autoLogs[0]!.summary).toContain("晚饭后散步");
    expect(autoLogs[0]!.origin).toBe("agent");
    expect(autoLogs[0]!.graphiti_episode_id).toBe("ep_mock_1");

    // Verify L1 proposals: 3 from memory_propose + 1 downgraded from memory_remember(domain="health") = 4
    const proposals = await service.memoryRepo.listProposals({ session_id: session.id });
    expect(proposals).toHaveLength(4);
    expect(proposals.every((p) => p.origin === "agent")).toBe(true);
    expect(proposals.some((p) => p.summary.includes("轻微头晕") && p.domain === "health")).toBe(
      true,
    );

    const medProposal = proposals.find(
      (p) => p.kind === "fact" && p.summary.includes("氨氯地平 10mg"),
    )!;
    expect(medProposal.risk_level).toBe("L1_conflict");
    expect(["update", "supersede"]).toContain(medProposal.action);
    expect(medProposal.target_entity_id).toBe(father.id);
    expect(medProposal.existing_snapshot?.summary).toContain("5mg");

    // Approve all proposals via batch-resolve REST API
    const batchRes = await app.request("/v1/memory/proposals/batch-resolve", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        proposal_ids: proposals.map((p) => p.id),
        decision: "approve",
      }),
    });
    expect(batchRes.status).toBe(200);
    expect(((await batchRes.json()) as { count: number }).count).toBe(4);

    // Flush outbox to sync approved records to mock Graphiti
    await service.memoryOutbox.flushOnce(Date.now() + 1_000);
    expect((await service.memoryRepo.getOutboxStats()).synced).toBeGreaterThanOrEqual(4);
    expect(mockGraph.graphEpisodes.length).toBeGreaterThanOrEqual(5);

    // Verify SQLite authoritative state updated accurately
    const dossierRes = await app.request(`/v1/memory/entities/${father.id}/dossier`, {
      headers: authHeaders,
    });
    expect(dossierRes.status).toBe(200);
    const dossier = (await dossierRes.json()) as {
      active_facts: Array<{ summary: string }>;
      historical_facts: Array<{ summary: string; status: string }>;
      latest_metrics: Array<{ metric_key: string; value_num: number; file_id: string | null }>;
      active_reminders: Array<{ title: string }>;
      linked_file_ids: string[];
    };
    expect(dossier.active_facts.some((f) => f.summary.includes("10mg"))).toBe(true);
    expect(
      dossier.historical_facts.some((f) => f.summary.includes("5mg") && f.status === "superseded"),
    ).toBe(true);
    expect(dossier.latest_metrics[0]?.metric_key).toBe("bp_systolic");
    expect(dossier.latest_metrics[0]?.value_num).toBe(146);
    expect(dossier.latest_metrics[0]?.file_id).toBe(uploadedFile.id);
    expect(dossier.linked_file_ids).toContain(uploadedFile.id);
    expect(dossier.active_reminders.some((r) => r.title.includes("心内科复查"))).toBe(true);

    // Verify L0 one-click revert triggers DELETE /v1/episodes/{uuid} via Outbox
    const revertRes = await app.request(`/v1/memory/auto-logs/${autoLogs[0]!.id}/revert`, {
      method: "POST",
      headers: authHeaders,
    });
    expect(revertRes.status).toBe(200);
    await service.memoryOutbox.flushOnce(Date.now() + 1_000);
    expect(mockGraph.deletedEpisodeUuids).toContain("ep_mock_1");

    // Verify SSE event log contains memory lifecycle events
    const eventsRes = await app.request(`/v1/sessions/${session.id}/events?limit=100`, {
      headers: authHeaders,
    });
    const eventsBody = (await eventsRes.json()) as { items: Array<{ type: string }> };
    const types = new Set(eventsBody.items.map((e) => e.type));
    expect(types.has("memory.auto_saved")).toBe(true);
    expect(types.has("memory.proposals_created")).toBe(true);
    expect(types.has("memory.proposal_resolved")).toBe(true);
    expect(types.has("memory.auto_reverted")).toBe(true);

    // Verify Markdown export, Graphiti rebuild, and offline degradation
    const exportRes = await app.request(
      `/v1/memory/export/${father.id}?format=medical_brief`,
      { headers: authHeaders },
    );
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as { markdown: string };
    expect(exported.markdown).toContain("氨氯地平 10mg");
    expect(exported.markdown).toContain("146");

    const rebuildRes = await app.request("/v1/memory/admin/rebuild", {
      method: "POST",
      headers: authHeaders,
    });
    expect(rebuildRes.status).toBe(200);
    expect(mockGraph.getRebuildCalls()).toBe(1);

    mockGraph.setOnline(false);
    const overviewRes = await app.request("/v1/memory/overview", { headers: authHeaders });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      graph_health: { graph_ready: boolean };
      entities: unknown[];
    };
    expect(overview.graph_health.graph_ready).toBe(false);
    expect(overview.entities.length).toBe(1);
  });

  it("Phase 2 & 3: runs Scribe sub-agent on manual trigger & before-delete flush (origin='scribe', zero orphan events), and skips when flush_memory=false", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "family-mem-v2-p23-"));
    const mockGraph = createMockMemoryFetch();

    const faux = fauxProvider({
      provider: "faux",
      models: [
        {
          id: "main-model",
          name: "main-model",
          reasoning: false,
          input: ["text"],
          contextWindow: 128_000,
          maxTokens: 8_192,
        },
        {
          id: "lite-scribe",
          name: "lite-scribe",
          reasoning: false,
          input: ["text"],
          contextWindow: 64_000,
          maxTokens: 4_096,
        },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const loadedConfig = loadOrCreateConfig({
      dataDir,
      overrides: {
        memory: {
          enabled: true,
          service_url: "http://127.0.0.1:8100",
          scribe_on_compact: true,
          scribe_on_archive: true,
          scribe_model_tier: "lite",
          scribe_model_ref: "faux/lite-scribe",
          auto_commit_l0: true,
          dreaming_enabled: false,
        },
      },
    });

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      memoryFetch: mockGraph.fetchImpl,
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const app = createHttpApp(service);
    const authHeaders = {
      Authorization: `Bearer ${loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    const mom = await service.memoryRepo.createEntity({
      id: "ent_mom",
      entity_type: "person",
      canonical_name: "李秀兰",
      display_label: "妈妈",
      aliases: ["老妈"],
    });

    const env = await service.createEnvironment({ name: "family-env" });
    const agent = await service.createAgent({
      name: "family-agent",
      model_ref: "faux/main-model",
    });

    // --- Session A: main agent forgets to write memory; user clicks Delete (default flush_memory=true) ---
    const sessionA = await service.createSession({ agent_id: agent.id, environment_id: env.id });
    faux.setResponses([
      // Main agent replies without calling any memory_* write tool
      fauxAssistantMessage([fauxText("知道了，我会注意妈妈对海鲜过敏的情况。")]),
      // Scribe sub-agent turn 1: Retrieve-before-Write via memory_member_dossier
      fauxAssistantMessage(
        [fauxToolCall("memory_member_dossier", { member: "妈妈" })],
        { stopReason: "toolUse" },
      ),
      // Scribe sub-agent turn 2: calls memory_propose (L1 allergy) + memory_remember (L0 preference)
      fauxAssistantMessage(
        [
          fauxToolCall("memory_propose", {
            proposals: [
              {
                kind: "fact",
                action: "create",
                domain: "health",
                title: "妈妈海鲜过敏",
                summary: "对虾蟹类海鲜过敏，食用后起疹子",
                member: "妈妈",
                confidence: 0.96,
                payload_json: JSON.stringify({
                  category: "allergy",
                  fact_key: "allergy:seafood",
                  is_redline: true,
                }),
              },
            ],
          }),
          fauxToolCall("memory_remember", {
            domain: "family_life",
            summary: "妈妈平时喜欢早上打太极拳",
            member: "妈妈",
            confidence: 0.92,
          }),
        ],
        { stopReason: "toolUse" },
      ),
      // Scribe sub-agent turn 3: finishes cleanly
      fauxAssistantMessage([fauxText("Done auditing session slice.")]),
    ]);

    await app.request(`/v1/sessions/${sessionA.id}/events`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        type: "user.message",
        content: "提醒一下，妈妈对虾蟹类海鲜过敏，吃了会起疹子。平时她喜欢早上打太极拳。",
      }),
    });

    await waitFor(async () => {
      const s = await service.repo.getSession(sessionA.id);
      return s?.status === "idle" ? true : undefined;
    });

    // Delete Session A with default flush_memory=true
    const delRes = await app.request(`/v1/sessions/${sessionA.id}`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delRes.status).toBe(200);
    expect(await service.repo.getSession(sessionA.id)).toBeUndefined();

    // Wait for Scribe background job to finish reading raw entries from pi-durable & writing to global inbox
    await service.memoryScribe.waitForIdle();
    await waitFor(async () => {
      const jobs = await service.memoryRepo.listScribeJobs({ session_id: sessionA.id });
      return jobs[0]?.status === "completed" ? jobs[0] : undefined;
    });

    const proposalsA = await service.memoryRepo.listProposals({ session_id: sessionA.id });
    expect(proposalsA).toHaveLength(1);
    expect(proposalsA[0]!.origin).toBe("scribe");
    expect(proposalsA[0]!.target_entity_id).toBe(mom.id);
    expect(proposalsA[0]!.summary).toContain("海鲜过敏");

    const autoLogsA = await service.memoryRepo.listAutoLogs({ session_id: sessionA.id });
    expect(autoLogsA).toHaveLength(1);
    expect(autoLogsA[0]!.origin).toBe("scribe");
    expect(autoLogsA[0]!.summary).toContain("太极拳");

    // CRITICAL: verify ZERO orphan rows were written to `events` for deleted sessionA!
    const orphanEvents = await service.repo.listEvents(sessionA.id, 0, 50);
    expect(orphanEvents.items).toHaveLength(0);

    // --- Session B: delete with ?flush_memory=false must NOT enqueue any Scribe job ---
    const sessionB = await service.createSession({ agent_id: agent.id, environment_id: env.id });
    faux.setResponses([fauxAssistantMessage([fauxText("好的，这只是个测试对话。")])]);
    await app.request(`/v1/sessions/${sessionB.id}/events`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        type: "user.message",
        content: "这是一个垃圾测试对话，不要保存任何记忆内容。",
      }),
    });
    await waitFor(async () => {
      const s = await service.repo.getSession(sessionB.id);
      return s?.status === "idle" ? true : undefined;
    });

    const delSkipRes = await app.request(`/v1/sessions/${sessionB.id}?flush_memory=false`, {
      method: "DELETE",
      headers: authHeaders,
    });
    expect(delSkipRes.status).toBe(200);
    await service.memoryScribe.waitForIdle();
    const jobsB = await service.memoryRepo.listScribeJobs({ session_id: sessionB.id });
    expect(jobsB).toHaveLength(0);
  });

  it("Phase 4: runs Dreaming (Step 0 harvest + L0 MERGE with revert chain + L0 DECAY + core_summary refresh + deterministic abnormal metric trend L1 proposal without duplicate re-alert)", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "family-mem-v2-p4-"));
    const mockGraph = createMockMemoryFetch();

    const faux = fauxProvider({
      provider: "faux",
      models: [
        {
          id: "pro-dreaming",
          name: "pro-dreaming",
          reasoning: false,
          input: ["text"],
          contextWindow: 128_000,
          maxTokens: 8_192,
        },
        {
          id: "lite-scribe",
          name: "lite-scribe",
          reasoning: false,
          input: ["text"],
          contextWindow: 64_000,
          maxTokens: 4_096,
        },
      ],
    });
    const models = createModels();
    models.setProvider(faux.provider);

    const loadedConfig = loadOrCreateConfig({
      dataDir,
      overrides: {
        memory: {
          enabled: true,
          service_url: "http://127.0.0.1:8100",
          scribe_model_tier: "lite",
          scribe_model_ref: "faux/lite-scribe",
          dreaming_enabled: true,
          dreaming_model_tier: "pro",
          dreaming_model_ref: "faux/pro-dreaming",
          auto_commit_l0: true,
          outbox_poll_interval_ms: 60_000,
        },
      },
    });

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      memoryFetch: mockGraph.fetchImpl,
      skipOrphanRecovery: true,
      skipReaper: true,
    });
    cleanups.push(async () => {
      await service.close();
      fs.rmSync(dataDir, { recursive: true, force: true });
    });

    const app = createHttpApp(service);
    const authHeaders = {
      Authorization: `Bearer ${loadedConfig.apiKey}`,
      "Content-Type": "application/json",
    };

    const father = await service.memoryRepo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
      core_summary: "家庭成员",
    });

    // Seed 2 redundant L0 auto logs + 1 expired short-term L0 auto log
    const log1 = await service.memoryRepo.createAutoLog({
      session_id: "ses_old_1",
      summary: "爸爸喜欢喝淡绿茶",
      domain: "family_life",
      graphiti_episode_id: "ep_dup_1",
      origin: "agent",
    });
    const log2 = await service.memoryRepo.createAutoLog({
      session_id: "ses_old_2",
      summary: "张建国平时习惯泡清淡的绿茶喝",
      domain: "family_life",
      graphiti_episode_id: "ep_dup_2",
      origin: "scribe",
    });
    const logExpired = await service.memoryRepo.createAutoLog({
      session_id: "ses_old_3",
      summary: "本周去上海出差三天",
      domain: "family_life",
      graphiti_episode_id: "ep_exp_1",
      origin: "agent",
    });

    // Seed 2 consecutive abnormal high blood pressure readings -> deterministic SQL trend hit!
    await service.memoryRepo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "bp_systolic",
      metric_label: "收缩压",
      value_num: 145,
      unit: "mmHg",
      ref_low: 90,
      ref_high: 139,
      measured_at: "2026-11-28",
    });
    await service.memoryRepo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "bp_systolic",
      metric_label: "收缩压",
      value_num: 152,
      unit: "mmHg",
      ref_low: 90,
      ref_high: 139,
      measured_at: "2026-12-02",
    });

    const dreamingJson = JSON.stringify({
      merges: [
        {
          source_log_ids: [log1.id, log2.id],
          domain: "family_life",
          merged_summary: "张建国（爸爸）日常偏好喝清淡绿茶",
          reason: "跨会话重复偏好合并",
        },
      ],
      decays: [
        {
          log_id: logExpired.id,
          reason: "短期出差状态已过期",
        },
      ],
      core_summary_updates: [
        {
          entity_id: father.id,
          new_summary: "爸爸（张建国），偏好淡绿茶，近期需重点关注收缩压波动。",
          reason: "汇总最新偏好与健康关注点",
        },
      ],
      semantic_proposals: [],
      trend_proposals: [
        {
          entity_id: father.id,
          metric_key: "bp_systolic",
          title: "爸爸收缩压连续偏高复查建议",
          summary: "爸爸收缩压连续两次超标（11-28: 145mmHg → 12-02: 152mmHg），建议尽快心内科复查。",
          due_at: "2026-12-09",
          notes: "携带近期家庭血压监测记录",
        },
      ],
      summary: "合并 2 条绿茶偏好，衰减 1 条过期出差记忆，并生成爸爸血压异常复查建议。",
    });

    faux.setResponses([
      fauxAssistantMessage([fauxText(dreamingJson)]),
      // Second dreaming run response (same trend -> must be deduplicated by fingerprint!)
      fauxAssistantMessage([fauxText(dreamingJson)]),
    ]);

    // Trigger Dreaming Run #1 via REST API
    const runRes1 = await app.request("/v1/memory/dreaming/run", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(runRes1.status).toBe(200);
    const body1 = (await runRes1.json()) as {
      accepted: boolean;
      run: { status: string; stats: { l0_merged: number; l0_decayed: number; summaries_updated: number; proposals_created: number } };
    };
    expect(body1.accepted).toBe(true);
    expect(body1.run.status).toBe("completed");
    expect(body1.run.stats.l0_merged).toBe(2);
    expect(body1.run.stats.l0_decayed).toBe(1);
    expect(body1.run.stats.summaries_updated).toBe(1);
    expect(body1.run.stats.proposals_created).toBe(1);

    // Verify L0 merge chain & decay status + Outbox episode deletion
    const allLogs = await service.memoryRepo.listAutoLogs({ limit: 20 });
    const mergedNew = allLogs.find((l) => l.origin === "dreaming" && l.status === "committed")!;
    expect(mergedNew).toBeDefined();
    expect(mergedNew.summary).toContain("清淡绿茶");
    expect(allLogs.find((l) => l.id === log1.id)?.status).toBe("merged");
    expect(allLogs.find((l) => l.id === log1.id)?.merged_into_id).toBe(mergedNew.id);
    expect(allLogs.find((l) => l.id === log2.id)?.status).toBe("merged");
    expect(allLogs.find((l) => l.id === logExpired.id)?.status).toBe("decayed");

    // Flush outbox -> old dup/expired episodes deleted from Graphiti
    await service.memoryOutbox.flushOnce(Date.now() + 1_000);
    expect(mockGraph.deletedEpisodeUuids).toContain("ep_dup_1");
    expect(mockGraph.deletedEpisodeUuids).toContain("ep_dup_2");
    expect(mockGraph.deletedEpisodeUuids).toContain("ep_exp_1");

    // Verify core_summary refreshed
    const refreshedFather = await service.memoryRepo.getEntity(father.id);
    expect(refreshedFather?.core_summary).toContain("收缩压波动");

    // Verify trend L1 proposal created with origin="dreaming"
    const dreamingProposals = await service.memoryRepo.listProposals({ status: "pending" });
    expect(dreamingProposals).toHaveLength(1);
    expect(dreamingProposals[0]!.origin).toBe("dreaming");
    expect(dreamingProposals[0]!.title).toContain("收缩压连续偏高");

    // Trigger Dreaming Run #2 without any new metric readings -> trend alert MUST NOT duplicate!
    const runRes2 = await app.request("/v1/memory/dreaming/run", {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({}),
    });
    expect(runRes2.status).toBe(200);
    const body2 = (await runRes2.json()) as {
      accepted: boolean;
      run: { stats: { proposals_created: number } };
    };
    expect(body2.run.stats.proposals_created).toBe(0);
    expect(await service.memoryRepo.listProposals({ status: "pending" })).toHaveLength(1);

    // Verify GET /v1/memory/dreaming/runs lists both completed runs
    const listRunsRes = await app.request("/v1/memory/dreaming/runs?limit=10", {
      headers: authHeaders,
    });
    expect(listRunsRes.status).toBe(200);
    const runsBody = (await listRunsRes.json()) as { items: Array<{ status: string }> };
    expect(runsBody.items).toHaveLength(2);
  });
});
