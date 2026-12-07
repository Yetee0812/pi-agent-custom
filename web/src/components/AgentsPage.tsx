import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Bot, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { AgentRecord, ModelTier } from "../api/types";

const MEMORY_BUILTIN_TOOLS = [
  "memory_recall",
  "memory_member_dossier",
  "memory_metrics_query",
  "memory_reminders_list",
  "memory_remember",
  "memory_propose",
  "memory_export_markdown",
];

const DEFAULT_BUILTIN_TOOLS = [
  "bash",
  "read",
  "write",
  "edit",
  "grep",
  "glob",
  "list_dir",
  "todo_write",
  ...MEMORY_BUILTIN_TOOLS,
];

const ALL_BUILTIN_TOOLS = [
  "bash",
  "read",
  "write",
  "edit",
  "grep",
  "glob",
  "list_dir",
  "todo_write",
  "web_search",
  "web_fetch",
  ...MEMORY_BUILTIN_TOOLS,
];

const INPUT_CLS =
  "w-full rounded-md border border-[#CBD4E1] bg-[#FFFFFF] px-3 py-2 text-xs text-[#141923] placeholder:text-[#94A3B8] transition focus:border-[#1D4ED8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/10 disabled:bg-[#F5F7F9] disabled:text-[#64748B]";

