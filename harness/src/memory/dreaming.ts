import type { Api, Message, Model, Usage } from "@earendil-works/pi-ai";
import type { MemoryConfig } from "../config/schema.js";
import type { ModelTierRouter } from "../models/router.js";
import type { MemoryRepository } from "../store/memory-repository.js";
import type { ControlPlaneRepository } from "../store/repositories.js";
import type {
  MemoryDomain,
  MemoryDreamingAction,
  MemoryDreamingRunRecord,
  MemoryDreamingStats,
  MemoryDreamingTrigger,
  MemoryProposalAction,
  MemoryProposalKind,
  MemoryProposalRecord,
  MemoryProposalRiskLevel,
} from "../store/types.js";
import type { MemoryServiceClient } from "./client.js";
import type { MemoryScribeRunner } from "./scribe-agent.js";

const L0_ALLOWED_DOMAINS = new Set<string>(["family_life", "kids", "home"]);
const HEARTBEAT_INTERVAL_MS = 60_000;
const STALE_LOCK_MS = 30 * 60_000;
const SCHEDULE_POLL_MS = 60 * 60_000;
const DEFAULT_STEP0_IDLE_MIN_AGE_MS = 10 * 60_000;

const DREAMING_SYSTEM_PROMPT = `You are the Family Long-Term Memory Dreaming (Sleep-Time Consolidation) Engine, inspired by Mem0's Extract-Retrieve-Consolidate lifecycle.
Your job during offline consolidation is to refine low-risk L0 memories, refresh concise member core summaries, surface cross-session semantic patterns, and interpret deterministic abnormal metric trends.

Return STRICT JSON ONLY (no markdown code fences, no extra prose) with this exact shape:
{
  "merges": [
    {
      "source_log_ids": ["alg_1", "alg_2"],
      "domain": "family_life" | "kids" | "home",
      "merged_summary": "One concise, deduplicated Chinese statement combining the redundant L0 memories",
      "reason": "Why these logs are redundant/overlapping"
    }
  ],
  "decays": [
    {
      "log_id": "alg_3",
      "reason": "Clearly expired temporary short-term state (e.g. 'this week business trip' from weeks ago)"
    }
  ],
  "core_summary_updates": [
    {
      "entity_id": "ent_xxx",
      "new_summary": "Concise <= 80 char Chinese summary reflecting stable identity & key active facts",
      "reason": "What changed"
    }
  ],
  "semantic_proposals": [
    {
      "kind": "fact" | "reminder" | "episode" | "entity" | "relation",
      "action": "create" | "update" | "supersede",
      "domain": "health" | "family_life" | "schedule" | "assets" | "kids" | "home",
      "title": "Short Chinese title",
      "summary": "Clear human-readable Chinese insight or pattern synthesized from multiple observations",
      "member": "entity_id or canonical name (optional)",
      "confidence": 0.88,
      "payload": {}
    }
  ],
  "trend_proposals": [
    {
      "entity_id": "ent_xxx",
      "metric_key": "bp_systolic",
      "title": "Concise Chinese follow-up alert title",
      "summary": "Evidence-backed Chinese interpretation quoting recent readings & dates and suggesting follow-up",
      "due_at": "YYYY-MM-DD",
      "notes": "Actionable notes for checkup"
    }
  ],
  "summary": "One-sentence Chinese executive brief summarizing what was consolidated in this dreaming run"
}

Strict Safety & Quality Rules:
1. NEVER propose or mutate redline health/assets facts directly — all health, assets, portrait/profile inferences, and follow-up alerts MUST be returned in "semantic_proposals" or "trend_proposals" so they go through L1 human review.
2. "merges": ONLY merge 2 or more redundant/highly-similar L0 logs from the provided committed_auto_logs list. Preserve all distinct details. Domain must be "family_life" | "kids" | "home".
3. "decays": ONLY decay obviously expired short-term states (e.g. temporary trip/cold/errand from over a week ago). Never decay lasting preferences or hobbies.
4. "semantic_proposals": ONLY emit genuine recurring patterns or insights not already captured in Active Facts or Rejected Proposals.
5. "trend_proposals": ONLY produce proposals for the deterministic abnormal_metric_trends provided in the prompt. Quote the exact historical values and dates as evidence.
6. If nothing needs merging/decaying/proposing, return empty arrays and a brief summary.`;

