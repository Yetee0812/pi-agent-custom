import type {
  AgentRecord,
  AgentVersion,
  CompactSessionResponse,
  EnvironmentBuildRecord,
  EnvironmentRecord,
  EnvironmentVersion,
  FileRecord,
  MemoryAutoLogRecord,
  MemoryDreamingRunRecord,
  MemoryEntityRecord,
  MemoryGraphOverviewResponse,
  MemoryMemberDossier,
  MemoryMetricKeySummary,
  MemoryMetricRecord,
  MemoryMetricSeriesResult,
  MemoryOverviewResponse,
  MemoryProposalRecord,
  MemoryRelationRecord,
  MemoryReminderRecord,
  ModelUsage,
  PageResult,
  PersistedEventRecord,
  SessionContextSnapshot,
  SessionRecord,
  ToolProvidersInfo,
  WorkspaceTreeEntry,
} from "./types";

const STORAGE_KEY_API = "harness_api_key";
const STORAGE_KEY_BASE = "harness_api_base";

export function getApiKey(): string {
  return localStorage.getItem(STORAGE_KEY_API) ?? "";
}

export function setApiKey(key: string): void {
  localStorage.setItem(STORAGE_KEY_API, key.trim());
}

export function getApiBase(): string {
  return localStorage.getItem(STORAGE_KEY_BASE) ?? "";
}

export function setApiBase(base: string): void {
  const clean = base.trim().replace(/\/+$/, "");
  if (clean) localStorage.setItem(STORAGE_KEY_BASE, clean);
  else localStorage.removeItem(STORAGE_KEY_BASE);
}

export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
  ) {
    super(message);
    this.name = "ApiError";
  }
}

async function request<T>(method: string, path: string, body?: unknown): Promise<T> {
  const base = getApiBase();
  const apiKey = getApiKey();
  const headers: Record<string, string> = {};
  if (apiKey) headers["Authorization"] = `Bearer ${apiKey}`;
  if (body !== undefined && !(body instanceof FormData)) {
    headers["Content-Type"] = "application/json";
  }

  const res = await fetch(`${base}${path}`, {
    method,
    headers,
    body: body === undefined ? undefined : body instanceof FormData ? body : JSON.stringify(body),
  });

  if (!res.ok) {
    let code = `HTTP_${res.status}`;
    let message = res.statusText || "Request failed";
    try {
      const errJson = (await res.json()) as { error?: { code?: string; message?: string } };
      if (errJson?.error?.code) code = errJson.error.code;
      if (errJson?.error?.message) message = errJson.error.message;
    } catch {
      // fallback to statusText
    }
    throw new ApiError(res.status, code, message);
  }

  const text = await res.text();
  return (text ? JSON.parse(text) : null) as T;
}

