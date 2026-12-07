import fs from "node:fs";
import path from "node:path";
import { defineExtension, defineTool, type Extension } from "@earendil-works/pi-durable";
import { arr, bool, num, obj, oneOf, opt, str } from "@earendil-works/pi-schema";

type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };
import type { MemoryConfig } from "../../config/schema.js";
import type { MemoryServiceClient } from "../../memory/client.js";
import { createFamilyContextSection } from "../../memory/context-section.js";
import { exportMemberMarkdown, type ExportFormat } from "../../memory/exporter.js";
import type { MemoryRepository } from "../../store/memory-repository.js";
import type {
  MemoryAutoLogRecord,
  MemoryDomain,
  MemoryOrigin,
  MemoryProposalAction,
  MemoryProposalKind,
  MemoryProposalRecord,
  MemoryProposalRiskLevel,
} from "../../store/types.js";

export interface MemoryCallerContext {
  origin: MemoryOrigin;
  sessionId: string;
  sessionExists: boolean;
  sessionActive: boolean;
  workspaceDir?: string;
}

export interface FamilyMemoryExtensionContext {
  config: MemoryConfig;
  memoryRepo: MemoryRepository;
  memoryClient: MemoryServiceClient;
  resolveCallerContext(conversationId: string): Promise<MemoryCallerContext>;
  onProposalsCreated(info: {
    sessionId: string;
    batchId: string;
    proposals: MemoryProposalRecord[];
    origin: MemoryOrigin;
    sessionExists: boolean;
    sessionActive: boolean;
  }): Promise<void>;
  onAutoSaved(info: {
    sessionId: string;
    logs: MemoryAutoLogRecord[];
    origin: MemoryOrigin;
    sessionExists: boolean;
    sessionActive: boolean;
  }): Promise<void>;
  getTodayDate?: () => string;
}

const VALID_DOMAINS = ["health", "family_life", "schedule", "assets", "kids", "home"] as const;
const L0_ALLOWED_DOMAINS = new Set<string>(["family_life", "kids", "home"]);

