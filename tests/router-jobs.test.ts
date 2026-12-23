import Database from "better-sqlite3";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BotConfig, parseConfig } from "../src/config.js";
import type { DriverEvent } from "../src/driver/contract.js";
import { MockDriverAdapter } from "../src/driver/mock-adapter.js";
import { CircuitBreaker } from "../src/gateway/circuit-breaker.js";
import { OutboundGateway } from "../src/gateway/outbound-gateway.js";
import { splitGraphemes } from "../src/llm/text.js";
import { DailyQuotaTracker } from "../src/llm/usage-tracker.js";
import { OWNER_ONLY_REPLY } from "../src/plugins/builtin/owner.js";
import { createSwarmControlPlugin } from "../src/plugins/builtin/swarm-cmd.js";
import {
  type BotControlPort,
  type PluginContext,
  type PluginManifest,
  PluginRegistry,
  textReply
} from "../src/plugins/types.js";
import {
  SwarmPolicy,
  extractShortTopic,
  formatSwarmAck
} from "../src/router/policy.js";
import { MessageRouter } from "../src/router/router.js";
import {
  DEFAULT_MIGRATIONS,
  type SqliteDatabase,
  getSchemaVersion,
  openDatabase,
  runMigrations
} from "../src/store/db.js";
import {
  DEFAULT_JOB_TTL_SEC,
  InvalidJobTransitionError,
  SwarmJobsRepo
} from "../src/store/jobs-repo.js";
import { MemoryRepo } from "../src/store/memory-repo.js";
import { MessagesRepo } from "../src/store/messages-repo.js";
import { MIGRATION_004_M4_SWARM_JOBS } from "../src/store/migrations/004_m4_swarm_jobs.js";

const TEST_GROUP = "group_alpha";
const OTHER_GROUP = "group_beta";
const OWNER_WXID = "wxid_synthetic_owner";
const MEMBER_A = "wxid_synthetic_member_a";
const MEMBER_B = "wxid_synthetic_member_b";

const openDbs: SqliteDatabase[] = [];
const originalSwarmDepth = process.env.SWARM_DEPTH;

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  if (originalSwarmDepth === undefined) {
    delete process.env.SWARM_DEPTH;
  } else {
    process.env.SWARM_DEPTH = originalSwarmDepth;
  }
});

function makeConfig(overrides: {
  ownerWxids?: string[];
  dailyCallCap?: number;
  swarm?: Partial<BotConfig["swarm"]>;
} = {}): BotConfig {
  const ownerWxids = overrides.ownerWxids ?? [OWNER_WXID];
  const swarmEnabled = overrides.swarm?.enabled ?? ownerWxids.length > 0;
  return parseConfig({
    bot: {
      name: "pear",
      mention_names: ["pearbot"],
      owner_wxids: ownerWxids,
      allowed_groups: [TEST_GROUP, OTHER_GROUP]
    },
    llm: {
      daily_call_cap: overrides.dailyCallCap ?? 500
    },
    limits: {
      timezone: "Asia/Shanghai",
      min_send_gap_sec: 0,
      max_send_gap_sec: 0,
      read_delay_min_sec: 0,
      read_delay_max_sec: 0,
      per_user_cooldown_sec: 0,
      per_group_cooldown_sec: 0
    },
    swarm: {
      enabled: swarmEnabled,
      allowMembers: overrides.swarm?.allowMembers ?? true,
      groupDailyCap: overrides.swarm?.groupDailyCap ?? 6,
      userCooldownSec: overrides.swarm?.userCooldownSec ?? 300,
      queueMax: overrides.swarm?.queueMax ?? 5
    }
  });
}

function makeEvent(overrides: Partial<DriverEvent> = {}): DriverEvent {
  return {
    seq: 1,
    epoch: "ep-test",
    groupId: TEST_GROUP,
    senderName: "成员甲",
    senderKey: MEMBER_A,
    senderWxid: MEMBER_A,
    wxidVerified: true,
    kind: "text",
    content: "hello",
    mentions: [],
    isSelf: false,
    ts: 1_766_200_000,
    dedupKey: `dedup-${Math.random().toString(16).slice(2)}`,
    ...overrides
  };
}

