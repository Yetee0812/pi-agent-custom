import { useQueryClient } from "@tanstack/react-query";
import {
  AlertTriangle,
  ArrowRight,
  Check,
  CheckCheck,
  ChevronDown,
  ChevronRight,
  Edit3,
  FileText,
  HelpCircle,
  Loader2,
  MessageSquarePlus,
  RotateCcw,
  ShieldAlert,
  Sparkles,
  X,
} from "lucide-react";
import { useState } from "react";
import { api } from "../api/client";
import type {
  MemoryAutoLogRecord,
  MemoryEntityRecord,
  MemoryProposalRecord,
} from "../api/types";
import { useAppStore } from "../store/useAppStore";

const DOMAIN_LABELS: Record<string, string> = {
  health: "医疗健康",
  family_life: "家庭与偏好",
  schedule: "日程节点",
  assets: "保单与资产",
  kids: "子女成长",
  home: "家居设备",
};

const KIND_LABELS: Record<string, string> = {
  entity: "成员/实体",
  relation: "家庭关系",
  fact: "核心事实",
  episode: "重要事件",
  metric: "数值指标",
  reminder: "到期提醒",
};

const ACTION_LABELS: Record<string, string> = {
  create: "新增",
  update: "更新",
  supersede: "变更覆盖",
  retract: "撤回/停用",
};

const RISK_META: Record<
  string,
  { label: string; badgeClass: string; icon: typeof ShieldAlert }
> = {
  L1_high: {
    label: "高危核心",
    badgeClass: "border-[#FCD34D] bg-[#FFFBEB] text-[#92400E]",
    icon: ShieldAlert,
  },
  L1_conflict: {
    label: "信息冲突",
    badgeClass: "border-[#FECDD3] bg-[#FFF1F2] text-[#9F1239]",
    icon: AlertTriangle,
  },
  L1_ambiguous: {
    label: "待澄清",
    badgeClass: "border-[#BFDBFE] bg-[#EFF6FF] text-[#1E40AF]",
    icon: HelpCircle,
  },
};

function extractProposalFileIds(p: MemoryProposalRecord): string[] {
  const out = new Set<string>();
  const payload = p.proposed_payload ?? {};
  if (typeof payload.file_id === "string" && payload.file_id) out.add(payload.file_id);
  if (Array.isArray(payload.file_ids)) {
    for (const id of payload.file_ids) if (typeof id === "string") out.add(id);
  }
  if (Array.isArray(payload.source_file_ids)) {
    for (const id of payload.source_file_ids) if (typeof id === "string") out.add(id);
  }
  return [...out];
}

const ORIGIN_META: Record<string, { label: string; badgeClass: string }> = {
  agent: {
    label: "Agent 主动提议",
    badgeClass: "bg-[#EEF3FC] text-[#1D4ED8]",
  },
  tool: {
    label: "Agent 主动提议",
    badgeClass: "bg-[#EEF3FC] text-[#1D4ED8]",
  },
  scribe: {
    label: "Scribe 收尾",
    badgeClass: "bg-[#ECFDF5] text-[#0F766E]",
  },
  distiller: {
    label: "Scribe 收尾",
    badgeClass: "bg-[#ECFDF5] text-[#0F766E]",
  },
  dreaming: {
    label: "Dreaming 洞察",
    badgeClass: "bg-[#F5F3FF] text-[#6D28D9]",
  },
};

export interface MemoryProposalCardProps {
  batchId: string;
  source?: string;
  proposals: MemoryProposalRecord[];
  entities?: MemoryEntityRecord[];
  resolvedStatuses?: Record<string, string>;
  existingSessionIds?: Set<string>;
  onResolved?: () => void;
}

