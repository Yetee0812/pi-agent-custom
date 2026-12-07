import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type { Usage } from "@earendil-works/pi-ai";
import {
  UsageDoc,
  type ConversationId,
  type Cursor,
  type EntryId,
  type EntryRecord,
  type Extension,
  type Harness,
  type ModelRef,
  type Registry,
} from "@earendil-works/pi-durable";
import type { MemoryConfig } from "../config/schema.js";
import type { ModelTierRouter } from "../models/router.js";
import type { MemoryRepository } from "../store/memory-repository.js";
import type {
  MemoryScribeJobRecord,
  MemoryScribeJobResult,
  MemoryScribeTrigger,
} from "../store/types.js";
import { SCRIBE_TOOL_NAMES } from "./context-section.js";

const MAX_ENTRIES_PER_CHUNK = 80;
const MAX_ENTRY_CHARS = 5_000;
const MIN_USER_TEXT_CHARS = 8;
const MAX_JOB_ATTEMPTS = 3;

const DOMAIN_SKILL_FILES = [
  "family-health.md",
  "family-assets.md",
  "family-kids.md",
  "family-home.md",
];

function findSkillsDir(): string | null {
  const candidates = [
    path.resolve(process.cwd(), "skills"),
    path.resolve(process.cwd(), "..", "skills"),
  ];
  try {
    const here = path.dirname(fileURLToPath(import.meta.url));
    candidates.push(
      path.resolve(here, "..", "..", "..", "skills"),
      path.resolve(here, "..", "..", "skills"),
    );
  } catch {
    // ignore
  }
  for (const dir of candidates) {
    if (fs.existsSync(dir) && fs.statSync(dir).isDirectory()) {
      return dir;
    }
  }
  return null;
}

export function loadFamilyDomainSkills(): string {
  const dir = findSkillsDir();
  if (!dir) return "";
  const sections: string[] = [];
  for (const filename of DOMAIN_SKILL_FILES) {
    const full = path.join(dir, filename);
    if (!fs.existsSync(full)) continue;
    try {
      const content = fs.readFileSync(full, "utf8").trim();
      if (content) {
        sections.push(`### Skill: ${filename}\n${content}`);
      }
    } catch {
      // ignore unreadable skill file
    }
  }
  return sections.join("\n\n");
}

function truncateText(text: string, maxChars = MAX_ENTRY_CHARS): string {
  const trimmed = text.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars)}\n[... ${trimmed.length - maxChars} chars truncated]`;
}

function extractUserText(entry: EntryRecord): string {
  const msg = entry.model?.[0];
  if (!msg || msg.role !== "user") return "";
  if (typeof msg.content === "string") return msg.content;
  return msg.content
    .flatMap((b) =>
      b.type === "text"
        ? [b.text]
        : b.type === "image"
          ? ["[User uploaded an image]"]
          : [],
    )
    .join("\n");
}

export interface AnalyzedEntryRange {
  dialogueLines: string[];
  substantiveUserChars: number;
  lastUserEntryId: number;
  lastMainAgentMemoryWriteEntryId: number;
  mainAgentMemoryWrites: string[];
}

export function analyzeConversationEntries(entries: readonly EntryRecord[]): AnalyzedEntryRange {
  const dialogueLines: string[] = [];
  const mainAgentMemoryWrites: string[] = [];
  let substantiveUserChars = 0;
  let lastUserEntryId = 0;
  let lastMainAgentMemoryWriteEntryId = 0;

  for (const entry of entries) {
    const eid = Number(entry.id);
    if (entry.kind === "pi.user") {
      const raw = extractUserText(entry);
      const compact = raw.replace(/\s+/g, "");
      if (compact.length > 0) {
        substantiveUserChars += compact.length;
        lastUserEntryId = Math.max(lastUserEntryId, eid);
        dialogueLines.push(`[User #${eid}]: ${truncateText(raw)}`);
      }
      continue;
    }

    if (entry.kind === "pi.assistant") {
      const msg = entry.model?.[0];
      if (!msg || msg.role !== "assistant") continue;
      const textParts: string[] = [];
      for (const block of msg.content) {
        if (block.type === "text" && block.text.trim()) {
          textParts.push(block.text.trim());
        } else if (block.type === "toolCall") {
          if (block.name === "memory_propose" || block.name === "memory_remember") {
            lastMainAgentMemoryWriteEntryId = Math.max(lastMainAgentMemoryWriteEntryId, eid);
            mainAgentMemoryWrites.push(
              `- entry #${eid} ${block.name}(${truncateText(JSON.stringify(block.arguments ?? {}), 400)})`,
            );
          }
        }
      }
      if (textParts.length > 0) {
        dialogueLines.push(`[Assistant #${eid}]: ${truncateText(textParts.join("\n"))}`);
      }
    }
  }

  return {
    dialogueLines,
    substantiveUserChars,
    lastUserEntryId,
    lastMainAgentMemoryWriteEntryId,
    mainAgentMemoryWrites,
  };
}

