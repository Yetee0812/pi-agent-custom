import { create } from "zustand";
import type { SSEFrame } from "../api/sse";
import type {
  CompactionStatusState,
  PersistedEventRecord,
  SandboxStatus,
  SessionStatus,
  TodoItem,
} from "../api/types";

export type NavTab = "workbench" | "memory" | "environments" | "agents" | "usage";
export type ConnectionStatus = "connecting" | "connected" | "reconnecting" | "disconnected";

export interface SessionStreamState {
  events: PersistedEventRecord[];
  seenSeqs: Set<number>;
  lastSeq: number;
  streamingText: string;
  streamingThinking: string;
  liveToolOutputs: Record<string, string>;
  sessionStatus: SessionStatus;
  sandboxStatus: SandboxStatus;
  connectionStatus: ConnectionStatus;
  resolvedInteractions: Record<string, boolean>;
  resolvedProposals: Record<string, string>;
  revertedAutoLogs: Record<string, boolean>;
  distilling: boolean;
  todos: TodoItem[];
  hasTodoEvents: boolean;
  compactionStatus: CompactionStatusState;
}

function emptyStreamState(): SessionStreamState {
  return {
    events: [],
    seenSeqs: new Set<number>(),
    lastSeq: 0,
    streamingText: "",
    streamingThinking: "",
    liveToolOutputs: {},
    sessionStatus: "idle",
    sandboxStatus: "cold",
    connectionStatus: "disconnected",
    resolvedInteractions: {},
    resolvedProposals: {},
    revertedAutoLogs: {},
    distilling: false,
    todos: [],
    hasTodoEvents: false,
    compactionStatus: { active: false, blocking: false },
  };
}

interface AppStore {
  activeTab: NavTab;
  activeSessionId: string | null;
  showWorkspacePanel: boolean;
  authModalOpen: boolean;
  pendingClarificationDraft: string | null;
  streams: Record<string, SessionStreamState>;

  setActiveTab: (tab: NavTab) => void;
  setActiveSessionId: (id: string | null) => void;
  toggleWorkspacePanel: () => void;
  setAuthModalOpen: (open: boolean) => void;
  setPendingClarificationDraft: (draft: string | null) => void;
  initSessionStream: (sessionId: string, status: SessionStatus, sandboxStatus: SandboxStatus) => void;
  setConnectionStatus: (sessionId: string, status: ConnectionStatus) => void;
  syncSessionContext: (sessionId: string, todos: TodoItem[], compacting: boolean) => void;
  applySSEFrame: (sessionId: string, frame: SSEFrame) => void;
  clearSessionStream: (sessionId: string) => void;
}

