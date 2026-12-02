import {
  createModels,
  createProvider,
  envApiKeyAuth,
  type Api,
  type Model,
  type Models,
  type ModelThinkingLevel,
  type MutableModels,
  type Provider,
} from "@earendil-works/pi-ai";
import { openAICompletionsApi } from "@earendil-works/pi-ai/api/openai-completions.lazy";
import { deepseekProvider } from "@earendil-works/pi-ai/providers/deepseek";
import { DEEPSEEK_MODELS } from "@earendil-works/pi-ai/providers/deepseek.models";
import { openaiProvider } from "@earendil-works/pi-ai/providers/openai";
import { anthropicProvider } from "@earendil-works/pi-ai/providers/anthropic";
import { googleProvider } from "@earendil-works/pi-ai/providers/google";
import type { CompactionPolicy, CompactionSettings, ModelRef } from "@earendil-works/pi-durable";
import type { CompactionConfig, HarnessConfig } from "../config/schema.js";
import type { AgentCompactionOverride, ModelTier } from "../store/types.js";

export const DEFAULT_COMPACTION_RESERVE_TOKENS = 16_384;

export interface ResolvedModelRoute {
  modelRef: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  model?: Model<Api>;
}

export interface ResolvedCompactionThresholds {
  enabled: boolean;
  contextWindow: number | null;
  reserveTokens: number;
  keepRecentTokens: number;
  backgroundTokens: number;
  blockingThresholdTokens: number | null;
  backgroundThresholdTokens: number | null;
}

export class ModelTierRouter {
  readonly models: Models;
  private readonly mutableModels?: MutableModels;

  constructor(private readonly config: HarnessConfig, customModels?: Models) {
    if (customModels) {
      this.models = customModels;
    } else {
      const m = createModels();
      this.models = m;
      this.mutableModels = m;
      this.registerDefaultProviders();
    }
  }

  private registerDefaultProviders(): void {
    if (!this.mutableModels) return;
    const dsBaseUrl = this.config.models.deepseek_base_url;
    const dsCustomModelId = this.config.models.deepseek_model_id;

    if (dsBaseUrl || dsCustomModelId) {
      const baseModels: Model<"openai-completions">[] = Object.values(DEEPSEEK_MODELS).map((m) => ({
        ...m,
        ...(dsBaseUrl ? { baseUrl: dsBaseUrl } : {}),
        thinkingLevelMap: {
          ...m.thinkingLevelMap,
          medium: "medium" as const,
        },
      }));
      if (dsCustomModelId && !baseModels.some((m) => m.id === dsCustomModelId)) {
        const flashTemplate = baseModels.find((m) => m.id === "deepseek-flash") ?? baseModels[0]!;
        baseModels.push({
          ...flashTemplate,
          id: dsCustomModelId,
          name: `DeepSeek V4.1 Flash (${dsCustomModelId})`,
        });
      }
      this.mutableModels.setProvider(
        createProvider({
          id: "deepseek",
          name: "DeepSeek",
          baseUrl: dsBaseUrl ?? "https://api.deepseek.com",
          auth: { apiKey: envApiKeyAuth("DeepSeek API key", ["DEEPSEEK_API_KEY"]) },
          models: baseModels,
          api: openAICompletionsApi(),
        }),
      );
    } else {
      // Official DeepSeek provider with built-in DeepSeek-V4.1-Flash (`deepseek-flash`)
      this.mutableModels.setProvider(deepseekProvider());
    }

    // Secondary providers via pi-ai for seamless multi-provider switching within a session
    this.mutableModels.setProvider(openaiProvider());
    this.mutableModels.setProvider(anthropicProvider());
    this.mutableModels.setProvider(googleProvider());
  }

  registerProvider(provider: Provider): void {
    this.mutableModels?.setProvider(provider);
  }