interface RawDreamingOutput {
  merges?: Array<{
    source_log_ids?: string[];
    domain?: string;
    merged_summary?: string;
    reason?: string;
  }>;
  decays?: Array<{
    log_id?: string;
    reason?: string;
  }>;
  core_summary_updates?: Array<{
    entity_id?: string;
    new_summary?: string;
    reason?: string;
  }>;
  semantic_proposals?: Array<{
    kind?: string;
    action?: string;
    domain?: string;
    title?: string;
    summary?: string;
    member?: string | null;
    confidence?: number;
    payload?: Record<string, unknown>;
  }>;
  trend_proposals?: Array<{
    entity_id?: string;
    metric_key?: string;
    title?: string;
    summary?: string;
    due_at?: string;
    notes?: string;
  }>;
  summary?: string;
}

export function parseDreamingJson(rawText: string): RawDreamingOutput {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    return {};
  }
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as RawDreamingOutput;
    return {
      merges: Array.isArray(parsed.merges) ? parsed.merges : [],
      decays: Array.isArray(parsed.decays) ? parsed.decays : [],
      core_summary_updates: Array.isArray(parsed.core_summary_updates)
        ? parsed.core_summary_updates
        : [],
      semantic_proposals: Array.isArray(parsed.semantic_proposals) ? parsed.semantic_proposals : [],
      trend_proposals: Array.isArray(parsed.trend_proposals) ? parsed.trend_proposals : [],
      summary: typeof parsed.summary === "string" ? parsed.summary : "",
    };
  } catch {
    return {};
  }
}

export interface DreamingEngineDeps {
  config: MemoryConfig;
  repo: ControlPlaneRepository;
  memoryRepo: MemoryRepository;
  memoryClient: MemoryServiceClient;
  modelRouter: ModelTierRouter;
  scribeRunner: MemoryScribeRunner;
  isSessionMemoryEnabled(sessionId: string): Promise<boolean>;
  onProposalsCreated?(info: {
    batchId: string;
    proposals: MemoryProposalRecord[];
  }): Promise<void>;
  onDreamingCompleted?(run: MemoryDreamingRunRecord): void;
  flushOutbox?(): Promise<void>;
}

export interface DreamingRunOutcome {
  accepted: boolean;
  reason?: "already_running" | "memory_disabled";
  active_run_id?: string;
  run?: MemoryDreamingRunRecord;
}

export class MemoryDreamingEngine {
  private scheduleTimer: NodeJS.Timeout | null = null;
  private startupCatchupTimer: NodeJS.Timeout | null = null;
  private localRunning = false;

  constructor(private readonly deps: DreamingEngineDeps) {}

  start(): void {
    if (!this.deps.config.enabled || !this.deps.config.dreaming_enabled) return;
    if (this.scheduleTimer) return;

    // One-time startup catch-up check after short boot delay
    this.startupCatchupTimer = setTimeout(() => {
      this.startupCatchupTimer = null;
      void this.checkScheduleAndRun().catch((err) => {
        console.warn("[memory-dreaming] startup catch-up check failed:", err);
      });
    }, 15_000);
    this.startupCatchupTimer.unref();

    // Lightweight hourly check for local scheduled hour or sleep wake-up catch-up
    this.scheduleTimer = setInterval(() => {
      void this.checkScheduleAndRun().catch((err) => {
        console.warn("[memory-dreaming] scheduled check failed:", err);
      });
    }, SCHEDULE_POLL_MS);
    this.scheduleTimer.unref();
  }

  stop(): void {
    if (this.startupCatchupTimer) {
      clearTimeout(this.startupCatchupTimer);
      this.startupCatchupTimer = null;
    }
    if (this.scheduleTimer) {
      clearInterval(this.scheduleTimer);
      this.scheduleTimer = null;
    }
  }

