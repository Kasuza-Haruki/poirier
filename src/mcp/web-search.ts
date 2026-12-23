import { McpAbortError, type CallToolResult } from "@earendil-works/pi-mcp";
import type { BotConfig } from "../config.js";
import { formatDate, redactSensitiveLeaks, sanitizeUntrusted } from "../llm/text.js";
import { containsSensitive } from "../plugins/builtin/sensitive.js";
import { McpManager, type McpLogger, type McpServerConfig } from "./manager.js";

const BOCHA_URL = "https://api.bochaai.com/v1/web-search";
const TAVILY_URL = "https://api.tavily.com/search";
const DEFAULT_SEARCH_COUNT = 5;
const MAX_SEARCH_COUNT = 10;
const MAX_SNIPPET_CHARS = 360;
const MAX_CACHE_ENTRIES = 256;
const QUOTA_WINDOW_SEC = 3600;
const DEFAULT_MCP_TIMEOUT_MS = 12_000;
const DEFAULT_HTTP_TIMEOUT_MS = 10_000;
const DEFAULT_EXA_RETRY_DELAY_MS = 200;
const TRANSIENT_NETWORK_CODES = new Set([
  "ECONNRESET",
  "ETIMEDOUT",
  "EPIPE",
  "ECONNABORTED",
  "UND_ERR_CONNECT_TIMEOUT",
  "UND_ERR_SOCKET",
  "UND_ERR_BODY_TIMEOUT",
  "UND_ERR_HEADERS_TIMEOUT"
]);
const TRANSIENT_MESSAGE_TOKENS = [
  "fetch failed",
  "econnreset",
  "socket hang up",
  "connection closed"
] as const;

const EXA_BLOCK_SPLIT_RE = /(?=^Title:\s*)/m;
const EXA_TITLE_RE = /^Title:\s*(.+)$/m;
const EXA_URL_RE = /^URL:\s*(\S+)$/m;
const EXA_PUBLISHED_RE = /^(?:Published(?:\s+Date)?|Date):\s*(.+)$/im;
const EXA_BODY_RE = /^(?:Highlights|Text):\s*\r?\n?/m;
const EXA_META_LINE_RE = /^(?:Published(?:\s+Date)?|Date|Author|Score|Id):\s*/i;
const TRAILING_HR_RE = /(?:\r?\n)+---\s*$/;
const MD_HEADING_RE = /^#{1,6}\s+/gm;
const ISO_DATE_RE = /\b(\d{4}-\d{2}-\d{2})\b/;

