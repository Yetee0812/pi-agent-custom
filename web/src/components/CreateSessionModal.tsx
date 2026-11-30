import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Paperclip, Plus, Trash2, X } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client";
import type { FileRecord, SessionRecord } from "../api/types";

interface CreateSessionModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (session: SessionRecord) => void;
}

export function CreateSessionModal({ open, onClose, onCreated }: CreateSessionModalProps) {
  const qc = useQueryClient();
  const [agentId, setAgentId] = useState("");
  const [envId, setEnvId] = useState("");
  const [mountedFiles, setMountedFiles] = useState<FileRecord[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const agentsQ = useQuery({
    queryKey: ["agents"],
    queryFn: () => api.listAgents(),
    enabled: open,
  });
  const envsQ = useQuery({
    queryKey: ["environments"],
    queryFn: () => api.listEnvironments(false),
    enabled: open,
  });

  const createMut = useMutation({
    mutationFn: async () => {
      let chosenAgent = agentId || agentsQ.data?.items[0]?.id;
      let chosenEnv = envId || envsQ.data?.items[0]?.id;

      // Auto-bootstrap default Environment & Agent if none exist yet
      if (!chosenEnv) {
        const env = await api.createEnvironment({
          name: "default-alpine",
          base_image: "golang:1.22-alpine",
          networking: { mode: "none" },
        });
        chosenEnv = env.id;
        await qc.invalidateQueries({ queryKey: ["environments"] });
      }
      if (!chosenAgent) {
        const agt = await api.createAgent({
          name: "default-agent",
          model_tier: "pro",
          system_prompt:
            "You are a concise, capable engineering assistant. Use structured file tools or bash when working in /workspace.",
          builtin_tools: ["bash", "read", "write", "edit", "grep", "glob", "list_dir", "todo_write"],
        });
        chosenAgent = agt.id;
        await qc.invalidateQueries({ queryKey: ["agents"] });
      }

      return api.createSession({
        agent_id: chosenAgent,
        environment_id: chosenEnv,
        resources: mountedFiles.map((f) => ({ file_id: f.id, target_name: f.filename })),
      });
    },
    onSuccess: async (session) => {
      await qc.invalidateQueries({ queryKey: ["sessions"] });
      setMountedFiles([]);
      onCreated(session);
      onClose();
    },
    onError: (err) => {
      setError(err instanceof Error ? err.message : "创建会话失败");
    },
  });

  if (!open) return null;

  const agents = agentsQ.data?.items ?? [];
  const envs = envsQ.data?.items ?? [];

  const handleFileUpload = async (e: React.ChangeEvent<HTMLInputElement>) => {
    const file = e.target.files?.[0];
    if (!file) return;
    setUploading(true);
    setError(null);
    try {
      const rec = await api.uploadFile(file);
      setMountedFiles((prev) => [...prev, rec]);
    } catch (err) {
      setError(err instanceof Error ? err.message : "上传文件失败");
    } finally {
      setUploading(false);
      e.target.value = "";
    }
  };

  return (
    <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
      <div className="w-full max-w-lg rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h2 className="text-sm font-semibold text-zinc-100">新建 Session</h2>
            <p className="text-xs text-zinc-400">
              毫秒级创建（0 容器冷启动）；仅首次调用沙箱工具时按需启动容器
            </p>
          </div>
          <button
            onClick={onClose}
            className="rounded-lg p-1 text-zinc-400 hover:bg-zinc-800 hover:text-zinc-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">选择 Agent（脑）</label>
            <select
              value={agentId || agents[0]?.id || ""}
              onChange={(e) => setAgentId(e.target.value)}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
            >
              {agents.length === 0 ? (
                <option value="">（暂无 Agent，创建时将自动生成默认 Agent）</option>
              ) : (
                agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} (v{a.latest_version} · {a.current?.model_ref ?? a.current?.model_tier ?? "pro"})
                  </option>
                ))
              )}
            </select>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-zinc-300">
              选择 Environment（手 / 沙箱模板）
            </label>
            <select
              value={envId || envs[0]?.id || ""}
              onChange={(e) => setEnvId(e.target.value)}
              className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-100 focus:border-indigo-500 focus:outline-none"
            >
              {envs.length === 0 ? (
                <option value="">（暂无 Environment，创建时将自动生成默认 Alpine 断网环境）</option>
              ) : (
                envs.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name} (v{e.latest_version} · {e.current?.base_image} · net:{e.current?.networking.mode})
                  </option>
                ))
              )}
            </select>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-medium text-zinc-300">
                预挂载输入文件（写入 /workspace/inputs/，不启容器）
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1 rounded border border-zinc-700 bg-zinc-800 px-2 py-1 text-[11px] text-zinc-200 hover:bg-zinc-700">
                <Paperclip className="h-3 w-3" />
                {uploading ? "上传中..." : "上传文件"}
                <input type="file" className="hidden" onChange={handleFileUpload} disabled={uploading} />
              </label>
            </div>
            {mountedFiles.length > 0 && (
              <div className="space-y-1 rounded-lg border border-zinc-800 bg-zinc-950 p-2">
                {mountedFiles.map((f) => (
                  <div key={f.id} className="flex items-center justify-between text-xs text-zinc-300">
                    <span className="truncate font-mono">
                      /workspace/inputs/{f.filename} ({(f.size_bytes / 1024).toFixed(1)} KB)
                    </span>
                    <button
                      type="button"
                      onClick={() => setMountedFiles((prev) => prev.filter((x) => x.id !== f.id))}
                      className="text-zinc-500 hover:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-xs text-rose-300">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 pt-2">
            <button
              type="button"
              onClick={onClose}
              className="rounded-lg border border-zinc-700 px-3.5 py-2 text-xs text-zinc-300 hover:bg-zinc-800"
            >
              取消
            </button>
            <button
              type="button"
              disabled={createMut.isPending}
              onClick={() => createMut.mutate()}
              className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-4 py-2 text-xs font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
            >
              <Plus className="h-3.5 w-3.5" />
              {createMut.isPending ? "创建中..." : "创建会话"}
            </button>
          </div>
        </div>
      </div>
    </div>
  );
}
