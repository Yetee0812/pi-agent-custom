import { ConsistencyLevelEnum, DataType, MilvusClient } from "@zilliz/milvus2-sdk-node";

/**
 * 向量检索端口（方案 §6.1）：care.ts 只依赖此接口，具体实现可以是 Milvus 或空实现。
 * 语义：按成员 + 通道隔离的 TopK 相似检索；任何失败都不抛出，返回空（召回自动降级关键词通道）。
 */
export interface VectorSearchPort {
  search(input: {
    member_id: string;
    channel: VectorChannel;
    vector: Float32Array;
    top_k: number;
  }): Promise<Array<{ ref_id: string; score: number }>>;
}

/** 向量通道：true=已确认记忆，draft=草稿，wiki=文档式记忆（LLM Wiki）。 */
export type VectorChannel = "true" | "draft" | "wiki";

export interface VectorUpsertPoint {
  member_id: string;
  channel: VectorChannel;
  ref_id: string;
  model: string;
  vector: Float32Array;
}

export interface MilvusVectorStoreOptions {
  uri: string;
  collection: string;
  dimension: number;
}

const DEGRADED_COOLDOWN_MS = 30_000;

/**
 * Milvus 向量库（产品拍板「真·向量库」）：standalone 单机部署。
 * - collection 主键 id = "{channel}:{ref_id}"，member_id 为分区键 → 检索物理按成员隔离；
 * - 连接失败/查询失败进入降级冷却（30s），期间 search 直接返回空，恢复后自动重连；
 * - 不抛异常：向量层故障绝不影响对话主链路。
 */
export class MilvusVectorStore implements VectorSearchPort {
  private readonly collection: string;
  private readonly dimension: number;
  private client: MilvusClient | null = null;
  private clientReady: Promise<MilvusClient | null> | null = null;
  private degradedUntil = 0;
  private collectionReady = false;

  constructor(private readonly opts: MilvusVectorStoreOptions) {
    this.collection = opts.collection;
    this.dimension = opts.dimension;
  }

  /** 懒建连接 + 建 collection；失败返回 null 并进入降级冷却。 */
  private async getClient(): Promise<MilvusClient | null> {
    if (Date.now() < this.degradedUntil) return null;
    if (!this.clientReady) {
      this.clientReady = (async () => {
        try {
          const client = new MilvusClient({ address: this.opts.uri.replace(/^https?:\/\//, ""), logLevel: "warn" });
          await this.ensureCollection(client);
          return client;
        } catch {
          this.degradedUntil = Date.now() + DEGRADED_COOLDOWN_MS;
          this.clientReady = null;
          return null;
        }
      })();
    }
    return this.clientReady;
  }

  private async ensureCollection(client: MilvusClient): Promise<void> {
    if (this.collectionReady) return;
    const existed = await client.hasCollection({ collection_name: this.collection });
    if (existed.value !== true) {
      await client.createCollection({
        collection_name: this.collection,
        fields: [
          { name: "id", data_type: DataType.VarChar, is_primary_key: true, max_length: 96 },
          { name: "vector", data_type: DataType.FloatVector, dim: this.dimension },
          { name: "member_id", data_type: DataType.VarChar, max_length: 64, is_partition_key: true },
          { name: "channel", data_type: DataType.VarChar, max_length: 8 },
          { name: "ref_id", data_type: DataType.VarChar, max_length: 64 },
          { name: "model", data_type: DataType.VarChar, max_length: 128 },
        ],
      });
      await client.createIndex({
        collection_name: this.collection,
        field_name: "vector",
        index_type: "AUTOINDEX",
        metric_type: "COSINE",
      });
      await client.loadCollection({ collection_name: this.collection });
    } else {
      const state = await client.getLoadState({ collection_name: this.collection });
      if (state.state !== "LoadStateLoaded") {
        await client.loadCollection({ collection_name: this.collection });
      }
    }
    this.collectionReady = true;
  }

  private markDegraded(): void {
    this.degradedUntil = Date.now() + DEGRADED_COOLDOWN_MS;
    this.clientReady = null;
  }

  async upsert(points: VectorUpsertPoint[]): Promise<void> {
    if (points.length === 0) return;
    const client = await this.getClient();
    if (!client) return;
    try {
      const data = points.map((point) => ({
        id: `${point.channel}:${point.ref_id}`,
        vector: Array.from(point.vector),
        member_id: point.member_id,
        channel: point.channel,
        ref_id: point.ref_id,
        model: point.model,
      }));
      await client.upsert({ collection_name: this.collection, data });
    } catch {
      this.markDegraded();
    }
  }

  async remove(refIds: string[]): Promise<void> {
    if (refIds.length === 0) return;
    const client = await this.getClient();
    if (!client) return;
    try {
      const quoted = refIds.map((id) => `"${id}"`).join(",");
      await client.delete({ collection_name: this.collection, filter: `ref_id in [${quoted}]` });
    } catch {
      this.markDegraded();
    }
  }

  async search(input: {
    member_id: string;
    channel: VectorChannel;
    vector: Float32Array;
    top_k: number;
  }): Promise<Array<{ ref_id: string; score: number }>> {
    const client = await this.getClient();
    if (!client) return [];
    try {
      const result = await client.search({
        collection_name: this.collection,
        data: [Array.from(input.vector)],
        limit: input.top_k,
        filter: `member_id == "${input.member_id}" and channel == "${input.channel}"`,
        output_fields: ["ref_id"],
        // 写入即入库的产品语义要求「落库后立即 recall 可见」；Milvus 默认
        // Bounded 一致性存在写后读不到的窗口，显式用强一致读。
        consistency_level: ConsistencyLevelEnum.Strong,
      });
      const rows = (result.results ?? []) as Array<{ ref_id?: string; score?: number; distance?: number }>;
      return rows
        .filter((row) => typeof row.ref_id === "string")
        .map((row) => ({
          ref_id: row.ref_id as string,
          score: typeof row.score === "number" ? row.score : typeof row.distance === "number" ? row.distance : 0,
        }));
    } catch {
      this.markDegraded();
      return [];
    }
  }

  /** 对账用：取某成员在向量库里的全部 ref_id（含通道）。 */
  async listRefs(member_id: string): Promise<Array<{ ref_id: string; channel: string }>> {
    const client = await this.getClient();
    if (!client) return [];
    try {
      const result = await client.query({
        collection_name: this.collection,
        filter: `member_id == "${member_id}"`,
        output_fields: ["ref_id", "channel"],
        limit: 16384,
        consistency_level: ConsistencyLevelEnum.Strong,
      });
      const rows = (result.data ?? []) as Array<{ ref_id?: string; channel?: string }>;
      return rows
        .filter((row) => typeof row.ref_id === "string")
        .map((row) => ({ ref_id: row.ref_id as string, channel: row.channel ?? "" }));
    } catch {
      this.markDegraded();
      return [];
    }
  }
}
