import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Paperclip, Plus, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { FileRecord, SessionRecord } from "../api/types";

interface CreateSessionModalProps {
  open: boolean;
  onClose: () => void;
  onCreated: (session: SessionRecord) => void;
}

const SELECT_CLS =
  "w-full rounded-md border border-[#CBD4E1] bg-[#FFFFFF] px-3 py-2 text-xs text-[#141923] transition focus:border-[#1D4ED8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/10";

export function CreateSessionModal({ open, onClose, onCreated }: CreateSessionModalProps) {
  const qc = useQueryClient();
  const [agentId, setAgentId] = useState("");
  const [envId, setEnvId] = useState("");
  const [mountedFiles, setMountedFiles] = useState<FileRecord[]>([]);
  const [uploading, setUploading] = useState(false);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") onClose();
    };
    if (open) {
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }
  }, [open, onClose]);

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
          builtin_tools: [
            "bash",
            "read",
            "write",
            "edit",
            "grep",
            "glob",
            "list_dir",
            "todo_write",
            "memory_recall",
            "memory_member_dossier",
            "memory_metrics_query",
            "memory_reminders_list",
            "memory_remember",
            "memory_propose",
            "memory_export_markdown",
          ],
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
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-[#141923]/30 p-4 backdrop-blur-[2px]"
      onClick={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div className="w-full max-w-lg overflow-hidden rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] shadow-[0_16px_48px_rgba(15,23,42,0.14)]">
        <div className="flex items-start justify-between border-b border-[#E2E7EE] px-6 py-4">
          <div>
            <h2 className="text-sm font-semibold text-[#141923]">新建会话</h2>
            <p className="mt-0.5 text-xs text-[#5C6676]">
              毫秒级初始化且不启动容器；仅在首次调用沙箱工具时按需拉起容器
            </p>
          </div>
          <button
            type="button"
            aria-label="关闭弹窗"
            onClick={onClose}
            className="rounded-md p-1 text-[#64748B] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="space-y-4 p-6">
          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#374151]">
              选择 Agent（决策内核）
            </label>
            <select
              value={agentId || agents[0]?.id || ""}
              onChange={(e) => setAgentId(e.target.value)}
              className={SELECT_CLS}
            >
              {agents.length === 0 ? (
                <option value="">（暂无 Agent，创建时自动初始化默认配置）</option>
              ) : (
                agents.map((a) => (
                  <option key={a.id} value={a.id}>
                    {a.name} (v{a.latest_version} /{" "}
                    {a.current?.model_ref ?? a.current?.model_tier ?? "pro"})
                  </option>
                ))
              )}
            </select>
          </div>

          <div>
            <label className="mb-1.5 block text-xs font-medium text-[#374151]">
              选择沙箱模板（执行环境）
            </label>
            <select
              value={envId || envs[0]?.id || ""}
              onChange={(e) => setEnvId(e.target.value)}
              className={SELECT_CLS}
            >
              {envs.length === 0 ? (
                <option value="">（暂无模板，创建时自动初始化默认 Alpine 断网环境）</option>
              ) : (
                envs.map((e) => (
                  <option key={e.id} value={e.id}>
                    {e.name} (v{e.latest_version} / {e.current?.base_image} / net:
                    {e.current?.networking.mode})
                  </option>
                ))
              )}
            </select>
          </div>

          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label className="text-xs font-medium text-[#374151]">
                预挂载输入文件（写入 /workspace/inputs/）
              </label>
              <label className="inline-flex cursor-pointer items-center gap-1 rounded-md border border-[#D4DCE6] bg-[#F8FAFC] px-2.5 py-1 text-[11px] font-medium text-[#374151] transition hover:bg-[#EDF1F7]">
                <Paperclip className="h-3 w-3" />
                {uploading ? "上传中..." : "上传文件"}
                <input
                  type="file"
                  className="hidden"
                  onChange={handleFileUpload}
                  disabled={uploading}
                />
              </label>
            </div>
            {mountedFiles.length > 0 && (
              <div className="space-y-1 rounded-md border border-[#E2E7EE] bg-[#FAFBFD] p-2">
                {mountedFiles.map((f) => (
                  <div
                    key={f.id}
                    className="flex items-center justify-between gap-2 text-xs text-[#374151]"
                  >
                    <span className="truncate font-mono text-[11px]">
                      /workspace/inputs/{f.filename} ({(f.size_bytes / 1024).toFixed(1)} KB)
                    </span>
                    <button
                      type="button"
                      aria-label={`移除 ${f.filename}`}
                      onClick={() => setMountedFiles((prev) => prev.filter((x) => x.id !== f.id))}
                      className="rounded p-0.5 text-[#8892A2] transition hover:text-[#BE123C]"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>

          {error && (
            <div className="rounded-md border border-[#FECDD3] bg-[#FFF1F2] px-3 py-2 text-xs text-[#BE123C]">
              {error}
            </div>
          )}

          <div className="flex justify-end gap-2 border-t border-[#EDF1F5] pt-4">
            <button
              type="button"
              onClick={onClose}
              className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-3.5 py-2 text-xs font-medium text-[#374151] transition hover:bg-[#F5F7F9]"
            >
              取消
            </button>
            <button
              type="button"
              disabled={createMut.isPending}
              onClick={() => createMut.mutate()}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-4 py-2 text-xs font-medium text-white transition hover:bg-[#1E40AF] disabled:opacity-50"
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