function emptyUsage(): Usage {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
  };
}

function sumUsageDoc(doc: { models?: Record<string, Usage>; tools?: Record<string, Usage> } | undefined): Usage {
  const total = emptyUsage();
  if (!doc) return total;
  const buckets = [...Object.values(doc.models ?? {}), ...Object.values(doc.tools ?? {})];
  for (const u of buckets) {
    total.input += Number(u.input ?? 0);
    total.output += Number(u.output ?? 0);
    total.cacheRead += Number(u.cacheRead ?? 0);
    total.cacheWrite += Number(u.cacheWrite ?? 0);
    total.totalTokens += Number(u.totalTokens ?? 0);
    if (u.reasoning !== undefined) {
      total.reasoning = (total.reasoning ?? 0) + Number(u.reasoning);
    }
    total.cost.input += Number(u.cost?.input ?? 0);
    total.cost.output += Number(u.cost?.output ?? 0);
    total.cost.cacheRead += Number(u.cost?.cacheRead ?? 0);
    total.cost.cacheWrite += Number(u.cost?.cacheWrite ?? 0);
    total.cost.total += Number(u.cost?.total ?? 0);
  }
  return total;
}

export interface MemoryScribeRunnerDeps {
  config: MemoryConfig;
  harness: Harness;
  registry: Registry;
  modelRouter: ModelTierRouter;
  memoryRepo: MemoryRepository;
  isSessionMemoryEnabled(sessionId: string): Promise<boolean>;
  onRegisterScribeConversation(scribeConvId: string, job: MemoryScribeJobRecord): void;
  onScribeStatus?(info: { sessionId: string; active: boolean; jobId?: string }): void;
  onScribeUsage?(info: {
    sessionId: string;
    conversationId: string;
    usage: Usage;
  }): Promise<void>;
  maxConcurrency?: number;
}

const SCRIBE_BASE_INSTRUCTIONS = `You are the Family Long-Term Memory Scribe Agent.
Your sole responsibility is to audit a slice of a family conversation and capture ONLY durable, valuable family memories that the primary assistant has NOT already saved.

Workflow (Retrieve-before-Write, Mem0 style):
1. Carefully read the provided conversation slice, the list of items already saved by the primary assistant, and the list of pending / recently rejected proposals.
2. STRICTLY SKIP anything that:
   - Was already written by the primary assistant via \`memory_propose\` or \`memory_remember\`.
   - Matches any pending or recently rejected proposal.
   - Is ephemeral chat noise, coding/debugging chatter, greetings, or unverified assistant speculation.
3. If you discover genuinely omitted durable family information:
   - First call \`memory_member_dossier\` or \`memory_recall\` (and \`memory_metrics_query\` / \`memory_reminders_list\` if relevant) to inspect existing authoritative records and reuse exact \`entity_id\` and \`fact_key\` values.
   - For low-risk daily preferences/hobbies/kids' anecdotes/casual home notes under domains \`family_life\` | \`kids\` | \`home\`, call \`memory_remember\`.
   - For ALL \`health\` (allergies, conditions, medications, medical visits, lab metrics), ALL \`assets\` (policies, IDs masked to last 4 digits, property/vehicle, major bills), member/relation changes, kids' growth metrics, and reminders, call \`memory_propose\` in compact batches (preserve any \`file_id\` references found in the conversation).
4. If nothing durable was missed, make ZERO write tool calls and reply briefly "NOOP".`;

