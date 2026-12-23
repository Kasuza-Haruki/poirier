import { execFile } from "node:child_process";
import { closeSync, openSync, readSync, statSync } from "node:fs";
import { homedir } from "node:os";
import { resolve } from "node:path";
import {
  LlmConfigSchema,
  LlmFallbackPricingSchema,
  type BotConfig
} from "../config.js";
import { expectedMagpieAgentName } from "./compat.js";
import { formatDate, redactSensitiveLeaks } from "./text.js";
import { estimateCostUsd } from "./usage-tracker.js";

const ISO_TS_RE =
  /^(\d{4})-(\d{2})-(\d{2})[T ](\d{2}):(\d{2}):(\d{2})(?:\.(\d+))?(Z|z|[+-]\d{2}:?\d{2})?$/;
const DATE_ONLY_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const AUTH_URL_RE = /https?:\/\/[^\s"'<>]+\?[^\s"'<>]*\bk=[^\s"'<>]+/gi;
const CHARS_PER_TOKEN = 0.65;
const READ_CHUNK_BYTES = 64 * 1024;
const MAX_FORMATTER_CACHE = 64;
const MAX_LOGIN_REDIRECTS = 5;
const DEFAULT_MAGPIE_WEB_URL = "http://127.0.0.1:3430";
const DEFAULT_MAGPIE_BIN = "~/.local/bin/magpie";
const DEFAULT_TIMEOUT_MS = 5000;

const DEFAULT_LLM_CONFIG = LlmConfigSchema.parse({});
const DEFAULT_FALLBACK_PRICING = LlmFallbackPricingSchema.parse({});
const DEFAULT_LIVE_AGENTS: readonly string[] = [
  expectedMagpieAgentName(DEFAULT_LLM_CONFIG.user_agent),
  expectedMagpieAgentName(DEFAULT_LLM_CONFIG.swarm_user_agent),
  "python-httpx"
];
const DEFAULT_SHADOW_AGENT = expectedMagpieAgentName(DEFAULT_LLM_CONFIG.shadow_user_agent);
const UTF8_DECODER = new TextDecoder("utf-8", { fatal: false });

const ZONED_PARTS_FORMATTERS = new Map<string, Intl.DateTimeFormat>();
const LOCAL_HOUR_FORMATTERS = new Map<string, Intl.DateTimeFormat>();

export type FallbackPricing = BotConfig["llm"]["fallback_pricing"];
export type UsageCostSource = "magpie_api" | "fallback";
export type UsageSourceMode = "auto" | "sqlite" | "jsonl";

export interface SqliteReadStatementLike {
  all(...params: unknown[]): unknown[];
}

export interface SqliteReadDatabaseLike {
  prepare(sql: string): SqliteReadStatementLike;
}

export interface DailyUsageStats {
  calls: number;
  chatCalls: number;
  ocrCalls: number;
  inUncached: number;
  cacheRead: number;
  cacheWrite: number;
  outTotal: number;
  reasoning: number;
  msSum: number;
  avgSec: number;
  hourlyCalls: number[];
  costUsd: number;
  fallbackCostUsd: number;
  botWeighted: number;
  allDayWeighted: number;
}

export interface DailyUsageSummaryData {
  date: string;
  calls: number;
  chatCalls: number;
  ocrCalls: number;
  inUncached: number;
  cacheRead: number;
  cacheWrite: number;
  outTotal: number;
  reasoning: number;
  approxReadChars: number;
  approxOutChars: number;
  cacheHitPct: number;
  avgSec: number;
  hourlyCalls: number[];
  costUsd: number;
  costCny: number;
  costSource: UsageCostSource;
  costAnalogy: string;
  readAnalogy: string;
}

export type TokenDailyCardPayload = {
  date: string;
  bot_name: string;
  schedule_time: string;
  calls: number;
  chat_calls: number;
  ocr_calls: number;
  in_total: number;
  in_uncached: number;
  cache_read: number;
  out_total: number;
  reasoning: number;
  approx_read_chars: number;
  approx_out_chars: number;
  read_wan: string;
  out_wan: string;
  cache_hit_pct: number;
  avg_sec: number;
  cost_cny: number;
  cost_display: string;
  cost_usd: number;
  cost_source: "实时计价" | "估算";
  cost_analogy: string;
  read_analogy: string;
  hourly_calls: number[];
  peak_hour: string;
  peak_calls: number;
};

export interface LoadJsonlOptions {
  agentFilters?: readonly string[] | undefined;
  excludeAgents?: readonly string[] | undefined;
  pricing?: FallbackPricing | undefined;
  holidays?: ReadonlySet<string> | undefined;
}

export type FetchLike = (url: string, init?: RequestInit) => Promise<Response>;

export interface FetchMagpieCostOptions {
  todayDate: string;
  magpieWebUrl?: string | undefined;
  magpieBin?: string | undefined;
  agentFilters?: readonly string[] | undefined;
  excludeAgents?: readonly string[] | undefined;
  timeoutMs?: number | undefined;
  botRatio?: number | undefined;
  authUrl?: string | undefined;
  fetchFn?: FetchLike | undefined;
  discoverAuthUrlFn?: (() => Promise<string | null>) | undefined;
}

export interface BuildDailyUsageReportOptions {
  config: BotConfig;
  db?: SqliteReadDatabaseLike | undefined;
  tzName?: string | undefined;
  nowSec?: number | undefined;
  holidays?: ReadonlySet<string> | undefined;
  source?: UsageSourceMode | undefined;
  authUrl?: string | undefined;
  agentFilters?: readonly string[] | undefined;
  excludeAgents?: readonly string[] | undefined;
  fetchFn?: FetchLike | undefined;
  discoverAuthUrlFn?: (() => Promise<string | null>) | undefined;
}

