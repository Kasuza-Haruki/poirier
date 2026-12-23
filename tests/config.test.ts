import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  ConfigError,
  DEFAULT_PERSONA,
  evaluateStartupGuards,
  loadConfig,
  loadConfigFromYaml,
  parseConfig
} from "../src/config.js";
import { readPackageVersion, runCli } from "../src/index.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");
const EXAMPLE_CONFIG_PATH = resolve(REPO_ROOT, "config.example.yaml");

const tempDirs: string[] = [];

function makeTempConfig(yamlText: string): string {
  const dir = mkdtempSync(join(tmpdir(), "wechat-bot-ts-cfg-"));
  tempDirs.push(dir);
  const filePath = join(dir, "config.yaml");
  writeFileSync(filePath, yamlText, "utf8");
  return filePath;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("config defaults and full YAML parsing", () => {
  it("loads a valid full config with all sections", () => {
    const cfg = loadConfigFromYaml(`
bot:
  name: "pear-test"
  mention_names: ["梨🐱", " 梨🐱 "]
  owner_wxids: ["wxid_owner_example"]
  allowed_groups: ["测试群A"]
  max_reply_chars: 260
  max_reply_chunks: 4
  max_search_reply_chars: 400
driver:
  mode: "unix"
  socket_path: "/tmp/test-driver.sock"
  poll_wait_ms: 1200
  apply_settings_on_start: true
llm:
  base_url: "http://127.0.0.1:3425/v1"
  api_key_env: "MAGPIE_API_KEY"
  fast_model: "group/fast"
  smart_model: "group/smart"
  t3_model: "group/smart"
  timeout_sec: 45
  daily_call_cap: 600
  compat:
    requiresReasoningContentOnAssistantMessages: true
search:
  provider: "exa_mcp"
  exa_mcp_url: "https://mcp.exa.ai/mcp"
  cache_ttl_sec: 300
  per_user_hour: 8
  per_group_hour: 24
limits:
  min_send_gap_sec: 1.0
  max_send_gap_sec: 2.5
  read_delay_min_sec: 0.2
  read_delay_max_sec: 0.6
  quiet_hours: ["23:30", "07:30"]
  timezone: "Asia/Shanghai"
  breaker_failures: 4
  breaker_cooldown_sec: 900
alias:
  min_len: 2
  max_len: 10
  default_scope: "group"
  allow_group_scope: true
fork:
  pair_cooldown_sec: 180
alerts:
  webhook_url_env: "ALERT_WEBHOOK_URL"
  throttle_sec: 120
render:
  mode: "playwright"
  theme: "liquid_glass"
  isolate_cgroup: true
  playwright_timeout_sec: 20
storage:
  db_path: "data/custom.db"
  avatar_dir: "data/avatars"
  media_dir: "data/media"
  memory_mirror_path: "data/MEMORY.md"
  retention_days: 60
schedule:
  enabled: true
  daily_compact_time: "23:00"
  daily_token_time: "23:05"
  nightly_dream:
    enabled: true
    time: "04:00"
    min_hours_since_last: 20
    min_new_messages: 15
    tombstone_ttl_days: 14
  usd_to_cny: 7.2
  one_off_messages:
    - id: "event_01"
      date: "2026-12-31"
      time: "20:00"
      text: " 开黑提醒"
      mention_names: ["示例昵称"]
      groups: ["测试群A"]
vision:
  enabled: true
  ocr_max_tokens: 128
  max_image_bytes: 10485760
  max_body_bytes: 9437184
  fetch_media:
    enabled: true
    max_per_hour: 5
    min_gap_sec: 3
swarm:
  enabled: true
  allowMembers: true
  groupDailyCap: 6
  userCooldownSec: 300
  concurrency: 1
  queueMax: 5
  memAvailableMinMb: 900
  playwrightMemAvailableMinMb: 1100
  maxTimeoutSec: 240
`);

    expect(cfg.bot.mention_names).toEqual(["梨🐱"]);
    expect(cfg.bot.owner_wxids).toEqual(["wxid_owner_example"]);
    expect(cfg.driver.mode).toBe("unix");
    expect(cfg.llm.compat.requiresReasoningContentOnAssistantMessages).toBe(true);
    expect(cfg.limits.quiet_hours).toEqual(["23:30", "07:30"]);
    expect(cfg.alias.default_scope).toBe("group");
    expect(cfg.schedule.one_off_messages[0]?.text).toBe(" 开黑提醒");
    expect(cfg.vision.fetch_media.enabled).toBe(true);
    expect(cfg.swarm.enabled).toBe(true);
  });

  it("applies approved defaults for pricing, thinking, compat, vision, dreaming, and swarm", () => {
    const cfg = parseConfig({
      bot: { owner_wxids: ["wxid_owner_example"] }
    });

    expect(cfg.llm.fallback_pricing).toEqual({
      off_peak: {
        input_per_m_usd: 0.15,
        cache_read_per_m_usd: 0.003,
        output_per_m_usd: 0.6
      },
      peak: {
        input_per_m_usd: 0.3,
        cache_read_per_m_usd: 0.006,
        output_per_m_usd: 1.2
      }
    });

    expect(cfg.llm.thinking).toEqual({
      ocr: false,
      t1: false,
      t2: true,
      t3: true,
      compaction: true,
      dreaming: true
    });

    expect(cfg.llm.compat).toEqual({
      supportsStore: false,
      supportsDeveloperRole: false,
      supportsReasoningEffort: false,
      supportsUsageInStreaming: true,
      supportsFinishReason: true,
      maxTokensField: "max_tokens",
      requiresNonNullAssistantContent: true,
      requiresReasoningContentOnAssistantMessages: false,
      thinkingFormat: "deepseek",
      promptCacheKeyMode: "enabled",
      sendSessionAffinityHeaders: true,
      sessionAffinityFormat: "openai",
      supportsMidConvoSystemMessages: false,
      supportsMidConvoToolAdditions: false
    });

    expect(cfg.llm.context_window).toBe(1_000_000);

    expect(cfg.bot.call_names).toEqual(["梨🐱", "梨猫", "狸猫", "pear", "梨"]);

    expect(cfg.proactive).toEqual({
      enabled: true,
      followup_window_sec: 180,
      followup_throttle_sec: 5,
      ambient_min_messages: 2,
      ambient_cooldown_sec: 60,
      daily_cap_per_group: 200,
      unanswered_backoff_multiplier: 1.5,
      max_chars: 120,
      max_consecutive: 5,
      consecutive_reset_messages: 5
    });

    expect(cfg.context).toEqual({
      compact_max_tokens: 256_000,
      compact_max_entries: 2_000,
      compact_max_age_sec: 259_200,
      keep_recent_messages: 60,
      compact_max_input_chars: 360_000,
      idle_compact_enabled: true,
      idle_compact_after_sec: 1_800,
      idle_compact_min_tokens: 24_000,
      idle_compact_min_new_entries: 30,
      idle_compact_poll_sec: 60
    });

    expect(cfg.vision.ocr_max_tokens).toBe(128);
    expect(cfg.vision.fetch_media).toEqual({
      enabled: false,
      max_per_hour: 5,
      min_gap_sec: 3
    });

    expect(cfg.schedule.nightly_dream).toEqual({
      enabled: true,
      time: "04:00",
      min_hours_since_last: 20,
      min_new_messages: 15,
      tombstone_ttl_days: 14
    });

    expect(cfg.swarm).toEqual({
      enabled: true,
      allowMembers: true,
      groupDailyCap: 6,
      userCooldownSec: 300,
      concurrency: 1,
      queueMax: 5,
      memAvailableMinMb: 900,
      playwrightMemAvailableMinMb: 1100,
      maxTimeoutSec: 240,
      maxLlmCalls: 20,
      maxInputTokens: 150_000,
      workDir: "/tmp/pi-swarm",
      sandboxMode: "bwrap"
    });
  });

  it("loads config.example.yaml cleanly", () => {
    const cfg = loadConfig(EXAMPLE_CONFIG_PATH);
    expect(cfg.driver.mode).toBe("shadow");
    expect(cfg.swarm.enabled).toBe(false);
    expect(cfg.bot.owner_wxids).toEqual([]);
    expect(cfg.bot.persona).toBe(DEFAULT_PERSONA);
    expect(cfg.llm.context_window).toBe(1_000_000);
    expect(cfg.context.compact_max_tokens).toBe(256_000);
    expect(cfg.context.idle_compact_after_sec).toBe(1_800);
    expect(cfg.bot.call_names).toEqual(["梨🐱", "梨猫", "狸猫", "pear", "梨"]);
    expect(cfg.proactive).toEqual({
      enabled: true,
      followup_window_sec: 180,
      followup_throttle_sec: 5,
      ambient_min_messages: 2,
      ambient_cooldown_sec: 60,
      daily_cap_per_group: 200,
      unanswered_backoff_multiplier: 1.5,
      max_chars: 120,
      max_consecutive: 5,
      consecutive_reset_messages: 5
    });
    expect(cfg.driver.socket_path).toBe("./run/driver.sock");
    expect(DEFAULT_PERSONA).not.toContain("不碰长相家人和考试成绩");
    expect(DEFAULT_PERSONA).not.toContain("默认纯文字不带emoji");
    expect(DEFAULT_PERSONA).not.toContain("禁止反复复读");
    expect(DEFAULT_PERSONA).not.toContain("不复述画面");
    expect(DEFAULT_PERSONA).not.toContain("看不懂梗回");
    expect(DEFAULT_PERSONA).toContain("emoji按语境丰富选用、各种类型轮换着来");
    expect(DEFAULT_PERSONA).toContain("酷拽路线");
    expect(DEFAULT_PERSONA).toContain("风格示例（只学语气）");
    expect(DEFAULT_PERSONA).toContain("简洁纯文本要点列出结果");
    const status = evaluateStartupGuards(cfg);
    expect(status.t3Enabled).toBe(false);
    expect(status.ownerCommandsEnabled).toBe(false);
    expect(status.warnings.length).toBeGreaterThan(0);
  });
});

describe("fail-closed validators", () => {
  it.each([
    [["01:00"]],
    [["01:00", "02:00", "03:00"]],
    [["24:00", "07:00"]],
    [["01:60", "07:00"]],
    [["9:00", "10:00"]],
    [["invalid", "07:00"]],
    [["02:00", "02:00"]]
  ])("rejects invalid quiet_hours: %j", (quietHours) => {
    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"] },
        limits: { quiet_hours: quietHours }
      })
    ).toThrow(ConfigError);
  });

  it.each(["Mars/Olympus", "+08:00", "-05:00", " Asia/Shanghai "])(
    "rejects non-canonical or unknown timezone: %j",
    (timezone) => {
      expect(() =>
        parseConfig({
          bot: { owner_wxids: ["wxid_owner_example"] },
          limits: { timezone }
        })
      ).toThrow(/timezone/);
    }
  );

  it("accepts UTC as canonical timezone", () => {
    const cfg = parseConfig({
      bot: { owner_wxids: ["wxid_owner_example"] },
      limits: { timezone: "UTC" }
    });
    expect(cfg.limits.timezone).toBe("UTC");
  });

  it("rejects context.idle_compact_min_tokens greater than compact_max_tokens", () => {
    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"] },
        context: { compact_max_tokens: 10_000, idle_compact_min_tokens: 20_000 }
      })
    ).toThrow(/idle_compact_min_tokens/);

    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"] },
        context: { compact_max_tokens: 20_000, idle_compact_min_tokens: 20_000 }
      })
    ).not.toThrow();
  });

  it("rejects whitespace-only bot.persona", () => {
    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"], persona: "   \n\t  " }
      })
    ).toThrow(/persona/);
  });

  it("rejects blank or whitespace-only entries in one_off_messages[].groups", () => {
    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"], allowed_groups: ["测试群A"] },
        schedule: {
          one_off_messages: [
            {
              id: "blank_group",
              date: "2026-12-31",
              time: "20:00",
              text: "hello",
              groups: ["   "]
            }
          ]
        }
      })
    ).toThrow(/non-empty/);

    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"], allowed_groups: ["测试群A"] },
        schedule: {
          one_off_messages: [
            {
              id: "empty_group",
              date: "2026-12-31",
              time: "20:00",
              text: "hello",
              groups: ["测试群A", ""]
            }
          ]
        }
      })
    ).toThrow(/non-empty/);
  });

  it("refuses T3 when owner_wxids is empty (default swarm.enabled=true)", () => {
    expect(() => parseConfig({})).toThrow(/owner_wxids/);
    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["   ", ""] },
        swarm: { enabled: true }
      })
    ).toThrow(/owner_wxids/);
  });

  it("rejects invalid startup guard state directly", () => {
    const cfg = parseConfig({ swarm: { enabled: false } });
    const mutated = { ...cfg, swarm: { ...cfg.swarm, enabled: true } };
    expect(() => evaluateStartupGuards(mutated)).toThrow(/owner_wxids/);
  });

  it("rejects one_off_messages with U+FFFC, '群成员', bad dates, duplicates, and unallowed groups", () => {
    const baseBot = {
      owner_wxids: ["wxid_owner_example"],
      allowed_groups: ["测试群A"]
    };

    expect(() =>
      parseConfig({
        bot: baseBot,
        schedule: {
          one_off_messages: [
            {
              id: "bad_fffc",
              date: "2026-12-31",
              time: "20:00",
              text: "hi\ufffcworld"
            }
          ]
        }
      })
    ).toThrow(/U\+FFFC/);

    expect(() =>
      parseConfig({
        bot: baseBot,
        schedule: {
          one_off_messages: [
            {
              id: "bad_mention",
              date: "2026-12-31",
              time: "20:00",
              text: "hello",
              mention_names: ["群成员"]
            }
          ]
        }
      })
    ).toThrow(/群成员/);

    expect(() =>
      parseConfig({
        bot: baseBot,
        schedule: {
          one_off_messages: [
            {
              id: "bad_mention_fffc",
              date: "2026-12-31",
              time: "20:00",
              text: "hello",
              mention_names: ["示例\ufffc"]
            }
          ]
        }
      })
    ).toThrow(/U\+FFFC/);

    expect(() =>
      parseConfig({
        bot: baseBot,
        schedule: {
          one_off_messages: [
            {
              id: "bad_date",
              date: "2026-02-30",
              time: "20:00",
              text: "hello"
            }
          ]
        }
      })
    ).toThrow(/date/);

    expect(() =>
      parseConfig({
        bot: baseBot,
        schedule: {
          one_off_messages: [
            { id: "dup", date: "2026-12-31", time: "20:00", text: "a" },
            { id: "dup", date: "2026-12-31", time: "21:00", text: "b" }
          ]
        }
      })
    ).toThrow(/duplicate one_off id/);

    expect(() =>
      parseConfig({
        bot: baseBot,
        schedule: {
          one_off_messages: [
            {
              id: "wrong_group",
              date: "2026-12-31",
              time: "20:00",
              text: "hello",
              groups: ["未授权群"]
            }
          ]
        }
      })
    ).toThrow(/not in bot\.allowed_groups/);

    expect(() =>
      parseConfig({
        bot: baseBot,
        schedule: {
          one_off_messages: [
            {
              id: "too_many_mentions",
              date: "2026-12-31",
              time: "20:00",
              text: "hello",
              mention_names: Array.from({ length: 21 }, (_, idx) => `成员${idx}`)
            }
          ]
        }
      })
    ).toThrow(/at most 20/);
  });

  it("allows one_off_messages targeting any group when allowed_groups contains '*'", () => {
    const cfg = parseConfig({
      bot: { owner_wxids: ["wxid_owner_example"], allowed_groups: ["*"] },
      schedule: {
        one_off_messages: [
          {
            id: "wildcard_ok",
            date: "2026-12-31",
            time: "20:00",
            text: "hello",
            groups: ["任意群"]
          }
        ]
      }
    });
    expect(cfg.schedule.one_off_messages).toHaveLength(1);
  });

  it("rejects unknown keys, non-mapping YAML roots, missing files, invalid alias scope, inverted gaps, and swarm concurrency > 1", () => {
    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"], unknown_field: true }
      })
    ).toThrow(ConfigError);

    expect(() => loadConfigFromYaml("- item1\n- item2\n")).toThrow(/mapping/);
    expect(() => loadConfig(join(REPO_ROOT, "does-not-exist.yaml"))).toThrow(/not found/);

    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"] },
        alias: { default_scope: "group", allow_group_scope: false }
      })
    ).toThrow(/allow_group_scope/);

    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"] },
        limits: { min_send_gap_sec: 3, max_send_gap_sec: 1 }
      })
    ).toThrow(/max_send_gap_sec/);

    expect(() =>
      parseConfig({
        bot: { owner_wxids: ["wxid_owner_example"] },
        swarm: { concurrency: 2 }
      })
    ).toThrow(ConfigError);
  });
});