export const api = {
  health: () => request<{ status: string }>("GET", "/health"),

  // Tool providers
  getToolProviders: () => request<ToolProvidersInfo>("GET", "/v1/tools/providers"),

  // Environments
  listEnvironments: (includeArchived = false) =>
    request<PageResult<EnvironmentRecord>>(
      "GET",
      `/v1/environments?limit=100&include_archived=${includeArchived}`,
    ),
  getEnvironment: (id: string) => request<EnvironmentRecord>("GET", `/v1/environments/${id}`),
  createEnvironment: (payload: Record<string, unknown>) =>
    request<EnvironmentRecord>("POST", "/v1/environments", payload),
  createEnvironmentVersion: (id: string, payload: Record<string, unknown>) =>
    request<EnvironmentVersion>("POST", `/v1/environments/${id}/versions`, payload),
  buildEnvironment: (id: string, payload?: { version?: number; secrets?: Record<string, string> }) =>
    request<EnvironmentBuildRecord>("POST", `/v1/environments/${id}/build`, payload ?? {}),
  getBuildLogs: (envId: string, buildId: string) =>
    request<EnvironmentBuildRecord>("GET", `/v1/environments/${envId}/builds/${buildId}/logs`),
  archiveEnvironment: (id: string) =>
    request<{ id: string; archived: boolean }>("POST", `/v1/environments/${id}/archive`),
  unarchiveEnvironment: (id: string) =>
    request<{ id: string; archived: boolean }>("POST", `/v1/environments/${id}/unarchive`),
  deleteEnvironment: (id: string) =>
    request<{ id: string; deleted: boolean }>("DELETE", `/v1/environments/${id}`),

  // Agents
  listAgents: (includeArchived = false) =>
    request<PageResult<AgentRecord>>(
      "GET",
      `/v1/agents?limit=100&include_archived=${includeArchived}`,
    ),
  getAgent: (id: string) => request<AgentRecord>("GET", `/v1/agents/${id}`),
  createAgent: (payload: Record<string, unknown>) =>
    request<AgentRecord>("POST", "/v1/agents", payload),
  createAgentVersion: (id: string, payload: Record<string, unknown>) =>
    request<AgentVersion>("POST", `/v1/agents/${id}/versions`, payload),
  archiveAgent: (id: string) =>
    request<{ id: string; archived: boolean }>("POST", `/v1/agents/${id}/archive`),
  unarchiveAgent: (id: string) =>
    request<{ id: string; archived: boolean }>("POST", `/v1/agents/${id}/unarchive`),
  deleteAgent: (id: string) =>
    request<{ id: string; deleted: boolean }>("DELETE", `/v1/agents/${id}`),

  // Sessions
  listSessions: (status?: string) =>
    request<PageResult<SessionRecord>>(
      "GET",
      `/v1/sessions?limit=100${status ? `&status=${encodeURIComponent(status)}` : ""}`,
    ),
  getSession: (id: string) => request<SessionRecord>("GET", `/v1/sessions/${id}`),
  createSession: (payload: {
    agent_id: string;
    environment_id: string;
    overrides?: Record<string, unknown>;
    resources?: Array<{ file_id: string; target_name?: string }>;
    vault_ids?: string[];
  }) => request<SessionRecord>("POST", "/v1/sessions", payload),
  archiveSession: (id: string, flushMemory = true) =>
    request<SessionRecord>(
      "POST",
      `/v1/sessions/${id}/archive?flush_memory=${flushMemory ? "true" : "false"}`,
    ),
  compactSession: (id: string, payload?: { instructions?: string; request_id?: string }) =>
    request<CompactSessionResponse>("POST", `/v1/sessions/${id}/compact`, payload ?? {}),
  getSessionContext: (id: string) =>
    request<SessionContextSnapshot>("GET", `/v1/sessions/${id}/context`),
  deleteSession: (id: string, flushMemory = true) =>
    request<{ id: string; deleted: boolean; flush_memory?: boolean }>(
      "DELETE",
      `/v1/sessions/${id}?flush_memory=${flushMemory ? "true" : "false"}`,
    ),

  // Events
  listEvents: (sessionId: string, afterSeq = 0, limit = 500) =>
    request<{ items: PersistedEventRecord[]; has_more: boolean }>(
      "GET",
      `/v1/sessions/${sessionId}/events?after_seq=${afterSeq}&limit=${limit}`,
    ),
  sendEvent: (sessionId: string, payload: Record<string, unknown>) =>
    request<Record<string, unknown>>("POST", `/v1/sessions/${sessionId}/events`, payload),

  // Files
  uploadFile: async (file: File): Promise<FileRecord> => {
    const form = new FormData();
    form.append("file", file);
    return request<FileRecord>("POST", "/v1/files", form);
  },
  fetchFileBlob: async (fileId: string): Promise<{ blob: Blob; contentType: string }> => {
    const base = getApiBase();
    const apiKey = getApiKey();
    const res = await fetch(`${base}/v1/files/${encodeURIComponent(fileId)}?download=true`, {
      headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {},
    });
    if (!res.ok) throw new ApiError(res.status, "DOWNLOAD_FAILED", `Failed to load file ${fileId}`);
    return {
      blob: await res.blob(),
      contentType: res.headers.get("content-type") ?? "application/octet-stream",
    };
  },

  // Family Long-Term Memory
  getMemoryOverview: () => request<MemoryOverviewResponse>("GET", "/v1/memory/overview"),
  listMemoryEntities: (includeArchived = false) =>
    request<{ items: MemoryEntityRecord[] }>(
      "GET",
      `/v1/memory/entities?include_archived=${includeArchived}`,
    ),
  createMemoryEntity: (payload: Record<string, unknown>) =>
    request<MemoryEntityRecord>("POST", "/v1/memory/entities", payload),
  updateMemoryEntity: (id: string, payload: Record<string, unknown>) =>
    request<MemoryEntityRecord>("PATCH", `/v1/memory/entities/${id}`, payload),
  archiveMemoryEntity: (id: string) =>
    request<{ id: string; archived: boolean }>("DELETE", `/v1/memory/entities/${id}`),
  getMemoryDossier: (entityId: string) =>
    request<MemoryMemberDossier>("GET", `/v1/memory/entities/${entityId}/dossier`),
  listMemoryRelations: () =>
    request<{ items: MemoryRelationRecord[] }>("GET", "/v1/memory/relations?status=active"),
  createMemoryRelation: (payload: {
    from_entity_id: string;
    relation_type: string;
    to_entity_id: string;
    valid_from?: string | null;
  }) => request<MemoryRelationRecord>("POST", "/v1/memory/relations", payload),
  deleteMemoryRelation: (id: string) =>
    request<MemoryRelationRecord>("DELETE", `/v1/memory/relations/${id}`),
  listMemoryMetricKeys: (entityId?: string) =>
    request<{ keys: MemoryMetricKeySummary[] }>(
      "GET",
      `/v1/memory/metrics${entityId ? `?entity_id=${encodeURIComponent(entityId)}` : ""}`,
    ),
  queryMemoryMetricSeries: (entityId: string, metricKey: string) =>
    request<MemoryMetricSeriesResult>(
      "GET",
      `/v1/memory/metrics?entity_id=${encodeURIComponent(entityId)}&metric_key=${encodeURIComponent(metricKey)}`,
    ),
  recordMemoryMetric: (payload: Record<string, unknown>) =>
    request<MemoryMetricRecord>("POST", "/v1/memory/metrics", payload),
  listMemoryReminders: (status?: string) =>
    request<{ items: MemoryReminderRecord[] }>(
      "GET",
      `/v1/memory/reminders${status ? `?status=${encodeURIComponent(status)}` : ""}`,
    ),
  createMemoryReminder: (payload: Record<string, unknown>) =>
    request<MemoryReminderRecord>("POST", "/v1/memory/reminders", payload),
  updateMemoryReminder: (id: string, payload: Record<string, unknown>) =>
    request<{ reminder: MemoryReminderRecord; next_recurring?: MemoryReminderRecord }>(
      "PATCH",
      `/v1/memory/reminders/${id}`,
      payload,
    ),
  listMemoryProposals: (opts?: { status?: string; session_id?: string; limit?: number }) => {
    const qs = new URLSearchParams();
    if (opts?.status) qs.set("status", opts.status);
    if (opts?.session_id) qs.set("session_id", opts.session_id);
    if (opts?.limit) qs.set("limit", String(opts.limit));
    const suffix = qs.toString() ? `?${qs.toString()}` : "";
    return request<{ items: MemoryProposalRecord[] }>("GET", `/v1/memory/proposals${suffix}`);
  },
  resolveMemoryProposal: (
    id: string,
    payload: {
      decision: "approve" | "edit_approve" | "reject" | "clarify";
      edited_payload?: Record<string, unknown>;
      edited_title?: string;
      edited_summary?: string;
      target_entity_id?: string | null;
      resolution_note?: string;
    },
  ) => request<{ proposal: MemoryProposalRecord }>("POST", `/v1/memory/proposals/${id}/resolve`, payload),
  batchResolveMemoryProposals: (payload: {
    proposal_ids?: string[];
    batch_id?: string;
    decision: "approve" | "reject";
  }) =>
    request<{ count: number }>("POST", "/v1/memory/proposals/batch-resolve", payload),
  listMemoryAutoLogs: (sessionId?: string) =>
    request<{ items: MemoryAutoLogRecord[] }>(
      "GET",
      `/v1/memory/auto-logs${sessionId ? `?session_id=${encodeURIComponent(sessionId)}` : ""}`,
    ),
  revertMemoryAutoLog: (id: string) =>
    request<MemoryAutoLogRecord>("POST", `/v1/memory/auto-logs/${id}/revert`),
  scribeSession: (sessionId: string) =>
    request<{
      skipped: boolean;
      reason?: string;
      proposals: MemoryProposalRecord[];
      auto_saved: MemoryAutoLogRecord[];
    }>("POST", `/v1/sessions/${sessionId}/scribe`),
  distillSession: (sessionId: string) =>
    request<{
      skipped: boolean;
      reason?: string;
      proposals: MemoryProposalRecord[];
      auto_saved: MemoryAutoLogRecord[];
    }>("POST", `/v1/sessions/${sessionId}/scribe`),
  runMemoryDreaming: (opts?: { idle_min_age_ms?: number }) =>
    request<{
      accepted: boolean;
      reason?: string;
      active_run_id?: string;
      run?: MemoryDreamingRunRecord;
    }>("POST", "/v1/memory/dreaming/run", opts ?? {}),
  listMemoryDreamingRuns: (limit = 20) =>
    request<{ items: MemoryDreamingRunRecord[] }>(
      "GET",
      `/v1/memory/dreaming/runs?limit=${limit}`,
    ),
  getMemoryGraphOverview: (limit = 200) =>
    request<MemoryGraphOverviewResponse>("GET", `/v1/memory/graph/overview?limit=${limit}`),
  exportMemoryMarkdown: (entityId: string, format: "medical_brief" | "full" = "medical_brief") =>
    request<{ filename: string; markdown: string }>(
      "GET",
      `/v1/memory/export/${entityId}?format=${format}`,
    ),
  rebuildMemoryGraph: () =>
    request<{ total: number; ingested_count: number; failed_count: number }>(
      "POST",
      "/v1/memory/admin/rebuild",
    ),

  // Workspace
  getWorkspaceTree: (sessionId: string, relPath = "", includeHidden = false) =>
    request<{ path: string; entries: WorkspaceTreeEntry[] }>(
      "GET",
      `/v1/sessions/${sessionId}/workspace/tree?path=${encodeURIComponent(relPath)}&include_hidden=${includeHidden}`,
    ),
  fetchWorkspaceContent: async (sessionId: string, relPath: string): Promise<Blob> => {
    const base = getApiBase();
    const apiKey = getApiKey();
    const res = await fetch(
      `${base}/v1/sessions/${sessionId}/workspace/content?path=${encodeURIComponent(relPath)}`,
      { headers: apiKey ? { Authorization: `Bearer ${apiKey}` } : {} },
    );
    if (!res.ok) throw new ApiError(res.status, "DOWNLOAD_FAILED", `Failed to download ${relPath}`);
    return res.blob();
  },

  // Usage & Vaults
  getGlobalUsage: () =>
    request<{ models?: Record<string, ModelUsage>; tools?: Record<string, ModelUsage> }>(
      "GET",
      "/v1/usage",
    ),
  createVault: (name: string) =>
    request<{ id: string; name: string; created_at: number }>("POST", "/v1/vaults", { name }),
  addVaultCredential: (
    vaultId: string,
    payload: {
      scope: string;
      target: string;
      secret: string;
      header_name?: string;
      header_prefix?: string;
    },
  ) =>
    request<{
      id: string;
      vault_id: string;
      scope: string;
      target: string;
      header_name: string;
      header_prefix: string;
      created_at: number;
    }>("POST", `/v1/vaults/${vaultId}/credentials`, payload),
};
