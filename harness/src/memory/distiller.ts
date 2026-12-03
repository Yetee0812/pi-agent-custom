import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Api, Message, Model, Usage } from "@earendil-works/pi-ai";
import type { ConversationId, EntryRecord, Harness } from "@earendil-works/pi-durable";
import type { MemoryConfig } from "../config/schema.js";
import type { ModelTierRouter } from "../models/router.js";
import type { MemoryRepository } from "../store/memory-repository.js";
import type {
  MemoryAutoLogRecord,
  MemoryDomain,
  MemoryProposalAction,
  MemoryProposalKind,
  MemoryProposalRecord,
  MemoryProposalRiskLevel,
} from "../store/types.js";
import type { MemoryServiceClient } from "./client.js";

const L0_ALLOWED_DOMAINS = new Set<string>(["family_life", "kids", "home"]);

const DISTILLATION_SYSTEM_PROMPT = `You are a Family Personal Agent long-term memory distiller.
Your job is to inspect newly completed conversation turns and extract ONLY durable, worthwhile family long-term memories.

Return STRICT JSON ONLY (no markdown fences, no commentary) with this exact shape:
{
  "l0_memories": [
    {
      "domain": "family_life" | "kids" | "home",
      "summary": "Concise Chinese memory statement using canonical names",
      "entity_names": ["canonical name"],
      "confidence": 0.92
    }
  ],
  "proposals": [
    {
      "kind": "entity" | "relation" | "fact" | "episode" | "metric" | "reminder",
      "action": "create" | "update" | "supersede" | "retract",
      "domain": "health" | "family_life" | "schedule" | "assets" | "kids" | "home",
      "title": "Short Chinese title",
      "summary": "Clear human-readable Chinese description",
      "member": "Canonical name, alias, or entity_id (optional if ambiguous or household-wide)",
      "confidence": 0.9,
      "ambiguous": false,
      "clarification_question": null,
      "payload": {}
    }
  ]
}

Strict rules:
1. Do NOT extract ephemeral chat noise, greetings, or assistant guesses. If nothing is worth remembering, return {"l0_memories": [], "proposals": []}.
2. L0 ("l0_memories"): ONLY non-critical daily preferences, hobbies, kids' funny anecdotes, or casual home notes under domains "family_life" | "kids" | "home" with high confidence (>= 0.85) and unambiguous person attribution.
3. L1 ("proposals"): MUST be used for:
   - ALL "health" facts (allergies, chronic conditions, medications/dosage changes -> kind="fact", is_redline=true, stable fact_key like "med:amlodipine" or "allergy:penicillin"), medical visits/checkups (kind="episode"), and lab/vital numbers (kind="metric" with standard metric_key, value_num, unit, ref_low, ref_high, measured_at).
   - ALL "assets" items (insurance policies, IDs/passports, property/vehicle, major bills). NEVER store full ID/bank/policy numbers; mask to last 4 digits only.
   - ALL family member / relation additions or edits (kind="entity" / "relation").
   - ALL key reminders (follow-up visits, vaccines, renewals, birthdays, filter replacements -> kind="reminder" with due_at YYYY-MM-DD and optional recurrence_rule).
   - ANY ambiguous reference (e.g. "他最近血压高" when unclear which family member): set ambiguous=true, confidence<0.8, and provide a polite Chinese clarification_question.
4. Reuse existing fact_key values from the provided Active Facts list whenever an existing medication, diagnosis, allergy, or policy is updated or changed!
5. Preserve any attached file_id references found in the conversation (e.g. [Attached image file_id=file_xxx ...]) in payload.source_file_ids or payload.file_id / payload.file_ids.
6. Keep output compact: emit at most 15 proposals per turn. For bulky lab/checkup reports, create 1 concise "episode" summarizing the checkup, "fact" items for diagnoses/allergies/medications, and "metric" items focused on abnormal findings and key longitudinal tracking indicators (e.g. BP, glucose, lipids, uric acid, liver/kidney, height/weight) rather than dumping every normal sub-item.`;

const MAX_ENTRY_CHARS = 6_000;

