/**
 * Text utilities: DSML/tool-markup stripping, markdown & secret sanitization,
 * untrusted XML tag escaping, grapheme-safe truncation, and URL-safe chunking.
 */

const URL_RE = /https?:\/\/\S+/g;
const SANITIZE_URL_RE = /https?:\/\/[^\s*`]+/g;
const SENTENCE_ENDERS = new Set(["。", "！", "？", "；", "…"]);
const ASCII_SENTENCE_ENDERS = new Set([".", "!", "?"]);
const CLAUSE_PUNCT = new Set(["，", "、", "："]);
const ASCII_CLAUSE_PUNCT = new Set([",", ";"]);
const WEAK_TRAILING_RE = /[，、：,; \n\t]+$/;

const FENCE_LINE_RE = /^[ \t]*```[^\n]*(?:\n|$)/gm;
const MD_LINK_RE = /\[([^\]]*)\]\((https?:\/\/[^)\s]+)\)/g;
const MD_BOLD_STAR_RE = /\*\*(.+?)\*\*/gs;
const MD_BOLD_UNDER_RE = /(?<!\w)__(.+?)__(?!\w)/gs;
const MD_ITALIC_STAR_RE = /(?<![*\w])\*([^\s*](?:[^*\n]*?[^\s*])?)\*(?![*\w])/g;
const MD_ITALIC_UNDER_RE = /(?<![_\w])_([^\s_](?:[^_\n]*?[^\s_])?)_(?![_\w])/g;
const DUNDER_RE = /^[a-z]+(?:_[a-z0-9]+)*$/;
const MD_CODE_RE = /`([^`\n]+)`/g;
const MD_HEADING_RE = /^[ \t]*#{1,6}[ \t]+/gm;
const MD_BULLET_RE = /^[ \t]*[-*•][ \t]+/gm;
const LEAKED_TS_RE = /\[\s*[^\]]{1,24}\s+\d{2}-\d{2}\s+\d{2}:\d{2}\s*\]/g;
const DEFAULT_BOT_PREFIX_RE = /^(?:pear|梨🐱)\s*[:：]\s*/i;
const CS_CLOSER_RE =
  /(?:希望(?:对你有帮助|这能帮到你)|还有(?:什么|别的)(?:可以|能)帮(?:你|您)吗|需要我(?:再)?帮(?:你|您).*?吗)[。！!？?~～\s]*$/;

const LEAKED_TOOL_MARKUP_RE =
  /<\/?\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}|<\/?\s*tool_call\b|<\/?\s*function_calls\b|<\s*invoke\s+name\s*=/i;
const DSML_CALLS_BLOCK_RE =
  /<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*calls\b[^>]*>[\s\S]*?<\/\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*calls\s*>/gi;
const DSML_CALLS_UNCLOSED_RE =
  /<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*calls\b[^>]*>[\s\S]*$/gi;
const DSML_INVOKE_BLOCK_RE =
  /<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke\b[^>]*>[\s\S]*?<\/\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke\s*>/gi;
const DSML_INVOKE_UNCLOSED_RE =
  /<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*invoke\b[^>]*>[\s\S]*$/gi;
const DSML_PARAM_BLOCK_RE =
  /<\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*parameter\b[^>]*>[\s\S]*?<\/\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}\s*parameter\s*>/gi;
const DSML_STRAY_TAG_RE = /<\/?\s*[｜|]{1,2}\s*DSML\s*[｜|]{1,2}[^>]*>/gi;
const TOOL_CALL_BLOCK_RE = /<tool_call\b[^>]*>[\s\S]*?<\/tool_call\s*>/gi;
const TOOL_CALL_UNCLOSED_RE = /<tool_call\b[^>]*>[\s\S]*$/gi;
const FUNC_CALLS_BLOCK_RE = /<function_calls\b[^>]*>[\s\S]*?<\/function_calls\s*>/gi;
const FUNC_CALLS_UNCLOSED_RE = /<function_calls\b[^>]*>[\s\S]*$/gi;
const STRAY_GENERIC_TOOL_TAG_RE =
  /<\/?\s*(?:tool_call|function_calls|invoke|parameter)\b[^>]*>/gi;

const UNTRUSTED_TAG_RE =
  /<\/?\s*(?:chat_history|group_memories|web_results|recalled_memory|memory_store)\b[^>]*>/gi;

const BEARER_RE = /\b(Bearer\s+)[A-Za-z0-9._~+/=-]{8,}/gi;
const SK_KEY_RE =
  /(?<![A-Za-z0-9_-])(?:sk|pk|rk|ak)-(?:proj-|ant-|live-|test-)?[A-Za-z0-9_-]{16,}(?![A-Za-z0-9_-])/g;
const GH_TOKEN_RE = /\b(?:ghp|gho|ghu|ghs|ghr)_[A-Za-z0-9]{20,}\b/g;
const GOOGLE_KEY_RE = /\bAIza[0-9A-Za-z_-]{20,}\b/g;
const AUTH_URL_PARAM_RE = /(https?:\/\/[^\s"'<>?]+\?[^\s"'<>]*\bk=)[^\s"'<>&]+/gi;
const ENV_SECRET_ASSIGN_RE =
  /((?:api[_-]?key|secret[_-]?key|access[_-]?token|auth[_-]?token|x-api-key|MAGPIE_API_KEY|BOCHA_API_KEY|TAVILY_API_KEY|ALERT_WEBHOOK_URL)\s*[:=]\s*["']?)([^\s"',;}{]{6,})/gi;
const WIN_SECRETS_PATH_RE = /[A-Za-z]:\\[^\s"'`]*\\secrets\\[^\s"'`,;)]*/gi;
const POSIX_SECRETS_PATH_RE =
  /(?:(?<![A-Za-z0-9_])\/[^\s"'`]*\/secrets\/|\/secrets\/)[^\s"'`,;)]*/gi;
const MODEL_NAME_RE =
  /(?<![A-Za-z0-9])(?:horse\/[A-Za-z0-9._-]*|gpt-[A-Za-z0-9._-]*|chatgpt(?:[0-9._-][A-Za-z0-9._-]*)?|o[134]-[A-Za-z0-9._-]+|deepseek(?:[0-9._-][A-Za-z0-9._-]*)?|claude(?:[0-9._-][A-Za-z0-9._-]*)?|gemini(?:[0-9._-][A-Za-z0-9._-]*)?|qwen(?:[0-9._-][A-Za-z0-9._-]*)?|kimi(?:[0-9._-][A-Za-z0-9._-]*)?|doubao(?:[0-9._-][A-Za-z0-9._-]*)?|chatglm(?:[0-9._-][A-Za-z0-9._-]*)?|glm(?:[0-9._-][A-Za-z0-9._-]*)?|mistral(?:[0-9._-][A-Za-z0-9._-]*)?|mixtral(?:[0-9._-][A-Za-z0-9._-]*)?|pixtral(?:[0-9._-][A-Za-z0-9._-]*)?|llama(?:[0-9._-][A-Za-z0-9._-]*)?|meta(?:-[A-Za-z0-9._-]+)?|grok(?:[0-9._-][A-Za-z0-9._-]*)?|command-r[A-Za-z0-9._+-]*|ernie(?:[0-9._-][A-Za-z0-9._-]*)?|hunyuan(?:[0-9._-][A-Za-z0-9._-]*)?|baichuan(?:[0-9._-][A-Za-z0-9._-]*)?|minimax(?:[0-9._-][A-Za-z0-9._-]*)?|internlm(?:[0-9._-][A-Za-z0-9._-]*)?|volcengine|magpie|openai|anthropic|tongyi|dashscope|moonshot|bytedance|ark|zhipu|xai|cohere|bedrock|aws|azure|wenxin|baidu|tencent)(?![A-Za-z0-9])/gi;

const GRAPHEME_SEGMENTER = new Intl.Segmenter("zh-CN", { granularity: "grapheme" });

export interface SanitizeOutgoingOptions {
  /** Custom leading bot self-prefix pattern (defaults to pear / 梨🐱). */
  botPrefixPattern?: RegExp | undefined;
  /** Redact known secret patterns (defaults to true). */
  redactSecrets?: boolean | undefined;
  /** Redact model, provider, and gateway names for T3/bill safety (defaults to false). */
  stripModelNames?: boolean | undefined;
}

export interface RedactSensitiveOptions {
  /** Also strip model, provider, and gateway names (for T3/bill output). */
  stripModelNames?: boolean | undefined;
  /** Replacement placeholder (defaults to "[REDACTED]"). */
  replacement?: string | undefined;
}

/** Detect raw DSML or XML tool-call markup leaked into assistant text. */
export function containsLeakedToolMarkup(text: string): boolean {
  if (!text) {
    return false;
  }
  return LEAKED_TOOL_MARKUP_RE.test(text);
}

/** Strip leaked DSML, tool_call, and function_calls blocks without harming normal prose. */
export function stripLeakedToolMarkup(text: string): string {
  if (!containsLeakedToolMarkup(text)) {
    return text;
  }
  return text
    .replace(DSML_CALLS_BLOCK_RE, "")
    .replace(DSML_CALLS_UNCLOSED_RE, "")
    .replace(DSML_INVOKE_BLOCK_RE, "")
    .replace(DSML_INVOKE_UNCLOSED_RE, "")
    .replace(DSML_PARAM_BLOCK_RE, "")
    .replace(DSML_STRAY_TAG_RE, "")
    .replace(TOOL_CALL_BLOCK_RE, "")
    .replace(TOOL_CALL_UNCLOSED_RE, "")
    .replace(FUNC_CALLS_BLOCK_RE, "")
    .replace(FUNC_CALLS_UNCLOSED_RE, "")
    .replace(STRAY_GENERIC_TOOL_TAG_RE, "");
}

/** Redact secrets, tokens, credential paths, and optionally model/vendor names. */
export function redactSensitiveLeaks(text: string, opts?: RedactSensitiveOptions): string {
  if (!text) {
    return "";
  }
  const placeholder = opts?.replacement ?? "[REDACTED]";
  let cleaned = text
    .replace(BEARER_RE, `$1${placeholder}`)
    .replace(AUTH_URL_PARAM_RE, `$1${placeholder}`)
    .replace(SK_KEY_RE, placeholder)
    .replace(GH_TOKEN_RE, placeholder)
    .replace(GOOGLE_KEY_RE, placeholder)
    .replace(ENV_SECRET_ASSIGN_RE, `$1${placeholder}`)
    .replace(WIN_SECRETS_PATH_RE, placeholder)
    .replace(POSIX_SECRETS_PATH_RE, placeholder);

  if (opts?.stripModelNames) {
    cleaned = cleaned.replace(MODEL_NAME_RE, placeholder);
  }
  return cleaned;
}

/** Escape untrusted prompt-injection XML delimiter tags in user/web/memory text. */
export function sanitizeUntrusted(text: string): string {
  if (!text) {
    return "";
  }
  return text.replace(UNTRUSTED_TAG_RE, (match) =>
    match.replaceAll("<", "‹").replaceAll(">", "›")
  );
}

/** Strip Markdown, leaked timestamps, robotic framing, and secrets for WeChat delivery. */
export function sanitizeOutgoingText(text: string, opts?: SanitizeOutgoingOptions): string {
  const botPrefixRe = opts?.botPrefixPattern ?? DEFAULT_BOT_PREFIX_RE;
  let cleaned = (text || "").replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  cleaned = cleaned.trimStart().replace(botPrefixRe, "");
  cleaned = cleaned.replace(FENCE_LINE_RE, "");
  cleaned = stripLeakedToolMarkup(cleaned);
  cleaned = cleaned.trimStart().replace(botPrefixRe, "");

  cleaned = cleaned.replace(MD_LINK_RE, (_match, rawLabel: string, rawUrl: string) => {
    const label = rawLabel.trim();
    const url = rawUrl.trim();
    if (!label || label === url) {
      return url;
    }
    return `${label} ${url}`;
  });

  const urls: string[] = [];
  cleaned = cleaned.replace(SANITIZE_URL_RE, (rawUrl, offset: number, source: string) => {
    let url = rawUrl;
    let suffix = "";
    if (offset >= 2 && source.slice(offset - 2, offset) === "__" && url.endsWith("__")) {
      url = url.slice(0, -2);
      suffix = "__";
    }
    const idx = urls.length;
    urls.push(url);
    return `\u0000URL${idx}\u0000${suffix}`;
  });

  cleaned = cleaned.replace(MD_BOLD_STAR_RE, "$1");
  cleaned = cleaned.replace(MD_BOLD_UNDER_RE, (match, inner: string) => {
    if (DUNDER_RE.test(inner)) {
      return match;
    }
    return inner;
  });
  cleaned = cleaned.replace(MD_ITALIC_STAR_RE, "$1");
  cleaned = cleaned.replace(MD_ITALIC_UNDER_RE, "$1");
  cleaned = cleaned.replace(MD_CODE_RE, "$1");

  for (let idx = 0; idx < urls.length; idx += 1) {
    const url = urls[idx];
    if (url !== undefined) {
      cleaned = cleaned.replace(`\u0000URL${idx}\u0000`, url);
    }
  }

  cleaned = cleaned.replace(MD_HEADING_RE, "");
  cleaned = cleaned.replace(MD_BULLET_RE, "");
  cleaned = cleaned.replace(LEAKED_TS_RE, "");
  cleaned = cleaned
    .split("\n")
    .map((line) => (line.trim() ? line.replace(/[ \t]{2,}/g, " ").trim() : ""))
    .join("\n");
  cleaned = cleaned.trim().replace(botPrefixRe, "");

  const withoutCloser = cleaned.replace(CS_CLOSER_RE, "").trim();
  if (withoutCloser) {
    cleaned = withoutCloser;
  }
  cleaned = cleaned.replace(/\n{3,}/g, "\n\n").trim();

  const shouldRedactSecrets = opts?.redactSecrets !== false;
  const shouldStripModels = opts?.stripModelNames === true;
  if (shouldRedactSecrets || shouldStripModels) {
    if (shouldRedactSecrets) {
      cleaned = redactSensitiveLeaks(cleaned, { stripModelNames: shouldStripModels });
    } else if (shouldStripModels) {
      cleaned = cleaned.replace(MODEL_NAME_RE, "[REDACTED]");
    }
  }
  return cleaned;
}

/** Split text into Unicode grapheme clusters using Intl.Segmenter. */
export function splitGraphemes(text: string): string[] {
  if (!text) {
    return [];
  }
  const clusters: string[] = [];
  for (const part of GRAPHEME_SEGMENTER.segment(text)) {
    clusters.push(part.segment);
  }
  return clusters;
}

const PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

/**
 * Normalize an emoji to a comparison key by dropping \uFE0F variation
 * selectors, so `❤️` and `❤` share one key. ZWJ sequences stay intact.
 */
export function normalizeEmojiKey(emoji: string): string {
  return emoji.replaceAll("\uFE0F", "");
}

/**
 * Extract emoji grapheme clusters in order. Uses `Extended_Pictographic` so
 * ASCII digits, `#`, and `*` are never treated as emojis.
 */
export function extractEmojis(text: string): string[] {
  if (!text) {
    return [];
  }
  const emojis: string[] = [];
  for (const part of GRAPHEME_SEGMENTER.segment(text)) {
    if (PICTOGRAPHIC_RE.test(part.segment)) {
      emojis.push(part.segment);
    }
  }
  return emojis;
}

/**
 * Remove emoji grapheme clusters whose normalized key is in `blockedKeys`.
 * Returns `text` unchanged when nothing is removed. When something is removed,
 * doubled horizontal spaces collapse and horizontal edges of affected lines trim.
 */
export function stripDisallowedEmojis(text: string, blockedKeys: ReadonlySet<string>): string {
  if (!text || blockedKeys.size === 0) {
    return text;
  }
  let removedAny = false;
  const lines = text.split("\n");
  const cleanedLines = lines.map((line) => {
    let lineRemoved = false;
    let rebuilt = "";
    for (const part of GRAPHEME_SEGMENTER.segment(line)) {
      const seg = part.segment;
      if (PICTOGRAPHIC_RE.test(seg) && blockedKeys.has(normalizeEmojiKey(seg))) {
        lineRemoved = true;
        continue;
      }
      rebuilt += seg;
    }
    if (!lineRemoved) {
      return line;
    }
    removedAny = true;
    return rebuilt.replace(/[ \t]{2,}/g, " ").replace(/^[ \t]+|[ \t]+$/g, "");
  });
  return removedAny ? cleanedLines.join("\n") : text;
}

/** Truncate text to at most `limit` grapheme clusters with optional ellipsis. */
export function truncateGraphemes(text: string, limit: number, ellipsis = "…"): string {
  if (limit <= 0) {
    return "";
  }
  const clusters = splitGraphemes(text);
  if (clusters.length <= limit) {
    return text;
  }
  if (limit === 1) {
    return splitGraphemes(ellipsis)[0] ?? "";
  }
  return clusters.slice(0, limit - 1).join("") + ellipsis;
}

function urlGraphemeSpans(clusters: string[]): Array<[number, number]> {
  if (clusters.length === 0) {
    return [];
  }
  const charToG = new Map<number, number>();
  let offset = 0;
  for (let gi = 0; gi < clusters.length; gi += 1) {
    const cluster = clusters[gi] ?? "";
    charToG.set(offset, gi);
    offset += cluster.length;
  }
  charToG.set(offset, clusters.length);

  const joined = clusters.join("");
  const spans: Array<[number, number]> = [];
  for (const match of joined.matchAll(URL_RE)) {
    const startC = match.index;
    if (startC === undefined) {
      continue;
    }
    const endC = startC + match[0].length;
    let gStart = charToG.get(startC);
    if (gStart === undefined) {
      gStart = 0;
      for (const [c, g] of charToG.entries()) {
        if (c < startC && g > gStart) {
          gStart = g;
        }
      }
    }
    let gEnd = charToG.get(endC);
    if (gEnd === undefined) {
      gEnd = clusters.length;
      for (const [c, g] of charToG.entries()) {
        if (c > endC && g < gEnd) {
          gEnd = g;
        }
      }
    }
    spans.push([gStart, gEnd]);
  }
  return spans;
}

function straddlingUrl(pos: number, urlSpans: Array<[number, number]>): [number, number] | null {
  for (const span of urlSpans) {
    if (span[0] < pos && pos < span[1]) {
      return span;
    }
  }
  return null;
}

function findSplitPos(
  clusters: string[],
  limit: number,
  minPos: number,
  urlSpans: Array<[number, number]>
): number {
  const n = clusters.length;
  const hi = Math.min(limit, n);

  // 1. Paragraph break (\n\n)
  for (let i = Math.min(hi, n - 2); i >= minPos; i -= 1) {
    if (clusters[i] === "\n" && clusters[i + 1] === "\n" && !straddlingUrl(i, urlSpans)) {
      return i;
    }
  }

  // 2. Line break (\n)
  for (let i = Math.min(hi, n - 1); i >= minPos; i -= 1) {
    if (clusters[i] === "\n" && !straddlingUrl(i, urlSpans)) {
      return i;
    }
  }

  // 3. Sentence enders
  for (let i = hi - 1; i >= minPos - 1; i -= 1) {
    if (i < 0) {
      continue;
    }
    const pos = i + 1;
    if (pos < minPos || straddlingUrl(pos, urlSpans)) {
      continue;
    }
    const ch = clusters[i] ?? "";
    if (SENTENCE_ENDERS.has(ch)) {
      return pos;
    }
    if (
      ASCII_SENTENCE_ENDERS.has(ch) &&
      (pos >= n || clusters[pos] === " " || clusters[pos] === "\t" || clusters[pos] === "\n")
    ) {
      return pos;
    }
  }

  // 4. Clause punctuation
  for (let i = hi - 1; i >= minPos - 1; i -= 1) {
    if (i < 0) {
      continue;
    }
    const pos = i + 1;
    if (pos < minPos || straddlingUrl(pos, urlSpans)) {
      continue;
    }
    const ch = clusters[i] ?? "";
    if (CLAUSE_PUNCT.has(ch)) {
      return pos;
    }
    if (ASCII_CLAUSE_PUNCT.has(ch) && pos < n && clusters[pos] === " ") {
      return pos;
    }
  }

  // 5. Whitespace
  for (let i = Math.min(hi, n - 1); i >= minPos; i -= 1) {
    if (clusters[i] === " " && !straddlingUrl(i, urlSpans)) {
      return i;
    }
  }

  // 6. Hard cut (avoid splitting inside a URL unless the URL starts at index 0)
  const span = straddlingUrl(hi, urlSpans);
  if (span !== null && span[0] > 0) {
    return span[0];
  }
  return hi;
}

/** Split text into up to `maxChunks` grapheme-safe and URL-safe chat bubbles. */
export function splitSmartChunks(
  text: string,
  chunkChars = 240,
  maxChunks = 3
): string[] {
  if (chunkChars <= 0 || maxChunks <= 0) {
    return [];
  }
  const normalizedLines = (text || "")
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trimEnd());
  const normalized = normalizedLines.join("\n").replace(/\n{3,}/g, "\n\n").trim();
  if (!normalized) {
    return [];
  }

  let remaining = splitGraphemes(normalized);
  if (remaining.length <= chunkChars) {
    return [normalized];
  }

  const chunks: string[] = [];
  for (let step = 0; step < maxChunks - 1; step += 1) {
    if (remaining.length <= chunkChars) {
      break;
    }
    const urlSpans = urlGraphemeSpans(remaining);
    const minPos = Math.max(1, Math.floor(chunkChars * 0.4));
    let cut = findSplitPos(remaining, chunkChars, minPos, urlSpans);
    if (cut <= 0) {
      cut = chunkChars;
    }
    let piece = remaining.slice(0, cut).join("").trim();
    if (!piece) {
      cut = chunkChars;
      piece = remaining.slice(0, cut).join("").trim();
    }
    if (piece) {
      chunks.push(piece);
    }
    const tail = remaining.slice(cut).join("").trimStart();
    remaining = splitGraphemes(tail);
    if (remaining.length === 0) {
      return chunks;
    }
  }

  if (remaining.length === 0) {
    return chunks;
  }

  if (remaining.length <= chunkChars) {
    const tailText = remaining.join("").trim();
    if (tailText) {
      chunks.push(tailText);
    }
    return chunks;
  }

  if (chunkChars === 1) {
    chunks.push("…");
    return chunks;
  }

  const limit = chunkChars - 1;
  const minPos = Math.max(1, Math.floor(chunkChars * 0.5));
  const urlSpans = urlGraphemeSpans(remaining);
  const cut = findSplitPos(remaining, limit, minPos, urlSpans);
  let piece = remaining.slice(0, cut).join("").replace(WEAK_TRAILING_RE, "");
  if (!piece) {
    const fallback = remaining.slice(0, limit).join("");
    piece = fallback.replace(WEAK_TRAILING_RE, "") || fallback;
  }
  const pieceClusters = splitGraphemes(piece);
  if (pieceClusters.length > limit) {
    piece = pieceClusters.slice(0, limit).join("");
  }
  chunks.push(`${piece}…`);
  return chunks;
}

/** Drop a quoted-reply block appended after the message body. */
export function stripQuoteBlock(body: string): string {
  let text = body || "";
  for (const marker of ["\n引用", "\n> ", "\n＞"]) {
    const idx = text.indexOf(marker);
    if (idx !== -1) {
      text = text.slice(0, idx);
    }
  }
  return text.trim();
}

/** Collapse consecutive whitespace to single ASCII spaces. */
export function normalizeWs(text: string): string {
  return (text || "").trim().replace(/\s+/g, " ");
}

/** Format Unix epoch seconds as `MM-DD HH:MM` in the target IANA timezone. */
export function formatTs(tsSec: number, tzName = "Asia/Shanghai"): string {
  const parts = new Intl.DateTimeFormat("en-GB", {
    timeZone: tzName,
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(new Date(tsSec * 1000));
  const map = new Map(parts.map((part) => [part.type, part.value]));
  const hour = map.get("hour") === "24" ? "00" : (map.get("hour") ?? "00");
  return `${map.get("month") ?? "01"}-${map.get("day") ?? "01"} ${hour}:${map.get("minute") ?? "00"}`;
}

/** Format Unix epoch seconds as `YYYY-MM-DD` in the target IANA timezone. */
export function formatDate(tsSec: number, tzName = "Asia/Shanghai"): string {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tzName,
    year: "numeric",
    month: "2-digit",
    day: "2-digit"
  }).formatToParts(new Date(tsSec * 1000));
  const map = new Map(parts.map((part) => [part.type, part.value]));
  return `${map.get("year") ?? "1970"}-${map.get("month") ?? "01"}-${map.get("day") ?? "01"}`;
}