export const useAppStore = create<AppStore>((set) => ({
  activeTab: "workbench",
  activeSessionId: null,
  showWorkspacePanel: typeof window !== "undefined" ? window.innerWidth >= 1024 : true,
  authModalOpen: false,
  pendingClarificationDraft: null,
  streams: {},

  setActiveTab: (activeTab) => set({ activeTab }),
  setActiveSessionId: (activeSessionId) => set({ activeSessionId }),
  toggleWorkspacePanel: () => set((s) => ({ showWorkspacePanel: !s.showWorkspacePanel })),
  setAuthModalOpen: (authModalOpen) => set({ authModalOpen }),
  setPendingClarificationDraft: (pendingClarificationDraft) => set({ pendingClarificationDraft }),

  initSessionStream: (sessionId, status, sandboxStatus) =>
    set((state) => {
      const existing = state.streams[sessionId];
      if (existing) {
        return {
          streams: {
            ...state.streams,
            [sessionId]: { ...existing, sessionStatus: status, sandboxStatus },
          },
        };
      }
      return {
        streams: {
          ...state.streams,
          [sessionId]: {
            ...emptyStreamState(),
            sessionStatus: status,
            sandboxStatus,
          },
        },
      };
    }),

  setConnectionStatus: (sessionId, connectionStatus) =>
    set((state) => {
      const cur = state.streams[sessionId] ?? emptyStreamState();
      return {
        streams: {
          ...state.streams,
          [sessionId]: { ...cur, connectionStatus },
        },
      };
    }),

  syncSessionContext: (sessionId, todos, compacting) =>
    set((state) => {
      const cur = state.streams[sessionId] ?? emptyStreamState();
      return {
        streams: {
          ...state.streams,
          [sessionId]: {
            ...cur,
            ...(cur.hasTodoEvents ? {} : { todos }),
            compactionStatus: compacting
              ? { ...cur.compactionStatus, active: true }
              : cur.compactionStatus.active
                ? { active: false, blocking: false }
                : cur.compactionStatus,
          },
        },
      };
    }),

  clearSessionStream: (sessionId) =>
    set((state) => {
      const next = { ...state.streams };
      delete next[sessionId];
      return { streams: next };
    }),

  applySSEFrame: (sessionId, frame) =>
    set((state) => {
      const cur = state.streams[sessionId] ?? emptyStreamState();
      const eventType = frame.event;
      const data = frame.data;

      // Ephemeral streaming deltas (no seq)
      if (eventType === "agent.message_delta") {
        const delta = String((data.payload as Record<string, unknown> | undefined)?.delta ?? "");
        return {
          streams: {
            ...state.streams,
            [sessionId]: { ...cur, streamingText: cur.streamingText + delta },
          },
        };
      }

      if (eventType === "agent.thinking_delta") {
        const delta = String((data.payload as Record<string, unknown> | undefined)?.delta ?? "");
        return {
          streams: {
            ...state.streams,
            [sessionId]: { ...cur, streamingThinking: cur.streamingThinking + delta },
          },
        };
      }

      if (eventType === "agent.message_snapshot") {
        const payload = (data.payload ?? {}) as Record<string, unknown>;
        return {
          streams: {
            ...state.streams,
            [sessionId]: {
              ...cur,
              streamingText: String(payload.content ?? ""),
              streamingThinking: String(payload.thinking ?? ""),
            },
          },
        };
      }

      if (eventType === "agent.tool_output_delta") {
        const payload = (data.payload ?? {}) as Record<string, unknown>;
        const toolUseId = String(payload.tool_use_id ?? "");
        const delta = String(payload.delta ?? "");
        if (!toolUseId) return state;
        return {
          streams: {
            ...state.streams,
            [sessionId]: {
              ...cur,
              liveToolOutputs: {
                ...cur.liveToolOutputs,
                [toolUseId]: (cur.liveToolOutputs[toolUseId] ?? "") + delta,
              },
            },
          },
        };
      }

      if (eventType === "session.compaction_status") {
        const payload = (data.payload ?? {}) as Record<string, unknown>;
        const active = Boolean(payload.active);
        const trigger =
          active && typeof payload.trigger === "string"
            ? (payload.trigger as CompactionStatusState["trigger"])
            : undefined;
        const attempt =
          active && typeof payload.attempt === "number" ? payload.attempt : undefined;
        return {
          streams: {
            ...state.streams,
            [sessionId]: {
              ...cur,
              compactionStatus: {
                active,
                blocking: active ? Boolean(payload.blocking) : false,
                ...(trigger ? { trigger } : {}),
                ...(attempt !== undefined ? { attempt } : {}),
              },
            },
          },
        };
      }

      if (eventType === "memory.distillation_status") {
        const payload = (data.payload ?? {}) as Record<string, unknown>;
        return {
          streams: {
            ...state.streams,
            [sessionId]: {
              ...cur,
              distilling: Boolean(payload.active),
            },
          },
        };
      }

      // Persisted event (has seq)
      const seq = Number(data.seq ?? frame.id ?? 0);
      if (!seq || cur.seenSeqs.has(seq)) return state;

      const persisted: PersistedEventRecord = {
        id: String(data.id ?? `seq-${seq}`),
        session_id: String(data.session_id ?? sessionId),
        thread_id: String(data.thread_id ?? sessionId),
        seq,
        type: String(data.type ?? eventType),
        payload: (data.payload ?? {}) as Record<string, unknown>,
        request_id: data.request_id ? String(data.request_id) : null,
        created_at: Number(data.created_at ?? Date.now()),
      };

      const nextSeen = new Set(cur.seenSeqs);
      nextSeen.add(seq);
      const nextEvents = [...cur.events, persisted].sort((a, b) => a.seq - b.seq);
      const nextLastSeq = Math.max(cur.lastSeq, seq);

      let streamingText = cur.streamingText;
      let streamingThinking = cur.streamingThinking;
      let sessionStatus = cur.sessionStatus;
      let sandboxStatus = cur.sandboxStatus;
      let todos = cur.todos;
      let hasTodoEvents = cur.hasTodoEvents;
      const liveToolOutputs = { ...cur.liveToolOutputs };
      const resolvedInteractions = { ...cur.resolvedInteractions };
      const resolvedProposals = { ...cur.resolvedProposals };
      const revertedAutoLogs = { ...cur.revertedAutoLogs };

      if (persisted.type === "agent.message") {
        streamingText = "";
        streamingThinking = "";
      } else if (persisted.type === "agent.thinking") {
        streamingThinking = "";
      } else if (persisted.type === "agent.tool_result") {
        const tid = String(persisted.payload.tool_use_id ?? "");
        if (tid) {
          delete liveToolOutputs[tid];
          resolvedInteractions[tid] = true;
        }
      } else if (
        persisted.type === "user.custom_tool_result" ||
        persisted.type === "user.tool_confirmation"
      ) {
        const tid = String(persisted.payload.tool_use_id ?? "");
        if (tid) resolvedInteractions[tid] = true;
      } else if (persisted.type === "session.status_running") {
        sessionStatus = "running";
      } else if (persisted.type === "session.status_idle") {
        sessionStatus = "idle";
        streamingText = "";
        streamingThinking = "";
      } else if (persisted.type === "session.status_waiting_input") {
        sessionStatus = "waiting_input";
      } else if (persisted.type === "session.status_archived") {
        sessionStatus = "archived";
      } else if (persisted.type === "sandbox.status_changed") {
        const nextSb = String(persisted.payload.sandbox_status ?? "") as SandboxStatus;
        if (nextSb) sandboxStatus = nextSb;
      } else if (persisted.type === "session.todos_updated") {
        if (Array.isArray(persisted.payload.items)) {
          // Replay events in seq order: only update if this is the latest todos event
          const isLatest =
            nextEvents
              .filter((e) => e.type === "session.todos_updated")
              .at(-1)?.seq === persisted.seq;
          if (isLatest) {
            todos = persisted.payload.items as TodoItem[];
            hasTodoEvents = true;
          }
        }
      } else if (persisted.type === "memory.proposal_resolved") {
        const pid = String(persisted.payload.proposal_id ?? "");
        const st = String(persisted.payload.status ?? "approved");
        if (pid) resolvedProposals[pid] = st;
      } else if (persisted.type === "memory.auto_reverted") {
        const lid = String(persisted.payload.auto_log_id ?? "");
        if (lid) revertedAutoLogs[lid] = true;
      }

      return {
        streams: {
          ...state.streams,
          [sessionId]: {
            ...cur,
            events: nextEvents,
            seenSeqs: nextSeen,
            lastSeq: nextLastSeq,
            streamingText,
            streamingThinking,
            liveToolOutputs,
            sessionStatus,
            sandboxStatus,
            resolvedInteractions,
            resolvedProposals,
            revertedAutoLogs,
            todos,
            hasTodoEvents,
          },
        },
      };
    }),
}));
