import { createHash } from "node:crypto";
import { cutForSearch } from "@node-rs/jieba";

const WORD_RE = /[\w\u4e00-\u9fff]/;
const CLEAN_RE = /[^\w\u4e00-\u9fff]+/g;
const CJK_RUN_RE = /[\u4e00-\u9fff]+/g;
const ZERO_WIDTH_RE = /[\u200b\u200c\u200d\ufeff]/g;

function extractCjkBigrams(text: string): string[] {
  const grams: string[] = [];
  CJK_RUN_RE.lastIndex = 0;
  let match: RegExpExecArray | null;
  while ((match = CJK_RUN_RE.exec(text)) !== null) {
    const run = match[0];
    for (let i = 0; i < run.length - 1; i += 1) {
      grams.push(run.slice(i, i + 2));
    }
  }
  return grams;
}

/**
 * Extract deduplicated jieba search-mode tokens (cleaned to `[\w\u4e00-\u9fff]`)
 * plus CJK character bigrams. Never calls `@node-rs/jieba`'s `load()`, which
 * auto-initializes on first `cutForSearch` and throws if called afterwards.
 */
export function extractSearchTokens(text: string): string[] {
  if (!text) {
    return [];
  }
  const tokens: string[] = [];
  const seen = new Set<string>();
  for (const raw of cutForSearch(text, true)) {
    const cleaned = raw.replace(CLEAN_RE, "").toLowerCase();
    if (!cleaned || seen.has(cleaned) || !WORD_RE.test(cleaned)) {
      continue;
    }
    seen.add(cleaned);
    tokens.push(cleaned);
  }
  for (const gram of extractCjkBigrams(text)) {
    if (!seen.has(gram)) {
      seen.add(gram);
      tokens.push(gram);
    }
  }
  return tokens;
}

export function extractTokenSet(text: string): Set<string> {
  return new Set(extractSearchTokens(text));
}

export function tokenizeText(text: string): string {
  return extractSearchTokens(text).join(" ");
}

/**
 * Build a safe FTS5 MATCH expression with double-quoted tokens joined by OR.
 * Internal double quotes are doubled. Returns `""` when no searchable tokens exist.
 */
export function buildFtsQuery(query: string): string {
  const tokens = extractSearchTokens(query);
  if (tokens.length === 0) {
    return "";
  }
  return tokens.map((token) => `"${token.replace(/"/g, '""')}"`).join(" OR ");
}

export function normalizeMemoryText(text: string): string {
  return (text || "")
    .normalize("NFKC")
    .replace(ZERO_WIDTH_RE, "")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

export function hashMemoryText(text: string): string {
  return createHash("sha256").update(normalizeMemoryText(text), "utf8").digest("hex");
}

export function jaccardSimilarity(a: string, b: string): number {
  const normA = normalizeMemoryText(a);
  const normB = normalizeMemoryText(b);
  if (!normA && !normB) {
    return 0;
  }
  if (normA === normB) {
    return 1;
  }
  const setA = extractTokenSet(normA);
  const setB = extractTokenSet(normB);
  if (setA.size === 0 || setB.size === 0) {
    return 0;
  }
  let intersection = 0;
  const [smaller, larger] = setA.size <= setB.size ? [setA, setB] : [setB, setA];
  for (const tok of smaller) {
    if (larger.has(tok)) {
      intersection += 1;
    }
  }
  const union = setA.size + setB.size - intersection;
  return union === 0 ? 0 : intersection / union;
}