  /**
   * Resolves a tier (`lite` | `pro` | `max`) or explicit `provider/model_id` string
   * to a pi-durable `ModelRef` + `thinkingLevel`.
   */
  resolve(input: { model_tier?: ModelTier | null; model_ref?: string | null }): ResolvedModelRoute {
    const defaultProvider = this.config.models.default_provider;
    const defaultModelId =
      this.config.models.deepseek_model_id ?? this.config.models.default_model_id;

    let modelRef: ModelRef = { provider: defaultProvider, modelId: defaultModelId };
    let thinkingLevel: ModelThinkingLevel = this.config.models.tier_reasoning_effort.pro;

    if (input.model_ref) {
      const slash = input.model_ref.indexOf("/");
      if (slash > 0) {
        modelRef = {
          provider: input.model_ref.slice(0, slash),
          modelId: input.model_ref.slice(slash + 1),
        };
      } else {
        modelRef = { provider: defaultProvider, modelId: input.model_ref };
      }
    }

    if (input.model_tier) {
      thinkingLevel = this.config.models.tier_reasoning_effort[input.model_tier];
    }

    const model = this.models.getModel(modelRef.provider, modelRef.modelId);
    return { modelRef, thinkingLevel, model };
  }

  /**
   * Checks whether the resolved model supports multimodal image input (PRD FR-6).
   */
  supportsVision(modelRef: ModelRef): boolean {
    const model = this.models.getModel(modelRef.provider, modelRef.modelId);
    if (!model) return false;
    return Array.isArray(model.input) && model.input.includes("image");
  }

  /**
   * Returns the registered model's positive context window, or `undefined` if unknown.
   */
  resolveContextWindow(modelRef: ModelRef): number | undefined {
    const model = this.models.getModel(modelRef.provider, modelRef.modelId);
    return model && model.contextWindow > 0 ? model.contextWindow : undefined;
  }

  private computePolicyForWindow(
    enabled: boolean,
    contextWindow: number,
    softLimit: number,
    ratio: number,
    keepRecent: number,
  ): CompactionPolicy {
    const triggerAt = Math.min(softLimit, Math.floor(contextWindow * ratio));
    const reserveTokens = Math.max(DEFAULT_COMPACTION_RESERVE_TOKENS, contextWindow - triggerAt);
    return {
      enabled,
      reserveTokens,
      keepRecentTokens: keepRecent,
      backgroundTokens: Math.min(32_768, Math.floor(triggerAt * 0.15)),
    };
  }

  /**
   * Single-source threshold calculation for a given model, shared by compaction settings
   * generation and context water-level reporting (`GET /v1/sessions/:id/context`).
   */
  resolveCompactionThresholds(
    compactionCfg: CompactionConfig,
    override: AgentCompactionOverride | null | undefined,
    modelRef: ModelRef,
  ): ResolvedCompactionThresholds {
    const key = `${modelRef.provider}/${modelRef.modelId}`;
    const perModelRule = compactionCfg.per_model[key];
    const enabled = override?.enabled ?? compactionCfg.enabled;
    const softLimit =
      override?.soft_limit_tokens ??
      perModelRule?.soft_limit_tokens ??
      compactionCfg.default_soft_limit_tokens;
    const ratio =
      override?.window_ratio_cap ??
      perModelRule?.window_ratio_cap ??
      compactionCfg.window_ratio_cap;
    const keepRecentTokens =
      override?.keep_recent_tokens ??
      perModelRule?.keep_recent_tokens ??
      compactionCfg.keep_recent_tokens;

    const contextWindow = this.resolveContextWindow(modelRef);
    if (contextWindow === undefined) {
      return {
        enabled,
        contextWindow: null,
        reserveTokens: DEFAULT_COMPACTION_RESERVE_TOKENS,
        keepRecentTokens,
        backgroundTokens: Math.min(32_768, Math.floor(softLimit * 0.15)),
        blockingThresholdTokens: null,
        backgroundThresholdTokens: null,
      };
    }

    const policy = this.computePolicyForWindow(
      enabled,
      contextWindow,
      softLimit,
      ratio,
      keepRecentTokens,
    );
    const blockingThresholdTokens = Math.max(0, contextWindow - policy.reserveTokens);
    const backgroundThresholdTokens =
      policy.backgroundTokens > 0
        ? Math.max(0, blockingThresholdTokens - policy.backgroundTokens)
        : blockingThresholdTokens;

    return {
      enabled: policy.enabled,
      contextWindow,
      reserveTokens: policy.reserveTokens,
      keepRecentTokens: policy.keepRecentTokens,
      backgroundTokens: policy.backgroundTokens,
      blockingThresholdTokens,
      backgroundThresholdTokens,
    };
  }

