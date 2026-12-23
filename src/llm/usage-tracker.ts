import type { BotConfig } from "../config.js";
import { expectedMagpieAgentName, type LlmTier } from "./compat.js";
import { formatDate } from "./text.js";

export interface UsageMetrics {
  /** Uncached prompt tokens (prompt_tokens - cacheReadTokens for OpenAI format). */
  inputTokens: number;
  /** Completion tokens (includes reasoningTokens). */
  outputTokens: number;
  /** Cache hit tokens read from prompt cache. */
  cacheReadTokens: number;
  /** Cache write tokens if reported by provider. */
  cacheWriteTokens: number;
  /** Reasoning/thinking tokens subset of outputTokens. */
  reasoningTokens: number;
  /** Total tokens (input + cacheRead + cacheWrite + output). */
  totalTokens: number;
}

export interface UsageRecord {
  tsMs: number;
  tier: LlmTier;
  model: string;
  userAgent: string;
  agent: string;
  groupId?: string | undefined;
  shadow: boolean;
  latencyMs: number;
  ok: boolean;
  errorCode?: string | undefined;
  metrics: UsageMetrics;
  costUsd: number;
  isPeak: boolean;
  thinkingEnabled: boolean;
  hasImages: boolean;
}

export interface UsageSink {
  record(entry: UsageRecord): void;
}

export interface SqliteStatementLike {
  run(...params: unknown[]): unknown;
}

export interface SqliteDatabaseLike {
  prepare(sql: string): SqliteStatementLike;
}

function asNonNegativeInt(value: unknown): number | undefined {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return undefined;
  }
  return Math.max(0, Math.floor(value));
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
  if (typeof value !== "object" || value === null || Array.isArray(value)) {
    return undefined;
  }
  return value as Record<string, unknown>;
}

/**
 * Extract normalized token usage from Magpie/Volcengine, DeepSeek, OpenAI, or pi-ai payloads.
 * Phase 0 probe verified Magpie/Volcengine puts cache hits in `prompt_tokens_details.cached_tokens`
 * while leaving `prompt_cache_hit_tokens` as `null`.
 */
export function extractUsageMetrics(rawUsage: unknown): UsageMetrics {
  const usage = asRecord(rawUsage);
  if (!usage) {
    return {
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      reasoningTokens: 0,
      totalTokens: 0
    };
  }

  const promptDetails = asRecord(usage.prompt_tokens_details);
  const completionDetails = asRecord(usage.completion_tokens_details);

  const cacheReadTokens =
    asNonNegativeInt(promptDetails?.cached_tokens) ??
    asNonNegativeInt(usage.prompt_cache_hit_tokens) ??
    asNonNegativeInt(usage.cached_tokens) ??
    asNonNegativeInt(usage.cacheRead) ??
    0;

  const cacheWriteTokens =
    asNonNegativeInt(usage.cache_creation_input_tokens) ??
    asNonNegativeInt(usage.cacheWrite) ??
    0;

  const promptTokens = asNonNegativeInt(usage.prompt_tokens);
  const piInputTokens = asNonNegativeInt(usage.input);
  const inputTokens =
    promptTokens !== undefined
      ? Math.max(0, promptTokens - cacheReadTokens)
      : (piInputTokens ?? 0);

  const outputTokens =
    asNonNegativeInt(usage.completion_tokens) ??
    asNonNegativeInt(usage.output) ??
    0;

  const rawReasoning =
    asNonNegativeInt(completionDetails?.reasoning_tokens) ??
    asNonNegativeInt(usage.reasoning_tokens) ??
    asNonNegativeInt(usage.reasoning) ??
    0;
  const reasoningTokens = Math.min(outputTokens, rawReasoning);

  const explicitTotal =
    asNonNegativeInt(usage.total_tokens) ?? asNonNegativeInt(usage.totalTokens);
  const computedTotal = inputTokens + cacheReadTokens + cacheWriteTokens + outputTokens;

  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens: explicitTotal !== undefined ? Math.max(explicitTotal, computedTotal) : computedTotal
  };
}

const WEEKDAY_WORKDAYS = new Set(["Mon", "Tue", "Wed", "Thu", "Fri"]);

/**
 * Determine whether `tsMs` falls inside China workday peak billing windows:
 * Mon–Fri 09:00–12:00 and 14:00–18:00 in `tz` (default `Asia/Shanghai`).
 * Pass `holidays` (YYYY-MM-DD set) when statutory holiday overrides are available.
 */
export function isChinaWorkdayPeak(
  tsMs: number,
  tz = "Asia/Shanghai",
  holidays?: ReadonlySet<string>
): boolean {
  const date = new Date(tsMs);
  if (holidays && holidays.has(formatDate(Math.floor(tsMs / 1000), tz))) {
    return false;
  }
  const parts = new Intl.DateTimeFormat("en-US", {
    timeZone: tz,
    weekday: "short",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false
  }).formatToParts(date);

  let weekday = "";
  let hour = 0;
  let minute = 0;
  for (const part of parts) {
    if (part.type === "weekday") {
      weekday = part.value;
    } else if (part.type === "hour") {
      const parsed = Number.parseInt(part.value, 10);
      hour = Number.isFinite(parsed) ? parsed % 24 : 0;
    } else if (part.type === "minute") {
      const parsed = Number.parseInt(part.value, 10);
      minute = Number.isFinite(parsed) ? parsed : 0;
    }
  }

  if (!WEEKDAY_WORKDAYS.has(weekday)) {
    return false;
  }
  const minuteOfDay = hour * 60 + minute;
  return (minuteOfDay >= 9 * 60 && minuteOfDay < 12 * 60) ||
    (minuteOfDay >= 14 * 60 && minuteOfDay < 18 * 60);
}

