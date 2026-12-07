import fs from "node:fs";
import path from "node:path";
import type { Api, Message, Model, Usage } from "@earendil-works/pi-ai";
import {
  AgentDoc,
  CompactionTask,
  hook,
  type EntryId,
  type EntryRecord,
  type HookRegistration,
} from "@earendil-works/pi-durable";
import type { CompactionConfig } from "../config/schema.js";
import type { ModelTierRouter } from "../models/router.js";
import type { SessionRecord, TodoItem } from "../store/types.js";
import { SessionTodosDoc } from "../tools/builtin/todo-write.js";

const TOOL_RESULT_MAX_CHARS = 2_000;
const MAX_ARTIFACTS_LISTED = 50;

const CUSTOM_SUMMARIZATION_SYSTEM_PROMPT = `You are a context summarization assistant. Your task is to read a conversation between a user and an AI assistant, then produce a structured summary following the exact format specified.

Do NOT continue the conversation. Do NOT respond to any questions in the conversation. ONLY output the structured summary.`;

const CUSTOM_SUMMARIZATION_PROMPT = `The messages above are a conversation to summarize. Create a structured context checkpoint summary that another LLM will use to continue the work. If the conversation starts with an earlier summary, preserve its information and fold the newer messages into it.

Use this EXACT format:

## Goal
[What is the user trying to accomplish? Can be multiple items if the session covers different tasks.]

## Constraints & Preferences
- [Any constraints, preferences, or requirements mentioned by user]
- [Or "(none)" if none were mentioned]

## Progress
### Done
- [x] [Completed tasks/changes]

### In Progress
- [ ] [Current work]

### Blocked
- [Issues preventing progress, if any]

## Key Decisions
- **[Decision]**: [Brief rationale]

## Next Steps
1. [Ordered list of what should happen next]

## Critical Context
- [Any data, examples, file paths, or references needed to continue]
- [Or "(none)" if not applicable]

Keep each section concise. Preserve exact file paths (including any still-relevant /workspace/.harness/artifacts/* paths), function names, and error messages.`;

export interface ArtifactSummaryEntry {
  name: string;
  containerPath: string;
  sizeBytes: number;
}

export interface BeforeCompactEnqueueInfo {
  sessionId: string;
  conversationId: string;
  maxCompactedEntryId: number;
  firstKeptEntryId: number;
}

export interface CompactionHookContext {
  compactionConfig: CompactionConfig;
  modelRouter: ModelTierRouter;
  resolveSessionByConversation(conversationId: string): Promise<SessionRecord | undefined>;
  onBeforeCompactEnqueue?(info: BeforeCompactEnqueueInfo): Promise<void>;
  onSummaryUsage?(info: {
    sessionId: string;
    conversationId: string;
    modelKey: string;
    usage: Usage;
    durationMs: number;
  }): Promise<void>;
}

/**
 * Computes the highest real EntryId strictly inside the compacted slice (`< firstKept`),
 * filtering out any leading previous-compaction head marker so the scribe cursor never
 * leaks into the uncompacted active tail.
 */
export function resolveMaxCompactedEntryId(
  entries: readonly EntryRecord[],
  firstKept: EntryId,
): number {
  const firstKeptNum = Number(firstKept);
  let maxId = 0;
  for (let i = 0; i < entries.length; i++) {
    const entry = entries[i]!;
    // Skip leading prior compaction head marker
    if (i === 0 && (entry.kind === "pi.compaction" || entry.head !== undefined)) {
      continue;
    }
    const eid = Number(entry.id);
    if (Number.isFinite(eid) && eid < firstKeptNum && eid > maxId) {
      maxId = eid;
    }
  }
  return maxId;
}

/**
 * Lists offloaded artifacts directly from host `workspace_dir/.harness/artifacts/` (0 container startup).
 */
