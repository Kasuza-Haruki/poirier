import type { BotConfig } from "../config.js";
import type { DriverEvent } from "../driver/contract.js";
import type { T1AgentRunner } from "../agent/t1-runner.js";
import type { AlertManager } from "../gateway/alerts.js";
import type { HeavyTaskSlot } from "../gateway/heavy-slot.js";
import type { OutboundGateway } from "../gateway/outbound-gateway.js";
import { enforceOutboundHygiene } from "../llm/dsml-filter.js";
import { extractShortTopic } from "../router/policy.js";
import {
  InvalidJobTransitionError,
  type SwarmJobRecord,
  type SwarmJobsRepo
} from "../store/jobs-repo.js";

export const DEFAULT_T2_MAX_CONCURRENCY = 2;
export const HARD_CAP_T2_CONCURRENCY = 2;
export const DEFAULT_T2_TIMEOUT_MS = 90_000;
export const DEFAULT_T2_MAX_CHARS = 1200;
export const DEFAULT_T2_SLOT_POLL_MS = 200;
export const DEFAULT_T2_LEASE_DURATION_SEC = 180;

const T2_BUDGETS = {
  maxRounds: 5,
  maxSearches: 6,
  maxTotalToolCalls: 12
} as const;

export interface ResearchWorkerLogger {
  info?(message: string): void;
  warn(message: string): void;
  error?(message: string): void;
}

export interface ResearchWorkerOptions {
  config: BotConfig;
  jobsRepo: SwarmJobsRepo;
  t1Runner: T1AgentRunner;
  heavySlot: HeavyTaskSlot;
  gateway: OutboundGateway;
  alertManager?: AlertManager | undefined;
  maxConcurrency?: number | undefined;
  slotPollIntervalMs?: number | undefined;
  timeoutMs?: number | undefined;
  maxChars?: number | undefined;
  leaseDurationSec?: number | undefined;
  clockSec?: (() => number) | undefined;
  logger?: ResearchWorkerLogger | undefined;
}

export interface ResearchJobInput {
  groupId: string;
  event: DriverEvent;
  eventMsgId?: number | null | undefined;
  quoteMsgId?: number | null | undefined;
  queryText: string;
  topic?: string | undefined;
  requesterIsOwner: boolean;
  nowSec?: number | undefined;
  /** Reuse a previously created queued T2 job row instead of inserting a new one. */
  existingJob?: SwarmJobRecord | undefined;
}

interface QueuedTask {
  readonly job: SwarmJobRecord;
  readonly input: ResearchJobInput;
}

function summarizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  return raw.replace(/\s+/g, " ").trim().slice(0, 240) || "unknown_error";
}

/**
 * Lane T2 deep-research worker.
 *
 * Enforces a hard global concurrency cap of 2 and checks `HeavyTaskSlot` before
 * launching each NEW job so a running T3 `pi` sandbox is never starved — while
 * never cancelling or killing already-running T2 jobs.
 */
export class ResearchWorker {
  readonly maxConcurrency: number;

  private readonly config: BotConfig;
  private readonly jobsRepo: SwarmJobsRepo;
  private readonly t1Runner: T1AgentRunner;
  private readonly heavySlot: HeavyTaskSlot;
  private readonly gateway: OutboundGateway;
  private readonly alertManager: AlertManager | undefined;
  private readonly slotPollIntervalMs: number;
  private readonly timeoutMs: number;
  private readonly maxChars: number;
  private readonly leaseDurationSec: number;
  private readonly clockSec: () => number;
  private readonly logger: ResearchWorkerLogger;

  private readonly queue: QueuedTask[] = [];
  private readonly active = new Map<string, Promise<void>>();
  private waitTimer: ReturnType<typeof setTimeout> | null = null;
  private stopped = false;
  private idleWaiters: Array<() => void> = [];

  constructor(options: ResearchWorkerOptions) {
    this.config = options.config;
    this.jobsRepo = options.jobsRepo;
    this.t1Runner = options.t1Runner;
    this.heavySlot = options.heavySlot;
    this.gateway = options.gateway;
    this.alertManager = options.alertManager;

    const requestedConcurrency = Math.trunc(
      options.maxConcurrency ?? DEFAULT_T2_MAX_CONCURRENCY
    );
    this.maxConcurrency = Math.max(1, Math.min(HARD_CAP_T2_CONCURRENCY, requestedConcurrency));
    this.slotPollIntervalMs = Math.max(
      10,
      Math.trunc(options.slotPollIntervalMs ?? DEFAULT_T2_SLOT_POLL_MS)
    );
    this.timeoutMs = Math.max(1000, Math.trunc(options.timeoutMs ?? DEFAULT_T2_TIMEOUT_MS));
    this.maxChars = Math.max(50, Math.trunc(options.maxChars ?? DEFAULT_T2_MAX_CHARS));
    this.leaseDurationSec = Math.max(
      30,
      Math.trunc(options.leaseDurationSec ?? DEFAULT_T2_LEASE_DURATION_SEC)
    );
    this.clockSec = options.clockSec ?? (() => Math.floor(Date.now() / 1000));
    this.logger = options.logger ?? {
      warn(message: string): void {
        console.warn(message);
      }
    };
  }

