import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import Database from "better-sqlite3";
import { describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import { MIGRATION_001_M1_CORE } from "../src/store/migrations/001_m1_core.js";
import {
  LlmError,
  LlmQuotaExceededError,
  LlmTimeoutError,
  LlmToolUnsupportedError,
  LlmVisionPayloadError,
  MagpieLlmClient,
  hasImagePayload,
  normalizeMessages
} from "../src/llm/client.js";
import {
  MAGPIE_PROVIDER_ID,
  buildClientIdentity,
  buildEpochSessionId,
  buildMagpieModel,
  buildMagpieModels,
  buildOpenAICompletionsCompat,
  buildThinkingPayload,
  expectedMagpieAgentName,
  normalizeAsciiSessionId,
  resolveModelIdForTier,
  resolveUserAgent
} from "../src/llm/compat.js";
import {
  containsLeakedToolMarkup,
  formatDate,
  formatTs,
  extractEmojis,
  normalizeEmojiKey,
  normalizeWs,
  redactSensitiveLeaks,
  sanitizeOutgoingText,
  sanitizeUntrusted,
  splitGraphemes,
  splitSmartChunks,
  stripDisallowedEmojis,
  stripLeakedToolMarkup,
  stripQuoteBlock,
  truncateGraphemes
} from "../src/llm/text.js";
import {
  DailyQuotaTracker,
  InMemoryUsageSink,
  SqliteUsageSink,
  estimateCostUsd,
  extractUsageMetrics,
  isChinaWorkdayPeak
} from "../src/llm/usage-tracker.js";
import {
  DSML_EMPTY_FALLBACK,
  buildZone0SystemPrompt,
  enforceOutboundHygiene,
  isProactiveSkipToken
} from "../src/llm/dsml-filter.js";

function makeTestConfig() {
  return parseConfig({
    bot: { owner_wxids: ["owner_test"] },
    llm: {
      base_url: "http://127.0.0.1:3425/v1",
      daily_call_cap: 5
    }
  });
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" }
  });
}

function sseResponse(events: string[], status = 200): Response {
  const encoder = new TextEncoder();
  const stream = new ReadableStream<Uint8Array>({
    start(controller) {
      for (const evt of events) {
        controller.enqueue(encoder.encode(evt));
      }
      controller.close();
    }
  });
  return new Response(stream, {
    status,
    headers: { "Content-Type": "text/event-stream" }
  });
}

describe("llm/text DSML and tool-markup sanitizer", () => {
  it("detects and strips DSML blocks, unclosed calls, tool_call, and function_calls", () => {
    const samples = [
      '好的<｜DSML｜calls><｜DSML｜invoke name="web_search"><｜DSML｜parameter name="q">test</｜DSML｜parameter></｜DSML｜invoke></｜DSML｜calls>查到了',
      '等下<|DSML|invoke name="search">unclosed payload',
      '前缀<tool_call>{"name":"foo"}</tool_call>后缀',
      "前缀<function_calls><invoke name=\"bar\"></invoke></function_calls>后缀",
      '残留<invoke name="baz">参数'
    ];
    for (const s of samples) {
      expect(containsLeakedToolMarkup(s)).toBe(true);
    }
    expect(stripLeakedToolMarkup(samples[0] ?? "")).toBe("好的查到了");
    expect(stripLeakedToolMarkup(samples[1] ?? "")).toBe("等下");
    expect(stripLeakedToolMarkup(samples[2] ?? "")).toBe("前缀后缀");
    expect(stripLeakedToolMarkup(samples[3] ?? "")).toBe("前缀后缀");
    expect(stripLeakedToolMarkup(samples[4] ?? "")).toBe("残留参数");
  });

  it("leaves normal prose untouched", () => {
    const prose = "今天去打副本吗？2 < 3 而且 a | b 都很正常";
    expect(containsLeakedToolMarkup(prose)).toBe(false);
    expect(stripLeakedToolMarkup(prose)).toBe(prose);
  });
});

describe("llm/dsml-filter outbound hygiene and Zone 0 prompt", () => {
  it("strips leading role labels and falls back when only a label remains", () => {
    const opts = { botName: "testbot", maxChars: 500 };
    expect(enforceOutboundHygiene("[回答] 你好呀", opts)).toBe("你好呀");
    expect(enforceOutboundHygiene("[回答] [回答] 你好呀", opts)).toBe("你好呀");
    expect(enforceOutboundHygiene("【回答】你好呀", opts)).toBe("你好呀");
    expect(enforceOutboundHygiene("[提问] 你好呀", opts)).toBe("你好呀");
    expect(enforceOutboundHygiene("[回答] [回答] ", opts)).toBe(DSML_EMPTY_FALLBACK);
    expect(enforceOutboundHygiene("【回答】 [提问] ", opts)).toBe(DSML_EMPTY_FALLBACK);
  });

  it("Zone 0 rule 5 uses natural group-member wording and avoids technical terms", () => {
    const prompt = buildZone0SystemPrompt(makeTestConfig());
    expect(prompt).toContain("没刷出来");
    expect(prompt).not.toContain("解析失败");
  });

  it("isProactiveSkipToken accepts skip tokens, wrapped directives, and explanations without false positives", () => {
    const truthy = [
      "[SKIP]",
      "[SKIP] 因为不自然",
      "SKIP: 不接",
      "[SKIP]\n因为不自然",
      "NO REPLY",
      "NO-REPLY: skip",
      "**SKIP** 不接",
      "`SKIP` 不接",
      "[PASS] off topic",
      "沉默：先不插话",
      "【跳过】不接",
      "跳过\n不自然",
      "PASS off topic",
      "SKIP 不接",
      "SKIP（不接）",
      "沉默 先不接",
      "跳过 不接"
    ];
    for (const sample of truthy) {
      expect(isProactiveSkipToken(sample), sample).toBe(true);
    }

    const falsy = [
      "pass掉算了",
      "skip吧",
      "跳过这关就行",
      "这个我沉默了",
      "Skip the intro",
      "Pass me the salt",
      "沉默了一会儿"
    ];
    for (const sample of falsy) {
      expect(isProactiveSkipToken(sample), sample).toBe(false);
    }
  });
});

