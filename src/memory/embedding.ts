/**
 * 本地向量编码（方案 §1-1/§1-7）：transformers.js + bge-small-zh-v1.5（512 维），懒加载单例。
 * 依赖未安装或模型加载失败时返回 null，召回自动降级为关键词通道（方案 §6.1：索引未追上可降级为表+Pin）。
 * 模型首次加载会从 HF 镜像下载权重（约 90MB，可用 HF_ENDPOINT 换源），缓存在 PA_EMBEDDING_CACHE_DIR。
 */

export interface TextEmbedder {
  readonly model: string;
  readonly dim: number;
  /** 批量编码；超长文本截断。返回向量已归一化。 */
  embed(texts: string[]): Promise<Float32Array[]>;
}

export function cosine(a: Float32Array, b: Float32Array): number {
  const n = Math.min(a.length, b.length);
  let dot = 0;
  let na = 0;
  let nb = 0;
  for (let i = 0; i < n; i += 1) {
    dot += a[i]! * b[i]!;
    na += a[i]! * a[i]!;
    nb += b[i]! * b[i]!;
  }
  if (na === 0 || nb === 0) return 0;
  return dot / Math.sqrt(na * nb);
}

const DEFAULT_MODEL = process.env.PA_EMBEDDING_MODEL ?? "Xenova/bge-small-zh-v1.5";
const DEFAULT_DIM = 512;
const MAX_CHARS = 800;

let cached: Promise<TextEmbedder | null> | null = null;

/** 懒加载单例；同一进程只尝试一次，失败后本轮进程内不再重试（可用重启恢复）。 */
export function getEmbedder(): Promise<TextEmbedder | null> {
  if (!cached) cached = load();
  return cached;
}

function clip(text: string): string {
  return text.replace(/\s+/g, " ").trim().slice(0, MAX_CHARS);
}

async function load(): Promise<TextEmbedder | null> {
  try {
    // 变量形式动态导入：依赖未安装时不影响编译与启动，运行时降级。
    const spec = "@huggingface/transformers";
    const mod = (await import(spec)) as {
      env?: { remoteHost?: string };
      pipeline: (task: string, model: string, opts?: Record<string, unknown>) => Promise<unknown>;
    };
    if (mod.env && !process.env.HF_ENDPOINT) {
      // 默认走国内镜像，避免 huggingface.co 不可达导致首载卡死。
      mod.env.remoteHost = "https://hf-mirror.com";
    }
    const cacheDir = process.env.PA_EMBEDDING_CACHE_DIR ?? "./data/models";
    const extractor = (await mod.pipeline("feature-extraction", DEFAULT_MODEL, {
      cache_dir: cacheDir,
    })) as (
      texts: string[],
      opts: Record<string, unknown>,
    ) => Promise<{ dims?: number[]; data?: unknown; tolist?: () => number[][] }>;

    return {
      model: DEFAULT_MODEL,
      dim: DEFAULT_DIM,
      async embed(texts: string[]): Promise<Float32Array[]> {
        const clipped = texts.map(clip);
        if (clipped.length === 0) return [];
        const out = await extractor(clipped, { pooling: "cls", normalize: true });
        const dim = out.dims && out.dims.length > 0 ? out.dims[out.dims.length - 1]! : DEFAULT_DIM;
        if (typeof out.tolist === "function") {
          return out.tolist().map((row) => Float32Array.from(row));
        }
        const flat = out.data ? Array.from(out.data as ArrayLike<number>) : [];
        if (flat.length < dim * clipped.length) {
          throw new Error("embedding_output_shape_unexpected");
        }
        const rows: Float32Array[] = [];
        for (let i = 0; i < clipped.length; i += 1) {
          rows.push(Float32Array.from(Array.from(flat.slice(i * dim, (i + 1) * dim))));
        }
        return rows;
      },
    };
  } catch {
    return null;
  }
}
