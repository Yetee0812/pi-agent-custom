import { defineTool } from "@earendil-works/pi-durable";
import { num, obj, opt, str } from "@earendil-works/pi-schema";
import type { SearchProviderConfig, WebSearchConfig } from "../../config/schema.js";

export interface SearchResultItem {
  title: string;
  url: string;
  snippet: string;
  published_at?: string;
  score?: number;
}

export interface SearchOptions {
  maxResults: number;
  timeoutMs: number;
  allowedDomains?: string[];
  blockedDomains?: string[];
}

export interface SearchProvider {
  readonly name: string;
  readonly type: SearchProviderConfig["type"];
  search(query: string, opts: SearchOptions, signal?: AbortSignal): Promise<SearchResultItem[]>;
}

function resolveApiKey(cfg: { api_key?: string; api_key_env: string }): string {
  const key = cfg.api_key || process.env[cfg.api_key_env];
  if (!key) {
    throw new Error(`Missing API key environment variable: ${cfg.api_key_env}`);
  }
  return key;
}

function getByPath(objVal: unknown, dotPath: string): unknown {
  let cur: unknown = objVal;
  for (const part of dotPath.split(".")) {
    if (cur === null || cur === undefined || typeof cur !== "object") return undefined;
    cur = (cur as Record<string, unknown>)[part];
  }
  return cur;
}

function interpolateTemplate(template: unknown, vars: Record<string, unknown>): unknown {
  if (typeof template === "string") {
    const exactMatch = template.match(/^\{\{(\w+)\}\}$/);
    if (exactMatch && exactMatch[1] && exactMatch[1] in vars) {
      return vars[exactMatch[1]];
    }
    return template
      .replace(/\{\{(\w+)\}\}/g, (_, k: string) => String(vars[k] ?? ""))
      .replace(/\$\{(\w+)\}/g, (_, k: string) => process.env[k] ?? "");
  }
  if (Array.isArray(template)) {
    return template.map((v) => interpolateTemplate(v, vars));
  }
  if (template && typeof template === "object") {
    const out: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(template)) {
      out[k] = interpolateTemplate(v, vars);
    }
    return out;
  }
  return template;
}

