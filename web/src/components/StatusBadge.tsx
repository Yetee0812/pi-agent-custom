import type { BuildStatus, SandboxStatus, SessionStatus } from "../api/types";
import type { ConnectionStatus } from "../store/useAppStore";

const SESSION_STYLES: Record<SessionStatus, { dot: string; bg: string; label: string }> = {
  idle: {
    dot: "bg-[#0F766E]",
    bg: "bg-[#ECFDF5] text-[#0F766E] border-[#A7F3D0]",
    label: "空闲",
  },
  running: {
    dot: "bg-[#1D4ED8] animate-pulse",
    bg: "bg-[#EEF3FC] text-[#1D4ED8] border-[#BFDBFE]",
    label: "运行中",
  },
  waiting_input: {
    dot: "bg-[#B45309] animate-pulse",
    bg: "bg-[#FEF7EC] text-[#9A3412] border-[#FCD34D]",
    label: "等待人工输入",
  },
  archived: {
    dot: "bg-[#94A3B8]",
    bg: "bg-[#F1F5F9] text-[#64748B] border-[#CBD5E1]",
    label: "已归档",
  },
};

const SANDBOX_STYLES: Record<SandboxStatus, { dot: string; bg: string; label: string }> = {
  cold: {
    dot: "bg-[#94A3B8]",
    bg: "bg-[#F8FAFC] text-[#475569] border-[#DCE2EA]",
    label: "沙箱未启动",
  },
  starting: {
    dot: "bg-[#0369A1] animate-pulse",
    bg: "bg-[#F0F9FF] text-[#0369A1] border-[#BAE6FD]",
    label: "沙箱启动中",
  },
  running: {
    dot: "bg-[#0F766E]",
    bg: "bg-[#F0FDFA] text-[#0F766E] border-[#99F6E4]",
    label: "沙箱运行中",
  },
  paused: {
    dot: "bg-[#B45309]",
    bg: "bg-[#FFFBEB] text-[#B45309] border-[#FDE68A]",
    label: "沙箱已休眠",
  },
  destroyed: {
    dot: "bg-[#94A3B8]",
    bg: "bg-[#F8FAFC] text-[#64748B] border-[#E2E8F0]",
    label: "沙箱已回收",
  },
  failed: {
    dot: "bg-[#BE123C]",
    bg: "bg-[#FFF1F2] text-[#BE123C] border-[#FECDD3]",
    label: "沙箱异常",
  },
};

const BUILD_STYLES: Record<BuildStatus, { cls: string; label: string }> = {
  NONE: { cls: "bg-[#F1F5F9] text-[#64748B] border-[#DCE2EA]", label: "未构建" },
  BUILDING: { cls: "bg-[#F0F9FF] text-[#0369A1] border-[#BAE6FD]", label: "构建中" },
  SUCCESS: { cls: "bg-[#ECFDF5] text-[#0F766E] border-[#A7F3D0]", label: "已就绪" },
  FAILED: { cls: "bg-[#FFF1F2] text-[#BE123C] border-[#FECDD3]", label: "构建失败" },
};

export function SessionStatusBadge({ status }: { status: SessionStatus }) {
  const s = SESSION_STYLES[status] ?? SESSION_STYLES.idle;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium ${s.bg}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

export function SandboxStatusBadge({ status }: { status: SandboxStatus }) {
  const s = SANDBOX_STYLES[status] ?? SANDBOX_STYLES.cold;
  return (
    <span
      className={`inline-flex items-center gap-1.5 rounded-md border px-2 py-0.5 text-[11px] font-medium ${s.bg}`}
    >
      <span className={`h-1.5 w-1.5 rounded-full ${s.dot}`} />
      {s.label}
    </span>
  );
}

export function BuildStatusBadge({ status }: { status: BuildStatus }) {
  const item = BUILD_STYLES[status] ?? BUILD_STYLES.NONE;
  return (
    <span
      className={`inline-flex items-center rounded-md border px-2 py-0.5 text-[11px] font-medium ${item.cls}`}
    >
      {item.label}
    </span>
  );
}

export function ConnectionBadge({ status }: { status: ConnectionStatus }) {
  const map: Record<ConnectionStatus, { dot: string; color: string; text: string }> = {
    connected: { dot: "bg-[#0F766E]", color: "text-[#0F766E]", text: "实时同步" },
    connecting: { dot: "bg-[#0369A1] animate-pulse", color: "text-[#0369A1]", text: "连接中" },
    reconnecting: { dot: "bg-[#B45309] animate-pulse", color: "text-[#B45309]", text: "重连中" },
    disconnected: { dot: "bg-[#94A3B8]", color: "text-[#64748B]", text: "已断开" },
  };
  const item = map[status];
  return (
    <span className={`inline-flex items-center gap-1.5 text-[11px] font-medium ${item.color}`}>
      <span className={`h-1.5 w-1.5 rounded-full ${item.dot}`} />
      {item.text}
    </span>
  );
}
