import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, FolderOpen, PanelLeft, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import { connectSessionSSE } from "../api/sse";
import type { ModelTier, SandboxStatus } from "../api/types";
import { useAppStore } from "../store/useAppStore";
import { AssistantThread, type PendingAttachment } from "./AssistantThread";
import { CreateSessionModal } from "./CreateSessionModal";
import { ConnectionBadge, SandboxStatusBadge, SessionStatusBadge } from "./StatusBadge";
import { WorkspacePanel } from "./WorkspacePanel";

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

  const sessionsQ = useQuery({
    queryKey: ["sessions"],
    queryFn: () => api.listSessions(),
    refetchInterval: 10_000,
  });

  const sessions = sessionsQ.data?.items ?? [];
  const activeSession = sessions.find((s) => s.id === activeSessionId) ?? null;
  const activeStream = activeSessionId ? streams[activeSessionId] : undefined;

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
        }
      },
      onStatusChange: (status) => setConnectionStatus(activeSessionId, status),
      onUnauthorized: () => setAuthModalOpen(true),
    });

    return () => disconnect();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [activeSessionId]);

  const archiveMut = useMutation({
    mutationFn: (id: string) => api.archiveSession(id),
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["sessions"] }),
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.deleteSession(id),
    onSuccess: (_data, id) => {
      clearSessionStream(id);
      if (activeSessionId === id) setActiveSessionId(null);
      void qc.invalidateQueries({ queryKey: ["sessions"] });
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
                    onClick={() => deleteMut.mutate(s.id)}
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

              <div className="flex items-center gap-2">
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

      {/* Right: Host-side Workspace Explorer */}
      {activeSession && showWorkspacePanel && (
        <WorkspacePanel
          sessionId={activeSession.id}
          refreshSignal={workspaceTick}
          onClose={toggleWorkspacePanel}
        />
      )}

      <CreateSessionModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(s) => setActiveSessionId(s.id)}
      />
    </div>
  );
}
