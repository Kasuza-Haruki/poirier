import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type {
  HealthStatus,
  LoginQrResult,
  RiskAlert,
  SendImageParams,
  SendOutcome,
  SendTextParams,
  TransportAdapter
} from "../src/driver/contract.js";
import {
  AlertManager,
  isFeishuWebhook,
  type AlertFetchLike
} from "../src/gateway/alerts.js";
import {
  CircuitBreaker,
  RISK_DEDUPE_MAX,
  RISK_DEDUPE_TTL_SEC
} from "../src/gateway/circuit-breaker.js";
import {
  HeavySlotInsufficientMemoryError,
  HeavySlotTimeoutError,
  HeavyTaskSlot,
  readLinuxMemAvailableMb
} from "../src/gateway/heavy-slot.js";
import {
  DUPLICATE_WINDOW_SEC,
  OutboundGateway,
  type OutboundGatewayConfig
} from "../src/gateway/outbound-gateway.js";

function sha256Prefix16(value: string | Buffer): string {
  return createHash("sha256").update(value).digest("hex").slice(0, 16);
}

function makeConfig(overrides: {
  allowedGroups?: string[];
  quietHours?: string[];
  timezone?: string;
  perUserCooldownSec?: number;
  perGroupCooldownSec?: number;
  perGroupHour?: number;
  perGroupDay?: number;
  minSendGapSec?: number;
  maxSendGapSec?: number;
  readDelayMinSec?: number;
  readDelayMaxSec?: number;
  breakerFailures?: number;
  breakerCooldownSec?: number;
} = {}): OutboundGatewayConfig {
  const base = parseConfig({
    bot: {
      allowed_groups: overrides.allowedGroups ?? ["g1", "g2"],
      owner_wxids: ["wxid_owner_test"]
    },
    limits: {
      min_send_gap_sec: overrides.minSendGapSec ?? 0,
      max_send_gap_sec: overrides.maxSendGapSec ?? 0,
      read_delay_min_sec: overrides.readDelayMinSec ?? 0,
      read_delay_max_sec: overrides.readDelayMaxSec ?? 0,
      per_user_cooldown_sec: overrides.perUserCooldownSec ?? 0,
      per_group_cooldown_sec: overrides.perGroupCooldownSec ?? 0,
      per_group_hour: overrides.perGroupHour ?? 120,
      per_group_day: overrides.perGroupDay ?? 500,
      quiet_hours: [],
      timezone: "Asia/Shanghai",
      breaker_failures: overrides.breakerFailures ?? 3,
      breaker_cooldown_sec: overrides.breakerCooldownSec ?? 1800
    }
  });
  return {
    bot: { allowed_groups: base.bot.allowed_groups },
    limits: {
      ...base.limits,
      ...(overrides.quietHours !== undefined ? { quiet_hours: overrides.quietHours } : {}),
      ...(overrides.timezone !== undefined ? { timezone: overrides.timezone } : {})
    }
  };
}

interface FakeAdapter {
  adapter: TransportAdapter;
  sentTexts: SendTextParams[];
  sentImages: SendImageParams[];
  sendTextImpl: (params: SendTextParams) => Promise<SendOutcome>;
  sendImageImpl: (params: SendImageParams) => Promise<SendOutcome>;
  loginQrImpl: () => Promise<LoginQrResult>;
}

function makeFakeAdapter(): FakeAdapter {
  const sentTexts: SendTextParams[] = [];
  const sentImages: SendImageParams[] = [];
  const state: FakeAdapter = {
    sentTexts,
    sentImages,
    sendTextImpl: async (params) => ({
      ok: true,
      status: "sent",
      idempotencyKey: params.idempotencyKey,
      seen: true
    }),
    sendImageImpl: async (params) => ({
      ok: true,
      status: "sent",
      idempotencyKey: params.idempotencyKey,
      seen: true
    }),
    loginQrImpl: async () => ({ ok: true, png: Buffer.from("fake-qr-png") }),
    adapter: {
      health: async () => ({
        ok: true,
        loginState: "logged_in",
        wechatRunning: true,
        warnings: []
      }),
      pollEvents: async () => ({
        epoch: "e1",
        nextSeq: 0,
        events: [],
        epochChanged: false
      }),
      sendText: async (params) => {
        sentTexts.push(params);
        return state.sendTextImpl(params);
      },
      sendImage: async (params) => {
        sentImages.push(params);
        return state.sendImageImpl(params);
      },
      verifySender: async () => ({ ok: false, reason: "unsupported" }),
      getAvatar: async () => ({ ok: false, reason: "unsupported" }),
      applySettings: async () => ({ ok: true, results: {} }),
      loginQr: async () => state.loginQrImpl(),
      dumpA11y: async () => ({ ok: true, nodeCount: 0, tree: null }),
      close: async () => undefined
    }
  };
  return state;
}