export function listSessionArtifacts(
  workspaceDir: string,
  maxFiles = MAX_ARTIFACTS_LISTED,
): ArtifactSummaryEntry[] {
  const artifactsDir = path.join(workspaceDir, ".harness", "artifacts");
  let entries: fs.Dirent[];
  try {
    entries = fs.readdirSync(artifactsDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const collected: Array<ArtifactSummaryEntry & { mtimeMs: number }> = [];
  for (const entry of entries) {
    if (!entry.isFile()) continue;
    try {
      const stat = fs.statSync(path.join(artifactsDir, entry.name));
      collected.push({
        name: entry.name,
        containerPath: `/workspace/.harness/artifacts/${entry.name}`,
        sizeBytes: stat.size,
        mtimeMs: stat.mtimeMs,
      });
    } catch {
      // Ignore vanished/unreadable files
    }
  }

  collected.sort((a, b) => b.mtimeMs - a.mtimeMs || a.name.localeCompare(b.name));
  return collected.slice(0, maxFiles).map(({ name, containerPath, sizeBytes }) => ({
    name,
    containerPath,
    sizeBytes,
  }));
}

function formatBytes(sizeBytes: number): string {
  if (sizeBytes < 1024) return `${sizeBytes} B`;
  if (sizeBytes < 1024 * 1024) return `${(sizeBytes / 1024).toFixed(1)} KB`;
  return `${(sizeBytes / (1024 * 1024)).toFixed(2)} MB`;
}

function extractTextContent(
  content: string | ReadonlyArray<{ type: string; text?: string }>,
): string {
  if (typeof content === "string") return content;
  return content
    .flatMap((block) => (block.type === "text" && typeof block.text === "string" ? [block.text] : []))
    .join("\n");
}

function truncateToolText(text: string, maxChars: number): string {
  if (text.length <= maxChars) return text;
  return `${text.slice(0, maxChars)}\n\n[... ${text.length - maxChars} more characters truncated]`;
}

export function serializeMessagesForSummary(messages: readonly Message[]): string {
  const parts: string[] = [];
  for (const message of messages) {
    if (message.role === "user") {
      const text = extractTextContent(message.content);
      if (text.length > 0) parts.push(`[User]: ${text}`);
    } else if (message.role === "assistant") {
      const textBlocks = message.content.flatMap((b) => (b.type === "text" ? [b.text] : []));
      const calls = message.content.flatMap((b) =>
        b.type === "toolCall"
          ? [
              `${b.name}(${Object.entries(b.arguments)
                .map(([k, v]) => `${k}=${JSON.stringify(v)}`)
                .join(", ")})`,
            ]
          : [],
      );
      if (textBlocks.length > 0) parts.push(`[Assistant]: ${textBlocks.join("\n")}`);
      if (calls.length > 0) parts.push(`[Assistant tool calls]: ${calls.join("; ")}`);
    } else if (message.role === "toolResult") {
      const text = extractTextContent(message.content);
      if (text.length > 0) {
        parts.push(`[Tool result]: ${truncateToolText(text, TOOL_RESULT_MAX_CHARS)}`);
      }
    }
  }
  return parts.join("\n\n");
}

export function buildCustomSummaryPrompt(input: {
  messages: readonly Message[];
  artifacts: readonly ArtifactSummaryEntry[];
  todos: readonly TodoItem[];
  instructions?: string;
}): string {
  const sections: string[] = [
    `<conversation>\n${serializeMessagesForSummary(input.messages)}\n</conversation>`,
  ];

  if (input.artifacts.length > 0) {
    const artifactLines = input.artifacts.map(
      (a) => `- ${a.containerPath} (${formatBytes(a.sizeBytes)})`,
    );
    sections.push(
      [
        "<offloaded_artifacts>",
        "The following offloaded tool outputs exist in this session workspace:",
        ...artifactLines,
        "Preserve any still-relevant /workspace/.harness/artifacts/* paths in ## Critical Context so later turns can inspect them.",
        "</offloaded_artifacts>",
      ].join("\n"),
    );
  }

  if (input.todos.length > 0) {
    const todoLines = input.todos.map(
      (t) => `- [${t.status}] (${t.id}) ${t.content}${t.notes ? ` — ${t.notes}` : ""}`,
    );
    sections.push(
      [
        "<session_todos>",
        "Current authoritative session task list (ensure ## Progress stays consistent with this snapshot):",
        ...todoLines,
        "</session_todos>",
      ].join("\n"),
    );
  }

  const focus =
    input.instructions && input.instructions.trim().length > 0
      ? `\n\nAdditional focus: ${input.instructions.trim()}`
      : "";
  sections.push(`${CUSTOM_SUMMARIZATION_PROMPT}${focus}`);

  return sections.join("\n\n");
}

/**
 * Creates a `CompactionTask` `beforeCompact` hook that:
 * 1. Uses a lightweight summary model/thinking level (avoiding deep-thinking cost)
 * 2. Injects host `.harness/artifacts/` file index (0 container startup) & Todo consistency snapshot
 * 3. Guards against duplicate re-billing on task restart via durable `api.memo` + attempt cap + timeout
 * 4. Safely falls back to `pi-durable`'s default compaction by returning `undefined` (NEVER `decline`) on any failure
 */
export function createCompactionHook(ctx: CompactionHookContext): HookRegistration {
  return hook(CompactionTask, {
    beforeCompact: async (compaction, api, context) => {
      const session = await ctx.resolveSessionByConversation(String(api.conversationId));
      if (!session) return undefined;

      // Branch 2 (non-blocking, <10ms): durably enqueue compacted range [cursor+1 .. maxCompactedEntryId] to memory_scribe_jobs
      if (ctx.onBeforeCompactEnqueue) {
        const maxCompactedEntryId = resolveMaxCompactedEntryId(
          compaction.entries,
          compaction.firstKept,
        );
        if (maxCompactedEntryId > 0) {
          await ctx
            .onBeforeCompactEnqueue({
              sessionId: session.id,
              conversationId: String(api.conversationId),
              maxCompactedEntryId,
              firstKeptEntryId: Number(compaction.firstKept),
            })
            .catch((err) => {
              console.warn(`[compaction-hook] onBeforeCompactEnqueue failed for ${session.id}:`, err);
            });
        }
      }

      const cfg = ctx.compactionConfig;
      const artifacts = listSessionArtifacts(session.workspace_dir);
      const todosDoc = await api
        .snapshot(SessionTodosDoc, api.conversationId, context)
        .catch(() => undefined);
      const todos = todosDoc?.items ?? [];

      const agentDoc = await api
        .snapshot(AgentDoc, api.conversationId, context)
        .catch(() => undefined);
      const currentModelRef = agentDoc?.model;
      const currentThinkingLevel = agentDoc?.thinkingLevel ?? "off";
      const summaryThinkingLevel = cfg.summary_thinking_level ?? "off";

      // Resolve summary model with safe fallback to current session model
      let targetModel: Model<Api> | undefined;
      if (cfg.summary_model_ref && cfg.summary_model_ref.trim().length > 0) {
        const explicitRef = ctx.modelRouter.resolve({ model_ref: cfg.summary_model_ref.trim() }).modelRef;
        targetModel = api.models.getModel(explicitRef.provider, explicitRef.modelId);
        if (!targetModel) {
          console.warn(
            `[compaction-hook] Configured summary_model_ref "${cfg.summary_model_ref}" not found; falling back to default compaction`,
          );
          return undefined;
        }
      } else {
        const tierRef = ctx.modelRouter.resolve({ model_tier: cfg.summary_model_tier }).modelRef;
        const candidate = api.models.getModel(tierRef.provider, tierRef.modelId);
        if (candidate) {
          const auth = await api.models.getAuth(candidate).catch(() => undefined);
          if (auth !== undefined) {
            targetModel = candidate;
          }
        }
        if (!targetModel && currentModelRef) {
          targetModel = api.models.getModel(currentModelRef.provider, currentModelRef.modelId);
        }
      }

      if (!targetModel) return undefined;

      const modelDiffers =
        !currentModelRef ||
        targetModel.provider !== currentModelRef.provider ||
        targetModel.id !== currentModelRef.modelId;
      const thinkingDiffers = summaryThinkingLevel !== currentThinkingLevel;
      const explicitModel = Boolean(cfg.summary_model_ref && cfg.summary_model_ref.trim().length > 0);

      // Skip custom hook when nothing needs customization (use pi-durable's native durable summarize phase)
      if (
        artifacts.length === 0 &&
        todos.length === 0 &&
        !explicitModel &&
        !modelDiffers &&
        !thinkingDiffers
      ) {
        return undefined;
      }

      // 1. Return previously memoized custom summary if this task restarted after generating it
      const cachedSummary = await api.memo<string>("harness.compaction.summary", context);
      if (typeof cachedSummary === "string" && cachedSummary.length > 0) {
        return { kind: "summary", summary: cachedSummary };
      }

      // 2. Enforce durable per-task attempt cap to bound non-durable LLM call retries across crashes
      const maxAttempts = cfg.summary_max_attempts ?? 2;
      let claimedSlot: string | undefined;
      for (let attempt = 1; attempt <= maxAttempts; attempt++) {
        const slotKey = `harness.compaction.attempt.${attempt}`;
        const existing = await api.memo<number>(slotKey, context);
        if (existing === undefined) {
          await api.memo<number>(slotKey, api.now(), context);
          claimedSlot = slotKey;
          break;
        }
      }
      if (!claimedSlot) {
        console.warn(
          `[compaction-hook] Attempt cap (${maxAttempts}) reached for task ${String(api.taskId)}; falling back to default compaction`,
        );
        return undefined;
      }

      const userPrompt = buildCustomSummaryPrompt({
        messages: compaction.messages,
        artifacts,
        todos,
        instructions: compaction.instructions,
      });

      const thresholds = ctx.modelRouter.resolveCompactionThresholds(cfg, null, {
        provider: targetModel.provider,
        modelId: targetModel.id,
      });
      const reserveBudget = Math.floor(0.8 * thresholds.reserveTokens);
      const modelMax = targetModel.maxTokens > 0 ? targetModel.maxTokens : 8_192;
      const maxTokens = Math.max(1_024, Math.min(reserveBudget, modelMax));

      const controller = new AbortController();
      const timeoutMs = cfg.summary_timeout_ms ?? 60_000;
      const timer = setTimeout(() => {
        controller.abort(new Error(`Custom compaction summary timed out after ${timeoutMs}ms`));
      }, timeoutMs);
      const parentSignal = context.abortSignal;
      const onParentAbort = () => controller.abort(parentSignal?.reason);
      if (parentSignal) {
        if (parentSignal.aborted) {
          clearTimeout(timer);
          throw parentSignal.reason ?? new Error("Compaction aborted");
        }
        parentSignal.addEventListener("abort", onParentAbort, { once: true });
      }

      const startedAt = Date.now();
      try {
        const now = api.now();
        const response = await api.models.completeSimple(
          targetModel,
          {
            messages: [
              { role: "system", content: CUSTOM_SUMMARIZATION_SYSTEM_PROMPT, timestamp: now },
              { role: "user", content: [{ type: "text", text: userPrompt }], timestamp: now },
            ],
          },
          {
            cacheRetention: "none",
            maxTokens,
            signal: controller.signal,
            ...(summaryThinkingLevel === "off" ? {} : { reasoning: summaryThinkingLevel }),
          },
        );

        if (parentSignal?.aborted) {
          throw parentSignal.reason ?? new Error("Compaction aborted");
        }

        const durationMs = Date.now() - startedAt;
        const modelKey = `${response.provider}/${response.model}`;

        if (response.usage && response.usage.totalTokens > 0) {
          console.info(
            `[compaction-hook] summary call session=${session.id} model=${modelKey} tokens=${response.usage.totalTokens} cost=$${response.usage.cost.total.toFixed(6)} duration=${durationMs}ms stopReason=${response.stopReason}`,
          );
          await ctx
            .onSummaryUsage?.({
              sessionId: session.id,
              conversationId: String(api.conversationId),
              modelKey,
              usage: response.usage,
              durationMs,
            })
            .catch(() => {});
        }

        if (
          response.stopReason !== "stop" ||
          response.content.some((block) => block.type === "toolCall")
        ) {
          console.warn(
            `[compaction-hook] Custom summary unusable (stopReason=${response.stopReason}, error=${response.errorMessage ?? "none"}); falling back to default compaction`,
          );
          return undefined;
        }

        const summary = response.content
          .flatMap((block) => (block.type === "text" ? [block.text] : []))
          .join("\n")
          .trim();

        if (!summary) {
          console.warn(
            "[compaction-hook] Custom summary produced empty text; falling back to default compaction",
          );
          return undefined;
        }

        await api.memo<string>("harness.compaction.summary", summary, context);
        return { kind: "summary", summary };
      } catch (err) {
        if (parentSignal?.aborted) {
          throw err;
        }
        const msg = err instanceof Error ? err.message : String(err);
        console.warn(
          `[compaction-hook] Custom summarization failed (${msg}); falling back to default compaction`,
        );
        // Return undefined (NOT "decline") so pi-durable falls back to its built-in summarization
        return undefined;
      } finally {
        clearTimeout(timer);
        if (parentSignal) {
          parentSignal.removeEventListener("abort", onParentAbort);
        }
      }
    },
  });
}
