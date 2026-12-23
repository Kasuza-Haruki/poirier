import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig } from "../src/config.js";
import {
  buildDailyUsageReport,
  costAnalogy,
  DailyUsageSummary,
  fetchMagpieApiCostUsd,
  formatCny,
  formatWan,
  getDateBoundsSec,
  getLocalHour,
  loadDailyUsageFromJsonl,
  loadDailyUsageFromSqlite,
  parseUsageTs,
  readAnalogy
} from "../src/llm/magpie-usage.js";
import { renderCardHtml } from "../src/render/templates.js";
import { openDatabase } from "../src/store/db.js";

const tempDirs: string[] = [];

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), "magpie-usage-test-"));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  vi.restoreAllMocks();
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

const SYNTHETIC_AUTH_URL = "http://127.0.0.1:3430/?k=SYNTHETIC_TEST_TOKEN_0001";
const SYNTHETIC_BASE_URL = "http://127.0.0.1:3430";

function makeJsonResponse(body: unknown, status = 200, headers?: Record<string, string>): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json",
      ...headers
    }
  });
}

describe("parseUsageTs", () => {
  it("parses Go RFC3339Nano timestamps with variable fractional digits and offsets", () => {
    const baseSec = Math.floor(Date.UTC(2026, 11, 20, 8, 15, 30) / 1000);
    expect(parseUsageTs("2026-12-20T08:15:30Z")).toBe(baseSec);
    expect(parseUsageTs("2026-12-20T08:15:30.5Z")).toBeCloseTo(baseSec + 0.5, 6);
    expect(parseUsageTs("2026-12-20T08:15:30.123Z")).toBeCloseTo(baseSec + 0.123, 6);
    expect(parseUsageTs("2026-12-20T08:15:30.123456Z")).toBeCloseTo(baseSec + 0.123456, 6);
    expect(parseUsageTs("2026-12-20T08:15:30.123456789Z")).toBeCloseTo(baseSec + 0.123456789, 5);
    expect(parseUsageTs("2026-12-20T08:15:30.987654321999Z")).toBeCloseTo(baseSec + 0.987654321, 5);
    expect(parseUsageTs("2026-12-20T16:15:30+08:00")).toBe(baseSec);
    expect(parseUsageTs("2026-12-20T03:15:30-05:00")).toBe(baseSec);
    expect(parseUsageTs("2026-12-20 08:15:30")).toBe(baseSec);
    expect(parseUsageTs("2026-12-20")).toBe(Math.floor(Date.UTC(2026, 11, 20, 0, 0, 0) / 1000));
    expect(parseUsageTs("2026-12-21T23:59:59.999999999+08:00")).toBeLessThan(
      parseUsageTs("2026-12-22T00:00:00+08:00")
    );
  });

  it("rejects empty, malformed, and invalid calendar timestamps", () => {
    expect(() => parseUsageTs("")).toThrow();
    expect(() => parseUsageTs("   ")).toThrow();
    expect(() => parseUsageTs("not-a-timestamp")).toThrow();
    expect(() => parseUsageTs("1")).toThrow();
    expect(() => parseUsageTs("2026-02-31T00:00:00Z")).toThrow();
    expect(() => parseUsageTs("2026-12-20T25:00:00Z")).toThrow();
    expect(() => parseUsageTs("2026-12-20T10:00:00+25:00")).toThrow();
  });
});

