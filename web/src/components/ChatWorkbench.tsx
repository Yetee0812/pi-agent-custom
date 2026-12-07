import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Brain, FolderOpen, Layers, Loader2, PanelLeft, Plus, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { api } from "../api/client";
import { connectSessionSSE } from "../api/sse";
import type { ModelTier, SandboxStatus } from "../api/types";
import { useAppStore } from "../store/useAppStore";
import { AssistantThread, type PendingAttachment } from "./AssistantThread";
import { CreateSessionModal } from "./CreateSessionModal";
import { ConnectionBadge, SandboxStatusBadge, SessionStatusBadge } from "./StatusBadge";
import { WorkspacePanel } from "./WorkspacePanel";

function formatTokenCount(n: number): string {
  if (n >= 1_000_000) return `${(n / 1_000_000).toFixed(1).replace(/\.0$/, "")}M`;
  if (n >= 1_000) return `${(n / 1_000).toFixed(n >= 100_000 ? 0 : 1).replace(/\.0$/, "")}K`;
  return String(n);
}

const SANDBOX_SHORT_LABEL: Record<SandboxStatus, string> = {
  cold: "容器未启动",
  starting: "容器启动中",
  running: "容器运行中",
  paused: "容器已休眠",
  destroyed: "容器已回收",
  failed: "容器异常",
};

