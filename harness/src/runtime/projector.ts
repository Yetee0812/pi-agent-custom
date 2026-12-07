import crypto from "node:crypto";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import type {
  ConversationId,
  ConversationView,
  ConversationWatch,
  EntryId,
  EntryRecord,
  Harness,
  LiveState,
  RunFailureReason,
} from "@earendil-works/pi-durable";
import type { ControlPlaneRepository } from "../store/repositories.js";
import type { PersistedEventType, SessionStatus, StopReason, TodoItem } from "../store/types.js";
import { SessionTodosDoc, summarizeTodoCounts } from "../tools/builtin/todo-write.js";
import type { SessionEventBus } from "./event-bus.js";

interface WatchState {
  sessionId: string;
  conversationId: string;
  watch: ConversationWatch;
  lastPartialText: string;
  lastPartialThinking: string;
  lastToolOutputs: Map<string, string>;
  lastStatus: SessionStatus;
  lastFailureKey: string | null;
  lastCompactionSignature: string;
  lastCompactionFailureTaskId: string | null;
  projectedEntryIds: Set<string>;
}

function mapRunFailureToStopReason(reason: RunFailureReason): StopReason {
  switch (reason) {
    case "aborted":
      return "interrupted";
    case "turn_limit":
      return "max_turns";
    case "restart_limit":
      return "restart_limit";
    default:
      return "error";
  }
}

export function extractCompactionSummary(entry: EntryRecord): string {
  const msg = entry.model?.[0];
  if (!msg || !("content" in msg)) return "";
  let raw = "";
  if (typeof msg.content === "string") {
    raw = msg.content;
  } else if (Array.isArray(msg.content)) {
    raw = msg.content
      .filter((b): b is { type: "text"; text: string } => b.type === "text" && typeof b.text === "string")
      .map((b) => b.text)
      .join("\n");
  }
  const wrappedMatch = raw.match(/<summary>\r?\n?([\s\S]*?)\r?\n?<\/summary>/);
  if (wrappedMatch && wrappedMatch[1] !== undefined) {
    return wrappedMatch[1].trim();
  }
  return raw.trim();
}

function isTodoItemArray(value: unknown): value is TodoItem[] {
  if (!Array.isArray(value)) return false;
  return value.every(
    (item) =>
      typeof item === "object" &&
      item !== null &&
      typeof (item as TodoItem).id === "string" &&
      typeof (item as TodoItem).content === "string" &&
      typeof (item as TodoItem).status === "string",
  );
}

function canonicalTodosSignature(items: unknown): string {
  if (!isTodoItemArray(items)) return "[]";
  return JSON.stringify(
    items.map((item) => ({
      id: item.id,
      content: item.content,
      status: item.status,
      ...(typeof item.notes === "string" && item.notes.length > 0 ? { notes: item.notes } : {}),
    })),
  );
}

/**
 * Observes `pi-durable` conversations via `watch()` and projects:
 * 1. Committed entries -> durable `events` table with monotonic `seq` & idempotent `source_key`
 *    (assistant replies, tool calls/results, compaction summaries, todo updates)
 * 2. Live generation partial text/thinking, tool output, & compaction status -> ephemeral SSE events (no `seq`)
 * 3. Session status transitions (`running` / `waiting_input` / `idle` / `error`), compaction failures, & `pi.usage` sync
 */
export class EventProjector {
  private readonly watches = new Map<string, WatchState>();

  constructor(
    private readonly harness: Harness,
    private readonly repo: ControlPlaneRepository,
    private readonly bus: SessionEventBus,
    private readonly callbacks?: {
      onSessionIdle?: (sessionId: string, stopReason: StopReason) => void;
    },
  ) {}

  async emitPersisted(
    sessionId: string,
    type: PersistedEventType,
    payload: Record<string, unknown>,
    opts?: { threadId?: string; requestId?: string | null; sourceKey?: string | null },
  ): Promise<void> {
    const { event, inserted } = await this.repo.appendEvent({
      session_id: sessionId,
      thread_id: opts?.threadId ?? sessionId,
      type,
      payload,
      request_id: opts?.requestId ?? null,
      source_key: opts?.sourceKey ?? null,
    });
    if (inserted) {
      this.bus.publishPersisted(event);
    }
  }