const SOURCE_TAG_RE = /\[\s*来源\s*[:：][^\]]{1,120}\s*\]/g;
const DATE_TAG_RE = /\[\s*\d{4}-\d{2}-\d{2}\s*\]/g;
const CITATION_LINE_RE = /\[\s*来源\s*[:：]|https?:\/\//i;
const SPACE_BEFORE_CN_PUNCT_RE = /[ \t]+([。，！？；：、])/g;

type SearchProviderName = "magpie_mcp" | "exa_mcp" | "bocha" | "tavily";

export interface WebSearchHit {
  title: string;
  url: string;
  snippet: string;
  publishedDate?: string | undefined;
  source: string;
}

export interface WebSearchResponse {
  ok: boolean;
  provider: string;
  query: string;
  recencyDays?: number | undefined;
  cached: boolean;
  hits: WebSearchHit[];
  formattedContext: string;
  error?: string | undefined;
}

export interface WebSearchServiceOptions {
  readonly config: BotConfig;
  readonly fetchFn?: typeof fetch | undefined;
  readonly env?: Record<string, string | undefined> | undefined;
  readonly clockSec?: (() => number) | undefined;
  readonly mcpManager?: McpManager | undefined;
  readonly logger?: McpLogger | undefined;
  readonly exaRetryDelayMs?: number | undefined;
}

interface CacheEntry {
  tsSec: number;
  provider: string;
  hits: WebSearchHit[];
  formattedContext: string;
}

function normalizeQuery(query: string): string {
  return (query || "").trim().toLowerCase().replace(/\s+/g, " ");
}

function normalizePublishedDate(raw: unknown): string | undefined {
  if (typeof raw !== "string") {
    return undefined;
  }
  const trimmed = raw.trim();
  if (!trimmed) {
    return undefined;
  }
  const isoMatch = ISO_DATE_RE.exec(trimmed);
  if (isoMatch?.[1]) {
    return isoMatch[1];
  }
  const parsed = Date.parse(trimmed);
  if (Number.isFinite(parsed)) {
    return new Date(parsed).toISOString().slice(0, 10);
  }
  return undefined;
}

function cleanSnippet(raw: string): string {
  const withoutHr = raw.replace(TRAILING_HR_RE, "");
  const withoutHeadings = withoutHr.replace(MD_HEADING_RE, "");
  return redactSensitiveLeaks(withoutHeadings.replace(/\s+/g, " ").trim()).slice(0, MAX_SNIPPET_CHARS);
}

function extractTextBlocks(result: CallToolResult): string {
  const parts: string[] = [];
  for (const item of result.content) {
    if (item.type === "text" && item.text) {
      parts.push(item.text);
    }
  }
  return parts.join("\n").trim();
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function parseExaMcpText(text: string, source: string, maxResults: number): WebSearchHit[] {
  const raw = (text || "").trim();
  if (!raw) {
    return [];
  }
  const out: WebSearchHit[] = [];
  for (const rawBlock of raw.split(EXA_BLOCK_SPLIT_RE)) {
    const block = rawBlock.trim();
    if (!block) {
      continue;
    }
    const titleMatch = EXA_TITLE_RE.exec(block);
    const urlMatch = EXA_URL_RE.exec(block);
    const title = titleMatch?.[1]?.trim() ?? "";
    const url = urlMatch?.[1]?.trim() ?? "";
    if (!title || !url || urlMatch === null) {
      continue;
    }
    const publishedMatch = EXA_PUBLISHED_RE.exec(block);
    const publishedDate = normalizePublishedDate(publishedMatch?.[1]);

    const bodyMatch = EXA_BODY_RE.exec(block);
    let snippetRaw: string;
    if (bodyMatch && bodyMatch.index !== undefined) {
      snippetRaw = block.slice(bodyMatch.index + bodyMatch[0].length);
    } else {
      const afterUrl = block.slice(urlMatch.index + urlMatch[0].length);
      snippetRaw = afterUrl
        .split(/\r?\n/)
        .filter((line) => !EXA_META_LINE_RE.test(line.trim()))
        .join("\n");
    }

    const hit: WebSearchHit = {
      title: redactSensitiveLeaks(title),
      url: redactSensitiveLeaks(url),
      snippet: cleanSnippet(snippetRaw),
      source,
      ...(publishedDate !== undefined ? { publishedDate } : {})
    };
    out.push(hit);
    if (out.length >= maxResults) {
      break;
    }
  }
  return out;
}

function extractStructuredHits(payload: unknown, source: string, maxResults: number): WebSearchHit[] {
  let items: unknown[] | undefined;
  if (Array.isArray(payload)) {
    items = payload;
  } else if (isRecord(payload)) {
    if (Array.isArray(payload.results)) {
      items = payload.results;
    } else if (Array.isArray(payload.hits)) {
      items = payload.hits;
    } else if (isRecord(payload.data) && isRecord(payload.data.webPages) && Array.isArray(payload.data.webPages.value)) {
      items = payload.data.webPages.value;
    } else if (isRecord(payload.webPages) && Array.isArray(payload.webPages.value)) {
      items = payload.webPages.value;
    } else if (Array.isArray(payload.data)) {
      items = payload.data;
    }
  }
  if (!items) {
    return [];
  }

  const out: WebSearchHit[] = [];
  for (const rawItem of items) {
    if (!isRecord(rawItem)) {
      continue;
    }
    const titleVal = rawItem.title ?? rawItem.name;
    const urlVal = rawItem.url ?? rawItem.link;
    const title = typeof titleVal === "string" ? titleVal.trim() : "";
    const url = typeof urlVal === "string" ? urlVal.trim() : "";
    if (!title || !url) {
      continue;
    }
    const snippetVal = rawItem.snippet ?? rawItem.summary ?? rawItem.content ?? rawItem.description ?? rawItem.text;
    const snippet = typeof snippetVal === "string" ? cleanSnippet(snippetVal) : "";
    const publishedDate = normalizePublishedDate(
      rawItem.published_date ?? rawItem.publishedDate ?? rawItem.published ?? rawItem.datePublished ?? rawItem.dateLastCrawled ?? rawItem.date
    );
    out.push({
      title: redactSensitiveLeaks(title),
      url: redactSensitiveLeaks(url),
      snippet,
      source: typeof rawItem.source === "string" && rawItem.source.trim() ? rawItem.source.trim() : source,
      ...(publishedDate !== undefined ? { publishedDate } : {})
    });
    if (out.length >= maxResults) {
      break;
    }
  }
  return out;
}

function parseMagpieToolResult(result: CallToolResult, maxResults: number): WebSearchHit[] {
  if (result.structuredContent !== undefined) {
    const structured = extractStructuredHits(result.structuredContent, "magpie_mcp", maxResults);
    if (structured.length > 0) {
      return structured;
    }
  }
  const text = extractTextBlocks(result);
  if (!text) {
    return [];
  }
  if (text.startsWith("{") || text.startsWith("[")) {
    try {
      const parsed: unknown = JSON.parse(text);
      const hits = extractStructuredHits(parsed, "magpie_mcp", maxResults);
      if (hits.length > 0) {
        return hits;
      }
    } catch {
      // Fall through to block text parser.
    }
  }
  return parseExaMcpText(text, "magpie_mcp", maxResults);
}

function formatSearchContext(hits: WebSearchHit[]): string {
  if (hits.length === 0) {
    return "";
  }
  const lines: string[] = ["<web_results>"];
  for (let i = 0; i < hits.length; i += 1) {
    const hit = hits[i];
    if (!hit) {
      continue;
    }
    const safeTitle = sanitizeUntrusted(redactSensitiveLeaks(hit.title));
    const safeUrl = sanitizeUntrusted(redactSensitiveLeaks(hit.url));
    const safeSnippet = sanitizeUntrusted(redactSensitiveLeaks(hit.snippet));
    const safeSource = sanitizeUntrusted(redactSensitiveLeaks(hit.source));
    const dateTag = hit.publishedDate
      ? `[${sanitizeUntrusted(redactSensitiveLeaks(hit.publishedDate))}] `
      : "";
    lines.push(`${i + 1}. ${dateTag}${safeTitle} [来源:${safeSource}]`);
    lines.push(`URL: ${safeUrl}`);
    if (safeSnippet) {
      lines.push(`摘要: ${safeSnippet}`);
    }
  }
  lines.push("</web_results>");
  return lines.join("\n");
}

function normalizeDomainList(domains?: string[]): string[] {
  if (!domains || domains.length === 0) {
    return [];
  }
  const unique = new Set<string>();
  for (const raw of domains) {
    const trimmed = raw.trim().toLowerCase();
    if (trimmed) {
      unique.add(trimmed);
    }
  }
  return [...unique].sort();
}

function buildCacheKey(
  normalizedQuery: string,
  count: number,
  recencyDays: number | undefined,
  allowedDomains: string[],
  blockedDomains: string[]
): string {
  return JSON.stringify([normalizedQuery, count, recencyDays ?? null, allowedDomains, blockedDomains]);
}

function isAllowedFetchUrl(rawUrl: string): boolean {
  try {
    const parsed = new URL(rawUrl);
    return parsed.protocol === "http:" || parsed.protocol === "https:";
  } catch {
    return false;
  }
}

function formatErrorMessage(error: unknown): string {
  const raw = error instanceof Error ? error.message || error.name : String(error);
  return redactSensitiveLeaks(raw);
}

/**
 * Checks whether an error (or its nested `.cause` chain, max depth 5) represents
 * a transient network reset/timeout eligible for a single retry. Always returns
 * `false` if any error in the chain is an `McpAbortError` or `AbortError`.
 */
export function isTransientNetworkError(error: unknown): boolean {
  let matchedTransient = false;
  const seen = new Set<unknown>();
  let current: unknown = error;

  for (let depth = 0; depth <= 5 && current !== undefined && current !== null; depth += 1) {
    if (seen.has(current)) {
      break;
    }
    seen.add(current);

    if (current instanceof McpAbortError) {
      return false;
    }
    if (typeof current === "object") {
      const rec = current as { name?: unknown; code?: unknown; message?: unknown; cause?: unknown };
      if (rec.name === "AbortError") {
        return false;
      }
      if (typeof rec.code === "string" && TRANSIENT_NETWORK_CODES.has(rec.code)) {
        matchedTransient = true;
      }
      if (typeof rec.message === "string") {
        const lower = rec.message.toLowerCase();
        if (TRANSIENT_MESSAGE_TOKENS.some((token) => lower.includes(token))) {
          matchedTransient = true;
        }
      }
      current = rec.cause;
    } else {
      break;
    }
  }

  return matchedTransient;
}

function sleepMs(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    return Promise.reject(new McpAbortError());
  }
  if (ms <= 0) {
    return Promise.resolve();
  }
  return new Promise<void>((resolve, reject) => {
    const onAbort = (): void => {
      clearTimeout(timer);
      reject(new McpAbortError());
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener("abort", onAbort);
      resolve();
    }, ms);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    signal?.addEventListener("abort", onAbort, { once: true });
  });
}

