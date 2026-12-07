/**
 * FTS5 中文检索辅助（借鉴 Graphiti 混合检索的 BM25 通道）：
 * SQLite FTS5 的 unicode61 分词器不切中文，这里用 Node 内置 Intl.Segmenter
 * 在写入与查询两侧做同一套预分词（token 以空格连接）。
 * FTS5 不可用（SQLite 编译缺 fts5）时由 HealthStore 探测降级，召回退回子串通道。
 */

const SEGMENTER = new Intl.Segmenter("zh", { granularity: "word" });
const MAX_BODY_TOKENS = 4000;
const MAX_QUERY_TOKENS = 32;

function isHan(text: string): boolean {
  return /\p{Script=Han}/u.test(text);
}

/** 正文分词：小写化、去标点/空白 token，限长防止大文档拖慢索引。 */
export function segmentForFts(text: string): string {
  const tokens: string[] = [];
  for (const seg of SEGMENTER.segment(text.toLowerCase())) {
    const token = seg.segment.trim();
    if (!token || token.length > 24) continue;
    if (seg.isWordLike === false && !isHan(token)) continue;
    tokens.push(token);
    if (tokens.length >= MAX_BODY_TOKENS) break;
  }
  return tokens.join(" ");
}

/** 查询分词转 FTS5 MATCH 语法（OR 连接，bm25 天然偏好多词同时命中的文档）。 */
export function ftsMatchQuery(query: string): string {
  const tokens = new Set<string>();
  for (const seg of SEGMENTER.segment(query.toLowerCase())) {
    const token = seg.segment.trim();
    if (!token || token.length > 24) continue;
    if (seg.isWordLike === false && !isHan(token)) continue;
    tokens.add(token);
    if (tokens.size >= MAX_QUERY_TOKENS) break;
  }
  if (tokens.size === 0) return "";
  return [...tokens].map((token) => `"${token.replace(/"/g, "")}"`).join(" OR ");
}
