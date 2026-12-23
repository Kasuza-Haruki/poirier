import { createHash } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BotConfig, parseConfig } from "../src/config.js";
import type { SendOutcome } from "../src/driver/contract.js";
import { MockDriverAdapter } from "../src/driver/mock-adapter.js";
import { OutboundGateway } from "../src/gateway/outbound-gateway.js";
import {
  JOB_COMPACT,
  JOB_DREAM,
  JOB_ONCE_PREFIX,
  JOB_TOKEN,
  JobRegistry,
  ScheduledRunsRepo,
  deterministicJitterSec,
  getLocalDateParts,
  groupTag,
  localHhmmToEpochSec
} from "../src/jobs/job-registry.js";
import {
  DailyScheduler,
  type SchedulerPausePort,
  createDailyCompactJob,
  createDailyTokenJob,
  createNightlyDreamJob
} from "../src/jobs/scheduler.js";
import { type SqliteDatabase, openDatabase } from "../src/store/db.js";

const PNG_STUB = Buffer.concat([Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]), Buffer.alloc(32, 0x30)]);
const QUIET_LOGGER = {
  info: () => {},
  warn: () => {},
  error: () => {}
};

class FakeClock {
  private currentSec: number;

  constructor(startSec: number) {
    this.currentSec = startSec;
  }

  public now = (): number => this.currentSec;

  public set(sec: number): void {
    this.currentSec = sec;
  }

  public advance(sec: number): void {
    this.currentSec += sec;
  }
}

interface OneOffInput {
  id?: string;
  date?: string;
  time?: string;
  text?: string;
  mention_names?: string[];
  groups?: string[];
}

function makeOneOff(overrides: OneOffInput = {}): Required<OneOffInput> {
  return {
    id: overrides.id ?? "notice1",
    date: overrides.date ?? "2026-12-20",
    time: overrides.time ?? "12:00",
    text: overrides.text ?? " 各位加油",
    mention_names: overrides.mention_names ?? ["所有人"],
    groups: overrides.groups ?? []
  };
}

function makeConfig(options: {
  allowedGroups?: string[];
  timezone?: string;
  quietHours?: string[];
  scheduleEnabled?: boolean;
  dailyCompactTime?: string;
  dailyTokenTime?: string;
  nightlyDreamEnabled?: boolean;
  nightlyDreamTime?: string;
  graceWindowMin?: number;
  jitterMaxSec?: number;
  oneOffMessages?: OneOffInput[];
} = {}): BotConfig {
  return parseConfig({
    bot: {
      name: "testbot",
      mention_names: ["@testbot"],
      owner_wxids: ["wxid_synth_owner"],
      allowed_groups: options.allowedGroups ?? ["G1"]
    },
    limits: {
      min_send_gap_sec: 0,
      max_send_gap_sec: 0,
      read_delay_min_sec: 0,
      read_delay_max_sec: 0,
      per_user_cooldown_sec: 0,
      per_group_cooldown_sec: 0,
      per_group_hour: 100,
      per_group_day: 500,
      quiet_hours: options.quietHours ?? [],
      timezone: options.timezone ?? "Asia/Shanghai",
      breaker_failures: 3,
      breaker_cooldown_sec: 1800
    },
    schedule: {
      enabled: options.scheduleEnabled ?? true,
      daily_compact_time: options.dailyCompactTime ?? "23:00",
      daily_token_time: options.dailyTokenTime ?? "23:05",
      nightly_dream: {
        enabled: options.nightlyDreamEnabled ?? true,
        time: options.nightlyDreamTime ?? "04:00"
      },
      grace_window_min: options.graceWindowMin ?? 30,
      jitter_max_sec: options.jitterMaxSec ?? 45,
      one_off_messages: (options.oneOffMessages ?? []).map((item) => makeOneOff(item))
    }
  });
}

function shaDigest16(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex").slice(0, 16);
}

interface TestHarness {
  db: SqliteDatabase;
  config: BotConfig;
  clock: FakeClock;
  adapter: MockDriverAdapter;
  gateway: OutboundGateway;
  control: { paused: boolean };
  registry: JobRegistry;
  scheduler: DailyScheduler;
  makeScheduler: (overrides?: {
    registry?: JobRegistry;
    retryCooldownSec?: number;
    onIdleTick?: (nowSec: number) => Promise<void> | void;
  }) => DailyScheduler;
}

const openDbs: SqliteDatabase[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  vi.restoreAllMocks();
});

function createHarness(
  config: BotConfig,
  startSec: number,
  options?: {
    registry?: JobRegistry;
    retryCooldownSec?: number;
    onIdleTick?: (nowSec: number) => Promise<void> | void;
  }
): TestHarness {
  const db = openDatabase(":memory:");
  openDbs.push(db);
  const clock = new FakeClock(startSec);
  const adapter = new MockDriverAdapter();
  const gateway = new OutboundGateway(adapter, config, {
    clock: clock.now,
    wallClock: clock.now,
    sleeper: async () => {},
    rng: () => 0,
    logger: QUIET_LOGGER
  });
  const control: { paused: boolean } & SchedulerPausePort = { paused: false };
  const registry = options?.registry ?? new JobRegistry();

  const makeScheduler = (overrides?: {
    registry?: JobRegistry;
    retryCooldownSec?: number;
    onIdleTick?: (nowSec: number) => Promise<void> | void;
  }): DailyScheduler =>
    new DailyScheduler({
      db,
      config,
      gateway,
      registry: overrides?.registry ?? registry,
      control,
      clockSec: clock.now,
      retryCooldownSec: overrides?.retryCooldownSec ?? 180,
      onIdleTick: overrides?.onIdleTick,
      logger: QUIET_LOGGER
    });

  const scheduler = makeScheduler(options);
  return { db, config, clock, adapter, gateway, control, registry, scheduler, makeScheduler };
}

