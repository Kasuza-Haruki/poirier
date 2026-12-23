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
  cleanOcrNickname,
  computeNickStripHash,
  hasSelfMentionContradiction,
  isInvalidDisplayName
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

interface NickRow {
  displayName: string;
  source: string;
  updatedAt?: number;
}

function makeNickRepoMock(initial: Array<[string, NickRow]> = []) {
  const rows = new Map<string, NickRow>(initial);
  const rank: Record<string, number> = { preview: 1, ocr: 2, nick_ocr: 2, verified: 3 };
  const writeRow = (
    groupId: string,
    sig: string,
    displayName: string,
    source: string,
    nowSec: number,
    force = false
  ): void => {
    const key = `${groupId}\0${sig}`;
    const cur = rows.get(key);
    if (cur && !force && (rank[source] ?? 0) < (rank[cur.source] ?? 0)) {
      return;
    }
    rows.set(key, { displayName, source, updatedAt: nowSec });
  };
  const setAvatarNickname = vi.fn(writeRow);
  const setNicknameByStripHash = vi.fn(
    (groupId: string, stripHash: string, displayName: string, nowSec: number, force = false) => {
      writeRow(groupId, `nick:${stripHash}`, displayName, "nick_ocr", nowSec, force);
    }
  );
  const hasOtherAvatarSigWithName = vi.fn((groupId: string, sig: string, displayName: string) =>
    [...rows.entries()].some(([key, row]) => {
      const prefix = `${groupId}\0`;
      if (!key.startsWith(prefix)) {
        return false;
      }
      const rowSig = key.slice(prefix.length);
      return rowSig !== sig && !rowSig.startsWith("nick:") && row.displayName === displayName;
    })
  );
  const getAvatarNickname = vi.fn(
    (groupId: string, sig: string) => rows.get(`${groupId}\0${sig}`) ?? null
  );
  const getNicknameByStripHash = vi.fn(
    (groupId: string, stripHash: string) => rows.get(`${groupId}\0nick:${stripHash}`) ?? null
  );
  const backfillUnknownSender = vi.fn();
  const messagesRepo = {
    getAvatarNickname,
    setAvatarNickname,
    backfillUnknownSender,
    getNicknameByStripHash,
    setNicknameByStripHash,
    hasOtherAvatarSigWithName
  } as unknown as MessagesRepo;
  return {
    rows,
    messagesRepo,
    setAvatarNickname,
    setNicknameByStripHash,
    backfillUnknownSender,
    hasOtherAvatarSigWithName,
    getNicknameByStripHash
  };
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

    // 3. Cached ocr name differs from preview name and the strip PNG changed -> rename OCR runs, forces update + sync
    const renameEvt = makeEvent({
      senderName: "member_preview_new",
      avatarSig: "sig-fail",
      senderNameImgB64: "iVBORw0KGgoAAAANSUhEUg==",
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

    // 4. Same strip PNG hash hits the strip cache with 0 LLM calls and keeps the cached ocr name
    now += RENAME_OCR_COOLDOWN_SEC - 1;
    const renameBlocked = makeEvent({
      senderName: "other_preview",
      avatarSig: "sig-fail",
      senderNameImgB64: "iVBORw0KGgoAAAANSUhEUg=="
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

  it("computes nickname-strip hashes and detects self-mention contradictions", () => {
    const raw = "iVBORw0KGgoAAAANSUhEUg==";
    const hash = computeNickStripHash(raw);
    expect(hash).toMatch(/^[0-9a-f]{16}$/);
    expect(computeNickStripHash(`data:image/png;base64,${raw}`)).toBe(hash);
    expect(computeNickStripHash(`  data:image/jpeg;base64,${raw.slice(0, 8)}\n ${raw.slice(8)} `)).toBe(
      hash
    );
    expect(computeNickStripHash("")).toBe("");
    expect(computeNickStripHash("data:image/png;base64,   ")).toBe("");

    expect(hasSelfMentionContradiction("member_a", ["@member_a"])).toBe(true);
    expect(hasSelfMentionContradiction("Member_A", [" @member_a "])).toBe(true);
    expect(hasSelfMentionContradiction("member_a", ["@\u200bmember_a"])).toBe(true);
    expect(hasSelfMentionContradiction("member_a", ["@member_b"])).toBe(false);
    expect(hasSelfMentionContradiction("", ["@member_a"])).toBe(false);
    expect(hasSelfMentionContradiction("member_a", [])).toBe(false);
    expect(hasSelfMentionContradiction("member_a")).toBe(false);

    expect(isInvalidDisplayName("未知", "test_group")).toBe(true);
    expect(isInvalidDisplayName("TEST_GROUP", "test_group")).toBe(true);
    expect(isInvalidDisplayName("member_a", "test_group")).toBe(false);
  });

  it("overrides poisoned avatar rows with strip OCR and skips unsafe cross-member renames", async () => {
    const config = makeTestConfig();
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => makeMockJsonResponse("member_a"));
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const now = 1_700_000_000;
    const raw = "iVBORw0KGgoAAAANSUhEUg==";
    const stripHash = computeNickStripHash(raw);

    // Case 1: another avatar_sig owns the poisoned old name -> skip rename sync.
    const repo1 = makeNickRepoMock([
      ["test_group\0sig_bad", { displayName: "member_b", source: "preview" }],
      ["test_group\0sig_good", { displayName: "member_b", source: "verified" }]
    ]);
    const sync1 = vi.fn();
    const worker1 = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo1.messagesRepo,
      memoryRepo: {
        syncMemberWechatName: sync1,
        listCoreMemories: vi.fn(() => [])
      } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });
    const evt1 = makeEvent({
      senderName: "未知",
      senderKey: "sig_bad:未知",
      avatarSig: "sig_bad",
      senderNameImgB64: raw,
      dedupKey: "test_group|未知|21"
    });
    await worker1.resolveEvent(evt1);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(evt1.senderName).toBe("member_a");
    expect(evt1.senderKey).toBe("sig_bad:member_a");
    expect(evt1.dedupKey).toBe("test_group|member_a|21");
    expect(repo1.setAvatarNickname).toHaveBeenLastCalledWith(
      "test_group",
      "sig_bad",
      "member_a",
      "ocr",
      now,
      true
    );
    expect(repo1.setNicknameByStripHash).toHaveBeenCalledWith(
      "test_group",
      stripHash,
      "member_a",
      now
    );
    expect(sync1).not.toHaveBeenCalled();

    // Case 2: OCR name already belongs to another member card -> skip cross-member rename sync.
    const repo2 = makeNickRepoMock([
      ["test_group\0sig_bad2", { displayName: "member_c", source: "ocr" }]
    ]);
    const sync2 = vi.fn();
    const worker2 = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo2.messagesRepo,
      memoryRepo: {
        syncMemberWechatName: sync2,
        listCoreMemories: vi.fn(() => [{ id: 1, content: "成员[member_a_card]：微信名 member_a" }])
      } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });
    const evt2 = makeEvent({
      senderName: "member_c_preview",
      senderKey: "sig_bad2:member_c_preview",
      avatarSig: "sig_bad2",
      senderNameImgB64: raw,
      dedupKey: "test_group|member_c_preview|22"
    });
    await worker2.resolveEvent(evt2);
    expect(fetchFn).toHaveBeenCalledTimes(2);
    expect(evt2.senderName).toBe("member_a");
    expect(sync2).not.toHaveBeenCalled();
  });

  it("reuses strip hash cache across sigs, missing sig, and worker restarts without new LLM calls", async () => {
    const config = makeTestConfig();
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => makeMockJsonResponse("member_a"));
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const now = 1_700_000_000;
    const raw = "iVBORw0KGgoAAAANSUhEUg==";
    const stripHash = computeNickStripHash(raw);
    const repo = makeNickRepoMock();
    const memoryRepo = {
      syncMemberWechatName: vi.fn(),
      listCoreMemories: vi.fn(() => [])
    } as unknown as MemoryRepo;
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });

    const first = makeEvent({
      senderName: "未知",
      senderKey: "sig_a:未知",
      avatarSig: "sig_a",
      senderNameImgB64: raw,
      dedupKey: "test_group|未知|1"
    });
    await worker.resolveEvent(first);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(first.senderName).toBe("member_a");
    expect(repo.setAvatarNickname).toHaveBeenCalledTimes(1);
    expect(repo.setNicknameByStripHash).toHaveBeenCalledTimes(1);

    // Different avatarSig, same strip PNG -> in-memory strip cache hit, no LLM call.
    const second = makeEvent({
      senderName: "未知",
      senderKey: "sig_b:未知",
      avatarSig: "sig_b",
      senderNameImgB64: raw,
      dedupKey: "test_group|未知|2"
    });
    await worker.resolveEvent(second);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(second.senderName).toBe("member_a");
    expect(second.senderKey).toBe("sig_b:member_a");
    expect(repo.setAvatarNickname).toHaveBeenLastCalledWith(
      "test_group",
      "sig_b",
      "member_a",
      "ocr",
      now
    );

    // Missing avatarSig -> still resolves from strip cache and fixes the senderKey.
    const third = makeEvent({
      senderName: "未知",
      senderKey: ":未知",
      senderNameImgB64: raw,
      dedupKey: "test_group|未知|3"
    });
    await worker.resolveEvent(third);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(third.senderName).toBe("member_a");
    expect(third.senderKey).toBe(":member_a");
    expect(repo.setAvatarNickname).toHaveBeenCalledTimes(2);

    // Fresh worker (restart) resolves from DB row nick:<hash> with 0 LLM calls.
    const worker2 = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });
    const fourth = makeEvent({
      senderName: "未知",
      senderKey: "sig_c:未知",
      avatarSig: "sig_c",
      senderNameImgB64: raw,
      dedupKey: "test_group|未知|4"
    });
    await worker2.resolveEvent(fourth);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(fourth.senderName).toBe("member_a");
    expect(repo.getNicknameByStripHash).toHaveBeenCalledWith("test_group", stripHash);
    expect(repo.setAvatarNickname).toHaveBeenCalledTimes(3);
  });

  it("blocks self-mention contradictions for OCR, cached, and preview names", async () => {
    const config = makeTestConfig();
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => makeMockJsonResponse("member_a"));
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const now = 1_700_000_000;
    const warn = vi.fn();
    const repo = makeNickRepoMock([
      ["test_group\0sig_cached", { displayName: "member_a", source: "ocr" }]
    ]);
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo: {
        syncMemberWechatName: vi.fn(),
        listCoreMemories: vi.fn(() => [])
      } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn, info: vi.fn(), error: vi.fn() }
    });

    const ocrEvt = makeEvent({
      senderName: "未知",
      senderKey: "sig_ocr:未知",
      avatarSig: "sig_ocr",
      senderNameImgB64: "iVBORw0KGgoAAAANSUhEUg==",
      mentions: ["@member_a"],
      dedupKey: "test_group|未知|31"
    });
    await worker.resolveEvent(ocrEvt);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(ocrEvt.senderName).toBe("未知");
    expect(warn).toHaveBeenCalledWith("sender OCR name contradicted self-mention; ignoring");

    const cachedEvt = makeEvent({
      senderName: "未知",
      senderKey: "sig_cached:未知",
      avatarSig: "sig_cached",
      mentions: ["@member_a"],
      dedupKey: "test_group|未知|32"
    });
    await worker.resolveEvent(cachedEvt);
    expect(cachedEvt.senderName).toBe("未知");

    const previewEvt = makeEvent({
      senderName: "member_a",
      senderKey: "sig_new:member_a",
      avatarSig: "sig_new",
      mentions: ["member_a"],
      dedupKey: "test_group|member_a|33"
    });
    await worker.resolveEvent(previewEvt);
    expect(previewEvt.senderName).toBe("未知");
    expect(repo.setAvatarNickname).not.toHaveBeenCalledWith(
      "test_group",
      "sig_new",
      "member_a",
      "preview",
      now
    );
  });

  it("refuses preview cache collisions and sanitizes forbidden incoming names", async () => {
    const config = makeTestConfig();
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn: vi.fn() });
    const now = 1_700_000_000;
    const warn = vi.fn();
    const repo = makeNickRepoMock([
      ["test_group\0sig_old", { displayName: "member_x", source: "ocr" }]
    ]);
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo: { syncMemberWechatName: vi.fn() } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn, info: vi.fn(), error: vi.fn() }
    });

    const collideEvt = makeEvent({
      senderName: "member_x",
      senderKey: "sig_new:member_x",
      avatarSig: "sig_new",
      dedupKey: "test_group|member_x|41"
    });
    await worker.resolveEvent(collideEvt);
    expect(repo.hasOtherAvatarSigWithName).toHaveBeenCalledWith(
      "test_group",
      "sig_new",
      "member_x"
    );
    expect(repo.setAvatarNickname).not.toHaveBeenCalled();
    expect(repo.backfillUnknownSender).not.toHaveBeenCalled();
    expect(warn).toHaveBeenCalledWith("refused preview cache collision for avatar sig");

    const groupEvt = makeEvent({
      senderName: "TEST_GROUP",
      senderKey: "sig_g:TEST_GROUP",
      avatarSig: "sig_g",
      dedupKey: "test_group|未知|42"
    });
    await worker.resolveEvent(groupEvt);
    expect(groupEvt.senderName).toBe("未知");
    expect(groupEvt.senderKey).toBe("sig_g:未知");
    expect(repo.setAvatarNickname).not.toHaveBeenCalled();
    expect(repo.backfillUnknownSender).not.toHaveBeenCalled();
  });

  it("records strip hash on wxidVerified and ignores forbidden verified names", async () => {
    const config = makeTestConfig();
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn: vi.fn() });
    const now = 1_700_000_000;
    const repo = makeNickRepoMock();
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo: { syncMemberWechatName: vi.fn() } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });

    const raw = "iVBORw0KGgoAAAANSUhEUg==";
    const verifiedEvt = makeEvent({
      senderName: "member_verified",
      senderKey: "sig_v:member_verified",
      avatarSig: "sig_v",
      wxidVerified: true,
      senderNameImgB64: raw
    });
    await worker.resolveEvent(verifiedEvt);
    expect(repo.setAvatarNickname).toHaveBeenCalledWith(
      "test_group",
      "sig_v",
      "member_verified",
      "verified",
      now
    );
    expect(repo.setNicknameByStripHash).toHaveBeenCalledWith(
      "test_group",
      computeNickStripHash(raw),
      "member_verified",
      now,
      true
    );
    expect(repo.getNicknameByStripHash("test_group", computeNickStripHash(raw))?.displayName).toBe(
      "member_verified"
    );

    const badVerified = makeEvent({
      senderName: "未知",
      senderKey: "sig_v2:未知",
      avatarSig: "sig_v2",
      wxidVerified: true
    });
    await worker.resolveEvent(badVerified);
    expect(repo.setAvatarNickname).toHaveBeenCalledTimes(1);
  });

  it("keeps verified avatar nickname when strip OCR disagrees", async () => {
    const config = makeTestConfig();
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () =>
      makeMockJsonResponse("ocr_member")
    );
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const now = 1_700_000_000;
    const repo = makeNickRepoMock([
      ["test_group\0sig_ver", { displayName: "verified_member", source: "verified" }]
    ]);
    const sync = vi.fn();
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo: {
        syncMemberWechatName: sync,
        listCoreMemories: vi.fn(() => [])
      } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });
    const evt = makeEvent({
      senderName: "未知",
      senderKey: "sig_ver:未知",
      avatarSig: "sig_ver",
      senderNameImgB64: "iVBORw0KGgoAAAANSUhEUg==",
      dedupKey: "test_group|未知|51"
    });
    await worker.resolveEvent(evt);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(evt.senderName).toBe("verified_member");
    expect(evt.senderKey).toBe("sig_ver:verified_member");
    expect(evt.dedupKey).toBe("test_group|verified_member|51");
    expect(repo.rows.get("test_group\0sig_ver")).toMatchObject({
      displayName: "verified_member",
      source: "verified"
    });
    expect(repo.setAvatarNickname).not.toHaveBeenCalled();
    expect(repo.backfillUnknownSender).not.toHaveBeenCalled();
    expect(sync).not.toHaveBeenCalled();
  });

  it("sanitizes no-sig forbidden names and rewrites anonymous senderKey after strip resolution", async () => {
    const config = makeTestConfig();
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => makeMockJsonResponse("member_a"));
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const now = 1_700_000_000;
    const repo = makeNickRepoMock();
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo: { syncMemberWechatName: vi.fn() } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });

    const noStrip = makeEvent({
      senderName: "test_group",
      senderKey: ":test_group",
      dedupKey: "test_group|未知|61"
    });
    await worker.resolveEvent(noStrip);
    expect(noStrip.senderName).toBe("未知");
    expect(noStrip.senderKey).toBe(":未知");
    expect(fetchFn).not.toHaveBeenCalled();

    const withStrip = makeEvent({
      senderName: "test_group",
      senderKey: ":test_group",
      senderNameImgB64: "iVBORw0KGgoAAAANSUhEUg==",
      dedupKey: "test_group|未知|62"
    });
    await worker.resolveEvent(withStrip);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(withStrip.senderName).toBe("member_a");
    expect(withStrip.senderKey).toBe(":member_a");
    expect(withStrip.dedupKey).toBe("test_group|member_a|62");
  });

  it("does not persist OCR or strip rows for wxidVerified events with forbidden senderName", async () => {
    const config = makeTestConfig();
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => makeMockJsonResponse("member_a"));
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const now = 1_700_000_000;
    const repo = makeNickRepoMock();
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo: { syncMemberWechatName: vi.fn() } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });
    const evt = makeEvent({
      senderName: "test_group",
      senderKey: "sig_fv:test_group",
      avatarSig: "sig_fv",
      wxidVerified: true,
      senderNameImgB64: "iVBORw0KGgoAAAANSUhEUg=="
    });
    await worker.resolveEvent(evt);
    expect(fetchFn).not.toHaveBeenCalled();
    expect(repo.setAvatarNickname).not.toHaveBeenCalled();
    expect(repo.setNicknameByStripHash).not.toHaveBeenCalled();
    expect(repo.rows.size).toBe(0);
  });

  it("persists each distinct sig for concurrent coalesced strip OCR requests", async () => {
    const config = makeTestConfig();
    let releaseFetch!: () => void;
    const gate = new Promise<void>((resolve) => {
      releaseFetch = resolve;
    });
    const fetchFn = vi.fn<typeof globalThis.fetch>(async () => {
      await gate;
      return makeMockJsonResponse("member_a");
    });
    const llmClient = new MagpieLlmClient({ config, apiKey: "test-key", fetchFn });
    const now = 1_700_000_000;
    const repo = makeNickRepoMock();
    const worker = new OcrWorker({
      llmClient,
      config,
      messagesRepo: repo.messagesRepo,
      memoryRepo: {
        syncMemberWechatName: vi.fn(),
        listCoreMemories: vi.fn(() => [])
      } as unknown as MemoryRepo,
      clockSec: () => now,
      logger: { warn: vi.fn(), info: vi.fn(), error: vi.fn() }
    });
    const raw = "iVBORw0KGgoAAAANSUhEUg==";
    const e1 = makeEvent({
      senderName: "未知",
      senderKey: "sig_c1:未知",
      avatarSig: "sig_c1",
      senderNameImgB64: raw,
      dedupKey: "test_group|未知|71"
    });
    const e2 = makeEvent({
      senderName: "未知",
      senderKey: "sig_c2:未知",
      avatarSig: "sig_c2",
      senderNameImgB64: raw,
      dedupKey: "test_group|未知|72"
    });
    const p1 = worker.resolveEvent(e1);
    const p2 = worker.resolveEvent(e2);
    releaseFetch();
    await Promise.all([p1, p2]);
    expect(fetchFn).toHaveBeenCalledTimes(1);
    expect(e1.senderName).toBe("member_a");
    expect(e2.senderName).toBe("member_a");
    expect(repo.rows.get("test_group\0sig_c1")).toMatchObject({
      displayName: "member_a",
      source: "ocr"
    });
    expect(repo.rows.get("test_group\0sig_c2")).toMatchObject({
      displayName: "member_a",
      source: "ocr"
    });
    expect(repo.setAvatarNickname).toHaveBeenCalledTimes(2);
    expect(repo.backfillUnknownSender).toHaveBeenCalledTimes(2);
  });
});