export function createSearchProvider(name: string, cfg: SearchProviderConfig): SearchProvider {
  switch (cfg.type) {
    case "tavily":
      return {
        name,
        type: "tavily",
        async search(query, opts, signal) {
          const apiKey = resolveApiKey(cfg);
          const res = await fetch(cfg.base_url, {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              api_key: apiKey,
              query,
              max_results: opts.maxResults,
              search_depth: cfg.search_depth,
              ...(opts.allowedDomains?.length ? { include_domains: opts.allowedDomains } : {}),
              ...(opts.blockedDomains?.length ? { exclude_domains: opts.blockedDomains } : {}),
            }),
            signal: combineSignals(opts.timeoutMs, signal),
          });
          if (!res.ok) throw new Error(`Tavily search failed (${res.status}): ${await res.text()}`);
          const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
          return (data.results ?? []).map((r) => ({
            title: String(r.title ?? ""),
            url: String(r.url ?? ""),
            snippet: String(r.content ?? r.snippet ?? ""),
            published_at: r.published_date ? String(r.published_date) : undefined,
            score: typeof r.score === "number" ? r.score : undefined,
          }));
        },
      };

    case "brave":
      return {
        name,
        type: "brave",
        async search(query, opts, signal) {
          const apiKey = resolveApiKey(cfg);
          const url = new URL(cfg.base_url);
          url.searchParams.set("q", query);
          url.searchParams.set("count", String(opts.maxResults));
          const res = await fetch(url, {
            headers: {
              Accept: "application/json",
              "X-Subscription-Token": apiKey,
            },
            signal: combineSignals(opts.timeoutMs, signal),
          });
          if (!res.ok) throw new Error(`Brave search failed (${res.status}): ${await res.text()}`);
          const data = (await res.json()) as { web?: { results?: Array<Record<string, unknown>> } };
          return (data.web?.results ?? []).map((r) => ({
            title: String(r.title ?? ""),
            url: String(r.url ?? ""),
            snippet: String(r.description ?? ""),
            published_at: r.age ? String(r.age) : undefined,
          }));
        },
      };

    case "exa":
      return {
        name,
        type: "exa",
        async search(query, opts, signal) {
          const apiKey = resolveApiKey(cfg);
          const res = await fetch(cfg.base_url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "x-api-key": apiKey,
            },
            body: JSON.stringify({
              query,
              type: cfg.mode,
              numResults: opts.maxResults,
              contents: { text: { maxCharacters: 600 } },
              ...(opts.allowedDomains?.length ? { includeDomains: opts.allowedDomains } : {}),
              ...(opts.blockedDomains?.length ? { excludeDomains: opts.blockedDomains } : {}),
            }),
            signal: combineSignals(opts.timeoutMs, signal),
          });
          if (!res.ok) throw new Error(`Exa search failed (${res.status}): ${await res.text()}`);
          const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
          return (data.results ?? []).map((r) => ({
            title: String(r.title ?? ""),
            url: String(r.url ?? ""),
            snippet: String(r.text ?? r.snippet ?? ""),
            published_at: r.publishedDate ? String(r.publishedDate) : undefined,
            score: typeof r.score === "number" ? r.score : undefined,
          }));
        },
      };

    case "serper":
      return {
        name,
        type: "serper",
        async search(query, opts, signal) {
          const apiKey = resolveApiKey(cfg);
          const res = await fetch(cfg.base_url, {
            method: "POST",
            headers: {
              "Content-Type": "application/json",
              "X-API-KEY": apiKey,
            },
            body: JSON.stringify({ q: query, num: opts.maxResults }),
            signal: combineSignals(opts.timeoutMs, signal),
          });
          if (!res.ok) throw new Error(`Serper search failed (${res.status}): ${await res.text()}`);
          const data = (await res.json()) as { organic?: Array<Record<string, unknown>> };
          return (data.organic ?? []).map((r) => ({
            title: String(r.title ?? ""),
            url: String(r.link ?? ""),
            snippet: String(r.snippet ?? ""),
            published_at: r.date ? String(r.date) : undefined,
          }));
        },
      };

    case "searxng":
      return {
        name,
        type: "searxng",
        async search(query, opts, signal) {
          const url = new URL("/search", cfg.base_url);
          url.searchParams.set("q", query);
          url.searchParams.set("format", "json");
          if (cfg.engines?.length) {
            url.searchParams.set("engines", cfg.engines.join(","));
          }
          const res = await fetch(url, {
            headers: { Accept: "application/json" },
            signal: combineSignals(opts.timeoutMs, signal),
          });
          if (!res.ok) throw new Error(`SearXNG search failed (${res.status}): ${await res.text()}`);
          const data = (await res.json()) as { results?: Array<Record<string, unknown>> };
          return (data.results ?? []).slice(0, opts.maxResults).map((r) => ({
            title: String(r.title ?? ""),
            url: String(r.url ?? ""),
            snippet: String(r.content ?? ""),
            published_at: r.publishedDate ? String(r.publishedDate) : undefined,
            score: typeof r.score === "number" ? r.score : undefined,
          }));
        },
      };

    case "custom_http":
      return {
        name,
        type: "custom_http",
        async search(query, opts, signal) {
          const vars = { query, max_results: opts.maxResults };
          const headers = interpolateTemplate(cfg.headers, vars) as Record<string, string>;
          let endpoint = cfg.endpoint;
          let body: string | undefined;
          if (cfg.method === "GET") {
            const url = new URL(endpoint);
            const templated = interpolateTemplate(cfg.request_template, vars) as Record<string, unknown>;
            for (const [k, v] of Object.entries(templated)) {
              url.searchParams.set(k, String(v));
            }
            endpoint = url.toString();
          } else {
            headers["Content-Type"] ??= "application/json";
            body = JSON.stringify(interpolateTemplate(cfg.request_template, vars));
          }
          const res = await fetch(endpoint, {
            method: cfg.method,
            headers,
            body,
            signal: combineSignals(opts.timeoutMs, signal),
          });
          if (!res.ok) throw new Error(`Custom HTTP search "${name}" failed (${res.status})`);
          const data = (await res.json()) as unknown;
          const items = getByPath(data, cfg.response_mapping.items);
          if (!Array.isArray(items)) return [];
          return items.slice(0, opts.maxResults).map((item) => ({
            title: String(getByPath(item, cfg.response_mapping.title) ?? ""),
            url: String(getByPath(item, cfg.response_mapping.url) ?? ""),
            snippet: String(getByPath(item, cfg.response_mapping.snippet) ?? ""),
            published_at: cfg.response_mapping.published_at
              ? String(getByPath(item, cfg.response_mapping.published_at) ?? "") || undefined
              : undefined,
            score:
              cfg.response_mapping.score &&
              typeof getByPath(item, cfg.response_mapping.score) === "number"
                ? Number(getByPath(item, cfg.response_mapping.score))
                : undefined,
          }));
        },
      };
  }
}

function combineSignals(timeoutMs: number, external?: AbortSignal): AbortSignal {
  const timeoutSig = AbortSignal.timeout(timeoutMs);
  return external ? AbortSignal.any([timeoutSig, external]) : timeoutSig;
}

function matchesDomain(urlStr: string, domain: string): boolean {
  try {
    const host = new URL(urlStr).hostname.toLowerCase();
    const d = domain.toLowerCase().replace(/^\*\./, "");
    return host === d || host.endsWith("." + d);
  } catch {
    return false;
  }
}

export class WebSearchService {
  private readonly providers = new Map<string, SearchProvider>();
  private readonly cache = new Map<string, { expiresAt: number; items: SearchResultItem[]; provider: string }>();
  private readonly sessionCallCounts = new Map<string, number>();

  constructor(private readonly config: WebSearchConfig) {
    for (const [name, pCfg] of Object.entries(config.providers)) {
      this.providers.set(name, createSearchProvider(name, pCfg));
    }
  }

