import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi, type Mock } from "vitest";
import type { T1AgentRunner, T1RunInput, T1RunResult } from "../src/agent/t1-runner.js";
import { type BotConfig, parseConfig } from "../src/config.js";
import type { DriverEvent } from "../src/driver/contract.js";
import { MockDriverAdapter } from "../src/driver/mock-adapter.js";
import { AlertManager } from "../src/gateway/alerts.js";
import { HeavyTaskSlot } from "../src/gateway/heavy-slot.js";
import { OutboundGateway } from "../src/gateway/outbound-gateway.js";
import type { MagpieLlmClient } from "../src/llm/client.js";
import { InboxDispatcher } from "../src/pipeline/inbox-dispatcher.js";
import { OcrWorker } from "../src/pipeline/ocr-worker.js";
import { AliasMatcher, createBuiltinT0Plugins } from "../src/plugins/builtin/index.js";
import { createSwarmControlPlugin } from "../src/plugins/builtin/swarm-cmd.js";
import { type BotControlPort, PluginRegistry } from "../src/plugins/types.js";
import { SwarmPolicy } from "../src/router/policy.js";
import { MessageRouter } from "../src/router/router.js";
import { type SqliteDatabase, openDatabase } from "../src/store/db.js";
import { InboxRepo } from "../src/store/inbox-repo.js";
import { SwarmJobsRepo } from "../src/store/jobs-repo.js";
import { MediaRepo } from "../src/store/media-repo.js";
import { MemoryRepo } from "../src/store/memory-repo.js";
import { MessagesRepo } from "../src/store/messages-repo.js";
import type { PiRunResult, PiRunner } from "../src/swarm/pi-runner.js";
import { SwarmReconciler } from "../src/swarm/reconciler.js";
import { ResearchWorker } from "../src/swarm/research-worker.js";

const TEST_GROUP = "group_swarm_test_1";
const OWNER_WXID = "wxid_owner_synth_01";
const MEMBER_WXID = "wxid_member_synth_02";
const BASE_NOW_SEC = 1_760_000_000;
const PNG_BYTES = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);

interface Deferred<T> {
  promise: Promise<T>;
  resolve: (value: T) => void;
  reject: (err: unknown) => void;
}

