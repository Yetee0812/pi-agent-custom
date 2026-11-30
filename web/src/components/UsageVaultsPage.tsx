import { useMutation, useQuery } from "@tanstack/react-query";
import { BarChart3, KeyRound, Lock, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client";

export function UsageVaultsPage() {
  const usageQ = useQuery({
    queryKey: ["global-usage"],
    queryFn: () => api.getGlobalUsage(),
    refetchInterval: 15_000,
  });

  const [vaultName, setVaultName] = useState("");
  const [createdVaults, setCreatedVaults] = useState<Array<{ id: string; name: string }>>([]);
  const [selectedVaultId, setSelectedVaultId] = useState("");
  const [credScope, setCredScope] = useState("mcp");
  const [credTarget, setCredTarget] = useState("");
  const [credSecret, setCredSecret] = useState("");
  const [credHeader, setCredHeader] = useState("Authorization");
  const [credPrefix, setCredPrefix] = useState("Bearer ");
  const [vaultMsg, setVaultMsg] = useState<string | null>(null);

  const createVaultMut = useMutation({
    mutationFn: () => api.createVault(vaultName.trim()),
    onSuccess: (v) => {
      setCreatedVaults((prev) => [{ id: v.id, name: v.name }, ...prev]);
      setSelectedVaultId(v.id);
      setVaultName("");
      setVaultMsg(`已创建 Vault: ${v.id}`);
    },
    onError: (err) => setVaultMsg(err instanceof Error ? err.message : "创建失败"),
  });

  const addCredMut = useMutation({
    mutationFn: () =>
      api.addVaultCredential(selectedVaultId.trim(), {
        scope: credScope.trim(),
        target: credTarget.trim(),
        secret: credSecret,
        header_name: credHeader.trim() || "Authorization",
        header_prefix: credPrefix,
      }),
    onSuccess: (c) => {
      setCredSecret("");
      setVaultMsg(`凭证 ${c.id} 已使用 AES-256-GCM 加密写入 Vault（明文永不回显、不进沙箱与 LLM 上下文）`);
    },
    onError: (err) => setVaultMsg(err instanceof Error ? err.message : "添加凭证失败"),
  });

  const modelsUsage = usageQ.data?.models ?? {};
  const entries = Object.entries(modelsUsage);
  const totalTokens = entries.reduce((acc, [, u]) => acc + (u.totalTokens ?? 0), 0);
  const totalCost = entries.reduce((acc, [, u]) => acc + (u.cost?.total ?? 0), 0);
  const totalCacheRead = entries.reduce((acc, [, u]) => acc + (u.cacheRead ?? 0), 0);

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 space-y-8 overflow-y-auto p-6">
      {/* Usage Telemetry Section */}
      <section>
        <div className="mb-4 flex items-center justify-between">
          <div>
            <h1 className="flex items-center gap-2 text-lg font-semibold text-zinc-100">
              <BarChart3 className="h-5 w-5 text-indigo-400" />
              全局模型用量与成本统计
            </h1>
            <p className="mt-0.5 text-xs text-zinc-400">
              聚合统计 `pi-durable` 持久化的分模型输入/输出/缓存命中 Token 与估算费用。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void usageQ.refetch()}
            className="rounded-lg border border-zinc-800 p-2 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          >
            <RefreshCw className={`h-4 w-4 ${usageQ.isFetching ? "animate-spin" : ""}`} />
          </button>
        </div>

        <div className="mb-4 grid gap-4 sm:grid-cols-3">
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
            <div className="text-xs text-zinc-400">总 Token 消耗</div>
            <div className="mt-1 font-mono text-2xl font-semibold text-zinc-100">
              {totalTokens.toLocaleString()}
            </div>
          </div>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
            <div className="text-xs text-zinc-400">Prompt Cache 命中 Tokens</div>
            <div className="mt-1 font-mono text-2xl font-semibold text-emerald-400">
              {totalCacheRead.toLocaleString()}
            </div>
          </div>
          <div className="rounded-xl border border-zinc-800 bg-zinc-900/50 p-4">
            <div className="text-xs text-zinc-400">累计估算费用 (USD)</div>
            <div className="mt-1 font-mono text-2xl font-semibold text-indigo-300">
              ${totalCost.toFixed(6)}
            </div>
          </div>
        </div>

        <div className="overflow-hidden rounded-xl border border-zinc-800 bg-zinc-900/40">
          <table className="w-full text-left text-xs">
            <thead className="border-b border-zinc-800 bg-zinc-900 text-zinc-400">
              <tr>
                <th className="px-4 py-2.5 font-medium">Model</th>
                <th className="px-4 py-2.5 font-medium">Input</th>
                <th className="px-4 py-2.5 font-medium">Output</th>
                <th className="px-4 py-2.5 font-medium">Cache Read</th>
                <th className="px-4 py-2.5 font-medium">Total Tokens</th>
                <th className="px-4 py-2.5 font-medium">Est. Cost</th>
              </tr>
            </thead>
            <tbody className="divide-y divide-zinc-800/70 font-mono text-zinc-300">
              {entries.length === 0 ? (
                <tr>
                  <td colSpan={6} className="px-4 py-6 text-center font-sans text-zinc-500">
                    暂无模型调用记录
                  </td>
                </tr>
              ) : (
                entries.map(([model, u]) => (
                  <tr key={model} className="hover:bg-zinc-900/60">
                    <td className="px-4 py-2.5 text-zinc-100">{model}</td>
                    <td className="px-4 py-2.5">{(u.input ?? 0).toLocaleString()}</td>
                    <td className="px-4 py-2.5">{(u.output ?? 0).toLocaleString()}</td>
                    <td className="px-4 py-2.5 text-emerald-400">
                      {(u.cacheRead ?? 0).toLocaleString()}
                    </td>
                    <td className="px-4 py-2.5">{(u.totalTokens ?? 0).toLocaleString()}</td>
                    <td className="px-4 py-2.5 text-indigo-300">
                      ${(u.cost?.total ?? 0).toFixed(6)}
                    </td>
                  </tr>
                ))
              )}
            </tbody>
          </table>
        </div>
      </section>

      {/* Vaults & Credentials Section */}
      <section className="rounded-xl border border-zinc-800 bg-zinc-900/40 p-5">
        <div className="mb-4">
          <h2 className="flex items-center gap-2 text-base font-semibold text-zinc-100">
            <Lock className="h-4 w-4 text-amber-400" />
            Vault 凭证保险箱（AES-256-GCM 加密）
          </h2>
          <p className="mt-0.5 text-xs text-zinc-400">
            凭证仅在 Brain 侧调用远程 MCP / 外部接口时动态注入 Header，永不进入容器环境变量和 LLM 上下文。
          </p>
        </div>

        <div className="grid gap-6 md:grid-cols-2">
          {/* Create Vault */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              createVaultMut.mutate();
            }}
            className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4 text-xs"
          >
            <div className="font-medium text-zinc-200">1. 创建 Vault</div>
            <div className="flex gap-2">
              <input
                type="text"
                required
                value={vaultName}
                onChange={(e) => setVaultName(e.target.value)}
                placeholder="例如 prod-mcp-vault"
                className="flex-1 rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-2 text-zinc-100"
              />
              <button
                type="submit"
                disabled={createVaultMut.isPending}
                className="inline-flex items-center gap-1 rounded-lg bg-indigo-600 px-3 py-2 font-medium text-white hover:bg-indigo-500 disabled:opacity-50"
              >
                <Plus className="h-3.5 w-3.5" /> 创建
              </button>
            </div>
            {createdVaults.length > 0 && (
              <div className="space-y-1 pt-1">
                {createdVaults.map((v) => (
                  <div
                    key={v.id}
                    className="flex items-center justify-between rounded bg-zinc-900 px-2.5 py-1.5 font-mono text-[11px]"
                  >
                    <span className="text-zinc-200">{v.name}</span>
                    <button
                      type="button"
                      onClick={() => setSelectedVaultId(v.id)}
                      className="text-indigo-400 hover:underline"
                    >
                      {v.id}
                    </button>
                  </div>
                ))}
              </div>
            )}
          </form>

          {/* Add Credential */}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              addCredMut.mutate();
            }}
            className="space-y-3 rounded-lg border border-zinc-800 bg-zinc-950/60 p-4 text-xs"
          >
            <div className="flex items-center gap-1.5 font-medium text-zinc-200">
              <KeyRound className="h-3.5 w-3.5 text-amber-400" />
              2. 写入加密凭证（只写不回显）
            </div>
            <div className="grid gap-2 sm:grid-cols-2">
              <input
                type="text"
                required
                value={selectedVaultId}
                onChange={(e) => setSelectedVaultId(e.target.value)}
                placeholder="Vault ID (vlt_...)"
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-zinc-100"
              />
              <input
                type="text"
                required
                value={credScope}
                onChange={(e) => setCredScope(e.target.value)}
                placeholder="scope (如 mcp)"
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-zinc-100"
              />
            </div>
            <input
              type="text"
              required
              value={credTarget}
              onChange={(e) => setCredTarget(e.target.value)}
              placeholder="目标 URL 或 Tool 名（如 https://mcp.internal/rpc）"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-zinc-100"
            />
            <div className="grid gap-2 sm:grid-cols-2">
              <input
                type="text"
                value={credHeader}
                onChange={(e) => setCredHeader(e.target.value)}
                placeholder="Header 名 (Authorization)"
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-zinc-100"
              />
              <input
                type="text"
                value={credPrefix}
                onChange={(e) => setCredPrefix(e.target.value)}
                placeholder="前缀 (Bearer )"
                className="rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-zinc-100"
              />
            </div>
            <input
              type="password"
              required
              value={credSecret}
              onChange={(e) => setCredSecret(e.target.value)}
              placeholder="Secret Token 明文"
              className="w-full rounded-lg border border-zinc-700 bg-zinc-900 px-3 py-1.5 font-mono text-zinc-100"
            />
            <button
              type="submit"
              disabled={addCredMut.isPending}
              className="w-full rounded-lg bg-amber-600 py-2 font-medium text-white hover:bg-amber-500 disabled:opacity-50"
            >
              {addCredMut.isPending ? "加密写入中..." : "加密写入凭证"}
            </button>
          </form>
        </div>

        {vaultMsg && (
          <div className="mt-3 rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-xs text-zinc-300">
            {vaultMsg}
          </div>
        )}
      </section>
    </div>
  );
}
