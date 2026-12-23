import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BotConfig, parseConfig } from "../src/config.js";
import type { DriverEvent } from "../src/driver/contract.js";
import { MockDriverAdapter } from "../src/driver/mock-adapter.js";
import { CircuitBreaker } from "../src/gateway/circuit-breaker.js";
import { OutboundGateway } from "../src/gateway/outbound-gateway.js";
import {
  AliasMatcher,
  MEMORY_MAX_LEN,
  MEMORY_MAX_PER_GROUP,
  OWNER_ONLY_REPLY,
  STOPWORDS,
  containsSensitive,
  createBuiltinT0Plugins,
  createChangelogPlugin,
  parseXCommand,
  verifyOwner
} from "../src/plugins/builtin/index.js";
import {
  type BotControlPort,
  type CardRendererPort,
  type PluginContext,
  type PluginManifest,
  PluginRegistry,
  textReply
} from "../src/plugins/types.js";
import { type SqliteDatabase, openDatabase } from "../src/store/db.js";
import { MemoryRepo } from "../src/store/memory-repo.js";
import { MessagesRepo } from "../src/store/messages-repo.js";

const TEST_GROUP = "group_test_1";
const OWNER_WXID = "wxid_owner_test";
const MEMBER_WXID = "wxid_member_test";
const PNG_BYTES = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01, 0x02]);
const JPEG_BYTES = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x01, 0x02]);