  /**
   * Determines whether a scheduled or sleep-wakeup catch-up run should trigger at `now`.
   */
  async evaluateScheduleTrigger(now = Date.now()): Promise<"scheduled" | "catchup" | null> {
    if (!this.deps.config.enabled || !this.deps.config.dreaming_enabled) return null;
    const active = await this.deps.memoryRepo.findActiveDreamingRun(STALE_LOCK_MS);
    if (active) return null;

    const last = await this.deps.memoryRepo.getLastCompletedDreamingRun();
    const nowDate = new Date(now);
    const targetHour = this.deps.config.dreaming_hour_local;
    const todayTarget = new Date(
      nowDate.getFullYear(),
      nowDate.getMonth(),
      nowDate.getDate(),
      targetHour,
      0,
      0,
      0,
    ).getTime();

    const lastFinished = last?.finished_at ?? 0;

    // 1. Exact local scheduled hour and has not succeeded since today's target
    if (nowDate.getHours() === targetHour && lastFinished < todayTarget) {
      return "scheduled";
    }

    // 2. Missed overnight run (host slept past dreaming_hour_local or > 24h since last success)
    const DAY_MS = 24 * 60 * 60 * 1000;
    if (last && now - lastFinished >= DAY_MS) {
      return "catchup";
    }
    if (!last && now >= todayTarget) {
      return "catchup";
    }

    return null;
  }

  async checkScheduleAndRun(now = Date.now()): Promise<DreamingRunOutcome | null> {
    const trigger = await this.evaluateScheduleTrigger(now);
    if (!trigger) return null;
    return this.runDreaming({ trigger });
  }

  private async resolveDreamingModel(): Promise<Model<Api> | undefined> {
    const cfg = this.deps.config;
    const models = this.deps.modelRouter.models;

    if (cfg.dreaming_model_ref && cfg.dreaming_model_ref.trim().length > 0) {
      const explicit = this.deps.modelRouter.resolve({ model_ref: cfg.dreaming_model_ref.trim() }).modelRef;
      const candidate = models.getModel(explicit.provider, explicit.modelId);
      if (candidate) return candidate;
    }

    for (const tier of [cfg.dreaming_model_tier, "pro", "lite"] as const) {
      const ref = this.deps.modelRouter.resolve({ model_tier: tier }).modelRef;
      const model = models.getModel(ref.provider, ref.modelId);
      if (!model) continue;
      const auth = await models.getAuth(model).catch(() => undefined);
      if (auth !== undefined) return model;
    }

    const fallbackRef = this.deps.modelRouter.resolve({ model_tier: cfg.dreaming_model_tier }).modelRef;
    return models.getModel(fallbackRef.provider, fallbackRef.modelId);
  }