describe("llm/text sanitizeOutgoingText", () => {
  it("strips markdown formatting while preserving dunders and URLs", () => {
    const input = [
      "梨🐱: ```python",
      "## 标题",
      "- **重点内容** 和 __加粗文字__ 还有 *强调* 和 _斜体_",
      "- 函数名 `__init__` 与 __my_var__ 以及 2 * 3 * 4 要保留",
      "- 看 [文档](https://example.com/a_b__c?x=1&y=2) 和 __https://example.com/path__",
      "[张三 12-20 14:30] 说了什么",
      "```",
      "希望对你有帮助！"
    ].join("\n");

    const out = sanitizeOutgoingText(input);
    expect(out).not.toContain("```");
    expect(out).not.toContain("## ");
    expect(out).not.toContain("**");
    expect(out).not.toContain("[张三 12-20 14:30]");
    expect(out).not.toContain("梨🐱:");
    expect(out).not.toContain("希望对你有帮助");
    expect(out).toContain("重点内容");
    expect(out).toContain("加粗文字");
    expect(out).toContain("强调");
    expect(out).toContain("斜体");
    expect(out).toContain("__init__");
    expect(out).toContain("__my_var__");
    expect(out).toContain("2 * 3 * 4");
    expect(out).toContain("文档 https://example.com/a_b__c?x=1&y=2");
    expect(out).toContain("https://example.com/path");
  });

  it("handles bare md links, empty-label links, and customer-service-only replies", () => {
    expect(sanitizeOutgoingText("[](https://example.com)")).toBe("https://example.com");
    expect(sanitizeOutgoingText("[https://example.com](https://example.com)")).toBe(
      "https://example.com"
    );
    expect(sanitizeOutgoingText("还有什么可以帮你吗？")).toBe("还有什么可以帮你吗？");
  });
});

describe("llm/text redactSensitiveLeaks", () => {
  it("redacts API keys, Bearer headers, /secrets/ paths, and auth query params", () => {
    const sample =
      "token=sk-proj-1234567890abcdefghijklmnop Bearer eyJhbGciOiJIUzI1NiJ9.abcdef " +
      "path=/home/ubuntu/wechat-group-bot/secrets/bot.env bare=/secrets/key.txt " +
      "win=C:\\app\\secrets\\bot.env url=http://127.0.0.1:3430/?k=secret123456 " +
      "MAGPIE_API_KEY=supersecretvalue";
    const out = redactSensitiveLeaks(sample);
    expect(out).not.toContain("sk-proj-1234567890abcdefghijklmnop");
    expect(out).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(out).not.toContain("/secrets/bot.env");
    expect(out).not.toContain("/secrets/key.txt");
    expect(out).not.toContain("secrets\\bot.env");
    expect(out).not.toContain("secret123456");
    expect(out).not.toContain("supersecretvalue");
    expect(out).toContain("[REDACTED]");
  });

  it("does not false-positive on normal hyphenated words containing sk-", () => {
    const normal = "今天做 task-1234567890abcdef 和 risk-management-check 没问题";
    expect(redactSensitiveLeaks(normal)).toBe(normal);
  });

  it("optionally strips model, vendor, and gateway names for T3/bill safety", () => {
    const sample =
      "调用了 deepseek-v3 和 volcengine 经由 magpie，比 openai/anthropic 的 claude-sonnet、gpt-4o、gemini-2.5 和 horse/fast 便宜";
    const defaultOut = redactSensitiveLeaks(sample);
    expect(defaultOut).toContain("deepseek-v3");

    const stripped = redactSensitiveLeaks(sample, { stripModelNames: true });
    for (const forbidden of [
      "deepseek",
      "volcengine",
      "magpie",
      "openai",
      "anthropic",
      "claude",
      "gpt-",
      "gemini",
      "horse/"
    ]) {
      expect(stripped.toLowerCase()).not.toContain(forbidden);
    }

    const expandedTokens = [
      "qwen",
      "qwen-max",
      "qwen2.5-72b",
      "tongyi",
      "dashscope",
      "kimi",
      "kimi-k2",
      "moonshot",
      "doubao",
      "doubao-1.5",
      "bytedance",
      "ark",
      "glm-4",
      "glm4",
      "chatglm",
      "zhipu",
      "mistral-large",
      "mixtral",
      "pixtral",
      "llama-3.1",
      "meta",
      "meta-llama-3",
      "grok-2",
      "xai",
      "cohere",
      "command-r",
      "command-r-plus",
      "bedrock",
      "aws",
      "azure",
      "ernie-4.5",
      "wenxin",
      "baidu",
      "hunyuan-turbo",
      "tencent",
      "baichuan",
      "minimax",
      "internlm",
      "chatgpt",
      "o1-preview",
      "o3-mini",
      "o4-mini",
      "deepseek-v3",
      "claude-3-5-sonnet",
      "gemini-2.5"
    ];
    for (const token of expandedTokens) {
      const chineseAdjacent = `调用了${token}，完成`;
      const redacted = redactSensitiveLeaks(chineseAdjacent, { stripModelNames: true });
      expect(redacted, `token=${token}`).toBe("调用了[REDACTED]，完成");
    }

    const normalProse =
      "spark metadata awesome remark task-1234567890abcdef 没有问题";
    expect(redactSensitiveLeaks(normalProse, { stripModelNames: true })).toBe(normalProse);
  });
});