interface Harness {
  db: SqliteDatabase;
  config: BotConfig;
  adapter: MockDriverAdapter;
  breaker: CircuitBreaker;
  gateway: OutboundGateway;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  registry: PluginRegistry;
  control: BotControlPort;
  avatarSigs: Map<string, string>;
  ctx: PluginContext;
  setNowSec: (value: number) => void;
  setRenderer: (renderer: CardRendererPort | undefined) => void;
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

function makeConfig(overrides: Record<string, unknown> = {}): BotConfig {
  const baseBot = {
    name: "pear",
    mention_names: ["pearbot"],
    owner_wxids: [OWNER_WXID],
    allowed_groups: [TEST_GROUP],
    ...((overrides["bot"] as Record<string, unknown> | undefined) ?? {})
  };
  const ownerList = baseBot.owner_wxids as string[];
  return parseConfig({
    ...overrides,
    bot: baseBot,
    limits: {
      timezone: "Asia/Shanghai",
      min_send_gap_sec: 0,
      max_send_gap_sec: 0,
      read_delay_min_sec: 0,
      read_delay_max_sec: 0,
      per_user_cooldown_sec: 0,
      per_group_cooldown_sec: 0,
      ...((overrides["limits"] as Record<string, unknown> | undefined) ?? {})
    },
    swarm: {
      enabled: ownerList.length > 0,
      ...((overrides["swarm"] as Record<string, unknown> | undefined) ?? {})
    }
  });
}

function makeHarness(options?: {
  configOverrides?: Record<string, unknown>;
  renderer?: CardRendererPort;
  changelogPath?: string;
  nowSec?: number;
}): Harness {
  const db = openDatabase(":memory:");
  openDbs.push(db);
  const config = makeConfig(options?.configOverrides);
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
  const registry = new PluginRegistry();
  for (const plugin of createBuiltinT0Plugins(
    options?.changelogPath ? { changelogPath: options.changelogPath } : {}
  )) {
    registry.register(plugin);
  }
  let currentNow = options?.nowSec ?? 1_766_210_400; // 2025-12-20 14:00:00 +08:00
  const avatarSigs = new Map<string, string>();
  let paused = false;
  const control: BotControlPort = {
    get paused() {
      return paused;
    },
    set paused(value: boolean) {
      paused = value;
    },
    setPaused(value: boolean) {
      paused = value;
    },
    getAvatarSig(groupId: string, displayName: string) {
      return avatarSigs.get(`${groupId}\0${displayName}`) ?? "";
    }
  };
  const ctx: PluginContext = {
    config,
    adapter,
    gateway,
    messagesRepo,
    memoryRepo,
    renderer: options?.renderer,
    control,
    registry,
    nowSec: () => currentNow
  };
  return {
    db,
    config,
    adapter,
    breaker,
    gateway,
    messagesRepo,
    memoryRepo,
    registry,
    control,
    avatarSigs,
    ctx,
    setNowSec(value: number) {
      currentNow = value;
    },
    setRenderer(renderer: CardRendererPort | undefined) {
      ctx.renderer = renderer;
    }
  };
}

let eventSeq = 0;

function makeEvent(overrides: Partial<DriverEvent> = {}): DriverEvent {
  eventSeq += 1;
  const senderName = overrides.senderName ?? "member_a";
  const senderKey = overrides.senderKey ?? `sig_a:${senderName}`;
  return {
    seq: eventSeq,
    epoch: "epoch-test",
    groupId: TEST_GROUP,
    senderName,
    senderKey,
    kind: "text",
    content: "",
    mentions: [],
    isSelf: false,
    ts: 1_766_210_400,
    dedupKey: `dedup-${eventSeq}`,
    ...overrides
  };
}

async function dispatch(h: Harness, event: DriverEvent) {
  const plugin = h.registry.findMatch(event, h.ctx, "T0");
  if (!plugin) {
    return null;
  }
  return plugin.handle(event, h.ctx);
}

describe("sensitive keywords & verifyOwner", () => {
  it("detects sensitive keywords case-insensitively", () => {
    expect(containsSensitive("聊聊今天的赌博新闻")).toBe(true);
    expect(containsSensitive("普通的游戏攻略")).toBe(false);
    expect(containsSensitive("")).toBe(false);
  });

  it("fails closed when owner_wxids is empty", async () => {
    const h = makeHarness({ configOverrides: { bot: { owner_wxids: [] } } });
    const event = makeEvent({
      senderName: "owner_spoof",
      senderWxid: OWNER_WXID,
      wxidVerified: true
    });
    expect(await verifyOwner(event, h.ctx)).toBe(false);
    expect(h.adapter.verifyCalls).toHaveLength(0);
  });

  it("accepts verified owner wxid directly without profile lookup", async () => {
    const h = makeHarness();
    const event = makeEvent({
      senderName: "owner_name",
      senderWxid: OWNER_WXID,
      wxidVerified: true
    });
    expect(await verifyOwner(event, h.ctx)).toBe(true);
    expect(h.adapter.verifyCalls).toHaveLength(0);
  });

  it("verifies unverified events via adapter and rejects spoofed displayName/avatarSig/senderWxid", async () => {
    const h = makeHarness();
    h.adapter.setVerifiedWxid("real_owner", OWNER_WXID, "sig_owner");
    h.adapter.setVerifiedWxid("member_a", MEMBER_WXID, "sig_owner");

    // Spoofed unverified event claiming owner wxid and owner avatarSig.
    const spoofed = makeEvent({
      senderName: "member_a",
      avatarSig: "sig_owner",
      senderWxid: OWNER_WXID,
      wxidVerified: false
    });
    expect(await verifyOwner(spoofed, h.ctx)).toBe(false);
    expect(h.adapter.verifyCalls).toHaveLength(1);
    expect(h.adapter.verifyCalls[0]).toMatchObject({
      groupId: TEST_GROUP,
      displayName: "member_a",
      avatarSig: "sig_owner"
    });

    // Unverified event whose profile lookup resolves to owner wxid succeeds.
    const legitimate = makeEvent({
      senderName: "real_owner",
      avatarSig: "sig_owner",
      wxidVerified: false
    });
    expect(await verifyOwner(legitimate, h.ctx)).toBe(true);
    expect(h.adapter.verifyCalls).toHaveLength(2);

    // Adapter error fails closed.
    const spy = vi.spyOn(h.adapter, "verifySender").mockRejectedValueOnce(new Error("timeout"));
    expect(await verifyOwner(makeEvent({ senderName: "real_owner" }), h.ctx)).toBe(false);
    spy.mockRestore();
  });
});

describe("T0 admin commands (/暂停, /恢复, /状态)", () => {
  it("rejects non-owners and allows verified owners to pause, resume, and inspect status", async () => {
    const h = makeHarness();
    const nonOwner = makeEvent({
      content: "/暂停",
      senderWxid: MEMBER_WXID,
      wxidVerified: true
    });
    expect(await dispatch(h, nonOwner)).toEqual({ kind: "text", text: OWNER_ONLY_REPLY });
    expect(h.control.paused).toBe(false);

    const ownerPause = makeEvent({
      content: "/暂停\n引用\n旧消息",
      senderWxid: OWNER_WXID,
      wxidVerified: true
    });
    expect(await dispatch(h, ownerPause)).toEqual({ kind: "text", text: "已暂停自动回复。" });
    expect(h.control.paused).toBe(true);

    await h.gateway.sendText(TEST_GROUP, "hello");
    h.breaker.trip("risk:captcha");

    const ownerStatusPaused = makeEvent({
      content: "/状态",
      senderWxid: OWNER_WXID,
      wxidVerified: true
    });
    expect(await dispatch(h, ownerStatusPaused)).toEqual({
      kind: "text",
      text: "状态：已暂停 | 已发送 1 条 | 失败 0 条 | 熔断：开启"
    });

    const ownerResume = makeEvent({
      content: "/恢复",
      senderWxid: OWNER_WXID,
      wxidVerified: true
    });
    expect(await dispatch(h, ownerResume)).toEqual({ kind: "text", text: "已恢复自动回复。" });
    expect(h.control.paused).toBe(false);

    h.breaker.reset();
    const ownerStatusRunning = makeEvent({
      content: "/状态",
      senderWxid: OWNER_WXID,
      wxidVerified: true
    });
    expect(await dispatch(h, ownerStatusRunning)).toEqual({
      kind: "text",
      text: "状态：运行中 | 已发送 1 条 | 失败 0 条 | 熔断：关闭"
    });
  });
});

describe("T0 memory commands (/记住, /记忆, /忘掉)", () => {
  it("enforces owner auth, grapheme length <= 120, sensitive filter, cap 60, tombstone, and owner override", async () => {
    const h = makeHarness();
    const owner = { senderKey: OWNER_WXID, senderWxid: OWNER_WXID, wxidVerified: true as const };

    expect(
      await dispatch(h, makeEvent({ content: "/记住 测试", senderWxid: MEMBER_WXID, wxidVerified: true }))
    ).toEqual({ kind: "text", text: OWNER_ONLY_REPLY });

    expect(await dispatch(h, makeEvent({ content: "/记住", ...owner }))).toEqual({
      kind: "text",
      text: "用法：/记住 事实（最多120字）"
    });
    expect(await dispatch(h, makeEvent({ content: "/记忆", ...owner }))).toEqual({
      kind: "text",
      text: "目前还没记住什么长期记忆，发 /记住 内容 来让我记。"
    });
    expect(await dispatch(h, makeEvent({ content: "/忘掉", ...owner }))).toEqual({
      kind: "text",
      text: "用法：/忘掉 编号或关键词"
    });

    // Multi-codepoint family emoji counts as 1 grapheme cluster.
    const exact120 = "👨‍👩‍👧‍👦".repeat(MEMORY_MAX_LEN);
    expect(await dispatch(h, makeEvent({ content: `/记住 ${exact120}`, ...owner }))).toEqual({
      kind: "text",
      text: `记住了：${exact120}`
    });
    const over120 = "字".repeat(MEMORY_MAX_LEN + 1);
    expect(await dispatch(h, makeEvent({ content: `/记住 ${over120}`, ...owner }))).toEqual({
      kind: "text",
      text: `太长了，最多记住${MEMORY_MAX_LEN}个字。`
    });
    expect(await dispatch(h, makeEvent({ content: "/记住 这里讨论赌博", ...owner }))).toEqual({
      kind: "text",
      text: "这个内容不适合记下来。"
    });

    // Forget index 1 (the 120-emoji memory) and add a named fact.
    expect(await dispatch(h, makeEvent({ content: "/忘掉 1", ...owner }))).toEqual({
      kind: "text",
      text: "忘掉了"
    });
    expect(h.memoryRepo.isTombstoned(TEST_GROUP, exact120, h.ctx.nowSec() + 365 * 86400)).toBe(true);

    // Owner /记住 overrides tombstone cleanly.
    const fact = "每周五晚上九点开黑";
    expect(await dispatch(h, makeEvent({ content: `/记住 ${fact}`, ...owner }))).toEqual({
      kind: "text",
      text: `记住了：${fact}`
    });
    expect(await dispatch(h, makeEvent({ content: "/记忆", ...owner }))).toEqual({
      kind: "text",
      text: `1. ${fact}`
    });
    expect(await dispatch(h, makeEvent({ content: "/忘掉 不存在", ...owner }))).toEqual({
      kind: "text",
      text: "没找到这条记忆"
    });
    expect(await dispatch(h, makeEvent({ content: "/忘掉 开黑", ...owner }))).toEqual({
      kind: "text",
      text: "忘掉了"
    });
    // Permanent owner tombstone blocks resurrection even 10 years later.
    expect(h.memoryRepo.isTombstoned(TEST_GROUP, fact, h.ctx.nowSec() + 10 * 365 * 86400)).toBe(true);
    // Owner explicitly re-remembering overrides the tombstone.
    expect(await dispatch(h, makeEvent({ content: `/记住 ${fact}`, ...owner }))).toEqual({
      kind: "text",
      text: `记住了：${fact}`
    });
    expect(h.memoryRepo.isTombstoned(TEST_GROUP, fact, h.ctx.nowSec())).toBe(false);

    // Fill up to MEMORY_MAX_PER_GROUP (60) and confirm 61st is rejected.
    for (let i = 2; i <= MEMORY_MAX_PER_GROUP; i += 1) {
      expect(await dispatch(h, makeEvent({ content: `/记住 事实编号${i}`, ...owner }))).toEqual({
        kind: "text",
        text: `记住了：事实编号${i}`
      });
    }
    expect(await dispatch(h, makeEvent({ content: "/记住 超出上限", ...owner }))).toEqual({
      kind: "text",
      text: `群里最多记住${MEMORY_MAX_PER_GROUP}条长期记忆，先用 /忘掉 删掉旧的吧。`
    });
  });
});

describe("T0 alias commands (/别名) & AliasMatcher", () => {
  it("rejects stopwords, dynamic reservedAliases, conflicts, member names, and enforces timezone daily cap", async () => {
    const h = makeHarness({
      configOverrides: {
        alias: {
          min_len: 2,
          max_len: 8,
          per_user_daily: 2,
          per_group_max: 10
        }
      }
    });
    expect(STOPWORDS.size).toBeGreaterThan(300);

    // Register an extra plugin to verify dynamic reservedAliases merge.
    const extraPlugin: PluginManifest = {
      name: "custom_tool",
      command: "/自定义",
      usage: "/自定义",
      description: "测试动态保留词",
      lane: "T0",
      order: 90,
      reservedAliases: ["星辰助手"],
      match: () => false,
      handle: async () => textReply("ok")
    };
    h.registry.register(extraPlugin);

    // Record an existing group member (within max_len=8 so collision check runs).
    h.messagesRepo.insertMessage({
      groupId: TEST_GROUP,
      senderKey: "sig_m:mem_a",
      senderName: "mem_a",
      content: "hi",
      ts: h.ctx.nowSec()
    });

    expect(await dispatch(h, makeEvent({ content: "/别名" }))).toEqual({
      kind: "text",
      text: "用法：/别名 添加 词 / 删除 词 / 列表"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 a" }))).toEqual({
      kind: "text",
      text: "别名长度需要在 2 到 8 个字之间。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 一二三四五六七八九" }))).toEqual({
      kind: "text",
      text: "别名长度需要在 2 到 8 个字之间。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 你好" }))).toEqual({
      kind: "text",
      text: "这个名字太常见，容易误触发，换一个吧。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 ok" }))).toEqual({
      kind: "text",
      text: "这个名字太常见，容易误触发，换一个吧。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 星辰助手" }))).toEqual({
      kind: "text",
      text: "这个名字和已有指令或机器人重名了。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 pearbot" }))).toEqual({
      kind: "text",
      text: "这个名字和已有指令或机器人重名了。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 12345" }))).toEqual({
      kind: "text",
      text: "别名不能是纯数字、符号或表情。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 /bad" }))).toEqual({
      kind: "text",
      text: "别名不能以 / 或 @ 开头。"
    });
    expect(await dispatch(h, makeEvent({ content: "/别名 添加 mem_a" }))).toEqual({
      kind: "text",
      text: "这个名字和已有指令或群友重名了。"
    });

    // Timezone daily cap: 2025-12-19T15:59:59Z is 2025-12-19 23:59:59 in Asia/Shanghai (previous day).
    const beforeCstMidnight = Math.floor(Date.parse("2025-12-19T15:59:59Z") / 1000);
    const afterCstMidnight = Math.floor(Date.parse("2025-12-19T16:00:05Z") / 1000);

    h.setNowSec(beforeCstMidnight);
    expect(
      await dispatch(h, makeEvent({ senderKey: "user_a", content: "/别名 添加 昨夜梨子" }))
    ).toEqual({
      kind: "text",
      text: "可以，以后你喊「昨夜梨子」我就应。我本体还是pear。"
    });

    // After CST midnight (still Dec 19 in UTC!), daily quota resets cleanly.
    h.setNowSec(afterCstMidnight);
    expect(
      await dispatch(h, makeEvent({ senderKey: "user_a", content: "/别名 添加 澄o宝宝" }))
    ).toEqual({
      kind: "text",
      text: "可以，以后你喊「澄o宝宝」我就应。我本体还是pear。"
    });
    expect(
      await dispatch(h, makeEvent({ senderKey: "user_a", content: "/别名 添加 第二昵称" }))
    ).toEqual({
      kind: "text",
      text: "可以，以后你喊「第二昵称」我就应。我本体还是pear。"
    });
    // 3rd alias on the same CST day hits per_user_daily=2.
    expect(
      await dispatch(h, makeEvent({ senderKey: "user_a", content: "/别名 添加 第三昵称" }))
    ).toEqual({
      kind: "text",
      text: "今天注册的别名太多了，明天再试。"
    });
    // Another user cannot register an already-taken alias.
    expect(
      await dispatch(h, makeEvent({ senderKey: "user_b", content: "/别名 添加 澄o宝宝" }))
    ).toEqual({
      kind: "text",
      text: "这个别名已经被占用了。"
    });

    expect(await dispatch(h, makeEvent({ senderKey: "user_a", content: "/别名 列表" }))).toEqual({
      kind: "text",
      text: "可用别名：昨夜梨子、澄o宝宝、第二昵称"
    });
    expect(
      await dispatch(h, makeEvent({ senderKey: "user_b", content: "/别名 删除 澄o宝宝" }))
    ).toEqual({
      kind: "text",
      text: "没找到这个别名。"
    });
    expect(
      await dispatch(h, makeEvent({ senderKey: "user_a", content: "/别名 删除 第二昵称" }))
    ).toEqual({
      kind: "text",
      text: "已删除别名「第二昵称」。"
    });
  });

  it("enforces AliasMatcher word boundary and per-(groupId, alias) cooldown", () => {
    const h = makeHarness();
    h.messagesRepo.addAlias(TEST_GROUP, "user_a", "澄o宝宝", "澄o宝宝", "user", h.ctx.nowSec());

    let clock = 100;
    const matcher = new AliasMatcher({ cooldownSec: 25, clockSec: () => clock });

    // Boundary check: trailing CJK / alphanumeric must NOT trigger.
    expect(
      matcher.match(makeEvent({ senderKey: "user_a", content: "澄o宝宝们 今天好" }), h.ctx)
    ).toBeNull();
    expect(
      matcher.match(makeEvent({ senderKey: "user_a", content: "澄o宝宝2" }), h.ctx)
    ).toBeNull();
    // Slash commands never trigger aliases.
    expect(
      matcher.match(makeEvent({ senderKey: "user_a", content: "/澄o宝宝" }), h.ctx)
    ).toBeNull();

    // Exact match with punctuation triggers cleanly.
    const hit1 = matcher.match(
      makeEvent({ senderKey: "user_a", content: "@澄o 宝宝，晚饭吃啥" }),
      h.ctx
    );
    expect(hit1?.alias.alias).toBe("澄o宝宝");
    expect(hit1?.question).toBe("，晚饭吃啥");

    // Cooldown suppresses repeated triggers until 25s elapses.
    clock = 120;
    expect(
      matcher.match(makeEvent({ senderKey: "user_a", content: "澄o宝宝 在吗" }), h.ctx)
    ).toBeNull();

    clock = 125;
    const hit2 = matcher.match(makeEvent({ senderKey: "user_a", content: "澄o宝宝" }), h.ctx);
    expect(hit2?.question).toBe("你好");
  });
});

