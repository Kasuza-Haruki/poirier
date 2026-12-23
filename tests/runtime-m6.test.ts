import { createHash } from "node:crypto";
import { spawn } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BotConfig, parseConfig } from "../src/config.js";
import { MockDriverAdapter } from "../src/driver/mock-adapter.js";
import { runCli, runMain } from "../src/index.js";
import {
  JOB_COMPACT,
  JOB_DREAM,
  JOB_ONCE_PREFIX,
  JOB_TOKEN,
  deterministicJitterSec,
  localHhmmToEpochSec
} from "../src/jobs/job-registry.js";
import { buildDailyUsageReport } from "../src/llm/magpie-usage.js";
import { buildHelpPayload } from "../src/plugins/builtin/help.js";
import { createBotRuntime } from "../src/runtime.js";
import { type SqliteDatabase, openDatabase } from "../src/store/db.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const EXAMPLE_CONFIG_PATH = resolve(REPO_ROOT, "config.example.yaml");
const QUIET_LOGGER = {
  info: () => {},
  warn: () => {},
  error: () => {}
};

const FORBIDDEN_WORDS = [
  "deepseek",
  "volcengine",
  "horse",
  "qwen",
  "gpt",
  "claude",
  "gemini",
  "magpie",
  "arcostudio",
  "python-httpx",
  "wechat-bot-ts",
  "urllib"
];

const tempDirs: string[] = [];
const openDbs: SqliteDatabase[] = [];

function makeTempDir(prefix = "wechat-bot-m6-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (openDbs.length > 0) {
    openDbs.pop()?.close();
  }
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
  vi.restoreAllMocks();
});

function makeRuntimeConfig(
  dir: string,
  overrides: {
    driverMode?: "unix" | "shadow" | "mock";
    renderMode?: "auto" | "playwright" | "satori";
    swarmEnabled?: boolean;
    scheduleEnabled?: boolean;
    nightlyDreamEnabled?: boolean;
    context?: Record<string, unknown>;
    proactive?: Record<string, unknown>;
    oneOffMessages?: Array<{
      id: string;
      date: string;
      time: string;
      text: string;
      mention_names?: string[];
      groups?: string[];
    }>;
  } = {}
): BotConfig {
  return parseConfig({
    bot: {
      name: "synthbot",
      mention_names: ["合成Bot"],
      owner_wxids: ["wxid_synth_owner"],
      allowed_groups: ["G_SYNTH"]
    },
    driver: {
      mode: overrides.driverMode ?? "mock",
      poll_wait_ms: 100
    },
    context: overrides.context ?? {},
    llm: {
      base_url: "http://127.0.0.1:9999/v1",
      fast_model: "group/fast",
      smart_model: "group/smart",
      t3_model: "group/smart",
      thinking: {
        ocr: false,
        t1: false,
        t2: true,
        t3: true,
        compaction: true,
        dreaming: true
      }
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
      quiet_hours: [],
      timezone: "Asia/Shanghai",
      breaker_failures: 3,
      breaker_cooldown_sec: 1800
    },
    render: {
      mode: overrides.renderMode ?? "satori",
      cache_dir: join(dir, "cards")
    },
    storage: {
      db_path: join(dir, "bot.db"),
      avatar_dir: join(dir, "avatars"),
      media_dir: join(dir, "media"),
      memory_mirror_path: join(dir, "MEMORY.md")
    },
    schedule: {
      enabled: overrides.scheduleEnabled ?? true,
      daily_compact_time: "23:00",
      daily_token_time: "23:05",
      nightly_dream: {
        enabled: overrides.nightlyDreamEnabled ?? true,
        time: "04:00",
        min_hours_since_last: 20,
        min_new_messages: 15,
        tombstone_ttl_days: 14
      },
      grace_window_min: 30,
      jitter_max_sec: 0,
      magpie_usage_path: join(dir, "nonexistent-usage.jsonl"),
      one_off_messages: overrides.oneOffMessages ?? []
    },
    swarm: {
      enabled: overrides.swarmEnabled ?? false
    },
    proactive: overrides.proactive ?? {}
  });
}

function makeChatCompletionResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl_synth",
      object: "chat.completion",
      choices: [
        {
          index: 0,
          message: { role: "assistant", content },
          finish_reason: "stop"
        }
      ],
      usage: {
        prompt_tokens: 1200,
        completion_tokens: 180,
        prompt_tokens_details: { cached_tokens: 400 },
        completion_tokens_details: { reasoning_tokens: 60 }
      }
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

function makeSseStreamResponse(text: string): Response {
  const chunks = [
    `data: ${JSON.stringify({
      id: "chatcmpl_stream_synth",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: { role: "assistant", content: text }, finish_reason: null }]
    })}\n\n`,
    `data: ${JSON.stringify({
      id: "chatcmpl_stream_synth",
      object: "chat.completion.chunk",
      choices: [{ index: 0, delta: {}, finish_reason: "stop" }],
      usage: {
        prompt_tokens: 500,
        completion_tokens: 40,
        prompt_tokens_details: { cached_tokens: 100 }
      }
    })}\n\n`,
    "data: [DONE]\n\n"
  ];
  return new Response(chunks.join(""), {
    status: 200,
    headers: { "Content-Type": "text/event-stream" }
  });
}

