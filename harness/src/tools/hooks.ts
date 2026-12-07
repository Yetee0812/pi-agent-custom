import fs from "node:fs";
import path from "node:path";
import type { Usage } from "@earendil-works/pi-ai";
import {
  defineExtension,
  defineSignal,
  hook,
  ToolTask,
  type Extension,
  type ToolExecutionResult,
} from "@earendil-works/pi-durable";
import { obj, oneOf, opt, str } from "@earendil-works/pi-schema";
import type { CompactionConfig, OffloadingConfig } from "../config/schema.js";
import type { ModelTierRouter } from "../models/router.js";
import {
  createCompactionHook,
  type BeforeCompactEnqueueInfo,
} from "../runtime/compaction-hook.js";
import type { ControlPlaneRepository } from "../store/repositories.js";
import type { PermissionPolicy, SessionRecord } from "../store/types.js";

export const ToolConfirmationSignal = defineSignal({
  name: "harness.tool_confirmation",
  version: 1,
  schema: obj({
    decision: oneOf(["allow", "deny"]),
    reason: opt(str()),
  }),
});

export interface CoreHooksContext {
  repo: ControlPlaneRepository;
  offloading: OffloadingConfig;
  compaction?: CompactionConfig;
  modelRouter?: ModelTierRouter;
  resolveSessionByConversation(conversationId: string): Promise<{
    session: SessionRecord;
    permissionPolicy: PermissionPolicy;
  } | undefined>;
  onConfirmationRequired(info: {
    sessionId: string;
    conversationId: string;
    taskId: string;
    toolUseId: string;
    toolName: string;
    input: Record<string, unknown>;
    deadlineMs: number;
  }): Promise<void>;
  onConfirmationSettled(info: {
    sessionId: string;
    toolUseId: string;
    status: "resolved" | "expired" | "aborted";
  }): Promise<void>;
  onSummaryUsage?(info: {
    sessionId: string;
    conversationId: string;
    modelKey: string;
    usage: Usage;
    durationMs: number;
  }): Promise<void>;
  onBeforeCompactEnqueue?(info: BeforeCompactEnqueueInfo): Promise<void>;
}

const DEFAULT_CONFIRMATION_TIMEOUT_MS = 5 * 60 * 1000;

function evaluatePermissionPolicy(
  policy: PermissionPolicy,
  toolName: string,
  args: Record<string, unknown>,
): { action: "allow" | "ask" | "deny"; timeoutMs: number; reason?: string } {
  const defaultTimeout = policy.default_timeout_ms ?? DEFAULT_CONFIRMATION_TIMEOUT_MS;

  for (const rule of policy.rules ?? []) {
    if (rule.tool !== "*" && rule.tool !== toolName) continue;
    if (rule.command_pattern) {
      const cmd = typeof args.command === "string" ? args.command : JSON.stringify(args);
      try {
        const re = new RegExp(rule.command_pattern);
        if (!re.test(cmd)) continue;
      } catch {
        if (!cmd.includes(rule.command_pattern)) continue;
      }
    }
    return {
      action: rule.action,
      timeoutMs: rule.timeout_ms ?? defaultTimeout,
      reason: rule.action === "deny" ? `Tool "${toolName}" denied by permission policy` : undefined,
    };
  }

  if (policy.require_confirmation_tools?.includes(toolName)) {
    return { action: "ask", timeoutMs: defaultTimeout };
  }

  return { action: "allow", timeoutMs: defaultTimeout };
}

/**
 * Core Harness hooks extension:
 * 1. `beforeTool`: High-risk tool approval gate (`user.tool_confirmation`) parked on `ToolConfirmationSignal`
 * 2. `afterTool`: Large output offloading directly to host `./data/workspaces/<id>/.harness/artifacts/<tool_call_id>.log`
 *    (does NOT trigger container startup!)
 */
