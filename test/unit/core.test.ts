import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { loadOrCreateConfig } from "../../src/config/loader.js";
import { ModelTierRouter } from "../../src/models/router.js";
import { listWorkspaceTree, readWorkspaceFile, WorkspacePathError } from "../../src/runtime/workspace.js";
import {
  computeEnvironmentImageHash,
  generateDockerfile,
  validateEnvVars,
} from "../../src/sandbox/env-builder.js";
import { decryptSecret, encryptSecret } from "../../src/store/crypto.js";
import type { EnvironmentVersion } from "../../src/store/types.js";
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
  // .env 里的 DEEPSEEK_* 会在 loadOrCreateConfig 里覆盖显式配置；本组用例固定走默认值。
  const savedEnv: Record<string, string | undefined> = {};
  beforeEach(() => {
    for (const key of ["DEEPSEEK_BASE_URL", "DEEPSEEK_MODEL_ID", "DEEPSEEK_API_KEY"]) {
      savedEnv[key] = process.env[key];
      delete process.env[key];
    }
  });
  afterEach(() => {
    for (const key of Object.keys(savedEnv)) {
      const value = savedEnv[key];
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
  });
  it("resolves deepseek-flash with 1M context window, vision input, and tier reasoning effort", () => {
    const dir = makeTmpDir();
    const { config } = loadOrCreateConfig({ dataDir: dir, skipDotEnv: true });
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

    // Compaction soft limit takes min(200k, 1M * 0.8) -> reserveTokens = 800k
    const compaction = router.buildCompactionSettings(config.compaction, null, pro.modelRef);
    expect(compaction.modelOverrides?.["deepseek/deepseek-flash"]?.reserveTokens).toBe(800_000);
    expect(compaction.modelOverrides?.["deepseek/deepseek-flash"]?.keepRecentTokens).toBe(24_000);
  });

  it("supports custom DEEPSEEK_BASE_URL and gateway model_id", () => {
    const dir = makeTmpDir();
    const { config } = loadOrCreateConfig({
      dataDir: dir,
      skipDotEnv: true,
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