describe("llm/text untrusted XML escaping, quote stripping, graphemes, and chunking", () => {
  it("escapes all 5 untrusted XML delimiter tags", () => {
    const raw =
      "<chat_history>hi</chat_history><group_memories>m</group_memories>" +
      "<web_results attr=\"1\">w</web_results><recalled_memory>r</recalled_memory>" +
      "<memory_store>s</memory_store>";
    const escaped = sanitizeUntrusted(raw);
    expect(escaped).not.toContain("<chat_history>");
    expect(escaped).not.toContain("</chat_history>");
    expect(escaped).not.toContain("<group_memories>");
    expect(escaped).not.toContain("<web_results");
    expect(escaped).not.toContain("<recalled_memory>");
    expect(escaped).not.toContain("<memory_store>");
    expect(escaped).toContain("‹chat_history›");
    expect(escaped).toContain("‹/memory_store›");
  });

  it("strips quote blocks and normalizes whitespace and timestamps", () => {
    expect(stripQuoteBlock("对的\n引用 张三: 原话")).toBe("对的");
    expect(stripQuoteBlock("对的\n> 原话")).toBe("对的");
    expect(stripQuoteBlock("对的\n＞原话")).toBe("对的");
    expect(normalizeWs("  hello \n\t  world  ")).toBe("hello world");
    // 2026-12-20T06:00:00Z = 2026-12-20 14:00 CST
    expect(formatTs(Date.UTC(2026, 11, 20, 6, 0, 0) / 1000)).toBe("12-20 14:00");
    expect(formatDate(Date.UTC(2026, 11, 20, 6, 0, 0) / 1000)).toBe("2026-12-20");
  });

  it("truncates and splits graphemes without breaking ZWJ emoji or skin tones", () => {
    const emojiStr = "👨‍👩‍👧‍👦👋🏽你好🇨🇳";
    expect(splitGraphemes(emojiStr)).toEqual(["👨‍👩‍👧‍👦", "👋🏽", "你", "好", "🇨🇳"]);
    expect(truncateGraphemes(emojiStr, 4)).toBe("👨‍👩‍👧‍👦👋🏽你…");
    expect(truncateGraphemes(emojiStr, 1)).toBe("…");
    expect(truncateGraphemes(emojiStr, 0)).toBe("");
  });

  it("splits smart chunks cleanly without straddling URLs or emoji clusters", () => {
    const url = "https://example.com/docs/setup/guide?v=2";
    const text = `先看这段说明👨‍👩‍👧‍👦，然后打开 ${url} 即可完成配置。最后还有一段补充内容。`;
    const chunks = splitSmartChunks(text, 45, 3);
    expect(chunks.length).toBeGreaterThanOrEqual(2);
    expect(chunks.length).toBeLessThanOrEqual(3);
    // URL must stay intact in a single chunk
    expect(chunks.some((chunk) => chunk.includes(url))).toBe(true);
    // No broken surrogate halves
    for (const chunk of chunks) {
      expect(chunk).not.toMatch(/[\uD800-\uDBFF](?![\uDC00-\uDFFF])/);
      expect(chunk).not.toMatch(/(?<![\uD800-\uDBFF])[\uDC00-\uDFFF]/);
    }
  });

  it("caps smart chunks at maxChunks with trailing ellipsis when overflowing", () => {
    const longText = "甲乙丙丁戊己庚辛壬癸。".repeat(30);
    const chunks = splitSmartChunks(longText, 30, 2);
    expect(chunks).toHaveLength(2);
    expect(chunks[1]?.endsWith("…")).toBe(true);
    expect(splitGraphemes(chunks[1] ?? "").length).toBeLessThanOrEqual(30);
  });
});

describe("llm/compat pi-ai builder and role identity", () => {
  it("maps config compat to verified pi-ai@1.10.0 OpenAICompletionsCompat", () => {
    const cfg = makeTestConfig();
    const compat = buildOpenAICompletionsCompat(cfg.llm.compat);
    expect(compat.supportsStore).toBe(false);
    expect(compat.supportsDeveloperRole).toBe(false);
    expect(compat.supportsReasoningEffort).toBe(false);
    expect(compat.requiresNonNullAssistantContent).toBe(true);
    expect(compat.requiresReasoningContentOnAssistantMessages).toBe(false);
    expect(compat.thinkingFormat).toBe("deepseek");
    expect(compat.promptCacheKeyMode).toBe("enabled");
    expect(compat.sendSessionAffinityHeaders).toBe(true);
    expect(compat.sessionAffinityFormat).toBe("openai");

    const noneCompat = buildOpenAICompletionsCompat({
      ...cfg.llm.compat,
      thinkingFormat: "none",
      sessionAffinityFormat: "none"
    });
    expect("thinkingFormat" in noneCompat).toBe(false);
    expect("sessionAffinityFormat" in noneCompat).toBe(false);
  });

  it("builds role-scoped ClientIdentity matching Magpie slash-strip rule", () => {
    const cfg = makeTestConfig();
    const live = buildClientIdentity("live", cfg.llm);
    const shadow = buildClientIdentity("shadow", cfg.llm);
    const swarm = buildClientIdentity("swarm", cfg.llm);

    expect(live.attribution).toBeNull();
    expect(shadow.attribution).toBeNull();
    expect(swarm.attribution).toBeNull();
    expect(expectedMagpieAgentName(resolveUserAgent("live", cfg.llm))).toBe("wechat-bot-ts");
    expect(expectedMagpieAgentName(resolveUserAgent("shadow", cfg.llm))).toBe(
      "wechat-bot-ts-shadow"
    );
    expect(expectedMagpieAgentName(resolveUserAgent("swarm", cfg.llm))).toBe("wechat-bot-swarm");
  });

  it("builds Magpie model and Models registry with tier resolution and thinking payload", async () => {
    const cfg = makeTestConfig();
    const model = buildMagpieModel(cfg, "live");
    expect(model.provider).toBe(MAGPIE_PROVIDER_ID);
    expect(model.api).toBe("openai-completions");
    expect(model.baseUrl).toBe("http://127.0.0.1:3425/v1");
    expect(model.reasoning).toBe(true);
    expect(model.compat?.requiresNonNullAssistantContent).toBe(true);

    const models = buildMagpieModels(cfg, "shadow");
    expect(models.getProvider(MAGPIE_PROVIDER_ID)).toBeDefined();
    expect(models.getModel(MAGPIE_PROVIDER_ID, cfg.llm.fast_model)).toBeDefined();
    expect(models.getModel(MAGPIE_PROVIDER_ID, cfg.llm.smart_model)).toBeDefined();
    const auth = await models.getAuth(MAGPIE_PROVIDER_ID);
    expect(auth?.auth.apiKey).toBeTruthy();

    expect(resolveModelIdForTier(cfg.llm, "ocr")).toBe(cfg.llm.fast_model);
    expect(resolveModelIdForTier(cfg.llm, "t1")).toBe(cfg.llm.fast_model);
    expect(resolveModelIdForTier(cfg.llm, "t2")).toBe(cfg.llm.smart_model);
    expect(resolveModelIdForTier(cfg.llm, "compaction")).toBe(cfg.llm.smart_model);
    expect(resolveModelIdForTier(cfg.llm, "dreaming")).toBe(cfg.llm.smart_model);
    expect(resolveModelIdForTier(cfg.llm, "t3")).toBe(cfg.llm.t3_model);

    expect(buildThinkingPayload(false)).toEqual({ thinking: { type: "disabled" } });
    expect(buildThinkingPayload(true)).toEqual({});
  });
});

