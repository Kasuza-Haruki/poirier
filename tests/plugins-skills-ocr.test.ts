import {
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  symlinkSync,
  writeFileSync
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import type { DriverEvent, TransportAdapter } from "../src/driver/contract.js";
import type { OutboundGateway } from "../src/gateway/outbound-gateway.js";
import { MagpieLlmClient } from "../src/llm/client.js";
import { splitGraphemes } from "../src/llm/text.js";
import {
  AVATAR_SIG_CACHE_MAX,
  OCR_BACKFILL_WINDOW_SEC,
  OCR_FAIL_COOLDOWN_SEC,
  OcrWorker,
  RENAME_OCR_COOLDOWN_SEC,
  cleanOcrNickname
} from "../src/pipeline/ocr-worker.js";
import { assertValidPluginManifest, loadPluginsFromDir } from "../src/plugins/loader.js";
import {
  PluginRegistry,
  imageReply,
  textReply,
  type BotControlPort,
  type PluginContext,
  type PluginManifest
} from "../src/plugins/types.js";
import { MAX_SKILL_BYTES, SkillRegistry } from "../src/skills/loader.js";
import type { MemoryRepo } from "../src/store/memory-repo.js";
import type { MessagesRepo } from "../src/store/messages-repo.js";

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

function makeEvent(overrides: Partial<DriverEvent> = {}): DriverEvent {
  return {
    seq: 1,
    epoch: "ep-test",
    groupId: "test_group",
    senderName: "member_a",
    senderKey: "sender_key_a",
    kind: "text",
    content: "hello",
    mentions: [],
    isSelf: false,
    ts: 1_700_000_000,
    dedupKey: "test_group|member_a|1",
    ...overrides
  };
}

function makeTestConfig() {
  return parseConfig({
    bot: {
      owner_wxids: ["wxid_test_owner"],
      allowed_groups: ["test_group"]
    }
  });
}

function makePluginContext(registry: PluginRegistry): PluginContext {
  const control: BotControlPort = {
    paused: false,
    setPaused(paused: boolean) {
      this.paused = paused;
    },
    getAvatarSig: () => ""
  };
  return {
    config: makeTestConfig(),
    adapter: {} as TransportAdapter,
    gateway: {} as OutboundGateway,
    messagesRepo: {} as MessagesRepo,
    memoryRepo: {} as MemoryRepo,
    control,
    registry,
    nowSec: () => 1_700_000_000
  };
}

function makeManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    name: "sample",
    command: "/sample",
    usage: "/sample",
    description: "Sample plugin",
    lane: "T0",
    order: 10,
    match: () => false,
    handle: async () => textReply("ok"),
    ...overrides
  };
}

function makeMockJsonResponse(content: string): Response {
  return new Response(
    JSON.stringify({
      id: "chatcmpl-test",
      choices: [{ message: { role: "assistant", content }, finish_reason: "stop" }],
      usage: { prompt_tokens: 10, completion_tokens: 5, total_tokens: 15 }
    }),
    { status: 200, headers: { "Content-Type": "application/json" } }
  );
}

