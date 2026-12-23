import { createHash } from "node:crypto";
import type { BotConfig } from "../config.js";
import type { OutboundGateway } from "../gateway/outbound-gateway.js";
import type { SqliteDatabase } from "../store/db.js";

export const JOB_COMPACT = "daily_compact";
export const JOB_TOKEN = "daily_token";
export const JOB_DREAM = "nightly_dream";
export const JOB_ONCE_PREFIX = "once:";

export type ScheduledRunStatus =
  | "claimed"
  | "sent"
  | "skipped_empty"
  | "failed_permanent"
  | "completed";

export type ScheduledRunFinalStatus = Exclude<ScheduledRunStatus, "claimed">;

export type JobRunOutcome =
  | "sent"
  | "skipped_empty"
  | "completed"
  | "failed_permanent"
  | "retry"
  | "uncertain";

export interface LocalDateParts {
  readonly year: number;
  readonly month: number;
  readonly day: number;
  readonly hour: number;
  readonly minute: number;
  readonly second: number;
  readonly runDate: string;
}

export interface ScheduledRunRecord {
  readonly jobName: string;
  readonly groupId: string;
  readonly runDate: string;
  readonly status: ScheduledRunStatus;
  readonly ranAt: number;
}

export interface SchedulerLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface JobContext {
  readonly jobName: string;
  readonly groupId: string;
  readonly runDate: string;
  readonly dayStartTs: number;
  readonly nowSec: number;
  readonly tzName: string;
  readonly config: BotConfig;
  readonly gateway: OutboundGateway;
  readonly repo: ScheduledRunsRepo;
  readonly logger: SchedulerLogger;
}

export interface JobDefinition {
  readonly name: string;
  readonly time: (config: BotConfig) => string;
  readonly enabled?: ((config: BotConfig) => boolean) | undefined;
  readonly run: (ctx: JobContext) => Promise<JobRunOutcome>;
}

const YYYYMMDD_RE = /^(\d{4})-(\d{2})-(\d{2})$/;
const HHMM_RE = /^(\d{2}):(\d{2})$/;
const DAY_MS = 86_400_000;
const formattersByTz = new Map<string, Intl.DateTimeFormat>();

function getFormatter(tzName: string): Intl.DateTimeFormat {
  if (tzName.trim().length === 0) {
    throw new RangeError("timezone must be a non-empty IANA timezone identifier");
  }
  const existing = formattersByTz.get(tzName);
  if (existing !== undefined) {
    return existing;
  }
  const formatter = new Intl.DateTimeFormat("en-US", {
    timeZone: tzName,
    hourCycle: "h23",
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit"
  });
  formattersByTz.set(tzName, formatter);
  return formatter;
}

export function groupTag(groupId: string): string {
  return createHash("sha256").update(groupId, "utf8").digest("hex").slice(0, 8);
}

/**
 * Computes a deterministic per-(job, group, date) jitter in [0, maxSec].
 * Uses SHA-256 first 4 bytes big-endian modulo (maxSec + 1) for parity with Python.
 */
export function deterministicJitterSec(
  jobName: string,
  groupId: string,
  runDate: string,
  maxSec: number
): number {
  if (!Number.isFinite(maxSec)) {
    return 0;
  }
  const limit = Math.trunc(maxSec);
  if (limit <= 0) {
    return 0;
  }
  const digest = createHash("sha256")
    .update(`${jobName}|${groupId}|${runDate}`, "utf8")
    .digest();
  return digest.readUInt32BE(0) % (limit + 1);
}

function readIntPart(parts: readonly Intl.DateTimeFormatPart[], type: Intl.DateTimeFormatPartTypes): number {
  const raw = parts.find((part) => part.type === type)?.value;
  if (raw === undefined) {
    throw new Error(`Intl.DateTimeFormat output missing part '${type}'`);
  }
  const parsed = Number(raw);
  if (!Number.isInteger(parsed)) {
    throw new Error(`Intl.DateTimeFormat output invalid integer for '${type}': ${raw}`);
  }
  return parsed;
}