function makeHarness(options?: {
  config?: BotConfig;
  nowSec?: number;
  quotaTracker?: DailyQuotaTracker;
  onCancelRunning?: (jobId: string) => void | boolean;
}): {
  db: SqliteDatabase;
  config: BotConfig;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  jobsRepo: SwarmJobsRepo;
  policy: SwarmPolicy;
  router: MessageRouter;
  registry: PluginRegistry;
  swarmPlugin: PluginManifest;
  ctx: PluginContext;
  setNowSec: (value: number) => void;
} {
  const db = openDatabase(":memory:");
  openDbs.push(db);
  const config = options?.config ?? makeConfig();
  let currentNow = options?.nowSec ?? 1_766_200_000;
  const adapter = new MockDriverAdapter();
  const breaker = new CircuitBreaker({ clock: () => currentNow });
  const gateway = new OutboundGateway(adapter, config, {
    breaker,
    clock: () => currentNow,
    wallClock: () => currentNow,
    sleeper: async () => {},
    rng: () => 0
  });
  const messagesRepo = new MessagesRepo(db);
  const memoryRepo = new MemoryRepo(db);
  const jobsRepo = new SwarmJobsRepo(db);
  const policy = new SwarmPolicy({
    config,
    memoryRepo,
    jobsRepo,
    quotaTracker: options?.quotaTracker
  });
  const router = new MessageRouter({ config, policy });
  const registry = new PluginRegistry();
  const swarmPlugin = createSwarmControlPlugin({
    jobsRepo,
    policy,
    onCancelRunning: options?.onCancelRunning
  });
  registry.register(swarmPlugin);

  const dummyStatusPlugin: PluginManifest = {
    name: "dummy-status",
    command: "/状态",
    usage: "/状态",
    description: "status",
    lane: "T0",
    adminOnly: true,
    order: 5,
    match: (event) => event.kind === "text" && event.content.trim() === "/状态",
    handle: async () => textReply("运行中")
  };
  registry.register(dummyStatusPlugin);

  const control: BotControlPort = {
    paused: false,
    setPaused(paused: boolean) {
      this.paused = paused;
    },
    getAvatarSig: () => ""
  };

  const ctx: PluginContext = {
    config,
    adapter,
    gateway,
    messagesRepo,
    memoryRepo,
    control,
    registry,
    nowSec: () => currentNow
  };

  return {
    db,
    config,
    messagesRepo,
    memoryRepo,
    jobsRepo,
    policy,
    router,
    registry,
    swarmPlugin,
    ctx,
    setNowSec: (value: number) => {
      currentNow = value;
    }
  };
}