describe("PluginRegistry", () => {
  it("builds text and image replies cleanly", () => {
    expect(textReply("hi")).toEqual({ kind: "text", text: "hi" });
    expect(textReply("hi", ["member_a"])).toEqual({
      kind: "text",
      text: "hi",
      mentionNames: ["member_a"]
    });
    const png = Buffer.from([1, 2, 3]);
    expect(imageReply(png)).toEqual({ kind: "image", png });
    expect(imageReply(png, "cap")).toEqual({ kind: "image", png, caption: "cap" });
  });

  it("sorts by order ASC then name ASC and rejects duplicates or blanks", () => {
    const registry = new PluginRegistry();
    registry.register(makeManifest({ name: "zeta", order: 20 }));
    registry.register(makeManifest({ name: "beta", order: 10 }));
    registry.register(makeManifest({ name: "alpha", order: 10 }));

    expect(registry.plugins().map((p) => p.name)).toEqual(["alpha", "beta", "zeta"]);
    expect(() => registry.register(makeManifest({ name: "alpha" }))).toThrow(/Duplicate/);
    expect(() => registry.register(makeManifest({ name: "   " }))).toThrow(/name/);
    expect(() => registry.register(makeManifest({ name: "bad_cmd", command: " " }))).toThrow(
      /command/
    );
  });

  it("filters helpPlugins and normalizes reservedAliases", () => {
    const registry = new PluginRegistry();
    registry.register(
      makeManifest({
        name: "public",
        reservedAliases: ["  @Foo   Bar ", "@@BAZ", "   ", "Alpha"]
      })
    );
    registry.register(makeManifest({ name: "admin", adminOnly: true }));
    registry.register(makeManifest({ name: "hidden", showInHelp: false }));

    expect(registry.helpPlugins().map((p) => p.name)).toEqual(["public"]);
    expect([...registry.reservedAliases()].sort()).toEqual(["alpha", "baz", "foo bar"]);
  });

  it("matches by lane order and executes setupAll/closeAll lifecycle", async () => {
    const calls: string[] = [];
    const registry = new PluginRegistry();
    const ctx = makePluginContext(registry);

    registry.register(
      makeManifest({
        name: "second",
        lane: "T1",
        order: 20,
        match: (e) => e.content === "go",
        setup: () => {
          calls.push("setup:second");
        },
        close: () => {
          calls.push("close:second");
          throw new Error("close-err-2");
        }
      })
    );
    registry.register(
      makeManifest({
        name: "first",
        lane: "T0",
        order: 10,
        match: (e) => e.content === "go",
        setup: () => {
          calls.push("setup:first");
        },
        close: () => {
          calls.push("close:first");
          throw new Error("close-err-1");
        }
      })
    );

    const event = makeEvent({ content: "go" });
    expect(registry.findMatch(event, ctx)?.name).toBe("first");
    expect(registry.findMatch(event, ctx, "T1")?.name).toBe("second");
    expect(registry.findMatch(event, ctx, "T2")).toBeNull();

    await registry.setupAll(ctx);
    await expect(registry.closeAll()).rejects.toThrow(AggregateError);
    expect(calls).toEqual(["setup:first", "setup:second", "close:second", "close:first"]);
  });
});

describe("loadPluginsFromDir", () => {
  it("loads default, named plugin, and subdir plugins while skipping non-plugins", async () => {
    const dir = makeTempDir("bot-plugins-");
    writeFileSync(
      join(dir, "a-default.js"),
      `export default {
        name: "def-plugin",
        command: "/def",
        usage: "/def",
        description: "Default export",
        lane: "T0",
        order: 30,
        match: () => false,
        handle: async () => null
      };\n`
    );
    writeFileSync(
      join(dir, "b-named.mjs"),
      `export const plugin = {
        name: "named-plugin",
        command: "/named",
        usage: "/named",
        description: "Named export",
        lane: "T1",
        order: 10,
        reservedAliases: [" @Help "],
        match: () => false,
        handle: async () => null
      };\n`
    );
    const sub = join(dir, "c-pack");
    mkdirSync(sub);
    writeFileSync(
      join(sub, "index.mjs"),
      `export const plugins = [{
        name: "pack-plugin",
        command: "/pack",
        usage: "/pack",
        description: "Pack export",
        lane: "T2",
        order: 20,
        match: () => false,
        handle: async () => null
      }];\n`
    );
    mkdirSync(join(dir, "empty-subdir"));
    writeFileSync(join(dir, ".hidden.js"), "export default null;\n");
    writeFileSync(join(dir, "skip.test.js"), "export default null;\n");
    writeFileSync(join(dir, "types.d.ts"), "export const x: number;\n");

    const loaded = await loadPluginsFromDir(dir);
    expect(loaded.map((p) => p.name)).toEqual(["named-plugin", "pack-plugin", "def-plugin"]);
  });

  it("rejects invalid plugin manifests fail-closed", async () => {
    expect(() => assertValidPluginManifest(null)).toThrow(/object/);
    expect(() =>
      assertValidPluginManifest(makeManifest({ lane: "T9" as PluginManifest["lane"] }))
    ).toThrow(/lane/);
    expect(() => assertValidPluginManifest(makeManifest({ order: Number.NaN }))).toThrow(/order/);

    const dir = makeTempDir("bot-plugins-bad-");
    writeFileSync(
      join(dir, "valid.mjs"),
      `export default {
        name: "ok-plugin",
        command: "/ok",
        usage: "/ok",
        description: "Valid",
        lane: "T0",
        order: 1,
        match: () => false,
        handle: async () => null
      };\n`
    );
    writeFileSync(
      join(dir, "broken.mjs"),
      `export default {
        name: "bad-plugin",
        command: "/bad",
        usage: "/bad",
        description: "Missing handle",
        lane: "T0",
        order: 2,
        match: () => false
      };\n`
    );

    await expect(loadPluginsFromDir(dir)).rejects.toThrow(/handle/);
  });
});

