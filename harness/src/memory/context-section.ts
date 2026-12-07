import { section, type PromptSection } from "@earendil-works/pi-durable";
import type { MemoryRepository } from "../store/memory-repository.js";
import type {
  MemoryEntityRecord,
  MemoryFactRecord,
  MemoryRelationRecord,
  MemoryReminderRecord,
} from "../store/types.js";

export const MEMORY_TOOL_NAMES = [
  "memory_recall",
  "memory_member_dossier",
  "memory_metrics_query",
  "memory_reminders_list",
  "memory_remember",
  "memory_propose",
  "memory_export_markdown",
] as const;

export const SCRIBE_TOOL_NAMES = [
  "memory_recall",
  "memory_member_dossier",
  "memory_metrics_query",
  "memory_reminders_list",
  "memory_remember",
  "memory_propose",
] as const;

export interface FamilyContextSnapshotData {
  entities: MemoryEntityRecord[];
  relations: MemoryRelationRecord[];
  redlines: MemoryFactRecord[];
  upcomingReminders: MemoryReminderRecord[];
  todayDate: string; // YYYY-MM-DD (no hour/minute/second -> protects KV Cache!)
}

function addDaysIso(dateIso: string, days: number): string {
  const d = new Date(`${dateIso}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

/**
 * Formats a strictly deterministic, KV-cache-friendly `family_context` prompt block.
 * - Never includes second/millisecond timestamps (only YYYY-MM-DD dates)
 * - Deterministic ordering by canonical ID / date
 * - Hard-capped by `maxTokens` (approximated at ~2.5 chars/token for mixed CJK/ASCII)
 */
export function formatFamilyContextText(
  data: FamilyContextSnapshotData,
  maxTokens = 800,
): string | undefined {
  const { entities, relations, redlines, upcomingReminders, todayDate } = data;
  if (entities.length === 0 && redlines.length === 0 && upcomingReminders.length === 0) {
    return [
      "Family Long-Term Memory is active (no family members recorded yet).",
      "Memory Protocol (IMPORTANT — Primary Agent Direct-Write Responsibility):",
      "- The Family Long-Term Memory system (`memory_*` tools) is the authoritative cross-session persistent store. NEVER substitute ad-hoc `/workspace` files for long-term memory unless the user explicitly asks to write/export a file.",
      "- Before answering questions about family health, members, assets, kids, or home history, query `memory_recall`, `memory_member_dossier`, `memory_metrics_query`, or `memory_reminders_list`.",
      "- Daily preferences, hobbies, casual kids/home notes (L0): call `memory_remember` directly in this turn (domains: `family_life` | `kids` | `home`).",
      "- Medical reports/visits, allergies, diagnoses, medications, lab metrics, policies/documents/IDs, kids' growth milestones, member/relation edits, and reminders (L1): IMMEDIATELY call `memory_propose` in the same turn (attach any `file_id` from uploaded images/PDFs; mask ID/bank/policy numbers to last 4 digits only) so the user sees the confirmation card.",
    ].join("\n");
  }

  const entityMap = new Map(entities.map((e) => [e.id, e]));
  const peopleAndPets = entities.filter(
    (e) => e.entity_type === "person" || e.entity_type === "pet",
  );
  const lines: string[] = [];

  // 1. Household members & kinship skeleton
  if (peopleAndPets.length > 0) {
    const memberSummary = peopleAndPets
      .map((e) => `${e.canonical_name}(${e.display_label}, ${e.id})`)
      .join(" | ");
    lines.push(`Family Members: ${memberSummary}`);
  } else if (entities.length > 0) {
    const entitySummary = entities
      .slice(0, 12)
      .map((e) => `${e.canonical_name}(${e.display_label}, ${e.id})`)
      .join(" | ");
    lines.push(`Family Entities: ${entitySummary}`);
  }

  if (relations.length > 0) {
    const relStrings = relations
      .slice(0, 20)
      .map((r) => {
        const from = entityMap.get(r.from_entity_id);
        const to = entityMap.get(r.to_entity_id);
        const fromLabel = from ? `${from.canonical_name}(${from.display_label})` : r.from_entity_id;
        const toLabel = to ? `${to.canonical_name}(${to.display_label})` : r.to_entity_id;
        return `${fromLabel} -[${r.relation_type}]-> ${toLabel}`;
      });
    lines.push(`Kinship: ${relStrings.join("; ")}`);
  }

  // 2. High-risk redlines (allergies, chronic conditions, active medications)
  if (redlines.length > 0) {
    lines.push("", "Health & Safety Redlines (Authoritative):");
    const byEntity = new Map<string, MemoryFactRecord[]>();
    for (const f of redlines) {
      const list = byEntity.get(f.entity_id) ?? [];
      list.push(f);
      byEntity.set(f.entity_id, list);
    }
    for (const [entId, facts] of byEntity.entries()) {
      const ent = entityMap.get(entId);
      const label = ent ? `${ent.canonical_name}(${ent.display_label})` : entId;
      const items = facts.map((f) => `[${f.category}] ${f.summary}`).join("; ");
      lines.push(`- ${label}: ${items}`);
    }
  }

  // 3. Due reminders (overdue + next 7 days, date-only for KV cache stability)
  if (upcomingReminders.length > 0) {
    lines.push("", `Reminders (overdue & within 7 days of ${todayDate}):`);
    for (const rem of upcomingReminders.slice(0, 12)) {
      const dueDate = rem.due_at.slice(0, 10);
      const ent = rem.entity_id ? entityMap.get(rem.entity_id) : undefined;
      const who = ent ? `${ent.display_label}` : "全家";
      const tag = dueDate < todayDate ? "OVERDUE" : dueDate === todayDate ? "TODAY" : dueDate;
      lines.push(`- [${tag}] (${who}/${rem.domain}) ${rem.title}`);
    }
  }

  // 4. Concise tool-use protocol
  lines.push(
    "",
    "Memory Protocol (IMPORTANT — Primary Agent Direct-Write Responsibility):",
    "- The Family Long-Term Memory system (`memory_*` tools) is the authoritative cross-session store; NEVER substitute `/workspace` markdown/CSV files for long-term memory unless the user explicitly asks to write/export files.",
    "- Always query `memory_recall`, `memory_member_dossier`, `memory_metrics_query`, or `memory_reminders_list` before answering questions about family medical history, medications, lab trends, policies/documents, kids' milestones, or home devices.",
    "- Never store full ID/bank/policy numbers in plain text; keep only last 4 digits and link original `file_id`.",
    "- Daily preferences, hobbies, or casual kids/home trivia (L0): call `memory_remember` directly in this turn (domains: `family_life` | `kids` | `home`).",
    "- Medical visits/reports, lab metrics, medications, allergies, policies/assets, kids' growth data, member edits, and reminders (L1): IMMEDIATELY call `memory_propose` in this turn (preserve any uploaded `file_id`) so the confirmation card appears.",
  );

  const fullText = lines.join("\n");
  const maxChars = Math.max(400, Math.floor(maxTokens * 2.5));
  if (fullText.length <= maxChars) {
    return fullText;
  }
  return `${fullText.slice(0, maxChars - 36)}\n[... truncated to fit context budget]`;
}

export async function loadFamilyContextSnapshot(
  memoryRepo: MemoryRepository,
  todayDate = new Date().toISOString().slice(0, 10),
): Promise<FamilyContextSnapshotData> {
  const cutoffDate = addDaysIso(todayDate, 7);
  const [entities, relations, redlines, upcomingReminders] = await Promise.all([
    memoryRepo.listEntities(),
    memoryRepo.listRelations({ status: "active" }),
    memoryRepo.listFacts({ status: "active", redline_only: true }),
    memoryRepo.listReminders({ status: "active", due_before: cutoffDate, limit: 20 }),
  ]);
  return {
    entities,
    relations,
    redlines,
    upcomingReminders,
    todayDate,
  };
}

export function createFamilyContextSection(opts: {
  memoryRepo: MemoryRepository;
  enabled: boolean;
  maxContextTokens: number;
  getTodayDate?: () => string;
}): PromptSection {
  return section("family_context", async (input) => {
    if (!opts.enabled) return undefined;
    const hasMemoryTool = input.agent.tools.some((t) =>
      (MEMORY_TOOL_NAMES as readonly string[]).includes(t.name),
    );
    if (!hasMemoryTool) return undefined;

    const todayDate = opts.getTodayDate ? opts.getTodayDate() : new Date().toISOString().slice(0, 10);
    const snapshot = await loadFamilyContextSnapshot(opts.memoryRepo, todayDate);
    return formatFamilyContextText(snapshot, opts.maxContextTokens);
  });
}