describe("Migration 004_m4_swarm_jobs", () => {
  it("applies cleanly on fresh DB and is idempotent when re-run", () => {
    const db = openDatabase(":memory:");
    openDbs.push(db);

    expect(getSchemaVersion(db)).toBe(DEFAULT_MIGRATIONS.at(-1)!.version);

    const cols = new Set(
      (db.pragma("table_info(swarm_jobs)") as Array<{ name: string }>).map((r) => r.name)
    );
    for (const col of [
      "short_id",
      "requester_is_owner",
      "topic",
      "lease_until",
      "ttl_expires_at",
      "llm_calls",
      "input_tokens",
      "output_tokens",
      "cost_usd",
      "resolved_by",
      "resolved_action"
    ]) {
      expect(cols.has(col)).toBe(true);
    }

    const indexes = new Set(
      (db.pragma("index_list(swarm_jobs)") as Array<{ name: string }>).map((r) => r.name)
    );
    expect(indexes.has("idx_swarm_jobs_short_id")).toBe(true);
    expect(indexes.has("idx_swarm_jobs_group_member_ts")).toBe(true);
    expect(indexes.has("idx_swarm_jobs_group_req_ts")).toBe(true);

    // Re-running upgradeV4 directly must succeed with zero errors.
    expect(() => MIGRATION_004_M4_SWARM_JOBS.up?.(db)).not.toThrow();
  });

  it("upgrades legacy v1 DB through v4 and backfills empty short_id on pre-existing v2/v3 rows", () => {
    const db = new Database(":memory:");
    openDbs.push(db);
    db.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        sender_key TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        wxid TEXT,
        kind TEXT NOT NULL DEFAULT 'text',
        content TEXT NOT NULL,
        tokens TEXT NOT NULL DEFAULT '',
        voice_status TEXT,
        dedup_key TEXT NOT NULL,
        ts INTEGER NOT NULL,
        UNIQUE(group_id, dedup_key)
      );
      CREATE TABLE group_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE TABLE bot_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        ts INTEGER NOT NULL
      );
    `);
    db.pragma("user_version = 1");

    // Upgrade to v3 first and seed a legacy swarm_jobs row without v4 columns.
    runMigrations(db, DEFAULT_MIGRATIONS.slice(0, 3));
    expect(getSchemaVersion(db)).toBe(3);

    db.prepare(
      `INSERT INTO swarm_jobs (
         id, group_id, requester_key, requester_name, lane, prompt,
         status, artifacts_json, attempts, created_at, updated_at
       ) VALUES ('a1b2c3d4-0000-0000-0000-000000000001', ?, ?, '成员甲', 'T3', 'legacy task', 'completed', '[]', 1, 1000, 1000)`
    ).run(TEST_GROUP, MEMBER_A);

    runMigrations(db, DEFAULT_MIGRATIONS);
    expect(getSchemaVersion(db)).toBe(4);

    const repo = new SwarmJobsRepo(db);
    const loaded = repo.getByIdOrShortId("a1b2c3d4-0000-0000-0000-000000000001");
    expect(loaded).not.toBeNull();
    expect(loaded!.shortId).toMatch(/^[0-9a-f]{6}$/);
    expect(loaded!.requesterIsOwner).toBe(false);
    expect(loaded!.llmCalls).toBe(0);
  });
});

describe("SwarmJobsRepo state machine", () => {
  it("runs full happy path, tracks usage, and enforces FIFO ordering and shortId lookup", () => {
    const { jobsRepo } = makeHarness();

    const j1 = jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_A,
      requesterName: "成员甲",
      requesterIsOwner: false,
      lane: "T3",
      topic: "脚本一",
      prompt: "task one",
      nowSec: 100,
      ttlSec: 300
    });
    const j2 = jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_B,
      requesterName: "成员乙",
      requesterIsOwner: false,
      lane: "T3",
      topic: "脚本二",
      prompt: "task two",
      nowSec: 100,
      ttlSec: 300
    });

    expect(j1.shortId).toMatch(/^[0-9a-f]{6}$/);
    expect(j2.shortId).toMatch(/^[0-9a-f]{6}$/);
    expect(j1.shortId).not.toBe(j2.shortId);
    expect(jobsRepo.getByIdOrShortId(`#${j1.shortId.toUpperCase()}`, TEST_GROUP)?.id).toBe(j1.id);
    expect(jobsRepo.getByIdOrShortId(j1.shortId, OTHER_GROUP)).toBeNull();
    expect(jobsRepo.countPendingJobs("T3")).toBe(2);

    const claimed = jobsRepo.claimNextQueued("T3", 110, 120, 2);
    expect(claimed?.id).toBe(j1.id);
    expect(claimed?.status).toBe("running");
    expect(claimed?.attempts).toBe(1);
    expect(claimed?.startedAt).toBe(110);
    expect(claimed?.leaseUntil).toBe(230);

    jobsRepo.setPid(j1.id, 4242, 111);
    expect(jobsRepo.renewLease(j1.id, 300, 120)).toBe(true);
    jobsRepo.recordUsage(j1.id, { llmCalls: 2, inputTokens: 1500, outputTokens: 300, costUsd: 0.01 }, 125);
    jobsRepo.recordUsage(j1.id, { llmCalls: -5, inputTokens: 500, outputTokens: Number.NaN, costUsd: 0.005 }, 126);

    const verifying = jobsRepo.transition(
      j1.id,
      ["running"],
      "verifying",
      { resultText: "完成结果", artifacts: ["chart.png"] },
      130
    );
    expect(verifying.status).toBe("verifying");
    expect(verifying.pid).toBe(4242);

    const delivering = jobsRepo.transition(j1.id, ["verifying"], "delivering", {}, 135);
    expect(delivering.status).toBe("delivering");

    const completed = jobsRepo.transition(j1.id, ["delivering"], "completed", {}, 140);
    expect(completed.status).toBe("completed");
    expect(completed.resultText).toBe("完成结果");
    expect(completed.artifacts).toEqual(["chart.png"]);
    expect(completed.finishedAt).toBe(140);
    expect(completed.leaseUntil).toBeNull();
    expect(completed.llmCalls).toBe(2);
    expect(completed.inputTokens).toBe(2000);
    expect(completed.outputTokens).toBe(300);
    expect(completed.costUsd).toBeCloseTo(0.015, 6);
    expect(jobsRepo.renewLease(j1.id, 999, 145)).toBe(false);
    expect(jobsRepo.countPendingJobs("T3")).toBe(1);
  });

  it("rejects illegal state transitions and locks needs_verification until owner resolves", () => {
    const { jobsRepo } = makeHarness();

    const job = jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_A,
      requesterName: "成员甲",
      requesterIsOwner: false,
      lane: "T3",
      topic: "测试任务",
      prompt: "test prompt",
      nowSec: 100,
      ttlSec: 60
    });

    expect(() =>
      jobsRepo.transition(job.id, ["queued"], "completed", {}, 101)
    ).toThrow(InvalidJobTransitionError);
    expect(() =>
      jobsRepo.transition(job.id, ["queued"], "delivering", {}, 101)
    ).toThrow(InvalidJobTransitionError);

    jobsRepo.claimNextQueued("T3", 105, 30, 1);
    jobsRepo.transition(job.id, ["running"], "needs_verification", { error: "lease expired" }, 140);

    // Locked out of claim, expire, cancel, and direct transitions.
    expect(jobsRepo.claimNextQueued("T3", 200, 30, 2)).toBeNull();
    expect(jobsRepo.expireStaleQueued(200)).toEqual([]);
    expect(jobsRepo.countPendingJobs("T3")).toBe(0);
    expect(() => jobsRepo.cancelJob(job.id, OWNER_WXID, 200)).toThrow(InvalidJobTransitionError);
    expect(() =>
      jobsRepo.transition(job.id, ["needs_verification"], "running", {}, 200)
    ).toThrow(InvalidJobTransitionError);
    expect(() =>
      jobsRepo.transition(job.id, ["needs_verification"], "completed", {}, 200)
    ).toThrow(InvalidJobTransitionError);

    // Owner retries past original TTL and with maxAttempts=1 -> refreshed TTL & reset attempts allow claim.
    const retried = jobsRepo.resolveNeedsVerification(job.shortId, "retry", OWNER_WXID, 500, TEST_GROUP);
    expect(retried?.status).toBe("queued");
    expect(retried?.attempts).toBe(0);
    expect(retried?.leaseUntil).toBeNull();
    expect(retried?.pid).toBeNull();
    expect(retried?.error).toBeNull();
    expect(retried?.resolvedBy).toBe(OWNER_WXID);
    expect(retried?.resolvedAction).toBe("retry");
    expect(retried?.ttlExpiresAt).toBe(500 + DEFAULT_JOB_TTL_SEC);

    const reclaimed = jobsRepo.claimNextQueued("T3", 505, 30, 1);
    expect(reclaimed?.id).toBe(job.id);
    expect(reclaimed?.attempts).toBe(1);

    // Second needs_verification -> mark-failed.
    jobsRepo.transition(job.id, ["running"], "needs_verification", { error: "send unknown" }, 540);
    const failed = jobsRepo.resolveNeedsVerification(job.id, "mark-failed", OWNER_WXID, 550);
    expect(failed?.status).toBe("failed");
    expect(failed?.finishedAt).toBe(550);
    expect(failed?.resolvedAction).toBe("mark-failed");
    expect(() =>
      jobsRepo.transition(job.id, ["failed"], "queued", {}, 560)
    ).toThrow(InvalidJobTransitionError);
    expect(() =>
      jobsRepo.resolveNeedsVerification(job.id, "retry", OWNER_WXID, 560)
    ).toThrow(InvalidJobTransitionError);
    expect(jobsRepo.resolveNeedsVerification("deadbe", "retry", OWNER_WXID, 560)).toBeNull();

    // Retry when old TTL is still in the future (only 10s left) must still refresh TTL to nowSec + DEFAULT_JOB_TTL_SEC.
    const almostExpired = jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_A,
      requesterName: "成员甲",
      requesterIsOwner: false,
      lane: "T3",
      topic: "临期重试",
      prompt: "almost expired ttl",
      nowSec: 600,
      ttlSec: 30
    });
    jobsRepo.claimNextQueued("T3", 605, 10, 2);
    jobsRepo.transition(almostExpired.id, ["running"], "needs_verification", { error: "lease expired" }, 615);
    const retriedSoon = jobsRepo.resolveNeedsVerification(almostExpired.id, "retry", OWNER_WXID, 620);
    expect(retriedSoon?.status).toBe("queued");
    expect(retriedSoon?.ttlExpiresAt).toBe(620 + DEFAULT_JOB_TTL_SEC);
  });

  it("handles expired leases, stale queued TTL expiry, and cancelJob guardrails", () => {
    const { jobsRepo } = makeHarness();

    const staleQueued = jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_A,
      requesterName: "成员甲",
      requesterIsOwner: false,
      lane: "T3",
      topic: "超时排队",
      prompt: "stale",
      nowSec: 100,
      ttlSec: 50
    });
    const freshQueued = jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_A,
      requesterName: "成员甲",
      requesterIsOwner: false,
      lane: "T3",
      topic: "未超时排队",
      prompt: "fresh",
      nowSec: 100,
      ttlSec: 500
    });
    const expiredRun = jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_B,
      requesterName: "成员乙",
      requesterIsOwner: false,
      lane: "T3",
      topic: "租约过期",
      prompt: "lease",
      nowSec: 100,
      ttlSec: 500
    });

    // Claim staleQueued first? No, expire at 160 before claiming.
    const expired = jobsRepo.expireStaleQueued(160);
    expect(expired.map((j) => j.id)).toEqual([staleQueued.id]);
    expect(jobsRepo.getByIdOrShortId(staleQueued.id)?.status).toBe("expired");
    expect(() => jobsRepo.transition(staleQueued.id, ["expired"], "running", {}, 161)).toThrow(
      InvalidJobTransitionError
    );

    const claimed = jobsRepo.claimNextQueued("T3", 165, 20, 2);
    expect(claimed?.id).toBe(freshQueued.id);
    expect(jobsRepo.findExpiredLeases(184)).toEqual([]);
    expect(jobsRepo.findExpiredLeases(185).map((j) => j.id)).toEqual([freshQueued.id]);

    // Cancel running job succeeds; delivering job cannot be cancelled.
    const cancelled = jobsRepo.cancelJob(freshQueued.id, OWNER_WXID, 190);
    expect(cancelled?.status).toBe("cancelled");
    expect(() => jobsRepo.transition(freshQueued.id, ["cancelled"], "running", {}, 191)).toThrow(
      InvalidJobTransitionError
    );

    jobsRepo.claimNextQueued("T3", 195, 60, 2);
    jobsRepo.transition(expiredRun.id, ["running"], "verifying", {}, 200);
    jobsRepo.transition(expiredRun.id, ["verifying"], "delivering", {}, 205);
    expect(() => jobsRepo.cancelJob(expiredRun.id, OWNER_WXID, 206)).toThrow(
      InvalidJobTransitionError
    );
    expect(jobsRepo.findExpiredLeases(255).map((j) => j.id)).toEqual([expiredRun.id]);
  });
});

