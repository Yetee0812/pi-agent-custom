import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Archive, Box, FileText, Hammer, Plus, RefreshCw, X } from "lucide-react";
import { useState } from "react";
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

export function EnvironmentsPage() {
  const qc = useQueryClient();
  const [modalOpen, setModalOpen] = useState(false);
  const [editingEnv, setEditingEnv] = useState<EnvironmentRecord | null>(null);
  const [logsModal, setLogsModal] = useState<{ envId: string; buildId: string } | null>(null);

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

  const envsQ = useQuery({
    queryKey: ["environments"],
    queryFn: () => api.listEnvironments(false),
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
    onSuccess: () => void qc.invalidateQueries({ queryKey: ["environments"] }),
  });

  const items = envsQ.data?.items ?? [];

  return (
    <div className="mx-auto w-full max-w-6xl flex-1 overflow-y-auto p-6">
      <div className="mb-6 flex items-center justify-between">
        <div>
          <h1 className="text-lg font-semibold text-zinc-100">Environment 沙箱模板</h1>
          <p className="mt-0.5 text-xs text-zinc-400">
            声明基础镜像、预装依赖、初始化脚本与资源/网络配额；内容寻址缓存复用，修改即发布不可变新版本。
          </p>
        </div>
        <div className="flex items-center gap-2">
          <button
            type="button"
            onClick={() => void envsQ.refetch()}
            className="rounded-lg border border-zinc-800 p-2 text-zinc-400 hover:bg-zinc-900 hover:text-zinc-200"
          >
            <RefreshCw className={`h-4 w-4 ${envsQ.isFetching ? "animate-spin" : ""}`} />
          </button>
          <button
            type="button"
            onClick={openCreate}
            className="inline-flex items-center gap-1.5 rounded-lg bg-indigo-600 px-3.5 py-2 text-xs font-medium text-white hover:bg-indigo-500"
          >
            <Plus className="h-4 w-4" /> 新建模板
          </button>
        </div>
      </div>

      {items.length === 0 ? (
        <div className="rounded-xl border border-dashed border-zinc-800 p-12 text-center text-sm text-zinc-500">
          暂无沙箱模板，点击右上角「新建模板」创建你的第一个 Environment。
        </div>
      ) : (
        <div className="grid gap-4 md:grid-cols-2">
          {items.map((env) => {
            const cur = env.current;
            return (
              <div
                key={env.id}
                className="flex flex-col justify-between rounded-xl border border-zinc-800 bg-zinc-900/50 p-4"
              >
                <div>
                  <div className="flex items-start justify-between gap-2">
                    <div className="flex items-center gap-2">
                      <Box className="h-4 w-4 text-sky-400" />
                      <div>
                        <div className="text-sm font-semibold text-zinc-100">
                          {env.name}{" "}
                          <span className="font-mono text-xs font-normal text-zinc-400">
                            v{env.latest_version}
                          </span>
                        </div>
                        <div className="font-mono text-[11px] text-zinc-500">{env.id}</div>
                      </div>
                    </div>
                    {cur && <BuildStatusBadge status={cur.build_status} />}
                  </div>

                  {cur && (
                    <div className="mt-3 space-y-1.5 text-xs text-zinc-400">
                      <div className="flex justify-between">
                        <span>Base Image</span>
                        <span className="font-mono text-zinc-200">{cur.base_image}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Image Hash</span>
                        <span className="font-mono text-zinc-300">{cur.image_hash.slice(0, 16)}</span>
                      </div>
                      <div className="flex justify-between">
                        <span>Networking</span>
                        <span
                          className={`font-mono ${
                            cur.networking.mode === "none" ? "text-emerald-400" : "text-amber-300"
                          }`}
                        >
                          {cur.networking.mode}
                        </span>
                      </div>
                      <div className="flex justify-between">
                        <span>Spec</span>
                        <span className="font-mono text-zinc-300">
                          {cur.spec.cpus} CPU · {cur.spec.memory_mb}MB · {cur.spec.pids_limit} PIDs
                        </span>
                      </div>
                      {(cur.packages.apt?.length || cur.packages.pip?.length || cur.packages.npm?.length) ? (
                        <div className="pt-1 font-mono text-[11px] text-zinc-400">
                          {cur.packages.apt?.length ? `apt(${cur.packages.apt.length}) ` : ""}
                          {cur.packages.pip?.length ? `pip(${cur.packages.pip.length}) ` : ""}
                          {cur.packages.npm?.length ? `npm(${cur.packages.npm.length})` : ""}
                        </div>
                      ) : null}
                    </div>
                  )}
                </div>

                <div className="mt-4 flex flex-wrap items-center gap-2 border-t border-zinc-800 pt-3">
                  <button
                    type="button"
                    onClick={() => openNewVersion(env)}
                    className="rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-200 hover:bg-zinc-800"
                  >
                    发布新版本
                  </button>
                  <button
                    type="button"
                    disabled={buildMut.isPending}
                    onClick={() => buildMut.mutate(env.id)}
                    className="inline-flex items-center gap-1 rounded-md border border-sky-500/30 bg-sky-500/10 px-2.5 py-1 text-xs text-sky-300 hover:bg-sky-500/20"
                  >
                    <Hammer className="h-3 w-3" /> 预构建镜像
                  </button>
                  {cur?.last_build_id && (
                    <button
                      type="button"
                      onClick={() => setLogsModal({ envId: env.id, buildId: cur.last_build_id! })}
                      className="inline-flex items-center gap-1 rounded-md border border-zinc-700 px-2.5 py-1 text-xs text-zinc-300 hover:bg-zinc-800"
                    >
                      <FileText className="h-3 w-3" /> 构建日志
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => archiveMut.mutate(env.id)}
                    className="ml-auto rounded-md p-1 text-zinc-500 hover:bg-zinc-800 hover:text-rose-400"
                    title="归档模板"
                  >
                    <Archive className="h-3.5 w-3.5" />
                  </button>
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Create / New Version Modal */}
      {modalOpen && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/70 p-4 backdrop-blur-xs">
          <div className="max-h-[90vh] w-full max-w-2xl overflow-y-auto rounded-xl border border-zinc-800 bg-zinc-900 p-6 shadow-2xl">
            <div className="mb-4 flex items-center justify-between">
              <h2 className="text-sm font-semibold text-zinc-100">
                {editingEnv ? `发布新版本 · ${editingEnv.name}` : "新建 Environment 沙箱模板"}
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
              <div className="grid gap-3 sm:grid-cols-2">
                <div>
                  <label className="mb-1 block text-zinc-300">模板名称</label>
                  <input
                    type="text"
                    value={name}
                    disabled={Boolean(editingEnv)}
                    required
                    onChange={(e) => setName(e.target.value)}
                    placeholder="python-ds"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 text-zinc-100 disabled:opacity-60"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">基础镜像 (base_image)</label>
                  <input
                    type="text"
                    value={baseImage}
                    required
                    onChange={(e) => setBaseImage(e.target.value)}
                    placeholder="python:3.12-slim"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-3 py-2 font-mono text-zinc-100"
                  />
                </div>
              </div>

              <div className="grid gap-3 sm:grid-cols-3">
                <div>
                  <label className="mb-1 block text-zinc-300">apt 包（每行或逗号分隔）</label>
                  <textarea
                    rows={3}
                    value={aptPkgs}
                    onChange={(e) => setAptPkgs(e.target.value)}
                    placeholder="git&#10;curl"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">pip 包</label>
                  <textarea
                    rows={3}
                    value={pipPkgs}
                    onChange={(e) => setPipPkgs(e.target.value)}
                    placeholder="pandas==2.2.0"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">npm 全局包</label>
                  <textarea
                    rows={3}
                    value={npmPkgs}
                    onChange={(e) => setNpmPkgs(e.target.value)}
                    placeholder="tsx"
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-zinc-100"
                  />
                </div>
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-zinc-300">初始化脚本 (init_script)</label>
                  <label className="flex items-center gap-1.5 text-[11px] text-zinc-400">
                    <input
                      type="checkbox"
                      checked={excludeInit}
                      onChange={(e) => setExcludeInit(e.target.checked)}
                    />
                    不打入镜像（容器每次启动动态执行）
                  </label>
                </div>
                <textarea
                  rows={3}
                  value={initScript}
                  onChange={(e) => setInitScript(e.target.value)}
                  placeholder="#!/bin/sh&#10;echo 'ready'"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-zinc-100"
                />
              </div>

              <div>
                <label className="mb-1 block text-zinc-300">
                  运行时环境变量（KEY=VALUE，每行一条，不打入镜像）
                </label>
                <textarea
                  rows={2}
                  value={envText}
                  onChange={(e) => setEnvText(e.target.value)}
                  placeholder="PYTHONUNBUFFERED=1"
                  className="w-full rounded-lg border border-zinc-700 bg-zinc-950 p-2 font-mono text-zinc-100"
                />
              </div>

              <div className="grid gap-3 sm:grid-cols-5">
                <div>
                  <label className="mb-1 block text-zinc-300">网络模式</label>
                  <select
                    value={netMode}
                    onChange={(e) => setNetMode(e.target.value as typeof netMode)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-2 text-zinc-100"
                  >
                    <option value="none">none（断网）</option>
                    <option value="unrestricted">unrestricted</option>
                    <option value="limited">limited</option>
                  </select>
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">CPUs</label>
                  <input
                    type="number"
                    step="0.5"
                    value={cpus}
                    onChange={(e) => setCpus(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">Memory (MB)</label>
                  <input
                    type="number"
                    value={memoryMb}
                    onChange={(e) => setMemoryMb(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">PIDs Limit</label>
                  <input
                    type="number"
                    value={pidsLimit}
                    onChange={(e) => setPidsLimit(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-2 font-mono text-zinc-100"
                  />
                </div>
                <div>
                  <label className="mb-1 block text-zinc-300">Disk Quota (MB)</label>
                  <input
                    type="number"
                    value={diskQuotaMb}
                    onChange={(e) => setDiskQuotaMb(e.target.value)}
                    className="w-full rounded-lg border border-zinc-700 bg-zinc-950 px-2 py-2 font-mono text-zinc-100"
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

      {/* Build Logs Modal */}
      {logsModal && (
        <div className="fixed inset-0 z-50 flex items-center justify-center bg-black/75 p-4">
          <div className="flex max-h-[85vh] w-full max-w-3xl flex-col rounded-xl border border-zinc-800 bg-zinc-950 shadow-2xl">
            <div className="flex items-center justify-between border-b border-zinc-800 px-4 py-3">
              <div className="flex items-center gap-2">
                <span className="font-mono text-xs font-semibold text-zinc-200">
                  Build {logsModal.buildId}
                </span>
                {logsQ.data && <BuildStatusBadge status={logsQ.data.status} />}
              </div>
              <button
                type="button"
                onClick={() => setLogsModal(null)}
                className="rounded p-1 text-zinc-400 hover:bg-zinc-800"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            <pre className="min-h-[300px] flex-1 overflow-auto p-4 font-mono text-[11px] leading-relaxed whitespace-pre-wrap text-zinc-300">
              {logsQ.data?.logs || (logsQ.isLoading ? "加载构建日志中..." : "（暂无日志输出）")}
            </pre>
          </div>
        </div>
      )}
    </div>
  );
}
