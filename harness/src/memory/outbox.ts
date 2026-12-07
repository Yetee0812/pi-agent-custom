import type { MemoryRepository } from "../store/memory-repository.js";
import type { MemoryServiceClient } from "./client.js";

export interface OutboxFlushSummary {
  processed: number;
  synced: number;
  failed: number;
}

/**
 * Transactional Outbox worker that reliably syncs confirmed SQLite ledger mutations
 * and L0 revocations to `memory-service` (Graphiti + FalkorDB) with exponential backoff.
 */
export class MemorySyncOutboxWorker {
  private timer: NodeJS.Timeout | null = null;
  private inflight: Promise<OutboxFlushSummary> | null = null;
  private rerunRequested = false;

  constructor(
    private readonly memoryRepo: MemoryRepository,
    private readonly client: MemoryServiceClient,
    private readonly opts?: {
      pollIntervalMs?: number;
      maxAttempts?: number;
      baseBackoffMs?: number;
    },
  ) {}

  start(): void {
    if (this.timer || !this.client.isEnabled()) return;
    const interval = this.opts?.pollIntervalMs ?? 5_000;
    this.timer = setInterval(() => {
      void this.flushOnce().catch(() => {});
    }, interval);
    this.timer.unref();
  }

  stop(): void {
    if (this.timer) {
      clearInterval(this.timer);
      this.timer = null;
    }
  }

  async flushOnce(now?: number): Promise<OutboxFlushSummary> {
    if (!this.client.isEnabled()) {
      return { processed: 0, synced: 0, failed: 0 };
    }
    if (this.inflight) {
      this.rerunRequested = true;
      await this.inflight;
      return this.flushOnce(now);
    }

    const run = this.drainBatch(now ?? Date.now());
    this.inflight = run;
    try {
      const first = await run;
      if (this.rerunRequested) {
        this.rerunRequested = false;
        const second = await this.drainBatch(now ?? Date.now());
        return {
          processed: first.processed + second.processed,
          synced: first.synced + second.synced,
          failed: first.failed + second.failed,
        };
      }
      return first;
    } finally {
      this.inflight = null;
    }
  }

  private async drainBatch(now: number): Promise<OutboxFlushSummary> {
    let processed = 0;
    let synced = 0;
    let failed = 0;

    const due = await this.memoryRepo.listDueOutbox(now, 20);
    if (due.length === 0) return { processed: 0, synced: 0, failed: 0 };

    const roster = await this.memoryRepo.buildEntityRoster();

    for (const item of due) {
      processed++;
      try {
        if (item.op_type === "upsert_episode" || item.op_type === "sync_entity") {
          const p = item.payload;
          const res = await this.client.addEpisode({
            name: String(p.name ?? `outbox:${item.id}`),
            body: (p.body as string | Record<string, unknown>) ?? p,
            type: (p.type as "message" | "text" | "json") ?? "json",
            source_description: String(p.source_description ?? "sqlite_outbox"),
            reference_time:
              typeof p.reference_time === "string"
                ? p.reference_time
                : new Date(item.created_at).toISOString(),
            entity_roster: roster,
          });

          if (res.episode_uuid) {
            if (p.record_kind === "fact" && typeof p.record_id === "string" && p.record_id) {
              await this.memoryRepo.setFactGraphitiEpisodeId(p.record_id, res.episode_uuid);
            } else if (
              p.record_kind === "episode" &&
              typeof p.record_id === "string" &&
              p.record_id
            ) {
              await this.memoryRepo.setEpisodeGraphitiEpisodeId(p.record_id, res.episode_uuid);
            } else if (typeof p.auto_log_id === "string" && p.auto_log_id) {
              await this.memoryRepo.updateAutoLogEpisodeId(p.auto_log_id, res.episode_uuid);
            }
          }
        } else if (item.op_type === "delete_episode") {
          const episodeUuid = String(item.payload.episode_uuid ?? "");
          if (episodeUuid) {
            await this.client.deleteEpisode(episodeUuid);
          }
        }

        await this.memoryRepo.markOutboxSynced(item.id);
        synced++;
      } catch (err) {
        failed++;
        const msg = err instanceof Error ? err.message : String(err);
        await this.memoryRepo.markOutboxRetryOrFailed(
          item.id,
          msg,
          this.opts?.maxAttempts ?? 10,
          this.opts?.baseBackoffMs ?? 5_000,
        );
      }
    }

    return { processed, synced, failed };
  }
}
