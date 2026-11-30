import type { JsonValue } from "@earendil-works/chord/json";
import {
  AssistantEntry,
  configure,
  defineExtension,
  defineTool,
  SubmissionSettled,
  type ConversationId,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { obj, opt, str } from "@earendil-works/pi-schema";
import type { ModelTierRouter } from "../../models/router.js";
import type { MultiagentConfig } from "../../store/types.js";

const DelegateParams = obj({
  agent_name: str({ description: "Name of the sub-agent profile to invoke" }),
  task: str({ description: "Clear task instructions for the sub-agent" }),
  thread_id: opt(str({ description: "Optional existing sub-thread conversation ID to continue" })),
});

/**
 * Phase 3 Coordinator Mode (`delegate_agent`):
 * - Creates a task-owned child conversation (sub-Thread) sharing the parent's Session sandbox
 * - Configures independent model tier/ref, system_prompt, and tool allowlist
 * - Parks the parent tool task via `SubmissionSettled` signal (zero execution fibers while child runs)
 * - Supports persistent continuation via `thread_id` and cascading abort on parent interrupt
 */
export function buildCoordinatorExtension(
  extensionName: string,
  config: MultiagentConfig,
  modelRouter: ModelTierRouter,
  onChildConversationCreated: (parentConvId: string, childConvId: string) => void,
): Extension {
  const subagentMap = new Map(config.subagents.map((s) => [s.name, s]));
  const namesList = config.subagents.map((s) => `${s.name}: ${s.description}`).join("; ");

  const delegateTool = defineTool<typeof DelegateParams, JsonValue, JsonValue>({
    name: "delegate_agent",
    description: `Delegate a task to a specialized sub-agent (shares workspace sandbox, isolated context). Available sub-agents: ${namesList || "default"}.`,
    parameters: DelegateParams,
    replay: "safe",
    async execute(args, api, context) {
      const settledSig = await api.readSignal(SubmissionSettled, "answered", context);
      const cp = api.checkpoint as { child_conversation_id?: string } | undefined;

      if (settledSig?.kind === "value") {
        const settled = settledSig.value;
        const childIdStr = cp?.child_conversation_id;
        if (settled.status === "done" && settled.type === "input" && childIdStr) {
          const childConv = await api.conversation(Number(childIdStr) as ConversationId, context);
          if (childConv) {
            const answerEntry = await api.commit(
              (tx) => tx.entry(AssistantEntry, settled.answer),
              context,
            );
            const text =
              answerEntry?.model
                ?.flatMap((m) =>
                  m.role === "assistant"
                    ? m.content
                        .filter((b): b is { type: "text"; text: string } => b.type === "text")
                        .map((b) => b.text)
                    : [],
                )
                .join("\n") ?? "";
            return {
              output: [
                {
                  type: "text",
                  text: `[Sub-agent ${args.agent_name} thread=${childIdStr}]\n${text || "(empty response)"}`,
                },
              ],
              details: { thread_id: childIdStr, agent_name: args.agent_name, status: "done" },
            };
          }
        }
        return {
          output: [
            {
              type: "text",
              text: `Sub-agent "${args.agent_name}" did not complete: ${settled.status}`,
            },
          ],
          isError: true,
          details: {
            thread_id: childIdStr ?? null,
            agent_name: args.agent_name,
            status: settled.status,
          },
        };
      }

      const subCfg = subagentMap.get(args.agent_name);
      if (!subCfg && config.subagents.length > 0) {
        return {
          output: [{ type: "text", text: `Unknown sub-agent: ${args.agent_name}` }],
          isError: true,
        };
      }

      const childId = await api.commit(async (tx) => {
        if (args.thread_id) {
          return Number(args.thread_id) as ConversationId;
        }
        const existing = (await tx.scanConversations({ ownerTaskId: api.taskId }, 1)).items[0];
        if (existing) return existing.id;

        const created = await tx.createConversation({
          ownership: { kind: "task", taskId: api.taskId },
        });
        const route = subCfg
          ? modelRouter.resolve({ model_tier: subCfg.model_tier, model_ref: subCfg.model_ref })
          : undefined;
        await configure(tx, created.id, {
          ...(route ? { model: route.modelRef, thinkingLevel: route.thinkingLevel } : {}),
          ...(subCfg?.system_prompt ? { instructions: subCfg.system_prompt } : {}),
        });
        return created.id;
      }, context);

      const childIdStr = String(childId);
      onChildConversationCreated(String(api.conversationId), childIdStr);
      await api.details({ thread_id: childIdStr, agent_name: args.agent_name }, context);

      const childHandle = await api.conversation(childId, context);
      if (!childHandle) {
        return {
          output: [{ type: "text", text: `Sub-thread not found: ${childIdStr}` }],
          isError: true,
        };
      }

      const submission = await childHandle.submit(
        {
          type: "input",
          content: args.task,
          requestId: `delegate:${api.taskId}`,
          notify: { taskId: api.taskId, key: "answered" },
        },
        context,
      );

      return {
        kind: "sleep",
        checkpoint: { child_conversation_id: childIdStr, submission_id: String(submission.id) },
        signals: [SubmissionSettled.key("answered")],
      };
    },
  }) as ToolRegistration;

  return defineExtension({
    name: extensionName,
    tools: config.enabled ? [delegateTool] : [],
  });
}
