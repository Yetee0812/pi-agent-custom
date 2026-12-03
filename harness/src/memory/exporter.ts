import type { MemoryRepository } from "../store/memory-repository.js";
import type { MemoryMemberDossier } from "../store/types.js";

export type ExportFormat = "medical_brief" | "full";

function formatDossierMedicalBrief(dossier: MemoryMemberDossier, dateStr: string): string {
  const { entity } = dossier;
  const allergies = dossier.active_facts.filter((f) => f.category === "allergy");
  const conditions = dossier.active_facts.filter((f) => f.category === "condition");
  const medications = dossier.active_facts.filter((f) => f.category === "medication");
  const otherHealth = dossier.active_facts.filter(
    (f) => f.domain === "health" && !["allergy", "condition", "medication"].includes(f.category),
  );
  const medicalEpisodes = dossier.recent_episodes.filter((e) => e.domain === "health");
  const healthMetrics = dossier.latest_metrics.filter((m) => m.domain === "health" || m.domain === "kids");
  const healthReminders = dossier.active_reminders.filter((r) => r.domain === "health");

  const lines: string[] = [
    `# 就医前病史与用药清单：${entity.canonical_name}（${entity.display_label}）`,
    "",
    `> 导出日期：${dateStr} | 实体 ID：\`${entity.id}\``,
    "",
    "## 1. 基本信息",
    `- **姓名 / 称呼**：${entity.canonical_name}（${entity.display_label}）`,
  ];

  const metaEntries = Object.entries(entity.meta);
  if (metaEntries.length > 0) {
    for (const [k, v] of metaEntries) {
      lines.push(`- **${k}**：${String(v)}`);
    }
  }
  if (entity.core_summary) {
    lines.push(`- **摘要**：${entity.core_summary}`);
  }

  lines.push("", "## 2. 过敏史（高危红线）");
  if (allergies.length === 0) {
    lines.push("- 暂无记录（就诊时请再次口头确认）");
  } else {
    for (const a of allergies) {
      lines.push(`- **${a.summary}**${a.valid_from ? `（记录自 ${a.valid_from}）` : ""}`);
    }
  }

  lines.push("", "## 3. 既往诊断 / 慢性病");
  if (conditions.length === 0) {
    lines.push("- 暂无记录");
  } else {
    for (const c of conditions) {
      lines.push(`- ${c.summary}${c.valid_from ? `（起自 ${c.valid_from}）` : ""}`);
    }
  }

  lines.push("", "## 4. 当前在服药物");
  if (medications.length === 0) {
    lines.push("- 暂无在服药物记录");
  } else {
    for (const m of medications) {
      lines.push(`- ${m.summary}${m.valid_from ? `（自 ${m.valid_from} 起）` : ""}`);
    }
  }

  if (otherHealth.length > 0) {
    lines.push("", "## 5. 其他医疗注意事项");
    for (const f of otherHealth) {
      lines.push(`- [${f.category}] ${f.summary}`);
    }
  }

  lines.push("", "## 6. 近期关键指标（最新值）");
  if (healthMetrics.length === 0) {
    lines.push("- 暂无指标记录");
  } else {
    lines.push("| 指标 | 数值 | 单位 | 参考范围 | 状态 | 测量日期 |");
    lines.push("| :--- | :---: | :---: | :---: | :---: | :--- |");
    for (const m of healthMetrics) {
      const ref =
        m.ref_low !== null || m.ref_high !== null
          ? `${m.ref_low ?? "-"} ~ ${m.ref_high ?? "-"}`
          : "-";
      const flag = m.abnormal_flag ? `**${m.abnormal_flag.toUpperCase()}**` : "正常";
      lines.push(
        `| ${m.metric_label} (\`${m.metric_key}\`) | ${m.value_num} | ${m.unit || "-"} | ${ref} | ${flag} | ${m.measured_at.slice(0, 10)} |`,
      );
    }
  }

  lines.push("", "## 7. 近期就诊 / 体检记录");
  if (medicalEpisodes.length === 0) {
    lines.push("- 暂无记录");
  } else {
    for (const ep of medicalEpisodes.slice(0, 10)) {
      const filesTag = ep.file_ids.length > 0 ? ` [原件: ${ep.file_ids.join(", ")}]` : "";
      lines.push(`- **${ep.occurred_at.slice(0, 10)} · ${ep.title}**：${ep.summary}${filesTag}`);
    }
  }

  if (dossier.family_medical_history.length > 0) {
    lines.push("", "## 8. 直系亲属相关病史参考");
    for (const fh of dossier.family_medical_history) {
      lines.push(`- ${fh.relative_name}（${fh.relation_type}）：[${fh.fact.category}] ${fh.fact.summary}`);
    }
  }

  if (healthReminders.length > 0) {
    lines.push("", "## 9. 待办复查 / 用药提醒");
    for (const r of healthReminders) {
      lines.push(`- **${r.due_at.slice(0, 10)}**：${r.title}${r.notes ? ` — ${r.notes}` : ""}`);
    }
  }

  return lines.join("\n") + "\n";
}

