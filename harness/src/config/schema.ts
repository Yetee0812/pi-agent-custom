import { z } from "zod";

export const SearchProviderConfigSchema = z.discriminatedUnion("type", [
  z.object({
    type: z.literal("tavily"),
    api_key_env: z.string().default("TAVILY_API_KEY"),
    api_key: z.string().optional(),
    base_url: z.string().default("https://api.tavily.com/search"),
    search_depth: z.enum(["basic", "advanced"]).default("basic"),
  }),
  z.object({
    type: z.literal("brave"),
    api_key_env: z.string().default("BRAVE_API_KEY"),
    api_key: z.string().optional(),
    base_url: z.string().default("https://api.search.brave.com/res/v1/web/search"),
  }),
  z.object({
    type: z.literal("exa"),
    api_key_env: z.string().default("EXA_API_KEY"),
    api_key: z.string().optional(),
    base_url: z.string().default("https://api.exa.ai/search"),
    mode: z.enum(["auto", "neural", "keyword"]).default("auto"),
  }),
  z.object({
    type: z.literal("serper"),
    api_key_env: z.string().default("SERPER_API_KEY"),
    api_key: z.string().optional(),
    base_url: z.string().default("https://google.serper.dev/search"),
  }),
  z.object({
    type: z.literal("searxng"),
    base_url: z.string().url(),
    engines: z.array(z.string()).optional(),
  }),
  z.object({
    type: z.literal("custom_http"),
    endpoint: z.string().url(),
    method: z.enum(["GET", "POST"]).default("POST"),
    headers: z.record(z.string()).default({}),
    request_template: z.record(z.unknown()).default({}),
    response_mapping: z.object({
      items: z.string(),
      title: z.string(),
      url: z.string(),
      snippet: z.string(),
      published_at: z.string().optional(),
      score: z.string().optional(),
    }),
  }),
]);

export type SearchProviderConfig = z.infer<typeof SearchProviderConfigSchema>;

export const WebSearchConfigSchema = z.object({
  enabled: z.boolean().default(true),
  default_provider: z.string().optional(),
  fallback_providers: z.array(z.string()).default([]),
  timeout_ms: z.number().int().positive().default(10_000),
  max_results: z.number().int().positive().max(50).default(5),
  cache_ttl_sec: z.number().int().nonnegative().default(300),
  rate_limit_per_session: z.number().int().positive().default(30),
  providers: z.record(SearchProviderConfigSchema).default({}),
});

export const WebFetchConfigSchema = z.object({
  enabled: z.boolean().default(true),
  timeout_ms: z.number().int().positive().default(15_000),
  max_bytes: z.number().int().positive().default(2_097_152),
  extract_mode: z.enum(["markdown", "text", "raw"]).default("markdown"),
  allow_private_hosts: z.array(z.string()).default([]),
});

export const CompactionModelRuleSchema = z.object({
  soft_limit_tokens: z.number().int().positive().optional(),
  window_ratio_cap: z.number().min(0.1).max(0.98).optional(),
  keep_recent_tokens: z.number().int().nonnegative().optional(),
});

export const CompactionConfigSchema = z.object({
  enabled: z.boolean().default(true),
  default_soft_limit_tokens: z.number().int().positive().default(800_000),
  window_ratio_cap: z.number().min(0.1).max(0.98).default(0.8),
  keep_recent_tokens: z.number().int().nonnegative().default(24_000),
  per_model: z.record(CompactionModelRuleSchema).default({
    "deepseek/deepseek-flash": { soft_limit_tokens: 800_000 },
  }),
  summary_model_tier: z.enum(["lite", "pro", "max"]).default("lite"),
  summary_model_ref: z.string().optional(),
  summary_thinking_level: z.enum(["off", "minimal", "low"]).default("off"),
  summary_timeout_ms: z.number().int().positive().default(60_000),
  summary_max_attempts: z.number().int().positive().max(5).default(2),
});

export const ModelConfigSchema = z.object({
  default_provider: z.string().default("deepseek"),
  default_model_id: z.string().default("deepseek-flash"),
  deepseek_base_url: z.string().optional(),
  deepseek_model_id: z.string().optional(),
  fallback_models: z.array(z.string()).default([]),
  tier_reasoning_effort: z
    .object({
      lite: z.enum(["off", "minimal", "low", "medium", "high", "max"]).default("low"),
      pro: z.enum(["off", "minimal", "low", "medium", "high", "max"]).default("medium"),
      max: z.enum(["off", "minimal", "low", "medium", "high", "max"]).default("high"),
    })
    .default({}),
});

