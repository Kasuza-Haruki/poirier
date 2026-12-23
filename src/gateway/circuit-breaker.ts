import { performance } from "node:perf_hooks";
import type { RiskAlert } from "../driver/contract.js";

export type { RiskAlert };

export const DEFAULT_FAILURE_THRESHOLD = 3;
export const DEFAULT_COOLDOWN_SEC = 1800;
export const DEFAULT_POLL_FAILURE_THRESHOLD = 3;
export const RISK_DEDUPE_TTL_SEC = 600;
export const RISK_DEDUPE_MAX = 256;

export type BreakerState = "closed" | "open" | "half_open";

export interface RiskAlertOutcome {
  readonly duplicate: boolean;
  readonly tripped: boolean;
  readonly reason: string;
}

export interface BreakerStatus {
  readonly state: BreakerState;
  readonly open: boolean;
  readonly reason: string | null;
  readonly failures: number;
  readonly consecutivePollFailures: number;
  readonly retryAfterSec: number;
  readonly tripCount: number;
  readonly halfOpenInFlight: boolean;
}

export interface CircuitBreakerOptions {
  readonly failureThreshold?: number | undefined;
  readonly cooldownSec?: number | undefined;
  readonly pollFailureThreshold?: number | undefined;
  readonly riskDedupeTtlSec?: number | undefined;
  readonly riskDedupeMax?: number | undefined;
  /** Monotonic clock returning seconds. Defaults to performance.now() / 1000. */
  readonly clock?: (() => number) | undefined;
}

export function isRecoveryReason(reason: string | null): boolean {
  if (reason === null) {
    return true;
  }
  return (
    reason.startsWith("login_state:") ||
    reason === "wechat_unhealthy" ||
    reason === "poll_failed"
  );
}

/**
 * Outbound send circuit breaker.
 *
 * - Trips after `failureThreshold` consecutive send failures (default 3) or
 *   `pollFailureThreshold` consecutive poll failures (default 3).
 * - Uses an open -> half_open (single trial) -> closed/open state machine.
 * - `risk:*` and send-failure trips expire strictly by cooldown and are never
 *   cleared by a healthy poll or login check.
 * - Cold-start `unknown` health states never trip the breaker.
 */
export class CircuitBreaker {
  readonly failureThreshold: number;
  readonly cooldownSec: number;
  readonly pollFailureThreshold: number;
  readonly riskDedupeTtlSec: number;
  readonly riskDedupeMax: number;
  readonly clock: () => number;

  state: BreakerState = "closed";
  failures = 0;
  consecutivePollFailures = 0;
  trippedUntil: number | null = null;
  reason: string | null = null;
  tripCount = 0;
  halfOpenInFlight = false;

  /**
   * Floor timestamp preventing a subsequent recovery-type trip (for example
   * `login_state:qr_required`) from letting a healthy poll clear an active
   * `risk:*` or send-failure cooldown early.
   */
  private protectedUntil: number | null = null;
  private readonly riskSeen = new Map<string, number>();

  constructor(options: CircuitBreakerOptions = {}) {
    this.failureThreshold = options.failureThreshold ?? DEFAULT_FAILURE_THRESHOLD;
    this.cooldownSec = options.cooldownSec ?? DEFAULT_COOLDOWN_SEC;
    this.pollFailureThreshold = options.pollFailureThreshold ?? DEFAULT_POLL_FAILURE_THRESHOLD;
    this.riskDedupeTtlSec = options.riskDedupeTtlSec ?? RISK_DEDUPE_TTL_SEC;
    this.riskDedupeMax = options.riskDedupeMax ?? RISK_DEDUPE_MAX;
    this.clock = options.clock ?? (() => performance.now() / 1000);
  }

  private resolveNow(now?: number): number {
    return now === undefined ? this.clock() : now;
  }

  private advanceState(now: number): void {
    if (this.state === "open" && this.trippedUntil !== null && now >= this.trippedUntil) {
      this.state = "half_open";
      this.halfOpenInFlight = false;
      this.trippedUntil = null;
    }
  }

  private pruneExpiredRisk(now: number): void {
    for (const [key, seenAt] of this.riskSeen) {
      if (now - seenAt >= this.riskDedupeTtlSec) {
        this.riskSeen.delete(key);
      } else {
        break;
      }
    }
  }

  isOpen(now?: number): boolean {
    const current = this.resolveNow(now);
    this.advanceState(current);
    return this.state === "open";
  }

  /**
   * Checks whether an outbound send may proceed.
   *
   * Unlike `isOpen()`, this reserves the single trial slot when the breaker
   * is in `half_open` so concurrent callers cannot race past the trial.
   */
  tryAcquire(now?: number): boolean {
    const current = this.resolveNow(now);
    this.advanceState(current);
    if (this.state === "open") {
      return false;
    }
    if (this.state === "half_open") {
      if (this.halfOpenInFlight) {
        return false;
      }
      this.halfOpenInFlight = true;
      return true;
    }
    return true;
  }

