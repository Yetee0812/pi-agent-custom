import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HarnessConfigSchema, type HarnessConfig } from "./schema.js";

export interface LoadedConfig {
  config: HarnessConfig;
  apiKey: string;
  vaultKey: Buffer;
  configPath: string;
  dataDir: string;
  generatedApiKey: boolean;
}

/**
 * Resolve default workspace-level directories (`data`, `bin`) consistently whether
 * invoked from the monorepo root, from `harness/`, or inside Docker (`/app`).
 */
export function resolveDefaultRepoPath(dirName: "data" | "bin"): string {
  const cwd = process.cwd();
  const local = path.resolve(cwd, dirName);
  if (fs.existsSync(local)) return local;
  if (path.basename(cwd) === "harness") {
    const parent = path.resolve(cwd, "..");
    if (
      fs.existsSync(path.join(parent, dirName)) ||
      fs.existsSync(path.join(parent, "docker-compose.yml"))
    ) {
      return path.join(parent, dirName);
    }
  }
  return local;
}

export function loadOrCreateConfig(options?: {
  dataDir?: string;
  configPath?: string;
  overrides?: Partial<HarnessConfig>;
}): LoadedConfig {
  const dataDir = path.resolve(
    options?.dataDir ?? process.env.HARNESS_DATA_DIR ?? resolveDefaultRepoPath("data"),
  );
  const configPath = path.resolve(options?.configPath ?? path.join(dataDir, "config.json"));
  fs.mkdirSync(dataDir, { recursive: true });
  fs.mkdirSync(path.join(dataDir, "workspaces"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "homes"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "files"), { recursive: true });
  fs.mkdirSync(path.join(dataDir, "backups"), { recursive: true });

  let raw: Record<string, unknown> = {};
  const existed = fs.existsSync(configPath);
  if (existed) {
    const content = fs.readFileSync(configPath, "utf8");
    raw = JSON.parse(content) as Record<string, unknown>;
  }

  const merged = deepMerge(raw, options?.overrides ?? {});
  const parsed = HarnessConfigSchema.parse(merged);
  parsed.data_dir = dataDir;

  // Apply environment variable overrides
  if (process.env.HARNESS_HOST) parsed.server.host = process.env.HARNESS_HOST;
  if (process.env.HARNESS_PORT) parsed.server.port = Number(process.env.HARNESS_PORT);
  if (process.env.HARNESS_TOOL_SERVER_DIR) parsed.sandbox.tool_server_dir = process.env.HARNESS_TOOL_SERVER_DIR;
  if (process.env.HARNESS_HOST_DATA_DIR) parsed.sandbox.host_data_dir = process.env.HARNESS_HOST_DATA_DIR;
  if (process.env.HARNESS_HOST_TOOL_SERVER_DIR) parsed.sandbox.host_tool_server_dir = process.env.HARNESS_HOST_TOOL_SERVER_DIR;
  if (process.env.DEEPSEEK_BASE_URL) parsed.models.deepseek_base_url = process.env.DEEPSEEK_BASE_URL;
  if (process.env.DEEPSEEK_MODEL_ID) parsed.models.deepseek_model_id = process.env.DEEPSEEK_MODEL_ID;
  if (process.env.HARNESS_MEMORY_ENABLED !== undefined) {
    parsed.memory.enabled =
      process.env.HARNESS_MEMORY_ENABLED === "true" || process.env.HARNESS_MEMORY_ENABLED === "1";
  }
  if (process.env.MEMORY_SERVICE_URL) parsed.memory.service_url = process.env.MEMORY_SERVICE_URL;
  if (process.env.MEMORY_SERVICE_TOKEN) parsed.memory.service_token = process.env.MEMORY_SERVICE_TOKEN;

  let generatedApiKey = false;
  let needsSave = !existed;

  const envApiKey = process.env.HARNESS_API_KEY;
  if (envApiKey && envApiKey.length >= 16) {
    parsed.server.api_key = envApiKey;
  } else if (!parsed.server.api_key) {
    parsed.server.api_key = `hk_${crypto.randomBytes(24).toString("hex")}`;
    generatedApiKey = true;
    needsSave = true;
  }

  if (!parsed.vault_master_key) {
    parsed.vault_master_key = crypto.randomBytes(32).toString("hex");
    needsSave = true;
  }

  if (needsSave) {
    fs.writeFileSync(configPath, JSON.stringify(parsed, null, 2) + "\n", { mode: 0o600 });
    try {
      fs.chmodSync(configPath, 0o600);
    } catch {
      // Ignore chmod errors on non-POSIX filesystems
    }
  }

  if (!process.env.HARNESS_TOOL_SERVER_DIR && parsed.sandbox.tool_server_dir === "./bin") {
    parsed.sandbox.tool_server_dir = resolveDefaultRepoPath("bin");
  }

  const vaultKey = crypto
    .createHash("sha256")
    .update(parsed.vault_master_key)
    .digest();

  return {
    config: parsed,
    apiKey: parsed.server.api_key,
    vaultKey,
    configPath,
    dataDir,
    generatedApiKey,
  };
}

function deepMerge(target: Record<string, unknown>, source: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = { ...target };
  for (const [key, value] of Object.entries(source)) {
    if (value === undefined) continue;
    if (
      value !== null &&
      typeof value === "object" &&
      !Array.isArray(value) &&
      typeof out[key] === "object" &&
      out[key] !== null &&
      !Array.isArray(out[key])
    ) {
      out[key] = deepMerge(out[key] as Record<string, unknown>, value as Record<string, unknown>);
    } else {
      out[key] = value;
    }
  }
  return out;
}