export const SandboxConfigSchema = z.object({
  idle_pause_sec: z.number().int().positive().default(60),
  idle_destroy_sec: z.number().int().positive().default(900),
  max_running_sandboxes: z.number().int().positive().default(10),
  startup_timeout_ms: z.number().int().positive().default(30_000),
  workspace_retention_days: z.number().int().positive().default(30),
  default_base_image: z.string().default("alpine:3.20"),
  default_cpus: z.number().positive().default(2),
  default_memory_mb: z.number().int().positive().default(2048),
  default_pids_limit: z.number().int().positive().default(256),
  default_disk_quota_mb: z.number().int().positive().default(4096),
  instance_id: z.string().default("local-default"),
  tool_server_dir: z.string().default("./bin"),
  host_data_dir: z.string().optional(),
  host_tool_server_dir: z.string().optional(),
});

export const OffloadingConfigSchema = z.object({
  max_bytes: z.number().int().positive().default(8 * 1024),
  max_lines: z.number().int().positive().default(200),
  head_lines: z.number().int().positive().default(40),
  tail_lines: z.number().int().positive().default(40),
});

const MemoryConfigInnerSchema = z.object({
  enabled: z.boolean().default(false),
  service_url: z.string().url().default("http://127.0.0.1:8100"),
  service_token: z.string().optional(),
  request_timeout_ms: z.number().int().positive().default(90_000),
  scribe_on_compact: z.boolean().default(true),
  scribe_on_archive: z.boolean().default(true),
  scribe_model_tier: z.enum(["lite", "pro", "max"]).default("lite"),
  scribe_model_ref: z.string().optional(),
  scribe_max_turns: z.number().int().positive().max(15).default(8),
  scribe_timeout_ms: z.number().int().positive().default(120_000),
  rejected_cooldown_days: z.number().int().nonnegative().default(90),
  auto_commit_l0: z.boolean().default(true),
  l0_confidence_threshold: z.number().min(0.5).max(1).default(0.85),
  outbox_poll_interval_ms: z.number().int().positive().default(5_000),
  max_context_tokens: z.number().int().positive().default(800),
  dreaming_enabled: z.boolean().default(true),
  dreaming_hour_local: z.number().int().min(0).max(23).default(3),
  dreaming_model_tier: z.enum(["lite", "pro", "max"]).default("pro"),
  dreaming_model_ref: z.string().optional(),
});

export const MemoryConfigSchema = z.preprocess((raw) => {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) return raw;
  const obj = { ...(raw as Record<string, unknown>) };
  // Backwards-compatible mapping from v1 distillation keys
  if (obj.scribe_on_compact === undefined && obj.auto_distill_before_compact !== undefined) {
    obj.scribe_on_compact = obj.auto_distill_before_compact;
  }
  if (obj.scribe_model_tier === undefined && obj.distill_model_tier !== undefined) {
    obj.scribe_model_tier = obj.distill_model_tier;
  }
  if (obj.scribe_model_ref === undefined && obj.distill_model_ref !== undefined) {
    obj.scribe_model_ref = obj.distill_model_ref;
  }
  return obj;
}, MemoryConfigInnerSchema);

export const HarnessConfigSchema = z.object({
  server: z
    .object({
      host: z.string().default("127.0.0.1"),
      port: z.number().int().positive().default(8787),
      api_key: z.string().min(16).optional(),
    })
    .default({}),
  data_dir: z.string().default("./data"),
  vault_master_key: z.string().optional(),
  restart_limit: z.number().int().positive().default(5),
  context_retention_ms: z.number().int().nonnegative().default(600_000),
  models: ModelConfigSchema.default({}),
  compaction: CompactionConfigSchema.default({}),
  sandbox: SandboxConfigSchema.default({}),
  offloading: OffloadingConfigSchema.default({}),
  memory: MemoryConfigSchema.default({}),
  tools: z
    .object({
      web_search: WebSearchConfigSchema.default({}),
      web_fetch: WebFetchConfigSchema.default({}),
    })
    .default({}),
});

export type HarnessConfig = z.infer<typeof HarnessConfigSchema>;
export type CompactionConfig = z.infer<typeof CompactionConfigSchema>;
export type WebSearchConfig = z.infer<typeof WebSearchConfigSchema>;
export type WebFetchConfig = z.infer<typeof WebFetchConfigSchema>;
export type SandboxConfig = z.infer<typeof SandboxConfigSchema>;
export type OffloadingConfig = z.infer<typeof OffloadingConfigSchema>;
export type MemoryConfig = z.infer<typeof MemoryConfigSchema>;