function getRunStatus(
  db: SqliteDatabase,
  jobName: string,
  groupId: string,
  runDate: string
): string | null {
  const row = db
    .prepare<[string, string, string], { status: string }>(
      "SELECT status FROM scheduled_runs WHERE job_name = ? AND group_id = ? AND run_date = ?"
    )
    .get(jobName, groupId, runDate);
  return row?.status ?? null;
}

describe("job-registry utilities and ScheduledRunsRepo", () => {
  it("computes deterministic jitter identically to Python SHA-256 formula", () => {
    const expectedDigest = createHash("sha256")
      .update(`${JOB_COMPACT}|G1|2026-12-19`, "utf8")
      .digest();
    const expected = expectedDigest.readUInt32BE(0) % 46;
    expect(deterministicJitterSec(JOB_COMPACT, "G1", "2026-12-19", 45)).toBe(expected);
    expect(deterministicJitterSec(JOB_COMPACT, "G1", "2026-12-19", 45)).toBe(expected);
    expect(deterministicJitterSec(JOB_COMPACT, "G1", "2026-12-19", 0)).toBe(0);
    expect(deterministicJitterSec(JOB_COMPACT, "G1", "2026-12-19", -10)).toBe(0);
    expect(deterministicJitterSec(JOB_COMPACT, "G1", "2026-12-19", Number.NaN)).toBe(0);
  });

  it("handles IANA timezone conversions, midnight boundaries, and DST transitions", () => {
    // Asia/Shanghai (+08:00) day boundary
    const beforeMidnightUtc = Date.UTC(2026, 11, 19, 15, 59, 59) / 1000;
    const atMidnightUtc = Date.UTC(2026, 11, 19, 16, 0, 0) / 1000;
    expect(getLocalDateParts(beforeMidnightUtc, "Asia/Shanghai")).toMatchObject({
      runDate: "2026-12-19",
      hour: 23,
      minute: 59,
      second: 59
    });
    expect(getLocalDateParts(atMidnightUtc, "Asia/Shanghai")).toMatchObject({
      runDate: "2026-12-20",
      hour: 0,
      minute: 0,
      second: 0
    });
    expect(localHhmmToEpochSec("2026-12-19", "23:00", "Asia/Shanghai")).toBe(
      Date.UTC(2026, 11, 19, 15, 0, 0) / 1000
    );

    // America/New_York spring-forward (2026-03-08: 02:00 EST -> 03:00 EDT)
    expect(localHhmmToEpochSec("2026-03-08", "00:00", "America/New_York")).toBe(
      Date.UTC(2026, 2, 8, 5, 0, 0) / 1000
    );
    expect(localHhmmToEpochSec("2026-03-08", "02:30", "America/New_York")).toBe(
      Date.UTC(2026, 2, 8, 7, 30, 0) / 1000
    );
    expect(localHhmmToEpochSec("2026-03-08", "23:00", "America/New_York")).toBe(
      Date.UTC(2026, 2, 9, 3, 0, 0) / 1000
    );

    // America/New_York fall-back (2026-11-01: 01:30 occurs twice; fold=0 picks EDT = 05:30 UTC)
    expect(localHhmmToEpochSec("2026-11-01", "01:30", "America/New_York")).toBe(
      Date.UTC(2026, 10, 1, 5, 30, 0) / 1000
    );

    // Invalid inputs throw RangeError
    expect(() => localHhmmToEpochSec("2026-02-30", "12:00", "UTC")).toThrow(RangeError);
    expect(() => localHhmmToEpochSec("2026-12-19", "25:00", "UTC")).toThrow(RangeError);
    expect(() => getLocalDateParts(0, "Mars/Olympus_Mons")).toThrow(RangeError);
  });

  it("enforces atomic claim-before-send, finalize, and release semantics in ScheduledRunsRepo", () => {
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const repo = new ScheduledRunsRepo(db);

    expect(repo.hasScheduledRun(JOB_COMPACT, "G1", "2026-12-19")).toBe(false);
    expect(repo.claimScheduledRun(JOB_COMPACT, "G1", "2026-12-19", 100)).toBe(true);
    expect(repo.getScheduledRun(JOB_COMPACT, "G1", "2026-12-19")).toEqual({
      jobName: JOB_COMPACT,
      groupId: "G1",
      runDate: "2026-12-19",
      status: "claimed",
      ranAt: 100
    });

    // Second claim fails closed on 'claimed'
    expect(repo.claimScheduledRun(JOB_COMPACT, "G1", "2026-12-19", 101)).toBe(false);
    // Isolation across job and group
    expect(repo.hasScheduledRun(JOB_TOKEN, "G1", "2026-12-19")).toBe(false);
    expect(repo.hasScheduledRun(JOB_COMPACT, "G2", "2026-12-19")).toBe(false);

    // Release deletes 'claimed'
    expect(repo.releaseClaimedRun(JOB_COMPACT, "G1", "2026-12-19")).toBe(true);
    expect(repo.hasScheduledRun(JOB_COMPACT, "G1", "2026-12-19")).toBe(false);

    // Re-claim and finalize to each terminal status
    for (const status of ["sent", "skipped_empty", "failed_permanent", "completed"] as const) {
      const date = `2026-12-${status === "sent" ? "01" : status === "skipped_empty" ? "02" : status === "failed_permanent" ? "03" : "04"}`;
      expect(repo.claimScheduledRun(JOB_COMPACT, "G1", date, 200)).toBe(true);
      expect(repo.finalizeScheduledRun(JOB_COMPACT, "G1", date, status, 205)).toBe(true);
      expect(repo.claimScheduledRun(JOB_COMPACT, "G1", date, 210)).toBe(false);
      // releaseClaimedRun NEVER removes finalized rows
      expect(repo.releaseClaimedRun(JOB_COMPACT, "G1", date)).toBe(false);
      expect(repo.getScheduledRun(JOB_COMPACT, "G1", date)).toEqual({
        jobName: JOB_COMPACT,
        groupId: "G1",
        runDate: date,
        status,
        ranAt: 205
      });
    }

    repo.logAction("G1", "scheduled:daily_compact", "sent", undefined, 300, 1);
    const action = db
      .prepare<[], { group_id: string; action: string; status: string; error: string | null; shadow: number; ts: number }>(
        "SELECT group_id, action, status, error, shadow, ts FROM bot_actions LIMIT 1"
      )
      .get();
    expect(action).toEqual({
      group_id: "G1",
      action: "scheduled:daily_compact",
      status: "sent",
      error: null,
      shadow: 1,
      ts: 300
    });
  });

  it("validates JobRegistry operations", () => {
    const registry = new JobRegistry();
    const compact = createDailyCompactJob(async () => PNG_STUB);
    registry.register(compact);

    expect(registry.has(JOB_COMPACT)).toBe(true);
    expect(registry.has(JOB_TOKEN)).toBe(false);
    expect(registry.get(JOB_COMPACT)).toBe(compact);
    expect(registry.list()).toEqual([compact]);
    expect(() => registry.register(compact)).toThrow(/already registered/);
    expect(() =>
      registry.register({
        name: "   ",
        time: () => "12:00",
        run: async () => "completed"
      })
    ).toThrow(/non-empty/);
  });
});

