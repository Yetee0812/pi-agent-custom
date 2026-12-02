import type {
  AgentRecord,
  AgentVersion,
  CompactSessionResponse,
  EnvironmentBuildRecord,
  EnvironmentRecord,
  EnvironmentVersion,
  FileRecord,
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

  // Agents
  listAgents: () => request<PageResult<AgentRecord>>("GET", "/v1/agents?limit=100"),
  getAgent: (id: string) => request<AgentRecord>("GET", `/v1/agents/${id}`),
  createAgent: (payload: Record<string, unknown>) =>
    request<AgentRecord>("POST", "/v1/agents", payload),
  createAgentVersion: (id: string, payload: Record<string, unknown>) =>
    request<AgentVersion>("POST", `/v1/agents/${id}/versions`, payload),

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
  archiveSession: (id: string) => request<SessionRecord>("POST", `/v1/sessions/${id}/archive`),
  compactSession: (id: string, payload?: { instructions?: string; request_id?: string }) =>
    request<CompactSessionResponse>("POST", `/v1/sessions/${id}/compact`, payload ?? {}),
  getSessionContext: (id: string) =>
    request<SessionContextSnapshot>("GET", `/v1/sessions/${id}/context`),
  deleteSession: (id: string) => request<{ id: string; deleted: boolean }>("DELETE", `/v1/sessions/${id}`),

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