export function ChatWorkbench() {
  const qc = useQueryClient();
  const {
    activeSessionId,
    setActiveSessionId,
    showWorkspacePanel,
    toggleWorkspacePanel,
    streams,
    initSessionStream,
    setConnectionStatus,
    syncSessionContext,
    applySSEFrame,
    clearSessionStream,
    setAuthModalOpen,
  } = useAppStore();

  const [createOpen, setCreateOpen] = useState(false);
  const [mobileSessionsOpen, setMobileSessionsOpen] = useState(false);
  const [sendMode, setSendMode] = useState<"steer" | "follow_up">("steer");
  const [selectedTier, setSelectedTier] = useState<ModelTier | "">("");
  const [attachments, setAttachments] = useState<PendingAttachment[]>([]);
  const [workspaceTick, setWorkspaceTick] = useState(0);
  const [compactPopoverOpen, setCompactPopoverOpen] = useState(false);
  const [compactInstructions, setCompactInstructions] = useState("");
  const [compactNotice, setCompactNotice] = useState<string | null>(null);
  const [deleteTargetId, setDeleteTargetId] = useState<string | null>(null);
  const [flushMemoryBeforeDelete, setFlushMemoryBeforeDelete] = useState(true);
  const compactPopoverRef = useRef<HTMLDivElement | null>(null);

  const sessionsQ = useQuery({
    queryKey: ["sessions"],
    queryFn: () => api.listSessions(),
    refetchInterval: 10_000,
  });

  const sessions = sessionsQ.data?.items ?? [];
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeStream = activeSessionId ? streams[activeSessionId] : undefined;

  const contextQ = useQuery({
    queryKey: ["session-context", activeSessionId],
    queryFn: () => api.getSessionContext(activeSessionId!),
    enabled: Boolean(activeSessionId),
    refetchInterval: 15_000,
  });

  useEffect(() => {
    if (activeSessionId && contextQ.data) {
      syncSessionContext(activeSessionId, contextQ.data.todos, contextQ.data.context.compacting);
    }
  }, [activeSessionId, contextQ.data, syncSessionContext]);

  useEffect(() => {
    setCompactPopoverOpen(false);
    setCompactInstructions("");
    setCompactNotice(null);
  }, [activeSessionId]);

  useEffect(() => {
    if (!compactPopoverOpen) return;
    const onDocClick = (e: MouseEvent) => {
      if (compactPopoverRef.current && !compactPopoverRef.current.contains(e.target as Node)) {
        setCompactPopoverOpen(false);
      }
    };
    document.addEventListener("mousedown", onDocClick);
    return () => document.removeEventListener("mousedown", onDocClick);
  }, [compactPopoverOpen]);

  useEffect(() => {
    if (!activeSessionId && sessions.length > 0) {
      const firstActive = sessions.find((s) => s.status !== "archived") ?? sessions[0];
      if (firstActive) setActiveSessionId(firstActive.id);
    }
  }, [activeSessionId, sessions, setActiveSessionId]);

  useEffect(() => {
    if (!activeSessionId) return;
    const s = sessions.find((x) => x.id === activeSessionId);
    initSessionStream(activeSessionId, s?.status ?? "idle", s?.sandbox_status ?? "cold");

    const disconnect = connectSessionSSE({
      sessionId: activeSessionId,
      getAfterSeq: () => useAppStore.getState().streams[activeSessionId]?.lastSeq ?? 0,
      onFrame: (frame) => {
        applySSEFrame(activeSessionId, frame);
        if (frame.event === "agent.tool_result" || frame.event === "session.status_idle") {
          setWorkspaceTick((t) => t + 1);
          void qc.invalidateQueries({ queryKey: ["sessions"] });
          void qc.invalidateQueries({ queryKey: ["session-context", activeSessionId] });
        } else if (
          frame.event === "agent.message" ||
          frame.event === "session.compacted" ||
          frame.event === "session.compaction_failed" ||
          frame.event === "session.todos_updated" ||
          frame.event === "session.compaction_status"
        ) {
          void qc.invalidateQueries({ queryKey: ["session-context", activeSessionId] });
        } else if (
          frame.event === "memory.proposals_created" ||
          frame.event === "memory.proposal_resolved" ||
          frame.event === "memory.auto_saved" ||
          frame.event === "memory.auto_reverted"
        ) {
          void qc.invalidateQueries({ queryKey: ["memory-overview"] });
          void qc.invalidateQueries({ queryKey: ["memory-proposals"] });
        }
      },
      onStatusChange: (status) => setConnectionStatus(activeSessionId, status),
      onUnauthorized: () => setAuthModalOpen(true),
    });

    return () => disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);

  const compactMut = useMutation({
    mutationFn: ({ id, instructions }: { id: string; instructions?: string }) =>
      api.compactSession(id, {
        ...(instructions?.trim() ? { instructions: instructions.trim() } : {}),
        request_id: `cmp_${Date.now()}_${Math.random().toString(36).slice(2, 8)}`,
      }),
    onSuccess: () => {
      setCompactPopoverOpen(false);
      setCompactInstructions("");
      setCompactNotice("已提交压缩任务");
      setTimeout(() => setCompactNotice(null), 3000);
      if (activeSessionId) {
        void qc.invalidateQueries({ queryKey: ["session-context", activeSessionId] });
      }
    },
  });

  const distillMut = useMutation({
    mutationFn: (id: string) => api.scribeSession(id),
    onSuccess: (res) => {
      const msg = res.skipped
        ? "暂无新增漏记内容需要整理"
        : `整理完成：${res.proposals.length} 条待确认，${res.auto_saved.length} 条自动记`;
      setCompactNotice(msg);
      setTimeout(() => setCompactNotice(null), 3500);
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
      void qc.invalidateQueries({ queryKey: ["memory-proposals"] });
    },
  });

  const archiveMut = useMutation({
    mutationFn: (id: string) => api.archiveSession(id, true),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
      void qc.invalidateQueries({ queryKey: ["memory-proposals"] });
    },
  });

  const deleteMut = useMutation({
    mutationFn: ({ id, flushMemory }: { id: string; flushMemory: boolean }) =>
      api.deleteSession(id, flushMemory),
    onSuccess: (_data, { id }) => {
      setDeleteTargetId(null);
      clearSessionStream(id);
      if (activeSessionId === id) setActiveSessionId(null);
      void qc.invalidateQueries({ queryKey: ["sessions"] });
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
      void qc.invalidateQueries({ queryKey: ["memory-proposals"] });
    },
  });

  const renderSessionList = () => (
    <>
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-[#E2E7EE] px-3.5">
        <div className="flex items-center gap-2">
          <h2 className="text-[13px] font-semibold text-[#141923]">会话</h2>
          <span className="rounded bg-[#E5EAF0] px-1.5 py-0.5 font-mono text-[11px] font-medium text-[#5C6676] tabular-nums">
            {sessions.length}
          </span>
        </div>
        <button
          type="button"
          onClick={() => setCreateOpen(true)}
          className="inline-flex items-center gap-1 rounded-md bg-[#1D4ED8] px-2.5 py-1.5 text-xs font-medium text-white shadow-[0_1px_2px_rgba(29,78,216,0.2)] transition hover:bg-[#1E40AF]"
        >
          <Plus className="h-3.5 w-3.5" />
          新建
        </button>
      </div>

      <div className="flex-1 space-y-1 overflow-y-auto p-2">
        {sessions.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[#D3DCE6] bg-[#FFFFFF]/70 px-3 py-6 text-left text-xs leading-relaxed text-[#5C6676]">
            还没有活跃会话。点击右上角「新建」即可毫秒级创建会话。
          </div>
        ) : (
          sessions.map((s) => {
            const st = streams[s.id];
            const status = st?.sessionStatus ?? s.status;
            const sb = st?.sandboxStatus ?? s.sandbox_status;
            const selected = s.id === activeSessionId;
            return (
              <div
                key={s.id}
                className={`group relative rounded-lg border px-2.5 py-2 transition ${
                  selected
                    ? "border-[#CBD7EB] bg-[#FFFFFF] shadow-[0_1px_2px_rgba(15,23,42,0.05)]"
                    : "border-transparent hover:border-[#E2E7EE] hover:bg-[#FFFFFF]/70"
                }`}
              >
                {selected && (
                  <span
                    aria-hidden="true"
                    className="absolute bottom-2 left-0 top-2 w-[2.5px] rounded-r-full bg-[#1D4ED8]"
                  />
                )}
                <button
                  type="button"
                  onClick={() => {
                    setActiveSessionId(s.id);
                    setMobileSessionsOpen(false);
                  }}
                  className="w-full text-left"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span
                      className={`truncate font-mono text-xs font-medium ${
                        selected ? "text-[#141923]" : "text-[#374151]"
                      }`}
                    >
                      {s.id.slice(0, 14)}
                    </span>
                    <span
                      title={status}
                      className={`h-2 w-2 shrink-0 rounded-full ${
                        status === "running"
                          ? "animate-pulse bg-[#1D4ED8]"
                          : status === "waiting_input"
                            ? "animate-pulse bg-[#D97706]"
                            : status === "archived"
                              ? "bg-[#94A3B8]"
                              : "bg-[#0F766E]"
                      }`}
                    />
                  </div>
                  <div className="mt-1 flex items-center justify-between text-[11px] text-[#64748B]">
                    <span className="truncate">{SANDBOX_SHORT_LABEL[sb] ?? sb}</span>
                    <span className="shrink-0 font-mono text-[10px] tabular-nums text-[#8892A2]">
                      {new Date(s.created_at).toLocaleTimeString([], {
                        hour: "2-digit",
                        minute: "2-digit",
                      })}
                    </span>
                  </div>
                </button>

                <div
                  className={`mt-1.5 flex items-center justify-end gap-1 border-t border-[#EDF1F5] pt-1 ${
                    selected ? "flex" : "hidden group-hover:flex"
                  }`}
                >
                  {status !== "archived" && (
                    <button
                      type="button"
                      title="归档（销毁容器、保留工作区）"
                      onClick={() => archiveMut.mutate(s.id)}
                      className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#64748B] transition hover:bg-[#FEF7EC] hover:text-[#B45309]"
                    >
                      <Archive className="h-3 w-3" />
                      归档
                    </button>
                  )}
                  <button
                    type="button"
                    title="永久删除（销毁容器并删除工作区）"
                    onClick={() => {
                      setFlushMemoryBeforeDelete(true);
                      setDeleteTargetId(s.id);
                    }}
                    className="inline-flex items-center gap-1 rounded px-1.5 py-0.5 text-[11px] text-[#64748B] transition hover:bg-[#FFF1F2] hover:text-[#BE123C]"
                  >
                    <Trash2 className="h-3 w-3" />
                    删除
                  </button>
                </div>
              </div>
            );
          })
        )}
      </div>
    </>
  );

  const ctxData = contextQ.data;
  const isCompacting = Boolean(activeStream?.compactionStatus.active || ctxData?.context.compacting);
  const sessionBusy =
    activeStream?.sessionStatus === "running" || activeStream?.sessionStatus === "waiting_input";
  const compactDisabled =
    !activeSession ||
    activeStream?.sessionStatus === "archived" ||
    sessionBusy ||
    isCompacting ||
    compactMut.isPending;
  const compactTitle = sessionBusy
    ? "会话运行中，待空闲后再压缩"
    : activeStream?.sessionStatus === "archived"
      ? "已归档会话无法压缩"
      : isCompacting
        ? "上下文正在压缩中"
        : "手动压缩上下文历史，释放窗口空间";

  const estimatedTokens = ctxData?.context.estimated_tokens ?? 0;
  const blockingThreshold =
    ctxData?.context.blocking_threshold_tokens ?? ctxData?.model.context_window ?? null;
  const backgroundThreshold = ctxData?.context.background_threshold_tokens ?? null;
  const usageRatio =
    blockingThreshold && blockingThreshold > 0 ? estimatedTokens / blockingThreshold : 0;
  const isCriticalContext = blockingThreshold !== null && usageRatio >= 0.95;
  const isWarningContext =
    !isCriticalContext &&
    ((backgroundThreshold !== null && estimatedTokens >= backgroundThreshold) ||
      (blockingThreshold !== null && usageRatio >= 0.75));

  const effectiveTodos = activeStream?.hasTodoEvents
    ? activeStream.todos
    : (ctxData?.todos ?? activeStream?.todos ?? []);

  return (
    <div className="relative flex min-h-0 flex-1 overflow-hidden">
      {/* Desktop Left Sidebar: Sessions List */}
      <aside className="hidden w-64 shrink-0 flex-col border-r border-[#E2E7EE] bg-[#F5F7F9] md:flex">
        {renderSessionList()}
      </aside>

      {/* Mobile Drawer for Sessions */}
      {mobileSessionsOpen && (
        <div className="fixed inset-0 z-40 flex md:hidden">
          <div className="flex h-full w-72 max-w-[82vw] flex-col border-r border-[#DCE2EA] bg-[#F5F7F9] shadow-xl">
            {renderSessionList()}
          </div>
          <button
            type="button"
            aria-label="关闭会话列表"
            onClick={() => setMobileSessionsOpen(false)}
            className="flex-1 bg-[#141923]/25 backdrop-blur-[1px]"
          />
        </div>
      )}

      {/* Center: Pure Daylight Editorial Thread */}
      <main className="flex min-w-0 flex-1 flex-col bg-[#FFFFFF]">
        {activeSession && activeStream ? (
          <>
            <header className="flex min-h-12 shrink-0 flex-wrap items-center justify-between gap-2 border-b border-[#E2E7EE] bg-[#FFFFFF] px-4 py-2">
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => setMobileSessionsOpen(true)}
                  title="切换会话"
                  className="inline-flex items-center justify-center rounded-md border border-[#DCE2EA] bg-[#F8FAFC] p-1.5 text-[#475569] hover:bg-[#EDF1F7] md:hidden"
                >
                  <PanelLeft className="h-4 w-4" />
                </button>
                <span className="font-mono text-xs font-semibold text-[#141923]">
                  {activeSession.id}
                </span>
                <SessionStatusBadge status={activeStream.sessionStatus} />
                <SandboxStatusBadge status={activeStream.sandboxStatus} />
                <span className="hidden sm:inline-flex">
                  <ConnectionBadge status={activeStream.connectionStatus} />
                </span>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                {ctxData && (
                  <span
                    title={`模型: ${ctxData.model.provider}/${ctxData.model.model_id}\n估算上下文: ${estimatedTokens.toLocaleString()} tokens\n后台压缩阈值: ${backgroundThreshold !== null ? backgroundThreshold.toLocaleString() : "N/A"}\n阻塞压缩阈值: ${blockingThreshold !== null ? blockingThreshold.toLocaleString() : "N/A"}\n模型窗口: ${ctxData.model.context_window !== null ? ctxData.model.context_window.toLocaleString() : "未知"}`}
                    className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 font-mono text-[11px] font-medium tabular-nums transition ${
                      isCriticalContext
                        ? "border-[#FECDD3] bg-[#FFF1F2] text-[#BE123C]"
                        : isWarningContext
                          ? "border-[#FCD34D] bg-[#FFFBEB] text-[#B45309]"
                          : "border-[#DCE2EA] bg-[#F8FAFC] text-[#475569]"
                    }`}
                  >
                    <span
                      className={`h-1.5 w-1.5 rounded-full ${
                        isCriticalContext
                          ? "bg-[#BE123C]"
                          : isWarningContext
                            ? "bg-[#D97706]"
                            : "bg-[#1D4ED8]"
                      }`}
                    />
                    <span>
                      {formatTokenCount(estimatedTokens)}
                      {blockingThreshold !== null ? ` / ${formatTokenCount(blockingThreshold)}` : " tok"}
                    </span>
                  </span>
                )}

                <button
                  type="button"
                  disabled={sessionBusy || distillMut.isPending || activeStream.distilling}
                  title="立即从当前会话增量提取家庭长期记忆"
                  onClick={() => distillMut.mutate(activeSession.id)}
                  className="inline-flex items-center gap-1 rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#374151] transition hover:bg-[#F5F7F9] disabled:cursor-not-allowed disabled:opacity-50"
                >
                  {distillMut.isPending || activeStream.distilling ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-[#0F766E]" />
                  ) : (
                    <Brain className="h-3.5 w-3.5 text-[#0F766E]" />
                  )}
                  <span className="hidden sm:inline">提取记忆</span>
                </button>

                <div ref={compactPopoverRef} className="relative">
                  <button
                    type="button"
                    disabled={compactDisabled}
                    title={compactTitle}
                    onClick={() => {
                      compactMut.reset();
                      setCompactPopoverOpen((v) => !v);
                    }}
                    className={`inline-flex items-center gap-1 rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                      compactDisabled
                        ? "cursor-not-allowed border-[#E2E7EE] bg-[#F8FAFC] text-[#94A3B8]"
                        : compactPopoverOpen
                          ? "border-[#BFDBFE] bg-[#EEF3FC] text-[#1D4ED8]"
                          : "border-[#D4DCE6] bg-[#FFFFFF] text-[#374151] hover:bg-[#F5F7F9]"
                    }`}
                  >
                    {isCompacting || compactMut.isPending ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Layers className="h-3.5 w-3.5" />
                    )}
                    {isCompacting ? "压缩中" : "压缩"}
                  </button>

                  {compactNotice && (
                    <div className="absolute right-0 top-full z-30 mt-1.5 whitespace-nowrap rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-1 text-[11px] font-medium text-[#0F766E] shadow-sm">
                      {compactNotice}
                    </div>
                  )}

                  {compactPopoverOpen && !compactDisabled && (
                    <div className="absolute right-0 top-full z-40 mt-1.5 w-72 rounded-lg border border-[#D4DCE6] bg-[#FFFFFF] p-3 shadow-[0_8px_24px_rgba(15,23,42,0.12)]">
                      <div className="text-xs font-semibold text-[#141923]">压缩会话上下文</div>
                      <p className="mt-1 text-[11px] leading-relaxed text-[#5C6676]">
                        将较早的对话历史总结为检查点摘要，保留近期消息与当前任务清单。
                      </p>
                      <textarea
                        rows={2}
                        value={compactInstructions}
                        onChange={(e) => setCompactInstructions(e.target.value)}
                        placeholder="可选：输入摘要聚焦指令（如保留 API 契约或报错细节）"
                        className="mt-2 w-full resize-none rounded-md border border-[#CBD4E1] bg-[#FAFBFD] px-2.5 py-1.5 text-xs text-[#141923] placeholder:text-[#94A3B8] focus:border-[#1D4ED8] focus:bg-[#FFFFFF] focus:outline-none"
                      />
                      {compactMut.error && (
                        <div className="mt-1.5 text-[11px] text-[#BE123C]">
                          {compactMut.error instanceof Error
                            ? compactMut.error.message
                            : "触发压缩失败"}
                        </div>
                      )}
                      <div className="mt-2.5 flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setCompactPopoverOpen(false)}
                          className="rounded-md px-2.5 py-1 text-xs text-[#5C6676] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={compactMut.isPending}
                          onClick={() =>
                            compactMut.mutate({
                              id: activeSession.id,
                              instructions: compactInstructions,
                            })
                          }
                          className="inline-flex items-center gap-1 rounded-md bg-[#1D4ED8] px-3 py-1 text-xs font-medium text-white transition hover:bg-[#1E40AF] disabled:opacity-50"
                        >
                          {compactMut.isPending ? "提交中..." : "立即压缩"}
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                <select
                  value={selectedTier}
                  onChange={(e) => setSelectedTier(e.target.value as ModelTier | "")}
                  title="会话内即时切换思考深度档位"
                  className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-2.5 py-1 text-xs text-[#374151] transition hover:border-[#B6C3D4] focus:border-[#1D4ED8] focus:outline-none"
                >
                  <option value="">默认档位</option>
                  <option value="lite">lite 极速思考</option>
                  <option value="pro">pro 标准推理</option>
                  <option value="max">max 深度推理</option>
                </select>

                <button
                  type="button"
                  onClick={toggleWorkspacePanel}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs font-medium transition ${
                    showWorkspacePanel
                      ? "border-[#BFDBFE] bg-[#EEF3FC] text-[#1D4ED8]"
                      : "border-[#D4DCE6] bg-[#FFFFFF] text-[#374151] hover:bg-[#F5F7F9]"
                  }`}
                >
                  <FolderOpen className="h-3.5 w-3.5" />
                  工作区
                </button>
              </div>
            </header>

            <AssistantThread
              sessionId={activeSession.id}
              stream={activeStream}
              selectedTier={selectedTier}
              sendMode={sendMode}
              onSendModeChange={setSendMode}
              attachments={attachments}
              onAddAttachment={(att) => setAttachments((p) => [...p, att])}
              onRemoveAttachment={(id) => setAttachments((p) => p.filter((x) => x.id !== id))}
              onClearAttachments={() => setAttachments([])}
            />
          </>
        ) : (
          <div className="flex flex-1 flex-col">
            <div className="flex h-12 items-center border-b border-[#E2E7EE] px-4 md:hidden">
              <button
                type="button"
                onClick={() => setMobileSessionsOpen(true)}
                className="inline-flex items-center gap-1.5 rounded-md border border-[#DCE2EA] px-2.5 py-1 text-xs text-[#374151]"
              >
                <PanelLeft className="h-3.5 w-3.5" />
                会话列表
              </button>
            </div>
            <div className="mx-auto flex w-full max-w-xl flex-1 flex-col justify-center px-6 py-12">
              <h1 className="text-xl font-semibold tracking-tight text-[#141923]">
                开始一个新的 Agent 会话
              </h1>
              <p className="mt-2 max-w-md text-sm leading-relaxed text-[#5C6676]">
                创建会话不启动任何容器，纯对话与内置工具直接响应；仅在需要执行命令或读写代码文件时按需拉起隔离 Docker 沙箱。
              </p>
              <div className="mt-6">
                <button
                  type="button"
                  onClick={() => setCreateOpen(true)}
                  className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-4 py-2 text-sm font-medium text-white shadow-[0_1px_2px_rgba(29,78,216,0.22)] transition hover:bg-[#1E40AF]"
                >
                  <Plus className="h-4 w-4" />
                  新建会话
                </button>
              </div>
            </div>
          </div>
        )}
      </main>

      {/* Right: Host-side Workspace Explorer & Todos */}
      {activeSession && showWorkspacePanel && (
        <WorkspacePanel
          sessionId={activeSession.id}
          refreshSignal={workspaceTick}
          todos={effectiveTodos}
          sessionStatus={activeStream?.sessionStatus ?? activeSession.status}
          onClose={toggleWorkspacePanel}
        />
      )}

      <CreateSessionModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(s) => setActiveSessionId(s.id)}
      />

      {deleteTargetId && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#141923]/30 p-4 backdrop-blur-[2px]"
          onClick={(e) => {
            if (e.target === e.currentTarget && !deleteMut.isPending) setDeleteTargetId(null);
          }}
        >
          <div className="w-full max-w-md rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-5 shadow-[0_16px_48px_rgba(15,23,42,0.14)]">
            <h3 className="text-sm font-semibold text-[#141923]">删除会话</h3>
            <p className="mt-1.5 text-xs leading-relaxed text-[#5C6676]">
              确认永久删除会话 <span className="font-mono text-[#141923]">{deleteTargetId}</span>？容器与工作区文件将被清理且不可恢复。
            </p>
            <label className="mt-3.5 flex cursor-pointer items-start gap-2 rounded-lg border border-[#DCE5F2] bg-[#F8FAFC] p-3 text-xs text-[#141923]">
              <input
                type="checkbox"
                checked={flushMemoryBeforeDelete}
                onChange={(e) => setFlushMemoryBeforeDelete(e.target.checked)}
                className="mt-0.5 h-3.5 w-3.5 rounded border-[#CBD4E1] text-[#1D4ED8] focus:ring-[#1D4ED8]"
              />
              <span>
                <span className="font-medium">删除前先提取本会话尚未保存的长期记忆</span>
                <span className="mt-0.5 block text-[11px] text-[#64748B]">
                  由后台 Memory Scribe 异步收尾，高风险/结构化条目将进入「家庭记忆中心 → 待确认收件箱」
                </span>
              </span>
            </label>
            <div className="mt-4 flex justify-end gap-2">
              <button
                type="button"
                disabled={deleteMut.isPending}
                onClick={() => setDeleteTargetId(null)}
                className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#374151] transition hover:bg-[#F5F7F9]"
              >
                取消
              </button>
              <button
                type="button"
                disabled={deleteMut.isPending}
                onClick={() =>
                  deleteMut.mutate({
                    id: deleteTargetId,
                    flushMemory: flushMemoryBeforeDelete,
                  })
                }
                className="inline-flex items-center gap-1 rounded-md bg-[#BE123C] px-3.5 py-1.5 text-xs font-medium text-white transition hover:bg-[#9F1239] disabled:opacity-50"
              >
                {deleteMut.isPending ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Trash2 className="h-3.5 w-3.5" />
                )}
                确认删除
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
