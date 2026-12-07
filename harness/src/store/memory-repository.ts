import crypto from "node:crypto";
import type { SqliteValue } from "@earendil-works/chord/sqlite";
import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { newId } from "./repositories.js";
import type {
  MemoryAutoLogRecord,
  MemoryAutoLogStatus,
  MemoryDistillationCursorRecord,
  MemoryDomain,
  MemoryDreamingAction,
  MemoryDreamingRunRecord,
  MemoryDreamingRunStatus,
  MemoryDreamingStats,
  MemoryDreamingTrigger,
  MemoryEntityRecord,
  MemoryEntityType,
  MemoryEpisodeRecord,
  MemoryFactRecord,
  MemoryFactStatus,
  MemoryFtsMatch,
  MemoryMemberDossier,
  MemoryMetricRecord,
  MemoryMetricSeriesResult,
  MemoryOrigin,
  MemoryOutboxOpType,
  MemoryOutboxStatus,
  MemoryProposalAction,
  MemoryProposalKind,
  MemoryProposalRecord,
  MemoryProposalRiskLevel,
  MemoryProposalStatus,
  MemoryRelationRecord,
  MemoryReminderRecord,
  MemoryReminderStatus,
  MemoryScribeJobRecord,
  MemoryScribeJobResult,
  MemoryScribeJobStatus,
  MemoryScribeTrigger,
  MemorySyncOutboxRecord,
} from "./types.js";

