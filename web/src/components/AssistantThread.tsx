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
  Bot,
  Box,
  Brain,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronRight,
  Copy,
  Image as ImageIcon,
  Paperclip,
  Send,
  ShieldAlert,
  Square,
  Terminal,
  User,
  Wrench,
  X,
  XCircle,
} from "lucide-react";
import { useMemo, useState } from "react";
import remarkGfm from "remark-gfm";
import { api } from "../api/client";
import type { ModelTier, PersistedEventRecord } from "../api/types";
import type { SessionStreamState } from "../store/useAppStore";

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

function ReasoningPart({ text }: { text: string }) {
  const [open, setOpen] = useState(false);
  return (
    <div className="my-1.5 rounded-lg border border-zinc-800/90 bg-zinc-900/70">
      <button
        type="button"
        onClick={() => setOpen((o) => !o)}
        className="flex w-full items-center gap-2 px-3 py-1.5 text-left text-xs text-zinc-400 hover:text-zinc-200"
      >
        {open ? <ChevronDown className="h-3.5 w-3.5" /> : <ChevronRight className="h-3.5 w-3.5" />}
        <Brain className="h-3.5 w-3.5 text-indigo-400" />
        <span>思考过程</span>
        <span className="ml-auto font-mono text-[10px] text-zinc-500">{text.length} chars</span>
      </button>
      {open && (
        <div className="border-t border-zinc-800/80 px-3 py-2 font-mono text-xs whitespace-pre-wrap text-zinc-400">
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

  return (
    <div className="my-2 overflow-hidden rounded-lg border border-zinc-800 bg-zinc-900/70">
      <button
        type="button"
        onClick={() => setExpanded((v) => !v)}
        className="flex w-full items-center gap-2 px-3 py-2 text-left text-xs hover:bg-zinc-800/40"
      >
        {expanded ? (
          <ChevronDown className="h-3.5 w-3.5 text-zinc-400" />
        ) : (
          <ChevronRight className="h-3.5 w-3.5 text-zinc-400" />
        )}
        <Terminal className="h-3.5 w-3.5 text-sky-400" />
        <span className="font-mono font-medium text-zinc-200">{props.toolName}</span>
        <span className="truncate font-mono text-[11px] text-zinc-500">
          {JSON.stringify(props.args ?? {}).slice(0, 90)}
        </span>
        <span className="ml-auto shrink-0">
          {isRunning ? (
            <span className="inline-flex items-center gap-1 rounded bg-sky-500/15 px-1.5 py-0.5 text-[10px] text-sky-300">
              <span className="h-1.5 w-1.5 animate-pulse rounded-full bg-sky-400" />
              执行中
            </span>
          ) : props.isError ? (
            <span className="inline-flex items-center gap-1 rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] text-rose-300">
              <XCircle className="h-3 w-3" /> 失败
            </span>
          ) : (
            <span className="inline-flex items-center gap-1 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] text-emerald-300">
              <CheckCircle2 className="h-3 w-3" /> 完成
            </span>
          )}
        </span>
      </button>

      {expanded && (
        <div className="space-y-2 border-t border-zinc-800/80 bg-zinc-950/80 p-3 text-xs">
          <div>
            <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
              Arguments
            </div>
            <pre className="max-h-48 overflow-auto rounded bg-zinc-900 p-2 font-mono text-[11px] text-zinc-300">
              {JSON.stringify(props.args ?? {}, null, 2)}
            </pre>
          </div>
          {resultText && (
            <div>
              <div className="mb-1 text-[10px] font-medium uppercase tracking-wider text-zinc-500">
                {isRunning ? "Live Output" : "Result"}
              </div>
              <pre
                className={`max-h-72 overflow-auto rounded p-2 font-mono text-[11px] whitespace-pre-wrap ${
                  props.isError ? "bg-rose-950/40 text-rose-200" : "bg-zinc-900 text-zinc-300"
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
    <div className="my-2.5 rounded-xl border border-amber-500/40 bg-amber-500/10 p-4">
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs font-semibold text-amber-300">
          <ShieldAlert className="h-4 w-4" />
          高危工具审批请求：<span className="font-mono text-amber-100">{data.name}</span>
        </div>
        {data.resolved && (
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-300">已处理</span>
        )}
      </div>
      <pre className="mb-3 max-h-40 overflow-auto rounded-lg border border-amber-500/20 bg-zinc-950/80 p-2.5 font-mono text-[11px] text-zinc-200">
        {JSON.stringify(data.input, null, 2)}
      </pre>

      {!data.resolved && (
        <div className="space-y-2">
          <input
            type="text"
            value={reason}
            onChange={(e) => setReason(e.target.value)}
            placeholder="可选：填写批准或拒绝原因..."
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-1.5 text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-amber-400 focus:outline-none"
          />
          {err && <div className="text-xs text-rose-300">{err}</div>}
          <div className="flex gap-2">
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide("allow")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-emerald-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-emerald-500 disabled:opacity-50"
            >
              <CheckCircle2 className="h-3.5 w-3.5" /> 允许执行 (Allow)
            </button>
            <button
              type="button"
              disabled={submitting}
              onClick={() => void decide("deny")}
              className="inline-flex items-center gap-1.5 rounded-lg bg-rose-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-rose-500 disabled:opacity-50"
            >
              <XCircle className="h-3.5 w-3.5" /> 拒绝 (Deny)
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
    <div className="my-2.5 rounded-xl border border-indigo-500/40 bg-indigo-500/10 p-4">
      <div className="mb-2 flex items-center justify-between">
        <div className="flex items-center gap-2 text-xs font-semibold text-indigo-300">
          <Wrench className="h-4 w-4" />
          Custom Tool 回调挂起：<span className="font-mono text-indigo-100">{data.name}</span>
        </div>
        {data.resolved && (
          <span className="rounded bg-zinc-800 px-2 py-0.5 text-[10px] text-zinc-300">已回传</span>
        )}
      </div>
      <pre className="mb-3 max-h-40 overflow-auto rounded-lg border border-indigo-500/20 bg-zinc-950/80 p-2.5 font-mono text-[11px] text-zinc-200">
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
            className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-xs text-zinc-100 placeholder:text-zinc-500 focus:border-indigo-400 focus:outline-none"
          />
          {err && <div className="text-xs text-rose-300">{err}</div>}
          <div className="flex items-center justify-between">
            <label className="flex items-center gap-1.5 text-xs text-zinc-300">
              <input
                type="checkbox"
                checked={isError}
                onChange={(e) => setIsError(e.target.checked)}
                className="rounded border-zinc-600 bg-zinc-900"
              />
              标记为错误结果 (is_error)
            </label>
            <button
              type="submit"
              disabled={submitting || !content.trim()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <Send className="h-3.5 w-3.5" />
              {submitting ? "唤醒中..." : "回传并唤醒推理"}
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
    <MessagePrimitive.Root className="flex justify-end py-1.5">
      <div className="max-w-[82%] rounded-2xl rounded-tr-sm border border-indigo-500/25 bg-indigo-600/20 px-4 py-2.5 text-sm text-zinc-100">
        <div className="mb-1 flex items-center gap-1.5 text-[11px] text-indigo-300/80">
          <User className="h-3 w-3" />
          <span>You</span>
        </div>
        <div className="whitespace-pre-wrap leading-relaxed">
          <MessagePrimitive.Parts />
        </div>
      </div>
    </MessagePrimitive.Root>
  );
}

function AssistantMessageItem() {
  const [copied, setCopied] = useState(false);

  return (
    <MessagePrimitive.Root className="group flex items-start gap-3 py-2">
      <div className="mt-0.5 flex h-7 w-7 shrink-0 items-center justify-center rounded-lg border border-zinc-800 bg-zinc-900 text-indigo-400">
        <Bot className="h-4 w-4" />
      </div>
      <div className="min-w-0 flex-1">
        <div className="rounded-2xl rounded-tl-sm border border-zinc-800/80 bg-zinc-900/60 px-4 py-3 text-sm text-zinc-100">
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
                    <div className="my-1.5 flex">
                      <span className="inline-flex items-center gap-1.5 rounded-full border border-zinc-800 bg-zinc-950 px-2.5 py-0.5 text-[11px] text-zinc-400">
                        <Box className="h-3 w-3 text-sky-400" />
                        沙箱 → <strong className="text-zinc-200">{data.status}</strong>
                        {data.detail && <span className="text-zinc-500">({data.detail})</span>}
                      </span>
                    </div>
                  ),
                  session_error: ({ data }: { data: { code: string; message: string } }) => (
                    <div className="my-2 flex items-start gap-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
                      <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
                      <div>
                        <div className="font-mono font-semibold">{data.code}</div>
                        <div>{data.message}</div>
                      </div>
                    </div>
                  ),
                  interrupt: () => (
                    <div className="my-1.5">
                      <span className="rounded-full border border-rose-500/20 bg-rose-500/10 px-2.5 py-0.5 text-[11px] text-rose-300">
                        已中断当前执行（user.interrupt）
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
          className="mt-1 flex items-center gap-1 opacity-0 transition group-hover:opacity-100"
        >
          <ActionBarPrimitive.Copy
            onClick={() => {
              setCopied(true);
              setTimeout(() => setCopied(false), 1500);
            }}
            className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-zinc-500 hover:bg-zinc-800 hover:text-zinc-200"
          >
            {copied ? <Check className="h-3 w-3 text-emerald-400" /> : <Copy className="h-3 w-3" />}
            {copied ? "已复制" : "复制"}
          </ActionBarPrimitive.Copy>
        </ActionBarPrimitive.Root>
      </div>
    </MessagePrimitive.Root>
  );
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

  const isRunning =
    stream.sessionStatus === "running" || stream.sessionStatus === "waiting_input";
  const isArchived = stream.sessionStatus === "archived";

  const messages = useMemo(
    () => buildThreadMessages(sessionId, stream),
    [sessionId, stream],
  );

  const runtime = useExternalStoreRuntime({
    isRunning,
    messages,
    convertMessage: (m) => m,
    onNew: async (message: AppendMessage) => {
      setSendError(null);
      const text = message.content
        .filter((p): p is { type: "text"; text: string } => p.type === "text")
        .map((p) => p.text)
        .join("\n")
        .trim();

      if (!text && attachments.length === 0) return;

      try {
        await api.sendEvent(sessionId, {
          type: "user.message",
          request_id: `aui_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
          content: text,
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
    },
    onCancel: async () => {
      await api.sendEvent(sessionId, { type: "user.interrupt" }).catch(() => {});
    },
  });

  const handleAttachFile = async (e: React.ChangeEvent<HTMLInputElement>, asImage: boolean) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setSendError(null);
    try {
      if (asImage || file.type.startsWith("image/")) {
        const buf = await file.arrayBuffer();
        const bytes = new Uint8Array(buf);
        let bin = "";
        for (const b of bytes) bin += String.fromCharCode(b);
        onAddAttachment({
          id: `${Date.now()}-${file.name}`,
          type: "image",
          filename: file.name,
          mime_type: file.type || "image/png",
          data_base64: btoa(bin),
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
    } catch (err) {
      setSendError(err instanceof Error ? err.message : "附件上传失败");
    } finally {
      e.target.value = "";
    }
  };

  return (
    <AssistantRuntimeProvider runtime={runtime}>
      <ThreadPrimitive.Root className="relative flex min-h-0 flex-1 flex-col">
        <ThreadPrimitive.Viewport className="min-h-0 flex-1 overflow-y-auto scroll-smooth">
          <div className="mx-auto flex w-full max-w-4xl flex-col px-4 py-6">
            <ThreadPrimitive.Empty>
              <div className="my-16 text-center">
                <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl border border-zinc-800 bg-zinc-900 text-indigo-400">
                  <Bot className="h-6 w-6" />
                </div>
                <h3 className="text-sm font-semibold text-zinc-200">
                  会话已就绪 · Powered by assistant-ui
                </h3>
                <p className="mt-1 text-xs text-zinc-500">
                  0 容器冷启动：纯对话和 Brain 内置工具直接执行，首次调 bash/文件工具时自动懒启隔离容器。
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
        <ThreadPrimitive.ScrollToBottom className="absolute bottom-32 right-6 flex h-8 w-8 items-center justify-center rounded-full border border-zinc-700 bg-zinc-900/90 text-zinc-300 shadow-lg hover:bg-zinc-800 disabled:hidden">
          <ArrowDown className="h-4 w-4" />
        </ThreadPrimitive.ScrollToBottom>

        {/* Composer */}
        <div className="border-t border-zinc-800 bg-zinc-900/40 px-4 py-3">
          <div className="mx-auto max-w-4xl">
            {attachments.length > 0 && (
              <div className="mb-2 flex flex-wrap gap-1.5">
                {attachments.map((att) => (
                  <span
                    key={att.id}
                    className="inline-flex items-center gap-1.5 rounded-md border border-zinc-700 bg-zinc-900 px-2 py-1 text-xs text-zinc-300"
                  >
                    {att.type === "image" ? (
                      <ImageIcon className="h-3 w-3 text-indigo-400" />
                    ) : (
                      <Paperclip className="h-3 w-3 text-sky-400" />
                    )}
                    <span className="max-w-40 truncate font-mono text-[11px]">{att.filename}</span>
                    <button
                      type="button"
                      onClick={() => onRemoveAttachment(att.id)}
                      className="text-zinc-500 hover:text-rose-400"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  </span>
                ))}
              </div>
            )}

            {sendError && (
              <div className="mb-2 rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-1.5 text-xs text-rose-300">
                {sendError}
              </div>
            )}

            <ComposerPrimitive.Root className="rounded-xl border border-zinc-700/80 bg-zinc-950 p-2 focus-within:border-indigo-500/70">
              <ComposerPrimitive.Input
                disabled={isArchived}
                rows={2}
                placeholder={
                  isArchived
                    ? "该会话已归档"
                    : isRunning
                      ? "运行中：输入插话 (steer) 或排队 (follow_up)，或点击右侧停止..."
                      : "输入任务或问题，Enter 发送 / Shift+Enter 换行..."
                }
                className="w-full resize-none bg-transparent px-2 py-1 text-sm text-zinc-100 placeholder:text-zinc-500 focus:outline-none"
              />

              <div className="mt-1.5 flex items-center justify-between border-t border-zinc-800/80 pt-2">
                <div className="flex items-center gap-1.5">
                  <label className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200">
                    <ImageIcon className="h-3.5 w-3.5" /> 图片
                    <input
                      type="file"
                      accept="image/*"
                      className="hidden"
                      onChange={(e) => void handleAttachFile(e, true)}
                    />
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1 rounded-md px-2 py-1 text-xs text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200">
                    <Paperclip className="h-3.5 w-3.5" /> 文件
                    <input
                      type="file"
                      className="hidden"
                      onChange={(e) => void handleAttachFile(e, false)}
                    />
                  </label>

                  {isRunning && (
                    <select
                      value={sendMode}
                      onChange={(e) => onSendModeChange(e.target.value as "steer" | "follow_up")}
                      className="ml-2 rounded border border-zinc-700 bg-zinc-900 px-2 py-0.5 text-[11px] text-zinc-300"
                    >
                      <option value="steer">插话纠偏 (steer)</option>
                      <option value="follow_up">本轮后排队 (follow_up)</option>
                    </select>
                  )}
                </div>

                <div className="flex items-center gap-2">
                  {isRunning && (
                    <ComposerPrimitive.Cancel className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/15 px-3 py-1.5 text-xs font-medium text-rose-300 hover:bg-rose-500/25">
                      <Square className="h-3 w-3 fill-current" /> 停止
                    </ComposerPrimitive.Cancel>
                  )}
                  <ComposerPrimitive.Send
                    disabled={isArchived}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-1.5 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-40"
                  >
                    <Send className="h-3.5 w-3.5" /> 发送
                  </ComposerPrimitive.Send>
                </div>
              </div>
            </ComposerPrimitive.Root>
          </div>
        </div>
      </ThreadPrimitive.Root>
    </AssistantRuntimeProvider>
  );
}