function combineSignals(timeoutMs: number, externalSignal?: AbortSignal): {
  signal: AbortSignal;
  cleanup: () => void;
} {
  const timeoutController = new AbortController();
  const timer = setTimeout(() => {
    timeoutController.abort(new Error("request_timeout"));
  }, timeoutMs);
  if (typeof timer.unref === "function") {
    timer.unref();
  }
  const signal = externalSignal
    ? AbortSignal.any([externalSignal, timeoutController.signal])
    : timeoutController.signal;
  return {
    signal,
    cleanup: () => clearTimeout(timer)
  };
}

/** Infer recency window (in days) from common Chinese temporal cues in a search query. */
export function inferRecencyDays(query: string, nowSec: number, timezone: string): number | undefined {
  const text = (query || "").trim();
  if (!text) {
    return undefined;
  }
  if (text.includes("今天") || text.includes("今日") || text.includes("刚刚")) {
    return 1;
  }
  if (text.includes("昨天")) {
    return 2;
  }
  if (
    text.includes("最新") ||
    text.includes("最近") ||
    text.includes("本周") ||
    text.includes("这周") ||
    text.includes("近一周")
  ) {
    return 7;
  }
  if (text.includes("本月") || text.includes("这个月") || text.includes("近一月")) {
    return 30;
  }
  if (text.includes("今年")) {
    const dateStr = formatDate(nowSec, timezone);
    const parts = dateStr.split("-");
    const year = Number(parts[0]);
    const month = Number(parts[1]);
    const day = Number(parts[2]);
    if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
      return 1;
    }
    const jan1Utc = Date.UTC(year, 0, 1);
    const curUtc = Date.UTC(year, month - 1, day);
    const elapsedDays = Math.floor((curUtc - jan1Utc) / 86_400_000) + 1;
    return Math.max(1, elapsedDays);
  }
  return undefined;
}

