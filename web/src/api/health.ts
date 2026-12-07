import { getApiBase, getApiKey, request } from "./client";

export type HealthScope = {
  operatorId: string;
  familyId: string;
  memberId: string;
  operatorName: string;
  familyName: string;
  memberName: string;
};

export type PinItem = {
  id: string;
  kind: string;
  text: string;
  source_type?: string;
  file_id?: string | null;
  unconfirmed?: boolean;
};

export type MatterPin = {
  known: PinItem[];
  to_verify: PinItem[];
  next: PinItem[];
};

export type ArchiveItem = {
  id: string;
  source_type: string;
  status: string;
  kind: string;
  body: string;
  file_id: string | null;
  question_id: string | null;
  created_at: number;
  unconfirmed: boolean;
  labs?: Array<{ id: string; text: string; certainty: string; file_id?: string | null }>;
};

export type MemberProfileDetail = {
  id: string;
  name: string;
  profile: string;
  allergies: string;
  chronic: string;
  taboo: string;
  medications: string;
};

/** 聊天消息附件：图片走模型视觉，其余文件挂到会话 workspace 的 inputs/ 供 agent 读取。 */
export type ChatAttachment = {
  type: "image" | "file";
  file_id: string;
  filename?: string;
  mime_type?: string;
};

export type TimelineEvent = {
  record_id: string;
  type: string;
  status: string;
  body: string;
  occurred_at: number;
  file_id: string | null;
  file_name: string | null;
  supersedes_id: string | null;
  invalid_at: number | null;
};

export type MatterItem = {
  id: string;
  member_id: string;
  title: string;
  goal: string;
  waiting: string;
  next_step: string;
  revisit_at: number | null;
  open_questions?: Array<{ id: string; text: string; status: string }>;
};

export type MergeSuggestion = {
  id: string;
  member_a_id: string;
  member_b_id: string;
  member_a_name: string;
  member_b_name: string;
  score: number | null;
  reason: string;
  status: string;
  created_at: number;
};

const q = (params: Record<string, string | undefined>) => {
  const search = new URLSearchParams();
  for (const [key, value] of Object.entries(params)) {
    if (value) search.set(key, value);
  }
  return search.toString();
};

