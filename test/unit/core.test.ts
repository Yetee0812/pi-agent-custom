import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { BACKGROUND_CONTEXT } from "@earendil-works/chord/context";
import {
  createModels,
  fauxAssistantMessage,
  fauxProvider,
  fauxText,
  fauxToolCall,
} from "@earendil-works/pi-ai";
import {
  createRegistry,
  defineExtension,
  Harness,
  MemoryStorage,
  type CompactionPolicy,
  type CompactionSettings,
  type ModelRef,
} from "@earendil-works/pi-durable";
import { afterEach, describe, expect, it } from "vitest";
import { loadOrCreateConfig } from "../../src/config/loader.js";
import { DEFAULT_COMPACTION_RESERVE_TOKENS, ModelTierRouter } from "../../src/models/router.js";
import { listWorkspaceTree, readWorkspaceFile, WorkspacePathError } from "../../src/runtime/workspace.js";
import {
  computeEnvironmentImageHash,
  generateDockerfile,
  validateEnvVars,
} from "../../src/sandbox/env-builder.js";
import { decryptSecret, encryptSecret } from "../../src/store/crypto.js";
import type { EnvironmentVersion } from "../../src/store/types.js";
import {
  applyTodoUpdate,
  createTodoWriteTool,
  createWorkingTodosSection,
  formatWorkingTodosText,
  MAX_TODO_CONTENT_CHARS,
  MAX_TODO_ITEMS,
  MAX_TODO_NOTES_CHARS,
  SessionTodosDoc,
} from "../../src/tools/builtin/todo-write.js";
import {
  assertUrlSafeForFetch,
  htmlToMarkdown,
  isPrivateOrReservedIp,
} from "../../src/tools/builtin/web-fetch.js";
import { WebSearchService } from "../../src/tools/builtin/web-search.js";

const tmpDirs: string[] = [];
function makeTmpDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "harness-unit-"));
  tmpDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tmpDirs.length > 0) {
    fs.rmSync(tmpDirs.pop()!, { recursive: true, force: true });
  }
});

describe("Config Loader", () => {
  it("auto-generates API key and writes config.json with 0600 permissions", () => {
    const dir = makeTmpDir();
    const loaded = loadOrCreateConfig({ dataDir: dir });
    expect(loaded.generatedApiKey).toBe(true);
    expect(loaded.apiKey).toMatch(/^hk_[a-f0-9]{48}$/);
    expect(loaded.config.server.host).toBe("127.0.0.1");
    expect(fs.existsSync(loaded.configPath)).toBe(true);

    const mode = fs.statSync(loaded.configPath).mode & 0o777;
    expect(mode).toBe(0o600);

    // Second load reuses the same API key
    const reloaded = loadOrCreateConfig({ dataDir: dir });
    expect(reloaded.generatedApiKey).toBe(false);
    expect(reloaded.apiKey).toBe(loaded.apiKey);
  });
});