function createDeferred<T>(): Deferred<T> {
  let resolve!: (value: T) => void;
  let reject!: (err: unknown) => void;
  const promise = new Promise<T>((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
}

function makeT1Result(overrides: Partial<T1RunResult> = {}): T1RunResult {
  return {
    ok: true,
    reply: "收到啦",
    epochKey: "group_swarm_test_1:e1:1",
    sessionId: "sess_1",
    mentions: [],
    escalation: null,
    dsmlRetried: false,
    visionRetried: false,
    visionFailed: false,
    timedOut: false,
    committedToZone2: true,
    shouldCompact: false,
    proposedMemoryIds: [],
    ...overrides
  };
}

function makeEvent(
  overrides: Partial<DriverEvent> & { content: string; seq?: number }
): DriverEvent {
  const seq = overrides.seq ?? 1;
  const groupId = overrides.groupId ?? TEST_GROUP;
  const senderName = overrides.senderName ?? "MemberA";
  const kind = overrides.kind ?? "text";
  return {
    seq,
    epoch: "epoch_1",
    groupId,
    senderName,
    senderKey: overrides.senderKey ?? `sig_a:${senderName}`,
    kind,
    mentions: overrides.mentions ?? [],
    isSelf: overrides.isSelf ?? false,
    ts: overrides.ts ?? BASE_NOW_SEC,
    dedupKey: overrides.dedupKey ?? `${groupId}|${kind}|${senderName}|${overrides.content}|${seq}`,
    ...overrides
  };
}

const openDbs: SqliteDatabase[] = [];
const tempDirs: string[] = [];

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

interface TestHarness {
  db: SqliteDatabase;
  workDir: string;
  config: BotConfig;
  adapter: MockDriverAdapter;
  alerts: AlertManager;
  alertPayloads: Array<{ title: string; body: string }>;
  gateway: OutboundGateway;
  heavySlot: HeavyTaskSlot;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  mediaRepo: MediaRepo;
  inboxRepo: InboxRepo;
  jobsRepo: SwarmJobsRepo;
  policy: SwarmPolicy;
  router: MessageRouter;
  registry: PluginRegistry;
  control: BotControlPort;
  ocrWorker: OcrWorker;
  t1Runner: T1AgentRunner;
  t1RunTurn: Mock<(input: T1RunInput) => Promise<T1RunResult>>;
  t1Search: ReturnType<typeof vi.fn>;
  piRunner: PiRunner;
  piRunJob: ReturnType<typeof vi.fn>;
  piKillJob: ReturnType<typeof vi.fn>;
  researchWorker: ResearchWorker;
  reconciler: SwarmReconciler;
  dispatcher: InboxDispatcher;
  setNowSec: (ts: number) => void;
  getNowSec: () => number;
}

function createHarness(options?: {
  configOverrides?: Record<string, unknown>;
  maxConcurrency?: number;
  slotPollIntervalMs?: number;
  leaseDurationSec?: number;
}): TestHarness {
  const workDir = mkdtempSync(join(tmpdir(), "swarm-e2e-"));
  tempDirs.push(workDir);

  let nowSec = BASE_NOW_SEC;
  const getNowSec = (): number => nowSec;
  const setNowSec = (ts: number): void => {
    nowSec = ts;
  };

  const config = parseConfig({
    bot: {
      name: "pear",
      mention_names: ["pearbot"],
      owner_wxids: [OWNER_WXID],
      allowed_groups: [TEST_GROUP],
      ...((options?.configOverrides?.["bot"] as Record<string, unknown> | undefined) ?? {})
    },
    limits: {
      min_send_gap_sec: 0,
      max_send_gap_sec: 0,
      read_delay_min_sec: 0,
      read_delay_max_sec: 0,
      per_user_cooldown_sec: 0,
      per_group_cooldown_sec: 0,
      per_group_hour: 1000,
      per_group_day: 1000,
      quiet_hours: [],
      timezone: "Asia/Shanghai",
      breaker_failures: 10,
      breaker_cooldown_sec: 60
    },
    swarm: {
      enabled: true,
      allowMembers: true,
      groupDailyCap: 6,
      userCooldownSec: 300,
      queueMax: 5,
      workDir,
      ...((options?.configOverrides?.["swarm"] as Record<string, unknown> | undefined) ?? {})
    }
  });

  const db = openDatabase(":memory:");
  openDbs.push(db);

  const messagesRepo = new MessagesRepo(db);
  const memoryRepo = new MemoryRepo(db);
  const mediaRepo = new MediaRepo(db);
  const inboxRepo = new InboxRepo(db, () => nowSec * 1000);
  const jobsRepo = new SwarmJobsRepo(db);

  const adapter = new MockDriverAdapter();
  adapter.setVerifiedWxid("OwnerUser", OWNER_WXID, "sig_owner");
  adapter.setVerifiedWxid("MemberA", MEMBER_WXID, "sig_a");

  const alertPayloads: Array<{ title: string; body: string }> = [];
  const alerts = new AlertManager({
    webhookUrl: "https://example.invalid/alert-hook",
    throttleSec: 300,
    fetchFn: async (_url, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as {
        content?: { text?: string };
      };
      const text = body.content?.text ?? "";
      const match = /^\[([^\]]+)\]\s*(.*)$/s.exec(text);
      alertPayloads.push({
        title: match?.[1] ?? "",
        body: match?.[2] ?? text
      });
      return { ok: true, status: 200 };
    }
  });

  let monoClock = 0;
  const gateway = new OutboundGateway(adapter, config, {
    alerts,
    clock: () => {
      monoClock += 0.01;
      return monoClock;
    },
    wallClock: () => nowSec,
    sleeper: async () => undefined,
    rng: () => 0
  });

  const heavySlot = new HeavyTaskSlot({
    piMemAvailableMinMb: 512,
    playwrightMemAvailableMinMb: 512,
    readMemAvailableMb: () => 2048
  });

  const policy = new SwarmPolicy({
    config,
    memoryRepo,
    jobsRepo
  });
  const router = new MessageRouter({ config, policy });

  const mockLlm = {
    chat: vi.fn(async () => ({ content: "UNKNOWN" }))
  } as unknown as MagpieLlmClient;
  const ocrWorker = new OcrWorker({
    llmClient: mockLlm,
    config,
    messagesRepo,
    memoryRepo,
    clockSec: getNowSec
  });

  const t1RunTurn = vi.fn<(input: T1RunInput) => Promise<T1RunResult>>(async () => makeT1Result());
  const t1Search = vi.fn(async () => ({
    ok: true,
    text: "搜索结果摘要",
    provider: "mock",
    cached: false
  }));
  const t1Runner = {
    runTurn: t1RunTurn,
    runSearchCommand: t1Search
  } as unknown as T1AgentRunner;

  const piRunJob = vi.fn(
    async (): Promise<PiRunResult> => ({
      status: "verifying_passed",
      replyText: "分析完成，结果正常。",
      artifacts: [],
      llmCalls: 1,
      inputTokens: 100,
      outputTokens: 50,
      costUsd: 0.001
    })
  );
  const piKillJob = vi.fn(() => true);
  const piRunner = {
    runJob: piRunJob,
    killJob: piKillJob
  } as unknown as PiRunner;

  const researchWorker = new ResearchWorker({
    config,
    jobsRepo,
    t1Runner,
    heavySlot,
    gateway,
    alertManager: alerts,
    maxConcurrency: options?.maxConcurrency ?? 2,
    slotPollIntervalMs: options?.slotPollIntervalMs ?? 20,
    clockSec: getNowSec,
    logger: { warn: () => undefined }
  });

  const reconciler = new SwarmReconciler({
    config,
    jobsRepo,
    policy,
    piRunner,
    gateway,
    alertManager: alerts,
    clockSec: getNowSec,
    intervalMs: 60_000,
    leaseDurationSec: options?.leaseDurationSec ?? 60,
    gcIntervalSec: 600,
    logger: { warn: () => undefined }
  });

  const registry = new PluginRegistry();
  for (const plugin of createBuiltinT0Plugins()) {
    registry.register(plugin);
  }
  registry.register(
    createSwarmControlPlugin({
      jobsRepo,
      policy,
      onCancelRunning: (jobId) => reconciler.cancelRunning(jobId)
    })
  );

  let paused = false;
  const control: BotControlPort = {
    get paused() {
      return paused;
    },
    setPaused(next: boolean) {
      paused = next;
    },
    getAvatarSig(groupId: string, displayName: string) {
      return ocrWorker.getAvatarSig(groupId, displayName);
    }
  };

  const aliasMatcher = new AliasMatcher({ clockSec: getNowSec });

  const dispatcher = new InboxDispatcher({
    config,
    adapter,
    gateway,
    messagesRepo,
    memoryRepo,
    mediaRepo,
    inboxRepo,
    ocrWorker,
    registry,
    router,
    policy,
    jobsRepo,
    t1Runner,
    researchWorker,
    reconciler,
    aliasMatcher,
    control,
    nowSec: getNowSec,
    logger: { warn: () => undefined }
  });

  return {
    db,
    workDir,
    config,
    adapter,
    alerts,
    alertPayloads,
    gateway,
    heavySlot,
    messagesRepo,
    memoryRepo,
    mediaRepo,
    inboxRepo,
    jobsRepo,
    policy,
    router,
    registry,
    control,
    ocrWorker,
    t1Runner,
    t1RunTurn,
    t1Search,
    piRunner,
    piRunJob,
    piKillJob,
    researchWorker,
    reconciler,
    dispatcher,
    setNowSec,
    getNowSec
  };
}

describe("ResearchWorker (Lane T2)", () => {
  it("hard-caps global concurrency at 2 even when higher concurrency is requested", async () => {
    const h = createHarness({ maxConcurrency: 5 });
    const gates: Deferred<T1RunResult>[] = [];
    let currentRunning = 0;
    let maxObserved = 0;

    h.t1RunTurn.mockImplementation(async (input) => {
      expect(input.tier).toBe("t2");
      expect(input.timeoutMs).toBe(90_000);
      expect(input.skipZone2Commit).toBe(true);
      expect(input.budgets).toEqual({
        maxRounds: 5,
        maxSearches: 6,
        maxTotalToolCalls: 12
      });
      currentRunning += 1;
      maxObserved = Math.max(maxObserved, currentRunning);
      const gate = createDeferred<T1RunResult>();
      gates.push(gate);
      try {
        return await gate.promise;
      } finally {
        currentRunning -= 1;
      }
    });

    expect(h.researchWorker.maxConcurrency).toBe(2);

    const jobs = [1, 2, 3, 4].map((idx) =>
      h.researchWorker.submit({
        groupId: TEST_GROUP,
        event: makeEvent({ seq: idx, content: `deep research ${idx}` }),
        queryText: `deep research ${idx}`,
        requesterIsOwner: false
      })
    );

    await vi.waitFor(() => {
      expect(h.researchWorker.activeCount()).toBe(2);
      expect(h.researchWorker.queuedCount()).toBe(2);
    });
    expect(maxObserved).toBe(2);

    gates[0]!.resolve(makeT1Result({ reply: "结论 1 (by deepseek / magpie)" }));
    gates[1]!.resolve(makeT1Result({ reply: "结论 2" }));
    await vi.waitFor(() => expect(gates.length).toBe(4));
    expect(maxObserved).toBe(2);

    gates[2]!.resolve(makeT1Result({ reply: "结论 3" }));
    gates[3]!.resolve(makeT1Result({ reply: "结论 4" }));
    await h.researchWorker.awaitIdle();

    expect(h.researchWorker.activeCount()).toBe(0);
    expect(h.researchWorker.queuedCount()).toBe(0);
    expect(maxObserved).toBe(2);
    for (const job of jobs) {
      expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("completed");
    }
    expect(h.adapter.sentTexts).toHaveLength(4);
    expect(h.adapter.sentTexts.some((m) => /deepseek|magpie/i.test(m.text))).toBe(false);
    expect(h.adapter.sentTexts.every((m) => m.idempotencyKey.startsWith("t2:"))).toBe(true);
  });

  it("defers new T2 jobs while HeavyTaskSlot is held by pi without cancelling running T2 jobs", async () => {
    const h = createHarness({ slotPollIntervalMs: 15 });
    const firstGate = createDeferred<T1RunResult>();
    const secondGate = createDeferred<T1RunResult>();
    const started: string[] = [];

    h.t1RunTurn.mockImplementation(async (input) => {
      started.push(input.queryText ?? "");
      return input.queryText === "job-one" ? firstGate.promise : secondGate.promise;
    });

    const job1 = h.researchWorker.submit({
      groupId: TEST_GROUP,
      event: makeEvent({ seq: 1, content: "job-one" }),
      queryText: "job-one",
      requesterIsOwner: false
    });

    await vi.waitFor(() => expect(started).toEqual(["job-one"]));
    expect(h.researchWorker.activeCount()).toBe(1);

    const piLease = await h.heavySlot.acquire("pi", { label: "pi:test1" });

    const job2 = h.researchWorker.submit({
      groupId: TEST_GROUP,
      event: makeEvent({ seq: 2, content: "job-two" }),
      queryText: "job-two",
      requesterIsOwner: false
    });

    await new Promise((resolve) => setTimeout(resolve, 60));
    expect(h.researchWorker.activeCount()).toBe(1);
    expect(h.researchWorker.queuedCount()).toBe(1);
    expect(started).toEqual(["job-one"]);
    expect(h.jobsRepo.getByIdOrShortId(job1.id)?.status).toBe("running");
    expect(h.jobsRepo.getByIdOrShortId(job2.id)?.status).toBe("queued");

    // Job 1 completes uninterrupted even while pi still holds heavySlot.
    firstGate.resolve(makeT1Result({ reply: "第一个调研结果" }));
    await vi.waitFor(() => {
      expect(h.jobsRepo.getByIdOrShortId(job1.id)?.status).toBe("completed");
    });
    expect(h.jobsRepo.getByIdOrShortId(job2.id)?.status).toBe("queued");
    expect(started).toEqual(["job-one"]);

    // Once pi releases the slot, job 2 runs cleanly and finishes.
    piLease.release();
    await vi.waitFor(() => expect(started).toEqual(["job-one", "job-two"]));
    secondGate.resolve(makeT1Result({ reply: "第二个调研结果" }));
    await h.researchWorker.awaitIdle();

    expect(h.jobsRepo.getByIdOrShortId(job2.id)?.status).toBe("completed");
    expect(h.adapter.sentTexts).toHaveLength(2);
  });

  it("transitions T2 job to needs_verification with alert on unknown send outcome (zero blind retry)", async () => {
    const h = createHarness();
    h.t1RunTurn.mockResolvedValueOnce(makeT1Result({ reply: "不确定能否送达的调研内容" }));
    h.adapter.queueSendOutcome({ ok: false, status: "unknown", reason: "ipc_timeout" });

    const job = h.researchWorker.submit({
      groupId: TEST_GROUP,
      event: makeEvent({ seq: 1, content: "deep query" }),
      queryText: "deep query",
      requesterIsOwner: false
    });

    await h.researchWorker.awaitIdle();

    const stored = h.jobsRepo.getByIdOrShortId(job.id);
    expect(stored?.status).toBe("needs_verification");
    expect(h.adapter.sentTexts).toHaveLength(0);
    expect(h.gateway.status().unknown).toBe(1);
    expect(h.alertPayloads.some((a) => a.title.includes(job.shortId) && a.title.includes("needs_verification"))).toBe(
      true
    );
  });

  it("aborts heavySlot waiting promptly on stop() without hanging", async () => {
    const h = createHarness({ slotPollIntervalMs: 250 });
    const piLease = await h.heavySlot.acquire("pi", { label: "pi:hold" });
    try {
      const job = h.researchWorker.submit({
        groupId: TEST_GROUP,
        event: makeEvent({ seq: 1, content: "blocked job" }),
        queryText: "blocked job",
        requesterIsOwner: false
      });

      const startMs = Date.now();
      await h.researchWorker.stop();
      expect(Date.now() - startMs).toBeLessThan(100);
      expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("queued");
      expect(h.t1RunTurn).not.toHaveBeenCalled();
    } finally {
      piLease.release();
    }
  });
});

describe("SwarmReconciler", () => {
  it("runs queued -> running -> verifying -> delivering -> completed with text and PNG artifact", async () => {
    const h = createHarness();
    const artifactPath = join(h.workDir, "chart.png");
    writeFileSync(artifactPath, PNG_BYTES);

    const job = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "统计图表",
      prompt: "生成一个统计图表",
      nowSec: h.getNowSec()
    });

    h.piRunJob.mockResolvedValueOnce({
      status: "verifying_passed",
      replyText: "统计完成，共 42 条记录（deepseek）。",
      artifacts: [artifactPath],
      llmCalls: 2,
      inputTokens: 300,
      outputTokens: 120,
      costUsd: 0.002
    } satisfies PiRunResult);

    await h.reconciler.reconcileOnce();
    await h.reconciler.awaitIdle();

    const stored = h.jobsRepo.getByIdOrShortId(job.id);
    expect(stored?.status).toBe("completed");
    expect(h.adapter.sentTexts).toHaveLength(1);
    expect(h.adapter.sentTexts[0]?.text).toContain(`#${job.shortId}`);
    expect(h.adapter.sentTexts[0]?.text).not.toMatch(/deepseek|magpie|claude/i);
    expect(h.adapter.sentTexts[0]?.idempotencyKey).toMatch(new RegExp(`^t3:${job.shortId}:`));
    expect(h.adapter.sentImages).toHaveLength(1);
    expect(h.adapter.sentImages[0]?.png.equals(PNG_BYTES)).toBe(true);
  });

  it("locks stale running lease as needs_verification, alerts, then owner /swarm resolve retry completes it", async () => {
    const h = createHarness({ leaseDurationSec: 30 });
    const job = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "崩溃恢复",
      prompt: "跑一下统计",
      nowSec: h.getNowSec()
    });
    h.jobsRepo.claimNextQueued("T3", h.getNowSec(), 30, 2);

    // Advance past lease expiry.
    h.setNowSec(h.getNowSec() + 60);
    await h.reconciler.reconcileOnce();

    expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("needs_verification");
    expect(h.alertPayloads.some((a) => a.title.includes(job.shortId))).toBe(true);
    expect(h.piRunJob).not.toHaveBeenCalled();

    // Non-owner cannot resolve.
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 2,
        senderName: "MemberA",
        senderKey: `sig_a:MemberA`,
        senderWxid: MEMBER_WXID,
        wxidVerified: true,
        content: `/swarm resolve ${job.shortId} retry`
      })
    );
    expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("needs_verification");

    // Owner resolves with retry via real T0 swarm-control plugin.
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 3,
        senderName: "OwnerUser",
        senderKey: OWNER_WXID,
        senderWxid: OWNER_WXID,
        wxidVerified: true,
        content: `/swarm resolve ${job.shortId} retry`
      })
    );
    expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("queued");

    await h.reconciler.reconcileOnce();
    await h.reconciler.awaitIdle();
    expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("completed");
    expect(h.piRunJob).toHaveBeenCalledTimes(1);
  });

  it("locks stale delivering lease as needs_verification with zero duplicate send", async () => {
    const h = createHarness();
    const job = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "投递中断",
      prompt: "测试投递中断",
      nowSec: h.getNowSec()
    });
    h.jobsRepo.claimNextQueued("T3", h.getNowSec(), 30, 2);
    h.jobsRepo.transition(job.id, ["running"], "verifying", { resultText: "已完成内容" }, h.getNowSec());
    h.jobsRepo.transition(job.id, ["verifying"], "delivering", { leaseUntil: h.getNowSec() + 10 }, h.getNowSec());

    h.setNowSec(h.getNowSec() + 20);
    await h.reconciler.reconcileOnce();
    await h.reconciler.awaitIdle();

    expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("needs_verification");
    expect(h.adapter.sentTexts).toHaveLength(0);
    expect(h.piRunJob).not.toHaveBeenCalled();
    expect(h.alertPayloads.some((a) => a.title.includes(job.shortId))).toBe(true);
  });

  it("expires stale queued jobs and sends sanitized #shortId timeout notices with lane-scoped idempotency keys", async () => {
    const h = createHarness();
    const t3Job = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_WXID,
      requesterName: "MemberA",
      requesterIsOwner: false,
      lane: "T3",
      topic: "超时排队",
      prompt: "排队太久",
      nowSec: h.getNowSec(),
      ttlSec: 30
    });
    const t2Job = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: MEMBER_WXID,
      requesterName: "MemberA",
      requesterIsOwner: false,
      lane: "T2",
      topic: "调研排队超时",
      prompt: "调研排队太久",
      nowSec: h.getNowSec(),
      ttlSec: 30
    });

    h.setNowSec(h.getNowSec() + 60);
    await h.reconciler.reconcileOnce();
    await h.reconciler.awaitIdle();

    expect(h.jobsRepo.getByIdOrShortId(t3Job.id)?.status).toBe("expired");
    expect(h.jobsRepo.getByIdOrShortId(t2Job.id)?.status).toBe("expired");
    expect(h.piRunJob).not.toHaveBeenCalled();
    expect(h.adapter.sentTexts).toHaveLength(2);
    const t3Sent = h.adapter.sentTexts.find((m) => m.text.includes(`#${t3Job.shortId}`));
    const t2Sent = h.adapter.sentTexts.find((m) => m.text.includes(`#${t2Job.shortId}`));
    expect(t3Sent?.idempotencyKey).toMatch(new RegExp(`^t3-expired:${t3Job.shortId}:`));
    expect(t2Sent?.idempotencyKey).toMatch(new RegExp(`^t2-expired:${t2Job.shortId}:`));
  });

  it("sanitizes failed_budget and failed notices (no stack trace, secret, or model name) and fires alerts", async () => {
    const h = createHarness();
    const budgetJob = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "预算超限",
      prompt: "耗时任务",
      nowSec: h.getNowSec()
    });
    h.piRunJob.mockResolvedValueOnce({
      status: "failed_budget",
      replyText: "partial secret sk-1234567890abcdef123456 deepseek",
      artifacts: [],
      error: "maxLlmCalls exceeded",
      llmCalls: 20,
      inputTokens: 150000,
      outputTokens: 500,
      costUsd: 0.05
    });

    await h.reconciler.reconcileOnce();
    await h.reconciler.awaitIdle();

    const failJob = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "异常任务",
      prompt: "会崩溃的任务",
      nowSec: h.getNowSec() + 1
    });
    h.piRunJob.mockResolvedValueOnce({
      status: "failed",
      replyText: "Error: boom at /secrets/key.txt\n    at Object.<anonymous> (index.js:12:3)",
      artifacts: [],
      error: "Error: boom at /secrets/key.txt\n    at Object.<anonymous>",
      llmCalls: 1,
      inputTokens: 100,
      outputTokens: 10,
      costUsd: 0.001
    });

    await h.reconciler.reconcileOnce();
    await h.reconciler.awaitIdle();

    expect(h.jobsRepo.getByIdOrShortId(budgetJob.id)?.status).toBe("failed_budget");
    expect(h.jobsRepo.getByIdOrShortId(failJob.id)?.status).toBe("failed");
    expect(h.adapter.sentTexts).toHaveLength(2);
    expect(h.adapter.sentTexts[0]?.text).toContain(`#${budgetJob.shortId}`);
    expect(h.adapter.sentTexts[1]?.text).toContain(`#${failJob.shortId}`);
    for (const sent of h.adapter.sentTexts) {
      expect(sent.text).not.toMatch(/sk-|deepseek|magpie|claude|\/secrets\/|at Object\./i);
    }
    expect(h.alertPayloads.some((a) => a.title.includes(budgetJob.shortId))).toBe(true);
    expect(h.alertPayloads.some((a) => a.title.includes(failJob.shortId))).toBe(true);
  });

  it("forwards cancelRunning only for the active T3 job id", async () => {
    const h = createHarness();
    const gate = createDeferred<PiRunResult>();
    const job = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "可取消任务",
      prompt: "运行中任务",
      nowSec: h.getNowSec()
    });
    h.piRunJob.mockImplementationOnce(async () => gate.promise);

    await h.reconciler.reconcileOnce();
    expect(h.reconciler.cancelRunning("unrelated-id")).toBe(false);
    expect(h.piKillJob).not.toHaveBeenCalled();
    expect(h.reconciler.cancelRunning(job.id)).toBe(true);
    expect(h.piKillJob).toHaveBeenCalledWith(job.id);

    gate.resolve({
      status: "cancelled",
      artifacts: [],
      llmCalls: 0,
      inputTokens: 0,
      outputTokens: 0,
      costUsd: 0
    });
    await h.reconciler.awaitIdle();
    expect(h.jobsRepo.getByIdOrShortId(job.id)?.status).toBe("cancelled");
  });

  it("guards reconcileOnce with single-flight semantics and locks stale verifying leases", async () => {
    const h = createHarness();
    const gate = createDeferred<PiRunResult>();
    const job1 = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "并发单飞",
      prompt: "单飞任务",
      nowSec: h.getNowSec()
    });
    h.piRunJob.mockImplementationOnce(async () => gate.promise);

    await Promise.all([h.reconciler.reconcileOnce(), h.reconciler.reconcileOnce()]);
    expect(h.piRunJob).toHaveBeenCalledTimes(1);

    gate.resolve({
      status: "verifying_passed",
      replyText: "完成",
      artifacts: [],
      llmCalls: 1,
      inputTokens: 50,
      outputTokens: 20,
      costUsd: 0.001
    });
    await h.reconciler.awaitIdle();
    expect(h.jobsRepo.getByIdOrShortId(job1.id)?.status).toBe("completed");

    const job2 = h.jobsRepo.createJob({
      groupId: TEST_GROUP,
      requesterKey: OWNER_WXID,
      requesterName: "OwnerUser",
      requesterIsOwner: true,
      lane: "T3",
      topic: "校验租约过期",
      prompt: "卡在校验",
      nowSec: h.getNowSec()
    });
    h.jobsRepo.claimNextQueued("T3", h.getNowSec(), 30, 2);
    h.jobsRepo.transition(
      job2.id,
      ["running"],
      "verifying",
      { leaseUntil: h.getNowSec() + 10 },
      h.getNowSec()
    );
    h.setNowSec(h.getNowSec() + 20);
    await h.reconciler.reconcileOnce();
    expect(h.jobsRepo.getByIdOrShortId(job2.id)?.status).toBe("needs_verification");
    expect(h.alertPayloads.some((a) => a.title.includes(job2.shortId))).toBe(true);
  });
});