describe("llm/usage-tracker metrics, pricing, sinks, and quota", () => {
  it("parses prompt_tokens_details.cached_tokens when prompt_cache_hit_tokens is null", () => {
    const metrics = extractUsageMetrics({
      prompt_tokens: 5738,
      completion_tokens: 120,
      total_tokens: 5858,
      prompt_cache_hit_tokens: null,
      prompt_tokens_details: { cached_tokens: 5632 },
      completion_tokens_details: { reasoning_tokens: 45 }
    });
    expect(metrics).toEqual({
      inputTokens: 106,
      outputTokens: 120,
      cacheReadTokens: 5632,
      cacheWriteTokens: 0,
      reasoningTokens: 45,
      totalTokens: 5858
    });
  });

  it("falls back to prompt_cache_hit_tokens and pi-ai cacheRead format", () => {
    const ds = extractUsageMetrics({
      prompt_tokens: 1000,
      prompt_cache_hit_tokens: 512,
      completion_tokens: 50,
      reasoning_tokens: 80
    });
    expect(ds.inputTokens).toBe(488);
    expect(ds.cacheReadTokens).toBe(512);
    expect(ds.reasoningTokens).toBe(50);

    const pi = extractUsageMetrics({
      input: 200,
      output: 30,
      cacheRead: 800,
      cacheWrite: 100,
      reasoning: 10
    });
    expect(pi).toEqual({
      inputTokens: 200,
      outputTokens: 30,
      cacheReadTokens: 800,
      cacheWriteTokens: 100,
      reasoningTokens: 10,
      totalTokens: 1130
    });
  });

  it("computes China workday peak vs off-peak 6-price USD cost accurately", () => {
    const cfg = makeTestConfig();
    // 2026-12-21 is Monday in Asia/Shanghai (UTC+8)
    const mon0859 = Date.UTC(2026, 11, 21, 0, 59, 0);
    const mon0900 = Date.UTC(2026, 11, 21, 1, 0, 0);
    const mon1200 = Date.UTC(2026, 11, 21, 4, 0, 0);
    const mon1400 = Date.UTC(2026, 11, 21, 6, 0, 0);
    const mon1800 = Date.UTC(2026, 11, 21, 10, 0, 0);
    // 2026-12-20 is Sunday
    const sun1000 = Date.UTC(2026, 11, 20, 2, 0, 0);

    expect(isChinaWorkdayPeak(mon0859)).toBe(false);
    expect(isChinaWorkdayPeak(mon0900)).toBe(true);
    expect(isChinaWorkdayPeak(mon1200)).toBe(false);
    expect(isChinaWorkdayPeak(mon1400)).toBe(true);
    expect(isChinaWorkdayPeak(mon1800)).toBe(false);
    expect(isChinaWorkdayPeak(sun1000)).toBe(false);
    expect(isChinaWorkdayPeak(mon0900, "Asia/Shanghai", new Set(["2026-12-21"]))).toBe(false);

    const metrics = {
      inputTokens: 1_000_000,
      cacheReadTokens: 1_000_000,
      cacheWriteTokens: 0,
      outputTokens: 1_000_000,
      reasoningTokens: 0,
      totalTokens: 3_000_000
    };
    expect(estimateCostUsd(metrics, cfg.llm.fallback_pricing, mon0859)).toBeCloseTo(
      0.15 + 0.003 + 0.6,
      8
    );
    expect(estimateCostUsd(metrics, cfg.llm.fallback_pricing, mon0900)).toBeCloseTo(
      0.3 + 0.006 + 1.2,
      8
    );
  });

  it("writes usage rows cleanly into real migration 001_m1_core llm_usage table", () => {
    const db = new Database(":memory:");
    db.exec(MIGRATION_001_M1_CORE.sql);
    const sink = new SqliteUsageSink(db);
    sink.record({
      tsMs: Date.UTC(2026, 11, 21, 1, 0, 0),
      tier: "t1",
      model: "group/fast",
      userAgent: "wechat-bot-ts-shadow/2.0",
      agent: "wechat-bot-ts-shadow",
      groupId: "grp_1",
      shadow: true,
      latencyMs: 412,
      ok: true,
      metrics: {
        inputTokens: 106,
        cacheReadTokens: 5632,
        cacheWriteTokens: 0,
        outputTokens: 20,
        reasoningTokens: 0,
        totalTokens: 5758
      },
      costUsd: 0.00012,
      isPeak: true,
      thinkingEnabled: false,
      hasImages: false
    });
    const row = db.prepare("SELECT * FROM llm_usage").get() as Record<string, unknown>;
    expect(row.tier).toBe("t1");
    expect(row.prompt_tokens).toBe(5738);
    expect(row.cache_read_tokens).toBe(5632);
    expect(row.uncached_input_tokens).toBe(106);
    expect(row.shadow).toBe(1);
    expect(row.is_peak).toBe(1);
    expect(row.user_agent).toBe("wechat-bot-ts-shadow/2.0");
    db.close();
  });

  it("enforces daily_call_cap while isolating shadow calls and rolling over at CST midnight", () => {
    let nowMs = Date.UTC(2026, 11, 20, 15, 59, 0); // 23:59 CST
    const tracker = new DailyQuotaTracker(2, { clock: () => nowMs });
    expect(tracker.tryConsume(true)).toBe(true);
    expect(tracker.tryConsume(true)).toBe(true);
    expect(tracker.getShadowUsedToday()).toBe(2);
    expect(tracker.getUsedToday()).toBe(0);
    expect(tracker.getRemaining()).toBe(2);

    expect(tracker.tryConsume(false)).toBe(true);
    expect(tracker.tryConsume(false)).toBe(true);
    expect(tracker.tryConsume(false)).toBe(false);
    // Shadow still passes even when live quota is exhausted
    expect(tracker.tryConsume(true)).toBe(true);

    // Advance 2 minutes past CST midnight
    nowMs += 2 * 60 * 1000;
    expect(tracker.getUsedToday()).toBe(0);
    expect(tracker.getShadowUsedToday()).toBe(0);
    expect(tracker.tryConsume(false)).toBe(true);
  });
});