  async attachSession(sessionId: string, conversationId: string): Promise<void> {
    if (this.watches.has(sessionId)) return;
    const conv = await this.harness.conversation(
      Number(conversationId) as ConversationId,
      BACKGROUND_CONTEXT,
    );
    if (!conv) return;

    const cursor = await this.repo.getEventCursor(sessionId);
    const session = await this.repo.getSession(sessionId);
    const watch = await conv.watch(BACKGROUND_CONTEXT, {
      ...(cursor.last_entry_id ? { from: Number(cursor.last_entry_id) as EntryId } : {}),
      min: 50,
      max: 100,
    });

    const state: WatchState = {
      sessionId,
      conversationId,
      watch,
      lastPartialText: "",
      lastPartialThinking: "",
      lastToolOutputs: new Map(),
      lastStatus: session?.status ?? "idle",
      lastFailureKey: null,
      lastCompactionSignature: "",
      lastCompactionFailureTaskId: null,
      projectedEntryIds: new Set(),
    };
    this.watches.set(sessionId, state);

    // Project any entries that committed before watch attached (crash catch-up)
    await this.processView(state, watch.value);

    // One-time cold-start fallback for non-empty todos if entries aged out of window
    await this.syncTodosOnAttach(state);

    watch.start(async (call) => {
      if (call.kind !== "value") return;
      await this.processView(state, call.value);
    });
  }

  async detachSession(sessionId: string): Promise<void> {
    const state = this.watches.get(sessionId);
    if (!state) return;
    this.watches.delete(sessionId);
    this.bus.setInFlightSnapshot(sessionId, null);
    this.bus.setCompactionStatus(sessionId, null);
    await state.watch.stop().catch(() => {});
  }

  async detachAll(): Promise<void> {
    const ids = [...this.watches.keys()];
    for (const id of ids) {
      await this.detachSession(id);
    }
  }

  private async syncTodosOnAttach(state: WatchState): Promise<void> {
    const doc = await this.harness
      .snapshot(SessionTodosDoc, Number(state.conversationId) as ConversationId, BACKGROUND_CONTEXT)
      .catch(() => undefined);
    const items = doc?.items ?? [];
    if (items.length === 0) return;

    const latest = await this.repo.getLatestEventByType(state.sessionId, "session.todos_updated");
    const docSig = canonicalTodosSignature(items);
    if (latest && canonicalTodosSignature(latest.payload.items) === docSig) {
      return;
    }

    const digest = crypto.createHash("sha256").update(docSig).digest("hex").slice(0, 16);
    await this.emitPersisted(
      state.sessionId,
      "session.todos_updated",
      {
        items,
        counts: summarizeTodoCounts(items),
      },
      { sourceKey: `todos:sync:${digest}` },
    );
  }

  private async processView(state: WatchState, view: ConversationView): Promise<void> {
    const { sessionId } = state;

    // 1. Project newly committed entries in order
    for (const entry of view.entries) {
      const entryIdStr = String(entry.id);
      if (state.projectedEntryIds.has(entryIdStr)) continue;
      state.projectedEntryIds.add(entryIdStr);
      await this.projectEntry(state, entry);
      await this.repo.updateEventCursorEntry(sessionId, entryIdStr);
    }

    // 2. Sync usage if present
    const usage = view.docs["pi.usage"];
    if (usage) {
      await this.repo.updateSessionUsage(sessionId, usage as Record<string, unknown>).catch(() => {});
    }

    // 3. Emit ephemeral streaming deltas and compaction status from `pi.live`
    const live = view.docs["pi.live"] as LiveState | undefined;
    this.emitLiveDeltas(state, live);
    this.emitLiveCompactionStatus(state, live);

    // 4. Emit persisted compaction failure once per distinct failed task
    await this.syncCompactionFailure(state, live);

    // 5. Sync session status transitions
    await this.syncSessionStatus(state, live);
  }

