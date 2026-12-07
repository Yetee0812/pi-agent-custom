import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { newId } from "../store/repositories.js";
import { ftsMatchQuery, segmentForFts } from "./fts.js";
import type { VectorSyncChanges } from "./vector-sync.js";
import type {
  AgentSessionScope,
  DeliverySnapshot,
  LabItem,
  LabItemInput,
  MatterDetail,
  MatterPin,
  MatterQuestion,
  MergeSuggestion,
  MemberProfile,
  MemoryFile,
  MemoryRecord,
  QuestionStatus,
  RecordKind,
  RecordStatus,
  SourceType,
  WikiPage,
} from "./types.js";

type RecordRow = Omit<MemoryRecord, "file_id" | "question_id" | "supersedes_id" | "confirmed_by" | "valid_at"> & {
  file_id: string | null;
  question_id: string | null;
  supersedes_id: string | null;
  confirmed_by: string | null;
  valid_at: number | null;
  invalid_at: number | null;
};

export class HealthStore {
  /** FTS5 状态：首次使用时探测一次；建虚拟表失败则永久降级为子串匹配。 */
  private ftsState: "unknown" | "ok" | "failed" = "unknown";
  /** FTS 写入串行队列：DELETE+INSERT 成对执行，避免并发交错。 */
  private ftsQueue: Promise<void> = Promise.resolve();

  constructor(private readonly db: NodeSqliteDatabase) {}

  private async ensureFtsTable(): Promise<boolean> {
    if (this.ftsState === "ok") return true;
    if (this.ftsState === "failed") return false;
    try {
      await this.db.exec(
        `CREATE VIRTUAL TABLE IF NOT EXISTS mem_records_fts USING fts5(id UNINDEXED, body)`,
      );
      this.ftsState = "ok";
      return true;
    } catch {
      this.ftsState = "failed";
      return false;
    }
  }

  private ftsEnqueue(task: () => Promise<void>): void {
    this.ftsQueue = this.ftsQueue.then(task).catch(() => {});
  }

  /** FTS 单条同步：active/draft 进索引，superseded 移出（失效不留索引）。 */
  private ftsUpsert(record: Pick<MemoryRecord, "id" | "body" | "status" | "kind">): void {
    this.ftsEnqueue(async () => {
      if (!(await this.ensureFtsTable())) return;
      await this.db.run(`DELETE FROM mem_records_fts WHERE id = ?`, record.id);
      if (record.kind === "entry" && (record.status === "active" || record.status === "draft")) {
        await this.db.run(
          `INSERT INTO mem_records_fts (id, body) VALUES (?, ?)`,
          record.id,
          segmentForFts(record.body),
        );
      }
    });
  }

  private ftsRemove(ids: string[]): void {
    this.ftsEnqueue(async () => {
      if (!(await this.ensureFtsTable())) return;
      for (const id of ids) {
        await this.db.run(`DELETE FROM mem_records_fts WHERE id = ?`, id);
      }
    });
  }

  /** 启动时全量重建 FTS 索引（对已有库补索引）；异步执行，不阻塞启动。 */
  queueFtsRebuild(): void {
    this.ftsEnqueue(async () => {
      if (!(await this.ensureFtsTable())) return;
      await this.db.exec(`DELETE FROM mem_records_fts`);
      const rows = await this.db.all<{ id: string; body: string }>(
        `SELECT id, body FROM mem_records WHERE kind = 'entry' AND status IN ('active', 'draft')`,
      );
      for (const row of rows) {
        await this.db.run(
          `INSERT INTO mem_records_fts (id, body) VALUES (?, ?)`,
          row.id,
          segmentForFts(row.body),
        );
      }
    });
  }

  /** FTS 关键词检索：返回记录 ID（bm25 序）；不可用时返回空，调用方降级子串通道。 */
  async searchFts(query: string, limit = 30): Promise<string[]> {
    if (!(await this.ensureFtsTable())) return [];
    const match = ftsMatchQuery(query);
    if (!match) return [];
    try {
      const rows = await this.db.all<{ id: string }>(
        `SELECT id FROM mem_records_fts WHERE mem_records_fts MATCH ? ORDER BY bm25(mem_records_fts) LIMIT ?`,
        match,
        limit,
      );
      return rows.map((row) => row.id);
    } catch {
      return [];
    }
  }

  /** 向量同步钩子（方案「写入即入库」）：MemoryService 注入 VectorSyncer；写操作后通知，不参与事务。 */
  onRecordsChanged: ((changes: VectorSyncChanges) => void) | null = null;

  private notify(changes: VectorSyncChanges): void {
    try {
      this.onRecordsChanged?.(changes);
    } catch {
      // 钩子异常不影响主链路；同步失败由重试队列与夜间对账兜底。
    }
  }