/** Strip leaked internal `[来源:...]` tags and `[YYYY-MM-DD]` tags on citation/URL lines only. */
export function stripInternalSearchTags(text: string): string {
  if (!text) {
    return "";
  }
  return text
    .split(/\r?\n/)
    .map((line) => {
      const hasCitation = CITATION_LINE_RE.test(line);
      let cleaned = line.replace(SOURCE_TAG_RE, "");
      if (hasCitation) {
        cleaned = cleaned.replace(DATE_TAG_RE, "");
      }
      return cleaned
        .replace(SPACE_BEFORE_CN_PUNCT_RE, "$1")
        .replace(/[ \t]{2,}/g, " ")
        .trim();
    })
    .join("\n")
    .trim();
}

/**
 * Web search & fetch service: Magpie `/mcp/magpie/web-search` primary with configurable
 * Exa MCP / Tavily / Bocha fallback, sensitive keyword guard, TTL cache, and hourly quotas.
 */
export class WebSearchService {
  private readonly config: BotConfig;
  private readonly fetchFn: typeof fetch;
  private readonly env: Record<string, string | undefined>;
  private readonly clockSec: () => number;
  private readonly mcpManager: McpManager;
  private readonly ownsMcpManager: boolean;
  private readonly logger: McpLogger;
  private readonly exaRetryDelayMs: number;
  private readonly cache = new Map<string, CacheEntry>();
  private readonly userCalls = new Map<string, number[]>();
  private readonly groupCalls = new Map<string, number[]>();

