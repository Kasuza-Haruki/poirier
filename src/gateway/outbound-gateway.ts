import { createHash, randomUUID } from "node:crypto";
import { performance } from "node:perf_hooks";
import type { BotConfig } from "../config.js";
import type {
  HealthStatus,
  RiskAlert,
  SendImageParams,
  SendOutcome,
  SendOutcomeStatus,
  SendTextParams,
  TransportAdapter
} from "../driver/contract.js";
import type { AlertManager } from "./alerts.js";
import { type BreakerStatus, CircuitBreaker } from "./circuit-breaker.js";

export const DUPLICATE_WINDOW_SEC = 60;
const HOUR_WINDOW_SEC = 3600;
const DAY_WINDOW_SEC = 86_400;
const DEFER_BUFFER_SEC = 0.05;
const CONTINUATION_GAP_MIN_SEC = 1.2;
const CONTINUATION_GAP_MAX_SEC = 2.0;
const HHMM_RE = /^\d{2}:\d{2}$/;

export interface OutboundGatewayConfig {
  readonly bot: Pick<BotConfig["bot"], "allowed_groups">;
  readonly limits: BotConfig["limits"];
}

export interface OutboundResult {
  readonly ok: boolean;
  readonly status: SendOutcomeStatus;
  readonly reason?: string | undefined;
  readonly result?: SendOutcome | undefined;
}

export interface GatewayLogger {
  error(message: string): void;
  warn(message: string): void;
}

export interface OutboundGatewayOptions {
  readonly alerts?: AlertManager | undefined;
  readonly breaker?: CircuitBreaker | undefined;
  /** Monotonic clock returning seconds. Defaults to performance.now() / 1000. */
  readonly clock?: (() => number) | undefined;
  /** Wall-clock Unix epoch seconds for quiet_hours evaluation. Defaults to Date.now() / 1000. */
  readonly wallClock?: (() => number) | undefined;
  /** Sleeper accepting seconds. Defaults to setTimeout. */
  readonly sleeper?: ((sec: number) => Promise<void>) | undefined;
  /** Uniform RNG returning [0, 1). Defaults to Math.random. */
  readonly rng?: (() => number) | undefined;
  readonly logger?: GatewayLogger | undefined;
}

export interface SendTextOptions {
  readonly userKey?: string | undefined;
  readonly mentionNames?: string[] | undefined;
  readonly deferMaxSec?: number | undefined;
  readonly bypassCooldown?: boolean | undefined;
  readonly idempotencyPrefix?: string | undefined;
}

export interface SendTextChunksOptions {
  readonly userKey?: string | undefined;
  readonly mentionNames?: string[] | undefined;
  readonly deferMaxSec?: number | undefined;
  readonly idempotencyPrefix?: string | undefined;
}

export interface SendImageOptions {
  readonly userKey?: string | undefined;
  readonly deferMaxSec?: number | undefined;
  readonly bypassCooldown?: boolean | undefined;
  readonly idempotencyPrefix?: string | undefined;
}

export interface GatewayStatus {
  readonly sent: number;
  readonly failed: number;
  readonly unknown: number;
  readonly shadowBlocked: number;
  readonly dropped: Record<string, number>;
  readonly breaker: BreakerStatus;
}

interface InternalSendParams {
  readonly kind: "text" | "image";
  readonly groupId: string;
  readonly userKey?: string | undefined;
  readonly contentHash: string;
  readonly bypassCooldown: boolean;
  readonly continuationGap: boolean;
  readonly deferMaxSec: number;
  readonly idempotencyKey?: string | undefined;
  readonly doSend: (idempotencyKey: string) => Promise<SendOutcome>;
}

class AsyncMutex {
  private tail: Promise<void> = Promise.resolve();

  async runExclusive<T>(fn: () => Promise<T>): Promise<T> {
    let release!: () => void;
    const next = new Promise<void>((resolve) => {
      release = resolve;
    });
    const prev = this.tail;
    this.tail = prev.then(() => next);
    await prev;
    try {
      return await fn();
    } finally {
      release();
    }
  }
}

function sha256Hex(content: string | Buffer): string {
  return createHash("sha256").update(content).digest("hex");
}