export function getLocalDateParts(tsSec: number, tzName: string): LocalDateParts {
  if (!Number.isFinite(tsSec)) {
    throw new RangeError(`timestamp must be finite: ${tsSec}`);
  }
  const formatter = getFormatter(tzName);
  const parts = formatter.formatToParts(new Date(tsSec * 1000));
  const year = readIntPart(parts, "year");
  const month = readIntPart(parts, "month");
  const day = readIntPart(parts, "day");
  const rawHour = readIntPart(parts, "hour");
  const hour = rawHour === 24 ? 0 : rawHour;
  const minute = readIntPart(parts, "minute");
  const second = readIntPart(parts, "second");
  const runDate = `${String(year).padStart(4, "0")}-${String(month).padStart(2, "0")}-${String(day).padStart(2, "0")}`;
  return { year, month, day, hour, minute, second, runDate };
}

function tzOffsetMsAt(utcMs: number, tzName: string): number {
  const parts = getLocalDateParts(utcMs / 1000, tzName);
  const localAsUtcMs = Date.UTC(
    parts.year,
    parts.month - 1,
    parts.day,
    parts.hour,
    parts.minute,
    parts.second
  );
  return localAsUtcMs - Math.trunc(utcMs / 1000) * 1000;
}

/**
 * Converts a local calendar date (YYYY-MM-DD) and wall-clock time (HH:MM) in an
 * IANA timezone to Unix epoch seconds, matching Python ZoneInfo fold=0 semantics:
 * - Ambiguous fall-back times resolve to the earliest occurrence.
 * - Nonexistent spring-forward times shift forward by the DST gap using the pre-transition offset.
 */
export function localHhmmToEpochSec(runDate: string, hhmm: string, tzName: string): number {
  const dateMatch = YYYYMMDD_RE.exec(runDate);
  if (dateMatch === null) {
    throw new RangeError(`invalid runDate (expected YYYY-MM-DD): ${runDate}`);
  }
  const timeMatch = HHMM_RE.exec(hhmm);
  if (timeMatch === null) {
    throw new RangeError(`invalid hhmm (expected HH:MM): ${hhmm}`);
  }

  const year = Number(dateMatch[1]);
  const month = Number(dateMatch[2]);
  const day = Number(dateMatch[3]);
  const hour = Number(timeMatch[1]);
  const minute = Number(timeMatch[2]);

  const checkDate = new Date(Date.UTC(year, month - 1, day));
  if (
    checkDate.getUTCFullYear() !== year ||
    checkDate.getUTCMonth() !== month - 1 ||
    checkDate.getUTCDate() !== day
  ) {
    throw new RangeError(`invalid calendar date: ${runDate}`);
  }
  if (hour < 0 || hour > 23 || minute < 0 || minute > 59) {
    throw new RangeError(`invalid wall-clock time: ${hhmm}`);
  }

  const desiredUtcMs = Date.UTC(year, month - 1, day, hour, minute, 0);
  const offsetBefore = tzOffsetMsAt(desiredUtcMs - DAY_MS, tzName);
  const offsetMid = tzOffsetMsAt(desiredUtcMs, tzName);
  const offsetAfter = tzOffsetMsAt(desiredUtcMs + DAY_MS, tzName);

  const uniqueOffsets = new Set<number>([offsetBefore, offsetMid, offsetAfter]);
  const exactMatches: number[] = [];

  for (const offset of uniqueOffsets) {
    const candidateMs = desiredUtcMs - offset;
    const parts = getLocalDateParts(candidateMs / 1000, tzName);
    if (
      parts.year === year &&
      parts.month === month &&
      parts.day === day &&
      parts.hour === hour &&
      parts.minute === minute &&
      parts.second === 0
    ) {
      exactMatches.push(candidateMs);
    }
  }

  if (exactMatches.length > 0) {
    return Math.min(...exactMatches) / 1000;
  }

  // Nonexistent spring-forward wall time: use pre-transition offset (fold=0).
  return (desiredUtcMs - offsetBefore) / 1000;
}

interface RawScheduledRunRow {
  job_name: string;
  group_id: string;
  run_date: string;
  status: string;
  ran_at: number;
}

export class ScheduledRunsRepo {
  private readonly stmtClaim;
  private readonly stmtFinalize;
  private readonly stmtReleaseClaim;
  private readonly stmtGet;
  private readonly stmtHas;
  private readonly stmtLogAction;