describe("SkillRegistry", () => {
  it("loads the real starter skill skills/group-chat/SKILL.md", () => {
    const skillsRoot = resolve(process.cwd(), "skills");
    const registry = new SkillRegistry(skillsRoot).load();
    const list = registry.listSkills();

    expect(list.some((s) => s.name === "group-chat")).toBe(true);
    expect(list.find((s) => s.name === "group-chat")?.relativePath).toBe("group-chat/SKILL.md");
    expect(registry.buildIndexPrompt()).toContain("group-chat");
    const content = registry.readSkill("group-chat");
    expect(content).toContain("name: group-chat");
    expect(content).toContain("梨🐱");
  });

  it("handles progressive index, reload, duplicate/frontmatter errors, size cap, and containment", () => {
    const root = makeTempDir("bot-skills-");
    const outside = makeTempDir("bot-skills-outside-");
    const secretFile = join(outside, "SKILL.md");
    writeFileSync(
      secretFile,
      "---\nname: escape\ndescription: Outside secret\n---\nDO_NOT_READ\n",
      "utf8"
    );

    const alphaDir = join(root, "nested", "alpha");
    mkdirSync(alphaDir, { recursive: true });
    writeFileSync(
      join(alphaDir, "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Alpha helper\n---\nAlpha body\n",
      "utf8"
    );

    const registry = new SkillRegistry(root).load();
    expect(registry.listSkills()).toEqual([
      {
        name: "alpha-skill",
        description: "Alpha helper",
        relativePath: "nested/alpha/SKILL.md"
      }
    ]);
    expect(registry.readSkill("alpha-skill")).toContain("Alpha body");
    expect(() => registry.readSkill("../escape")).toThrow(/Invalid skill name/);
    expect(() => registry.readSkill("nested/alpha")).toThrow(/Invalid skill name/);
    expect(() => registry.readSkill("missing-skill")).toThrow(/Unknown skill/);

    // Reload picks up new valid skill
    const betaDir = join(root, "beta");
    mkdirSync(betaDir);
    writeFileSync(
      join(betaDir, "SKILL.md"),
      "---\nname: beta_skill\ndescription: Beta helper\n---\nBeta body\n",
      "utf8"
    );
    registry.reload();
    expect(registry.listSkills().map((s) => s.name)).toEqual(["alpha-skill", "beta_skill"]);

    // Duplicate name fails reload without corrupting prior state
    const dupDir = join(root, "dup");
    mkdirSync(dupDir);
    writeFileSync(
      join(dupDir, "SKILL.md"),
      "---\nname: alpha-skill\ndescription: Dup\n---\nDup body\n",
      "utf8"
    );
    expect(() => registry.reload()).toThrow(/Duplicate skill name/);
    expect(registry.listSkills().map((s) => s.name)).toEqual(["alpha-skill", "beta_skill"]);
    rmSync(dupDir, { recursive: true, force: true });

    // Oversized SKILL.md rejected (> 64 KiB)
    const bigDir = join(root, "big");
    mkdirSync(bigDir);
    const bigBody = "x".repeat(MAX_SKILL_BYTES + 10);
    writeFileSync(
      join(bigDir, "SKILL.md"),
      `---\nname: big-skill\ndescription: Too large\n---\n${bigBody}`,
      "utf8"
    );
    expect(() => registry.reload()).toThrow(/byte limit/);
    rmSync(bigDir, { recursive: true, force: true });

    // Symlink/junction escape rejected at load time (and post-load TOCTOU swap rejected in readSkill)
    const escapeLink = join(root, "escape");
    const linkType = process.platform === "win32" ? "junction" : "dir";
    symlinkSync(outside, escapeLink, linkType);
    expect(() => new SkillRegistry(root).load()).toThrow(/escapes root/);

    // Post-load TOCTOU swap: replace beta dir with link pointing outside root
    rmSync(escapeLink, { recursive: true, force: true });
    registry.reload();
    const betaFile = join(betaDir, "SKILL.md");
    const betaBackup = readFileSync(betaFile, "utf8");
    rmSync(betaDir, { recursive: true, force: true });
    symlinkSync(outside, betaDir, linkType);
    expect(() => registry.readSkill("beta_skill")).toThrow(/escapes root/);
    rmSync(betaDir, { recursive: true, force: true });
    mkdirSync(betaDir);
    writeFileSync(betaFile, betaBackup, "utf8");
  });

  it("rejects invalid frontmatter name and missing description", () => {
    const root = makeTempDir("bot-skills-invalid-");
    const badNameDir = join(root, "bad");
    mkdirSync(badNameDir);
    writeFileSync(
      join(badNameDir, "SKILL.md"),
      "---\nname: BadName\ndescription: Uppercase disallowed\n---\nBody\n",
      "utf8"
    );
    expect(() => new SkillRegistry(root).load()).toThrow(/Invalid skill name/);

    writeFileSync(
      join(badNameDir, "SKILL.md"),
      "---\nname: ok-name\ndescription: '   '\n---\nBody\n",
      "utf8"
    );
    expect(() => new SkillRegistry(root).load()).toThrow(/Invalid skill description/);
  });
});

describe("OcrWorker", () => {
  it("cleans and validates nicknames with grapheme-safe 28 limit", () => {
    const emoji28 = "👨‍👩‍👧‍👦".repeat(28);
    expect(splitGraphemes(emoji28).length).toBe(28);
    expect(emoji28.length).toBeGreaterThan(28);
    expect(cleanOcrNickname(emoji28)).toBe(emoji28);

    const mixed28 = "测".repeat(26) + "👍🏽" + "a";
    expect(splitGraphemes(mixed28).length).toBe(28);
    expect(cleanOcrNickname(`  「${mixed28}」\nextra line`)).toBe(mixed28);

    const emoji29 = "👨‍👩‍👧‍👦".repeat(29);
    expect(cleanOcrNickname(emoji29)).toBeNull();
    expect(cleanOcrNickname("")).toBeNull();
    expect(cleanOcrNickname("   \n\t  ")).toBeNull();
    expect(cleanOcrNickname("UNKNOWN")).toBeNull();
    expect(cleanOcrNickname("unknown")).toBeNull();
    expect(cleanOcrNickname("未知")).toBeNull();
    expect(cleanOcrNickname("user: hi")).toBeNull();
    expect(cleanOcrNickname("user：hi")).toBeNull();
    expect(cleanOcrNickname("群聊(共5条)")).toBeNull();
    expect(cleanOcrNickname("群聊（共5条）")).toBeNull();
    expect(cleanOcrNickname("a>b")).toBeNull();
    expect(cleanOcrNickname("5条)")).toBeNull();
    expect(cleanOcrNickname("测试群(12)")).toBeNull();
    expect(cleanOcrNickname("测试群（3）")).toBeNull();
  });

  it("sends thinking disabled + max_tokens 128 and coalesces 3 concurrent OCR events", async () => {
    const capturedBodies: Array<Record<string, unknown>> = [];
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });

    const emoji28 = "测".repeat(27) + "👨‍👩‍👧‍👦";
    expect(splitGraphemes(emoji28).length).toBe(28);

    const fetchFn = vi.fn<typeof globalThis.fetch>(async (_input, init) => {
      const parsed = JSON.parse(String(init?.body)) as Record<string, unknown>;
      capturedBodies.push(parsed);
      await gate;
      return makeMockJsonResponse(`  "${emoji28}"\nignored  `);
    });

    const config = makeTestConfig();
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const setAvatarNickname = vi.fn();
    const backfillUnknownSender = vi.fn();
    const syncMemberWechatName = vi.fn();
    const messagesRepo = {
      getAvatarNickname: vi.fn(() => null),
      setAvatarNickname,
      backfillUnknownSender
    } as unknown as MessagesRepo;
    const memoryRepo = {
      syncMemberWechatName
    } as unknown as MemoryRepo;

    const now = 1_700_000_000;
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo,
      memoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });

    const e1 = makeEvent({
      seq: 1,
      senderName: "未知",
      avatarSig: "sig-1",
      senderNameImgB64: "iVBORw0KGgo=",
      dedupKey: "test_group|未知|1"
    });
    const e2 = makeEvent({
      seq: 2,
      senderName: "未知",
      avatarSig: "sig-1",
      senderNameImgB64: "iVBORw0KGgo=",
      dedupKey: "test_group|未知|2"
    });
    const e3 = makeEvent({
      seq: 3,
      senderName: "",
      avatarSig: "sig-1",
      senderNameImgB64: "iVBORw0KGgo=",
      dedupKey: "test_group|未知|3"
    });

    const p1 = worker.resolveEvent(e1);
    const p2 = worker.resolveEvent(e2);
    const p3 = worker.resolveEvent(e3);
    releaseFetch();
    await Promise.all([p1, p2, p3]);

    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(capturedBodies[0]?.thinking).toEqual({ type: "disabled" });
    expect(capturedBodies[0]?.max_tokens).toBe(128);
    expect(capturedBodies[0]?.temperature).toBe(0);

    expect(e1.senderName).toBe(emoji28);
    expect(e2.senderName).toBe(emoji28);
    expect(e3.senderName).toBe(emoji28);
    expect(e1.dedupKey).toBe(`test_group|${emoji28}|1`);
    expect(e2.dedupKey).toBe(`test_group|${emoji28}|2`);
    expect(e3.dedupKey).toBe(`test_group|${emoji28}|3`);

    expect(setAvatarNickname).toHaveBeenCalledTimes(1);
    expect(setAvatarNickname).toHaveBeenCalledWith("test_group", "sig-1", emoji28, "ocr", now);
    expect(backfillUnknownSender).toHaveBeenCalledTimes(1);
    expect(backfillUnknownSender).toHaveBeenCalledWith(
      "test_group",
      "sig-1",
      emoji28,
      now - OCR_BACKFILL_WINDOW_SEC
    );
    expect(worker.getAvatarSig("test_group", emoji28)).toBe("sig-1");
  });

  it("enforces failure cooldown and handles rename OCR + wxidVerified sync", async () => {
    let now = 1_700_000_000;
    const responses = ["UNKNOWN", "member_renamed", "member_again"];
    let callIdx = 0;
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => {
      const content = responses[callIdx] ?? "UNKNOWN";
      callIdx += 1;
      return makeMockJsonResponse(content);
    });

    const config = makeTestConfig();
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const cache = new Map<string, { displayName: string; source: string }>();
    const setAvatarNickname = vi.fn(
      (
        groupId: string,
        sig: string,
        displayName: string,
        source: string,
        _nowSec: number,
        _force?: boolean
      ) => {
        cache.set(`${groupId}\0${sig}`, { displayName, source });
      }
    );
    const backfillUnknownSender = vi.fn();
    const syncMemberWechatName = vi.fn();

    const messagesRepo = {
      getAvatarNickname: vi.fn((groupId: string, sig: string) => cache.get(`${groupId}\0${sig}`) ?? null),
      setAvatarNickname,
      backfillUnknownSender
    } as unknown as MessagesRepo;
    const memoryRepo = { syncMemberWechatName } as unknown as MemoryRepo;

    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo,
      memoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });

    // 1. Unknown fails -> cooldown blocks retry inside 120s
    const failEvt = makeEvent({
      senderName: "未知",
      avatarSig: "sig-fail",
      senderNameImgB64: "iVBORw0KGgo=",
      dedupKey: "test_group|未知|10"
    });
    await worker.resolveEvent(failEvt);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(failEvt.senderName).toBe("未知");

    now += OCR_FAIL_COOLDOWN_SEC - 1;
    await worker.resolveEvent(failEvt);
    expect(fetchFn).toHaveBeenCalledTimes(1);

    // 2. After cooldown expires, OCR retries and succeeds
    now += 1;
    await worker.resolveEvent(failEvt);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(failEvt.senderName).toBe("member_renamed");
    expect(failEvt.dedupKey).toBe("test_group|member_renamed|10");

    // 3. Cached ocr name differs from preview name -> rename OCR runs, forces update + sync
    const renameEvt = makeEvent({
      senderName: "member_preview_new",
      avatarSig: "sig-fail",
      senderNameImgB64: "iVBORw0KGgo=",
      dedupKey: "test_group|未知|11"
    });
    await worker.resolveEvent(renameEvt);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(renameEvt.senderName).toBe("member_again");
    expect(setAvatarNickname).toHaveBeenLastCalledWith(
      "test_group",
      "sig-fail",
      "member_again",
      "ocr",
      now,
      true
    );
    expect(syncMemberWechatName).toHaveBeenCalledWith(
      "test_group",
      "member_renamed",
      "member_again",
      now,
      "ocr_rename"
    );

    // 4. Rename cooldown blocks repeat OCR for 300s and keeps cached ocr name
    now += RENAME_OCR_COOLDOWN_SEC - 1;
    const renameBlocked = makeEvent({
      senderName: "other_preview",
      avatarSig: "sig-fail",
      senderNameImgB64: "iVBORw0KGgo="
    });
    await worker.resolveEvent(renameBlocked);
    expect(fetchFn).toHaveBeenCalledTimes(3);
    expect(renameBlocked.senderName).toBe("member_again");

    // 5. wxidVerified updates cache as verified and calls syncMemberWechatName
    const verifiedEvt = makeEvent({
      senderName: "member_verified",
      avatarSig: "sig-fail",
      wxidVerified: true
    });
    await worker.resolveEvent(verifiedEvt);
    expect(setAvatarNickname).toHaveBeenLastCalledWith(
      "test_group",
      "sig-fail",
      "member_verified",
      "verified",
      now
    );
    expect(syncMemberWechatName).toHaveBeenCalledWith(
      "test_group",
      "member_again",
      "member_verified",
      now,
      "wxid_verified"
    );
  });

  it("supports schedule/awaitIdle and bounds avatar sig LRU cache", async () => {
    const warn = vi.fn();
    const config = makeTestConfig();
    const llmClient = new MagpieLlmClient({
      config,
      apiKey: "test-key",
      fetchFn: vi.fn<typeof globalThis.fetch>(async () => {
        throw new Error("network down");
      })
    });
    const messagesRepo = {
      getAvatarNickname: vi.fn(() => null),
      setAvatarNickname: vi.fn(),
      backfillUnknownSender: vi.fn()
    } as unknown as MessagesRepo;
    const memoryRepo = { syncMemberWechatName: vi.fn() } as unknown as MemoryRepo;

    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo,
      memoryRepo,
      logger: { warn }
    });

    worker.schedule(
      makeEvent({
        senderName: "未知",
        avatarSig: "sig-sched",
        senderNameImgB64: "iVBORw0KGgo="
      })
    );
    await worker.awaitIdle();
    expect(warn).toHaveBeenCalledTimes(1);

    worker.rememberAvatarSig("test_group", "未知", "sig-ignored");
    expect(worker.getAvatarSig("test_group", "未知")).toBe("");
    for (let i = 0; i < AVATAR_SIG_CACHE_MAX + 5; i += 1) {
      worker.rememberAvatarSig("test_group", `member_${i}`, `sig_${i}`);
    }
    expect(worker.getAvatarSig("test_group", "member_0")).toBe("");
    expect(worker.getAvatarSig("test_group", `member_${AVATAR_SIG_CACHE_MAX + 4}`)).toBe(
      `sig_${AVATAR_SIG_CACHE_MAX + 4}`
    );
  });
});