  /**
   * Builds harness-wide `CompactionSettings` once at startup, populating `modelOverrides`
   * for every registered catalog model using its real `contextWindow` and any `per_model` rules.
   * Harness-level `modelOverrides` take precedence over conversation-level fallback fields,
   * ensuring mid-session switches to smaller-window models always get valid thresholds.
   */
  buildHarnessCompactionSettings(compactionCfg: CompactionConfig): CompactionSettings {
    const modelOverrides: Record<string, Partial<CompactionPolicy>> = {};

    for (const model of this.models.getModels()) {
      if (model.contextWindow <= 0) continue;
      const ref: ModelRef = { provider: model.provider, modelId: model.id };
      const key = `${model.provider}/${model.id}`;
      const resolved = this.resolveCompactionThresholds(compactionCfg, null, ref);
      modelOverrides[key] = {
        enabled: resolved.enabled,
        reserveTokens: resolved.reserveTokens,
        keepRecentTokens: resolved.keepRecentTokens,
        backgroundTokens: resolved.backgroundTokens,
      };
    }

    for (const [key, rule] of Object.entries(compactionCfg.per_model)) {
      if (modelOverrides[key]) continue;
      const slash = key.indexOf("/");
      if (slash <= 0) continue;
      const ref: ModelRef = { provider: key.slice(0, slash), modelId: key.slice(slash + 1) };
      const resolved = this.resolveCompactionThresholds(compactionCfg, null, ref);
      if (resolved.contextWindow !== null) {
        modelOverrides[key] = {
          enabled: resolved.enabled,
          reserveTokens: resolved.reserveTokens,
          keepRecentTokens: resolved.keepRecentTokens,
          backgroundTokens: resolved.backgroundTokens,
        };
      } else if (rule.keep_recent_tokens !== undefined) {
        modelOverrides[key] = { keepRecentTokens: rule.keep_recent_tokens };
      }
    }

    return {
      enabled: compactionCfg.enabled,
      reserveTokens: DEFAULT_COMPACTION_RESERVE_TOKENS,
      keepRecentTokens: compactionCfg.keep_recent_tokens,
      backgroundTokens: Math.min(32_768, Math.floor(compactionCfg.default_soft_limit_tokens * 0.15)),
      modelOverrides,
    };
  }

  /**
   * Builds compact per-session `CompactionSettings` persisted in `pi.agent`.
   * Only populates `modelOverrides` for configured `per_model` entries and `targetModelRef`
   * so session state stays bounded; fallback `reserveTokens` is fixed at `16_384`.
   */
  buildCompactionSettings(
    compactionCfg: CompactionConfig,
    override?: AgentCompactionOverride | null,
    targetModelRef?: ModelRef,
  ): CompactionSettings {
    const enabled = override?.enabled ?? compactionCfg.enabled;
    const defaultSoftLimit = override?.soft_limit_tokens ?? compactionCfg.default_soft_limit_tokens;
    const keepRecentTokens = override?.keep_recent_tokens ?? compactionCfg.keep_recent_tokens;

    const modelOverrides: Record<string, Partial<CompactionPolicy>> = {};

    const addOverrideForRef = (ref: ModelRef, perModelKeepRecent?: number) => {
      const key = `${ref.provider}/${ref.modelId}`;
      const resolved = this.resolveCompactionThresholds(compactionCfg, override, ref);
      if (resolved.contextWindow !== null) {
        modelOverrides[key] = {
          enabled: resolved.enabled,
          reserveTokens: resolved.reserveTokens,
          keepRecentTokens: resolved.keepRecentTokens,
          backgroundTokens: resolved.backgroundTokens,
        };
      } else if (perModelKeepRecent !== undefined) {
        modelOverrides[key] = {
          enabled,
          keepRecentTokens: override?.keep_recent_tokens ?? perModelKeepRecent,
        };
      }
    };

    for (const [key, rule] of Object.entries(compactionCfg.per_model)) {
      const slash = key.indexOf("/");
      if (slash <= 0) continue;
      addOverrideForRef(
        { provider: key.slice(0, slash), modelId: key.slice(slash + 1) },
        rule.keep_recent_tokens,
      );
    }

    if (targetModelRef) {
      const key = `${targetModelRef.provider}/${targetModelRef.modelId}`;
      addOverrideForRef(targetModelRef, compactionCfg.per_model[key]?.keep_recent_tokens);
    }

    return {
      enabled,
      reserveTokens: DEFAULT_COMPACTION_RESERVE_TOKENS,
      keepRecentTokens,
      backgroundTokens: Math.min(32_768, Math.floor(defaultSoftLimit * 0.15)),
      modelOverrides,
    };
  }
}