describe("T0 fork (@群友 /x) and /forkrank", () => {
  it("parses structured and manual /x commands and ignores non-/x messages", () => {
    expect(parseXCommand("今天天气不错", [], ["pear"])).toEqual({
      isX: false,
      target: null,
      structured: false,
      reason: ""
    });
    expect(parseXCommand("@member_b\u2005/x 刷屏太猛", ["member_b"], ["pear"])).toEqual({
      isX: true,
      target: "member_b",
      structured: true,
      reason: "刷屏太猛"
    });
    expect(parseXCommand("@pear @member_b /x 迟到", ["pear", "member_b"], ["pear"])).toEqual({
      isX: true,
      target: "member_b",
      structured: true,
      reason: "迟到"
    });
    expect(parseXCommand("@member_b /x\n引用\n@member_c /x 干扰", [], ["pear"])).toEqual({
      isX: true,
      target: "member_b",
      structured: false,
      reason: ""
    });
  });

  it("validates targets, cooldowns, avatar data URI, card render, and plain-text fallback", async () => {
    const h = makeHarness({
      configOverrides: {
        fork: {
          pair_cooldown_sec: 300,
          user_cooldown_sec: 10,
          group_cooldown_sec: 3
        }
      }
    });
    h.messagesRepo.insertMessage({
      groupId: TEST_GROUP,
      senderKey: "sig_b:member_b",
      senderName: "member_b",
      content: "hello",
      ts: h.ctx.nowSec()
    });
    h.messagesRepo.insertMessage({
      groupId: TEST_GROUP,
      senderKey: "sig_c:member_c",
      senderName: "member_c",
      content: "hello",
      ts: h.ctx.nowSec()
    });

    expect(await dispatch(h, makeEvent({ content: "/x" }))).toEqual({
      kind: "text",
      text: "要叉谁？@一下群友，比如 @张三 /x 理由"
    });
    expect(await dispatch(h, makeEvent({ content: "@所有人 /x", mentions: ["所有人"] }))).toEqual({
      kind: "text",
      text: "不能叉所有人。"
    });
    expect(await dispatch(h, makeEvent({ content: "@pear /x", mentions: ["pear"] }))).toEqual({
      kind: "text",
      text: "不能叉机器人自己。"
    });
    expect(
      await dispatch(h, makeEvent({ senderName: "member_a", content: "@member_a /x" }))
    ).toEqual({
      kind: "text",
      text: "不能叉自己哦。"
    });
    expect(await dispatch(h, makeEvent({ content: "@ghost_user /x" }))).toEqual({
      kind: "text",
      text: "没找到这位群友。"
    });

    // Empty forkrank.
    expect(await dispatch(h, makeEvent({ content: "/forkrank" }))).toEqual({
      kind: "text",
      text: "本群还没人上过榜。"
    });

    // Plain-text fallback for manual known mention + >20-grapheme reason truncation.
    const longReason = "太吵了".repeat(10);
    const textForkReply = await dispatch(
      h,
      makeEvent({ senderName: "member_a", senderKey: "user_a", content: `@member_b /x ${longReason}` })
    );
    expect(textForkReply?.kind).toBe("text");
    if (textForkReply?.kind === "text") {
      expect(textForkReply.text).toContain("member_a 把 @member_b 叉出去了");
      expect(textForkReply.text).toContain("…");
    }

    // Cooldowns: pair, user, group all suppress.
    expect(
      await dispatch(
        h,
        makeEvent({ senderName: "member_a", senderKey: "user_a", content: "@member_b /x again" })
      )
    ).toBeNull();
    h.setNowSec(h.ctx.nowSec() + 5);
    expect(
      await dispatch(
        h,
        makeEvent({ senderName: "member_a", senderKey: "user_a", content: "@member_c /x user_cd" })
      )
    ).toBeNull();
    h.setNowSec(h.ctx.nowSec() + 10);
    // Group cooldown test: immediately trigger another user within 3s.
    expect(
      await dispatch(
        h,
        makeEvent({ senderName: "member_c", senderKey: "user_c", content: "@member_b /x ok" })
      )
    ).not.toBeNull();
    expect(
      await dispatch(
        h,
        makeEvent({ senderName: "member_a", senderKey: "user_a", content: "@member_c /x grp_cd" })
      )
    ).toBeNull();

    // Advance past all cooldowns and verify renderer card mode with JPEG avatar.
    h.setNowSec(h.ctx.nowSec() + 400);
    h.avatarSigs.set(`${TEST_GROUP}\0member_new`, "sig_new");
    h.adapter.setAvatar("member_new", JPEG_BYTES, "sig_new");
    const renderCalls: Array<{ template: string; payload: Record<string, unknown> }> = [];
    const renderer: CardRendererPort = {
      async render(template, payload) {
        renderCalls.push({ template, payload });
        return PNG_BYTES;
      }
    };
    h.setRenderer(renderer);

    const cardForkReply = await dispatch(
      h,
      makeEvent({
        senderName: "member_a",
        senderKey: "user_a",
        content: "@member_new /x 摸鱼",
        mentions: ["member_new"]
      })
    );
    expect(cardForkReply).toEqual({ kind: "image", png: PNG_BYTES });
    expect(renderCalls[0]?.template).toBe("fork");
    expect(renderCalls[0]?.payload["avatar_data_uri"]).toBe(
      `data:image/jpeg;base64,${JPEG_BYTES.toString("base64")}`
    );

    // /forkrank card render mode.
    const cardRankReply = await dispatch(
      h,
      makeEvent({ content: "/forkrank", groupName: "测试小群" })
    );
    expect(cardRankReply).toEqual({ kind: "image", png: PNG_BYTES });
    expect(renderCalls[1]?.template).toBe("forkrank");
    expect(renderCalls[1]?.payload["group_name"]).toBe("测试小群");
    expect((renderCalls[1]?.payload["entries"] as unknown[]).length).toBe(2);

    // /forkrank plain-text fallback.
    h.setRenderer(undefined);
    const textRankReply = await dispatch(
      h,
      makeEvent({ content: "/forkrank", groupName: "测试小群" })
    );
    expect(textRankReply?.kind).toBe("text");
    if (textRankReply?.kind === "text") {
      expect(textRankReply.text).toContain("测试小群 叉榜");
      expect(textRankReply.text).toContain("1. member_b - 2次");
      expect(textRankReply.text).toContain("2. member_new - 1次");
    }
  });
});

