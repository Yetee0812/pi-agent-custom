import crypto from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { HarnessConfigSchema, type HarnessConfig } from "./schema.js";

/**
 * 启动时加载项目根目录 .env（不覆盖已存在的环境变量）。
 * 存放网关地址、模型 ID、API key 等本地配置；该文件被 .gitignore 忽略，不入仓库。
 */
function loadDotEnvFile(filePath: string = path.resolve(".env")): void {
  let content: string;
  try {
    content = fs.readFileSync(filePath, "utf8");
  } catch {
    return;
  }
  for (const rawLine of content.split(/\r?\n/)) {
    const line = rawLine.trim();
    if (!line || line.startsWith("#")) continue;
    const eq = line.indexOf("=");
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    const value = line
      .slice(eq + 1)
      .trim()
      .replace(/^"(.*)"$/, "$1")
      .replace(/^'(.*)'$/, "$1");
    if (!key) continue;
    if (process.env[key] === undefined) process.env[key] = value;
  }
}

export interface LoadedConfig {
  config: HarnessConfig;
  apiKey: string;
  vaultKey: Buffer;
  configPath: string;
  dataDir: string;
  generatedApiKey: boolean;
}

export function loadOrCreateConfig(options?: {
  dataDir?: string;
  configPath?: string;
  overrides?: Partial<HarnessConfig>;
  /** true 时不读根目录 .env（测试隔离用，防止本机配置泄漏进用例）。 */
  skipDotEnv?: boolean;
}): LoadedConfig {
  if (!options?.skipDotEnv) loadDotEnvFile();
  const dataDir = path.resolve(options?.dataDir ?? process.env.HARNESS_DATA_DIR ?? "./data");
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

  // 优先级（高→低）：显式 overrides > 环境变量 > 配置文件。
  // 运维用环境变量覆盖配置文件；程序化调用传 overrides 时以它为准（测试确定性）。
  const serverEnv: Record<string, unknown> = {};
  if (process.env.HARNESS_HOST) serverEnv.host = process.env.HARNESS_HOST;
  if (process.env.HARNESS_PORT) serverEnv.port = Number(process.env.HARNESS_PORT);
  const envApiKey = process.env.HARNESS_API_KEY;
  if (envApiKey && envApiKey.length >= 16) serverEnv.api_key = envApiKey;
  const sandboxEnv: Record<string, unknown> = {};
  if (process.env.HARNESS_TOOL_SERVER_DIR) sandboxEnv.tool_server_dir = process.env.HARNESS_TOOL_SERVER_DIR;
  if (process.env.HARNESS_HOST_DATA_DIR) sandboxEnv.host_data_dir = process.env.HARNESS_HOST_DATA_DIR;
  if (process.env.HARNESS_HOST_TOOL_SERVER_DIR) sandboxEnv.host_tool_server_dir = process.env.HARNESS_HOST_TOOL_SERVER_DIR;
  const modelsEnv: Record<string, unknown> = {};
  if (process.env.DEEPSEEK_BASE_URL) modelsEnv.deepseek_base_url = process.env.DEEPSEEK_BASE_URL;
  if (process.env.DEEPSEEK_MODEL_ID) modelsEnv.deepseek_model_id = process.env.DEEPSEEK_MODEL_ID;
  const envLayer: Record<string, unknown> = {};
  if (Object.keys(serverEnv).length > 0) envLayer.server = serverEnv;
  if (Object.keys(sandboxEnv).length > 0) envLayer.sandbox = sandboxEnv;
  if (Object.keys(modelsEnv).length > 0) envLayer.models = modelsEnv;

  const merged = deepMerge(deepMerge(raw, envLayer), options?.overrides ?? {});
  const parsed = HarnessConfigSchema.parse(merged);
  parsed.data_dir = dataDir;

  let generatedApiKey = false;
  let needsSave = !existed;
  if (!parsed.server.api_key) {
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
