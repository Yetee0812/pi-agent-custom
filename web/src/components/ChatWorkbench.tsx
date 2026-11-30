import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, FolderOpen, MessageSquare, Plus, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import { connectSessionSSE } from "../api/sse";
import type { ModelTier } from "../api/types";
import { useAppStore } from "../store/useAppStore";
import { AssistantThread, type PendingAttachment } from "./AssistantThread";
import { CreateSessionModal } from "./CreateSessionModal";
import { ConnectionBadge, SandboxStatusBadge, SessionStatusBadge } from "./StatusBadge";
import { WorkspacePanel } from "./WorkspacePanel";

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

  return (
    <div className="flex min-h-0 flex-1 overflow-hidden">
      {/* Left: Sessions List */}
      <aside className="flex w-64 shrink-0 flex-col border-r border-zinc-800 bg-zinc-950/70">
        <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2.5">
          <span className="text-xs font-semibold text-zinc-300">会话列表 ({sessions.length})</span>
          <button
            type="button"
            onClick={() => setCreateOpen(true)}
            className="inline-flex items-center gap-1 rounded-md bg-indigo-600 px-2 py-1 text-xs font-medium text-white hover:bg-indigo-500"
          >
            <Plus className="h-3.5 w-3.5" /> 新建
          </button>
        </div>

        <div className="flex-1 space-y-1 overflow-y-auto p-2">
          {sessions.length === 0 ? (
            <div className="px-2 py-8 text-center text-xs text-zinc-500">
              暂无会话，点击右上角「新建」快速开始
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
                  className={`group rounded-lg border p-2.5 transition ${
                    selected
                      ? "border-indigo-500/40 bg-indigo-500/10"
                      : "border-transparent hover:border-zinc-800 hover:bg-zinc-900/70"
                  }`}
                >
                  <button
                    type="button"
                    onClick={() => setActiveSessionId(s.id)}
                    className="w-full text-left"
                  >
                    <div className="flex items-center justify-between gap-1">
                      <span className="flex items-center gap-1.5 truncate font-mono text-xs font-medium text-zinc-200">
                        <MessageSquare className="h-3 w-3 shrink-0 text-indigo-400" />
                        {s.id.slice(0, 14)}
                      </span>
                      <span
                        className={`h-2 w-2 shrink-0 rounded-full ${
                          status === "running"
                            ? "animate-pulse bg-indigo-400"
                            : status === "waiting_input"
                              ? "animate-pulse bg-amber-400"
                              : status === "archived"
                                ? "bg-zinc-600"
                                : "bg-emerald-400"
                        }`}
                      />
                    </div>
                    <div className="mt-1 flex items-center justify-between text-[10px] text-zinc-500">
                      <span className="truncate font-mono">sb: {sb}</span>
                      <span>
                        {new Date(s.created_at).toLocaleTimeString([], {
                          hour: "2-digit",
                          minute: "2-digit",
                        })}
                      </span>
                    </div>
                  </button>

                  <div className="mt-1.5 hidden items-center justify-end gap-1 group-hover:flex">
                    {status !== "archived" && (
                      <button
                        type="button"
                        title="归档（销毁容器、保留工作区）"
                        onClick={() => archiveMut.mutate(s.id)}
                        className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-amber-300"
                      >
                        <Archive className="h-3 w-3" />
                      </button>
                    )}
                    <button
                      type="button"
                      title="永久删除（销毁容器并删工作区）"
                      onClick={() => deleteMut.mutate(s.id)}
                      className="rounded p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400"
                    >
                      <Trash2 className="h-3 w-3" />
                    </button>
                  </div>
                </div>
              );
            })
          )}
        </div>
      </aside>

      {/* Center: assistant-ui Thread */}
      <main className="flex min-w-0 flex-1 flex-col bg-zinc-950">
        {activeSession && activeStream ? (
          <>
            <header className="flex flex-wrap items-center justify-between gap-2 border-b border-zinc-800 bg-zinc-900/40 px-4 py-2.5">
              <div className="flex flex-wrap items-center gap-2">
                <span className="font-mono text-xs font-semibold text-zinc-200">
                  {activeSession.id}
                </span>
                <SessionStatusBadge status={activeStream.sessionStatus} />
                <SandboxStatusBadge status={activeStream.sandboxStatus} />
                <ConnectionBadge status={activeStream.connectionStatus} />
              </div>

              <div className="flex items-center gap-2">
                <select
                  value={selectedTier}
                  onChange={(e) => setSelectedTier(e.target.value as ModelTier | "")}
                  title="会话内即时切换思考深度档位"
                  className="rounded-md border border-zinc-700 bg-zinc-950 px-2 py-1 text-xs text-zinc-200 focus:border-indigo-500 focus:outline-none"
                >
                  <option value="">默认档位</option>
                  <option value="lite">lite（低思考/极速）</option>
                  <option value="pro">pro（中等思考）</option>
                  <option value="max">max（深度推理）</option>
                </select>

                <button
                  type="button"
                  onClick={toggleWorkspacePanel}
                  className={`inline-flex items-center gap-1.5 rounded-md border px-2.5 py-1 text-xs ${
                    showWorkspacePanel
                      ? "border-indigo-500/40 bg-indigo-500/15 text-indigo-300"
                      : "border-zinc-700 text-zinc-300 hover:bg-zinc-800"
                  }`}
                >
                  <FolderOpen className="h-3.5 w-3.5" /> 工作区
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
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <h2 className="text-base font-semibold text-zinc-200">开始一个新的 Agent 会话</h2>
            <p className="mt-1 max-w-md text-xs text-zinc-500">
              底座采用脑手分离设计：创建会话零容器冷启动，仅在执行代码或读写沙箱文件时按需拉起隔离 Docker 容器。
            </p>
            <button
              type="button"
              onClick={() => setCreateOpen(true)}
              className="mt-4 inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500"
            >
              <Plus className="h-4 w-4" /> 新建 Session
            </button>
          </div>
        )}
      </main>

      {/* Right: Host-side Workspace Explorer */}
      {activeSession && showWorkspacePanel && (
        <WorkspacePanel sessionId={activeSession.id} refreshSignal={workspaceTick} />
      )}

      <CreateSessionModal
        open={createOpen}
        onClose={() => setCreateOpen(false)}
        onCreated={(s) => setActiveSessionId(s.id)}
      />
    </div>
  );
}
