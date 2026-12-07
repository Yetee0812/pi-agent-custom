import {
  ActionBarPrimitive,
  AssistantRuntimeProvider,
  ComposerPrimitive,
  MessagePrimitive,
  ThreadPrimitive,
  useExternalStoreRuntime,
  type AppendMessage,
  type ThreadMessageLike,
} from "@assistant-ui/react";
import { MarkdownTextPrimitive } from "@assistant-ui/react-markdown";
import {
  AlertTriangle,
  ArrowDown,
  Box,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Image as ImageIcon,
  Layers,
  Loader2,
  Paperclip,
  Send,
  ShieldAlert,
  Sparkles,
  Square,
  Terminal,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import remarkGfm from "remark-gfm";
import { api } from "../api/client";
import type {
  MemoryAutoLogRecord,
  MemoryProposalRecord,
  ModelTier,
  PersistedEventRecord,
} from "../api/types";
import { useAppStore, type SessionStreamState } from "../store/useAppStore";
import { MemoryAutoSavedCapsule, MemoryProposalCard } from "./MemoryProposalCard";

export interface PendingAttachment {
  id: string;
  type: "image" | "file";
  filename: string;
  mime_type: string;
  data_base64?: string;
  file_id?: string;
}

interface AssistantThreadProps {
  sessionId: string;
  stream: SessionStreamState;
  selectedTier: ModelTier | "";
  sendMode: "steer" | "follow_up";
  onSendModeChange: (m: "steer" | "follow_up") => void;
  attachments: PendingAttachment[];
  onAddAttachment: (att: PendingAttachment) => void;
  onRemoveAttachment: (id: string) => void;
  onClearAttachments: () => void;
}

type MsgPart = Exclude<ThreadMessageLike["content"], string>[number];

/**
 * Projects Harness persisted events + ephemeral streaming state into `assistant-ui` ThreadMessageLike[].
 */
function buildThreadMessages(sessionId: string, stream: SessionStreamState): ThreadMessageLike[] {
  const resultByToolId = new Map<string, PersistedEventRecord>();
  for (const ev of stream.events) {
    if (ev.type === "agent.tool_result") {
      const id = String(ev.payload.tool_use_id ?? "");
      if (id) resultByToolId.set(id, ev);
    }
  }

  const messages: ThreadMessageLike[] = [];
  let currentAssistantParts: MsgPart[] = [];
  let currentAssistantId: string | null = null;
  let currentAssistantTime = Date.now();

  const flushAssistant = (isFinal = false) => {
    if (currentAssistantParts.length === 0) return;
    const isRunning =
      isFinal &&
      (stream.sessionStatus === "running" || stream.sessionStatus === "waiting_input");
    messages.push({
      id: currentAssistantId ?? `asst-${messages.length}`,
      role: "assistant",
      content: currentAssistantParts,
      createdAt: new Date(currentAssistantTime),
      status: isRunning ? { type: "running" } : { type: "complete", reason: "stop" },
    });
    currentAssistantParts = [];
    currentAssistantId = null;
  };

  const ensureAssistant = (ev: PersistedEventRecord) => {
    if (!currentAssistantId) {
      currentAssistantId = `asst-${ev.id}`;
      currentAssistantTime = ev.created_at;
    }
  };

  for (const ev of stream.events) {
    if (ev.type === "user.message") {
      flushAssistant(false);
      const text = String(ev.payload.content ?? "");
      const mode = String(ev.payload.mode ?? "normal");
      const attCount = Number(ev.payload.attachments_count ?? 0);
      messages.push({
        id: ev.id,
        role: "user",
        content: [{ type: "text", text: text || "(附件消息)" }],
        createdAt: new Date(ev.created_at),
        metadata: { custom: { mode, attachments_count: attCount, seq: ev.seq } },
      });
      continue;
    }

    if (ev.type === "agent.thinking") {
      ensureAssistant(ev);
      currentAssistantParts.push({
        type: "reasoning",
        id: `think-${ev.id}`,
        text: String(ev.payload.thinking ?? ""),
      });
      continue;
    }

    if (ev.type === "agent.tool_use") {
      ensureAssistant(ev);
      const toolCallId = String(ev.payload.tool_use_id ?? ev.id);
      const toolName = String(ev.payload.name ?? "tool");
      const args = (ev.payload.input ?? {}) as Record<string, unknown>;
      const resEvt = resultByToolId.get(toolCallId);
      const liveOut = stream.liveToolOutputs[toolCallId];
      currentAssistantParts.push({
        type: "tool-call",
        toolCallId,
        toolName,
        args: args as never,
        ...(resEvt
          ? {
              result: String(resEvt.payload.content ?? ""),
              isError: Boolean(resEvt.payload.is_error),
            }
          : liveOut
            ? {
                result: liveOut,
                isPreliminary: true,
              }
            : {}),
      });
      continue;
    }

    if (ev.type === "agent.tool_confirmation_required") {
      ensureAssistant(ev);
      const toolUseId = String(ev.payload.tool_use_id ?? "");
      currentAssistantParts.push({
        type: "data",
        id: `confirm-${ev.id}`,
        name: "tool_confirmation",
        data: {
          sessionId,
          toolUseId,
          name: String(ev.payload.name ?? ""),
          input: ev.payload.input ?? {},
          resolved: Boolean(stream.resolvedInteractions[toolUseId]),
        },
      });
      continue;
    }

    if (ev.type === "agent.custom_tool_use") {
      ensureAssistant(ev);
      const toolUseId = String(ev.payload.tool_use_id ?? "");
      currentAssistantParts.push({
        type: "data",
        id: `custom-${ev.id}`,
        name: "custom_tool",
        data: {
          sessionId,
          toolUseId,
          name: String(ev.payload.name ?? ""),
          input: ev.payload.input ?? {},
          resolved: Boolean(stream.resolvedInteractions[toolUseId]),
        },
      });
      continue;
    }

    if (ev.type === "sandbox.status_changed") {
      ensureAssistant(ev);
      currentAssistantParts.push({
        type: "data",
        id: `sb-${ev.id}`,
        name: "sandbox_status",
        data: {
          status: String(ev.payload.sandbox_status ?? ""),
          detail: ev.payload.detail ? String(ev.payload.detail) : undefined,
        },
      });
      continue;
    }

    if (ev.type === "session.error") {
      ensureAssistant(ev);
      currentAssistantParts.push({
        type: "data",
        id: `err-${ev.id}`,
        name: "session_error",
        data: {
          code: String(ev.payload.code ?? "ERROR"),
          message: String(ev.payload.message ?? ""),
        },
      });
      continue;
    }

    if (ev.type === "session.compacted") {
      ensureAssistant(ev);
      currentAssistantParts.push({
        type: "data",
        id: `compact-${ev.id}`,
        name: "session_compacted",
        data: {
          reason: String(ev.payload.reason ?? "manual"),
          summary: String(ev.payload.summary ?? ""),
          createdAt: ev.created_at,
        },
      });
      continue;
    }

    if (ev.type === "session.compaction_failed") {
      ensureAssistant(ev);
      currentAssistantParts.push({
        type: "data",
        id: `compact-fail-${ev.id}`,
        name: "compaction_failed",
        data: {
          trigger: String(ev.payload.trigger ?? "manual"),
          message: String(ev.payload.message ?? "上下文压缩失败"),
        },
      });
      continue;
    }

    if (ev.type === "user.interrupt") {
      ensureAssistant(ev);
      currentAssistantParts.push({
        type: "data",
        id: `int-${ev.id}`,
        name: "interrupt",
        data: {},
      });
      continue;
    }

    if (ev.type === "memory.proposals_created") {
      ensureAssistant(ev);
      const proposals = Array.isArray(ev.payload.proposals)
        ? (ev.payload.proposals as MemoryProposalRecord[])
        : [];
      if (proposals.length > 0) {
        currentAssistantParts.push({
          type: "data",
          id: `mem-prp-${ev.id}`,
          name: "memory_proposals",
          data: {
            batchId: String(ev.payload.batch_id ?? ev.id),
            source: ev.payload.source ? String(ev.payload.source) : undefined,
            proposals,
            resolvedStatuses: stream.resolvedProposals,
          },
        });
      }
      continue;
    }

    if (ev.type === "memory.auto_saved") {
      ensureAssistant(ev);
      const logs = Array.isArray(ev.payload.logs)
        ? (ev.payload.logs as MemoryAutoLogRecord[])
        : [];
      if (logs.length > 0) {
        currentAssistantParts.push({
          type: "data",
          id: `mem-auto-${ev.id}`,
          name: "memory_auto_saved",
          data: {
            logs,
            revertedMap: stream.revertedAutoLogs,
          },
        });
      }
      continue;
    }

    if (ev.type === "agent.message") {
      ensureAssistant(ev);
      currentAssistantParts.push({
        type: "text",
        id: `msg-${ev.id}`,
        text: String(ev.payload.content ?? ""),
      });
      continue;
    }
  }

  // Append ephemeral in-flight streaming deltas
  if (stream.streamingThinking) {
    if (!currentAssistantId) currentAssistantId = "asst-streaming";
    currentAssistantParts.push({
      type: "reasoning",
      id: "streaming-thinking",
      text: stream.streamingThinking,
    });
  }
  if (stream.streamingText) {
    if (!currentAssistantId) currentAssistantId = "asst-streaming";
    currentAssistantParts.push({
      type: "text",
      id: "streaming-text",
      text: stream.streamingText,
    });
  }

  flushAssistant(true);
  return messages;
}

const COMPACTION_REASON_LABEL: Record<string, string> = {
  manual: "手动触发",
  threshold: "自动阈值",
  overflow: "溢出保护",
};

function CompactionDividerPart({
  data,
}: {
  data: { reason: string; summary: string; createdAt?: number };
}) {
  const [expanded, setExpanded] = useState(false);
  const reasonLabel = COMPACTION_REASON_LABEL[data.reason] ?? data.reason;
  const timeLabel = data.createdAt
    ? new Date(data.createdAt).toLocaleTimeString([], { hour: "2-digit", minute: "2-digit" })
    : "";

  return (
    <div className="my-3 overflow-hidden rounded-lg border border-[#D4DCE6] bg-[#F8FAFC]">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs text-[#475569] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#64748B]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#64748B]" />
        )}
        <Layers className="h-3.5 w-3.5 shrink-0 text-[#0369A1]" />
        <span className="font-medium text-[#141923]">上下文已压缩</span>
        <span className="rounded border border-[#CBD7EB] bg-[#EEF3FC] px-1.5 py-0.5 text-[10px] font-medium text-[#1D4ED8]">
          {reasonLabel}
        </span>
        {timeLabel && (
          <span className="font-mono text-[10px] tabular-nums text-[#8892A2]">{timeLabel}</span>
        )}
        <span className="ml-auto text-[11px] text-[#64748B]">
          {expanded ? "收起摘要" : `展开摘要 (${data.summary.length} 字)`}
        </span>
      </button>
      {expanded && (
        <div className="max-h-80 overflow-y-auto border-t border-[#E2E7EE] bg-[#FFFFFF] px-4 py-3 text-xs leading-relaxed whitespace-pre-wrap text-[#334155]">
          {data.summary || "（无摘要内容）"}
        </div>
      )}
    </div>
  );
}

