import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { MemoryConfigSchema } from "../../src/config/schema.js";
import { MemoryServiceClient } from "../../src/memory/client.js";
import {
  formatFamilyContextText,
  loadFamilyContextSnapshot,
  MEMORY_TOOL_NAMES,
} from "../../src/memory/context-section.js";
import { exportMemberMarkdown } from "../../src/memory/exporter.js";
import { MemorySyncOutboxWorker } from "../../src/memory/outbox.js";
import { resolveMaxCompactedEntryId } from "../../src/runtime/compaction-hook.js";
import { openSharedSqlite } from "../../src/store/database.js";
import {
  computeProposalFingerprint,
  MemoryRepository,
} from "../../src/store/memory-repository.js";
import type { EntryId, EntryRecord } from "@earendil-works/pi-durable";

const cleanups: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (cleanups.length > 0) {
    const fn = cleanups.pop()!;
    await fn().catch(() => {});
  }
});

async function createTestRepo() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "family-mem-unit-"));
  const bundle = await openSharedSqlite(path.join(dir, "harness.sqlite"));
  cleanups.push(async () => {
    await bundle.close();
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return new MemoryRepository(bundle.db);
}

describe("Family Long-Term Memory Unit Tests", () => {
  it("supports entities, alias disambiguation, kinship relations, and member dossier with relatives' medical history", async () => {
    const repo = await createTestRepo();

    const father = await repo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
      aliases: ["爸", "老爸"],
      core_summary: "1960年生，O型血",
      meta: { birth_date: "1960-05-12", blood_type: "O" },
    });

    const son = await repo.createEntity({
      id: "ent_son",
      entity_type: "person",
      canonical_name: "张小明",
      display_label: "小明",
      aliases: ["儿子"],
    });

    const resolved = await repo.resolveEntityByNameOrAlias("老爸");
    expect(resolved?.id).toBe(father.id);
    expect(resolved?.canonical_name).toBe("张建国");

    await repo.createRelation({
      from_entity_id: father.id,
      relation_type: "parent_of",
      to_entity_id: son.id,
    });

    await repo.upsertFact({
      entity_id: father.id,
      domain: "health",
      category: "allergy",
      fact_key: "allergy:penicillin",
      summary: "青霉素严重过敏（皮疹/呼吸困难）",
      is_redline: true,
      valid_from: "2010-01-01",
    });

    await repo.upsertFact({
      entity_id: father.id,
      domain: "health",
      category: "condition",
      fact_key: "condition:hypertension",
      summary: "原发性高血压 II 级",
      is_redline: true,
      valid_from: "2021-03-01",
    });

    const sonDossier = await repo.getMemberDossier(son.id);
    expect(sonDossier).toBeDefined();
    expect(sonDossier!.relations).toHaveLength(1);
    expect(sonDossier!.family_medical_history.length).toBe(2);
    expect(
      sonDossier!.family_medical_history.some((h) => h.fact.fact_key === "condition:hypertension"),
    ).toBe(true);
  });

  it("handles bi-temporal fact supersede without overwriting history and supports FTS5 offline search", async () => {
    const repo = await createTestRepo();
    const father = await repo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
    });

    const first = await repo.upsertFact({
      entity_id: father.id,
      domain: "health",
      category: "medication",
      fact_key: "med:amlodipine",
      summary: "氨氯地平 5mg 每日一次（早餐后）",
      payload: { dosage: "5mg", frequency: "每日一次" },
      is_redline: true,
      valid_from: "2025-01-01",
    });
    expect(first.superseded_id).toBeNull();

    const second = await repo.upsertFact({
      entity_id: father.id,
      domain: "health",
      category: "medication",
      fact_key: "med:amlodipine",
      summary: "氨氯地平 10mg 每日一次（早餐后）",
      payload: { dosage: "10mg", frequency: "每日一次" },
      is_redline: true,
      valid_from: "2026-12-02",
    });
    expect(second.superseded_id).toBe(first.fact.id);

    const oldFact = await repo.getFact(first.fact.id);
    expect(oldFact?.status).toBe("superseded");
    expect(oldFact?.superseded_by).toBe(second.fact.id);
    expect(oldFact?.valid_until).toBe("2026-12-02");

    const active = await repo.listFacts({ entity_id: father.id, status: "active" });
    expect(active).toHaveLength(1);
    expect(active[0]!.summary).toContain("10mg");

    const hits = await repo.searchFts("氨氯地平");
    expect(hits.some((h) => h.ref_id === second.fact.id)).toBe(true);
  });

  it("computes metric series statistics and advances recurring reminders on completion", async () => {
    const repo = await createTestRepo();
    const father = await repo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
    });

    await repo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "bp_systolic",
      metric_label: "收缩压",
      value_num: 132,
      unit: "mmHg",
      ref_low: 90,
      ref_high: 139,
      measured_at: "2026-11-01",
    });
    await repo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "bp_systolic",
      metric_label: "收缩压",
      value_num: 148,
      unit: "mmHg",
      ref_low: 90,
      ref_high: 139,
      measured_at: "2026-12-01",
    });

    const series = await repo.queryMetricSeries({
      entity_id: father.id,
      metric_key: "bp_systolic",
    });
    expect(series.count).toBe(2);
    expect(series.min).toBe(132);
    expect(series.max).toBe(148);
    expect(series.avg).toBe(140);
    expect(series.abnormal_count).toBe(1);
    expect(series.latest?.abnormal_flag).toBe("high");

    const rem = await repo.createReminder({
      entity_id: father.id,
      domain: "home",
      title: "净水器前置滤芯更换",
      due_at: "2026-12-01",
      recurrence_rule: "every_90d",
    });
    const completed = await repo.updateReminder(rem.id, { status: "done" });
    expect(completed?.reminder.status).toBe("done");
    expect(completed?.next_recurring).toBeDefined();
    expect(completed?.next_recurring?.due_at).toBe("2027-03-01");
    expect(completed?.next_recurring?.status).toBe("active");
  });

  it("retries failed outbox items with backoff and syncs once memory-service recovers", async () => {
    const repo = await createTestRepo();
    await repo.enqueueOutbox("upsert_episode", {
      name: "fact:fct_1",
      type: "json",
      body: { summary: "青霉素过敏" },
    });

    let online = false;
    const received: unknown[] = [];
    const mockFetch: typeof fetch = async (_url, init) => {
      if (!online) {
        return new Response("service unavailable", { status: 503 });
      }
      received.push(JSON.parse(String(init?.body ?? "{}")));
      return new Response(
        JSON.stringify({ episode_uuid: "ep_synced_1", nodes_count: 1, edges_count: 1, edges: [] }),
        { status: 200, headers: { "Content-Type": "application/json" } },
      );
    };

    const cfg = MemoryConfigSchema.parse({
      enabled: true,
      service_url: "http://127.0.0.1:8100",
      service_token: "test-token",
    });
    const client = new MemoryServiceClient(cfg, mockFetch);
    const worker = new MemorySyncOutboxWorker(repo, client, {
      baseBackoffMs: 1_000,
      maxAttempts: 5,
    });

    // Attempt 1 while offline -> fails and schedules backoff
    const res1 = await worker.flushOnce(Date.now());
    expect(res1.processed).toBe(1);
    expect(res1.failed).toBe(1);
    expect(res1.synced).toBe(0);
    expect((await repo.getOutboxStats()).pending).toBe(1);

    // Service recovers; flushing at future timestamp after backoff succeeds
    online = true;
    const res2 = await worker.flushOnce(Date.now() + 60_000);
    expect(res2.processed).toBe(1);
    expect(res2.synced).toBe(1);
    expect(res2.failed).toBe(0);
    expect((await repo.getOutboxStats()).synced).toBe(1);
    expect(received).toHaveLength(1);
  });

  it("renders byte-identical family_context for KV Cache stability and exports medical_brief Markdown", async () => {
    const repo = await createTestRepo();
    const father = await repo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
      aliases: ["爸", "老爸"],
    });
    await repo.upsertFact({
      entity_id: father.id,
      domain: "health",
      category: "allergy",
      fact_key: "allergy:penicillin",
      summary: "青霉素过敏",
      is_redline: true,
      valid_from: "2020-01-01",
    });
    await repo.createReminder({
      entity_id: father.id,
      domain: "health",
      title: "心内科复查",
      due_at: "2026-12-05",
    });

    const snap1 = await loadFamilyContextSnapshot(repo, "2026-12-03");
    const snap2 = await loadFamilyContextSnapshot(repo, "2026-12-03");
    const rendered1 = formatFamilyContextText(snap1, 800);
    const rendered2 = formatFamilyContextText(snap2, 800);

    expect(rendered1).toBeDefined();
    expect(rendered1).toBe(rendered2); // Byte-identical -> preserves Prompt KV Cache!
    expect(rendered1).toContain("张建国(爸爸, ent_father)");
    expect(rendered1).toContain("青霉素过敏");
    expect(rendered1).toContain("心内科复查");

    const exported = await exportMemberMarkdown(repo, father.id, "medical_brief", "2026-12-03");
    expect(exported).toBeDefined();
    expect(exported!.filename).toContain("张建国-medical-brief-2026-12-03.md");
    expect(exported!.markdown).toContain("## 2. 过敏史（高危红线）");
    expect(exported!.markdown).toContain("青霉素过敏");
  });

  it("maps legacy v1 memory config keys smoothly and exports all 7 memory tools", () => {
    expect(MEMORY_TOOL_NAMES).toHaveLength(7);
    expect(MEMORY_TOOL_NAMES).toContain("memory_remember");

    const parsed = MemoryConfigSchema.parse({
      enabled: true,
      auto_distill_on_idle: true,
      distill_debounce_ms: 5000,
      auto_distill_before_compact: false,
      distill_model_tier: "pro",
      distill_model_ref: "custom/lite-model",
    });
    expect(parsed.scribe_on_compact).toBe(false);
    expect(parsed.scribe_model_tier).toBe("pro");
    expect(parsed.scribe_model_ref).toBe("custom/lite-model");
    expect(parsed.dreaming_enabled).toBe(true);
    expect(parsed.dreaming_hour_local).toBe(3);
    expect(parsed.rejected_cooldown_days).toBe(90);
  });

  it("deduplicates proposals by fingerprint across pending and rejected cooldown, and enforces idempotency_key", async () => {
    const repo = await createTestRepo();
    const father = await repo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
    });

    // 1. First proposal created
    const first = await repo.createProposalBatch(
      "ses_1",
      [
        {
          kind: "fact",
          action: "create",
          domain: "health",
          risk_level: "L1_high",
          title: "降压药调整",
          summary: "氨氯地平 10mg 每日一次",
          target_entity_id: father.id,
          proposed_payload: { fact_key: "med:amlodipine", dosage: "10mg" },
          idempotency_key: "propose:call_1:0",
        },
      ],
      { origin: "agent", rejectedCooldownDays: 90 },
    );
    expect(first.proposals).toHaveLength(1);
    expect(first.proposals[0]!.origin).toBe("agent");
    expect(first.proposals[0]!.fingerprint).toBeTruthy();

    // 2. Replay with same idempotency_key -> intercepted
    const replay = await repo.createProposalBatch(
      "ses_1",
      [
        {
          kind: "fact",
          action: "create",
          domain: "health",
          risk_level: "L1_high",
          title: "降压药调整",
          summary: "氨氯地平 10mg 每日一次",
          target_entity_id: father.id,
          proposed_payload: { fact_key: "med:amlodipine", dosage: "10mg" },
          idempotency_key: "propose:call_1:0",
        },
      ],
      { origin: "agent" },
    );
    expect(replay.proposals).toHaveLength(0);
    expect(replay.skipped_duplicates).toHaveLength(1);
    expect(replay.skipped_duplicates[0]!.reason).toBe("idempotency");

    // 3. Different tool call but semantically identical while still pending -> intercepted
    const dupPending = await repo.createProposalBatch(
      "ses_2",
      [
        {
          kind: "fact",
          action: "create",
          domain: "health",
          risk_level: "L1_high",
          title: "降压药变更",
          summary: "氨氯地平 10mg 每日一次",
          target_entity_id: father.id,
          proposed_payload: { fact_key: "med:amlodipine", dosage: "10mg" },
        },
      ],
      { origin: "scribe" },
    );
    expect(dupPending.proposals).toHaveLength(0);
    expect(dupPending.skipped_duplicates).toHaveLength(1);
    expect(dupPending.skipped_duplicates[0]!.reason).toBe("pending_duplicate");
    expect(dupPending.skipped_duplicates[0]!.existing_proposal_id).toBe(first.proposals[0]!.id);

    // 4. Reject proposal -> re-proposing within 90-day cooldown is blocked
    await repo.resolveProposal(first.proposals[0]!.id, { decision: "reject" });
    const afterReject = await repo.createProposalBatch(
      "ses_3",
      [
        {
          kind: "fact",
          action: "create",
          domain: "health",
          risk_level: "L1_high",
          title: "降压药调整",
          summary: "氨氯地平 10mg 每日一次",
          target_entity_id: father.id,
          proposed_payload: { fact_key: "med:amlodipine", dosage: "10mg" },
        },
      ],
      { origin: "scribe", rejectedCooldownDays: 90 },
    );
    expect(afterReject.proposals).toHaveLength(0);
    expect(afterReject.skipped_rejected).toHaveLength(1);

    // 5. Auto-log idempotency + merge/decay outbox chain
    const l1 = await repo.createAutoLog({
      session_id: "ses_1",
      summary: "爸爸喜欢晚饭后散步",
      domain: "family_life",
      graphiti_episode_id: "ep_1",
      idempotency_key: "remember:call_r1",
    });
    const l1Replay = await repo.createAutoLog({
      session_id: "ses_1",
      summary: "爸爸喜欢晚饭后散步",
      domain: "family_life",
      graphiti_episode_id: "ep_1",
      idempotency_key: "remember:call_r1",
    });
    expect(l1Replay.id).toBe(l1.id);

    const l2 = await repo.createAutoLog({
      session_id: "ses_2",
      summary: "张建国晚上饭后常去散步半小时",
      domain: "family_life",
      graphiti_episode_id: "ep_2",
    });
    const mergedNew = await repo.createAutoLog({
      session_id: "",
      summary: "张建国习惯晚饭后散步半小时",
      domain: "family_life",
      graphiti_episode_id: "ep_merged",
      origin: "dreaming",
    });
    const mergeRes = await repo.markAutoLogsMerged([l1.id, l2.id], mergedNew.id);
    expect(mergeRes.merged_count).toBe(2);
    expect(mergeRes.outbox_ids).toHaveLength(2);
    expect((await repo.getAutoLog(l1.id))?.status).toBe("merged");
    expect((await repo.getAutoLog(l1.id))?.merged_into_id).toBe(mergedNew.id);
  });

  it("computes strict maxCompactedEntryId excluding head marker and uncompacted tail, and detects abnormal metric trends", async () => {
    const entries = [
      { id: 1 as EntryId, kind: "pi.compaction", head: 1 as EntryId } as unknown as EntryRecord,
      { id: 5 as EntryId, kind: "pi.user" } as unknown as EntryRecord,
      { id: 9 as EntryId, kind: "pi.assistant" } as unknown as EntryRecord,
      { id: 12 as EntryId, kind: "pi.user" } as unknown as EntryRecord,
    ];
    expect(resolveMaxCompactedEntryId(entries, 10 as EntryId)).toBe(9);

    const repo = await createTestRepo();
    const father = await repo.createEntity({
      id: "ent_father",
      entity_type: "person",
      canonical_name: "张建国",
      display_label: "爸爸",
    });
    // Consecutive >= 2 abnormal BP readings
    await repo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "bp_systolic",
      metric_label: "收缩压",
      value_num: 145,
      unit: "mmHg",
      ref_low: 90,
      ref_high: 139,
      measured_at: "2026-11-10",
    });
    await repo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "bp_systolic",
      metric_label: "收缩压",
      value_num: 152,
      unit: "mmHg",
      ref_low: 90,
      ref_high: 139,
      measured_at: "2026-11-25",
    });
    // Monotonic 3 readings >= 15% rise (within ref range)
    await repo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "uric_acid",
      metric_label: "尿酸",
      value_num: 300,
      unit: "umol/L",
      ref_low: 208,
      ref_high: 428,
      measured_at: "2026-09-01",
    });
    await repo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "uric_acid",
      metric_label: "尿酸",
      value_num: 340,
      unit: "umol/L",
      ref_low: 208,
      ref_high: 428,
      measured_at: "2026-10-01",
    });
    await repo.recordMetric({
      entity_id: father.id,
      domain: "health",
      metric_key: "uric_acid",
      metric_label: "尿酸",
      value_num: 380,
      unit: "umol/L",
      ref_low: 208,
      ref_high: 428,
      measured_at: "2026-11-01",
    });

    const trends = await repo.findAbnormalMetricTrends();
    expect(trends).toHaveLength(2);
    expect(trends.find((t) => t.metric_key === "bp_systolic")?.reason).toBe("consecutive_abnormal");
    expect(trends.find((t) => t.metric_key === "uric_acid")?.reason).toBe("monotonic_shift_15pct");

    const fp1 = computeProposalFingerprint({
      kind: "reminder",
      domain: "health",
      target_entity_id: father.id,
      proposed_payload: { trend_metric_key: "bp_systolic", latest_measured_at: "2026-11-25" },
    });
    const fp2 = computeProposalFingerprint({
      kind: "reminder",
      domain: "health",
      target_entity_id: father.id,
      proposed_payload: { trend_metric_key: "bp_systolic", latest_measured_at: "2026-11-25" },
    });
    expect(fp1).toBe(fp2);
  });
});
