import type { MemoryConfig } from "../config/schema.js";
import type { EntityRosterEntry } from "../store/memory-repository.js";

export interface MemoryServiceHealth {
  reachable: boolean;
  graph_ready: boolean;
  status: string;
  backend?: string;
  database?: string;
  group_id?: string;
  embedding_model?: string;
  embedding_dim?: number;
  detail?: string;
}

export interface GraphitiEdgeResult {
  uuid: string;
  name: string;
  fact: string;
  source_node_uuid: string;
  target_node_uuid: string;
  valid_at: string | null;
  invalid_at: string | null;
  created_at: string | null;
  expired_at: string | null;
  episodes: string[];
  attributes: Record<string, unknown>;
}

export interface AddEpisodeInput {
  name: string;
  body: string | Record<string, unknown>;
  type?: "message" | "text" | "json";
  source_description?: string;
  reference_time?: string;
  entity_roster?: EntityRosterEntry[];
  custom_instructions?: string;
  uuid?: string;
}

export interface AddEpisodeResult {
  episode_uuid: string;
  nodes_count: number;
  edges_count: number;
  edges: GraphitiEdgeResult[];
}

export interface GraphSearchResult {
  query: string;
  group_id: string;
  count: number;
  results: GraphitiEdgeResult[];
}

export interface GraphOverviewResult {
  group_id: string;
  nodes: Array<{
    uuid: string;
    name: string;
    labels: string[];
    summary: string;
    created_at: string | null;
  }>;
  edges: Array<{
    uuid: string;
    name: string;
    fact: string;
    source_node_uuid: string;
    source_name: string;
    target_node_uuid: string;
    target_name: string;
    valid_at: string | null;
    invalid_at: string | null;
    created_at: string | null;
  }>;
}

export interface GraphRebuildResult {
  group_id: string;
  total: number;
  ingested_count: number;
  failed_count: number;
  ingested: Array<{ name: string; episode_uuid: string }>;
  failed: Array<{ name: string; error: string }>;
}

export class MemoryServiceClient {
  private readonly baseUrl: string;
  private readonly token: string;
  private readonly timeoutMs: number;
  private readonly enabled: boolean;

  constructor(
    config: MemoryConfig,
    private readonly fetchImpl: typeof fetch = fetch,
  ) {
    this.enabled = config.enabled;
    this.baseUrl = config.service_url.replace(/\/+$/, "");
    this.token = config.service_token ?? "";
    this.timeoutMs = config.request_timeout_ms;
  }

  isEnabled(): boolean {
    return this.enabled;
  }

  private headers(): Record<string, string> {
    const h: Record<string, string> = { "Content-Type": "application/json" };
    if (this.token) {
      h["Authorization"] = `Bearer ${this.token}`;
    }
    return h;
  }

  private async request<T>(method: string, route: string, body?: unknown): Promise<T> {
    const res = await this.fetchImpl(`${this.baseUrl}${route}`, {
      method,
      headers: this.headers(),
      ...(body !== undefined ? { body: JSON.stringify(body) } : {}),
      signal: AbortSignal.timeout(this.timeoutMs),
    });
    if (!res.ok) {
      const text = await res.text().catch(() => res.statusText);
      throw new Error(`memory-service ${method} ${route} failed (${res.status}): ${text}`);
    }
    return (await res.json()) as T;
  }

  async health(): Promise<MemoryServiceHealth> {
    if (!this.enabled) {
      return {
        reachable: false,
        graph_ready: false,
        status: "disabled",
        detail: "memory.enabled is false",
      };
    }
    try {
      const data = await this.request<{
        status: string;
        graph_ready: boolean;
        backend?: string;
        database?: string;
        group_id?: string;
        embedding_model?: string;
        embedding_dim?: number;
        detail?: string;
      }>("GET", "/health");
      return {
        reachable: true,
        graph_ready: Boolean(data.graph_ready),
        status: data.status ?? "ok",
        backend: data.backend,
        database: data.database,
        group_id: data.group_id,
        embedding_model: data.embedding_model,
        embedding_dim: data.embedding_dim,
        detail: data.detail,
      };
    } catch (err) {
      return {
        reachable: false,
        graph_ready: false,
        status: "unreachable",
        detail: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async addEpisode(input: AddEpisodeInput): Promise<AddEpisodeResult> {
    return this.request<AddEpisodeResult>("POST", "/v1/episodes", {
      name: input.name,
      body: input.body,
      type: input.type ?? "text",
      source_description: input.source_description ?? "family_memory",
      reference_time: input.reference_time ?? new Date().toISOString(),
      entity_roster: input.entity_roster ?? [],
      ...(input.custom_instructions ? { custom_instructions: input.custom_instructions } : {}),
      ...(input.uuid ? { uuid: input.uuid } : {}),
    });
  }

  async deleteEpisode(episodeUuid: string): Promise<{ episode_uuid: string; deleted: boolean }> {
    return this.request<{ episode_uuid: string; deleted: boolean }>(
      "DELETE",
      `/v1/episodes/${encodeURIComponent(episodeUuid)}`,
    );
  }

  async search(input: {
    query: string;
    center_node_uuid?: string;
    valid_only?: boolean;
    num_results?: number;
  }): Promise<GraphSearchResult> {
    return this.request<GraphSearchResult>("POST", "/v1/search", {
      query: input.query,
      ...(input.center_node_uuid ? { center_node_uuid: input.center_node_uuid } : {}),
      valid_only: input.valid_only ?? true,
      num_results: input.num_results ?? 10,
    });
  }

  async graphOverview(limit = 200): Promise<GraphOverviewResult> {
    return this.request<GraphOverviewResult>("GET", `/v1/graph/overview?limit=${limit}`);
  }

  async rebuild(input: {
    episodes: Array<{
      name: string;
      body: string | Record<string, unknown>;
      type?: "message" | "text" | "json";
      source_description?: string;
      reference_time?: string;
      uuid?: string;
    }>;
    entity_roster?: EntityRosterEntry[];
  }): Promise<GraphRebuildResult> {
    return this.request<GraphRebuildResult>("POST", "/v1/admin/rebuild", {
      episodes: input.episodes,
      entity_roster: input.entity_roster ?? [],
    });
  }
}
