import type { BotConfig } from "../config.js";
import type { OutboundGateway, OutboundResult } from "../gateway/outbound-gateway.js";
import type { SqliteDatabase } from "../store/db.js";
import {
  JOB_COMPACT,
  JOB_DREAM,
  JOB_ONCE_PREFIX,
  JOB_TOKEN,
  JobRegistry,
  type JobContext,
  type JobDefinition,
  type JobRunOutcome,
  type ScheduledRunFinalStatus,
  ScheduledRunsRepo,
  type SchedulerLogger,
  deterministicJitterSec,
  getLocalDateParts,
  groupTag,
  localHhmmToEpochSec
} from "./job-registry.js";

export type OneOffMessageConfig = BotConfig["schedule"]["one_off_messages"][number];

export interface CompactCardParams {
  readonly groupId: string;
  readonly groupName: string;
  readonly startTs: number;
  readonly endTs: number;
  readonly nowSec: number;
  readonly titleLabel: string;
  readonly useCache: boolean;
}

export type CompactJobPort = (params: CompactCardParams) => Promise<Buffer | null>;

export interface TokenBillCardParams {
  readonly groupId: string;
  readonly runDate: string;
  readonly tzName: string;
  readonly nowSec: number;
  readonly scheduleTime: string;
}

export type TokenBillJobPort = (params: TokenBillCardParams) => Promise<Buffer | null>;

export interface DreamJobParams {
  readonly groupId: string;
  readonly runDate: string;
  readonly dayStartTs: number;
  readonly nowSec: number;
  readonly tzName: string;
}

export type DreamJobPort = (params: DreamJobParams) => Promise<JobRunOutcome>;

export interface SchedulerPausePort {
  readonly paused: boolean;
}

export interface ScheduledOutcome {
  readonly jobName: string;
  readonly groupId: string;
  readonly status: JobRunOutcome;
}

export interface DailySchedulerOptions {
  readonly db: SqliteDatabase;
  readonly config: BotConfig;
  readonly gateway: OutboundGateway;
  readonly registry: JobRegistry;
  readonly control: SchedulerPausePort;
  readonly clockSec?: (() => number) | undefined;
  readonly tickMs?: number | undefined;
  readonly retryCooldownSec?: number | undefined;
  readonly onIdleTick?: ((nowSec: number) => Promise<void> | void) | undefined;
  readonly logger?: SchedulerLogger | undefined;
}

const DEFAULT_TICK_MS = 20_000;
const MIN_TICK_MS = 50;
const DEFAULT_RETRY_COOLDOWN_SEC = 180;
const ONE_OFF_FAILURE_CAP = 2;

const defaultLogger: SchedulerLogger = {
  info(message: string): void {
    console.info(message);
  },
  warn(message: string): void {
    console.warn(message);
  },
  error(message: string): void {
    console.error(message);
  }
};

function safeLogAction(
  repo: ScheduledRunsRepo,
  logger: SchedulerLogger,
  groupId: string | null,
  action: string,
  status: string,
  error: string | null | undefined,
  nowSec: number,
  label: string
): void {
  try {
    repo.logAction(groupId, action, status, error, nowSec);
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    logger.warn(`${label} logAction failed: ${detail}`);
  }
}

async function runScheduledImageJob(
  ctx: JobContext,
  buildPng: () => Promise<Buffer | null>
): Promise<JobRunOutcome> {
  let png: Buffer | null;
  try {
    png = await buildPng();
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    ctx.logger.warn(
      `scheduled job ${ctx.jobName} build failed group=${ctx.groupId} date=${ctx.runDate}: ${detail}`
    );
    return "retry";
  }

  if (png === null) {
    return "skipped_empty";
  }

  let res: OutboundResult;
  try {
    res = await ctx.gateway.sendImage(ctx.groupId, png, {
      userKey: "scheduler",
      bypassCooldown: true,
      idempotencyPrefix: `sched:${ctx.jobName}:${ctx.runDate}:${groupTag(ctx.groupId)}`
    });
  } catch (err) {
    const detail = err instanceof Error ? err.message : String(err);
    ctx.logger.warn(
      `scheduled job ${ctx.jobName} sendImage threw group=${ctx.groupId} date=${ctx.runDate}: ${detail}`
    );
    // Treat unexpected send throws as uncertain so the claim stays locked and never double-sends.
    return "uncertain";
  }

  safeLogAction(
    ctx.repo,
    ctx.logger,
    ctx.groupId,
    `scheduled:${ctx.jobName}`,
    res.status,
    res.reason,
    ctx.nowSec,
    `scheduled job ${ctx.jobName} group=${ctx.groupId} date=${ctx.runDate}`
  );

  if (res.status === "unknown") {
    ctx.logger.warn(
      `scheduled job ${ctx.jobName} uncertain group=${ctx.groupId} date=${ctx.runDate} reason=${res.reason ?? ""}`
    );
    return "uncertain";
  }
  if (res.ok) {
    ctx.logger.info(
      `scheduled job ${ctx.jobName} sent group=${ctx.groupId} date=${ctx.runDate}`
    );
    return "sent";
  }
  ctx.logger.warn(
    `scheduled job ${ctx.jobName} not sent group=${ctx.groupId} date=${ctx.runDate} status=${res.status} reason=${res.reason ?? ""}`
  );
  return "retry";
}