/** Estimate USD cost using the 6-price off-peak vs peak fallback schedule. */
export function estimateCostUsd(
  metrics: UsageMetrics,
  pricing: BotConfig["llm"]["fallback_pricing"],
  tsMs: number,
  tz = "Asia/Shanghai",
  holidays?: ReadonlySet<string>
): number {
  const rates = isChinaWorkdayPeak(tsMs, tz, holidays) ? pricing.peak : pricing.off_peak;
  const cost =
    (Math.max(0, metrics.inputTokens) / 1_000_000) * rates.input_per_m_usd +
    (Math.max(0, metrics.cacheReadTokens) / 1_000_000) * rates.cache_read_per_m_usd +
    (Math.max(0, metrics.outputTokens) / 1_000_000) * rates.output_per_m_usd;
  return Number.isFinite(cost) && cost >= 0 ? cost : 0;
}

/** In-memory usage sink for tests and diagnostics. */
export class InMemoryUsageSink implements UsageSink {
  private readonly entries: UsageRecord[] = [];

  record(entry: UsageRecord): void {
    this.entries.push(entry);
  }

  getRecords(): readonly UsageRecord[] {
    return this.entries;
  }

  clear(): void {
    this.entries.length = 0;
  }
}

const INSERT_USAGE_SQL = `
INSERT INTO llm_usage (
  ts,
  tier,
  model,
  group_id,
  prompt_tokens,
  cache_read_tokens,
  uncached_input_tokens,
  output_tokens,
  reasoning_tokens,
  cost_usd,
  is_peak,
  latency_ms,
  ok,
  error,
  shadow,
  user_agent
) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
`;

/** SQLite usage sink aligned with migration 001_m1_core `llm_usage` schema. */
export class SqliteUsageSink implements UsageSink {
  private readonly insertStmt: SqliteStatementLike;

  constructor(db: SqliteDatabaseLike) {
    this.insertStmt = db.prepare(INSERT_USAGE_SQL);
  }

  record(entry: UsageRecord): void {
    const promptTokens =
      entry.metrics.inputTokens +
      entry.metrics.cacheReadTokens +
      entry.metrics.cacheWriteTokens;
    this.insertStmt.run(
      Math.floor(entry.tsMs / 1000),
      entry.tier,
      entry.model,
      entry.groupId ?? null,
      promptTokens,
      entry.metrics.cacheReadTokens,
      entry.metrics.inputTokens,
      entry.metrics.outputTokens,
      entry.metrics.reasoningTokens,
      entry.costUsd,
      entry.isPeak ? 1 : 0,
      Math.max(0, Math.round(entry.latencyMs)),
      entry.ok ? 1 : 0,
      entry.errorCode ?? null,
      entry.shadow ? 1 : 0,
      entry.userAgent || expectedMagpieAgentName(entry.agent)
    );
  }
}

export interface DailyQuotaTrackerOptions {
  tz?: string | undefined;
  /** Clock returning Unix epoch milliseconds (e.g. `Date.now`), NOT seconds. */
  clock?: (() => number) | undefined;
}

/**
 * Enforces `daily_call_cap` per calendar day in `tz` (default Asia/Shanghai).
 * Shadow calls are tracked separately and NEVER consume live quota.
 */
export class DailyQuotaTracker {
  private readonly cap: number;
  private readonly tz: string;
  private readonly clock: () => number;
  private dayKey = "";
  private liveUsed = 0;
  private shadowUsed = 0;

  constructor(cap: number, opts?: DailyQuotaTrackerOptions) {
    this.cap = cap;
    this.tz = opts?.tz ?? "Asia/Shanghai";
    this.clock = opts?.clock ?? Date.now;
  }

  private rollDay(nowMs: number): void {
    const day = formatDate(Math.floor(nowMs / 1000), this.tz);
    if (day !== this.dayKey) {
      this.dayKey = day;
      this.liveUsed = 0;
      this.shadowUsed = 0;
    }
  }

  canConsume(shadow = false): boolean {
    this.rollDay(this.clock());
    if (shadow || this.cap <= 0) {
      return true;
    }
    return this.liveUsed < this.cap;
  }

  /** Atomically check and reserve one call unit. Returns false when live cap is reached. */
  tryConsume(shadow = false): boolean {
    this.rollDay(this.clock());
    if (shadow) {
      this.shadowUsed += 1;
      return true;
    }
    if (this.cap > 0 && this.liveUsed >= this.cap) {
      return false;
    }
    this.liveUsed += 1;
    return true;
  }

  getUsedToday(): number {
    this.rollDay(this.clock());
    return this.liveUsed;
  }

  getShadowUsedToday(): number {
    this.rollDay(this.clock());
    return this.shadowUsed;
  }

  getRemaining(): number {
    this.rollDay(this.clock());
    if (this.cap <= 0) {
      return Number.POSITIVE_INFINITY;
    }
    return Math.max(0, this.cap - this.liveUsed);
  }
}