function parseStrictHhmm(value: string): [number, number] | null {
  if (!HHMM_RE.test(value)) {
    return null;
  }
  const [hhRaw, mmRaw] = value.split(":");
  const hh = Number(hhRaw);
  const mm = Number(mmRaw);
  if (!Number.isInteger(hh) || !Number.isInteger(mm) || hh < 0 || hh > 23 || mm < 0 || mm > 59) {
    return null;
  }
  return [hh, mm];
}

function defaultSleeper(sec: number): Promise<void> {
  return new Promise<void>((resolve) => {
    setTimeout(resolve, Math.max(0, sec * 1000));
  });
}

/**
 * Single-writer anti-ban outbound gateway.
 *
 * Enforces whitelist, fail-closed quiet hours, 60s content dedup, per-user and
 * per-group cooldowns with bounded defer, rolling 1h/24h per-group caps,
 * human-like jitter, continuation spacing, idempotency keys, circuit breaker
 * integration, and strict zero-retry semantics on unknown send outcomes.
 */
export class OutboundGateway {
  readonly adapter: TransportAdapter;
  readonly config: OutboundGatewayConfig;
  readonly alerts: AlertManager | undefined;
  readonly breaker: CircuitBreaker;
  readonly clock: () => number;
  readonly wallClock: () => number;
  readonly sleeper: (sec: number) => Promise<void>;
  readonly rng: () => number;

  private readonly logger: GatewayLogger;
  private readonly mutex = new AsyncMutex();
  private readonly lastUser = new Map<string, number>();
  private readonly lastGroup = new Map<string, number>();
  private readonly groupTimes = new Map<string, number[]>();
  private readonly contentSeen = new Map<string, number>();
  private readonly dropped = new Map<string, number>();
  private sentCount = 0;
  private failedCount = 0;
  private unknownCount = 0;
  private shadowBlockedCount = 0;

  constructor(
    adapter: TransportAdapter,
    config: OutboundGatewayConfig,
    options: OutboundGatewayOptions = {}
  ) {
    this.adapter = adapter;
    this.config = config;
    this.alerts = options.alerts;
    this.clock = options.clock ?? (() => performance.now() / 1000);
    this.wallClock = options.wallClock ?? (() => Date.now() / 1000);
    this.sleeper = options.sleeper ?? defaultSleeper;
    this.rng = options.rng ?? Math.random;
    this.breaker =
      options.breaker ??
      new CircuitBreaker({
        failureThreshold: config.limits.breaker_failures,
        cooldownSec: config.limits.breaker_cooldown_sec,
        clock: this.clock
      });
    this.logger = options.logger ?? {
      error(message: string): void {
        console.error(message);
      },
      warn(message: string): void {
        console.warn(message);
      }
    };
  }

  private uniform(lo: number, hi: number): number {
    const sample = Math.min(1, Math.max(0, this.rng()));
    return lo + sample * (hi - lo);
  }

  private isGroupAllowed(groupId: string): boolean {
    const allowed = this.config.bot.allowed_groups;
    if (allowed.includes("*")) {
      return true;
    }
    return allowed.includes(groupId);
  }