describe("IANA timezone bounds and local hour", () => {
  it("computes exact bounds for non-DST, half-hour, and DST transition days", () => {
    const sh = getDateBoundsSec("2026-12-20", "Asia/Shanghai");
    expect(sh.startSec).toBe(Math.floor(Date.UTC(2026, 11, 19, 16, 0, 0) / 1000));
    expect(sh.endSec).toBe(Math.floor(Date.UTC(2026, 11, 20, 16, 0, 0) / 1000));
    expect(sh.endSec - sh.startSec).toBe(86_400);

    // US DST spring-forward: 2026-03-08 in America/New_York is 23 hours long.
    const nySpring = getDateBoundsSec("2026-03-08", "America/New_York");
    expect(nySpring.startSec).toBe(Math.floor(Date.UTC(2026, 2, 8, 5, 0, 0) / 1000));
    expect(nySpring.endSec).toBe(Math.floor(Date.UTC(2026, 2, 9, 4, 0, 0) / 1000));
    expect(nySpring.endSec - nySpring.startSec).toBe(23 * 3600);

    // US DST fall-back: 2026-11-01 in America/New_York is 25 hours long.
    const nyFall = getDateBoundsSec("2026-11-01", "America/New_York");
    expect(nyFall.startSec).toBe(Math.floor(Date.UTC(2026, 10, 1, 4, 0, 0) / 1000));
    expect(nyFall.endSec).toBe(Math.floor(Date.UTC(2026, 10, 2, 5, 0, 0) / 1000));
    expect(nyFall.endSec - nyFall.startSec).toBe(25 * 3600);

    // Midnight spring-forward transition: 2026-03-08 in America/Havana jumps 00:00 -> 01:00.
    const havana = getDateBoundsSec("2026-03-08", "America/Havana");
    expect(havana.endSec - havana.startSec).toBe(23 * 3600);
    expect(getLocalHour(havana.startSec, "America/Havana")).toBe(1);
    expect(getLocalHour(havana.startSec - 1, "America/Havana")).toBe(23);

    // Half-hour timezone offset: Asia/Kolkata (+05:30).
    const ist = getDateBoundsSec("2026-06-15", "Asia/Kolkata");
    expect(ist.startSec).toBe(Math.floor(Date.UTC(2026, 5, 14, 18, 30, 0) / 1000));
    expect(ist.endSec - ist.startSec).toBe(86_400);
  });

  it("maps UTC epoch seconds to local hours without returning 24", () => {
    const midnightUtc = Math.floor(Date.UTC(2026, 11, 20, 0, 0, 0) / 1000);
    expect(getLocalHour(midnightUtc, "UTC")).toBe(0);
    expect(getLocalHour(midnightUtc, "Asia/Shanghai")).toBe(8);
    expect(getLocalHour(midnightUtc, "America/New_York")).toBe(19);
    expect(() => getDateBoundsSec("2026-02-30", "UTC")).toThrow();
    expect(() => getDateBoundsSec("2026-12-20", "Invalid/Zone")).toThrow();
  });
});

describe("formatting and analogy helpers", () => {
  it("matches legacy Python wording and thresholds", () => {
    expect(formatWan(0)).toBe("0");
    expect(formatWan(9_999)).toBe("9,999");
    expect(formatWan(10_000)).toBe("1.0 万");
    expect(formatWan(25_600)).toBe("2.6 万");

    expect(formatCny(0)).toBe("¥0.00");
    expect(formatCny(-1)).toBe("¥0.00");
    expect(formatCny(0.004)).toBe("< ¥0.01");
    expect(formatCny(0.01)).toBe("¥0.01");
    expect(formatCny(1.234)).toBe("¥1.23");

    expect(costAnalogy(0.05)).toBe("不到半颗大白兔奶糖");
    expect(costAnalogy(0.25)).toBe("约一颗大白兔奶糖");
    expect(costAnalogy(0.8)).toBe("不到半瓶矿泉水");
    expect(costAnalogy(2.0)).toBe("不到一瓶冰红茶");
    expect(costAnalogy(3.5)).toBe("约一瓶冰红茶");
    expect(costAnalogy(6.0)).toBe("约一根烤肠");
    expect(costAnalogy(15.0)).toBe("不到一杯奶茶");
    expect(costAnalogy(30.0)).toBe("约 2.0 杯奶茶");

    expect(readAnalogy(2_999)).toBe("相当于一篇短消息合集");
    expect(readAnalogy(14_999)).toBe("差不多读完一篇长文 / 课程论文");
    expect(readAnalogy(59_999)).toBe("差不多读完半本中篇小说");
    expect(readAnalogy(159_999)).toBe("差不多读完一本《小王子》/《活着》");
    expect(readAnalogy(399_999)).toBe("差不多读完一本《三体》第一部");
    expect(readAnalogy(540_000)).toBe("相当于读了约 3.0 本《三体》");
  });
});