export function AgentsPage() {
  const qc = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AgentRecord | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);

  const [name, setName] = useState("");
  const [modelTier, setModelTier] = useState<ModelTier>("pro");
  const [modelRef, setModelRef] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [selectedTools, setSelectedTools] = useState<string[]>([...DEFAULT_BUILTIN_TOOLS]);
  const [webSearchProvider, setWebSearchProvider] = useState("");
  const [confirmToolsText, setConfirmToolsText] = useState("");
  const [customToolsJson, setCustomToolsJson] = useState("[]");
  const [mcpServersJson, setMcpServersJson] = useState("[]");
  const [maxTurns, setMaxTurns] = useState("");
  const [formErr, setFormErr] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") setModalOpen(false);
    };
    if (modalOpen) {
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }
  }, [modalOpen]);

  const agentsQ = useQuery({
    queryKey: ["agents", showArchived],
    queryFn: () => api.listAgents(showArchived),
  });
  const providersQ = useQuery({
    queryKey: ["tool-providers"],
    queryFn: () => api.getToolProviders(),
  });

  const openCreate = () => {
    setEditing(null);
    setName("");
    setModelTier("pro");
    setModelRef("");
    setSystemPrompt("You are a concise, reliable engineering assistant.");
    setSelectedTools([...DEFAULT_BUILTIN_TOOLS]);
    setWebSearchProvider(providersQ.data?.web_search.default_provider ?? "");
    setConfirmToolsText("");
    setCustomToolsJson("[]");
    setMcpServersJson("[]");
    setMaxTurns("");
    setFormErr(null);
    setModalOpen(true);
  };

  const openNewVersion = (agt: AgentRecord) => {
    const cur = agt.current;
    setEditing(agt);
    setName(agt.name);
    setModelTier(cur?.model_tier ?? "pro");
    setModelRef(cur?.model_ref ?? "");
    setSystemPrompt(cur?.system_prompt ?? "");
    const names = (cur?.builtin_tools ?? []).map((t) => (typeof t === "string" ? t : t.name));
    setSelectedTools(names);
    const wsMount = (cur?.builtin_tools ?? []).find(
      (t) => typeof t === "object" && t.name === "web_search",
    );
    setWebSearchProvider(
      typeof wsMount === "object" && wsMount.provider
        ? wsMount.provider
        : (providersQ.data?.web_search.default_provider ?? ""),
    );
    setConfirmToolsText((cur?.permission_policy.require_confirmation_tools ?? []).join(", "));
    setCustomToolsJson(JSON.stringify(cur?.custom_tools ?? [], null, 2));
    setMcpServersJson(JSON.stringify(cur?.mcp_servers ?? [], null, 2));
    setMaxTurns(cur?.max_turns ? String(cur.max_turns) : "");
    setFormErr(null);
    setModalOpen(true);
  };

  const toggleTool = (tool: string) => {
    setSelectedTools((prev) =>
      prev.includes(tool) ? prev.filter((x) => x !== tool) : [...prev, tool],
    );
  };

  const saveMut = useMutation({
    mutationFn: async () => {
      let parsedCustom: unknown[];
      let parsedMcp: unknown[];
      try {
        parsedCustom = JSON.parse(customToolsJson || "[]") as unknown[];
        parsedMcp = JSON.parse(mcpServersJson || "[]") as unknown[];
      } catch {
        throw new Error("Custom Tools 或 MCP Servers 不是合法 JSON");
      }

      const builtinMounts = selectedTools.map((t) => {
        if (t === "web_search" && webSearchProvider) {
          return { name: "web_search", provider: webSearchProvider };
        }
        return t;
      });

      const confirmList = confirmToolsText
        .split(",")
        .map((s) => s.trim())
        .filter(Boolean);

      const payload = {
        model_tier: modelTier,
        model_ref: modelRef.trim() || null,
        system_prompt: systemPrompt,
        builtin_tools: builtinMounts,
        custom_tools: parsedCustom,
        mcp_servers: parsedMcp,
        permission_policy: confirmList.length
          ? { require_confirmation_tools: confirmList }
          : {},
        max_turns: maxTurns ? Number(maxTurns) : null,
      };

      if (editing) return api.createAgentVersion(editing.id, payload);
      return api.createAgent({ name: name.trim(), ...payload });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["agents"] });
      setModalOpen(false);
    },
    onError: (err) => setFormErr(err instanceof Error ? err.message : "保存失败"),
  });

  const archiveMut = useMutation({
    mutationFn: (id: string) => api.archiveAgent(id),
    onSuccess: () => {
      setActionErr(null);
      void qc.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (err) => setActionErr(err instanceof Error ? err.message : "归档失败"),
  });

  const unarchiveMut = useMutation({
    mutationFn: (id: string) => api.unarchiveAgent(id),
    onSuccess: () => {
      setActionErr(null);
      void qc.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (err) => setActionErr(err instanceof Error ? err.message : "恢复失败"),
  });

  const deleteMut = useMutation({
    mutationFn: (id: string) => api.deleteAgent(id),
    onSuccess: () => {
      setActionErr(null);
      void qc.invalidateQueries({ queryKey: ["agents"] });
    },
    onError: (err) => setActionErr(err instanceof Error ? err.message : "删除失败"),
  });

  const agents = agentsQ.data?.items ?? [];
  const searchProviders = providersQ.data?.web_search.providers ?? [];

  return (
    <div className="flex-1 overflow-y-auto bg-[#F5F7F9]">
      <div className="mx-auto w-full max-w-6xl px-6 py-7">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4 border-b border-[#DCE2EA] pb-5">
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-[#141923]">Agent 认知配置</h1>
            <p className="mt-1 text-xs leading-relaxed text-[#5C6676]">
              管理版本化的决策内核：模型分档、System Prompt、内置与联网工具挂载、高危审批门禁、自定义回调工具及 MCP 服务。
            </p>
          </div>
          <div className="flex items-center gap-2">
            <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-2.5 py-1.5 text-xs text-[#475569] select-none hover:bg-[#F8FAFC]">
              <input
                type="checkbox"
                checked={showArchived}
                onChange={(e) => setShowArchived(e.target.checked)}
                className="h-3.5 w-3.5 rounded border-[#CBD4E1] text-[#1D4ED8]"
              />
              显示已归档
            </label>
            <button
              type="button"
              title="刷新列表"
              onClick={() => void agentsQ.refetch()}
              className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] p-2 text-[#5C6676] transition hover:bg-[#F8FAFC] hover:text-[#141923]"
            >
              <RefreshCw className={`h-4 w-4 ${agentsQ.isFetching ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={openCreate}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-2 text-xs font-medium text-white shadow-[0_1px_2px_rgba(29,78,216,0.2)] transition hover:bg-[#1E40AF]"
            >
              <Plus className="h-4 w-4" />
              新建 Agent
            </button>
          </div>
        </div>

        {actionErr && (
          <div className="mb-4 flex items-center justify-between gap-2 rounded-lg border border-[#FECDD3] bg-[#FFF1F2] px-3.5 py-2.5 text-xs text-[#BE123C]">
            <span>{actionErr}</span>
            <button
              type="button"
              onClick={() => setActionErr(null)}
              className="rounded p-0.5 hover:bg-[#FFE4E6]"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </div>
        )}

        {agents.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[#CBD4E1] bg-[#FFFFFF] p-10 text-left">
            <div className="text-sm font-medium text-[#141923]">暂无 Agent 配置</div>
            <p className="mt-1 text-xs text-[#5C6676]">
              新建一个 Agent 来组合模型档位、系统提示词与可执行工具集。
            </p>
            <button
              type="button"
              onClick={openCreate}
              className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#1E40AF]"
            >
              <Plus className="h-3.5 w-3.5" />
              新建第一个 Agent
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {agents.map((agt) => {
              const cur = agt.current;
              const toolNames = (cur?.builtin_tools ?? []).map((t) =>
                typeof t === "string" ? t : t.name,
              );
              return (
                <div
                  key={agt.id}
                  className="flex flex-col justify-between rounded-lg border border-[#DCE2EA] bg-[#FFFFFF] p-4 transition hover:border-[#C4CFDE]"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[#E2E7EE] bg-[#F5F7F9] text-[#1D4ED8]">
                          <Bot className="h-4 w-4" />
                        </div>
                        <div>
                          <div className="flex items-baseline gap-2">
                            <span className="text-sm font-semibold text-[#141923]">{agt.name}</span>
                            <span className="rounded bg-[#EEF2F6] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#475569]">
                              v{agt.latest_version}
                            </span>
                            {agt.archived && (
                              <span className="rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-medium text-[#92400E]">
                                已归档
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-[#8892A2]">{agt.id}</div>
                        </div>
                      </div>
                      <span className="rounded-md border border-[#BFDBFE] bg-[#EEF3FC] px-2 py-0.5 font-mono text-[11px] font-medium text-[#1D4ED8]">
                        {cur?.model_ref ?? `tier:${cur?.model_tier ?? "pro"}`}
                      </span>
                    </div>

                    {cur?.system_prompt && (
                      <p className="mt-3 line-clamp-2 rounded-md border border-[#EDF1F5] bg-[#FAFBFD] px-3 py-2 text-xs leading-relaxed text-[#475569]">
                        {cur.system_prompt}
                      </p>
                    )}

                    <div className="mt-3 flex flex-wrap gap-1.5">
                      {toolNames.map((t) => (
                        <span
                          key={t}
                          className="rounded border border-[#E2E7EE] bg-[#F5F7F9] px-1.5 py-0.5 font-mono text-[11px] text-[#374151]"
                        >
                          {t}
                        </span>
                      ))}
                      {(cur?.custom_tools.length ?? 0) > 0 && (
                        <span className="rounded border border-[#BFDBFE] bg-[#EEF3FC] px-1.5 py-0.5 font-mono text-[11px] text-[#1D4ED8]">
                          +{cur?.custom_tools.length} custom
                        </span>
                      )}
                      {(cur?.mcp_servers.length ?? 0) > 0 && (
                        <span className="rounded border border-[#BAE6FD] bg-[#F0F9FF] px-1.5 py-0.5 font-mono text-[11px] text-[#0369A1]">
                          +{cur?.mcp_servers.length} MCP
                        </span>
                      )}
                      {(cur?.permission_policy.require_confirmation_tools?.length ?? 0) > 0 && (
                        <span className="rounded border border-[#FDE68A] bg-[#FFFBEB] px-1.5 py-0.5 font-mono text-[11px] text-[#B45309]">
                          审批: {cur?.permission_policy.require_confirmation_tools?.join(", ")}
                        </span>
                      )}
                    </div>
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[#EDF1F5] pt-3">
                    {!agt.archived ? (
                      <button
                        type="button"
                        onClick={() => openNewVersion(agt)}
                        className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-3 py-1 text-xs font-medium text-[#374151] transition hover:bg-[#F5F7F9]"
                      >
                        发布新版本
                      </button>
                    ) : (
                      <button
                        type="button"
                        disabled={unarchiveMut.isPending}
                        onClick={() => unarchiveMut.mutate(agt.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-1 text-xs font-medium text-[#065F46] transition hover:bg-[#D1FAE5]"
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        恢复启用
                      </button>
                    )}

                    <div className="ml-auto flex items-center gap-1">
                      {!agt.archived && (
                        <button
                          type="button"
                          disabled={archiveMut.isPending}
                          onClick={() => archiveMut.mutate(agt.id)}
                          className="rounded-md p-1.5 text-[#8892A2] transition hover:bg-[#FEF3C7] hover:text-[#92400E]"
                          title="归档 Agent（隐藏并停用新建，不影响历史会话，可恢复）"
                        >
                          <Archive className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={deleteMut.isPending}
                        onClick={() => {
                          if (window.confirm(`确定彻底删除 Agent「${agt.name}」及其所有版本吗？此操作不可恢复。`)) {
                            deleteMut.mutate(agt.id);
                          }
                        }}
                        className="rounded-md p-1.5 text-[#8892A2] transition hover:bg-[#FFF1F2] hover:text-[#BE123C]"
                        title="彻底删除 Agent"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                </div>
              );
            })}
          </div>
        )}
      </div>

      {/* Create / Version Modal */}
      {modalOpen && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#141923]/30 p-4 backdrop-blur-[2px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setModalOpen(false);
          }}
        >
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] shadow-[0_16px_48px_rgba(15,23,42,0.14)]">
            <div className="flex items-center justify-between border-b border-[#E2E7EE] px-6 py-4">
              <h2 className="text-sm font-semibold text-[#141923]">
                {editing ? `发布新版本：${editing.name}` : "新建 Agent"}
              </h2>
              <button
                type="button"
                aria-label="关闭弹窗"
                onClick={() => setModalOpen(false)}
                className="rounded-md p-1 text-[#64748B] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                saveMut.mutate();
              }}
              className="space-y-4 p-6 text-xs"
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">Agent 名称</label>
                  <input
                    type="text"
                    value={name}
                    disabled={Boolean(editing)}
                    required
                    onChange={(e) => setName(e.target.value)}
                    placeholder="coding-assistant"
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    思考档位（model_tier）
                  </label>
                  <select
                    value={modelTier}
                    onChange={(e) => setModelTier(e.target.value as ModelTier)}
                    className={INPUT_CLS}
                  >
                    <option value="lite">lite 极速思考</option>
                    <option value="pro">pro 标准推理</option>
                    <option value="max">max 深度推理</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    指定模型（可选 provider/id）
                  </label>
                  <input
                    type="text"
                    value={modelRef}
                    onChange={(e) => setModelRef(e.target.value)}
                    placeholder="留空走默认模型"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
              </div>

              <div>
                <label className="mb-1.5 block font-medium text-[#374151]">System Prompt</label>
                <textarea
                  rows={3}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  className={INPUT_CLS}
                />
              </div>

              <div>
                <label className="mb-1.5 block font-medium text-[#374151]">
                  挂载内置工具（builtin_tools）
                </label>
                <div className="flex flex-wrap gap-2">
                  {ALL_BUILTIN_TOOLS.map((t) => {
                    const checked = selectedTools.includes(t);
                    return (
                      <button
                        key={t}
                        type="button"
                        onClick={() => toggleTool(t)}
                        className={`rounded-md border px-2.5 py-1 font-mono text-[11px] font-medium transition ${
                          checked
                            ? "border-[#1D4ED8] bg-[#EEF3FC] text-[#1D4ED8]"
                            : "border-[#D4DCE6] bg-[#FFFFFF] text-[#5C6676] hover:bg-[#F5F7F9] hover:text-[#141923]"
                        }`}
                      >
                        {t}
                      </button>
                    );
                  })}
                </div>
                {selectedTools.includes("web_search") && (
                  <div className="mt-2.5 flex flex-wrap items-center gap-2 rounded-md border border-[#E2E7EE] bg-[#F8FAFC] px-3 py-2">
                    <span className="text-[#475569]">web_search 搜索引擎：</span>
                    {searchProviders.length === 0 ? (
                      <span className="text-[#B45309]">
                        底座 config.json 尚未配置搜索 Provider（保存将返回 400）
                      </span>
                    ) : (
                      <select
                        value={webSearchProvider}
                        onChange={(e) => setWebSearchProvider(e.target.value)}
                        className="rounded-md border border-[#CBD4E1] bg-[#FFFFFF] px-2 py-1 text-xs text-[#141923]"
                      >
                        {searchProviders.map((p) => (
                          <option key={p.name} value={p.name}>
                            {p.name} ({p.type})
                          </option>
                        ))}
                      </select>
                    )}
                  </div>
                )}
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    需人工审批的工具（逗号分隔，如 bash, write）
                  </label>
                  <input
                    type="text"
                    value={confirmToolsText}
                    onChange={(e) => setConfirmToolsText(e.target.value)}
                    placeholder="bash"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    单轮最大工具轮次（max_turns）
                  </label>
                  <input
                    type="number"
                    min={1}
                    value={maxTurns}
                    onChange={(e) => setMaxTurns(e.target.value)}
                    placeholder="不限"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    Custom Tools（回调工具 JSON 数组）
                  </label>
                  <textarea
                    rows={4}
                    value={customToolsJson}
                    onChange={(e) => setCustomToolsJson(e.target.value)}
                    className={`${INPUT_CLS} font-mono text-[11px]`}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    MCP Servers（remote/stdio JSON 数组）
                  </label>
                  <textarea
                    rows={4}
                    value={mcpServersJson}
                    onChange={(e) => setMcpServersJson(e.target.value)}
                    className={`${INPUT_CLS} font-mono text-[11px]`}
                  />
                </div>
              </div>

              {formErr && (
                <div className="rounded-md border border-[#FECDD3] bg-[#FFF1F2] p-2.5 text-[#BE123C]">
                  {formErr}
                </div>
              )}

              <div className="flex justify-end gap-2 border-t border-[#EDF1F5] pt-4">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-3.5 py-2 font-medium text-[#374151] transition hover:bg-[#F5F7F9]"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saveMut.isPending}
                  className="rounded-md bg-[#1D4ED8] px-4 py-2 font-medium text-white transition hover:bg-[#1E40AF] disabled:opacity-50"
                >
                  {saveMut.isPending ? "保存中..." : "保存配置"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