describe("llm/client MagpieLlmClient", () => {
  it("injects thinking: disabled for ocr/t1 and omits for t2/t3/compaction/dreaming", async () => {
    const cfg = parseConfig({
      bot: { owner_wxids: ["owner_test"] },
      llm: {
        base_url: "http://127.0.0.1:3425/v1",
        daily_call_cap: 10
      }
    });
    const capturedBodies: Record<string, unknown>[] = [];
    const capturedUas: string[] = [];
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      capturedBodies.push(JSON.parse(String(init?.body)) as Record<string, unknown>);
      const headers = new Headers(init?.headers);
      capturedUas.push(headers.get("User-Agent") ?? "");
      return jsonResponse({
        choices: [{ message: { content: "ok" }, finish_reason: "stop" }],
        usage: {
          prompt_tokens: 17,
          completion_tokens: 1,
          prompt_cache_hit_tokens: null,
          prompt_tokens_details: { cached_tokens: 0 },
          completion_tokens_details: { reasoning_tokens: 0 }
        }
      });
    });

    const sink = new InMemoryUsageSink();
    const client = new MagpieLlmClient({
      config: cfg,
      role: "live",
      fetchFn,
      usageSink: sink
    });

    for (const tier of ["ocr", "t1", "t2", "t3", "compaction", "dreaming"] as const) {
      await client.chat({
        tier,
        messages: [{ role: "user", content: "hi" }],
        sessionId: "group:1:ep1"
      });
    }

    expect(capturedBodies[0]?.thinking).toEqual({ type: "disabled" });
    expect(capturedBodies[1]?.thinking).toEqual({ type: "disabled" });
    expect(capturedBodies[2]?.thinking).toBeUndefined();
    expect(capturedBodies[3]?.thinking).toBeUndefined();
    expect(capturedBodies[4]?.thinking).toBeUndefined();
    expect(capturedBodies[5]?.thinking).toBeUndefined();
    expect(capturedBodies[0]?.prompt_cache_key).toBe("group:1:ep1");
    expect(capturedBodies[0]?.reasoning_effort).toBeUndefined();
    expect(capturedUas.every((ua) => ua === "wechat-bot-ts/2.0")).toBe(true);
    expect(sink.getRecords()).toHaveLength(6);
  });

  it("normalizes null assistant content to empty string without mutating caller input", async () => {
    const cfg = makeTestConfig();
    const messages = [
      { role: "user" as const, content: "search" },
      {
        role: "assistant" as const,
        content: null,
        tool_calls: [{ id: "c1", type: "function" as const, function: { name: "ws", arguments: "{}" } }]
      },
      { role: "tool" as const, tool_call_id: "c1", content: "result" }
    ];
    const normalized = normalizeMessages(messages, cfg.llm.compat);
    expect(normalized[1]?.content).toBe("");
    expect(messages[1]?.content).toBeNull();

    let sentBody: Record<string, unknown> = {};
    const fetchFn = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      sentBody = JSON.parse(String(init?.body)) as Record<string, unknown>;
      return jsonResponse({
        choices: [{ message: { content: "done" } }],
        usage: { prompt_tokens: 10, completion_tokens: 2 }
      });
    });
    const client = new MagpieLlmClient({ config: cfg, fetchFn });
    await client.chat({ tier: "t1", messages });
    const sentMessages = sentBody.messages as Array<Record<string, unknown>>;
    expect(sentMessages[1]?.content).toBe("");
  });

  it("NEVER misclassifies HTTP 400 with image payload as LlmToolUnsupportedError", async () => {
    const cfg = makeTestConfig();
    const imageMessages = [
      {
        role: "user" as const,
        content: [
          { type: "text" as const, text: "看图" },
          {
            type: "image_url" as const,
            image_url: { url: "data:image/png;base64,iVBORw0KGgo=", detail: "high" as const }
          }
        ]
      }
    ];
    expect(hasImagePayload(imageMessages)).toBe(true);

    const fetchFn = vi.fn(async () =>
      jsonResponse({ error: { message: "bad request" } }, 400)
    );
    const client = new MagpieLlmClient({ config: cfg, fetchFn });

    await expect(
      client.chat({
        tier: "t1",
        messages: imageMessages,
        tools: [{ type: "function", function: { name: "web_search", parameters: {} } }]
      })
    ).rejects.toBeInstanceOf(LlmVisionPayloadError);

    // Even if error text mentions tools, image payload must never map to LlmToolUnsupportedError
    const toolTextFetch = vi.fn(async () =>
      jsonResponse({ error: { message: "invalid tools parameter" } }, 400)
    );
    const toolTextClient = new MagpieLlmClient({ config: cfg, fetchFn: toolTextFetch });
    await expect(
      toolTextClient.chat({
        tier: "t1",
        messages: imageMessages,
        tools: [{ type: "function", function: { name: "web_search", parameters: {} } }]
      })
    ).rejects.toBeInstanceOf(LlmVisionPayloadError);

    // Without images, HTTP 400 with tools classifies as LlmToolUnsupportedError
    await expect(
      client.chat({
        tier: "t1",
        messages: [{ role: "user", content: "hi" }],
        tools: [{ type: "function", function: { name: "web_search", parameters: {} } }]
      })
    ).rejects.toBeInstanceOf(LlmToolUnsupportedError);
  });

  it("retries once on transient 503 and raises LlmTimeoutError on timeout", async () => {
    const cfg = makeTestConfig();
    let calls = 0;
    const retryFetch = vi.fn(async () => {
      calls += 1;
      if (calls === 1) {
        return jsonResponse({ error: "temporary" }, 503);
      }
      return jsonResponse({
        choices: [{ message: { content: "recovered" } }],
        usage: { prompt_tokens: 100, completion_tokens: 10 }
      });
    });
    const client = new MagpieLlmClient({ config: cfg, fetchFn: retryFetch });
    const res = await client.chat({ tier: "t1", messages: [{ role: "user", content: "hi" }] });
    expect(res.content).toBe("recovered");
    expect(calls).toBe(2);

    const timeoutFetch = vi.fn(async (_url: string | URL | Request, init?: RequestInit) => {
      return await new Promise<Response>((_resolve, reject) => {
        init?.signal?.addEventListener("abort", () => {
          reject(new DOMException("aborted", "TimeoutError"));
        });
      });
    });
    const timeoutClient = new MagpieLlmClient({ config: cfg, fetchFn: timeoutFetch });
    await expect(
      timeoutClient.chat({
        tier: "t1",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 15
      })
    ).rejects.toBeInstanceOf(LlmTimeoutError);
    expect(timeoutFetch).toHaveBeenCalledTimes(2);
  });

  it("enforces live quota, isolates shadow client calls, and parses SSE chatStream usage", async () => {
    const cfg = parseConfig({
      bot: { owner_wxids: ["owner_test"] },
      llm: { daily_call_cap: 1 }
    });
    const quota = new DailyQuotaTracker(1);
    const sink = new InMemoryUsageSink();

    const streamFetch = vi.fn(async () =>
      sseResponse([
        'data: {"choices":[{"delta":{"reasoning_content":"想一下"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"你好"}}]}\n\n',
        'data: {"choices":[{"delta":{"content":"世界"},"finish_reason":"stop"}]}\n\n',
        'data: {"choices":[],"usage":{"prompt_tokens":500,"completion_tokens":30,"prompt_cache_hit_tokens":null,"prompt_tokens_details":{"cached_tokens":256},"completion_tokens_details":{"reasoning_tokens":10}}}\n\n',
        "data: [DONE]\n\n"
      ])
    );

    const shadowClient = new MagpieLlmClient({
      config: cfg,
      role: "shadow",
      fetchFn: streamFetch,
      quotaTracker: quota,
      usageSink: sink
    });
    const gen = shadowClient.chatStream({
      tier: "t2",
      messages: [{ role: "user", content: "test" }]
    });
    const deltas: string[] = [];
    let finalRes;
    while (true) {
      const step = await gen.next();
      if (step.done) {
        finalRes = step.value;
        break;
      }
      deltas.push(`${step.value.type}:${step.value.delta}`);
    }
    expect(deltas).toEqual(["reasoning_delta:想一下", "text_delta:你好", "text_delta:世界"]);
    expect(finalRes.content).toBe("你好世界");
    expect(finalRes.reasoningContent).toBe("想一下");
    expect(finalRes.usage.cacheReadTokens).toBe(256);
    expect(finalRes.usage.inputTokens).toBe(244);
    expect(finalRes.usage.reasoningTokens).toBe(10);
    expect(quota.getUsedToday()).toBe(0);
    expect(quota.getShadowUsedToday()).toBe(1);
    expect(sink.getRecords()[0]?.shadow).toBe(true);
    expect(sink.getRecords()[0]?.agent).toBe("wechat-bot-ts-shadow");

    // Live client gets 1 call then quota error
    const liveClient = new MagpieLlmClient({
      config: cfg,
      role: "live",
      fetchFn: vi.fn(async () =>
        jsonResponse({
          choices: [{ message: { content: "ok" } }],
          usage: { prompt_tokens: 10, completion_tokens: 1 }
        })
      ),
      quotaTracker: quota,
      usageSink: sink
    });
    await liveClient.chat({ tier: "t1", messages: [{ role: "user", content: "1" }] });
    await expect(
      liveClient.chat({ tier: "t1", messages: [{ role: "user", content: "2" }] })
    ).rejects.toBeInstanceOf(LlmQuotaExceededError);
  });

  it("redacts secrets in upstream HTTP error messages", async () => {
    const cfg = makeTestConfig();
    const fetchFn = vi.fn(async () =>
      jsonResponse({ error: "invalid key sk-proj-999999999999999999999" }, 401)
    );
    const client = new MagpieLlmClient({ config: cfg, fetchFn });
    let caught: unknown;
    try {
      await client.chat({ tier: "t1", messages: [{ role: "user", content: "hi" }] });
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as Error).message).not.toContain("sk-proj-999999999999999999999");
  });

  it("times out chat() when body stalls after HTTP 200 headers", async () => {
    const cfg = makeTestConfig();
    const sink = new InMemoryUsageSink();
    let canceled = false;
    const fetchFn = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          canceled = true;
        }
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "application/json" }
      });
    });
    const client = new MagpieLlmClient({ config: cfg, fetchFn, usageSink: sink });
    await expect(
      client.chat({
        tier: "t1",
        messages: [{ role: "user", content: "hi" }],
        timeoutMs: 25
      })
    ).rejects.toBeInstanceOf(LlmTimeoutError);
    expect(canceled).toBe(true);
    expect(sink.getRecords()).toHaveLength(1);
    expect(sink.getRecords()[0]?.ok).toBe(false);
    expect(sink.getRecords()[0]?.errorCode).toBe("timeout");
  });

  it("times out chatStream() when SSE body stalls after HTTP 200 headers", async () => {
    const cfg = makeTestConfig();
    const sink = new InMemoryUsageSink();
    let canceled = false;
    const fetchFn = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        cancel() {
          canceled = true;
        }
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" }
      });
    });
    const client = new MagpieLlmClient({ config: cfg, fetchFn, usageSink: sink });
    const gen = client.chatStream({
      tier: "t1",
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 25
    });
    await expect(gen.next()).rejects.toBeInstanceOf(LlmTimeoutError);
    expect(canceled).toBe(true);
    expect(sink.getRecords()).toHaveLength(1);
    expect(sink.getRecords()[0]?.errorCode).toBe("timeout");
  });

  it("aborts chatStream() promptly when caller AbortController aborts mid-stream", async () => {
    const cfg = makeTestConfig();
    const sink = new InMemoryUsageSink();
    const ac = new AbortController();
    let canceled = false;
    const encoder = new TextEncoder();
    const fetchFn = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"第一段"}}]}\n\n'));
        },
        cancel() {
          canceled = true;
        }
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" }
      });
    });

    const client = new MagpieLlmClient({ config: cfg, fetchFn, usageSink: sink });
    const gen = client.chatStream({
      tier: "t1",
      messages: [{ role: "user", content: "hi" }],
      timeoutMs: 5000,
      signal: ac.signal
    });
    const first = await gen.next();
    expect(first.done).toBe(false);
    expect(first.value).toEqual({ type: "text_delta", delta: "第一段" });

    const nextPromise = gen.next();
    setTimeout(() => ac.abort(), 15);
    let caught: unknown;
    try {
      await nextPromise;
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).code).toBe("aborted");
    expect(canceled).toBe(true);
    expect(sink.getRecords()).toHaveLength(1);
    expect(sink.getRecords()[0]?.errorCode).toBe("aborted");
  });

  it("cancels reader and records usage when chatStream() consumer breaks early", async () => {
    const cfg = makeTestConfig();
    const sink = new InMemoryUsageSink();
    let canceled = false;
    const encoder = new TextEncoder();
    const fetchFn = vi.fn(async () => {
      const body = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"a"}}]}\n\n'));
          controller.enqueue(encoder.encode('data: {"choices":[{"delta":{"content":"b"}}]}\n\n'));
        },
        cancel() {
          canceled = true;
        }
      });
      return new Response(body, {
        status: 200,
        headers: { "Content-Type": "text/event-stream" }
      });
    });

    const client = new MagpieLlmClient({ config: cfg, fetchFn, usageSink: sink });
    const received: string[] = [];
    for await (const chunk of client.chatStream({
      tier: "t1",
      messages: [{ role: "user", content: "hi" }]
    })) {
      received.push(chunk.delta);
      break;
    }
    expect(received).toEqual(["a"]);
    expect(canceled).toBe(true);
    expect(sink.getRecords()).toHaveLength(1);
    expect(sink.getRecords()[0]?.ok).toBe(false);
    expect(sink.getRecords()[0]?.errorCode).toBe("consumer_aborted");
  });

  it("throws redacted LlmError on mid-stream SSE error payload and preserves prior usage", async () => {
    const cfg = makeTestConfig();
    const sink = new InMemoryUsageSink();
    const fetchFn = vi.fn(async () =>
      sseResponse([
        'data: {"choices":[],"usage":{"prompt_tokens":320,"completion_tokens":20,"prompt_tokens_details":{"cached_tokens":128}}}\n\n',
        'data: {"error":{"message":"upstream fail sk-proj-secret1234567890abcdef","code":502}}\n\n'
      ])
    );
    const client = new MagpieLlmClient({ config: cfg, fetchFn, usageSink: sink });
    let caught: unknown;
    try {
      for await (const _chunk of client.chatStream({
        tier: "t1",
        messages: [{ role: "user", content: "hi" }]
      })) {
        // drain
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).statusCode).toBe(502);
    expect((caught as LlmError).message).not.toContain("sk-proj-secret1234567890abcdef");
    expect(sink.getRecords()).toHaveLength(1);
    expect(sink.getRecords()[0]?.ok).toBe(false);
    expect(sink.getRecords()[0]?.metrics.inputTokens).toBe(192);
    expect(sink.getRecords()[0]?.metrics.cacheReadTokens).toBe(128);
    expect(sink.getRecords()[0]?.metrics.outputTokens).toBe(20);
  });

  it("throws LlmError(bad_response) when SSE stream ends empty with no finish_reason", async () => {
    const cfg = makeTestConfig();
    const sink = new InMemoryUsageSink();
    const fetchFn = vi.fn(async () => sseResponse(["data: [DONE]\n\n"]));
    const client = new MagpieLlmClient({ config: cfg, fetchFn, usageSink: sink });
    let caught: unknown;
    try {
      for await (const _chunk of client.chatStream({
        tier: "t1",
        messages: [{ role: "user", content: "hi" }]
      })) {
        // drain
      }
    } catch (error) {
      caught = error;
    }
    expect(caught).toBeInstanceOf(LlmError);
    expect((caught as LlmError).code).toBe("bad_response");
    expect(sink.getRecords()).toHaveLength(1);
    expect(sink.getRecords()[0]?.ok).toBe(false);
    expect(sink.getRecords()[0]?.errorCode).toBe("bad_response");
  });

  it("normalizes non-ASCII sessionId for ByteString-safe HTTP headers/body and avoids magpie-* loopback bearer token", async () => {
    // 1. normalizeAsciiSessionId
    expect(normalizeAsciiSessionId("group:1:ep1")).toBe("group:1:ep1");
    for (const raw of ["测试中文群_回归", "group with spaces", "grp\x07ctrl", "群:ep1"]) {
      const safe = normalizeAsciiSessionId(raw);
      expect(safe).toMatch(/^sid_[0-9a-f]{32}$/);
      expect(normalizeAsciiSessionId(raw)).toBe(safe);
    }

    // 2. buildEpochSessionId
    const ep1 = buildEpochSessionId("测试中文群_回归", "ep-a");
    const ep2 = buildEpochSessionId("测试中文群_回归", "ep-a");
    const epDiffGroup = buildEpochSessionId("测试中文群_另一", "ep-a");
    const epDiffEpoch = buildEpochSessionId("测试中文群_回归", "ep-b");
    expect(ep1).toMatch(/^ep_[0-9a-f]{32}$/);
    expect(ep2).toBe(ep1);
    expect(epDiffGroup).not.toBe(ep1);
    expect(epDiffEpoch).not.toBe(ep1);

    // 3. Loopback auth fallback must NOT start with `magpie-`
    const cfgLoopback = parseConfig({
      bot: { owner_wxids: ["wxid_synth_owner"] },
      llm: {
        base_url: "http://127.0.0.1:3425/v1",
        api_key_env: "MAGPIE_TEST_UNSET_KEY_XYZ"
      }
    });
    const models = buildMagpieModels(cfgLoopback, "shadow");
    const auth = await models.getAuth(MAGPIE_PROVIDER_ID);
    expect(auth?.auth.apiKey).toBe("local-loopback");
    expect(auth?.auth.apiKey?.startsWith("magpie-")).toBe(false);

    // 4. Real Node HTTP server + real fetch with Chinese sessionId
    let capturedHeaders: Record<string, string | string[] | undefined> = {};
    let capturedBody: Record<string, unknown> = {};
    const server = createServer((req, res) => {
      const chunks: Buffer[] = [];
      req.on("data", (chunk: Buffer) => chunks.push(chunk));
      req.on("end", () => {
        capturedHeaders = req.headers;
        capturedBody = JSON.parse(Buffer.concat(chunks).toString("utf8")) as Record<string, unknown>;
        res.writeHead(200, { "content-type": "application/json" });
        res.end(
          JSON.stringify({
            id: "cmpl-ascii",
            choices: [{ index: 0, message: { role: "assistant", content: "ok" }, finish_reason: "stop" }],
            usage: { prompt_tokens: 10, completion_tokens: 5 }
          })
        );
      });
    });
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const addr = server.address() as AddressInfo;
      const cfg = parseConfig({
        bot: { owner_wxids: ["wxid_synth_owner"] },
        llm: {
          base_url: `http://127.0.0.1:${addr.port}/v1`,
          api_key_env: "MAGPIE_TEST_UNSET_KEY_XYZ"
        }
      });
      const client = new MagpieLlmClient({ config: cfg, apiKey: "local-loopback" });
      const rawSessionId = "group:测试中文群_回归:epoch:ep1";
      const expectedSafe = normalizeAsciiSessionId(rawSessionId);
      const res = await client.chat({
        tier: "t1",
        sessionId: rawSessionId,
        messages: [{ role: "user", content: "你好" }]
      });
      expect(res.content).toBe("ok");
      expect(capturedHeaders["x-session-id"]).toBe(expectedSafe);
      expect(capturedHeaders["x-prompt-cache-key"]).toBe(expectedSafe);
      expect(capturedBody.prompt_cache_key).toBe(expectedSafe);
    } finally {
      await new Promise<void>((resolve) => server.close(() => resolve()));
    }
  });
});