export function createCoreHooksExtension(ctx: CoreHooksContext): Extension {
  return defineExtension({
    name: "harness.core-hooks",
    hooks: [
      hook(ToolTask, {
        beforeTool: async (call, api, context) => {
          const resolved = await ctx.resolveSessionByConversation(String(api.conversationId));
          if (!resolved) return undefined;
          const { session, permissionPolicy } = resolved;
          const args = (call.arguments ?? {}) as Record<string, unknown>;
          const verdict = evaluatePermissionPolicy(permissionPolicy, call.name, args);

          if (verdict.action === "allow") return undefined;
          if (verdict.action === "deny") {
            return { block: verdict.reason ?? `Tool "${call.name}" is denied by policy` };
          }

          // Action === "ask": park using durable signal gate
          const signalKey = `confirm_${call.id}`;
          const state = await api.readSignal(ToolConfirmationSignal, signalKey, context);

          if (state?.kind === "value") {
            await ctx.repo.updatePendingInteractionStatus(call.id, "resolved");
            await ctx.onConfirmationSettled({
              sessionId: session.id,
              toolUseId: call.id,
              status: "resolved",
            });
            if (state.value.decision === "allow") return undefined;
            return {
              block: state.value.reason || `Tool "${call.name}" was denied by user confirmation`,
            };
          }

          if (state?.kind === "expired") {
            await ctx.repo.updatePendingInteractionStatus(call.id, "expired");
            await ctx.onConfirmationSettled({
              sessionId: session.id,
              toolUseId: call.id,
              status: "expired",
            });
            return { block: `Tool "${call.name}" confirmation timed out (denied)` };
          }

          const deadlineMs = await api.memo<number>(
            `confirm.deadline.${call.id}`,
            api.now() + verdict.timeoutMs,
            context,
          );

          await ctx.repo.upsertPendingInteraction({
            tool_use_id: call.id,
            session_id: session.id,
            conversation_id: String(api.conversationId),
            task_id: String(api.taskId),
            kind: "tool_confirmation",
            signal_key: signalKey,
            tool_name: call.name,
            input: args,
            deadline_ms: deadlineMs,
            status: "pending",
          });

          await ctx.onConfirmationRequired({
            sessionId: session.id,
            conversationId: String(api.conversationId),
            taskId: String(api.taskId),
            toolUseId: call.id,
            toolName: call.name,
            input: args,
            deadlineMs,
          });

          return {
            sleep: {
              signals: [ToolConfirmationSignal.key(signalKey)],
              until: deadlineMs,
            },
          };
        },

        afterTool: async (call, result, api) => {
          const resolved = await ctx.resolveSessionByConversation(String(api.conversationId));
          if (!resolved) return undefined;
          const output = result.output;
          if (!output || output.length === 0) return undefined;

          const textBlocks = output.filter((b): b is { type: "text"; text: string } => b.type === "text");
          if (textBlocks.length === 0) return undefined;

          const combinedText = textBlocks.map((b) => b.text).join("\n");
          const byteLen = Buffer.byteLength(combinedText, "utf8");
          const lines = combinedText.split("\n");

          if (byteLen <= ctx.offloading.max_bytes && lines.length <= ctx.offloading.max_lines) {
            return undefined;
          }

          // Write full output directly on host filesystem — zero container startup!
          const safeCallId = call.id.replace(/[^a-zA-Z0-9._-]/g, "_");
          const artifactsDir = path.join(resolved.session.workspace_dir, ".harness", "artifacts");
          fs.mkdirSync(artifactsDir, { recursive: true });
          const hostArtifactPath = path.join(artifactsDir, `${safeCallId}.log`);
          fs.writeFileSync(hostArtifactPath, combinedText, "utf8");

          const containerArtifactPath = `/workspace/.harness/artifacts/${safeCallId}.log`;
          const head = lines.slice(0, ctx.offloading.head_lines).join("\n");
          const tail = lines.slice(-ctx.offloading.tail_lines).join("\n");
          const omittedLines = Math.max(
            0,
            lines.length - ctx.offloading.head_lines - ctx.offloading.tail_lines,
          );

          const summaryText = [
            `[Output offloaded: ${byteLen} bytes, ${lines.length} lines]`,
            `Full output saved at: ${containerArtifactPath}`,
            "",
            "--- HEAD ---",
            head,
            ...(omittedLines > 0 ? [`\n... (${omittedLines} lines omitted) ...\n`] : ["\n---\n"]),
            "--- TAIL ---",
            tail,
          ].join("\n");

          const nonTextBlocks = output.filter((b) => b.type !== "text");
          const nextResult: ToolExecutionResult = {
            ...result,
            output: [{ type: "text", text: summaryText }, ...nonTextBlocks],
            diagnostics: [
              ...(result.diagnostics ?? []),
              {
                severity: "info",
                code: "output_offloaded",
                message: `Full output offloaded to ${containerArtifactPath} (${byteLen} bytes, ${lines.length} lines)`,
              },
            ],
          };
          return nextResult;
        },
      }),
      ...(ctx.compaction && ctx.modelRouter
        ? [
            createCompactionHook({
              compactionConfig: ctx.compaction,
              modelRouter: ctx.modelRouter,
              resolveSessionByConversation: async (convId) =>
                (await ctx.resolveSessionByConversation(convId))?.session,
              onBeforeCompactEnqueue: ctx.onBeforeCompactEnqueue,
              onSummaryUsage: ctx.onSummaryUsage,
            }),
          ]
        : []),
    ],
  });
}