describe("SwarmPolicy quotas, kill-switch, and ack formatting", () => {
  it("enforces CST midnight 6/group/day cap, 300s cooldown, and owner bypass", () => {
    const t2355 = Math.floor(Date.parse("2026-12-20T15:55:00Z") / 1000); // 2026-12-20 23:55 CST
    const t2359 = Math.floor(Date.parse("2026-12-20T15:59:00Z") / 1000); // 2026-12-20 23:59 CST
    const t0001Next = Math.floor(Date.parse("2026-12-20T16:01:00Z") / 1000); // 2026-12-21 00:01 CST

    const { jobsRepo, policy } = makeHarness({
      config: makeConfig({ swarm: { queueMax: 20, groupDailyCap: 6, userCooldownSec: 300 } }),
      nowSec: t2355
    });

    // Seed 6 member jobs across two members on the same CST day.
    for (let i = 0; i < 6; i += 1) {
      jobsRepo.createJob({
        groupId: TEST_GROUP,
        requesterKey: i % 2 === 0 ? MEMBER_A : MEMBER_B,
        requesterName: "成员",
        requesterIsOwner: false,
        lane: "T3",
        topic: `任务${i}`,
        prompt: `task ${i}`,
        nowSec: t2355 - 1000 + i
      });
    }

    // 7th member job denied at 23:59 CST, but owner bypasses cap & cooldown.
    expect(
      policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: "wxid_synthetic_member_c",
        requesterIsOwner: false,
        isAddressed: true,
        nowSec: t2359
      })
    ).toMatchObject({ allowed: false, reason: "group_daily_cap" });

    expect(
      policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: t2359
      })
    ).toMatchObject({ allowed: true, reason: "ok" });

    // Other group has independent quota.
    expect(
      policy.canEnqueueT3({
        groupId: OTHER_GROUP,
        requesterKey: "wxid_synthetic_member_c",
        requesterIsOwner: false,
        isAddressed: true,
        nowSec: t2359
      })
    ).toMatchObject({ allowed: true, reason: "ok" });

    // Past CST midnight (00:01 next day): group cap resets.
    expect(
      policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: "wxid_synthetic_member_c",
        requesterIsOwner: false,
        isAddressed: true,
        nowSec: t0001Next
      })
    ).toMatchObject({ allowed: true, reason: "ok" });

    // Cooldown: 300s per member.
    jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_A,
      requesterName: "成员甲",
      requesterIsOwner: false,
      lane: "T3",
      topic: "冷却测试",
      prompt: "cooldown",
      nowSec: t0001Next
    });
    expect(
      policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: MEMBER_A,
        requesterIsOwner: false,
        isAddressed: true,
        nowSec: t0001Next + 299
      })
    ).toMatchObject({ allowed: false, reason: "user_cooldown" });
    expect(
      policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: MEMBER_A,
        requesterIsOwner: false,
        isAddressed: true,
        nowSec: t0001Next + 300
      })
    ).toMatchObject({ allowed: true, reason: "ok" });

    // Owner job does not trigger cooldown for owner even immediately after another owner job.
    jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "主人",
      requesterIsOwner: true,
      lane: "T3",
      topic: "主人任务",
      prompt: "owner",
      nowSec: t0001Next
    });
    expect(
      policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: t0001Next + 1
      })
    ).toMatchObject({ allowed: true, reason: "ok" });
  });

  it("enforces empty owner_wxids, SWARM_DEPTH=1, persisted kill-switch, queueMax, and daily_call_cap", () => {
    // Empty owner_wxids hard-denies.
    const emptyOwner = makeHarness({
      config: makeConfig({ ownerWxids: [], swarm: { enabled: false } })
    });
    expect(
      emptyOwner.policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: 100
      })
    ).toMatchObject({ allowed: false, reason: "owner_wxids_empty" });

    const quota = new DailyQuotaTracker(1, { clock: () => 1_766_200_000_000 });
    const h = makeHarness({
      config: makeConfig({ swarm: { queueMax: 2, allowMembers: false } }),
      quotaTracker: quota
    });

    // Not addressed -> hard deny.
    expect(
      h.policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: false,
        nowSec: 100
      })
    ).toMatchObject({ allowed: false, reason: "not_addressed" });

    // SWARM_DEPTH=1 via env and invalid string fail closed.
    process.env.SWARM_DEPTH = "1";
    expect(
      h.policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: 100
      })
    ).toMatchObject({ allowed: false, reason: "swarm_depth_exceeded" });

    process.env.SWARM_DEPTH = "invalid";
    expect(
      h.policy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: 100
      })
    ).toMatchObject({ allowed: false, reason: "swarm_depth_exceeded" });
    delete process.env.SWARM_DEPTH;

    // Persisted kill-switch survives new SwarmPolicy instance.
    h.policy.setEnabled(false, OWNER_WXID, 100);
    const reloadedPolicy = new SwarmPolicy({
      config: h.config,
      memoryRepo: h.memoryRepo,
      jobsRepo: h.jobsRepo,
      quotaTracker: quota
    });
    expect(reloadedPolicy.isEnabled(101)).toBe(false);
    expect(
      reloadedPolicy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: 101
      })
    ).toMatchObject({ allowed: false, reason: "swarm_disabled" });
    reloadedPolicy.setEnabled(true, OWNER_WXID, 102);

    // allowMembers: false denies member, allows owner.
    expect(
      reloadedPolicy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: MEMBER_A,
        requesterIsOwner: false,
        isAddressed: true,
        nowSec: 103
      })
    ).toMatchObject({ allowed: false, reason: "members_disabled" });

    // queueMax blocks owner too.
    h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "主人",
      requesterIsOwner: true,
      lane: "T3",
      topic: "q1",
      prompt: "q1",
      nowSec: 103
    });
    h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "主人",
      requesterIsOwner: true,
      lane: "T3",
      topic: "q2",
      prompt: "q2",
      nowSec: 104
    });
    expect(
      reloadedPolicy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: 105
      })
    ).toMatchObject({ allowed: false, reason: "queue_full" });

    // Global daily_call_cap blocks owner too.
    expect(quota.tryConsume(false)).toBe(true);
    expect(
      reloadedPolicy.canEnqueueT3({
        groupId: TEST_GROUP,
        requesterKey: OWNER_WXID,
        requesterIsOwner: true,
        isAddressed: true,
        nowSec: 106
      })
    ).toMatchObject({ allowed: false, reason: "daily_call_cap" });
  });

  it("formats personalized ack and short topic without leaking model/vendor names", () => {
    const topic = extractShortTopic("/swarm 帮我用 deepseek 分析下最近三十天的消费明细趋势并画图");
    expect(splitGraphemes(topic).length).toBeLessThanOrEqual(14);
    expect(topic.toLowerCase()).not.toContain("deepseek");

    const ackT3 = formatSwarmAck({
      requesterName: "成员甲",
      topic: "magpie openai 跑一下月度数据分析报表生成图表",
      shortId: "#ab12cd",
      lane: "T3"
    });
    expect(ackT3).toContain("成员甲");
    expect(ackT3).toContain("#ab12cd");
    expect(ackT3).not.toContain("##");
    expect(ackT3.toLowerCase()).not.toMatch(/magpie|openai|deepseek|claude|anthropic|gemini/);

    const ackT2 = formatSwarmAck({
      requesterName: "成员乙",
      topic: "最近三天新闻调研",
      shortId: "ef3456",
      lane: "T2"
    });
    expect(ackT2).toContain("成员乙");
    expect(ackT2).toContain("#ef3456");
    expect(ackT2).toContain("最近三天新闻调研");
  });
});

