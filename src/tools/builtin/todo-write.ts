import { defineDoc, defineTool, section, type PromptSection } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { TodoCounts, TodoItem, TodoStatus } from "../../store/types.js";

export type { TodoCounts, TodoItem, TodoStatus };

export const MAX_TODO_ITEMS = 50;
export const MAX_TODO_CONTENT_CHARS = 300;
export const MAX_TODO_NOTES_CHARS = 200;

export interface TodoPatchInput {
  id: string;
  content?: string;
  status?: TodoStatus;
  notes?: string;
}

export interface TodoWriteInput {
  mode?: "replace" | "merge";
  todos?: TodoPatchInput[];
  remove_ids?: string[];
}

export type TodoUpdateResult =
  | {
      ok: true;
      mode: "replace" | "merge";
      items: TodoItem[];
      counts: TodoCounts;
      changedCount: number;
      warning?: string;
    }
  | {
      ok: false;
      error: string;
    };

export const SessionTodosDoc = defineDoc<{ items: TodoItem[] }>({
  kind: "harness.todos",
  version: 1,
  scope: "conversation",
  history: "latest",
  fork: "current",
  initial: () => ({ items: [] }),
  checkpointWhen: () => false,
});

function truncateText(value: string, maxChars: number): string {
  const trimmed = value.trim();
  if (trimmed.length <= maxChars) return trimmed;
  return `${trimmed.slice(0, maxChars - 3)}...`;
}

function normalizeExistingItem(raw: TodoItem): TodoItem {
  const item: TodoItem = {
    id: raw.id,
    content: raw.content,
    status: raw.status,
  };
  if (typeof raw.notes === "string" && raw.notes.trim().length > 0) {
    item.notes = truncateText(raw.notes, MAX_TODO_NOTES_CHARS);
  }
  if (typeof raw.updated_at === "number" && Number.isFinite(raw.updated_at)) {
    item.updated_at = raw.updated_at;
  }
  return item;
}

export function summarizeTodoCounts(items: readonly TodoItem[]): TodoCounts {
  let pending = 0;
  let in_progress = 0;
  let completed = 0;
  let cancelled = 0;
  for (const item of items) {
    switch (item.status) {
      case "pending":
        pending++;
        break;
      case "in_progress":
        in_progress++;
        break;
      case "completed":
        completed++;
        break;
      case "cancelled":
        cancelled++;
        break;
    }
  }
  return {
    total: items.length,
    pending,
    in_progress,
    completed,
    cancelled,
  };
}