describe("Environment Image Hash & Dockerfile Generator", () => {
  it("produces deterministic content-addressable hash invariant to package order", () => {
    const h1 = computeEnvironmentImageHash({
      base_image_digest: "python@sha256:abc",
      packages: { pip: ["numpy==2.0", "pandas==2.2.0"], apt: ["git", "curl"] },
      init_script: "echo hi",
      exclude_init_script: false,
      platform: "linux/arm64",
    });
    const h2 = computeEnvironmentImageHash({
      base_image_digest: "python@sha256:abc",
      packages: { pip: ["pandas==2.2.0", "numpy==2.0"], apt: ["curl", "git"] },
      init_script: "echo hi",
      exclude_init_script: false,
      platform: "linux/arm64",
    });
    expect(h1.image_hash).toBe(h2.image_hash);
    expect(h1.image_tag).toMatch(/^local-harness-env:[a-f0-9]{16}$/);

    // Excluding init_script omits it from hash
    const hExcluded1 = computeEnvironmentImageHash({
      base_image_digest: "python@sha256:abc",
      packages: { pip: ["numpy==2.0"] },
      init_script: "echo A",
      exclude_init_script: true,
      platform: "linux/arm64",
    });
    const hExcluded2 = computeEnvironmentImageHash({
      base_image_digest: "python@sha256:abc",
      packages: { pip: ["numpy==2.0"] },
      init_script: "echo B",
      exclude_init_script: true,
      platform: "linux/arm64",
    });
    expect(hExcluded1.image_hash).toBe(hExcluded2.image_hash);
  });

  it("generates Dockerfile layers in canonical package manager order", () => {
    const ver: EnvironmentVersion = {
      environment_id: "env_1",
      version: 1,
      base_image: "python:3.12-slim",
      base_image_digest: null,
      packages: {
        pip: ["pandas==2.2.0"],
        npm: ["tsx"],
        apt: ["curl"],
      },
      init_script: "echo setup",
      exclude_init_script: false,
      environment: { FOO: "bar" },
      networking: { mode: "none" },
      spec: { cpus: 2, memory_mb: 1024, pids_limit: 256, disk_quota_mb: 2048 },
      image_hash: "abc",
      image_tag: "local-harness-env:abc",
      build_status: "NONE",
      last_build_id: null,
      created_at: Date.now(),
    };
    const df = generateDockerfile(ver);
    const aptIdx = df.indexOf("apt-get install");
    const npmIdx = df.indexOf("npm install -g");
    const pipIdx = df.indexOf("pip install");
    const initIdx = df.indexOf("COPY init.sh");
    expect(aptIdx).toBeGreaterThan(0);
    expect(npmIdx).toBeGreaterThan(aptIdx);
    expect(pipIdx).toBeGreaterThan(npmIdx);
    expect(initIdx).toBeGreaterThan(pipIdx);
    // Runtime env vars must NOT be baked into Dockerfile
    expect(df).not.toContain("FOO=bar");
  });

  it("rejects env vars with CR/LF injection", () => {
    expect(() => validateEnvVars({ GOOD: "ok" })).not.toThrow();
    expect(() => validateEnvVars({ BAD: "line1\nline2" })).toThrow();
    expect(() => validateEnvVars({ "BAD\r": "val" })).toThrow();
  });
});

describe("ModelTierRouter (DeepSeek-V4.1-Flash)", () => {
  it("resolves deepseek-flash with 1M context window, vision input, and tier reasoning effort", () => {
    const dir = makeTmpDir();
    const { config } = loadOrCreateConfig({ dataDir: dir });
    const router = new ModelTierRouter(config);

    const lite = router.resolve({ model_tier: "lite" });
    const pro = router.resolve({ model_tier: "pro" });
    const max = router.resolve({ model_tier: "max" });

    expect(lite.modelRef).toEqual({ provider: "deepseek", modelId: "deepseek-flash" });
    expect(lite.thinkingLevel).toBe("low");
    expect(pro.thinkingLevel).toBe("medium");
    expect(max.thinkingLevel).toBe("high");
    expect(pro.model?.contextWindow).toBe(1_000_000);
    expect(router.supportsVision(pro.modelRef)).toBe(true);

    // Compaction soft limit takes min(800k, 1M * 0.8) -> reserveTokens = 200k
    const compaction = router.buildCompactionSettings(config.compaction, null, pro.modelRef);
    expect(compaction.modelOverrides?.["deepseek/deepseek-flash"]?.reserveTokens).toBe(200_000);
    expect(compaction.modelOverrides?.["deepseek/deepseek-flash"]?.keepRecentTokens).toBe(24_000);
  });

  it("supports custom DEEPSEEK_BASE_URL and gateway model_id", () => {
    const dir = makeTmpDir();
    const { config } = loadOrCreateConfig({
      dataDir: dir,
      overrides: {
        models: {
          default_provider: "deepseek",
          default_model_id: "deepseek-flash",
          deepseek_base_url: "https://gateway.example.com/v1",
          deepseek_model_id: "deepseek-v4.1-flash",
          fallback_models: [],
          tier_reasoning_effort: { lite: "low", pro: "medium", max: "high" },
        },
      },
    });
    const router = new ModelTierRouter(config);
    const route = router.resolve({ model_tier: "pro" });
    expect(route.modelRef).toEqual({ provider: "deepseek", modelId: "deepseek-v4.1-flash" });
    expect(route.model?.baseUrl).toBe("https://gateway.example.com/v1");
  });
});