export function MemoryProposalCard({
  batchId,
  source,
  proposals,
  entities = [],
  resolvedStatuses = {},
  existingSessionIds,
  onResolved,
}: MemoryProposalCardProps) {
  const qc = useQueryClient();
  const { setPendingClarificationDraft, setActiveTab, setActiveSessionId } = useAppStore();

  const [localStatus, setLocalStatus] = useState<Record<string, string>>({});
  const [editingId, setEditingId] = useState<string | null>(null);
  const [editTitle, setEditTitle] = useState("");
  const [editSummary, setEditSummary] = useState("");
  const [editEntityId, setEditEntityId] = useState<string>("");
  const [editPayloadText, setEditPayloadText] = useState("");
  const [busyId, setBusyId] = useState<string | null>(null);
  const [batchBusy, setBatchBusy] = useState(false);
  const [errorMsg, setErrorMsg] = useState<string | null>(null);

  const entityMap = new Map(entities.map((e) => [e.id, e]));

  const getStatus = (p: MemoryProposalRecord): string =>
    localStatus[p.id] ?? resolvedStatuses[p.id] ?? p.status;

  const pendingProposals = proposals.filter((p) => {
    const st = getStatus(p);
    return st === "pending" || st === "clarifying";
  });

  const highestRisk = proposals.some((p) => p.risk_level === "L1_conflict")
    ? "L1_conflict"
    : proposals.some((p) => p.risk_level === "L1_ambiguous")
      ? "L1_ambiguous"
      : "L1_high";
  const topRiskMeta = RISK_META[highestRisk] ?? RISK_META.L1_high!;
  const TopRiskIcon = topRiskMeta.icon;

  const invalidateMemoryQueries = () => {
    void qc.invalidateQueries({ queryKey: ["memory-overview"] });
    void qc.invalidateQueries({ queryKey: ["memory-proposals"] });
    void qc.invalidateQueries({ queryKey: ["memory-reminders"] });
    void qc.invalidateQueries({ queryKey: ["memory-metrics"] });
    onResolved?.();
  };

  const handleSingleDecision = async (
    p: MemoryProposalRecord,
    decision: "approve" | "edit_approve" | "reject" | "clarify",
    overrides?: {
      edited_title?: string;
      edited_summary?: string;
      target_entity_id?: string | null;
      edited_payload?: Record<string, unknown>;
    },
  ) => {
    setErrorMsg(null);
    setBusyId(p.id);
    try {
      const res = await api.resolveMemoryProposal(p.id, {
        decision,
        ...overrides,
      });
      setLocalStatus((prev) => ({ ...prev, [p.id]: res.proposal.status }));
      if (editingId === p.id) setEditingId(null);
      invalidateMemoryQueries();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "操作失败");
    } finally {
      setBusyId(null);
    }
  };

  const handleBatchDecision = async (decision: "approve" | "reject") => {
    if (pendingProposals.length === 0) return;
    setErrorMsg(null);
    setBatchBusy(true);
    try {
      await api.batchResolveMemoryProposals({
        proposal_ids: pendingProposals.map((p) => p.id),
        decision,
      });
      const nextStatus = decision === "approve" ? "approved" : "rejected";
      setLocalStatus((prev) => {
        const next = { ...prev };
        for (const p of pendingProposals) next[p.id] = nextStatus;
        return next;
      });
      invalidateMemoryQueries();
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "批量操作失败");
    } finally {
      setBatchBusy(false);
    }
  };

  const handleClarify = (items: MemoryProposalRecord[]) => {
    const questions = items
      .map(
        (p) =>
          p.clarification_question ||
          `关于「${p.title}（${p.summary}）」，请帮我确认归属成员与具体细节是否正确？`,
      )
      .filter(Boolean);
    const draft = questions.join("\n");
    const firstSession = items[0]?.session_id;
    if (firstSession && (!existingSessionIds || existingSessionIds.has(firstSession))) {
      setActiveSessionId(firstSession);
    }
    setPendingClarificationDraft(draft);
    setActiveTab("workbench");
    for (const p of items) {
      if (getStatus(p) === "pending") {
        void api
          .resolveMemoryProposal(p.id, { decision: "clarify" })
          .then((res) => {
            setLocalStatus((prev) => ({ ...prev, [p.id]: res.proposal.status }));
            invalidateMemoryQueries();
          })
          .catch(() => {});
      }
    }
  };

  const openOriginalFile = async (fileId: string) => {
    try {
      const { blob } = await api.fetchFileBlob(fileId);
      const url = URL.createObjectURL(blob);
      window.open(url, "_blank", "noopener,noreferrer");
      setTimeout(() => URL.revokeObjectURL(url), 60_000);
    } catch (err) {
      setErrorMsg(err instanceof Error ? err.message : "无法打开原件");
    }
  };

  const startEdit = (p: MemoryProposalRecord) => {
    setEditingId(p.id);
    setEditTitle(p.title);
    setEditSummary(p.summary);
    setEditEntityId(p.target_entity_id ?? "");
    setEditPayloadText(JSON.stringify(p.proposed_payload ?? {}, null, 2));
    setErrorMsg(null);
  };

  const saveEditAndApprove = async (p: MemoryProposalRecord) => {
    let parsedPayload: Record<string, unknown> = p.proposed_payload;
    try {
      const parsed = JSON.parse(editPayloadText);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
        setErrorMsg("结构化载荷必须是 JSON 对象");
        return;
      }
      parsedPayload = parsed as Record<string, unknown>;
    } catch {
      setErrorMsg("结构化载荷 JSON 格式无效，请检查后重试");
      return;
    }
    await handleSingleDecision(p, "edit_approve", {
      edited_title: editTitle.trim() || p.title,
      edited_summary: editSummary.trim() || p.summary,
      target_entity_id: editEntityId || null,
      edited_payload: parsedPayload,
    });
  };

  return (
    <div
      data-batch-id={batchId}
      className="my-3 overflow-hidden rounded-xl border border-[#D4DCE6] bg-[#FFFFFF] shadow-[0_2px_8px_rgba(15,23,42,0.05)]"
    >
      {/* Header */}
      {(() => {
        const batchOrigin = proposals[0]?.origin ?? source ?? "agent";
        const originMeta = ORIGIN_META[batchOrigin] ?? ORIGIN_META.agent!;
        const firstSid = proposals[0]?.session_id ?? "";
        const isDeletedSession =
          Boolean(firstSid) && Boolean(existingSessionIds) && !existingSessionIds!.has(firstSid);
        const isGlobalDreaming = !firstSid && batchOrigin === "dreaming";
        return (
          <div className="flex flex-wrap items-center justify-between gap-2 border-b border-[#EDF1F5] bg-[#F8FAFC] px-3.5 py-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <span
                className={`inline-flex items-center gap-1 rounded-md border px-2 py-0.5 text-[11px] font-semibold ${topRiskMeta.badgeClass}`}
              >
                <TopRiskIcon className="h-3 w-3" />
                {topRiskMeta.label}
              </span>
              <span className="text-xs font-semibold text-[#141923]">
                待确认家庭长期记忆（{proposals.length} 条）
              </span>
              <span
                className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${originMeta.badgeClass}`}
              >
                {originMeta.label}
              </span>
              {isDeletedSession && (
                <span className="rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[10px] font-medium text-[#64748B]">
                  来自已删除会话
                </span>
              )}
              {isGlobalDreaming && (
                <span className="rounded bg-[#F5F3FF] px-1.5 py-0.5 text-[10px] font-medium text-[#7C3AED]">
                  跨会话全局洞察
                </span>
              )}
            </div>
            {pendingProposals.length === 0 && (
              <span className="inline-flex items-center gap-1 text-[11px] font-medium text-[#0F766E]">
                <CheckCheck className="h-3.5 w-3.5" />
                本批次已处理完毕
              </span>
            )}
          </div>
        );
      })()}

      {errorMsg && (
        <div className="border-b border-[#FECDD3] bg-[#FFF1F2] px-3.5 py-2 text-xs text-[#BE123C]">
          {errorMsg}
        </div>
      )}

      {/* Proposal rows */}
      <div className="divide-y divide-[#EDF1F5]">
        {proposals.map((p) => {
          const st = getStatus(p);
          const isResolved = st === "approved" || st === "edited_approved" || st === "rejected";
          const isEditing = editingId === p.id;
          const risk = RISK_META[p.risk_level] ?? RISK_META.L1_high!;
          const memberEntity = p.target_entity_id ? entityMap.get(p.target_entity_id) : undefined;
          const memberLabel =
            memberEntity
              ? `${memberEntity.canonical_name} (${memberEntity.display_label})`
              : typeof p.proposed_payload.entity_name === "string"
                ? p.proposed_payload.entity_name
                : null;
          const fileIds = extractProposalFileIds(p);
          const oldSummary =
            p.existing_snapshot && typeof p.existing_snapshot.summary === "string"
              ? p.existing_snapshot.summary
              : null;

          return (
            <div
              key={p.id}
              className={`px-3.5 py-3 transition ${isResolved ? "bg-[#FAFBFD]/70 opacity-75" : ""}`}
            >
              <div className="flex flex-wrap items-start justify-between gap-2">
                <div className="min-w-0 flex-1">
                  <div className="flex flex-wrap items-center gap-1.5">
                    <span className="rounded bg-[#EEF3FC] px-1.5 py-0.5 text-[10px] font-semibold text-[#1D4ED8]">
                      {DOMAIN_LABELS[p.domain] ?? p.domain}
                    </span>
                    <span className="rounded border border-[#DCE2EA] bg-[#FFFFFF] px-1.5 py-0.5 text-[10px] font-medium text-[#475569]">
                      {KIND_LABELS[p.kind] ?? p.kind} · {ACTION_LABELS[p.action] ?? p.action}
                    </span>
                    {memberLabel && (
                      <span className="rounded bg-[#ECFDF5] px-1.5 py-0.5 text-[10px] font-medium text-[#065F46]">
                        成员：{memberLabel}
                      </span>
                    )}
                    {p.origin && ORIGIN_META[p.origin] && (
                      <span
                        className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${ORIGIN_META[p.origin]!.badgeClass}`}
                      >
                        {ORIGIN_META[p.origin]!.label}
                      </span>
                    )}
                    <span
                      className={`rounded border px-1.5 py-0.5 text-[10px] font-medium ${risk.badgeClass}`}
                    >
                      {risk.label}
                    </span>
                    {st === "approved" || st === "edited_approved" ? (
                      <span className="inline-flex items-center gap-0.5 rounded bg-[#DCFCE7] px-1.5 py-0.5 text-[10px] font-semibold text-[#166534]">
                        <Check className="h-3 w-3" />
                        {st === "edited_approved" ? "已编辑入库" : "已入库"}
                      </span>
                    ) : st === "rejected" ? (
                      <span className="rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[10px] font-medium text-[#64748B]">
                        已忽略
                      </span>
                    ) : st === "clarifying" ? (
                      <span className="rounded bg-[#EFF6FF] px-1.5 py-0.5 text-[10px] font-medium text-[#1D4ED8]">
                        待对话澄清
                      </span>
                    ) : null}
                  </div>

                  {!isEditing ? (
                    <>
                      <div className="mt-1.5 text-[13px] font-semibold text-[#141923]">
                        {p.title}
                      </div>
                      <div className="mt-0.5 text-xs leading-relaxed text-[#374151]">
                        {p.summary}
                      </div>

                      {/* Old -> New Conflict Diff */}
                      {oldSummary && (
                        <div className="mt-2 flex flex-wrap items-center gap-1.5 rounded-lg border border-[#FECDD3] bg-[#FFF5F6] px-2.5 py-1.5 text-[11px]">
                          <span className="font-medium text-[#9F1239] line-through">
                            旧值：{oldSummary}
                          </span>
                          <ArrowRight className="h-3 w-3 shrink-0 text-[#9F1239]" />
                          <span className="font-semibold text-[#0F766E]">
                            新值：{p.summary}
                          </span>
                        </div>
                      )}

                      {/* Clarification Prompt Preview */}
                      {p.clarification_question && !isResolved && (
                        <div className="mt-2 rounded-lg border border-[#BFDBFE] bg-[#F0F7FF] px-2.5 py-1.5 text-[11px] text-[#1E3A8A]">
                          <span className="font-semibold">建议澄清：</span>
                          {p.clarification_question}
                        </div>
                      )}

                      {/* Source Attachments */}
                      {fileIds.length > 0 && (
                        <div className="mt-2 flex flex-wrap gap-1.5">
                          {fileIds.map((fid) => (
                            <button
                              key={fid}
                              type="button"
                              onClick={() => void openOriginalFile(fid)}
                              className="inline-flex items-center gap-1 rounded border border-[#D4DCE6] bg-[#F8FAFC] px-2 py-0.5 font-mono text-[10px] text-[#1D4ED8] transition hover:bg-[#EEF3FC]"
                            >
                              <FileText className="h-3 w-3" />
                              查看原件 {fid}
                            </button>
                          ))}
                        </div>
                      )}
                    </>
                  ) : (
                    <div className="mt-2 space-y-2 rounded-lg border border-[#CBD7EB] bg-[#F8FAFC] p-2.5">
                      <div className="grid gap-2 sm:grid-cols-2">
                        <div>
                          <label className="block text-[10px] font-medium text-[#5C6676]">
                            标题
                          </label>
                          <input
                            value={editTitle}
                            onChange={(e) => setEditTitle(e.target.value)}
                            className="mt-0.5 w-full rounded border border-[#CBD4E1] bg-white px-2 py-1 text-xs text-[#141923] focus:border-[#1D4ED8] focus:outline-none"
                          />
                        </div>
                        {entities.length > 0 && (
                          <div>
                            <label className="block text-[10px] font-medium text-[#5C6676]">
                              归属成员
                            </label>
                            <select
                              value={editEntityId}
                              onChange={(e) => setEditEntityId(e.target.value)}
                              className="mt-0.5 w-full rounded border border-[#CBD4E1] bg-white px-2 py-1 text-xs text-[#141923] focus:border-[#1D4ED8] focus:outline-none"
                            >
                              <option value="">自动识别 / 全家</option>
                              {entities.map((ent) => (
                                <option key={ent.id} value={ent.id}>
                                  {ent.canonical_name} ({ent.display_label})
                                </option>
                              ))}
                            </select>
                          </div>
                        )}
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-[#5C6676]">
                          变更摘要（修改剂量 / 日期 / 内容）
                        </label>
                        <input
                          value={editSummary}
                          onChange={(e) => setEditSummary(e.target.value)}
                          className="mt-0.5 w-full rounded border border-[#CBD4E1] bg-white px-2 py-1 text-xs text-[#141923] focus:border-[#1D4ED8] focus:outline-none"
                        />
                      </div>
                      <div>
                        <label className="block text-[10px] font-medium text-[#5C6676]">
                          结构化载荷 (JSON)
                        </label>
                        <textarea
                          rows={4}
                          value={editPayloadText}
                          onChange={(e) => setEditPayloadText(e.target.value)}
                          className="mt-0.5 w-full rounded border border-[#CBD4E1] bg-white px-2 py-1 font-mono text-[11px] text-[#141923] focus:border-[#1D4ED8] focus:outline-none"
                        />
                      </div>
                      <div className="flex items-center justify-end gap-1.5">
                        <button
                          type="button"
                          onClick={() => setEditingId(null)}
                          className="rounded border border-[#CBD4E1] bg-white px-2.5 py-1 text-[11px] font-medium text-[#475569] hover:bg-[#F1F5F9]"
                        >
                          取消
                        </button>
                        <button
                          type="button"
                          disabled={busyId === p.id}
                          onClick={() => void saveEditAndApprove(p)}
                          className="inline-flex items-center gap-1 rounded bg-[#0F766E] px-2.5 py-1 text-[11px] font-medium text-white hover:bg-[#115E59] disabled:opacity-50"
                        >
                          {busyId === p.id ? (
                            <Loader2 className="h-3 w-3 animate-spin" />
                          ) : (
                            <Check className="h-3 w-3" />
                          )}
                          保存并确认入库
                        </button>
                      </div>
                    </div>
                  )}
                </div>

                {/* Per-item quick actions */}
                {!isResolved && !isEditing && (
                  <div className="flex shrink-0 items-center gap-1">
                    <button
                      type="button"
                      disabled={busyId === p.id || batchBusy}
                      onClick={() => void handleSingleDecision(p, "approve")}
                      title="确认入库"
                      className="inline-flex items-center gap-1 rounded-md bg-[#0F766E] px-2 py-1 text-[11px] font-medium text-white transition hover:bg-[#115E59] disabled:opacity-50"
                    >
                      {busyId === p.id ? (
                        <Loader2 className="h-3 w-3 animate-spin" />
                      ) : (
                        <Check className="h-3 w-3" />
                      )}
                      确认
                    </button>
                    <button
                      type="button"
                      disabled={busyId === p.id || batchBusy}
                      onClick={() => startEdit(p)}
                      title="编辑数值/成员后确认"
                      className="inline-flex items-center gap-1 rounded-md border border-[#CBD4E1] bg-white px-2 py-1 text-[11px] font-medium text-[#374151] transition hover:bg-[#F1F5F9]"
                    >
                      <Edit3 className="h-3 w-3" />
                      编辑
                    </button>
                    <button
                      type="button"
                      disabled={busyId === p.id || batchBusy}
                      onClick={() => handleClarify([p])}
                      title="在对话中澄清"
                      className="inline-flex items-center gap-1 rounded-md border border-[#BFDBFE] bg-[#EFF6FF] px-2 py-1 text-[11px] font-medium text-[#1D4ED8] transition hover:bg-[#DBEAFE]"
                    >
                      <MessageSquarePlus className="h-3 w-3" />
                      澄清
                    </button>
                    <button
                      type="button"
                      disabled={busyId === p.id || batchBusy}
                      onClick={() => void handleSingleDecision(p, "reject")}
                      title="忽略该提案"
                      className="inline-flex items-center rounded-md border border-[#E2E7EE] bg-white p-1 text-[#64748B] transition hover:border-[#FECDD3] hover:bg-[#FFF1F2] hover:text-[#BE123C]"
                    >
                      <X className="h-3.5 w-3.5" />
                    </button>
                  </div>
                )}
              </div>
            </div>
          );
        })}
      </div>

      {/* Batch Footer */}
      {pendingProposals.length > 0 && (
        <div className="flex flex-wrap items-center justify-between gap-2 border-t border-[#EDF1F5] bg-[#FAFBFD] px-3.5 py-2">
          <span className="text-[11px] text-[#64748B]">
            不阻塞当前对话 · 可随时修改数值或批量确认
          </span>
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => handleClarify(pendingProposals)}
              className="inline-flex items-center gap-1 rounded-md border border-[#BFDBFE] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#1D4ED8] transition hover:bg-[#EFF6FF]"
            >
              <MessageSquarePlus className="h-3.5 w-3.5" />
              在对话中澄清
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => void handleBatchDecision("reject")}
              className="rounded-md border border-[#D4DCE6] bg-[#FFFFFF] px-2.5 py-1 text-xs font-medium text-[#5C6676] transition hover:bg-[#F1F5F9]"
            >
              全部忽略
            </button>
            <button
              type="button"
              disabled={batchBusy}
              onClick={() => void handleBatchDecision("approve")}
              className="inline-flex items-center gap-1 rounded-md bg-[#1D4ED8] px-3 py-1 text-xs font-medium text-white shadow-[0_1px_2px_rgba(29,78,216,0.2)] transition hover:bg-[#1E40AF] disabled:opacity-50"
            >
              {batchBusy ? (
                <Loader2 className="h-3.5 w-3.5 animate-spin" />
              ) : (
                <CheckCheck className="h-3.5 w-3.5" />
              )}
              全部确认入库 ({pendingProposals.length})
            </button>
          </div>
        </div>
      )}
    </div>
  );
}