  /** Releases a reserved half-open trial when the send was skipped before calling the driver. */
  releaseTrial(): void {
    if (this.state === "half_open") {
      this.halfOpenInFlight = false;
    }
  }

  trip(reason: string, now?: number): void {
    const current = this.resolveNow(now);
    const until = current + this.cooldownSec;
    this.state = "open";
    this.trippedUntil = until;
    this.reason = reason;
    if (!isRecoveryReason(reason)) {
      this.failures = Math.max(this.failures, this.failureThreshold);
      this.protectedUntil =
        this.protectedUntil === null ? until : Math.max(this.protectedUntil, until);
    }
    this.tripCount += 1;
    this.halfOpenInFlight = false;
  }

  recordFailure(reason = "send_failed", now?: number): boolean {
    const current = this.resolveNow(now);
    this.advanceState(current);
    if (this.state === "open") {
      return true;
    }
    if (this.state === "half_open") {
      this.trip(reason || this.reason || "send_failed", current);
      return true;
    }
    this.failures += 1;
    if (this.failures >= this.failureThreshold) {
      this.trip(reason, current);
      return true;
    }
    return false;
  }

  recordSuccess(): void {
    this.failures = 0;
    this.halfOpenInFlight = false;
    if (this.state === "half_open") {
      this.state = "closed";
      this.trippedUntil = null;
      this.reason = null;
      this.protectedUntil = null;
    }
  }

  /**
   * Deduplicates replayed risk alerts for `riskDedupeTtlSec` (LRU capped at
   * `riskDedupeMax`) and trips the breaker for non-duplicate alerts.
   */
  recordRiskAlert(alert: RiskAlert, now?: number): RiskAlertOutcome {
    const current = this.resolveNow(now);
    const reason = `risk:${alert.kind}`;
    const key = JSON.stringify([alert.seq ?? null, alert.kind, alert.text, alert.ts]);
    const seenAt = this.riskSeen.get(key);
    if (seenAt !== undefined && current - seenAt < this.riskDedupeTtlSec) {
      return { duplicate: true, tripped: false, reason };
    }
    if (seenAt !== undefined) {
      this.riskSeen.delete(key);
    }
    this.riskSeen.set(key, current);
    this.pruneExpiredRisk(current);
    while (this.riskSeen.size > this.riskDedupeMax) {
      const oldestKey = this.riskSeen.keys().next().value;
      if (oldestKey === undefined) {
        break;
      }
      this.riskSeen.delete(oldestKey);
    }
    this.trip(reason, current);
    return { duplicate: false, tripped: true, reason };
  }

  /**
   * Tracks consecutive poll failures and trips with `poll_failed` once the
   * count reaches `pollFailureThreshold` (default 3).
   */
  recordPollFailure(now?: number): boolean {
    const current = this.resolveNow(now);
    this.consecutivePollFailures += 1;
    if (this.consecutivePollFailures >= this.pollFailureThreshold) {
      this.trip("poll_failed", current);
      return true;
    }
    return false;
  }

  /**
   * Clears only recovery-related trips (`login_state:*`, `wechat_unhealthy`,
   * `poll_failed`). Never clears `risk:*` or send-failure cooldowns.
   */
  recordPollHealthy(now?: number): boolean {
    const current = this.resolveNow(now);
    this.consecutivePollFailures = 0;
    this.advanceState(current);
    if (this.protectedUntil !== null && current < this.protectedUntil) {
      return false;
    }
    if (this.reason === null || !isRecoveryReason(this.reason)) {
      return false;
    }
    this.state = "closed";
    this.trippedUntil = null;
    this.reason = null;
    this.halfOpenInFlight = false;
    return true;
  }

  /**
   * Applies a health login state transition. Cold-start `unknown` never trips
   * and never resets the breaker.
   */
  recordHealthState(
    loginState: string,
    ok: boolean,
    wechatRunning: boolean,
    now?: number
  ): boolean {
    const current = this.resolveNow(now);
    if (
      loginState === "qr_required" ||
      loginState === "confirm_required" ||
      loginState === "crashed"
    ) {
      this.trip(`login_state:${loginState}`, current);
      return false;
    }
    if (loginState === "logged_in") {
      if (!ok || !wechatRunning) {
        this.trip("wechat_unhealthy", current);
        return false;
      }
      this.recordPollHealthy(current);
      return true;
    }
    return false;
  }

  reset(): void {
    this.state = "closed";
    this.failures = 0;
    this.consecutivePollFailures = 0;
    this.trippedUntil = null;
    this.reason = null;
    this.halfOpenInFlight = false;
    this.protectedUntil = null;
  }

  status(now?: number): BreakerStatus {
    const current = this.resolveNow(now);
    this.advanceState(current);
    const open = this.state === "open";
    const retryAfterSec =
      open && this.trippedUntil !== null ? Math.max(0, this.trippedUntil - current) : 0;
    return {
      state: this.state,
      open,
      reason: this.reason,
      failures: this.failures,
      consecutivePollFailures: this.consecutivePollFailures,
      retryAfterSec,
      tripCount: this.tripCount,
      halfOpenInFlight: this.halfOpenInFlight
    };
  }
}