describe("InboxDispatcher 4-lane decoupling E2E", () => {
  it("responds to T0 /状态 in <50ms while a slow T1 turn is blocked inside the SAME group", async () => {
    const h = createHarness();
    const t1Gate = createDeferred<T1RunResult>();
    const t1Started = createDeferred<void>();

    h.t1RunTurn.mockImplementationOnce(async () => {
      t1Started.resolve();
      return t1Gate.promise;
    });

    const slowT1Promise = h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 1,
        senderName: "MemberA",
        senderKey: `sig_a:MemberA`,
        content: "@pear 慢一点的问题",
        mentions: ["pear"]
      })
    );
    await t1Started.promise;

    const startMs = Date.now();
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 2,
        senderName: "OwnerUser",
        senderKey: OWNER_WXID,
        senderWxid: OWNER_WXID,
        wxidVerified: true,
        content: "/状态"
      })
    );
    const elapsedMs = Date.now() - startMs;

    expect(elapsedMs).toBeLessThan(50);
    expect(h.adapter.sentTexts).toHaveLength(1);
    expect(h.adapter.sentTexts[0]?.text).toContain("状态：运行中");

    t1Gate.resolve(makeT1Result({ reply: "慢问题回答好了" }));
    await slowT1Promise;

    expect(h.adapter.sentTexts).toHaveLength(2);
    expect(h.adapter.sentTexts[1]?.text).toBe("慢问题回答好了");
  });

  it("promotes T1 escalate_task (Stage C) to T3, sends personalized #shortId ack, and reconciler delivers result", async () => {
    const h = createHarness();
    h.t1RunTurn.mockResolvedValueOnce(
      makeT1Result({
        reply: "",
        escalation: {
          taskSummary: "分析上周群聊数据并总结",
          suggestedTier: "T3",
          reason: "needs_python_script"
        }
      })
    );
    h.piRunJob.mockResolvedValueOnce({
      status: "verifying_passed",
      replyText: "上周共 120 条消息，周末最活跃。",
      artifacts: [],
      llmCalls: 2,
      inputTokens: 400,
      outputTokens: 80,
      costUsd: 0.002
    });

    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 1,
        senderName: "MemberA",
        senderKey: `sig_a:MemberA`,
        senderWxid: MEMBER_WXID,
        wxidVerified: true,
        content: "@pear 帮我搞定这个复杂需求",
        mentions: ["pear"]
      })
    );

    await h.reconciler.awaitIdle();

    const jobs = h.jobsRepo.listJobs({ groupId: TEST_GROUP, lane: "T3" });
    expect(jobs).toHaveLength(1);
    const job = jobs[0]!;
    expect(job.status).toBe("completed");
    expect(h.adapter.sentTexts).toHaveLength(2);
    expect(h.adapter.sentTexts[0]?.text).toContain("MemberA");
    expect(h.adapter.sentTexts[0]?.text).toContain(`#${job.shortId}`);
    expect(h.adapter.sentTexts[1]?.text).toContain(`#${job.shortId}`);
    expect(h.adapter.sentTexts[1]?.text).toContain("上周共 120 条消息");
  });

  it("stores non-@ chatter with 0 LLM and 0 verifySender calls, and ignores self/disallowed groups", async () => {
    const h = createHarness();

    await h.dispatcher.dispatchEvent(
      makeEvent({ seq: 1, content: "今晚吃啥" })
    );
    await h.dispatcher.dispatchEvent(
      makeEvent({ seq: 2, content: "自己发的消息", isSelf: true })
    );
    await h.dispatcher.dispatchEvent(
      makeEvent({ seq: 3, groupId: "group_unlisted", content: "@pear 你好", mentions: ["pear"] })
    );

    expect(h.messagesRepo.getRecentMessages(TEST_GROUP, 10)).toHaveLength(1);
    expect(h.messagesRepo.getRecentMessages("group_unlisted", 10)).toHaveLength(0);
    expect(h.t1RunTurn).not.toHaveBeenCalled();
    expect(h.adapter.verifyCalls).toHaveLength(0);
    expect(h.adapter.sentTexts).toHaveLength(0);
  });

  it("updates voice transcripts in-place without re-triggering routing or LLM", async () => {
    const h = createHarness();
    const sharedKey = `${TEST_GROUP}|voice|sig_a|100`;

    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 1,
        kind: "voice",
        voiceStatus: "pending",
        dedupKey: sharedKey,
        content: "[语音]"
      })
    );
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 2,
        kind: "voice",
        voiceStatus: "transcribed",
        dedupKey: sharedKey,
        content: "@pear 今天天气怎么样",
        mentions: ["pear"]
      })
    );

    const rows = h.messagesRepo.getRecentMessages(TEST_GROUP, 10);
    expect(rows).toHaveLength(1);
    expect(rows[0]?.content).toBe("@pear 今天天气怎么样");
    expect(rows[0]?.voiceStatus).toBe("transcribed");
    expect(h.t1RunTurn).not.toHaveBeenCalled();
    expect(h.adapter.sentTexts).toHaveLength(0);
  });

  it("enforces paused gate: blocks normal traffic and non-owners, allows owner /状态 and /恢复", async () => {
    const h = createHarness();

    // Owner pauses bot.
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 1,
        senderName: "OwnerUser",
        senderKey: OWNER_WXID,
        senderWxid: OWNER_WXID,
        wxidVerified: true,
        content: "/暂停"
      })
    );
    expect(h.control.paused).toBe(true);

    // Casual chatter persisted, T1 blocked, non-owner /恢复 & /状态 blocked.
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 2,
        senderName: "MemberA",
        senderKey: "sig_a:MemberA",
        senderWxid: MEMBER_WXID,
        wxidVerified: true,
        content: "@pear 还能说话吗",
        mentions: ["pear"]
      })
    );
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 3,
        senderName: "MemberA",
        senderKey: "sig_a:MemberA",
        senderWxid: MEMBER_WXID,
        wxidVerified: true,
        content: "/恢复"
      })
    );
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 4,
        senderName: "MemberA",
        senderKey: "sig_a:MemberA",
        senderWxid: MEMBER_WXID,
        wxidVerified: true,
        content: "/状态"
      })
    );
    expect(h.t1RunTurn).not.toHaveBeenCalled();
    expect(h.control.paused).toBe(true);
    expect(h.adapter.sentTexts).toHaveLength(1); // Only the initial /暂停 reply.

    // Owner /状态 and /恢复 both work while paused.
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 5,
        senderName: "OwnerUser",
        senderKey: OWNER_WXID,
        senderWxid: OWNER_WXID,
        wxidVerified: true,
        content: "/状态"
      })
    );
    expect(h.adapter.sentTexts[1]?.text).toContain("已暂停");

    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 6,
        senderName: "OwnerUser",
        senderKey: OWNER_WXID,
        senderWxid: OWNER_WXID,
        wxidVerified: true,
        content: "/恢复"
      })
    );
    expect(h.control.paused).toBe(false);

    // Normal traffic resumes.
    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 7,
        senderName: "MemberA",
        senderKey: "sig_a:MemberA",
        content: "@pear 恢复了吗",
        mentions: ["pear"]
      })
    );
    expect(h.t1RunTurn).toHaveBeenCalledTimes(1);
    expect(h.adapter.sentTexts.at(-1)?.text).toBe("收到啦");
  });

  it("drainPendingOnce processes InboxRepo rows without blocking T0 behind T1 and marks rows done", async () => {
    const h = createHarness();
    const t1Gate = createDeferred<T1RunResult>();
    h.t1RunTurn.mockImplementationOnce(async () => t1Gate.promise);

    h.inboxRepo.enqueueEvents([
      makeEvent({
        seq: 1,
        senderName: "MemberA",
        senderKey: "sig_a:MemberA",
        content: "@pear 卡住的提问",
        mentions: ["pear"]
      }),
      makeEvent({
        seq: 2,
        senderName: "OwnerUser",
        senderKey: OWNER_WXID,
        senderWxid: OWNER_WXID,
        wxidVerified: true,
        content: "/状态"
      })
    ]);

    const startMs = Date.now();
    const drained = await h.dispatcher.drainPendingOnce(10);
    const elapsedMs = Date.now() - startMs;

    expect(drained).toBe(2);
    expect(elapsedMs).toBeLessThan(100);
    expect(h.inboxRepo.countByStatus()).toEqual({
      pending: 0,
      running: 0,
      done: 2,
      failed: 0
    });
    expect(h.adapter.sentTexts).toHaveLength(1);
    expect(h.adapter.sentTexts[0]?.text).toContain("状态：运行中");

    t1Gate.resolve(makeT1Result({ reply: "后台 T1 完成" }));
    await h.dispatcher.awaitIdle();
    expect(h.adapter.sentTexts).toHaveLength(2);
    expect(h.adapter.sentTexts[1]?.text).toBe("后台 T1 完成");
  });

  it("resolves sender nickname via ocrWorker before persisting and routing", async () => {
    const h = createHarness();
    const order: string[] = [];
    const resolveSpy = vi.spyOn(h.ocrWorker, "resolveEvent").mockImplementation(async (ev) => {
      order.push("ocr");
      ev.senderName = "ResolvedMember";
      ev.senderKey = "sig_u:ResolvedMember";
    });
    const insertSpy = vi.spyOn(h.messagesRepo, "insertMessage").mockImplementation((input) => {
      order.push(`insert:${input.senderName}`);
      return { id: 1, isUpdate: false };
    });
    const routeSpy = vi.spyOn(h.router, "routeEvent");

    await h.dispatcher.dispatchEvent(
      makeEvent({
        seq: 1,
        senderName: "未知",
        senderKey: "sig_u:未知",
        avatarSig: "sig_u",
        content: "路过看看"
      })
    );

    expect(resolveSpy).toHaveBeenCalledTimes(1);
    expect(insertSpy).toHaveBeenCalledTimes(1);
    expect(routeSpy).toHaveBeenCalledTimes(1);
    expect(order).toEqual(["ocr", "insert:ResolvedMember"]);
    expect(routeSpy.mock.calls[0]?.[0].senderName).toBe("ResolvedMember");
  });

  it("recovers orphaned running inbox rows on start() and processes them to done", async () => {
    const h = createHarness();
    h.inboxRepo.enqueueEvents([
      makeEvent({
        seq: 1,
        senderName: "OwnerUser",
        senderKey: OWNER_WXID,
        senderWxid: OWNER_WXID,
        wxidVerified: true,
        content: "/状态"
      })
    ]);

    // Simulate a crash mid-flight: row claimed into 'running' before process exit.
    const claimed = h.inboxRepo.claimNextBatch(10);
    expect(claimed).toHaveLength(1);
    expect(h.inboxRepo.countByStatus()).toEqual({
      pending: 0,
      running: 1,
      done: 0,
      failed: 0
    });

    const freshDispatcher = new InboxDispatcher({
      config: h.config,
      adapter: h.adapter,
      gateway: h.gateway,
      messagesRepo: h.messagesRepo,
      memoryRepo: h.memoryRepo,
      mediaRepo: h.mediaRepo,
      inboxRepo: h.inboxRepo,
      ocrWorker: h.ocrWorker,
      registry: h.registry,
      router: h.router,
      policy: h.policy,
      jobsRepo: h.jobsRepo,
      t1Runner: h.t1Runner,
      researchWorker: h.researchWorker,
      reconciler: h.reconciler,
      aliasMatcher: new AliasMatcher({ clockSec: h.getNowSec }),
      control: h.control,
      nowSec: h.getNowSec,
      pollIntervalMs: 60_000,
      logger: { warn: () => undefined }
    });

    try {
      freshDispatcher.start();
      await vi.waitFor(() => {
        expect(h.inboxRepo.countByStatus()).toEqual({
          pending: 0,
          running: 0,
          done: 1,
          failed: 0
        });
      });
      expect(h.adapter.sentTexts).toHaveLength(1);
      expect(h.adapter.sentTexts[0]?.text).toContain("状态：运行中");
    } finally {
      await freshDispatcher.stop();
    }
  });
});