  /**
   * Fail-closed quiet-hours check: any malformed window, equal start/end,
   * invalid timestamp, or unsupported IANA timezone is treated as quiet.
   */
  isQuiet(nowWallSec?: number): boolean {
    const quiet = this.config.limits.quiet_hours;
    if (quiet.length === 0) {
      return false;
    }
    if (quiet.length !== 2) {
      this.logger.error(
        `malformed quiet_hours length=${quiet.length}; treating as quiet to fail closed`
      );
      return true;
    }
    const startRaw = quiet[0];
    const endRaw = quiet[1];
    if (typeof startRaw !== "string" || typeof endRaw !== "string") {
      this.logger.error("malformed quiet_hours entries; treating as quiet to fail closed");
      return true;
    }
    const startParsed = parseStrictHhmm(startRaw);
    const endParsed = parseStrictHhmm(endRaw);
    if (startParsed === null || endParsed === null) {
      this.logger.error(
        `invalid quiet_hours value (${startRaw}, ${endRaw}); treating as quiet to fail closed`
      );
      return true;
    }
    const start = startParsed[0] * 60 + startParsed[1];
    const end = endParsed[0] * 60 + endParsed[1];
    if (start === end) {
      this.logger.error(
        `degenerate quiet_hours (${startRaw} == ${endRaw}); treating as quiet to fail closed`
      );
      return true;
    }

    const wallSec = nowWallSec === undefined ? this.wallClock() : nowWallSec;
    if (!Number.isFinite(wallSec)) {
      this.logger.error("non-finite wall clock timestamp; treating as quiet to fail closed");
      return true;
    }

    const timeZone = this.config.limits.timezone;
    let formatter: Intl.DateTimeFormat;
    try {
      if (!timeZone || timeZone.trim().length === 0) {
        throw new RangeError("empty timezone");
      }
      formatter = new Intl.DateTimeFormat("en-US", {
        timeZone,
        hourCycle: "h23",
        hour: "2-digit",
        minute: "2-digit"
      });
    } catch {
      this.logger.error(
        `invalid timezone '${timeZone}'; treating as quiet to fail closed`
      );
      return true;
    }

    let parts: Intl.DateTimeFormatPart[];
    try {
      parts = formatter.formatToParts(new Date(wallSec * 1000));
    } catch {
      this.logger.error("failed to format local time for quiet_hours; failing closed");
      return true;
    }
    const hourStr = parts.find((part) => part.type === "hour")?.value;
    const minStr = parts.find((part) => part.type === "minute")?.value;
    const hourRaw = Number(hourStr);
    const minute = Number(minStr);
    if (!Number.isInteger(hourRaw) || !Number.isInteger(minute) || minute < 0 || minute > 59) {
      this.logger.error("unexpected Intl hour/minute output; treating as quiet to fail closed");
      return true;
    }
    const hour = hourRaw === 24 ? 0 : hourRaw;
    if (hour < 0 || hour > 23) {
      this.logger.error("out-of-range Intl hour output; treating as quiet to fail closed");
      return true;
    }
    const cur = hour * 60 + minute;
    if (start < end) {
      return cur >= start && cur < end;
    }
    return cur >= start || cur < end;
  }

  private recordDrop(reason: string): OutboundResult {
    this.dropped.set(reason, (this.dropped.get(reason) ?? 0) + 1);
    return { ok: false, status: "dropped", reason };
  }

  private pruneContentSeen(now: number): void {
    for (const [key, seenAt] of this.contentSeen) {
      if (now - seenAt >= DUPLICATE_WINDOW_SEC) {
        this.contentSeen.delete(key);
      } else {
        break;
      }
    }
  }

  private recordContentSeen(key: string, now: number): void {
    this.contentSeen.delete(key);
    this.contentSeen.set(key, now);
    this.pruneContentSeen(now);
  }

  private getGroupTimes(groupId: string, now: number): number[] {
    let times = this.groupTimes.get(groupId);
    if (times === undefined) {
      times = [];
      this.groupTimes.set(groupId, times);
    }
    const dayCutoff = now - DAY_WINDOW_SEC;
    let firstValid = 0;
    while (firstValid < times.length) {
      const ts = times[firstValid];
      if (ts === undefined || ts < dayCutoff) {
        firstValid += 1;
      } else {
        break;
      }
    }
    if (firstValid > 0) {
      times.splice(0, firstValid);
    }
    return times;
  }

  private computeJitterDelay(continuationGap: boolean): number {
    const limits = this.config.limits;
    let delay = 0;
    if (continuationGap) {
      if (limits.max_send_gap_sec > 0) {
        let lo = Math.max(CONTINUATION_GAP_MIN_SEC, limits.min_send_gap_sec);
        let hi = Math.max(CONTINUATION_GAP_MAX_SEC, limits.max_send_gap_sec);
        if (lo > hi) {
          [lo, hi] = [hi, lo];
        }
        delay = this.uniform(lo, hi);
      }
      return delay;
    }
    if (limits.read_delay_max_sec > 0) {
      const lo = Math.min(limits.read_delay_min_sec, limits.read_delay_max_sec);
      const hi = Math.max(limits.read_delay_min_sec, limits.read_delay_max_sec);
      delay += this.uniform(lo, hi);
    }
    if (limits.max_send_gap_sec > 0) {
      const lo = Math.min(limits.min_send_gap_sec, limits.max_send_gap_sec);
      const hi = Math.max(limits.min_send_gap_sec, limits.max_send_gap_sec);
      delay += this.uniform(lo, hi);
    }
    return delay;
  }

  private async notify(title: string, body: string, imagePng?: Buffer): Promise<void> {
    if (this.alerts !== undefined) {
      await this.alerts.send(title, body, { imagePng, now: this.clock() });
    }
  }