  constructor(options: WebSearchServiceOptions) {
    this.config = options.config;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.env = options.env ?? process.env;
    this.clockSec = options.clockSec ?? (() => Date.now() / 1000);
    this.logger = options.logger ?? {
      warn(message: string): void {
        console.warn(message);
      }
    };
    const rawDelay = options.exaRetryDelayMs;
    this.exaRetryDelayMs =
      typeof rawDelay === "number" && Number.isFinite(rawDelay) && rawDelay >= 0
        ? rawDelay
        : DEFAULT_EXA_RETRY_DELAY_MS;
    if (options.mcpManager) {
      this.mcpManager = options.mcpManager;
      this.ownsMcpManager = false;
    } else {
      this.mcpManager = new McpManager({
        fetchFn: (input, init) => this.fetchFn(input, init),
        defaultTimeoutMs: DEFAULT_MCP_TIMEOUT_MS,
        logger: this.logger
      });
      this.ownsMcpManager = true;
    }
  }

  async search(params: {
    query: string;
    groupId: string;
    userKey: string;
    count?: number;
    recencyDays?: number;
    allowedDomains?: string[];
    blockedDomains?: string[];
    signal?: AbortSignal;
  }): Promise<WebSearchResponse> {
    const query = (params.query || "").trim();
    const normalized = normalizeQuery(query);
    const primaryProvider = this.config.search.provider;

    if (!normalized) {
      return {
        ok: false,
        provider: primaryProvider,
        query,
        cached: false,
        hits: [],
        formattedContext: "",
        error: "empty_query"
      };
    }

    if (containsSensitive(query)) {
      return {
        ok: false,
        provider: primaryProvider,
        query,
        cached: false,
        hits: [],
        formattedContext: "",
        error: "sensitive_query"
      };
    }

    const nowSec = this.clockSec();
    const count = Math.min(MAX_SEARCH_COUNT, Math.max(1, Math.trunc(params.count ?? DEFAULT_SEARCH_COUNT)));
    const recencyDays =
      params.recencyDays !== undefined
        ? params.recencyDays
        : inferRecencyDays(query, nowSec, this.config.limits.timezone);
    const allowedDomains = normalizeDomainList(params.allowedDomains);
    const blockedDomains = normalizeDomainList(params.blockedDomains);
    const cacheKey = buildCacheKey(normalized, count, recencyDays, allowedDomains, blockedDomains);

    if (this.config.search.cache_ttl_sec > 0) {
      const cached = this.cache.get(cacheKey);
      if (cached && nowSec - cached.tsSec < this.config.search.cache_ttl_sec) {
        return {
          ok: true,
          provider: cached.provider,
          query,
          ...(recencyDays !== undefined ? { recencyDays } : {}),
          cached: true,
          hits: cached.hits.map((hit) => ({ ...hit })),
          formattedContext: cached.formattedContext
        };
      }
    }

    const quotaError = this.checkQuota(params.userKey, params.groupId, nowSec);
    if (quotaError !== null) {
      return {
        ok: false,
        provider: primaryProvider,
        query,
        ...(recencyDays !== undefined ? { recencyDays } : {}),
        cached: false,
        hits: [],
        formattedContext: "",
        error: quotaError
      };
    }

    const candidates = this.buildProviderOrder();
    const errors: string[] = [];
    let anySucceeded = false;
    let winningProvider: string = primaryProvider;
    let hits: WebSearchHit[] = [];

    for (const provider of candidates) {
      if (params.signal?.aborted) {
        errors.push("aborted");
        break;
      }
      try {
        const providerHits = await this.runProvider(provider, {
          query,
          count,
          recencyDays,
          allowedDomains,
          blockedDomains,
          signal: params.signal
        });
        anySucceeded = true;
        winningProvider = provider;
        const filtered = this.filterSensitiveHits(providerHits, count);
        if (filtered.length > 0) {
          hits = filtered;
          break;
        }
        hits = [];
        errors.push(`${provider}:empty_results`);
      } catch (error) {
        const detail = formatErrorMessage(error);
        errors.push(`${provider}:${detail}`);
        this.logger.warn(`search provider failed (provider=${provider}, reason=${detail})`);
      }
    }

    if (!anySucceeded) {
      return {
        ok: false,
        provider: primaryProvider,
        query,
        ...(recencyDays !== undefined ? { recencyDays } : {}),
        cached: false,
        hits: [],
        formattedContext: "",
        error: redactSensitiveLeaks(errors.join("; ") || "search_unavailable")
      };
    }

    const formattedContext = formatSearchContext(hits);
    if (hits.length > 0) {
      this.recordUsage(params.userKey, params.groupId, nowSec);
      this.storeCache(cacheKey, {
        tsSec: nowSec,
        provider: winningProvider,
        hits: hits.map((hit) => ({ ...hit })),
        formattedContext
      });
    }

    return {
      ok: true,
      provider: winningProvider,
      query,
      ...(recencyDays !== undefined ? { recencyDays } : {}),
      cached: false,
      hits,
      formattedContext
    };
  }

