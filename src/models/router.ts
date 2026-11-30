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

export interface ResolvedModelRoute {
  modelRef: ModelRef;
  thinkingLevel: ModelThinkingLevel;
  model?: Model<Api>;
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
   * Converts PRD's `soft_limit_tokens` + `window_ratio_cap` + `keep_recent_tokens`
   * into pi-durable's `CompactionSettings` (`reserveTokens` + `keepRecentTokens` + `modelOverrides`).
   */
  buildCompactionSettings(
    compactionCfg: CompactionConfig,
    override?: AgentCompactionOverride | null,
    targetModelRef?: ModelRef,
  ): CompactionSettings {
    const enabled = override?.enabled ?? compactionCfg.enabled;
    const defaultSoftLimit = override?.soft_limit_tokens ?? compactionCfg.default_soft_limit_tokens;
    const defaultRatio = override?.window_ratio_cap ?? compactionCfg.window_ratio_cap;
    const keepRecentTokens = override?.keep_recent_tokens ?? compactionCfg.keep_recent_tokens;

    const computePolicyForWindow = (
      contextWindow: number,
      softLimit: number,
      ratio: number,
      keepRecent: number,
    ): Partial<CompactionPolicy> => {
      const triggerAt = Math.min(softLimit, Math.floor(contextWindow * ratio));
      const reserveTokens = Math.max(16_384, contextWindow - triggerAt);
      return {
        enabled,
        reserveTokens,
        keepRecentTokens: keepRecent,
        backgroundTokens: Math.min(32_768, Math.floor(triggerAt * 0.15)),
      };
    };

    const modelOverrides: Record<string, Partial<CompactionPolicy>> = {};

    // Populate overrides for configured per_model entries and all known catalog models
    for (const [key, rule] of Object.entries(compactionCfg.per_model)) {
      const slash = key.indexOf("/");
      const model =
        slash > 0 ? this.models.getModel(key.slice(0, slash), key.slice(slash + 1)) : undefined;
      const contextWindow = model?.contextWindow ?? 1_000_000;
      modelOverrides[key] = computePolicyForWindow(
        contextWindow,
        override?.soft_limit_tokens ?? rule.soft_limit_tokens ?? defaultSoftLimit,
        override?.window_ratio_cap ?? rule.window_ratio_cap ?? defaultRatio,
        override?.keep_recent_tokens ?? rule.keep_recent_tokens ?? keepRecentTokens,
      );
    }

    if (targetModelRef) {
      const key = `${targetModelRef.provider}/${targetModelRef.modelId}`;
      const model = this.models.getModel(targetModelRef.provider, targetModelRef.modelId);
      const contextWindow = model?.contextWindow ?? 1_000_000;
      const perModelRule = compactionCfg.per_model[key];
      modelOverrides[key] = computePolicyForWindow(
        contextWindow,
        override?.soft_limit_tokens ?? perModelRule?.soft_limit_tokens ?? defaultSoftLimit,
        override?.window_ratio_cap ?? perModelRule?.window_ratio_cap ?? defaultRatio,
        override?.keep_recent_tokens ?? perModelRule?.keep_recent_tokens ?? keepRecentTokens,
      );
    }

    return {
      enabled,
      reserveTokens: Math.max(16_384, 1_000_000 - Math.min(defaultSoftLimit, Math.floor(1_000_000 * defaultRatio))),
      keepRecentTokens,
      backgroundTokens: 32_768,
      modelOverrides,
    };
  }
}