  async sendAlert(title: string, body: string, imagePng?: Buffer): Promise<void> {
    await this.notify(title, body, imagePng);
  }

  // ------------------------------------------------------------------ health
  async handleRiskAlerts(alerts: readonly RiskAlert[]): Promise<void> {
    const now = this.clock();
    for (const alert of alerts) {
      const outcome = this.breaker.recordRiskAlert(alert, now);
      if (outcome.duplicate) {
        continue;
      }
      await this.notify(
        outcome.reason,
        `检测到风险提示（${alert.kind}）：${alert.text}。已熔断发送，请人工处理。`
      );
    }
  }

  async checkHealth(health: HealthStatus): Promise<boolean> {
    const now = this.clock();
    if (
      health.loginState === "qr_required" ||
      health.loginState === "confirm_required" ||
      health.loginState === "crashed"
    ) {
      this.breaker.trip(`login_state:${health.loginState}`, now);
      let qr: Buffer | undefined;
      if (health.loginState === "qr_required" || health.loginState === "confirm_required") {
        try {
          const qrRes = await this.adapter.loginQr();
          if (qrRes.ok && qrRes.png) {
            qr = qrRes.png;
          }
        } catch {
          qr = undefined;
        }
      }
      await this.notify(
        "微信登录异常",
        `当前登录状态：${health.loginState}。已熔断发送，请人工扫码或确认登录。`,
        qr
      );
      return false;
    }

    if (health.loginState === "logged_in") {
      if (!health.ok || !health.wechatRunning) {
        this.breaker.trip("wechat_unhealthy", now);
        await this.notify(
          "微信运行异常",
          "微信进程或驱动状态异常。已熔断发送，请人工检查。"
        );
        return false;
      }
      this.breaker.recordPollHealthy(now);
      return true;
    }

    // Cold-start `unknown` never trips and never clears the breaker.
    return false;
  }

  /**
   * Tracks consecutive poll failures and trips + alerts only when the breaker
   * hits `pollFailureThreshold` (default 3).
   */
  async recordPollFailure(detail = ""): Promise<boolean> {
    const tripped = this.breaker.recordPollFailure(this.clock());
    if (tripped) {
      await this.notify(
        "轮询失败",
        `连续 ${this.breaker.pollFailureThreshold} 次轮询驱动失败：${detail.slice(0, 200)}。已熔断发送，请人工检查驱动与微信。`
      );
    }
    return tripped;
  }

  /** Immediate poll-failure trip when the caller already counted consecutive failures. */
  async reportPollFailure(detail = ""): Promise<void> {
    this.breaker.trip("poll_failed", this.clock());
    await this.notify(
      "轮询失败",
      `连续 ${this.breaker.pollFailureThreshold} 次轮询驱动失败：${detail.slice(0, 200)}。已熔断发送，请人工检查驱动与微信。`
    );
  }

  notePollHealthy(): void {
    this.breaker.recordPollHealthy(this.clock());
  }

  // ------------------------------------------------------------------ send
  async sendText(
    groupId: string,
    text: string,
    options: SendTextOptions = {}
  ): Promise<OutboundResult> {
    const digest = sha256Hex(text);
    const idempotencyKey =
      options.idempotencyPrefix && options.idempotencyPrefix.length > 0
        ? `${options.idempotencyPrefix}:${digest.slice(0, 16)}`
        : undefined;
    const mentionNames = options.mentionNames;
    return this.enqueueSend({
      kind: "text",
      groupId,
      userKey: options.userKey,
      contentHash: digest,
      bypassCooldown: options.bypassCooldown ?? false,
      continuationGap: false,
      deferMaxSec: options.deferMaxSec ?? 0,
      idempotencyKey,
      doSend: (key) => {
        const params: SendTextParams =
          mentionNames !== undefined
            ? { groupId, text, idempotencyKey: key, mentionNames }
            : { groupId, text, idempotencyKey: key };
        return this.adapter.sendText(params);
      }
    });
  }

