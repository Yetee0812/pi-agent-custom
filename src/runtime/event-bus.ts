import type { EphemeralEventRecord, PersistedEventRecord } from "../store/types.js";

export type StreamEnvelope =
  | { persisted: true; event: PersistedEventRecord }
  | { persisted: false; event: EphemeralEventRecord };

export type SessionStreamListener = (envelope: StreamEnvelope) => void;

export interface InFlightMessageSnapshot {
  text: string;
  thinking: string;
  updated_at: number;
}

export interface InFlightCompactionStatus {
  active: boolean;
  blocking: boolean;
  trigger?: "manual" | "threshold" | "overflow";
  attempt?: number;
  updated_at: number;
}

/**
 * In-memory pub/sub for SSE subscribers plus current in-flight generation & compaction snapshots
 * (used to send `agent.message_snapshot` / `session.compaction_status` on SSE reconnect).
 */
export class SessionEventBus {
  private readonly listeners = new Map<string, Set<SessionStreamListener>>();
  private readonly snapshots = new Map<string, InFlightMessageSnapshot>();
  private readonly compactionStatuses = new Map<string, InFlightCompactionStatus>();

  subscribe(sessionId: string, listener: SessionStreamListener): () => void {
    let set = this.listeners.get(sessionId);
    if (!set) {
      set = new Set();
      this.listeners.set(sessionId, set);
    }
    set.add(listener);
    return () => {
      set?.delete(listener);
      if (set && set.size === 0) this.listeners.delete(sessionId);
    };
  }

  publishPersisted(event: PersistedEventRecord): void {
    const set = this.listeners.get(event.session_id);
    if (!set || set.size === 0) return;
    const env: StreamEnvelope = { persisted: true, event };
    for (const listener of set) {
      try {
        listener(env);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  publishEphemeral(event: EphemeralEventRecord): void {
    const set = this.listeners.get(event.session_id);
    if (!set || set.size === 0) return;
    const env: StreamEnvelope = { persisted: false, event };
    for (const listener of set) {
      try {
        listener(env);
      } catch {
        // ignore subscriber errors
      }
    }
  }

  setInFlightSnapshot(sessionId: string, snapshot: InFlightMessageSnapshot | null): void {
    if (!snapshot || (!snapshot.text && !snapshot.thinking)) {
      this.snapshots.delete(sessionId);
    } else {
      this.snapshots.set(sessionId, snapshot);
    }
  }

  getInFlightSnapshot(sessionId: string): InFlightMessageSnapshot | undefined {
    return this.snapshots.get(sessionId);
  }

  setCompactionStatus(sessionId: string, status: InFlightCompactionStatus | null): void {
    if (!status || !status.active) {
      this.compactionStatuses.delete(sessionId);
    } else {
      this.compactionStatuses.set(sessionId, status);
    }
  }

  getCompactionStatus(sessionId: string): InFlightCompactionStatus | undefined {
    return this.compactionStatuses.get(sessionId);
  }
}