  async getMemberProfile(id: string): Promise<MemberProfile | null> {
    const row = await this.db.get<MemberProfile>(
      `SELECT id, family_id, name, relation, profile, merged_into, allergies, chronic, taboo, medications, created_at
       FROM mem_members WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async listFamilyIds(): Promise<Array<{ id: string }>> {
    return this.db.all<{ id: string }>(`SELECT id FROM mem_families ORDER BY created_at`);
  }

  async listMembers(familyId: string): Promise<MemberProfile[]> {
    return this.db.all<MemberProfile>(
      `SELECT id, family_id, name, relation, profile, merged_into, allergies, chronic, taboo, medications, created_at FROM mem_members
       WHERE family_id = ? AND merged_into IS NULL ORDER BY created_at`,
      familyId,
    );
  }

  async setProfile(memberId: string, profile: string): Promise<void> {
    await this.db.run(`UPDATE mem_members SET profile = ? WHERE id = ?`, profile, memberId);
  }

  /** L3 第一层关键槽（方案 §1-6）：档案页手填，视同确认，直接生效。 */
  async setMemberSlots(
    memberId: string,
    patch: { allergies?: string; chronic?: string; taboo?: string; medications?: string },
  ): Promise<void> {
    const current = await this.getMemberProfile(memberId);
    if (!current) return;
    await this.db.run(
      `UPDATE mem_members SET allergies = ?, chronic = ?, taboo = ?, medications = ? WHERE id = ?`,
      patch.allergies ?? current.allergies,
      patch.chronic ?? current.chronic,
      patch.taboo ?? current.taboo,
      patch.medications ?? current.medications,
      memberId,
    );
  }

  async getMatterDetail(id: string): Promise<MatterDetail | null> {
    const row = await this.db.get<MatterDetail>(
      `SELECT id, family_id, member_id, title, goal, waiting, next_step, revisit_at, created_at
       FROM mem_matters WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async listMatters(familyId: string, memberId?: string): Promise<MatterDetail[]> {
    if (memberId) {
      return this.db.all<MatterDetail>(
        `SELECT id, family_id, member_id, title, goal, waiting, next_step, revisit_at, created_at
         FROM mem_matters WHERE family_id = ? AND member_id = ? ORDER BY created_at DESC`,
        familyId,
        memberId,
      );
    }
    return this.db.all<MatterDetail>(
      `SELECT id, family_id, member_id, title, goal, waiting, next_step, revisit_at, created_at
       FROM mem_matters WHERE family_id = ? ORDER BY created_at DESC`,
      familyId,
    );
  }

  async updateMatter(
    id: string,
    patch: { goal?: string; waiting?: string; next_step?: string; revisit_at?: number | null; title?: string },
  ): Promise<void> {
    const current = await this.getMatterDetail(id);
    if (!current) return;
    await this.db.run(
      `UPDATE mem_matters SET title = ?, goal = ?, waiting = ?, next_step = ?, revisit_at = ? WHERE id = ?`,
      patch.title ?? current.title,
      patch.goal ?? current.goal,
      patch.waiting ?? current.waiting,
      patch.next_step ?? current.next_step,
      patch.revisit_at === undefined ? current.revisit_at : patch.revisit_at,
      id,
    );
  }

  async insertFile(input: {
    family_id: string;
    member_id: string;
    filename: string;
    mime: string;
    storage_path: string;
  }): Promise<MemoryFile> {
    const row: MemoryFile = {
      id: newId("mfil"),
      family_id: input.family_id,
      member_id: input.member_id,
      filename: input.filename,
      mime: input.mime,
      storage_path: input.storage_path,
      created_at: Date.now(),
    };
    await this.db.run(
      `INSERT INTO mem_files (id, family_id, member_id, filename, mime, storage_path, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.family_id,
      row.member_id,
      row.filename,
      row.mime,
      row.storage_path,
      row.created_at,
    );
    return row;
  }

  async getFile(id: string): Promise<MemoryFile | null> {
    const row = await this.db.get<MemoryFile>(
      `SELECT id, family_id, member_id, filename, mime, storage_path, created_at FROM mem_files WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async insertRecord(input: {
    family_id: string;
    member_id: string;
    source_type: SourceType;
    status: RecordStatus;
    kind?: RecordKind;
    body: string;
    file_id?: string | null;
    question_id?: string | null;
    supersedes_id?: string | null;
    confirmed_by?: string | null;
    valid_at?: number | null;
    matter_ids?: string[];
  }): Promise<MemoryRecord> {
    const row: MemoryRecord = {
      id: newId("mrec"),
      family_id: input.family_id,
      member_id: input.member_id,
      source_type: input.source_type,
      status: input.status,
      kind: input.kind ?? "entry",
      body: input.body,
      file_id: input.file_id ?? null,
      question_id: input.question_id ?? null,
      supersedes_id: input.supersedes_id ?? null,
      confirmed_by: input.confirmed_by ?? null,
      valid_at: input.valid_at ?? null,
      invalid_at: null,
      created_at: Date.now(),
    };
    await this.db.run(
      `INSERT INTO mem_records (
        id, family_id, member_id, source_type, status, kind, body, file_id, question_id,
        supersedes_id, confirmed_by, valid_at, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.family_id,
      row.member_id,
      row.source_type,
      row.status,
      row.kind,
      row.body,
      row.file_id,
      row.question_id,
      row.supersedes_id,
      row.confirmed_by,
      row.valid_at,
      row.created_at,
    );
    for (const matterId of input.matter_ids ?? []) {
      await this.db.run(
        `INSERT OR IGNORE INTO mem_record_matters (record_id, matter_id) VALUES (?, ?)`,
        row.id,
        matterId,
      );
    }
    this.notify({ upsert: [row], remove: [] });
    this.ftsUpsert(row);
    return row;
  }

  async getRecord(id: string): Promise<MemoryRecord | null> {
    const row = await this.db.get<RecordRow>(
      `SELECT id, family_id, member_id, source_type, status, kind, body, file_id, question_id,
              supersedes_id, confirmed_by, valid_at, invalid_at, created_at
       FROM mem_records WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async setRecordStatus(id: string, status: RecordStatus, confirmedBy?: string | null): Promise<void> {
    await this.db.run(
      `UPDATE mem_records SET status = ?, confirmed_by = COALESCE(?, confirmed_by) WHERE id = ?`,
      status,
      confirmedBy ?? null,
      id,
    );
    const row = await this.getRecord(id);
    if (!row || row.kind !== "entry") return;
    this.ftsUpsert(row);
    if (status === "active" || status === "draft") {
      this.notify({ upsert: [row], remove: [] });
    } else {
      this.notify({ upsert: [], remove: [id] });
    }
  }

  /**
   * 批量作废旧结论并写 supersedes 边（方案 §5.1，双时态）。
   * 新条先生效、再在同一事务里作废旧条：中途失败最多留下双 active，
   * 可由夜间任务兜底；反过来「先作废后插入」失败会丢真值。
   * oldRecordIdsAsc 按创建时间升序，最后一条作为新条的 supersedes_id 指针。
   */
  async applySupersedeBatch(newRecordId: string, oldRecordIdsAsc: string[], invalidAt: number): Promise<void> {
    if (oldRecordIdsAsc.length === 0) return;
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      for (const oldId of oldRecordIdsAsc) {
        await tx.run(
          `UPDATE mem_records SET status = 'superseded', invalid_at = ? WHERE id = ?`,
          invalidAt,
          oldId,
        );
        await tx.run(
          `INSERT OR IGNORE INTO mem_record_edges (src_id, dst_id, kind, created_at)
           VALUES (?, ?, 'supersedes', ?)`,
          newRecordId,
          oldId,
          now,
        );
      }
      const latestOldId = oldRecordIdsAsc[oldRecordIdsAsc.length - 1];
      if (latestOldId) {
        await tx.run(`UPDATE mem_records SET supersedes_id = ? WHERE id = ?`, latestOldId, newRecordId);
      }
    });
    const newRecord = await this.getRecord(newRecordId);
    if (newRecord && newRecord.kind === "entry") {
      this.notify({ upsert: [newRecord], remove: oldRecordIdsAsc });
      this.ftsUpsert(newRecord);
    } else {
      this.notify({ upsert: [], remove: oldRecordIdsAsc });
    }
    this.ftsRemove(oldRecordIdsAsc);
  }

  async setRecordSupersedes(recordId: string, supersedesId: string): Promise<void> {
    await this.db.run(
      `UPDATE mem_records SET supersedes_id = ? WHERE id = ?`,
      supersedesId,
      recordId,
    );
  }

  /** 单条软作废（方案 §9 revoke）：无替代新条，历史仍可查。 */
  async revokeRecord(recordId: string, revokedAt: number): Promise<void> {
    await this.db.run(
      `UPDATE mem_records SET status = 'superseded', invalid_at = ? WHERE id = ?`,
      revokedAt,
      recordId,
    );
    this.notify({ upsert: [], remove: [recordId] });
    this.ftsRemove([recordId]);
  }

  /** 草稿治理（方案 §7）：过期未确认草稿自动作废（历史可查），防止待核实噪声墙。 */
  async expireStaleDrafts(cutoff: number, expiredAt: number): Promise<number> {
    const rows = await this.db.all<{ id: string }>(
      `SELECT id FROM mem_records WHERE status = 'draft' AND created_at < ?`,
      cutoff,
    );
    const count = rows.length;
    const row = await this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM mem_records WHERE status = 'draft' AND created_at < ?`,
      cutoff,
    );
    if (count === 0) return 0;
    await this.db.run(
      `UPDATE mem_records SET status = 'superseded', invalid_at = ?
       WHERE status = 'draft' AND created_at < ?`,
      expiredAt,
      cutoff,
    );
    this.notify({ upsert: [], remove: rows.map((r) => r.id) });
    this.ftsRemove(rows.map((r) => r.id));
    return count;
  }

  async listRecords(input: {
    member_id: string;
    matter_id?: string;
    /** 事项过滤时额外包含"未归档到任何事项"的记录：合并/无事项会话写入的记录立即可召回。 */
    include_unassigned?: boolean;
    source_type?: SourceType;
    status?: RecordStatus;
    include_superseded?: boolean;
    created_from?: number;
    created_to?: number;
  }): Promise<MemoryRecord[]> {
    const where = ["r.member_id = ?"];
    const params: Array<string | number> = [input.member_id];
    if (input.matter_id) {
      if (input.include_unassigned) {
        where.push(
          `(r.id IN (SELECT record_id FROM mem_record_matters WHERE matter_id = ?) OR r.id NOT IN (SELECT record_id FROM mem_record_matters))`,
        );
      } else {
        where.push(`r.id IN (SELECT record_id FROM mem_record_matters WHERE matter_id = ?)`);
      }
      params.push(input.matter_id);
    }
    if (input.source_type) {
      where.push("r.source_type = ?");
      params.push(input.source_type);
    }
    if (input.status) {
      where.push("r.status = ?");
      params.push(input.status);
    } else if (!input.include_superseded) {
      where.push(`r.status != 'superseded'`);
    }
    if (input.created_from != null) {
      where.push("r.created_at >= ?");
      params.push(input.created_from);
    }
    if (input.created_to != null) {
      where.push("r.created_at < ?");
      params.push(input.created_to);
    }
    return this.db.all<MemoryRecord>(
      `SELECT r.id, r.family_id, r.member_id, r.source_type, r.status, r.kind, r.body, r.file_id,
              r.question_id, r.supersedes_id, r.confirmed_by, r.valid_at, r.invalid_at, r.created_at
       FROM mem_records r
       WHERE ${where.join(" AND ")}
       ORDER BY r.created_at DESC`,
      ...params,
    );
  }

  async listMatterIds(recordId: string): Promise<string[]> {
    const rows = await this.db.all<{ matter_id: string }>(
      `SELECT matter_id FROM mem_record_matters WHERE record_id = ?`,
      recordId,
    );
    return rows.map((r) => r.matter_id);
  }

  /** 去重合并时把重复草稿的事项链接并进保留草稿。 */
  async linkRecordMatters(recordId: string, matterIds: string[]): Promise<void> {
    for (const matterId of matterIds) {
      await this.db.run(
        `INSERT OR IGNORE INTO mem_record_matters (record_id, matter_id) VALUES (?, ?)`,
        recordId,
        matterId,
      );
    }
  }

  async insertLabs(recordId: string, memberId: string, items: LabItemInput[]): Promise<LabItem[]> {
    const now = Date.now();
    const rows: LabItem[] = [];
    for (const item of items) {
      const row: LabItem = {
        id: newId("mlb"),
        record_id: recordId,
        member_id: memberId,
        item_name: item.item_name.trim(),
        value_text: item.value_text?.trim() ?? "",
        unit: item.unit?.trim() ?? "",
        ref_range: item.ref_range?.trim() ?? "",
        observed_at: item.observed_at ?? null,
        certainty: item.certainty,
        created_at: now,
      };
      await this.db.run(
        `INSERT INTO mem_lab_items (
          id, record_id, member_id, item_name, value_text, unit, ref_range, observed_at, certainty, created_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        row.id,
        row.record_id,
        row.member_id,
        row.item_name,
        row.value_text,
        row.unit,
        row.ref_range,
        row.observed_at,
        row.certainty,
        row.created_at,
      );
      rows.push(row);
    }
    return rows;
  }

  async listLabs(input: { member_id: string; record_id?: string; matter_id?: string }): Promise<LabItem[]> {
    const where = ["l.member_id = ?"];
    const params: string[] = [input.member_id];
    if (input.record_id) {
      where.push("l.record_id = ?");
      params.push(input.record_id);
    }
    if (input.matter_id) {
      where.push(`l.record_id IN (SELECT record_id FROM mem_record_matters WHERE matter_id = ?)`);
      params.push(input.matter_id);
    }
    return this.db.all<LabItem>(
      `SELECT l.id, l.record_id, l.member_id, l.item_name, l.value_text, l.unit, l.ref_range,
              l.observed_at, l.certainty, l.created_at
       FROM mem_lab_items l
       WHERE ${where.join(" AND ")}
       ORDER BY l.observed_at, l.created_at`,
      ...params,
    );
  }

  async markLabsDetermined(recordId: string): Promise<void> {
    await this.db.run(`UPDATE mem_lab_items SET certainty = 'determined' WHERE record_id = ?`, recordId);
  }

  async insertQuestion(input: {
    matter_id: string;
    family_id: string;
    member_id: string;
    text: string;
  }): Promise<MatterQuestion> {
    const row: MatterQuestion = {
      id: newId("mq"),
      matter_id: input.matter_id,
      family_id: input.family_id,
      member_id: input.member_id,
      text: input.text.trim(),
      status: "open",
      created_at: Date.now(),
    };
    await this.db.run(
      `INSERT INTO mem_questions (id, matter_id, family_id, member_id, text, status, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.matter_id,
      row.family_id,
      row.member_id,
      row.text,
      row.status,
      row.created_at,
    );
    return row;
  }

  async getQuestion(id: string): Promise<MatterQuestion | null> {
    const row = await this.db.get<MatterQuestion>(
      `SELECT id, matter_id, family_id, member_id, text, status, created_at FROM mem_questions WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async listQuestions(matterId: string): Promise<MatterQuestion[]> {
    return this.db.all<MatterQuestion>(
      `SELECT id, matter_id, family_id, member_id, text, status, created_at
       FROM mem_questions WHERE matter_id = ? ORDER BY created_at`,
      matterId,
    );
  }

  async setQuestionStatus(id: string, status: QuestionStatus): Promise<void> {
    await this.db.run(`UPDATE mem_questions SET status = ? WHERE id = ?`, status, id);
  }

  async insertSnapshot(input: {
    matter_id: string;
    family_id: string;
    member_id: string;
    operator_id: string;
    pin: MatterPin;
    question: string;
    file_ids: string[];
  }): Promise<DeliverySnapshot> {
    const row: DeliverySnapshot = {
      id: newId("msnap"),
      matter_id: input.matter_id,
      family_id: input.family_id,
      member_id: input.member_id,
      operator_id: input.operator_id,
      pin: input.pin,
      question: input.question,
      file_ids: input.file_ids,
      created_at: Date.now(),
    };
    await this.db.run(
      `INSERT INTO mem_snapshots (
        id, matter_id, family_id, member_id, operator_id, pin_json, question, file_ids_json, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.matter_id,
      row.family_id,
      row.member_id,
      row.operator_id,
      JSON.stringify(row.pin),
      row.question,
      JSON.stringify(row.file_ids),
      row.created_at,
    );
    return row;
  }

  async listSnapshots(matterId: string): Promise<DeliverySnapshot[]> {
    const rows = await this.db.all<{
      id: string;
      matter_id: string;
      family_id: string;
      member_id: string;
      operator_id: string;
      pin_json: string;
      question: string;
      file_ids_json: string;
      created_at: number;
    }>(
      `SELECT id, matter_id, family_id, member_id, operator_id, pin_json, question, file_ids_json, created_at
       FROM mem_snapshots WHERE matter_id = ? ORDER BY created_at DESC`,
      matterId,
    );
    return rows.map((row) => ({
      id: row.id,
      matter_id: row.matter_id,
      family_id: row.family_id,
      member_id: row.member_id,
      operator_id: row.operator_id,
      pin: JSON.parse(row.pin_json) as MatterPin,
      question: row.question,
      file_ids: JSON.parse(row.file_ids_json) as string[],
      created_at: row.created_at,
    }));
  }

  async getJobDate(job: string): Promise<string | null> {
    const row = await this.db.get<{ last_date: string }>(
      `SELECT last_date FROM mem_job_runs WHERE job = ?`,
      job,
    );
    return row?.last_date ?? null;
  }

  async setJobDate(job: string, lastDate: string, ranAt: number): Promise<void> {
    await this.db.run(
      `INSERT INTO mem_job_runs (job, last_date, ran_at) VALUES (?, ?, ?)
       ON CONFLICT(job) DO UPDATE SET last_date = excluded.last_date, ran_at = excluded.ran_at`,
      job,
      lastDate,
      ranAt,
    );
  }

  async fileIdsForMatter(matterId: string): Promise<string[]> {
    const rows = await this.db.all<{ file_id: string }>(
      `SELECT DISTINCT r.file_id AS file_id
       FROM mem_records r
       JOIN mem_record_matters rm ON rm.record_id = r.id
       WHERE rm.matter_id = ? AND r.file_id IS NOT NULL AND r.status != 'superseded'`,
      matterId,
    );
    return rows.map((r) => r.file_id);
  }

  /** 图边只存 ID（方案 §3）：supersedes / same_metric / related。写入幂等。 */
  async insertEdge(srcId: string, dstId: string, kind: string): Promise<void> {
    await this.db.run(
      `INSERT OR IGNORE INTO mem_record_edges (src_id, dst_id, kind, created_at)
       VALUES (?, ?, ?, ?)`,
      srcId,
      dstId,
      kind,
      Date.now(),
    );
  }

  async listEdgesForRecord(recordId: string): Promise<Array<{ src_id: string; dst_id: string; kind: string }>> {
    return this.db.all(
      `SELECT src_id, dst_id, kind FROM mem_record_edges WHERE src_id = ? OR dst_id = ?`,
      recordId,
      recordId,
    );
  }

  /** supersedes 链的后继：谁替代了这条记录。 */
  async getSuccessorRecord(recordId: string): Promise<MemoryRecord | null> {
    const row = await this.db.get<RecordRow>(
      `SELECT id, family_id, member_id, source_type, status, kind, body, file_id, question_id,
              supersedes_id, confirmed_by, valid_at, invalid_at, created_at
       FROM mem_records WHERE supersedes_id = ? ORDER BY created_at LIMIT 1`,
      recordId,
    );
    return row ?? null;
  }

  async listLabsByRecord(recordId: string): Promise<LabItem[]> {
    return this.db.all<LabItem>(
      `SELECT id, record_id, member_id, item_name, value_text, unit, ref_range,
              observed_at, certainty, created_at
       FROM mem_lab_items WHERE record_id = ? ORDER BY created_at`,
      recordId,
    );
  }

  async deleteLab(labId: string): Promise<void> {
    await this.db.run(`DELETE FROM mem_lab_items WHERE id = ?`, labId);
  }

  async addAlias(memberId: string, familyId: string, alias: string): Promise<void> {
    await this.db.run(
      `INSERT OR IGNORE INTO mem_member_aliases (member_id, family_id, alias, created_at)
       VALUES (?, ?, ?, ?)`,
      memberId,
      familyId,
      alias,
      Date.now(),
    );
  }

  async listAliases(memberId: string): Promise<string[]> {
    const rows = await this.db.all<{ alias: string }>(
      `SELECT alias FROM mem_member_aliases WHERE member_id = ? ORDER BY created_at`,
      memberId,
    );
    return rows.map((row) => row.alias);
  }

  async findMembersByName(familyId: string, name: string): Promise<MemberProfile[]> {
    return this.db.all<MemberProfile>(
      `SELECT id, family_id, name, profile, merged_into, allergies, chronic, taboo, medications, created_at FROM mem_members
       WHERE family_id = ? AND name = ? AND merged_into IS NULL ORDER BY created_at`,
      familyId,
      name,
    );
  }

  async findMembersByAlias(familyId: string, alias: string): Promise<MemberProfile[]> {
    return this.db.all<MemberProfile>(
      `SELECT m.id, m.family_id, m.name, m.relation, m.profile, m.merged_into, m.allergies, m.chronic, m.taboo, m.medications, m.created_at
       FROM mem_members m
       JOIN mem_member_aliases a ON a.member_id = m.id
       WHERE a.family_id = ? AND a.alias = ? AND m.merged_into IS NULL
       ORDER BY m.created_at`,
      familyId,
      alias,
    );
  }

  /**
   * 确认后的成员合并（方案 §5.2，禁止自动合并）：把 from 名下的事项、记录、
   * 检验、原件、问题、快照与别名全部搬到 to 名下，from 仅保留 merged_into 指针。
   */
  async mergeMemberData(fromId: string, toId: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      await tx.run(`UPDATE mem_matters SET member_id = ? WHERE member_id = ?`, toId, fromId);
      await tx.run(`UPDATE mem_records SET member_id = ? WHERE member_id = ?`, toId, fromId);
      await tx.run(`UPDATE mem_lab_items SET member_id = ? WHERE member_id = ?`, toId, fromId);
      await tx.run(`UPDATE mem_files SET member_id = ? WHERE member_id = ?`, toId, fromId);
      await tx.run(`UPDATE mem_questions SET member_id = ? WHERE member_id = ?`, toId, fromId);
      await tx.run(`UPDATE mem_snapshots SET member_id = ? WHERE member_id = ?`, toId, fromId);
      const aliases = await tx.all<{ alias: string; family_id: string }>(
        `SELECT alias, family_id FROM mem_member_aliases WHERE member_id = ?`,
        fromId,
      );
      const now = Date.now();
      for (const row of aliases) {
        await tx.run(
          `INSERT OR IGNORE INTO mem_member_aliases (member_id, family_id, alias, created_at)
           VALUES (?, ?, ?, ?)`,
          toId,
          row.family_id,
          row.alias,
          now,
        );
      }
      await tx.run(`DELETE FROM mem_member_aliases WHERE member_id = ?`, fromId);
      await tx.run(`UPDATE mem_members SET merged_into = ? WHERE id = ?`, toId, fromId);
    });
  }

  /** PA 对话会话与记忆范围的绑定（供会话工具做权限校验与上下文注入）。 */
  async upsertAgentSession(input: {
    session_id: string;
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id?: string | null;
  }): Promise<void> {
    const now = Date.now();
    await this.db.run(
      `INSERT OR IGNORE INTO mem_agent_sessions (session_id, operator_id, family_id, member_id, matter_id, created_at)
       VALUES (?, ?, ?, ?, ?, ?)`,
      input.session_id,
      input.operator_id,
      input.family_id,
      input.member_id,
      input.matter_id ?? null,
      now,
    );
    await this.db.run(
      `UPDATE mem_agent_sessions
       SET operator_id = ?, family_id = ?, member_id = ?, matter_id = ?
       WHERE session_id = ?`,
      input.operator_id,
      input.family_id,
      input.member_id,
      input.matter_id ?? null,
      input.session_id,
    );
  }

  async getAgentSession(sessionId: string): Promise<AgentSessionScope | null> {
    const row = await this.db.get<AgentSessionScope>(
      `SELECT session_id, operator_id, family_id, member_id, matter_id, created_at
       FROM mem_agent_sessions WHERE session_id = ?`,
      sessionId,
    );
    return row ?? null;
  }

  async listAgentSessions(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
    matter_id?: string | null;
  }): Promise<AgentSessionScope[]> {
    const where = [
      "operator_id = ?",
      "family_id = ?",
      "member_id = ?",
      input.matter_id ? "matter_id = ?" : "matter_id IS NULL",
    ];
    const params: string[] = [input.operator_id, input.family_id, input.member_id];
    if (input.matter_id) params.push(input.matter_id);
    return this.db.all<AgentSessionScope>(
      `SELECT session_id, operator_id, family_id, member_id, matter_id, created_at
       FROM mem_agent_sessions
       WHERE ${where.join(" AND ")}
       ORDER BY created_at DESC`,
      ...params,
    );
  }

  /** 成员下全部会话范围（不分事项，会话列表用），按创建时间倒序。 */
  async listMemberAgentSessions(input: {
    operator_id: string;
    family_id: string;
    member_id: string;
  }): Promise<AgentSessionScope[]> {
    return this.db.all<AgentSessionScope>(
      `SELECT session_id, operator_id, family_id, member_id, matter_id, created_at
       FROM mem_agent_sessions
       WHERE operator_id = ? AND family_id = ? AND member_id = ?
       ORDER BY created_at DESC`,
      input.operator_id,
      input.family_id,
      input.member_id,
    );
  }

  // ==================== L0 原始原料（方案 §2.1） ====================

  async insertL0Turn(input: {
    session_id?: string | null;
    conversation_id?: string | null;
    family_id: string;
    member_id: string;
    matter_id?: string | null;
    role: "user" | "assistant";
    text: string;
  }): Promise<void> {
    const row = {
      id: newId("ml0"),
      session_id: input.session_id ?? null,
      conversation_id: input.conversation_id ?? null,
      family_id: input.family_id,
      member_id: input.member_id,
      matter_id: input.matter_id ?? null,
      role: input.role,
      text: input.text,
      created_at: Date.now(),
    };
    await this.db.run(
      `INSERT INTO mem_l0_turns (
        id, session_id, conversation_id, family_id, member_id, matter_id, role, text, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      row.id,
      row.session_id,
      row.conversation_id,
      row.family_id,
      row.member_id,
      row.matter_id,
      row.role,
      row.text,
      row.created_at,
    );
  }

  async listL0Turns(memberId: string, limit = 50): Promise<Array<{ id: string; role: string; text: string; matter_id: string | null; created_at: number }>> {
    return this.db.all(
      `SELECT id, role, text, matter_id, created_at FROM mem_l0_turns
       WHERE member_id = ? ORDER BY created_at DESC LIMIT ?`,
      memberId,
      limit,
    );
  }

  /** L0 过期清理：原料保留期到了直接删（真值在 L1，删 L0 不丢事实）。 */
  async purgeL0Before(cutoff: number): Promise<number> {
    const row = await this.db.get<{ n: number }>(
      `SELECT COUNT(*) AS n FROM mem_l0_turns WHERE created_at < ?`,
      cutoff,
    );
    const count = row?.n ?? 0;
    if (count === 0) return 0;
    await this.db.run(`DELETE FROM mem_l0_turns WHERE created_at < ?`, cutoff);
    return count;
  }

  // 向量索引已迁移到 Milvus（vector-store.ts）：mem_vec_chunks 表保留但不再读写。

  /** 图扩边（方案 §6.1 第 5 步）：取与命中记录有边相连的全部边（ID 边，不含正文）。 */
  async listEdgesTouching(recordIds: string[]): Promise<Array<{ src_id: string; dst_id: string; kind: string }>> {
    if (recordIds.length === 0) return [];
    const placeholders = recordIds.map(() => "?").join(", ");
    return this.db.all(
      `SELECT src_id, dst_id, kind FROM mem_record_edges
       WHERE src_id IN (${placeholders}) OR dst_id IN (${placeholders})`,
      ...recordIds,
      ...recordIds,
    );
  }

  async listFilesByMember(memberId: string): Promise<MemoryFile[]> {
    return this.db.all(
      `SELECT id, family_id, member_id, filename, mime, storage_path, created_at
       FROM mem_files WHERE member_id = ? ORDER BY created_at DESC`,
      memberId,
    );
  }

  // ==================== 文档式记忆（LLM Wiki） ====================

  private static wikiColumns = `id, family_id, member_id, slug, title, summary, content, source_file_id, revision, created_at, updated_at`;

  private async getWikiPageById(id: string): Promise<WikiPage | null> {
    return ((await this.db.get<WikiPage>(
      `SELECT ${HealthStore.wikiColumns} FROM mem_wiki_pages WHERE id = ?`,
      id,
    )) ?? null);
  }

  /** 写文档页：新 slug 建页（revision=1），已有 slug 追加 revision，不覆盖历史。 */
  async upsertWikiPage(input: {
    family_id: string;
    member_id: string | null;
    slug: string;
    title: string;
    summary: string;
    content: string;
    source_file_id: string | null;
  }): Promise<{ page: WikiPage; created: boolean }> {
    const now = Date.now();
    const existing = await this.db.get<{ id: string; revision: number }>(
      `SELECT id, revision FROM mem_wiki_pages
       WHERE family_id = ? AND ifnull(member_id, '') = ifnull(?, '') AND slug = ?`,
      input.family_id,
      input.member_id,
      input.slug,
    );
    if (!existing) {
      const page: WikiPage = {
        id: newId("wiki"),
        family_id: input.family_id,
        member_id: input.member_id,
        slug: input.slug,
        title: input.title,
        summary: input.summary,
        content: input.content,
        source_file_id: input.source_file_id,
        revision: 1,
        created_at: now,
        updated_at: now,
      };
      await this.db.run(
        `INSERT INTO mem_wiki_pages (
           id, family_id, member_id, slug, title, summary, content, source_file_id, revision, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        page.id,
        page.family_id,
        page.member_id,
        page.slug,
        page.title,
        page.summary,
        page.content,
        page.source_file_id,
        page.revision,
        page.created_at,
        page.updated_at,
      );
      await this.db.run(
        `INSERT INTO mem_wiki_revisions (id, page_id, revision, title, summary, content, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?)`,
        newId("wrev"),
        page.id,
        1,
        input.title,
        input.summary,
        input.content,
        now,
      );
      return { page, created: true };
    }
    const revision = existing.revision + 1;
    await this.db.run(
      `UPDATE mem_wiki_pages
       SET title = ?, summary = ?, content = ?, source_file_id = ?, revision = ?, updated_at = ?
       WHERE id = ?`,
      input.title,
      input.summary,
      input.content,
      input.source_file_id,
      revision,
      now,
      existing.id,
    );
    await this.db.run(
      `INSERT INTO mem_wiki_revisions (id, page_id, revision, title, summary, content, created_at)
       VALUES (?, ?, ?, ?, ?, ?, ?)`,
      newId("wrev"),
      existing.id,
      revision,
      input.title,
      input.summary,
      input.content,
      now,
    );
    const page = (await this.getWikiPageById(existing.id))!;
    return { page, created: false };
  }

  /** 成员页 + 家庭级页（member_id 为 NULL 的是家庭级文档，如家族病史）。 */
  async listWikiPages(familyId: string, memberId: string, limit = 30): Promise<WikiPage[]> {
    return this.db.all<WikiPage>(
      `SELECT ${HealthStore.wikiColumns} FROM mem_wiki_pages
       WHERE family_id = ? AND (member_id = ? OR member_id IS NULL)
       ORDER BY updated_at DESC LIMIT ?`,
      familyId,
      memberId,
      limit,
    );
  }

  /** 按 slug 读页：先成员级，找不到再回退家庭级。 */
  async getWikiPageBySlug(familyId: string, memberId: string, slug: string): Promise<WikiPage | null> {
    const memberPage = await this.db.get<WikiPage>(
      `SELECT ${HealthStore.wikiColumns} FROM mem_wiki_pages
       WHERE family_id = ? AND member_id = ? AND slug = ?`,
      familyId,
      memberId,
      slug,
    );
    if (memberPage) return memberPage;
    return ((await this.db.get<WikiPage>(
      `SELECT ${HealthStore.wikiColumns} FROM mem_wiki_pages
       WHERE family_id = ? AND member_id IS NULL AND slug = ?`,
      familyId,
      slug,
    )) ?? null);
  }

  async listWikiRevisions(pageId: string, limit = 20): Promise<Array<{ revision: number; title: string; summary: string; content: string; created_at: number }>> {
    return this.db.all(
      `SELECT revision, title, summary, content, created_at FROM mem_wiki_revisions
       WHERE page_id = ? ORDER BY revision DESC LIMIT ?`,
      pageId,
      limit,
    );
  }

  // ==================== 领域实体别名（药物/病症） ====================

  async insertEntityAliasIfMissing(kind: string, alias: string, canonical: string): Promise<void> {
    await this.db.run(
      `INSERT OR IGNORE INTO mem_entity_aliases (kind, alias, canonical, source, created_at)
       VALUES (?, ?, ?, 'seed', ?)`,
      kind,
      alias.trim(),
      canonical.trim(),
      Date.now(),
    );
  }

  async upsertEntityAlias(input: { kind: string; alias: string; canonical: string; source: string }): Promise<void> {
    await this.db.run(
      `INSERT INTO mem_entity_aliases (kind, alias, canonical, source, created_at)
       VALUES (?, ?, ?, ?, ?)
       ON CONFLICT(kind, alias) DO UPDATE SET canonical = excluded.canonical, source = excluded.source`,
      input.kind,
      input.alias.trim(),
      input.canonical.trim(),
      input.source,
      Date.now(),
    );
  }

  async listEntityAliases(): Promise<Array<{ kind: string; alias: string; canonical: string; source: string }>> {
    return this.db.all(`SELECT kind, alias, canonical, source FROM mem_entity_aliases`);
  }

  // ==================== 疑似同一人合并建议 ====================

  private static mergeSuggestionColumns =
    `id, family_id, member_a_id, member_b_id, score, reason, status, created_at, updated_at`;

  /** 落建议：同对已有记录（含已驳回）则不动，避免反复提示；member id 按字典序归一对。 */
  async insertMergeSuggestionIfMissing(input: {
    family_id: string;
    member_a_id: string;
    member_b_id: string;
    score: number | null;
    reason: string;
  }): Promise<{ created: boolean; row: MergeSuggestion | null }> {
    const pair = [input.member_a_id, input.member_b_id].sort();
    const a = pair[0]!;
    const b = pair[1]!;
    const existing = await this.db.get<MergeSuggestion>(
      `SELECT ${HealthStore.mergeSuggestionColumns} FROM mem_member_merge_suggestions
       WHERE family_id = ? AND member_a_id = ? AND member_b_id = ?`,
      input.family_id,
      a,
      b,
    );
    if (existing) return { created: false, row: existing ?? null };
    const now = Date.now();
    const id = newId("msug");
    await this.db.run(
      `INSERT INTO mem_member_merge_suggestions
         (id, family_id, member_a_id, member_b_id, score, reason, status, created_at, updated_at)
       VALUES (?, ?, ?, ?, ?, ?, 'pending', ?, ?)`,
      id,
      input.family_id,
      a,
      b,
      input.score,
      input.reason,
      now,
      now,
    );
    const row = await this.db.get<MergeSuggestion>(
      `SELECT ${HealthStore.mergeSuggestionColumns} FROM mem_member_merge_suggestions WHERE id = ?`,
      id,
    );
    return { created: true, row: row ?? null };
  }

  async updateMergeSuggestion(
    id: string,
    patch: { score?: number | null; reason?: string; status?: "pending" | "dismissed" | "merged" },
  ): Promise<void> {
    const current = await this.db.get<MergeSuggestion>(
      `SELECT ${HealthStore.mergeSuggestionColumns} FROM mem_member_merge_suggestions WHERE id = ?`,
      id,
    );
    if (!current) return;
    await this.db.run(
      `UPDATE mem_member_merge_suggestions
       SET score = ?, reason = ?, status = ?, updated_at = ?
       WHERE id = ?`,
      patch.score !== undefined ? patch.score : current.score,
      patch.reason !== undefined ? patch.reason : current.reason,
      patch.status !== undefined ? patch.status : current.status,
      Date.now(),
      id,
    );
  }

  async listPendingMergeSuggestions(familyId: string, memberId?: string): Promise<MergeSuggestion[]> {
    if (memberId) {
      return this.db.all<MergeSuggestion>(
        `SELECT ${HealthStore.mergeSuggestionColumns} FROM mem_member_merge_suggestions
         WHERE family_id = ? AND status = 'pending' AND (member_a_id = ? OR member_b_id = ?)
         ORDER BY created_at DESC`,
        familyId,
        memberId,
        memberId,
      );
    }
    return this.db.all<MergeSuggestion>(
      `SELECT ${HealthStore.mergeSuggestionColumns} FROM mem_member_merge_suggestions
       WHERE family_id = ? AND status = 'pending'
       ORDER BY created_at DESC`,
      familyId,
    );
  }

  async getMergeSuggestion(id: string): Promise<MergeSuggestion | null> {
    return ((await this.db.get<MergeSuggestion>(
      `SELECT ${HealthStore.mergeSuggestionColumns} FROM mem_member_merge_suggestions WHERE id = ?`,
      id,
    )) ?? null);
  }

  /** 合并完成后把涉及源/目标成员的待确认建议标记为 merged，不再出现在档案页。 */
  async markMergeSuggestionsMergedFor(familyId: string, memberIds: string[]): Promise<void> {
    for (const memberId of memberIds) {
      await this.db.run(
        `UPDATE mem_member_merge_suggestions
         SET status = 'merged', updated_at = ?
         WHERE family_id = ? AND status = 'pending' AND (member_a_id = ? OR member_b_id = ?)`,
        Date.now(),
        familyId,
        memberId,
        memberId,
      );
    }
  }
}
