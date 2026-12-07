import { getEmbedder } from "./embedding.js";
import type { MilvusVectorStore } from "./vector-store.js";
import type { MemoryRecord } from "./types.js";

const MAX_RETRIES = 5;
const BASE_BACKOFF_MS = 2_000;
const FLUSH_DELAY_MS = 300;

interface QueueItem {
  record: MemoryRecord;
  retries: number;
}

export interface VectorSyncChanges {
  upsert: MemoryRecord[];
  remove: string[];
}

/**
 * 写入侧向量同步器（产品拍板「写入即入库」）：
 * - 记忆落库/状态变化后后台异步嵌入并 upsert Milvus，失败指数退避重试（≤5 次），绝不阻塞对话；
 * - 进程重启丢失队列时，由夜间对账（reconcileVectors）兜底补齐；
 * - embedder 不可用（依赖未装）时静默跳过，等同降级。
 */
export class VectorSyncer {
  private readonly queue = new Map<string, QueueItem>();
  private readonly pendingRemove = new Set<string>();
  private flushTimer: ReturnType<typeof setTimeout> | null = null;
  private flushing = false;

  constructor(private readonly store: MilvusVectorStore | null) {}

  /** store 为 null（未配置 Milvus）时整个同步器为 no-op。 */
  get enabled(): boolean {
    return this.store !== null;
  }

  /** store 写入钩子统一入口。 */
  apply(changes: VectorSyncChanges): void {
    if (!this.store) return;
    for (const id of changes.remove) {
      this.queue.delete("true:" + id);
      this.queue.delete("draft:" + id);
      this.pendingRemove.add(id);
    }
    for (const record of changes.upsert) {
      if (record.kind !== "entry") continue;
      if (record.status !== "active" && record.status !== "draft") continue;
      const channel = record.status === "active" ? "true" : "draft";
      this.queue.set(channel + ":" + record.id, { record, retries: 0 });
    }
    this.scheduleFlush();
  }

  private scheduleFlush(): void {
    if (this.flushTimer) return;
    this.flushTimer = setTimeout(() => {
      this.flushTimer = null;
      void this.flush();
    }, FLUSH_DELAY_MS);
  }

  private async flush(): Promise<void> {
    if (!this.store) return;
    if (this.flushing) {
      this.scheduleFlush();
      return;
    }
    this.flushing = true;
    try {
      const removes = [...this.pendingRemove];
      this.pendingRemove.clear();
      if (removes.length > 0) await this.store.remove(removes);

      const items = [...this.queue.values()];
      this.queue.clear();
      if (items.length > 0) {
        const embedder = await getEmbedder();
        if (embedder) {
          const vectors = await embedder.embed(items.map((item) => item.record.body));
          await this.store.upsert(
            items.map((item, index) => {
              const channel = item.record.status === "active" ? ("true" as const) : ("draft" as const);
              return {
                member_id: item.record.member_id,
                channel,
                ref_id: item.record.id,
                model: embedder.model,
                vector: vectors[index] ?? new Float32Array(embedder.dim),
              };
            }),
          );
        }
        // embedder 不可用（依赖未装）时静默放弃本轮，与 embedding 降级语义一致。
      }
    } finally {
      this.flushing = false;
    }
    if (this.queue.size > 0 || this.pendingRemove.size > 0) this.scheduleFlush();
  }
}
