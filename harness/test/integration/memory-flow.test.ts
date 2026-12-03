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

describe("Family Long-Term Memory Integration (Zero-Container Tools, Distillation, Proposals, Outbox & Rebuild)", () => {
  it("runs zero-container memory tools, distills L0 + L1 with conflict Diff, approves via API, syncs Outbox, and supports L0 revert & rebuild", async () => {
    const dataDir = fs.mkdtempSync(path.join(os.tmpdir(), "family-mem-int-"));
    const graphEpisodes: Array<{ uuid: string; payload: Record<string, unknown> }> = [];
    const deletedEpisodeUuids: string[] = [];
    let rebuildCalls = 0;
    let graphOnline = true;

    const mockMemoryFetch: typeof fetch = async (input, init) => {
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
          id: "lite-distill",
          name: "lite-distill",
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
          auto_distill_on_idle: true,
          auto_distill_before_compact: true,
          distill_debounce_ms: 50,
          distill_model_tier: "lite",
          distill_model_ref: "faux/lite-distill",
          auto_commit_l0: true,
          l0_confidence_threshold: 0.85,
          outbox_poll_interval_ms: 60_000,
          max_context_tokens: 800,
        },
      },
    });

    const service = await HarnessRuntimeService.create({
      loadedConfig,
      customModels: models,
      dockerClient: createNoopDockerClient(),
      memoryFetch: mockMemoryFetch,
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

    // Upload a lab report image to /v1/files for multimodal file_id traceability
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

    // Create environment, agent (with all 6 memory tools), and session
    const env = await service.createEnvironment({ name: "family-env" });
    const agent = await service.createAgent({
      name: "family-assistant",
      model_ref: "faux/main-vision",
      builtin_tools: [
        "memory_recall",
        "memory_member_dossier",
        "memory_metrics_query",
        "memory_reminders_list",
        "memory_propose",
        "memory_export_markdown",
      ],
    });
    const session = await service.createSession({
      agent_id: agent.id,
      environment_id: env.id,
    });

    // Script model responses:
    // 1. Main model calls `memory_recall` (0 containers!)
    // 2. Main model replies to user after reading recall output
    // 3. Lite distillation model returns 1 L0 preference + 3 L1 items (conflicting med update, BP metric, follow-up reminder)
    const distillationPayload = JSON.stringify({
      l0_memories: [
        {
          domain: "family_life",
          summary: "张建国最近喜欢晚饭后散步半小时",
          entity_names: ["张建国"],
          confidence: 0.94,
        },
      ],
      proposals: [
        {
          kind: "fact",
          action: "update",
          domain: "health",
          title: "爸爸降压药剂量调整",
          summary: "氨氯地平 10mg 每日一次（早餐后）",
          member: "老爸",
          confidence: 0.95,
          payload: {
            category: "medication",
            fact_key: "med:amlodipine",
            dosage: "10mg",
            is_redline: true,
            source_file_ids: [uploadedFile.id],
          },
        },
        {
          kind: "metric",
          action: "create",
          domain: "health",
          title: "爸爸收缩压记录",
          summary: "今日早测收缩压 146 mmHg（偏高）",
          member: "爸爸",
          confidence: 0.96,
          payload: {
            metric_key: "bp_systolic",
            metric_label: "收缩压",
            value_num: 146,
            unit: "mmHg",
            ref_low: 90,
            ref_high: 139,
            measured_at: "2026-12-03",
            file_id: uploadedFile.id,
          },
        },
        {
          kind: "reminder",
          action: "create",
          domain: "health",
          title: "爸爸心内科复查血压",
          summary: "两周后复查血压和肾功能",
          member: "爸爸",
          confidence: 0.92,
          payload: {
            due_at: "2026-12-17",
            notes: "携带本次血压记录表",
          },
        },
      ],
    });

    faux.setResponses([
      fauxAssistantMessage(
        [fauxToolCall("memory_recall", { query: "爸爸降压药", entity: "爸爸" })],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([
        fauxText("好的，已查阅爸爸之前的氨氯地平 5mg 用药记录，并已整理本次调整、血压数值与复查提醒。"),
      ]),
      fauxAssistantMessage([fauxText(distillationPayload)]),
    ]);

    // Send multimodal message referencing uploaded file_id
    const msgRes = await app.request(`/v1/sessions/${session.id}/events`, {
      method: "POST",
      headers: authHeaders,
      body: JSON.stringify({
        type: "user.message",
        content: "爸爸今天把氨氯地平改成 10mg 了，刚测收缩压 146，医生让 12 月 17 日复查。另外他最近喜欢晚饭后散步半小时。",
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

    // Wait for idle + debounced automatic turn distillation to emit proposals & auto-saved log
    await waitFor(async () => {
      const proposals = await service.memoryRepo.listProposals({ session_id: session.id });
      const autoLogs = await service.memoryRepo.listAutoLogs({ session_id: session.id });
      return proposals.length === 3 && autoLogs.length === 1 ? true : undefined;
    });

    // Verify L0 auto-saved directly to Graphiti & is revertable
    const autoLogs = await service.memoryRepo.listAutoLogs({ session_id: session.id });
    expect(autoLogs).toHaveLength(1);
    expect(autoLogs[0]!.summary).toContain("晚饭后散步");
    expect(autoLogs[0]!.graphiti_episode_id).toBe("ep_mock_1");

    // Verify L1 proposals: medication change detected as L1_conflict with old 5mg snapshot!
    const proposals = await service.memoryRepo.listProposals({ session_id: session.id });
    const medProposal = proposals.find((p) => p.kind === "fact")!;
    expect(medProposal.risk_level).toBe("L1_conflict");
    expect(medProposal.action).toBe("supersede");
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
    expect(((await batchRes.json()) as { count: number }).count).toBe(3);

    // Flush outbox to sync approved records to mock Graphiti
    await service.memoryOutbox.flushOnce(Date.now() + 1_000);
    expect((await service.memoryRepo.getOutboxStats()).synced).toBeGreaterThanOrEqual(3);
    expect(graphEpisodes.length).toBeGreaterThanOrEqual(4); // 1 L0 + 3 approved L1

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
    expect(deletedEpisodeUuids).toContain("ep_mock_1");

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

    // Verify Markdown export endpoint
    const exportRes = await app.request(
      `/v1/memory/export/${father.id}?format=medical_brief`,
      { headers: authHeaders },
    );
    expect(exportRes.status).toBe(200);
    const exported = (await exportRes.json()) as { markdown: string };
    expect(exported.markdown).toContain("氨氯地平 10mg");
    expect(exported.markdown).toContain("146");

    // Verify disaster-recovery Graphiti rebuild endpoint
    const rebuildRes = await app.request("/v1/memory/admin/rebuild", {
      method: "POST",
      headers: authHeaders,
    });
    expect(rebuildRes.status).toBe(200);
    expect(rebuildCalls).toBe(1);

    // Verify graceful offline degradation of /v1/memory/overview when Graphiti is unreachable
    graphOnline = false;
    const overviewRes = await app.request("/v1/memory/overview", { headers: authHeaders });
    expect(overviewRes.status).toBe(200);
    const overview = (await overviewRes.json()) as {
      graph_health: { graph_ready: boolean };
      entities: unknown[];
    };
    expect(overview.graph_health.graph_ready).toBe(false);
    expect(overview.entities.length).toBe(1);
  });
});