  async sendTextChunks(
    groupId: string,
    chunks: readonly string[],
    options: SendTextChunksOptions = {}
  ): Promise<OutboundResult[]> {
    const clean = chunks.filter((chunk) => chunk.trim().length > 0);
    if (clean.length === 0) {
      return [];
    }
    const firstChunk = clean[0]!;
    const first = await this.sendText(groupId, firstChunk, {
      userKey: options.userKey,
      mentionNames: options.mentionNames,
      deferMaxSec: options.deferMaxSec,
      idempotencyPrefix: options.idempotencyPrefix
    });
    const results: OutboundResult[] = [first];
    if (!first.ok) {
      return results;
    }
    for (const chunk of clean.slice(1)) {
      const digest = sha256Hex(chunk);
      const idempotencyKey =
        options.idempotencyPrefix && options.idempotencyPrefix.length > 0
          ? `${options.idempotencyPrefix}:${digest.slice(0, 16)}`
          : undefined;
      const res = await this.enqueueSend({
        kind: "text",
        groupId,
        userKey: options.userKey,
        contentHash: digest,
        bypassCooldown: true,
        continuationGap: true,
        deferMaxSec: 0,
        idempotencyKey,
        doSend: (key) =>
          this.adapter.sendText({
            groupId,
            text: chunk,
            idempotencyKey: key,
            mentionNames: []
          })
      });
      results.push(res);
      if (!res.ok) {
        break;
      }
    }
    return results;
  }

  async sendImage(
    groupId: string,
    png: Buffer,
    options: SendImageOptions = {}
  ): Promise<OutboundResult> {
    const digest = sha256Hex(png);
    const idempotencyKey =
      options.idempotencyPrefix && options.idempotencyPrefix.length > 0
        ? `${options.idempotencyPrefix}:${digest.slice(0, 16)}`
        : undefined;
    return this.enqueueSend({
      kind: "image",
      groupId,
      userKey: options.userKey,
      contentHash: digest,
      bypassCooldown: options.bypassCooldown ?? false,
      continuationGap: false,
      deferMaxSec: options.deferMaxSec ?? 0,
      idempotencyKey,
      doSend: (key) => {
        const params: SendImageParams = { groupId, png, idempotencyKey: key };
        return this.adapter.sendImage(params);
      }
    });
  }

