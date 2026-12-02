import { useQuery } from "@tanstack/react-query";
import {
  CheckCircle2,
  ChevronDown,
  ChevronLeft,
  ChevronRight,
  Circle,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  Folder,
  ListTodo,
  Loader2,
  RefreshCw,
  X,
  XCircle,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { SessionStatus, TodoItem, WorkspaceTreeEntry } from "../api/types";

interface WorkspacePanelProps {
  sessionId: string;
  refreshSignal: number;
  todos: TodoItem[];
  sessionStatus: SessionStatus;
  onClose?: () => void;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

function getExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

function TodosCard({
  todos,
  sessionStatus,
}: {
  todos: TodoItem[];
  sessionStatus: SessionStatus;
}) {
  const [collapsed, setCollapsed] = useState(false);

  const total = todos.length;
  const completed = todos.filter((t) => t.status === "completed").length;
  const inProgress = todos.filter((t) => t.status === "in_progress").length;
  const pending = todos.filter((t) => t.status === "pending").length;
  const unfinished = inProgress + pending;
  const pct = total > 0 ? Math.round((completed / total) * 100) : 0;

  return (
    <section className="shrink-0 border-b border-[#E2E7EE] bg-[#FFFFFF]">
      <button
        type="button"
        onClick={() => setCollapsed((v) => !v)}
        className="flex w-full items-center justify-between gap-2 px-3.5 py-2.5 text-left transition hover:bg-[#F8FAFC]"
      >
        <div className="flex min-w-0 items-center gap-2">
          {collapsed ? (
            <ChevronRight className="h-3.5 w-3.5 shrink-0 text-[#64748B]" />
          ) : (
            <ChevronDown className="h-3.5 w-3.5 shrink-0 text-[#64748B]" />
          )}
          <ListTodo className="h-3.5 w-3.5 shrink-0 text-[#1D4ED8]" />
          <span className="text-[12.5px] font-semibold text-[#141923]">任务进度</span>
        </div>
        {total > 0 ? (
          <div className="flex shrink-0 items-center gap-2">
            <span className="font-mono text-[11px] font-medium tabular-nums text-[#475569]">
              {completed}/{total}
            </span>
            <span className="rounded border border-[#D4DCE6] bg-[#F5F7F9] px-1.5 py-0.5 font-mono text-[10px] tabular-nums text-[#5C6676]">
              {pct}%
            </span>
          </div>
        ) : (
          <span className="text-[11px] text-[#8892A2]">暂无任务</span>
        )}
      </button>

      {!collapsed && total > 0 && (
        <div className="border-t border-[#EDF1F5] px-3.5 pb-3 pt-2.5">
          {/* Progress Bar */}
          <div className="mb-2.5 h-1.5 w-full overflow-hidden rounded-full bg-[#E5EAF0]">
            <div
              className="h-full rounded-full bg-[#0F766E] transition-all duration-300"
              style={{ width: `${pct}%` }}
            />
          </div>

          {/* Todo Items */}
          <div className="max-h-52 space-y-1.5 overflow-y-auto pr-0.5">
            {todos.map((item) => {
              const isDone = item.status === "completed";
              const isCancelled = item.status === "cancelled";
              const isActive = item.status === "in_progress";
              return (
                <div
                  key={item.id}
                  className={`rounded-md border px-2.5 py-1.5 text-xs ${
                    isActive
                      ? "border-[#BFDBFE] border-l-[3px] border-l-[#1D4ED8] bg-[#F7FAFF]"
                      : "border-[#EDF1F5] bg-[#FAFBFD]"
                  }`}
                >
                  <div className="flex items-start gap-2">
                    <span className="mt-0.5 shrink-0">
                      {isDone ? (
                        <CheckCircle2 className="h-3.5 w-3.5 text-[#0F766E]" />
                      ) : isActive ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin text-[#1D4ED8]" />
                      ) : isCancelled ? (
                        <XCircle className="h-3.5 w-3.5 text-[#94A3B8]" />
                      ) : (
                        <Circle className="h-3.5 w-3.5 text-[#94A3B8]" />
                      )}
                    </span>
                    <div className="min-w-0 flex-1">
                      <div
                        className={`leading-snug ${
                          isDone || isCancelled
                            ? "text-[#8892A2] line-through"
                            : isActive
                              ? "font-medium text-[#141923]"
                              : "text-[#374151]"
                        }`}
                      >
                        {item.content}
                      </div>
                      {item.notes && (
                        <div className="mt-0.5 text-[11px] leading-snug text-[#5C6676]">
                          {item.notes}
                        </div>
                      )}
                    </div>
                    <span className="shrink-0 font-mono text-[10px] text-[#94A3B8]">
                      {item.id}
                    </span>
                  </div>
                </div>
              );
            })}
          </div>

          {/* Gentle reminder when session turns idle with unfinished items */}
          {sessionStatus === "idle" && unfinished > 0 && (
            <div className="mt-2.5 rounded-md border border-[#F3D19C] bg-[#FFFBEB] px-2.5 py-1.5 text-[11px] leading-relaxed text-[#9A3412]">
              会话当前空闲，仍有 <strong className="font-semibold">{unfinished}</strong> 项任务未完成，可继续发送指令推进。
            </div>
          )}
        </div>
      )}
    </section>
  );
}

export function WorkspacePanel({
  sessionId,
  refreshSignal,
  todos,
  sessionStatus,
  onClose,
}: WorkspacePanelProps) {
  const [curPath, setCurPath] = useState("");
  const [includeHidden, setIncludeHidden] = useState(false);
  const [selectedFile, setSelectedFile] = useState<WorkspaceTreeEntry | null>(null);
  const [previewText, setPreviewText] = useState<string | null>(null);
  const [previewImgUrl, setPreviewImgUrl] = useState<string | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewErr, setPreviewErr] = useState<string | null>(null);

  useEffect(() => {
    setCurPath("");
    setSelectedFile(null);
    setPreviewText(null);
    setPreviewImgUrl(null);
  }, [sessionId]);

  const treeQ = useQuery({
    queryKey: ["workspace-tree", sessionId, curPath, includeHidden, refreshSignal],
    queryFn: () => api.getWorkspaceTree(sessionId, curPath, includeHidden),
  });

  useEffect(() => {
    return () => {
      if (previewImgUrl) URL.revokeObjectURL(previewImgUrl);
    };
  }, [previewImgUrl]);

  const openFile = async (entry: WorkspaceTreeEntry) => {
    setSelectedFile(entry);
    setPreviewLoading(true);
    setPreviewErr(null);
    setPreviewText(null);
    if (previewImgUrl) {
      URL.revokeObjectURL(previewImgUrl);
      setPreviewImgUrl(null);
    }

    try {
      const blob = await api.fetchWorkspaceContent(sessionId, entry.path);
      if (IMAGE_EXTS.has(getExt(entry.name))) {
        setPreviewImgUrl(URL.createObjectURL(blob));
      } else if (blob.size > 512 * 1024) {
        setPreviewText(`[文件过大 (${(blob.size / 1024).toFixed(1)} KB)，请点击右上角下载查看]`);
      } else {
        setPreviewText(await blob.text());
      }
    } catch (err) {
      setPreviewErr(err instanceof Error ? err.message : "读取文件失败");
    } finally {
      setPreviewLoading(false);
    }
  };

  const downloadFile = async (entry: WorkspaceTreeEntry) => {
    const blob = await api.fetchWorkspaceContent(sessionId, entry.path);
    const url = URL.createObjectURL(blob);
    const a = document.createElement("a");
    a.href = url;
    a.download = entry.name;
    a.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  };

  const goParent = () => {
    if (!curPath) return;
    const parts = curPath.split("/").filter(Boolean);
    parts.pop();
    setCurPath(parts.join("/"));
  };

  const entries = treeQ.data?.entries ?? [];
  const pathSegments = curPath.split("/").filter(Boolean);

  return (
    <aside className="fixed inset-y-0 right-0 z-30 flex h-full w-80 max-w-[88vw] shrink-0 flex-col border-l border-[#E2E7EE] bg-[#F5F7F9] shadow-xl lg:static lg:z-auto lg:w-96 lg:shadow-none">
      <div className="flex h-12 shrink-0 items-center justify-between border-b border-[#E2E7EE] px-3.5">
        <div className="min-w-0">
          <h3 className="text-[13px] font-semibold text-[#141923]">工作区文件</h3>
          <p className="truncate text-[11px] text-[#64748B]">宿主机直读，不启动容器</p>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title={includeHidden ? "隐藏 .harness 等隐藏文件" : "显示 .harness 等隐藏文件"}
            onClick={() => setIncludeHidden((v) => !v)}
            className={`rounded-md p-1.5 text-xs transition ${
              includeHidden
                ? "bg-[#EEF3FC] text-[#1D4ED8]"
                : "text-[#64748B] hover:bg-[#E7ECF2] hover:text-[#141923]"
            }`}
          >
            {includeHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="刷新目录"
            onClick={() => void treeQ.refetch()}
            className="rounded-md p-1.5 text-[#64748B] transition hover:bg-[#E7ECF2] hover:text-[#141923]"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${treeQ.isFetching ? "animate-spin" : ""}`} />
          </button>
          {onClose && (
            <button
              type="button"
              title="关闭工作区面板"
              onClick={onClose}
              className="rounded-md p-1.5 text-[#64748B] transition hover:bg-[#E7ECF2] hover:text-[#141923] lg:hidden"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      </div>

      {/* Real-time Todos Card */}
      <TodosCard todos={todos} sessionStatus={sessionStatus} />

      {/* Interactive Breadcrumb */}
      <div className="flex items-center gap-1 overflow-x-auto border-b border-[#E2E7EE] bg-[#EEF2F6] px-3 py-1.5 font-mono text-[11px] text-[#475569]">
        {curPath && (
          <button
            type="button"
            title="返回上一级"
            onClick={goParent}
            className="mr-0.5 rounded p-0.5 text-[#475569] transition hover:bg-[#DCE3EC] hover:text-[#141923]"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          onClick={() => setCurPath("")}
          className="shrink-0 rounded px-1 py-0.5 transition hover:bg-[#DCE3EC] hover:text-[#141923]"
        >
          /workspace
        </button>
        {pathSegments.map((seg, idx) => {
          const segPath = pathSegments.slice(0, idx + 1).join("/");
          return (
            <span key={segPath} className="inline-flex shrink-0 items-center gap-0.5">
              <ChevronRight className="h-3 w-3 text-[#94A3B8]" />
              <button
                type="button"
                onClick={() => setCurPath(segPath)}
                className="rounded px-1 py-0.5 transition hover:bg-[#DCE3EC] hover:text-[#141923]"
              >
                {seg}
              </button>
            </span>
          );
        })}
      </div>

      {/* File List */}
      <div className="max-h-60 overflow-y-auto border-b border-[#E2E7EE] bg-[#F5F7F9] p-1.5">
        {entries.length === 0 ? (
          <div className="px-3 py-6 text-left text-xs text-[#64748B]">当前目录为空</div>
        ) : (
          entries.map((entry) => {
            const isSelected = selectedFile?.path === entry.path;
            return (
              <div
                key={entry.path}
                className={`group flex items-center justify-between rounded-md px-2 py-1.5 text-xs transition ${
                  isSelected
                    ? "bg-[#FFFFFF] font-medium text-[#1D4ED8] shadow-[0_1px_2px_rgba(15,23,42,0.05)]"
                    : "text-[#374151] hover:bg-[#FFFFFF]/80"
                }`}
              >
                <button
                  type="button"
                  onClick={() => {
                    if (entry.kind === "directory") {
                      setCurPath(entry.path);
                    } else {
                      void openFile(entry);
                    }
                  }}
                  className="flex min-w-0 flex-1 items-center gap-2 text-left"
                >
                  {entry.kind === "directory" ? (
                    <Folder className="h-3.5 w-3.5 shrink-0 text-[#B45309]" />
                  ) : (
                    <FileCode2
                      className={`h-3.5 w-3.5 shrink-0 ${
                        isSelected ? "text-[#1D4ED8]" : "text-[#64748B]"
                      }`}
                    />
                  )}
                  <span className="truncate font-mono text-[12px]">{entry.name}</span>
                </button>
                <div className="ml-2 flex shrink-0 items-center gap-1.5">
                  {entry.kind === "file" && (
                    <>
                      <span className="font-mono text-[10px] tabular-nums text-[#8892A2]">
                        {entry.size_bytes < 1024
                          ? `${entry.size_bytes}B`
                          : `${(entry.size_bytes / 1024).toFixed(1)}K`}
                      </span>
                      <button
                        type="button"
                        title="下载文件"
                        onClick={() => void downloadFile(entry)}
                        className="rounded p-1 text-[#64748B] opacity-0 transition hover:bg-[#E7ECF2] hover:text-[#141923] group-hover:opacity-100"
                      >
                        <Download className="h-3 w-3" />
                      </button>
                    </>
                  )}
                </div>
              </div>
            );
          })
        )}
      </div>

      {/* Inline File Preview */}
      <div className="flex min-h-0 flex-1 flex-col bg-[#FFFFFF]">
        {selectedFile ? (
          <>
            <div className="flex items-center justify-between border-b border-[#E2E7EE] bg-[#F8FAFC] px-3 py-1.5">
              <span className="truncate font-mono text-[11px] font-medium text-[#374151]">
                {selectedFile.path}
              </span>
              <button
                type="button"
                onClick={() => void downloadFile(selectedFile)}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-[#D4DCE6] bg-[#FFFFFF] px-2 py-0.5 text-[11px] font-medium text-[#374151] transition hover:bg-[#F1F5F9]"
              >
                <Download className="h-3 w-3" />
                下载
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-3.5">
              {previewLoading && <div className="text-xs text-[#64748B]">加载预览中...</div>}
              {previewErr && <div className="text-xs text-[#BE123C]">{previewErr}</div>}
              {previewImgUrl && (
                <img
                  src={previewImgUrl}
                  alt={selectedFile.name}
                  className="max-w-full rounded-md border border-[#E2E7EE] bg-[#F8FAFC]"
                />
              )}
              {previewText !== null && (
                <pre className="font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-[#1E293B]">
                  {previewText}
                </pre>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-1 flex-col justify-center p-6 text-left">
            <div className="text-xs font-medium text-[#374151]">文件预览</div>
            <p className="mt-1 text-xs leading-relaxed text-[#8892A2]">
              选择上方工作区中的任意代码、文本或图片文件，可在此直接查阅或下载。
            </p>
          </div>
        )}
      </div>
    </aside>
  );
}
