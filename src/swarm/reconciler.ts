import { readFile } from "node:fs/promises";
import type { BotConfig } from "../config.js";
import type { AlertManager } from "../gateway/alerts.js";
import type { OutboundGateway } from "../gateway/outbound-gateway.js";
import { DSML_EMPTY_FALLBACK, enforceOutboundHygiene } from "../llm/dsml-filter.js";
import { truncateGraphemes } from "../llm/text.js";
import type { SwarmPolicy } from "../router/policy.js";
import {
  InvalidJobTransitionError,
  type SwarmJobRecord,
  type SwarmJobStatus,
  type SwarmJobsRepo
} from "../store/jobs-repo.js";
import type { PiRunResult, PiRunner } from "./pi-runner.js";
import { gcStaleSwarmDirs } from "./sandbox.js";

export const DEFAULT_RECONCILE_INTERVAL_MS = 15_000;
export const DEFAULT_RECONCILE_LEASE_SEC = 120;
export const DEFAULT_GC_INTERVAL_SEC = 600;
export const DEFAULT_T3_MAX_ATTEMPTS = 2;
export const DEFAULT_T3_MAX_RESULT_CHARS = 1500;

export interface SwarmReconcilerLogger {
  info?(message: string): void;
  warn(message: string): void;
  error?(message: string): void;
}

export interface SwarmReconcilerOptions {
  config: BotConfig;
  jobsRepo: SwarmJobsRepo;
  policy: SwarmPolicy;
  piRunner: PiRunner;
  gateway: OutboundGateway;
  alertManager?: AlertManager | undefined;
  clockSec?: (() => number) | undefined;
  intervalMs?: number | undefined;
  leaseDurationSec?: number | undefined;
  gcIntervalSec?: number | undefined;
  maxAttempts?: number | undefined;
  maxResultChars?: number | undefined;
  readArtifact?: ((filePath: string) => Buffer | Promise<Buffer>) | undefined;
  logger?: SwarmReconcilerLogger | undefined;
}

function summarizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  return raw.replace(/\s+/g, " ").trim().slice(0, 240) || "unknown_error";
}

/**
 * 15s level-triggered reconciler for T2/T3 swarm job hygiene and T3 execution.
 *
 * Guarantees single-flight ticks, expires stale queued TTLs, locks expired
 * running/delivering leases into `needs_verification` without blind retry,
 * periodically garbage-collects stale sandbox workdirs, and runs at most one
 * active T3 `PiRunner` job at a time.
 */
export class SwarmReconciler {
  private readonly config: BotConfig;
  private readonly jobsRepo: SwarmJobsRepo;
  private readonly policy: SwarmPolicy;
  private readonly piRunner: PiRunner;
  private readonly gateway: OutboundGateway;
  private readonly alertManager: AlertManager | undefined;
  private readonly clockSec: () => number;
  private readonly intervalMs: number;
  private readonly leaseDurationSec: number;
  private readonly gcIntervalSec: number;
  private readonly maxAttempts: number;
  private readonly maxResultChars: number;
  private readonly readArtifact: (filePath: string) => Buffer | Promise<Buffer>;
  private readonly logger: SwarmReconcilerLogger;

  private timer: ReturnType<typeof setInterval> | null = null;
  private stopped = false;
  private inflightTick: Promise<void> | null = null;
  private rerunRequested = false;
  private activeT3JobId: string | null = null;
  private activeT3Promise: Promise<void> | null = null;
  private lastGcAtSec: number | null = null;