export const healthApi = {
  setup(input: { operatorName: string; familyName: string; memberName: string; profile: string }) {
    return setupFamily(input);
  },
  members: (scope: Pick<HealthScope, "operatorId" | "familyId">) =>
    request<{ items: Array<{ id: string; name: string; relation: string }> }>(
      "GET",
      `/v1/memory/members?${q({ operator_id: scope.operatorId, family_id: scope.familyId })}`,
    ),
  createMember: (
    scope: Pick<HealthScope, "operatorId" | "familyId">,
    name: string,
    confirmNew = false,
  ) =>
    request<{
      created: boolean;
      member?: { id: string; name: string; relation: string };
      entity_check?: { status: string; candidates: Array<{ member_id: string; name: string; relation: string }> };
    }>("POST", "/v1/memory/members", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      name,
      confirm_new: confirmNew || undefined,
    }),
  mergeMember: (
    scope: Pick<HealthScope, "operatorId" | "familyId">,
    fromMemberId: string,
    toMemberId: string,
  ) =>
    request<{ id: string; name: string; merged_into?: string | null }>("POST", "/v1/memory/members/merge", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      from_member_id: fromMemberId,
      to_member_id: toMemberId,
    }),
  home: (scope: HealthScope) =>
    request<{ members: Array<{ id: string; name: string; relation: string; profile: string; recent: ArchiveItem[] }>; matters: MatterItem[] }>(
      "GET",
      `/v1/memory/home?${q({ operator_id: scope.operatorId, family_id: scope.familyId })}`,
    ),
  archive: (scope: HealthScope, source?: string) =>
    request<{ items: ArchiveItem[] }>(
      "GET",
      `/v1/memory/archive?${q({
        operator_id: scope.operatorId,
        family_id: scope.familyId,
        member_id: scope.memberId,
        source_type: source,
      })}`,
    ),
  memberProfile: (scope: HealthScope) =>
    request<MemberProfileDetail>(
      "GET",
      `/v1/memory/members/${encodeURIComponent(scope.memberId)}/profile?${q({
        operator_id: scope.operatorId,
        family_id: scope.familyId,
      })}`,
    ),
  updateSlots: (
    scope: HealthScope,
    patch: { allergies: string; chronic: string; taboo: string; medications: string },
  ) =>
    request<MemberProfileDetail>(
      "PATCH",
      `/v1/memory/members/${encodeURIComponent(scope.memberId)}/slots`,
      {
        operator_id: scope.operatorId,
        family_id: scope.familyId,
        ...patch,
      },
    ),
  timeline: (scope: HealthScope) =>
    request<{ events: TimelineEvent[]; files: Array<{ id: string; filename: string; mime: string; created_at: number }> }>(
      "GET",
      `/v1/memory/members/${encodeURIComponent(scope.memberId)}/timeline?${q({
        operator_id: scope.operatorId,
        family_id: scope.familyId,
      })}`,
    ),
  revoke: (scope: HealthScope, recordId: string) =>
    request("POST", `/v1/memory/records/${encodeURIComponent(recordId)}/revoke`, {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
    }),
  mergeSuggestions: (scope: HealthScope) =>
    request<{ items: MergeSuggestion[] }>(
      "GET",
      `/v1/memory/merge-suggestions?${q({
        operator_id: scope.operatorId,
        family_id: scope.familyId,
        member_id: scope.memberId,
      })}`,
    ),
  dismissMergeSuggestion: (scope: HealthScope, suggestionId: string) =>
    request("POST", `/v1/memory/merge-suggestions/${encodeURIComponent(suggestionId)}/dismiss`, {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
    }),
  matters: (scope: HealthScope) =>
    request<{ items: MatterItem[] }>(
      "GET",
      `/v1/memory/matters?${q({
        operator_id: scope.operatorId,
        family_id: scope.familyId,
        member_id: scope.memberId,
      })}`,
    ),
  createMatter: (scope: HealthScope, title: string) =>
    request<{ id: string }>("POST", "/v1/memory/matters", {
      family_id: scope.familyId,
      member_id: scope.memberId,
      title,
    }),
  updateMatter: (scope: HealthScope, matterId: string, patch: Record<string, unknown>) =>
    request<MatterItem>("PATCH", `/v1/memory/matters/${matterId}`, {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      ...patch,
    }),
  addQuestion: (scope: HealthScope, matterId: string, text: string) =>
    request<{ id: string; text: string; status: string }>("POST", `/v1/memory/matters/${matterId}/questions`, {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      text,
    }),
  pin: (scope: HealthScope, matterId: string) =>
    request<MatterPin>(
      "GET",
      `/v1/memory/matters/${matterId}/pin?${q({
        operator_id: scope.operatorId,
        family_id: scope.familyId,
        member_id: scope.memberId,
      })}`,
    ),
  snapshot: (scope: HealthScope, matterId: string) =>
    request<{ id: string; question: string; pin: MatterPin; file_ids: string[] }>(
      "POST",
      `/v1/memory/matters/${matterId}/snapshot`,
      {
        operator_id: scope.operatorId,
        family_id: scope.familyId,
        member_id: scope.memberId,
      },
    ),
  upload: async (scope: HealthScope, file: File) => {
    const content_base64 = await fileToBase64(file);
    return request<{ id: string; filename: string }>("POST", "/v1/memory/files", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      filename: file.name,
      mime: file.type || "application/octet-stream",
      content_base64,
    });
  },
  extractReport: (
    scope: HealthScope,
    body: { file_id?: string; text?: string },
  ) =>
    request<{
      observed_date: string | null;
      summary: string;
      items: Array<{
        item_name: string;
        value_text?: string;
        unit?: string;
        ref_range?: string;
        certainty: "determined" | "uncertain";
      }>;
    }>("POST", "/v1/memory/reports/extract", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      file_id: body.file_id,
      text: body.text,
    }),
  saveReport: (
    scope: HealthScope,
    body: {
      matter_ids: string[];
      file_id?: string;
      observed_at?: number;
      items: Array<{
        item_name: string;
        value_text?: string;
        unit?: string;
        ref_range?: string;
        certainty: "determined" | "uncertain";
      }>;
    },
  ) =>
    request("POST", "/v1/memory/reports", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      ...body,
    }),
  saveNote: (scope: HealthScope, body: { matter_ids?: string[]; source_type: string; body: string }) =>
    request<{ discarded: boolean }>("POST", "/v1/memory/notes", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      ...body,
    }),
  doctor: (
    scope: HealthScope,
    body: { matter_id: string; question_id: string; body: string; verify_status: "partial" | "verified" },
  ) =>
    request("POST", "/v1/memory/doctor-replies", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      ...body,
    }),
  confirm: (scope: HealthScope, recordId: string) =>
    request("POST", `/v1/memory/records/${recordId}/confirm`, {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
    }),
  compare: (scope: HealthScope, matterId: string, itemName?: string) =>
    request<{
      items: Array<{
        item_name: string;
        gaps: string[];
        rows: Array<{ date: string | null; value_text: string; unit: string; ref_range: string; file_id: string | null }>;
      }>;
    }>("POST", "/v1/memory/compare", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      matter_id: matterId,
      item_name: itemName,
    }),
  turn: (scope: HealthScope, matterId: string, message: string) =>
    request<{
      reply: string;
      discarded_question: boolean;
      pin: MatterPin;
      compare: {
        items: Array<{ item_name: string; gaps: string[]; rows: Array<{ date: string | null; value_text: string; unit: string }> }>;
      };
    }>("POST", "/v1/memory/agent/turn", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      matter_id: matterId,
      message,
    }),
  openAgentSession: (scope: HealthScope, matterId: string | null, forceNew?: boolean) =>
    request<{ session_id: string; agent_id: string; reused: boolean }>("POST", "/v1/memory/agent/sessions", {
      operator_id: scope.operatorId,
      family_id: scope.familyId,
      member_id: scope.memberId,
      matter_id: matterId ?? null,
      force_new: forceNew ?? false,
    }),
  listAgentSessions: (scope: HealthScope) =>
    request<{
      items: Array<{
        session_id: string;
        matter_id: string | null;
        matter_title: string | null;
        status: string;
        created_at: number;
      }>;
    }>(
      "GET",
      `/v1/memory/agent/sessions?${q({ operator_id: scope.operatorId, family_id: scope.familyId, member_id: scope.memberId })}`,
    ),
  // 聊天附件上传走 runtime 的 /v1/files（和会话附件解析同一个文件仓库）；报告原件仍走 /v1/memory/files。
  uploadChatFile: async (file: File) => {
    const content_base64 = await fileToBase64(file);
    return request<{ id: string; filename: string }>("POST", "/v1/files", {
      filename: file.name,
      mime_type: file.type || "application/octet-stream",
      content_base64,
    });
  },
  sendAgentMessage: (sessionId: string, content: string, attachments?: ChatAttachment[]) =>
    request<{ submission_id: string }>(
      "POST",
      "/v1/sessions/" + encodeURIComponent(sessionId) + "/events",
      {
        type: "user.message",
        content,
        ...(attachments && attachments.length > 0 ? { attachments } : {}),
        request_id: "pa-" + Date.now() + "-" + Math.random().toString(36).slice(2, 10),
      },
    ),
  resolveAgentCard: (sessionId: string, toolUseId: string, content: string) =>
    request(
      "POST",
      "/v1/sessions/" + encodeURIComponent(sessionId) + "/events",
      {
        type: "user.custom_tool_result",
        tool_use_id: toolUseId,
        content,
      },
    ),
  sessionStatus: (sessionId: string) =>
    request<{ status: string; agent_id: string }>("GET", "/v1/sessions/" + encodeURIComponent(sessionId)),

  async openFile(scope: HealthScope, fileId: string) {
    const base = getApiBase();
    const apiKey = getApiKey();
    const res = await fetch(
      `${base}/v1/memory/files/${fileId}?${q({ operator_id: scope.operatorId, family_id: scope.familyId })}`,
      { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} },
    );
    if (!res.ok) throw new Error("打不开原件");
    const blob = await res.blob();
    const url = URL.createObjectURL(blob);
    window.open(url, "_blank");
  },
};