function normalizeFingerprintToken(raw: unknown): string {
  return String(raw ?? "")
    .trim()
    .toLowerCase()
    .replace(/[\s　]+/g, " ")
    .replace(/[，。！？、；：""''（）【】()\[\],.!?;:'"-]+/g, "");
}

/**
 * Computes a deterministic semantic deduplication fingerprint for a memory proposal:
 * `sha256(kind | domain | entity_id_or_member | canonical_key_and_value)`
 */
export function computeProposalFingerprint(input: {
  kind: MemoryProposalKind;
  domain: string;
  target_entity_id?: string | null;
  title?: string;
  summary?: string;
  proposed_payload?: Record<string, unknown>;
  explicit_fingerprint?: string | null;
}): string {
  if (input.explicit_fingerprint && input.explicit_fingerprint.trim().length > 0) {
    return input.explicit_fingerprint.trim();
  }
  const payload = input.proposed_payload ?? {};
  const entityKey = normalizeFingerprintToken(
    input.target_entity_id ||
      payload.entity_id ||
      payload.entity_name ||
      payload.canonical_name ||
      "household",
  );

  let canonicalPart = "";
  if (
    typeof payload.trend_metric_key === "string" &&
    typeof payload.latest_measured_at === "string"
  ) {
    canonicalPart = `trend:${normalizeFingerprintToken(payload.trend_metric_key)}|${payload.latest_measured_at.slice(0, 10)}`;
  } else if (input.kind === "fact") {
    const keyPart =
      typeof payload.fact_key === "string" && payload.fact_key.trim()
        ? normalizeFingerprintToken(payload.fact_key)
        : normalizeFingerprintToken(input.summary || input.title);
    const valuePart = normalizeFingerprintToken(
      payload.dosage ?? payload.value ?? input.summary ?? input.title,
    );
    canonicalPart = `${keyPart}|${valuePart}`;
  } else if (input.kind === "metric") {
    const metricKey = normalizeFingerprintToken(payload.metric_key || input.title);
    const measuredAt = String(payload.measured_at ?? "").slice(0, 10);
    const valueNum = Number(payload.value_num ?? payload.value ?? 0);
    canonicalPart = `${metricKey}|${measuredAt}|${Number.isFinite(valueNum) ? valueNum : 0}`;
  } else if (input.kind === "reminder") {
    const titlePart = normalizeFingerprintToken(input.title || input.summary);
    const dueAt = String(payload.due_at ?? "").slice(0, 10);
    canonicalPart = `${titlePart}|${dueAt}`;
  } else if (input.kind === "entity") {
    canonicalPart = normalizeFingerprintToken(
      payload.canonical_name || payload.display_label || input.title,
    );
  } else if (input.kind === "relation") {
    canonicalPart = `${normalizeFingerprintToken(payload.from_entity_id || entityKey)}|${normalizeFingerprintToken(payload.relation_type)}|${normalizeFingerprintToken(payload.to_entity_id)}`;
  } else {
    // episode
    const occurred = String(payload.occurred_at ?? "").slice(0, 10);
    canonicalPart = `${normalizeFingerprintToken(payload.event_type || "episode")}|${occurred}|${normalizeFingerprintToken(input.title || input.summary)}`;
  }

  const rawKey = `${input.kind}|${normalizeFingerprintToken(input.domain)}|${entityKey}|${canonicalPart}`;
  return crypto.createHash("sha256").update(rawKey).digest("hex").slice(0, 32);
}

function parseJsonObject(raw: string | null | undefined): Record<string, unknown> {
  if (!raw) return {};
  try {
    const parsed = JSON.parse(raw);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : {};
  } catch {
    return {};
  }
}

function parseJsonStringArray(raw: string | null | undefined): string[] {
  if (!raw) return [];
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed.map((v) => String(v)) : [];
  } catch {
    return [];
  }
}

function sanitizeFtsQuery(raw: string): string {
  const tokens = raw
    .trim()
    .replace(/["'()*:^~+-]/g, " ")
    .split(/\s+/)
    .filter((t) => t.length > 0);
  if (tokens.length === 0) return "";
  return tokens.map((t) => `"${t}"`).join(" OR ");
}

function computeNextRecurrenceDate(dueAt: string, rule: string | null): string | null {
  if (!rule) return null;
  const trimmed = rule.trim().toLowerCase();
  const datePart = dueAt.slice(0, 10);
  const parsed = new Date(`${datePart}T00:00:00Z`);
  if (Number.isNaN(parsed.getTime())) return null;

  if (trimmed === "yearly" || trimmed.includes("freq=yearly")) {
    parsed.setUTCFullYear(parsed.getUTCFullYear() + 1);
  } else if (trimmed === "monthly" || trimmed.includes("freq=monthly")) {
    parsed.setUTCMonth(parsed.getUTCMonth() + 1);
  } else if (trimmed === "weekly" || trimmed.includes("freq=weekly")) {
    parsed.setUTCDate(parsed.getUTCDate() + 7);
  } else {
    const everyDays = trimmed.match(/^every_(\d+)d$/);
    if (everyDays) {
      parsed.setUTCDate(parsed.getUTCDate() + Number(everyDays[1]));
    } else {
      return null;
    }
  }

  const nextDate = parsed.toISOString().slice(0, 10);
  return dueAt.length > 10 ? `${nextDate}${dueAt.slice(10)}` : nextDate;
}

function computeAbnormalFlag(
  value: number,
  refLow: number | null,
  refHigh: number | null,
  explicit?: "high" | "low" | "critical" | null,
): "high" | "low" | "critical" | null {
  if (explicit !== undefined) return explicit;
  if (refHigh !== null && value > refHigh) return "high";
  if (refLow !== null && value < refLow) return "low";
  return null;
}

export interface EntityRosterEntry {
  entity_id: string;
  entity_type: MemoryEntityType;
  canonical_name: string;
  display_label: string;
  aliases: string[];
}

export interface ResolveProposalResult {
  proposal: MemoryProposalRecord;
  applied?: {
    kind: MemoryProposalKind;
    record_id: string;
    superseded_id?: string | null;
    outbox_id?: string | null;
  };
}

export class MemoryRepository {
  constructor(private readonly db: NodeSqliteDatabase) {}

  // ==================== FTS5 Sync Helpers ====================

  private async upsertFts(
    exec: { run(sql: string, ...params: SqliteValue[]): Promise<unknown> },
    refType: "entity" | "fact" | "episode" | "reminder",
    refId: string,
    domain: string,
    title: string,
    body: string,
  ): Promise<void> {
    await exec.run(`DELETE FROM memory_fts WHERE ref_type = ? AND ref_id = ?`, refType, refId);
    await exec.run(
      `INSERT INTO memory_fts (ref_type, ref_id, domain, title, body) VALUES (?, ?, ?, ?, ?)`,
      refType,
      refId,
      domain,
      title,
      body,
    );
  }

  private async deleteFts(
    exec: { run(sql: string, ...params: SqliteValue[]): Promise<unknown> },
    refType: "entity" | "fact" | "episode" | "reminder",
    refId: string,
  ): Promise<void> {
    await exec.run(`DELETE FROM memory_fts WHERE ref_type = ? AND ref_id = ?`, refType, refId);
  }

  async searchFts(query: string, opts?: { domain?: string; limit?: number }): Promise<MemoryFtsMatch[]> {
    const ftsQuery = sanitizeFtsQuery(query);
    if (!ftsQuery) return [];
    const limit = Math.min(Math.max(opts?.limit ?? 15, 1), 100);
    const params: SqliteValue[] = [ftsQuery];
    let domainClause = "";
    if (opts?.domain) {
      domainClause = " AND domain = ?";
      params.push(opts.domain);
    }
    params.push(limit);

    try {
      const rows = await this.db.all<{
        ref_type: "entity" | "fact" | "episode" | "reminder";
        ref_id: string;
        domain: string;
        title: string;
        body: string;
        rank: number;
      }>(
        `SELECT ref_type, ref_id, domain, title, body, bm25(memory_fts) AS rank
         FROM memory_fts
         WHERE memory_fts MATCH ?${domainClause}
         ORDER BY rank ASC
         LIMIT ?`,
        ...params,
      );
      if (rows.length > 0) return rows;
    } catch {
      // Fall through to LIKE fallback on malformed FTS token
    }

    // Substring fallback (important for CJK queries where unicode61 may not split compounds)
    const likePattern = `%${query.trim()}%`;
    const likeParams: SqliteValue[] = [likePattern, likePattern];
    let likeDomain = "";
    if (opts?.domain) {
      likeDomain = " AND domain = ?";
      likeParams.push(opts.domain);
    }
    likeParams.push(limit);
    const fallbackRows = await this.db.all<{
      ref_type: "entity" | "fact" | "episode" | "reminder";
      ref_id: string;
      domain: string;
      title: string;
      body: string;
    }>(
      `SELECT ref_type, ref_id, domain, title, body
       FROM memory_fts
       WHERE (title LIKE ? OR body LIKE ?)${likeDomain}
       LIMIT ?`,
      ...likeParams,
    );
    return fallbackRows.map((r, idx) => ({ ...r, rank: idx }));
  }

  // ==================== Entities & Aliases ====================

  private async attachAliases(
    rows: Array<{
      id: string;
      entity_type: MemoryEntityType;
      canonical_name: string;
      display_label: string;
      domain: string;
      core_summary: string;
      meta_json: string;
      archived: number;
      created_at: number;
      updated_at: number;
    }>,
  ): Promise<MemoryEntityRecord[]> {
    if (rows.length === 0) return [];
    const placeholders = rows.map(() => "?").join(", ");
    const aliasRows = await this.db.all<{ entity_id: string; alias: string; is_primary: number }>(
      `SELECT entity_id, alias, is_primary FROM memory_entity_aliases
       WHERE entity_id IN (${placeholders})
       ORDER BY is_primary DESC, alias ASC`,
      ...rows.map((r) => r.id),
    );
    const aliasMap = new Map<string, string[]>();
    for (const a of aliasRows) {
      const list = aliasMap.get(a.entity_id) ?? [];
      list.push(a.alias);
      aliasMap.set(a.entity_id, list);
    }
    return rows.map((r) => ({
      id: r.id,
      entity_type: r.entity_type,
      canonical_name: r.canonical_name,
      display_label: r.display_label,
      domain: r.domain as MemoryDomain,
      core_summary: r.core_summary,
      meta: parseJsonObject(r.meta_json),
      archived: Boolean(r.archived),
      aliases: aliasMap.get(r.id) ?? [],
      created_at: r.created_at,
      updated_at: r.updated_at,
    }));
  }

  async createEntity(input: {
    id?: string;
    entity_type: MemoryEntityType;
    canonical_name: string;
    display_label?: string;
    domain?: MemoryDomain;
    core_summary?: string;
    meta?: Record<string, unknown>;
    aliases?: string[];
  }): Promise<MemoryEntityRecord> {
    const now = Date.now();
    const id = input.id ?? newId("ent");
    const canonical = input.canonical_name.trim();
    const displayLabel = (input.display_label ?? canonical).trim();
    const domain = input.domain ?? "family_life";
    const coreSummary = input.core_summary ?? "";
    const meta = input.meta ?? {};

    const aliasSet = new Set<string>(
      [canonical, displayLabel, ...(input.aliases ?? [])]
        .map((s) => s.trim())
        .filter((s) => s.length > 0),
    );

    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO memory_entities (
          id, entity_type, canonical_name, display_label, domain, core_summary, meta_json, archived, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
        id,
        input.entity_type,
        canonical,
        displayLabel,
        domain,
        coreSummary,
        JSON.stringify(meta),
        now,
        now,
      );

      for (const alias of aliasSet) {
        await tx.run(
          `INSERT OR IGNORE INTO memory_entity_aliases (id, entity_id, alias, is_primary, created_at)
           VALUES (?, ?, ?, ?, ?)`,
          newId("als"),
          id,
          alias,
          alias === displayLabel ? 1 : 0,
          now,
        );
      }

      await this.upsertFts(
        tx,
        "entity",
        id,
        domain,
        `${canonical} (${displayLabel})`,
        [...aliasSet, coreSummary, JSON.stringify(meta)].filter(Boolean).join(" "),
      );
    });

    return (await this.getEntity(id))!;
  }

  async getEntity(id: string): Promise<MemoryEntityRecord | undefined> {
    const row = await this.db.get<{
      id: string;
      entity_type: MemoryEntityType;
      canonical_name: string;
      display_label: string;
      domain: string;
      core_summary: string;
      meta_json: string;
      archived: number;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_entities WHERE id = ?`, id);
    if (!row) return undefined;
    return (await this.attachAliases([row]))[0];
  }

  async listEntities(opts?: {
    entity_type?: MemoryEntityType;
    domain?: string;
    include_archived?: boolean;
  }): Promise<MemoryEntityRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (!opts?.include_archived) {
      clauses.push("archived = 0");
    }
    if (opts?.entity_type) {
      clauses.push("entity_type = ?");
      params.push(opts.entity_type);
    }
    if (opts?.domain) {
      clauses.push("domain = ?");
      params.push(opts.domain);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.all<{
      id: string;
      entity_type: MemoryEntityType;
      canonical_name: string;
      display_label: string;
      domain: string;
      core_summary: string;
      meta_json: string;
      archived: number;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_entities ${where} ORDER BY entity_type ASC, canonical_name ASC, id ASC`, ...params);
    return this.attachAliases(rows);
  }

  async updateEntity(
    id: string,
    patch: {
      canonical_name?: string;
      display_label?: string;
      domain?: MemoryDomain;
      core_summary?: string;
      meta?: Record<string, unknown>;
      archived?: boolean;
      aliases?: string[];
    },
  ): Promise<MemoryEntityRecord | undefined> {
    const existing = await this.getEntity(id);
    if (!existing) return undefined;
    const now = Date.now();
    const canonical = patch.canonical_name?.trim() || existing.canonical_name;
    const displayLabel = patch.display_label?.trim() || existing.display_label;
    const domain = patch.domain ?? existing.domain;
    const coreSummary = patch.core_summary ?? existing.core_summary;
    const meta = patch.meta !== undefined ? { ...existing.meta, ...patch.meta } : existing.meta;
    const archived = patch.archived ?? existing.archived;

    await this.db.transaction(async (tx) => {
      await tx.run(
        `UPDATE memory_entities
         SET canonical_name = ?, display_label = ?, domain = ?, core_summary = ?, meta_json = ?, archived = ?, updated_at = ?
         WHERE id = ?`,
        canonical,
        displayLabel,
        domain,
        coreSummary,
        JSON.stringify(meta),
        archived ? 1 : 0,
        now,
        id,
      );

      if (patch.aliases !== undefined) {
        const aliasSet = new Set<string>(
          [canonical, displayLabel, ...patch.aliases]
            .map((s) => s.trim())
            .filter((s) => s.length > 0),
        );
        await tx.run(`DELETE FROM memory_entity_aliases WHERE entity_id = ?`, id);
        for (const alias of aliasSet) {
          await tx.run(
            `INSERT OR IGNORE INTO memory_entity_aliases (id, entity_id, alias, is_primary, created_at)
             VALUES (?, ?, ?, ?, ?)`,
            newId("als"),
            id,
            alias,
            alias === displayLabel ? 1 : 0,
            now,
          );
        }
      }

      if (archived) {
        await this.deleteFts(tx, "entity", id);
      } else {
        const aliases = patch.aliases ?? existing.aliases;
        await this.upsertFts(
          tx,
          "entity",
          id,
          domain,
          `${canonical} (${displayLabel})`,
          [...aliases, coreSummary, JSON.stringify(meta)].filter(Boolean).join(" "),
        );
      }
    });

    return this.getEntity(id);
  }

  async addEntityAliases(entityId: string, aliases: string[]): Promise<MemoryEntityRecord | undefined> {
    const existing = await this.getEntity(entityId);
    if (!existing) return undefined;
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      for (const raw of aliases) {
        const alias = raw.trim();
        if (!alias) continue;
        await tx.run(
          `INSERT OR IGNORE INTO memory_entity_aliases (id, entity_id, alias, is_primary, created_at)
           VALUES (?, ?, ?, 0, ?)`,
          newId("als"),
          entityId,
          alias,
          now,
        );
      }
    });
    const updated = await this.getEntity(entityId);
    if (updated && !updated.archived) {
      await this.upsertFts(
        this.db,
        "entity",
        updated.id,
        updated.domain,
        `${updated.canonical_name} (${updated.display_label})`,
        [...updated.aliases, updated.core_summary, JSON.stringify(updated.meta)].filter(Boolean).join(" "),
      );
    }
    return updated;
  }

  async resolveEntityByNameOrAlias(nameOrAlias: string): Promise<MemoryEntityRecord | undefined> {
    const needle = nameOrAlias.trim();
    if (!needle) return undefined;
    const byId = await this.getEntity(needle);
    if (byId) return byId;

    const aliasHit = await this.db.get<{ entity_id: string }>(
      `SELECT a.entity_id
       FROM memory_entity_aliases a
       JOIN memory_entities e ON e.id = a.entity_id
       WHERE e.archived = 0 AND (a.alias = ? OR lower(a.alias) = lower(?))
       ORDER BY a.is_primary DESC
       LIMIT 1`,
      needle,
      needle,
    );
    if (aliasHit) return this.getEntity(aliasHit.entity_id);

    const exact = await this.db.get<{ id: string }>(
      `SELECT id FROM memory_entities
       WHERE archived = 0 AND (canonical_name = ? OR display_label = ?)
       LIMIT 1`,
      needle,
      needle,
    );
    return exact ? this.getEntity(exact.id) : undefined;
  }

  async buildEntityRoster(): Promise<EntityRosterEntry[]> {
    const entities = await this.listEntities();
    return entities.map((e) => ({
      entity_id: e.id,
      entity_type: e.entity_type,
      canonical_name: e.canonical_name,
      display_label: e.display_label,
      aliases: e.aliases,
    }));
  }

  // ==================== Relations ====================

  private mapRelation(row: {
    id: string;
    from_entity_id: string;
    relation_type: string;
    to_entity_id: string;
    status: "active" | "ended";
    valid_from: string | null;
    valid_until: string | null;
    meta_json: string;
    source_episode_id: string | null;
    created_at: number;
    updated_at: number;
  }): MemoryRelationRecord {
    return {
      id: row.id,
      from_entity_id: row.from_entity_id,
      relation_type: row.relation_type,
      to_entity_id: row.to_entity_id,
      status: row.status,
      valid_from: row.valid_from,
      valid_until: row.valid_until,
      meta: parseJsonObject(row.meta_json),
      source_episode_id: row.source_episode_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  async createRelation(input: {
    id?: string;
    from_entity_id: string;
    relation_type: string;
    to_entity_id: string;
    valid_from?: string | null;
    valid_until?: string | null;
    meta?: Record<string, unknown>;
    source_episode_id?: string | null;
  }): Promise<MemoryRelationRecord> {
    const now = Date.now();
    const id = input.id ?? newId("rel");
    await this.db.run(
      `INSERT INTO memory_relations (
        id, from_entity_id, relation_type, to_entity_id, status, valid_from, valid_until,
        meta_json, source_episode_id, created_at, updated_at
      ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, ?, ?, ?)`,
      id,
      input.from_entity_id,
      input.relation_type,
      input.to_entity_id,
      input.valid_from ?? null,
      input.valid_until ?? null,
      JSON.stringify(input.meta ?? {}),
      input.source_episode_id ?? null,
      now,
      now,
    );
    return (await this.getRelation(id))!;
  }

  async getRelation(id: string): Promise<MemoryRelationRecord | undefined> {
    const row = await this.db.get<{
      id: string;
      from_entity_id: string;
      relation_type: string;
      to_entity_id: string;
      status: "active" | "ended";
      valid_from: string | null;
      valid_until: string | null;
      meta_json: string;
      source_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_relations WHERE id = ?`, id);
    return row ? this.mapRelation(row) : undefined;
  }

  async listRelations(opts?: { entity_id?: string; status?: "active" | "ended" }): Promise<MemoryRelationRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.entity_id) {
      clauses.push("(from_entity_id = ? OR to_entity_id = ?)");
      params.push(opts.entity_id, opts.entity_id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.all<{
      id: string;
      from_entity_id: string;
      relation_type: string;
      to_entity_id: string;
      status: "active" | "ended";
      valid_from: string | null;
      valid_until: string | null;
      meta_json: string;
      source_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_relations ${where} ORDER BY relation_type ASC, id ASC`, ...params);
    return rows.map((r) => this.mapRelation(r));
  }

  async endRelation(id: string, validUntil?: string): Promise<MemoryRelationRecord | undefined> {
    const existing = await this.getRelation(id);
    if (!existing) return undefined;
    const now = Date.now();
    await this.db.run(
      `UPDATE memory_relations SET status = 'ended', valid_until = ?, updated_at = ? WHERE id = ?`,
      validUntil ?? new Date().toISOString().slice(0, 10),
      now,
      id,
    );
    return this.getRelation(id);
  }

  // ==================== Facts (Bi-Temporal & Redlines) ====================

  private mapFact(row: {
    id: string;
    entity_id: string;
    domain: string;
    category: string;
    fact_key: string;
    summary: string;
    payload_json: string;
    is_redline: number;
    status: MemoryFactStatus;
    superseded_by: string | null;
    valid_from: string | null;
    valid_until: string | null;
    source_session_id: string | null;
    source_file_ids_json: string;
    graphiti_episode_id: string | null;
    created_at: number;
    updated_at: number;
  }): MemoryFactRecord {
    return {
      id: row.id,
      entity_id: row.entity_id,
      domain: row.domain as MemoryDomain,
      category: row.category,
      fact_key: row.fact_key,
      summary: row.summary,
      payload: parseJsonObject(row.payload_json),
      is_redline: Boolean(row.is_redline),
      status: row.status,
      superseded_by: row.superseded_by,
      valid_from: row.valid_from,
      valid_until: row.valid_until,
      source_session_id: row.source_session_id,
      source_file_ids: parseJsonStringArray(row.source_file_ids_json),
      graphiti_episode_id: row.graphiti_episode_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  async upsertFact(input: {
    id?: string;
    entity_id: string;
    domain: MemoryDomain;
    category: string;
    fact_key: string;
    summary: string;
    payload?: Record<string, unknown>;
    is_redline?: boolean;
    valid_from?: string | null;
    valid_until?: string | null;
    source_session_id?: string | null;
    source_file_ids?: string[];
    graphiti_episode_id?: string | null;
  }): Promise<{ fact: MemoryFactRecord; superseded_id: string | null }> {
    const now = Date.now();
    const id = input.id ?? newId("fct");
    const validFrom = input.valid_from ?? new Date().toISOString().slice(0, 10);
    let supersededId: string | null = null;

    await this.db.transaction(async (tx) => {
      const existing = await tx.get<{ id: string }>(
        `SELECT id FROM memory_facts WHERE entity_id = ? AND fact_key = ? AND status = 'active' LIMIT 1`,
        input.entity_id,
        input.fact_key,
      );
      if (existing) {
        supersededId = existing.id;
        await tx.run(
          `UPDATE memory_facts
           SET status = 'superseded', superseded_by = ?, valid_until = COALESCE(valid_until, ?), updated_at = ?
           WHERE id = ?`,
          id,
          validFrom,
          now,
          existing.id,
        );
      }

      await tx.run(
        `INSERT INTO memory_facts (
          id, entity_id, domain, category, fact_key, summary, payload_json, is_redline,
          status, superseded_by, valid_from, valid_until, source_session_id,
          source_file_ids_json, graphiti_episode_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.entity_id,
        input.domain,
        input.category,
        input.fact_key,
        input.summary,
        JSON.stringify(input.payload ?? {}),
        input.is_redline ? 1 : 0,
        validFrom,
        input.valid_until ?? null,
        input.source_session_id ?? null,
        JSON.stringify(input.source_file_ids ?? []),
        input.graphiti_episode_id ?? null,
        now,
        now,
      );

      await this.upsertFts(
        tx,
        "fact",
        id,
        input.domain,
        `${input.category}: ${input.summary}`,
        [input.fact_key, input.summary, JSON.stringify(input.payload ?? {})].join(" "),
      );
    });

    return { fact: (await this.getFact(id))!, superseded_id: supersededId };
  }

  async retractFact(id: string, validUntil?: string): Promise<MemoryFactRecord | undefined> {
    const existing = await this.getFact(id);
    if (!existing) return undefined;
    const now = Date.now();
    await this.db.transaction(async (tx) => {
      await tx.run(
        `UPDATE memory_facts SET status = 'retracted', valid_until = COALESCE(valid_until, ?), updated_at = ? WHERE id = ?`,
        validUntil ?? new Date().toISOString().slice(0, 10),
        now,
        id,
      );
      await this.deleteFts(tx, "fact", id);
    });
    return this.getFact(id);
  }

  async getFact(id: string): Promise<MemoryFactRecord | undefined> {
    const row = await this.db.get<{
      id: string;
      entity_id: string;
      domain: string;
      category: string;
      fact_key: string;
      summary: string;
      payload_json: string;
      is_redline: number;
      status: MemoryFactStatus;
      superseded_by: string | null;
      valid_from: string | null;
      valid_until: string | null;
      source_session_id: string | null;
      source_file_ids_json: string;
      graphiti_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_facts WHERE id = ?`, id);
    return row ? this.mapFact(row) : undefined;
  }

  async findActiveFactByKey(entityId: string, factKey: string): Promise<MemoryFactRecord | undefined> {
    const row = await this.db.get<{
      id: string;
      entity_id: string;
      domain: string;
      category: string;
      fact_key: string;
      summary: string;
      payload_json: string;
      is_redline: number;
      status: MemoryFactStatus;
      superseded_by: string | null;
      valid_from: string | null;
      valid_until: string | null;
      source_session_id: string | null;
      source_file_ids_json: string;
      graphiti_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(
      `SELECT * FROM memory_facts WHERE entity_id = ? AND fact_key = ? AND status = 'active' LIMIT 1`,
      entityId,
      factKey,
    );
    return row ? this.mapFact(row) : undefined;
  }

  async listFacts(opts?: {
    entity_id?: string;
    domain?: string;
    category?: string;
    status?: MemoryFactStatus;
    redline_only?: boolean;
  }): Promise<MemoryFactRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (opts?.entity_id) {
      clauses.push("entity_id = ?");
      params.push(opts.entity_id);
    }
    if (opts?.domain) {
      clauses.push("domain = ?");
      params.push(opts.domain);
    }
    if (opts?.category) {
      clauses.push("category = ?");
      params.push(opts.category);
    }
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.redline_only) {
      clauses.push("is_redline = 1");
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const rows = await this.db.all<{
      id: string;
      entity_id: string;
      domain: string;
      category: string;
      fact_key: string;
      summary: string;
      payload_json: string;
      is_redline: number;
      status: MemoryFactStatus;
      superseded_by: string | null;
      valid_from: string | null;
      valid_until: string | null;
      source_session_id: string | null;
      source_file_ids_json: string;
      graphiti_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_facts ${where} ORDER BY entity_id ASC, category ASC, fact_key ASC, id ASC`, ...params);
    return rows.map((r) => this.mapFact(r));
  }

  async setFactGraphitiEpisodeId(factId: string, episodeUuid: string): Promise<void> {
    await this.db.run(
      `UPDATE memory_facts SET graphiti_episode_id = ?, updated_at = ? WHERE id = ?`,
      episodeUuid,
      Date.now(),
      factId,
    );
  }

  // ==================== Episodes ====================

  private mapEpisode(row: {
    id: string;
    domain: string;
    event_type: string;
    title: string;
    occurred_at: string;
    summary: string;
    detail_json: string;
    participant_ids_json: string;
    file_ids_json: string;
    source_session_id: string | null;
    graphiti_episode_id: string | null;
    created_at: number;
    updated_at: number;
  }): MemoryEpisodeRecord {
    return {
      id: row.id,
      domain: row.domain as MemoryDomain,
      event_type: row.event_type,
      title: row.title,
      occurred_at: row.occurred_at,
      summary: row.summary,
      detail: parseJsonObject(row.detail_json),
      participant_ids: parseJsonStringArray(row.participant_ids_json),
      file_ids: parseJsonStringArray(row.file_ids_json),
      source_session_id: row.source_session_id,
      graphiti_episode_id: row.graphiti_episode_id,
      created_at: row.created_at,
      updated_at: row.updated_at,
    };
  }

  async createEpisode(input: {
    id?: string;
    domain: MemoryDomain;
    event_type: string;
    title: string;
    occurred_at: string;
    summary: string;
    detail?: Record<string, unknown>;
    participant_ids?: string[];
    file_ids?: string[];
    source_session_id?: string | null;
    graphiti_episode_id?: string | null;
  }): Promise<MemoryEpisodeRecord> {
    const now = Date.now();
    const id = input.id ?? newId("epi");
    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO memory_episodes (
          id, domain, event_type, title, occurred_at, summary, detail_json,
          participant_ids_json, file_ids_json, source_session_id, graphiti_episode_id,
          created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        id,
        input.domain,
        input.event_type,
        input.title,
        input.occurred_at,
        input.summary,
        JSON.stringify(input.detail ?? {}),
        JSON.stringify(input.participant_ids ?? []),
        JSON.stringify(input.file_ids ?? []),
        input.source_session_id ?? null,
        input.graphiti_episode_id ?? null,
        now,
        now,
      );

      await this.upsertFts(
        tx,
        "episode",
        id,
        input.domain,
        `${input.title} (${input.occurred_at})`,
        [input.event_type, input.summary, JSON.stringify(input.detail ?? {})].join(" "),
      );
    });
    return (await this.getEpisode(id))!;
  }

  async getEpisode(id: string): Promise<MemoryEpisodeRecord | undefined> {
    const row = await this.db.get<{
      id: string;
      domain: string;
      event_type: string;
      title: string;
      occurred_at: string;
      summary: string;
      detail_json: string;
      participant_ids_json: string;
      file_ids_json: string;
      source_session_id: string | null;
      graphiti_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_episodes WHERE id = ?`, id);
    return row ? this.mapEpisode(row) : undefined;
  }

  async listEpisodes(opts?: {
    domain?: string;
    entity_id?: string;
    limit?: number;
  }): Promise<MemoryEpisodeRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (opts?.domain) {
      clauses.push("domain = ?");
      params.push(opts.domain);
    }
    if (opts?.entity_id) {
      clauses.push("participant_ids_json LIKE ?");
      params.push(`%"${opts.entity_id}"%`);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
    params.push(limit);
    const rows = await this.db.all<{
      id: string;
      domain: string;
      event_type: string;
      title: string;
      occurred_at: string;
      summary: string;
      detail_json: string;
      participant_ids_json: string;
      file_ids_json: string;
      source_session_id: string | null;
      graphiti_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_episodes ${where} ORDER BY occurred_at DESC, created_at DESC LIMIT ?`, ...params);
    return rows.map((r) => this.mapEpisode(r));
  }

  async setEpisodeGraphitiEpisodeId(episodeId: string, episodeUuid: string): Promise<void> {
    await this.db.run(
      `UPDATE memory_episodes SET graphiti_episode_id = ?, updated_at = ? WHERE id = ?`,
      episodeUuid,
      Date.now(),
      episodeId,
    );
  }

  // ==================== Metrics ====================

  private mapMetric(row: {
    id: string;
    entity_id: string;
    domain: string;
    metric_key: string;
    metric_label: string;
    value_num: number;
    unit: string;
    ref_low: number | null;
    ref_high: number | null;
    abnormal_flag: "high" | "low" | "critical" | null;
    measured_at: string;
    episode_id: string | null;
    file_id: string | null;
    notes: string | null;
    created_at: number;
  }): MemoryMetricRecord {
    return {
      ...row,
      domain: row.domain as MemoryDomain,
    };
  }

  async recordMetric(input: {
    id?: string;
    entity_id: string;
    domain: MemoryDomain;
    metric_key: string;
    metric_label?: string;
    value_num: number;
    unit?: string;
    ref_low?: number | null;
    ref_high?: number | null;
    abnormal_flag?: "high" | "low" | "critical" | null;
    measured_at: string;
    episode_id?: string | null;
    file_id?: string | null;
    notes?: string | null;
  }): Promise<MemoryMetricRecord> {
    const now = Date.now();
    const id = input.id ?? newId("met");
    const refLow = input.ref_low ?? null;
    const refHigh = input.ref_high ?? null;
    const abnormalFlag = computeAbnormalFlag(input.value_num, refLow, refHigh, input.abnormal_flag);
    await this.db.run(
      `INSERT INTO memory_metrics (
        id, entity_id, domain, metric_key, metric_label, value_num, unit,
        ref_low, ref_high, abnormal_flag, measured_at, episode_id, file_id, notes, created_at
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      id,
      input.entity_id,
      input.domain,
      input.metric_key,
      input.metric_label ?? input.metric_key,
      input.value_num,
      input.unit ?? "",
      refLow,
      refHigh,
      abnormalFlag,
      input.measured_at,
      input.episode_id ?? null,
      input.file_id ?? null,
      input.notes ?? null,
      now,
    );
    const row = await this.db.get<{
      id: string;
      entity_id: string;
      domain: string;
      metric_key: string;
      metric_label: string;
      value_num: number;
      unit: string;
      ref_low: number | null;
      ref_high: number | null;
      abnormal_flag: "high" | "low" | "critical" | null;
      measured_at: string;
      episode_id: string | null;
      file_id: string | null;
      notes: string | null;
      created_at: number;
    }>(`SELECT * FROM memory_metrics WHERE id = ?`, id);
    return this.mapMetric(row!);
  }

  async queryMetricSeries(opts: {
    entity_id: string;
    metric_key: string;
    from_date?: string;
    to_date?: string;
    limit?: number;
  }): Promise<MemoryMetricSeriesResult> {
    const clauses = ["entity_id = ?", "metric_key = ?"];
    const params: SqliteValue[] = [opts.entity_id, opts.metric_key];
    if (opts.from_date) {
      clauses.push("measured_at >= ?");
      params.push(opts.from_date);
    }
    if (opts.to_date) {
      clauses.push("measured_at <= ?");
      params.push(opts.to_date.length === 10 ? `${opts.to_date}T23:59:59Z` : opts.to_date);
    }
    const limit = Math.min(Math.max(opts.limit ?? 200, 1), 1000);
    params.push(limit);

    const rows = await this.db.all<{
      id: string;
      entity_id: string;
      domain: string;
      metric_key: string;
      metric_label: string;
      value_num: number;
      unit: string;
      ref_low: number | null;
      ref_high: number | null;
      abnormal_flag: "high" | "low" | "critical" | null;
      measured_at: string;
      episode_id: string | null;
      file_id: string | null;
      notes: string | null;
      created_at: number;
    }>(
      `SELECT * FROM memory_metrics
       WHERE ${clauses.join(" AND ")}
       ORDER BY measured_at ASC, created_at ASC
       LIMIT ?`,
      ...params,
    );

    const points = rows.map((r) => this.mapMetric(r));
    const latest = points.length > 0 ? points[points.length - 1]! : null;
    let min: number | null = null;
    let max: number | null = null;
    let sum = 0;
    let abnormalCount = 0;
    for (const pt of points) {
      if (min === null || pt.value_num < min) min = pt.value_num;
      if (max === null || pt.value_num > max) max = pt.value_num;
      sum += pt.value_num;
      if (pt.abnormal_flag) abnormalCount++;
    }

    return {
      entity_id: opts.entity_id,
      metric_key: opts.metric_key,
      metric_label: latest?.metric_label ?? opts.metric_key,
      unit: latest?.unit ?? "",
      ref_low: latest?.ref_low ?? null,
      ref_high: latest?.ref_high ?? null,
      count: points.length,
      latest,
      min,
      max,
      avg: points.length > 0 ? Number((sum / points.length).toFixed(2)) : null,
      abnormal_count: abnormalCount,
      points,
    };
  }

  async listMetricKeys(entityId?: string): Promise<Array<{
    entity_id: string;
    metric_key: string;
    metric_label: string;
    unit: string;
    domain: MemoryDomain;
    count: number;
    latest_measured_at: string;
  }>> {
    const where = entityId ? "WHERE entity_id = ?" : "";
    const params = entityId ? [entityId] : [];
    const rows = await this.db.all<{
      entity_id: string;
      metric_key: string;
      metric_label: string;
      unit: string;
      domain: string;
      count: number;
      latest_measured_at: string;
    }>(
      `SELECT entity_id, metric_key, MAX(metric_label) AS metric_label, MAX(unit) AS unit,
              MAX(domain) AS domain, COUNT(*) AS count, MAX(measured_at) AS latest_measured_at
       FROM memory_metrics
       ${where}
       GROUP BY entity_id, metric_key
       ORDER BY latest_measured_at DESC`,
      ...params,
    );
    return rows.map((r) => ({ ...r, domain: r.domain as MemoryDomain }));
  }

  async listLatestMetricsForEntity(entityId: string): Promise<MemoryMetricRecord[]> {
    const keys = await this.listMetricKeys(entityId);
    const latest: MemoryMetricRecord[] = [];
    for (const k of keys) {
      const row = await this.db.get<{
        id: string;
        entity_id: string;
        domain: string;
        metric_key: string;
        metric_label: string;
        value_num: number;
        unit: string;
        ref_low: number | null;
        ref_high: number | null;
        abnormal_flag: "high" | "low" | "critical" | null;
        measured_at: string;
        episode_id: string | null;
        file_id: string | null;
        notes: string | null;
        created_at: number;
      }>(
        `SELECT * FROM memory_metrics
         WHERE entity_id = ? AND metric_key = ?
         ORDER BY measured_at DESC, created_at DESC
         LIMIT 1`,
        entityId,
        k.metric_key,
      );
      if (row) latest.push(this.mapMetric(row));
    }
    return latest;
  }

  // ==================== Reminders ====================

  private mapReminder(row: {
    id: string;
    entity_id: string | null;
    domain: string;
    title: string;
    notes: string;
    due_at: string;
    recurrence_rule: string | null;
    advance_notice_days: number;
    status: MemoryReminderStatus;
    source_episode_id: string | null;
    created_at: number;
    updated_at: number;
  }): MemoryReminderRecord {
    return {
      ...row,
      domain: row.domain as MemoryDomain,
    };
  }

  async createReminder(input: {
    id?: string;
    entity_id?: string | null;
    domain: MemoryDomain;
    title: string;
    notes?: string;
    due_at: string;
    recurrence_rule?: string | null;
    advance_notice_days?: number;
    source_episode_id?: string | null;
  }): Promise<MemoryReminderRecord> {
    const now = Date.now();
    const id = input.id ?? newId("rem");
    await this.db.transaction(async (tx) => {
      await tx.run(
        `INSERT INTO memory_reminders (
          id, entity_id, domain, title, notes, due_at, recurrence_rule,
          advance_notice_days, status, source_episode_id, created_at, updated_at
        ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
        id,
        input.entity_id ?? null,
        input.domain,
        input.title,
        input.notes ?? "",
        input.due_at,
        input.recurrence_rule ?? null,
        input.advance_notice_days ?? 7,
        input.source_episode_id ?? null,
        now,
        now,
      );
      await this.upsertFts(
        tx,
        "reminder",
        id,
        input.domain,
        `${input.title} (${input.due_at})`,
        [input.notes ?? "", input.recurrence_rule ?? ""].filter(Boolean).join(" "),
      );
    });
    return (await this.getReminder(id))!;
  }

  async getReminder(id: string): Promise<MemoryReminderRecord | undefined> {
    const row = await this.db.get<{
      id: string;
      entity_id: string | null;
      domain: string;
      title: string;
      notes: string;
      due_at: string;
      recurrence_rule: string | null;
      advance_notice_days: number;
      status: MemoryReminderStatus;
      source_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_reminders WHERE id = ?`, id);
    return row ? this.mapReminder(row) : undefined;
  }

  async listReminders(opts?: {
    entity_id?: string;
    domain?: string;
    status?: MemoryReminderStatus;
    due_before?: string;
    limit?: number;
  }): Promise<MemoryReminderRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (opts?.entity_id) {
      clauses.push("entity_id = ?");
      params.push(opts.entity_id);
    }
    if (opts?.domain) {
      clauses.push("domain = ?");
      params.push(opts.domain);
    }
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.due_before) {
      clauses.push("substr(due_at, 1, 10) <= ?");
      params.push(opts.due_before.slice(0, 10));
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    params.push(limit);

    const rows = await this.db.all<{
      id: string;
      entity_id: string | null;
      domain: string;
      title: string;
      notes: string;
      due_at: string;
      recurrence_rule: string | null;
      advance_notice_days: number;
      status: MemoryReminderStatus;
      source_episode_id: string | null;
      created_at: number;
      updated_at: number;
    }>(`SELECT * FROM memory_reminders ${where} ORDER BY due_at ASC, id ASC LIMIT ?`, ...params);
    return rows.map((r) => this.mapReminder(r));
  }

  async updateReminder(
    id: string,
    patch: {
      title?: string;
      notes?: string;
      due_at?: string;
      recurrence_rule?: string | null;
      advance_notice_days?: number;
      status?: MemoryReminderStatus;
    },
  ): Promise<{ reminder: MemoryReminderRecord; next_recurring?: MemoryReminderRecord } | undefined> {
    const existing = await this.getReminder(id);
    if (!existing) return undefined;
    const now = Date.now();
    const nextTitle = patch.title ?? existing.title;
    const nextNotes = patch.notes ?? existing.notes;
    const nextDueAt = patch.due_at ?? existing.due_at;
    const nextRule = patch.recurrence_rule !== undefined ? patch.recurrence_rule : existing.recurrence_rule;
    const nextAdvance = patch.advance_notice_days ?? existing.advance_notice_days;
    const nextStatus = patch.status ?? existing.status;

    let nextRecurringId: string | undefined;

    await this.db.transaction(async (tx) => {
      await tx.run(
        `UPDATE memory_reminders
         SET title = ?, notes = ?, due_at = ?, recurrence_rule = ?, advance_notice_days = ?, status = ?, updated_at = ?
         WHERE id = ?`,
        nextTitle,
        nextNotes,
        nextDueAt,
        nextRule,
        nextAdvance,
        nextStatus,
        now,
        id,
      );

      if (nextStatus === "cancelled") {
        await this.deleteFts(tx, "reminder", id);
      } else {
        await this.upsertFts(
          tx,
          "reminder",
          id,
          existing.domain,
          `${nextTitle} (${nextDueAt})`,
          [nextNotes, nextRule ?? ""].filter(Boolean).join(" "),
        );
      }

      // If completing a recurring reminder, automatically schedule the next cycle
      if (existing.status !== "done" && nextStatus === "done" && nextRule) {
        const nextDue = computeNextRecurrenceDate(nextDueAt, nextRule);
        if (nextDue) {
          nextRecurringId = newId("rem");
          await tx.run(
            `INSERT INTO memory_reminders (
              id, entity_id, domain, title, notes, due_at, recurrence_rule,
              advance_notice_days, status, source_episode_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
            nextRecurringId,
            existing.entity_id,
            existing.domain,
            nextTitle,
            nextNotes,
            nextDue,
            nextRule,
            nextAdvance,
            existing.source_episode_id,
            now,
            now,
          );
          await this.upsertFts(
            tx,
            "reminder",
            nextRecurringId,
            existing.domain,
            `${nextTitle} (${nextDue})`,
            [nextNotes, nextRule].filter(Boolean).join(" "),
          );
        }
      }
    });

    const updated = (await this.getReminder(id))!;
    const nextRecurring = nextRecurringId ? await this.getReminder(nextRecurringId) : undefined;
    return { reminder: updated, ...(nextRecurring ? { next_recurring: nextRecurring } : {}) };
  }

  // ==================== Member Dossier ====================

  async getMemberDossier(entityId: string): Promise<MemoryMemberDossier | undefined> {
    const entity = await this.getEntity(entityId);
    if (!entity) return undefined;

    const [allEntities, rels, allFacts, episodes, latestMetrics, reminders] = await Promise.all([
      this.listEntities({ include_archived: true }),
      this.listRelations({ entity_id: entityId, status: "active" }),
      this.listFacts({ entity_id: entityId }),
      this.listEpisodes({ entity_id: entityId, limit: 30 }),
      this.listLatestMetricsForEntity(entityId),
      this.listReminders({ entity_id: entityId, status: "active" }),
    ]);

    const entityMap = new Map(allEntities.map((e) => [e.id, e]));
    const relations = rels.map((r) => {
      const outgoing = r.from_entity_id === entityId;
      const otherId = outgoing ? r.to_entity_id : r.from_entity_id;
      const other = entityMap.get(otherId);
      return {
        ...r,
        other_entity_id: otherId,
        other_canonical_name: other?.canonical_name ?? otherId,
        other_display_label: other?.display_label ?? otherId,
        direction: outgoing ? ("outgoing" as const) : ("incoming" as const),
      };
    });

    // Family medical history from direct relatives (parents / siblings / grandparents)
    const familyMedicalHistory: MemoryMemberDossier["family_medical_history"] = [];
    const seenRelativeIds = new Set<string>();
    for (const rel of relations) {
      if (seenRelativeIds.has(rel.other_entity_id)) continue;
      seenRelativeIds.add(rel.other_entity_id);
      const relFacts = await this.listFacts({
        entity_id: rel.other_entity_id,
        domain: "health",
        status: "active",
      });
      for (const f of relFacts) {
        if (f.category === "condition" || f.category === "allergy" || f.is_redline) {
          familyMedicalHistory.push({
            relative_entity_id: rel.other_entity_id,
            relative_name: `${rel.other_canonical_name}(${rel.other_display_label})`,
            relation_type: rel.relation_type,
            fact: f,
          });
        }
      }
    }

    const activeFacts = allFacts.filter((f) => f.status === "active");
    const historicalFacts = allFacts.filter((f) => f.status !== "active");

    const fileIdSet = new Set<string>();
    for (const f of allFacts) {
      for (const fid of f.source_file_ids) fileIdSet.add(fid);
    }
    for (const ep of episodes) {
      for (const fid of ep.file_ids) fileIdSet.add(fid);
    }
    for (const m of latestMetrics) {
      if (m.file_id) fileIdSet.add(m.file_id);
    }

    return {
      entity,
      relations,
      active_facts: activeFacts,
      historical_facts: historicalFacts,
      family_medical_history: familyMedicalHistory,
      recent_episodes: episodes,
      latest_metrics: latestMetrics,
      active_reminders: reminders,
      linked_file_ids: [...fileIdSet],
    };
  }

  // ==================== Proposals & Approval Flow ====================

  private mapProposal(row: {
    id: string;
    batch_id: string;
    session_id: string;
    source_entry_range_json: string;
    kind: MemoryProposalKind;
    action: MemoryProposalAction;
    domain: string;
    risk_level: MemoryProposalRiskLevel;
    title: string;
    summary: string;
    target_entity_id: string | null;
    existing_snapshot_json: string | null;
    proposed_payload_json: string;
    clarification_question: string | null;
    confidence: number;
    status: MemoryProposalStatus;
    resolution_note: string | null;
    resolved_at: number | null;
    created_at: number;
    origin?: string | null;
    fingerprint?: string | null;
    idempotency_key?: string | null;
  }): MemoryProposalRecord {
    return {
      id: row.id,
      batch_id: row.batch_id,
      session_id: row.session_id,
      source_entry_range: parseJsonObject(row.source_entry_range_json),
      kind: row.kind,
      action: row.action,
      domain: row.domain as MemoryDomain,
      risk_level: row.risk_level,
      title: row.title,
      summary: row.summary,
      target_entity_id: row.target_entity_id,
      existing_snapshot: row.existing_snapshot_json ? parseJsonObject(row.existing_snapshot_json) : null,
      proposed_payload: parseJsonObject(row.proposed_payload_json),
      clarification_question: row.clarification_question,
      confidence: row.confidence,
      status: row.status,
      resolution_note: row.resolution_note,
      resolved_at: row.resolved_at,
      created_at: row.created_at,
      origin: ((row.origin as MemoryOrigin | undefined) ?? "agent"),
      fingerprint: row.fingerprint ?? null,
      idempotency_key: row.idempotency_key ?? null,
    };
  }

  async createProposalBatch(
    sessionId: string,
    items: Array<{
      kind: MemoryProposalKind;
      action: MemoryProposalAction;
      domain: MemoryDomain;
      risk_level: MemoryProposalRiskLevel;
      title: string;
      summary: string;
      target_entity_id?: string | null;
      existing_snapshot?: Record<string, unknown> | null;
      proposed_payload: Record<string, unknown>;
      clarification_question?: string | null;
      confidence?: number;
      source_entry_range?: Record<string, unknown>;
      origin?: MemoryOrigin;
      fingerprint?: string | null;
      idempotency_key?: string | null;
    }>,
    opts?:
      | string
      | {
          batchId?: string;
          origin?: MemoryOrigin;
          rejectedCooldownDays?: number;
        },
  ): Promise<{
    batch_id: string;
    proposals: MemoryProposalRecord[];
    skipped_duplicates: Array<{ title: string; existing_proposal_id: string; reason: "idempotency" | "pending_duplicate" }>;
    skipped_rejected: Array<{ title: string; rejected_proposal_id: string }>;
  }> {
    const resolvedBatchId =
      typeof opts === "string" ? opts : (opts?.batchId ?? newId("pbat"));
    const defaultOrigin: MemoryOrigin =
      typeof opts === "string" ? "agent" : (opts?.origin ?? "agent");
    const cooldownDays =
      typeof opts === "string" ? 90 : (opts?.rejectedCooldownDays ?? 90);
    const now = Date.now();
    const cooldownCutoff = cooldownDays > 0 ? now - cooldownDays * 24 * 60 * 60 * 1000 : now;

    const ids: string[] = [];
    const skippedDuplicates: Array<{
      title: string;
      existing_proposal_id: string;
      reason: "idempotency" | "pending_duplicate";
    }> = [];
    const skippedRejected: Array<{ title: string; rejected_proposal_id: string }> = [];
    const batchFingerprints = new Map<string, string>();

    await this.db.transaction(async (tx) => {
      for (const item of items) {
        const origin: MemoryOrigin = item.origin ?? defaultOrigin;
        const idemKey = item.idempotency_key?.trim() || null;

        // 1. Tool-call / job replay idempotency guard
        if (idemKey) {
          const existingByIdem = await tx.get<{ id: string }>(
            `SELECT id FROM memory_proposals WHERE idempotency_key = ? LIMIT 1`,
            idemKey,
          );
          if (existingByIdem) {
            skippedDuplicates.push({
              title: item.title,
              existing_proposal_id: existingByIdem.id,
              reason: "idempotency",
            });
            continue;
          }
        }

        // 2. Semantic fingerprint deduplication guard (pending + rejected cooldown)
        const fingerprint = computeProposalFingerprint({
          kind: item.kind,
          domain: item.domain,
          target_entity_id: item.target_entity_id,
          title: item.title,
          summary: item.summary,
          proposed_payload: item.proposed_payload,
          explicit_fingerprint: item.fingerprint,
        });

        const inBatchId = batchFingerprints.get(fingerprint);
        if (inBatchId) {
          skippedDuplicates.push({
            title: item.title,
            existing_proposal_id: inBatchId,
            reason: "pending_duplicate",
          });
          continue;
        }

        const existingPending = await tx.get<{ id: string }>(
          `SELECT id FROM memory_proposals
           WHERE fingerprint = ? AND status IN ('pending', 'clarifying')
           ORDER BY created_at DESC LIMIT 1`,
          fingerprint,
        );
        if (existingPending) {
          skippedDuplicates.push({
            title: item.title,
            existing_proposal_id: existingPending.id,
            reason: "pending_duplicate",
          });
          continue;
        }

        if (cooldownDays > 0) {
          const existingRejected = await tx.get<{ id: string }>(
            `SELECT id FROM memory_proposals
             WHERE fingerprint = ? AND status = 'rejected' AND resolved_at >= ?
             ORDER BY resolved_at DESC LIMIT 1`,
            fingerprint,
            cooldownCutoff,
          );
          if (existingRejected) {
            skippedRejected.push({
              title: item.title,
              rejected_proposal_id: existingRejected.id,
            });
            continue;
          }
        }

        const id = newId("prp");
        ids.push(id);
        batchFingerprints.set(fingerprint, id);
        await tx.run(
          `INSERT INTO memory_proposals (
            id, batch_id, session_id, source_entry_range_json, kind, action, domain,
            risk_level, title, summary, target_entity_id, existing_snapshot_json,
            proposed_payload_json, clarification_question, confidence, status,
            resolution_note, resolved_at, created_at, origin, fingerprint, idempotency_key
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', NULL, NULL, ?, ?, ?, ?)`,
          id,
          resolvedBatchId,
          sessionId,
          JSON.stringify(item.source_entry_range ?? {}),
          item.kind,
          item.action,
          item.domain,
          item.risk_level,
          item.title,
          item.summary,
          item.target_entity_id ?? null,
          item.existing_snapshot ? JSON.stringify(item.existing_snapshot) : null,
          JSON.stringify(item.proposed_payload),
          item.clarification_question ?? null,
          item.confidence ?? 0.8,
          now,
          origin,
          fingerprint,
          idemKey,
        );
      }
    });

    const proposals: MemoryProposalRecord[] = [];
    for (const id of ids) {
      const p = await this.getProposal(id);
      if (p) proposals.push(p);
    }
    return {
      batch_id: resolvedBatchId,
      proposals,
      skipped_duplicates: skippedDuplicates,
      skipped_rejected: skippedRejected,
    };
  }

  async listRecentRejectedProposals(cooldownDays = 90, limit = 50): Promise<MemoryProposalRecord[]> {
    const cutoff = Date.now() - cooldownDays * 24 * 60 * 60 * 1000;
    const rows = await this.db.all<Parameters<MemoryRepository["mapProposal"]>[0]>(
      `SELECT * FROM memory_proposals
       WHERE status = 'rejected' AND resolved_at >= ?
       ORDER BY resolved_at DESC
       LIMIT ?`,
      cutoff,
      limit,
    );
    return rows.map((r) => this.mapProposal(r));
  }

  async getProposal(id: string): Promise<MemoryProposalRecord | undefined> {
    const row = await this.db.get<Parameters<MemoryRepository["mapProposal"]>[0]>(
      `SELECT * FROM memory_proposals WHERE id = ?`,
      id,
    );
    return row ? this.mapProposal(row) : undefined;
  }

  async listProposals(opts?: {
    status?: MemoryProposalStatus | "all";
    session_id?: string;
    batch_id?: string;
    limit?: number;
  }): Promise<MemoryProposalRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (opts?.status && opts.status !== "all") {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.session_id) {
      clauses.push("session_id = ?");
      params.push(opts.session_id);
    }
    if (opts?.batch_id) {
      clauses.push("batch_id = ?");
      params.push(opts.batch_id);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts?.limit ?? 100, 1), 500);
    params.push(limit);

    const rows = await this.db.all<Parameters<MemoryRepository["mapProposal"]>[0]>(
      `SELECT * FROM memory_proposals ${where} ORDER BY created_at DESC, id ASC LIMIT ?`,
      ...params,
    );
    return rows.map((r) => this.mapProposal(r));
  }

  async countPendingProposals(): Promise<number> {
    const row = await this.db.get<{ cnt: number }>(
      `SELECT COUNT(*) AS cnt FROM memory_proposals WHERE status IN ('pending', 'clarifying')`,
    );
    return row?.cnt ?? 0;
  }

  /**
   * Resolves a proposal: approve, edit_approve, reject, or clarify.
   * When approved/edit_approved, transactionally applies the change to SQLite ledger tables,
   * updates FTS5, and enqueues an authoritative Graphiti sync event in `memory_sync_outbox`.
   */
  async resolveProposal(
    id: string,
    input: {
      decision: "approve" | "edit_approve" | "reject" | "clarify";
      edited_payload?: Record<string, unknown>;
      edited_title?: string;
      edited_summary?: string;
      target_entity_id?: string | null;
      resolution_note?: string;
    },
  ): Promise<ResolveProposalResult | undefined> {
    const proposal = await this.getProposal(id);
    if (!proposal) return undefined;

    const now = Date.now();
    if (input.decision === "reject") {
      await this.db.run(
        `UPDATE memory_proposals SET status = 'rejected', resolution_note = ?, resolved_at = ? WHERE id = ?`,
        input.resolution_note ?? null,
        now,
        id,
      );
      return { proposal: (await this.getProposal(id))! };
    }

    if (input.decision === "clarify") {
      await this.db.run(
        `UPDATE memory_proposals SET status = 'clarifying', resolution_note = ? WHERE id = ?`,
        input.resolution_note ?? null,
        id,
      );
      return { proposal: (await this.getProposal(id))! };
    }

    // approve or edit_approve
    const payload =
      input.decision === "edit_approve" && input.edited_payload
        ? { ...proposal.proposed_payload, ...input.edited_payload }
        : proposal.proposed_payload;
    const title = input.edited_title ?? proposal.title;
    const summary = input.edited_summary ?? proposal.summary;
    const nextStatus: MemoryProposalStatus =
      input.decision === "edit_approve" ? "edited_approved" : "approved";

    // Resolve target entity before transaction if provided by name/alias
    let targetEntityId =
      input.target_entity_id !== undefined
        ? input.target_entity_id
        : (typeof payload.entity_id === "string" && payload.entity_id) || proposal.target_entity_id;

    if (!targetEntityId && typeof payload.entity_name === "string" && payload.entity_name.trim()) {
      const matched = await this.resolveEntityByNameOrAlias(payload.entity_name);
      if (matched) targetEntityId = matched.id;
    }

    let recordId = "";
    let supersededId: string | null = null;
    let outboxId: string | null = null;
    const todayIso = new Date(now).toISOString().slice(0, 10);

    await this.db.transaction(async (tx) => {
      // Ensure target entity exists for kinds that require an entity FK
      if (
        !targetEntityId &&
        (proposal.kind === "fact" || proposal.kind === "metric")
      ) {
        const fallbackName =
          (typeof payload.entity_name === "string" && payload.entity_name.trim()) || "家庭成员";
        const newEntId = newId("ent");
        await tx.run(
          `INSERT INTO memory_entities (
            id, entity_type, canonical_name, display_label, domain, core_summary, meta_json, archived, created_at, updated_at
          ) VALUES (?, 'person', ?, ?, 'family_life', '', '{}', 0, ?, ?)`,
          newEntId,
          fallbackName,
          fallbackName,
          now,
          now,
        );
        await tx.run(
          `INSERT OR IGNORE INTO memory_entity_aliases (id, entity_id, alias, is_primary, created_at)
           VALUES (?, ?, ?, 1, ?)`,
          newId("als"),
          newEntId,
          fallbackName,
          now,
        );
        await this.upsertFts(tx, "entity", newEntId, "family_life", fallbackName, fallbackName);
        targetEntityId = newEntId;
      }

      if (proposal.kind === "entity") {
        const entityType = (String(payload.entity_type || "person") as MemoryEntityType);
        const canonicalName = String(payload.canonical_name || title).trim();
        const displayLabel = String(payload.display_label || canonicalName).trim();
        const aliases = Array.isArray(payload.aliases)
          ? payload.aliases.map((a) => String(a).trim()).filter(Boolean)
          : [];
        const meta =
          typeof payload.meta === "object" && payload.meta !== null
            ? (payload.meta as Record<string, unknown>)
            : {};
        const coreSummary = typeof payload.core_summary === "string" ? payload.core_summary : summary;

        if (proposal.action === "update" && targetEntityId) {
          recordId = targetEntityId;
          await tx.run(
            `UPDATE memory_entities
             SET canonical_name = ?, display_label = ?, core_summary = ?, meta_json = ?, updated_at = ?
             WHERE id = ?`,
            canonicalName,
            displayLabel,
            coreSummary,
            JSON.stringify(meta),
            now,
            targetEntityId,
          );
          for (const alias of new Set([canonicalName, displayLabel, ...aliases])) {
            await tx.run(
              `INSERT OR IGNORE INTO memory_entity_aliases (id, entity_id, alias, is_primary, created_at)
               VALUES (?, ?, ?, ?, ?)`,
              newId("als"),
              targetEntityId,
              alias,
              alias === displayLabel ? 1 : 0,
              now,
            );
          }
          await this.upsertFts(
            tx,
            "entity",
            targetEntityId,
            proposal.domain,
            `${canonicalName} (${displayLabel})`,
            [...aliases, coreSummary].join(" "),
          );
        } else {
          recordId = newId("ent");
          await tx.run(
            `INSERT INTO memory_entities (
              id, entity_type, canonical_name, display_label, domain, core_summary, meta_json, archived, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 0, ?, ?)`,
            recordId,
            entityType,
            canonicalName,
            displayLabel,
            proposal.domain,
            coreSummary,
            JSON.stringify(meta),
            now,
            now,
          );
          for (const alias of new Set([canonicalName, displayLabel, ...aliases])) {
            await tx.run(
              `INSERT OR IGNORE INTO memory_entity_aliases (id, entity_id, alias, is_primary, created_at)
               VALUES (?, ?, ?, ?, ?)`,
              newId("als"),
              recordId,
              alias,
              alias === displayLabel ? 1 : 0,
              now,
            );
          }
          await this.upsertFts(
            tx,
            "entity",
            recordId,
            proposal.domain,
            `${canonicalName} (${displayLabel})`,
            [...aliases, coreSummary].join(" "),
          );
        }
      } else if (proposal.kind === "relation") {
        const fromId = String(payload.from_entity_id || targetEntityId || "");
        const toId = String(payload.to_entity_id || "");
        const relType = String(payload.relation_type || "related_to");
        if (proposal.action === "retract" && typeof payload.relation_id === "string") {
          recordId = payload.relation_id;
          await tx.run(
            `UPDATE memory_relations SET status = 'ended', valid_until = ?, updated_at = ? WHERE id = ?`,
            todayIso,
            now,
            recordId,
          );
        } else {
          recordId = newId("rel");
          await tx.run(
            `INSERT INTO memory_relations (
              id, from_entity_id, relation_type, to_entity_id, status, valid_from, valid_until,
              meta_json, source_episode_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, 'active', ?, ?, ?, NULL, ?, ?)`,
            recordId,
            fromId,
            relType,
            toId,
            typeof payload.valid_from === "string" ? payload.valid_from : null,
            typeof payload.valid_until === "string" ? payload.valid_until : null,
            JSON.stringify(payload.meta ?? {}),
            now,
            now,
          );
        }
      } else if (proposal.kind === "fact") {
        const factKey = String(
          payload.fact_key || `${payload.category || proposal.domain}:${title.slice(0, 40)}`,
        );
        const category = String(payload.category || proposal.domain);
        const validFrom = typeof payload.valid_from === "string" ? payload.valid_from : todayIso;
        const validUntil = typeof payload.valid_until === "string" ? payload.valid_until : null;
        const isRedline =
          payload.is_redline !== undefined
            ? Boolean(payload.is_redline)
            : proposal.domain === "health" &&
              ["allergy", "condition", "medication"].includes(category);
        const sourceFileIds = Array.isArray(payload.source_file_ids)
          ? payload.source_file_ids.map(String)
          : [];
        const factDetail =
          typeof payload.detail === "object" && payload.detail !== null
            ? (payload.detail as Record<string, unknown>)
            : payload;

        if (proposal.action === "retract") {
          const existing = await tx.get<{ id: string }>(
            `SELECT id FROM memory_facts WHERE entity_id = ? AND fact_key = ? AND status = 'active' LIMIT 1`,
            targetEntityId!,
            factKey,
          );
          if (existing) {
            recordId = existing.id;
            await tx.run(
              `UPDATE memory_facts SET status = 'retracted', valid_until = COALESCE(valid_until, ?), updated_at = ? WHERE id = ?`,
              todayIso,
              now,
              existing.id,
            );
            await this.deleteFts(tx, "fact", existing.id);
          }
        } else {
          recordId = newId("fct");
          const existing = await tx.get<{ id: string }>(
            `SELECT id FROM memory_facts WHERE entity_id = ? AND fact_key = ? AND status = 'active' LIMIT 1`,
            targetEntityId!,
            factKey,
          );
          if (existing) {
            supersededId = existing.id;
            await tx.run(
              `UPDATE memory_facts
               SET status = 'superseded', superseded_by = ?, valid_until = COALESCE(valid_until, ?), updated_at = ?
               WHERE id = ?`,
              recordId,
              validFrom,
              now,
              existing.id,
            );
          }
          await tx.run(
            `INSERT INTO memory_facts (
              id, entity_id, domain, category, fact_key, summary, payload_json, is_redline,
              status, superseded_by, valid_from, valid_until, source_session_id,
              source_file_ids_json, graphiti_episode_id, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?, ?, ?, NULL, ?, ?)`,
            recordId,
            targetEntityId!,
            proposal.domain,
            category,
            factKey,
            summary,
            JSON.stringify(factDetail),
            isRedline ? 1 : 0,
            validFrom,
            validUntil,
            proposal.session_id,
            JSON.stringify(sourceFileIds),
            now,
            now,
          );
          await this.upsertFts(
            tx,
            "fact",
            recordId,
            proposal.domain,
            `${category}: ${summary}`,
            [factKey, summary, JSON.stringify(factDetail)].join(" "),
          );
        }
      } else if (proposal.kind === "episode") {
        recordId = newId("epi");
        const eventType = String(payload.event_type || "milestone");
        const occurredAt = typeof payload.occurred_at === "string" ? payload.occurred_at : todayIso;
        const participantIds = Array.isArray(payload.participant_ids)
          ? payload.participant_ids.map(String)
          : targetEntityId
            ? [targetEntityId]
            : [];
        const fileIds = Array.isArray(payload.file_ids)
          ? payload.file_ids.map(String)
          : Array.isArray(payload.source_file_ids)
            ? payload.source_file_ids.map(String)
            : [];
        await tx.run(
          `INSERT INTO memory_episodes (
            id, domain, event_type, title, occurred_at, summary, detail_json,
            participant_ids_json, file_ids_json, source_session_id, graphiti_episode_id,
            created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?, ?)`,
          recordId,
          proposal.domain,
          eventType,
          title,
          occurredAt,
          summary,
          JSON.stringify(payload.detail ?? payload),
          JSON.stringify(participantIds),
          JSON.stringify(fileIds),
          proposal.session_id,
          now,
          now,
        );
        await this.upsertFts(
          tx,
          "episode",
          recordId,
          proposal.domain,
          `${title} (${occurredAt})`,
          [eventType, summary, JSON.stringify(payload)].join(" "),
        );
      } else if (proposal.kind === "metric") {
        recordId = newId("met");
        const metricKey = String(payload.metric_key || "custom_metric");
        const metricLabel = String(payload.metric_label || title);
        const valueNum = Number(payload.value_num ?? payload.value ?? 0);
        const unit = String(payload.unit ?? "");
        const refLow = payload.ref_low !== undefined && payload.ref_low !== null ? Number(payload.ref_low) : null;
        const refHigh = payload.ref_high !== undefined && payload.ref_high !== null ? Number(payload.ref_high) : null;
        const measuredAt = typeof payload.measured_at === "string" ? payload.measured_at : todayIso;
        const fileId = typeof payload.file_id === "string" ? payload.file_id : null;
        const notes = typeof payload.notes === "string" ? payload.notes : summary;
        const explicitFlag =
          payload.abnormal_flag === "high" ||
          payload.abnormal_flag === "low" ||
          payload.abnormal_flag === "critical"
            ? payload.abnormal_flag
            : undefined;
        const abnormalFlag = computeAbnormalFlag(valueNum, refLow, refHigh, explicitFlag);

        await tx.run(
          `INSERT INTO memory_metrics (
            id, entity_id, domain, metric_key, metric_label, value_num, unit,
            ref_low, ref_high, abnormal_flag, measured_at, episode_id, file_id, notes, created_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
          recordId,
          targetEntityId!,
          proposal.domain,
          metricKey,
          metricLabel,
          valueNum,
          unit,
          refLow,
          refHigh,
          abnormalFlag,
          measuredAt,
          typeof payload.episode_id === "string" ? payload.episode_id : null,
          fileId,
          notes,
          now,
        );
      } else if (proposal.kind === "reminder") {
        recordId = newId("rem");
        const dueAt = typeof payload.due_at === "string" ? payload.due_at : todayIso;
        const recurrence = typeof payload.recurrence_rule === "string" ? payload.recurrence_rule : null;
        const advanceDays =
          typeof payload.advance_notice_days === "number" ? payload.advance_notice_days : 7;
        const notes = typeof payload.notes === "string" ? payload.notes : summary;
        await tx.run(
          `INSERT INTO memory_reminders (
            id, entity_id, domain, title, notes, due_at, recurrence_rule,
            advance_notice_days, status, source_episode_id, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, 'active', NULL, ?, ?)`,
          recordId,
          targetEntityId ?? null,
          proposal.domain,
          title,
          notes,
          dueAt,
          recurrence,
          advanceDays,
          now,
          now,
        );
        await this.upsertFts(
          tx,
          "reminder",
          recordId,
          proposal.domain,
          `${title} (${dueAt})`,
          [notes, recurrence ?? ""].filter(Boolean).join(" "),
        );
      }

      // Enqueue transactional outbox event to sync authoritative record to Graphiti
      outboxId = newId("obx");
      const outboxPayload = {
        name: `${proposal.kind}:${recordId || proposal.id}`,
        type: "json" as const,
        source_description: `approved_proposal:${proposal.domain}:${proposal.kind}`,
        reference_time: new Date(now).toISOString(),
        record_kind: proposal.kind,
        record_id: recordId,
        body: {
          kind: proposal.kind,
          action: proposal.action,
          domain: proposal.domain,
          title,
          summary,
          target_entity_id: targetEntityId ?? null,
          payload,
          approved_at: new Date(now).toISOString(),
        },
      };
      await tx.run(
        `INSERT INTO memory_sync_outbox (
          id, op_type, payload_json, status, attempts, next_retry_at, last_error, created_at, synced_at
        ) VALUES (?, 'upsert_episode', ?, 'pending', 0, ?, NULL, ?, NULL)`,
        outboxId,
        JSON.stringify(outboxPayload),
        now,
        now,
      );

      await tx.run(
        `UPDATE memory_proposals
         SET title = ?, summary = ?, target_entity_id = ?, proposed_payload_json = ?,
             status = ?, resolution_note = ?, resolved_at = ?
         WHERE id = ?`,
        title,
        summary,
        targetEntityId ?? null,
        JSON.stringify(payload),
        nextStatus,
        input.resolution_note ?? null,
        now,
        id,
      );
    });

    return {
      proposal: (await this.getProposal(id))!,
      applied: {
        kind: proposal.kind,
        record_id: recordId,
        superseded_id: supersededId,
        outbox_id: outboxId,
      },
    };
  }

  // ==================== Auto Logs (L0 Audit, Merge, Decay & Revert) ====================

  private mapAutoLog(row: {
    id: string;
    session_id: string;
    summary: string;
    domain: string;
    graphiti_episode_id: string | null;
    status: MemoryAutoLogStatus;
    created_at: number;
    reverted_at: number | null;
    origin?: string | null;
    idempotency_key?: string | null;
    merged_into_id?: string | null;
  }): MemoryAutoLogRecord {
    return {
      id: row.id,
      session_id: row.session_id,
      summary: row.summary,
      domain: row.domain as MemoryDomain,
      graphiti_episode_id: row.graphiti_episode_id,
      status: row.status,
      created_at: row.created_at,
      reverted_at: row.reverted_at,
      origin: ((row.origin as MemoryOrigin | undefined) ?? "agent"),
      idempotency_key: row.idempotency_key ?? null,
      merged_into_id: row.merged_into_id ?? null,
    };
  }

  async findAutoLogByIdempotencyKey(idempotencyKey: string): Promise<MemoryAutoLogRecord | undefined> {
    const row = await this.db.get<Parameters<MemoryRepository["mapAutoLog"]>[0]>(
      `SELECT * FROM memory_auto_logs WHERE idempotency_key = ? LIMIT 1`,
      idempotencyKey,
    );
    return row ? this.mapAutoLog(row) : undefined;
  }

  async createAutoLog(input: {
    session_id: string;
    summary: string;
    domain: MemoryDomain;
    graphiti_episode_id?: string | null;
    origin?: MemoryOrigin;
    idempotency_key?: string | null;
  }): Promise<MemoryAutoLogRecord> {
    const idemKey = input.idempotency_key?.trim() || null;
    if (idemKey) {
      const existing = await this.findAutoLogByIdempotencyKey(idemKey);
      if (existing) return existing;
    }
    const now = Date.now();
    const id = newId("alg");
    await this.db.run(
      `INSERT INTO memory_auto_logs (
        id, session_id, summary, domain, graphiti_episode_id, status, created_at, reverted_at,
        origin, idempotency_key, merged_into_id
      ) VALUES (?, ?, ?, ?, ?, 'committed', ?, NULL, ?, ?, NULL)`,
      id,
      input.session_id,
      input.summary,
      input.domain,
      input.graphiti_episode_id ?? null,
      now,
      input.origin ?? "agent",
      idemKey,
    );
    return (await this.getAutoLog(id))!;
  }

  async getAutoLog(id: string): Promise<MemoryAutoLogRecord | undefined> {
    const row = await this.db.get<Parameters<MemoryRepository["mapAutoLog"]>[0]>(
      `SELECT * FROM memory_auto_logs WHERE id = ?`,
      id,
    );
    return row ? this.mapAutoLog(row) : undefined;
  }

  async listAutoLogs(opts?: {
    session_id?: string;
    status?: MemoryAutoLogStatus;
    since?: number;
    limit?: number;
  }): Promise<MemoryAutoLogRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (opts?.session_id) {
      clauses.push("session_id = ?");
      params.push(opts.session_id);
    }
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    if (opts?.since !== undefined) {
      clauses.push("created_at >= ?");
      params.push(opts.since);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
    params.push(limit);

    const rows = await this.db.all<Parameters<MemoryRepository["mapAutoLog"]>[0]>(
      `SELECT * FROM memory_auto_logs ${where} ORDER BY created_at DESC LIMIT ?`,
      ...params,
    );
    return rows.map((r) => this.mapAutoLog(r));
  }

  async updateAutoLogEpisodeId(id: string, episodeUuid: string): Promise<void> {
    await this.db.run(
      `UPDATE memory_auto_logs SET graphiti_episode_id = ? WHERE id = ?`,
      episodeUuid,
      id,
    );
  }

  async markAutoLogsMerged(
    sourceLogIds: string[],
    mergedIntoId: string,
  ): Promise<{ merged_count: number; outbox_ids: string[] }> {
    const now = Date.now();
    let mergedCount = 0;
    const outboxIds: string[] = [];

    await this.db.transaction(async (tx) => {
      for (const oldId of sourceLogIds) {
        if (oldId === mergedIntoId) continue;
        const row = await tx.get<{ id: string; status: string; graphiti_episode_id: string | null }>(
          `SELECT id, status, graphiti_episode_id FROM memory_auto_logs WHERE id = ?`,
          oldId,
        );
        if (!row || row.status !== "committed") continue;
        await tx.run(
          `UPDATE memory_auto_logs SET status = 'merged', merged_into_id = ? WHERE id = ?`,
          mergedIntoId,
          oldId,
        );
        mergedCount++;
        if (row.graphiti_episode_id) {
          const obxId = newId("obx");
          outboxIds.push(obxId);
          await tx.run(
            `INSERT INTO memory_sync_outbox (
              id, op_type, payload_json, status, attempts, next_retry_at, last_error, created_at, synced_at
            ) VALUES (?, 'delete_episode', ?, 'pending', 0, ?, NULL, ?, NULL)`,
            obxId,
            JSON.stringify({
              episode_uuid: row.graphiti_episode_id,
              auto_log_id: oldId,
              reason: "dreaming_merge",
              merged_into_id: mergedIntoId,
            }),
            now,
            now,
          );
        }
      }
    });

    return { merged_count: mergedCount, outbox_ids: outboxIds };
  }

  async markAutoLogDecayed(
    logId: string,
  ): Promise<{ log: MemoryAutoLogRecord; outbox_id: string | null } | undefined> {
    const existing = await this.getAutoLog(logId);
    if (!existing) return undefined;
    if (existing.status !== "committed") {
      return { log: existing, outbox_id: null };
    }
    const now = Date.now();
    let outboxId: string | null = null;
    await this.db.transaction(async (tx) => {
      await tx.run(`UPDATE memory_auto_logs SET status = 'decayed' WHERE id = ?`, logId);
      if (existing.graphiti_episode_id) {
        outboxId = newId("obx");
        await tx.run(
          `INSERT INTO memory_sync_outbox (
            id, op_type, payload_json, status, attempts, next_retry_at, last_error, created_at, synced_at
          ) VALUES (?, 'delete_episode', ?, 'pending', 0, ?, NULL, ?, NULL)`,
          outboxId,
          JSON.stringify({
            episode_uuid: existing.graphiti_episode_id,
            auto_log_id: logId,
            reason: "dreaming_decay",
          }),
          now,
          now,
        );
      }
    });
    return { log: (await this.getAutoLog(logId))!, outbox_id: outboxId };
  }

  async revertAutoLog(id: string): Promise<{ log: MemoryAutoLogRecord; outbox_id: string | null } | undefined> {
    const existing = await this.getAutoLog(id);
    if (!existing) return undefined;
    if (existing.status === "reverted") {
      return { log: existing, outbox_id: null };
    }
    const now = Date.now();
    let outboxId: string | null = null;
    await this.db.transaction(async (tx) => {
      await tx.run(
        `UPDATE memory_auto_logs SET status = 'reverted', reverted_at = ? WHERE id = ?`,
        now,
        id,
      );
      if (existing.graphiti_episode_id) {
        outboxId = newId("obx");
        await tx.run(
          `INSERT INTO memory_sync_outbox (
            id, op_type, payload_json, status, attempts, next_retry_at, last_error, created_at, synced_at
          ) VALUES (?, 'delete_episode', ?, 'pending', 0, ?, NULL, ?, NULL)`,
          outboxId,
          JSON.stringify({ episode_uuid: existing.graphiti_episode_id, auto_log_id: id }),
          now,
          now,
        );
      }
    });
    return { log: (await this.getAutoLog(id))!, outbox_id: outboxId };
  }

  // ==================== Distillation Cursors ====================

  async getDistillationCursor(sessionId: string): Promise<MemoryDistillationCursorRecord | undefined> {
    const row = await this.db.get<MemoryDistillationCursorRecord>(
      `SELECT * FROM memory_distillation_cursors WHERE session_id = ?`,
      sessionId,
    );
    return row ?? undefined;
  }

  async upsertDistillationCursor(input: {
    session_id: string;
    last_entry_id: number;
    status: "idle" | "running" | "failed";
    last_error?: string | null;
  }): Promise<void> {
    const now = Date.now();
    await this.db.run(
      `INSERT INTO memory_distillation_cursors (
        session_id, last_entry_id, last_distilled_at, status, last_error
      ) VALUES (?, ?, ?, ?, ?)
      ON CONFLICT(session_id) DO UPDATE SET
        last_entry_id = MAX(memory_distillation_cursors.last_entry_id, excluded.last_entry_id),
        last_distilled_at = excluded.last_distilled_at,
        status = excluded.status,
        last_error = excluded.last_error`,
      input.session_id,
      input.last_entry_id,
      now,
      input.status,
      input.last_error ?? null,
    );
  }

  // ==================== Sync Outbox ====================

  private mapOutbox(row: {
    id: string;
    op_type: MemoryOutboxOpType;
    payload_json: string;
    status: MemoryOutboxStatus;
    attempts: number;
    next_retry_at: number;
    last_error: string | null;
    created_at: number;
    synced_at: number | null;
  }): MemorySyncOutboxRecord {
    return {
      id: row.id,
      op_type: row.op_type,
      payload: parseJsonObject(row.payload_json),
      status: row.status,
      attempts: row.attempts,
      next_retry_at: row.next_retry_at,
      last_error: row.last_error,
      created_at: row.created_at,
      synced_at: row.synced_at,
    };
  }

  async enqueueOutbox(
    opType: MemoryOutboxOpType,
    payload: Record<string, unknown>,
  ): Promise<MemorySyncOutboxRecord> {
    const now = Date.now();
    const id = newId("obx");
    await this.db.run(
      `INSERT INTO memory_sync_outbox (
        id, op_type, payload_json, status, attempts, next_retry_at, last_error, created_at, synced_at
      ) VALUES (?, ?, ?, 'pending', 0, ?, NULL, ?, NULL)`,
      id,
      opType,
      JSON.stringify(payload),
      now,
      now,
    );
    const row = await this.db.get<{
      id: string;
      op_type: MemoryOutboxOpType;
      payload_json: string;
      status: MemoryOutboxStatus;
      attempts: number;
      next_retry_at: number;
      last_error: string | null;
      created_at: number;
      synced_at: number | null;
    }>(`SELECT * FROM memory_sync_outbox WHERE id = ?`, id);
    return this.mapOutbox(row!);
  }

  async listDueOutbox(now = Date.now(), limit = 20): Promise<MemorySyncOutboxRecord[]> {
    const rows = await this.db.all<{
      id: string;
      op_type: MemoryOutboxOpType;
      payload_json: string;
      status: MemoryOutboxStatus;
      attempts: number;
      next_retry_at: number;
      last_error: string | null;
      created_at: number;
      synced_at: number | null;
    }>(
      `SELECT * FROM memory_sync_outbox
       WHERE status = 'pending' AND next_retry_at <= ?
       ORDER BY created_at ASC
       LIMIT ?`,
      now,
      limit,
    );
    return rows.map((r) => this.mapOutbox(r));
  }

  async markOutboxSynced(id: string): Promise<void> {
    const now = Date.now();
    await this.db.run(
      `UPDATE memory_sync_outbox SET status = 'synced', synced_at = ?, last_error = NULL WHERE id = ?`,
      now,
      id,
    );
  }

  async markOutboxRetryOrFailed(
    id: string,
    error: string,
    maxAttempts = 10,
    baseBackoffMs = 5_000,
  ): Promise<MemorySyncOutboxRecord | undefined> {
    const existing = await this.db.get<{ attempts: number }>(
      `SELECT attempts FROM memory_sync_outbox WHERE id = ?`,
      id,
    );
    if (!existing) return undefined;
    const nextAttempts = existing.attempts + 1;
    const failed = nextAttempts >= maxAttempts;
    const delayMs = Math.min(baseBackoffMs * Math.pow(2, nextAttempts - 1), 30 * 60 * 1000);
    const nextRetryAt = Date.now() + delayMs;
    await this.db.run(
      `UPDATE memory_sync_outbox
       SET status = ?, attempts = ?, next_retry_at = ?, last_error = ?
       WHERE id = ?`,
      failed ? "failed" : "pending",
      nextAttempts,
      nextRetryAt,
      error.slice(0, 1000),
      id,
    );
    const row = await this.db.get<{
      id: string;
      op_type: MemoryOutboxOpType;
      payload_json: string;
      status: MemoryOutboxStatus;
      attempts: number;
      next_retry_at: number;
      last_error: string | null;
      created_at: number;
      synced_at: number | null;
    }>(`SELECT * FROM memory_sync_outbox WHERE id = ?`, id);
    return row ? this.mapOutbox(row) : undefined;
  }

  async getOutboxStats(): Promise<{ pending: number; synced: number; failed: number }> {
    const rows = await this.db.all<{ status: MemoryOutboxStatus; cnt: number }>(
      `SELECT status, COUNT(*) AS cnt FROM memory_sync_outbox GROUP BY status`,
    );
    const stats = { pending: 0, synced: 0, failed: 0 };
    for (const r of rows) {
      stats[r.status] = r.cnt;
    }
    return stats;
  }

  // ==================== Rebuild Snapshot Builder ====================

  async buildRebuildEpisodes(): Promise<Array<{
    name: string;
    type: "json";
    source_description: string;
    reference_time: string;
    body: Record<string, unknown>;
  }>> {
    const [entities, relations, facts, episodes, reminders] = await Promise.all([
      this.listEntities(),
      this.listRelations({ status: "active" }),
      this.listFacts({ status: "active" }),
      this.listEpisodes({ limit: 500 }),
      this.listReminders({ status: "active", limit: 500 }),
    ]);

    const entityNameMap = new Map(entities.map((e) => [e.id, `${e.canonical_name}(${e.display_label})`]));
    const items: Array<{
      sortKey: number;
      name: string;
      type: "json";
      source_description: string;
      reference_time: string;
      body: Record<string, unknown>;
    }> = [];

    for (const e of entities) {
      items.push({
        sortKey: e.created_at,
        name: `entity:${e.id}`,
        type: "json",
        source_description: "sqlite_rebuild:entity",
        reference_time: new Date(e.created_at).toISOString(),
        body: {
          kind: "entity",
          entity_id: e.id,
          entity_type: e.entity_type,
          canonical_name: e.canonical_name,
          display_label: e.display_label,
          aliases: e.aliases,
          core_summary: e.core_summary,
          meta: e.meta,
        },
      });
    }

    for (const r of relations) {
      items.push({
        sortKey: r.created_at,
        name: `relation:${r.id}`,
        type: "json",
        source_description: "sqlite_rebuild:relation",
        reference_time: new Date(r.created_at).toISOString(),
        body: {
          kind: "relation",
          from: entityNameMap.get(r.from_entity_id) ?? r.from_entity_id,
          relation_type: r.relation_type,
          to: entityNameMap.get(r.to_entity_id) ?? r.to_entity_id,
          valid_from: r.valid_from,
        },
      });
    }

    for (const f of facts) {
      items.push({
        sortKey: f.created_at,
        name: `fact:${f.id}`,
        type: "json",
        source_description: `sqlite_rebuild:fact:${f.domain}`,
        reference_time: f.valid_from ? `${f.valid_from}T00:00:00Z` : new Date(f.created_at).toISOString(),
        body: {
          kind: "fact",
          entity: entityNameMap.get(f.entity_id) ?? f.entity_id,
          entity_id: f.entity_id,
          domain: f.domain,
          category: f.category,
          fact_key: f.fact_key,
          summary: f.summary,
          is_redline: f.is_redline,
          payload: f.payload,
        },
      });
    }

    for (const ep of episodes) {
      items.push({
        sortKey: ep.created_at,
        name: `episode:${ep.id}`,
        type: "json",
        source_description: `sqlite_rebuild:episode:${ep.domain}`,
        reference_time: ep.occurred_at.includes("T") ? ep.occurred_at : `${ep.occurred_at}T00:00:00Z`,
        body: {
          kind: "episode",
          domain: ep.domain,
          event_type: ep.event_type,
          title: ep.title,
          occurred_at: ep.occurred_at,
          summary: ep.summary,
          participants: ep.participant_ids.map((id) => entityNameMap.get(id) ?? id),
          detail: ep.detail,
        },
      });
    }

    for (const rem of reminders) {
      items.push({
        sortKey: rem.created_at,
        name: `reminder:${rem.id}`,
        type: "json",
        source_description: `sqlite_rebuild:reminder:${rem.domain}`,
        reference_time: new Date(rem.created_at).toISOString(),
        body: {
          kind: "reminder",
          entity: rem.entity_id ? (entityNameMap.get(rem.entity_id) ?? rem.entity_id) : "全家",
          domain: rem.domain,
          title: rem.title,
          due_at: rem.due_at,
          recurrence_rule: rem.recurrence_rule,
          notes: rem.notes,
        },
      });
    }

    items.sort((a, b) => a.sortKey - b.sortKey);
    return items.map(({ sortKey: _s, ...rest }) => rest);
  }

  // ==================== Scribe Jobs Queue ====================

  private mapScribeJob(row: {
    id: string;
    session_id: string;
    conversation_id: string;
    from_entry_id: number;
    to_entry_id: number;
    trigger: MemoryScribeTrigger;
    status: MemoryScribeJobStatus;
    scribe_conversation_id: string | null;
    attempts: number;
    result_json: string;
    last_error: string | null;
    created_at: number;
    started_at: number | null;
    finished_at: number | null;
  }): MemoryScribeJobRecord {
    return {
      id: row.id,
      session_id: row.session_id,
      conversation_id: row.conversation_id,
      from_entry_id: Number(row.from_entry_id),
      to_entry_id: Number(row.to_entry_id),
      trigger: row.trigger,
      status: row.status,
      scribe_conversation_id: row.scribe_conversation_id,
      attempts: Number(row.attempts),
      result: parseJsonObject(row.result_json) as MemoryScribeJobResult,
      last_error: row.last_error,
      created_at: Number(row.created_at),
      started_at: row.started_at !== null ? Number(row.started_at) : null,
      finished_at: row.finished_at !== null ? Number(row.finished_at) : null,
    };
  }

  async enqueueScribeJob(input: {
    session_id: string;
    conversation_id: string;
    from_entry_id: number;
    to_entry_id: number;
    trigger: MemoryScribeTrigger;
  }): Promise<{ job: MemoryScribeJobRecord; created: boolean }> {
    const id = newId("scr");
    const now = Date.now();
    const inserted = await this.db.runCounted(
      `INSERT OR IGNORE INTO memory_scribe_jobs (
        id, session_id, conversation_id, from_entry_id, to_entry_id, trigger, status,
        scribe_conversation_id, attempts, result_json, last_error, created_at, started_at, finished_at
      ) VALUES (?, ?, ?, ?, ?, ?, 'pending', NULL, 0, '{}', NULL, ?, NULL, NULL)`,
      id,
      input.session_id,
      input.conversation_id,
      input.from_entry_id,
      input.to_entry_id,
      input.trigger,
      now,
    );
    if (inserted > 0) {
      return { job: (await this.getScribeJob(id))!, created: true };
    }
    const existing = await this.db.get<Parameters<MemoryRepository["mapScribeJob"]>[0]>(
      `SELECT * FROM memory_scribe_jobs WHERE session_id = ? AND to_entry_id = ? LIMIT 1`,
      input.session_id,
      input.to_entry_id,
    );
    return { job: this.mapScribeJob(existing!), created: false };
  }

  async getScribeJob(id: string): Promise<MemoryScribeJobRecord | undefined> {
    const row = await this.db.get<Parameters<MemoryRepository["mapScribeJob"]>[0]>(
      `SELECT * FROM memory_scribe_jobs WHERE id = ?`,
      id,
    );
    return row ? this.mapScribeJob(row) : undefined;
  }

  async getScribeJobByScribeConversationId(
    scribeConvId: string,
  ): Promise<MemoryScribeJobRecord | undefined> {
    const row = await this.db.get<Parameters<MemoryRepository["mapScribeJob"]>[0]>(
      `SELECT * FROM memory_scribe_jobs WHERE scribe_conversation_id = ? LIMIT 1`,
      scribeConvId,
    );
    return row ? this.mapScribeJob(row) : undefined;
  }

  async listScribeJobs(opts?: {
    session_id?: string;
    status?: MemoryScribeJobStatus;
    limit?: number;
  }): Promise<MemoryScribeJobRecord[]> {
    const clauses: string[] = [];
    const params: SqliteValue[] = [];
    if (opts?.session_id) {
      clauses.push("session_id = ?");
      params.push(opts.session_id);
    }
    if (opts?.status) {
      clauses.push("status = ?");
      params.push(opts.status);
    }
    const where = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const limit = Math.min(Math.max(opts?.limit ?? 50, 1), 200);
    params.push(limit);
    const rows = await this.db.all<Parameters<MemoryRepository["mapScribeJob"]>[0]>(
      `SELECT * FROM memory_scribe_jobs ${where} ORDER BY created_at ASC LIMIT ?`,
      ...params,
    );
    return rows.map((r) => this.mapScribeJob(r));
  }

  async recoverInterruptedScribeJobs(maxAttempts = 3): Promise<{ reset: number; failed: number }> {
    const now = Date.now();
    const reset = await this.db.runCounted(
      `UPDATE memory_scribe_jobs
       SET status = 'pending', started_at = NULL
       WHERE status = 'running' AND attempts < ?`,
      maxAttempts,
    );
    const failed = await this.db.runCounted(
      `UPDATE memory_scribe_jobs
       SET status = 'failed', finished_at = ?, last_error = COALESCE(last_error, 'Exceeded max attempts after process restart')
       WHERE status = 'running' AND attempts >= ?`,
      now,
      maxAttempts,
    );
    return { reset, failed };
  }

  async claimNextPendingScribeJob(
    busySessionIds: ReadonlySet<string>,
  ): Promise<MemoryScribeJobRecord | undefined> {
    const candidates = await this.listScribeJobs({ status: "pending", limit: 30 });
    const target = candidates.find((j) => !busySessionIds.has(j.session_id));
    if (!target) return undefined;
    const now = Date.now();
    const updated = await this.db.runCounted(
      `UPDATE memory_scribe_jobs
       SET status = 'running', attempts = attempts + 1, started_at = ?, last_error = NULL
       WHERE id = ? AND status = 'pending'`,
      now,
      target.id,
    );
    if (updated === 0) return undefined;
    return this.getScribeJob(target.id);
  }

  async setScribeJobConversationId(jobId: string, scribeConversationId: string): Promise<void> {
    await this.db.run(
      `UPDATE memory_scribe_jobs SET scribe_conversation_id = ? WHERE id = ?`,
      scribeConversationId,
      jobId,
    );
  }

  async finishScribeJob(
    jobId: string,
    status: "completed" | "skipped" | "failed" | "pending",
    result: MemoryScribeJobResult,
    lastError?: string | null,
  ): Promise<MemoryScribeJobRecord | undefined> {
    const now = Date.now();
    const finishedAt = status === "pending" ? null : now;
    await this.db.run(
      `UPDATE memory_scribe_jobs
       SET status = ?, result_json = ?, last_error = ?, finished_at = ?
       WHERE id = ?`,
      status,
      JSON.stringify(result),
      lastError ?? null,
      finishedAt,
      jobId,
    );
    return this.getScribeJob(jobId);
  }

  async listRecentScribeConvMappings(limit = 200): Promise<Array<{ scribe_conversation_id: string; job: MemoryScribeJobRecord }>> {
    const rows = await this.db.all<Parameters<MemoryRepository["mapScribeJob"]>[0]>(
      `SELECT * FROM memory_scribe_jobs
       WHERE scribe_conversation_id IS NOT NULL
       ORDER BY created_at DESC
       LIMIT ?`,
      limit,
    );
    return rows
      .filter((r) => Boolean(r.scribe_conversation_id))
      .map((r) => ({
        scribe_conversation_id: r.scribe_conversation_id!,
        job: this.mapScribeJob(r),
      }));
  }

  // ==================== Dreaming Runs Audit & Single-Flight Lock ====================

  private mapDreamingRun(row: {
    id: string;
    trigger: MemoryDreamingTrigger;
    status: MemoryDreamingRunStatus;
    window_start_at: number;
    window_end_at: number;
    stats_json: string;
    actions_json: string;
    summary: string;
    error: string | null;
    heartbeat_at: number;
    started_at: number;
    finished_at: number | null;
  }): MemoryDreamingRunRecord {
    const rawStats = parseJsonObject(row.stats_json);
    const stats: MemoryDreamingStats = {
      sessions_harvested: Number(rawStats.sessions_harvested ?? 0),
      auto_logs_scanned: Number(rawStats.auto_logs_scanned ?? 0),
      episodes_scanned: Number(rawStats.episodes_scanned ?? 0),
      l0_merged: Number(rawStats.l0_merged ?? 0),
      l0_decayed: Number(rawStats.l0_decayed ?? 0),
      proposals_created: Number(rawStats.proposals_created ?? 0),
      summaries_updated: Number(rawStats.summaries_updated ?? 0),
      tokens_used: Number(rawStats.tokens_used ?? 0),
    };
    let actions: MemoryDreamingAction[] = [];
    try {
      const parsed = JSON.parse(row.actions_json);
      if (Array.isArray(parsed)) actions = parsed as MemoryDreamingAction[];
    } catch {
      actions = [];
    }
    return {
      id: row.id,
      trigger: row.trigger,
      status: row.status,
      window_start_at: Number(row.window_start_at),
      window_end_at: Number(row.window_end_at),
      stats,
      actions,
      summary: row.summary,
      error: row.error,
      heartbeat_at: Number(row.heartbeat_at),
      started_at: Number(row.started_at),
      finished_at: row.finished_at !== null ? Number(row.finished_at) : null,
    };
  }

  async findActiveDreamingRun(staleThresholdMs = 30 * 60_000): Promise<MemoryDreamingRunRecord | undefined> {
    const now = Date.now();
    const cutoff = now - staleThresholdMs;
    // Automatically expire stale interrupted runs whose heartbeat timed out
    await this.db.run(
      `UPDATE memory_dreaming_runs
       SET status = 'failed', error = COALESCE(error, 'Heartbeat expired (>30min)'), finished_at = ?
       WHERE status = 'running' AND heartbeat_at < ?`,
      now,
      cutoff,
    );
    const row = await this.db.get<Parameters<MemoryRepository["mapDreamingRun"]>[0]>(
      `SELECT * FROM memory_dreaming_runs
       WHERE status = 'running' AND heartbeat_at >= ?
       ORDER BY started_at DESC LIMIT 1`,
      cutoff,
    );
    return row ? this.mapDreamingRun(row) : undefined;
  }

  async createDreamingRun(input: {
    trigger: MemoryDreamingTrigger;
    window_start_at: number;
    window_end_at: number;
  }): Promise<MemoryDreamingRunRecord> {
    const id = newId("drm");
    const now = Date.now();
    const emptyStats: MemoryDreamingStats = {
      sessions_harvested: 0,
      auto_logs_scanned: 0,
      episodes_scanned: 0,
      l0_merged: 0,
      l0_decayed: 0,
      proposals_created: 0,
      summaries_updated: 0,
      tokens_used: 0,
    };
    await this.db.run(
      `INSERT INTO memory_dreaming_runs (
        id, trigger, status, window_start_at, window_end_at, stats_json, actions_json,
        summary, error, heartbeat_at, started_at, finished_at
      ) VALUES (?, ?, 'running', ?, ?, ?, '[]', '', NULL, ?, ?, NULL)`,
      id,
      input.trigger,
      input.window_start_at,
      input.window_end_at,
      JSON.stringify(emptyStats),
      now,
      now,
    );
    return (await this.getDreamingRun(id))!;
  }

  async getDreamingRun(id: string): Promise<MemoryDreamingRunRecord | undefined> {
    const row = await this.db.get<Parameters<MemoryRepository["mapDreamingRun"]>[0]>(
      `SELECT * FROM memory_dreaming_runs WHERE id = ?`,
      id,
    );
    return row ? this.mapDreamingRun(row) : undefined;
  }

  async heartbeatDreamingRun(id: string): Promise<void> {
    await this.db.run(
      `UPDATE memory_dreaming_runs SET heartbeat_at = ? WHERE id = ? AND status = 'running'`,
      Date.now(),
      id,
    );
  }

  async finishDreamingRun(
    id: string,
    patch: {
      status: "completed" | "failed";
      stats: MemoryDreamingStats;
      actions: MemoryDreamingAction[];
      summary: string;
      error?: string | null;
    },
  ): Promise<MemoryDreamingRunRecord | undefined> {
    const now = Date.now();
    await this.db.run(
      `UPDATE memory_dreaming_runs
       SET status = ?, stats_json = ?, actions_json = ?, summary = ?, error = ?, heartbeat_at = ?, finished_at = ?
       WHERE id = ?`,
      patch.status,
      JSON.stringify(patch.stats),
      JSON.stringify(patch.actions),
      patch.summary,
      patch.error ?? null,
      now,
      now,
      id,
    );
    return this.getDreamingRun(id);
  }

  async getLastCompletedDreamingRun(): Promise<MemoryDreamingRunRecord | undefined> {
    const row = await this.db.get<Parameters<MemoryRepository["mapDreamingRun"]>[0]>(
      `SELECT * FROM memory_dreaming_runs
       WHERE status = 'completed'
       ORDER BY finished_at DESC LIMIT 1`,
    );
    return row ? this.mapDreamingRun(row) : undefined;
  }

  async listDreamingRuns(limit = 20): Promise<MemoryDreamingRunRecord[]> {
    const capped = Math.min(Math.max(limit, 1), 100);
    const rows = await this.db.all<Parameters<MemoryRepository["mapDreamingRun"]>[0]>(
      `SELECT * FROM memory_dreaming_runs ORDER BY started_at DESC LIMIT ?`,
      capped,
    );
    return rows.map((r) => this.mapDreamingRun(r));
  }

  /**
   * Deterministic SQL scan for abnormal metric trends (Dreaming Step 3):
   * 1. Consecutive >= 2 recent readings with `abnormal_flag IN ('high', 'low', 'critical')`
   * 2. Consecutive 3 recent readings strictly monotonic in the same direction with >= 15% cumulative change
   */
  async findAbnormalMetricTrends(): Promise<
    Array<{
      entity_id: string;
      metric_key: string;
      metric_label: string;
      domain: MemoryDomain;
      unit: string;
      ref_low: number | null;
      ref_high: number | null;
      latest_measured_at: string;
      reason: "consecutive_abnormal" | "monotonic_shift_15pct";
      recent_points: MemoryMetricRecord[];
      change_pct?: number;
    }>
  > {
    const keys = await this.listMetricKeys();
    const hits: Array<{
      entity_id: string;
      metric_key: string;
      metric_label: string;
      domain: MemoryDomain;
      unit: string;
      ref_low: number | null;
      ref_high: number | null;
      latest_measured_at: string;
      reason: "consecutive_abnormal" | "monotonic_shift_15pct";
      recent_points: MemoryMetricRecord[];
      change_pct?: number;
    }> = [];

    for (const k of keys) {
      if (k.count < 2) continue;
      const series = await this.queryMetricSeries({
        entity_id: k.entity_id,
        metric_key: k.metric_key,
        limit: 50,
      });
      const pts = series.points;
      if (pts.length < 2) continue;
      const last2 = pts.slice(-2);
      const latest = pts[pts.length - 1]!;

      const consecutiveAbnormal = last2.every(
        (p) =>
          p.abnormal_flag === "high" ||
          p.abnormal_flag === "low" ||
          p.abnormal_flag === "critical",
      );
      if (consecutiveAbnormal) {
        hits.push({
          entity_id: k.entity_id,
          metric_key: k.metric_key,
          metric_label: series.metric_label,
          domain: k.domain,
          unit: series.unit,
          ref_low: series.ref_low,
          ref_high: series.ref_high,
          latest_measured_at: latest.measured_at,
          reason: "consecutive_abnormal",
          recent_points: pts.slice(-5),
        });
        continue;
      }

      if (pts.length >= 3) {
        const last3 = pts.slice(-3);
        const [a, b, c] = [last3[0]!.value_num, last3[1]!.value_num, last3[2]!.value_num];
        const strictlyUp = a < b && b < c;
        const strictlyDown = a > b && b > c;
        const base = Math.abs(a);
        const changePct = base > 1e-9 ? Math.abs(c - a) / base : 0;
        if ((strictlyUp || strictlyDown) && changePct >= 0.15) {
          hits.push({
            entity_id: k.entity_id,
            metric_key: k.metric_key,
            metric_label: series.metric_label,
            domain: k.domain,
            unit: series.unit,
            ref_low: series.ref_low,
            ref_high: series.ref_high,
            latest_measured_at: latest.measured_at,
            reason: "monotonic_shift_15pct",
            recent_points: pts.slice(-5),
            change_pct: Number((changePct * 100).toFixed(1)),
          });
        }
      }
    }

    return hits;
  }
}