describe("WebSearchService", () => {
  it("supports fallback providers, TTL caching, domain filtering, and per-session rate limits", async () => {
    const svc = new WebSearchService({
      enabled: true,
      default_provider: "primary",
      fallback_providers: ["backup"],
      timeout_ms: 5000,
      max_results: 5,
      cache_ttl_sec: 300,
      rate_limit_per_session: 2,
      providers: {},
    });

    let primaryCalls = 0;
    let backupCalls = 0;

    svc.registerProvider({
      name: "primary",
      type: "tavily",
      async search() {
        primaryCalls++;
        throw new Error("HTTP 429 rate limited");
      },
    });
    svc.registerProvider({
      name: "backup",
      type: "searxng",
      async search() {
        backupCalls++;
        return [
          { title: "Allowed", url: "https://docs.example.com/guide", snippet: "ok" },
          { title: "Blocked", url: "https://spam.bad.com/ad", snippet: "no" },
        ];
      },
    });

    const r1 = await svc.search({
      sessionId: "ses_1",
      query: "pi durable",
      blockedDomains: ["bad.com"],
    });
    expect(r1.provider).toBe("backup");
    expect(r1.cached).toBe(false);
    expect(r1.results).toHaveLength(1);
    expect(r1.results[0]?.title).toBe("Allowed");
    expect(primaryCalls).toBe(1);
    expect(backupCalls).toBe(1);

    // Identical query hits cache without invoking providers or consuming rate limit
    const r2 = await svc.search({
      sessionId: "ses_1",
      query: "pi durable",
      blockedDomains: ["bad.com"],
    });
    expect(r2.cached).toBe(true);
    expect(backupCalls).toBe(1);

    // Second distinct query consumes second slot, third hits rate limit
    await svc.search({ sessionId: "ses_1", query: "query 2" });
    await expect(svc.search({ sessionId: "ses_1", query: "query 3" })).rejects.toThrow(
      /rate limit exceeded/,
    );
  });
});