function CompactionFailedPart({ data }: { data: { trigger: string; message: string } }) {
  const triggerLabel = COMPACTION_REASON_LABEL[data.trigger] ?? data.trigger;
  return (
    <div className="my-2.5 flex items-start gap-2.5 rounded-lg border border-[#F3D19C] bg-[#FFFBEB] px-3.5 py-2.5 text-xs text-[#9A3412]">
      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#D97706]" />
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-1.5 font-semibold">
          <span>上下文压缩失败</span>
          <span className="rounded border border-[#F5D0A0] bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-medium text-[#78350F]">
            {triggerLabel}
          </span>
        </div>
        <div className="mt-0.5 leading-relaxed text-[#7C2D12]">{data.message}</div>
      </div>
    </div>
  );
}

function ReasoningPart({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="my-2 overflow-hidden rounded-lg border border-[#E2E7EE] bg-[#F8FAFC]">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-[#5C6676] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Brain className="h-3.5 w-3.5 text-[#1D4ED8]" />
        <span className="font-medium text-[#374151]">思考过程</span>
        <span className="ml-auto font-mono text-[11px] tabular-nums text-[#8892A2]">
          {text.length} 字
        </span>
      </button>
      {open && (
        <div className="border-t border-[#E2E7EE] bg-[#FFFFFF] px-3.5 py-2.5 font-mono text-xs leading-relaxed whitespace-pre-wrap text-[#4B5563]">
          {text}
        </div>
      )}
    </div>
  );
}

function ToolCallFallback(props: {
  toolName: string;
  args: Record<string, unknown>;
  result?: unknown;
  isError?: boolean;
  status?: { type: string };
}) {
  const isRunning = props.status?.type === "running" || props.result === undefined;
  const [expanded, setExpanded] = useState(isRunning);
  const resultText =
    props.result === undefined
      ? ""
      : typeof props.result === "string"
        ? props.result
        : JSON.stringify(props.result, null, 2);

  const railAccent = isRunning
    ? "border-l-[#1D4ED8]"
    : props.isError
      ? "border-l-[#BE123C]"
      : "border-l-[#0F766E]";

  return (
    <div
      className={`my-2.5 overflow-hidden rounded-lg border border-[#DCE2EA] border-l-[3px] bg-[#F8FAFC] ${railAccent}`}
    >
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs transition hover:bg-[#F1F5F9]"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#64748B]" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#64748B]" />
        )}
        <Terminal className="h-3.5 w-3.5 shrink-0 text-[#475569]" />
        <span className="font-mono font-semibold text-[#141923]">{props.toolName}</span>
        <span className="truncate font-mono text-[11px] text-[#64748B]">
          {JSON.stringify(props.args ?? {}).slice(0, 88)}
        </span>
        <span className="ml-auto shrink-0">
          {isRunning ? (
            <span className="inline-flex items-center gap-1 rounded border border-[#BFDBFE] bg-[#EEF3FC] px-1.5 py-0.5 text-[11px] font-medium text-[#1D4ED8]">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-[#1D4ED8]" />
              执行中
            </span>
          ) : props.isError ? (
            <span className="inline-flex items-center gap-1 rounded border border-[#FECDD3] bg-[#FFF1F2] px-1.5 py-0.5 text-[11px] font-medium text-[#BE123C]">
              <XCircle className="h-3 w-3" />
              失败
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded border border-[#A7F3D0] bg-[#ECFDF5] px-1.5 py-0.5 text-[11px] font-medium text-[#0F766E]">
              <CheckCircle2 className="h-3 w-3" />
              完成
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div className="space-y-3 border-t border-[#E2E7EE] bg-[#FFFFFF] p-3 text-xs">
          <div>
            <div className="mb-1 text-[11px] font-medium text-[#5C6676]">调用参数</div>
            <pre className="max-h-48 overflow-auto rounded-md border border-[#E2E7EE] bg-[#F1F4F7] p-2.5 font-mono text-[11px] leading-relaxed text-[#1E293B]">
              {JSON.stringify(props.args ?? {}, null, 2)}
            </pre>
          </div>
          {resultText && (
            <div>
              <div className="mb-1 text-[11px] font-medium text-[#5C6676]">
                {isRunning ? "实时输出" : "执行结果"}
              </div>
              <pre
                className={`max-h-72 overflow-auto rounded-md border p-2.5 font-mono text-[11px] leading-relaxed whitespace-pre-wrap ${
                  props.isError
                    ? "border-[#FECDD3] bg-[#FFF1F2] text-[#9F1239]"
                    : "border-[#E2E7EE] bg-[#F1F4F7] text-[#1E293B]"
                }`}
              >
                {resultText}
              </pre>
            </div>
          )}
        </div>
      )}
    </div>
  );
}

function ToolConfirmationPart({
  data,
}: {
  data: {
    sessionId: string;
    toolUseId: string;
    name: string;
    input: unknown;
    resolved: boolean;
  };
}) {
  const [reason, setReason] = useState("");
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const decide = async (decision: "allow" | "deny") => {
    setSubmitting(true);
    setErr(null);
    try {
      await api.sendEvent(data.sessionId, {
        type: "user.tool_confirmation",
        tool_use_id: data.toolUseId,
        decision,
        ...(reason.trim() ? { reason: reason.trim() } : {}),
      });
    } catch (e) {
      setErr(e instanceof Error ? e.message : "提交审批失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="my-3 rounded-lg border border-[#F3D19C] border-l-[3px] border-l-[#D97706] bg-[#FFFDF7] p-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-[#9A3412]">
          <ShieldAlert className="h-4 w-4 text-[#D97706]" />
          <span>需要人工审批</span>
          <code className="rounded border border-[#F5D0A0] bg-[#FEF3C7] px-1.5 py-0.5 font-mono text-[11px] text-[#78350F]">
            {data.name}
          </code>
        </div>
        {data.resolved && (
          <span className="rounded border border-[#DCE2EA] bg-[#F1F5F9] px-2 py-0.5 text-[11px] font-medium text-[#5C6676]">
            已处理
          </span>
        )}
      </div>
      <pre className="mb-3 max-h-40 overflow-auto rounded-md border border-[#F3DFC1] bg-[#FFFFFF] p-2.5 font-mono text-[11px] leading-relaxed text-[#1E293B]">
        {JSON.stringify(data.input, null, 2)}
      </pre>

      {!data.resolved && (
        <div className="space-y-2.5">
          <input
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="可选：填写批准或拒绝备注"
            className="w-full rounded-md border border-[#E5C99B] bg-[#FFFFFF] px-3 py-1.5 text-xs text-[#141923] placeholder:text-[#94A3B8] focus:border-[#D97706] focus:outline-none"
          />
          {err && <div className="text-xs text-[#BE123C]">{err}</div>}
          <div className="flex flex-wrap gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide("allow")}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#0F766E] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[#115E59] disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" />
              允许执行
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide("deny")}
              className="inline-flex items-center gap-1.5 rounded-md border border-[#FECDD3] bg-[#FFF1F2] px-3.5 py-1.5 text-xs font-medium text-[#BE123C] transition hover:bg-[#FFE4E6] disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" />
              拒绝
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

function CustomToolPart({
  data,
}: {
  data: {
    sessionId: string;
    toolUseId: string;
    name: string;
    input: unknown;
    resolved: boolean;
  };
}) {
  const [content, setContent] = useState("");
  const [isError, setIsError] = useState(false);
  const [submitting, setSubmitting] = useState(false);
  const [err, setErr] = useState<string | null>(null);

  const handleSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    setSubmitting(true);
    setErr(null);
    try {
      await api.sendEvent(data.sessionId, {
        type: "user.custom_tool_result",
        tool_use_id: data.toolUseId,
        content,
        is_error: isError,
      });
    } catch (error) {
      setErr(error instanceof Error ? error.message : "回传失败");
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <div className="my-3 rounded-lg border border-[#BFDBFE] border-l-[3px] border-l-[#1D4ED8] bg-[#F7FAFF] p-4">
      <div className="mb-2.5 flex items-center justify-between gap-2">
        <div className="flex items-center gap-2 text-xs font-semibold text-[#1E3A8A]">
          <Wrench className="h-4 w-4 text-[#1D4ED8]" />
          <span>等待自定义工具回调</span>
          <code className="rounded border border-[#BFDBFE] bg-[#EEF3FC] px-1.5 py-0.5 font-mono text-[11px] text-[#1D4ED8]">
            {data.name}
          </code>
        </div>
        {data.resolved && (
          <span className="rounded border border-[#DCE2EA] bg-[#F1F5F9] px-2 py-0.5 text-[11px] font-medium text-[#5C6676]">
            已回传
          </span>
        )}
      </div>
      <pre className="mb-3 max-h-40 overflow-auto rounded-md border border-[#DCE6F7] bg-[#FFFFFF] p-2.5 font-mono text-[11px] leading-relaxed text-[#1E293B]">
        {JSON.stringify(data.input, null, 2)}
      </pre>

      {!data.resolved && (
        <form onSubmit={handleSubmit} className="space-y-2.5">
          <textarea
            rows={3}
            value={content}
            onChange={(e) => setContent(e.target.value)}
            required
            placeholder='输入回调结果（文本或 JSON），例如 {"status": "ok"}'
            className="w-full rounded-md border border-[#CBD7EB] bg-[#FFFFFF] px-3 py-2 font-mono text-xs text-[#141923] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:outline-none"
          />
          {err && <div className="text-xs text-[#BE123C]">{err}</div>}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <label className="flex items-center gap-1.5 text-xs text-[#475569]">
              <input
                type="checkbox"
                checked={isError}
                onChange={(e) => setIsError(e.target.checked)}
                className="rounded border-[#CBD5E1] accent-[#1D4ED8]"
              />
              标记为错误结果
            </label>
            <button
              type="submit"
              disabled={submitting || !content.trim()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[#1E40AF] disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {submitting ? "唤醒中..." : "回传并继续"}
            </button>
          </div>
        </form>
      )}
    </div>
  );
}

function MarkdownText() {
  return (
    <div className="md-prose">
      <MarkdownTextPrimitive remarkPlugins={[remarkGfm]} />
    </div>
  );
}

function UserMessageItem() {
  return (
    <MessagePrimitive.Root className="flex justify-end py-3">
      <div className="max-w-[82%] rounded-xl rounded-tr-sm border border-[#D8E4FA] bg-[#EEF3FC] px-4 py-2.5 text-[14.5px] leading-relaxed text-[#141923]">
        <div className="whitespace-pre-wrap">
          <MessagePrimitive.Parts />
        </div>
      </div>
    </MessagePrimitive.Root>
  );
}

function AssistantMessageItem() {
  const [copied, setCopied] = useState(false);

  return (
    <MessagePrimitive.Root className="group flex items-start gap-3 py-3.5">
      <div
        aria-hidden="true"
        className="mt-1 flex h-6 w-6 shrink-0 items-center justify-center rounded-md border border-[#DCE2EA] bg-[#F5F7F9] font-mono text-[10px] font-semibold text-[#1D4ED8]"
      >
        AI
      </div>
      <div className="min-w-0 flex-1">
        <div className="text-[#141923]">
          <MessagePrimitive.Parts
            components={{
              Text: MarkdownText,
              Reasoning: ReasoningPart,
              tools: {
                Fallback: ToolCallFallback as never,
              },
              data: {
                by_name: {
                  tool_confirmation: ToolConfirmationPart as never,
                  custom_tool: CustomToolPart as never,
                  sandbox_status: ({ data }: { data: { status: string; detail?: string } }) => (
                    <div className="my-2 flex">
                      <span className="inline-flex items-center gap-1.5 rounded-md border border-[#E2E7EE] bg-[#F8FAFC] px-2.5 py-1 text-[11px] text-[#5C6676]">
                        <Box className="h-3 w-3 text-[#0369A1]" />
                        <span>沙箱状态变更：</span>
                        <strong className="font-mono font-medium text-[#141923]">
                          {data.status}
                        </strong>
                        {data.detail && <span className="text-[#8892A2]">({data.detail})</span>}
                      </span>
                    </div>
                  ),
                  session_error: ({ data }: { data: { code: string; message: string } }) => (
                    <div className="my-2.5 flex items-start gap-2.5 rounded-lg border border-[#FECDD3] bg-[#FFF1F2] px-3.5 py-2.5 text-xs text-[#9F1239]">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0 text-[#BE123C]" />
                      <div>
                        <div className="font-mono font-semibold">{data.code}</div>
                        <div className="mt-0.5 leading-relaxed">{data.message}</div>
                      </div>
                    </div>
                  ),
                  session_compacted: CompactionDividerPart as never,
                  compaction_failed: CompactionFailedPart as never,
                  memory_proposals: ({
                    data,
                  }: {
                    data: {
                      batchId: string;
                      source?: string;
                      proposals: MemoryProposalRecord[];
                      resolvedStatuses: Record<string, string>;
                    };
                  }) => (
                    <MemoryProposalCard
                      batchId={data.batchId}
                      source={data.source}
                      proposals={data.proposals}
                      resolvedStatuses={data.resolvedStatuses}
                    />
                  ),
                  memory_auto_saved: ({
                    data,
                  }: {
                    data: {
                      logs: MemoryAutoLogRecord[];
                      revertedMap: Record<string, boolean>;
                    };
                  }) => (
                    <MemoryAutoSavedCapsule
                      logs={data.logs}
                      revertedMap={data.revertedMap}
                    />
                  ),
                  interrupt: () => (
                    <div className="my-2">
                      <span className="inline-flex items-center rounded-md border border-[#FECDD3] bg-[#FFF1F2] px-2.5 py-1 text-[11px] font-medium text-[#BE123C]">
                        已手动中断当前执行
                      </span>
                    </div>
                  ),
                },
              },
            }}
          />
        </div>

        <ActionBarPrimitive.Root
          hideWhenRunning
          className="mt-2 flex items-center gap-1 opacity-0 transition group-hover:opacity-100"
        >
          <ActionBarPrimitive.Copy
            onClick={() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            className="inline-flex items-center gap-1 rounded px-2 py-0.5 text-[11px] text-[#64748B] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
          >
            {copied ? (
              <Check className="h-3 w-3 text-[#0F766E]" />
            ) : (
              <Copy className="h-3 w-3" />
            )}
            {copied ? "已复制" : "复制回复"}
          </ActionBarPrimitive.Copy>
        </ActionBarPrimitive.Root>
      </div>
    </MessagePrimitive.Root>
  );
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = typeof reader.result === "string" ? reader.result : "";
      const commaIdx = result.indexOf(",");
      resolve(commaIdx >= 0 ? result.slice(commaIdx + 1) : result);
    };
    reader.onerror = () => reject(reader.error ?? new Error("读取文件失败"));
    reader.readAsDataURL(file);
  });
}

function normalizePastedFilename(file: File, idx: number): string {
  const rawName = (file.name || "").trim();
  const isGenericImage =
    file.type.startsWith("image/") &&
    (!rawName || /^image\.(png|jpe?g|webp|gif)$/i.test(rawName) || rawName === "blob");
  if (!isGenericImage && rawName) return rawName;

  const ext = (file.type.split("/")[1] || "png").replace("jpeg", "jpg").replace(/[^a-z0-9]/gi, "") || "bin";
  const stamp = new Date().toTimeString().slice(0, 8).replace(/:/g, "");
  const suffix = idx > 0 ? `-${idx + 1}` : "";
  return file.type.startsWith("image/") ? `pasted-image-${stamp}${suffix}.${ext}` : `pasted-file-${stamp}${suffix}.${ext}`;
}

function extractClipboardFiles(data: DataTransfer | null): File[] {
  if (!data) return [];
  const collected: File[] = [];
  if (data.items && data.items.length > 0) {
    for (const item of Array.from(data.items)) {
      if (item.kind === "file") {
        const f = item.getAsFile();
        if (f) collected.push(f);
      }
    }
  }
  if (collected.length === 0 && data.files && data.files.length > 0) {
    collected.push(...Array.from(data.files));
  }
  return collected;
}

export function AssistantThread({
  sessionId,
  stream,
  selectedTier,
  sendMode,
  onSendModeChange,
  attachments,
  onAddAttachment,
  onRemoveAttachment,
  onClearAttachments,
}: AssistantThreadProps) {
  const [sendError, setSendError] = useState<string | null>(null);
  const [uploadingCount, setUploadingCount] = useState(0);
  const [isDragOver, setIsDragOver] = useState(false);
  const { pendingClarificationDraft, setPendingClarificationDraft } = useAppStore();

  const isRunning =
    stream.sessionStatus === "running" || stream.sessionStatus === "waiting_input";
  const isArchived = stream.sessionStatus === "archived";

  const messages = useMemo(
    () => buildThreadMessages(sessionId, stream),
    [sessionId, stream],
  );

  const sendUserMessage = async (text: string) => {
    const trimmed = text.trim();
    if (!trimmed && attachments.length === 0) return;
    setSendError(null);
    try {
      await api.sendEvent(sessionId, {
        type: "user.message",
        request_id: `aui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
        content: trimmed,
        mode: isRunning ? sendMode : "normal",
        ...(selectedTier ? { model_tier: selectedTier } : {}),
        ...(attachments.length > 0
          ? {
              attachments: attachments.map((a) => ({
                type: a.type,
                filename: a.filename,
                mime_type: a.mime_type,
                ...(a.data_base64 ? { data_base64: a.data_base64 } : {}),
                ...(a.file_id ? { file_id: a.file_id } : {}),
              })),
            }
          : {}),
      });
      onClearAttachments();
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "发送消息失败");
    }
  };

  const runtime = useExternalStoreRuntime({
    isRunning,
    messages,
    convertMessage: (m) => m,
    onNew: async (message: AppendMessage) => {
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();

      await sendUserMessage(text);
    },
    onCancel: async () => {
      await api.sendEvent(sessionId, { type: "user.interrupt" }).catch(() => {});
    },
  });

  useEffect(() => {
    if (!pendingClarificationDraft) return;
    runtime.thread.composer.setText(pendingClarificationDraft);
    setPendingClarificationDraft(null);
  }, [pendingClarificationDraft, runtime, setPendingClarificationDraft]);

  const attachFiles = async (files: File[], opts?: { forceImage?: boolean; fromPaste?: boolean }) => {
    if (files.length === 0 || isArchived) return;
    setSendError(null);
    setUploadingCount((c) => c + files.length);

    try {
      for (let i = 0; i < files.length; i++) {
        const rawFile = files[i]!;
        const filename = opts?.fromPaste
          ? normalizePastedFilename(rawFile, i)
          : rawFile.name || `upload-${Date.now()}`;
        const file =
          filename !== rawFile.name
            ? new File([rawFile], filename, { type: rawFile.type || "application/octet-stream" })
            : rawFile;

        const isImage = Boolean(opts?.forceImage) || file.type.startsWith("image/");
        if (isImage) {
          // Persist original image to /v1/files for memory traceability while passing base64 for vision
          const [uploaded, base64] = await Promise.all([
            api.uploadFile(file).catch(() => null),
            fileToBase64(file),
          ]);
          onAddAttachment({
            id: uploaded?.id ?? `${Date.now()}-${i}-${file.name}`,
            type: "image",
            filename: uploaded?.filename ?? file.name,
            mime_type: uploaded?.mime_type ?? (file.type || "image/png"),
            data_base64: base64,
            ...(uploaded ? { file_id: uploaded.id } : {}),
          });
        } else {
          const rec = await api.uploadFile(file);
          onAddAttachment({
            id: rec.id,
            type: "file",
            filename: rec.filename,
            mime_type: rec.mime_type,
            file_id: rec.id,
          });
        }
      }
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "附件上传失败");
    } finally {
      setUploadingCount((c) => Math.max(0, c - files.length));
    }
  };

  const handleAttachFile = async (e: React.ChangeEvent<HTMLInputElement>, asImage: boolean) => {
    const selected = Array.from(e.target.files ?? []);
    e.target.value = "";
    if (selected.length === 0) return;
    await attachFiles(selected, { forceImage: asImage });
  };

  const handleComposerPaste = (e: React.ClipboardEvent) => {
    if (isArchived) return;
    const files = extractClipboardFiles(e.clipboardData);
    if (files.length === 0) return;
    // Prevent raw filename text (e.g. from macOS Finder file copy) from polluting the input
    e.preventDefault();
    void attachFiles(files, { fromPaste: true });
  };

  const handleComposerDragOver = (e: React.DragEvent) => {
    if (isArchived) return;
    if (Array.from(e.dataTransfer.types).includes("Files")) {
      e.preventDefault();
      e.dataTransfer.dropEffect = "copy";
      if (!isDragOver) setIsDragOver(true);
    }
  };

  const handleComposerDragLeave = (e: React.DragEvent) => {
    if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
    setIsDragOver(false);
  };

  const handleComposerDrop = (e: React.DragEvent) => {
    setIsDragOver(false);
    if (isArchived) return;
    const files = Array.from(e.dataTransfer.files ?? []);
    if (files.length === 0) return;
    e.preventDefault();
    void attachFiles(files);
  };

  const handleInputKeyDown = (e: React.KeyboardEvent<HTMLTextAreaElement>) => {
    if (
      e.key === "Enter" &&
      !e.shiftKey &&
      !e.nativeEvent.isComposing &&
      !isArchived &&
      uploadingCount === 0 &&
      attachments.length > 0
    ) {
      const currentText = runtime.thread.composer.getState().text;
      if (!currentText.trim()) {
        e.preventDefault();
        void sendUserMessage("");
      }
    }
  };

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="relative flex min-h-0 flex-1 flex-col bg-[#FFFFFF]">
        <ThreadPrimitive.Viewport className="min-h-0 flex-1 overflow-y-auto scroll-smooth">
          <div className="mx-auto flex w-full max-w-[780px] flex-col px-5 py-6">
            <ThreadPrimitive.Empty>
              <div className="my-12 rounded-xl border border-[#E2E7EE] bg-[#F8FAFC] p-6">
                <h3 className="text-base font-semibold text-[#141923]">会话已准备就绪</h3>
                <p className="mt-1.5 max-w-xl text-[13px] leading-relaxed text-[#5C6676]">
                  在下方输入问题、代码任务或上传参考文件。纯对话和联网搜索直接由决策内核处理；当任务需要运行命令或修改项目文件时，系统会自动拉起独立隔离的 Docker 沙箱容器。
                </p>
              </div>
            </ThreadPrimitive.Empty>

            <ThreadPrimitive.Messages
              components={{
                UserMessage: UserMessageItem,
                AssistantMessage: AssistantMessageItem,
              }}
            />
          </div>
        </ThreadPrimitive.Viewport>

        {/* Smart Scroll-to-Bottom Button */}
        <ThreadPrimitive.ScrollToBottom
          aria-label="滚动到底部"
          className="absolute bottom-36 right-6 flex h-8 w-8 items-center justify-center rounded-full border border-[#CBD4E1] bg-[#FFFFFF] text-[#374151] shadow-[0_2px_8px_rgba(15,23,42,0.1)] transition hover:bg-[#F5F7F9] disabled:hidden"
        >
          <ArrowDown className="h-4 w-4" />
        </ThreadPrimitive.ScrollToBottom>

        {/* Live Compaction Status Strip */}
        {stream.compactionStatus.active && (
          <div
            className={`shrink-0 border-t px-4 py-2 ${
              stream.compactionStatus.blocking
                ? "border-[#F3D19C] bg-[#FFFBEB] text-[#9A3412]"
                : "border-[#BFDBFE] bg-[#EEF3FC] text-[#1E40AF]"
            }`}
          >
            <div className="mx-auto flex max-w-[780px] items-center gap-2 text-xs">
              <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
              <span className="font-medium">
                {stream.compactionStatus.blocking
                  ? "正在阻塞压缩上下文，压缩完成后继续生成..."
                  : "正在后台压缩上下文..."}
              </span>
              {stream.compactionStatus.trigger && (
                <span className="rounded bg-white/70 px-1.5 py-0.5 text-[10px] font-medium">
                  {COMPACTION_REASON_LABEL[stream.compactionStatus.trigger] ??
                    stream.compactionStatus.trigger}
                </span>
              )}
              {stream.compactionStatus.attempt && stream.compactionStatus.attempt > 1 && (
                <span className="font-mono text-[10px] opacity-80">
                  第 {stream.compactionStatus.attempt} 次尝试
                </span>
              )}
            </div>
          </div>
        )}

        {/* Live Memory Distillation Status Strip */}
        {stream.distilling && (
          <div className="shrink-0 border-t border-[#DCE5F2] bg-[#F8FAFC] px-4 py-1.5 text-[#1E40AF]">
            <div className="mx-auto flex max-w-[780px] items-center gap-2 text-xs">
              <Sparkles className="h-3.5 w-3.5 shrink-0 animate-pulse text-[#0F766E]" />
              <span>正在异步整理本轮家庭长期记忆（不阻塞继续对话）...</span>
            </div>
          </div>
        )}

        {/* Composer */}
        <div
          className="shrink-0 border-t border-[#E2E7EE] bg-[#FAFBFD] px-4 py-3.5"
          onDragOver={handleComposerDragOver}
          onDragLeave={handleComposerDragLeave}
          onDrop={handleComposerDrop}
        >
          <div className="mx-auto max-w-[780px]">
            {(attachments.length > 0 || uploadingCount > 0) && (
              <div className="mb-2 flex flex-wrap items-center gap-1.5">
                {attachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-1.5 rounded-lg border border-[#D4DCE6] bg-[#FFFFFF] px-2 py-1 text-xs text-[#374151] shadow-[0_1px_2px_rgba(15,23,42,0.03)]"
                  >
                    {att.type === "image" && att.data_base64 ? (
                      <img
                        src={`data:${att.mime_type};base64,${att.data_base64}`}
                        alt={att.filename}
                        className="h-6 w-6 shrink-0 rounded object-cover ring-1 ring-[#DCE2EA]"
                      />
                    ) : att.type === "image" ? (
                      <ImageIcon className="h-3.5 w-3.5 text-[#1D4ED8]" />
                    ) : (
                      <Paperclip className="h-3.5 w-3.5 text-[#0369A1]" />
                    )}
                    <span className="max-w-44 truncate font-mono text-[11px]">{att.filename}</span>
                    <button
                      type="button"
                      aria-label={`移除 ${att.filename}`}
                      onClick={() => onRemoveAttachment(att.id)}
                      className="text-[#8892A2] transition hover:text-[#BE123C]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
                {uploadingCount > 0 && (
                  <span className="inline-flex items-center gap-1.5 rounded-lg border border-[#BFDBFE] bg-[#EFF6FF] px-2.5 py-1 text-[11px] font-medium text-[#1D4ED8]">
                    <Loader2 className="h-3 w-3 animate-spin" />
                    正在上传 {uploadingCount} 个附件...
                  </span>
                )}
              </div>
            )}

            {sendError && (
              <div className="mb-2 rounded-md border border-[#FECDD3] bg-[#FFF1F2] px-3 py-1.5 text-xs text-[#BE123C]">
                {sendError}
              </div>
            )}

            <ComposerPrimitive.Root
              onPaste={handleComposerPaste}
              className={`relative rounded-xl border bg-[#FFFFFF] p-2.5 shadow-[0_1px_2px_rgba(15,23,42,0.04)] transition focus-within:border-[#1D4ED8] focus-within:ring-2 focus-within:ring-[#1D4ED8]/10 ${
                isDragOver
                  ? "border-dashed border-[#1D4ED8] bg-[#EFF6FF]/60 ring-2 ring-[#1D4ED8]/20"
                  : "border-[#CBD4E1]"
              }`}
            >
              {isDragOver && (
                <div className="pointer-events-none absolute inset-0 z-10 flex items-center justify-center rounded-xl bg-[#EFF6FF]/90 text-xs font-medium text-[#1D4ED8]">
                  松开鼠标即可上传图片或文件
                </div>
              )}

              <ComposerPrimitive.Input
                disabled={isArchived}
                rows={2}
                onKeyDown={handleInputKeyDown}
                placeholder={
                  isArchived
                    ? "该会话已归档，无法继续发送消息"
                    : isRunning
                      ? "任务运行中：可输入插话纠偏或粘贴图片/文件，或点击右侧停止"
                      : "输入任务或问题，支持粘贴 / 拖拽图片和文件，Enter 发送，Shift + Enter 换行"
                }
                className="w-full resize-none bg-transparent px-2 py-1 text-sm leading-relaxed text-[#141923] placeholder:text-[#8892A2] focus:outline-none disabled:cursor-not-allowed disabled:text-[#94A3B8]"
              />

              <div className="mt-2 flex flex-wrap items-center justify-between gap-2 border-t border-[#EDF1F5] pt-2">
                <div className="flex items-center gap-1">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-[#5C6676] transition hover:bg-[#F1F5F9] hover:text-[#141923]">
                    <ImageIcon className="h-3.5 w-3.5" />
                    图片
                    <input
                      type="file"
                      accept="image/*"
                      multiple
                      className="hidden"
                      onChange={(e) => void handleAttachFile(e, true)}
                    />
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md px-2.5 py-1 text-xs font-medium text-[#5C6676] transition hover:bg-[#F1F5F9] hover:text-[#141923]">
                    <Paperclip className="h-3.5 w-3.5" />
                    文件
                    <input
                      type="file"
                      multiple
                      className="hidden"
                      onChange={(e) => void handleAttachFile(e, false)}
                    />
                  </label>

                  {isRunning && (
                    <select
                      value={sendMode}
                      onChange={(e) => onSendModeChange(e.target.value as "steer" | "follow_up")}
                      className="ml-1.5 rounded-md border border-[#D4DCE6] bg-[#F8FAFC] px-2 py-1 text-[11px] text-[#374151] focus:border-[#1D4ED8] focus:outline-none"
                    >
                      <option value="steer">立即插话纠偏</option>
                      <option value="follow_up">本轮结束后排队</option>
                    </select>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {isRunning && (
                    <ComposerPrimitive.Cancel className="inline-flex items-center gap-1.5 rounded-md border border-[#FECDD3] bg-[#FFF1F2] px-3 py-1.5 text-xs font-medium text-[#BE123C] transition hover:bg-[#FFE4E6]">
                      <Square className="h-3 w-3 fill-current" />
                      停止
                    </ComposerPrimitive.Cancel>
                  )}
                  {attachments.length > 0 ? (
                    <button
                      type="button"
                      disabled={isArchived || uploadingCount > 0}
                      onClick={() => {
                        const text = runtime.thread.composer.getState().text;
                        runtime.thread.composer.setText("");
                        void sendUserMessage(text);
                      }}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-1.5 text-xs font-medium text-white shadow-[0_1px_2px_rgba(29,78,216,0.2)] transition hover:bg-[#1E40AF] disabled:opacity-40"
                    >
                      <Send className="h-3.5 w-3.5" />
                      发送
                    </button>
                  ) : (
                    <ComposerPrimitive.Send
                      disabled={isArchived || uploadingCount > 0}
                      className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-1.5 text-xs font-medium text-white shadow-[0_1px_2px_rgba(29,78,216,0.2)] transition hover:bg-[#1E40AF] disabled:opacity-40"
                    >
                      <Send className="h-3.5 w-3.5" />
                      发送
                    </ComposerPrimitive.Send>
                  )}
                </div>
              </div>
            </ComposerPrimitive.Root>
          </div>
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