  submit(input: ResearchJobInput): SwarmJobRecord {
    if (this.stopped) {
      throw new Error("ResearchWorker is stopped");
    }
    const nowSec = Math.trunc(input.nowSec ?? this.clockSec());
    let job: SwarmJobRecord;
    if (input.existingJob !== undefined) {
      if (input.existingJob.lane !== "T2") {
        throw new Error(`ResearchWorker only accepts T2 jobs, got ${input.existingJob.lane}`);
      }
      job = input.existingJob;
    } else {
      const topic = input.topic ?? extractShortTopic(input.queryText);
      job = this.jobsRepo.createJob({
        groupId: input.groupId,
        requesterKey: input.event.senderKey,
        requesterName: input.event.senderName,
        requesterIsOwner: input.requesterIsOwner,
        lane: "T2",
        topic,
        prompt: input.queryText,
        nowSec
      });
    }

    this.queue.push({ job, input });
    this.pump();
    return job;
  }

  activeCount(): number {
    return this.active.size;
  }

  queuedCount(): number {
    return this.queue.length;
  }

  async awaitIdle(): Promise<void> {
    while (this.active.size > 0 || (!this.stopped && this.queue.length > 0)) {
      await new Promise<void>((resolve) => {
        this.idleWaiters.push(resolve);
      });
    }
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.clearWaitTimer();
    this.notifyIdleIfReady();
    // Never abort already-running T2 jobs; let in-flight jobs finish naturally.
    while (this.active.size > 0) {
      await Promise.allSettled([...this.active.values()]);
    }
    this.notifyIdleIfReady();
  }

  private clearWaitTimer(): void {
    if (this.waitTimer !== null) {
      clearTimeout(this.waitTimer);
      this.waitTimer = null;
    }
  }

  private notifyIdleIfReady(): void {
    if (this.active.size === 0 && (this.stopped || this.queue.length === 0)) {
      const waiters = this.idleWaiters;
      this.idleWaiters = [];
      for (const resolve of waiters) {
        resolve();
      }
    }
  }

  private scheduleSlotPoll(): void {
    if (this.stopped || this.waitTimer !== null) {
      return;
    }
    this.waitTimer = setTimeout(() => {
      this.waitTimer = null;
      this.pump();
    }, this.slotPollIntervalMs);
    if (typeof this.waitTimer.unref === "function") {
      this.waitTimer.unref();
    }
  }

  private pump(): void {
    if (this.stopped) {
      this.notifyIdleIfReady();
      return;
    }

    while (this.active.size < this.maxConcurrency && this.queue.length > 0) {
      const slotStatus = this.heavySlot.status();
      if (slotStatus.busy && slotStatus.holderKind === "pi") {
        // Wait cleanly without spinning or cancelling already-running T2 jobs.
        this.scheduleSlotPoll();
        return;
      }

      const next = this.queue.shift();
      if (next === undefined) {
        break;
      }

      const nowSec = this.clockSec();
      let runningJob: SwarmJobRecord;
      try {
        runningJob = this.jobsRepo.transition(
          next.job.id,
          ["queued"],
          "running",
          { leaseUntil: nowSec + this.leaseDurationSec },
          nowSec
        );
      } catch (err) {
        if (err instanceof InvalidJobTransitionError) {
          continue;
        }
        this.logger.warn(`failed to start T2 job #${next.job.shortId}: ${summarizeError(err)}`);
        continue;
      }

      const taskPromise = this.executeTask(runningJob, next.input).finally(() => {
        this.active.delete(runningJob.id);
        this.pump();
        this.notifyIdleIfReady();
      });
      this.active.set(runningJob.id, taskPromise);
    }

    this.notifyIdleIfReady();
  }

  private async notifyAlert(title: string, body: string): Promise<void> {
    try {
      if (this.alertManager !== undefined) {
        await this.alertManager.send(title, body);
      } else {
        await this.gateway.sendAlert(title, body);
      }
    } catch (err) {
      this.logger.warn(`T2 alert delivery failed: ${summarizeError(err)}`);
    }
  }

  private async sendFailureNotice(job: SwarmJobRecord, timedOut: boolean): Promise<void> {
    const rawNotice = timedOut
      ? `#${job.shortId} 调研超时，已自动停止，稍后可以再试一次。`
      : `#${job.shortId} 调研没能完成，稍后可以再试一次。`;
    const notice = enforceOutboundHygiene(rawNotice, {
      botName: this.config.bot.name,
      maxChars: this.maxChars,
      stripModelNames: true
    });
    try {
      await this.gateway.sendText(job.groupId, notice, {
        bypassCooldown: true,
        idempotencyPrefix: `t2-fail:${job.shortId}`
      });
    } catch (err) {
      this.logger.warn(`T2 failure notice failed (#${job.shortId}): ${summarizeError(err)}`);
    }
  }