/**
 * Durable queue consumer that runs lightweight zero-container Memory Scribe sub-agents
 * at key session lifecycle checkpoints (beforeCompact, archive, delete, manual, dreaming_step0).
 */
export class MemoryScribeRunner {
  private readonly maxConcurrency: number;
  private readonly runningSessions = new Set<string>();
  private readonly activeWorkers = new Set<Promise<void>>();
  private readonly jobWaiters = new Map<string, Array<(job: MemoryScribeJobRecord) => void>>();
  private readonly domainSkillsText: string;
  private stopped = false;
  private kicking = false;

  constructor(private readonly deps: MemoryScribeRunnerDeps) {
    this.maxConcurrency = deps.maxConcurrency ?? 2;
    this.domainSkillsText = loadFamilyDomainSkills();
  }

  async start(): Promise<void> {
    this.stopped = false;
    await this.deps.memoryRepo.recoverInterruptedScribeJobs(MAX_JOB_ATTEMPTS);
    const mappings = await this.deps.memoryRepo.listRecentScribeConvMappings(200);
    for (const m of mappings) {
      this.deps.onRegisterScribeConversation(m.scribe_conversation_id, m.job);
    }
    this.kick();
  }

  stop(): void {
    this.stopped = true;
  }

  async waitForIdle(): Promise<void> {
    while (this.activeWorkers.size > 0) {
      await Promise.allSettled([...this.activeWorkers]);
    }
  }