  private async projectEntry(state: WatchState, entry: EntryRecord): Promise<void> {
    const { sessionId, conversationId } = state;

    if (entry.kind === "pi.assistant") {
      const assistantMsg = entry.model?.[0];
      if (!assistantMsg || assistantMsg.role !== "assistant") return;

      let thinkingText = "";
      let answerText = "";
      const toolCalls: Array<{ id: string; name: string; arguments: Record<string, unknown> }> = [];

      for (const block of assistantMsg.content) {
        if (block.type === "thinking") {
          thinkingText += block.thinking;
        } else if (block.type === "text") {
          answerText += block.text;
        } else if (block.type === "toolCall") {
          toolCalls.push({
            id: block.id,
            name: block.name,
            arguments: (block.arguments ?? {}) as Record<string, unknown>,
          });
        }
      }

      if (thinkingText.length > 0) {
        await this.emitPersisted(
          sessionId,
          "agent.thinking",
          {
            entry_id: entry.id,
            thinking: thinkingText,
          },
          { sourceKey: `entry:${entry.id}:thinking` },
        );
      }

      if (answerText.length > 0) {
        await this.emitPersisted(
          sessionId,
          "agent.message",
          {
            entry_id: entry.id,
            content: answerText,
            model: assistantMsg.model,
            provider: assistantMsg.provider,
            stop_reason: assistantMsg.stopReason,
            usage: assistantMsg.usage,
          },
          { sourceKey: `entry:${entry.id}:message` },
        );
      }

      for (const tc of toolCalls) {
        await this.emitPersisted(
          sessionId,
          "agent.tool_use",
          {
            entry_id: entry.id,
            tool_use_id: tc.id,
            name: tc.name,
            input: tc.arguments,
          },
          { sourceKey: `entry:${entry.id}:tool_use:${tc.id}` },
        );
      }
      return;
    }

    if (entry.kind === "pi.tool-result") {
      const msg = entry.model?.[0];
      if (!msg || msg.role !== "toolResult") return;

      const text = msg.content
        .filter((b): b is { type: "text"; text: string } => b.type === "text")
        .map((b) => b.text)
        .join("\n");

      await this.emitPersisted(
        sessionId,
        "agent.tool_result",
        {
          entry_id: entry.id,
          tool_use_id: msg.toolCallId,
          name: msg.toolName,
          content: text,
          is_error: Boolean(msg.isError),
          details: entry.data ?? null,
        },
        { sourceKey: `entry:${entry.id}:tool_result` },
      );

      // Project structured todo updates keyed by tool_use_id (replay-safe & preserves A->B->A transitions)
      if (msg.toolName === "todo_write" && !msg.isError) {
        const msgDetails =
          typeof msg.details === "object" && msg.details !== null
            ? (msg.details as Record<string, unknown>)
            : undefined;
        let items: TodoItem[];
        if (msgDetails && isTodoItemArray(msgDetails.items)) {
          items = msgDetails.items;
        } else {
          const doc = await this.harness
            .snapshot(SessionTodosDoc, Number(conversationId) as ConversationId, BACKGROUND_CONTEXT)
            .catch(() => undefined);
          items = doc?.items ?? [];
        }
        await this.emitPersisted(
          sessionId,
          "session.todos_updated",
          {
            items,
            counts: summarizeTodoCounts(items),
          },
          { sourceKey: `todos:${msg.toolCallId}` },
        );
      }
      return;
    }

    if (entry.kind === "pi.compaction") {
      const summary = extractCompactionSummary(entry);
      const dataObj =
        typeof entry.data === "object" && entry.data !== null
          ? (entry.data as Record<string, unknown>)
          : undefined;
      const reason = typeof dataObj?.reason === "string" ? dataObj.reason : "manual";

      await this.emitPersisted(
        sessionId,
        "session.compacted",
        {
          entry_id: entry.id,
          reason,
          first_kept_entry_id: entry.head ?? null,
          summary,
        },
        { sourceKey: `entry:${entry.id}:compaction` },
      );
    }
  }

  private emitLiveDeltas(state: WatchState, live: LiveState | undefined): void {
    const { sessionId } = state;
    const partial = live?.generation?.message;

    if (partial && Array.isArray(partial.content)) {
      let fullText = "";
      let fullThinking = "";
      for (const block of partial.content) {
        if (block.type === "text") fullText += block.text;
        else if (block.type === "thinking") fullThinking += block.thinking;
      }

      if (fullThinking.length > state.lastPartialThinking.length) {
        const delta = fullThinking.startsWith(state.lastPartialThinking)
          ? fullThinking.slice(state.lastPartialThinking.length)
          : fullThinking;
        state.lastPartialThinking = fullThinking;
        this.bus.publishEphemeral({
          session_id: sessionId,
          thread_id: sessionId,
          type: "agent.thinking_delta",
          payload: { delta },
          created_at: Date.now(),
        });
      }

      if (fullText.length > state.lastPartialText.length) {
        const delta = fullText.startsWith(state.lastPartialText)
          ? fullText.slice(state.lastPartialText.length)
          : fullText;
        state.lastPartialText = fullText;
        this.bus.publishEphemeral({
          session_id: sessionId,
          thread_id: sessionId,
          type: "agent.message_delta",
          payload: { delta },
          created_at: Date.now(),
        });
      }

      this.bus.setInFlightSnapshot(sessionId, {
        text: fullText,
        thinking: fullThinking,
        updated_at: Date.now(),
      });
    } else if (state.lastPartialText || state.lastPartialThinking) {
      state.lastPartialText = "";
      state.lastPartialThinking = "";
      this.bus.setInFlightSnapshot(sessionId, null);
    }

    // Stream live tool outputs as ephemeral `agent.tool_output_delta` (not persisted)
    const activeToolIds = new Set<string>();
    for (const slot of live?.tools ?? []) {
      activeToolIds.add(slot.callId);
      const curOut = slot.output ?? "";
      const prevOut = state.lastToolOutputs.get(slot.callId) ?? "";
      if (curOut.length > prevOut.length) {
        const delta = curOut.startsWith(prevOut) ? curOut.slice(prevOut.length) : curOut;
        state.lastToolOutputs.set(slot.callId, curOut);
        this.bus.publishEphemeral({
          session_id: sessionId,
          thread_id: sessionId,
          type: "agent.tool_output_delta",
          payload: { tool_use_id: slot.callId, name: slot.name, delta },
          created_at: Date.now(),
        });
      }
    }
    for (const oldId of state.lastToolOutputs.keys()) {
      if (!activeToolIds.has(oldId)) state.lastToolOutputs.delete(oldId);
    }
  }