function shanghaiEpochSec(isoWithOffset: string): number {
  return Date.parse(isoWithOffset) / 1000;
}

describe("CircuitBreaker", () => {
  it("trips at threshold 3, stays open during cooldown, allows single half-open trial, and closes on success", () => {
    let now = 100;
    const breaker = new CircuitBreaker({
      failureThreshold: 3,
      cooldownSec: 1800,
      clock: () => now
    });

    expect(breaker.recordFailure("e1")).toBe(false);
    expect(breaker.recordFailure("e2")).toBe(false);
    expect(breaker.isOpen()).toBe(false);
    expect(breaker.recordFailure("e3")).toBe(true);
    expect(breaker.state).toBe("open");
    expect(breaker.tripCount).toBe(1);
    expect(breaker.isOpen(1899)).toBe(true);
    expect(breaker.status(1899).retryAfterSec).toBe(1);

    // Cooldown elapsed -> half-open, only one trial may run concurrently.
    now = 1900;
    expect(breaker.isOpen()).toBe(false);
    expect(breaker.state).toBe("half_open");
    expect(breaker.tryAcquire()).toBe(true);
    expect(breaker.tryAcquire()).toBe(false);

    // Successful trial closes the breaker and resets counters.
    breaker.recordSuccess();
    expect(breaker.state).toBe("closed");
    expect(breaker.failures).toBe(0);
    expect(breaker.reason).toBeNull();
    expect(breaker.tryAcquire()).toBe(true);
  });

  it("re-trips immediately when a single half-open trial fails", () => {
    let now = 0;
    const breaker = new CircuitBreaker({
      failureThreshold: 3,
      cooldownSec: 1800,
      clock: () => now
    });
    breaker.trip("send_failed", 0);
    now = 1800;
    expect(breaker.tryAcquire()).toBe(true);
    expect(breaker.state).toBe("half_open");

    expect(breaker.recordFailure("still_broken", 1801)).toBe(true);
    expect(breaker.state).toBe("open");
    expect(breaker.tripCount).toBe(2);
    expect(breaker.trippedUntil).toBe(3601);
    expect(breaker.tryAcquire(1802)).toBe(false);
  });

  it("deduplicates risk alerts for 600s with LRU cap 256 and never clears risk cooldown on healthy poll", () => {
    let now = 10;
    const breaker = new CircuitBreaker({
      cooldownSec: 1800,
      clock: () => now
    });
    const alert: RiskAlert = { seq: 1, kind: "ban_warning", text: "账号存在风险", ts: 100 };

    const first = breaker.recordRiskAlert(alert);
    expect(first).toEqual({ duplicate: false, tripped: true, reason: "risk:ban_warning" });
    expect(breaker.tripCount).toBe(1);

    // Replayed within 600s -> ignored.
    now = 10 + RISK_DEDUPE_TTL_SEC - 1;
    expect(breaker.recordRiskAlert(alert)).toEqual({
      duplicate: true,
      tripped: false,
      reason: "risk:ban_warning"
    });
    expect(breaker.tripCount).toBe(1);

    // Healthy poll MUST NOT clear risk:* even if a recovery trip happened afterward.
    breaker.trip("login_state:qr_required", now);
    expect(breaker.recordPollHealthy(now + 1)).toBe(false);
    expect(breaker.isOpen(now + 1)).toBe(true);

    // After 600s dedup expires, the same risk alert can trip again.
    now = 10 + RISK_DEDUPE_TTL_SEC;
    expect(breaker.recordRiskAlert(alert).duplicate).toBe(false);
    expect(breaker.tripCount).toBe(3);

    // Verify LRU 256 eviction: insert 257 distinct alerts -> alert #0 evicted.
    const lruBreaker = new CircuitBreaker({ cooldownSec: 1800, clock: () => now });
    for (let i = 0; i <= RISK_DEDUPE_MAX; i += 1) {
      lruBreaker.recordRiskAlert({ seq: i, kind: "warn", text: `m${i}`, ts: i }, now);
    }
    expect(
      lruBreaker.recordRiskAlert({ seq: 0, kind: "warn", text: "m0", ts: 0 }, now).duplicate
    ).toBe(false);
    expect(
      lruBreaker.recordRiskAlert({ seq: 2, kind: "warn", text: "m2", ts: 2 }, now).duplicate
    ).toBe(true);
  });

  it("clears only recovery-type trips on healthy poll, trips on 3 consecutive poll failures, and ignores cold-start unknown", () => {
    let now = 50;
    const breaker = new CircuitBreaker({ cooldownSec: 1800, clock: () => now });

    // Cold-start unknown never trips.
    expect(breaker.recordHealthState("unknown", false, false, now)).toBe(false);
    expect(breaker.state).toBe("closed");

    // 3 consecutive poll failures trip poll_failed.
    expect(breaker.recordPollFailure(now)).toBe(false);
    expect(breaker.recordPollFailure(now + 1)).toBe(false);
    expect(breaker.recordPollFailure(now + 2)).toBe(true);
    expect(breaker.reason).toBe("poll_failed");
    expect(breaker.isOpen(now + 2)).toBe(true);

    // Healthy poll clears poll_failed.
    expect(breaker.recordPollHealthy(now + 3)).toBe(true);
    expect(breaker.state).toBe("closed");
    expect(breaker.consecutivePollFailures).toBe(0);

    // Healthy poll clears login_state:* and wechat_unhealthy.
    breaker.trip("login_state:qr_required", now + 10);
    expect(breaker.recordPollHealthy(now + 11)).toBe(true);
    expect(breaker.state).toBe("closed");

    expect(breaker.recordHealthState("logged_in", true, false, now + 12)).toBe(false);
    expect(breaker.reason).toBe("wechat_unhealthy");
    expect(breaker.recordHealthState("logged_in", true, true, now + 13)).toBe(true);
    expect(breaker.state).toBe("closed");

    // Send-failure trip is NOT cleared by healthy poll.
    breaker.recordFailure("e1", now + 20);
    breaker.recordFailure("e2", now + 21);
    breaker.recordFailure("e3", now + 22);
    expect(breaker.recordPollHealthy(now + 23)).toBe(false);
    expect(breaker.isOpen(now + 23)).toBe(true);
  });

  it("preserves below-threshold send failures across healthy polls and recovery trips (B3)", () => {
    const breaker = new CircuitBreaker({ failureThreshold: 3, cooldownSec: 1800, clock: () => 0 });

    // Healthy poll with reason === null must not wipe below-threshold send failures.
    expect(breaker.recordFailure("s1", 0)).toBe(false);
    expect(breaker.recordFailure("s2", 1)).toBe(false);
    expect(breaker.failures).toBe(2);
    expect(breaker.recordPollHealthy(2)).toBe(false);
    expect(breaker.failures).toBe(2);
    expect(breaker.recordFailure("s3", 3)).toBe(true);
    expect(breaker.state).toBe("open");

    // Recovery trip + healthy poll must preserve pre-existing below-threshold send failures.
    breaker.reset();
    expect(breaker.recordFailure("s1", 10)).toBe(false);
    expect(breaker.recordFailure("s2", 11)).toBe(false);
    breaker.trip("login_state:qr_required", 12);
    expect(breaker.recordPollHealthy(13)).toBe(true);
    expect(breaker.state).toBe("closed");
    expect(breaker.failures).toBe(2);
    expect(breaker.recordFailure("s3", 14)).toBe(true);
    expect(breaker.state).toBe("open");

    // Recovery trip from 0 send failures must NOT inflate send failures to threshold.
    breaker.reset();
    breaker.trip("poll_failed", 20);
    expect(breaker.recordPollHealthy(21)).toBe(true);
    expect(breaker.failures).toBe(0);
    expect(breaker.recordFailure("s1", 22)).toBe(false);
    expect(breaker.failures).toBe(1);
  });
});

