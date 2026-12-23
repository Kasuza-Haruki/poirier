import { randomBytes } from "node:crypto";
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import sharp from "sharp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { type BotConfig, parseConfig } from "../src/config.js";
import type { DriverEvent } from "../src/driver/contract.js";
import { MockDriverAdapter } from "../src/driver/mock-adapter.js";
import { CircuitBreaker } from "../src/gateway/circuit-breaker.js";
import { HeavyTaskSlot } from "../src/gateway/heavy-slot.js";
import { OutboundGateway } from "../src/gateway/outbound-gateway.js";
import { createBuiltinT0Plugins } from "../src/plugins/builtin/index.js";
import {
  type BotControlPort,
  type PluginContext,
  PluginRegistry
} from "../src/plugins/types.js";
import {
  CardRenderer,
  MAX_PNG_BYTES,
  PNG_MAGIC,
  RenderError,
  buildChromiumCommand,
  execChromiumSubprocess,
  findChromiumBinary,
  payloadHash,
  postProcessScreenshot
} from "../src/render/renderer.js";
import {
  SUPPORTED_TEMPLATES,
  TEMPLATE_DIGEST,
  escapeHtml,
  normalizeCardPayload,
  renderCardHtml,
  sanitizeAvatarDataUri
} from "../src/render/templates.js";
import { type SqliteDatabase, openDatabase } from "../src/store/db.js";
import { MemoryRepo } from "../src/store/memory-repo.js";
import { MessagesRepo } from "../src/store/messages-repo.js";

const TEST_GROUP = "group_render_test";
const OWNER_WXID = "wxid_owner_synth";
const MEMBER_WXID = "wxid_member_synth";
const PEER_NAME = "AlphaTester";
const SENDER_NAME = "BetaTester";

const tempDirs: string[] = [];
const openDbs: SqliteDatabase[] = [];

function makeTempDir(prefix = "bot-render-test-"): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

function makeConfig(cacheDir: string, overrides?: { render?: Record<string, unknown>; swarm?: Record<string, unknown> }): BotConfig {
  return parseConfig({
    bot: {
      name: "pear",
      mention_names: ["pearbot"],
      owner_wxids: [OWNER_WXID],
      allowed_groups: [TEST_GROUP]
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
    render: {
      mode: "auto",
      cache_dir: cacheDir,
      isolate_cgroup: true,
      playwright_timeout_sec: 5,
      ...overrides?.render
    },
    swarm: {
      enabled: true,
      playwrightMemAvailableMinMb: 1100,
      ...overrides?.swarm
    }
  });
}

function makeEvent(partial: Partial<DriverEvent>): DriverEvent {
  return {
    epoch: "epoch-render-test",
    seq: 1,
    groupId: TEST_GROUP,
    groupName: "Synthetic Test Group",
    senderName: SENDER_NAME,
    senderKey: "k_beta",
    senderWxid: MEMBER_WXID,
    kind: "text",
    content: "",
    mentions: [],
    isSelf: false,
    ts: 1_766_210_400,
    dedupKey: `dedup-${Math.random().toString(36).slice(2)}`,
    gapDetected: false,
    ...partial
  };
}

function touchFile(filePath: string, content = "mock"): void {
  mkdirSync(join(filePath, ".."), { recursive: true });
  writeFileSync(filePath, content, "utf8");
  try {
    chmodSync(filePath, 0o755);
  } catch {
    // Ignore mode bits on platforms that do not enforce POSIX execute permissions.
  }
}

async function makeSyntheticJpeg(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 3,
      background: { r: 234, g: 67, b: 53 }
    }
  })
    .jpeg()
    .toBuffer();
}

async function makeSyntheticWebp(width: number, height: number): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 52, g: 168, b: 83, alpha: 1 }
    }
  })
    .webp()
    .toBuffer();
}

async function makeSyntheticPng(width: number, height: number, alpha = 255): Promise<Buffer> {
  return sharp({
    create: {
      width,
      height,
      channels: 4,
      background: { r: 26, g: 115, b: 232, alpha: alpha / 255 }
    }
  })
    .png()
    .toBuffer();
}

async function makeTallTransparentScreenshot(width = 1080, totalHeight = 3800, cardHeight = 1120): Promise<Buffer> {
  const buf = Buffer.alloc(width * totalHeight * 4, 0);
  // Paint opaque Google Blue region in [0, cardHeight)
  for (let y = 0; y < cardHeight; y += 1) {
    const rowStart = y * width * 4;
    for (let x = 0; x < width; x += 1) {
      const idx = rowStart + x * 4;
      buf[idx] = 26;
      buf[idx + 1] = 115;
      buf[idx + 2] = 232;
      buf[idx + 3] = 255;
    }
  }
  return sharp(buf, { raw: { width, height: totalHeight, channels: 4 } }).png().toBuffer();
}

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