describe("WebFetch SSRF Protection", () => {
  it("blocks private, loopback, metadata, and link-local IP addresses", async () => {
    expect(isPrivateOrReservedIp("127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("10.0.0.5")).toBe(true);
    expect(isPrivateOrReservedIp("172.16.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("192.168.1.1")).toBe(true);
    expect(isPrivateOrReservedIp("169.254.169.254")).toBe(true);
    expect(isPrivateOrReservedIp("::1")).toBe(true);
    expect(isPrivateOrReservedIp("::ffff:127.0.0.1")).toBe(true);
    expect(isPrivateOrReservedIp("8.8.8.8")).toBe(false);

    await expect(
      assertUrlSafeForFetch("http://127.0.0.1:8787/health", { allowPrivateHosts: [] }),
    ).rejects.toThrow(/SSRF blocked/);
    await expect(
      assertUrlSafeForFetch("http://169.254.169.254/latest/meta-data", { allowPrivateHosts: [] }),
    ).rejects.toThrow(/SSRF blocked/);
    await expect(
      assertUrlSafeForFetch("http://localhost:8080/", { allowPrivateHosts: [] }),
    ).rejects.toThrow(/SSRF blocked/);

    // Allowed when explicitly whitelisted
    const allowed = await assertUrlSafeForFetch("http://127.0.0.1:8888/search", {
      allowPrivateHosts: ["127.0.0.1"],
    });
    expect(allowed.hostname).toBe("127.0.0.1");

    expect(htmlToMarkdown("<h1>Title</h1><p>Hello <a href='https://a.co'>world</a></p>")).toContain(
      "# Title",
    );
  });
});

describe("Vault Crypto & Workspace Safety", () => {
  it("encrypts and decrypts secrets with AES-256-GCM", () => {
    const key = Buffer.alloc(32, 7);
    const enc = encryptSecret("super-secret-oauth-token", key);
    expect(enc).not.toContain("super-secret");
    expect(decryptSecret(enc, key)).toBe("super-secret-oauth-token");
  });

  it("hides .harness/ by default and blocks path traversal / symlink escapes", () => {
    const root = makeTmpDir();
    const outside = makeTmpDir();
    fs.writeFileSync(path.join(outside, "secret.txt"), "top-secret");

    fs.mkdirSync(path.join(root, ".harness", "artifacts"), { recursive: true });
    fs.writeFileSync(path.join(root, ".harness", "artifacts", "a.log"), "big log");
    fs.writeFileSync(path.join(root, "report.txt"), "hello world");
    fs.symlinkSync(path.join(outside, "secret.txt"), path.join(root, "escape.txt"));

    const defaultTree = listWorkspaceTree(root, "", false);
    expect(defaultTree.map((e) => e.name)).toEqual(["report.txt"]);

    const hiddenTree = listWorkspaceTree(root, "", true);
    expect(hiddenTree.map((e) => e.name)).toContain(".harness");

    expect(readWorkspaceFile(root, "report.txt").buffer.toString("utf8")).toBe("hello world");
    expect(() => readWorkspaceFile(root, "../secret.txt")).toThrow(WorkspacePathError);
    expect(() => readWorkspaceFile(root, "escape.txt")).toThrow(WorkspacePathError);
  });
});

/** Mirrors pi-durable's exact 4-layer compactionPolicy() precedence for unit verification. */
function evaluateCompactionPolicy(
  harnessCompaction: CompactionSettings,
  model: ModelRef,
  conversation?: CompactionSettings,
): CompactionPolicy {
  const key = `${model.provider}/${model.modelId}`;
  const { modelOverrides, ...harness } = harnessCompaction;
  const conversationModel = conversation?.modelOverrides?.[key];
  const layers = [conversationModel, modelOverrides?.[key], conversation];
  const field = <K extends keyof CompactionPolicy>(name: K): CompactionPolicy[K] => {
    for (const layer of layers) {
      if (layer?.[name] !== undefined) return layer[name] as CompactionPolicy[K];
    }
    return harness[name] as CompactionPolicy[K];
  };
  return {
    enabled:
      conversationModel?.enabled ?? (conversation?.enabled === false ? false : field("enabled")),
    reserveTokens: field("reserveTokens"),
    keepRecentTokens: field("keepRecentTokens"),
    backgroundTokens: field("backgroundTokens"),
  };
}

describe("Compaction Threshold Policy (Module A)", () => {
  it("computes positive, bounded blocking thresholds for 128K, 200K, 1M, small, and unregistered models", () => {
    const dir = makeTmpDir();
    const { config } = loadOrCreateConfig({ dataDir: dir });
    const router = new ModelTierRouter(config);

    const harnessCompaction = router.buildHarnessCompactionSettings(config.compaction);
    const deepseekRef: ModelRef = { provider: "deepseek", modelId: "deepseek-flash" };
    const sessionCompaction = router.buildCompactionSettings(config.compaction, null, deepseekRef);

    // Harness-level covers all registered catalog models; session-level stays bounded
    const catalogCount = router.models.getModels().filter((m) => m.contextWindow > 0).length;
    expect(Object.keys(harnessCompaction.modelOverrides ?? {}).length).toBeGreaterThanOrEqual(
      catalogCount,
    );
    expect(Object.keys(sessionCompaction.modelOverrides ?? {}).length).toBeLessThanOrEqual(
      Object.keys(config.compaction.per_model).length + 1,
    );
    expect(sessionCompaction.reserveTokens).toBe(DEFAULT_COMPACTION_RESERVE_TOKENS);
    expect(harnessCompaction.reserveTokens).toBe(DEFAULT_COMPACTION_RESERVE_TOKENS);

    // Find a registered 128K OpenAI model (gpt-4o) and 200K Anthropic model (claude-*)
    const gpt4o = router.models.getModel("openai", "gpt-4o");
    expect(gpt4o).toBeDefined();
    const claude200k = router.models
      .getModels("anthropic")
      .find((m) => m.contextWindow === 200_000);
    expect(claude200k).toBeDefined();
    const deepseek1m = router.models.getModel("deepseek", "deepseek-flash");
    expect(deepseek1m?.contextWindow).toBe(1_000_000);

    const softLimit = config.compaction.default_soft_limit_tokens;
    const ratio = config.compaction.window_ratio_cap;

    for (const model of [gpt4o!, claude200k!, deepseek1m!]) {
      const ref: ModelRef = { provider: model.provider, modelId: model.id };
      const policy = evaluateCompactionPolicy(harnessCompaction, ref, sessionCompaction);
      const blocking = model.contextWindow - policy.reserveTokens;
      expect(policy.reserveTokens).toBeGreaterThanOrEqual(DEFAULT_COMPACTION_RESERVE_TOKENS);
      expect(blocking).toBeGreaterThan(0);
      expect(blocking).toBeLessThanOrEqual(Math.min(softLimit, Math.floor(model.contextWindow * ratio)));

      // Threshold resolver matches compactionPolicy()
      const resolved = router.resolveCompactionThresholds(config.compaction, null, ref);
      expect(resolved.reserveTokens).toBe(policy.reserveTokens);
      expect(resolved.blockingThresholdTokens).toBe(blocking);
    }

    // Small window + high ratio clamped by 16_384 lower bound (blocking <= min(soft, window * ratio))
    const smallFaux = fauxProvider({
      provider: "tiny",
      models: [{ id: "small-32k", contextWindow: 32_000, maxTokens: 4_096 }],
    });
    const customModels = createModels();
    customModels.setProvider(smallFaux.provider);
    const tinyRouter = new ModelTierRouter(config, customModels);
    const tinyCfg = { ...config.compaction, window_ratio_cap: 0.95 };
    const tinyRes = tinyRouter.resolveCompactionThresholds(tinyCfg, null, {
      provider: "tiny",
      modelId: "small-32k",
    });
    expect(tinyRes.reserveTokens).toBe(16_384);
    expect(tinyRes.blockingThresholdTokens).toBe(32_000 - 16_384);
    expect(tinyRes.blockingThresholdTokens!).toBeGreaterThan(0);
    expect(tinyRes.blockingThresholdTokens!).toBeLessThanOrEqual(
      Math.min(tinyCfg.default_soft_limit_tokens, Math.floor(32_000 * 0.95)),
    );

    // Unregistered model falls back safely to reserveTokens = 16_384 (positive blocking for >=32K)
    const unknownRef: ModelRef = { provider: "custom", modelId: "unregistered-64k" };
    const unknownPolicy = evaluateCompactionPolicy(harnessCompaction, unknownRef, sessionCompaction);
    expect(unknownPolicy.reserveTokens).toBe(16_384);
    expect(64_000 - unknownPolicy.reserveTokens).toBeGreaterThan(0);
  });

  it("preserves agent/session compaction override across mid-session model switch (A.2)", () => {
    const dir = makeTmpDir();
    const { config } = loadOrCreateConfig({ dataDir: dir });
    const router = new ModelTierRouter(config);

    const harnessCompaction = router.buildHarnessCompactionSettings(config.compaction);
    const agentOverride = { soft_limit_tokens: 60_000, keep_recent_tokens: 12_000 };

    // Switched mid-session to openai/gpt-4o (128K)
    const gpt4oRef: ModelRef = { provider: "openai", modelId: "gpt-4o" };
    const switchedSessionCompaction = router.buildCompactionSettings(
      config.compaction,
      agentOverride,
      gpt4oRef,
    );
    const policy = evaluateCompactionPolicy(harnessCompaction, gpt4oRef, switchedSessionCompaction);
    const gpt4oWindow = router.resolveContextWindow(gpt4oRef)!;
    expect(gpt4oWindow - policy.reserveTokens).toBe(60_000);
    expect(policy.keepRecentTokens).toBe(12_000);
  });
});

describe("todo_write Structured Task State (Module B.1)", () => {
  it("supports replace, merge upsert, remove_ids, notes preservation/truncation, limits, warnings, and legacy items", () => {
    const t0 = 1_700_000_000_000;

    // 1. Legacy items (no notes, no updated_at) compatible with merge
    const legacy = [{ id: "t1", content: "Legacy task", status: "pending" as const }];
    const mergedFromLegacy = applyTodoUpdate(
      legacy,
      {
        mode: "merge",
        todos: [
          { id: "t1", status: "in_progress", notes: "Working on parser" },
          { id: "t2", content: "Write tests", status: "pending" },
        ],
      },
      t0,
    );
    expect(mergedFromLegacy.ok).toBe(true);
    if (!mergedFromLegacy.ok) return;
    expect(mergedFromLegacy.items).toHaveLength(2);
    expect(mergedFromLegacy.items[0]).toEqual({
      id: "t1",
      content: "Legacy task",
      status: "in_progress",
      notes: "Working on parser",
      updated_at: t0,
    });
    expect(mergedFromLegacy.warning).toBeUndefined();

    // 2. Partial merge preserves existing content & notes when omitted, and clears notes with ""
    const partialMerge = applyTodoUpdate(
      mergedFromLegacy.items,
      {
        mode: "merge",
        todos: [
          { id: "t1", status: "completed" },
          { id: "t2", status: "in_progress", notes: "Adding unit tests" },
        ],
      },
      t0 + 1000,
    );
    expect(partialMerge.ok).toBe(true);
    if (!partialMerge.ok) return;
    expect(partialMerge.items[0]?.notes).toBe("Working on parser");
    expect(partialMerge.items[0]?.status).toBe("completed");

    // 3. remove_ids deletes specified items and empty notes clears notes
    const removed = applyTodoUpdate(
      partialMerge.items,
      {
        mode: "merge",
        remove_ids: ["t1"],
        todos: [{ id: "t2", notes: "" }],
      },
      t0 + 2000,
    );
    expect(removed.ok).toBe(true);
    if (!removed.ok) return;
    expect(removed.items).toHaveLength(1);
    expect(removed.items[0]?.id).toBe("t2");
    expect(removed.items[0]?.notes).toBeUndefined();

    // 4. New item without content in merge mode returns explicit error
    const missingContent = applyTodoUpdate(
      removed.items,
      { mode: "merge", todos: [{ id: "t3", status: "pending" }] },
      t0 + 3000,
    );
    expect(missingContent.ok).toBe(false);
    if (!missingContent.ok) {
      expect(missingContent.error).toMatch(/content/i);
    }

    // 5. Truncation of content (>300) and notes (>200)
    const longContent = "C".repeat(MAX_TODO_CONTENT_CHARS + 50);
    const longNotes = "N".repeat(MAX_TODO_NOTES_CHARS + 50);
    const truncated = applyTodoUpdate(
      [],
      {
        mode: "replace",
        todos: [{ id: "long1", content: longContent, status: "pending", notes: longNotes }],
      },
      t0,
    );
    expect(truncated.ok).toBe(true);
    if (!truncated.ok) return;
    expect(truncated.items[0]!.content.length).toBeLessThanOrEqual(MAX_TODO_CONTENT_CHARS);
    expect(truncated.items[0]!.notes!.length).toBeLessThanOrEqual(MAX_TODO_NOTES_CHARS);

    // 6. Multiple in_progress items emits soft warning without blocking
    const multiActive = applyTodoUpdate(
      [],
      {
        mode: "replace",
        todos: [
          { id: "a", content: "Task A", status: "in_progress" },
          { id: "b", content: "Task B", status: "in_progress" },
        ],
      },
      t0,
    );
    expect(multiActive.ok).toBe(true);
    if (!multiActive.ok) return;
    expect(multiActive.warning).toContain("2 tasks are marked in_progress");

    // 7. Max 50 items limit rejects 51st item
    const tooMany = Array.from({ length: MAX_TODO_ITEMS + 1 }, (_, i) => ({
      id: `item-${i}`,
      content: `Task ${i}`,
      status: "pending" as const,
    }));
    const overLimit = applyTodoUpdate([], { mode: "replace", todos: tooMany }, t0);
    expect(overLimit.ok).toBe(false);
    if (!overLimit.ok) {
      expect(overLimit.error).toMatch(/50/);
    }
  });
});

describe("working_todos Prompt Section Stability (Module B.2)", () => {
  it("omits empty lists or agents without todo_write, renders deterministically without timestamps, and emits minimal tail patches in pi-durable", async () => {
    // 1. Empty list -> undefined
    expect(formatWorkingTodosText([])).toBeUndefined();

    // 2. Deterministic rendering ignores updated_at
    const renderA = formatWorkingTodosText([
      { id: "t1", content: "Build API", status: "in_progress", notes: "Step 1", updated_at: 1000 },
    ]);
    const renderB = formatWorkingTodosText([
      { id: "t1", content: "Build API", status: "in_progress", notes: "Step 1", updated_at: 9999 },
    ]);
    expect(renderA).toBeDefined();
    expect(renderA).toBe(renderB);
    expect(renderA).not.toContain("1000");
    expect(renderA).not.toContain("9999");

    // 3. Direct section render returns undefined when todo_write is not in agent.tools
    const sec = createWorkingTodosSection();
    const fakeRead = {
      snapshot: async () => ({
        items: [{ id: "t1", content: "Should not appear", status: "pending" as const }],
      }),
    };
    const withoutTool = await sec.render(
      {
        conversationId: 1 as never,
        agent: { tools: [{ name: "bash" }] } as never,
        env: undefined,
        shown: {},
        read: fakeRead as never,
      },
      BACKGROUND_CONTEXT,
    );
    expect(withoutTool).toBeUndefined();

    const withTool = await sec.render(
      {
        conversationId: 1 as never,
        agent: { tools: [{ name: "todo_write" }] } as never,
        env: undefined,
        shown: {},
        read: fakeRead as never,
      },
      BACKGROUND_CONTEXT,
    );
    expect(withTool).toContain("Should not appear");

    // 4. Real pi-durable Harness + MemoryStorage: verify zero system patch when unchanged & single tail patch when updated
    const faux = fauxProvider({
      provider: "faux",
      models: [{ id: "m1", contextWindow: 128_000, maxTokens: 4_096 }],
    });
    faux.setResponses([
      // Turn 1: call todo_write to create t1 (pending), then answer
      fauxAssistantMessage(
        [
          fauxToolCall(
            "todo_write",
            { todos: [{ id: "t1", content: "Initial task", status: "pending" }] },
            { id: "call_1" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Created task.")]),
      // Turn 2: todos unchanged -> should produce ZERO new pi.system entries
      fauxAssistantMessage([fauxText("Still working.")]),
      // Turn 3: merge update t1 -> completed, then answer -> should produce ONE tail pi.system patch
      fauxAssistantMessage(
        [
          fauxToolCall(
            "todo_write",
            { mode: "merge", todos: [{ id: "t1", status: "completed" }] },
            { id: "call_2" },
          ),
        ],
        { stopReason: "toolUse" },
      ),
      fauxAssistantMessage([fauxText("Finished task.")]),
    ]);

    const models = createModels();
    models.setProvider(faux.provider);
    const registry = createRegistry();
    const brainExt = defineExtension({
      name: "test.brain",
      tools: [createTodoWriteTool()],
      sections: [createWorkingTodosSection()],
    });
    registry.install(brainExt);

    const storage = new MemoryStorage();
    const harness = await Harness.open(storage, { models, registry }, BACKGROUND_CONTEXT);
    try {
      const conv = await harness.createConversation(
        {
          ownership: { kind: "ownerless" },
          agent: {
            model: { provider: "faux", modelId: "m1" },
            extensions: [brainExt],
            tools: brainExt.tools!,
          },
        },
        BACKGROUND_CONTEXT,
      );

      // Turn 1
      const s1 = await conv.submit({ type: "input", content: "Start" }, BACKGROUND_CONTEXT);
      await s1.wait(BACKGROUND_CONTEXT);
      const afterTurn1 = await conv.context(BACKGROUND_CONTEXT);
      const sysEntriesAfterTurn1 = afterTurn1.entries.filter((e) => e.kind === "pi.system");
      expect(sysEntriesAfterTurn1.length).toBeGreaterThanOrEqual(1);

      // Turn 2 (todos unchanged -> ZERO new pi.system entries!)
      const s2 = await conv.submit({ type: "input", content: "Status?" }, BACKGROUND_CONTEXT);
      await s2.wait(BACKGROUND_CONTEXT);
      const afterTurn2 = await conv.context(BACKGROUND_CONTEXT);
      const sysEntriesAfterTurn2 = afterTurn2.entries.filter((e) => e.kind === "pi.system");
      expect(sysEntriesAfterTurn2.length).toBe(sysEntriesAfterTurn1.length);

      // Turn 3 (todos updated -> exactly ONE new tail pi.system patch entry!)
      const s3 = await conv.submit({ type: "input", content: "Finish it" }, BACKGROUND_CONTEXT);
      await s3.wait(BACKGROUND_CONTEXT);
      const afterTurn3 = await conv.context(BACKGROUND_CONTEXT);
      const sysEntriesAfterTurn3 = afterTurn3.entries.filter((e) => e.kind === "pi.system");
      expect(sysEntriesAfterTurn3.length).toBe(sysEntriesAfterTurn2.length + 1);
      const doc = await harness.snapshot(SessionTodosDoc, conv.id, BACKGROUND_CONTEXT);
      expect(doc?.items[0]?.status).toBe("completed");
    } finally {
      await harness.close(BACKGROUND_CONTEXT);
    }
  });
});