export function createFamilyMemoryExtension(ctx: FamilyMemoryExtensionContext): Extension {
  const familyContextSection = createFamilyContextSection({
    memoryRepo: ctx.memoryRepo,
    enabled: ctx.config.enabled,
    maxContextTokens: ctx.config.max_context_tokens,
    getTodayDate: ctx.getTodayDate,
  });

  // 1. memory_recall: parallel Graphiti hybrid search + SQLite FTS5 & facts merge with offline degradation
  const memoryRecallTool = defineTool({
    name: "memory_recall",
    description:
      "Search family long-term memory across both the Graphiti knowledge graph (semantic + BM25 + temporal) and the authoritative SQLite ledger (FTS5 + bi-temporal facts). Automatically degrades to SQLite FTS5 if Graphiti is offline. Runs on the Brain side with zero container startup.",
    parameters: obj({
      query: str({ description: "Natural language question or keywords to search" }),
      domain: opt(
        str({ description: "Optional domain filter: health | family_life | schedule | assets | kids | home" }),
      ),
      entity: opt(
        str({ description: "Optional member name, alias, or entity_id to narrow results" }),
      ),
      valid_only: opt(
        bool({ description: "If true (default), prioritize currently active/valid facts" }),
      ),
      limit: opt(num({ description: "Maximum number of results per engine (default 10)" })),
    }),
    replay: "safe",
    async execute(args) {
      const limit = Math.min(Math.max(Math.floor(args.limit ?? 10), 1), 30);
      const validOnly = args.valid_only ?? true;
      const entity = args.entity
        ? await ctx.memoryRepo.resolveEntityByNameOrAlias(args.entity)
        : undefined;

      const graphPromise = ctx.memoryClient.isEnabled()
        ? ctx.memoryClient
            .search({
              query: entity ? `${entity.canonical_name} ${args.query}` : args.query,
              valid_only: validOnly,
              num_results: limit,
            })
            .then((res) => ({ ok: true as const, res }))
            .catch((err) => ({
              ok: false as const,
              error: err instanceof Error ? err.message : String(err),
            }))
        : Promise.resolve({ ok: false as const, error: "memory-service disabled" });

      const ftsPromise = ctx.memoryRepo.searchFts(args.query, {
        domain: args.domain,
        limit,
      });

      const entityFactsPromise = entity
        ? ctx.memoryRepo.listFacts({
            entity_id: entity.id,
            domain: args.domain,
            ...(validOnly ? { status: "active" } : {}),
          })
        : Promise.resolve([]);

      const [graphOutcome, ftsMatches, entityFacts] = await Promise.all([
        graphPromise,
        ftsPromise,
        entityFactsPromise,
      ]);

      const merged: Array<{
        source: "sqlite_ledger" | "graphiti";
        domain: string;
        status: string;
        summary: string;
        valid_from?: string | null;
        valid_until?: string | null;
        file_ids?: string[];
        ref_id: string;
      }> = [];
      const seenSignatures = new Set<string>();

      // Authoritative SQLite facts first
      for (const f of entityFacts) {
        const sig = `fact:${f.summary.trim()}`;
        if (seenSignatures.has(sig)) continue;
        seenSignatures.add(sig);
        merged.push({
          source: "sqlite_ledger",
          domain: f.domain,
          status: f.status,
          summary: `[${f.category}] ${f.summary}`,
          valid_from: f.valid_from,
          valid_until: f.valid_until,
          file_ids: f.source_file_ids,
          ref_id: f.id,
        });
      }

      for (const match of ftsMatches) {
        if (match.ref_type === "fact") {
          const fact = await ctx.memoryRepo.getFact(match.ref_id);
          if (fact && (!validOnly || fact.status === "active")) {
            const sig = `fact:${fact.summary.trim()}`;
            if (!seenSignatures.has(sig)) {
              seenSignatures.add(sig);
              merged.push({
                source: "sqlite_ledger",
                domain: fact.domain,
                status: fact.status,
                summary: `[${fact.category}] ${fact.summary}`,
                valid_from: fact.valid_from,
                valid_until: fact.valid_until,
                file_ids: fact.source_file_ids,
                ref_id: fact.id,
              });
            }
          }
          continue;
        }
        if (match.ref_type === "episode") {
          const ep = await ctx.memoryRepo.getEpisode(match.ref_id);
          if (ep) {
            const sig = `ep:${ep.id}`;
            if (!seenSignatures.has(sig)) {
              seenSignatures.add(sig);
              merged.push({
                source: "sqlite_ledger",
                domain: ep.domain,
                status: "recorded",
                summary: `${ep.title}: ${ep.summary}`,
                valid_from: ep.occurred_at,
                valid_until: null,
                file_ids: ep.file_ids,
                ref_id: ep.id,
              });
            }
          }
          continue;
        }
        const sig = `${match.ref_type}:${match.ref_id}`;
        if (!seenSignatures.has(sig)) {
          seenSignatures.add(sig);
          merged.push({
            source: "sqlite_ledger",
            domain: match.domain,
            status: "active",
            summary: `${match.title} — ${match.body.slice(0, 240)}`,
            ref_id: match.ref_id,
          });
        }
      }

      if (graphOutcome.ok) {
        for (const edge of graphOutcome.res.results) {
          const sig = `graph:${edge.fact.trim()}`;
          if (seenSignatures.has(sig)) continue;
          seenSignatures.add(sig);
          merged.push({
            source: "graphiti",
            domain: args.domain ?? "open_world",
            status: edge.invalid_at ? "invalidated" : "valid",
            summary: `${edge.fact} (${edge.name})`,
            valid_from: edge.valid_at,
            valid_until: edge.invalid_at,
            ref_id: edge.uuid,
          });
        }
      }

      const lines: string[] = [
        `Memory recall for "${args.query}" (${merged.length} hit(s); graphiti=${graphOutcome.ok ? "online" : `degraded_to_sqlite_fts: ${graphOutcome.error}`})`,
      ];
      if (merged.length === 0) {
        lines.push("No matching memories found.");
      } else {
        for (const item of merged.slice(0, limit * 2)) {
          const window =
            item.valid_from || item.valid_until
              ? ` | valid: ${item.valid_from ?? "?"} ~ ${item.valid_until ?? "present"}`
              : "";
          const files =
            item.file_ids && item.file_ids.length > 0
              ? ` | files: ${item.file_ids.join(", ")}`
              : "";
          lines.push(
            `- [${item.source}][${item.domain}][${item.status}] ${item.summary}${window}${files} (id=${item.ref_id})`,
          );
        }
      }

      return {
        output: [{ type: "text", text: lines.join("\n") }],
        details: {
          graphiti_online: graphOutcome.ok,
          count: merged.length,
          results: merged,
        },
      };
    },
  });

  // 2. memory_member_dossier
  const memoryMemberDossierTool = defineTool({
    name: "memory_member_dossier",
    description:
      "Retrieve the complete structured dossier for a family member (by entity_id, canonical name, or alias like '爸爸'): attributes, active & historical facts, direct relatives' medical history, recent episodes, latest metrics, active reminders, and linked files.",
    parameters: obj({
      member: str({ description: "Entity ID, canonical name, or family alias (e.g. '爸爸', '张建国', 'ent_xxx')" }),
    }),
    replay: "safe",
    async execute(args) {
      const entity = await ctx.memoryRepo.resolveEntityByNameOrAlias(args.member);
      if (!entity) {
        const all = await ctx.memoryRepo.listEntities();
        const available = all.map((e) => `${e.canonical_name}(${e.display_label}, ${e.id})`).join(", ");
        return {
          isError: true,
          output: [
            {
              type: "text",
              text: `Member "${args.member}" not found. Known entities: ${available || "(none)"}`,
            },
          ],
        };
      }

      const dossier = await ctx.memoryRepo.getMemberDossier(entity.id);
      if (!dossier) {
        return {
          isError: true,
          output: [{ type: "text", text: `Failed to load dossier for ${entity.id}` }],
        };
      }

      const lines: string[] = [
        `# Member Dossier: ${dossier.entity.canonical_name} (${dossier.entity.display_label}, id=${dossier.entity.id})`,
        `Aliases: ${dossier.entity.aliases.join(", ") || "-"}`,
        `Meta: ${JSON.stringify(dossier.entity.meta)}`,
      ];
      if (dossier.entity.core_summary) {
        lines.push(`Summary: ${dossier.entity.core_summary}`);
      }

      lines.push("", `## Active Facts (${dossier.active_facts.length})`);
      for (const f of dossier.active_facts) {
        lines.push(
          `- [${f.domain}/${f.category}]${f.is_redline ? " [REDLINE]" : ""} ${f.summary} (key=${f.fact_key}, valid_from=${f.valid_from ?? "?"}${f.source_file_ids.length > 0 ? `, files=${f.source_file_ids.join(",")}` : ""})`,
        );
      }

      if (dossier.historical_facts.length > 0) {
        lines.push("", `## Historical Facts (${dossier.historical_facts.length})`);
        for (const f of dossier.historical_facts.slice(0, 10)) {
          lines.push(
            `- [${f.status}] [${f.domain}/${f.category}] ${f.summary} (${f.valid_from ?? "?"} ~ ${f.valid_until ?? "?"})`,
          );
        }
      }

      if (dossier.family_medical_history.length > 0) {
        lines.push("", `## Relatives' Medical History (${dossier.family_medical_history.length})`);
        for (const fh of dossier.family_medical_history) {
          lines.push(`- ${fh.relative_name} (${fh.relation_type}): [${fh.fact.category}] ${fh.fact.summary}`);
        }
      }

      if (dossier.latest_metrics.length > 0) {
        lines.push("", `## Latest Metrics (${dossier.latest_metrics.length})`);
        for (const m of dossier.latest_metrics) {
          lines.push(
            `- ${m.metric_label} (${m.metric_key}): ${m.value_num} ${m.unit}${m.abnormal_flag ? ` [${m.abnormal_flag}]` : ""} on ${m.measured_at.slice(0, 10)}`,
          );
        }
      }

      if (dossier.recent_episodes.length > 0) {
        lines.push("", `## Recent Episodes (${dossier.recent_episodes.length})`);
        for (const ep of dossier.recent_episodes.slice(0, 10)) {
          lines.push(
            `- ${ep.occurred_at.slice(0, 10)} [${ep.domain}/${ep.event_type}] ${ep.title}: ${ep.summary}${ep.file_ids.length > 0 ? ` (files=${ep.file_ids.join(",")})` : ""}`,
          );
        }
      }

      if (dossier.active_reminders.length > 0) {
        lines.push("", `## Active Reminders (${dossier.active_reminders.length})`);
        for (const r of dossier.active_reminders) {
          lines.push(`- ${r.due_at.slice(0, 10)} [${r.domain}] ${r.title}`);
        }
      }

      return {
        output: [{ type: "text", text: lines.join("\n") }],
        details: { dossier } as unknown as JsonValue,
      };
    },
  });

  // 3. memory_metrics_query
  const memoryMetricsQueryTool = defineTool({
    name: "memory_metrics_query",
    description:
      "Query exact time-series numerical metrics (blood pressure, glucose, TSH, child height/weight, bills) for a family member with min/max/avg/latest/abnormal statistics.",
    parameters: obj({
      member: str({ description: "Entity ID, canonical name, or alias" }),
      metric_key: opt(
        str({ description: "Standardized metric key (e.g. 'bp_systolic', 'fasting_glucose', 'height_cm'). Omit to list all available metric keys for this member." }),
      ),
      from_date: opt(str({ description: "Optional start ISO date YYYY-MM-DD" })),
      to_date: opt(str({ description: "Optional end ISO date YYYY-MM-DD" })),
    }),
    replay: "safe",
    async execute(args) {
      const entity = await ctx.memoryRepo.resolveEntityByNameOrAlias(args.member);
      if (!entity) {
        return {
          isError: true,
          output: [{ type: "text", text: `Member "${args.member}" not found.` }],
        };
      }

      if (!args.metric_key) {
        const keys = await ctx.memoryRepo.listMetricKeys(entity.id);
        if (keys.length === 0) {
          return {
            output: [{ type: "text", text: `No metrics recorded for ${entity.canonical_name}.` }],
            details: { entity_id: entity.id, keys: [] },
          };
        }
        const lines = [
          `Available metric keys for ${entity.canonical_name} (${entity.id}):`,
          ...keys.map(
            (k) =>
              `- ${k.metric_key} (${k.metric_label}, unit=${k.unit || "-"}, count=${k.count}, latest=${k.latest_measured_at.slice(0, 10)})`,
          ),
        ];
        return {
          output: [{ type: "text", text: lines.join("\n") }],
          details: { entity_id: entity.id, keys } as unknown as JsonValue,
        };
      }

      const series = await ctx.memoryRepo.queryMetricSeries({
        entity_id: entity.id,
        metric_key: args.metric_key,
        from_date: args.from_date,
        to_date: args.to_date,
      });

      if (series.count === 0) {
        return {
          output: [
            {
              type: "text",
              text: `No readings for ${entity.canonical_name} / ${args.metric_key} in the requested range.`,
            },
          ],
          details: { series } as unknown as JsonValue,
        };
      }

      const refStr =
        series.ref_low !== null || series.ref_high !== null
          ? `${series.ref_low ?? "-"} ~ ${series.ref_high ?? "-"}`
          : "N/A";
      const lines = [
        `Metric Series: ${entity.canonical_name} — ${series.metric_label} (${series.metric_key})`,
        `Summary: count=${series.count}, latest=${series.latest?.value_num} ${series.unit} (${series.latest?.measured_at.slice(0, 10)}), min=${series.min}, max=${series.max}, avg=${series.avg}, ref=${refStr}, abnormal_count=${series.abnormal_count}`,
        "Readings:",
        ...series.points.map(
          (p) =>
            `- ${p.measured_at.slice(0, 10)}: ${p.value_num} ${p.unit}${p.abnormal_flag ? ` [${p.abnormal_flag.toUpperCase()}]` : ""}${p.file_id ? ` (file=${p.file_id})` : ""}${p.notes ? ` — ${p.notes}` : ""}`,
        ),
      ];

      return {
        output: [{ type: "text", text: lines.join("\n") }],
        details: { series } as unknown as JsonValue,
      };
    },
  });

  // 4. memory_reminders_list
  const memoryRemindersListTool = defineTool({
    name: "memory_reminders_list",
    description:
      "List upcoming, overdue, or active family reminders (follow-up visits, medications, birthdays, policy renewals, vaccine schedules, filter replacements).",
    parameters: obj({
      member: opt(str({ description: "Optional entity ID, name, or alias to filter by" })),
      domain: opt(str({ description: "Optional domain filter" })),
      status: opt(oneOf(["active", "done", "snoozed", "cancelled"])),
      due_before: opt(str({ description: "Optional ISO date YYYY-MM-DD upper bound" })),
    }),
    replay: "safe",
    async execute(args) {
      const entity = args.member
        ? await ctx.memoryRepo.resolveEntityByNameOrAlias(args.member)
        : undefined;
      const reminders = await ctx.memoryRepo.listReminders({
        entity_id: entity?.id,
        domain: args.domain,
        status: (args.status as "active" | "done" | "snoozed" | "cancelled") ?? "active",
        due_before: args.due_before,
      });

      if (reminders.length === 0) {
        return {
          output: [{ type: "text", text: "No matching reminders found." }],
          details: { reminders: [] },
        };
      }

      const today = ctx.getTodayDate ? ctx.getTodayDate() : new Date().toISOString().slice(0, 10);
      const lines = [
        `Reminders (${reminders.length}):`,
        ...reminders.map((r) => {
          const d = r.due_at.slice(0, 10);
          const overdue = r.status === "active" && d < today ? " [OVERDUE]" : "";
          const rec = r.recurrence_rule ? ` [recur:${r.recurrence_rule}]` : "";
          return `- ${d}${overdue}${rec} [${r.domain}] ${r.title}${r.notes ? ` — ${r.notes}` : ""} (id=${r.id})`;
        }),
      ];
      return {
        output: [{ type: "text", text: lines.join("\n") }],
        details: { reminders } as unknown as JsonValue,
      };
    },
  });

  // 5. memory_remember (L0 daily preferences/trivia direct commit with server-side redline downgrade)
  const memoryRememberTool = defineTool({
    name: "memory_remember",
    description:
      "Directly record low-risk daily family preferences, hobbies, kids' anecdotes, or casual home notes (L0) into Graphiti with an undoable capsule. Allowed domains: 'family_life' | 'kids' | 'home'. High-risk domains ('health', 'assets', 'schedule') or low confidence are automatically downgraded to L1 confirmation proposals on the server.",
    parameters: obj({
      domain: str({
        description:
          "Target domain: 'family_life' | 'kids' | 'home'. (Health, assets, or schedule items will automatically be routed to L1 confirmation.)",
      }),
      summary: str({ description: "Concise, self-contained Chinese memory statement using canonical names" }),
      member: opt(
        str({ description: "Optional member entity_id, canonical name, or alias" }),
      ),
      confidence: opt(num({ description: "Confidence score between 0 and 1 (default 0.92)" })),
    }),
    async execute(args, api) {
      const caller = await ctx.resolveCallerContext(String(api.conversationId));
      const summary = args.summary.trim();
      if (!summary) {
        return {
          isError: true,
          output: [{ type: "text", text: "summary must be non-empty" }],
        };
      }

      const domain = args.domain.trim() as MemoryDomain;
      const confidence = typeof args.confidence === "number" ? args.confidence : 0.92;
      const idemKey = api.callId ? `remember:${String(api.callId)}` : null;

      // Server-side idempotency guard against durable task replay
      if (idemKey) {
        const existingLog = await ctx.memoryRepo.findAutoLogByIdempotencyKey(idemKey);
        if (existingLog) {
          return {
            output: [
              {
                type: "text",
                text: `Already remembered (idempotent replay): ${existingLog.summary} (auto_log_id=${existingLog.id})`,
              },
            ],
            details: { duplicate: true, auto_log: existingLog } as unknown as JsonValue,
          };
        }
      }

      const resolvedEntity = args.member
        ? await ctx.memoryRepo.resolveEntityByNameOrAlias(args.member)
        : undefined;

      const eligibleForL0 =
        ctx.config.auto_commit_l0 &&
        L0_ALLOWED_DOMAINS.has(domain) &&
        confidence >= ctx.config.l0_confidence_threshold;

      // Strict server-side redline / confidence gate: downgrade to L1 confirmation card!
      if (!eligibleForL0) {
        const reason = !L0_ALLOWED_DOMAINS.has(domain)
          ? `domain "${domain}" requires L1 human confirmation`
          : !ctx.config.auto_commit_l0
            ? "auto_commit_l0 is disabled"
            : `confidence ${confidence} < threshold ${ctx.config.l0_confidence_threshold}`;

        const factKey = `${domain}:${summary.slice(0, 28)}`;
        const proposedPayload: Record<string, unknown> = {
          category: domain === "health" ? "health_note" : domain === "assets" ? "asset_note" : "preference",
          fact_key: factKey,
          is_redline: domain === "health" || domain === "assets",
          downgraded_from_remember: true,
          ...(resolvedEntity
            ? { entity_id: resolvedEntity.id, entity_name: resolvedEntity.canonical_name }
            : args.member
              ? { entity_name: args.member }
              : {}),
        };

        const batchRes = await ctx.memoryRepo.createProposalBatch(
          caller.sessionId,
          [
            {
              kind: "fact",
              action: "create",
              domain,
              risk_level: confidence < 0.8 ? "L1_ambiguous" : "L1_high",
              title: summary.slice(0, 40),
              summary,
              target_entity_id: resolvedEntity?.id ?? null,
              existing_snapshot: null,
              proposed_payload: proposedPayload,
              clarification_question:
                confidence < 0.8 ? `请问这条记录是否准确：「${summary}」？` : null,
              confidence,
              origin: caller.origin,
              idempotency_key: idemKey ? `propose_downgrade:${idemKey}` : null,
            },
          ],
          {
            origin: caller.origin,
            rejectedCooldownDays: ctx.config.rejected_cooldown_days,
          },
        );

        if (batchRes.proposals.length > 0) {
          await ctx.onProposalsCreated({
            sessionId: caller.sessionId,
            batchId: batchRes.batch_id,
            proposals: batchRes.proposals,
            origin: caller.origin,
            sessionExists: caller.sessionExists,
            sessionActive: caller.sessionActive,
          });
        }

        const dedupNote =
          batchRes.skipped_duplicates.length > 0
            ? ` (deduplicated against existing proposal ${batchRes.skipped_duplicates[0]!.existing_proposal_id})`
            : batchRes.skipped_rejected.length > 0
              ? " (skipped: previously rejected by user within cooldown window)"
              : "";

        return {
          output: [
            {
              type: "text",
              text: `Downgraded to L1 confirmation proposal because ${reason}${dedupNote}.${
                batchRes.proposals[0] ? ` (proposal_id=${batchRes.proposals[0].id})` : ""
              }`,
            },
          ],
          details: {
            downgraded_to_l1: true,
            reason,
            batch_id: batchRes.batch_id,
            proposals: batchRes.proposals,
            skipped_duplicates: batchRes.skipped_duplicates,
            skipped_rejected: batchRes.skipped_rejected,
          } as unknown as JsonValue,
        };
      }

      // Eligible L0: direct write to Graphiti (with Outbox fallback if offline) + memory_auto_logs
      const fullSummary =
        resolvedEntity && !summary.includes(resolvedEntity.canonical_name)
          ? `${resolvedEntity.canonical_name}：${summary}`
          : summary;

      let episodeUuid: string | null = null;
      let needsOutbox = false;
      if (ctx.memoryClient.isEnabled()) {
        try {
          const roster = await ctx.memoryRepo.buildEntityRoster();
          const epRes = await ctx.memoryClient.addEpisode({
            name: `l0_${caller.origin}_${Date.now()}`,
            type: "text",
            body: fullSummary,
            source_description: `l0_${caller.origin}:${domain}`,
            reference_time: new Date().toISOString(),
            entity_roster: roster,
          });
          episodeUuid = epRes.episode_uuid || null;
        } catch {
          needsOutbox = true;
        }
      }

      const log = await ctx.memoryRepo.createAutoLog({
        session_id: caller.sessionId,
        summary: fullSummary,
        domain,
        graphiti_episode_id: episodeUuid,
        origin: caller.origin,
        idempotency_key: idemKey,
      });

      if (needsOutbox) {
        await ctx.memoryRepo.enqueueOutbox("upsert_episode", {
          name: `l0_${log.id}`,
          type: "text",
          body: fullSummary,
          source_description: `l0_${caller.origin}:${domain}`,
          reference_time: new Date().toISOString(),
          auto_log_id: log.id,
        });
      }

      await ctx.onAutoSaved({
        sessionId: caller.sessionId,
        logs: [log],
        origin: caller.origin,
        sessionExists: caller.sessionExists,
        sessionActive: caller.sessionActive,
      });

      return {
        output: [
          {
            type: "text",
            text: `Remembered L0 memory (${domain}): ${fullSummary} (auto_log_id=${log.id}${
              episodeUuid ? `, graphiti_episode_id=${episodeUuid}` : needsOutbox ? ", queued_in_outbox=true" : ""
            })`,
          },
        ],
        details: {
          downgraded_to_l1: false,
          auto_log: log,
          queued_in_outbox: needsOutbox,
        } as unknown as JsonValue,
      };
    },
  });

  // 6. memory_propose (L1 structured proposals with server-side fingerprint dedup & idempotency)
  const memoryProposeTool = defineTool({
    name: "memory_propose",
    description:
      "Submit structured family memory proposals (entities, relations, facts/redlines, medical visits/episodes, lab metrics, reminders) into the non-blocking confirmation card for user review & approval. Automatically detects conflicts with existing active facts and deduplicates against pending/recently rejected proposals.",
    parameters: obj({
      proposals: arr(
        obj({
          kind: oneOf(["entity", "relation", "fact", "episode", "metric", "reminder"]),
          action: opt(oneOf(["create", "update", "supersede", "retract"])),
          domain: oneOf([...VALID_DOMAINS]),
          title: str({ description: "Concise card title" }),
          summary: str({ description: "Human-readable description of the memory item" }),
          member: opt(
            str({ description: "Target entity ID, canonical name, or alias (e.g. '爸爸', '张建国')" }),
          ),
          risk_level: opt(oneOf(["L1_high", "L1_conflict", "L1_ambiguous"])),
          clarification_question: opt(
            str({ description: "Optional clarifying question if target or details are ambiguous" }),
          ),
          confidence: opt(num({ description: "Confidence score between 0 and 1" })),
          payload_json: str({
            description:
              "JSON string of structured fields (e.g. fact_key, category, is_redline, valid_from, source_file_ids; or metric_key, metric_label, value_num, unit, ref_low, ref_high, measured_at, file_id; or due_at, recurrence_rule)",
          }),
        }),
      ),
    }),
    async execute(args, api) {
      const caller = await ctx.resolveCallerContext(String(api.conversationId));
      const sessionId = caller.sessionId;
      if (!args.proposals || args.proposals.length === 0) {
        return {
          isError: true,
          output: [{ type: "text", text: "proposals array must be non-empty" }],
        };
      }

      const prepared: Array<{
        kind: MemoryProposalKind;
        action: MemoryProposalAction;
        domain: MemoryDomain;
        risk_level: MemoryProposalRiskLevel;
        title: string;
        summary: string;
        target_entity_id: string | null;
        existing_snapshot: Record<string, unknown> | null;
        proposed_payload: Record<string, unknown>;
        clarification_question: string | null;
        confidence: number;
        origin: MemoryOrigin;
        idempotency_key: string | null;
      }> = [];

      for (let idx = 0; idx < args.proposals.length; idx++) {
        const raw = args.proposals[idx]!;
        let parsedPayload: Record<string, unknown> = {};
        try {
          const p = JSON.parse(raw.payload_json);
          if (typeof p === "object" && p !== null && !Array.isArray(p)) {
            parsedPayload = p as Record<string, unknown>;
          }
        } catch {
          parsedPayload = { raw_text: raw.payload_json };
        }

        const memberQuery =
          raw.member ??
          (typeof parsedPayload.entity_id === "string"
            ? parsedPayload.entity_id
            : typeof parsedPayload.entity_name === "string"
              ? parsedPayload.entity_name
              : undefined);
        const resolvedEntity = memberQuery
          ? await ctx.memoryRepo.resolveEntityByNameOrAlias(memberQuery)
          : undefined;
        const targetEntityId = resolvedEntity?.id ?? null;

        let existingSnapshot: Record<string, unknown> | null = null;
        let action: MemoryProposalAction = (raw.action as MemoryProposalAction) ?? "create";
        let riskLevel: MemoryProposalRiskLevel =
          (raw.risk_level as MemoryProposalRiskLevel) ?? "L1_high";

        if (raw.kind === "fact" && targetEntityId && typeof parsedPayload.fact_key === "string") {
          const existing = await ctx.memoryRepo.findActiveFactByKey(
            targetEntityId,
            parsedPayload.fact_key,
          );
          if (existing) {
            existingSnapshot = {
              id: existing.id,
              fact_key: existing.fact_key,
              category: existing.category,
              summary: existing.summary,
              valid_from: existing.valid_from,
              payload: existing.payload,
            };
            if (action === "create") action = "supersede";
            riskLevel = "L1_conflict";
          }
        }

        if (raw.clarification_question && !raw.risk_level) {
          riskLevel = "L1_ambiguous";
        }

        if (resolvedEntity && !parsedPayload.entity_id) {
          parsedPayload.entity_id = resolvedEntity.id;
          parsedPayload.entity_name = resolvedEntity.canonical_name;
        } else if (memberQuery && !parsedPayload.entity_name) {
          parsedPayload.entity_name = memberQuery;
        }

        prepared.push({
          kind: raw.kind as MemoryProposalKind,
          action,
          domain: raw.domain as MemoryDomain,
          risk_level: riskLevel,
          title: raw.title,
          summary: raw.summary,
          target_entity_id: targetEntityId,
          existing_snapshot: existingSnapshot,
          proposed_payload: parsedPayload,
          clarification_question: raw.clarification_question ?? null,
          confidence: raw.confidence ?? 0.9,
          origin: caller.origin,
          idempotency_key: api.callId ? `propose:${String(api.callId)}:${idx}` : null,
        });
      }

      const { batch_id, proposals, skipped_duplicates, skipped_rejected } =
        await ctx.memoryRepo.createProposalBatch(sessionId, prepared, {
          origin: caller.origin,
          rejectedCooldownDays: ctx.config.rejected_cooldown_days,
        });

      if (proposals.length > 0) {
        await ctx.onProposalsCreated({
          sessionId,
          batchId: batch_id,
          proposals,
          origin: caller.origin,
          sessionExists: caller.sessionExists,
          sessionActive: caller.sessionActive,
        });
      }

      const summaryLines = proposals.map(
        (p) =>
          `- [${p.risk_level}] (${p.kind}/${p.action}) ${p.title}: ${p.summary} (proposal_id=${p.id})`,
      );
      for (const dup of skipped_duplicates) {
        summaryLines.push(
          `- [SKIPPED:${dup.reason}] ${dup.title} (existing proposal_id=${dup.existing_proposal_id})`,
        );
      }
      for (const rej of skipped_rejected) {
        summaryLines.push(
          `- [SKIPPED:rejected_cooldown] ${rej.title} (previously rejected proposal_id=${rej.rejected_proposal_id})`,
        );
      }

      return {
        output: [
          {
            type: "text",
            text: `Submitted ${proposals.length} new memory proposal(s), skipped ${skipped_duplicates.length} duplicate(s) and ${skipped_rejected.length} recently rejected item(s) (batch_id=${batch_id}):\n${summaryLines.join("\n")}`,
          },
        ],
        details: {
          batch_id,
          count: proposals.length,
          proposals,
          skipped_duplicates,
          skipped_rejected,
        } as unknown as JsonValue,
      };
    },
  });

  // 7. memory_export_markdown
  const memoryExportMarkdownTool = defineTool({
    name: "memory_export_markdown",
    description:
      "Export a family member's Pre-Visit Medical Brief (`medical_brief`) or Full Family Dossier (`full`) as Markdown. Optionally saves directly to the session workspace without starting a container.",
    parameters: obj({
      member: str({ description: "Entity ID, canonical name, or alias" }),
      format: opt(oneOf(["medical_brief", "full"])),
      save_to_workspace: opt(
        bool({ description: "If true, writes the exported Markdown file into /workspace/exports/ directly on host" }),
      ),
    }),
    replay: "safe",
    async execute(args, api) {
      const entity = await ctx.memoryRepo.resolveEntityByNameOrAlias(args.member);
      if (!entity) {
        return {
          isError: true,
          output: [{ type: "text", text: `Member "${args.member}" not found.` }],
        };
      }

      const format: ExportFormat = (args.format as ExportFormat) ?? "medical_brief";
      const today = ctx.getTodayDate ? ctx.getTodayDate() : new Date().toISOString().slice(0, 10);
      const exported = await exportMemberMarkdown(ctx.memoryRepo, entity.id, format, today);
      if (!exported) {
        return {
          isError: true,
          output: [{ type: "text", text: `Could not export dossier for ${entity.id}` }],
        };
      }

      let workspacePath: string | null = null;
      if (args.save_to_workspace) {
        const caller = await ctx.resolveCallerContext(String(api.conversationId));
        if (caller.workspaceDir) {
          const exportsDir = path.join(caller.workspaceDir, "exports");
          fs.mkdirSync(exportsDir, { recursive: true });
          const fullHostPath = path.join(exportsDir, exported.filename);
          fs.writeFileSync(fullHostPath, exported.markdown, "utf8");
          workspacePath = `/workspace/exports/${exported.filename}`;
        }
      }

      const downloadUrl = `/v1/memory/export/${entity.id}?format=${format}`;
      const header = [
        `Exported ${exported.filename}`,
        `Download API: ${downloadUrl}`,
        ...(workspacePath ? [`Saved to workspace: ${workspacePath}`] : []),
        "",
        "---",
        "",
      ].join("\n");

      return {
        output: [{ type: "text", text: `${header}${exported.markdown}` }],
        details: {
          entity_id: entity.id,
          format,
          filename: exported.filename,
          download_url: downloadUrl,
          workspace_path: workspacePath,
        },
      };
    },
  });

  return defineExtension({
    name: "harness.family-memory",
    sections: [familyContextSection],
    tools: [
      memoryRecallTool,
      memoryMemberDossierTool,
      memoryMetricsQueryTool,
      memoryRemindersListTool,
      memoryRememberTool,
      memoryProposeTool,
      memoryExportMarkdownTool,
    ],
  });
}