  /**
   * Reads the maximum EntryId committed to a conversation via `conv.entries()` (descending, limit 1).
   */
  async getLatestEntryId(conversationId: string): Promise<number> {
    const conv = await this.deps.harness
      .conversation(Number(conversationId) as ConversationId, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    if (!conv) return 0;
    const page = await conv
      .entries({ order: "descending" }, 1, undefined, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    const top = page?.items[0];
    return top ? Number(top.id) : 0;
  }

  /**
   * Fast (< 10ms) durable enqueue to `memory_scribe_jobs` + async worker wakeup.
   */
  async enqueueRange(input: {
    sessionId: string;
    conversationId: string;
    fromEntryId: number;
    toEntryId: number;
    trigger: MemoryScribeTrigger;
  }): Promise<{ job: MemoryScribeJobRecord; created: boolean } | null> {
    if (input.toEntryId < input.fromEntryId || input.toEntryId <= 0) {
      return null;
    }
    const res = await this.deps.memoryRepo.enqueueScribeJob({
      session_id: input.sessionId,
      conversation_id: input.conversationId,
      from_entry_id: input.fromEntryId,
      to_entry_id: input.toEntryId,
      trigger: input.trigger,
    });
    this.kick();
    return res;
  }

  /**
   * Enqueues the tail [cursor.last_entry_id + 1 .. maxEntryId] for a session if non-empty.
   */
  async enqueueSessionTail(input: {
    sessionId: string;
    conversationId: string;
    trigger: MemoryScribeTrigger;
    skipEnabledCheck?: boolean;
  }): Promise<{ job: MemoryScribeJobRecord; created: boolean } | null> {
    if (!input.skipEnabledCheck) {
      const enabled = await this.deps.isSessionMemoryEnabled(input.sessionId);
      if (!enabled) return null;
    }
    const maxEntryId = await this.getLatestEntryId(input.conversationId);
    const cursor = await this.deps.memoryRepo.getDistillationCursor(input.sessionId);
    const prevLast = cursor?.last_entry_id ?? 0;
    if (maxEntryId <= prevLast) return null;

    return this.enqueueRange({
      sessionId: input.sessionId,
      conversationId: input.conversationId,
      fromEntryId: prevLast + 1,
      toEntryId: maxEntryId,
      trigger: input.trigger,
    });
  }

  /**
   * Waits until a specific job reaches a terminal state (`completed` | `skipped` | `failed`).
   */
  async waitForJob(jobId: string, timeoutMs = 150_000): Promise<MemoryScribeJobRecord> {
    const current = await this.deps.memoryRepo.getScribeJob(jobId);
    if (!current) {
      throw new Error(`Scribe job not found: ${jobId}`);
    }
    if (
      current.status === "completed" ||
      current.status === "skipped" ||
      current.status === "failed"
    ) {
      return current;
    }

    return new Promise<MemoryScribeJobRecord>((resolve, reject) => {
      const timer = setTimeout(() => {
        reject(new Error(`Timed out waiting for scribe job ${jobId}`));
      }, timeoutMs);
      timer.unref();

      const list = this.jobWaiters.get(jobId) ?? [];
      list.push((job) => {
        clearTimeout(timer);
        resolve(job);
      });
      this.jobWaiters.set(jobId, list);
      this.kick();
    });
  }

  private notifyWaiters(job: MemoryScribeJobRecord): void {
    const waiters = this.jobWaiters.get(job.id);
    if (!waiters || waiters.length === 0) return;
    this.jobWaiters.delete(job.id);
    for (const cb of waiters) {
      try {
        cb(job);
      } catch {
        // ignore
      }
    }
  }

  kick(): void {
    if (this.stopped || this.kicking) return;
    this.kicking = true;
    queueMicrotask(() => {
      this.kicking = false;
      void this.pump();
    });
  }

  private async pump(): Promise<void> {
    if (this.stopped) return;
    while (!this.stopped && this.activeWorkers.size < this.maxConcurrency) {
      const job = await this.deps.memoryRepo
        .claimNextPendingScribeJob(this.runningSessions)
        .catch(() => undefined);
      if (!job) break;

      this.runningSessions.add(job.session_id);
      const worker = this.executeJob(job)
        .catch((err) => {
          console.warn(`[memory-scribe] unexpected error for job ${job.id}:`, err);
        })
        .finally(() => {
          this.runningSessions.delete(job.session_id);
          this.activeWorkers.delete(worker);
          if (!this.stopped) this.kick();
        });
      this.activeWorkers.add(worker);
    }
  }

  private async readEntriesRange(
    conversationId: string,
    fromEntryId: number,
    toEntryId: number,
  ): Promise<EntryRecord[]> {
    const conv = await this.deps.harness.conversation(
      Number(conversationId) as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (!conv) return [];

    const out: EntryRecord[] = [];
    let cursor: Cursor | undefined = undefined;
    while (true) {
      const page = await conv.entries(
        {
          minEntryId: fromEntryId as EntryId,
          maxEntryId: toEntryId as EntryId,
          order: "ascending",
        },
        200,
        cursor,
        BACKGROUND_CONTEXT,
      );
      for (const item of page.items) {
        out.push(item);
      }
      if (!page.next || page.items.length === 0) break;
      cursor = page.next;
    }
    return out;
  }

  private async resolveScribeModelRef(originConversationId: string): Promise<{
    modelRef: ModelRef;
    thinkingLevel: "off" | "minimal" | "low" | "medium" | "high";
  }> {
    const cfg = this.deps.config;
    const models = this.deps.modelRouter.models;

    if (cfg.scribe_model_ref && cfg.scribe_model_ref.trim().length > 0) {
      const route = this.deps.modelRouter.resolve({ model_ref: cfg.scribe_model_ref.trim() });
      const candidate = models.getModel(route.modelRef.provider, route.modelRef.modelId);
      if (candidate) {
        return { modelRef: route.modelRef, thinkingLevel: "off" };
      }
    }

    const tierRoute = this.deps.modelRouter.resolve({ model_tier: cfg.scribe_model_tier });
    const tierModel = models.getModel(tierRoute.modelRef.provider, tierRoute.modelRef.modelId);
    if (tierModel) {
      const auth = await models.getAuth(tierModel).catch(() => undefined);
      if (auth !== undefined) {
        return { modelRef: tierRoute.modelRef, thinkingLevel: "off" };
      }
    }

    const originConv = await this.deps.harness
      .conversation(Number(originConversationId) as ConversationId, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    const originAgent = await originConv?.agent(BACKGROUND_CONTEXT).catch(() => undefined);
    if (originAgent?.model) {
      return { modelRef: originAgent.model, thinkingLevel: "off" };
    }
    return { modelRef: tierRoute.modelRef, thinkingLevel: "off" };
  }

  private async executeJob(job: MemoryScribeJobRecord): Promise<void> {
    this.deps.onScribeStatus?.({ sessionId: job.session_id, active: true, jobId: job.id });
    try {
      // Check if memory is enabled on the agent (if the session still exists)
      const memoryEnabled = await this.deps.isSessionMemoryEnabled(job.session_id);
      if (!memoryEnabled && job.trigger !== "manual") {
        await this.advanceCursor(job.session_id, job.to_entry_id);
        const finished = await this.deps.memoryRepo.finishScribeJob(job.id, "skipped", {
          skipped_reason: "agent_memory_disabled",
        });
        if (finished) this.notifyWaiters(finished);
        return;
      }

      // Read raw uncompacted history directly via pi-durable conv.entries()
      const rawEntries = await this.readEntriesRange(
        job.conversation_id,
        job.from_entry_id,
        job.to_entry_id,
      );

      // 0-Token pre-filter
      const overall = analyzeConversationEntries(rawEntries);
      if (overall.substantiveUserChars < MIN_USER_TEXT_CHARS) {
        await this.advanceCursor(job.session_id, job.to_entry_id);
        const finished = await this.deps.memoryRepo.finishScribeJob(job.id, "skipped", {
          skipped_reason: "no_substantive_user_dialogue",
        });
        if (finished) this.notifyWaiters(finished);
        return;
      }

      if (
        overall.lastMainAgentMemoryWriteEntryId > 0 &&
        overall.lastMainAgentMemoryWriteEntryId >= overall.lastUserEntryId
      ) {
        await this.advanceCursor(job.session_id, job.to_entry_id);
        const finished = await this.deps.memoryRepo.finishScribeJob(job.id, "skipped", {
          skipped_reason: "already_captured_by_main_agent",
        });
        if (finished) this.notifyWaiters(finished);
        return;
      }

      // Partition large ranges into chunks of at most 80 entries
      const chunks: EntryRecord[][] = [];
      for (let i = 0; i < rawEntries.length; i += MAX_ENTRIES_PER_CHUNK) {
        chunks.push(rawEntries.slice(i, i + MAX_ENTRIES_PER_CHUNK));
      }

      const proposalsBefore = (
        await this.deps.memoryRepo.listProposals({ session_id: job.session_id, limit: 500 })
      ).length;
      const autoLogsBefore = (
        await this.deps.memoryRepo.listAutoLogs({ session_id: job.session_id, limit: 200 })
      ).length;

      let totalTokensUsed = 0;
      const aggregateUsage = emptyUsage();

      for (const chunk of chunks) {
        const analysis = analyzeConversationEntries(chunk);
        if (analysis.substantiveUserChars < MIN_USER_TEXT_CHARS) continue;
        const usage = await this.runScribeAgentOnChunk(job, analysis);
        totalTokensUsed += usage.totalTokens;
        aggregateUsage.input += usage.input;
        aggregateUsage.output += usage.output;
        aggregateUsage.cacheRead += usage.cacheRead;
        aggregateUsage.cacheWrite += usage.cacheWrite;
        aggregateUsage.totalTokens += usage.totalTokens;
        aggregateUsage.cost.input += usage.cost.input;
        aggregateUsage.cost.output += usage.cost.output;
        aggregateUsage.cost.cacheRead += usage.cost.cacheRead;
        aggregateUsage.cost.cacheWrite += usage.cost.cacheWrite;
        aggregateUsage.cost.total += usage.cost.total;
      }

      // Advance distillation cursor ONLY after all chunks succeeded
      await this.advanceCursor(job.session_id, job.to_entry_id);

      if (aggregateUsage.totalTokens > 0) {
        await this.deps
          .onScribeUsage?.({
            sessionId: job.session_id,
            conversationId: job.conversation_id,
            usage: aggregateUsage,
          })
          .catch(() => {});
      }

      const proposalsAfter = (
        await this.deps.memoryRepo.listProposals({ session_id: job.session_id, limit: 500 })
      ).length;
      const autoLogsAfter = (
        await this.deps.memoryRepo.listAutoLogs({ session_id: job.session_id, limit: 200 })
      ).length;

      const result: MemoryScribeJobResult = {
        proposals_created: Math.max(0, proposalsAfter - proposalsBefore),
        auto_saved: Math.max(0, autoLogsAfter - autoLogsBefore),
        tokens_used: totalTokensUsed,
      };
      const finished = await this.deps.memoryRepo.finishScribeJob(job.id, "completed", result);
      if (finished) this.notifyWaiters(finished);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      console.warn(`[memory-scribe] job=${job.id} session=${job.session_id} failed:`, msg);
      // Do NOT advance distillation cursor on failure; retry if under attempt cap
      const finalStatus = job.attempts < MAX_JOB_ATTEMPTS ? "pending" : "failed";
      const finished = await this.deps.memoryRepo.finishScribeJob(
        job.id,
        finalStatus,
        {},
        msg.slice(0, 1000),
      );
      if (finalStatus === "failed" && finished) {
        this.notifyWaiters(finished);
      }
    } finally {
      this.deps.onScribeStatus?.({ sessionId: job.session_id, active: false, jobId: job.id });
    }
  }

  private async advanceCursor(sessionId: string, toEntryId: number): Promise<void> {
    await this.deps.memoryRepo.upsertDistillationCursor({
      session_id: sessionId,
      last_entry_id: toEntryId,
      status: "idle",
      last_error: null,
    });
  }

  private async runScribeAgentOnChunk(
    job: MemoryScribeJobRecord,
    analysis: AnalyzedEntryRange,
  ): Promise<Usage> {
    const snap = this.deps.registry.snapshot();
    const memoryExt = snap.extension("harness.family-memory");
    if (!memoryExt) {
      throw new Error("harness.family-memory extension is not registered");
    }

    const scribeAllowed = new Set<string>(SCRIBE_TOOL_NAMES);
    const scribeTools = (memoryExt.tools ?? []).filter((t) => scribeAllowed.has(t.name));
    const extensions: Extension[] = [memoryExt];

    const { modelRef, thinkingLevel } = await this.resolveScribeModelRef(job.conversation_id);
    const systemInstructions = this.domainSkillsText
      ? `${SCRIBE_BASE_INSTRUCTIONS}\n\n## Family Domain Extraction Guidelines\n\n${this.domainSkillsText}`
      : SCRIBE_BASE_INSTRUCTIONS;

    // Create ownerless background pi-durable conversation (zero container, zero sessions row)
    const scribeConv = await this.deps.harness.createConversation(
      {
        ownership: { kind: "ownerless" },
        agent: {
          model: modelRef,
          thinkingLevel,
          extensions,
          tools: scribeTools,
          instructions: systemInstructions,
          maxTurns: this.deps.config.scribe_max_turns,
        },
      },
      BACKGROUND_CONTEXT,
    );

    const scribeConvId = String(scribeConv.id);
    await this.deps.memoryRepo.setScribeJobConversationId(job.id, scribeConvId);
    this.deps.onRegisterScribeConversation(scribeConvId, {
      ...job,
      scribe_conversation_id: scribeConvId,
    });

    const [roster, pendingProposals, rejectedProposals] = await Promise.all([
      this.deps.memoryRepo.buildEntityRoster(),
      this.deps.memoryRepo.listProposals({ status: "pending", limit: 40 }),
      this.deps.memoryRepo.listRecentRejectedProposals(this.deps.config.rejected_cooldown_days, 40),
    ]);

    const todayIso = new Date().toISOString().slice(0, 10);
    const userPrompt = [
      `Today's date: ${todayIso}`,
      `Origin session_id: ${job.session_id} | Trigger: ${job.trigger} | Entry range: ${job.from_entry_id}..${job.to_entry_id}`,
      "",
      "## Known Family Entity Roster",
      roster.length > 0
        ? roster
            .map(
              (e) =>
                `- ${e.canonical_name} (label=${e.display_label}, id=${e.entity_id}, type=${e.entity_type}, aliases=[${e.aliases.join(", ")}])`,
            )
            .join("\n")
        : "(none yet)",
      "",
      "## Already Written by Primary Agent in This Slice (DO NOT DUPLICATE)",
      analysis.mainAgentMemoryWrites.length > 0
        ? analysis.mainAgentMemoryWrites.join("\n")
        : "(none)",
      "",
      "## Existing Pending Proposals (DO NOT DUPLICATE)",
      pendingProposals.length > 0
        ? pendingProposals
            .map((p) => `- [${p.domain}/${p.kind}] ${p.title}: ${p.summary}`)
            .join("\n")
        : "(none)",
      "",
      "## Recently Rejected Proposals (STRICTLY RESPECT USER REJECTION — DO NOT RE-PROPOSE)",
      rejectedProposals.length > 0
        ? rejectedProposals
            .map((p) => `- [${p.domain}/${p.kind}] ${p.title}: ${p.summary}`)
            .join("\n")
        : "(none)",
      "",
      "<conversation_slice>",
      analysis.dialogueLines.join("\n\n"),
      "</conversation_slice>",
      "",
      "Audit the slice above. First check existing dossier/memories when needed, then submit ONLY genuinely omitted durable items via `memory_remember` (L0) or `memory_propose` (L1). If nothing was omitted, reply NOOP.",
    ].join("\n");

    const submission = await scribeConv.submit(
      {
        type: "input",
        content: userPrompt,
        requestId: `scribe:${job.id}:${job.attempts}:${analysis.lastUserEntryId}`,
      },
      BACKGROUND_CONTEXT,
    );

    const timeoutMs = this.deps.config.scribe_timeout_ms;
    let timeoutHandle: NodeJS.Timeout | undefined;
    try {
      const settled = await Promise.race([
        submission.wait(BACKGROUND_CONTEXT),
        new Promise<never>((_, reject) => {
          timeoutHandle = setTimeout(() => {
            void scribeConv.abort(BACKGROUND_CONTEXT).catch(() => {});
            reject(new Error(`Memory Scribe timed out after ${timeoutMs}ms`));
          }, timeoutMs);
          timeoutHandle.unref();
        }),
      ]);
      if (settled.status !== "done") {
        throw new Error(`Memory Scribe finished with status=${settled.status}`);
      }
    } finally {
      if (timeoutHandle) clearTimeout(timeoutHandle);
    }

    const usageDoc = await this.deps.harness
      .snapshot(UsageDoc, scribeConv.id, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    return sumUsageDoc(
      usageDoc as { models?: Record<string, Usage>; tools?: Record<string, Usage> } | undefined,
    );
  }
}
