import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, ArchiveRestore, Box, FileText, Hammer, Plus, RefreshCw, Trash2, X } from "lucide-react";
import { useEffect, useState } from "react";
import { api } from "../api/client";
import type { EnvironmentRecord } from "../api/types";
import { BuildStatusBadge } from "./StatusBadge";

function parseLines(text: string): string[] {
  return text
    .split(/[\n,]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

function parseEnvLines(text: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const line of text.split("\n")) {
    const trimmed = line.trim();
    if (!trimmed || trimmed.startsWith("#")) continue;
    const idx = trimmed.indexOf("=");
    if (idx > 0) {
      out[trimmed.slice(0, idx).trim()] = trimmed.slice(idx + 1).trim();
    }
  }
  return out;
}

const INPUT_CLS =
  "w-full rounded-md border border-[#CBD4E1] bg-[#FFFFFF] px-3 py-2 text-xs text-[#141923] placeholder:text-[#94A3B8] transition focus:border-[#1D4ED8] focus:outline-none focus:ring-2 focus:ring-[#1D4ED8]/10 disabled:bg-[#F5F7F9] disabled:text-[#64748B]";

export function EnvironmentsPage() {
  const qc = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editingEnv, setEditingEnv] = useState<EnvironmentRecord | null>(null);
  const [logsModal, setLogsModal] = useState<{ envId: string; buildId: string } | null>(null);
  const [showArchived, setShowArchived] = useState(false);
  const [actionErr, setActionErr] = useState<string | null>(null);

  // Form fields
  const [name, setName] = useState("");
  const [baseImage, setBaseImage] = useState("python:3.12-slim");
  const [aptPkgs, setAptPkgs] = useState("");
  const [pipPkgs, setPipPkgs] = useState("");
  const [npmPkgs, setNpmPkgs] = useState("");
  const [initScript, setInitScript] = useState("");
  const [excludeInit, setExcludeInit] = useState(false);
  const [envText, setEnvText] = useState("");
  const [netMode, setNetMode] = useState<"none" | "unrestricted" | "limited">("none");
  const [cpus, setCpus] = useState("2");
  const [memoryMb, setMemoryMb] = useState("2048");
  const [pidsLimit, setPidsLimit] = useState("256");
  const [diskQuotaMb, setDiskQuotaMb] = useState("4096");
  const [formErr, setFormErr] = useState<string | null>(null);

  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        setModalOpen(false);
        setLogsModal(null);
      }
    };
    if (modalOpen || logsModal) {
      window.addEventListener("keydown", onKeyDown);
      return () => window.removeEventListener("keydown", onKeyDown);
    }
  }, [modalOpen, logsModal]);

  const envsQ = useQuery({
    queryKey: ["environments", showArchived],
    queryFn: () => api.listEnvironments(showArchived),
  });

  const logsQ = useQuery({
    queryKey: ["build-logs", logsModal?.envId, logsModal?.buildId],
    queryFn: () => api.getBuildLogs(logsModal!.envId, logsModal!.buildId),
    enabled: Boolean(logsModal),
    refetchInterval: (q) => (q.state.data?.status === "BUILDING" ? 1500 : false),
  });

  const openCreate = () => {
    setEditingEnv(null);
    setName("");
    setBaseImage("python:3.12-slim");
    setAptPkgs("");
    setPipPkgs("");
    setNpmPkgs("");
    setInitScript("");
    setExcludeInit(false);
    setEnvText("");
    setNetMode("none");
    setCpus("2");
    setMemoryMb("2048");
    setPidsLimit("256");
    setDiskQuotaMb("4096");
    setFormErr(null);
    setModalOpen(true);
  };

  const openNewVersion = (env: EnvironmentRecord) => {
    const cur = env.current;
    setEditingEnv(env);
    setName(env.name);
    setBaseImage(cur?.base_image ?? "alpine:3.20");
    setAptPkgs((cur?.packages.apt ?? []).join("\n"));
    setPipPkgs((cur?.packages.pip ?? []).join("\n"));
    setNpmPkgs((cur?.packages.npm ?? []).join("\n"));
    setInitScript(cur?.init_script ?? "");
    setExcludeInit(Boolean(cur?.exclude_init_script));
    setEnvText(
      Object.entries(cur?.environment ?? {})
        .map(([k, v]) => `${k}=${v}`)
        .join("\n"),
    );
    setNetMode(cur?.networking.mode ?? "none");
    setCpus(String(cur?.spec.cpus ?? 2));
    setMemoryMb(String(cur?.spec.memory_mb ?? 2048));
    setPidsLimit(String(cur?.spec.pids_limit ?? 256));
    setDiskQuotaMb(String(cur?.spec.disk_quota_mb ?? 4096));
    setFormErr(null);
    setModalOpen(true);
  };

  const saveMut = useMutation({
    mutationFn: async () => {
      const payload = {
        base_image: baseImage.trim(),
        packages: {
          apt: parseLines(aptPkgs),
          pip: parseLines(pipPkgs),
          npm: parseLines(npmPkgs),
        },
        init_script: initScript.trim() ? initScript : null,
        exclude_init_script: excludeInit,
        environment: parseEnvLines(envText),
        networking: { mode: netMode },
        spec: {
          cpus: Number(cpus) || 2,
          memory_mb: Number(memoryMb) || 2048,
          pids_limit: Number(pidsLimit) || 256,
          disk_quota_mb: Number(diskQuotaMb) || 4096,
        },
      };
      if (editingEnv) {
        return api.createEnvironmentVersion(editingEnv.id, payload);
      }
      return api.createEnvironment({ name: name.trim(), ...payload });
    },
    onSuccess: async () => {
      await qc.invalidateQueries({ queryKey: ["environments"] });
      setModalOpen(false);
    },
    onError: (err) => setFormErr(err instanceof Error ? err.message : "保存失败"),
  });

  const buildMut = useMutation({
    mutationFn: (envId: string) => api.buildEnvironment(envId),
    onSuccess: async (build, envId) => {
      await qc.invalidateQueries({ queryKey: ["environments"] });
      const bid = build.id ?? build.build_id;
      if (bid) setLogsModal({ envId, buildId: bid });
    },
  });

  const archiveMut = useMutation({
    mutationFn: (envId: string) => api.archiveEnvironment(envId),
    onSuccess: () => {
      setActionErr(null);
      void qc.invalidateQueries({ queryKey: ["environments"] });
    },
    onError: (err) => setActionErr(err instanceof Error ? err.message : "归档失败"),
  });

  const unarchiveMut = useMutation({
    mutationFn: (envId: string) => api.unarchiveEnvironment(envId),
    onSuccess: () => {
      setActionErr(null);
      void qc.invalidateQueries({ queryKey: ["environments"] });
    },
    onError: (err) => setActionErr(err instanceof Error ? err.message : "恢复失败"),
  });

  const deleteMut = useMutation({
    mutationFn: (envId: string) => api.deleteEnvironment(envId),
    onSuccess: () => {
      setActionErr(null);
      void qc.invalidateQueries({ queryKey: ["environments"] });
    },
    onError: (err) => setActionErr(err instanceof Error ? err.message : "删除失败"),
  });

  const items = envsQ.data?.items ?? [];

  return (
    <div className="flex-1 overflow-y-auto bg-[#F5F7F9]">
      <div className="mx-auto w-full max-w-6xl px-6 py-7">
        <div className="mb-6 flex flex-wrap items-end justify-between gap-4 border-b border-[#DCE2EA] pb-5">
          <div>
            <h1 className="text-xl font-semibold tracking-tight text-[#141923]">沙箱环境模板</h1>
            <p className="mt-1 text-xs leading-relaxed text-[#5C6676]">
              声明基础镜像、预装依赖、初始化脚本与资源网络配额。相同配置按内容哈希复用镜像缓存，每次修改生成新的不可变版本。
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
              onClick={() => void envsQ.refetch()}
              className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] p-2 text-[#5C6676] transition hover:bg-[#F8FAFC] hover:text-[#141923]"
            >
              <RefreshCw className={`h-4 w-4 ${envsQ.isFetching ? "animate-spin" : ""}`} />
            </button>
            <button
              type="button"
              onClick={openCreate}
              className="inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-2 text-xs font-medium text-white shadow-[0_1px_2px_rgba(29,78,216,0.2)] transition hover:bg-[#1E40AF]"
            >
              <Plus className="h-4 w-4" />
              新建模板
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

        {items.length === 0 ? (
          <div className="rounded-lg border border-dashed border-[#CBD4E1] bg-[#FFFFFF] p-10 text-left">
            <div className="text-sm font-medium text-[#141923]">暂无沙箱模板</div>
            <p className="mt-1 text-xs text-[#5C6676]">
              创建一个基础镜像模板来定义 Agent 执行命令时的容器环境，也可以在新建会话时由系统自动初始化默认模板。
            </p>
            <button
              type="button"
              onClick={openCreate}
              className="mt-4 inline-flex items-center gap-1.5 rounded-md bg-[#1D4ED8] px-3.5 py-1.5 text-xs font-medium text-white hover:bg-[#1E40AF]"
            >
              <Plus className="h-3.5 w-3.5" />
              新建第一个模板
            </button>
          </div>
        ) : (
          <div className="grid gap-4 md:grid-cols-2">
            {items.map((env) => {
              const cur = env.current;
              const pkgTags = [
                cur?.packages.apt?.length ? `apt ${cur.packages.apt.length}` : null,
                cur?.packages.pip?.length ? `pip ${cur.packages.pip.length}` : null,
                cur?.packages.npm?.length ? `npm ${cur.packages.npm.length}` : null,
              ].filter(Boolean) as string[];

              return (
                <div
                  key={env.id}
                  className="flex flex-col justify-between rounded-lg border border-[#DCE2EA] bg-[#FFFFFF] p-4 transition hover:border-[#C4CFDE]"
                >
                  <div>
                    <div className="flex items-start justify-between gap-2">
                      <div className="flex items-center gap-2.5">
                        <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-md border border-[#E2E7EE] bg-[#F5F7F9] text-[#0369A1]">
                          <Box className="h-4 w-4" />
                        </div>
                        <div>
                          <div className="flex items-baseline gap-2">
                            <span className="text-sm font-semibold text-[#141923]">{env.name}</span>
                            <span className="rounded bg-[#EEF2F6] px-1.5 py-0.5 font-mono text-[10px] font-medium text-[#475569]">
                              v{env.latest_version}
                            </span>
                            {env.archived && (
                              <span className="rounded bg-[#FEF3C7] px-1.5 py-0.5 text-[10px] font-medium text-[#92400E]">
                                已归档
                              </span>
                            )}
                          </div>
                          <div className="font-mono text-[11px] text-[#8892A2]">{env.id}</div>
                        </div>
                      </div>
                      {cur && <BuildStatusBadge status={cur.build_status} />}
                    </div>

                    {cur && (
                      <dl className="mt-4 divide-y divide-[#EDF1F5] rounded-md border border-[#EDF1F5] bg-[#FAFBFD] px-3 text-xs">
                        <div className="flex items-center justify-between gap-3 py-2">
                          <dt className="text-[#64748B]">基础镜像</dt>
                          <dd className="truncate font-mono font-medium text-[#141923]">
                            {cur.base_image}
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-3 py-2">
                          <dt className="text-[#64748B]">镜像哈希</dt>
                          <dd className="font-mono text-[#475569]">{cur.image_hash.slice(0, 16)}</dd>
                        </div>
                        <div className="flex items-center justify-between gap-3 py-2">
                          <dt className="text-[#64748B]">网络策略</dt>
                          <dd
                            className={`font-mono font-medium ${
                              cur.networking.mode === "none" ? "text-[#0F766E]" : "text-[#B45309]"
                            }`}
                          >
                            {cur.networking.mode === "none"
                              ? "none（完全断网）"
                              : cur.networking.mode}
                          </dd>
                        </div>
                        <div className="flex items-center justify-between gap-3 py-2">
                          <dt className="text-[#64748B]">资源配额</dt>
                          <dd className="font-mono text-[#374151] tabular-nums">
                            {cur.spec.cpus} CPU / {cur.spec.memory_mb} MB / {cur.spec.pids_limit}{" "}
                            PIDs
                          </dd>
                        </div>
                      </dl>
                    )}

                    {pkgTags.length > 0 && (
                      <div className="mt-3 flex flex-wrap gap-1.5">
                        {pkgTags.map((tag) => (
                          <span
                            key={tag}
                            className="rounded border border-[#E2E7EE] bg-[#F5F7F9] px-2 py-0.5 font-mono text-[11px] text-[#475569]"
                          >
                            {tag}
                          </span>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-[#EDF1F5] pt-3">
                    {!env.archived ? (
                      <>
                        <button
                          type="button"
                          onClick={() => openNewVersion(env)}
                          className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#374151] transition hover:bg-[#F5F7F9]"
                        >
                          发布新版本
                        </button>
                        <button
                          type="button"
                          disabled={buildMut.isPending}
                          onClick={() => buildMut.mutate(env.id)}
                          className="inline-flex items-center gap-1 rounded-md border border-[#BAE6FD] bg-[#F0F9FF] px-2.5 py-1 text-xs font-medium text-[#0369A1] transition hover:bg-[#E0F2FE] disabled:opacity-50"
                        >
                          <Hammer className="h-3 w-3" />
                          预构建镜像
                        </button>
                      </>
                    ) : (
                      <button
                        type="button"
                        disabled={unarchiveMut.isPending}
                        onClick={() => unarchiveMut.mutate(env.id)}
                        className="inline-flex items-center gap-1 rounded-md border border-[#A7F3D0] bg-[#ECFDF5] px-2.5 py-1 text-xs font-medium text-[#065F46] transition hover:bg-[#D1FAE5]"
                      >
                        <ArchiveRestore className="h-3.5 w-3.5" />
                        恢复启用
                      </button>
                    )}
                    {cur?.last_build_id && (
                      <button
                        type="button"
                        onClick={() => setLogsModal({ envId: env.id, buildId: cur.last_build_id! })}
                        className="inline-flex items-center gap-1 rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#374151] transition hover:bg-[#F5F7F9]"
                      >
                        <FileText className="h-3 w-3" />
                        构建日志
                      </button>
                    )}
                    <div className="ml-auto flex items-center gap-1">
                      {!env.archived && (
                        <button
                          type="button"
                          disabled={archiveMut.isPending}
                          onClick={() => archiveMut.mutate(env.id)}
                          className="rounded-md p-1.5 text-[#8892A2] transition hover:bg-[#FEF3C7] hover:text-[#92400E]"
                          title="归档模板（隐藏并停用新建，不影响历史会话，可恢复）"
                        >
                          <Archive className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={deleteMut.isPending}
                        onClick={() => {
                          if (window.confirm(`确定彻底删除沙箱模板「${env.name}」及其所有版本记录吗？此操作不可恢复。`)) {
                            deleteMut.mutate(env.id);
                          }
                        }}
                        className="rounded-md p-1.5 text-[#8892A2] transition hover:bg-[#FFF1F2] hover:text-[#BE123C]"
                        title="彻底删除模板"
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

      {/* Create / New Version Modal */}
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
                {editingEnv ? `发布新版本：${editingEnv.name}` : "新建沙箱环境模板"}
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
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">模板名称</label>
                  <input
                    type="text"
                    value={name}
                    disabled={Boolean(editingEnv)}
                    required
                    onChange={(e) => setName(e.target.value)}
                    placeholder="python-ds"
                    className={INPUT_CLS}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    基础镜像（base_image）
                  </label>
                  <input
                    type="text"
                    value={baseImage}
                    required
                    onChange={(e) => setBaseImage(e.target.value)}
                    placeholder="python:3.12-slim"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">
                    apt 依赖（每行或逗号分隔）
                  </label>
                  <textarea
                    rows={3}
                    value={aptPkgs}
                    onChange={(e) => setAptPkgs(e.target.value)}
                    placeholder={"git\ncurl"}
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">pip 依赖</label>
                  <textarea
                    rows={3}
                    value={pipPkgs}
                    onChange={(e) => setPipPkgs(e.target.value)}
                    placeholder="pandas==2.2.0"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">npm 全局包</label>
                  <textarea
                    rows={3}
                    value={npmPkgs}
                    onChange={(e) => setNpmPkgs(e.target.value)}
                    placeholder="tsx"
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
              </div>

              <div>
                <div className="mb-1.5 flex flex-wrap items-center justify-between gap-2">
                  <label className="font-medium text-[#374151]">初始化脚本（init_script）</label>
                  <label className="flex items-center gap-1.5 text-[11px] text-[#5C6676]">
                    <input
                      type="checkbox"
                      checked={excludeInit}
                      onChange={(e) => setExcludeInit(e.target.checked)}
                      className="rounded border-[#CBD5E1] accent-[#1D4ED8]"
                    />
                    不打入镜像（每次容器启动时动态执行）
                  </label>
                </div>
                <textarea
                  rows={3}
                  value={initScript}
                  onChange={(e) => setInitScript(e.target.value)}
                  placeholder={"#!/bin/sh\necho 'ready'"}
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>

              <div>
                <label className="mb-1.5 block font-medium text-[#374151]">
                  运行时环境变量（KEY=VALUE，每行一条，不打入镜像）
                </label>
                <textarea
                  rows={2}
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                  placeholder="PYTHONUNBUFFERED=1"
                  className={`${INPUT_CLS} font-mono`}
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-5">
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">网络模式</label>
                  <select
                    value={netMode}
                    onChange={(e) => setNetMode(e.target.value as typeof netMode)}
                    className={INPUT_CLS}
                  >
                    <option value="none">none（断网）</option>
                    <option value="unrestricted">unrestricted</option>
                    <option value="limited">limited</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">CPUs</label>
                  <input
                    type="number"
                    step="0.5"
                    value={cpus}
                    onChange={(e) => setCpus(e.target.value)}
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">内存 (MB)</label>
                  <input
                    type="number"
                    value={memoryMb}
                    onChange={(e) => setMemoryMb(e.target.value)}
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">进程上限</label>
                  <input
                    type="number"
                    value={pidsLimit}
                    onChange={(e) => setPidsLimit(e.target.value)}
                    className={`${INPUT_CLS} font-mono`}
                  />
                </div>
                <div>
                  <label className="mb-1.5 block font-medium text-[#374151]">磁盘配额 (MB)</label>
                  <input
                    type="number"
                    value={diskQuotaMb}
                    onChange={(e) => setDiskQuotaMb(e.target.value)}
                    className={`${INPUT_CLS} font-mono`}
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
                  {saveMut.isPending ? "保存中..." : "保存模板"}
                </button>
              </div>
            </form>
          </div>
        </div>
      )}

      {/* Build Logs Modal */}
      {logsModal && (
        <div
          className="fixed inset-0 z-50 flex items-center justify-center bg-[#141923]/30 p-4 backdrop-blur-[2px]"
          onClick={(e) => {
            if (e.target === e.currentTarget) setLogsModal(null);
          }}
        >
          <div className="flex max-h-[85vh] w-full max-w-3xl flex-col overflow-hidden rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] shadow-[0_16px_48px_rgba(15,23,42,0.14)]">
            <div className="flex items-center justify-between border-b border-[#E2E7EE] px-5 py-3.5">
              <div className="flex items-center gap-2.5">
                <span className="font-mono text-xs font-semibold text-[#141923]">
                  构建日志 {logsModal.buildId}
                </span>
                {logsQ.data && <BuildStatusBadge status={logsQ.data.status} />}
              </div>
              <button
                type="button"
                aria-label="关闭日志"
                onClick={() => setLogsModal(null)}
                className="rounded-md p-1 text-[#64748B] transition hover:bg-[#F1F5F9] hover:text-[#141923]"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="min-h-[320px] flex-1 overflow-auto bg-[#F1F4F7] p-4 font-mono text-[11.5px] leading-relaxed whitespace-pre-wrap text-[#1E293B]">
              {logsQ.data?.logs || (logsQ.isLoading ? "加载构建日志中..." : "（暂无日志输出）")}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