describe("templates", () => {
  it("exports all 7 supported templates and a deterministic sha256 digest", () => {
    expect(SUPPORTED_TEMPLATES).toEqual([
      "help",
      "fork",
      "forkrank",
      "changelog",
      "compact",
      "token_daily",
      "research"
    ]);
    expect(TEMPLATE_DIGEST).toMatch(/^[a-f0-9]{64}$/);
  });

  it("escapes HTML, strips C0 control chars, and strictly validates avatar data URIs", async () => {
    expect(escapeHtml(`<script>alert("x")</script>&'`)).toBe(
      "&lt;script&gt;alert(&quot;x&quot;)&lt;/script&gt;&amp;&#39;"
    );
    expect(escapeHtml("a\u0000\u0007b")).toBe("ab");

    const pngBuf = await makeSyntheticPng(8, 8);
    const jpegBuf = await makeSyntheticJpeg(8, 8);
    const webpBuf = await makeSyntheticWebp(8, 8);
    const pngUri = `data:image/png;base64,${pngBuf.toString("base64")}`;
    const jpegUri = `data:image/jpeg;base64,${jpegBuf.toString("base64")}`;
    const webpUri = `data:image/webp;base64,${webpBuf.toString("base64")}`;
    expect(sanitizeAvatarDataUri(pngUri)).toBe(pngUri);
    expect(sanitizeAvatarDataUri(jpegUri)).toBe(jpegUri);
    expect(sanitizeAvatarDataUri(webpUri)).toBe(webpUri);

    expect(sanitizeAvatarDataUri("javascript:alert(1)")).toBe("");
    expect(sanitizeAvatarDataUri("http://example.com/avatar.png")).toBe("");
    expect(sanitizeAvatarDataUri("https://example.com/avatar.png")).toBe("");
    expect(sanitizeAvatarDataUri("data:image/svg+xml;base64,PHN2Zz4=")).toBe("");
    expect(sanitizeAvatarDataUri("data:text/html;base64,PHNjcmlwdD4=")).toBe("");
    expect(sanitizeAvatarDataUri("data:image/png;base64,abc\" onerror=\"alert(1)")).toBe("");
    // Truncated magic-only data URIs and MIME mismatches must fail structural validation
    expect(sanitizeAvatarDataUri("data:image/png;base64,iVBORw0KGgo=")).toBe("");
    expect(sanitizeAvatarDataUri("data:image/jpeg;base64,/9j/4AAQSkZJRg==")).toBe("");
    expect(sanitizeAvatarDataUri("data:image/webp;base64,UklGRh4AAABXRUJQ")).toBe("");
    expect(sanitizeAvatarDataUri(`data:image/png;base64,${jpegBuf.toString("base64")}`)).toBe("");
    expect(sanitizeAvatarDataUri(`data:image/jpeg;base64,${pngBuf.toString("base64")}`)).toBe("");
    expect(sanitizeAvatarDataUri(`data:image/webp;base64,${pngBuf.toString("base64")}`)).toBe("");
  });

  it("normalizes avatar_bytes structurally and rejects forged magic-only bytes", async () => {
    const validPng = await makeSyntheticPng(8, 8);
    const fromPng = normalizeCardPayload({ avatar_bytes: validPng, target_name: PEER_NAME });
    expect(fromPng["avatar_bytes"]).toBeUndefined();
    expect(String(fromPng["avatar_data_uri"])).toMatch(/^data:image\/png;base64,/);

    const validJpeg = await makeSyntheticJpeg(8, 8);
    const fromJpeg = normalizeCardPayload({ avatar_bytes: validJpeg });
    expect(String(fromJpeg["avatar_data_uri"])).toMatch(/^data:image\/jpeg;base64,/);

    const validWebp = await makeSyntheticWebp(8, 8);
    const fromWebp = normalizeCardPayload({ avatar_bytes: validWebp });
    expect(String(fromWebp["avatar_data_uri"])).toMatch(/^data:image\/webp;base64,/);

    const forgedPng = Buffer.concat([PNG_MAGIC, Buffer.from("<script>alert(1)</script>", "utf8")]);
    expect(normalizeCardPayload({ avatar_bytes: forgedPng })["avatar_data_uri"]).toBe("");

    const forgedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x3c]);
    expect(normalizeCardPayload({ avatar_bytes: forgedJpeg })["avatar_data_uri"]).toBe("");

    const forgedWebp = Buffer.concat([
      Buffer.from("RIFF1234WEBP", "ascii"),
      Buffer.from("<script>", "utf8")
    ]);
    expect(normalizeCardPayload({ avatar_bytes: forgedWebp })["avatar_data_uri"]).toBe("");

    const svgBytes = Buffer.from("<svg onload=alert(1)></svg>", "utf8");
    const fromSvg = normalizeCardPayload({ avatar_bytes: svgBytes });
    expect(fromSvg["avatar_data_uri"]).toBe("");

    const badUri = normalizeCardPayload({ avatar_data_uri: "javascript:alert(1)" });
    expect(badUri["avatar_data_uri"]).toBe("");
  });

  it("renders all 7 Bento 540px templates and generic fallback with XSS escaping", async () => {
    const xss = '<script>alert("xss")</script>';
    const validPngUri = `data:image/png;base64,${(await makeSyntheticPng(8, 8)).toString("base64")}`;

    const helpHtml = renderCardHtml("help", {
      title: `群聊指令 ${xss}`,
      bot_name: "pear",
      items: [
        { name: "qa", usage: "/qa", description: `ask ${xss}`, index: "01" },
        { name: "search", usage: "/s", description: "search web", index: "02" },
        { name: "compact", usage: "/c", description: "daily summary", index: "03" },
        { name: "fork", usage: "@群友 /x", description: "eject meme", index: "04" }
      ]
    });
    expect(helpHtml).toContain("width: 540px");
    expect(helpHtml).toContain('id="card"');
    expect(helpHtml).toContain("或 @pear 直接问");
    expect(helpHtml).toContain("duo-tile");
    expect(helpHtml).not.toContain("<script>");
    expect(helpHtml).toContain("&lt;script&gt;");

    const forkHtmlUnsafe = renderCardHtml("fork", {
      target_name: `${PEER_NAME} ${xss}`,
      reason: `bad ${xss}`,
      from_name: SENDER_NAME,
      avatar_data_uri: "javascript:alert(1)",
      bot_name: "pear"
    });
    expect(forkHtmlUnsafe).toContain("width: 540px");
    expect(forkHtmlUnsafe).toContain("avatar-fallback");
    expect(forkHtmlUnsafe).not.toContain("javascript:");
    expect(forkHtmlUnsafe).not.toContain("<script>");

    const forkHtmlValid = renderCardHtml("fork", {
      target_name: PEER_NAME,
      reason: "late",
      avatar_data_uri: validPngUri,
      bot_name: "pear"
    });
    expect(forkHtmlValid).toContain(`<img class="avatar" src="${validPngUri}"`);

    const rankHtml = renderCardHtml("forkrank", {
      group_name: `Test ${xss}`,
      bot_name: "pear",
      entries: [
        { rank: 1, name: PEER_NAME, count: 5, last_time: "12-20 10:00" },
        { rank: 2, name: SENDER_NAME, count: 2, last_time: "12-20 09:00" }
      ]
    });
    expect(rankHtml).toContain("群内叉榜");
    expect(rankHtml).toContain("champion");
    expect(rankHtml).toContain("40.0%");
    expect(rankHtml).not.toContain("<script>");

    const emptyRankHtml = renderCardHtml("forkrank", { group_name: "Empty", entries: [] });
    expect(emptyRankHtml).toContain("本群还没人上过榜");

    const changelogHtml = renderCardHtml("changelog", {
      bot_name: "pear",
      versions: [
        {
          version: "2.0.0",
          date: "2026-12-20",
          title: `升级 ${xss}`,
          changes: ["change A", `change ${xss}`]
        }
      ]
    });
    expect(changelogHtml).toContain("v2.0.0");
    expect(changelogHtml).toContain("更新日志");
    expect(changelogHtml).not.toContain("<script>");

    const compactHtml = renderCardHtml("compact", {
      group_name: `Demo ${xss}`,
      date: "2026-12-20",
      has_gap: true,
      headline: `Today ${xss}`,
      stats: {
        total: 42,
        speakers: 4,
        hourly: [0, 3, 10, 2, 0],
        top_members: [{ name: PEER_NAME, count: 12 }],
        keywords: [`kw ${xss}`, "game"]
      },
      topics: [{ title: "Topic 1", summary: `sum ${xss}` }],
      quotes: [{ text: `quote ${xss}`, nickname: PEER_NAME }]
    });
    expect(compactHtml).toContain("部分消息可能有遗漏");
    expect(compactHtml).toContain("峰值 02:00");
    expect(compactHtml).toContain("金句摘录");
    expect(compactHtml).not.toContain("<script>");

    const researchHtml = renderCardHtml("research", {
      title: `调研 ${xss}`,
      subtitle: "sub note",
      date: "2026-12-20",
      group_name: "TestGroup",
      bot_name: "pear",
      summary: `结论 ${xss}`,
      short_id: "r42",
      findings: [
        { title: "Finding 1", detail: `detail ${xss}` },
        "Plain string finding"
      ],
      sources: [
        { title: "Doc Source", url: "https://example.org/doc" },
        "Plain source"
      ]
    });
    expect(researchHtml).toContain("width: 540px");
    expect(researchHtml).toContain("DEEP RESEARCH");
    expect(researchHtml).toContain("#r42");
    expect(researchHtml).toContain("Finding 1");
    expect(researchHtml).toContain("Plain string finding");
    expect(researchHtml).toContain("Doc Source");
    expect(researchHtml).not.toContain("<script>");
    expect(researchHtml).not.toContain('href="');

    const circularObj: Record<string, unknown> = { label: "loop" };
    circularObj["self"] = circularObj;
    const genericHtml = renderCardHtml("unknown_card", {
      title: `a\u0000\u0007b Custom ${xss}`,
      note: `value ${xss}`,
      circular: circularObj,
      big: 12345678901234567890n,
      avatar_data_uri: validPngUri
    });
    expect(genericHtml).toContain("UNKNOWN_CARD");
    expect(genericHtml).toContain("ab Custom");
    expect(genericHtml).not.toContain("\u0000");
    expect(genericHtml).not.toContain("\u0007");
    expect(genericHtml).toContain("&lt;script&gt;");
    expect(genericHtml).toContain("12345678901234567890");
    expect(genericHtml).not.toContain(validPngUri);

    // S5: hourly / hourly_calls arrays are capped to 24 bars
    const compact30 = renderCardHtml("compact", {
      group_name: "Cap",
      stats: { hourly: Array.from({ length: 30 }, () => 1) }
    });
    expect(compact30.match(/class="bar-track"/g)).toHaveLength(24);
    const token30 = renderCardHtml("token_daily", {
      hourly_calls: Array.from({ length: 30 }, () => 1)
    });
    expect(token30.match(/class="bar-track"/g)).toHaveLength(24);
  });

  it("strips all legacy and expanded model, vendor, and Magpie names across all token_daily fields", () => {
    const html = renderCardHtml("token_daily", {
      bot_name: "pear-magpie",
      schedule_time: "23:05 openai",
      date: "2026-12-20 claude-3-5-sonnet",
      cost_source: "Magpie 精确账单 volcengine",
      cost_display: "¥1.23 gpt-4o",
      cost_analogy: "deepseek-chat 喝了半杯冰美式",
      read_analogy: "Anthropic gemini-2.5-pro 读了半本小说",
      read_wan: "1.5万 horse/fast",
      out_wan: "0.2万 openai",
      peak_hour: "21:00 magpie",
      calls: "claude-3-opus",
      chat_calls: 10,
      ocr_calls: 2,
      cache_hit_pct: 66.6,
      in_total: 1000,
      out_total: 200,
      reasoning: 50,
      avg_sec: 1.4,
      peak_calls: 4,
      hourly_calls: Array.from({ length: 24 }, (_, i) => (i === 21 ? 4 : 0)),
      extra_secret_field: "gpt-4o-mini magpie"
    });

    const forbidden = [
      "magpie",
      "gpt-4o",
      "deepseek",
      "claude",
      "gemini",
      "openai",
      "anthropic",
      "volcengine",
      "horse/fast"
    ];
    const lower = html.toLowerCase();
    for (const token of forbidden) {
      expect(lower).not.toContain(token);
    }
    expect(html).toContain("[REDACTED]");

    const expandedTokens = [
      "qwen-max",
      "kimi-k2",
      "moonshot",
      "doubao-1.5",
      "glm-4",
      "mistral-large",
      "llama-3.1",
      "grok-2",
      "bedrock",
      "aws",
      "azure",
      "ernie",
      "baidu",
      "bytedance",
      "zhipu",
      "tongyi",
      "dashscope",
      "chatglm",
      "mixtral",
      "pixtral",
      "meta",
      "xai",
      "cohere",
      "command-r",
      "wenxin",
      "hunyuan",
      "tencent",
      "baichuan",
      "minimax",
      "internlm",
      "o1-preview",
      "o3-mini",
      "chatgpt"
    ];
    const textFields = [
      "bot_name",
      "cost_source",
      "cost_analogy",
      "read_analogy",
      "date",
      "schedule_time",
      "peak_hour",
      "cost_display",
      "read_wan",
      "out_wan"
    ] as const;

    for (const token of expandedTokens) {
      const payload: Record<string, unknown> = { hourly_calls: [1] };
      for (const field of textFields) {
        payload[field] = `调用了${token}，完成`;
      }
      const rawHtml = renderCardHtml("token_daily", payload);
      const visibleText = rawHtml
        .replace(/<style[\s\S]*?<\/style>/gi, "")
        .replace(/<[^>]+>/g, " ")
        .toLowerCase();
      expect(visibleText, `token=${token}`).not.toContain(token.toLowerCase());
      expect(visibleText.match(/\[redacted\]/g)?.length ?? 0, `all fields redacted for ${token}`).toBe(
        12
      );
    }
  });

  it("produces canonical payloadHash for Date, RegExp, Bytes, Map, Set, circular refs, and __proto__", async () => {
    const png = await makeSyntheticPng(8, 8);
    const uri = `data:image/png;base64,${png.toString("base64")}`;
    const h1 = payloadHash("fork", { b: 2, a: 1, avatar_bytes: png });
    const h2 = payloadHash("fork", { a: 1, avatar_data_uri: uri, b: 2 });
    expect(h1).toBe(h2);

    expect(payloadHash("changelog", { d: new Date("2026-12-20T00:00:00.000Z") })).not.toBe(
      payloadHash("changelog", { d: new Date("2026-12-21T00:00:00.000Z") })
    );
    expect(payloadHash("changelog", { d: new Date("invalid") })).toMatch(/^[a-f0-9]{64}$/);
    expect(payloadHash("changelog", { r: /foo/i })).not.toBe(
      payloadHash("changelog", { r: /foo/g })
    );
    expect(payloadHash("changelog", { b: Buffer.from("aaa") })).not.toBe(
      payloadHash("changelog", { b: Buffer.from("bbb") })
    );
    expect(payloadHash("changelog", { m: new Map([["a", 1]]) })).not.toBe(
      payloadHash("changelog", { m: new Map([["a", 2]]) })
    );
    expect(
      payloadHash("changelog", {
        m: new Map([
          ["b", 2],
          ["a", 1]
        ])
      })
    ).toBe(
      payloadHash("changelog", {
        m: new Map([
          ["a", 1],
          ["b", 2]
        ])
      })
    );
    expect(payloadHash("changelog", { s: new Set(["x", "y"]) })).toBe(
      payloadHash("changelog", { s: new Set(["y", "x"]) })
    );
    expect(payloadHash("changelog", { s: new Set(["x"]) })).not.toBe(
      payloadHash("changelog", { s: new Set(["y"]) })
    );

    const shared = { val: 42 };
    expect(payloadHash("changelog", { a: shared, b: shared })).toMatch(/^[a-f0-9]{64}$/);
    const cyclic: Record<string, unknown> = { name: "cyc" };
    cyclic["self"] = cyclic;
    expect(payloadHash("changelog", cyclic)).toMatch(/^[a-f0-9]{64}$/);

    const protoPayload = JSON.parse('{"__proto__":{"polluted":true},"safe":1}') as Record<
      string,
      unknown
    >;
    expect(payloadHash("changelog", protoPayload)).not.toBe(
      payloadHash("changelog", { safe: 1 })
    );
    expect(({} as Record<string, unknown>)["polluted"]).toBeUndefined();
  });
});