export function applyTodoUpdate(
  existing: readonly TodoItem[],
  input: TodoWriteInput,
  now: number,
): TodoUpdateResult {
  const mode = input.mode ?? "replace";

  if (mode === "replace") {
    if (!Array.isArray(input.todos)) {
      return { ok: false, error: 'Error: "todos" array is required in replace mode.' };
    }

    const nextItems: TodoItem[] = [];
    const indexById = new Map<string, number>();

    for (const raw of input.todos) {
      const id = raw.id.trim();
      if (!id) {
        return { ok: false, error: "Error: Every task must have a non-empty id." };
      }
      if (typeof raw.content !== "string" || raw.content.trim().length === 0) {
        return {
          ok: false,
          error: `Error: Task "${id}" requires non-empty content in replace mode.`,
        };
      }
      if (!raw.status) {
        return {
          ok: false,
          error: `Error: Task "${id}" requires status in replace mode.`,
        };
      }

      const content = truncateText(raw.content, MAX_TODO_CONTENT_CHARS);
      const notes =
        typeof raw.notes === "string" && raw.notes.trim().length > 0
          ? truncateText(raw.notes, MAX_TODO_NOTES_CHARS)
          : undefined;
      const item: TodoItem = {
        id,
        content,
        status: raw.status,
        ...(notes ? { notes } : {}),
        updated_at: now,
      };

      const existingIdx = indexById.get(id);
      if (existingIdx !== undefined) {
        nextItems[existingIdx] = item;
      } else {
        indexById.set(id, nextItems.length);
        nextItems.push(item);
      }
    }

    if (nextItems.length > MAX_TODO_ITEMS) {
      return {
        ok: false,
        error: `Error: Todo list cannot exceed ${MAX_TODO_ITEMS} items (got ${nextItems.length}). Remove completed or obsolete tasks first.`,
      };
    }

    const counts = summarizeTodoCounts(nextItems);
    const warning =
      counts.in_progress > 1
        ? `Note: ${counts.in_progress} tasks are marked in_progress; prefer keeping at most one active task at a time.`
        : undefined;

    return {
      ok: true,
      mode: "replace",
      items: nextItems,
      counts,
      changedCount: nextItems.length,
      ...(warning ? { warning } : {}),
    };
  }

  // mode === "merge"
  const removeSet = new Set((input.remove_ids ?? []).map((id) => id.trim()).filter(Boolean));
  const nextItems: TodoItem[] = [];
  const indexById = new Map<string, number>();
  let changedCount = 0;

  for (const raw of existing) {
    if (removeSet.has(raw.id)) {
      changedCount++;
      continue;
    }
    const normalized = normalizeExistingItem(raw);
    indexById.set(normalized.id, nextItems.length);
    nextItems.push(normalized);
  }

  for (const patch of input.todos ?? []) {
    const id = patch.id.trim();
    if (!id) {
      return { ok: false, error: "Error: Every task must have a non-empty id." };
    }
    const existingIdx = indexById.get(id);
    if (existingIdx !== undefined) {
      const prev = nextItems[existingIdx]!;
      let content = prev.content;
      if (patch.content !== undefined) {
        if (patch.content.trim().length === 0) {
          return {
            ok: false,
            error: `Error: Task "${id}" content cannot be empty.`,
          };
        }
        content = truncateText(patch.content, MAX_TODO_CONTENT_CHARS);
      }
      const status = patch.status ?? prev.status;
      let notes = prev.notes;
      if (patch.notes !== undefined) {
        notes =
          patch.notes.trim().length > 0
            ? truncateText(patch.notes, MAX_TODO_NOTES_CHARS)
            : undefined;
      }
      nextItems[existingIdx] = {
        id,
        content,
        status,
        ...(notes ? { notes } : {}),
        updated_at: now,
      };
      changedCount++;
    } else {
      if (typeof patch.content !== "string" || patch.content.trim().length === 0) {
        return {
          ok: false,
          error: `Error: New task "${id}" requires non-empty content in merge mode.`,
        };
      }
      const content = truncateText(patch.content, MAX_TODO_CONTENT_CHARS);
      const status: TodoStatus = patch.status ?? "pending";
      const notes =
        typeof patch.notes === "string" && patch.notes.trim().length > 0
          ? truncateText(patch.notes, MAX_TODO_NOTES_CHARS)
          : undefined;
      indexById.set(id, nextItems.length);
      nextItems.push({
        id,
        content,
        status,
        ...(notes ? { notes } : {}),
        updated_at: now,
      });
      changedCount++;
    }
  }

  if (nextItems.length > MAX_TODO_ITEMS) {
    return {
      ok: false,
      error: `Error: Todo list cannot exceed ${MAX_TODO_ITEMS} items (got ${nextItems.length}). Remove completed or obsolete tasks first.`,
    };
  }

  const counts = summarizeTodoCounts(nextItems);
  const warning =
    counts.in_progress > 1
      ? `Note: ${counts.in_progress} tasks are marked in_progress; prefer keeping at most one active task at a time.`
      : undefined;

  return {
    ok: true,
    mode: "merge",
    items: nextItems,
    counts,
    changedCount,
    ...(warning ? { warning } : {}),
  };
}