describe("DailyUsageSummary.toCardPayload", () => {
  it("populates all 26 token_daily fields and strips model/vendor/gateway/secret names", () => {
    const summary = new DailyUsageSummary({
      date: "2026-12-20 deepseek-chat",
      calls: 10,
      chatCalls: 8,
      ocrCalls: 2,
      inUncached: 1000,
      cacheRead: 2000,
      cacheWrite: 300,
      outTotal: 400,
      reasoning: 100,
      approxReadChars: 2145,
      approxOutChars: 260,
      cacheHitPct: 66.66,
      avgSec: 1.24,
      hourlyCalls: [0, 0, 5, 5],
      costUsd: 0.12345,
      costCny: 0.895,
      costSource: "magpie_api",
      costAnalogy: `magpie volcengine ${SYNTHETIC_AUTH_URL}`,
      readAnalogy: "openai gpt-4o claude-sonnet-4"
    });

    const payload = summary.toCardPayload("anthropic 梨🐱", "23:05 qwen-plus");
    expect(Object.keys(payload).sort()).toEqual(
      [
        "approx_out_chars",
        "approx_read_chars",
        "avg_sec",
        "bot_name",
        "cache_hit_pct",
        "cache_read",
        "calls",
        "chat_calls",
        "cost_analogy",
        "cost_cny",
        "cost_display",
        "cost_source",
        "cost_usd",
        "date",
        "hourly_calls",
        "in_total",
        "in_uncached",
        "ocr_calls",
        "out_total",
        "out_wan",
        "peak_calls",
        "peak_hour",
        "read_analogy",
        "read_wan",
        "reasoning",
        "schedule_time"
      ].sort()
    );

    expect(payload.in_total).toBe(3300);
    expect(payload.cache_hit_pct).toBe(66.7);
    expect(payload.avg_sec).toBe(1.2);
    expect(payload.cost_cny).toBe(0.9);
    expect(payload.cost_usd).toBe(0.1235);
    expect(payload.cost_display).toBe("¥0.90");
    expect(payload.cost_source).toBe("实时计价");
    expect(payload.hourly_calls).toHaveLength(24);
    expect(payload.peak_hour).toBe("02:00");
    expect(payload.peak_calls).toBe(5);

    const serialized = JSON.stringify(payload);
    const forbidden = [
      "deepseek",
      "magpie",
      "volcengine",
      "openai",
      "anthropic",
      "gpt-4o",
      "claude",
      "qwen",
      "SYNTHETIC_TEST_TOKEN_0001"
    ];
    for (const token of forbidden) {
      expect(serialized.toLowerCase()).not.toContain(token.toLowerCase());
    }

    const html = renderCardHtml("token_daily", payload);
    for (const token of forbidden) {
      expect(html.toLowerCase()).not.toContain(token.toLowerCase());
    }
  });
});