describe("buildChromiumCommand and findChromiumBinary", () => {
  it("wraps with systemd-run MemoryMax=650M and optional slice on POSIX without RuntimeMaxSec", () => {
    const cacheDir = makeTempDir();
    const cfg = makeConfig(cacheDir, { render: { isolate_cgroup: true, systemd_slice: "" } });
    const cmd = buildChromiumCommand(cfg, "/opt/chrome", {
      platform: "linux",
      whichFn: (bin) => (bin === "systemd-run" ? "/usr/bin/systemd-run" : null)
    });
    expect(cmd).toEqual([
      "systemd-run",
      "--user",
      "--scope",
      "-p",
      "MemoryMax=650M",
      "--",
      "/opt/chrome"
    ]);
    expect(cmd.join(" ")).not.toContain("RuntimeMaxSec=");

    const cfgWithSlice = makeConfig(cacheDir, {
      render: { isolate_cgroup: true, systemd_slice: "bot-render.slice" }
    });
    const sliced = buildChromiumCommand(cfgWithSlice, "/opt/chrome", {
      platform: "linux",
      whichFn: () => "/usr/bin/systemd-run"
    });
    expect(sliced).toEqual([
      "systemd-run",
      "--user",
      "--scope",
      "-p",
      "MemoryMax=650M",
      "--slice=bot-render.slice",
      "--",
      "/opt/chrome"
    ]);
    expect(sliced.join(" ")).not.toContain("RuntimeMaxSec=");
  });

  it("falls back gracefully when systemd-run is missing or on win32", () => {
    const cacheDir = makeTempDir();
    const cfg = makeConfig(cacheDir, { render: { isolate_cgroup: true } });
    const warnings: string[] = [];
    const cmd = buildChromiumCommand(cfg, "/opt/chrome", {
      platform: "linux",
      whichFn: () => null,
      onWarn: (msg) => warnings.push(msg)
    });
    expect(cmd).toEqual(["/opt/chrome"]);
    expect(warnings.length).toBe(1);

    const winCmd = buildChromiumCommand(cfg, "C:\\chrome.exe", {
      platform: "win32",
      whichFn: () => "/usr/bin/systemd-run"
    });
    expect(winCmd).toEqual(["C:\\chrome.exe"]);
  });

  it("discovers cached Playwright Chromium and selects the highest numeric revision", () => {
    const home = makeTempDir("mock-home-");
    const rev999 = join(home, ".cache", "ms-playwright", "chromium-999", "chrome-linux64", "chrome");
    const rev1259 = join(home, ".cache", "ms-playwright", "chromium-1259", "chrome-linux64", "chrome");
    const rev1200 = join(home, ".cache", "ms-playwright", "chromium-1200", "chrome-linux64", "chrome");
    const shell1300 = join(
      home,
      ".cache",
      "ms-playwright",
      "chromium_headless_shell-1300",
      "chrome-linux",
      "headless_shell"
    );
    touchFile(rev999);
    touchFile(rev1259);
    touchFile(rev1200);
    touchFile(shell1300);

    const found = findChromiumBinary({
      homeDir: home,
      env: {},
      platform: "linux",
      whichFn: () => null
    });
    expect(found).toEqual({ binary: rev1259, name: "chrome" });

    // Explicit browserBin overrides everything
    const explicit = join(home, "custom-chrome");
    touchFile(explicit);
    expect(
      findChromiumBinary({
        browserBin: explicit,
        homeDir: home,
        env: { BOT_BROWSER_BIN: rev1200 },
        platform: "linux",
        whichFn: () => null
      })
    ).toEqual({ binary: explicit, name: "chrome" });

    // BOT_BROWSER_BIN overrides cache
    expect(
      findChromiumBinary({
        homeDir: home,
        env: { BOT_BROWSER_BIN: rev1200 },
        platform: "linux",
        whichFn: () => null
      })
    ).toEqual({ binary: rev1200, name: "chrome" });

    // Falls back to headless_shell when chromium-* missing
    const shellHome = makeTempDir("mock-shell-home-");
    const shellOld = join(
      shellHome,
      ".cache",
      "ms-playwright",
      "chromium_headless_shell-900",
      "chrome-linux",
      "headless_shell"
    );
    const shellNew = join(
      shellHome,
      ".cache",
      "ms-playwright",
      "chromium_headless_shell-1260",
      "chrome-linux",
      "headless_shell"
    );
    touchFile(shellOld);
    touchFile(shellNew);
    expect(
      findChromiumBinary({
        homeDir: shellHome,
        env: {},
        platform: "linux",
        whichFn: () => null
      })
    ).toEqual({ binary: shellNew, name: "headless_shell" });

    // Falls back to POSIX PATH binary via whichFn
    const emptyHome = makeTempDir("empty-home-");
    expect(
      findChromiumBinary({
        homeDir: emptyHome,
        env: {},
        platform: "linux",
        whichFn: (cmd) => (cmd === "chromium" ? "/usr/bin/chromium" : null)
      })
    ).toEqual({ binary: "/usr/bin/chromium", name: "chromium" });

    // S2: win32 must never pick Linux ~/.cache/ms-playwright/chromium-*/chrome-linux64/chrome
    const winResult = findChromiumBinary({
      homeDir: home,
      env: {},
      platform: "win32",
      whichFn: () => null
    });
    expect(winResult?.binary ?? "").not.toContain("chrome-linux64");
  });
});