  private emitLiveCompactionStatus(state: WatchState, live: LiveState | undefined): void {
    const { sessionId } = state;
    const compactions = live?.compactions ?? [];

    if (compactions.length > 0) {
      const blocking = compactions.some((c) => c.blocking);
      const primary = compactions.find((c) => c.blocking) ?? compactions[0]!;
      const signature = JSON.stringify(
        compactions.map((c) => [c.taskId, c.trigger, c.blocking, c.attempt]),
      );
      if (signature !== state.lastCompactionSignature) {
        state.lastCompactionSignature = signature;
        const now = Date.now();
        const payload = {
          active: true,
          blocking,
          trigger: primary.trigger,
          attempt: primary.attempt,
        };
        this.bus.setCompactionStatus(sessionId, { ...payload, updated_at: now });
        this.bus.publishEphemeral({
          session_id: sessionId,
          thread_id: sessionId,
          type: "session.compaction_status",
          payload,
          created_at: now,
        });
      }
    } else if (state.lastCompactionSignature !== "") {
      state.lastCompactionSignature = "";
      this.bus.setCompactionStatus(sessionId, null);
      this.bus.publishEphemeral({
        session_id: sessionId,
        thread_id: sessionId,
        type: "session.compaction_status",
        payload: { active: false, blocking: false },
        created_at: Date.now(),
      });
    }
  }

  private async syncCompactionFailure(state: WatchState, live: LiveState | undefined): Promise<void> {
    if (!live?.compactionFailure) return;
    const taskId = String(live.compactionFailure.taskId);
    if (state.lastCompactionFailureTaskId === taskId) return;
    state.lastCompactionFailureTaskId = taskId;

    await this.emitPersisted(
      state.sessionId,
      "session.compaction_failed",
      {
        task_id: taskId,
        trigger: live.compactionFailure.trigger,
        message: live.compactionFailure.error,
      },
      { sourceKey: `compaction_failed:${taskId}` },
    );
  }

  private async syncSessionStatus(state: WatchState, live: LiveState | undefined): Promise<void> {
    const { sessionId } = state;
    const session = await this.repo.getSession(sessionId);
    if (!session || session.status === "archived") return;

    const pendingCount = await this.repo.countPendingInteractions(sessionId);
    const hasSleepingTool = (live?.tools ?? []).some((t) => t.status === "sleeping");

    let desiredStatus: SessionStatus;
    if (pendingCount > 0 || (live?.run && hasSleepingTool && pendingCount > 0)) {
      desiredStatus = "waiting_input";
    } else if (live?.run) {
      desiredStatus = "running";
    } else {
      desiredStatus = "idle";
    }

    // Emit `session.error` once per distinct runFailure
    if (!live?.run && live?.runFailure) {
      const failKey = `${live.runFailure.taskId}:${live.runFailure.reason}`;
      if (state.lastFailureKey !== failKey) {
        state.lastFailureKey = failKey;
        const stopReason = mapRunFailureToStopReason(live.runFailure.reason);
        if (stopReason === "error" || stopReason === "restart_limit") {
          await this.emitPersisted(
            sessionId,
            "session.error",
            {
              code: live.runFailure.reason.toUpperCase(),
              message: live.runFailure.detail ?? `Run ended with ${live.runFailure.reason}`,
            },
            { sourceKey: `failure:${failKey}` },
          );
        }
      }
    }

    if (desiredStatus !== state.lastStatus) {
      const prev = state.lastStatus;
      state.lastStatus = desiredStatus;

      if (desiredStatus === "running") {
        await this.repo.updateSessionStatus(sessionId, "running", null);
        await this.emitPersisted(sessionId, "session.status_running", { previous: prev });
      } else if (desiredStatus === "waiting_input") {
        await this.repo.updateSessionStatus(sessionId, "waiting_input");
        await this.emitPersisted(sessionId, "session.status_waiting_input", {
          pending_count: pendingCount,
        });
      } else if (desiredStatus === "idle") {
        const stopReason: StopReason = live?.runFailure
          ? mapRunFailureToStopReason(live.runFailure.reason)
          : "end_turn";
        await this.repo.updateSessionStatus(sessionId, "idle", stopReason);
        await this.emitPersisted(sessionId, "session.status_idle", {
          stop_reason: stopReason,
        });
        this.callbacks?.onSessionIdle?.(sessionId, stopReason);
      }
    }
  }
}