describe("DailyScheduler daily jobs and lifecycle", () => {
  it("handles disabled/paused gates, wildcard groups, jitter, grace window, retry cooldown, restart, and empty runs", async () => {
    const cfg = makeConfig({
      allowedGroups: ["G1"],
      dailyCompactTime: "23:00",
      dailyTokenTime: "23:05",
      nightlyDreamEnabled: true,
      nightlyDreamTime: "04:00",
      graceWindowMin: 30,
      jitterMaxSec: 45
    });
    const registry = new JobRegistry()
      .register(createDailyCompactJob(async () => PNG_STUB))
      .register(createDailyTokenJob(async () => Buffer.concat([PNG_STUB, Buffer.from("tok")])))
      .register(createNightlyDreamJob(async () => "completed"));

    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-19", "22:59", "Asia/Shanghai"), {
      registry,
      retryCooldownSec: 180
    });

    const jCompact = deterministicJitterSec(JOB_COMPACT, "G1", "2026-12-19", 45);
    const jDream = deterministicJitterSec(JOB_DREAM, "G1", "2026-12-20", 45);

    // Before target + jitter -> nothing runs
    expect(await h.scheduler.runOnce()).toEqual([]);

    // At target + jitter - 1 -> still skipped
    h.clock.set(localHhmmToEpochSec("2026-12-19", "23:00", "Asia/Shanghai") + jCompact - 1);
    expect(await h.scheduler.runOnce()).toEqual([]);

    // Disabled config skips execution
    const disabledCfg = makeConfig({ scheduleEnabled: false });
    const disabledScheduler = new DailyScheduler({
      db: h.db,
      config: disabledCfg,
      gateway: h.gateway,
      registry,
      control: h.control,
      clockSec: h.clock.now,
      logger: QUIET_LOGGER
    });
    h.clock.set(localHhmmToEpochSec("2026-12-19", "23:00", "Asia/Shanghai") + jCompact);
    expect(await disabledScheduler.runOnce()).toEqual([]);

    // Wildcard-only allowed_groups skips execution
    const wildCfg = makeConfig({ allowedGroups: ["*"] });
    const wildScheduler = new DailyScheduler({
      db: h.db,
      config: wildCfg,
      gateway: h.gateway,
      registry,
      control: h.control,
      clockSec: h.clock.now,
      logger: QUIET_LOGGER
    });
    expect(await wildScheduler.runOnce()).toEqual([]);

    // Paused skips execution
    h.control.paused = true;
    expect(await h.scheduler.runOnce()).toEqual([]);
    h.control.paused = false;

    // Transient failure releases claim and respects 180s retry cooldown
    h.adapter.failNextSends(1, { ok: false, status: "failed", reason: "temp_err" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName: JOB_COMPACT, groupId: "G1", status: "retry" }
    ]);
    expect(getRunStatus(h.db, JOB_COMPACT, "G1", "2026-12-19")).toBeNull();

    h.clock.advance(60);
    expect(await h.scheduler.runOnce()).toEqual([]);

    h.clock.advance(130);
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName: JOB_COMPACT, groupId: "G1", status: "sent" }
    ]);
    expect(getRunStatus(h.db, JOB_COMPACT, "G1", "2026-12-19")).toBe("sent");

    // Simulated restart: daily_compact stays done; daily_token runs inside grace window
    h.clock.set(localHhmmToEpochSec("2026-12-19", "23:12", "Asia/Shanghai"));
    const sched2 = h.makeScheduler();
    expect(await sched2.runOnce()).toEqual([
      { jobName: JOB_TOKEN, groupId: "G1", status: "sent" }
    ]);
    expect(h.adapter.sentImages).toHaveLength(2);
    expect(h.adapter.sentImages[0]?.idempotencyKey).toMatch(
      new RegExp(`^sched:${JOB_COMPACT}:2026-12-19:${groupTag("G1")}:`)
    );
    expect(h.adapter.sentImages[1]?.idempotencyKey).toMatch(
      new RegExp(`^sched:${JOB_TOKEN}:2026-12-19:${groupTag("G1")}:`)
    );

    // Same day repeat does nothing
    expect(await sched2.runOnce()).toEqual([]);

    // Next day rawElapsed > graceSec skips even if elapsed (after jitter) <= graceSec
    h.clock.set(localHhmmToEpochSec("2026-12-20", "04:30", "Asia/Shanghai") + Math.max(1, jDream));
    if (jDream === 0) {
      h.clock.advance(1);
    }
    expect(await sched2.runOnce()).toEqual([]);

    // Next day dream window runs nightly_dream
    h.clock.set(localHhmmToEpochSec("2026-12-20", "04:00", "Asia/Shanghai") + jDream);
    expect(await sched2.runOnce()).toEqual([
      { jobName: JOB_DREAM, groupId: "G1", status: "completed" }
    ]);
    expect(getRunStatus(h.db, JOB_DREAM, "G1", "2026-12-20")).toBe("completed");

    // Empty activity marks skipped_empty for compact and token
    const emptyRegistry = new JobRegistry()
      .register(createDailyCompactJob(async () => null))
      .register(createDailyTokenJob(async () => null));
    h.clock.set(localHhmmToEpochSec("2026-12-20", "23:10", "Asia/Shanghai"));
    const sched3 = h.makeScheduler({ registry: emptyRegistry });
    expect(await sched3.runOnce()).toEqual([
      { jobName: JOB_COMPACT, groupId: "G1", status: "skipped_empty" },
      { jobName: JOB_TOKEN, groupId: "G1", status: "skipped_empty" }
    ]);
    expect(getRunStatus(h.db, JOB_COMPACT, "G1", "2026-12-20")).toBe("skipped_empty");
    expect(getRunStatus(h.db, JOB_TOKEN, "G1", "2026-12-20")).toBe("skipped_empty");
    expect(h.adapter.sentImages).toHaveLength(2);
  });

  it("skips nightly_dream when disabled in config and invokes onIdleTick safely", async () => {
    const cfg = makeConfig({
      allowedGroups: ["G1"],
      nightlyDreamEnabled: false,
      nightlyDreamTime: "04:00"
    });
    const dreamSpy = vi.fn(async () => "completed" as const);
    const registry = new JobRegistry().register(createNightlyDreamJob(dreamSpy));
    const idleSpy = vi.fn(async () => {
      throw new Error("idle boom");
    });

    const h = createHarness(
      cfg,
      localHhmmToEpochSec("2026-12-20", "04:10", "Asia/Shanghai"),
      { registry, onIdleTick: idleSpy }
    );
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(dreamSpy).not.toHaveBeenCalled();
    expect(idleSpy).toHaveBeenCalledTimes(1);
  });

  it("keeps 'claimed' locked and never double-sends on unknown sendImage outcome or unhandled job throw", async () => {
    const cfg = makeConfig({ allowedGroups: ["G1"], dailyCompactTime: "23:00", dailyTokenTime: "23:05" });
    const compactCalls = vi.fn(async () => PNG_STUB);
    const registry = new JobRegistry()
      .register(createDailyCompactJob(compactCalls))
      .register(createDailyTokenJob(async () => Buffer.concat([PNG_STUB, Buffer.from("t")])))
      .register({
        name: "custom_boom",
        time: () => "23:00",
        run: async () => {
          throw new Error("boom after side effect");
        }
      });

    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "23:10", "Asia/Shanghai"), {
      registry,
      retryCooldownSec: 180
    });

    // daily_compact returns unknown; daily_token sendImage throws
    const origSendImage = h.gateway.sendImage.bind(h.gateway);
    vi.spyOn(h.gateway, "sendImage").mockImplementation(async (groupId, png, opts) => {
      if (opts?.idempotencyPrefix?.includes(JOB_COMPACT)) {
        return { ok: false, status: "unknown", reason: "timeout" };
      }
      if (opts?.idempotencyPrefix?.includes(JOB_TOKEN)) {
        throw new Error("transport crash");
      }
      return origSendImage(groupId, png, opts);
    });

    expect(await h.scheduler.runOnce()).toEqual([
      { jobName: JOB_COMPACT, groupId: "G1", status: "uncertain" },
      { jobName: JOB_TOKEN, groupId: "G1", status: "uncertain" },
      { jobName: "custom_boom", groupId: "G1", status: "uncertain" }
    ]);
    expect(getRunStatus(h.db, JOB_COMPACT, "G1", "2026-12-20")).toBe("claimed");
    expect(getRunStatus(h.db, JOB_TOKEN, "G1", "2026-12-20")).toBe("claimed");
    expect(getRunStatus(h.db, "custom_boom", "G1", "2026-12-20")).toBe("claimed");

    // Even after retry cooldown and restart, none of them re-run
    h.clock.advance(600);
    const restarted = h.makeScheduler();
    expect(await restarted.runOnce()).toEqual([]);
    expect(compactCalls).toHaveBeenCalledTimes(1);
  });

  it("still marks daily job sent when logAction fails after send success", async () => {
    const cfg = makeConfig({ allowedGroups: ["G1"], dailyCompactTime: "23:00" });
    const registry = new JobRegistry().register(createDailyCompactJob(async () => PNG_STUB));
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "23:10", "Asia/Shanghai"), {
      registry
    });

    const spy = vi.spyOn(h.scheduler.repo, "logAction").mockImplementation(() => {
      throw new Error("db write failed");
    });

    expect(await h.scheduler.runOnce()).toEqual([
      { jobName: JOB_COMPACT, groupId: "G1", status: "sent" }
    ]);
    expect(h.adapter.sentImages).toHaveLength(1);
    expect(getRunStatus(h.db, JOB_COMPACT, "G1", "2026-12-20")).toBe("sent");

    spy.mockRestore();
    h.clock.advance(600);
    expect(await h.makeScheduler().runOnce()).toEqual([]);
    expect(h.adapter.sentImages).toHaveLength(1);
  });

  it("isolates idempotency keys across multiple groups and supports start/stop loop", async () => {
    const item = makeOneOff({
      id: "multi",
      date: "2026-12-20",
      time: "23:03",
      text: " 多群通知",
      mention_names: ["所有人"]
    });
    const cfg = makeConfig({
      allowedGroups: ["G1", "G2"],
      dailyCompactTime: "23:00",
      dailyTokenTime: "23:05",
      oneOffMessages: [item]
    });
    const registry = new JobRegistry()
      .register(createDailyCompactJob(async () => PNG_STUB))
      .register(createDailyTokenJob(async () => Buffer.concat([PNG_STUB, Buffer.from("tok")])));

    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "23:05", "Asia/Shanghai") + 46, {
      registry
    });
    const outcomes = await h.scheduler.runOnce();
    const jobOnce = `${JOB_ONCE_PREFIX}multi`;
    expect(new Set(outcomes.map((o) => `${o.jobName}|${o.groupId}|${o.status}`))).toEqual(
      new Set([
        `${JOB_COMPACT}|G1|sent`,
        `${JOB_TOKEN}|G1|sent`,
        `${JOB_COMPACT}|G2|sent`,
        `${JOB_TOKEN}|G2|sent`,
        `${jobOnce}|G1|sent`,
        `${jobOnce}|G2|sent`
      ])
    );

    const digest = shaDigest16(item.text);
    const byGroup = Object.fromEntries(h.adapter.sentTexts.map((s) => [s.groupId, s.idempotencyKey]));
    expect(byGroup).toEqual({
      G1: `sched:${jobOnce}:2026-12-20:${groupTag("G1")}:${digest}`,
      G2: `sched:${jobOnce}:2026-12-20:${groupTag("G2")}:${digest}`
    });

    // start/stop idempotency and immediate wake
    h.scheduler.start();
    h.scheduler.start();
    await h.scheduler.stop();
  });

  it("uses configured IANA timezone for one-off day boundaries", async () => {
    const item = makeOneOff({
      id: "ny_notice",
      date: "2026-03-08",
      time: "23:00",
      text: " 跨时区通知",
      mention_names: []
    });
    const cfg = makeConfig({
      timezone: "America/New_York",
      oneOffMessages: [item],
      jitterMaxSec: 0
    });
    // 2026-03-09T03:00:00Z is 2026-03-08 23:00 EDT in America/New_York (already 2026-03-09 in UTC/Asia/Shanghai!)
    const h = createHarness(cfg, Date.UTC(2026, 2, 9, 3, 0, 0) / 1000);
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName: `${JOB_ONCE_PREFIX}ny_notice`, groupId: "G1", status: "sent" }
    ]);
    expect(getRunStatus(h.db, `${JOB_ONCE_PREFIX}ny_notice`, "G1", "2026-03-08")).toBe("sent");
  });
});

