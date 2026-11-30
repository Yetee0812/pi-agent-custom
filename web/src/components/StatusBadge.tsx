import type { BuildStatus, SandboxStatus, SessionStatus } from "../api/types";
import type { ConnectionStatus } from "../store/useAppStore";

const SESSION_STYLES: Record<SessionStatus, { dot: string; bg: string; label: string }> = {
  idle: { dot: "bg-emerald-400", bg: "bg-emerald-500/10 text-emerald-300 border-emerald-500/20", label: "Idle" },
  running: { dot: "bg-indigo-400 animate-pulse", bg: "bg-indigo-500/15 text-indigo-300 border-indigo-500/30", label: "Running" },
  waiting_input: { dot: "bg-amber-400 animate-pulse", bg: "bg-amber-500/15 text-amber-300 border-amber-500/30", label: "Waiting Input" },
  archived: { dot: "bg-zinc-500", bg: "bg-zinc-500/10 text-zinc-400 border-zinc-700", label: "Archived" },
};

const SANDBOX_STYLES: Record<SandboxStatus, { dot: string; bg: string; label: string }> = {
  cold: { dot: "bg-zinc-400", bg: "bg-zinc-800/80 text-zinc-300 border-zinc-700", label: "Sandbox: Cold (0 容器)" },
  starting: { dot: "bg-sky-400 animate-pulse", bg: "bg-sky-500/15 text-sky-300 border-sky-500/30", label: "Sandbox: Starting" },
  running: { dot: "bg-emerald-400", bg: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30", label: "Sandbox: Running" },
  paused: { dot: "bg-amber-400", bg: "bg-amber-500/15 text-amber-300 border-amber-500/30", label: "Sandbox: Paused" },
  destroyed: { dot: "bg-zinc-500", bg: "bg-zinc-800/60 text-zinc-400 border-zinc-700", label: "Sandbox: Destroyed" },
  failed: { dot: "bg-rose-400", bg: "bg-rose-500/15 text-rose-300 border-rose-500/30", label: "Sandbox: Failed" },
};

const BUILD_STYLES: Record<BuildStatus, string> = {
  NONE: "bg-zinc-800 text-zinc-400 border-zinc-700",
  BUILDING: "bg-sky-500/15 text-sky-300 border-sky-500/30",
  SUCCESS: "bg-emerald-500/15 text-emerald-300 border-emerald-500/30",
  FAILED: "bg-rose-500/15 text-rose-300 border-rose-500/30",
};

export function SessionStatusBadge({ status }: { status: SessionStatus }) {
  const s = SESSION_STYLES[status] ?? SESSION_STYLES.idle;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2 py-0.5 text-xs font-medium ${s.bg}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

export function SandboxStatusBadge({ status }: { status: SandboxStatus }) {
  const s = SANDBOX_STYLES[status] ?? SANDBOX_STYLES.cold;
  return (
    <span className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-0.5 text-xs font-medium ${s.bg}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

export function BuildStatusBadge({ status }: { status: BuildStatus }) {
  return (
    <span className={`inline-flex items-center rounded border px-2 py-0.5 text-xs font-medium ${BUILD_STYLES[status]}`}>
      {status}
    </span>
  );
}

export function ConnectionBadge({ status }: { status: ConnectionStatus }) {
  const map: Record<ConnectionStatus, { color: string; text: string }> = {
    connected: { color: "text-emerald-400", text: "SSE 已连接" },
    connecting: { color: "text-sky-400", text: "连接中..." },
    reconnecting: { color: "text-amber-400", text: "断线重连中..." },
    disconnected: { color: "text-zinc-500", text: "未连接" },
  };
  const item = map[status];
  return <span className={`text-xs ${item.color}`}>{item.text}</span>;
}
