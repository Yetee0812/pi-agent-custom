import { useMutation, useQuery } from "@tanstack/react-query";
import { KeyRound, Lock, Plus, RefreshCw } from "lucide-react";
import { useState } from "react";
import { api } from "../api/client";

const INPUT_CLS =
  "w-full rounded-md border border-[#CBD4E1] bg-[#FFFFFF] px-3 py-2 text-xs text-[#141923] placeholder:text-[#94A3B8] transition focus:border-[#1D4ED8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/10";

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
  const [vaultMsg, setVaultMsg] = useState<{ kind: "ok" | "err"; text: string } | null>(null);

  const createVaultMut = useMutation({
    mutationFn: () => api.createVault(vaultName.trim()),
    onSuccess: (v) => {
      setCreatedVaults((prev) => [{ id: v.id, name: v.name }, ...prev]);
      setSelectedVaultId(v.id);
      setVaultName("");
      setVaultMsg({ kind: "ok", text: `已创建凭证保险箱：${v.id}` });
    },
    onError: (err) =>
      setVaultMsg({ kind: "err", text: err instanceof Error ? err.message : "创建失败" }),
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
      setVaultMsg({
        kind: "ok",
        text: `凭证 ${c.id} 已使用 AES-256-GCM 加密写入保险箱（明文不回显，不进入容器与模型上下文）`,
      });
    },
    onError: (err) =>
      setVaultMsg({ kind: "err", text: err instanceof Error ? err.message : "添加凭证失败" }),
  });

  const modelsUsage = usageQ.data?.models ?? {};
  const entries = Object.entries(modelsUsage);
  const totalTokens = entries.reduce((acc, [, u]) => acc + (u.totalTokens ?? 0), 0);
  const totalCost = entries.reduce((acc, [, u]) => acc + (u.cost?.total ?? 0), 0);
  const totalCacheRead = entries.reduce((acc, [, u]) => acc + (u.cacheRead ?? 0), 0);

  return (
    <div className="flex-1 overflow-y-auto bg-[#F5F7F9]">
      <div className="mx-auto w-full max-w-6xl space-y-8 px-6 py-7">
        {/* Usage Telemetry Section */}
        <section>
          <div className="mb-5 flex flex-wrap items-end justify-between gap-4 border-b border-[#DCE2EA] pb-5">
            <div>
              <h1 className="text-xl font-semibold tracking-tight text-[#141923]">
                全局模型用量与凭证保险箱
              </h1>
              <p className="mt-1 text-xs leading-relaxed text-[#5C6676]">
                聚合展示持久化记录的分模型输入、输出、Prompt Cache 命中与估算费用，并管理用于远程 MCP 注入的加密凭证。
              </p>
            </div>
            <button
              type="button"
              title="刷新统计"
              onClick={() => void usageQ.refetch()}
              className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] p-2 text-[#5C6676] transition hover:bg-[#F8FAFC] hover:text-[#141923]"
            >
              <RefreshCw className={`h-4 w-4 ${usageQ.isFetching ? "animate-spin" : ""}`} />
            </button>
          </div>

          {/* Unified Telemetry Strip */}
          <div className="mb-4 grid divide-y divide-[#E2E7EE] overflow-hidden rounded-lg border border-[#DCE2EA] bg-[#FFFFFF] sm:grid-cols-3 sm:divide-x sm:divide-y-0">
            <div className="p-4">
              <div className="text-xs font-medium text-[#5C6676]">总 Token 消耗</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight text-[#141923] tabular-nums">
                {totalTokens.toLocaleString()}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-[#5C6676]">Prompt Cache 命中</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight text-[#0F766E] tabular-nums">
                {totalCacheRead.toLocaleString()}
              </div>
            </div>
            <div className="p-4">
              <div className="text-xs font-medium text-[#5C6676]">累计估算费用 (USD)</div>
              <div className="mt-1.5 font-mono text-2xl font-semibold tracking-tight text-[#1D4ED8] tabular-nums">
                ${totalCost.toFixed(6)}
              </div>
            </div>
          </div>

          <div className="overflow-x-auto rounded-lg border border-[#DCE2EA] bg-[#FFFFFF]">
            <table className="w-full text-left text-xs">
              <thead className="border-b border-[#E2E7EE] bg-[#F8FAFC] text-[#5C6676]">
                <tr>
                  <th className="px-4 py-2.5 font-medium">模型</th>
                  <th className="px-4 py-2.5 text-right font-medium">输入</th>
                  <th className="px-4 py-2.5 text-right font-medium">输出</th>
                  <th className="px-4 py-2.5 text-right font-medium">缓存读取</th>
                  <th className="px-4 py-2.5 text-right font-medium">总计 Tokens</th>
                  <th className="px-4 py-2.5 text-right font-medium">估算费用</th>
                </tr>
              </thead>
              <tbody className="divide-y divide-[#EDF1F5] font-mono text-[#374151] tabular-nums">
                {entries.length === 0 ? (
                  <tr>
                    <td colSpan={6} className="px-4 py-8 text-left font-sans text-[#64748B]">
                      暂无模型调用记录。开始一次会话对话后，用量数据会实时同步至此。
                    </td>
                  </tr>
                ) : (
                  entries.map(([model, u]) => (
                    <tr key={model} className="transition hover:bg-[#FAFBFD]">
                      <td className="px-4 py-2.5 font-medium text-[#141923]">{model}</td>
                      <td className="px-4 py-2.5 text-right">{(u.input ?? 0).toLocaleString()}</td>
                      <td className="px-4 py-2.5 text-right">{(u.output ?? 0).toLocaleString()}</td>
                      <td className="px-4 py-2.5 text-right text-[#0F766E]">
                        {(u.cacheRead ?? 0).toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right font-medium text-[#141923]">
                        {(u.totalTokens ?? 0).toLocaleString()}
                      </td>
                      <td className="px-4 py-2.5 text-right font-medium text-[#1D4ED8]">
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
        <section className="rounded-lg border border-[#DCE2EA] bg-[#FFFFFF] p-5">
          <div className="mb-5 border-b border-[#EDF1F5] pb-4">
            <h2 className="flex items-center gap-2 text-base font-semibold text-[#141923]">
              <Lock className="h-4 w-4 text-[#B45309]" />
              Vault 凭证保险箱（AES-256-GCM 加密）
            </h2>
            <p className="mt-1 text-xs text-[#5C6676]">
              凭证仅在决策内核调用远程 MCP 或外部接口时动态注入请求头，永不暴露给容器环境变量或模型上下文。
            </p>
          </div>

          <div className="grid gap-5 md:grid-cols-2">
            {/* Step 1: Create Vault */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                createVaultMut.mutate();
              }}
              className="space-y-3 rounded-lg border border-[#E2E7EE] bg-[#FAFBFD] p-4 text-xs"
            >
              <div className="font-semibold text-[#141923]">第一步：创建保险箱</div>
              <div className="flex gap-2">
                <input
                  type="text"
                  required
                  value={vaultName}
                  onChange={(e) => setVaultName(e.target.value)}
                  placeholder="例如 prod-mcp-vault"
                  className={INPUT_CLS}
                />
                <button
                  type="submit"
                  disabled={createVaultMut.isPending}
                  className="inline-flex shrink-0 items-center gap-1 rounded-md bg-[#1D4ED8] px-3.5 py-2 font-medium text-white transition hover:bg-[#1E40AF] disabled:opacity-50"
                >
                  <Plus className="h-3.5 w-3.5" />
                  创建
                </button>
              </div>
              {createdVaults.length > 0 && (
                <div className="space-y-1.5 pt-1">
                  {createdVaults.map((v) => (
                    <div
                      key={v.id}
                      className="flex items-center justify-between rounded-md border border-[#E2E7EE] bg-[#FFFFFF] px-2.5 py-1.5 font-mono text-[11px]"
                    >
                      <span className="text-[#141923]">{v.name}</span>
                      <button
                        type="button"
                        onClick={() => setSelectedVaultId(v.id)}
                        className="font-medium text-[#1D4ED8] hover:underline"
                      >
                        {v.id}
                      </button>
                    </div>
                  ))}
                </div>
              )}
            </form>

            {/* Step 2: Add Credential */}
            <form
              onSubmit={(e) => {
                e.preventDefault();
                addCredMut.mutate();
              }}
              className="space-y-3 rounded-lg border border-[#E2E7EE] bg-[#FAFBFD] p-4 text-xs"
            >
              <div className="flex items-center gap-1.5 font-semibold text-[#141923]">
                <KeyRound className="h-3.5 w-3.5 text-[#B45309]" />
                第二步：写入加密凭证（只写不回显）
              </div>
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  required
                  value={selectedVaultId}
                  onChange={(e) => setSelectedVaultId(e.target.value)}
                  placeholder="Vault ID (vlt_...)"
                  className={`${INPUT_CLS} font-mono`}
                />
                <input
                  type="text"
                  required
                  value={credScope}
                  onChange={(e) => setCredScope(e.target.value)}
                  placeholder="scope (如 mcp)"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>
              <input
                type="text"
                required
                value={credTarget}
                onChange={(e) => setCredTarget(e.target.value)}
                placeholder="目标 URL 或工具名（如 https://mcp.internal/rpc）"
                className={`${INPUT_CLS} font-mono`}
              />
              <div className="grid gap-2 sm:grid-cols-2">
                <input
                  type="text"
                  value={credHeader}
                  onChange={(e) => setCredHeader(e.target.value)}
                  placeholder="Header 名 (Authorization)"
                  className={`${INPUT_CLS} font-mono`}
                />
                <input
                  type="text"
                  value={credPrefix}
                  onChange={(e) => setCredPrefix(e.target.value)}
                  placeholder="前缀 (Bearer )"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>
              <input
                type="password"
                required
                value={credSecret}
                onChange={(e) => setCredSecret(e.target.value)}
                placeholder="Secret Token 明文"
                className={`${INPUT_CLS} font-mono`}
              />
              <button
                type="submit"
                disabled={addCredMut.isPending}
                className="w-full rounded-md bg-[#B45309] py-2 font-medium text-white transition hover:bg-[#92400E] disabled:opacity-50"
              >
                {addCredMut.isPending ? "加密写入中..." : "加密写入凭证"}
              </button>
            </form>
          </div>

          {vaultMsg && (
            <div
              className={`mt-4 rounded-md border px-3 py-2 text-xs ${
                vaultMsg.kind === "err"
                  ? "border-[#FECDD3] bg-[#FFF1F2] text-[#BE123C]"
                  : "border-[#A7F3D0] bg-[#ECFDF5] text-[#0F766E]"
              }`}
            >
              {vaultMsg.text}
            </div>
          )}
        </section>
      </div>
    </div>
  );
}