describe("execChromiumSubprocess and postProcessScreenshot", () => {
  it("handles timeout, non-zero exit stderr tail, and exit 0 with missing output PNG", async () => {
    const dir = makeTempDir("subproc-test-");
    const outPng = join(dir, "out.png");
    const errPath = join(dir, "err.log");

    // (a) timeout kills hanging child and throws RenderError("chromium_timeout...")
    await expect(
      execChromiumSubprocess(
        process.execPath,
        ["-e", "setTimeout(() => {}, 10000)"],
        outPng,
        errPath,
        200,
        process.platform !== "win32"
      )
    ).rejects.toThrow(/chromium_timeout/);

    // (b) non-zero exit captures stderr tail in RenderError
    await expect(
      execChromiumSubprocess(
        process.execPath,
        ["-e", "console.error('synthetic-boom-stderr'); process.exit(7);"],
        outPng,
        errPath,
        5000,
        process.platform !== "win32"
      )
    ).rejects.toThrow(/synthetic-boom-stderr/);

    // (c) exit 0 with missing output PNG throws RenderError
    await expect(
      execChromiumSubprocess(
        process.execPath,
        ["-e", "process.exit(0);"],
        outPng,
        errPath,
        5000,
        process.platform !== "win32"
      )
    ).rejects.toThrow(RenderError);
  });

  it("downscales high-entropy screenshots exceeding MAX_PNG_BYTES (2 MiB)", async () => {
    const width = 1080;
    const height = 1000;
    const noise = randomBytes(width * height * 3);
    const oversized = await sharp(noise, { raw: { width, height, channels: 3 } })
      .png({ compressionLevel: 0 })
      .toBuffer();
    expect(oversized.byteLength).toBeGreaterThan(MAX_PNG_BYTES);

    const optimized = await postProcessScreenshot(oversized);
    expect(optimized.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
    expect(optimized.byteLength).toBeLessThanOrEqual(MAX_PNG_BYTES);
    const meta = await sharp(optimized).metadata();
    expect(meta.width).toBeLessThan(width);
  });
});

describe("CardRenderer", () => {
  it("renders all 7 templates via satori/resvg mode to valid 1080px PNGs and caches atomically with SQLite", async () => {
    const cacheDir = makeTempDir("card-cache-");
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const cfg = makeConfig(cacheDir, { render: { mode: "satori" } });
    const execBrowserFn = vi.fn(async () => {});
    const renderer = new CardRenderer({ config: cfg, db, execBrowserFn });

    const avatarPng = await makeSyntheticPng(32, 32);
    const payloads: Array<[string, Record<string, unknown>]> = [
      [
        "help",
        {
          title: "群聊指令指南",
          bot_name: "pear",
          items: [{ name: "help", usage: "/help", description: "view help", index: "01" }]
        }
      ],
      [
        "fork",
        {
          target_name: PEER_NAME,
          reason: "test eject",
          from_name: SENDER_NAME,
          avatar_bytes: avatarPng,
          bot_name: "pear"
        }
      ],
      [
        "forkrank",
        {
          group_name: "Test Group",
          bot_name: "pear",
          entries: [{ rank: 1, name: PEER_NAME, count: 3, last_time: "12-20 12:00" }]
        }
      ],
      [
        "changelog",
        {
          bot_name: "pear",
          versions: [{ version: "2.0.0", date: "2026-12-20", title: "v2", changes: ["item 1"] }]
        }
      ],
      [
        "compact",
        {
          group_name: "Test Group",
          date: "2026-12-20",
          headline: "Quiet day",
          stats: {
            total: 10,
            speakers: 2,
            hourly: Array.from({ length: 24 }, (_, i) => (i === 12 ? 5 : 0)),
            top_members: [{ name: PEER_NAME, count: 6 }],
            keywords: ["alpha"]
          }
        }
      ],
      [
        "token_daily",
        {
          bot_name: "pear",
          date: "2026-12-20",
          cost_display: "¥0.12",
          calls: 8,
          chat_calls: 6,
          ocr_calls: 2,
          hourly_calls: Array.from({ length: 24 }, (_, i) => (i === 20 ? 3 : 0))
        }
      ],
      [
        "research",
        {
          title: "TS Rewrite Benchmark",
          date: "2026-12-20",
          summary: "Summary ok",
          short_id: "r7",
          findings: ["First finding"],
          sources: [{ title: "Docs", url: "https://example.org" }]
        }
      ]
    ];

    for (const [template, payload] of payloads) {
      const png = await renderer.render(template, payload, {
        groupId: TEST_GROUP,
        userKey: "k_beta"
      });
      expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
      const meta = await sharp(png).metadata();
      expect(meta.width).toBe(1080);
    }

    expect(execBrowserFn).not.toHaveBeenCalled();

    const rows = db
      .prepare("SELECT hash, path, template, group_id, user_key FROM card_cache")
      .all() as Array<{
      hash: string;
      path: string;
      template: string;
      group_id: string;
      user_key: string;
    }>;
    expect(rows).toHaveLength(7);
    expect(new Set(rows.map((r) => r.template))).toEqual(new Set(SUPPORTED_TEMPLATES));
    expect(rows.every((r) => r.group_id === TEST_GROUP && r.user_key === "k_beta")).toBe(true);

    // No stray .tmp files after atomic rename
    const files = readdirSync(cacheDir);
    expect(files.some((f) => f.endsWith(".tmp"))).toBe(false);
    expect(files.filter((f) => f.endsWith(".png"))).toHaveLength(7);

    // M3: distinct Date payloads must produce distinct cache entries and PNGs
    await renderer.render(
      "changelog",
      {
        bot_name: "pear",
        rendered_at: new Date("2026-12-20T00:00:00.000Z"),
        versions: [{ version: "2.0.1", date: "2026-12-20", title: "day1", changes: ["a"] }]
      },
      { groupId: TEST_GROUP, userKey: "k_beta" }
    );
    await renderer.render(
      "changelog",
      {
        bot_name: "pear",
        rendered_at: new Date("2026-12-21T00:00:00.000Z"),
        versions: [{ version: "2.0.1", date: "2026-12-20", title: "day1", changes: ["a"] }]
      },
      { groupId: TEST_GROUP, userKey: "k_beta" }
    );
    expect(readdirSync(cacheDir).filter((f) => f.endsWith(".png"))).toHaveLength(9);
  }, 15_000);

  it("hits disk cache on second render, trims alpha bottom and flattens to #F8F9FA, and releases HeavyTaskSlot", async () => {
    const cacheDir = makeTempDir("card-cache-chrome-");
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const cfg = makeConfig(cacheDir, { render: { mode: "auto", isolate_cgroup: false } });
    const heavySlot = new HeavyTaskSlot({
      playwrightMemAvailableMinMb: 1100,
      readMemAvailableMb: () => 2048
    });

    const mockShot = await makeTallTransparentScreenshot(1080, 3800, 1120);
    let sawSlotBusyDuringExec = false;
    const execBrowserFn = vi.fn(async (_cmd: string, _args: string[], outPng: string) => {
      const status = heavySlot.status();
      sawSlotBusyDuringExec = status.busy && status.holderKind === "playwright" && status.holderLabel === "render:help";
      writeFileSync(outPng, mockShot);
    });

    const renderer = new CardRenderer({
      config: cfg,
      heavySlot,
      db,
      findBrowserFn: () => ({ binary: "/mock/chrome", name: "chrome" }),
      execBrowserFn
    });

    const payload = {
      title: "Help",
      bot_name: "pear",
      items: [{ name: "help", usage: "/help", description: "desc", index: "01" }]
    };
    const first = await renderer.render("help", payload, { groupId: TEST_GROUP, userKey: "k_1" });
    expect(execBrowserFn).toHaveBeenCalledTimes(1);
    expect(sawSlotBusyDuringExec).toBe(true);
    expect(heavySlot.status().busy).toBe(false);

    const meta = await sharp(first).metadata();
    expect(meta.width).toBe(1080);
    expect(meta.height).toBe(1120);

    // Check flattened RGB pixel color at (10, 10)
    const { data } = await sharp(first).raw().toBuffer({ resolveWithObject: true });
    expect([data[0], data[1], data[2]]).toEqual([26, 115, 232]);

    // Also verify transparent pixel flattens onto #F8F9FA (248, 249, 250)
    const alphaBuf = Buffer.alloc(1080 * 400 * 4, 0);
    for (let x = 0; x < 1080; x += 1) {
      const bottomRow = 399 * 1080 * 4 + x * 4;
      alphaBuf[bottomRow] = 0;
      alphaBuf[bottomRow + 1] = 0;
      alphaBuf[bottomRow + 2] = 0;
      alphaBuf[bottomRow + 3] = 255;
    }
    const alphaShot = await sharp(alphaBuf, { raw: { width: 1080, height: 400, channels: 4 } }).png().toBuffer();
    const alphaExec = vi.fn(async (_cmd: string, _args: string[], outPng: string) => {
      writeFileSync(outPng, alphaShot);
    });
    const alphaRenderer = new CardRenderer({
      config: makeConfig(makeTempDir("alpha-cache-"), { render: { mode: "playwright", isolate_cgroup: false } }),
      findBrowserFn: () => ({ binary: "/mock/chrome", name: "chrome" }),
      execBrowserFn: alphaExec
    });
    const flattened = await alphaRenderer.render("research", { title: "alpha-test" }, { groupId: TEST_GROUP, userKey: "k_1" });
    const flatRaw = await sharp(flattened).raw().toBuffer({ resolveWithObject: true });
    expect(flatRaw.info.width).toBe(1080);
    expect(flatRaw.info.height).toBe(400);
    expect([flatRaw.data[0], flatRaw.data[1], flatRaw.data[2]]).toEqual([248, 249, 250]);

    // Second render must hit disk cache and skip browser entirely
    const second = await renderer.render("help", payload, { groupId: TEST_GROUP, userKey: "k_1" });
    expect(execBrowserFn).toHaveBeenCalledTimes(1);
    expect(second.equals(first)).toBe(true);

    // Corrupt cache file forces re-render
    const cacheRow = db.prepare("SELECT path FROM card_cache LIMIT 1").get() as { path: string };
    writeFileSync(cacheRow.path, "not-a-png", "utf8");
    const third = await renderer.render("help", payload, { groupId: TEST_GROUP, userKey: "k_1" });
    expect(execBrowserFn).toHaveBeenCalledTimes(2);
    expect(third.equals(first)).toBe(true);
    expect(readFileSync(cacheRow.path).subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  });

  it("falls back to resvg in auto mode on low memory or browser failure, and throws RenderError in strict playwright mode", async () => {
    const cacheAuto = makeTempDir("auto-lowmem-");
    const lowMemSlot = new HeavyTaskSlot({
      playwrightMemAvailableMinMb: 1100,
      readMemAvailableMb: () => 850
    });
    const warnings: string[] = [];
    const execBrowserFn = vi.fn(async () => {
      throw new Error("should not spawn browser on low memory");
    });

    const autoRenderer = new CardRenderer({
      config: makeConfig(cacheAuto, { render: { mode: "auto", isolate_cgroup: false } }),
      heavySlot: lowMemSlot,
      findBrowserFn: () => ({ binary: "/mock/chrome", name: "chrome" }),
      execBrowserFn,
      logger: { warn: (msg) => warnings.push(msg) }
    });

    const png = await autoRenderer.render(
      "help",
      { title: "Fallback", bot_name: "pear", items: [] },
      { groupId: TEST_GROUP, userKey: "k_1" }
    );
    expect(execBrowserFn).not.toHaveBeenCalled();
    expect(lowMemSlot.status().busy).toBe(false);
    expect((await sharp(png).metadata()).width).toBe(1080);
    expect(warnings.some((w) => w.includes("insufficient_memory"))).toBe(true);

    // Browser failure also falls back in auto mode and releases slot
    const okMemSlot = new HeavyTaskSlot({
      playwrightMemAvailableMinMb: 1100,
      readMemAvailableMb: () => 1600
    });
    const failingAuto = new CardRenderer({
      config: makeConfig(makeTempDir("auto-fail-"), { render: { mode: "auto", isolate_cgroup: false } }),
      heavySlot: okMemSlot,
      findBrowserFn: () => ({ binary: "/mock/chrome", name: "chrome" }),
      execBrowserFn: async () => {
        throw new Error("crash");
      },
      logger: { warn: () => {} }
    });
    const fallbackPng = await failingAuto.render(
      "help",
      { title: "AfterCrash", bot_name: "pear", items: [] },
      { groupId: TEST_GROUP, userKey: "k_1" }
    );
    expect(okMemSlot.status().busy).toBe(false);
    expect((await sharp(fallbackPng).metadata()).width).toBe(1080);

    // Strict playwright mode throws RenderError on low memory
    const strictLowMem = new CardRenderer({
      config: makeConfig(makeTempDir("strict-lowmem-"), { render: { mode: "playwright", isolate_cgroup: false } }),
      heavySlot: lowMemSlot,
      findBrowserFn: () => ({ binary: "/mock/chrome", name: "chrome" }),
      execBrowserFn
    });
    await expect(
      strictLowMem.render("help", { title: "Fail" }, { groupId: TEST_GROUP, userKey: "k_1" })
    ).rejects.toThrow(RenderError);
    expect(lowMemSlot.status().busy).toBe(false);

    // Strict playwright mode throws RenderError when browser missing
    const strictNoBrowser = new CardRenderer({
      config: makeConfig(makeTempDir("strict-nobin-"), { render: { mode: "playwright", isolate_cgroup: false } }),
      findBrowserFn: () => null
    });
    await expect(
      strictNoBrowser.render("help", { title: "Fail" }, { groupId: TEST_GROUP, userKey: "k_1" })
    ).rejects.toThrow(RenderError);
  });

  it("integrates with M2 T0 plugins (/help, @群友 /x, /forkrank, /更新日志) returning 1080px PNG replies", async () => {
    const workDir = makeTempDir("t0-render-int-");
    const changelogPath = join(workDir, "changelog.yaml");
    writeFileSync(
      changelogPath,
      [
        "versions:",
        "  - version: '2.0.0'",
        "    date: '2026-12-20'",
        "    title: 'Render integration'",
        "    changes:",
        "      - 'Added Bento 540px cards'",
        "      - 'Added resvg fallback'"
      ].join("\n"),
      "utf8"
    );

    const cacheDir = join(workDir, "cache");
    const config = makeConfig(cacheDir, { render: { mode: "satori" } });
    const db = openDatabase(":memory:");
    openDbs.push(db);
    const adapter = new MockDriverAdapter();
    const avatarPng = await makeSyntheticPng(24, 24);
    adapter.setAvatar(PEER_NAME, avatarPng, "sig_synth");

    const breaker = new CircuitBreaker({ clock: () => 1_766_210_400 });
    const gateway = new OutboundGateway(adapter, config, {
      breaker,
      clock: () => 1_766_210_400,
      wallClock: () => 1_766_210_400,
      sleeper: async () => {},
      rng: () => 0
    });
    const messagesRepo = new MessagesRepo(db);
    const memoryRepo = new MemoryRepo(db);
    const registry = new PluginRegistry();
    for (const plugin of createBuiltinT0Plugins({ changelogPath })) {
      registry.register(plugin);
    }
    const control: BotControlPort = {
      paused: false,
      setPaused(paused: boolean) {
        this.paused = paused;
      },
      getAvatarSig() {
        return "sig_synth";
      }
    };
    const renderer = new CardRenderer({ config, db });
    const ctx: PluginContext = {
      config,
      adapter,
      gateway,
      messagesRepo,
      memoryRepo,
      renderer,
      control,
      registry,
      nowSec: () => 1_766_210_400
    };

    const commands = [
      makeEvent({ seq: 1, content: "/help" }),
      makeEvent({ seq: 2, content: `@${PEER_NAME} /x too loud`, mentions: [PEER_NAME] }),
      makeEvent({ seq: 3, content: "/forkrank" }),
      makeEvent({ seq: 4, content: "/更新日志" })
    ];

    for (const event of commands) {
      const plugin = registry.findMatch(event, ctx, "T0");
      expect(plugin).not.toBeNull();
      const reply = await plugin!.handle(event, ctx);
      expect(reply?.kind).toBe("image");
      if (reply?.kind === "image") {
        expect(reply.png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
        const meta = await sharp(reply.png).metadata();
        expect(meta.width).toBe(1080);
      }
    }

    const cachedTemplates = db
      .prepare("SELECT template FROM card_cache ORDER BY template ASC")
      .all() as Array<{ template: string }>;
    expect(cachedTemplates.map((row) => row.template)).toEqual([
      "changelog",
      "fork",
      "forkrank",
      "help"
    ]);
  });
});