  constructor(options: SwarmReconcilerOptions) {
    this.config = options.config;
    this.jobsRepo = options.jobsRepo;
    this.policy = options.policy;
    this.piRunner = options.piRunner;
    this.gateway = options.gateway;
    this.alertManager = options.alertManager;
    this.clockSec = options.clockSec ?? (() => Math.floor(Date.now() / 1000));
    this.intervalMs = Math.max(50, Math.trunc(options.intervalMs ?? DEFAULT_RECONCILE_INTERVAL_MS));
    this.leaseDurationSec = Math.max(
      10,
      Math.trunc(options.leaseDurationSec ?? DEFAULT_RECONCILE_LEASE_SEC)
    );
    this.gcIntervalSec = Math.max(10, Math.trunc(options.gcIntervalSec ?? DEFAULT_GC_INTERVAL_SEC));
    this.maxAttempts = Math.max(1, Math.trunc(options.maxAttempts ?? DEFAULT_T3_MAX_ATTEMPTS));
    this.maxResultChars = Math.max(
      50,
      Math.trunc(options.maxResultChars ?? DEFAULT_T3_MAX_RESULT_CHARS)
    );
    this.readArtifact = options.readArtifact ?? ((filePath) => readFile(filePath));
    this.logger = options.logger ?? {
      warn(message: string): void {
        console.warn(message);
      }
    };
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.stopped = false;
    this.timer = setInterval(() => {
      this.triggerNow();
    }, this.intervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
    this.triggerNow();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    this.rerunRequested = false;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    await this.awaitIdle();
  }

  async awaitIdle(): Promise<void> {
    while (this.inflightTick !== null || this.activeT3Promise !== null) {
      const tick = this.inflightTick;
      const t3 = this.activeT3Promise;
      await Promise.allSettled([
        ...(tick !== null ? [tick] : []),
        ...(t3 !== null ? [t3] : [])
      ]);
    }
  }

  triggerNow(): void {
    if (this.stopped) {
      return;
    }
    if (this.inflightTick !== null) {
      this.rerunRequested = true;
      return;
    }
    void this.reconcileOnce();
  }

  cancelRunning(jobId: string): boolean {
    if (this.activeT3JobId === jobId) {
      return this.piRunner.killJob(jobId);
    }
    return false;
  }

  activeJobId(): string | null {
    return this.activeT3JobId;
  }

  async reconcileOnce(nowSecOverride?: number): Promise<void> {
    if (this.inflightTick !== null) {
      return this.inflightTick;
    }
    const tickPromise = this.runTick(Math.trunc(nowSecOverride ?? this.clockSec())).finally(() => {
      this.inflightTick = null;
      if (this.rerunRequested && !this.stopped) {
        this.rerunRequested = false;
        void this.reconcileOnce();
      }
    });
    this.inflightTick = tickPromise;
    return tickPromise;
  }

  private async runTick(nowSec: number): Promise<void> {
    // 1. Expire stale queued jobs and notify groups with sanitized #shortId notice.
    try {
      const expiredJobs = this.jobsRepo.expireStaleQueued(nowSec);
      for (const job of expiredJobs) {
        await this.sendSanitizedNotice(
          job,
          `#${job.shortId} 排队等待超时，已自动取消，需要的话可以重新发一次。`,
          `${job.lane.toLowerCase()}-expired:${job.shortId}`
        );
      }
    } catch (err) {
      this.logger.warn(`reconciler expireStaleQueued failed: ${summarizeError(err)}`);
    }

    // 2. Move expired running/delivering leases to needs_verification (zero blind retry/resend).
    try {
      const staleJobs = this.jobsRepo.findExpiredLeases(nowSec);
      for (const job of staleJobs) {
        const errorReason = `lease_expired:${job.status}`;
        const updated = this.safeTransition(
          job.id,
          ["running", "verifying", "delivering"],
          "needs_verification",
          { error: errorReason, leaseUntil: null },
          nowSec
        );
        if (updated === null) {
          continue;
        }
        await this.notifyAlert(
          `swarm:${job.lane}:needs_verification:#${job.shortId}`,
          `${job.lane} job #${job.shortId} lease expired in '${job.status}' (group=${job.groupId}). Locked as needs_verification; manual resolution required.`
        );
      }
    } catch (err) {
      this.logger.warn(`reconciler findExpiredLeases failed: ${summarizeError(err)}`);
    }

    // 3. Periodically garbage-collect stale swarm working directories.
    if (this.lastGcAtSec === null || nowSec - this.lastGcAtSec >= this.gcIntervalSec) {
      this.lastGcAtSec = nowSec;
      try {
        gcStaleSwarmDirs(this.config.swarm.workDir, nowSec * 1000);
      } catch (err) {
        this.logger.warn(`gcStaleSwarmDirs failed: ${summarizeError(err)}`);
      }
    }

    // 4. Claim and start at most one queued T3 job when idle and enabled.
    if (!this.stopped && this.activeT3JobId === null && this.policy.isEnabled(nowSec)) {
      let claimed: SwarmJobRecord | null = null;
      try {
        claimed = this.jobsRepo.claimNextQueued(
          "T3",
          nowSec,
          this.leaseDurationSec,
          this.maxAttempts
        );
      } catch (err) {
        this.logger.warn(`reconciler claimNextQueued failed: ${summarizeError(err)}`);
      }
      if (claimed !== null) {
        const job = claimed;
        this.activeT3JobId = job.id;
        this.activeT3Promise = this.executeT3Job(job).finally(() => {
          this.activeT3JobId = null;
          this.activeT3Promise = null;
          if (!this.stopped) {
            this.triggerNow();
          }
        });
      }
    }
  }

  private async executeT3Job(job: SwarmJobRecord): Promise<void> {
    let result: PiRunResult;
    try {
      result = await this.piRunner.runJob(job, { nowSec: this.clockSec });
    } catch (err) {
      result = {
        status: "failed",
        artifacts: [],
        error: summarizeError(err),
        llmCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0
      };
    }

    const latest = this.jobsRepo.getByIdOrShortId(job.id);
    if (latest === null || latest.status !== "running") {
      return;
    }

    if (result.status === "cancelled") {
      this.safeTransition(job.id, ["running"], "cancelled", {
        leaseUntil: null,
        pid: null
      });
      return;
    }

    if (result.status === "failed_budget") {
      const reason = summarizeError(result.error ?? "budget_exceeded");
      const updated = this.safeTransition(job.id, ["running"], "failed_budget", {
        error: reason,
        leaseUntil: null,
        pid: null
      });
      if (updated === null) {
        return;
      }
      await this.notifyAlert(
        `swarm:T3:failed_budget:#${job.shortId}`,
        `T3 job #${job.shortId} exceeded budget/timeout (group=${job.groupId}, reason=${reason}).`
      );
      await this.sendSanitizedNotice(
        job,
        `#${job.shortId} 任务超出时间或额度预算，已停止。`,
        `t3-budget:${job.shortId}`
      );
      return;
    }

    if (result.status === "failed") {
      const reason = summarizeError(result.error ?? "execution_failed");
      const updated = this.safeTransition(job.id, ["running"], "failed", {
        error: reason,
        leaseUntil: null,
        pid: null
      });
      if (updated === null) {
        return;
      }
      await this.notifyAlert(
        `swarm:T3:failed:#${job.shortId}`,
        `T3 job #${job.shortId} failed (group=${job.groupId}, reason=${reason}).`
      );
      await this.sendSanitizedNotice(
        job,
        `#${job.shortId} 任务执行失败，已中止。`,
        `t3-fail:${job.shortId}`
      );
      return;
    }

    // verifying_passed -> verifying -> delivering
    const deliveryText = this.formatDeliveryText(job, result);
    const verifying = this.safeTransition(job.id, ["running"], "verifying", {
      resultText: deliveryText,
      artifacts: result.artifacts,
      leaseUntil: this.clockSec() + this.leaseDurationSec,
      pid: null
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

    let hasUnknown = false;
    let hasFailure = false;
    let lastError = "";

    try {
      const textOutcome = await this.gateway.sendText(job.groupId, deliveryText, {
        bypassCooldown: true,
        idempotencyPrefix: `t3:${job.shortId}`
      });
      if (textOutcome.status === "unknown") {
        hasUnknown = true;
        lastError = textOutcome.reason ?? "send_unknown";
      } else if (!textOutcome.ok) {
        hasFailure = true;
        lastError = textOutcome.reason ?? textOutcome.status;
      }
    } catch (err) {
      hasUnknown = true;
      lastError = `exception:${summarizeError(err)}`;
    }

    if (!hasUnknown && !hasFailure) {
      for (let idx = 0; idx < result.artifacts.length; idx += 1) {
        const artifactPath = result.artifacts[idx];
        if (!artifactPath) {
          continue;
        }
        let png: Buffer;
        try {
          png = await this.readArtifact(artifactPath);
        } catch (err) {
          hasFailure = true;
          lastError = `artifact_read:${summarizeError(err)}`;
          break;
        }
        try {
          const imgOutcome = await this.gateway.sendImage(job.groupId, png, {
            bypassCooldown: true,
            idempotencyPrefix: `t3:${job.shortId}:img${idx}`
          });
          if (imgOutcome.status === "unknown") {
            hasUnknown = true;
            lastError = imgOutcome.reason ?? "image_send_unknown";
            break;
          }
          if (!imgOutcome.ok) {
            hasFailure = true;
            lastError = imgOutcome.reason ?? imgOutcome.status;
            break;
          }
        } catch (err) {
          hasUnknown = true;
          lastError = `image_exception:${summarizeError(err)}`;
          break;
        }
      }
    }

    if (hasUnknown) {
      // Never blind-retry unknown delivery outcomes.
      this.safeTransition(job.id, ["delivering"], "needs_verification", {
        error: lastError,
        leaseUntil: null
      });
      await this.notifyAlert(
        `swarm:T3:needs_verification:#${job.shortId}`,
        `T3 job #${job.shortId} delivery outcome unknown (group=${job.groupId}, reason=${lastError}). Locked as needs_verification; no re-send attempted.`
      );
      return;
    }

    if (hasFailure) {
      this.safeTransition(job.id, ["delivering"], "failed", {
        error: lastError,
        leaseUntil: null
      });
      await this.notifyAlert(
        `swarm:T3:delivery_failed:#${job.shortId}`,
        `T3 job #${job.shortId} delivery failed (group=${job.groupId}, reason=${lastError}).`
      );
      return;
    }

    this.safeTransition(job.id, ["delivering"], "completed", {
      leaseUntil: null
    });
  }

  private formatDeliveryText(job: SwarmJobRecord, result: PiRunResult): string {
    const raw = (result.replyText ?? "").trim();
    const cleaned = raw
      ? enforceOutboundHygiene(raw, {
          botName: this.config.bot.name,
          maxChars: this.maxResultChars,
          stripModelNames: true
        })
      : result.artifacts.length > 0
        ? "任务完成，见图。"
        : DSML_EMPTY_FALLBACK;
    if (cleaned.includes(`#${job.shortId}`)) {
      return cleaned;
    }
    return truncateGraphemes(`#${job.shortId} ${cleaned}`, this.maxResultChars);
  }

  private async sendSanitizedNotice(
    job: SwarmJobRecord,
    rawNotice: string,
    idempotencyPrefix: string
  ): Promise<void> {
    const text = enforceOutboundHygiene(rawNotice, {
      botName: this.config.bot.name,
      maxChars: this.maxResultChars,
      stripModelNames: true
    });
    try {
      await this.gateway.sendText(job.groupId, text, {
        bypassCooldown: true,
        idempotencyPrefix
      });
    } catch (err) {
      this.logger.warn(`T3 notice send failed (#${job.shortId}): ${summarizeError(err)}`);
    }
  }

  private async notifyAlert(title: string, body: string): Promise<void> {
    try {
      if (this.alertManager !== undefined) {
        await this.alertManager.send(title, body);
      } else {
        await this.gateway.sendAlert(title, body);
      }
    } catch (err) {
      this.logger.warn(`reconciler alert failed: ${summarizeError(err)}`);
    }
  }

  private safeTransition(
    jobId: string,
    fromStatuses: readonly SwarmJobStatus[],
    toStatus: SwarmJobStatus,
    patch: {
      resultText?: string | null;
      artifacts?: string[];
      error?: string | null;
      leaseUntil?: number | null;
      pid?: number | null;
    },
    nowSec?: number
  ): SwarmJobRecord | null {
    try {
      return this.jobsRepo.transition(
        jobId,
        fromStatuses,
        toStatus,
        patch,
        nowSec ?? this.clockSec()
      );
    } catch (err) {
      if (err instanceof InvalidJobTransitionError) {
        return null;
      }
      throw err;
    }
  }
}