  async fetchUrl(params: {
    url: string;
    maxChars?: number;
    offset?: number;
    signal?: AbortSignal;
  }): Promise<{ ok: boolean; content: string; error?: string }> {
    const url = (params.url || "").trim();
    if (!url || !isAllowedFetchUrl(url)) {
      return { ok: false, content: "", error: "invalid_url" };
    }
    if (containsSensitive(url)) {
      return { ok: false, content: "", error: "sensitive_url" };
    }

    const maxChars = params.maxChars !== undefined ? Math.max(1, Math.trunc(params.maxChars)) : undefined;
    const args: Record<string, unknown> = { url };
    if (maxChars !== undefined) {
      args.max_chars = maxChars;
    }
    if (params.offset !== undefined) {
      args.offset = Math.max(0, Math.trunc(params.offset));
    }

    try {
      const result = await this.mcpManager.callTool(
        this.magpieServerConfig(),
        "web_fetch",
        args,
        {
          timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
          ...(params.signal !== undefined ? { signal: params.signal } : {})
        }
      );
      if (result.isError) {
        const errText = extractTextBlocks(result) || "magpie_web_fetch_error";
        return { ok: false, content: "", error: redactSensitiveLeaks(errText) };
      }

      let rawContent = extractTextBlocks(result);
      if (!rawContent && result.structuredContent !== undefined) {
        rawContent =
          typeof result.structuredContent === "string"
            ? result.structuredContent
            : JSON.stringify(result.structuredContent);
      }

      let content = sanitizeUntrusted(redactSensitiveLeaks(rawContent));
      if (maxChars !== undefined && content.length > maxChars) {
        content = content.slice(0, maxChars);
      }
      return { ok: true, content };
    } catch (error) {
      return { ok: false, content: "", error: formatErrorMessage(error) };
    }
  }

  async close(): Promise<void> {
    if (this.ownsMcpManager) {
      await this.mcpManager.closeAll();
    }
  }

  private magpieServerConfig(): McpServerConfig {
    const apiKey = this.env[this.config.llm.api_key_env]?.trim();
    const headers: Record<string, string> = {
      "User-Agent": this.config.llm.user_agent
    };
    if (apiKey) {
      headers.Authorization = `Bearer ${apiKey}`;
    }
    return {
      name: "magpie_web_search",
      url: this.config.search.magpie_mcp_url,
      headers,
      timeoutMs: DEFAULT_MCP_TIMEOUT_MS
    };
  }

  private exaServerConfig(): McpServerConfig {
    return {
      name: "exa_mcp",
      url: this.config.search.exa_mcp_url,
      headers: {
        "User-Agent": this.config.llm.user_agent
      },
      timeoutMs: DEFAULT_MCP_TIMEOUT_MS
    };
  }

