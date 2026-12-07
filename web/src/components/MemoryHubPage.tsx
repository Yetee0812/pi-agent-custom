import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import {
  Activity,
  Bell,
  Brain,
  Check,
  ChevronDown,
  ChevronRight,
  Clock,
  Download,
  HeartPulse,
  Inbox,
  Loader2,
  Moon,
  Play,
  Plus,
  RefreshCw,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  Users,
} from "lucide-react";
import { useMemo, useState } from "react";
import { api } from "../api/client";
import type { MemoryEntityRecord, MemoryProposalRecord, MemoryReminderRecord } from "../api/types";
import { KnowledgeGraphCanvas } from "./KnowledgeGraphCanvas";
import { MemoryProposalCard } from "./MemoryProposalCard";
import { MetricsChart } from "./MetricsChart";

type HubSubTab = "inbox" | "members" | "metrics" | "reminders" | "graph";

const RELATION_LABELS: Record<string, string> = {
  parent_of: "父母 → 子女",
  child_of: "子女 → 父母",
  spouse_of: "配偶",
  sibling_of: "兄弟姐妹",
  guardian_of: "监护人",
  pet_of: "家庭宠物",
};

function addDays(dateIso: string, days: number): string {
  const d = new Date(`${dateIso.slice(0, 10)}T00:00:00Z`);
  d.setUTCDate(d.getUTCDate() + days);
  return d.toISOString().slice(0, 10);
}