function formatDossierFull(dossier: MemoryMemberDossier, dateStr: string): string {
  const { entity } = dossier;
  const lines: string[] = [
    `# 家庭成员完整档案：${entity.canonical_name}（${entity.display_label}）`,
    "",
    `> 导出日期：${dateStr} | ID：\`${entity.id}\` | 类型：\`${entity.entity_type}\` | 领域：\`${entity.domain}\``,
    "",
    "## 基本属性与别名",
    `- **规范名**：${entity.canonical_name}`,
    `- **常用称呼**：${entity.display_label}`,
    `- **全部别名**：${entity.aliases.join("、") || "-"}`,
  ];

  if (entity.core_summary) {
    lines.push(`- **核心摘要**：${entity.core_summary}`);
  }
  for (const [k, v] of Object.entries(entity.meta)) {
    lines.push(`- **${k}**：${String(v)}`);
  }

  lines.push("", "## 家庭关系");
  if (dossier.relations.length === 0) {
    lines.push("- 暂无记录");
  } else {
    for (const r of dossier.relations) {
      const arrow =
        r.direction === "outgoing"
          ? `${entity.canonical_name} -[${r.relation_type}]-> ${r.other_canonical_name}(${r.other_display_label})`
          : `${r.other_canonical_name}(${r.other_display_label}) -[${r.relation_type}]-> ${entity.canonical_name}`;
      lines.push(`- ${arrow}`);
    }
  }

  lines.push("", "## 当前活跃事实与红线");
  if (dossier.active_facts.length === 0) {
    lines.push("- 暂无记录");
  } else {
    for (const f of dossier.active_facts) {
      const redlineTag = f.is_redline ? " [红线]" : "";
      const timeTag = f.valid_from ? ` (${f.valid_from} ~ ${f.valid_until ?? "至今"})` : "";
      lines.push(`- **[${f.domain}/${f.category}]${redlineTag}** ${f.summary}${timeTag}`);
    }
  }

  if (dossier.historical_facts.length > 0) {
    lines.push("", "## 历史演进事实（已替代 / 撤回）");
    for (const f of dossier.historical_facts) {
      const timeTag = `${f.valid_from ?? "?"} ~ ${f.valid_until ?? "?"}`;
      lines.push(`- [${f.status}] [${f.domain}/${f.category}] ${f.summary} (${timeTag})`);
    }
  }

  lines.push("", "## 最新指标快照");
  if (dossier.latest_metrics.length === 0) {
    lines.push("- 暂无记录");
  } else {
    for (const m of dossier.latest_metrics) {
      const flag = m.abnormal_flag ? ` [${m.abnormal_flag.toUpperCase()}]` : "";
      lines.push(
        `- **${m.metric_label}** (\`${m.metric_key}\`): ${m.value_num} ${m.unit}${flag} (${m.measured_at.slice(0, 10)})`,
      );
    }
  }

  lines.push("", "## 重要事件与原件索引");
  if (dossier.recent_episodes.length === 0) {
    lines.push("- 暂无记录");
  } else {
    for (const ep of dossier.recent_episodes) {
      const files = ep.file_ids.length > 0 ? ` | 原件: ${ep.file_ids.join(", ")}` : "";
      lines.push(`- **${ep.occurred_at.slice(0, 10)} [${ep.domain}/${ep.event_type}] ${ep.title}**：${ep.summary}${files}`);
    }
  }

  lines.push("", "## 活跃提醒");
  if (dossier.active_reminders.length === 0) {
    lines.push("- 暂无提醒");
  } else {
    for (const r of dossier.active_reminders) {
      const rec = r.recurrence_rule ? ` (周期: ${r.recurrence_rule})` : "";
      lines.push(`- **${r.due_at.slice(0, 10)} [${r.domain}] ${r.title}**${rec}${r.notes ? ` — ${r.notes}` : ""}`);
    }
  }

  if (dossier.linked_file_ids.length > 0) {
    lines.push("", "## 关联原件文件 ID", ...dossier.linked_file_ids.map((id) => `- \`${id}\``));
  }

  return lines.join("\n") + "\n";
}

export async function exportMemberMarkdown(
  memoryRepo: MemoryRepository,
  entityId: string,
  format: ExportFormat = "medical_brief",
  dateStr = new Date().toISOString().slice(0, 10),
): Promise<{ filename: string; markdown: string } | undefined> {
  const dossier = await memoryRepo.getMemberDossier(entityId);
  if (!dossier) return undefined;

  const safeName = dossier.entity.canonical_name.replace(/[^\w\u4e00-\u9fa5-]/g, "_");
  const filename =
    format === "medical_brief"
      ? `${safeName}-medical-brief-${dateStr}.md`
      : `${safeName}-full-dossier-${dateStr}.md`;
  const markdown =
    format === "medical_brief"
      ? formatDossierMedicalBrief(dossier, dateStr)
      : formatDossierFull(dossier, dateStr);

  return { filename, markdown };
}