describe("emoji anti-repeat text utilities", () => {
  it("normalizeEmojiKey drops U+FE0F so hearts share a key and keeps ZWJ sequences intact", () => {
    expect(normalizeEmojiKey("❤️")).toBe("❤");
    expect(normalizeEmojiKey("❤")).toBe("❤");
    expect(normalizeEmojiKey("❤️")).toBe(normalizeEmojiKey("❤"));
    expect(normalizeEmojiKey("😹")).toBe("😹");
    expect(normalizeEmojiKey("👨‍👩‍👧")).toBe("👨‍👩‍👧");
    expect(normalizeEmojiKey("👨‍👩‍👧")).toBe(normalizeEmojiKey("👨‍👩‍👧"));
  });

  it("extractEmojis returns pictographic graphemes and ignores ASCII digits, #, and *", () => {
    expect(extractEmojis("")).toEqual([]);
    expect(extractEmojis("123 #456 *789 0-9")).toEqual([]);
    expect(extractEmojis("哈哈😹真的😹❤️")).toEqual(["😹", "😹", "❤️"]);
    expect(extractEmojis("家庭👨‍👩‍👧和梨🐱")).toEqual(["👨‍👩‍👧", "🐱"]);
    expect(extractEmojis("纯文字没有表情")).toEqual([]);
  });

  it("stripDisallowedEmojis strips blocked emojis and cleans doubled horizontal spaces", () => {
    const blocked = new Set(["😹"]);
    expect(stripDisallowedEmojis("哈哈 😹 笑死", blocked)).toBe("哈哈 笑死");
    expect(stripDisallowedEmojis("😹 哈哈", blocked)).toBe("哈哈");
    expect(stripDisallowedEmojis("哈哈 😹", blocked)).toBe("哈哈");
    expect(stripDisallowedEmojis("第一行 😹\n第二行 正常", blocked)).toBe("第一行\n第二行 正常");
  });

  it("stripDisallowedEmojis compares by normalized key (❤️ vs ❤)", () => {
    const blocked = new Set([normalizeEmojiKey("❤️")]);
    expect(stripDisallowedEmojis("喜欢❤️你", blocked)).toBe("喜欢你");
    expect(stripDisallowedEmojis("喜欢❤你", blocked)).toBe("喜欢你");
  });

  it("stripDisallowedEmojis returns text unchanged when the set is empty or nothing matches", () => {
    const text = "  双空格保留  😹\nhttps://example.com/a  b";
    expect(stripDisallowedEmojis(text, new Set())).toBe(text);
    expect(stripDisallowedEmojis(text, new Set(["🔥"]))).toBe(text);
  });

  it("stripDisallowedEmojis preserves newlines and URLs", () => {
    const blocked = new Set(["😹"]);
    const out = stripDisallowedEmojis("看 https://example.com/a/b?x=1 吧 😹\n下一行", blocked);
    expect(out).toBe("看 https://example.com/a/b?x=1 吧\n下一行");
  });
});
