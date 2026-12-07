import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { DomainError } from "../runtime/service.js";
import { checkMemoryAccess } from "./access.js";
import { CareService } from "./care.js";
import { HealthStore } from "./health-store.js";
import { seedEntityAliases } from "./entity-alias-seed.js";
import { GatewayMergeAdvisor, GatewayQueryRewriter, GatewayRecallReranker } from "./llm-judge.js";
import { MemoryRepository } from "./repository.js";
import { MilvusVectorStore } from "./vector-store.js";
import { VectorSyncer } from "./vector-sync.js";
import { getEmbedder } from "./embedding.js";
import type {
  MemoryAccessCheckResult,
  MemoryAccessScope,
  MemoryFamily,
  MemoryHealthStatus,
  MemoryMatter,
  MemoryMember,
  MemoryOperator,
} from "./types.js";

export class MemoryService {
  readonly repo: MemoryRepository;
  readonly store: HealthStore;
  readonly care: CareService;
  readonly filesDir: string;
  /** Milvus 向量库（MILVUS_URI 未配置时为 undefined，整条向量链路降级为关键词通道）。 */
  readonly vectors: MilvusVectorStore | undefined;

  constructor(db: NodeSqliteDatabase, opts?: { filesDir?: string }) {
    this.repo = new MemoryRepository(db);
    this.store = new HealthStore(db);
    this.filesDir = opts?.filesDir ?? path.join(os.tmpdir(), "pa-memory-files");
    fs.mkdirSync(this.filesDir, { recursive: true });
    // Milvus 向量库（产品拍板）：配置了 MILVUS_URI 才启用；未配置时整条向量链路降级为关键词通道。
    this.vectors = process.env.MILVUS_URI
      ? new MilvusVectorStore({
          uri: process.env.MILVUS_URI,
          collection: process.env.MILVUS_COLLECTION ?? "pa_memory_vectors",
          dimension: Number(process.env.MILVUS_DIM ?? 512),
        })
      : undefined;
    if (this.vectors) {
      const syncer = new VectorSyncer(this.vectors);
      this.store.onRecordsChanged = (changes) => syncer.apply(changes);
    }
    this.care = new CareService({
      repo: this.repo,
      health: this.store,
      filesDir: this.filesDir,
      vectors: this.vectors,
      assertAccess: (scope) => this.assertAccess(scope),
      // 弱召回改写器（方案 §6.1 第 7 步）：配置了公司网关 LLM 才启用。
      rewriter: process.env.DEEPSEEK_API_KEY ? new GatewayQueryRewriter() : undefined,
      // 召回重排器（条件触发）+ 疑似同一人复核器：同样依赖公司网关 LLM。
      reranker: process.env.DEEPSEEK_API_KEY ? new GatewayRecallReranker() : undefined,
      mergeAdvisor: process.env.DEEPSEEK_API_KEY ? new GatewayMergeAdvisor() : undefined,
    });
    // FTS 全量重建（对已有库补索引，异步不阻塞启动）+ 别名种子灌入（幂等）。
    this.store.queueFtsRebuild();
    void seedEntityAliases(this.store).catch(() => {});
  }

  /**
   * 写入侧语义候选预筛（冲突判定方案 B）：新事实 embed 后搜同成员 active 向量，
   * 把时间窗外的久远相关记忆拉进冲突判定候选集。任何失败返回空数组，
   * 调用方降级纯时间窗，不阻塞落库。
   */
  async semanticCandidates(input: {
    member_id: string;
    text: string;
    top_k: number;
  }): Promise<Array<{ ref_id: string; score: number }>> {
    if (!this.vectors) return [];
    const embedder = await getEmbedder();
    if (!embedder) return [];
    const [vec] = await embedder.embed([input.text]);
    if (!vec) return [];
    try {
      return await this.vectors.search({
        member_id: input.member_id,
        channel: "true",
        vector: vec,
        top_k: input.top_k,
      });
    } catch {
      return [];
    }
  }

  health(): Promise<MemoryHealthStatus> {
    return this.repo.health();
  }

  createOperator(displayName: string): Promise<MemoryOperator> {
    return this.repo.createOperator(displayName);
  }

  createFamily(name: string): Promise<MemoryFamily> {
    return this.repo.createFamily(name);
  }

  async grantFamilyAccess(operatorId: string, familyId: string): Promise<void> {
    const op = await this.repo.getOperator(operatorId);
    if (!op) throw new DomainError(404, "OPERATOR_NOT_FOUND", "操作者不存在");
    const fam = await this.repo.getFamily(familyId);
    if (!fam) throw new DomainError(404, "FAMILY_NOT_FOUND", "家庭不存在");
    await this.repo.grantFamilyAccess(operatorId, familyId);
  }

  async createMember(familyId: string, name: string): Promise<MemoryMember> {
    const fam = await this.repo.getFamily(familyId);
    if (!fam) throw new DomainError(404, "FAMILY_NOT_FOUND", "家庭不存在");
    return this.repo.createMember({ family_id: familyId, name });
  }

  async createMatter(
    familyId: string,
    memberId: string,
    title: string,
  ): Promise<MemoryMatter> {
    const member = await this.repo.getMember(memberId);
    if (!member) throw new DomainError(404, "MEMBER_NOT_FOUND", "家人不存在");
    if (member.family_id !== familyId) {
      throw new DomainError(400, "MEMBER_FAMILY_MISMATCH", "家人不属于该家庭");
    }
    return this.repo.createMatter({
      family_id: familyId,
      member_id: memberId,
      title,
    });
  }

  checkAccess(scope: MemoryAccessScope): Promise<MemoryAccessCheckResult> {
    return checkMemoryAccess(this.repo, scope);
  }

  /** 后续写入/召回前调用：不允许则抛 DomainError 403 */
  async assertAccess(scope: MemoryAccessScope): Promise<void> {
    const result = await this.checkAccess(scope);
    if (!result.allowed) {
      throw new DomainError(403, result.code, result.message);
    }
  }
}