function roundTo(value: number, digits: number): number {
  const safe = Number.isFinite(value) ? value : 0;
  const factor = 10 ** digits;
  const rounded = Math.round(safe * factor) / factor;
  return Object.is(rounded, -0) ? 0 : rounded;
}

function safeInt(value: unknown): number {
  if (typeof value === "boolean" || value === null || value === undefined) {
    return 0;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) ? Math.trunc(value) : 0;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (!trimmed) {
      return 0;
    }
    const parsed = Number(trimmed);
    return Number.isFinite(parsed) ? Math.trunc(parsed) : 0;
  }
  return 0;
}

function parseNonNegativeFinite(value: unknown): number | null {
  if (typeof value === "boolean" || value === null || value === undefined) {
    return null;
  }
  const num =
    typeof value === "number"
      ? value
      : typeof value === "string" && value.trim().length > 0
        ? Number(value.trim())
        : Number.NaN;
  if (!Number.isFinite(num) || num < 0) {
    return null;
  }
  return num;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isTruthyPart(value: unknown): boolean {
  if (value === null || value === undefined || value === false) {
    return false;
  }
  if (typeof value === "boolean") {
    return value;
  }
  if (typeof value === "number") {
    return Number.isFinite(value) && value !== 0;
  }
  if (typeof value === "string") {
    return value.length > 0;
  }
  if (Array.isArray(value)) {
    return value.length > 0;
  }
  if (typeof value === "object") {
    return Object.keys(value).length > 0;
  }
  return false;
}

function scrubBillText(text: string): string {
  return redactSensitiveLeaks(text, { stripModelNames: true });
}

function expandHomePath(rawPath: string): string {
  if (rawPath === "~") {
    return homedir();
  }
  if (rawPath.startsWith("~/") || rawPath.startsWith("~\\")) {
    return resolve(homedir(), rawPath.slice(2));
  }
  return resolve(rawPath);
}

function createEmptyStats(): DailyUsageStats {
  return {
    calls: 0,
    chatCalls: 0,
    ocrCalls: 0,
    inUncached: 0,
    cacheRead: 0,
    cacheWrite: 0,
    outTotal: 0,
    reasoning: 0,
    msSum: 0,
    avgSec: 0,
    hourlyCalls: Array.from({ length: 24 }, () => 0),
    costUsd: 0,
    fallbackCostUsd: 0,
    botWeighted: 0,
    allDayWeighted: 0
  };
}

function weightedTokens(inUncached: number, cacheRead: number, outTotal: number): number {
  return inUncached * 0.2 + cacheRead * 0.02 + outTotal * 0.3;
}

function normalizeAgentSet(agents: readonly string[]): Set<string> {
  const out = new Set<string>();
  for (const raw of agents) {
    const normalized = expectedMagpieAgentName(raw);
    if (normalized.length > 0) {
      out.add(normalized);
    }
  }
  return out;
}

function parseCalendarDateParts(targetDate: string): { year: number; month: number; day: number } {
  const text = targetDate.trim();
  const match = DATE_ONLY_RE.exec(text);
  if (!match) {
    throw new Error(`Invalid date (expected YYYY-MM-DD): ${text}`);
  }
  const year = Number(match[1]);
  const month = Number(match[2]);
  const day = Number(match[3]);
  const utc = new Date(Date.UTC(year, month - 1, day));
  if (
    utc.getUTCFullYear() !== year ||
    utc.getUTCMonth() !== month - 1 ||
    utc.getUTCDate() !== day
  ) {
    throw new Error(`Invalid calendar date: ${text}`);
  }
  return { year, month, day };
}

function nextCalendarDate(targetDate: string): string {
  const { year, month, day } = parseCalendarDateParts(targetDate);
  const next = new Date(Date.UTC(year, month - 1, day + 1));
  const y = String(next.getUTCFullYear()).padStart(4, "0");
  const m = String(next.getUTCMonth() + 1).padStart(2, "0");
  const d = String(next.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${d}`;
}

function getZonedPartsFormatter(tzName: string): Intl.DateTimeFormat {
  let formatter = ZONED_PARTS_FORMATTERS.get(tzName);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tzName,
      year: "numeric",
      month: "2-digit",
      day: "2-digit",
      hour: "2-digit",
      minute: "2-digit",
      second: "2-digit",
      hour12: false
    });
    if (ZONED_PARTS_FORMATTERS.size >= MAX_FORMATTER_CACHE) {
      ZONED_PARTS_FORMATTERS.clear();
    }
    ZONED_PARTS_FORMATTERS.set(tzName, formatter);
  }
  return formatter;
}

function getLocalHourFormatter(tzName: string): Intl.DateTimeFormat {
  let formatter = LOCAL_HOUR_FORMATTERS.get(tzName);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat("en-US", {
      timeZone: tzName,
      hour: "2-digit",
      hour12: false
    });
    if (LOCAL_HOUR_FORMATTERS.size >= MAX_FORMATTER_CACHE) {
      LOCAL_HOUR_FORMATTERS.clear();
    }
    LOCAL_HOUR_FORMATTERS.set(tzName, formatter);
  }
  return formatter;
}

function getTzOffsetSec(tsSec: number, tzName: string): number {
  const wholeSec = Math.floor(tsSec);
  const parts = getZonedPartsFormatter(tzName).formatToParts(new Date(wholeSec * 1000));
  let year = 1970;
  let month = 1;
  let day = 1;
  let hour = 0;
  let minute = 0;
  let second = 0;
  for (const part of parts) {
    switch (part.type) {
      case "year":
        year = Number.parseInt(part.value, 10);
        break;
      case "month":
        month = Number.parseInt(part.value, 10);
        break;
      case "day":
        day = Number.parseInt(part.value, 10);
        break;
      case "hour": {
        const parsed = Number.parseInt(part.value, 10);
        hour = Number.isFinite(parsed) ? parsed % 24 : 0;
        break;
      }
      case "minute":
        minute = Number.parseInt(part.value, 10);
        break;
      case "second":
        second = Number.parseInt(part.value, 10);
        break;
    }
  }
  const asUtcSec = Math.floor(Date.UTC(year, month - 1, day, hour, minute, second) / 1000);
  return asUtcSec - wholeSec;
}

function localStartOfDateSec(targetDate: string, tzName: string): number {
  const { year, month, day } = parseCalendarDateParts(targetDate);
  const utcGuessSec = Math.floor(Date.UTC(year, month - 1, day, 0, 0, 0) / 1000);

  // Fast path: fixed-point offset resolution hits exact midnight outside DST-at-midnight transitions.
  let candidate = utcGuessSec - getTzOffsetSec(utcGuessSec, tzName);
  for (let i = 0; i < 3; i += 1) {
    const next = utcGuessSec - getTzOffsetSec(candidate, tzName);
    if (next === candidate) {
      break;
    }
    candidate = next;
  }
  if (
    formatDate(candidate, tzName) === targetDate &&
    formatDate(candidate - 1, tzName) < targetDate
  ) {
    return candidate;
  }

  // Fallback: binary search for exact smallest UTC second with local date >= targetDate.
  let lo = utcGuessSec - 15 * 3600;
  let hi = utcGuessSec + 15 * 3600;
  while (lo < hi) {
    const mid = Math.floor((lo + hi) / 2);
    if (formatDate(mid, tzName) < targetDate) {
      lo = mid + 1;
    } else {
      hi = mid;
    }
  }
  return lo;
}

/** Parse Go RFC3339Nano timestamps with variable fractional digits into epoch seconds. */
export function parseUsageTs(value: string): number {
  const text = (value || "").trim();
  if (!text) {
    throw new Error("empty timestamp");
  }

  const isoMatch = ISO_TS_RE.exec(text);
  if (isoMatch) {
    const year = Number(isoMatch[1]);
    const month = Number(isoMatch[2]);
    const day = Number(isoMatch[3]);
    const hour = Number(isoMatch[4]);
    const minute = Number(isoMatch[5]);
    const second = Number(isoMatch[6]);
    const fracRaw = isoMatch[7] ?? "";
    const tzRaw = isoMatch[8] ?? "Z";

    const utcCheck = new Date(Date.UTC(year, month - 1, day, hour, minute, second));
    if (
      utcCheck.getUTCFullYear() !== year ||
      utcCheck.getUTCMonth() !== month - 1 ||
      utcCheck.getUTCDate() !== day ||
      utcCheck.getUTCHours() !== hour ||
      utcCheck.getUTCMinutes() !== minute ||
      utcCheck.getUTCSeconds() !== second
    ) {
      throw new Error(`invalid timestamp calendar value: ${text}`);
    }

    let offsetSec = 0;
    if (tzRaw !== "Z" && tzRaw !== "z") {
      const sign = tzRaw.startsWith("-") ? -1 : 1;
      const body = tzRaw.slice(1).replace(":", "");
      const tzHour = Number(body.slice(0, 2));
      const tzMinute = Number(body.slice(2, 4));
      if (tzHour > 23 || tzMinute > 59) {
        throw new Error(`invalid timezone offset: ${tzRaw}`);
      }
      offsetSec = sign * (tzHour * 3600 + tzMinute * 60);
    }

    const wholeSec = Math.floor(utcCheck.getTime() / 1000) - offsetSec;
    if (!fracRaw) {
      return wholeSec;
    }
    const fracSec = Number(`0.${fracRaw.slice(0, 6)}`);
    const candidate = wholeSec + (Number.isFinite(fracSec) ? fracSec : 0);
    // Prevent IEEE 754 rounding from pushing .999999999 across a second/midnight boundary.
    return candidate >= wholeSec + 1 ? wholeSec + 0.999999 : candidate;
  }

  const dateMatch = DATE_ONLY_RE.exec(text);
  if (dateMatch) {
    const { year, month, day } = parseCalendarDateParts(text);
    return Math.floor(Date.UTC(year, month - 1, day, 0, 0, 0) / 1000);
  }

  throw new Error(`invalid timestamp: ${text}`);
}

/** Return DST-safe UTC epoch second bounds `[startSec, endSec)` for `targetDate` in `tzName`. */
export function getDateBoundsSec(
  targetDate: string,
  tzName = "Asia/Shanghai"
): { startSec: number; endSec: number } {
  const startSec = localStartOfDateSec(targetDate, tzName);
  const endSec = localStartOfDateSec(nextCalendarDate(targetDate), tzName);
  return { startSec, endSec };
}

/** Return the local hour (0..23) for Unix epoch seconds `tsSec` in `tzName`. */
export function getLocalHour(tsSec: number, tzName = "Asia/Shanghai"): number {
  const parts = getLocalHourFormatter(tzName).formatToParts(new Date(tsSec * 1000));
  for (const part of parts) {
    if (part.type === "hour") {
      const parsed = Number.parseInt(part.value, 10);
      if (Number.isFinite(parsed)) {
        return ((parsed % 24) + 24) % 24;
      }
    }
  }
  return 0;
}

export function formatWan(chars: number): string {
  const safe = Number.isFinite(chars) ? Math.max(0, Math.round(chars)) : 0;
  if (safe >= 10000) {
    return `${(safe / 10000).toFixed(1)} 万`;
  }
  return safe.toLocaleString("en-US");
}

export function formatCny(cny: number): string {
  if (!Number.isFinite(cny) || cny <= 0) {
    return "¥0.00";
  }
  if (cny < 0.01) {
    return "< ¥0.01";
  }
  return `¥${cny.toFixed(2)}`;
}

export function costAnalogy(cny: number): string {
  const safe = Number.isFinite(cny) ? cny : 0;
  if (safe <= 0.05) {
    return "不到半颗大白兔奶糖";
  }
  if (safe <= 0.25) {
    return "约一颗大白兔奶糖";
  }
  if (safe <= 0.8) {
    return "不到半瓶矿泉水";
  }
  if (safe <= 2.0) {
    return "不到一瓶冰红茶";
  }
  if (safe <= 3.5) {
    return "约一瓶冰红茶";
  }
  if (safe <= 6.0) {
    return "约一根烤肠";
  }
  if (safe <= 15.0) {
    return "不到一杯奶茶";
  }
  return `约 ${(safe / 15.0).toFixed(1)} 杯奶茶`;
}

export function readAnalogy(chars: number): string {
  const safe = Number.isFinite(chars) ? chars : 0;
  if (safe < 3000) {
    return "相当于一篇短消息合集";
  }
  if (safe < 15000) {
    return "差不多读完一篇长文 / 课程论文";
  }
  if (safe < 60000) {
    return "差不多读完半本中篇小说";
  }
  if (safe < 160000) {
    return "差不多读完一本《小王子》/《活着》";
  }
  if (safe < 400000) {
    return "差不多读完一本《三体》第一部";
  }
  return `相当于读了约 ${(safe / 180000).toFixed(1)} 本《三体》`;
}

/** Strictly model-name-free, vendor-free, gateway-free daily usage summary. */
export class DailyUsageSummary implements DailyUsageSummaryData {
  readonly date: string;
  readonly calls: number;
  readonly chatCalls: number;
  readonly ocrCalls: number;
  readonly inUncached: number;
  readonly cacheRead: number;
  readonly cacheWrite: number;
  readonly outTotal: number;
  readonly reasoning: number;
  readonly approxReadChars: number;
  readonly approxOutChars: number;
  readonly cacheHitPct: number;
  readonly avgSec: number;
  readonly hourlyCalls: number[];
  readonly costUsd: number;
  readonly costCny: number;
  readonly costSource: UsageCostSource;
  readonly costAnalogy: string;
  readonly readAnalogy: string;

  constructor(data: DailyUsageSummaryData) {
    this.date = data.date;
    this.calls = data.calls;
    this.chatCalls = data.chatCalls;
    this.ocrCalls = data.ocrCalls;
    this.inUncached = data.inUncached;
    this.cacheRead = data.cacheRead;
    this.cacheWrite = data.cacheWrite;
    this.outTotal = data.outTotal;
    this.reasoning = data.reasoning;
    this.approxReadChars = data.approxReadChars;
    this.approxOutChars = data.approxOutChars;
    this.cacheHitPct = data.cacheHitPct;
    this.avgSec = data.avgSec;
    this.hourlyCalls = data.hourlyCalls.slice(0, 24);
    while (this.hourlyCalls.length < 24) {
      this.hourlyCalls.push(0);
    }
    this.costUsd = data.costUsd;
    this.costCny = data.costCny;
    this.costSource = data.costSource;
    this.costAnalogy = data.costAnalogy;
    this.readAnalogy = data.readAnalogy;
  }

  toCardPayload(botName = "梨🐱", scheduleTime = "23:05"): TokenDailyCardPayload {
    const hourly = Array.from({ length: 24 }, (_, idx) => {
      const value = this.hourlyCalls[idx] ?? 0;
      return Number.isFinite(value) ? Math.max(0, Math.trunc(value)) : 0;
    });
    let peakCalls = 0;
    let peakIdx = 0;
    for (let i = 0; i < hourly.length; i += 1) {
      const count = hourly[i] ?? 0;
      if (count > peakCalls) {
        peakCalls = count;
        peakIdx = i;
      }
    }
    const inTotal = this.inUncached + this.cacheRead + this.cacheWrite;
    const sourceLabel: "实时计价" | "估算" =
      this.costSource === "magpie_api" ? "实时计价" : "估算";

    return {
      date: scrubBillText(this.date),
      bot_name: scrubBillText(botName),
      schedule_time: scrubBillText(scheduleTime),
      calls: this.calls,
      chat_calls: this.chatCalls,
      ocr_calls: this.ocrCalls,
      in_total: inTotal,
      in_uncached: this.inUncached,
      cache_read: this.cacheRead,
      out_total: this.outTotal,
      reasoning: this.reasoning,
      approx_read_chars: this.approxReadChars,
      approx_out_chars: this.approxOutChars,
      read_wan: scrubBillText(formatWan(this.approxReadChars)),
      out_wan: scrubBillText(formatWan(this.approxOutChars)),
      cache_hit_pct: roundTo(this.cacheHitPct, 1),
      avg_sec: roundTo(this.avgSec, 1),
      cost_cny: roundTo(this.costCny, 2),
      cost_display: scrubBillText(formatCny(this.costCny)),
      cost_usd: roundTo(this.costUsd, 4),
      cost_source: scrubBillText(sourceLabel) as "实时计价" | "估算",
      cost_analogy: scrubBillText(this.costAnalogy),
      read_analogy: scrubBillText(this.readAnalogy),
      hourly_calls: hourly,
      peak_hour: scrubBillText(`${String(peakIdx).padStart(2, "0")}:00`),
      peak_calls: peakCalls
    };
  }
}

const SELECT_DAILY_SQLITE_USAGE_SQL = `
SELECT
  ts,
  tier,
  prompt_tokens,
  cache_read_tokens,
  uncached_input_tokens,
  output_tokens,
  reasoning_tokens,
  cost_usd,
  latency_ms
FROM llm_usage
WHERE shadow = 0 AND ts >= ? AND ts < ?
`;

/** Aggregate live (`shadow = 0`) usage rows for `targetDate` from SQLite `llm_usage`. */
export function loadDailyUsageFromSqlite(
  db: SqliteReadDatabaseLike,
  targetDate: string,
  tzName = "Asia/Shanghai",
  pricing: FallbackPricing = DEFAULT_FALLBACK_PRICING,
  holidays?: ReadonlySet<string>
): DailyUsageStats {
  const { startSec, endSec } = getDateBoundsSec(targetDate, tzName);
  const stats = createEmptyStats();
  const rows = db.prepare(SELECT_DAILY_SQLITE_USAGE_SQL).all(startSec, endSec);

  for (const rawRow of rows) {
    if (!isPlainRecord(rawRow)) {
      continue;
    }
    const ts = safeInt(rawRow.ts);
    const tier = typeof rawRow.tier === "string" ? rawRow.tier.trim().toLowerCase() : "";
    const promptTokens = Math.max(0, safeInt(rawRow.prompt_tokens));
    const cacheRead = Math.max(0, safeInt(rawRow.cache_read_tokens));
    const inUncached = Math.max(0, safeInt(rawRow.uncached_input_tokens));
    const cacheWrite = Math.max(0, promptTokens - inUncached - cacheRead);
    const outTotal = Math.max(0, safeInt(rawRow.output_tokens));
    const reasoning = Math.min(outTotal, Math.max(0, safeInt(rawRow.reasoning_tokens)));
    const ms = Math.max(0, safeInt(rawRow.latency_ms));

    stats.calls += 1;
    if (tier === "ocr") {
      stats.ocrCalls += 1;
    } else {
      stats.chatCalls += 1;
    }
    stats.inUncached += inUncached;
    stats.cacheRead += cacheRead;
    stats.cacheWrite += cacheWrite;
    stats.outTotal += outTotal;
    stats.reasoning += reasoning;
    stats.msSum += ms;

    const hour = getLocalHour(ts, tzName);
    stats.hourlyCalls[hour] = (stats.hourlyCalls[hour] ?? 0) + 1;

    const weighted = weightedTokens(inUncached, cacheRead, outTotal);
    stats.botWeighted += weighted;
    stats.allDayWeighted += weighted;

    const estimated = estimateCostUsd(
      {
        inputTokens: inUncached,
        outputTokens: outTotal,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        totalTokens: inUncached + cacheRead + cacheWrite + outTotal
      },
      pricing,
      ts * 1000,
      tzName,
      holidays
    );
    stats.fallbackCostUsd += estimated;

    const rawCost = parseNonNegativeFinite(rawRow.cost_usd);
    const hasTokens = inUncached + cacheRead + cacheWrite + outTotal > 0;
    if (rawCost !== null && rawCost > 0) {
      stats.costUsd += rawCost;
    } else if (hasTokens) {
      stats.costUsd += estimated;
    }
  }

  if (stats.calls > 0) {
    stats.avgSec = roundTo(stats.msSum / stats.calls / 1000, 1);
  }
  return stats;
}

/** Read and aggregate live agent stats for `targetDate` from a Magpie `usage.jsonl` log. */
export function loadDailyUsageFromJsonl(
  filePath: string,
  targetDate: string,
  tzName = "Asia/Shanghai",
  options?: LoadJsonlOptions
): DailyUsageStats {
  const { startSec, endSec } = getDateBoundsSec(targetDate, tzName);
  const includeSet = normalizeAgentSet(options?.agentFilters ?? DEFAULT_LIVE_AGENTS);
  const excludeSet = normalizeAgentSet(options?.excludeAgents ?? [DEFAULT_SHADOW_AGENT]);
  const pricing = options?.pricing ?? DEFAULT_FALLBACK_PRICING;
  const holidays = options?.holidays;
  const stats = createEmptyStats();

  const resolvedPath = expandHomePath(filePath);
  try {
    if (!statSync(resolvedPath).isFile()) {
      return stats;
    }
  } catch {
    return stats;
  }

  const processLine = (lineBuf: Buffer): void => {
    const line = UTF8_DECODER.decode(lineBuf).trim();
    if (!line) {
      return;
    }
    let raw: unknown;
    try {
      raw = JSON.parse(line);
    } catch {
      return;
    }
    if (!isPlainRecord(raw)) {
      return;
    }
    if (raw.kind === "model_list") {
      return;
    }
    const ep = typeof raw.ep === "string" ? raw.ep.trim() : "";
    if (ep.startsWith("GET ")) {
      return;
    }
    const tRaw = typeof raw.t === "string" ? raw.t.trim() : "";
    if (!tRaw) {
      return;
    }
    let ts: number;
    try {
      ts = parseUsageTs(tRaw);
    } catch {
      return;
    }
    if (ts < startSec || ts >= endSec) {
      return;
    }

    const inUncached = Math.max(0, safeInt(raw.in));
    const cacheRead = Math.max(0, safeInt(raw.cache_read));
    const cacheWrite = Math.max(0, safeInt(raw.cache_write));
    const outTotal = Math.max(0, safeInt(raw.out));
    const reasoning = Math.min(outTotal, Math.max(0, safeInt(raw.reasoning)));
    const ms = Math.max(0, safeInt(raw.ms));
    const weighted = weightedTokens(inUncached, cacheRead, outTotal);
    stats.allDayWeighted += weighted;

    const agentRaw = typeof raw.agent === "string" ? raw.agent.trim() : "";
    const agent = expectedMagpieAgentName(agentRaw);
    if (!agent || excludeSet.has(agent) || !includeSet.has(agent)) {
      return;
    }

    stats.calls += 1;
    const upParts = raw.up_parts;
    const isOcr =
      isPlainRecord(upParts) &&
      isTruthyPart(upParts.images) &&
      !isTruthyPart(upParts.system) &&
      !isTruthyPart(upParts.tools);
    if (isOcr) {
      stats.ocrCalls += 1;
    } else {
      stats.chatCalls += 1;
    }

    stats.inUncached += inUncached;
    stats.cacheRead += cacheRead;
    stats.cacheWrite += cacheWrite;
    stats.outTotal += outTotal;
    stats.reasoning += reasoning;
    stats.msSum += ms;
    const hour = getLocalHour(ts, tzName);
    stats.hourlyCalls[hour] = (stats.hourlyCalls[hour] ?? 0) + 1;
    stats.botWeighted += weighted;

    const entryCost = estimateCostUsd(
      {
        inputTokens: inUncached,
        outputTokens: outTotal,
        cacheReadTokens: cacheRead,
        cacheWriteTokens: cacheWrite,
        reasoningTokens: reasoning,
        totalTokens: inUncached + cacheRead + cacheWrite + outTotal
      },
      pricing,
      ts * 1000,
      tzName,
      holidays
    );
    stats.fallbackCostUsd += entryCost;
    stats.costUsd += entryCost;
  };

  let fd: number | undefined;
  try {
    fd = openSync(resolvedPath, "r");
    const chunk = Buffer.allocUnsafe(READ_CHUNK_BYTES);
    let remainder: Buffer = Buffer.alloc(0);

    for (;;) {
      const bytesRead = readSync(fd, chunk, 0, chunk.length, null);
      if (bytesRead === 0) {
        break;
      }
      const data =
        remainder.length > 0
          ? Buffer.concat([remainder, chunk.subarray(0, bytesRead)])
          : chunk.subarray(0, bytesRead);
      let offset = 0;
      for (;;) {
        const nlIdx = data.indexOf(0x0a, offset);
        if (nlIdx === -1) {
          break;
        }
        processLine(data.subarray(offset, nlIdx));
        offset = nlIdx + 1;
      }
      remainder = offset < data.length ? Buffer.from(data.subarray(offset)) : Buffer.alloc(0);
    }
    if (remainder.length > 0) {
      processLine(remainder);
    }
  } catch {
    // Return partial or empty stats cleanly without surfacing paths or sensitive content.
  } finally {
    if (fd !== undefined) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors on read-only descriptor.
      }
    }
  }

  if (stats.calls > 0) {
    stats.avgSec = roundTo(stats.msSum / stats.calls / 1000, 1);
  }
  return stats;
}

function getOrigin(url: string): string | null {
  try {
    const parsed = new URL(url);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") {
      return null;
    }
    return parsed.origin.toLowerCase();
  } catch {
    return null;
  }
}

function discoverMagpieAuthUrl(
  magpieBin: string,
  targetOrigin: string,
  timeoutMs: number
): Promise<string | null> {
  const binPath = expandHomePath(magpieBin);
  return new Promise((resolvePromise) => {
    execFile(
      binPath,
      ["daemon", "web"],
      {
        shell: false,
        timeout: timeoutMs,
        windowsHide: true,
        maxBuffer: 256 * 1024
      },
      (error, stdout, stderr) => {
        if (error) {
          resolvePromise(null);
          return;
        }
        const combined = `${stdout ?? ""}\n${stderr ?? ""}`;
        AUTH_URL_RE.lastIndex = 0;
        let match: RegExpExecArray | null;
        while ((match = AUTH_URL_RE.exec(combined)) !== null) {
          const candidate = match[0];
          if (getOrigin(candidate) === targetOrigin) {
            resolvePromise(candidate);
            return;
          }
        }
        resolvePromise(null);
      }
    );
  });
}

function collectResponseCookies(response: Response, jar: Map<string, string>): void {
  const headers = response.headers;
  let setCookies: string[] = [];
  if (typeof headers.getSetCookie === "function") {
    setCookies = headers.getSetCookie();
  } else {
    const single = headers.get("set-cookie");
    if (single) {
      setCookies = [single];
    }
  }
  for (const raw of setCookies) {
    const pair = raw.split(";", 1)[0]?.trim() ?? "";
    const eqIdx = pair.indexOf("=");
    if (eqIdx <= 0) {
      continue;
    }
    const name = pair.slice(0, eqIdx).trim();
    const value = pair.slice(eqIdx + 1).trim();
    if (name) {
      jar.set(name, value);
    }
  }
}

function buildCookieHeader(jar: Map<string, string>): string | undefined {
  if (jar.size === 0) {
    return undefined;
  }
  return Array.from(jar.entries())
    .map(([k, v]) => `${k}=${v}`)
    .join("; ");
}

async function fetchWithTimeout(
  fetchFn: FetchLike,
  url: string,
  timeoutMs: number,
  init: RequestInit
): Promise<Response> {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetchFn(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

async function signInAndCollectCookies(
  fetchFn: FetchLike,
  loginUrl: string,
  targetOrigin: string,
  timeoutMs: number
): Promise<Map<string, string> | null> {
  const jar = new Map<string, string>();
  let currentUrl = loginUrl;

  for (let hop = 0; hop <= MAX_LOGIN_REDIRECTS; hop += 1) {
    if (getOrigin(currentUrl) !== targetOrigin) {
      return null;
    }
    const headers: Record<string, string> = {};
    const cookieHeader = buildCookieHeader(jar);
    if (cookieHeader) {
      headers.cookie = cookieHeader;
    }
    const resp = await fetchWithTimeout(fetchFn, currentUrl, timeoutMs, {
      method: "GET",
      redirect: "manual",
      headers
    });
    collectResponseCookies(resp, jar);

    if (resp.status >= 300 && resp.status < 400) {
      const location = resp.headers.get("location");
      if (!location) {
        return null;
      }
      let nextUrl: string;
      try {
        nextUrl = new URL(location, currentUrl).toString();
      } catch {
        return null;
      }
      if (getOrigin(nextUrl) !== targetOrigin) {
        return null;
      }
      currentUrl = nextUrl;
      continue;
    }
    if (resp.status >= 400) {
      return null;
    }
    return jar;
  }

  return null;
}

type AgentAggregateResult =
  | { status: "ok"; cost: number; count: number }
  | { status: "unpriced" }
  | { status: "invalid_cost" }
  | { status: "missing" };

function aggregateMatchedAgents(
  data: Record<string, unknown>,
  includeSet: Set<string>,
  excludeSet: Set<string>
): AgentAggregateResult {
  const agents = data.agents;
  if (!Array.isArray(agents)) {
    return { status: "missing" };
  }
  let totalCost = 0;
  let matchedCount = 0;

  for (const item of agents) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const rawId = typeof item.id === "string" ? item.id.trim() : "";
    const id = expectedMagpieAgentName(rawId);
    if (!id || excludeSet.has(id) || !includeSet.has(id)) {
      continue;
    }
    if (safeInt(item.unpriced) > 0) {
      return { status: "unpriced" };
    }
    const cost = parseNonNegativeFinite(item.cost);
    if (cost === null) {
      return { status: "invalid_cost" };
    }
    totalCost += cost;
    matchedCount += 1;
  }

  if (matchedCount === 0) {
    return { status: "missing" };
  }
  return { status: "ok", cost: totalCost, count: matchedCount };
}

async function fetchJsonWithCookies(
  fetchFn: FetchLike,
  url: string,
  jar: Map<string, string>,
  timeoutMs: number
): Promise<Record<string, unknown> | null> {
  const headers: Record<string, string> = {};
  const cookieHeader = buildCookieHeader(jar);
  if (cookieHeader) {
    headers.cookie = cookieHeader;
  }
  const resp = await fetchWithTimeout(fetchFn, url, timeoutMs, {
    method: "GET",
    headers
  });
  if (resp.status !== 200) {
    return null;
  }
  const data: unknown = await resp.json();
  return isPlainRecord(data) ? data : null;
}

/**
 * Query local Magpie billing API for exact multi-agent or 7d proportional USD cost.
 * Never logs `authUrl` or any `?k=...` query token.
 */
export async function fetchMagpieApiCostUsd(
  targetDate: string,
  opts: FetchMagpieCostOptions
): Promise<number | null> {
  const baseUrl = (opts.magpieWebUrl ?? DEFAULT_MAGPIE_WEB_URL).replace(/\/+$/, "");
  const targetOrigin = getOrigin(baseUrl);
  if (!targetOrigin) {
    return null;
  }
  const timeoutMs =
    typeof opts.timeoutMs === "number" && Number.isFinite(opts.timeoutMs) && opts.timeoutMs > 0
      ? opts.timeoutMs
      : DEFAULT_TIMEOUT_MS;
  const fetchFn: FetchLike = opts.fetchFn ?? ((url, init) => fetch(url, init));
  const includeSet = normalizeAgentSet(opts.agentFilters ?? DEFAULT_LIVE_AGENTS);
  const excludeSet = normalizeAgentSet(opts.excludeAgents ?? [DEFAULT_SHADOW_AGENT]);
  if (includeSet.size === 0) {
    return null;
  }

  try {
    let loginUrl = opts.authUrl?.trim() ?? "";
    if (!loginUrl) {
      const discovered = opts.discoverAuthUrlFn
        ? await opts.discoverAuthUrlFn()
        : await discoverMagpieAuthUrl(
            opts.magpieBin ?? DEFAULT_MAGPIE_BIN,
            targetOrigin,
            timeoutMs
          );
      if (!discovered) {
        return null;
      }
      loginUrl = discovered.trim();
    }
    if (getOrigin(loginUrl) !== targetOrigin) {
      return null;
    }

    const jar = await signInAndCollectCookies(fetchFn, loginUrl, targetOrigin, timeoutMs);
    if (!jar) {
      return null;
    }

    if (targetDate === opts.todayDate) {
      const dataToday = await fetchJsonWithCookies(
        fetchFn,
        `${baseUrl}/api/usage?period=today`,
        jar,
        timeoutMs
      );
      if (!dataToday) {
        return null;
      }
      const agg = aggregateMatchedAgents(dataToday, includeSet, excludeSet);
      if (agg.status === "ok") {
        return agg.cost;
      }
      if (agg.status === "unpriced" || agg.status === "invalid_cost") {
        return null;
      }
      if (safeInt(dataToday.calls) === 0) {
        return 0;
      }
      return null;
    }

    const data7d = await fetchJsonWithCookies(
      fetchFn,
      `${baseUrl}/api/usage?period=7d`,
      jar,
      timeoutMs
    );
    if (!data7d || !Array.isArray(data7d.series)) {
      return null;
    }

    let dayEntry: Record<string, unknown> | null = null;
    const activeDates = new Set<string>();
    for (const item of data7d.series) {
      if (!isPlainRecord(item)) {
        continue;
      }
      const dateStr = typeof item.time === "string" ? item.time.slice(0, 10) : "";
      if (safeInt(item.calls) > 0 && dateStr) {
        activeDates.add(dateStr);
      }
      if (dateStr === targetDate) {
        dayEntry = item;
      }
    }
    if (!dayEntry || safeInt(dayEntry.unpriced) > 0) {
      return null;
    }

    const onlyTargetAndToday =
      activeDates.size > 0 &&
      Array.from(activeDates).every((d) => d === targetDate || d === opts.todayDate);
    if (onlyTargetAndToday) {
      const agg7d = aggregateMatchedAgents(data7d, includeSet, excludeSet);
      if (agg7d.status === "unpriced" || agg7d.status === "invalid_cost") {
        return null;
      }
      if (agg7d.status === "ok") {
        const dataToday = await fetchJsonWithCookies(
          fetchFn,
          `${baseUrl}/api/usage?period=today`,
          jar,
          timeoutMs
        );
        if (dataToday) {
          const aggToday = aggregateMatchedAgents(dataToday, includeSet, excludeSet);
          if (aggToday.status === "unpriced" || aggToday.status === "invalid_cost") {
            return null;
          }
          const todayCost = aggToday.status === "ok" ? aggToday.cost : 0;
          return Math.max(0, agg7d.cost - todayCost);
        }
      }
    }

    const rawRatio = opts.botRatio ?? 1;
    const clampedRatio = Number.isFinite(rawRatio) ? Math.max(0, Math.min(1, rawRatio)) : 1;
    const dayCost = parseNonNegativeFinite(dayEntry.cost);
    if (dayCost === null) {
      return null;
    }
    return Math.max(0, dayCost * clampedRatio);
  } catch {
    return null;
  }
}

/** Build a model-name-free daily usage report using JSONL (+ Magpie API) with SQLite fallback. */
export async function buildDailyUsageReport(
  targetDate: string,
  opts: BuildDailyUsageReportOptions
): Promise<DailyUsageSummary> {
  const tzName = opts.tzName ?? opts.config.limits.timezone ?? "Asia/Shanghai";
  const nowSec = opts.nowSec ?? Math.floor(Date.now() / 1000);
  const todayDate = formatDate(nowSec, tzName);
  const pricing = opts.config.llm.fallback_pricing;
  const source: UsageSourceMode = opts.source ?? "auto";

  const agentFilters = opts.agentFilters ?? [
    expectedMagpieAgentName(opts.config.llm.user_agent),
    expectedMagpieAgentName(opts.config.llm.swarm_user_agent),
    "python-httpx"
  ];
  const excludeAgents = opts.excludeAgents ?? [
    expectedMagpieAgentName(opts.config.llm.shadow_user_agent)
  ];

  let stats: DailyUsageStats = createEmptyStats();
  let costUsd = 0;
  let costSource: UsageCostSource = "fallback";

  const shouldTryJsonl = source === "auto" || source === "jsonl";
  let usedJsonl = false;

  if (shouldTryJsonl) {
    const jsonlStats = loadDailyUsageFromJsonl(
      opts.config.schedule.magpie_usage_path,
      targetDate,
      tzName,
      {
        agentFilters,
        excludeAgents,
        pricing,
        holidays: opts.holidays
      }
    );
    if (source === "jsonl" || jsonlStats.calls > 0) {
      usedJsonl = true;
      stats = jsonlStats;
      if (jsonlStats.calls > 0) {
        const botRatio =
          jsonlStats.allDayWeighted > 0 ? jsonlStats.botWeighted / jsonlStats.allDayWeighted : 1;
        const apiCostUsd = await fetchMagpieApiCostUsd(targetDate, {
          todayDate,
          magpieWebUrl: opts.config.schedule.magpie_web_url,
          magpieBin: opts.config.schedule.magpie_bin,
          agentFilters,
          excludeAgents,
          botRatio,
          authUrl: opts.authUrl,
          fetchFn: opts.fetchFn,
          discoverAuthUrlFn: opts.discoverAuthUrlFn
        });
        if (apiCostUsd !== null) {
          costUsd = apiCostUsd;
          costSource = "magpie_api";
        } else {
          costUsd = jsonlStats.fallbackCostUsd;
          costSource = "fallback";
        }
      }
    }
  }

  if (!usedJsonl && (source === "sqlite" || source === "auto")) {
    if (opts.db) {
      stats = loadDailyUsageFromSqlite(opts.db, targetDate, tzName, pricing, opts.holidays);
      costUsd = stats.costUsd;
      costSource = "fallback";
    }
  }

  const safeCostUsd = Number.isFinite(costUsd) && costUsd > 0 ? costUsd : 0;
  const costCny = safeCostUsd * opts.config.schedule.usd_to_cny;
  const inTotal = stats.inUncached + stats.cacheRead + stats.cacheWrite;
  const approxReadChars = Math.round(inTotal * CHARS_PER_TOKEN);
  const approxOutChars = Math.round(stats.outTotal * CHARS_PER_TOKEN);
  const cacheDenom = stats.inUncached + stats.cacheRead;
  const cacheHitPct = cacheDenom > 0 ? roundTo((stats.cacheRead / cacheDenom) * 100, 1) : 0;

  return new DailyUsageSummary({
    date: targetDate,
    calls: stats.calls,
    chatCalls: stats.chatCalls,
    ocrCalls: stats.ocrCalls,
    inUncached: stats.inUncached,
    cacheRead: stats.cacheRead,
    cacheWrite: stats.cacheWrite,
    outTotal: stats.outTotal,
    reasoning: stats.reasoning,
    approxReadChars,
    approxOutChars,
    cacheHitPct,
    avgSec: stats.avgSec,
    hourlyCalls: stats.hourlyCalls,
    costUsd: safeCostUsd,
    costCny,
    costSource,
    costAnalogy: costAnalogy(costCny),
    readAnalogy: readAnalogy(approxReadChars)
  });
}