describe("AlertManager", () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it("throttles standard alerts for 300s and risk:* alerts for 60s", async () => {
    let now = 1000;
    const calls: string[] = [];
    const fetchFn: AlertFetchLike = async (_url, init) => {
      calls.push(String(init?.body ?? ""));
      return { ok: true, status: 200 };
    };
    const alerts = new AlertManager({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-secret-token",
      clock: () => now,
      fetchFn,
      logger: { warn: () => undefined }
    });

    expect((await alerts.send("轮询失败", "err1")).sent).toBe(true);
    now += 299;
    expect((await alerts.send("轮询失败", "err2")).throttled).toBe(true);
    now += 1;
    expect((await alerts.send("轮询失败", "err3")).sent).toBe(true);

    expect((await alerts.send("risk:popup", "r1")).sent).toBe(true);
    now += 59;
    expect((await alerts.send("risk:popup", "r2")).throttled).toBe(true);
    now += 1;
    expect((await alerts.send("risk:popup", "r3")).sent).toBe(true);
    expect(calls).toHaveLength(4);
  });

  it("does not consume throttle window on non-2xx or network failure and never logs webhook URL/secrets", async () => {
    let now = 100;
    const secretUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/SUPER_SECRET_123?sign=xyz";
    const warnings: string[] = [];
    let attempt = 0;
    const fetchFn: AlertFetchLike = async () => {
      attempt += 1;
      if (attempt === 1) {
        return { ok: false, status: 500 };
      }
      if (attempt === 2) {
        throw new Error(`fetch failed for ${secretUrl}`);
      }
      return { ok: true, status: 200 };
    };

    const alerts = new AlertManager({
      webhookUrl: secretUrl,
      clock: () => now,
      fetchFn,
      logger: { warn: (msg) => warnings.push(msg) }
    });

    const r1 = await alerts.send("发送熔断", "first");
    expect(r1.sent).toBe(false);
    expect(r1.error).toBe("http_500");
    expect(alerts.lastSent).toBeNull();

    const r2 = await alerts.send("发送熔断", "second");
    expect(r2.sent).toBe(false);
    expect(r2.error).not.toContain("SUPER_SECRET_123");
    expect(r2.error).not.toContain("sign=xyz");

    const r3 = await alerts.send("发送熔断", "third");
    expect(r3.sent).toBe(true);
    expect(alerts.lastSent).toBe(now);

    for (const msg of warnings) {
      expect(msg).not.toContain("SUPER_SECRET_123");
      expect(msg).not.toContain("sign=xyz");
      expect(msg).not.toContain(secretUrl);
    }
  });

  it("handles Feishu clean text + optional image upload, structured receiver base64, and 10s timeout", async () => {
    const payloads: Array<Record<string, unknown>> = [];
    const fetchFn: AlertFetchLike = async (_url, init) => {
      payloads.push(JSON.parse(String(init?.body ?? "{}")) as Record<string, unknown>);
      return { ok: true, status: 200 };
    };

    const feishuUrl = "https://open.feishu.cn/open-apis/bot/v2/hook/abc";
    expect(isFeishuWebhook(feishuUrl)).toBe(true);
    const feishuNoUpload = new AlertManager({
      webhookUrl: feishuUrl,
      fetchFn,
      clock: () => 0,
      logger: { warn: () => undefined }
    });
    await feishuNoUpload.send("微信登录异常", "请扫码", { imagePng: Buffer.from("png-bytes") });
    expect(payloads[0]).toMatchObject({ msg_type: "text" });
    expect(payloads[0]).not.toHaveProperty("image_base64");
    expect((payloads[0]?.["content"] as { text: string }).text).toContain("未配置图片上传");

    const feishuWithUpload = new AlertManager({
      webhookUrl: feishuUrl,
      fetchFn,
      feishuUpload: async () => "img_key_42",
      clock: () => 0,
      logger: { warn: () => undefined }
    });
    await feishuWithUpload.send("微信登录异常", "请扫码", { imagePng: Buffer.from("png-bytes") });
    expect(payloads[1]).toEqual({
      msg_type: "text",
      content: { text: "[微信登录异常] 请扫码" }
    });
    expect(payloads[2]).toEqual({
      msg_type: "image",
      content: { image_key: "img_key_42" }
    });

    const structured = new AlertManager({
      webhookUrl: "https://alerts.internal.example/hook",
      fetchFn,
      clock: () => 0,
      logger: { warn: () => undefined }
    });
    await structured.send("微信登录异常", "请扫码", { imagePng: Buffer.from("png-bytes") });
    expect(payloads[3]?.["image_base64"]).toBe(Buffer.from("png-bytes").toString("base64"));
    expect(payloads[3]?.["image_mime"]).toBe("image/png");

    // 10s timeout aborts hung fetch without updating lastSent.
    vi.useFakeTimers();
    const hangFetch: AlertFetchLike = (_url, init) =>
      new Promise((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          const err = new Error("aborted");
          err.name = "AbortError";
          reject(err);
        });
      });
    const timeoutAlerts = new AlertManager({
      webhookUrl: feishuUrl,
      fetchFn: hangFetch,
      clock: () => 10,
      logger: { warn: () => undefined }
    });
    const pending = timeoutAlerts.send("超时测试", "body");
    await vi.advanceTimersByTimeAsync(10_000);
    const timeoutRes = await pending;
    expect(timeoutRes).toEqual({ sent: false, throttled: false, error: "timeout" });
    expect(timeoutAlerts.lastSent).toBeNull();
  });
});

