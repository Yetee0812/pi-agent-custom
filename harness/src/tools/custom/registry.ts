import type { JsonValue } from "@earendil-works/chord/json";
import {
  defineExtension,
  defineSignal,
  defineTool,
  type Extension,
  type ToolRegistration,
} from "@earendil-works/pi-durable";
import { bool, obj, opt, str } from "@earendil-works/pi-schema";
import type { ControlPlaneRepository } from "../../store/repositories.js";
import type { CustomToolDefinition } from "../../store/types.js";

export const CustomToolResultSignal = defineSignal({
  name: "harness.custom_tool_result",
  version: 1,
  schema: obj({
    content: str(),
    is_error: opt(bool()),
  }),
});

export interface CustomToolCallbacks {
  resolveSessionId(conversationId: string): Promise<string | undefined>;
  onCustomToolRequested(info: {
    sessionId: string;
    conversationId: string;
    taskId: string;
    toolUseId: string;
    toolName: string;
    input: Record<string, unknown>;
    deadlineMs: number;
  }): Promise<void>;
  onCustomToolSettled(info: {
    sessionId: string;
    toolUseId: string;
    status: "resolved" | "expired" | "aborted";
  }): Promise<void>;
}

const DEFAULT_CUSTOM_TOOL_TIMEOUT_MS = 5 * 60 * 1000;

/**
 * Builds a `pi-durable` Extension for a set of Custom Tools.
 * Each custom tool parks via `ToolPark` (`kind: "sleep"` on `CustomToolResultSignal`),
 * holding zero execution fibers and surviving Brain restarts cleanly.
 */
export function buildCustomToolsExtension(
  extensionName: string,
  definitions: CustomToolDefinition[],
  repo: ControlPlaneRepository,
  callbacks: CustomToolCallbacks,
): Extension {
  const tools: ToolRegistration[] = definitions.map((def) => {
    const timeoutMs = def.timeout_ms ?? DEFAULT_CUSTOM_TOOL_TIMEOUT_MS;
    const schema =
      def.input_schema && typeof def.input_schema === "object"
        ? { type: "object", ...def.input_schema }
        : { type: "object", properties: {} };

    return defineTool<Record<string, unknown>, JsonValue, JsonValue>({
      name: def.name,
      description: def.description,
      parameters: schema,
      replay: "safe",
      async execute(args, api, context) {
        const signalState = await api.readSignal(CustomToolResultSignal, "result", context);
        const toolUseId = await api.memo<string>("custom_tool.use_id", api.callId, context);
        const convIdStr = String(api.conversationId);
        const taskIdStr = String(api.taskId);
        const sessionId = await callbacks.resolveSessionId(convIdStr);

        if (signalState?.kind === "value") {
          await repo.updatePendingInteractionStatus(toolUseId, "resolved");
          if (sessionId) {
            await callbacks.onCustomToolSettled({ sessionId, toolUseId, status: "resolved" });
          }
          return {
            output: [{ type: "text", text: signalState.value.content }],
            isError: Boolean(signalState.value.is_error),
            details: { tool_use_id: toolUseId, custom_tool: true, timed_out: false },
          };
        }

        if (signalState?.kind === "expired" || api.wake?.reason === "expired") {
          await repo.updatePendingInteractionStatus(toolUseId, "expired");
          if (sessionId) {
            await callbacks.onCustomToolSettled({ sessionId, toolUseId, status: "expired" });
          }
          return {
            output: [{ type: "text", text: "custom_tool_timeout" }],
            isError: true,
            diagnostics: [
              {
                severity: "error",
                code: "custom_tool_timeout",
                message: `Custom tool "${def.name}" timed out after ${timeoutMs}ms without a user.custom_tool_result`,
              },
            ],
            details: { tool_use_id: toolUseId, custom_tool: true, timed_out: true },
          };
        }

        // Fresh call: persist pending interaction, emit event, and park durably on signal
        const deadlineMs = await api.memo<number>(
          "custom_tool.deadline_ms",
          api.now() + timeoutMs,
          context,
        );
        const inputObj = (args && typeof args === "object" ? args : {}) as Record<string, unknown>;

        if (sessionId) {
          await repo.upsertPendingInteraction({
            tool_use_id: toolUseId,
            session_id: sessionId,
            conversation_id: convIdStr,
            task_id: taskIdStr,
            kind: "custom_tool",
            signal_key: "result",
            tool_name: def.name,
            input: inputObj,
            deadline_ms: deadlineMs,
            status: "pending",
          });
          await callbacks.onCustomToolRequested({
            sessionId,
            conversationId: convIdStr,
            taskId: taskIdStr,
            toolUseId,
            toolName: def.name,
            input: inputObj,
            deadlineMs,
          });
        }

        return {
          kind: "sleep",
          checkpoint: { tool_use_id: toolUseId },
          signals: [CustomToolResultSignal.key("result")],
          until: deadlineMs,
        };
      },
      async cancel(_args, api, context) {
        const cp = api.checkpoint as { tool_use_id?: string } | undefined;
        const toolUseId =
          cp?.tool_use_id ??
          (await api.memo<string>("custom_tool.use_id", context)) ??
          api.callId;
        await repo.updatePendingInteractionStatus(toolUseId, "aborted").catch(() => {});
        const sessionId = await callbacks.resolveSessionId(String(api.conversationId));
        if (sessionId) {
          await callbacks.onCustomToolSettled({ sessionId, toolUseId, status: "aborted" }).catch(() => {});
        }
      },
    }) as ToolRegistration;
  });

  return defineExtension({
    name: extensionName,
    tools,
  });
}