  private buildProviderOrder(): SearchProviderName[] {
    const primary = this.config.search.provider;
    const fallback = this.config.search.fallback_provider;
    if (fallback === "none") {
      return [primary];
    }

    const ordered: SearchProviderName[] = [primary];
    const addUnique = (name: SearchProviderName): void => {
      if (!ordered.includes(name)) {
        ordered.push(name);
      }
    };

    addUnique(fallback);
    if (this.getApiKey(this.config.search.tavily_key_env)) {
      addUnique("tavily");
    }
    if (this.getApiKey(this.config.search.bocha_key_env)) {
      addUnique("bocha");
    }
    return ordered;
  }

  private getApiKey(envName: string): string {
    return (this.env[envName] ?? "").trim();
  }

  private async runProvider(
    provider: SearchProviderName,
    params: {
      query: string;
      count: number;
      recencyDays: number | undefined;
      allowedDomains: string[];
      blockedDomains: string[];
      signal: AbortSignal | undefined;
    }
  ): Promise<WebSearchHit[]> {
    switch (provider) {
      case "magpie_mcp":
        return this.searchMagpieMcp(params);
      case "exa_mcp":
        return this.searchExaMcp(params);
      case "tavily":
        return this.searchTavily(params);
      case "bocha":
        return this.searchBocha(params);
    }
  }

  private async searchMagpieMcp(params: {
    query: string;
    count: number;
    recencyDays: number | undefined;
    allowedDomains: string[];
    blockedDomains: string[];
    signal: AbortSignal | undefined;
  }): Promise<WebSearchHit[]> {
    const args: Record<string, unknown> = {
      query: params.query,
      count: params.count
    };
    if (params.recencyDays !== undefined && params.recencyDays > 0) {
      args.recency_days = params.recencyDays;
    }
    if (params.allowedDomains.length > 0) {
      args.allowed_domains = params.allowedDomains;
    }
    if (params.blockedDomains.length > 0) {
      args.blocked_domains = params.blockedDomains;
    }

    const result = await this.mcpManager.callTool(
      this.magpieServerConfig(),
      "web_search",
      args,
      {
        timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
        ...(params.signal !== undefined ? { signal: params.signal } : {})
      }
    );
    if (result.isError) {
      const errText = extractTextBlocks(result) || "magpie_mcp_tool_error";
      throw new Error(redactSensitiveLeaks(errText));
    }
    return parseMagpieToolResult(result, params.count);
  }

  private async searchExaMcp(params: {
    query: string;
    count: number;
    signal: AbortSignal | undefined;
  }): Promise<WebSearchHit[]> {
    const exaConfig = this.exaServerConfig();
    const callOptions = {
      timeoutMs: DEFAULT_MCP_TIMEOUT_MS,
      ...(params.signal !== undefined ? { signal: params.signal } : {})
    };
    let result: CallToolResult;
    for (let attempt = 0; ; attempt += 1) {
      try {
        result = await this.mcpManager.callTool(
          exaConfig,
          "web_search_exa",
          {
            query: params.query,
            numResults: params.count,
            livecrawl: "never"
          },
          callOptions
        );
        break;
      } catch (error) {
        if (attempt === 0 && isTransientNetworkError(error) && !params.signal?.aborted) {
          this.logger.warn(
            `exa_mcp transient network error, retrying once (reason=${formatErrorMessage(error)})`
          );
          await this.mcpManager.resetServer(exaConfig);
          await sleepMs(this.exaRetryDelayMs, params.signal);
          continue;
        }
        throw error;
      }
    }
    if (result.isError) {
      const errText = extractTextBlocks(result) || "exa_mcp_tool_error";
      throw new Error(redactSensitiveLeaks(errText));
    }
    return parseExaMcpText(extractTextBlocks(result), "exa_mcp", params.count);
  }