export function MemoryAutoSavedCapsule({
  logs,
  revertedMap = {},
}: {
  logs: MemoryAutoLogRecord[];
  revertedMap?: Record<string, boolean>;
}) {
  const qc = useQueryClient();
  const [expanded, setExpanded] = useState(false);
  const [localReverted, setLocalReverted] = useState<Record<string, boolean>>({});
  const [revertingId, setRevertingId] = useState<string | null>(null);

  const isReverted = (log: MemoryAutoLogRecord) =>
    localReverted[log.id] || revertedMap[log.id] || log.status === "reverted";

  const activeCount = logs.filter((l) => !isReverted(l)).length;

  const handleRevert = async (logId: string) => {
    setRevertingId(logId);
    try {
      await api.revertMemoryAutoLog(logId);
      setLocalReverted((prev) => ({ ...prev, [logId]: true }));
      void qc.invalidateQueries({ queryKey: ["memory-overview"] });
    } finally {
      setRevertingId(null);
    }
  };

  return (
    <div className="my-2">
      <div className="inline-flex flex-wrap items-center gap-2 rounded-lg border border-[#DCE5F2] bg-[#F8FAFC] px-2.5 py-1 text-[11px] text-[#475569]">
        <Sparkles className="h-3 w-3 text-[#0F766E]" />
        <span>
          {activeCount > 0
            ? `已自动记住 ${activeCount} 条生活记忆`
            : `自动记忆已全部撤回（${logs.length} 条）`}
        </span>
        <button
          type="button"
          onClick={() => setExpanded((v) => !v)}
          className="inline-flex items-center gap-0.5 font-medium text-[#1D4ED8] hover:underline"
        >
          {expanded ? <ChevronDown className="h-3 w-3" /> : <ChevronRight className="h-3 w-3" />}
          {expanded ? "收起" : "查看 / 撤回"}
        </button>
      </div>

      {expanded && (
        <div className="mt-1.5 space-y-1 rounded-lg border border-[#E2E7EE] bg-[#FFFFFF] p-2.5 text-xs">
          {logs.map((log) => {
            const reverted = isReverted(log);
            return (
              <div
                key={log.id}
                className="flex items-center justify-between gap-2 rounded px-2 py-1 hover:bg-[#F8FAFC]"
              >
                <div className="min-w-0 flex-1">
                  <span className="mr-1.5 rounded bg-[#F1F5F9] px-1.5 py-0.5 text-[10px] text-[#5C6676]">
                    {DOMAIN_LABELS[log.domain] ?? log.domain}
                  </span>
                  <span className={reverted ? "text-[#94A3B8] line-through" : "text-[#141923]"}>
                    {log.summary}
                  </span>
                </div>
                {reverted ? (
                  <span className="shrink-0 text-[10px] text-[#94A3B8]">已撤回</span>
                ) : (
                  <button
                    type="button"
                    disabled={revertingId === log.id}
                    onClick={() => void handleRevert(log.id)}
                    className="inline-flex shrink-0 items-center gap-1 rounded border border-[#FECDD3] bg-[#FFF1F2] px-2 py-0.5 text-[10px] font-medium text-[#BE123C] transition hover:bg-[#FFE4E6] disabled:opacity-50"
                  >
                    {revertingId === log.id ? (
                      <Loader2 className="h-2.5 w-2.5 animate-spin" />
                    ) : (
                      <RotateCcw className="h-2.5 w-2.5" />
                    )}
                    撤回
                  </button>
                )}
              </div>
            );
          })}
        </div>
      )}
    </div>
  );
}