  registerProvider(provider: SearchProvider): void {
    this.providers.set(provider.name, provider);
  }

  isEnabled(): boolean {
    return this.config.enabled;
  }

  hasProvider(name?: string): boolean {
    if (!this.config.enabled) return false;
    const target = name ?? this.config.default_provider;
    if (!target) return this.providers.size > 0;
    return this.providers.has(target);
  }

  listConfiguredProviders(): Array<{ name: string; type: string; is_default: boolean }> {
    return [...this.providers.values()].map((p) => ({
      name: p.name,
      type: p.type,
      is_default: p.name === this.config.default_provider,
    }));
  }

  async search(params: {
    sessionId: string;
    query: string;
    provider?: string;
    maxResults?: number;
    allowedDomains?: string[];
    blockedDomains?: string[];
    signal?: AbortSignal;
  }): Promise<{ provider: string; cached: boolean; results: SearchResultItem[] }> {
    if (!this.config.enabled) {
      throw new Error("web_search is disabled on this server");
    }

    const usedCount = this.sessionCallCounts.get(params.sessionId) ?? 0;
    if (usedCount >= this.config.rate_limit_per_session) {
      throw new Error(
        `web_search rate limit exceeded for session (${this.config.rate_limit_per_session} calls)`,
      );
    }

    const maxResults = Math.min(params.maxResults ?? this.config.max_results, 50);
    const primary = params.provider ?? this.config.default_provider ?? [...this.providers.keys()][0];
    if (!primary || !this.providers.has(primary)) {
      throw new Error(`Search provider not configured: ${primary ?? "(none)"}`);
    }

    const cacheKey = JSON.stringify({
      q: params.query,
      p: primary,
      m: maxResults,
      a: params.allowedDomains ?? [],
      b: params.blockedDomains ?? [],
    });

    if (this.config.cache_ttl_sec > 0) {
      const hit = this.cache.get(cacheKey);
      if (hit && hit.expiresAt > Date.now()) {
        return { provider: hit.provider, cached: true, results: hit.items };
      }
    }

    this.sessionCallCounts.set(params.sessionId, usedCount + 1);

    const chain = [primary, ...this.config.fallback_providers.filter((f) => f !== primary)];
    let lastError: Error | null = null;

    for (const providerName of chain) {
      const provider = this.providers.get(providerName);
      if (!provider) continue;
      try {
        let items = await provider.search(
          params.query,
          {
            maxResults,
            timeoutMs: this.config.timeout_ms,
            allowedDomains: params.allowedDomains,
            blockedDomains: params.blockedDomains,
          },
          params.signal,
        );

        // Enforce domain allow/block filters uniformly across all providers
        if (params.allowedDomains && params.allowedDomains.length > 0) {
          items = items.filter((item) =>
            params.allowedDomains!.some((d) => matchesDomain(item.url, d)),
          );
        }
        if (params.blockedDomains && params.blockedDomains.length > 0) {
          items = items.filter(
            (item) => !params.blockedDomains!.some((d) => matchesDomain(item.url, d)),
          );
        }
        items = items.slice(0, maxResults);

        if (this.config.cache_ttl_sec > 0) {
          this.cache.set(cacheKey, {
            expiresAt: Date.now() + this.config.cache_ttl_sec * 1000,
            items,
            provider: providerName,
          });
        }
        return { provider: providerName, cached: false, results: items };
      } catch (err) {
        lastError = err instanceof Error ? err : new Error(String(err));
      }
    }

    throw lastError ?? new Error("All web_search providers failed");
  }
}

export function createWebSearchTool(
  service: WebSearchService,
  resolvePolicy: (conversationId: string) => Promise<{
    sessionId: string;
    provider?: string;
    maxResults?: number;
    allowedDomains?: string[];
    blockedDomains?: string[];
  }>,
) {
  return defineTool({
    name: "web_search",
    description:
      "Search the web using the server-configured search provider (runs on the Brain side; works even when the sandbox has no network).",
    parameters: obj({
      query: str({ description: "Search query string" }),
      max_results: opt(num({ description: "Maximum number of results to return" })),
    }),
    replay: "safe",
    async execute(args, api, context) {
      const policy = await resolvePolicy(String(api.conversationId));
      const result = await service.search({
        sessionId: policy.sessionId,
        query: args.query,
        provider: policy.provider,
        maxResults: args.max_results ?? policy.maxResults,
        allowedDomains: policy.allowedDomains,
        blockedDomains: policy.blockedDomains,
        signal: context.abortSignal,
      });

      const formatted =
        result.results.length === 0
          ? "No search results found."
          : result.results
              .map(
                (r, idx) =>
                  `${idx + 1}. **${r.title}**\n   URL: ${r.url}\n   ${r.snippet}${r.published_at ? `\n   Published: ${r.published_at}` : ""}`,
              )
              .join("\n\n");

      return {
        output: [{ type: "text", text: formatted }],
        details: {
          provider: result.provider,
          cached: result.cached,
          count: result.results.length,
        },
      };
    },
  });
}
