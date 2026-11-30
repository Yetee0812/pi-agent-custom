import { defineDoc, defineTool } from "@earendil-works/pi-durable";
import { arr, obj, oneOf, str } from "@earendil-works/pi-schema";

export type TodoItem = {
  id: string;
  content: string;
  status: "pending" | "in_progress" | "completed" | "cancelled";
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

export function createTodoWriteTool() {
  return defineTool({
    name: "todo_write",
    description:
      "Create or replace the structured task list for this session. Runs on the Brain side without starting the sandbox.",
    parameters: obj({
      todos: arr(
        obj({
          id: str({ description: "Stable task identifier" }),
          content: str({ description: "Concise task description" }),
          status: oneOf(["pending", "in_progress", "completed", "cancelled"]),
        }),
      ),
    }),
    replay: "safe",
    async execute(args, api, context) {
      await api.commit(async (tx) => {
        const doc = await tx.doc(SessionTodosDoc, api.conversationId);
        doc.items = args.todos.map((t) => ({
          id: t.id,
          content: t.content,
          status: t.status,
        }));
      }, context);

      const summary = args.todos
        .map((t) => `[${t.status}] (${t.id}) ${t.content}`)
        .join("\n");

      return {
        output: [{ type: "text", text: summary || "Todo list cleared." }],
        details: { count: args.todos.length },
      };
    },
  });
}