export interface DistillResult {
  session_id: string;
  skipped: boolean;
  reason?: string;
  entries_processed: number;
  last_entry_id: number;
  auto_saved: MemoryAutoLogRecord[];
  proposals: MemoryProposalRecord[];
  batch_id: string | null;
}

export interface RawDistillationOutput {
  l0_memories?: Array<{
    domain?: string;
    summary?: string;
    entity_names?: string[];
    confidence?: number;
  }>;
  proposals?: Array<{
    kind?: string;
    action?: string;
    domain?: string;
    title?: string;
    summary?: string;
    member?: string | null;
    confidence?: number;
    ambiguous?: boolean;
    clarification_question?: string | null;
    payload?: Record<string, unknown>;
  }>;
}

export interface TurnDistillerDeps {
  config: MemoryConfig;
  harness: Harness;
  modelRouter: ModelTierRouter;
  memoryRepo: MemoryRepository;
  memoryClient: MemoryServiceClient;
  resolveSession(sessionId: string): Promise<{ id: string; conversation_id: string } | undefined>;
  onDistillationStatus(info: { sessionId: string; active: boolean }): void;
  onProposalsCreated(info: {
    sessionId: string;
    batchId: string;
    proposals: MemoryProposalRecord[];
    source: "distiller";
  }): Promise<void>;
  onAutoSaved(info: {
    sessionId: string;
    logs: MemoryAutoLogRecord[];
  }): Promise<void>;
  onDistillUsage?(info: {
    sessionId: string;
    conversationId: string;
    modelKey: string;
    usage: Usage;
    durationMs: number;
  }): Promise<void>;
}

function truncateEntryText(text: string): string {
  const trimmed = text.trim();
  if (trimmed.length <= MAX_ENTRY_CHARS) return trimmed;
  return `${trimmed.slice(0, MAX_ENTRY_CHARS)}\n[... ${trimmed.length - MAX_ENTRY_CHARS} chars truncated]`;
}

function extractEntryText(entry: EntryRecord): string | null {
  const msg = entry.model?.[0];
  if (!msg) return null;
  if (msg.role === "user") {
    const content = msg.content;
    const text =
      typeof content === "string"
        ? content
        : content
            .flatMap((b) =>
              b.type === "text"
                ? [b.text]
                : b.type === "image"
                  ? ["[User uploaded an image]"]
                  : [],
            )
            .join("\n");
    return text.trim() ? `[User]: ${truncateEntryText(text)}` : null;
  }
  if (msg.role === "assistant") {
    const text = msg.content
      .flatMap((b) => (b.type === "text" ? [b.text] : []))
      .join("\n")
      .trim();
    return text ? `[Assistant]: ${truncateEntryText(text)}` : null;
  }
  return null;
}

export function parseDistillationJson(rawText: string): RawDistillationOutput {
  const cleaned = rawText
    .trim()
    .replace(/^```(?:json)?\s*/i, "")
    .replace(/\s*```$/i, "")
    .trim();
  const start = cleaned.indexOf("{");
  const end = cleaned.lastIndexOf("}");
  if (start === -1 || end === -1 || end < start) {
    return { l0_memories: [], proposals: [] };
  }
  try {
    const parsed = JSON.parse(cleaned.slice(start, end + 1)) as RawDistillationOutput;
    return {
      l0_memories: Array.isArray(parsed.l0_memories) ? parsed.l0_memories : [],
      proposals: Array.isArray(parsed.proposals) ? parsed.proposals : [],
    };
  } catch {
    return { l0_memories: [], proposals: [] };
  }
}

export class TurnDistillationWorker {
  private readonly debounceTimers = new Map<string, NodeJS.Timeout>();
  private readonly inFlight = new Set<string>();

  constructor(private readonly deps: TurnDistillerDeps) {}

  scheduleOnIdle(sessionId: string): void {
    const cfg = this.deps.config;
    if (!cfg.enabled || !cfg.auto_distill_on_idle) return;

    const existing = this.debounceTimers.get(sessionId);
    if (existing) clearTimeout(existing);

    const delayMs = cfg.distill_debounce_ms;
    const timer = setTimeout(() => {
      this.debounceTimers.delete(sessionId);
      void this.distillSession(sessionId, { trigger: "idle" }).catch((err) => {
        console.warn(`[memory-distiller] idle distillation failed for ${sessionId}:`, err);
      });
    }, delayMs);
    timer.unref();
    this.debounceTimers.set(sessionId, timer);
  }