describe("3-stage MessageRouter", () => {
  it("routes Stage A commands, ignores non-addressed chatter, and checks T3 access", () => {
    const h = makeHarness();

    // T0 plugin matched even without @ addressing.
    const statusDecision = h.router.routeEvent(
      makeEvent({ content: "/状态" }),
      h.ctx,
      { isOwner: true, isAddressed: false, strippedText: "/状态", nowSec: 100 }
    );
    expect(statusDecision.lane).toBe("T0");

    // Control subcommand routes to T0 swarm-control, NOT T3.
    const swarmOffDecision = h.router.routeEvent(
      makeEvent({ content: "/swarm off", senderWxid: OWNER_WXID, senderKey: OWNER_WXID }),
      h.ctx,
      { isOwner: true, isAddressed: false, strippedText: "/swarm off", nowSec: 100 }
    );
    expect(swarmOffDecision.lane).toBe("T0");
    if (swarmOffDecision.lane === "T0") {
      expect(swarmOffDecision.plugin.name).toBe("swarm-control");
    }

    // Freeform /swarm and /pi route to T3.
    const explicitT3 = h.router.routeEvent(
      makeEvent({ content: "/swarm 统计本月群聊活跃度" }),
      h.ctx,
      { isOwner: false, isAddressed: false, strippedText: "/swarm 统计本月群聊活跃度", nowSec: 100 }
    );
    expect(explicitT3.lane).toBe("T3");

    const explicitPi = h.router.routeEvent(
      makeEvent({ content: "/pi 画一张柱状图" }),
      h.ctx,
      { isOwner: false, isAddressed: false, strippedText: "/pi 画一张柱状图", nowSec: 100 }
    );
    expect(explicitPi.lane).toBe("T3");

    // /深搜 and /compact -> T2, /搜 -> T1 searchFocus.
    expect(
      h.router.routeEvent(makeEvent({ content: "/深搜 最新显卡对比" }), h.ctx, {
        isOwner: false,
        isAddressed: false,
        strippedText: "/深搜 最新显卡对比",
        nowSec: 100
      })
    ).toMatchObject({ lane: "T2", queryText: "最新显卡对比" });

    expect(
      h.router.routeEvent(makeEvent({ content: "/compact" }), h.ctx, {
        isOwner: false,
        isAddressed: false,
        strippedText: "/compact",
        nowSec: 100
      })
    ).toMatchObject({ lane: "T2" });

    expect(
      h.router.routeEvent(makeEvent({ content: "/搜 今晚比赛比分" }), h.ctx, {
        isOwner: false,
        isAddressed: false,
        strippedText: "/搜 今晚比赛比分",
        nowSec: 100
      })
    ).toMatchObject({ lane: "T1", queryText: "今晚比赛比分", searchFocus: true });

    // Empty /swarm rejected.
    expect(
      h.router.routeEvent(makeEvent({ content: "/swarm" }), h.ctx, {
        isOwner: false,
        isAddressed: true,
        strippedText: "/swarm",
        nowSec: 100
      }).lane
    ).toBe("REJECTED");

    // Non-@ chatter ignored.
    expect(
      h.router.routeEvent(makeEvent({ content: "今天吃啥" }), h.ctx, {
        isOwner: false,
        isAddressed: false,
        strippedText: "今天吃啥",
        nowSec: 100
      }).lane
    ).toBe("IGNORE");

    // Explicit /swarm rejected when kill-switch is off.
    h.policy.setEnabled(false, OWNER_WXID, 100);
    const rejected = h.router.routeEvent(
      makeEvent({ content: "/swarm 写脚本统计" }),
      h.ctx,
      { isOwner: false, isAddressed: true, strippedText: "/swarm 写脚本统计", nowSec: 101 }
    );
    expect(rejected.lane).toBe("REJECTED");
  });

  it("handles Stage B heuristics, graceful T3->T2 downgrade, and Stage C escalation", () => {
    const quota = new DailyQuotaTracker(1, { clock: () => 1_766_200_000_000 });
    const h = makeHarness({
      config: makeConfig({ swarm: { allowMembers: false, queueMax: 5 } }),
      quotaTracker: quota
    });

    // Stage B: owner gets T3 for script intent, member downgrades to T2.
    expect(
      h.router.routeEvent(
        makeEvent({ content: "帮我写脚本批量处理日志并生成图表", senderKey: OWNER_WXID }),
        h.ctx,
        {
          isOwner: true,
          isAddressed: true,
          strippedText: "帮我写脚本批量处理日志并生成图表",
          nowSec: 100
        }
      ).lane
    ).toBe("T3");

    expect(
      h.router.routeEvent(
        makeEvent({ content: "帮我写脚本算一下数据", senderKey: MEMBER_A }),
        h.ctx,
        {
          isOwner: false,
          isAddressed: true,
          strippedText: "帮我写脚本算一下数据",
          nowSec: 100
        }
      )
    ).toMatchObject({ lane: "T2" });

    // Stage B: T2 heuristic & default T1.
    expect(
      h.router.routeEvent(makeEvent({ content: "做个多源对比深度调研" }), h.ctx, {
        isOwner: false,
        isAddressed: true,
        strippedText: "做个多源对比深度调研",
        nowSec: 100
      }).lane
    ).toBe("T2");

    expect(
      h.router.routeEvent(makeEvent({ content: "晚上打不打" }), h.ctx, {
        isOwner: false,
        isAddressed: true,
        strippedText: "晚上打不打",
        nowSec: 100
      }).lane
    ).toBe("T1");

    // Stage C: T2 passthrough, owner T3 allowed, member denied by allowMembers -> downgrade T2.
    expect(
      h.router.evaluateEscalation(
        { taskSummary: "查最近一周动态", suggestedTier: "T2", reason: "multi_source" },
        { groupId: TEST_GROUP, requesterKey: MEMBER_A, requesterIsOwner: false, nowSec: 100 }
      ).lane
    ).toBe("T2");

    expect(
      h.router.evaluateEscalation(
        { taskSummary: "数据分析画图", suggestedTier: "T3", reason: "needs_python" },
        { groupId: TEST_GROUP, requesterKey: OWNER_WXID, requesterIsOwner: true, nowSec: 100 }
      ).lane
    ).toBe("T3");

    expect(
      h.router.evaluateEscalation(
        { taskSummary: "数据分析画图", suggestedTier: "T3", reason: "needs_python" },
        { groupId: TEST_GROUP, requesterKey: MEMBER_A, requesterIsOwner: false, nowSec: 100 }
      )
    ).toMatchObject({ lane: "T2" });

    // Stage C: kill-switch off -> DENIED.
    h.policy.setEnabled(false, OWNER_WXID, 100);
    expect(
      h.router.evaluateEscalation(
        { taskSummary: "数据分析画图", suggestedTier: "T3", reason: "needs_python" },
        { groupId: TEST_GROUP, requesterKey: OWNER_WXID, requesterIsOwner: true, nowSec: 101 }
      )
    ).toMatchObject({ lane: "DENIED", reason: "swarm_disabled" });

    // Stage B & C with global daily_call_cap exhausted -> REJECTED / DENIED.
    h.policy.setEnabled(true, OWNER_WXID, 102);
    expect(quota.tryConsume(false)).toBe(true);
    expect(
      h.router.routeEvent(
        makeEvent({ content: "帮我跑代码做深度报告", senderKey: OWNER_WXID }),
        h.ctx,
        {
          isOwner: true,
          isAddressed: true,
          strippedText: "帮我跑代码做深度报告",
          nowSec: 103
        }
      )
    ).toMatchObject({ lane: "REJECTED", reason: "daily_call_cap" });
    expect(
      h.router.evaluateEscalation(
        { taskSummary: "跑代码", suggestedTier: "T3", reason: "compute" },
        { groupId: TEST_GROUP, requesterKey: OWNER_WXID, requesterIsOwner: true, nowSec: 103 }
      )
    ).toMatchObject({ lane: "DENIED", reason: "daily_call_cap" });
  });
});