export function formatWorkingTodosText(items: readonly TodoItem[]): string | undefined {
  if (items.length === 0) return undefined;
  const counts = summarizeTodoCounts(items);
  const statusBreakdown = [
    `${counts.in_progress} in_progress`,
    `${counts.pending} pending`,
    ...(counts.cancelled > 0 ? [`${counts.cancelled} cancelled`] : []),
  ].join(", ");

  const lines: string[] = [
    `Progress: ${counts.completed}/${counts.total} completed (${statusBreakdown})`,
  ];

  for (const item of items) {
    const noteSuffix =
      typeof item.notes === "string" && item.notes.trim().length > 0
        ? ` — ${truncateText(item.notes, MAX_TODO_NOTES_CHARS)}`
        : "";
    lines.push(`- [${item.status}] (${item.id}) ${item.content}${noteSuffix}`);
  }

  lines.push(
    "",
    'Update task progress immediately via todo_write (prefer mode: "merge") as soon as you start or finish an item.',
    "After context compaction, treat this task list as the authoritative source of progress and resume pending/in_progress items from here.",
  );

  return lines.join("\n");
}

export function createWorkingTodosSection(): PromptSection {
  return section("working_todos", async (input, context) => {
    if (!input.agent.tools.some((t) => t.name === "todo_write")) {
      return undefined;
    }
    const doc = await input.read.snapshot(SessionTodosDoc, input.conversationId, context);
    const items = doc?.items ?? [];
    return formatWorkingTodosText(items);
  });
}

export function createTodoWriteTool() {
  return defineTool({
    name: "todo_write",
    description:
      'Create, replace, or incrementally merge the structured task list for this session. Prefer mode: "merge" for partial updates. Runs on the Brain side without starting the sandbox.',
    parameters: obj({
      mode: opt(
        oneOf(["replace", "merge"], {
          description:
            'Update mode: "replace" (default) replaces the entire list; "merge" upserts items by id and removes remove_ids.',
        }),
      ),
      todos: opt(
        arr(
          obj({
            id: str({ description: "Stable task identifier" }),
            content: opt(
              str({
                description:
                  "Concise task description (required in replace mode and for new items in merge mode)",
              }),
            ),
            status: opt(
              oneOf(["pending", "in_progress", "completed", "cancelled"], {
                description: "Task status (required in replace mode; optional for merge updates)",
              }),
            ),
            notes: opt(
              str({
                description:
                  "Optional brief progress note or blocker (truncated to 200 chars; pass empty string in merge mode to clear)",
              }),
            ),
          }),
        ),
      ),
      remove_ids: opt(
        arr(str({ description: "Task IDs to remove when using mode: merge" })),
      ),
    }),
    replay: "safe",
    async execute(args, api, context) {
      const now = api.now();
      const outcome = await api.commit(async (tx) => {
        const doc = await tx.doc(SessionTodosDoc, api.conversationId);
        const res = applyTodoUpdate(doc.items, args as TodoWriteInput, now);
        if (res.ok) {
          doc.items = res.items;
        }
        return res;
      }, context);

      if (!outcome.ok) {
        return {
          isError: true,
          output: [{ type: "text", text: outcome.error }],
        };
      }

      let text: string;
      if (outcome.mode === "replace") {
        const summary = outcome.items
          .map((t) => `[${t.status}] (${t.id}) ${t.content}${t.notes ? ` — ${t.notes}` : ""}`)
          .join("\n");
        text = summary || "Todo list cleared.";
      } else {
        const { counts } = outcome;
        const breakdown = [
          `${counts.in_progress} in_progress`,
          `${counts.pending} pending`,
          ...(counts.cancelled > 0 ? [`${counts.cancelled} cancelled`] : []),
        ].join(", ");
        text = `Updated ${outcome.changedCount} task(s). Progress: ${counts.completed}/${counts.total} completed (${breakdown}).`;
      }

      if (outcome.warning) {
        text = `${text}\n${outcome.warning}`;
      }

      return {
        output: [{ type: "text", text }],
        details: {
          mode: outcome.mode,
          count: outcome.items.length,
          counts: outcome.counts,
          items: outcome.items.map((item) => ({
            id: item.id,
            content: item.content,
            status: item.status,
            ...(item.notes !== undefined ? { notes: item.notes } : {}),
            ...(item.updated_at !== undefined ? { updated_at: item.updated_at } : {}),
          })),
          ...(outcome.mode === "merge" ? { updated: outcome.changedCount } : {}),
        },
      };
    },
  });
}