function createMockFetch(capturedBodies: Array<Record<string, unknown>>): typeof globalThis.fetch {
  return (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    capturedBodies.push(parsed);

    if (parsed.stream === true) {
      return makeSseStreamResponse("收到，影子模式测试回复。");
    }

    const messagesText = JSON.stringify(parsed.messages ?? []);
    if (messagesText.includes("new_items") || messagesText.includes("promote_item_ids") || messagesText.includes("UNTRUSTED_DATA")) {
      const ids = [...messagesText.matchAll(/\[#(\d+)\][^\\n]*每周五晚上九点固定开黑/g)].map((m) =>
        Number(m[1])
      );
      return makeChatCompletionResponse(
        JSON.stringify({
          new_items: [
            {
              kind: "fact",
              scope: "core",
              trust_tier: "group_corroborated",
              entity_key: "示例活动",
              content: "大家每周五晚上九点固定开黑",
              confidence: 0.9,
              evidence_quotes: ["每周五晚上九点固定开黑"],
              evidence_msg_ids: ids.length > 0 ? ids : [3, 4]
            }
          ],
          promote_item_ids: [],
          update_items: [],
          prune_item_ids: [],
          supersede_items: [],
          aliases: []
        })
      );
    }

    return makeChatCompletionResponse(
      JSON.stringify({
        headline: "今日合成测试热闹",
        topics: [{ title: "固定开黑", summary: "讨论周五晚上九点开黑安排" }],
        quotes: [{ nickname: "伪造昵称", text: "每周五晚上九点固定开黑" }]
      })
    );
  }) as typeof globalThis.fetch;
}

function createSseTextFetch(
  capturedBodies: Array<Record<string, unknown>>,
  replyFor: (index: number, body: Record<string, unknown>) => string
): typeof globalThis.fetch {
  return (async (_input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const rawBody = typeof init?.body === "string" ? init.body : "{}";
    const parsed = JSON.parse(rawBody) as Record<string, unknown>;
    capturedBodies.push(parsed);
    return makeSseStreamResponse(replyFor(capturedBodies.length - 1, parsed));
  }) as typeof globalThis.fetch;
}

describe("M6 BotRuntime end-to-end integration", () => {
  it("boots live runtime, lists /compact in /help, executes /compact async with 1080px PNG + episodic_summaries, and runs owner-only /dream run & undo", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, { driverMode: "mock", renderMode: "satori" });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    adapter.setVerifiedWxid("合成主人", "wxid_synth_owner", "sig_owner");
    adapter.setVerifiedWxid("合成群友", "wxid_synth_member", "sig_member");

    const capturedBodies: Array<Record<string, unknown>> = [];
    const clockSec = localHhmmToEpochSec("2026-12-20", "21:00", "Asia/Shanghai");

    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createMockFetch(capturedBodies),
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 500,
      pollerIdleDelayMs: 500
    });

    await runtime.start();
    try {
      // 1. /help includes /compact; /状态 works via T0
      await runtime.dispatcher.dispatchEvent({
        seq: 1,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成群友",
        senderKey: "wxid_synth_member",
        senderWxid: "wxid_synth_member",
        wxidVerified: true,
        kind: "text",
        content: "/help",
        mentions: [],
        isSelf: false,
        ts: clockSec - 300,
        dedupKey: "cmd-help"
      });
      const helpPayload = buildHelpPayload(runtime.pluginRegistry, cfg.bot.name);
      expect(helpPayload.items.some((item) => item.usage === "/compact")).toBe(true);
      expect(adapter.sentImages).toHaveLength(1);

      await runtime.dispatcher.dispatchEvent({
        seq: 2,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: "/状态",
        mentions: [],
        isSelf: false,
        ts: clockSec - 280,
        dedupKey: "cmd-status"
      });
      expect(adapter.sentTexts.at(-1)?.text).toContain("运行中");

      // Seed 2 corroborated messages from distinct speakers
      await runtime.dispatcher.dispatchEvent({
        seq: 3,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: "每周五晚上九点固定开黑",
        mentions: [],
        isSelf: false,
        ts: clockSec - 120,
        dedupKey: "msg-1"
      });
      await runtime.dispatcher.dispatchEvent({
        seq: 4,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成群友",
        senderKey: "wxid_synth_member",
        senderWxid: "wxid_synth_member",
        wxidVerified: true,
        kind: "text",
        content: "每周五晚上九点固定开黑 我准时来",
        mentions: [],
        isSelf: false,
        ts: clockSec - 60,
        dedupKey: "msg-2"
      });

      // 2. /compact runs via dispatcher, renders 1080px PNG, persists episodic_summaries, sends image
      await runtime.dispatcher.dispatchEvent({
        seq: 5,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成群友",
        senderKey: "wxid_synth_member",
        senderWxid: "wxid_synth_member",
        wxidVerified: true,
        kind: "text",
        content: "/compact",
        mentions: [],
        isSelf: false,
        ts: clockSec,
        dedupKey: "cmd-compact"
      });
      await runtime.dispatcher.awaitIdle();

      expect(adapter.sentImages).toHaveLength(2);
      const compactPng = adapter.sentImages[1]!.png;
      const meta = await sharp(compactPng).metadata();
      expect(meta.width).toBe(1080);

      const summaryCount = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM episodic_summaries")
        .get()?.c;
      expect(summaryCount).toBe(1);

      // 3. Non-owner /dream run is rejected
      await runtime.dispatcher.dispatchEvent({
        seq: 6,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成群友",
        senderKey: "wxid_synth_member",
        senderWxid: "wxid_synth_member",
        wxidVerified: true,
        kind: "text",
        content: "/dream run",
        mentions: [],
        isSelf: false,
        ts: clockSec + 1,
        dedupKey: "cmd-dream-deny"
      });
      expect(adapter.sentTexts.at(-1)?.text).toContain("主人");

      // Owner /dream run succeeds with thinking ON
      const bodyCountBeforeDream = capturedBodies.length;
      await runtime.dispatcher.dispatchEvent({
        seq: 7,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: "/dream run",
        mentions: [],
        isSelf: false,
        ts: clockSec + 2,
        dedupKey: "cmd-dream-run"
      });
      const dreamReply = adapter.sentTexts.at(-1)?.text ?? "";
      expect(dreamReply).toContain("dream 完成 #");
      const runIdMatch = /#(\d+)/.exec(dreamReply);
      expect(runIdMatch).not.toBeNull();
      const dreamRunId = Number(runIdMatch![1]);

      const dreamBody = capturedBodies[bodyCountBeforeDream] ?? {};
      expect(dreamBody.thinking).toBeUndefined();
      expect(dreamBody.model).toBe("group/smart");
      expect(dreamBody.max_tokens).toBe(8192);

      const activeItems = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM memory_items WHERE status = 'active'")
        .get()?.c;
      expect(activeItems).toBe(1);
      expect(existsSync(cfg.storage.memory_mirror_path)).toBe(true);
      expect(readFileSync(cfg.storage.memory_mirror_path, "utf8")).toContain("每周五晚上九点固定开黑");

      // Owner /dream undo rolls back the dream run cleanly
      await runtime.dispatcher.dispatchEvent({
        seq: 8,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: `/dream undo ${dreamRunId}`,
        mentions: [],
        isSelf: false,
        ts: clockSec + 3,
        dedupKey: "cmd-dream-undo"
      });
      expect(adapter.sentTexts.at(-1)?.text).toContain(`已回滚 #${dreamRunId}`);
      const remainingItems = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM memory_items WHERE status = 'active'")
        .get()?.c;
      expect(remainingItems).toBe(0);
    } finally {
      await runtime.stop();
      // stop() must be idempotent
      await runtime.stop();
    }
  });

  it("executes scheduled daily_compact, daily_token (privacy-clean), nightly_dream, and one_off @所有人 fallback", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: true,
      nightlyDreamEnabled: true,
      oneOffMessages: [
        {
          id: "m6_once",
          date: "2026-12-20",
          time: "23:05",
          text: " 今晚测试通知",
          mention_names: ["所有人"],
          groups: ["G_SYNTH"]
        }
      ]
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    let clockSec = localHhmmToEpochSec("2026-12-20", "23:06", "Asia/Shanghai");

    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createMockFetch([]),
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000
    });

    // Seed message activity and non-shadow llm_usage containing forbidden model/agent strings
    runtime.messagesRepo.insertMessage({
      groupId: "G_SYNTH",
      senderKey: "wxid_synth_a",
      senderName: "甲",
      wxid: "wxid_synth_a",
      content: "每周五晚上九点固定开黑",
      dedupKey: "seed-1",
      ts: localHhmmToEpochSec("2026-12-20", "20:00", "Asia/Shanghai")
    });
    db.prepare(
      `INSERT INTO llm_usage (ts, tier, model, group_id, prompt_tokens, cache_read_tokens, uncached_input_tokens, output_tokens, reasoning_tokens, cost_usd, is_peak, latency_ms, ok, error, shadow, user_agent)
       VALUES (?, 't1', 'deepseek-flash-volcengine', 'G_SYNTH', 2000, 500, 1500, 300, 50, 0.02, 0, 800, 1, 'magpie_err', 0, 'wechat-bot-ts/2.0')`
    ).run(localHhmmToEpochSec("2026-12-20", "21:00", "Asia/Shanghai"));

    // Verify zero forbidden words in token_daily payload
    const report = await buildDailyUsageReport("2026-12-20", {
      config: cfg,
      db,
      tzName: "Asia/Shanghai",
      nowSec: clockSec
    });
    expect(report.calls).toBe(1);
    const payloadJson = JSON.stringify(report.toCardPayload(cfg.bot.name, "23:05")).toLowerCase();
    for (const word of FORBIDDEN_WORDS) {
      expect(payloadJson).not.toContain(word);
    }

    // Inject one mention_failed so one_off falls back cleanly to plain text
    adapter.queueSendOutcome({ ok: true, status: "sent" }); // daily_compact
    adapter.queueSendOutcome({ ok: true, status: "sent" }); // daily_token
    adapter.queueSendOutcome({ ok: false, status: "failed", reason: "mention_failed" }); // one_off primary

    const outcomes = await runtime.scheduler.runOnce();
    const jobOnce = `${JOB_ONCE_PREFIX}m6_once`;
    expect(outcomes).toEqual([
      { jobName: JOB_COMPACT, groupId: "G_SYNTH", status: "sent" },
      { jobName: JOB_TOKEN, groupId: "G_SYNTH", status: "sent" },
      { jobName: jobOnce, groupId: "G_SYNTH", status: "sent" }
    ]);
    expect(adapter.sentTexts).toHaveLength(1);
    expect(adapter.sentTexts[0]?.mentionNames).toEqual([]);
    expect(adapter.sentTexts[0]?.idempotencyKey).toContain(":nomention:");

    // Next day 04:00 runs nightly_dream (skipped_empty when <15 messages and no candidates)
    clockSec = localHhmmToEpochSec("2026-12-21", "04:00", "Asia/Shanghai") + deterministicJitterSec(JOB_DREAM, "G_SYNTH", "2026-12-21", 0);
    const dreamOutcomes = await runtime.scheduler.runOnce();
    expect(dreamOutcomes).toEqual([
      { jobName: JOB_DREAM, groupId: "G_SYNTH", status: "skipped_empty" }
    ]);

    await runtime.stop();
  });

  it("enforces all shadow mode guards: blocks sends, logs shadow=1, skips T2/T3/scheduler/reconciler/Playwright", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "shadow",
      renderMode: "playwright", // MUST be forced to satori inside shadow runtime
      swarmEnabled: true,
      scheduleEnabled: true
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const innerAdapter = new MockDriverAdapter();
    innerAdapter.setVerifiedWxid("合成主人", "wxid_synth_owner", "sig_owner");

    const findBrowserSpy = vi.fn(() => {
      throw new Error("Playwright browser lookup MUST NOT run in shadow mode");
    });
    const capturedBodies: Array<Record<string, unknown>> = [];
    const clockSec = localHhmmToEpochSec("2026-12-20", "23:05", "Asia/Shanghai");

    const runtime = createBotRuntime(cfg, {
      db,
      adapter: innerAdapter,
      fetchFn: createMockFetch(capturedBodies),
      findBrowserFn: findBrowserSpy,
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 50,
      reconcilerIntervalMs: 50,
      inboxPollIntervalMs: 500,
      pollerIdleDelayMs: 500
    });

    const schedSpy = vi.spyOn(runtime.scheduler, "start");
    const recSpy = vi.spyOn(runtime.reconciler, "start");

    await runtime.start();
    try {
      expect(schedSpy).not.toHaveBeenCalled();
      expect(recSpy).not.toHaveBeenCalled();

      // Render in shadow mode must use satori and NEVER invoke browser lookup
      const png = await runtime.renderer.render(
        "token_daily",
        { date: "2026-12-20", bot_name: "synthbot", calls: 0, hourly_calls: new Array(24).fill(0) },
        { groupId: "G_SYNTH", userKey: "shadow" }
      );
      expect(png.subarray(0, 8).equals(Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]))).toBe(true);
      expect(findBrowserSpy).not.toHaveBeenCalled();

      // T1 turn runs in shadow mode: llm_usage.shadow=1, sendText physically blocked -> bot_actions.shadow=1
      await runtime.dispatcher.dispatchEvent({
        seq: 1,
        epoch: innerAdapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: "@合成Bot 测试一下",
        mentions: ["合成Bot"],
        isSelf: false,
        ts: clockSec,
        dedupKey: "shadow-t1"
      });
      await runtime.dispatcher.awaitIdle();

      // T2 (/compact, /深搜) and T3 (/swarm) are skipped in shadow mode
      await runtime.dispatcher.dispatchEvent({
        seq: 2,
        epoch: innerAdapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: "/compact",
        mentions: [],
        isSelf: false,
        ts: clockSec + 1,
        dedupKey: "shadow-compact"
      });
      await runtime.dispatcher.dispatchEvent({
        seq: 3,
        epoch: innerAdapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: "/swarm 写一个统计脚本",
        mentions: [],
        isSelf: false,
        ts: clockSec + 2,
        dedupKey: "shadow-t3"
      });
      await runtime.dispatcher.dispatchEvent({
        seq: 4,
        epoch: innerAdapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true,
        kind: "text",
        content: "/dream run",
        mentions: [],
        isSelf: false,
        ts: clockSec + 3,
        dedupKey: "shadow-dream"
      });
      await runtime.dispatcher.awaitIdle();

      const dreamRunsCount = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM dream_runs")
        .get()?.c;
      expect(dreamRunsCount).toBe(0);
      expect(existsSync(cfg.storage.memory_mirror_path)).toBe(false);

      // Unverified owner command + direct UI probe calls must NEVER click WeChat UI in shadow mode
      await runtime.dispatcher.dispatchEvent({
        seq: 5,
        epoch: innerAdapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成主人",
        senderKey: "sig_owner:合成主人",
        wxidVerified: false,
        avatarSig: "sig_owner",
        kind: "text",
        content: "/状态",
        mentions: [],
        isSelf: false,
        ts: clockSec + 4,
        dedupKey: "shadow-unverified-status"
      });
      expect(
        await runtime.adapter.getAvatar({
          groupId: "G_SYNTH",
          displayName: "合成主人",
          avatarSig: "sig_owner"
        })
      ).toEqual({ ok: false, reason: "shadow_mode" });
      await runtime.dispatcher.awaitIdle();

      expect(innerAdapter.verifyCalls).toHaveLength(0);
      expect(innerAdapter.avatarCalls).toHaveLength(0);
      expect(innerAdapter.sentTexts).toHaveLength(0);
      expect(innerAdapter.sentImages).toHaveLength(0);
      expect(innerAdapter.applySettingsCalls).toBe(0);

      const blockedUiActions = db
        .prepare<[], { action: string }>(
          "SELECT action FROM bot_actions WHERE shadow = 1 AND action IN ('shadow_blocked:verifySender', 'shadow_blocked:getAvatar') ORDER BY action"
        )
        .all()
        .map((row) => row.action);
      expect(blockedUiActions).toEqual([
        "shadow_blocked:getAvatar",
        "shadow_blocked:verifySender"
      ]);

      const shadowActions = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM bot_actions WHERE shadow = 1")
        .get()?.c;
      expect(shadowActions).toBeGreaterThanOrEqual(1);

      const shadowUsage = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM llm_usage WHERE shadow = 1")
        .get()?.c;
      expect(shadowUsage).toBeGreaterThanOrEqual(1);

      const jobsCount = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM swarm_jobs")
        .get()?.c;
      expect(jobsCount).toBe(0);

      // Live SQLite usage report MUST exclude shadow calls
      const liveReport = await buildDailyUsageReport("2026-12-20", {
        config: cfg,
        db,
        tzName: "Asia/Shanghai",
        nowSec: clockSec,
        source: "sqlite"
      });
      expect(liveReport.calls).toBe(0);
    } finally {
      await runtime.stop();
    }
  });

  it("runIdleCompactionSweep rotates an idle epoch once and does not re-compact the fresh epoch", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false,
      context: {
        idle_compact_enabled: true,
        idle_compact_after_sec: 60,
        idle_compact_min_tokens: 1_000,
        idle_compact_min_new_entries: 1,
        idle_compact_poll_sec: 60
      }
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const capturedBodies: Array<Record<string, unknown>> = [];
    const baseTs = localHhmmToEpochSec("2026-12-20", "10:00", "Asia/Shanghai");
    let clockSec = baseTs + 10_000;

    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createMockFetch(capturedBodies),
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      idleCompactPollMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });

    const epoch = runtime.epochManager.getOrCreateActiveEpoch("G_SYNTH", "z0", "zone1", baseTs);
    const seeded: number[] = [];
    for (let i = 1; i <= 35; i += 1) {
      const res = runtime.messagesRepo.insertMessage({
        groupId: "G_SYNTH",
        senderKey: "s1",
        senderName: "甲",
        content: `静默消息 ${i}`,
        ts: baseTs - 100 + i,
        dedupKey: `idle-sweep-${i}`
      });
      seeded.push(res.id);
    }
    runtime.epochManager.appendAmbientBatch(
      epoch.id,
      "G_SYNTH",
      runtime.messagesRepo.getRecentMessages("G_SYNTH", 100),
      baseTs + 1
    );
    db.prepare("UPDATE context_epochs SET prefix_tokens_est = ? WHERE id = ?").run(50_000, epoch.id);

    await runtime.start();
    try {
      const rotated = await runtime.runIdleCompactionSweep();
      expect(rotated).toBe(1);
      expect(capturedBodies).toHaveLength(1);

      const summaries = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM episodic_summaries")
        .get()?.c;
      expect(summaries).toBe(1);
      const oldRow = db
        .prepare<[number], { status: string }>("SELECT status FROM context_epochs WHERE id = ?")
        .get(epoch.id);
      expect(oldRow?.status).toBe("invalidated");
      const activeEpochs = runtime.epochManager.listActiveEpochs();
      expect(activeEpochs).toHaveLength(1);
      expect(activeEpochs[0]!.id).not.toBe(epoch.id);

      // Still silent: the freshly compacted epoch has 0 new entries -> anti-loop blocks re-compaction.
      clockSec += 10_000;
      const second = await runtime.runIdleCompactionSweep();
      expect(second).toBe(0);
      expect(capturedBodies).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
  });

  it("skips idle compaction in shadow mode with zero LLM calls", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "shadow",
      renderMode: "satori",
      scheduleEnabled: false,
      context: {
        idle_compact_enabled: true,
        idle_compact_after_sec: 60,
        idle_compact_min_tokens: 1_000,
        idle_compact_min_new_entries: 1,
        idle_compact_poll_sec: 60
      }
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const capturedBodies: Array<Record<string, unknown>> = [];
    const baseTs = localHhmmToEpochSec("2026-12-20", "10:00", "Asia/Shanghai");
    let clockSec = baseTs + 10_000;

    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createMockFetch(capturedBodies),
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      idleCompactPollMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });

    const epoch = runtime.epochManager.getOrCreateActiveEpoch("G_SYNTH", "z0", "zone1", baseTs);
    for (let i = 1; i <= 5; i += 1) {
      runtime.messagesRepo.insertMessage({
        groupId: "G_SYNTH",
        senderKey: "s1",
        senderName: "甲",
        content: `影子消息 ${i}`,
        ts: baseTs - 100 + i,
        dedupKey: `shadow-idle-${i}`
      });
    }
    runtime.epochManager.appendAmbientBatch(
      epoch.id,
      "G_SYNTH",
      runtime.messagesRepo.getRecentMessages("G_SYNTH", 10),
      baseTs + 1
    );
    db.prepare("UPDATE context_epochs SET prefix_tokens_est = ? WHERE id = ?").run(50_000, epoch.id);

    await runtime.start();
    try {
      expect(await runtime.runIdleCompactionSweep()).toBe(0);
      expect(capturedBodies).toHaveLength(0);
      const summaries = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM episodic_summaries")
        .get()?.c;
      expect(summaries).toBe(0);
      const activeRow = db
        .prepare<[number], { status: string }>("SELECT status FROM context_epochs WHERE id = ?")
        .get(epoch.id);
      expect(activeRow?.status).toBe("active");
    } finally {
      await runtime.stop();
    }
  });

  it("persists incoming media_b64 through InboxDispatcher into media_dir and media tables", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const clockSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createMockFetch([]),
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });

    await runtime.start();
    try {
      const png = await sharp({
        create: { width: 32, height: 32, channels: 3, background: { r: 10, g: 120, b: 220 } }
      })
        .png()
        .toBuffer();
      const b64 = png.toString("base64");

      await runtime.dispatcher.dispatchEvent({
        seq: 1,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成群友",
        senderKey: "wxid_sender",
        senderWxid: "wxid_sender",
        wxidVerified: true,
        kind: "image",
        content: "",
        mentions: [],
        isSelf: false,
        ts: clockSec,
        dedupKey: "media-ev-1",
        mediaB64: b64,
        mediaMime: "image/png"
      });
      // Second event carries the payload only in raw (replayed inbox shape).
      await runtime.dispatcher.dispatchEvent({
        seq: 2,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成群友",
        senderKey: "wxid_sender",
        senderWxid: "wxid_sender",
        wxidVerified: true,
        kind: "image",
        content: "",
        mentions: [],
        isSelf: false,
        ts: clockSec + 1,
        dedupKey: "media-ev-2",
        raw: { media_b64: b64, media_mime: "image/png" }
      });
      await runtime.dispatcher.awaitIdle();

      const digest = createHash("sha256").update(png).digest("hex").slice(0, 16);
      const expectedPath = join(cfg.storage.media_dir, `${digest}.png`);
      expect(existsSync(expectedPath)).toBe(true);
      expect(readFileSync(expectedPath).equals(png)).toBe(true);

      const rows = db
        .prepare<[], { id: number; media_path: string | null }>(
          "SELECT id, media_path FROM messages ORDER BY id ASC"
        )
        .all();
      expect(rows).toHaveLength(2);
      expect(rows[0]!.media_path).toBe(expectedPath);
      expect(rows[1]!.media_path).toBe(expectedPath);

      const assetCount = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM media_assets")
        .get()?.c;
      const linkCount = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM message_media")
        .get()?.c;
      expect(assetCount).toBe(1);
      expect(linkCount).toBe(2);

      const asset0 = runtime.mediaRepo.getByMsgId("G_SYNTH", rows[0]!.id);
      expect(asset0).not.toBeNull();
      expect(asset0!.path).toBe(expectedPath);
      expect(asset0!.mime).toBe("image/png");
      expect(runtime.mediaRepo.getByMsgId("G_SYNTH", rows[1]!.id)).not.toBeNull();
    } finally {
      await runtime.stop();
    }
  });

  it("backfills legacy messages.media_path rows during BotRuntime.start()", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const clockSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const imgPath = join(dir, "legacy.png");
    await sharp({
      create: { width: 16, height: 16, channels: 3, background: { r: 240, g: 240, b: 240 } }
    })
      .png()
      .toFile(imgPath);
    const infos: string[] = [];

    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createMockFetch([]),
      clockSec: () => clockSec,
      logger: {
        info: (msg) => infos.push(msg),
        warn: () => {},
        error: () => {}
      },
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });
    const seeded = runtime.messagesRepo.insertMessage({
      groupId: "G_SYNTH",
      senderKey: "s1",
      senderName: "甲",
      kind: "image",
      content: "[图片]",
      mediaPath: imgPath,
      ts: clockSec - 10,
      dedupKey: "legacy-bf-1"
    });
    expect(
      db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM message_media").get()?.c
    ).toBe(0);

    await runtime.start();
    try {
      expect(
        db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM message_media").get()?.c
      ).toBe(1);
      expect(
        db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM media_assets").get()?.c
      ).toBe(1);
      const asset = runtime.mediaRepo.getByMsgId("G_SYNTH", seeded.id);
      expect(asset?.path).toBe(imgPath);
      expect(asset?.createdAt).toBe(clockSec - 10);
      expect(infos.some((msg) => msg.includes("media backfill registered 1 legacy message(s)"))).toBe(
        true
      );
    } finally {
      await runtime.stop();
    }
  });

  it("sends multi-chunk T1 replies as multiple bubbles with mentionNames only on bubble 1", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const clockSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const longReply = [
      "第一段：" + "今晚的活动安排已经确定，大家按时上线不要迟到，群里会提前十分钟提醒。".repeat(3),
      "第二段：" + "明天下午三点继续讨论下周计划，有空的群友可以提前准备一下想法。".repeat(3),
      "第三段：" + "周末副本的装备分配规则还是老样子，输出优先拿武器，坦克优先拿防具。".repeat(3),
      "第四段：" + "最后提醒一下大家早点休息，别熬夜太晚影响第二天上班和上学状态。".repeat(3)
    ].join("\n");
    expect(longReply.length).toBeGreaterThan(cfg.bot.max_reply_chars);

    const sse = (chunks: unknown[]): Response =>
      new Response(
        `${chunks.map((c) => `data: ${JSON.stringify(c)}\n\n`).join("")}data: [DONE]\n\n`,
        { status: 200, headers: { "Content-Type": "text/event-stream" } }
      );
    const fetchFn = (async (
      _input: string | URL | Request,
      init?: RequestInit
    ): Promise<Response> => {
      const body = JSON.parse(typeof init?.body === "string" ? init.body : "{}") as Record<
        string,
        unknown
      >;
      const msgs = Array.isArray(body.messages)
        ? (body.messages as Array<Record<string, unknown>>)
        : [];
      const hasToolResult = msgs.some((m) => m.role === "tool");
      if (!hasToolResult) {
        return sse([
          {
            id: "t1c1",
            object: "chat.completion.chunk",
            choices: [
              {
                index: 0,
                delta: {
                  role: "assistant",
                  tool_calls: [
                    {
                      index: 0,
                      id: "call_mention_1",
                      type: "function",
                      function: {
                        name: "mention_member",
                        arguments: JSON.stringify({ name: "合成群友" })
                      }
                    }
                  ]
                },
                finish_reason: null
              }
            ]
          },
          {
            id: "t1c1",
            object: "chat.completion.chunk",
            choices: [{ index: 0, delta: {}, finish_reason: "tool_calls" }]
          },
          {
            id: "t1c1",
            object: "chat.completion.chunk",
            choices: [],
            usage: { prompt_tokens: 100, completion_tokens: 12, total_tokens: 112 }
          }
        ]);
      }
      return sse([
        {
          id: "t1c2",
          object: "chat.completion.chunk",
          choices: [
            { index: 0, delta: { role: "assistant", content: longReply }, finish_reason: null }
          ]
        },
        {
          id: "t1c2",
          object: "chat.completion.chunk",
          choices: [{ index: 0, delta: {}, finish_reason: "stop" }]
        },
        {
          id: "t1c2",
          object: "chat.completion.chunk",
          choices: [],
          usage: { prompt_tokens: 120, completion_tokens: 80, total_tokens: 200 }
        }
      ]);
    }) as typeof globalThis.fetch;

    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn,
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });
    runtime.messagesRepo.insertMessage({
      groupId: "G_SYNTH",
      senderKey: "wxid_synth_member",
      senderName: "合成群友",
      wxid: "wxid_synth_member",
      content: "随便聊聊",
      ts: clockSec - 60,
      dedupKey: "t1-chunk-seed"
    });

    await runtime.start();
    try {
      await runtime.dispatcher.dispatchEvent({
        seq: 1,
        epoch: adapter.epoch,
        groupId: "G_SYNTH",
        senderName: "合成群友",
        senderKey: "wxid_synth_member",
        senderWxid: "wxid_synth_member",
        wxidVerified: true,
        kind: "text",
        content: "@合成Bot 说说这周安排",
        mentions: ["合成Bot"],
        isSelf: false,
        ts: clockSec,
        dedupKey: "t1-chunk-1"
      });
      await runtime.dispatcher.awaitIdle();

      expect(adapter.sentTexts).toHaveLength(2);
      expect(adapter.sentTexts[0]!.mentionNames).toEqual(["合成群友"]);
      expect(adapter.sentTexts[1]!.mentionNames).toEqual([]);
      for (const sent of adapter.sentTexts) {
        expect(sent.text.length).toBeLessThanOrEqual(cfg.bot.max_reply_chars);
      }
      expect(adapter.sentTexts.map((s) => s.text).join("\n").replace(/\s+/g, "")).toBe(
        longReply.replace(/\s+/g, "")
      );
      expect(adapter.sentTexts[1]!.idempotencyKey).not.toBe(adapter.sentTexts[0]!.idempotencyKey);
    } finally {
      await runtime.stop();
    }
  });

  it("supports runMain with --check-config and --run clean shutdown", async () => {
    const out: string[] = [];
    const checkCode = await runMain(["--check-config", "--config", EXAMPLE_CONFIG_PATH], {
      stdout: (line) => out.push(line),
      stderr: () => {}
    });
    expect(checkCode).toBe(0);
    expect(JSON.parse(out[0] ?? "{}")).toMatchObject({ ok: true, driverMode: "shadow" });

    // Synchronous runCli still rejects --run cleanly
    expect(runCli(["--run", "--config", EXAMPLE_CONFIG_PATH], { stderr: () => {} })).toBe(1);

    const dir = makeTempDir();
    const cfgPath = join(dir, "cfg.yaml");
    writeFileSync(
      cfgPath,
      `driver:\n  mode: shadow\nswarm:\n  enabled: false\nstorage:\n  db_path: ${JSON.stringify(join(dir, "rt.db"))}\n`,
      "utf8"
    );

    const noRunStderr: string[] = [];
    const createRuntimeSpy = vi.fn(() => {
      throw new Error("createRuntime MUST NOT run without --run");
    });
    const noRunCode = await runMain(["--config", cfgPath], {
      stderr: (line) => noRunStderr.push(line),
      createRuntime: createRuntimeSpy
    });
    expect(noRunCode).toBe(1);
    expect(noRunStderr.join("\n")).toContain("--run");
    expect(createRuntimeSpy).not.toHaveBeenCalled();

    const controller = new AbortController();
    const events: string[] = [];
    const exitCode = await runMain(["--run", "--config", cfgPath], {
      stderr: () => {},
      signal: controller.signal,
      createRuntime: () => ({
        start: async () => {
          events.push("start");
          controller.abort();
        },
        stop: async () => {
          events.push("stop");
        }
      })
    });
    expect(exitCode).toBe(0);
    expect(events).toEqual(["start", "stop"]);
  });

  it("wires logger into NightlyDreamer and logs mirrorWarning in nightly_dream scheduled job", async () => {
    const dir = makeTempDir();
    const blockerFile = join(dir, "not-a-dir");
    writeFileSync(blockerFile, "file", "utf8");
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: true,
      nightlyDreamEnabled: true
    });
    const unwritableCfg: BotConfig = {
      ...cfg,
      storage: {
        ...cfg.storage,
        memory_mirror_path: join(blockerFile, "MEMORY.md")
      }
    };
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const warns: string[] = [];
    const clockSec = localHhmmToEpochSec("2026-12-21", "04:00", "Asia/Shanghai");

    const runtime = createBotRuntime(unwritableCfg, {
      db,
      adapter,
      fetchFn: createMockFetch([]),
      clockSec: () => clockSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: {
        info: () => {},
        warn: (msg) => warns.push(msg),
        error: () => {}
      }
    });

    // Seed 15 messages so nightly_dream passes activity gate and commits + attempts mirror write
    for (let i = 1; i <= 15; i += 1) {
      runtime.messagesRepo.insertMessage({
        groupId: "G_SYNTH",
        senderKey: i % 2 === 0 ? "wxid_synth_a" : "wxid_synth_b",
        senderName: i % 2 === 0 ? "甲" : "乙",
        wxid: i % 2 === 0 ? "wxid_synth_a" : "wxid_synth_b",
        content: i <= 2 ? "每周五晚上九点固定开黑" : `合成消息 ${i}`,
        dedupKey: `dream-seed-${i}`,
        ts: clockSec - 3600 + i * 10
      });
    }

    const outcomes = await runtime.scheduler.runOnce();
    expect(outcomes).toEqual([
      { jobName: JOB_DREAM, groupId: "G_SYNTH", status: "completed" }
    ]);
    expect(warns.some((w) => w.includes("nightly_dream mirror warning"))).toBe(true);
    expect(warns.length).toBeGreaterThanOrEqual(2);

    await runtime.stop();
  });

  it("keeps standalone --run CLI subprocess alive via ref'd keepalive until SIGTERM", async () => {
    const dir = makeTempDir("wechat-bot-cli-run-");
    const cfgPath = join(dir, "config.run.yaml");
    writeFileSync(
      cfgPath,
      [
        "driver:",
        "  mode: mock",
        "  socket_path: /tmp/nonexistent-driver-test.sock",
        "render:",
        "  mode: satori",
        `  cache_dir: ${JSON.stringify(join(dir, "cards"))}`,
        "storage:",
        `  db_path: ${JSON.stringify(join(dir, "bot.db"))}`,
        `  avatar_dir: ${JSON.stringify(join(dir, "avatars"))}`,
        `  media_dir: ${JSON.stringify(join(dir, "media"))}`,
        `  memory_mirror_path: ${JSON.stringify(join(dir, "MEMORY.md"))}`,
        "schedule:",
        "  enabled: false",
        "swarm:",
        "  enabled: false"
      ].join("\n"),
      "utf8"
    );

    const child = spawn(
      process.execPath,
      ["--import", "tsx", join(REPO_ROOT, "src", "index.ts"), "--config", cfgPath, "--run"],
      { cwd: REPO_ROOT, stdio: "ignore" }
    );
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolveClose) => {
      child.once("close", (code, signal) => resolveClose({ code, signal }));
    });

    const dbPath = join(dir, "bot.db");
    let result: { code: number | null; signal: NodeJS.Signals | null };
    try {
      const deadline = Date.now() + 5000;
      while (!existsSync(dbPath) && child.exitCode === null && Date.now() < deadline) {
        await new Promise((r) => setTimeout(r, 50));
      }
      expect(existsSync(dbPath)).toBe(true);
      await new Promise((r) => setTimeout(r, 600));
      expect(child.exitCode).toBeNull();
      expect(child.killed).toBe(false);
    } finally {
      if (child.exitCode === null) {
        child.kill("SIGTERM");
      }
      result = await closed;
    }
    if (process.platform !== "win32") {
      expect(result.code).toBe(0);
    }
  }, 15_000);

  it("handles quote-of-bot, call-name triggers, self-reply persistence/echo suppression, and owner-only /插话 control", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false,
      proactive: { enabled: false }
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    adapter.setVerifiedWxid("合成主人", "wxid_synth_owner", "sig_owner");
    adapter.setVerifiedWxid("合成群友", "wxid_synth_member", "sig_member");
    const bodies: Array<Record<string, unknown>> = [];
    const nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");

    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createSseTextFetch(bodies, (idx) => `回复内容-${idx + 1}`),
      clockSec: () => nowSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });

    await runtime.start();
    try {
      let seq = 0;
      const send = async (overrides: Record<string, unknown> = {}): Promise<void> => {
        seq += 1;
        await runtime.dispatcher.dispatchEvent({
          seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "wxid_synth_member",
          senderWxid: "wxid_synth_member",
          wxidVerified: true,
          kind: "text",
          content: `msg-${seq}`,
          mentions: [],
          isSelf: false,
          ts: nowSec + seq,
          dedupKey: `pro-trigger-${seq}`,
          ...overrides
        } as Parameters<typeof runtime.dispatcher.dispatchEvent>[0]);
      };

      // Quote-of-bot triggers T1 for 梨🐱 / pear / 梨猫.
      for (const [content, sender] of [
        ["这不科学", "梨🐱"],
        ["真的假的", "pear"],
        ["你怎么看", "梨猫"]
      ] as const) {
        const before = adapter.sentTexts.length;
        await send({ content, quoteSender: sender, quoteContent: "你说呢" });
        expect(adapter.sentTexts.length).toBe(before + 1);
      }

      // Quote of another member does NOT trigger.
      const beforeOtherQuote = adapter.sentTexts.length;
      await send({ content: "不会触发", quoteSender: "张三", quoteContent: "随便说说" });
      expect(adapter.sentTexts.length).toBe(beforeOtherQuote);

      // Call-name triggers.
      for (const content of [
        "梨猫 怎么看",
        "狸猫觉得呢",
        "问问狸猫",
        "pear来评评",
        "ｐｅａｒ来评评",
        "梨，在吗",
        "问问梨",
        "梨！"
      ]) {
        const before = adapter.sentTexts.length;
        await send({ content });
        expect(adapter.sentTexts.length).toBe(before + 1);
      }

      // Fruit / animal / ascii word boundary false positives do NOT trigger.
      for (const content of [
        "雪梨好甜",
        "appear here",
        "鸭梨山大",
        "pearl",
        "雪梨猫呢",
        "大狸猫",
        "我家的狸猫很可爱"
      ]) {
        const before = adapter.sentTexts.length;
        await send({ content });
        expect(adapter.sentTexts.length).toBe(before);
      }

      // Mentioning someone else blocks call-name trigger.
      const beforeOtherMention = adapter.sentTexts.length;
      await send({ content: "梨猫 看这里", mentions: ["路人甲"] });
      expect(adapter.sentTexts.length).toBe(beforeOtherMention);

      // Bot replies persisted with is_self=1, sender_key=bot:<name>.
      const selfRows = db
        .prepare<[], { sender_key: string; sender_name: string; content: string; is_self: number }>(
          "SELECT sender_key, sender_name, content, is_self FROM messages WHERE is_self = 1 ORDER BY id ASC"
        )
        .all();
      expect(selfRows.length).toBeGreaterThanOrEqual(11);
      expect(selfRows[0]!.sender_key).toBe(`bot:${cfg.bot.name}`);
      expect(selfRows[0]!.sender_name).toBe(cfg.bot.name);
      expect(selfRows[0]!.content).toMatch(/^回复内容-\d+$/);

      const lastSentText = adapter.sentTexts.at(-1)!.text;
      expect(lastSentText.length).toBeGreaterThanOrEqual(6);

      // Subsequent "群成员" echo of the same text is suppressed before persistence.
      const countAllBefore = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM messages")
        .get()!.c;
      const sentBeforeEcho = adapter.sentTexts.length;
      await send({
        content: lastSentText,
        senderName: "群成员",
        senderKey: "sig_unknown:群成员",
        senderWxid: undefined,
        wxidVerified: false
      });
      const countAllAfter = db
        .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM messages")
        .get()!.c;
      expect(countAllAfter).toBe(countAllBefore);
      expect(adapter.sentTexts.length).toBe(sentBeforeEcho);
      expect(
        db
          .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM messages WHERE sender_name = '群成员'")
          .get()!.c
      ).toBe(0);

      // /插话 plugin: listed in help, owner-only, toggles per-group state.
      const helpPayload = buildHelpPayload(runtime.pluginRegistry, cfg.bot.name);
      expect(helpPayload.items.some((item) => item.usage === "/插话 on|off|status")).toBe(true);

      await send({ content: "/插话 status" });
      expect(adapter.sentTexts.at(-1)?.text).toContain("主人");

      const ownerEvent = {
        senderName: "合成主人",
        senderKey: "wxid_synth_owner",
        senderWxid: "wxid_synth_owner",
        wxidVerified: true
      };
      await send({ ...ownerEvent, content: "/插话 on" });
      expect(adapter.sentTexts.at(-1)?.text).toContain("已开启");
      expect(runtime.proactiveController.isGroupEnabled("G_SYNTH")).toBe(true);

      await send({ ...ownerEvent, content: "/插话 status" });
      expect(adapter.sentTexts.at(-1)?.text).toContain("开启");

      await send({ ...ownerEvent, content: "/插话 off" });
      expect(adapter.sentTexts.at(-1)?.text).toContain("已关闭");
      expect(runtime.proactiveController.isGroupEnabled("G_SYNTH")).toBe(false);
    } finally {
      await runtime.stop();
    }
  }, 20_000);

  it("proactive interjection: followup within 90s, [SKIP] silent, persistence, and max_consecutive=1", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false,
      proactive: {
        enabled: true,
        followup_window_sec: 90,
        followup_throttle_sec: 20,
        max_consecutive: 1,
        consecutive_reset_messages: 0
      }
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    adapter.setVerifiedWxid("合成群友", "wxid_synth_member", "sig_member");
    const bodies: Array<Record<string, unknown>> = [];
    let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const replies = ["回复一", "跳过", "续聊成功", "不该出现"];
    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createSseTextFetch(bodies, (idx) => replies[Math.min(idx, replies.length - 1)] ?? "不该出现"),
      clockSec: () => nowSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });

    await runtime.start();
    try {
      let seq = 0;
      const send = async (content: string, extra: Record<string, unknown> = {}): Promise<void> => {
        seq += 1;
        await runtime.dispatcher.dispatchEvent({
          seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "wxid_synth_member",
          senderWxid: "wxid_synth_member",
          wxidVerified: true,
          kind: "text",
          content,
          mentions: [],
          isSelf: false,
          ts: nowSec + seq,
          dedupKey: `pro-followup-${seq}`,
          ...extra
        } as Parameters<typeof runtime.dispatcher.dispatchEvent>[0]);
      };

      // 1. Addressed message gets a normal reply.
      await send("梨猫 在吗");
      expect(adapter.sentTexts).toHaveLength(1);
      expect(adapter.sentTexts[0]!.text).toBe("回复一");
      expect(bodies).toHaveLength(1);

      // 2. Followup within 90s: model returns a skip token -> 0 sent messages.
      nowSec += 30;
      await send("接着说啊");
      expect(bodies).toHaveLength(2);
      expect(JSON.stringify((bodies[1]!.messages as unknown[]).slice(-1))).toContain("【续聊判断】");
      expect(adapter.sentTexts).toHaveLength(1);
      expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(0);

      // 3. Followup reply succeeds after the 20s attempt throttle -> persisted + counted.
      nowSec += 25;
      await send("还在吗");
      expect(bodies).toHaveLength(3);
      expect(adapter.sentTexts).toHaveLength(2);
      expect(adapter.sentTexts[1]!.text).toBe("续聊成功");
      expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(1);
      expect(
        db
          .prepare<[], { c: number }>(
            "SELECT COUNT(*) AS c FROM messages WHERE is_self = 1 AND content = '续聊成功'"
          )
          .get()!.c
      ).toBe(1);

      // 4. Unanswered proactive respects max_consecutive=1 even after cooldown.
      nowSec += 600;
      const bodiesBefore = bodies.length;
      for (let i = 0; i < 6; i += 1) {
        await send(`之后闲聊-${i}`);
      }
      expect(bodies.length).toBe(bodiesBefore);
      expect(adapter.sentTexts).toHaveLength(2);
    } finally {
      await runtime.stop();
    }
  }, 20_000);

  it("proactive ambient: 6 messages + cooldown trigger, [SKIP] writes 0 Zone 2 entries, and noteAmbientCheckAttempted blocks msg 7", async () => {
    // 1) ambient success after 6 messages and cooldown.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 6,
          ambient_cooldown_sec: 60,
          max_consecutive: 1,
          consecutive_reset_messages: 0
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, () => "我来插一句"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `pro-ambient-${seq}`
          });
        };

        for (let i = 1; i <= 5; i += 1) {
          await send(`围观闲聊-${i}`);
        }
        expect(bodies).toHaveLength(0);
        expect(adapter.sentTexts).toHaveLength(0);

        await send("围观闲聊-6");
        expect(bodies).toHaveLength(1);
        expect(JSON.stringify((bodies[0]!.messages as unknown[]).slice(-1))).toContain("【围观插话】");
        expect(adapter.sentTexts).toHaveLength(1);
        expect(adapter.sentTexts[0]!.text).toBe("我来插一句");
        expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(1);
        expect(
          db
            .prepare<[], { c: number }>(
              "SELECT COUNT(*) AS c FROM messages WHERE is_self = 1 AND content = '我来插一句'"
            )
            .get()!.c
        ).toBe(1);

        // After one unanswered proactive, max_consecutive=1 blocks further ones.
        nowSec += 10_000;
        for (let i = 7; i <= 12; i += 1) {
          await send(`围观闲聊-${i}`);
        }
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);
      } finally {
        await runtime.stop();
      }
    }

    // 2) [SKIP] with ambient_min_messages=1: zero sends and zero Zone 2 entries.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 1,
          ambient_cooldown_sec: 60
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      const nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, () => "[SKIP]"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        await runtime.dispatcher.dispatchEvent({
          seq: 1,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "sig_member:合成群友",
          kind: "text",
          content: "第一条闲聊",
          mentions: [],
          isSelf: false,
          ts: nowSec + 1,
          dedupKey: "pro-skip-1"
        });
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(0);
        expect(
          db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM context_entries").get()!.c
        ).toBe(0);
        expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(0);
      } finally {
        await runtime.stop();
      }
    }

    // 3) noteAmbientCheckAttempted resets counter so skipped ambient never re-fires on msg 7.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 6,
          ambient_cooldown_sec: 60
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      const nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, () => "[SKIP]"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `pro-attempt-${seq}`
          });
        };
        for (let i = 1; i <= 6; i += 1) {
          await send(`跳过闲聊-${i}`);
        }
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(0);
        const entriesAfterSkip = db
          .prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM context_entries")
          .get()!.c;

        await send("跳过闲聊-7");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(0);
        expect(
          db.prepare<[], { c: number }>("SELECT COUNT(*) AS c FROM context_entries").get()!.c
        ).toBe(entriesAfterSkip);
      } finally {
        await runtime.stop();
      }
    }
  }, 25_000);

  it("shadow mode skips proactive interjection with zero LLM calls", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "shadow",
      renderMode: "satori",
      scheduleEnabled: false,
      proactive: {
        enabled: true,
        followup_window_sec: 0,
        ambient_min_messages: 1,
        ambient_cooldown_sec: 60
      }
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const bodies: Array<Record<string, unknown>> = [];
    const nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createSseTextFetch(bodies, () => "不应该出现"),
      clockSec: () => nowSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });
    await runtime.start();
    try {
      for (let i = 1; i <= 2; i += 1) {
        await runtime.dispatcher.dispatchEvent({
          seq: i,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "sig_member:合成群友",
          kind: "text",
          content: `影子闲聊-${i}`,
          mentions: [],
          isSelf: false,
          ts: nowSec + i,
          dedupKey: `pro-shadow-${i}`
        });
      }
      expect(bodies).toHaveLength(0);
      expect(adapter.sentTexts).toHaveLength(0);
      expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(0);
    } finally {
      await runtime.stop();
    }
  }, 15_000);

  it("echo ring: short human messages never suppressed, long echoes consumed once, expired/named not suppressed", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false,
      proactive: { enabled: false }
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const bodies: Array<Record<string, unknown>> = [];
    const baseSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    let nowSec = baseSec;
    let forcedReply: string | null = null;
    const shortReplies = ["嗯", "好的", "？"];
    const fetchFn = createSseTextFetch(bodies, (idx) => {
      if (forcedReply !== null) {
        const reply = forcedReply;
        forcedReply = null;
        return reply;
      }
      if (idx < 3) {
        return shortReplies[idx] ?? "嗯";
      }
      return `真实回复-${idx}`;
    });
    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn,
      clockSec: () => nowSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });
    await runtime.start();
    try {
      let seq = 0;
      const dispatch = async (
        content: string,
        extra: Record<string, unknown> = {},
        ts?: number
      ): Promise<void> => {
        seq += 1;
        await runtime.dispatcher.dispatchEvent({
          seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "wxid_synth_member",
          senderWxid: "wxid_synth_member",
          wxidVerified: true,
          kind: "text",
          content,
          mentions: [],
          isSelf: false,
          ts: ts ?? nowSec,
          dedupKey: `echo-ring-${seq}`,
          ...extra
        } as Parameters<typeof runtime.dispatcher.dispatchEvent>[0]);
      };

      // Bot sends short replies (recorded in is_self, but NOT in echo ring).
      for (const text of ["梨猫 说哈哈", "梨猫 说行", "梨猫 问号"]) {
        await dispatch(text);
      }
      expect(adapter.sentTexts.map((t) => t.text)).toEqual(["嗯", "好的", "？"]);

      // Unresolved senders sending those exact short messages at +1s/+60s are NOT suppressed.
      const variantList = [
        { name: "", key: "sig_unknown:empty" },
        { name: "未知", key: "sig_unknown:unknown" },
        { name: "群成员", key: "sig_unknown:member" }
      ];
      for (const offset of [1, 60]) {
        for (const variant of variantList) {
          for (const shortText of shortReplies) {
            nowSec = baseSec + offset;
            const sentBefore = adapter.sentTexts.length;
            await dispatch(
              shortText,
              {
                senderName: variant.name,
                senderKey: variant.key,
                senderWxid: undefined,
                wxidVerified: false,
                mentions: [cfg.bot.name]
              },
              nowSec
            );
            expect(adapter.sentTexts.length).toBe(sentBefore + 1);
          }
        }
      }
      expect(
        db
          .prepare<[], { c: number }>(
            "SELECT COUNT(*) AS c FROM messages WHERE sender_name = '群成员' AND content IN ('嗯','好的','？')"
          )
          .get()!.c
      ).toBeGreaterThanOrEqual(3);
      expect(
        db
          .prepare<[], { c: number }>(
            "SELECT COUNT(*) AS c FROM messages WHERE sender_name = '' AND content IN ('嗯','好的','？')"
          )
          .get()!.c
      ).toBeGreaterThanOrEqual(3);

      // Long bot reply A: echo at +5s suppressed once, identical echo at +6s not suppressed.
      nowSec = baseSec + 120;
      forcedReply = "第一条机器人长回复";
      await dispatch("梨猫 说长句一");
      const longSent = adapter.sentTexts.at(-1)!.text;
      expect(longSent).toBe("第一条机器人长回复");
      const sentAfterLong = adapter.sentTexts.length;
      const bodiesAfterLong = bodies.length;

      nowSec += 5;
      await dispatch(
        longSent,
        {
          senderName: "群成员",
          senderKey: "sig_unknown:member",
          senderWxid: undefined,
          wxidVerified: false,
          mentions: [cfg.bot.name]
        }
      );
      expect(adapter.sentTexts.length).toBe(sentAfterLong);
      expect(bodies.length).toBe(bodiesAfterLong);

      nowSec += 1;
      await dispatch(
        longSent,
        {
          senderName: "群成员",
          senderKey: "sig_unknown:member",
          senderWxid: undefined,
          wxidVerified: false,
          mentions: [cfg.bot.name]
        }
      );
      expect(adapter.sentTexts.length).toBe(sentAfterLong + 1);
      expect(
        db
          .prepare<[string], { c: number }>(
            "SELECT COUNT(*) AS c FROM messages WHERE sender_name = '群成员' AND content = ?"
          )
          .get(longSent)!.c
      ).toBe(1);

      // Long bot reply B recorded at nowSec; echo at +35s is expired -> NOT suppressed.
      forcedReply = "第二条机器人长回复";
      await dispatch("梨猫 说长句二");
      const secondLong = adapter.sentTexts.at(-1)!.text;
      expect(secondLong).toBe("第二条机器人长回复");
      const sentAfterSecond = adapter.sentTexts.length;
      nowSec += 35;
      await dispatch(
        secondLong,
        {
          senderName: "群成员",
          senderKey: "sig_unknown:member",
          senderWxid: undefined,
          wxidVerified: false,
          mentions: [cfg.bot.name]
        }
      );
      expect(adapter.sentTexts.length).toBe(sentAfterSecond + 1);

      // Named human echoing a long bot reply at +5s is NOT suppressed.
      forcedReply = "第三条机器人长回复";
      await dispatch("梨猫 说长句三");
      const thirdLong = adapter.sentTexts.at(-1)!.text;
      expect(thirdLong).toBe("第三条机器人长回复");
      const sentAfterThird = adapter.sentTexts.length;
      nowSec += 5;
      await dispatch(thirdLong, { mentions: [cfg.bot.name] });
      expect(adapter.sentTexts.length).toBe(sentAfterThird + 1);
      expect(
        db
          .prepare<[string], { c: number }>(
            "SELECT COUNT(*) AS c FROM messages WHERE sender_name = '合成群友' AND content = ?"
          )
          .get(thirdLong)!.c
      ).toBe(1);
    } finally {
      await runtime.stop();
    }
  }, 30_000);

  it("proactive race safety: inFlight prevents double-fire, daily cap and queued gate changes are respected", async () => {
    // 1) Concurrent messages while a proactive turn is in flight never double-fire.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 1,
          ambient_cooldown_sec: 60,
          max_consecutive: 1
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      const nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      let callCount = 0;
      let releaseProactive: () => void = () => {};
      let markStarted: () => void = () => {};
      const started = new Promise<void>((resolve) => {
        markStarted = resolve;
      });
      const fetchFn = (async (
        _input: string | URL | Request,
        init?: RequestInit
      ): Promise<Response> => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        bodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        callCount += 1;
        if (callCount === 1) {
          markStarted();
          await new Promise<void>((resolve) => {
            releaseProactive = resolve;
          });
          return makeSseStreamResponse("并发插话");
        }
        return makeSseStreamResponse(`后续回复-${callCount}`);
      }) as typeof globalThis.fetch;
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn,
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `race-${seq}`
          });
        };
        const p1 = runtime.dispatcher.dispatchEvent({
          seq: ++seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "sig_member:合成群友",
          kind: "text",
          content: "并发第一条",
          mentions: [],
          isSelf: false,
          ts: nowSec + seq,
          dedupKey: `race-${seq}`
        });
        await started;
        // While in flight, back-to-back messages must not reserve a second turn.
        await send("并发第二条");
        await send("并发第三条");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(0);
        releaseProactive();
        await p1;
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);
        expect(adapter.sentTexts[0]!.text).toBe("并发插话");
        expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(1);

        for (let i = 0; i < 4; i += 1) {
          await send(`并发后续-${i}`);
        }
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);
      } finally {
        await runtime.stop();
      }
    }

    // 2) daily_cap_per_group is strictly respected.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 90,
          ambient_min_messages: 1,
          ambient_cooldown_sec: 60,
          daily_cap_per_group: 1,
          max_consecutive: 2
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      const nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, (idx) => `日常回复-${idx + 1}`),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `dailycap-${seq}`
          });
        };
        await send("第一条闲聊");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);
        expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(1);

        await send("梨猫 在吗");
        const bodiesBeforeFollowup = bodies.length;
        await send("接着说");
        expect(bodies.length).toBe(bodiesBeforeFollowup);
      } finally {
        await runtime.stop();
      }
    }

    // 3) Followup skip respects the configured attempt throttle.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 90,
          followup_throttle_sec: 20,
          max_consecutive: 1
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const replies = ["收到啦", "[SKIP]", "接一句了", "不该出现"];
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, (idx) => replies[Math.min(idx, replies.length - 1)] ?? "不该出现"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `throttle-${seq}`
          });
        };
        await send("梨猫 在吗");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);

        nowSec += 1;
        await send("一秒后追问");
        expect(bodies).toHaveLength(2);
        expect(adapter.sentTexts).toHaveLength(1);

        for (const offset of [1, 1, 2, 4]) {
          nowSec += offset;
          await send(`二十秒内追问-${offset}`);
        }
        expect(bodies).toHaveLength(2);

        nowSec += 13;
        await send("满二十秒追问");
        expect(bodies).toHaveLength(3);
        expect(adapter.sentTexts).toHaveLength(2);
        expect(adapter.sentTexts[1]!.text).toBe("接一句了");
        expect(JSON.stringify((bodies[1]!.messages as unknown[]).slice(-1))).toContain("【续聊判断】");
      } finally {
        await runtime.stop();
      }
    }

    // 4) SKIP releases inFlight so a later eligible turn can fire.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 1,
          ambient_cooldown_sec: 60,
          max_consecutive: 1
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const replies = ["[SKIP]", "恢复后插话"];
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, (idx) => replies[Math.min(idx, replies.length - 1)] ?? "[SKIP]"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `skip-release-${seq}`
          });
        };
        await send("第一次插话检查");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(0);

        nowSec += 61;
        await send("第二次插话");
        expect(bodies).toHaveLength(2);
        expect(adapter.sentTexts).toHaveLength(1);
        expect(adapter.sentTexts[0]!.text).toBe("恢复后插话");
      } finally {
        await runtime.stop();
      }
    }

    // 5) LLM throw inside proactive turn releases inFlight too.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 1,
          ambient_cooldown_sec: 60,
          max_consecutive: 1
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, () => "抛出后恢复"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `throw-release-${seq}`
          });
        };
        const dispatcherInternal = runtime.dispatcher as unknown as {
          t1Runner: { runTurn: (input: unknown) => Promise<unknown> };
        };
        const originalRunTurn = dispatcherInternal.t1Runner.runTurn;
        dispatcherInternal.t1Runner.runTurn = async () => {
          throw new Error("synthetic proactive llm failure");
        };
        await send("抛出前消息");
        dispatcherInternal.t1Runner.runTurn = originalRunTurn;
        expect(bodies).toHaveLength(0);
        expect(adapter.sentTexts).toHaveLength(0);

        nowSec += 61;
        await send("抛出后消息");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);
        expect(adapter.sentTexts[0]!.text).toBe("抛出后恢复");
      } finally {
        await runtime.stop();
      }
    }

    // 6) Gate change while queued (/插话 off) cancels queued proactive before runTurn.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 1,
          ambient_cooldown_sec: 60,
          max_consecutive: 1
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      let callCount = 0;
      let releaseSlow: () => void = () => {};
      let markSlowStarted: () => void = () => {};
      const slowStarted = new Promise<void>((resolve) => {
        markSlowStarted = resolve;
      });
      const fetchFn = (async (
        _input: string | URL | Request,
        init?: RequestInit
      ): Promise<Response> => {
        const rawBody = typeof init?.body === "string" ? init.body : "{}";
        bodies.push(JSON.parse(rawBody) as Record<string, unknown>);
        callCount += 1;
        if (callCount === 1) {
          markSlowStarted();
          await new Promise<void>((resolve) => {
            releaseSlow = resolve;
          });
          return makeSseStreamResponse("慢回复");
        }
        return makeSseStreamResponse(`后续回复-${callCount}`);
      }) as typeof globalThis.fetch;
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn,
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const pSlow = runtime.dispatcher.dispatchEvent({
          seq: ++seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "sig_member:合成群友",
          kind: "text",
          content: "梨猫 慢问题",
          mentions: [],
          isSelf: false,
          ts: nowSec,
          dedupKey: `gate-${seq}`
        });
        await slowStarted;
        const pQueuedProactive = runtime.dispatcher.dispatchEvent({
          seq: ++seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "sig_member:合成群友",
          kind: "text",
          content: "排队中的闲聊",
          mentions: [],
          isSelf: false,
          ts: nowSec + 1,
          dedupKey: `gate-${seq}`
        });
        await runtime.dispatcher.dispatchEvent({
          seq: ++seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成主人",
          senderKey: "wxid_synth_owner",
          senderWxid: "wxid_synth_owner",
          wxidVerified: true,
          kind: "text",
          content: "/插话 off",
          mentions: [],
          isSelf: false,
          ts: nowSec + 2,
          dedupKey: `gate-${seq}`
        });
        releaseSlow();
        await pSlow;
        await pQueuedProactive;
        expect(bodies).toHaveLength(1);
        expect(JSON.stringify((bodies[0]!.messages as unknown[]).slice(-1))).not.toContain("【围观插话】");
        expect(adapter.sentTexts.some((t) => t.text === "慢回复")).toBe(true);
        expect(adapter.sentTexts.some((t) => t.text.includes("已关闭"))).toBe(true);
        expect(adapter.sentTexts.some((t) => t.text.includes("后续回复"))).toBe(false);

        // Re-enable and verify inFlight was released and a later ambient turn fires.
        await runtime.dispatcher.dispatchEvent({
          seq: ++seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成主人",
          senderKey: "wxid_synth_owner",
          senderWxid: "wxid_synth_owner",
          wxidVerified: true,
          kind: "text",
          content: "/插话 on",
          mentions: [],
          isSelf: false,
          ts: nowSec + 3,
          dedupKey: `gate-${seq}`
        });
        nowSec += 61;
        await runtime.dispatcher.dispatchEvent({
          seq: ++seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "sig_member:合成群友",
          kind: "text",
          content: "重新开启后的闲聊",
          mentions: [],
          isSelf: false,
          ts: nowSec,
          dedupKey: `gate-${seq}`
        });
        expect(bodies).toHaveLength(2);
        expect(adapter.sentTexts.some((t) => t.text === "后续回复-2")).toBe(true);
      } finally {
        await runtime.stop();
      }
    }
  }, 30_000);

  it("proactive consecutive_reset_messages: 5 unlocks after 5 chatter messages while min messages and cooldown still apply", async () => {
    // 1) Reset unlocks after 5 chatter messages, but ambient_cooldown_sec still gates the fire.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 2,
          ambient_cooldown_sec: 60,
          max_consecutive: 1,
          consecutive_reset_messages: 5
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, (idx) => `插话-${idx + 1}`),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `reset-a-${seq}`
          });
        };

        await send("闲聊-1");
        expect(bodies).toHaveLength(0);
        await send("闲聊-2");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts.map((t) => t.text)).toEqual(["插话-1"]);
        expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).consecutiveUnanswered).toBe(1);

        // 4 chatter messages: still below the reset threshold, max_consecutive=1 blocks.
        nowSec += 1;
        for (let i = 3; i <= 6; i += 1) {
          await send(`闲聊-${i}`);
        }
        expect(bodies).toHaveLength(1);

        // 5th chatter message resets consecutive, but only 1s elapsed < cooldown 60s.
        await send("闲聊-7");
        expect(bodies).toHaveLength(1);
        expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).consecutiveUnanswered).toBe(0);

        nowSec += 60;
        await send("闲聊-8");
        expect(bodies).toHaveLength(2);
        expect(adapter.sentTexts.map((t) => t.text)).toEqual(["插话-1", "插话-2"]);
      } finally {
        await runtime.stop();
      }
    }

    // 2) Reset at 5 messages, but ambient_min_messages: 6 still requires a 6th message.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 0,
          ambient_min_messages: 6,
          ambient_cooldown_sec: 60,
          max_consecutive: 1,
          consecutive_reset_messages: 5
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, (idx) => `插话-${idx + 1}`),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `reset-b-${seq}`
          });
        };

        for (let i = 1; i <= 6; i += 1) {
          await send(`闲聊-${i}`);
        }
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts.map((t) => t.text)).toEqual(["插话-1"]);

        nowSec += 600;
        for (let i = 7; i <= 11; i += 1) {
          await send(`闲聊-${i}`);
        }
        expect(bodies).toHaveLength(1);
        expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).consecutiveUnanswered).toBe(0);

        await send("闲聊-12");
        expect(bodies).toHaveLength(2);
        expect(adapter.sentTexts.map((t) => t.text)).toEqual(["插话-1", "插话-2"]);
      } finally {
        await runtime.stop();
      }
    }
  }, 25_000);

  it("proactive followup_throttle_sec is configurable (5s throttle vs 0 immediate)", async () => {
    // 1) Throttle 5s: followup attempts inside the window are blocked.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 180,
          followup_throttle_sec: 5,
          max_consecutive: 5,
          consecutive_reset_messages: 5
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const replies = ["回复一", "[SKIP]", "续聊一", "不该出现"];
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, (idx) => replies[Math.min(idx, replies.length - 1)] ?? "不该出现"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `throttle5-${seq}`
          });
        };

        await send("梨猫 在吗");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);

        nowSec += 1;
        await send("追问一");
        expect(bodies).toHaveLength(2);
        expect(JSON.stringify((bodies[1]!.messages as unknown[]).slice(-1))).toContain("180 秒内");
        expect(adapter.sentTexts).toHaveLength(1);

        nowSec += 3;
        await send("追问二");
        expect(bodies).toHaveLength(2);

        nowSec += 2;
        await send("追问三");
        expect(bodies).toHaveLength(3);
        expect(adapter.sentTexts).toHaveLength(2);
        expect(adapter.sentTexts[1]!.text).toBe("续聊一");
      } finally {
        await runtime.stop();
      }
    }

    // 2) Throttle 0: a followup attempt is allowed again immediately.
    {
      const dir = makeTempDir();
      const cfg = makeRuntimeConfig(dir, {
        driverMode: "mock",
        renderMode: "satori",
        scheduleEnabled: false,
        proactive: {
          enabled: true,
          followup_window_sec: 180,
          followup_throttle_sec: 0,
          max_consecutive: 5,
          consecutive_reset_messages: 5
        }
      });
      const db = openDatabase(":memory:");
      openDbs.push(db);
      const adapter = new MockDriverAdapter();
      const bodies: Array<Record<string, unknown>> = [];
      let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
      const replies = ["回复一", "[SKIP]", "续聊零", "不该出现"];
      const runtime = createBotRuntime(cfg, {
        db,
        adapter,
        fetchFn: createSseTextFetch(bodies, (idx) => replies[Math.min(idx, replies.length - 1)] ?? "不该出现"),
        clockSec: () => nowSec,
        sleeper: async () => {},
        rng: () => 0,
        logger: QUIET_LOGGER,
        schedulerTickMs: 60_000,
        inboxPollIntervalMs: 60_000,
        pollerIdleDelayMs: 60_000
      });
      await runtime.start();
      try {
        let seq = 0;
        const send = async (content: string): Promise<void> => {
          seq += 1;
          await runtime.dispatcher.dispatchEvent({
            seq,
            epoch: adapter.epoch,
            groupId: "G_SYNTH",
            senderName: "合成群友",
            senderKey: "sig_member:合成群友",
            kind: "text",
            content,
            mentions: [],
            isSelf: false,
            ts: nowSec + seq,
            dedupKey: `throttle0-${seq}`
          });
        };

        await send("梨猫 在吗");
        expect(bodies).toHaveLength(1);
        expect(adapter.sentTexts).toHaveLength(1);

        nowSec += 1;
        await send("追问一");
        expect(bodies).toHaveLength(2);
        expect(adapter.sentTexts).toHaveLength(1);

        // Same timestamp: 0s elapsed >= throttle 0 allows the next followup immediately.
        await send("追问二");
        expect(bodies).toHaveLength(3);
        expect(adapter.sentTexts).toHaveLength(2);
        expect(adapter.sentTexts[1]!.text).toBe("续聊零");
      } finally {
        await runtime.stop();
      }
    }
  }, 25_000);

  it("proactive daily_cap_per_group defaults to 200 and enforces the cap", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false,
      proactive: {
        enabled: true,
        followup_window_sec: 0,
        ambient_min_messages: 1,
        ambient_cooldown_sec: 60
      }
    });
    expect(cfg.proactive.daily_cap_per_group).toBe(200);
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const bodies: Array<Record<string, unknown>> = [];
    let nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    db.prepare(
      `INSERT INTO plugin_state (namespace, group_id, scope_key, state_json, version, updated_at, expires_at)
       VALUES ('proactive', 'G_SYNTH', 'daily:2026-12-20', '{"count":199}', 1, ?, NULL)`
    ).run(nowSec);
    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createSseTextFetch(bodies, (idx) => `插话-${idx + 1}`),
      clockSec: () => nowSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });
    await runtime.start();
    try {
      let seq = 0;
      const send = async (content: string): Promise<void> => {
        seq += 1;
        await runtime.dispatcher.dispatchEvent({
          seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "sig_member:合成群友",
          kind: "text",
          content,
          mentions: [],
          isSelf: false,
          ts: nowSec + seq,
          dedupKey: `cap200-${seq}`
        });
      };

      await send("第一条闲聊");
      expect(bodies).toHaveLength(1);
      expect(adapter.sentTexts.map((t) => t.text)).toEqual(["插话-1"]);
      expect(runtime.proactiveController.getGroupStatus("G_SYNTH", nowSec).dailyCount).toBe(200);

      nowSec += 600;
      await send("第二条闲聊");
      expect(bodies).toHaveLength(1);
      expect(adapter.sentTexts).toHaveLength(1);
    } finally {
      await runtime.stop();
    }
  }, 20_000);

  it("call-name 梨 matches mid-sentence except fruit/idiom/food compounds and stays blocked when @other", async () => {
    const dir = makeTempDir();
    const cfg = makeRuntimeConfig(dir, {
      driverMode: "mock",
      renderMode: "satori",
      scheduleEnabled: false,
      proactive: { enabled: false }
    });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    adapter.setVerifiedWxid("合成群友", "wxid_synth_member", "sig_member");
    const bodies: Array<Record<string, unknown>> = [];
    const nowSec = localHhmmToEpochSec("2026-12-20", "12:00", "Asia/Shanghai");
    const runtime = createBotRuntime(cfg, {
      db,
      adapter,
      fetchFn: createSseTextFetch(bodies, (idx) => `回复-${idx + 1}`),
      clockSec: () => nowSec,
      sleeper: async () => {},
      rng: () => 0,
      logger: QUIET_LOGGER,
      schedulerTickMs: 60_000,
      inboxPollIntervalMs: 60_000,
      pollerIdleDelayMs: 60_000
    });
    await runtime.start();
    try {
      let seq = 0;
      const send = async (content: string, mentions: string[] = []): Promise<void> => {
        seq += 1;
        await runtime.dispatcher.dispatchEvent({
          seq,
          epoch: adapter.epoch,
          groupId: "G_SYNTH",
          senderName: "合成群友",
          senderKey: "wxid_synth_member",
          senderWxid: "wxid_synth_member",
          wxidVerified: true,
          kind: "text",
          content,
          mentions,
          isSelf: false,
          ts: nowSec + seq,
          dedupKey: `li-call-${seq}`
        });
      };

      for (const content of [
        "这事梨怎么看",
        "给梨看看",
        "你觉得呢梨",
        "刚才梨说得对",
        "梨 在吗",
        "问问梨",
        "小梨",
        "梨！",
        "雪梨好甜，但梨你怎么看",
        "把梨叫来"
      ]) {
        const before = adapter.sentTexts.length;
        await send(content);
        expect(adapter.sentTexts.length, content).toBe(before + 1);
      }

      for (const content of [
        "雪梨好甜",
        "鸭梨山大",
        "梨子好吃",
        "雪梨猫呢",
        "冻梨猫",
        "凤梨猫",
        "孔融让梨",
        "买个梨吃",
        "喝冰糖雪梨",
        "梨花开了",
        "我吃梨子",
        "别卖梨了",
        "买了个梨",
        "吃了个梨",
        "切了个梨",
        "削了个梨",
        "啃了个梨",
        "雪花梨",
        "砀山梨",
        "分梨",
        "这个梨真甜",
        "把梨给我"
      ]) {
        const before = adapter.sentTexts.length;
        await send(content);
        expect(adapter.sentTexts.length, content).toBe(before);
      }

      const beforeOtherMention = adapter.sentTexts.length;
      await send("@张三 梨怎么看", ["张三"]);
      expect(adapter.sentTexts.length).toBe(beforeOtherMention);
    } finally {
      await runtime.stop();
    }
  }, 20_000);
});