export function createDailyCompactJob(buildCard: CompactJobPort): JobDefinition {
  return {
    name: JOB_COMPACT,
    time: (config) => config.schedule.daily_compact_time,
    run: (ctx) =>
      runScheduledImageJob(ctx, () =>
        buildCard({
          groupId: ctx.groupId,
          groupName: ctx.groupId,
          startTs: ctx.dayStartTs,
          endTs: Math.trunc(ctx.nowSec),
          nowSec: Math.trunc(ctx.nowSec),
          titleLabel: "今日群聊日报",
          useCache: false
        })
      )
  };
}

export function createDailyTokenJob(buildCard: TokenBillJobPort): JobDefinition {
  return {
    name: JOB_TOKEN,
    time: (config) => config.schedule.daily_token_time,
    run: (ctx) =>
      runScheduledImageJob(ctx, () =>
        buildCard({
          groupId: ctx.groupId,
          runDate: ctx.runDate,
          tzName: ctx.tzName,
          nowSec: Math.trunc(ctx.nowSec),
          scheduleTime: ctx.config.schedule.daily_token_time
        })
      )
  };
}

export function createNightlyDreamJob(runDream: DreamJobPort): JobDefinition {
  return {
    name: JOB_DREAM,
    time: (config) => config.schedule.nightly_dream.time,
    enabled: (config) => config.schedule.nightly_dream.enabled,
    run: async (ctx) => {
      let outcome: JobRunOutcome;
      try {
        outcome = await runDream({
          groupId: ctx.groupId,
          runDate: ctx.runDate,
          dayStartTs: ctx.dayStartTs,
          nowSec: Math.trunc(ctx.nowSec),
          tzName: ctx.tzName
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        ctx.logger.warn(
          `scheduled job ${ctx.jobName} failed group=${ctx.groupId} date=${ctx.runDate}: ${detail}`
        );
        return "retry";
      }
      safeLogAction(
        ctx.repo,
        ctx.logger,
        ctx.groupId,
        `scheduled:${ctx.jobName}`,
        outcome,
        null,
        ctx.nowSec,
        `scheduled job ${ctx.jobName} group=${ctx.groupId} date=${ctx.runDate}`
      );
      return outcome;
    }
  };
}

function makeRetryKey(jobName: string, groupId: string, runDate: string): string {
  return `${jobName}\0${groupId}\0${runDate}`;
}

/**
 * Evaluates registered daily jobs and one-off scheduled messages with
 * deterministic jitter, grace windows, retry cooldowns, and claim-before-send
 * idempotency that keeps 'claimed' locked on uncertain/unknown send outcomes.
 */
export class DailyScheduler {
  public readonly config: BotConfig;
  public readonly gateway: OutboundGateway;
  public readonly registry: JobRegistry;
  public readonly control: SchedulerPausePort;
  public readonly repo: ScheduledRunsRepo;

  private readonly clockSec: () => number;
  private readonly tickMs: number;
  private readonly retryCooldownSec: number;
  private readonly onIdleTick: ((nowSec: number) => Promise<void> | void) | undefined;
  private readonly logger: SchedulerLogger;

  private readonly lastAttempt = new Map<string, number>();
  private readonly attemptCounts = new Map<string, number>();
  private readonly fallbackPlain = new Set<string>();

  private running = false;
  private sleepTimer: NodeJS.Timeout | null = null;
  private wakeSleep: (() => void) | null = null;
  private loopPromise: Promise<void> | null = null;

  constructor(options: DailySchedulerOptions) {
    this.config = options.config;
    this.gateway = options.gateway;
    this.registry = options.registry;
    this.control = options.control;
    this.repo = new ScheduledRunsRepo(options.db);
    this.clockSec = options.clockSec ?? (() => Date.now() / 1000);
    this.tickMs = Math.max(MIN_TICK_MS, options.tickMs ?? DEFAULT_TICK_MS);
    this.retryCooldownSec = Math.max(0, options.retryCooldownSec ?? DEFAULT_RETRY_COOLDOWN_SEC);
    this.onIdleTick = options.onIdleTick;
    this.logger = options.logger ?? defaultLogger;
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.running = true;
    this.loopPromise = this.runLoop();
  }

  public async stop(): Promise<void> {
    this.running = false;
    if (this.sleepTimer !== null) {
      clearTimeout(this.sleepTimer);
      this.sleepTimer = null;
    }
    if (this.wakeSleep !== null) {
      const wake = this.wakeSleep;
      this.wakeSleep = null;
      wake();
    }
    if (this.loopPromise !== null) {
      await this.loopPromise;
      this.loopPromise = null;
    }
  }

  private async runLoop(): Promise<void> {
    while (this.running) {
      try {
        await this.runOnce();
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.logger.error(`daily scheduler tick failed: ${detail}`);
      }
      if (!this.running) {
        break;
      }
      await this.sleepTick();
    }
  }

  private sleepTick(): Promise<void> {
    return new Promise<void>((resolve) => {
      if (!this.running) {
        resolve();
        return;
      }
      const finish = (): void => {
        this.sleepTimer = null;
        this.wakeSleep = null;
        resolve();
      };
      this.wakeSleep = finish;
      this.sleepTimer = setTimeout(finish, this.tickMs);
    });
  }

  private isWithinWindow(
    jobName: string,
    groupId: string,
    runDate: string,
    hhmm: string,
    tzName: string,
    nowSec: number,
    graceSec: number,
    jitterMaxSec: number
  ): boolean {
    const targetTs = localHhmmToEpochSec(runDate, hhmm, tzName);
    const jitter = deterministicJitterSec(jobName, groupId, runDate, jitterMaxSec);
    const rawElapsed = nowSec - targetTs;
    const elapsed = nowSec - (targetTs + jitter);
    return elapsed >= 0 && elapsed <= graceSec && rawElapsed <= graceSec;
  }

  private isCoolingDown(retryKey: string, nowSec: number): boolean {
    const lastTry = this.lastAttempt.get(retryKey);
    return lastTry !== undefined && nowSec - lastTry < this.retryCooldownSec;
  }

  private settleClaim(
    jobName: string,
    groupId: string,
    runDate: string,
    retryKey: string,
    outcome: JobRunOutcome,
    nowSec: number,
    clearOneOffState: boolean
  ): void {
    if (outcome === "retry") {
      try {
        this.repo.releaseClaimedRun(jobName, groupId, runDate);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.logger.error(
          `scheduled job ${jobName} releaseClaimedRun failed group=${groupId} date=${runDate}: ${detail}`
        );
      }
      this.lastAttempt.set(retryKey, nowSec);
      return;
    }

    if (outcome === "uncertain") {
      // Never delete or overwrite 'claimed' on uncertain outcomes so restarts cannot double-send.
      this.lastAttempt.delete(retryKey);
      if (clearOneOffState) {
        this.attemptCounts.delete(retryKey);
        this.fallbackPlain.delete(retryKey);
      }
      return;
    }

    const finalStatus: ScheduledRunFinalStatus = outcome;
    try {
      this.repo.finalizeScheduledRun(jobName, groupId, runDate, finalStatus, Math.trunc(nowSec));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.error(
        `scheduled job ${jobName} finalizeScheduledRun failed group=${groupId} date=${runDate}: ${detail}`
      );
    }
    this.lastAttempt.delete(retryKey);
    if (clearOneOffState) {
      this.attemptCounts.delete(retryKey);
      this.fallbackPlain.delete(retryKey);
    }
  }

  public async runOnce(): Promise<ScheduledOutcome[]> {
    const sched = this.config.schedule;
    if (!sched.enabled || this.control.paused) {
      return [];
    }

    const nowSec = this.clockSec();
    const tzName = this.config.limits.timezone;
    const nowParts = getLocalDateParts(nowSec, tzName);
    const runDate = nowParts.runDate;
    const dayStartTs = Math.trunc(localHhmmToEpochSec(runDate, "00:00", tzName));
    const graceSec = sched.grace_window_min * 60;

    const groups = this.config.bot.allowed_groups.filter((g) => g.length > 0 && g !== "*");
    if (groups.length === 0) {
      return [];
    }

    const outcomes: ScheduledOutcome[] = [];
    const registeredJobs = this.registry.list();

    for (const groupId of groups) {
      for (const job of registeredJobs) {
        if (job.enabled !== undefined && !job.enabled(this.config)) {
          continue;
        }
        if (
          !this.isWithinWindow(
            job.name,
            groupId,
            runDate,
            job.time(this.config),
            tzName,
            nowSec,
            graceSec,
            sched.jitter_max_sec
          )
        ) {
          continue;
        }
        if (this.repo.hasScheduledRun(job.name, groupId, runDate)) {
          continue;
        }
        const retryKey = makeRetryKey(job.name, groupId, runDate);
        if (this.isCoolingDown(retryKey, nowSec)) {
          continue;
        }
        if (!this.repo.claimScheduledRun(job.name, groupId, runDate, Math.trunc(nowSec))) {
          continue;
        }

        const ctx: JobContext = {
          jobName: job.name,
          groupId,
          runDate,
          dayStartTs,
          nowSec,
          tzName,
          config: this.config,
          gateway: this.gateway,
          repo: this.repo,
          logger: this.logger
        };
        let outcome: JobRunOutcome;
        try {
          outcome = await job.run(ctx);
        } catch (err) {
          const detail = err instanceof Error ? err.message : String(err);
          this.logger.error(
            `scheduled job ${job.name} threw unhandled error group=${groupId} date=${runDate}: ${detail}`
          );
          // Fail closed: keep 'claimed' when a job throws after potentially dispatching a side effect.
          outcome = "uncertain";
        }
        this.settleClaim(job.name, groupId, runDate, retryKey, outcome, nowSec, false);
        outcomes.push({ jobName: job.name, groupId, status: outcome });
      }
    }

    for (const item of sched.one_off_messages) {
      if (item.date !== runDate) {
        continue;
      }
      const jobName = `${JOB_ONCE_PREFIX}${item.id}`;
      const targetGroups =
        item.groups.length > 0 ? groups.filter((g) => item.groups.includes(g)) : groups;

      for (const groupId of targetGroups) {
        if (
          !this.isWithinWindow(
            jobName,
            groupId,
            runDate,
            item.time,
            tzName,
            nowSec,
            graceSec,
            sched.jitter_max_sec
          )
        ) {
          continue;
        }
        if (this.repo.hasScheduledRun(jobName, groupId, runDate)) {
          continue;
        }
        const retryKey = makeRetryKey(jobName, groupId, runDate);
        if (this.isCoolingDown(retryKey, nowSec)) {
          continue;
        }
        if (!this.repo.claimScheduledRun(jobName, groupId, runDate, Math.trunc(nowSec))) {
          continue;
        }

        const outcome = await this.executeOneOff(
          item,
          jobName,
          groupId,
          runDate,
          nowSec,
          retryKey
        );
        this.settleClaim(jobName, groupId, runDate, retryKey, outcome, nowSec, true);
        outcomes.push({ jobName, groupId, status: outcome });
      }
    }

    if (outcomes.length === 0 && this.onIdleTick !== undefined) {
      try {
        await this.onIdleTick(nowSec);
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.logger.warn(`daily scheduler onIdleTick failed: ${detail}`);
      }
    }

    return outcomes;
  }

  private async executeOneOff(
    item: OneOffMessageConfig,
    jobName: string,
    groupId: string,
    runDate: string,
    nowSec: number,
    retryKey: string
  ): Promise<JobRunOutcome> {
    const usePlain = this.fallbackPlain.has(retryKey);
    const effectiveMentions =
      usePlain || item.mention_names.length === 0 ? undefined : [...item.mention_names];
    const tag = groupTag(groupId);
    const idemPrefix = usePlain
      ? `sched:${jobName}:nomention:${runDate}:${tag}`
      : `sched:${jobName}:${runDate}:${tag}`;

    let res: OutboundResult;
    try {
      res = await this.gateway.sendText(groupId, item.text, {
        userKey: "scheduler",
        mentionNames: effectiveMentions,
        bypassCooldown: true,
        idempotencyPrefix: idemPrefix
      });
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn(
        `scheduled one-off ${jobName} sendText threw group=${groupId} date=${runDate}: ${detail}`
      );
      return "uncertain";
    }

    safeLogAction(
      this.repo,
      this.logger,
      groupId,
      `scheduled:${jobName}`,
      res.status,
      res.reason,
      nowSec,
      `scheduled one-off ${jobName} group=${groupId} date=${runDate}`
    );

    if (res.status === "unknown") {
      this.logger.warn(
        `scheduled one-off ${jobName} uncertain group=${groupId} date=${runDate} reason=${res.reason ?? ""}`
      );
      return "uncertain";
    }

    if (res.ok) {
      this.logger.info(`scheduled one-off ${jobName} sent group=${groupId} date=${runDate}`);
      return "sent";
    }

    if (res.reason === "unexpected_popup") {
      // Never fall back to plain text while an unexpected dialog is showing.
      this.logger.error(
        `scheduled one-off ${jobName} permanent failure group=${groupId} date=${runDate} reason=${res.reason}`
      );
      return "failed_permanent";
    }

    if (
      res.reason === "mention_failed" &&
      effectiveMentions !== undefined &&
      effectiveMentions.length > 0
    ) {
      this.fallbackPlain.add(retryKey);
      const nextCount = (this.attemptCounts.get(retryKey) ?? 0) + 1;
      this.attemptCounts.set(retryKey, nextCount);
      if (nextCount >= ONE_OFF_FAILURE_CAP) {
        this.logger.error(
          `scheduled one-off ${jobName} reached failure cap before fallback group=${groupId} date=${runDate}`
        );
        return "failed_permanent";
      }

      let fallbackRes: OutboundResult;
      try {
        fallbackRes = await this.gateway.sendText(groupId, item.text, {
          userKey: "scheduler",
          mentionNames: undefined,
          bypassCooldown: true,
          idempotencyPrefix: `sched:${jobName}:nomention:${runDate}:${tag}`
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        this.logger.warn(
          `scheduled one-off ${jobName} fallback sendText threw group=${groupId} date=${runDate}: ${detail}`
        );
        return "uncertain";
      }

      safeLogAction(
        this.repo,
        this.logger,
        groupId,
        `scheduled:${jobName}:fallback`,
        fallbackRes.status,
        fallbackRes.reason,
        nowSec,
        `scheduled one-off ${jobName} fallback group=${groupId} date=${runDate}`
      );

      if (fallbackRes.status === "unknown") {
        this.logger.warn(
          `scheduled one-off ${jobName} fallback uncertain group=${groupId} date=${runDate} reason=${fallbackRes.reason ?? ""}`
        );
        return "uncertain";
      }
      if (fallbackRes.ok) {
        this.logger.warn(
          `scheduled one-off ${jobName} mention_failed; sent plain-text fallback group=${groupId} date=${runDate}`
        );
        return "sent";
      }
      if (
        fallbackRes.status === "failed" ||
        fallbackRes.reason === "mention_failed" ||
        fallbackRes.reason === "unexpected_popup"
      ) {
        this.logger.error(
          `scheduled one-off ${jobName} fallback permanent failure group=${groupId} date=${runDate} reason=${fallbackRes.reason ?? ""}`
        );
        return "failed_permanent";
      }
      return "retry";
    }

    if (res.reason === "mention_failed") {
      this.logger.error(
        `scheduled one-off ${jobName} permanent failure group=${groupId} date=${runDate} reason=${res.reason}`
      );
      return "failed_permanent";
    }

    this.logger.warn(
      `scheduled one-off ${jobName} not sent group=${groupId} date=${runDate} status=${res.status} reason=${res.reason ?? ""}`
    );

    if (res.status === "failed") {
      // Only real send failures count toward the cap; dropped/blocked never trip breaker.failures.
      const count = (this.attemptCounts.get(retryKey) ?? 0) + 1;
      this.attemptCounts.set(retryKey, count);
      if (count >= ONE_OFF_FAILURE_CAP) {
        this.logger.error(
          `scheduled one-off ${jobName} giving up after ${count} attempts group=${groupId} date=${runDate}`
        );
        return "failed_permanent";
      }
    }
    return "retry";
  }
}