describe("DailyScheduler one-off messages and @所有人 fallback semantics", () => {
  it("enforces window, exact payload (leading space), groups filter, pause gate, and restart idempotency", async () => {
    const item = makeOneOff({
      id: "g2only",
      date: "2026-12-20",
      time: "12:00",
      text: " 各位加油",
      mention_names: ["所有人"],
      groups: ["G2"]
    });
    const cfg = makeConfig({
      allowedGroups: ["G1", "G2", "G3"],
      oneOffMessages: [item]
    });
    const jobName = `${JOB_ONCE_PREFIX}g2only`;
    const jitter = deterministicJitterSec(jobName, "G2", "2026-12-20", 45);
    const target = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-19", "12:00", "Asia/Shanghai") + 30);

    // Wrong date / before window / after window
    expect(await h.scheduler.runOnce()).toEqual([]);
    h.clock.set(target + jitter - 1);
    expect(await h.scheduler.runOnce()).toEqual([]);
    h.clock.set(target + jitter + 30 * 60 + 1);
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(h.adapter.sentTexts).toHaveLength(0);

    // Paused skips
    h.clock.set(target + jitter + 1);
    h.control.paused = true;
    expect(await h.scheduler.runOnce()).toEqual([]);
    h.control.paused = false;

    // Fires only for G2 with exact text, mentionNames, and idempotency key
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G2", status: "sent" }
    ]);
    expect(h.adapter.sentTexts).toHaveLength(1);
    expect(h.adapter.sentTexts[0]).toMatchObject({
      groupId: "G2",
      text: " 各位加油",
      mentionNames: ["所有人"],
      idempotencyKey: `sched:${jobName}:2026-12-20:${groupTag("G2")}:${shaDigest16(" 各位加油")}`
    });

    // Restart does not resend
    h.clock.advance(5);
    expect(await h.makeScheduler().runOnce()).toEqual([]);
    expect(h.adapter.sentTexts).toHaveLength(1);
  });

  it("caps real failures at 2 attempts without tripping the 3-failure global breaker", async () => {
    const item = makeOneOff({ id: "cap2", mention_names: ["所有人"] });
    const cfg = makeConfig({ oneOffMessages: [item] });
    const jobName = `${JOB_ONCE_PREFIX}cap2`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const target = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const h = createHarness(cfg, target + jitter + 1);

    const keys: string[] = [];
    const origSend = h.adapter.sendText.bind(h.adapter);
    vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
      keys.push(params.idempotencyKey);
      return origSend(params);
    });

    h.adapter.failNextSends(10, { ok: false, status: "failed", reason: "send_failed" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "retry" }
    ]);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBeNull();

    // Respects retry cooldown
    h.clock.advance(60);
    expect(await h.scheduler.runOnce()).toEqual([]);

    h.clock.advance(130);
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "failed_permanent" }
    ]);
    expect(keys).toHaveLength(2);
    expect(keys[0]).toBe(keys[1]);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("failed_permanent");
    expect(h.gateway.breaker.failures).toBe(2);
    expect(h.gateway.breaker.isOpen(h.clock.now())).toBe(false);

    h.clock.advance(600);
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(keys).toHaveLength(2);
  });

  it("Scenario 1: mention_failed with mentions immediately falls back to plain text and sends", async () => {
    const item = makeOneOff({ id: "fb_ok", text: " 各位加油", mention_names: ["所有人"] });
    const cfg = makeConfig({ oneOffMessages: [item] });
    const jobName = `${JOB_ONCE_PREFIX}fb_ok`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1);

    const calls: Array<{ key: string; groupId: string; mentions: string[] }> = [];
    const origSend = h.adapter.sendText.bind(h.adapter);
    vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
      calls.push({
        key: params.idempotencyKey,
        groupId: params.groupId,
        mentions: [...(params.mentionNames ?? [])]
      });
      return origSend(params);
    });

    h.adapter.failNextSends(1, { ok: false, status: "failed", reason: "mention_failed" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "sent" }
    ]);

    const digest = shaDigest16(item.text);
    const tag = groupTag("G1");
    expect(calls).toEqual([
      { key: `sched:${jobName}:2026-12-20:${tag}:${digest}`, groupId: "G1", mentions: ["所有人"] },
      { key: `sched:${jobName}:nomention:2026-12-20:${tag}:${digest}`, groupId: "G1", mentions: [] }
    ]);
    expect(h.adapter.sentTexts).toHaveLength(1);
    expect(h.adapter.sentTexts[0]?.mentionNames).toEqual([]);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("sent");
    expect(h.gateway.breaker.failures).toBe(0);

    h.clock.advance(5);
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("Scenario 2: mention_failed then fallback mention_failed/failed becomes failed_permanent (<=2 failures)", async () => {
    const item = makeOneOff({ id: "fb_fail", text: " 各位加油", mention_names: ["所有人"] });
    const cfg = makeConfig({ oneOffMessages: [item] });
    const jobName = `${JOB_ONCE_PREFIX}fb_fail`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1);

    const calls: string[][] = [];
    const origSend = h.adapter.sendText.bind(h.adapter);
    vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
      calls.push([...(params.mentionNames ?? [])]);
      return origSend(params);
    });

    h.adapter.failNextSends(2, { ok: false, status: "failed", reason: "mention_failed" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "failed_permanent" }
    ]);
    expect(calls).toEqual([["所有人"], []]);
    expect(h.adapter.sentTexts).toHaveLength(0);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("failed_permanent");
    expect(h.gateway.breaker.failures).toBe(2);
    expect(h.gateway.breaker.isOpen(h.clock.now())).toBe(false);

    h.clock.advance(600);
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(calls).toHaveLength(2);
  });

  it("Scenario 3: fallback logAction error after success still marks sent", async () => {
    const item = makeOneOff({ id: "fb_log", text: " 各位加油", mention_names: ["所有人"] });
    const cfg = makeConfig({ oneOffMessages: [item] });
    const jobName = `${JOB_ONCE_PREFIX}fb_log`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1);

    const origLog = h.scheduler.repo.logAction.bind(h.scheduler.repo);
    vi.spyOn(h.scheduler.repo, "logAction").mockImplementation((groupId, action, status, error, nowSec, shadow) => {
      if (action.endsWith(":fallback")) {
        throw new Error("db write failed");
      }
      origLog(groupId, action, status, error, nowSec, shadow);
    });

    h.adapter.failNextSends(1, { ok: false, status: "failed", reason: "mention_failed" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "sent" }
    ]);
    expect(h.adapter.sentTexts).toHaveLength(1);
    expect(h.adapter.sentTexts[0]?.mentionNames).toEqual([]);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("sent");

    h.clock.advance(300);
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(h.adapter.sentTexts).toHaveLength(1);
  });

  it("Scenario 4: fallback dropped retries straight to plain text with :nomention: prefix", async () => {
    const item = makeOneOff({ id: "fb_drop", text: " 各位加油", mention_names: ["所有人"] });
    const cfg = makeConfig({ oneOffMessages: [item] });
    const jobName = `${JOB_ONCE_PREFIX}fb_drop`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1);

    const adapterCalls: Array<{ key: string; mentions: string[] }> = [];
    const origAdapterSend = h.adapter.sendText.bind(h.adapter);
    vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
      adapterCalls.push({ key: params.idempotencyKey, mentions: [...(params.mentionNames ?? [])] });
      return origAdapterSend(params);
    });

    const gwMentions: Array<string[] | undefined> = [];
    const origGwSend = h.gateway.sendText.bind(h.gateway);
    vi.spyOn(h.gateway, "sendText").mockImplementation(async (groupId, text, opts) => {
      gwMentions.push(opts?.mentionNames);
      if (gwMentions.length === 2) {
        return { ok: false, status: "dropped", reason: "quiet_hours" };
      }
      return origGwSend(groupId, text, opts);
    });

    h.adapter.failNextSends(1, { ok: false, status: "failed", reason: "mention_failed" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "retry" }
    ]);
    expect(gwMentions).toEqual([["所有人"], undefined]);
    expect(adapterCalls).toHaveLength(1);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBeNull();

    // After cooldown, goes straight to plain text with :nomention: prefix
    h.clock.advance(200);
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "sent" }
    ]);
    expect(gwMentions).toEqual([["所有人"], undefined, undefined]);
    const digest = shaDigest16(item.text);
    const tag = groupTag("G1");
    expect(adapterCalls[1]).toEqual({
      key: `sched:${jobName}:nomention:2026-12-20:${tag}:${digest}`,
      mentions: []
    });
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("sent");
    expect(h.gateway.breaker.failures).toBe(0);
  });

  it("Scenario 5: unexpected_popup immediately fails permanently and NEVER falls back", async () => {
    const item = makeOneOff({ id: "fb_pop", text: " 各位加油", mention_names: ["所有人"] });
    const cfg = makeConfig({ oneOffMessages: [item] });
    const jobName = `${JOB_ONCE_PREFIX}fb_pop`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1);

    const adapterCalls: number[] = [];
    const origSend = h.adapter.sendText.bind(h.adapter);
    vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
      adapterCalls.push(1);
      return origSend(params);
    });

    h.adapter.failNextSends(1, { ok: false, status: "failed", reason: "unexpected_popup" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "failed_permanent" }
    ]);
    expect(adapterCalls).toHaveLength(1);
    expect(h.adapter.sentTexts).toHaveLength(0);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("failed_permanent");

    h.clock.advance(600);
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(adapterCalls).toHaveLength(1);
  });

  it("Scenario 6: mention_failed without mentions immediately fails permanently without fallback", async () => {
    const item = makeOneOff({ id: "fb_plain", text: " 各位加油", mention_names: [] });
    const cfg = makeConfig({ oneOffMessages: [item] });
    const jobName = `${JOB_ONCE_PREFIX}fb_plain`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1);

    const adapterCalls: string[][] = [];
    const origSend = h.adapter.sendText.bind(h.adapter);
    vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
      adapterCalls.push([...(params.mentionNames ?? [])]);
      return origSend(params);
    });

    h.adapter.failNextSends(1, { ok: false, status: "failed", reason: "mention_failed" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "failed_permanent" }
    ]);
    expect(adapterCalls).toEqual([[]]);
    expect(h.adapter.sentTexts).toHaveLength(0);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("failed_permanent");

    h.clock.advance(600);
    expect(await h.scheduler.runOnce()).toEqual([]);
    expect(adapterCalls).toHaveLength(1);
  });

  it("Scenario 7: primary and fallback unknown outcomes return uncertain, keep 'claimed', and NEVER resend", async () => {
    const cases: Array<{ id: string; outcomes: SendOutcome[]; expectedCalls: number }> = [
      {
        id: "unk_primary",
        outcomes: [{ ok: false, status: "unknown", reason: "timeout" }],
        expectedCalls: 1
      },
      {
        id: "unk_fallback",
        outcomes: [
          { ok: false, status: "failed", reason: "mention_failed" },
          { ok: false, status: "unknown", reason: "timeout" }
        ],
        expectedCalls: 2
      }
    ];

    for (const c of cases) {
      const item = makeOneOff({ id: c.id, text: " 各位加油", mention_names: ["所有人"] });
      const cfg = makeConfig({ oneOffMessages: [item] });
      const jobName = `${JOB_ONCE_PREFIX}${c.id}`;
      const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
      const h = createHarness(
        cfg,
        localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1
      );

      let calls = 0;
      const origSend = h.adapter.sendText.bind(h.adapter);
      vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
        calls += 1;
        return origSend(params);
      });
      for (const out of c.outcomes) {
        h.adapter.queueSendOutcome(out);
      }

      expect(await h.scheduler.runOnce()).toEqual([
        { jobName, groupId: "G1", status: "uncertain" }
      ]);
      expect(calls).toBe(c.expectedCalls);
      expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("claimed");

      h.clock.advance(600);
      expect(await h.makeScheduler().runOnce()).toEqual([]);
      expect(calls).toBe(c.expectedCalls);
    }
  });

  it("does not burn failure cap on dropped/shadow_blocked results, guards prior failure + mention_failed, and survives logAction error", async () => {
    const item = makeOneOff({ id: "cap_drop", text: " 各位加油", mention_names: ["所有人"] });
    const cfg = makeConfig({ oneOffMessages: [item], quietHours: ["11:00", "13:00"] });
    const jobName = `${JOB_ONCE_PREFIX}cap_drop`;
    const jitter = deterministicJitterSec(jobName, "G1", "2026-12-20", 45);
    const h = createHarness(cfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai") + jitter + 1);

    // 3 quiet_hours drops do not consume failure cap
    for (let i = 0; i < 3; i += 1) {
      expect(await h.scheduler.runOnce()).toEqual([
        { jobName, groupId: "G1", status: "retry" }
      ]);
      expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBeNull();
      h.clock.advance(200);
    }
    expect(h.gateway.breaker.failures).toBe(0);

    // shadow_blocked also does not consume failure cap
    (h.config.limits.quiet_hours as string[]).length = 0;
    h.adapter.queueSendOutcome({ ok: false, status: "shadow_blocked", reason: "shadow_mode" });
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "retry" }
    ]);
    h.clock.advance(200);
    expect(h.gateway.breaker.failures).toBe(0);

    // 1 real send_failed followed by mention_failed stops at failed_permanent without firing a 3rd call
    const adapterCalls: number[] = [];
    const origSend = h.adapter.sendText.bind(h.adapter);
    vi.spyOn(h.adapter, "sendText").mockImplementation(async (params) => {
      adapterCalls.push(1);
      return origSend(params);
    });
    h.adapter.queueSendOutcome({ ok: false, status: "failed", reason: "send_failed" });
    h.adapter.queueSendOutcome({ ok: false, status: "failed", reason: "mention_failed" });

    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "retry" }
    ]);
    h.clock.advance(200);
    expect(await h.scheduler.runOnce()).toEqual([
      { jobName, groupId: "G1", status: "failed_permanent" }
    ]);
    expect(adapterCalls).toHaveLength(2);
    expect(h.gateway.breaker.failures).toBe(2);
    expect(h.gateway.breaker.isOpen(h.clock.now())).toBe(false);
    expect(getRunStatus(h.db, jobName, "G1", "2026-12-20")).toBe("failed_permanent");

    // Primary logAction throw after sent still marks sent
    const logItem = makeOneOff({ id: "primary_log", text: " 各位加油", mention_names: [] });
    const logCfg = makeConfig({ oneOffMessages: [logItem], jitterMaxSec: 0 });
    const logJob = `${JOB_ONCE_PREFIX}primary_log`;
    const h2 = createHarness(logCfg, localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai"));
    const spy = vi.spyOn(h2.scheduler.repo, "logAction").mockImplementation(() => {
      throw new Error("log boom");
    });
    expect(await h2.scheduler.runOnce()).toEqual([
      { jobName: logJob, groupId: "G1", status: "sent" }
    ]);
    expect(getRunStatus(h2.db, logJob, "G1", "2026-12-20")).toBe("sent");
    spy.mockRestore();
    h2.clock.advance(300);
    expect(await h2.scheduler.runOnce()).toEqual([]);
    expect(h2.adapter.sentTexts).toHaveLength(1);
  });
});