describe("swarm-control T0 plugin", () => {
  it("enforces exact control matching and owner-only authorization", async () => {
    const cancelSpy = vi.fn(() => true);
    const h = makeHarness({ onCancelRunning: cancelSpy });

    // Freeform /swarm prompts MUST NOT match the T0 control plugin.
    expect(
      h.swarmPlugin.match(makeEvent({ content: "/swarm 帮我写个爬虫脚本" }), h.ctx)
    ).toBe(false);
    expect(
      h.swarmPlugin.match(makeEvent({ content: "/swarm off 顺便整理下" }), h.ctx)
    ).toBe(false);
    expect(h.swarmPlugin.match(makeEvent({ content: "/pi 跑一下代码" }), h.ctx)).toBe(false);

    // Non-owner blocked on /swarm off without toggling state.
    const denied = await h.swarmPlugin.handle(
      makeEvent({ content: "/swarm off", senderWxid: MEMBER_A, senderKey: MEMBER_A }),
      h.ctx
    );
    expect(denied).toEqual({ kind: "text", text: OWNER_ONLY_REPLY });
    expect(h.policy.isEnabled(100)).toBe(true);

    // Owner toggles off and back on.
    const offRes = await h.swarmPlugin.handle(
      makeEvent({ content: "/swarm off", senderWxid: OWNER_WXID, senderKey: OWNER_WXID }),
      h.ctx
    );
    expect(offRes?.kind).toBe("text");
    expect(h.policy.isEnabled(100)).toBe(false);

    await h.swarmPlugin.handle(
      makeEvent({ content: "/swarm on", senderWxid: OWNER_WXID, senderKey: OWNER_WXID }),
      h.ctx
    );
    expect(h.policy.isEnabled(100)).toBe(true);

    // Seed jobs across TEST_GROUP and OTHER_GROUP.
    const queued = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_A,
      requesterName: "成员甲",
      requesterIsOwner: false,
      lane: "T3",
      topic: "排队任务",
      prompt: "queued task",
      nowSec: 100
    });
    const otherGroupJob = h.jobsRepo.createJob({
      groupId: OTHER_GROUP,
      requesterKey: MEMBER_B,
      requesterName: "成员乙",
      requesterIsOwner: false,
      lane: "T3",
      topic: "别群隐私任务",
      prompt: "other group secret",
      nowSec: 101
    });

    const listRes = await h.swarmPlugin.handle(
      makeEvent({ content: "/swarm list", senderWxid: OWNER_WXID, senderKey: OWNER_WXID }),
      h.ctx
    );
    expect(listRes?.kind === "text" && listRes.text).toContain(`#${queued.shortId}`);
    expect(listRes?.kind === "text" && listRes.text).not.toContain(otherGroupJob.shortId);

    // Claim job and inject secret + model name in error -> /swarm show must redact.
    h.jobsRepo.claimNextQueued("T3", 110, 60, 2);
    h.jobsRepo.transition(
      queued.id,
      ["running"],
      "needs_verification",
      { error: "failed calling deepseek-chat with sk-abcdefghijklmnopqrstuvwx" },
      120
    );

    const showRes = await h.swarmPlugin.handle(
      makeEvent({
        content: `/swarm show #${queued.shortId}`,
        senderWxid: OWNER_WXID,
        senderKey: OWNER_WXID
      }),
      h.ctx
    );
    expect(showRes?.kind).toBe("text");
    if (showRes?.kind === "text") {
      expect(showRes.text).toContain("needs_verification");
      expect(showRes.text.toLowerCase()).not.toContain("deepseek");
      expect(showRes.text).not.toContain("sk-abcdefghijklmnopqrstuvwx");
    }

    // Cancel on needs_verification fails gracefully.
    const badCancel = await h.swarmPlugin.handle(
      makeEvent({
        content: `/swarm cancel ${queued.shortId}`,
        senderWxid: OWNER_WXID,
        senderKey: OWNER_WXID
      }),
      h.ctx
    );
    expect(badCancel?.kind === "text" && badCancel.text).toContain("无法取消");

    // Resolve retry -> claim -> cancel running invokes onCancelRunning.
    const retryRes = await h.swarmPlugin.handle(
      makeEvent({
        content: `/swarm resolve ${queued.shortId} retry`,
        senderWxid: OWNER_WXID,
        senderKey: OWNER_WXID
      }),
      h.ctx
    );
    expect(retryRes?.kind === "text" && retryRes.text).toContain("重新入队");
    expect(h.jobsRepo.getByIdOrShortId(queued.id)?.status).toBe("queued");

    h.jobsRepo.claimNextQueued("T3", 130, 60, 2);
    const cancelRunningRes = await h.swarmPlugin.handle(
      makeEvent({
        content: `/swarm cancel ${queued.shortId}`,
        senderWxid: OWNER_WXID,
        senderKey: OWNER_WXID
      }),
      h.ctx
    );
    expect(cancelSpy).toHaveBeenCalledWith(queued.id);
    expect(cancelRunningRes?.kind === "text" && cancelRunningRes.text).toContain("终止信号");
    expect(h.jobsRepo.getByIdOrShortId(queued.id)?.status).toBe("cancelled");

    // Resolve mark-failed on non-needs_verification reports error gracefully.
    const badResolve = await h.swarmPlugin.handle(
      makeEvent({
        content: `/swarm resolve ${queued.shortId} mark-failed`,
        senderWxid: OWNER_WXID,
        senderKey: OWNER_WXID
      }),
      h.ctx
    );
    expect(badResolve?.kind === "text" && badResolve.text).toContain("needs_verification");
  });
});