  constructor(db: SqliteDatabase) {
    this.stmtClaim = db.prepare<[string, string, string, number]>(
      `INSERT OR IGNORE INTO scheduled_runs (job_name, group_id, run_date, status, ran_at)
       VALUES (?, ?, ?, 'claimed', ?)`
    );
    this.stmtFinalize = db.prepare<[string, number, string, string, string]>(
      `UPDATE scheduled_runs
       SET status = ?, ran_at = ?
       WHERE job_name = ? AND group_id = ? AND run_date = ?`
    );
    this.stmtReleaseClaim = db.prepare<[string, string, string]>(
      `DELETE FROM scheduled_runs
       WHERE job_name = ? AND group_id = ? AND run_date = ? AND status = 'claimed'`
    );
    this.stmtGet = db.prepare<[string, string, string], RawScheduledRunRow>(
      `SELECT job_name, group_id, run_date, status, ran_at
       FROM scheduled_runs
       WHERE job_name = ? AND group_id = ? AND run_date = ?`
    );
    this.stmtHas = db.prepare<[string, string, string], { present: number }>(
      `SELECT 1 AS present
       FROM scheduled_runs
       WHERE job_name = ? AND group_id = ? AND run_date = ?
       LIMIT 1`
    );
    this.stmtLogAction = db.prepare<
      [string | null, string, string, string | null, string | null, number, number]
    >(
      `INSERT INTO bot_actions (group_id, action, status, error, idempotency_key, shadow, ts)
       VALUES (?, ?, ?, ?, ?, ?, ?)`
    );
  }

  /**
   * Atomically claims a scheduled run slot before executing side effects.
   * Fails closed on any existing row ('claimed' | 'sent' | 'skipped_empty' | 'failed_permanent' | 'completed').
   */
  public claimScheduledRun(
    jobName: string,
    groupId: string,
    runDate: string,
    nowSec: number
  ): boolean {
    const info = this.stmtClaim.run(jobName, groupId, runDate, Math.trunc(nowSec));
    return info.changes === 1;
  }

  public finalizeScheduledRun(
    jobName: string,
    groupId: string,
    runDate: string,
    status: ScheduledRunFinalStatus,
    nowSec: number
  ): boolean {
    const info = this.stmtFinalize.run(status, Math.trunc(nowSec), jobName, groupId, runDate);
    return info.changes === 1;
  }

  /**
   * Releases a 'claimed' row so a clean transient retry can run after cooldown.
   * Must NEVER be called for 'uncertain'/'unknown' send outcomes.
   */
  public releaseClaimedRun(jobName: string, groupId: string, runDate: string): boolean {
    const info = this.stmtReleaseClaim.run(jobName, groupId, runDate);
    return info.changes === 1;
  }

  public getScheduledRun(
    jobName: string,
    groupId: string,
    runDate: string
  ): ScheduledRunRecord | null {
    const row = this.stmtGet.get(jobName, groupId, runDate);
    if (row === undefined) {
      return null;
    }
    return {
      jobName: row.job_name,
      groupId: row.group_id,
      runDate: row.run_date,
      status: row.status as ScheduledRunStatus,
      ranAt: row.ran_at
    };
  }

  public hasScheduledRun(jobName: string, groupId: string, runDate: string): boolean {
    return this.stmtHas.get(jobName, groupId, runDate) !== undefined;
  }

  public logAction(
    groupId: string | null,
    action: string,
    status: string,
    error: string | null | undefined,
    nowSec: number,
    shadow = 0,
    idempotencyKey?: string | null
  ): void {
    this.stmtLogAction.run(
      groupId,
      action,
      status,
      error ?? null,
      idempotencyKey ?? null,
      shadow ? 1 : 0,
      Math.trunc(nowSec)
    );
  }
}

export class JobRegistry {
  private readonly jobs = new Map<string, JobDefinition>();

  public register(job: JobDefinition): this {
    if (job.name.trim().length === 0) {
      throw new Error("JobDefinition name must be non-empty");
    }
    if (this.jobs.has(job.name)) {
      throw new Error(`Scheduled job already registered: ${job.name}`);
    }
    this.jobs.set(job.name, job);
    return this;
  }

  public get(name: string): JobDefinition | undefined {
    return this.jobs.get(name);
  }

  public list(): JobDefinition[] {
    return [...this.jobs.values()];
  }

  public has(name: string): boolean {
    return this.jobs.has(name);
  }
}