describe("CLI entrypoint", () => {
  it("supports --check-config in-process and returns JSON summary", () => {
    const stdout: string[] = [];
    const stderr: string[] = [];
    const code = runCli(["--check-config", "--config", EXAMPLE_CONFIG_PATH], {
      stdout: (line) => stdout.push(line),
      stderr: (line) => stderr.push(line)
    });

    expect(code).toBe(0);
    expect(stderr.some((line) => line.includes("owner_wxids is empty"))).toBe(true);
    const payload = JSON.parse(stdout[0] ?? "{}") as {
      ok: boolean;
      driverMode: string;
      t3Enabled: boolean;
      nightlyDreamTime: string;
      thinking: Record<string, boolean>;
    };
    expect(payload.ok).toBe(true);
    expect(payload.driverMode).toBe("shadow");
    expect(payload.t3Enabled).toBe(false);
    expect(payload.nightlyDreamTime).toBe("04:00");
    expect(payload.thinking).toEqual({
      ocr: false,
      t1: false,
      t2: true,
      t3: true,
      compaction: true,
      dreaming: true
    });
  });

  it("supports --version", () => {
    const stdout: string[] = [];
    const code = runCli(["--version"], {
      stdout: (line) => stdout.push(line)
    });
    expect(code).toBe(0);
    expect(stdout[0]).toBe(readPackageVersion());
  });

  it("fails --check-config when swarm is enabled with empty owner_wxids", () => {
    const badPath = makeTempConfig("bot:\n  owner_wxids: []\nswarm:\n  enabled: true\n");
    const stderr: string[] = [];
    const code = runCli(["--check-config", "--config", badPath], {
      stderr: (line) => stderr.push(line)
    });
    expect(code).toBe(1);
    expect(stderr.join("\n")).toContain("owner_wxids");
  });

  it("executes real CLI subprocess with --check-config", () => {
    const out = execFileSync(
      process.execPath,
      ["--import", "tsx", join(REPO_ROOT, "src", "index.ts"), "--check-config", "--config", EXAMPLE_CONFIG_PATH],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    const payload = JSON.parse(out.trim()) as { ok: boolean; t3Enabled: boolean };
    expect(payload.ok).toBe(true);
    expect(payload.t3Enabled).toBe(false);
  });

  it("allows standalone '--' separator before flags (pnpm dev -- ...)", () => {
    const stdout: string[] = [];
    const code = runCli(["--", "--check-config", "--config", EXAMPLE_CONFIG_PATH], {
      stdout: (line) => stdout.push(line),
      stderr: () => {}
    });
    expect(code).toBe(0);
    const payload = JSON.parse(stdout[0] ?? "{}") as { ok: boolean };
    expect(payload.ok).toBe(true);

    const out = execFileSync(
      process.execPath,
      [
        "--import",
        "tsx",
        join(REPO_ROOT, "src", "index.ts"),
        "--",
        "--check-config",
        "--config",
        EXAMPLE_CONFIG_PATH
      ],
      { cwd: REPO_ROOT, encoding: "utf8" }
    );
    const subPayload = JSON.parse(out.trim()) as { ok: boolean };
    expect(subPayload.ok).toBe(true);
  });

  it("keeps node shebang on source and built bin entrypoint", () => {
    const sourceHead = readFileSync(join(REPO_ROOT, "src", "index.ts"), "utf8").split(/\r?\n/, 1)[0];
    expect(sourceHead).toBe("#!/usr/bin/env node");
    const distEntry = join(REPO_ROOT, "dist", "index.js");
    if (existsSync(distEntry)) {
      const distHead = readFileSync(distEntry, "utf8").split(/\r?\n/, 1)[0];
      expect(distHead).toBe("#!/usr/bin/env node");
    }
  });

  it("rejects unknown CLI flags and missing config files", () => {
    expect(runCli(["--bogus-flag"], { stderr: () => {} })).toBe(1);
    expect(runCli(["--check-config", "--config", join(REPO_ROOT, "missing.yaml")], { stderr: () => {} })).toBe(1);
  });
});

describe("proactive config schema bounds", () => {
  const base = { bot: { owner_wxids: ["wxid_owner_example"] } };

  it("accepts boundary values within range", () => {
    const cfg = parseConfig({
      ...base,
      proactive: {
        daily_cap_per_group: 500,
        max_consecutive: 10,
        ambient_cooldown_sec: 15,
        followup_throttle_sec: 0,
        consecutive_reset_messages: 0
      }
    });
    expect(cfg.proactive.daily_cap_per_group).toBe(500);
    expect(cfg.proactive.max_consecutive).toBe(10);
    expect(cfg.proactive.ambient_cooldown_sec).toBe(15);
    expect(cfg.proactive.followup_throttle_sec).toBe(0);
    expect(cfg.proactive.consecutive_reset_messages).toBe(0);
  });

  it.each([
    ["daily_cap_per_group", 501],
    ["max_consecutive", 11],
    ["ambient_cooldown_sec", 14],
    ["followup_throttle_sec", 301],
    ["consecutive_reset_messages", 201]
  ])("rejects proactive.%s = %d", (key, value) => {
    expect(() =>
      parseConfig({ ...base, proactive: { [key]: value } })
    ).toThrow(ConfigError);
  });
});
