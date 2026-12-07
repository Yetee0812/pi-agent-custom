import type { NodeSqliteDatabase } from "@earendil-works/pi-durable/storage/sqlite/node";
import { newId } from "../store/repositories.js";
import { MEMORY_REQUIRED_TABLES } from "./ddl.js";
import type {
  MemoryFamily,
  MemoryHealthStatus,
  MemoryMatter,
  MemoryMember,
  MemoryOperator,
} from "./types.js";

export class MemoryRepository {
  constructor(private readonly db: NodeSqliteDatabase) {}

  async health(): Promise<MemoryHealthStatus> {
    const missing: string[] = [];
    for (const table of MEMORY_REQUIRED_TABLES) {
      const row = await this.db.get<{ name: string }>(
        `SELECT name FROM sqlite_master WHERE type = 'table' AND name = ?`,
        table,
      );
      if (!row) missing.push(table);
    }
    return {
      status: missing.length === 0 ? "ok" : "degraded",
      tables_ok: missing.length === 0,
      missing_tables: missing,
    };
  }

  async createOperator(displayName: string, id?: string): Promise<MemoryOperator> {
    const now = Date.now();
    const row: MemoryOperator = {
      id: id ?? newId("mop"),
      display_name: displayName,
      created_at: now,
    };
    await this.db.run(
      `INSERT INTO mem_operators (id, display_name, created_at) VALUES (?, ?, ?)`,
      row.id,
      row.display_name,
      row.created_at,
    );
    return row;
  }

  async getOperator(id: string): Promise<MemoryOperator | null> {
    const row = await this.db.get<MemoryOperator>(
      `SELECT id, display_name, created_at FROM mem_operators WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async createFamily(name: string, id?: string): Promise<MemoryFamily> {
    const now = Date.now();
    const row: MemoryFamily = {
      id: id ?? newId("mfam"),
      name,
      created_at: now,
    };
    await this.db.run(
      `INSERT INTO mem_families (id, name, created_at) VALUES (?, ?, ?)`,
      row.id,
      row.name,
      row.created_at,
    );
    return row;
  }

  async getFamily(id: string): Promise<MemoryFamily | null> {
    const row = await this.db.get<MemoryFamily>(
      `SELECT id, name, created_at FROM mem_families WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async grantFamilyAccess(operatorId: string, familyId: string, role = "caregiver"): Promise<void> {
    const now = Date.now();
    await this.db.run(
      `INSERT OR REPLACE INTO mem_family_access (operator_id, family_id, role, created_at)
       VALUES (?, ?, ?, ?)`,
      operatorId,
      familyId,
      role,
      now,
    );
  }

  async hasFamilyAccess(operatorId: string, familyId: string): Promise<boolean> {
    const row = await this.db.get<{ operator_id: string }>(
      `SELECT operator_id FROM mem_family_access WHERE operator_id = ? AND family_id = ?`,
      operatorId,
      familyId,
    );
    return Boolean(row);
  }

  async createMember(input: {
    family_id: string;
    name: string;
    relation?: string;
    id?: string;
  }): Promise<MemoryMember> {
    const now = Date.now();
    const row: MemoryMember = {
      id: input.id ?? newId("mmem"),
      family_id: input.family_id,
      name: input.name,
      relation: input.relation?.trim() ?? "",
      created_at: now,
    };
    await this.db.run(
      `INSERT INTO mem_members (id, family_id, name, relation, created_at) VALUES (?, ?, ?, ?, ?)`,
      row.id,
      row.family_id,
      row.name,
      row.relation,
      row.created_at,
    );
    return row;
  }

  async getMember(id: string): Promise<MemoryMember | null> {
    const row = await this.db.get<MemoryMember>(
      `SELECT id, family_id, name, relation, created_at FROM mem_members WHERE id = ?`,
      id,
    );
    return row ?? null;
  }

  async createMatter(input: {
    family_id: string;
    member_id: string;
    title: string;
    id?: string;
  }): Promise<MemoryMatter> {
    const now = Date.now();
    const row: MemoryMatter = {
      id: input.id ?? newId("mmat"),
      family_id: input.family_id,
      member_id: input.member_id,
      title: input.title,
      created_at: now,
    };
    await this.db.run(
      `INSERT INTO mem_matters (id, family_id, member_id, title, created_at) VALUES (?, ?, ?, ?, ?)`,
      row.id,
      row.family_id,
      row.member_id,
      row.title,
      row.created_at,
    );
    return row;
  }

  async getMatter(id: string): Promise<MemoryMatter | null> {
    const row = await this.db.get<MemoryMatter>(
      `SELECT id, family_id, member_id, title, created_at FROM mem_matters WHERE id = ?`,
      id,
    );
    return row ?? null;
  }
}