function downloadTextFile(filename: string, text: string) {
  const blob = new Blob([text], { type: "text/markdown;charset=utf-8" });
  const url = URL.createObjectURL(blob);
  const a = document.createElement("a");
  a.href = url;
  a.download = filename;
  a.click();
  setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

export function MemoryHubPage() {
  const qc = useQueryClient();
  const [subTab, setSubTab] = useState<HubSubTab>("inbox");
  const [selectedEntityId, setSelectedEntityId] = useState<string>("");
  const [selectedMetricKey, setSelectedMetricKey] = useState<string>("");
  const [selectedDreamRunId, setSelectedDreamRunId] = useState<string>("");
  const [dreamActionsExpanded, setDreamActionsExpanded] = useState(false);
  const [notice, setNotice] = useState<string | null>(null);

  // Add Member form state
  const [showAddMember, setShowAddMember] = useState(false);
  const [newName, setNewName] = useState("");
  const [newLabel, setNewLabel] = useState("");
  const [newType, setNewType] = useState<"person" | "pet" | "asset" | "device">("person");
  const [newAliases, setNewAliases] = useState("");
  const [newSummary, setNewSummary] = useState("");

  // Add Relation form state
  const [showAddRel, setShowAddRel] = useState(false);
  const [relFrom, setRelFrom] = useState("");
  const [relType, setRelType] = useState("parent_of");
  const [relTo, setRelTo] = useState("");

  // Add Reminder form state
  const [showAddRem, setShowAddRem] = useState(false);
  const [remTitle, setRemTitle] = useState("");
  const [remEntityId, setRemEntityId] = useState("");
  const [remDomain, setRemDomain] = useState("health");
  const [remDueAt, setRemDueAt] = useState(() => new Date().toISOString().slice(0, 10));
  const [remRecurrence, setRemRecurrence] = useState("");
  const [remNotes, setRemNotes] = useState("");

  const overviewQ = useQuery({
    queryKey: ["memory-overview"],
    queryFn: () => api.getMemoryOverview(),
    refetchInterval: 15_000,
  });

  const proposalsQ = useQuery({
    queryKey: ["memory-proposals", "pending"],
    queryFn: () => api.listMemoryProposals({ status: "all", limit: 100 }),
    refetchInterval: 15_000,
  });

  const remindersQ = useQuery({
    queryKey: ["memory-reminders"],
    queryFn: () => api.listMemoryReminders("active"),
    refetchInterval: 30_000,
  });

  const sessionsQ = useQuery({
    queryKey: ["sessions"],
    queryFn: () => api.listSessions(),
    refetchInterval: 30_000,
  });

  const dreamingRunsQ = useQuery({
    queryKey: ["memory-dreaming-runs"],
    queryFn: () => api.listMemoryDreamingRuns(15),
    enabled: subTab === "graph",
    refetchInterval: 20_000,
  });

  const graphOverviewQ = useQuery({
    queryKey: ["memory-graph-overview"],
    queryFn: () => api.getMemoryGraphOverview(200),
    enabled: subTab === "graph" && Boolean(overviewQ.data?.graph_health.graph_ready),
    refetchInterval: 15_000,
  });

  const existingSessionIds = useMemo(
    () => new Set((sessionsQ.data?.items ?? []).map((s) => s.id)),
    [sessionsQ.data?.items],
  );

  const runDreamingMut = useMutation({
    mutationFn: () => api.runMemoryDreaming(),
    onSuccess: (res) => {
      if (res.accepted && res.run) {
        setSelectedDreamRunId(res.run.id);
        setDreamActionsExpanded(true);
        setNotice(`Dreaming 睡眠巩固完成：${res.run.summary}`);
      } else {
        setNotice("Dreaming 正在运行中，已跳过重复触发");
      }
      setTimeout(() => setNotice(null), 5000);
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
      void qc.invalidateQueries({ queryKey: ["memory-proposals"] });
      void qc.invalidateQueries({ queryKey: ["memory-dreaming-runs"] });
    },
    onError: (err) => {
      setNotice(err instanceof Error ? `Dreaming 执行失败：${err.message}` : "Dreaming 执行失败");
      setTimeout(() => setNotice(null), 5000);
    },
  });

  const overview = overviewQ.data;
  const entities = overview?.entities ?? [];
  const relations = overview?.relations ?? [];
  const redlines = overview?.redlines ?? [];
  const today = overview?.today ?? new Date().toISOString().slice(0, 10);

  const effectiveEntityId = selectedEntityId || entities[0]?.id || "";

  const dossierQ = useQuery({
    queryKey: ["memory-dossier", effectiveEntityId],
    queryFn: () => api.getMemoryDossier(effectiveEntityId),
    enabled: subTab === "members" && Boolean(effectiveEntityId),
  });

  const metricKeysQ = useQuery({
    queryKey: ["memory-metrics", "keys", effectiveEntityId],
    queryFn: () => api.listMemoryMetricKeys(effectiveEntityId || undefined),
    enabled: subTab === "metrics",
  });

  const metricKeys = metricKeysQ.data?.keys ?? [];
  const effectiveMetricKey =
    metricKeys.some((k) => k.metric_key === selectedMetricKey)
      ? selectedMetricKey
      : metricKeys[0]?.metric_key ?? "";

  const metricSeriesQ = useQuery({
    queryKey: ["memory-metrics", "series", effectiveEntityId, effectiveMetricKey],
    queryFn: () => api.queryMemoryMetricSeries(effectiveEntityId, effectiveMetricKey),
    enabled: subTab === "metrics" && Boolean(effectiveEntityId) && Boolean(effectiveMetricKey),
  });

  const createEntityMut = useMutation({
    mutationFn: () =>
      api.createMemoryEntity({
        entity_type: newType,
        canonical_name: newName.trim(),
        display_label: newLabel.trim() || newName.trim(),
        aliases: newAliases
          .split(/[,，、\s]+/)
          .map((s) => s.trim())
          .filter(Boolean),
        core_summary: newSummary.trim(),
      }),
    onSuccess: (created) => {
      setShowAddMember(false);
      setNewName("");
      setNewLabel("");
      setNewAliases("");
      setNewSummary("");
      setSelectedEntityId(created.id);
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
    },
  });

  const createRelMut = useMutation({
    mutationFn: () =>
      api.createMemoryRelation({
        from_entity_id: relFrom,
        relation_type: relType,
        to_entity_id: relTo,
      }),
    onSuccess: () => {
      setShowAddRel(false);
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
      void qc.invalidateQueries({ queryKey: ["memory-dossier"] });
    },
  });

  const createRemMut = useMutation({
    mutationFn: () =>
      api.createMemoryReminder({
        entity_id: remEntityId || null,
        domain: remDomain,
        title: remTitle.trim(),
        due_at: remDueAt,
        recurrence_rule: remRecurrence || null,
        notes: remNotes.trim(),
      }),
    onSuccess: () => {
      setShowAddRem(false);
      setRemTitle("");
      setRemNotes("");
      void qc.invalidateQueries({ queryKey: ["memory-reminders"] });
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
    },
  });

  const updateRemMut = useMutation({
    mutationFn: ({ id, payload }: { id: string; payload: Record<string, unknown> }) =>
      api.updateMemoryReminder(id, payload),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["memory-reminders"] });
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
    },
  });

  const revertAutoMut = useMutation({
    mutationFn: (id: string) => api.revertMemoryAutoLog(id),
    onSuccess: () => {
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
    },
  });

  const rebuildMut = useMutation({
    mutationFn: () => api.rebuildMemoryGraph(),
    onSuccess: (res) => {
      setNotice(`图谱重建完成：成功灌入 ${res.ingested_count}/${res.total} 条记录`);
      setTimeout(() => setNotice(null), 5000);
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
    },
  });

  const handleExport = async (entityId: string, format: "medical_brief" | "full") => {
    try {
      const res = await api.exportMemoryMarkdown(entityId, format);
      downloadTextFile(res.filename, res.markdown);
      setNotice(`已导出 ${res.filename}`);
      setTimeout(() => setNotice(null), 3000);
    } catch (err) {
      setNotice(err instanceof Error ? err.message : "导出失败");
    }
  };

  // Group pending proposals by batch_id
  const proposalBatches = useMemo(() => {
    const all = proposalsQ.data?.items ?? [];
    const pending = all.filter((p) => p.status === "pending" || p.status === "clarifying");
    const groups = new Map<string, MemoryProposalRecord[]>();
    for (const p of pending) {
      const list = groups.get(p.batch_id) ?? [];
      list.push(p);
      groups.set(p.batch_id, list);
    }
    return [...groups.entries()];
  }, [proposalsQ.data]);

  const reminderGroups = useMemo(() => {
    const list = remindersQ.data?.items ?? [];
    const d7 = addDays(today, 7);
    const d30 = addDays(today, 30);
    const overdue: MemoryReminderRecord[] = [];
    const within7: MemoryReminderRecord[] = [];
    const within30: MemoryReminderRecord[] = [];
    const later: MemoryReminderRecord[] = [];
    for (const r of list) {
      const due = r.due_at.slice(0, 10);
      if (due < today) overdue.push(r);
      else if (due <= d7) within7.push(r);
      else if (due <= d30) within30.push(r);
      else later.push(r);
    }
    return { overdue, within7, within30, later };
  }, [remindersQ.data, today]);

  const entityMap = useMemo(() => new Map(entities.map((e) => [e.id, e])), [entities]);

  const navButtons: Array<{ id: HubSubTab; label: string; icon: typeof Inbox; badge?: number }> = [
    {
      id: "inbox",
      label: "待确认收件箱",
      icon: Inbox,
      badge: overview?.pending_proposals_count ?? 0,
    },
    { id: "members", label: "成员与关系", icon: Users, badge: entities.length },
    { id: "metrics", label: "指标趋势", icon: Activity },
    {
      id: "reminders",
      label: "提醒看板",
      icon: Bell,
      badge: reminderGroups.overdue.length + reminderGroups.within7.length,
    },
    { id: "graph", label: "自动记忆与图谱", icon: Brain },
  ];

  // Simple circular SVG layout for household kinship graph
  const graphNodes = useMemo(() => {
    const people = entities.filter((e) => e.entity_type === "person" || e.entity_type === "pet");
    const list = people.length > 0 ? people : entities.slice(0, 10);
    const cx = 220;
    const cy = 110;
    const r = Math.min(82, 40 + list.length * 9);
    return list.map((ent, idx) => {
      const angle = (idx / Math.max(list.length, 1)) * Math.PI * 2 - Math.PI / 2;
      return {
        entity: ent,
        x: list.length === 1 ? cx : cx + Math.cos(angle) * r * 1.45,
        y: list.length === 1 ? cy : cy + Math.sin(angle) * r,
      };
    });
  }, [entities]);

  const graphNodeMap = useMemo(
    () => new Map(graphNodes.map((n) => [n.entity.id, n])),
    [graphNodes],
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col overflow-hidden bg-[#F5F7F9]">
      {/* Top Header */}
      <header className="shrink-0 border-b border-[#DCE2EA] bg-[#FFFFFF] px-6 py-4">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3">
          <div>
            <div className="flex items-center gap-2">
              <HeartPulse className="h-5 w-5 text-[#1D4ED8]" />
              <h1 className="text-base font-semibold text-[#141923]">家庭长期记忆中心</h1>
              {overview && (
                <span
                  className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${
                    overview.graph_health.graph_ready
                      ? "bg-[#ECFDF5] text-[#065F46]"
                      : "bg-[#FFFBEB] text-[#92400E]"
                  }`}
                >
                  {overview.graph_health.graph_ready
                    ? "Graphiti + FalkorDB 在线"
                    : overview.enabled
                      ? "SQLite 账本模式（图谱待连）"
                      : "记忆开关未启用（仅账本浏览）"}
                </span>
              )}
            </div>
            <p className="mt-0.5 text-xs text-[#5C6676]">
              双引擎协同：SQLite 确定性管理成员主档、高危红线、数值曲线与提醒；Graphiti + FalkorDB 承载开放域知识图谱。
            </p>
          </div>
          <button
            type="button"
            onClick={() => void qc.invalidateQueries({ queryKey: ["memory-overview"] })}
            className="inline-flex items-center gap-1.5 rounded-lg border border-[#D4DCE6] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#374151] transition hover:bg-[#F8FAFC]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            刷新
          </button>
        </div>

        {/* Sub-Navigation Tabs */}
        <div className="mx-auto mt-3.5 flex max-w-6xl flex-wrap gap-1.5">
          {navButtons.map((tab) => {
            const Icon = tab.icon;
            const active = subTab === tab.id;
            return (
              <button
                key={tab.id}
                type="button"
                onClick={() => setSubTab(tab.id)}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium transition ${
                  active
                    ? "bg-[#1D4ED8] text-white shadow-[0_1px_2px_rgba(29,78,216,0.2)]"
                    : "bg-[#F1F5F9] text-[#475569] hover:bg-[#E2E8F0] hover:text-[#141923]"
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                {tab.label}
                {tab.badge !== undefined && tab.badge > 0 && (
                  <span
                    className={`rounded-full px-1.5 py-0.2 font-mono text-[10px] ${
                      active ? "bg-white/20 text-white" : "bg-white text-[#141923]"
                    }`}
                  >
                    {tab.badge}
                  </span>
                )}
              </button>
            );
          })}
        </div>
      </header>

      {/* Main Scrollable Content */}
      <main className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="mx-auto max-w-6xl space-y-5">
          {notice && (
            <div className="rounded-lg border border-[#A7F3D0] bg-[#ECFDF5] px-4 py-2.5 text-xs font-medium text-[#065F46]">
              {notice}
            </div>
          )}

          {/* 1. INBOX */}
          {subTab === "inbox" && (
            <section className="space-y-3">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[#141923]">
                  跨会话待确认记忆提案（{proposalBatches.reduce((s, [, l]) => s + l.length, 0)} 条）
                </h2>
              </div>

              {proposalBatches.length === 0 ? (
                <div className="rounded-xl border border-dashed border-[#CBD4E1] bg-[#FFFFFF] px-6 py-12 text-center">
                  <Sparkles className="mx-auto h-7 w-7 text-[#94A3B8]" />
                  <p className="mt-2 text-sm font-medium text-[#374151]">当前没有待确认的高危或冲突记忆</p>
                  <p className="mt-1 text-xs text-[#64748B]">
                    在对话中提及过敏、用药变更、体检指标、保单或提醒后，系统会自动弹出非阻塞确认卡并汇聚于此。
                  </p>
                </div>
              ) : (
                proposalBatches.map(([batchId, list]) => (
                  <MemoryProposalCard
                    key={batchId}
                    batchId={batchId}
                    proposals={list}
                    entities={entities}
                    existingSessionIds={existingSessionIds}
                  />
                ))
              )}
            </section>
          )}

          {/* 2. MEMBERS & RELATIONS */}
          {subTab === "members" && (
            <section className="space-y-5">
              {/* Redlines Overview Banner */}
              {redlines.length > 0 && (
                <div className="rounded-xl border border-[#FECDD3] bg-[#FFF5F6] p-4">
                  <div className="flex items-center gap-2 text-xs font-semibold text-[#9F1239]">
                    <ShieldAlert className="h-4 w-4" />
                    全家高危健康红线速览（常驻注入 Agent 上下文 · 100% 确定性）
                  </div>
                  <div className="mt-2.5 grid gap-2 sm:grid-cols-2 lg:grid-cols-3">
                    {redlines.map((f) => {
                      const ent = entityMap.get(f.entity_id);
                      return (
                        <div
                          key={f.id}
                          className="rounded-lg border border-[#FECDD3]/80 bg-[#FFFFFF] px-3 py-2 text-xs"
                        >
                          <div className="flex items-center justify-between gap-2">
                            <span className="font-semibold text-[#141923]">
                              {ent ? `${ent.canonical_name} (${ent.display_label})` : f.entity_id}
                            </span>
                            <span className="rounded bg-[#FFF1F2] px-1.5 py-0.5 text-[10px] font-medium text-[#BE123C]">
                              {f.category}
                            </span>
                          </div>
                          <div className="mt-1 text-[#374151]">{f.summary}</div>
                        </div>
                      );
                    })}
                  </div>
                </div>
              )}

              {/* Actions bar */}
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h2 className="text-sm font-semibold text-[#141923]">家庭成员与实体主档</h2>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => setShowAddRel((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-lg border border-[#CBD4E1] bg-[#FFFFFF] px-3 py-1.5 text-xs font-medium text-[#374151] hover:bg-[#F8FAFC]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    添加关系
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowAddMember((v) => !v)}
                    className="inline-flex items-center gap-1 rounded-lg bg-[#1D4ED8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1E40AF]"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    新增成员 / 实体
                  </button>
                </div>
              </div>

              {/* Add Member inline form */}
              {showAddMember && (
                <div className="rounded-xl border border-[#CBD7EB] bg-[#FFFFFF] p-4 shadow-sm">
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">规范姓名 / 名称 *</label>
                      <input
                        value={newName}
                        onChange={(e) => setNewName(e.target.value)}
                        placeholder="如：张建国"
                        className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs focus:border-[#1D4ED8] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">家庭常用称呼</label>
                      <input
                        value={newLabel}
                        onChange={(e) => setNewLabel(e.target.value)}
                        placeholder="如：爸爸"
                        className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs focus:border-[#1D4ED8] focus:outline-none"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">类型</label>
                      <select
                        value={newType}
                        onChange={(e) => setNewType(e.target.value as typeof newType)}
                        className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs focus:border-[#1D4ED8] focus:outline-none"
                      >
                        <option value="person">家庭成员 (person)</option>
                        <option value="pet">宠物 (pet)</option>
                        <option value="asset">资产/保单 (asset)</option>
                        <option value="device">家居设备 (device)</option>
                      </select>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">别名（逗号分隔）</label>
                      <input
                        value={newAliases}
                        onChange={(e) => setNewAliases(e.target.value)}
                        placeholder="爸, 老爸"
                        className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs focus:border-[#1D4ED8] focus:outline-none"
                      />
                    </div>
                  </div>
                  <div className="mt-3">
                    <label className="block text-[11px] font-medium text-[#5C6676]">核心摘要</label>
                    <input
                      value={newSummary}
                      onChange={(e) => setNewSummary(e.target.value)}
                      placeholder="如：1960年生，O型血，需关注高血压与定期复查"
                      className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs focus:border-[#1D4ED8] focus:outline-none"
                    />
                  </div>
                  <div className="mt-3 flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowAddMember(false)}
                      className="rounded-md border border-[#CBD4E1] px-3 py-1.5 text-xs text-[#475569]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!newName.trim() || createEntityMut.isPending}
                      onClick={() => createEntityMut.mutate()}
                      className="rounded-md bg-[#1D4ED8] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
                    >
                      创建
                    </button>
                  </div>
                </div>
              )}

              {/* Add Relation inline form */}
              {showAddRel && (
                <div className="rounded-xl border border-[#CBD7EB] bg-[#FFFFFF] p-4 shadow-sm">
                  <div className="grid gap-3 sm:grid-cols-3">
                    <select
                      value={relFrom}
                      onChange={(e) => setRelFrom(e.target.value)}
                      className="rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs"
                    >
                      <option value="">选择主体成员</option>
                      {entities.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.canonical_name} ({e.display_label})
                        </option>
                      ))}
                    </select>
                    <select
                      value={relType}
                      onChange={(e) => setRelType(e.target.value)}
                      className="rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs"
                    >
                      {Object.entries(RELATION_LABELS).map(([k, v]) => (
                        <option key={k} value={k}>
                          {v} ({k})
                        </option>
                      ))}
                    </select>
                    <select
                      value={relTo}
                      onChange={(e) => setRelTo(e.target.value)}
                      className="rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs"
                    >
                      <option value="">选择关联成员</option>
                      {entities.map((e) => (
                        <option key={e.id} value={e.id}>
                          {e.canonical_name} ({e.display_label})
                        </option>
                      ))}
                    </select>
                  </div>
                  <div className="mt-3 flex justify-end gap-2">
                    <button
                      type="button"
                      onClick={() => setShowAddRel(false)}
                      className="rounded-md border border-[#CBD4E1] px-3 py-1.5 text-xs text-[#475569]"
                    >
                      取消
                    </button>
                    <button
                      type="button"
                      disabled={!relFrom || !relTo || relFrom === relTo || createRelMut.isPending}
                      onClick={() => createRelMut.mutate()}
                      className="rounded-md bg-[#1D4ED8] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
                    >
                      保存关系
                    </button>
                  </div>
                </div>
              )}

              {/* Grid: Member Cards + Kinship Graph */}
              <div className="grid gap-5 lg:grid-cols-3">
                <div className="space-y-2.5 lg:col-span-1">
                  {entities.length === 0 ? (
                    <div className="rounded-xl border border-dashed border-[#CBD4E1] bg-[#FFFFFF] p-6 text-center text-xs text-[#64748B]">
                      尚未添加家庭成员，点击右上角「新增成员」建立家庭档案骨架。
                    </div>
                  ) : (
                    entities.map((ent: MemoryEntityRecord) => {
                      const active = ent.id === effectiveEntityId;
                      const entRedlines = redlines.filter((r) => r.entity_id === ent.id);
                      return (
                        <button
                          key={ent.id}
                          type="button"
                          onClick={() => setSelectedEntityId(ent.id)}
                          className={`w-full rounded-xl border p-3.5 text-left transition ${
                            active
                              ? "border-[#1D4ED8] bg-[#FFFFFF] shadow-[0_2px_8px_rgba(29,78,216,0.1)]"
                              : "border-[#DCE2EA] bg-[#FFFFFF] hover:border-[#B9C5D4]"
                          }`}
                        >
                          <div className="flex items-center justify-between gap-2">
                            <div>
                              <span className="text-sm font-semibold text-[#141923]">
                                {ent.canonical_name}
                              </span>
                              <span className="ml-1.5 rounded bg-[#EEF3FC] px-1.5 py-0.5 text-[10px] font-medium text-[#1D4ED8]">
                                {ent.display_label}
                              </span>
                            </div>
                            <span className="font-mono text-[10px] text-[#8892A2]">{ent.entity_type}</span>
                          </div>
                          {ent.core_summary && (
                            <p className="mt-1 line-clamp-2 text-xs text-[#5C6676]">{ent.core_summary}</p>
                          )}
                          <div className="mt-2 flex flex-wrap items-center gap-1.5">
                            {entRedlines.length > 0 && (
                              <span className="rounded bg-[#FFF1F2] px-1.5 py-0.5 text-[10px] font-medium text-[#BE123C]">
                                {entRedlines.length} 条红线
                              </span>
                            )}
                            {ent.aliases.slice(0, 4).map((a) => (
                              <span
                                key={a}
                                className="rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[10px] text-[#64748B]"
                              >
                                {a}
                              </span>
                            ))}
                          </div>
                        </button>
                      );
                    })
                  )}
                </div>

                {/* Right panel: Kinship Graph + Selected Member Dossier */}
                <div className="space-y-4 lg:col-span-2">
                  {graphNodes.length > 0 && (
                    <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
                      <div className="mb-2 text-xs font-semibold text-[#141923]">家庭核心亲属关系图</div>
                      <svg viewBox="0 0 440 220" className="h-[200px] w-full">
                        {relations.map((r) => {
                          const from = graphNodeMap.get(r.from_entity_id);
                          const to = graphNodeMap.get(r.to_entity_id);
                          if (!from || !to) return null;
                          const mx = (from.x + to.x) / 2;
                          const my = (from.y + to.y) / 2;
                          return (
                            <g key={r.id}>
                              <line
                                x1={from.x}
                                y1={from.y}
                                x2={to.x}
                                y2={to.y}
                                stroke="#94A3B8"
                                strokeWidth={1.5}
                              />
                              <rect
                                x={mx - 28}
                                y={my - 9}
                                width={56}
                                height={16}
                                rx={4}
                                fill="#F8FAFC"
                                stroke="#DCE2EA"
                              />
                              <text
                                x={mx}
                                y={my + 2}
                                textAnchor="middle"
                                fontSize="9"
                                fill="#475569"
                              >
                                {r.relation_type}
                              </text>
                            </g>
                          );
                        })}
                        {graphNodes.map((node) => {
                          const selected = node.entity.id === effectiveEntityId;
                          return (
                            <g
                              key={node.entity.id}
                              className="cursor-pointer"
                              onClick={() => setSelectedEntityId(node.entity.id)}
                            >
                              <circle
                                cx={node.x}
                                cy={node.y}
                                r={22}
                                fill={selected ? "#1D4ED8" : "#EEF3FC"}
                                stroke={selected ? "#1E40AF" : "#93C5FD"}
                                strokeWidth={2}
                              />
                              <text
                                x={node.x}
                                y={node.y + 3}
                                textAnchor="middle"
                                fontSize="10"
                                fontWeight={600}
                                fill={selected ? "#FFFFFF" : "#1E3A8A"}
                              >
                                {node.entity.display_label.slice(0, 4)}
                              </text>
                              <text
                                x={node.x}
                                y={node.y + 34}
                                textAnchor="middle"
                                fontSize="10"
                                fill="#374151"
                              >
                                {node.entity.canonical_name}
                              </text>
                            </g>
                          );
                        })}
                      </svg>
                    </div>
                  )}

                  {dossierQ.data && (
                    <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4 space-y-4">
                      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EDF1F5] pb-3">
                        <div>
                          <h3 className="text-sm font-semibold text-[#141923]">
                            {dossierQ.data.entity.canonical_name}（{dossierQ.data.entity.display_label}）完整档案
                          </h3>
                          <p className="text-[11px] text-[#64748B]">
                            ID: {dossierQ.data.entity.id} · 活跃事实 {dossierQ.data.active_facts.length} · 重要事件{" "}
                            {dossierQ.data.recent_episodes.length} · 指标 {dossierQ.data.latest_metrics.length}
                          </p>
                        </div>
                        <div className="flex items-center gap-1.5">
                          <button
                            type="button"
                            onClick={() => void handleExport(dossierQ.data.entity.id, "medical_brief")}
                            className="inline-flex items-center gap-1 rounded-md border border-[#BFDBFE] bg-[#EFF6FF] px-2.5 py-1 text-xs font-medium text-[#1D4ED8] hover:bg-[#DBEAFE]"
                          >
                            <Download className="h-3.5 w-3.5" />
                            导出就医清单
                          </button>
                          <button
                            type="button"
                            onClick={() => void handleExport(dossierQ.data.entity.id, "full")}
                            className="inline-flex items-center gap-1 rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#374151] hover:bg-[#F8FAFC]"
                          >
                            <Download className="h-3.5 w-3.5" />
                            完整档案 MD
                          </button>
                        </div>
                      </div>

                      <div>
                        <div className="text-xs font-semibold text-[#141923]">当前活跃事实与红线</div>
                        {dossierQ.data.active_facts.length === 0 ? (
                          <p className="mt-1 text-xs text-[#64748B]">暂无记录</p>
                        ) : (
                          <div className="mt-2 space-y-1.5">
                            {dossierQ.data.active_facts.map((f) => (
                              <div
                                key={f.id}
                                className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#EDF1F5] bg-[#FAFBFD] px-3 py-2 text-xs"
                              >
                                <div className="flex items-center gap-1.5">
                                  {f.is_redline && (
                                    <span className="rounded bg-[#FFF1F2] px-1.5 py-0.5 text-[10px] font-semibold text-[#BE123C]">
                                      红线
                                    </span>
                                  )}
                                  <span className="rounded bg-[#EEF3FC] px-1.5 py-0.5 text-[10px] text-[#1D4ED8]">
                                    {f.category}
                                  </span>
                                  <span className="font-medium text-[#141923]">{f.summary}</span>
                                </div>
                                <span className="font-mono text-[10px] text-[#8892A2]">
                                  {f.valid_from ?? "-"} ~ 至今
                                </span>
                              </div>
                            ))}
                          </div>
                        )}
                      </div>

                      {dossierQ.data.historical_facts.length > 0 && (
                        <div>
                          <div className="text-xs font-semibold text-[#5C6676]">历史演进记录（已替代）</div>
                          <div className="mt-1.5 space-y-1">
                            {dossierQ.data.historical_facts.slice(0, 6).map((f) => (
                              <div
                                key={f.id}
                                className="flex items-center justify-between rounded bg-[#F8FAFC] px-2.5 py-1.5 text-[11px] text-[#64748B]"
                              >
                                <span className="line-through">
                                  [{f.category}] {f.summary}
                                </span>
                                <span className="font-mono text-[10px]">
                                  {f.valid_from ?? "?"} ~ {f.valid_until ?? "?"}
                                </span>
                              </div>
                            ))}
                          </div>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            </section>
          )}

          {/* 3. METRICS */}
          {subTab === "metrics" && (
            <section className="space-y-4">
              <div className="flex flex-wrap items-center gap-3 rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
                <div>
                  <label className="block text-[11px] font-medium text-[#5C6676]">家庭成员</label>
                  <select
                    value={effectiveEntityId}
                    onChange={(e) => {
                      setSelectedEntityId(e.target.value);
                      setSelectedMetricKey("");
                    }}
                    className="mt-1 rounded-md border border-[#CBD4E1] bg-white px-3 py-1.5 text-xs text-[#141923]"
                  >
                    {entities.map((e) => (
                      <option key={e.id} value={e.id}>
                        {e.canonical_name} ({e.display_label})
                      </option>
                    ))}
                  </select>
                </div>
                <div>
                  <label className="block text-[11px] font-medium text-[#5C6676]">监测指标</label>
                  <select
                    value={effectiveMetricKey}
                    onChange={(e) => setSelectedMetricKey(e.target.value)}
                    className="mt-1 rounded-md border border-[#CBD4E1] bg-white px-3 py-1.5 text-xs text-[#141923]"
                  >
                    {metricKeys.length === 0 ? (
                      <option value="">暂无已记录指标</option>
                    ) : (
                      metricKeys.map((k) => (
                        <option key={k.metric_key} value={k.metric_key}>
                          {k.metric_label} ({k.metric_key}) · {k.count} 次
                        </option>
                      ))
                    )}
                  </select>
                </div>
              </div>

              {metricSeriesQ.data ? (
                <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
                  <MetricsChart series={metricSeriesQ.data} />
                </div>
              ) : (
                <div className="rounded-xl border border-dashed border-[#CBD4E1] bg-[#FFFFFF] px-6 py-12 text-center text-xs text-[#64748B]">
                  在对话中发送化验单、血压/血糖或孩子身高体重数据并确认入库后，此处将自动绘制带参考上下限虚线的趋势曲线。
                </div>
              )}
            </section>
          )}

          {/* 4. REMINDERS */}
          {subTab === "reminders" && (
            <section className="space-y-4">
              <div className="flex items-center justify-between">
                <h2 className="text-sm font-semibold text-[#141923]">提醒与重要节点看板</h2>
                <button
                  type="button"
                  onClick={() => setShowAddRem((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg bg-[#1D4ED8] px-3 py-1.5 text-xs font-medium text-white hover:bg-[#1E40AF]"
                >
                  <Plus className="h-3.5 w-3.5" />
                  新建提醒
                </button>
              </div>

              {showAddRem && (
                <div className="rounded-xl border border-[#CBD7EB] bg-[#FFFFFF] p-4 shadow-sm">
                  <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">提醒标题 *</label>
                      <input
                        value={remTitle}
                        onChange={(e) => setRemTitle(e.target.value)}
                        placeholder="如：爸爸心内科复查 / 净水器滤芯更换"
                        className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">到期日期 *</label>
                      <input
                        type="date"
                        value={remDueAt}
                        onChange={(e) => setRemDueAt(e.target.value)}
                        className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs"
                      />
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">领域 / 成员</label>
                      <div className="mt-1 flex gap-1.5">
                        <select
                          value={remDomain}
                          onChange={(e) => setRemDomain(e.target.value)}
                          className="w-1/2 rounded-md border border-[#CBD4E1] px-2 py-1.5 text-xs"
                        >
                          <option value="health">医疗健康</option>
                          <option value="schedule">日程节点</option>
                          <option value="assets">保单证件</option>
                          <option value="kids">子女教育</option>
                          <option value="home">家居维护</option>
                        </select>
                        <select
                          value={remEntityId}
                          onChange={(e) => setRemEntityId(e.target.value)}
                          className="w-1/2 rounded-md border border-[#CBD4E1] px-2 py-1.5 text-xs"
                        >
                          <option value="">全家</option>
                          {entities.map((e) => (
                            <option key={e.id} value={e.id}>
                              {e.display_label}
                            </option>
                          ))}
                        </select>
                      </div>
                    </div>
                    <div>
                      <label className="block text-[11px] font-medium text-[#5C6676]">重复周期</label>
                      <select
                        value={remRecurrence}
                        onChange={(e) => setRemRecurrence(e.target.value)}
                        className="mt-1 w-full rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs"
                      >
                        <option value="">单次</option>
                        <option value="monthly">每月 (monthly)</option>
                        <option value="every_90d">每 90 天 (every_90d)</option>
                        <option value="every_180d">每 180 天 (every_180d)</option>
                        <option value="yearly">每年 (yearly)</option>
                      </select>
                    </div>
                  </div>
                  <div className="mt-3 flex items-center justify-between gap-3">
                    <input
                      value={remNotes}
                      onChange={(e) => setRemNotes(e.target.value)}
                      placeholder="备注（如滤芯型号、医院科室、所需证件）"
                      className="flex-1 rounded-md border border-[#CBD4E1] px-2.5 py-1.5 text-xs"
                    />
                    <div className="flex gap-2">
                      <button
                        type="button"
                        onClick={() => setShowAddRem(false)}
                        className="rounded-md border border-[#CBD4E1] px-3 py-1.5 text-xs text-[#475569]"
                      >
                        取消
                      </button>
                      <button
                        type="button"
                        disabled={!remTitle.trim() || createRemMut.isPending}
                        onClick={() => createRemMut.mutate()}
                        className="rounded-md bg-[#1D4ED8] px-3 py-1.5 text-xs font-medium text-white disabled:opacity-40"
                      >
                        创建
                      </button>
                    </div>
                  </div>
                </div>
              )}

              {(
                [
                  { key: "overdue", label: "已逾期", items: reminderGroups.overdue, tone: "border-[#FECDD3] bg-[#FFF5F6]" },
                  { key: "within7", label: "7 天内到期", items: reminderGroups.within7, tone: "border-[#FCD34D] bg-[#FFFBEB]" },
                  { key: "within30", label: "30 天内到期", items: reminderGroups.within30, tone: "border-[#DCE2EA] bg-[#FFFFFF]" },
                  { key: "later", label: "周期性与后续", items: reminderGroups.later, tone: "border-[#DCE2EA] bg-[#FFFFFF]" },
                ] as const
              ).map((group) => (
                <div key={group.key} className={`rounded-xl border p-4 ${group.tone}`}>
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-semibold text-[#141923]">
                      {group.label}（{group.items.length}）
                    </span>
                  </div>
                  {group.items.length === 0 ? (
                    <p className="mt-1.5 text-xs text-[#8892A2]">暂无事项</p>
                  ) : (
                    <div className="mt-2.5 space-y-2">
                      {group.items.map((r) => {
                        const ent = r.entity_id ? entityMap.get(r.entity_id) : undefined;
                        return (
                          <div
                            key={r.id}
                            className="flex flex-wrap items-center justify-between gap-2 rounded-lg border border-[#E2E7EE] bg-[#FFFFFF] px-3 py-2 text-xs"
                          >
                            <div>
                              <div className="flex items-center gap-1.5">
                                <span className="font-mono font-semibold text-[#1D4ED8]">
                                  {r.due_at.slice(0, 10)}
                                </span>
                                <span className="font-semibold text-[#141923]">{r.title}</span>
                                <span className="rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[10px] text-[#475569]">
                                  {ent ? ent.display_label : "全家"} · {r.domain}
                                </span>
                                {r.recurrence_rule && (
                                  <span className="rounded bg-[#ECFDF5] px-1.5 py-0.5 text-[10px] text-[#065F46]">
                                    周期: {r.recurrence_rule}
                                  </span>
                                )}
                              </div>
                              {r.notes && <p className="mt-0.5 text-[11px] text-[#5C6676]">{r.notes}</p>}
                            </div>
                            <div className="flex items-center gap-1.5">
                              <button
                                type="button"
                                onClick={() =>
                                  updateRemMut.mutate({
                                    id: r.id,
                                    payload: { due_at: addDays(r.due_at, 7) },
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded border border-[#CBD4E1] bg-white px-2 py-1 text-[11px] text-[#475569] hover:bg-[#F8FAFC]"
                              >
                                <Clock className="h-3 w-3" />
                                延后 7 天
                              </button>
                              <button
                                type="button"
                                onClick={() =>
                                  updateRemMut.mutate({
                                    id: r.id,
                                    payload: { status: "done" },
                                  })
                                }
                                className="inline-flex items-center gap-1 rounded bg-[#0F766E] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#115E59]"
                              >
                                <Check className="h-3 w-3" />
                                打卡完成
                              </button>
                            </div>
                          </div>
                        );
                      })}
                    </div>
                  )}
                </div>
              ))}
            </section>
          )}

          {/* 5. GRAPH & AUTO-LOGS */}
          {subTab === "graph" && (
            <section className="space-y-5">
              <div className="grid gap-4 md:grid-cols-2">
                <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
                  <div className="flex items-center justify-between">
                    <h3 className="text-xs font-semibold text-[#141923]">Graphiti + FalkorDB 认知引擎状态</h3>
                    <button
                      type="button"
                      disabled={rebuildMut.isPending || !overview?.enabled}
                      onClick={() => rebuildMut.mutate()}
                      className="inline-flex items-center gap-1 rounded-md border border-[#CBD4E1] bg-white px-2.5 py-1 text-[11px] font-medium text-[#374151] hover:bg-[#F8FAFC] disabled:opacity-40"
                    >
                      {rebuildMut.isPending ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <RefreshCw className="h-3 w-3" />
                      )}
                      从 SQLite 重建图谱
                    </button>
                  </div>
                  <dl className="mt-3 space-y-1.5 text-xs">
                    <div className="flex justify-between">
                      <dt className="text-[#64748B]">服务状态</dt>
                      <dd className="font-mono font-medium text-[#141923]">
                        {overview?.graph_health.status ?? "-"}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#64748B]">图库就绪</dt>
                      <dd className="font-mono font-medium text-[#141923]">
                        {overview?.graph_health.graph_ready ? "READY" : "DEGRADED / OFFLINE"}
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#64748B]">Embedding 模型</dt>
                      <dd className="font-mono text-[#141923]">
                        {overview?.graph_health.embedding_model ?? "text-embedding-3-large"} (
                        {overview?.graph_health.embedding_dim ?? 1536}d)
                      </dd>
                    </div>
                    <div className="flex justify-between">
                      <dt className="text-[#64748B]">L0 自动直通开关</dt>
                      <dd className="font-mono text-[#141923]">
                        {overview?.auto_commit_l0 ? "开启 (可撤回)" : "关闭 (全量进确认卡)"}
                      </dd>
                    </div>
                  </dl>
                </div>

                <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
                  <h3 className="text-xs font-semibold text-[#141923]">SQLite → Graphiti 事务出箱 (Outbox)</h3>
                  <div className="mt-3 grid grid-cols-3 gap-2 text-center">
                    <div className="rounded-lg bg-[#FFFBEB] p-2.5">
                      <div className="font-mono text-lg font-semibold text-[#B45309]">
                        {overview?.outbox.pending ?? 0}
                      </div>
                      <div className="text-[11px] text-[#92400E]">待同步</div>
                    </div>
                    <div className="rounded-lg bg-[#ECFDF5] p-2.5">
                      <div className="font-mono text-lg font-semibold text-[#0F766E]">
                        {overview?.outbox.synced ?? 0}
                      </div>
                      <div className="text-[11px] text-[#065F46]">已同步</div>
                    </div>
                    <div className="rounded-lg bg-[#FFF1F2] p-2.5">
                      <div className="font-mono text-lg font-semibold text-[#BE123C]">
                        {overview?.outbox.failed ?? 0}
                      </div>
                      <div className="text-[11px] text-[#9F1239]">失败待排查</div>
                    </div>
                  </div>
                </div>
              </div>

              {/* Interactive Cytoscape.js Knowledge Graph Canvas */}
              <KnowledgeGraphCanvas
                nodes={graphOverviewQ.data?.nodes ?? []}
                edges={graphOverviewQ.data?.edges ?? []}
                isLoading={graphOverviewQ.isLoading}
                isFetching={graphOverviewQ.isFetching}
                graphReady={Boolean(overview?.graph_health.graph_ready)}
                onRefresh={() => {
                  void graphOverviewQ.refetch();
                  void qc.invalidateQueries({ queryKey: ["memory-overview"] });
                }}
              />

              {/* Dreaming Sleep-Time Consolidation Console */}
              {(() => {
                const runs = dreamingRunsQ.data?.items ?? (overview?.latest_dreaming_run ? [overview.latest_dreaming_run] : []);
                const activeRun =
                  runs.find((r) => r.id === selectedDreamRunId) ?? runs[0] ?? null;
                const ACTION_BADGE: Record<string, string> = {
                  HARVEST: "bg-[#EEF3FC] text-[#1D4ED8]",
                  MERGE: "bg-[#ECFDF5] text-[#0F766E]",
                  DECAY: "bg-[#FEF3C7] text-[#92400E]",
                  PROPOSE: "bg-[#F5F3FF] text-[#6D28D9]",
                  SUMMARY: "bg-[#F1F5F9] text-[#475569]",
                };
                return (
                  <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2">
                        <Moon className="h-4 w-4 text-[#6D28D9]" />
                        <div>
                          <h3 className="text-xs font-semibold text-[#141923]">
                            Dreaming 离线记忆巩固控制台（Mem0 风格睡眠整理）
                          </h3>
                          <p className="text-[11px] text-[#64748B]">
                            计划时间：每日 {String(overview?.dreaming_hour_local ?? 3).padStart(2, "0")}:00（支持休眠唤醒补跑与单飞互斥锁） ·{" "}
                            {overview?.dreaming_enabled === false ? "已关闭" : "已启用"}
                            {typeof overview?.scribe_jobs_pending === "number" &&
                            overview.scribe_jobs_pending > 0
                              ? ` · 待处理 Scribe 队列 ${overview.scribe_jobs_pending}`
                              : ""}
                          </p>
                        </div>
                      </div>
                      <button
                        type="button"
                        disabled={runDreamingMut.isPending}
                        onClick={() => runDreamingMut.mutate()}
                        className="inline-flex items-center gap-1.5 rounded-md bg-[#6D28D9] px-3 py-1.5 text-xs font-medium text-white shadow-sm transition hover:bg-[#5B21B6] disabled:opacity-50"
                      >
                        {runDreamingMut.isPending ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : (
                          <Play className="h-3.5 w-3.5" />
                        )}
                        立即执行 Dreaming
                      </button>
                    </div>

                    {activeRun ? (
                      <div className="mt-3.5 space-y-3 border-t border-[#EDF1F5] pt-3">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
                            <span
                              className={`rounded px-1.5 py-0.5 font-semibold ${
                                activeRun.status === "completed"
                                  ? "bg-[#DCFCE7] text-[#166534]"
                                  : activeRun.status === "running"
                                    ? "bg-[#EFF6FF] text-[#1D4ED8]"
                                    : "bg-[#FFF1F2] text-[#BE123C]"
                              }`}
                            >
                              {activeRun.status}
                            </span>
                            <span className="rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[#475569]">
                              触发：{activeRun.trigger}
                            </span>
                            <span className="font-mono text-[#64748B]">
                              {new Date(activeRun.started_at).toLocaleString()}
                            </span>
                            {activeRun.stats.tokens_used > 0 && (
                              <span className="font-mono text-[#64748B]">
                                · {activeRun.stats.tokens_used.toLocaleString()} tok
                              </span>
                            )}
                          </div>
                          {runs.length > 1 && (
                            <select
                              value={activeRun.id}
                              onChange={(e) => setSelectedDreamRunId(e.target.value)}
                              className="rounded border border-[#CBD4E1] bg-white px-2 py-0.5 text-[11px] text-[#374151]"
                            >
                              {runs.map((r) => (
                                <option key={r.id} value={r.id}>
                                  {new Date(r.started_at).toLocaleString()} ({r.trigger} · {r.status})
                                </option>
                              ))}
                            </select>
                          )}
                        </div>

                        <p className="rounded-lg border border-[#EDE9FE] bg-[#FAF5FF] px-3 py-2 text-xs leading-relaxed text-[#4C1D95]">
                          {activeRun.summary || "（无简报内容）"}
                        </p>

                        <div className="grid grid-cols-2 gap-2 text-center sm:grid-cols-5">
                          <div className="rounded-lg bg-[#F8FAFC] p-2">
                            <div className="font-mono text-sm font-semibold text-[#1D4ED8]">
                              {activeRun.stats.sessions_harvested}
                            </div>
                            <div className="text-[10px] text-[#64748B]">兜底会话</div>
                          </div>
                          <div className="rounded-lg bg-[#F8FAFC] p-2">
                            <div className="font-mono text-sm font-semibold text-[#0F766E]">
                              {activeRun.stats.l0_merged}
                            </div>
                            <div className="text-[10px] text-[#64748B]">L0 合并</div>
                          </div>
                          <div className="rounded-lg bg-[#F8FAFC] p-2">
                            <div className="font-mono text-sm font-semibold text-[#B45309]">
                              {activeRun.stats.l0_decayed}
                            </div>
                            <div className="text-[10px] text-[#64748B]">过期衰减</div>
                          </div>
                          <div className="rounded-lg bg-[#F8FAFC] p-2">
                            <div className="font-mono text-sm font-semibold text-[#6D28D9]">
                              {activeRun.stats.proposals_created}
                            </div>
                            <div className="text-[10px] text-[#64748B]">新建 L1 提案</div>
                          </div>
                          <div className="rounded-lg bg-[#F8FAFC] p-2">
                            <div className="font-mono text-sm font-semibold text-[#374151]">
                              {activeRun.stats.summaries_updated}
                            </div>
                            <div className="text-[10px] text-[#64748B]">摘要保鲜</div>
                          </div>
                        </div>

                        <div>
                          <button
                            type="button"
                            onClick={() => setDreamActionsExpanded((v) => !v)}
                            className="inline-flex items-center gap-1 text-[11px] font-medium text-[#1D4ED8] hover:underline"
                          >
                            {dreamActionsExpanded ? (
                              <ChevronDown className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronRight className="h-3.5 w-3.5" />
                            )}
                            查看动作明细（{activeRun.actions.length} 条 HARVEST / MERGE / DECAY / PROPOSE / SUMMARY）
                          </button>

                          {dreamActionsExpanded && (
                            <div className="mt-2 space-y-1.5 rounded-lg border border-[#E2E7EE] bg-[#FAFBFD] p-2.5">
                              {activeRun.actions.length === 0 ? (
                                <p className="text-[11px] text-[#64748B]">本次运行无具体变更动作。</p>
                              ) : (
                                activeRun.actions.map((act, idx) => (
                                  <div
                                    key={`${activeRun.id}_act_${idx}`}
                                    className="flex items-start gap-2 rounded bg-white px-2.5 py-1.5 text-xs"
                                  >
                                    <span
                                      className={`mt-0.5 shrink-0 rounded px-1.5 py-0.5 font-mono text-[10px] font-semibold ${
                                        ACTION_BADGE[act.type] ?? "bg-[#F1F5F9] text-[#475569]"
                                      }`}
                                    >
                                      {act.type}
                                    </span>
                                    <div className="min-w-0 flex-1 text-[#141923]">
                                      <div>{act.summary}</div>
                                    </div>
                                  </div>
                                ))
                              )}
                            </div>
                          )}
                        </div>
                      </div>
                    ) : (
                      <p className="mt-3 text-xs text-[#64748B]">
                        尚未运行过 Dreaming 睡眠巩固。系统将在每日{" "}
                        {String(overview?.dreaming_hour_local ?? 3).padStart(2, "0")}:00 自动运行，也可点击右上角「立即执行 Dreaming」手动整理。
                      </p>
                    )}
                  </div>
                );
              })()}

              <div className="rounded-xl border border-[#DCE2EA] bg-[#FFFFFF] p-4">
                <h3 className="text-xs font-semibold text-[#141923]">近期 L0 自动入库记录（支持一键撤回）</h3>
                {!overview || overview.recent_auto_logs.length === 0 ? (
                  <p className="mt-2 text-xs text-[#64748B]">暂无 L0 自动记录。</p>
                ) : (
                  <div className="mt-2.5 divide-y divide-[#EDF1F5]">
                    {overview.recent_auto_logs.map((log) => {
                      const inactive = log.status !== "committed";
                      const statusLabel =
                        log.status === "reverted"
                          ? "已撤回"
                          : log.status === "merged"
                            ? "已合并"
                            : log.status === "decayed"
                              ? "已衰减过期"
                              : null;
                      const originLabel =
                        log.origin === "dreaming"
                          ? "Dreaming"
                          : log.origin === "scribe"
                            ? "Scribe"
                            : "Agent";
                      return (
                        <div key={log.id} className="flex items-center justify-between gap-3 py-2 text-xs">
                          <div className="min-w-0 flex-1">
                            <span className="mr-1.5 rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[10px] text-[#5C6676]">
                              {log.domain}
                            </span>
                            <span className="mr-1.5 rounded bg-[#EEF3FC] px-1.5 py-0.5 text-[10px] text-[#1D4ED8]">
                              {originLabel}
                            </span>
                            <span className={inactive ? "text-[#94A3B8] line-through" : "text-[#141923]"}>
                              {log.summary}
                            </span>
                          </div>
                          {statusLabel ? (
                            <span className="shrink-0 text-[10px] text-[#94A3B8]">{statusLabel}</span>
                          ) : (
                            <button
                              type="button"
                              disabled={revertAutoMut.isPending}
                              onClick={() => revertAutoMut.mutate(log.id)}
                              className="inline-flex shrink-0 items-center gap-1 rounded border border-[#FECDD3] bg-[#FFF1F2] px-2 py-0.5 text-[11px] font-medium text-[#BE123C] hover:bg-[#FFE4E6]"
                            >
                              <RotateCcw className="h-3 w-3" />
                              撤回
                            </button>
                          )}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            </section>
          )}
        </div>
      </main>
    </div>
  );
}