  private async executeTask(job: SwarmJobRecord, input: ResearchJobInput): Promise<void> {
    let replyText: string;
    try {
      const result = await this.t1Runner.runTurn({
        groupId: input.groupId,
        event: input.event,
        eventMsgId: input.eventMsgId,
        quoteMsgId: input.quoteMsgId,
        queryText: input.queryText,
        tier: "t2",
        maxChars: this.maxChars,
        timeoutMs: this.timeoutMs,
        budgets: { ...T2_BUDGETS },
        nowSec: input.nowSec ?? this.clockSec(),
        skipZone2Commit: true
      });

      const current = this.jobsRepo.getByIdOrShortId(job.id);
      if (current === null || current.status !== "running") {
        return;
      }

      if (!result.ok) {
        const errorReason = result.timedOut
          ? "timeout"
          : summarizeError(result.errorMessage ?? "t2_failed");
        this.safeTransition(job.id, ["running"], "failed", {
          error: errorReason,
          leaseUntil: null
        });
        await this.notifyAlert(
          `swarm:T2:failed:#${job.shortId}`,
          `T2 job #${job.shortId} failed (group=${job.groupId}, reason=${errorReason}).`
        );
        await this.sendFailureNotice(job, result.timedOut);
        return;
      }

      replyText = enforceOutboundHygiene(result.reply, {
        botName: this.config.bot.name,
        maxChars: this.maxChars,
        stripModelNames: true
      });
    } catch (err) {
      const errorReason = summarizeError(err);
      const current = this.jobsRepo.getByIdOrShortId(job.id);
      if (current === null || current.status !== "running") {
        return;
      }
      this.safeTransition(job.id, ["running"], "failed", {
        error: errorReason,
        leaseUntil: null
      });
      await this.notifyAlert(
        `swarm:T2:failed:#${job.shortId}`,
        `T2 job #${job.shortId} threw (group=${job.groupId}, reason=${errorReason}).`
      );
      await this.sendFailureNotice(job, false);
      return;
    }

    const verifying = this.safeTransition(job.id, ["running"], "verifying", {
      resultText: replyText
    });
    if (verifying === null) {
      return;
    }

    const delivering = this.safeTransition(job.id, ["verifying"], "delivering", {
      leaseUntil: this.clockSec() + this.leaseDurationSec
    });
    if (delivering === null) {
      return;
    }

    let sendOutcomeStatus: string;
    let sendOk = false;
    let sendReason: string | undefined;
    try {
      const outcome = await this.gateway.sendText(job.groupId, replyText, {
        bypassCooldown: true,
        idempotencyPrefix: `t2:${job.shortId}`
      });
      sendOk = outcome.ok;
      sendOutcomeStatus = outcome.status;
      sendReason = outcome.reason;
    } catch (err) {
      sendOk = false;
      sendOutcomeStatus = "unknown";
      sendReason = `exception:${summarizeError(err)}`;
    }

    if (sendOutcomeStatus === "unknown") {
      // Never blind-retry unknown send outcomes.
      const reason = sendReason ?? "send_unknown";
      this.safeTransition(job.id, ["delivering"], "needs_verification", {
        error: reason,
        leaseUntil: null
      });
      await this.notifyAlert(
        `swarm:T2:needs_verification:#${job.shortId}`,
        `T2 job #${job.shortId} delivery status is unknown (group=${job.groupId}, reason=${reason}). Manual verification required; no retry sent.`
      );
      return;
    }

    if (sendOk) {
      this.safeTransition(job.id, ["delivering"], "completed", {
        leaseUntil: null
      });
      return;
    }

    const failReason = sendReason ?? sendOutcomeStatus;
    this.safeTransition(job.id, ["delivering"], "failed", {
      error: failReason,
      leaseUntil: null
    });
    await this.notifyAlert(
      `swarm:T2:failed:#${job.shortId}`,
      `T2 job #${job.shortId} delivery failed (group=${job.groupId}, reason=${failReason}).`
    );
  }

  private safeTransition(
    jobId: string,
    fromStatuses: readonly ("queued" | "running" | "verifying" | "delivering")[],
    toStatus:
      | "running"
      | "verifying"
      | "delivering"
      | "completed"
      | "failed"
      | "needs_verification",
    patch: { resultText?: string | null; error?: string | null; leaseUntil?: number | null }
  ): SwarmJobRecord | null {
    try {
      return this.jobsRepo.transition(jobId, fromStatuses, toStatus, patch, this.clockSec());
    } catch (err) {
      if (err instanceof InvalidJobTransitionError) {
        return null;
      }
      throw err;
    }
  }
}