async function setupFamily(input: { operatorName: string; familyName: string; memberName: string; profile: string }) {
  const operator = await request<{ id: string }>("POST", "/v1/memory/operators", { display_name: input.operatorName });
  const family = await request<{ id: string }>("POST", "/v1/memory/families", { name: input.familyName });
  await request("POST", `/v1/memory/families/${family.id}/access`, { operator_id: operator.id });
  // 成员创建走实体检查路由：要带 operator_id；同名成员已存在时返回候选，直接复用（幂等重试）。
  const memberRes = await request<{
    created: boolean;
    member?: { id: string };
    entity_check?: { status: string; candidates: Array<{ member_id: string; name: string }> };
  }>("POST", "/v1/memory/members", {
    operator_id: operator.id,
    family_id: family.id,
    name: input.memberName,
  });
  let memberId: string;
  if (memberRes.created && memberRes.member) {
    memberId = memberRes.member.id;
  } else if (memberRes.entity_check && memberRes.entity_check.candidates.length > 0) {
    memberId = memberRes.entity_check.candidates[0]!.member_id;
  } else {
    throw new Error("成员创建返回了无法处理的结果，请刷新重试");
  }
  if (input.profile.trim()) {
    await request("PATCH", `/v1/memory/members/${memberId}`, {
      operator_id: operator.id,
      family_id: family.id,
      profile: input.profile.trim(),
    });
  }
  return {
    operatorId: operator.id,
    familyId: family.id,
    memberId,
    operatorName: input.operatorName,
    familyName: input.familyName,
    memberName: input.memberName,
  } satisfies HealthScope;
}

function fileToBase64(file: File): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const result = String(reader.result ?? "");
      resolve(result.slice(result.indexOf(",") + 1));
    };
    reader.onerror = () => reject(reader.error);
    reader.readAsDataURL(file);
  });
}