  private async searchBocha(params: {
    query: string;
    count: number;
    signal: AbortSignal | undefined;
  }): Promise<WebSearchHit[]> {
    const apiKey = this.getApiKey(this.config.search.bocha_key_env);
    if (!apiKey) {
      throw new Error("missing_bocha_api_key");
    }
    const { signal, cleanup } = combineSignals(DEFAULT_HTTP_TIMEOUT_MS, params.signal);
    try {
      const resp = await this.fetchFn(BOCHA_URL, {
        method: "POST",
        headers: {
          Authorization: `Bearer ${apiKey}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          query: params.query,
          summary: true,
          count: params.count
        }),
        signal
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        throw new Error(`http_${resp.status}`);
      }
      const data: unknown = await resp.json();
      return extractStructuredHits(data, "bocha", params.count);
    } finally {
      cleanup();
    }
  }

  private async searchTavily(params: {
    query: string;
    count: number;
    allowedDomains: string[];
    blockedDomains: string[];
    signal: AbortSignal | undefined;
  }): Promise<WebSearchHit[]> {
    const apiKey = this.getApiKey(this.config.search.tavily_key_env);
    if (!apiKey) {
      throw new Error("missing_tavily_api_key");
    }
    const body: Record<string, unknown> = {
      api_key: apiKey,
      query: params.query,
      max_results: params.count,
      search_depth: "basic"
    };
    if (params.allowedDomains.length > 0) {
      body.include_domains = params.allowedDomains;
    }
    if (params.blockedDomains.length > 0) {
      body.exclude_domains = params.blockedDomains;
    }

    const { signal, cleanup } = combineSignals(DEFAULT_HTTP_TIMEOUT_MS, params.signal);
    try {
      const resp = await this.fetchFn(TAVILY_URL, {
        method: "POST",
        headers: {
          "Content-Type": "application/json"
        },
        body: JSON.stringify(body),
        signal
      });
      if (!resp.ok) {
        await resp.body?.cancel().catch(() => undefined);
        throw new Error(`http_${resp.status}`);
      }
      const data: unknown = await resp.json();
      return extractStructuredHits(data, "tavily", params.count);
    } finally {
      cleanup();
    }
  }

  private filterSensitiveHits(hits: WebSearchHit[], limit: number): WebSearchHit[] {
    const out: WebSearchHit[] = [];
    for (const hit of hits) {
      if (containsSensitive(hit.title) || containsSensitive(hit.snippet) || containsSensitive(hit.url)) {
        continue;
      }
      out.push(hit);
      if (out.length >= limit) {
        break;
      }
    }
    return out;
  }

  private pruneWindow(bucket: Map<string, number[]>, key: string, cutoffSec: number): number[] {
    const list = bucket.get(key);
    if (!list) {
      return [];
    }
    const kept = list.filter((ts) => ts > cutoffSec);
    if (kept.length === 0) {
      bucket.delete(key);
    } else if (kept.length !== list.length) {
      bucket.set(key, kept);
    }
    return kept;
  }

  private checkQuota(userKey: string, groupId: string, nowSec: number): string | null {
    const cutoffSec = nowSec - QUOTA_WINDOW_SEC;
    if (userKey && this.config.search.per_user_hour > 0) {
      const used = this.pruneWindow(this.userCalls, userKey, cutoffSec);
      if (used.length >= this.config.search.per_user_hour) {
        return "user_quota";
      }
    }
    if (groupId && this.config.search.per_group_hour > 0) {
      const used = this.pruneWindow(this.groupCalls, groupId, cutoffSec);
      if (used.length >= this.config.search.per_group_hour) {
        return "group_quota";
      }
    }
    return null;
  }

  private recordUsage(userKey: string, groupId: string, nowSec: number): void {
    const cutoffSec = nowSec - QUOTA_WINDOW_SEC;
    if (userKey) {
      const list = this.pruneWindow(this.userCalls, userKey, cutoffSec);
      list.push(nowSec);
      this.userCalls.set(userKey, list);
    }
    if (groupId) {
      const list = this.pruneWindow(this.groupCalls, groupId, cutoffSec);
      list.push(nowSec);
      this.groupCalls.set(groupId, list);
    }
  }

  private storeCache(key: string, entry: CacheEntry): void {
    if (this.config.search.cache_ttl_sec <= 0) {
      return;
    }
    if (this.cache.has(key)) {
      this.cache.delete(key);
    } else if (this.cache.size >= MAX_CACHE_ENTRIES) {
      const oldestKey = this.cache.keys().next().value;
      if (oldestKey !== undefined) {
        this.cache.delete(oldestKey);
      }
    }
    this.cache.set(key, entry);
  }
}