describe("HeavyTaskSlot", () => {
  it("parses Linux /proc/meminfo MemAvailable into floored MiB and returns null when missing", () => {
    const dir = mkdtempSync(join(tmpdir(), "heavy-slot-"));
    try {
      const meminfoPath = join(dir, "meminfo");
      writeFileSync(
        meminfoPath,
        "MemTotal:        3774464 kB\nMemAvailable:     921599 kB\nBuffers:           1234 kB\n",
        "utf8"
      );
      expect(readLinuxMemAvailableMb(meminfoPath)).toBe(899);
      expect(readLinuxMemAvailableMb(join(dir, "missing"))).toBeNull();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("enforces global mutual exclusion, checks MemAvailable only after acquiring the lock, and releases on throw", async () => {
    let active = 0;
    let maxActive = 0;
    let memReadsWhileBusy = 0;
    let currentMem = 1200;
    const events: string[] = [];

    const slot = new HeavyTaskSlot({
      readMemAvailableMb: () => {
        if (slot.status().busy) {
          memReadsWhileBusy += 1;
        }
        return currentMem;
      }
    });

    const p1 = slot.run("playwright", async () => {
      events.push("pw-start");
      active += 1;
      maxActive = Math.max(maxActive, active);
      await new Promise((r) => setTimeout(r, 25));
      active -= 1;
      events.push("pw-throw");
      throw new Error("boom");
    });

    const p2 = slot.run("pi", async (lease) => {
      events.push("pi-start");
      active += 1;
      maxActive = Math.max(maxActive, active);
      expect(lease.availableMb).toBe(1200);
      expect(lease.requiredMb).toBe(900);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;
      events.push("pi-end");
      return "ok";
    });

    await expect(p1).rejects.toThrow("boom");
    await expect(p2).resolves.toBe("ok");
    expect(maxActive).toBe(1);
    expect(memReadsWhileBusy).toBe(2);
    expect(events).toEqual(["pw-start", "pw-throw", "pi-start", "pi-end"]);
    expect(slot.status().busy).toBe(false);

    // Insufficient memory refuses cleanly AND releases the lock.
    currentMem = 1099;
    await expect(slot.acquire("playwright")).rejects.toBeInstanceOf(
      HeavySlotInsufficientMemoryError
    );
    expect(slot.status().busy).toBe(false);

    currentMem = 899;
    await expect(slot.acquire("pi")).rejects.toBeInstanceOf(HeavySlotInsufficientMemoryError);
    expect(slot.status().busy).toBe(false);

    currentMem = 900;
    const lease = await slot.acquire("pi");
    lease.release();
    lease.release(); // idempotent
    expect(slot.status().busy).toBe(false);

    // Wait timeout removes waiter cleanly without breaking future releases.
    const holder = await slot.acquire("pi");
    await expect(slot.acquire("playwright", { waitTimeoutMs: 15 })).rejects.toBeInstanceOf(
      HeavySlotTimeoutError
    );
    expect(slot.status().queued).toBe(0);
    holder.release();
    expect(slot.status().busy).toBe(false);
  });

  it("fails closed when MemAvailable cannot be read and releases lock if reader throws", async () => {
    const nullSlot = new HeavyTaskSlot({ readMemAvailableMb: () => null });
    await expect(nullSlot.acquire("pi")).rejects.toBeInstanceOf(HeavySlotInsufficientMemoryError);
    expect(nullSlot.status().busy).toBe(false);

    const throwingSlot = new HeavyTaskSlot({
      readMemAvailableMb: () => {
        throw new Error("procfs read error");
      }
    });
    await expect(throwingSlot.acquire("playwright")).rejects.toThrow("procfs read error");
    expect(throwingSlot.status().busy).toBe(false);
  });
});

describe("OutboundGateway", () => {
  it("enforces allowed_groups whitelist and fail-closed quiet_hours (including wraparound and invalid time/TZ)", async () => {
    const fake = makeFakeAdapter();
    const errors: string[] = [];
    let wallSec = shanghaiEpochSec("2026-12-20T01:30:00+08:00");
    const gw = new OutboundGateway(
      fake.adapter,
      makeConfig({
        allowedGroups: ["g1"],
        quietHours: ["23:30", "07:30"],
        timezone: "Asia/Shanghai"
      }),
      {
        clock: () => 100,
        wallClock: () => wallSec,
        logger: { error: (m) => errors.push(m), warn: () => undefined }
      }
    );

    expect((await gw.sendText("g-denied", "hi")).reason).toBe("group_not_allowed");
    expect((await gw.sendText("g1", "hi")).reason).toBe("quiet_hours");

    wallSec = shanghaiEpochSec("2026-12-20T23:30:00+08:00");
    expect(gw.isQuiet()).toBe(true);
    wallSec = shanghaiEpochSec("2026-12-20T07:29:00+08:00");
    expect(gw.isQuiet()).toBe(true);
    wallSec = shanghaiEpochSec("2026-12-20T07:30:00+08:00");
    expect(gw.isQuiet()).toBe(false);
    expect((await gw.sendText("g1", "morning")).ok).toBe(true);

    // Invalid quiet_hours & invalid timezone must fail closed.
    const badConfigs = [
      makeConfig({ quietHours: ["23:00"] }),
      makeConfig({ quietHours: ["25:00", "07:00"] }),
      makeConfig({ quietHours: ["08:00", "08:00"] }),
      makeConfig({ quietHours: ["23:00", "07:00"], timezone: "Not/A_Zone" })
    ];
    for (const cfg of badConfigs) {
      const badGw = new OutboundGateway(fake.adapter, cfg, {
        clock: () => 100,
        wallClock: () => wallSec,
        logger: { error: (m) => errors.push(m), warn: () => undefined }
      });
      const res = await badGw.sendText("g1", "must-block");
      expect(res.status).toBe("dropped");
      expect(res.reason).toBe("quiet_hours");
    }
    expect(errors.length).toBeGreaterThanOrEqual(4);
    expect(fake.sentTexts).toHaveLength(1);
  });

  it("deduplicates identical (groupId, kind, sha256) content for 60s and formats idempotencyKey", async () => {
    let now = 100;
    const fake = makeFakeAdapter();
    const gw = new OutboundGateway(fake.adapter, makeConfig(), { clock: () => now });

    const r1 = await gw.sendText("g1", "hello", { idempotencyPrefix: "qa" });
    expect(r1.ok).toBe(true);
    expect(fake.sentTexts[0]?.idempotencyKey).toBe(`qa:${sha256Prefix16("hello")}`);

    now += DUPLICATE_WINDOW_SEC - 1;
    expect((await gw.sendText("g1", "hello")).reason).toBe("duplicate");
    expect((await gw.sendText("g2", "hello")).ok).toBe(true); // different group

    now += 1;
    expect((await gw.sendText("g1", "hello")).ok).toBe(true); // window elapsed

    const png = Buffer.from([137, 80, 78, 71, 1, 2, 3]);
    expect((await gw.sendImage("g1", png, { idempotencyPrefix: "card" })).ok).toBe(true);
    expect(fake.sentImages[0]?.idempotencyKey).toBe(`card:${sha256Prefix16(png)}`);
    expect((await gw.sendImage("g1", png)).reason).toBe("duplicate");
  });

  it("enforces per-user/per-group cooldowns, deferMaxSec, and rolling 1h/24h per-group caps", async () => {
    let now = 1000;
    const slept: number[] = [];
    const fake = makeFakeAdapter();
    const gw = new OutboundGateway(
      fake.adapter,
      makeConfig({
        perUserCooldownSec: 10,
        perGroupCooldownSec: 4,
        perGroupHour: 3,
        perGroupDay: 4
      }),
      {
        clock: () => now,
        sleeper: async (sec) => {
          slept.push(sec);
          now += sec;
        }
      }
    );

    expect((await gw.sendText("g1", "m1", { userKey: "u1" })).ok).toBe(true);

    // Same group within 4s -> dropped without defer.
    now += 1;
    expect((await gw.sendText("g1", "m2", { userKey: "u2" })).reason).toBe("group_cooldown");

    // Different user, deferMaxSec covers remaining 3s group cooldown -> sleeps and sends.
    expect((await gw.sendText("g1", "m2", { userKey: "u2", deferMaxSec: 5 })).ok).toBe(true);
    expect(slept[0]).toBeCloseTo(3.05, 5);

    // Same user u1 still within 10s user cooldown -> dropped.
    expect((await gw.sendText("g1", "m3", { userKey: "u1" })).reason).toBe("user_cooldown");

    // Third send succeeds (hits 1h cap of 3).
    now += 10;
    expect((await gw.sendText("g1", "m3", { userKey: "u1" })).ok).toBe(true);
    now += 10;
    expect((await gw.sendText("g1", "m4", { userKey: "u1" })).reason).toBe("group_hour_limit");

    // Advance past 1h (still within 24h) -> 4th send succeeds, 5th hits day limit.
    now += 3601;
    expect((await gw.sendText("g1", "m4", { userKey: "u1" })).ok).toBe(true);
    now += 3601;
    expect((await gw.sendText("g1", "m5", { userKey: "u1" })).reason).toBe("group_day_limit");

    // Advance past 24h from first sends -> rolling day window clears.
    now += 86_400;
    expect((await gw.sendText("g1", "m5", { userKey: "u1" })).ok).toBe(true);
  });

  it("sends mentions only on chunk 0, bypasses cooldown on continuations, and uses 1.2..2.0s continuation gap", async () => {
    let now = 0;
    const slept: number[] = [];
    const fake = makeFakeAdapter();
    const gw = new OutboundGateway(
      fake.adapter,
      makeConfig({
        perUserCooldownSec: 60,
        perGroupCooldownSec: 60,
        minSendGapSec: 0.8,
        maxSendGapSec: 2.0,
        readDelayMinSec: 0.3,
        readDelayMaxSec: 0.8
      }),
      {
        clock: () => now,
        sleeper: async (sec) => {
          slept.push(sec);
          now += sec;
        },
        rng: () => 0.5
      }
    );

    const results = await gw.sendTextChunks("g1", ["first", "   ", "second", "third"], {
      userKey: "u1",
      mentionNames: ["Alice"],
      idempotencyPrefix: "reply"
    });
    expect(results).toHaveLength(3);
    expect(results.every((r) => r.ok)).toBe(true);
    expect(fake.sentTexts.map((p) => p.mentionNames)).toEqual([["Alice"], [], []]);
    // Chunk 0: read mid (0.55) + send mid (1.4) = 1.95s; Chunk 1 & 2: continuation mid of [1.2, 2.0] = 1.6s.
    expect(slept[0]).toBeCloseTo(1.95, 5);
    expect(slept[1]).toBeCloseTo(1.6, 5);
    expect(slept[2]).toBeCloseTo(1.6, 5);
  });

  it("never auto-retries unknown send outcomes, counts them toward breaker, and leaves shadow_blocked out of failures", async () => {
    let now = 0;
    const fake = makeFakeAdapter();
    let calls = 0;
    fake.sendTextImpl = async (params) => {
      calls += 1;
      if (calls <= 3) {
        return {
          ok: false,
          status: "unknown",
          reason: "send_timeout",
          idempotencyKey: params.idempotencyKey
        };
      }
      return { ok: false, status: "shadow_blocked", reason: "shadow_mode" };
    };

    const gw = new OutboundGateway(
      fake.adapter,
      makeConfig({ breakerFailures: 3, breakerCooldownSec: 1800 }),
      { clock: () => now }
    );

    const r1 = await gw.sendText("g1", "a");
    expect(r1).toMatchObject({ ok: false, status: "unknown", reason: "send_timeout" });
    expect(calls).toBe(1); // zero retry

    const r2 = await gw.sendText("g1", "b");
    expect(r2.status).toBe("unknown");
    expect(calls).toBe(2);

    const r3 = await gw.sendText("g1", "c");
    expect(r3.status).toBe("unknown");
    expect(calls).toBe(3);
    expect(gw.breaker.isOpen(now)).toBe(true);
    expect((await gw.sendText("g1", "d")).status).toBe("blocked");
    expect(calls).toBe(3);

    // Shadow blocked outcome must NOT fail or trip breaker.
    const shadowGw = new OutboundGateway(fake.adapter, makeConfig(), { clock: () => now });
    const shadowRes = await shadowGw.sendText("g1", "shadow");
    expect(shadowRes.status).toBe("shadow_blocked");
    expect(shadowGw.status().failed).toBe(0);
    expect(shadowGw.status().shadowBlocked).toBe(1);
    expect(shadowGw.breaker.failures).toBe(0);
  });

  it("serializes concurrent sends through the async mutex and integrates health/risk alerts", async () => {
    let now = 0;
    let inFlight = 0;
    let maxInFlight = 0;
    const fake = makeFakeAdapter();
    fake.sendTextImpl = async (params) => {
      inFlight += 1;
      maxInFlight = Math.max(maxInFlight, inFlight);
      await new Promise((r) => setTimeout(r, 15));
      inFlight -= 1;
      return { ok: true, status: "sent", idempotencyKey: params.idempotencyKey };
    };

    const alertPayloads: string[] = [];
    const alerts = new AlertManager({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/test-hook",
      clock: () => now,
      fetchFn: async (_url, init) => {
        alertPayloads.push(String(init?.body ?? ""));
        return { ok: true, status: 200 };
      },
      logger: { warn: () => undefined }
    });
    const gw = new OutboundGateway(fake.adapter, makeConfig(), { clock: () => now, alerts });

    const [a, b] = await Promise.all([gw.sendText("g1", "one"), gw.sendText("g1", "two")]);
    expect(a.ok && b.ok).toBe(true);
    expect(maxInFlight).toBe(1);

    // Cold-start unknown does not trip or alert.
    const unknownHealth: HealthStatus = {
      ok: false,
      loginState: "unknown",
      wechatRunning: false,
      warnings: []
    };
    expect(await gw.checkHealth(unknownHealth)).toBe(false);
    expect(gw.breaker.state).toBe("closed");

    // qr_required trips and sends QR alert.
    expect(
      await gw.checkHealth({
        ok: false,
        loginState: "qr_required",
        wechatRunning: true,
        warnings: []
      })
    ).toBe(false);
    expect(gw.breaker.isOpen(now)).toBe(true);
    expect(alertPayloads.length).toBe(1);

    // logged_in + healthy clears login_state:*.
    expect(
      await gw.checkHealth({
        ok: true,
        loginState: "logged_in",
        wechatRunning: true,
        warnings: []
      })
    ).toBe(true);
    expect(gw.breaker.state).toBe("closed");

    // risk:* trips and deduplicates; healthy poll cannot clear it.
    const risk: RiskAlert = { seq: 9, kind: "verify", text: "安全验证", ts: 500 };
    await gw.handleRiskAlerts([risk, risk]);
    expect(gw.breaker.reason).toBe("risk:verify");
    expect(gw.breaker.tripCount).toBe(2);
    expect(alertPayloads.length).toBe(2);
    gw.notePollHealthy();
    expect(gw.breaker.isOpen(now)).toBe(true);

    // recordPollFailure alerts only on the 3rd consecutive failure.
    gw.breaker.reset();
    expect(await gw.recordPollFailure("timeout 1")).toBe(false);
    expect(await gw.recordPollFailure("timeout 2")).toBe(false);
    expect(alertPayloads.length).toBe(2);
    expect(await gw.recordPollFailure("timeout 3")).toBe(true);
    expect(gw.breaker.reason).toBe("poll_failed");
    expect(alertPayloads.length).toBe(3);
  });

  it("covers same-day/midnight quiet_hours, short deferMaxSec drop, thrown send error, chunk stop, and half-open drop release", async () => {
    let now = 100;
    let wallSec = shanghaiEpochSec("2026-12-20T00:05:00+08:00");
    const fake = makeFakeAdapter();
    const slept: number[] = [];
    const gw = new OutboundGateway(
      fake.adapter,
      makeConfig({
        quietHours: ["00:00", "01:00"],
        timezone: "Asia/Shanghai",
        perGroupCooldownSec: 5,
        breakerFailures: 3,
        breakerCooldownSec: 1800
      }),
      {
        clock: () => now,
        wallClock: () => wallSec,
        sleeper: async (sec) => {
          slept.push(sec);
          now += sec;
        },
        logger: { error: () => undefined, warn: () => undefined }
      }
    );

    // Midnight 00:05 CST is inside [00:00, 01:00) -> dropped (guards against h24 -> 24:05 bug).
    expect((await gw.sendText("g1", "midnight")).reason).toBe("quiet_hours");

    wallSec = shanghaiEpochSec("2026-12-20T12:00:00+08:00");
    expect((await gw.sendText("g1", "first")).ok).toBe(true);

    // deferMaxSec smaller than remaining cooldown drops without sleeping.
    now += 1;
    expect((await gw.sendText("g1", "too-soon", { deferMaxSec: 2 })).reason).toBe("group_cooldown");
    expect(slept).toHaveLength(0);

    // Thrown adapter error becomes unknown with zero retry.
    now += 10;
    let throwCalls = 0;
    fake.sendTextImpl = async () => {
      throwCalls += 1;
      throw new Error("socket reset");
    };
    const thrown = await gw.sendText("g1", "boom");
    expect(thrown.status).toBe("unknown");
    expect(thrown.reason).toBe("exception:socket reset");
    expect(throwCalls).toBe(1);

    // sendTextChunks stops immediately when chunk 1 fails (never attempts chunk 2).
    now += 10;
    let chunkAttempt = 0;
    fake.sendTextImpl = async (params) => {
      chunkAttempt += 1;
      if (chunkAttempt === 1) {
        return { ok: true, status: "sent", idempotencyKey: params.idempotencyKey };
      }
      return { ok: false, status: "failed", reason: "driver_err" };
    };
    const chunkRes = await gw.sendTextChunks("g1", ["c0", "c1", "c2"]);
    expect(chunkRes.map((r) => r.status)).toEqual(["sent", "failed"]);
    expect(chunkAttempt).toBe(2);

    // In half_open, a non-send drop (quiet_hours) must not consume the single trial.
    gw.breaker.trip("send_failed", now);
    now += 1800;
    wallSec = shanghaiEpochSec("2026-12-20T00:30:00+08:00");
    expect((await gw.sendText("g1", "quiet-half-open")).reason).toBe("quiet_hours");
    expect(gw.breaker.state).toBe("half_open");
    expect(gw.breaker.halfOpenInFlight).toBe(false);

    wallSec = shanghaiEpochSec("2026-12-20T12:00:00+08:00");
    fake.sendTextImpl = async (params) => ({
      ok: true,
      status: "sent",
      idempotencyKey: params.idempotencyKey
    });
    expect((await gw.sendText("g1", "trial-ok")).ok).toBe(true);
    expect(gw.breaker.state).toBe("closed");
  });

  it("does not update AlertManager lastSent when feishuUpload or second image POST fails", async () => {
    let postCount = 0;
    const alertsUploadFail = new AlertManager({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
      clock: () => 50,
      fetchFn: async () => ({ ok: true, status: 200 }),
      feishuUpload: async () => {
        throw new Error("upload failed");
      },
      logger: { warn: () => undefined }
    });
    const r1 = await alertsUploadFail.send("微信登录异常", "qr", {
      imagePng: Buffer.from("png")
    });
    expect(r1.sent).toBe(false);
    expect(alertsUploadFail.lastSent).toBeNull();

    const alertsSecondPostFail = new AlertManager({
      webhookUrl: "https://open.feishu.cn/open-apis/bot/v2/hook/abc",
      clock: () => 50,
      fetchFn: async () => {
        postCount += 1;
        return postCount === 1 ? { ok: true, status: 200 } : { ok: false, status: 502 };
      },
      feishuUpload: async () => "img_key",
      logger: { warn: () => undefined }
    });
    const r2 = await alertsSecondPostFail.send("微信登录异常", "qr", {
      imagePng: Buffer.from("png")
    });
    expect(r2).toEqual({ sent: false, throttled: false, error: "http_502" });
    expect(alertsSecondPostFail.lastSent).toBeNull();
  });
});