describe("loadDailyUsageFromSqlite", () => {
  it("counts shadow=0 rows only, computes cache_write, and recomputes zero-cost rows via 6-price schedule", () => {
    const db = openDatabase(":memory:");
    const config = parseConfig({ bot: { owner_wxids: ["wxid_owner_synth"] } });
    const pricing = config.llm.fallback_pricing;
    const insert = db.prepare(`
      INSERT INTO llm_usage (
        ts, tier, model, group_id, prompt_tokens, cache_read_tokens, uncached_input_tokens,
        output_tokens, reasoning_tokens, cost_usd, is_peak, latency_ms, ok, shadow, user_agent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);

    // 2026-12-22 is Tuesday in Asia/Shanghai.
    const bounds = getDateBoundsSec("2026-12-22", "Asia/Shanghai");
    const peakTs = parseUsageTs("2026-12-22T10:00:00+08:00"); // workday peak
    const offPeakTs = parseUsageTs("2026-12-22T21:00:00+08:00"); // off-peak

    // Row 1: live chat row with explicit positive cost_usd and cache_write = 100
    insert.run(peakTs, "t1", "group/fast", "g1", 1100, 400, 600, 200, 250, 0.25, 1, 1500, 1, 0, "wechat-bot-ts/2.0");
    // Row 2: live OCR row with cost_usd = 0 (must recompute at off-peak rates)
    insert.run(offPeakTs, "ocr", "group/fast", "g1", 2_000_000, 1_000_000, 1_000_000, 500_000, 50_000, 0, 0, 500, 1, 0, "wechat-bot-ts/2.0");
    // Row 3: shadow=1 row inside date (must be strictly excluded)
    insert.run(peakTs, "t2", "group/smart", "g1", 9999, 1000, 8999, 5000, 1000, 99.0, 1, 9000, 1, 1, "wechat-bot-ts-shadow/2.0");
    // Row 4: boundary rows outside [startSec, endSec)
    insert.run(bounds.startSec - 1, "t1", "group/fast", "g1", 500, 0, 500, 100, 0, 5.0, 0, 500, 1, 0, "wechat-bot-ts/2.0");
    insert.run(bounds.endSec, "t1", "group/fast", "g1", 500, 0, 500, 100, 0, 5.0, 0, 500, 1, 0, "wechat-bot-ts/2.0");

    // Row 5: live row with cost_usd = 0 and zero tokens (must stay 0)
    insert.run(peakTs, "t1", "group/fast", "g1", 0, 0, 0, 0, 0, 0, 1, 200, 1, 0, "wechat-bot-ts/2.0");

    const stats = loadDailyUsageFromSqlite(db, "2026-12-22", "Asia/Shanghai", pricing);
    expect(stats.calls).toBe(3);
    expect(stats.chatCalls).toBe(2);
    expect(stats.ocrCalls).toBe(1);
    expect(stats.inUncached).toBe(1_000_600);
    expect(stats.cacheRead).toBe(1_000_400);
    expect(stats.cacheWrite).toBe(100);
    expect(stats.outTotal).toBe(500_200);
    expect(stats.reasoning).toBe(50_200); // clamped at row 1 out_total=200
    expect(stats.avgSec).toBe(0.7);
    expect(stats.hourlyCalls[10]).toBe(2);
    expect(stats.hourlyCalls[21]).toBe(1);

    // Expected row 2 off-peak: 1M*0.15 + 1M*0.003 + 0.5M*0.6 = 0.453
    expect(stats.costUsd).toBeCloseTo(0.25 + 0.453, 6);

    // Holiday override turns peak row into off-peak for fallbackCostUsd.
    const holidayStats = loadDailyUsageFromSqlite(
      db,
      "2026-12-22",
      "Asia/Shanghai",
      pricing,
      new Set(["2026-12-22"])
    );
    const row1OffPeak =
      (600 / 1_000_000) * 0.15 + (400 / 1_000_000) * 0.003 + (200 / 1_000_000) * 0.6;
    expect(holidayStats.fallbackCostUsd).toBeCloseTo(row1OffPeak + 0.453, 8);

    db.close();
  });
});

describe("loadDailyUsageFromJsonl", () => {
  it("aggregates multiple live agents, excludes shadow UA, and prices peak vs off-peak vs holiday", () => {
    const dir = makeTempDir();
    const jsonlPath = join(dir, "usage.jsonl");
    const config = parseConfig({ bot: { owner_wxids: ["wxid_owner_synth"] } });
    const pricing = config.llm.fallback_pricing;

    const lines = [
      "",
      "{broken json",
      JSON.stringify([1, 2, 3]),
      // Skipped kinds / GET
      JSON.stringify({ t: "2026-12-22T10:00:00+08:00", kind: "model_list", agent: "wechat-bot-ts", in: 5000 }),
      JSON.stringify({ t: "2026-12-22T10:00:00+08:00", ep: "GET /v1/models", agent: "wechat-bot-ts", in: 5000 }),
      // Out of date
      JSON.stringify({ t: "2026-12-21T23:59:59.999999999+08:00", agent: "wechat-bot-ts", in: 1000, out: 100 }),
      // Peak live call (primary agent with /version suffix)
      JSON.stringify({
        t: "2026-12-22T10:00:00.123456789+08:00",
        agent: "wechat-bot-ts/2.0",
        in: 1_000_000,
        cache_read: 1_000_000,
        cache_write: 100,
        out: 1_000_000,
        reasoning: 1_500_000,
        ms: 2000,
        up_parts: { images: [], system: true }
      }),
      // Off-peak live OCR call (swarm agent)
      JSON.stringify({
        t: "2026-12-22T20:30:00.5+08:00",
        agent: "wechat-bot-swarm",
        in: 1_000_000,
        cache_read: 1_000_000,
        out: 1_000_000,
        reasoning: 100,
        ms: 1000,
        up_parts: { images: 1, system: false, tools: false }
      }),
      // Legacy python-httpx call with huge padding field (>64KiB chunk boundary check)
      JSON.stringify({
        t: "2026-12-22T21:00:00+08:00",
        agent: "python-httpx",
        in: 0,
        cache_read: 0,
        out: 0,
        ms: 3000,
        pad: "x".repeat(70_000)
      }),
      // Shadow UA (must be excluded even if accidentally passed in agentFilters)
      JSON.stringify({
        t: "2026-12-22T11:00:00+08:00",
        agent: "wechat-bot-ts-shadow/2.0",
        in: 500_000,
        cache_read: 0,
        out: 500_000,
        ms: 500
      })
    ];
    // Write with CRLF and no trailing newline.
    writeFileSync(jsonlPath, lines.join("\r\n"), "utf8");

    const stats = loadDailyUsageFromJsonl(jsonlPath, "2026-12-22", "Asia/Shanghai", {
      agentFilters: ["wechat-bot-ts", "wechat-bot-swarm", "python-httpx", "wechat-bot-ts-shadow"],
      excludeAgents: ["wechat-bot-ts-shadow"],
      pricing
    });

    expect(stats.calls).toBe(3);
    expect(stats.chatCalls).toBe(2);
    expect(stats.ocrCalls).toBe(1);
    expect(stats.inUncached).toBe(2_000_000);
    expect(stats.cacheRead).toBe(2_000_000);
    expect(stats.cacheWrite).toBe(100);
    expect(stats.outTotal).toBe(2_000_000);
    expect(stats.reasoning).toBe(1_000_100); // clamped to out per entry
    expect(stats.avgSec).toBe(2.0);
    expect(stats.hourlyCalls[10]).toBe(1);
    expect(stats.hourlyCalls[20]).toBe(1);
    expect(stats.hourlyCalls[21]).toBe(1);
    expect(stats.hourlyCalls[11]).toBe(0);

    // Peak: 0.30 + 0.006 + 1.20 = 1.506; off-peak: 0.15 + 0.003 + 0.60 = 0.753
    expect(stats.fallbackCostUsd).toBeCloseTo(1.506 + 0.753, 6);

    // Shadow entry is excluded from botWeighted but kept in allDayWeighted for 7d ratio.
    const liveWeighted = 2 * (1_000_000 * 0.2 + 1_000_000 * 0.02 + 1_000_000 * 0.3);
    const shadowWeighted = 500_000 * 0.2 + 500_000 * 0.3;
    expect(stats.botWeighted).toBeCloseTo(liveWeighted, 4);
    expect(stats.allDayWeighted).toBeCloseTo(liveWeighted + shadowWeighted, 4);

    // Holiday override converts peak call into off-peak rate.
    const holidayStats = loadDailyUsageFromJsonl(jsonlPath, "2026-12-22", "Asia/Shanghai", {
      pricing,
      holidays: new Set(["2026-12-22"])
    });
    expect(holidayStats.fallbackCostUsd).toBeCloseTo(0.753 * 2, 6);

    // Missing file and directory return empty stats safely.
    expect(loadDailyUsageFromJsonl(join(dir, "missing.jsonl"), "2026-12-22", "UTC").calls).toBe(0);
    expect(loadDailyUsageFromJsonl(dir, "2026-12-22", "UTC").calls).toBe(0);
  });
});

describe("fetchMagpieApiCostUsd", () => {
  it("captures login redirect cookie and sums cost across all matched live agents", async () => {
    const seenCookies: Array<string | null> = [];
    const fetchFn = vi.fn(async (url: string, init?: RequestInit) => {
      const headers = new Headers(init?.headers);
      if (url === SYNTHETIC_AUTH_URL) {
        return new Response(null, {
          status: 302,
          headers: {
            location: "/",
            "set-cookie": "session=synthetic_cookie; Path=/; HttpOnly"
          }
        });
      }
      seenCookies.push(headers.get("cookie"));
      if (url === `${SYNTHETIC_BASE_URL}/`) {
        return new Response("ok", { status: 200 });
      }
      if (url === `${SYNTHETIC_BASE_URL}/api/usage?period=today`) {
        return makeJsonResponse({
          calls: 10,
          agents: [
            { id: "wechat-bot-ts", cost: 0.4, unpriced: 0 },
            { id: "wechat-bot-swarm", cost: 0.25, unpriced: 0 },
            { id: "python-httpx", cost: 0.1, unpriced: 0 },
            { id: "wechat-bot-ts-shadow", cost: 9.9, unpriced: 5 },
            { id: "other-app", cost: 5.0, unpriced: 3 }
          ]
        });
      }
      return new Response("not found", { status: 404 });
    });

    const cost = await fetchMagpieApiCostUsd("2026-12-22", {
      todayDate: "2026-12-22",
      magpieWebUrl: `${SYNTHETIC_BASE_URL}/`,
      discoverAuthUrlFn: async () => SYNTHETIC_AUTH_URL,
      fetchFn
    });

    expect(cost).toBeCloseTo(0.75, 6);
    expect(seenCookies).toEqual(["session=synthetic_cookie", "session=synthetic_cookie"]);
  });

  it("returns null if any matched live agent has unpriced > 0", async () => {
    const fetchFn = vi.fn(async (url: string) => {
      if (url === SYNTHETIC_AUTH_URL) {
        return new Response("ok", { status: 200 });
      }
      return makeJsonResponse({
        calls: 5,
        agents: [
          { id: "wechat-bot-ts", cost: 0.4, unpriced: 0 },
          { id: "wechat-bot-swarm", cost: 0.2, unpriced: 1 }
        ]
      });
    });

    const cost = await fetchMagpieApiCostUsd("2026-12-22", {
      todayDate: "2026-12-22",
      authUrl: SYNTHETIC_AUTH_URL,
      fetchFn
    });
    expect(cost).toBeNull();

    // Zero calls today with no matching agents returns 0.
    const emptyFetch = vi.fn(async (url: string) =>
      url === SYNTHETIC_AUTH_URL
        ? new Response("ok", { status: 200 })
        : makeJsonResponse({ calls: 0, agents: [] })
    );
    expect(
      await fetchMagpieApiCostUsd("2026-12-22", {
        todayDate: "2026-12-22",
        authUrl: SYNTHETIC_AUTH_URL,
        fetchFn: emptyFetch
      })
    ).toBe(0);

    // Discovery returning null yields null without invoking fetchFn.
    const unusedFetch = vi.fn();
    expect(
      await fetchMagpieApiCostUsd("2026-12-22", {
        todayDate: "2026-12-22",
        discoverAuthUrlFn: async () => null,
        fetchFn: unusedFetch
      })
    ).toBeNull();
    expect(unusedFetch).not.toHaveBeenCalled();
  });

  it("supports 7d exact subtraction and 7d proportional fallback", async () => {
    // Exact subtraction path: active dates subset of {targetDate, todayDate}
    const fetchExact = vi.fn(async (url: string) => {
      if (url === SYNTHETIC_AUTH_URL) {
        return new Response("ok", { status: 200 });
      }
      if (url.endsWith("period=7d")) {
        return makeJsonResponse({
          series: [
            { time: "2026-12-21T00:00:00Z", calls: 4, cost: 2.0, unpriced: 0 },
            { time: "2026-12-22T00:00:00Z", calls: 3, cost: 1.0, unpriced: 0 }
          ],
          agents: [
            { id: "wechat-bot-ts", cost: 1.2, unpriced: 0 },
            { id: "wechat-bot-swarm", cost: 0.8, unpriced: 0 }
          ]
        });
      }
      return makeJsonResponse({
        calls: 3,
        agents: [
          { id: "wechat-bot-ts", cost: 0.3, unpriced: 0 },
          { id: "wechat-bot-swarm", cost: 0.2, unpriced: 0 }
        ]
      });
    });

    expect(
      await fetchMagpieApiCostUsd("2026-12-21", {
        todayDate: "2026-12-22",
        authUrl: SYNTHETIC_AUTH_URL,
        fetchFn: fetchExact
      })
    ).toBeCloseTo(1.5, 6);

    // Proportional fallback path: multiple active days in 7d series
    const fetchProp = vi.fn(async (url: string) => {
      if (url === SYNTHETIC_AUTH_URL) {
        return new Response("ok", { status: 200 });
      }
      return makeJsonResponse({
        series: [
          { time: "2026-12-19T00:00:00Z", calls: 2, cost: 1.0, unpriced: 0 },
          { time: "2026-12-21T00:00:00Z", calls: 5, cost: 2.0, unpriced: 0 },
          { time: "2026-12-22T00:00:00Z", calls: 1, cost: 0.5, unpriced: 0 }
        ]
      });
    });

    expect(
      await fetchMagpieApiCostUsd("2026-12-21", {
        todayDate: "2026-12-22",
        botRatio: 0.6,
        authUrl: SYNTHETIC_AUTH_URL,
        fetchFn: fetchProp
      })
    ).toBeCloseTo(1.2, 6);

    // 7d unpriced target day returns null.
    const fetchUnpricedDay = vi.fn(async (url: string) =>
      url === SYNTHETIC_AUTH_URL
        ? new Response("ok", { status: 200 })
        : makeJsonResponse({
            series: [{ time: "2026-12-21T00:00:00Z", calls: 2, cost: 1.0, unpriced: 1 }]
          })
    );
    expect(
      await fetchMagpieApiCostUsd("2026-12-21", {
        todayDate: "2026-12-22",
        authUrl: SYNTHETIC_AUTH_URL,
        fetchFn: fetchUnpricedDay
      })
    ).toBeNull();

    // 7d exact subtraction returns null if any matched agent has unpriced > 0.
    const fetchUnpricedAgent7d = vi.fn(async (url: string) =>
      url === SYNTHETIC_AUTH_URL
        ? new Response("ok", { status: 200 })
        : makeJsonResponse({
            series: [
              { time: "2026-12-21T00:00:00Z", calls: 2, cost: 1.0, unpriced: 0 },
              { time: "2026-12-22T00:00:00Z", calls: 1, cost: 0.5, unpriced: 0 }
            ],
            agents: [
              { id: "wechat-bot-ts", cost: 0.8, unpriced: 0 },
              { id: "python-httpx", cost: 0.2, unpriced: 2 }
            ]
          })
    );
    expect(
      await fetchMagpieApiCostUsd("2026-12-21", {
        todayDate: "2026-12-22",
        authUrl: SYNTHETIC_AUTH_URL,
        fetchFn: fetchUnpricedAgent7d
      })
    ).toBeNull();
  });

  it("rejects mismatched origins, blocks cross-origin redirects, and never logs authUrl", async () => {
    const logSpies = [
      vi.spyOn(console, "log").mockImplementation(() => {}),
      vi.spyOn(console, "info").mockImplementation(() => {}),
      vi.spyOn(console, "warn").mockImplementation(() => {}),
      vi.spyOn(console, "error").mockImplementation(() => {}),
      vi.spyOn(console, "debug").mockImplementation(() => {})
    ];

    const mismatchFetch = vi.fn();
    expect(
      await fetchMagpieApiCostUsd("2026-12-22", {
        todayDate: "2026-12-22",
        magpieWebUrl: SYNTHETIC_BASE_URL,
        authUrl: "http://127.0.0.1:9999/?k=SYNTHETIC_TEST_TOKEN_0001",
        fetchFn: mismatchFetch
      })
    ).toBeNull();
    expect(mismatchFetch).not.toHaveBeenCalled();

    const redirectFetch = vi.fn(async () =>
      new Response(null, {
        status: 302,
        headers: { location: "https://example.invalid/steal" }
      })
    );
    expect(
      await fetchMagpieApiCostUsd("2026-12-22", {
        todayDate: "2026-12-22",
        authUrl: SYNTHETIC_AUTH_URL,
        fetchFn: redirectFetch
      })
    ).toBeNull();

    const throwingFetch = vi.fn(async () => {
      throw new Error(`network fail ${SYNTHETIC_AUTH_URL}`);
    });
    expect(
      await fetchMagpieApiCostUsd("2026-12-22", {
        todayDate: "2026-12-22",
        authUrl: SYNTHETIC_AUTH_URL,
        fetchFn: throwingFetch
      })
    ).toBeNull();

    for (const spy of logSpies) {
      expect(spy).not.toHaveBeenCalled();
    }
  });
});

describe("buildDailyUsageReport", () => {
  it("uses JSONL + live API first, falls back to 6-price estimate, and falls back to SQLite when JSONL has no live calls", async () => {
    const dir = makeTempDir();
    const jsonlPath = join(dir, "usage.jsonl");
    const db = openDatabase(":memory:");
    const config = parseConfig({
      bot: { owner_wxids: ["wxid_owner_synth"] },
      schedule: {
        magpie_usage_path: jsonlPath,
        magpie_web_url: SYNTHETIC_BASE_URL,
        usd_to_cny: 7.2
      }
    });

    const insert = db.prepare(`
      INSERT INTO llm_usage (
        ts, tier, model, group_id, prompt_tokens, cache_read_tokens, uncached_input_tokens,
        output_tokens, reasoning_tokens, cost_usd, is_peak, latency_ms, ok, shadow, user_agent
      ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    const nowSec = parseUsageTs("2026-12-22T23:05:00+08:00");
    insert.run(
      parseUsageTs("2026-12-22T15:00:00+08:00"),
      "t1",
      "group/fast",
      "g1",
      5000,
      3000,
      2000,
      500,
      100,
      0.5,
      1,
      1200,
      1,
      0,
      "wechat-bot-ts/2.0"
    );
    insert.run(
      parseUsageTs("2026-12-22T15:05:00+08:00"),
      "t2",
      "group/smart",
      "g1",
      10000,
      0,
      10000,
      2000,
      500,
      8.0,
      1,
      3000,
      1,
      1,
      "wechat-bot-ts-shadow/2.0"
    );

    // 1. JSONL has shadow-only call -> auto mode must fall back to SQLite (shadow=0 only).
    writeFileSync(
      jsonlPath,
      JSON.stringify({
        t: "2026-12-22T12:00:00+08:00",
        agent: "wechat-bot-ts-shadow",
        in: 99999,
        out: 9999
      }) + "\n",
      "utf8"
    );
    const fromSqliteFallback = await buildDailyUsageReport("2026-12-22", {
      config,
      db,
      nowSec,
      source: "auto",
      authUrl: SYNTHETIC_AUTH_URL,
      fetchFn: vi.fn()
    });
    expect(fromSqliteFallback.calls).toBe(1);
    expect(fromSqliteFallback.costSource).toBe("fallback");
    expect(fromSqliteFallback.costUsd).toBeCloseTo(0.5, 6);
    expect(fromSqliteFallback.costCny).toBeCloseTo(3.6, 6);
    expect(fromSqliteFallback.toCardPayload().cost_source).toBe("估算");

    // 2. JSONL has live call + live API returns multi-agent cost -> magpie_api ("实时计价").
    writeFileSync(
      jsonlPath,
      JSON.stringify({
        t: "2026-12-22T21:00:00+08:00",
        agent: "wechat-bot-ts",
        in: 1_000_000,
        cache_read: 1_000_000,
        out: 1_000_000,
        ms: 2500
      }) + "\n",
      "utf8"
    );
    const liveApiFetch = vi.fn(async (url: string) => {
      if (url === SYNTHETIC_AUTH_URL) {
        return new Response("ok", { status: 200 });
      }
      return makeJsonResponse({
        calls: 1,
        agents: [{ id: "wechat-bot-ts", cost: 0.88, unpriced: 0 }]
      });
    });
    const fromLive = await buildDailyUsageReport("2026-12-22", {
      config,
      db,
      nowSec,
      source: "auto",
      authUrl: SYNTHETIC_AUTH_URL,
      fetchFn: liveApiFetch
    });
    expect(fromLive.calls).toBe(1);
    expect(fromLive.costSource).toBe("magpie_api");
    expect(fromLive.costUsd).toBeCloseTo(0.88, 6);
    expect(fromLive.toCardPayload().cost_source).toBe("实时计价");

    // 3. Live API fails -> falls back to 6-price off-peak JSONL estimate (0.753 USD).
    const fromEstimate = await buildDailyUsageReport("2026-12-22", {
      config,
      db,
      nowSec,
      source: "auto",
      discoverAuthUrlFn: async () => null
    });
    expect(fromEstimate.costSource).toBe("fallback");
    expect(fromEstimate.costUsd).toBeCloseTo(0.753, 6);

    // 4. Explicit sqlite mode skips JSONL even when JSONL has live calls.
    const fromSqliteOnly = await buildDailyUsageReport("2026-12-22", {
      config,
      db,
      nowSec,
      source: "sqlite"
    });
    expect(fromSqliteOnly.calls).toBe(1);
    expect(fromSqliteOnly.costSource).toBe("fallback");
    expect(fromSqliteOnly.costUsd).toBeCloseTo(0.5, 6);

    // 5. Explicit jsonl mode does not fall back to SQLite when JSONL has zero live calls.
    writeFileSync(jsonlPath, "", "utf8");
    const fromJsonlOnly = await buildDailyUsageReport("2026-12-22", {
      config,
      db,
      nowSec,
      source: "jsonl"
    });
    expect(fromJsonlOnly.calls).toBe(0);
    expect(fromJsonlOnly.costUsd).toBe(0);
    expect(fromJsonlOnly.toCardPayload().peak_hour).toBe("00:00");
    expect(fromJsonlOnly.toCardPayload().peak_calls).toBe(0);

    db.close();
  });
});