describe("T0 /help and /更新日志", () => {
  it("lists only non-admin visible plugins dynamically with card render and plain-text fallback", async () => {
    const h = makeHarness();
    const renderCalls: Array<{ template: string; payload: Record<string, unknown> }> = [];

    const textHelp = await dispatch(h, makeEvent({ content: "/help" }));
    expect(textHelp?.kind).toBe("text");
    if (textHelp?.kind === "text") {
      expect(textHelp.text).toContain("@群友 /x");
      expect(textHelp.text).toContain("/forkrank");
      expect(textHelp.text).toContain("/更新日志");
      expect(textHelp.text).toContain("/help");
      expect(textHelp.text).not.toContain("/暂停");
      expect(textHelp.text).not.toContain("/记住");
      expect(textHelp.text).not.toContain("/别名");
    }

    h.setRenderer({
      async render(template, payload) {
        renderCalls.push({ template, payload });
        return PNG_BYTES;
      }
    });
    const cardHelp = await dispatch(h, makeEvent({ content: "/help" }));
    expect(cardHelp).toEqual({ kind: "image", png: PNG_BYTES });
    expect(renderCalls[0]?.template).toBe("help");
    const items = renderCalls[0]?.payload["items"] as Array<{ name: string }>;
    expect(items.map((item) => item.name)).toEqual(["fork", "forkrank", "changelog", "help"]);
  });

  it("reads real changelog.yaml, handles missing file, and supports card & plain-text replies", async () => {
    const h = makeHarness();
    const textReplyResult = await dispatch(h, makeEvent({ content: "/更新日志" }));
    expect(textReplyResult?.kind).toBe("text");
    if (textReplyResult?.kind === "text") {
      expect(textReplyResult.text).toContain("v2.0.0-alpha.0");
      expect(textReplyResult.text).toContain("TypeScript v2 重构启动");
    }

    const renderCalls: Array<{ template: string; payload: Record<string, unknown> }> = [];
    h.setRenderer({
      async render(template, payload) {
        renderCalls.push({ template, payload });
        return PNG_BYTES;
      }
    });
    const cardReplyResult = await dispatch(h, makeEvent({ content: "/更新日志" }));
    expect(cardReplyResult).toEqual({ kind: "image", png: PNG_BYTES });
    expect(renderCalls[0]?.template).toBe("changelog");
    expect((renderCalls[0]?.payload["versions"] as unknown[]).length).toBeGreaterThan(0);

    // Missing file fallback.
    const tmpDir = mkdtempSync(join(tmpdir(), "wgb-changelog-"));
    tempDirs.push(tmpDir);
    const missingPlugin = createChangelogPlugin(join(tmpDir, "missing.yaml"));
    expect(await missingPlugin.handle(makeEvent({ content: "/更新日志" }), h.ctx)).toEqual({
      kind: "text",
      text: "暂时还没有更新记录。"
    });
  });
});