  cancelScheduled(sessionId: string): void {
    const existing = this.debounceTimers.get(sessionId);
    if (existing) {
      clearTimeout(existing);
      this.debounceTimers.delete(sessionId);
    }
  }

  stopAll(): void {
    for (const timer of this.debounceTimers.values()) {
      clearTimeout(timer);
    }
    this.debounceTimers.clear();
  }

  private async resolveDistillModel(conversationId: string): Promise<Model<Api> | undefined> {
    const cfg = this.deps.config;
    const models = this.deps.modelRouter.models;

    if (cfg.distill_model_ref && cfg.distill_model_ref.trim().length > 0) {
      const explicit = this.deps.modelRouter.resolve({ model_ref: cfg.distill_model_ref.trim() }).modelRef;
      const candidate = models.getModel(explicit.provider, explicit.modelId);
      if (candidate) return candidate;
    }

    const tierRef = this.deps.modelRouter.resolve({ model_tier: cfg.distill_model_tier }).modelRef;
    const tierModel = models.getModel(tierRef.provider, tierRef.modelId);
    if (tierModel) {
      const auth = await models.getAuth(tierModel).catch(() => undefined);
      if (auth !== undefined) return tierModel;
    }

    const conv = await this.deps.harness
      .conversation(Number(conversationId) as ConversationId, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    const agent = await conv?.agent(BACKGROUND_CONTEXT).catch(() => undefined);
    if (agent?.model) {
      return models.getModel(agent.model.provider, agent.model.modelId);
    }
    return tierModel;
  }

  async distillSession(
    sessionId: string,
    opts?: { trigger?: "idle" | "before_compact" | "manual"; force?: boolean },
  ): Promise<DistillResult> {
    this.cancelScheduled(sessionId);

    if (!this.deps.config.enabled && !opts?.force) {
      return {
        session_id: sessionId,
        skipped: true,
        reason: "memory_disabled",
        entries_processed: 0,
        last_entry_id: 0,
        auto_saved: [],
        proposals: [],
        batch_id: null,
      };
    }

    if (this.inFlight.has(sessionId)) {
      return {
        session_id: sessionId,
        skipped: true,
        reason: "already_running",
        entries_processed: 0,
        last_entry_id: 0,
        auto_saved: [],
        proposals: [],
        batch_id: null,
      };
    }

    const session = await this.deps.resolveSession(sessionId);
    if (!session) {
      return {
        session_id: sessionId,
        skipped: true,
        reason: "session_not_found",
        entries_processed: 0,
        last_entry_id: 0,
        auto_saved: [],
        proposals: [],
        batch_id: null,
      };
    }

    this.inFlight.add(sessionId);
    this.deps.onDistillationStatus({ sessionId, active: true });

    const cursor = await this.deps.memoryRepo.getDistillationCursor(sessionId);
    const prevLastEntryId = cursor?.last_entry_id ?? 0;

    try {
      const conv = await this.deps.harness.conversation(
        Number(session.conversation_id) as ConversationId,
        BACKGROUND_CONTEXT,
      );
      if (!conv) {
        return {
          session_id: sessionId,
          skipped: true,
          reason: "conversation_missing",
          entries_processed: 0,
          last_entry_id: prevLastEntryId,
          auto_saved: [],
          proposals: [],
          batch_id: null,
        };
      }

      const view = await conv.context(BACKGROUND_CONTEXT);
      const newEntries = view.entries.filter((e) => Number(e.id) > prevLastEntryId);
      const maxEntryId =
        newEntries.length > 0
          ? Math.max(...newEntries.map((e) => Number(e.id)))
          : prevLastEntryId;

      const dialogueLines: string[] = [];
      for (const entry of newEntries) {
        if (entry.kind !== "pi.user" && entry.kind !== "pi.assistant") continue;
        const line = extractEntryText(entry);
        if (line) dialogueLines.push(line);
      }

      if (dialogueLines.length === 0) {
        if (maxEntryId > prevLastEntryId) {
          await this.deps.memoryRepo.upsertDistillationCursor({
            session_id: sessionId,
            last_entry_id: maxEntryId,
            status: "idle",
            last_error: null,
          });
        }
        return {
          session_id: sessionId,
          skipped: true,
          reason: "no_new_dialogue",
          entries_processed: 0,
          last_entry_id: maxEntryId,
          auto_saved: [],
          proposals: [],
          batch_id: null,
        };
      }

      await this.deps.memoryRepo.upsertDistillationCursor({
        session_id: sessionId,
        last_entry_id: prevLastEntryId,
        status: "running",
        last_error: null,
      });

      const targetModel = await this.resolveDistillModel(session.conversation_id);
      if (!targetModel) {
        throw new Error("No model available for memory distillation");
      }

      const [roster, activeFacts] = await Promise.all([
        this.deps.memoryRepo.buildEntityRoster(),
        this.deps.memoryRepo.listFacts({ status: "active" }),
      ]);

      const todayIso = new Date().toISOString().slice(0, 10);
      const userPrompt = [
        `Today's date: ${todayIso}`,
        "",
        "Known Family Entity Roster:",
        roster.length > 0
          ? roster
              .map(
                (e) =>
                  `- ${e.canonical_name} (label=${e.display_label}, id=${e.entity_id}, type=${e.entity_type}, aliases=[${e.aliases.join(", ")}])`,
              )
              .join("\n")
          : "(none yet)",
        "",
        "Current Active Facts (reuse fact_key when updating):",
        activeFacts.length > 0
          ? activeFacts
              .slice(0, 50)
              .map(
                (f) =>
                  `- entity_id=${f.entity_id} | domain=${f.domain} | category=${f.category} | fact_key=${f.fact_key} | summary=${f.summary}`,
              )
              .join("\n")
          : "(none yet)",
        "",
        "<new_conversation_turns>",
        dialogueLines.join("\n\n"),
        "</new_conversation_turns>",
        "",
        "Extract durable memories as strict JSON.",
      ].join("\n");

      const startedAt = Date.now();
      const now = Date.now();
      const messages: Message[] = [
        { role: "system", content: DISTILLATION_SYSTEM_PROMPT, timestamp: now } as unknown as Message,
        { role: "user", content: [{ type: "text", text: userPrompt }], timestamp: now },
      ];

      const maxTokens =
        targetModel.maxTokens > 0 ? Math.min(8_192, targetModel.maxTokens) : 8_192;

      const response = await this.deps.modelRouter.models.completeSimple(
        targetModel,
        { messages },
        {
          cacheRetention: "none",
          maxTokens,
        },
      );

      const durationMs = Date.now() - startedAt;
      const modelKey = `${response.provider}/${response.model}`;
      if (response.usage && response.usage.totalTokens > 0) {
        console.info(
          `[memory-distiller] session=${sessionId} model=${modelKey} tokens=${response.usage.totalTokens} duration=${durationMs}ms stopReason=${response.stopReason}`,
        );
        await this.deps
          .onDistillUsage?.({
            sessionId,
            conversationId: session.conversation_id,
            modelKey,
            usage: response.usage,
            durationMs,
          })
          .catch(() => {});
      }

      const rawText = response.content
        .flatMap((b) => (b.type === "text" ? [b.text] : []))
        .join("\n");

      if (response.stopReason !== "stop") {
        const salvaged = parseDistillationJson(rawText);
        const hasSalvaged =
          (salvaged.l0_memories?.length ?? 0) > 0 || (salvaged.proposals?.length ?? 0) > 0;
        if (response.stopReason === "length" && hasSalvaged) {
          console.warn(
            `[memory-distiller] session=${sessionId} hit maxTokens=${maxTokens}; salvaged partial JSON`,
          );
        } else {
          throw new Error(
            `Distillation model stopped with ${response.stopReason}: ${response.errorMessage ?? "output truncated before valid JSON"}`,
          );
        }
      }

      const parsed = parseDistillationJson(rawText);

      const entryRange = {
        from_entry_id: prevLastEntryId + 1,
        to_entry_id: maxEntryId,
        trigger: opts?.trigger ?? "manual",
      };

      const { autoSaved, proposals, batchId } = await this.commitDistilledOutput(
        sessionId,
        parsed,
        entryRange,
        roster,
      );

      await this.deps.memoryRepo.upsertDistillationCursor({
        session_id: sessionId,
        last_entry_id: maxEntryId,
        status: "idle",
        last_error: null,
      });

      return {
        session_id: sessionId,
        skipped: false,
        entries_processed: dialogueLines.length,
        last_entry_id: maxEntryId,
        auto_saved: autoSaved,
        proposals,
        batch_id: batchId,
      };
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      await this.deps.memoryRepo
        .upsertDistillationCursor({
          session_id: sessionId,
          last_entry_id: prevLastEntryId,
          status: "failed",
          last_error: msg.slice(0, 500),
        })
        .catch(() => {});
      throw err;
    } finally {
      this.inFlight.delete(sessionId);
      this.deps.onDistillationStatus({ sessionId, active: false });
    }
  }

  private async commitDistilledOutput(
    sessionId: string,
    parsed: RawDistillationOutput,
    entryRange: Record<string, unknown>,
    roster: Awaited<ReturnType<MemoryRepository["buildEntityRoster"]>>,
  ): Promise<{
    autoSaved: MemoryAutoLogRecord[];
    proposals: MemoryProposalRecord[];
    batchId: string | null;
  }> {
    const cfg = this.deps.config;
    const autoSaved: MemoryAutoLogRecord[] = [];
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
      source_entry_range: Record<string, unknown>;
    }> = [];

    // 1. Evaluate L0 candidates with strict server-side risk gating
    for (const item of parsed.l0_memories ?? []) {
      const summary = String(item.summary ?? "").trim();
      if (!summary) continue;
      const domain = String(item.domain ?? "family_life") as MemoryDomain;
      const confidence = typeof item.confidence === "number" ? item.confidence : 0.8;

      const eligibleForAutoCommit =
        cfg.auto_commit_l0 &&
        L0_ALLOWED_DOMAINS.has(domain) &&
        confidence >= cfg.l0_confidence_threshold;

      if (!eligibleForAutoCommit) {
        const entityName = item.entity_names?.[0];
        const resolved = entityName
          ? await this.deps.memoryRepo.resolveEntityByNameOrAlias(entityName)
          : undefined;
        preparedProposals.push({
          kind: "fact",
          action: "create",
          domain,
          risk_level: confidence < 0.8 ? "L1_ambiguous" : "L1_high",
          title: summary.slice(0, 40),
          summary,
          target_entity_id: resolved?.id ?? null,
          existing_snapshot: null,
          proposed_payload: {
            category: "preference",
            fact_key: `pref:${summary.slice(0, 24)}`,
            is_redline: false,
            ...(resolved ? { entity_id: resolved.id, entity_name: resolved.canonical_name } : {}),
            ...(entityName && !resolved ? { entity_name: entityName } : {}),
          },
          clarification_question:
            confidence < 0.8 ? `请问这条生活记录是否准确：「${summary}」？` : null,
          confidence,
          source_entry_range: entryRange,
        });
        continue;
      }

      // Direct L0 commit to Graphiti (with outbox fallback if memory-service is unreachable)
      let episodeUuid: string | null = null;
      let needsOutbox = false;
      if (this.deps.memoryClient.isEnabled()) {
        try {
          const epRes = await this.deps.memoryClient.addEpisode({
            name: `l0_${sessionId}_${Date.now()}`,
            type: "text",
            body: summary,
            source_description: `l0_auto_distill:${domain}`,
            reference_time: new Date().toISOString(),
            entity_roster: roster,
          });
          episodeUuid = epRes.episode_uuid || null;
        } catch {
          needsOutbox = true;
        }
      }

      const log = await this.deps.memoryRepo.createAutoLog({
        session_id: sessionId,
        summary,
        domain,
        graphiti_episode_id: episodeUuid,
      });

      if (needsOutbox) {
        await this.deps.memoryRepo.enqueueOutbox("upsert_episode", {
          name: `l0_${log.id}`,
          type: "text",
          body: summary,
          source_description: `l0_auto_distill:${domain}`,
          reference_time: new Date().toISOString(),
          auto_log_id: log.id,
        });
      }

      autoSaved.push(log);
    }

    // 2. Evaluate L1 proposals with conflict detection & ambiguity checks
    for (const raw of parsed.proposals ?? []) {
      const kind = (raw.kind ?? "fact") as MemoryProposalKind;
      if (!["entity", "relation", "fact", "episode", "metric", "reminder"].includes(kind)) {
        continue;
      }
      const title = String(raw.title ?? "").trim();
      const summary = String(raw.summary ?? title).trim();
      if (!title && !summary) continue;

      const domain = String(raw.domain ?? "family_life") as MemoryDomain;
      const payload: Record<string, unknown> =
        typeof raw.payload === "object" && raw.payload !== null && !Array.isArray(raw.payload)
          ? { ...raw.payload }
          : {};
      const confidence = typeof raw.confidence === "number" ? raw.confidence : 0.85;

      const memberHint =
        (typeof raw.member === "string" && raw.member.trim()) ||
        (typeof payload.entity_id === "string" && payload.entity_id.trim()) ||
        (typeof payload.entity_name === "string" && payload.entity_name.trim()) ||
        "";

      const resolvedEntity = memberHint
        ? await this.deps.memoryRepo.resolveEntityByNameOrAlias(memberHint)
        : undefined;
      const targetEntityId = resolvedEntity?.id ?? null;

      if (resolvedEntity) {
        payload.entity_id = resolvedEntity.id;
        payload.entity_name = resolvedEntity.canonical_name;
      } else if (memberHint) {
        payload.entity_name = memberHint;
      }

      let action: MemoryProposalAction =
        raw.action === "update" || raw.action === "supersede" || raw.action === "retract"
          ? raw.action
          : "create";
      let riskLevel: MemoryProposalRiskLevel = "L1_high";
      let existingSnapshot: Record<string, unknown> | null = null;
      let clarificationQuestion =
        typeof raw.clarification_question === "string" && raw.clarification_question.trim()
          ? raw.clarification_question.trim()
          : null;

      // Conflict detection against active facts
      if (kind === "fact" && targetEntityId) {
        const factKey =
          typeof payload.fact_key === "string" && payload.fact_key.trim()
            ? payload.fact_key.trim()
            : undefined;
        if (factKey) {
          const existing = await this.deps.memoryRepo.findActiveFactByKey(targetEntityId, factKey);
          if (existing) {
            existingSnapshot = {
              id: existing.id,
              fact_key: existing.fact_key,
              category: existing.category,
              summary: existing.summary,
              valid_from: existing.valid_from,
              payload: existing.payload,
            };
            action = action === "retract" ? "retract" : "supersede";
            riskLevel = "L1_conflict";
          }
        }
      }

      const missingRequiredMember =
        (kind === "fact" || kind === "metric") && !targetEntityId && !memberHint;
      if (raw.ambiguous || confidence < 0.8 || missingRequiredMember || clarificationQuestion) {
        if (riskLevel !== "L1_conflict") {
          riskLevel = "L1_ambiguous";
        }
        if (!clarificationQuestion) {
          clarificationQuestion = `请问您刚才提到的「${title || summary}」具体是指哪位家庭成员，以及相关细节（如剂量/数值/日期）是否确认？`;
        }
      }

      preparedProposals.push({
        kind,
        action,
        domain,
        risk_level: riskLevel,
        title: title || summary.slice(0, 40),
        summary,
        target_entity_id: targetEntityId,
        existing_snapshot: existingSnapshot,
        proposed_payload: payload,
        clarification_question: clarificationQuestion,
        confidence,
        source_entry_range: entryRange,
      });
    }

    if (autoSaved.length > 0) {
      await this.deps.onAutoSaved({ sessionId, logs: autoSaved });
    }

    let proposals: MemoryProposalRecord[] = [];
    let batchId: string | null = null;
    if (preparedProposals.length > 0) {
      const created = await this.deps.memoryRepo.createProposalBatch(sessionId, preparedProposals);
      proposals = created.proposals;
      batchId = created.batch_id;
      await this.deps.onProposalsCreated({
        sessionId,
        batchId,
        proposals,
        source: "distiller",
      });
    }

    return { autoSaved, proposals, batchId };
  }
}
