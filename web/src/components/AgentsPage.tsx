import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Bot, Plus, RefreshCw, X } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client";
import type { AgentRecord, ModelTier } from "../api/types";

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
];

export function AgentsPage() {
  const qc = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editing, setEditing] = useState<AgentRecord | null>(null);

  const [name, setName] = useState("");
  const [modelTier, setModelTier] = useState<ModelTier>("pro");
  const [modelRef, setModelRef] = useState("");
  const [systemPrompt, setSystemPrompt] = useState("");
  const [selectedTools, setSelectedTools] = useState<string[]>([
    "bash",
    "read",
    "write",
    "edit",
    "grep",
    "glob",
    "list_dir",
    "todo_write",
  ]);
  const [webSearchProvider, setWebSearchProvider] = useState("");
  const [confirmToolsText, setConfirmToolsText] = useState("");
  const [customToolsJson, setCustomToolsJson] = useState("[]");
  const [mcpServersJson, setMcpServersJson] = useState("[]");
  const [maxTurns, setMaxTurns] = useState("");
  const [formErr, setFormErr] = useState<string | null>(null);

  const agentsQ = useQuery({ queryKey: ["agents"], queryFn: () => api.listAgents() });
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
    setSelectedTools(["bash", "read", "write", "edit", "grep", "glob", "list_dir", "todo_write"]);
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

  const agents = agentsQ.data?.items ?? [];
  const searchProviders = providersQ.data?.web_search.providers ?? [];

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 overflow-y-auto p-6">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">Agent 认知配置</h1>
          <p className="mt-0.5 text-xs text-zinc-400">
            管理不可变版本化的 Agent：模型分档、System Prompt、内置/联网工具挂载、高危审批策略、Custom Tools 与 MCP。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void agentsQ.refetch()}
            className="rounded-lg border border-zinc-800 p-2 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          >
            <RefreshCw className={`h-4 w-4 ${agentsQ.isFetching ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" /> 新建 Agent
          </button>
        </div>
      </div>

      {agents.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-sm text-zinc-500">
          暂无 Agent 配置，点击右上角「新建 Agent」开始。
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
                className="flex flex-col justify-between rounded-xl border border-zinc-800 bg-zinc-900/50 p-4"
              >
                <div>
                  <div className="flex items-start justify-between">
                    <div className="flex items-center gap-2">
                      <Bot className="h-4 w-4 text-indigo-400" />
                      <div>
                        <div className="text-sm font-semibold text-zinc-100">
                          {agt.name}{" "}
                          <span className="font-mono text-xs font-normal text-zinc-400">
                            v{agt.latest_version}
                          </span>
                        </div>
                        <div className="font-mono text-[11px] text-zinc-500">{agt.id}</div>
                      </div>
                    </div>
                    <span className="rounded border border-indigo-500/30 bg-indigo-500/10 px-2 py-0.5 font-mono text-[11px] text-indigo-300">
                      {cur?.model_ref ?? `tier:${cur?.model_tier ?? "pro"}`}
                    </span>
                  </div>

                  {cur?.system_prompt && (
                    <p className="mt-2.5 line-clamp-2 rounded-lg bg-zinc-950/70 p-2 text-xs text-zinc-400">
                      {cur.system_prompt}
                    </p>
                  )}

                  <div className="mt-3 flex flex-wrap gap-1.5">
                    {toolNames.map((t) => (
                      <span
                        key={t}
                        className="rounded border border-zinc-800 bg-zinc-950 px-1.5 py-0.5 font-mono text-[10px] text-zinc-300"
                      >
                        {t}
                      </span>
                    ))}
                    {(cur?.custom_tools.length ?? 0) > 0 && (
                      <span className="rounded border border-indigo-500/30 bg-indigo-500/10 px-1.5 py-0.5 font-mono text-[10px] text-indigo-300">
                        +{cur?.custom_tools.length} custom
                      </span>
                    )}
                    {(cur?.mcp_servers.length ?? 0) > 0 && (
                      <span className="rounded border border-sky-500/30 bg-sky-500/10 px-1.5 py-0.5 font-mono text-[10px] text-sky-300">
                        +{cur?.mcp_servers.length} MCP
                      </span>
                    )}
                    {(cur?.permission_policy.require_confirmation_tools?.length ?? 0) > 0 && (
                      <span className="rounded border border-amber-500/30 bg-amber-500/10 px-1.5 py-0.5 font-mono text-[10px] text-amber-300">
                        审批: {cur?.permission_policy.require_confirmation_tools?.join(",")}
                      </span>
                    )}
                  </div>
                </div>

                <div className="mt-4 flex justify-end border-t border-zinc-800 pt-3">
                  <button
                    type="button"
                    onClick={() => openNewVersion(agt)}
                    className="rounded-md border border-zinc-700 px-3 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                  >
                    发布新版本
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / Version Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-100">
                {editing ? `发布新版本 · ${editing.name}` : "新建 Agent"}
              </h2>
              <button
                type="button"
                onClick={() => setModalOpen(false)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            <form
              onSubmit={(e) => {
                e.preventDefault();
                saveMut.mutate();
              }}
              className="space-y-4 text-xs"
            >
              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-zinc-300">Agent 名称</label>
                  <input
                    type="text"
                    value={name}
                    disabled={Boolean(editing)}
                    required
                    onChange={(e) => setName(e.target.value)}
                    placeholder="coding-assistant"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-zinc-100 disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">思考档位 (model_tier)</label>
                  <select
                    value={modelTier}
                    onChange={(e) => setModelTier(e.target.value as ModelTier)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-zinc-100"
                  >
                    <option value="lite">lite（低思考）</option>
                    <option value="pro">pro（默认中等）</option>
                    <option value="max">max（深度推理）</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">指定模型（可选 provider/id）</label>
                  <input
                    type="text"
                    value={modelRef}
                    onChange={(e) => setModelRef(e.target.value)}
                    placeholder="留空走默认 DeepSeek-V4.1-Flash"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
              </div>

              <div>
                <label className="mb-1 block text-zinc-300">System Prompt</label>
                <textarea
                  rows={3}
                  value={systemPrompt}
                  onChange={(e) => setSystemPrompt(e.target.value)}
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2.5 text-zinc-100"
                />
              </div>

              <div>
                <label className="mb-1.5 block text-zinc-300">挂载内置工具 (builtin_tools)</label>
                <div className="flex flex-wrap gap-2">
                  {ALL_BUILTIN_TOOLS.map((t) => {
                    const checked = selectedTools.includes(t);
                    return (
                      <button
                        key={t}
                        type="button"
                        onClick={() => toggleTool(t)}
                        className={`rounded-md border px-2.5 py-1 font-mono text-[11px] transition ${
                          checked
                            ? "border-indigo-500/60 bg-indigo-500/20 text-indigo-200"
                            : "border-zinc-700 bg-zinc-950 text-zinc-400 hover:text-zinc-200"
                        }`}
                      >
                        {t}
                      </button>
                    );
                  })}
                </div>
                {selectedTools.includes("web_search") && (
                  <div className="mt-2 flex items-center gap-2">
                    <span className="text-zinc-400">web_search Provider：</span>
                    {searchProviders.length === 0 ? (
                      <span className="text-amber-400">
                        底座 config.json 尚未配置搜索 Provider（保存将返回 400）
                      </span>
                    ) : (
                      <select
                        value={webSearchProvider}
                        onChange={(e) => setWebSearchProvider(e.target.value)}
                        className="rounded border border-zinc-700 bg-zinc-950 px-2 py-1 text-zinc-100"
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
                  <label className="mb-1 block text-zinc-300">
                    需人工审批的高危工具（逗号分隔，如 bash, write）
                  </label>
                  <input
                    type="text"
                    value={confirmToolsText}
                    onChange={(e) => setConfirmToolsText(e.target.value)}
                    placeholder="bash"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">单轮最大工具轮次 (max_turns)</label>
                  <input
                    type="number"
                    min={1}
                    value={maxTurns}
                    onChange={(e) => setMaxTurns(e.target.value)}
                    placeholder="不限"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-zinc-300">Custom Tools（回调工具 JSON 数组）</label>
                  <textarea
                    rows={4}
                    value={customToolsJson}
                    onChange={(e) => setCustomToolsJson(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">MCP Servers（remote/stdio JSON 数组）</label>
                  <textarea
                    rows={4}
                    value={mcpServersJson}
                    onChange={(e) => setMcpServersJson(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-[11px] text-zinc-100"
                  />
                </div>
              </div>

              {formErr && (
                <div className="rounded-lg border border-rose-500/30 bg-rose-500/10 p-2.5 text-rose-300">
                  {formErr}
                </div>
              )}

              <div className="flex justify-end gap-2 pt-2">
                <button
                  type="button"
                  onClick={() => setModalOpen(false)}
                  className="rounded-lg border border-zinc-700 px-3.5 py-2 text-zinc-300 hover:bg-zinc-800"
                >
                  取消
                </button>
                <button
                  type="submit"
                  disabled={saveMut.isPending}
                  className="rounded-lg bg-indigo-600 px-4 py-2 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
                >
                  {saveMut.isPending ? "保存中..." : "保存"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}
    </div>
  );
}