  async runDreaming(opts?: {
    trigger?: MemoryDreamingTrigger;
    idleMinAgeMs?: number;
    now?: number;
  }): Promise<DreamingRunOutcome> {
    const trigger = opts?.trigger ?? "manual";
    const now = opts?.now ?? Date.now();
    const idleMinAgeMs = opts?.idleMinAgeMs ?? DEFAULT_STEP0_IDLE_MIN_AGE_MS;

    if (!this.deps.config.enabled && trigger !== "manual") {
      return { accepted: false, reason: "memory_disabled" };
    }

    // Single-flight mutual exclusion check (in-process + durable SQLite heartbeat lock)
    if (this.localRunning) {
      const active = await this.deps.memoryRepo.findActiveDreamingRun(STALE_LOCK_MS);
      return {
        accepted: false,
        reason: "already_running",
        active_run_id: active?.id,
      };
    }

    const activeDb = await this.deps.memoryRepo.findActiveDreamingRun(STALE_LOCK_MS);
    if (activeDb) {
      return {
        accepted: false,
        reason: "already_running",
        active_run_id: activeDb.id,
      };
    }

    this.localRunning = true;
    const lastCompleted = await this.deps.memoryRepo.getLastCompletedDreamingRun();
    const windowStart = lastCompleted?.window_end_at ?? 0;
    const run = await this.deps.memoryRepo.createDreamingRun({
      trigger,
      window_start_at: windowStart,
      window_end_at: now,
    });

    const heartbeat = setInterval(() => {
      void this.deps.memoryRepo.heartbeatDreamingRun(run.id).catch(() => {});
    }, HEARTBEAT_INTERVAL_MS);
    heartbeat.unref();

    const stats: MemoryDreamingStats = {
      sessions_harvested: 0,
      auto_logs_scanned: 0,
      episodes_scanned: 0,
      l0_merged: 0,
      l0_decayed: 0,
      proposals_created: 0,
      summaries_updated: 0,
      tokens_used: 0,
    };
    const actions: MemoryDreamingAction[] = [];

    try {
      // ==================== Step 0: Harvest Idle Unprocessed Sessions ====================
      const idlePage = await this.deps.repo.listSessions({ status: "idle", limit: 100 });
      const idleCutoff = now - idleMinAgeMs;
      const step0JobIds: Array<{ jobId: string; sessionId: string }> = [];

      for (const s of idlePage.items) {
        if (s.updated_at > idleCutoff) continue;
        const memEnabled = await this.deps.isSessionMemoryEnabled(s.id);
        if (!memEnabled) continue;

        const enqueued = await this.deps.scribeRunner.enqueueSessionTail({
          sessionId: s.id,
          conversationId: s.conversation_id,
          trigger: "dreaming_step0",
          skipEnabledCheck: true,
        });
        if (enqueued) {
          step0JobIds.push({ jobId: enqueued.job.id, sessionId: s.id });
        }
      }

      for (const item of step0JobIds) {
        const finishedJob = await this.deps.scribeRunner
          .waitForJob(item.jobId, this.deps.config.scribe_timeout_ms + 15_000)
          .catch(() => undefined);
        stats.sessions_harvested++;
        if (finishedJob?.result.tokens_used) {
          stats.tokens_used += finishedJob.result.tokens_used;
        }
        actions.push({
          type: "HARVEST",
          summary: `兜底整理静默会话 ${item.sessionId.slice(0, 14)}（${finishedJob?.status ?? "unknown"}）`,
          detail: {
            session_id: item.sessionId,
            job_id: item.jobId,
            status: finishedJob?.status ?? "unknown",
            result: finishedJob?.result ?? {},
          },
          timestamp: Date.now(),
        });
      }

      // ==================== Step 1: Collect Incremental Store Snapshot ====================
      const [committedAutoLogs, allEpisodes, activeFacts, entities, rejectedProposals, abnormalTrends] =
        await Promise.all([
          this.deps.memoryRepo.listAutoLogs({ status: "committed", limit: 200 }),
          this.deps.memoryRepo.listEpisodes({ limit: 100 }),
          this.deps.memoryRepo.listFacts({ status: "active" }),
          this.deps.memoryRepo.listEntities(),
          this.deps.memoryRepo.listRecentRejectedProposals(
            this.deps.config.rejected_cooldown_days,
            60,
          ),
          this.deps.memoryRepo.findAbnormalMetricTrends(),
        ]);

      const recentEpisodes = allEpisodes.filter((ep) => ep.created_at >= windowStart);
      stats.auto_logs_scanned = committedAutoLogs.length;
      stats.episodes_scanned = recentEpisodes.length;

      // Fast-path exit with 0 LLM calls when nothing to consolidate
      if (
        committedAutoLogs.length === 0 &&
        recentEpisodes.length === 0 &&
        abnormalTrends.length === 0
      ) {
        const finalSummary =
          stats.sessions_harvested > 0
            ? `已兜底整理 ${stats.sessions_harvested} 个静默会话，无新增待合并 L0 记忆或异常指标趋势。`
            : "本次睡眠巩固未发现需要合并、衰减或预警的新增记忆数据。";
        const finished = await this.deps.memoryRepo.finishDreamingRun(run.id, {
          status: "completed",
          stats,
          actions,
          summary: finalSummary,
        });
        if (finished) this.deps.onDreamingCompleted?.(finished);
        return { accepted: true, run: finished };
      }

      // Optional Graphiti snapshot for extra open-world context
      let graphEdgesSnippet = "(offline or empty)";
      if (this.deps.memoryClient.isEnabled()) {
        const overview = await this.deps.memoryClient.graphOverview(60).catch(() => undefined);
        if (overview && overview.edges.length > 0) {
          graphEdgesSnippet = overview.edges
            .slice(0, 40)
            .map((e) => `- ${e.source_name} -[${e.name}]-> ${e.target_name}: ${e.fact}`)
            .join("\n");
        }
      }

      // ==================== Step 2 & 3: Mem0 Consolidation LLM Call ====================
      const entityMap = new Map(entities.map((e) => [e.id, e]));
      const autoLogMap = new Map(committedAutoLogs.map((l) => [l.id, l]));
      const todayIso = new Date(now).toISOString().slice(0, 10);

      let parsed: RawDreamingOutput = {};
      const targetModel = await this.resolveDreamingModel();
      if (targetModel) {
        const promptLines = [
          `Today's date: ${todayIso}`,
          `Consolidation window: ${new Date(windowStart).toISOString()} ~ ${new Date(now).toISOString()}`,
          "",
          "## Entities",
          entities.length > 0
            ? entities
                .map(
                  (e) =>
                    `- id=${e.id} | ${e.canonical_name} (${e.display_label}, type=${e.entity_type}) | core_summary=${e.core_summary || "(empty)"}`,
                )
                .join("\n")
            : "(none)",
          "",
          "## Active Facts (Authoritative — DO NOT mutate directly)",
          activeFacts.length > 0
            ? activeFacts
                .slice(0, 60)
                .map(
                  (f) =>
                    `- entity_id=${f.entity_id} | [${f.domain}/${f.category}]${f.is_redline ? "[REDLINE]" : ""} key=${f.fact_key}: ${f.summary}`,
                )
                .join("\n")
            : "(none)",
          "",
          "## Committed L0 Auto Logs (Candidates for MERGE or DECAY)",
          committedAutoLogs.length > 0
            ? committedAutoLogs
                .map(
                  (l) =>
                    `- id=${l.id} | date=${new Date(l.created_at).toISOString().slice(0, 10)} | domain=${l.domain} | origin=${l.origin} | summary=${l.summary}`,
                )
                .join("\n")
            : "(none)",
          "",
          "## New Episodes in Window",
          recentEpisodes.length > 0
            ? recentEpisodes
                .slice(0, 40)
                .map(
                  (ep) =>
                    `- ${ep.occurred_at.slice(0, 10)} [${ep.domain}/${ep.event_type}] ${ep.title}: ${ep.summary}`,
                )
                .join("\n")
            : "(none)",
          "",
          "## Deterministic Abnormal Metric Trends (MUST interpret into L1 trend_proposals)",
          abnormalTrends.length > 0
            ? abnormalTrends
                .map((t) => {
                  const ent = entityMap.get(t.entity_id);
                  const who = ent ? `${ent.canonical_name}(${ent.display_label})` : t.entity_id;
                  const ptsStr = t.recent_points
                    .map(
                      (p) =>
                        `${p.measured_at.slice(0, 10)}: ${p.value_num}${p.unit}${p.abnormal_flag ? `[${p.abnormal_flag}]` : ""}`,
                    )
                    .join(" -> ");
                  return `- entity_id=${t.entity_id} (${who}) | metric_key=${t.metric_key} (${t.metric_label}) | reason=${t.reason}${t.change_pct !== undefined ? ` (${t.change_pct}%)` : ""} | ref=${t.ref_low ?? "-"}~${t.ref_high ?? "-"} | latest=${t.latest_measured_at.slice(0, 10)} | points: ${ptsStr}`;
                })
                .join("\n")
            : "(none)",
          "",
          "## Recently Rejected Proposals (DO NOT RE-PROPOSE)",
          rejectedProposals.length > 0
            ? rejectedProposals
                .slice(0, 30)
                .map((p) => `- [${p.domain}/${p.kind}] ${p.title}: ${p.summary}`)
                .join("\n")
            : "(none)",
          "",
          "## Graphiti Recent Edges Snapshot",
          graphEdgesSnippet,
          "",
          "Analyze and output strict JSON.",
        ];

        const messages: Message[] = [
          { role: "system", content: DREAMING_SYSTEM_PROMPT, timestamp: now } as unknown as Message,
          { role: "user", content: [{ type: "text", text: promptLines.join("\n") }], timestamp: now },
        ];
        const maxTokens = targetModel.maxTokens > 0 ? Math.min(4_096, targetModel.maxTokens) : 4_096;
        const response = await this.deps.modelRouter.models.completeSimple(
          targetModel,
          { messages },
          { cacheRetention: "none", maxTokens },
        );

        const usage: Usage | undefined = response.usage;
        if (usage && usage.totalTokens > 0) {
          stats.tokens_used += usage.totalTokens;
        }
        const rawText = response.content
          .flatMap((b) => (b.type === "text" ? [b.text] : []))
          .join("\n");
        parsed = parseDreamingJson(rawText);
      }

      const roster = await this.deps.memoryRepo.buildEntityRoster();
      const consumedLogIds = new Set<string>();
      let outboxDirty = false;

      // 2a. Execute L0 MERGE operations (maintaining revert chain via merged_into_id)
      for (const merge of parsed.merges ?? []) {
        const validIds = (merge.source_log_ids ?? []).filter(
          (id) => autoLogMap.has(id) && !consumedLogIds.has(id),
        );
        const mergedSummary = String(merge.merged_summary ?? "").trim();
        const domain = (
          merge.domain && L0_ALLOWED_DOMAINS.has(merge.domain)
            ? merge.domain
            : (autoLogMap.get(validIds[0] ?? "")?.domain ?? "family_life")
        ) as MemoryDomain;
        if (validIds.length < 2 || !mergedSummary || !L0_ALLOWED_DOMAINS.has(domain)) {
          continue;
        }

        // Write refined merged L0 record to Graphiti (or Outbox) and memory_auto_logs
        let episodeUuid: string | null = null;
        let needsOutbox = false;
        if (this.deps.memoryClient.isEnabled()) {
          try {
            const epRes = await this.deps.memoryClient.addEpisode({
              name: `l0_dreaming_merge_${Date.now()}`,
              type: "text",
              body: mergedSummary,
              source_description: `dreaming_merge:${domain}`,
              reference_time: new Date(now).toISOString(),
              entity_roster: roster,
            });
            episodeUuid = epRes.episode_uuid || null;
          } catch {
            needsOutbox = true;
          }
        }

        const newLog = await this.deps.memoryRepo.createAutoLog({
          session_id: "",
          summary: mergedSummary,
          domain,
          graphiti_episode_id: episodeUuid,
          origin: "dreaming",
        });

        if (needsOutbox) {
          await this.deps.memoryRepo.enqueueOutbox("upsert_episode", {
            name: `l0_${newLog.id}`,
            type: "text",
            body: mergedSummary,
            source_description: `dreaming_merge:${domain}`,
            reference_time: new Date(now).toISOString(),
            auto_log_id: newLog.id,
          });
          outboxDirty = true;
        }

        const mergeRes = await this.deps.memoryRepo.markAutoLogsMerged(validIds, newLog.id);
        if (mergeRes.outbox_ids.length > 0) outboxDirty = true;
        for (const id of validIds) consumedLogIds.add(id);
        stats.l0_merged += mergeRes.merged_count;

        actions.push({
          type: "MERGE",
          summary: `合并 ${validIds.length} 条重复 L0 记忆 → 「${mergedSummary}」`,
          detail: {
            source_log_ids: validIds,
            source_summaries: validIds.map((id) => autoLogMap.get(id)?.summary ?? ""),
            merged_into_id: newLog.id,
            merged_summary: mergedSummary,
            domain,
            reason: merge.reason ?? "",
          },
          timestamp: Date.now(),
        });
      }

      // 2b. Execute L0 DECAY operations (expired short-term states)
      for (const decay of parsed.decays ?? []) {
        const logId = String(decay.log_id ?? "").trim();
        if (!logId || consumedLogIds.has(logId)) continue;
        const target = autoLogMap.get(logId);
        if (!target) continue;

        const decayed = await this.deps.memoryRepo.markAutoLogDecayed(logId);
        if (!decayed) continue;
        consumedLogIds.add(logId);
        if (decayed.outbox_id) outboxDirty = true;
        stats.l0_decayed++;

        actions.push({
          type: "DECAY",
          summary: `衰减过期临时记忆：「${target.summary}」`,
          detail: {
            log_id: logId,
            old_summary: target.summary,
            reason: decay.reason ?? "expired short-term state",
          },
          timestamp: Date.now(),
        });
      }

      // 2c. Refresh entity core_summary (never modifies redline facts!)
      for (const upd of parsed.core_summary_updates ?? []) {
        const entId = String(upd.entity_id ?? "").trim();
        const nextSummary = String(upd.new_summary ?? "").trim();
        const existingEnt = entityMap.get(entId);
        if (!existingEnt || !nextSummary || nextSummary === existingEnt.core_summary) continue;

        await this.deps.memoryRepo.updateEntity(entId, { core_summary: nextSummary });
        stats.summaries_updated++;
        actions.push({
          type: "SUMMARY",
          summary: `刷新成员「${existingEnt.canonical_name}」核心摘要`,
          detail: {
            entity_id: entId,
            old_summary: existingEnt.core_summary,
            new_summary: nextSummary,
            reason: upd.reason ?? "",
          },
          timestamp: Date.now(),
        });
      }

      // 3a. Semantic proposals (Episodic -> Semantic patterns, ALWAYS L1)
      const preparedProposals: Array<{
        kind: MemoryProposalKind;
        action: MemoryProposalAction;
        domain: MemoryDomain;
        risk_level: MemoryProposalRiskLevel;
        title: string;
        summary: string;
        target_entity_id: string | null;
        existing_snapshot: Record<string, unknown> | null;
        proposed_payload: Record<string, unknown>;
        clarification_question: string | null;
        confidence: number;
        origin: "dreaming";
        fingerprint?: string | null;
      }> = [];

      for (const sp of parsed.semantic_proposals ?? []) {
        const kind = (sp.kind ?? "fact") as MemoryProposalKind;
        if (!["entity", "relation", "fact", "episode", "metric", "reminder"].includes(kind)) {
          continue;
        }
        const title = String(sp.title ?? "").trim();
        const summary = String(sp.summary ?? title).trim();
        if (!title && !summary) continue;

        const domain = String(sp.domain ?? "family_life") as MemoryDomain;
        const payload: Record<string, unknown> =
          typeof sp.payload === "object" && sp.payload !== null && !Array.isArray(sp.payload)
            ? { ...sp.payload }
            : {};
        const memberHint =
          (typeof sp.member === "string" && sp.member.trim()) ||
          (typeof payload.entity_id === "string" && payload.entity_id) ||
          (typeof payload.entity_name === "string" && payload.entity_name) ||
          "";
        const resolved = memberHint
          ? await this.deps.memoryRepo.resolveEntityByNameOrAlias(memberHint)
          : undefined;
        if (resolved) {
          payload.entity_id = resolved.id;
          payload.entity_name = resolved.canonical_name;
        } else if (memberHint) {
          payload.entity_name = memberHint;
        }

        let action: MemoryProposalAction =
          sp.action === "update" || sp.action === "supersede" || sp.action === "retract"
            ? sp.action
            : "create";
        let riskLevel: MemoryProposalRiskLevel = "L1_high";
        let existingSnapshot: Record<string, unknown> | null = null;

        if (kind === "fact" && resolved && typeof payload.fact_key === "string") {
          const active = await this.deps.memoryRepo.findActiveFactByKey(
            resolved.id,
            payload.fact_key,
          );
          if (active) {
            existingSnapshot = {
              id: active.id,
              fact_key: active.fact_key,
              category: active.category,
              summary: active.summary,
              valid_from: active.valid_from,
              payload: active.payload,
            };
            action = "supersede";
            riskLevel = "L1_conflict";
          }
        }

        preparedProposals.push({
          kind,
          action,
          domain,
          risk_level: riskLevel,
          title: title || summary.slice(0, 40),
          summary,
          target_entity_id: resolved?.id ?? null,
          existing_snapshot: existingSnapshot,
          proposed_payload: payload,
          clarification_question: null,
          confidence: typeof sp.confidence === "number" ? sp.confidence : 0.85,
          origin: "dreaming",
        });
      }

      // 3b. Deterministic abnormal metric trend proposals (fingerprint bound to latest_measured_at)
      const llmTrendMap = new Map<string, NonNullable<RawDreamingOutput["trend_proposals"]>[number]>();
      for (const tp of parsed.trend_proposals ?? []) {
        if (tp.entity_id && tp.metric_key) {
          llmTrendMap.set(`${tp.entity_id}:${tp.metric_key}`, tp);
        }
      }

      const defaultDueDate = new Date(now + 7 * 24 * 60 * 60 * 1000).toISOString().slice(0, 10);
      for (const hit of abnormalTrends) {
        const ent = entityMap.get(hit.entity_id);
        const who = ent ? `${ent.canonical_name}(${ent.display_label})` : hit.entity_id;
        const llmItem = llmTrendMap.get(`${hit.entity_id}:${hit.metric_key}`);
        const ptsSummary = hit.recent_points
          .map(
            (p) =>
              `${p.measured_at.slice(0, 10)} ${p.value_num}${p.unit}${p.abnormal_flag ? `(${p.abnormal_flag})` : ""}`,
          )
          .join(" → ");

        const title =
          llmItem?.title?.trim() ||
          `${ent?.display_label ?? who}「${hit.metric_label}」异常趋势复查提醒`;
        const summary =
          llmItem?.summary?.trim() ||
          (hit.reason === "consecutive_abnormal"
            ? `${who}的${hit.metric_label}连续多次超出参考范围（${ptsSummary}），建议尽快安排复查并咨询医生。`
            : `${who}的${hit.metric_label}连续 3 次单向变化幅度达 ${hit.change_pct ?? 15}%（${ptsSummary}），建议持续关注并适时复查。`);
        const dueAt = llmItem?.due_at?.trim() || defaultDueDate;
        const trendFingerprint = `trend:${hit.entity_id}:${hit.metric_key}:${hit.latest_measured_at.slice(0, 10)}`;

        preparedProposals.push({
          kind: "reminder",
          action: "create",
          domain: hit.domain,
          risk_level: "L1_high",
          title,
          summary,
          target_entity_id: hit.entity_id,
          existing_snapshot: null,
          proposed_payload: {
            entity_id: hit.entity_id,
            entity_name: ent?.canonical_name ?? hit.entity_id,
            due_at: dueAt,
            notes: llmItem?.notes?.trim() || summary,
            trend_metric_key: hit.metric_key,
            latest_measured_at: hit.latest_measured_at.slice(0, 10),
            trend_reason: hit.reason,
            evidence_points: hit.recent_points.map((p) => ({
              measured_at: p.measured_at,
              value_num: p.value_num,
              unit: p.unit,
              abnormal_flag: p.abnormal_flag,
            })),
          },
          clarification_question: null,
          confidence: 0.92,
          origin: "dreaming",
          fingerprint: trendFingerprint,
        });
      }

      if (preparedProposals.length > 0) {
        const batchRes = await this.deps.memoryRepo.createProposalBatch("", preparedProposals, {
          origin: "dreaming",
          rejectedCooldownDays: this.deps.config.rejected_cooldown_days,
        });
        stats.proposals_created = batchRes.proposals.length;
        for (const p of batchRes.proposals) {
          actions.push({
            type: "PROPOSE",
            summary: `生成 L1 洞察提案：[${p.domain}/${p.kind}] ${p.title}`,
            detail: {
              proposal_id: p.id,
              kind: p.kind,
              domain: p.domain,
              title: p.title,
              summary: p.summary,
              fingerprint: p.fingerprint,
            },
            timestamp: Date.now(),
          });
        }
        if (batchRes.proposals.length > 0) {
          await this.deps.onProposalsCreated?.({
            batchId: batchRes.batch_id,
            proposals: batchRes.proposals,
          });
        }
      }

      if (outboxDirty && this.deps.flushOutbox) {
        void this.deps.flushOutbox().catch(() => {});
      }

      const executiveSummary =
        parsed.summary?.trim() ||
        `睡眠巩固完成：兜底整理 ${stats.sessions_harvested} 个会话，合并 ${stats.l0_merged} 条 L0 记忆，衰减 ${stats.l0_decayed} 条过期状态，更新 ${stats.summaries_updated} 条成员摘要，生成 ${stats.proposals_created} 条 L1 提案。`;

      const finished = await this.deps.memoryRepo.finishDreamingRun(run.id, {
        status: "completed",
        stats,
        actions,
        summary: executiveSummary,
      });
      if (finished) this.deps.onDreamingCompleted?.(finished);
      return { accepted: true, run: finished };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      const failed = await this.deps.memoryRepo.finishDreamingRun(run.id, {
        status: "failed",
        stats,
        actions,
        summary: `睡眠巩固运行异常：${msg.slice(0, 200)}`,
        error: msg.slice(0, 1000),
      });
      return { accepted: true, run: failed };
    } finally {
      clearInterval(heartbeat);
      this.localRunning = false;
    }
  }
}