  private async enqueueSend(params: InternalSendParams): Promise<OutboundResult> {
    return this.mutex.runExclusive(async () => {
      let now = this.clock();
      const limits = this.config.limits;
      if (this.breaker.isOpen(now)) {
        return { ok: false, status: "blocked", reason: "circuit_open" };
      }
      if (!this.isGroupAllowed(params.groupId)) {
        return this.recordDrop("group_not_allowed");
      }
      if (this.isQuiet(this.wallClock())) {
        return this.recordDrop("quiet_hours");
      }

      const dupKey = `${params.groupId}\0${params.kind}\0${params.contentHash}`;
      const lastSame = this.contentSeen.get(dupKey);
      if (lastSame !== undefined && now - lastSame < DUPLICATE_WINDOW_SEC) {
        return this.recordDrop("duplicate");
      }

      const userCooldownKey =
        params.userKey && params.userKey.length > 0
          ? `${params.groupId}\0${params.userKey}`
          : null;

      if (!params.bypassCooldown) {
        const remU = this.remainingCooldown(
          userCooldownKey === null ? undefined : this.lastUser.get(userCooldownKey),
          now,
          limits.per_user_cooldown_sec
        );
        const remG = this.remainingCooldown(
          this.lastGroup.get(params.groupId),
          now,
          limits.per_group_cooldown_sec
        );
        const rem = Math.max(remU, remG);
        if (rem > 0) {
          if (params.deferMaxSec > 0 && rem <= params.deferMaxSec) {
            await this.sleeper(rem + DEFER_BUFFER_SEC);
            now = this.clock();
            if (this.breaker.isOpen(now)) {
              return { ok: false, status: "blocked", reason: "circuit_open" };
            }
            if (this.isQuiet(this.wallClock())) {
              return this.recordDrop("quiet_hours");
            }
            const lastAfterDefer = this.contentSeen.get(dupKey);
            if (lastAfterDefer !== undefined && now - lastAfterDefer < DUPLICATE_WINDOW_SEC) {
              return this.recordDrop("duplicate");
            }
            if (
              this.remainingCooldown(
                userCooldownKey === null ? undefined : this.lastUser.get(userCooldownKey),
                now,
                limits.per_user_cooldown_sec
              ) > 0
            ) {
              return this.recordDrop("user_cooldown");
            }
            if (
              this.remainingCooldown(
                this.lastGroup.get(params.groupId),
                now,
                limits.per_group_cooldown_sec
              ) > 0
            ) {
              return this.recordDrop("group_cooldown");
            }
          } else {
            return this.recordDrop(remU > 0 ? "user_cooldown" : "group_cooldown");
          }
        }
      }

      const times = this.getGroupTimes(params.groupId, now);
      const hourCutoff = now - HOUR_WINDOW_SEC;
      let hourCount = 0;
      for (const ts of times) {
        if (ts >= hourCutoff) {
          hourCount += 1;
        }
      }
      if (limits.per_group_hour > 0 && hourCount >= limits.per_group_hour) {
        return this.recordDrop("group_hour_limit");
      }
      if (limits.per_group_day > 0 && times.length >= limits.per_group_day) {
        return this.recordDrop("group_day_limit");
      }

      const delay = this.computeJitterDelay(params.continuationGap);
      if (delay > 0) {
        await this.sleeper(delay);
        now = this.clock();
      }

      if (!this.breaker.tryAcquire(now)) {
        return { ok: false, status: "blocked", reason: "circuit_open" };
      }
      if (this.isQuiet(this.wallClock())) {
        this.breaker.releaseTrial();
        return this.recordDrop("quiet_hours");
      }

      const key = params.idempotencyKey ?? randomUUID().replaceAll("-", "");
      let outcome: SendOutcome;
      try {
        // Exactly one attempt — never auto-retry sends on timeout or error.
        outcome = await params.doSend(key);
      } catch (err) {
        const detail = err instanceof Error ? err.message || err.name : String(err);
        const reason = `exception:${detail}`;
        outcome = { ok: false, status: "unknown", reason, idempotencyKey: key };
      }
      now = this.clock();

      if (outcome.ok && outcome.status === "sent") {
        this.recordContentSeen(dupKey, now);
        if (userCooldownKey !== null) {
          this.lastUser.set(userCooldownKey, now);
        }
        this.lastGroup.set(params.groupId, now);
        this.getGroupTimes(params.groupId, now).push(now);
        this.breaker.recordSuccess();
        this.sentCount += 1;
        return { ok: true, status: "sent", result: outcome };
      }

      if (outcome.status === "shadow_blocked") {
        this.breaker.releaseTrial();
        this.shadowBlockedCount += 1;
        return {
          ok: false,
          status: "shadow_blocked",
          reason: outcome.reason ?? "shadow_mode",
          result: outcome
        };
      }

      if (outcome.status === "blocked" || outcome.status === "dropped") {
        this.breaker.releaseTrial();
        return {
          ok: false,
          status: outcome.status,
          reason: outcome.reason,
          result: outcome
        };
      }

      if (outcome.status === "unknown") {
        this.unknownCount += 1;
        const reason = outcome.reason ?? "send_unknown";
        const tripped = this.breaker.recordFailure(reason, now);
        if (tripped) {
          await this.notify(
            "发送熔断",
            `连续发送失败或状态未知（${this.breaker.failures} 次），已熔断发送 ${Math.floor(limits.breaker_cooldown_sec)} 秒。`
          );
        }
        return { ok: false, status: "unknown", reason, result: outcome };
      }

      this.failedCount += 1;
      const reason = outcome.reason ?? "send_failed";
      const tripped = this.breaker.recordFailure(reason, now);
      if (tripped) {
        await this.notify(
          "发送熔断",
          `连续发送失败（${this.breaker.failures} 次），已熔断发送 ${Math.floor(limits.breaker_cooldown_sec)} 秒。`
        );
      }
      return { ok: false, status: "failed", reason, result: outcome };
    });
  }

  private remainingCooldown(lastTs: number | undefined, now: number, cooldownSec: number): number {
    if (lastTs === undefined || cooldownSec <= 0) {
      return 0;
    }
    const elapsed = now - lastTs;
    return elapsed < cooldownSec ? cooldownSec - elapsed : 0;
  }

  status(): GatewayStatus {
    const dropped: Record<string, number> = {};
    for (const [reason, count] of this.dropped) {
      dropped[reason] = count;
    }
    return {
      sent: this.sentCount,
      failed: this.failedCount,
      unknown: this.unknownCount,
      shadowBlocked: this.shadowBlockedCount,
      dropped,
      breaker: this.breaker.status(this.clock())
    };
  }
}
