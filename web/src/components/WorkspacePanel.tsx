import { useQuery } from "@tanstack/react-query";
import {
  ChevronLeft,
  Download,
  Eye,
  EyeOff,
  FileCode2,
  Folder,
  RefreshCw,
} from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { WorkspaceTreeEntry } from "../api/types";

interface WorkspacePanelProps {
  sessionId: string;
  refreshSignal: number;
}

const IMAGE_EXTS = new Set([".png", ".jpg", ".jpeg", ".gif", ".webp", ".svg"]);

function getExt(name: string): string {
  const idx = name.lastIndexOf(".");
  return idx >= 0 ? name.slice(idx).toLowerCase() : "";
}

export function WorkspacePanel({ sessionId, refreshSignal }: WorkspacePanelProps) {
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

  return (
    <aside className="flex h-full w-80 shrink-0 flex-col border-l border-zinc-800 bg-zinc-950/90 lg:w-96">
      <div className="flex items-center justify-between border-b border-zinc-800 px-3 py-2.5">
        <div>
          <h3 className="text-xs font-semibold text-zinc-200">工作区文件 (/workspace)</h3>
          <p className="text-[10px] text-zinc-500">宿主机直读 · 不启动沙箱容器</p>
        </div>
        <div className="flex items-center gap-1">
          <button
            type="button"
            title={includeHidden ? "隐藏 .harness 等隐藏文件" : "显示 .harness 等隐藏文件"}
            onClick={() => setIncludeHidden((v) => !v)}
            className={`rounded p-1.5 text-xs ${
              includeHidden ? "bg-indigo-500/20 text-indigo-300" : "text-zinc-400 hover:bg-zinc-800"
            }`}
          >
            {includeHidden ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
          </button>
          <button
            type="button"
            title="刷新目录"
            onClick={() => void treeQ.refetch()}
            className="rounded p-1.5 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <RefreshCw className={`h-3.5 w-3.5 ${treeQ.isFetching ? "animate-spin" : ""}`} />
          </button>
        </div>
      </div>

      {/* Breadcrumb */}
      <div className="flex items-center gap-1 border-b border-zinc-800/70 bg-zinc-900/40 px-3 py-1.5 text-[11px] text-zinc-400">
        {curPath && (
          <button
            type="button"
            onClick={goParent}
            className="mr-1 rounded p-0.5 text-zinc-300 hover:bg-zinc-800"
          >
            <ChevronLeft className="h-3.5 w-3.5" />
          </button>
        )}
        <span className="truncate font-mono">/{curPath}</span>
      </div>

      {/* File list */}
      <div className="max-h-60 overflow-y-auto border-b border-zinc-800 p-1.5">
        {entries.length === 0 ? (
          <div className="py-6 text-center text-xs text-zinc-500">当前目录为空</div>
        ) : (
          entries.map((entry) => (
            <div
              key={entry.path}
              className={`group flex items-center justify-between rounded-md px-2 py-1.5 text-xs ${
                selectedFile?.path === entry.path
                  ? "bg-indigo-500/15 text-indigo-200"
                  : "text-zinc-300 hover:bg-zinc-900"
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
                  <Folder className="h-3.5 w-3.5 shrink-0 text-amber-400/90" />
                ) : (
                  <FileCode2 className="h-3.5 w-3.5 shrink-0 text-zinc-400" />
                )}
                <span className="truncate font-mono">{entry.name}</span>
              </button>
              <div className="ml-2 flex shrink-0 items-center gap-1.5">
                {entry.kind === "file" && (
                  <>
                    <span className="font-mono text-[10px] text-zinc-500">
                      {entry.size_bytes < 1024
                        ? `${entry.size_bytes}B`
                        : `${(entry.size_bytes / 1024).toFixed(1)}K`}
                    </span>
                    <button
                      type="button"
                      title="下载文件"
                      onClick={() => void downloadFile(entry)}
                      className="rounded p-1 text-zinc-500 opacity-0 hover:bg-zinc-800 hover:text-zinc-200 group-hover:opacity-100"
                    >
                      <Download className="h-3 w-3" />
                    </button>
                  </>
                )}
              </div>
            </div>
          ))
        )}
      </div>

      {/* Inline File Preview */}
      <div className="flex min-h-0 flex-1 flex-col">
        {selectedFile ? (
          <>
            <div className="flex items-center justify-between border-b border-zinc-800/80 bg-zinc-900/50 px-3 py-1.5">
              <span className="truncate font-mono text-[11px] text-zinc-300">{selectedFile.path}</span>
              <button
                type="button"
                onClick={() => void downloadFile(selectedFile)}
                className="inline-flex items-center gap-1 rounded border border-zinc-700 px-2 py-0.5 text-[10px] text-zinc-300 hover:bg-zinc-800"
              >
                <Download className="h-3 w-3" /> 下载
              </button>
            </div>
            <div className="min-h-0 flex-1 overflow-auto p-3">
              {previewLoading && <div className="text-xs text-zinc-500">加载预览中...</div>}
              {previewErr && <div className="text-xs text-rose-400">{previewErr}</div>}
              {previewImgUrl && (
                <img
                  src={previewImgUrl}
                  alt={selectedFile.name}
                  className="max-w-full rounded border border-zinc-800"
                />
              )}
              {previewText !== null && (
                <pre className="font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-300">
                  {previewText}
                </pre>
              )}
            </div>
          </>
        ) : (
          <div className="flex flex-1 items-center justify-center p-4 text-center text-xs text-zinc-600">
            点击上方文件即可实时预览内容或下载
          </div>
        )}
      </div>
    </aside>
  );
}
