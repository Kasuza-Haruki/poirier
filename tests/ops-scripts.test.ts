import { execFileSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { openDatabase } from "../src/store/db.js";

const REPO_ROOT = resolve(import.meta.dirname, "..");

const SYSTEMD_UNITS = [
  "infra/systemd/bot-core-ts-shadow.service",
  "infra/systemd/bot-core-ts.service"
] as const;

const SHELL_SCRIPTS = [
  "scripts/prepare-shadow.sh",
  "scripts/cutover-to-ts.sh",
  "scripts/rollback-to-py.sh"
] as const;

const SHADOW_REPORT_SCRIPT = resolve(REPO_ROOT, "scripts/shadow-report.mjs");

const tempDirs: string[] = [];

function makeTempDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop();
    if (dir !== undefined) {
      rmSync(dir, { recursive: true, force: true });
    }
  }
});

describe("systemd units", () => {
  for (const relPath of SYSTEMD_UNITS) {
    it(`validates ${relPath} formatting and hardening`, () => {
      const fullPath = resolve(REPO_ROOT, relPath);
      const rawBuf = readFileSync(fullPath);
      expect(rawBuf.includes(0x0d), `${relPath} must use LF only (no CR bytes)`).toBe(false);

      const text = rawBuf.toString("utf8");
      expect(text).toContain("Type=simple");
      expect(text).toContain("WorkingDirectory=%h/wechat-group-bot-ts");
      expect(text).toContain(
        "Environment=PATH=%h/.local/node/bin:%h/.local/bin:/usr/local/bin:/usr/bin:/bin"
      );
      expect(text).toContain("Environment=NODE_ENV=production");
      expect(text).toContain("EnvironmentFile=-%h/wechat-group-bot/secrets/bot.env");
      expect(text).toContain("Restart=always");
      expect(text).toContain("RestartSec=5");
      expect(text).toContain("TimeoutStopSec=20");
      expect(text).toContain("MemoryHigh=384M");
      expect(text).toContain("MemoryMax=512M");
      expect(text).toContain("NoNewPrivileges=true");
      expect(text).toContain("--run");
      expect(text).toContain("WantedBy=default.target");

      // PrivateTmp=true directive must NOT be enabled (comments explaining omission are expected).
      const activeLines = text
        .split("\n")
        .map((line) => line.trim())
        .filter((line) => line.length > 0 && !line.startsWith("#"));
      expect(activeLines.some((line) => /^PrivateTmp\s*=\s*true$/i.test(line))).toBe(false);
      expect(text).toContain("AppArmor");
      expect(text).toContain("driver.sock");

      if (relPath.includes("shadow")) {
        expect(text).toContain("--config %h/wechat-group-bot-ts/config.shadow.yaml --run");
      } else {
        expect(text).toContain("--config %h/wechat-group-bot-ts/config.yaml --run");
      }
    });
  }
});

describe("ops shell scripts", () => {
  for (const relPath of SHELL_SCRIPTS) {
    it(`validates ${relPath} LF endings, strict bash header, and no leaked secrets/PII`, () => {
      const fullPath = resolve(REPO_ROOT, relPath);
      const rawBuf = readFileSync(fullPath);
      expect(rawBuf.includes(0x0d), `${relPath} must use LF only (no CR bytes)`).toBe(false);

      const text = rawBuf.toString("utf8");
      const lines = text.split("\n");
      expect(lines[0]).toBe("#!/usr/bin/env bash");
      expect(lines[1]).toBe("set -euo pipefail");

      // Ensure no real wxids, hardcoded API keys, or internal auth URLs are embedded.
      expect(text).not.toMatch(/wxid_[a-zA-Z0-9_-]{6,}/);
      expect(text).not.toMatch(/\bsk-[a-zA-Z0-9]{16,}/);
      expect(text).not.toMatch(/api_key\s*[:=]\s*["'][^"']+["']/i);
      expect(text).not.toMatch(/Bearer\s+[a-zA-Z0-9._-]{10,}/i);
    });
  }

  it("ensures cutover-to-ts.sh and rollback-to-py.sh default to dry-run and require --execute", () => {
    const cutover = readFileSync(resolve(REPO_ROOT, "scripts/cutover-to-ts.sh"), "utf8");
    expect(cutover).toMatch(/^EXECUTE=0$/m);
    expect(cutover).toContain("--execute");
    expect(cutover).toContain("--dry-run");
    expect(cutover).toContain("--force-window");
    expect(cutover).toContain("--allow-no-swarm");
    expect(cutover).toContain('if [[ "$EXECUTE" -eq 0 ]]; then');
    expect(cutover).toContain("03:00-03:30");
    expect(cutover).toContain("systemctl --user stop bot-core-ts-shadow.service");
    expect(cutover).toContain("systemctl --user disable bot-core-ts-shadow.service");
    expect(cutover).toContain("bot-core-ts-shadow.service is still active after stop");
    expect(cutover).toContain("POST_STOP_RECOVERY_HINT=1");
    expect(cutover).toContain("POST_STOP_RECOVERY_HINT=0");
    expect(cutover).toContain("RECOVERY: bot-core.service was stopped before cutover completed.");

    const prepare = readFileSync(resolve(REPO_ROOT, "scripts/prepare-shadow.sh"), "utf8");
    expect(prepare).toContain("stop bot-core-ts-shadow.service before reseeding driver_cursor");

    const rollback = readFileSync(resolve(REPO_ROOT, "scripts/rollback-to-py.sh"), "utf8");
    expect(rollback).toMatch(/^EXECUTE=0$/m);
    expect(rollback).toContain("--execute");
    expect(rollback).toContain("--dry-run");
    expect(rollback).toContain('if [[ "$EXECUTE" -eq 0 ]]; then');
    expect(rollback).toContain("TS-window");
  });
});

interface ShadowReportJson {
  schemaVersion: number;
  hours: number;
  driverCursor: { epoch: string; seq: number; updatedAt: number } | null;
  inboundEvents: { done: number; failed: number; pending: number; running: number; total: number };
  outboundSafety: {
    liveBotActions: number;
    liveBotActionsInWindow: number;
    shadowBlockedActions: Array<{ action: string; status: string; count: number }>;
  };
  llmUsage: {
    liveCalls: number;
    shadowCalls: number;
    okCalls: number;
    errorCalls: number;
    inputTokens: number;
    cacheReadTokens: number;
    cacheHitPct: number;
    outputTokens: number;
    reasoningTokens: number;
    avgLatencyMs: number;
    estimatedShadowCostUsd: number;
  };
  epochs: {
    active: number;
    invalidated: number;
    maxPrefixTokensEst: number;
  };
  systemd: {
    activeState: string | null;
    subState: string | null;
    memoryCurrent: number | null;
    memoryMb: number | null;
    nRestarts: number | null;
    oomKills: number | null;
  } | null;
  goNoGoChecks: {
    serviceActive: boolean | null;
    zeroLiveLlmCalls: boolean;
    zeroFailedInbox: boolean;
    zeroOomKills: boolean | null;
    memoryWithinLimit: boolean | null;
  };
}

describe("scripts/shadow-report.mjs", () => {
  it("uses LF line endings", () => {
    const rawBuf = readFileSync(SHADOW_REPORT_SCRIPT);
    expect(rawBuf.includes(0x0d), "shadow-report.mjs must use LF only").toBe(false);
  });

  it("reports accurate Go/No-Go metrics and leaks zero PII", () => {
    const dir = makeTempDir("wechat-bot-ts-shadow-report-");
    const dbPath = join(dir, "bot-ts-shadow.db");

    const secretToken = "TOP_SECRET_CANARY_TOKEN_987654";
    const secretGroup = "SECRET_GROUP_CANARY_ALPHA";
    const secretSender = "SECRET_SENDER_CANARY_BOB";
    const secretWxid = "wxid_canary_999999";
    const secretMessage = "PRIVATE_CHAT_BODY_CANARY_XYZ";
    const secretError = "SENSITIVE_ERROR_CANARY_DETAIL";

    const nowSec = Math.floor(Date.now() / 1000);
    const nowMs = Date.now();
    const oldSec = nowSec - 48 * 3600;

    const db = openDatabase(dbPath);
    try {
      db.prepare(
        "INSERT INTO driver_cursor (id, epoch, seq, updated_at) VALUES (1, ?, ?, ?)"
      ).run("ep-shadow-1", 42, nowMs);

      const insertInbound = db.prepare(
        `INSERT INTO inbound_events (
           epoch, seq, group_id, sender_name, sender_key, sender_wxid,
           kind, content, is_self, ts, dedup_key, status, last_error, created_at, updated_at
         ) VALUES (?, ?, ?, ?, ?, ?, 'text', ?, 0, ?, ?, ?, ?, ?, ?)`
      );
      insertInbound.run(
        "ep-shadow-1",
        1,
        secretGroup,
        secretSender,
        `${secretWxid}:key`,
        secretWxid,
        secretMessage,
        nowSec,
        "dk-1",
        "done",
        null,
        nowMs,
        nowMs
      );
      insertInbound.run(
        "ep-shadow-1",
        2,
        secretGroup,
        secretSender,
        `${secretWxid}:key`,
        secretWxid,
        `${secretMessage}-2`,
        nowSec,
        "dk-2",
        "done",
        null,
        nowMs,
        nowMs
      );
      insertInbound.run(
        "ep-shadow-1",
        3,
        secretGroup,
        secretSender,
        `${secretWxid}:key`,
        secretWxid,
        `${secretMessage}-3`,
        nowSec,
        "dk-3",
        "pending",
        secretError,
        nowMs,
        nowMs
      );

      const insertAction = db.prepare(
        `INSERT INTO bot_actions (group_id, action, status, error, idempotency_key, shadow, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      );
      insertAction.run(secretGroup, "shadow_blocked:sendText", "shadow_blocked", secretToken, "ik-1", 1, nowSec);
      insertAction.run(secretGroup, "shadow_blocked:sendText", "shadow_blocked", secretToken, "ik-2", 1, nowSec);
      insertAction.run(secretGroup, "shadow_blocked:sendImage", "shadow_blocked", secretToken, "ik-3", 1, nowSec);

      const insertUsage = db.prepare(
        `INSERT INTO llm_usage (
           ts, tier, model, group_id, prompt_tokens, cache_read_tokens,
           uncached_input_tokens, output_tokens, reasoning_tokens, cost_usd,
           is_peak, latency_ms, ok, error, shadow, user_agent
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 0, ?, ?, ?, ?, 'wechat-bot-ts-shadow/2.0')`
      );
      // In-window shadow calls (2 ok, 1 error).
      insertUsage.run(nowSec - 600, "t1", "group/fast", secretGroup, 1000, 600, 400, 200, 50, 0.0012, 100, 1, null, 1);
      insertUsage.run(nowSec - 300, "t2", "group/smart", secretGroup, 3000, 2400, 600, 500, 150, 0.0028, 200, 1, null, 1);
      insertUsage.run(nowSec - 60, "t1", "group/fast", secretGroup, 1000, 0, 1000, 100, 0, 0.0005, 300, 0, secretError, 1);
      // Out-of-window shadow call (excluded when --hours 24).
      insertUsage.run(oldSec, "t1", "group/fast", secretGroup, 5000, 4000, 1000, 500, 0, 0.01, 900, 1, null, 1);

      const insertEpoch = db.prepare(
        `INSERT INTO context_epochs (
           group_id, epoch_key, status, zone0_hash, zone1_hash, zone1_text,
           prefix_hash, prefix_tokens_est, last_msg_id, created_at, updated_at, invalidated_at
         ) VALUES (?, ?, ?, 'h0', 'h1', ?, 'hp', ?, 10, ?, ?, ?)`
      );
      insertEpoch.run(secretGroup, `${secretGroup}:e1`, "active", secretMessage, 4200, nowSec, nowSec, null);
      insertEpoch.run(secretGroup, `${secretGroup}:e2`, "invalidated", secretMessage, 1800, nowSec, nowSec, nowSec);
    } finally {
      db.close();
    }

    const stdout = execFileSync(
      process.execPath,
      [SHADOW_REPORT_SCRIPT, "--db", dbPath, "--hours", "24", "--json"],
      { encoding: "utf8" }
    );

    // Ensure zero PII or secret canary leakage in stdout.
    for (const canary of [
      secretToken,
      secretGroup,
      secretSender,
      secretWxid,
      secretMessage,
      secretError
    ]) {
      expect(stdout).not.toContain(canary);
    }

    const report = JSON.parse(stdout) as ShadowReportJson;
    expect(report.schemaVersion).toBe(4);
    expect(report.hours).toBe(24);
    expect(report.driverCursor).toEqual({ epoch: "ep-shadow-1", seq: 42, updatedAt: nowMs });
    expect(report.inboundEvents).toEqual({
      done: 2,
      failed: 0,
      pending: 1,
      running: 0,
      total: 3
    });
    expect(report.outboundSafety.liveBotActions).toBe(0);
    expect(report.outboundSafety.liveBotActionsInWindow).toBe(0);
    expect(report.outboundSafety.shadowBlockedActions).toEqual([
      { action: "shadow_blocked:sendText", status: "shadow_blocked", count: 2 },
      { action: "shadow_blocked:sendImage", status: "shadow_blocked", count: 1 }
    ]);
    expect(report.llmUsage).toEqual({
      liveCalls: 0,
      shadowCalls: 3,
      okCalls: 2,
      errorCalls: 1,
      inputTokens: 5000,
      cacheReadTokens: 3000,
      cacheHitPct: 60,
      outputTokens: 800,
      reasoningTokens: 200,
      avgLatencyMs: 200,
      estimatedShadowCostUsd: 0.0045
    });
    expect(report.epochs).toEqual({
      active: 1,
      invalidated: 1,
      maxPrefixTokensEst: 4200
    });
    expect(report.goNoGoChecks.zeroLiveLlmCalls).toBe(true);
    expect(report.goNoGoChecks.zeroFailedInbox).toBe(true);
    expect("serviceActive" in report.goNoGoChecks).toBe(true);
    if (report.systemd === null) {
      expect(report.goNoGoChecks.serviceActive).toBeNull();
      expect(report.goNoGoChecks.zeroOomKills).toBeNull();
      expect(report.goNoGoChecks.memoryWithinLimit).toBeNull();
    }

    // Human-readable output must also omit all PII canaries.
    const textStdout = execFileSync(
      process.execPath,
      [SHADOW_REPORT_SCRIPT, "--db", dbPath, "--hours", "24"],
      { encoding: "utf8" }
    );
    for (const canary of [
      secretToken,
      secretGroup,
      secretSender,
      secretWxid,
      secretMessage,
      secretError
    ]) {
      expect(textStdout).not.toContain(canary);
    }
    expect(textStdout).toContain("liveCalls=0");
    expect(textStdout).toContain("zeroLiveLlmCalls=PASS");
  });

  it("flags live LLM calls, failed inbox rows, and windows liveBotActionsInWindow", () => {
    const dir = makeTempDir("wechat-bot-ts-shadow-fail-");
    const dbPath = join(dir, "bot-ts-shadow.db");
    const nowSec = Math.floor(Date.now() / 1000);
    const oldSec = nowSec - 48 * 3600;
    const nowMs = Date.now();

    const db = openDatabase(dbPath);
    try {
      db.prepare(
        `INSERT INTO inbound_events (
           epoch, seq, group_id, sender_name, sender_key,
           kind, content, is_self, ts, dedup_key, status, created_at, updated_at
         ) VALUES ('ep', 1, 'g', 's', 'k', 'text', 'm', 0, ?, 'd1', 'failed', ?, ?)`
      ).run(nowSec, nowMs, nowMs);
      db.prepare(
        `INSERT INTO bot_actions (group_id, action, status, error, idempotency_key, shadow, ts)
         VALUES ('g', 'sendText', 'sent', NULL, 'ik-old', 0, ?)`
      ).run(oldSec);
      db.prepare(
        `INSERT INTO bot_actions (group_id, action, status, error, idempotency_key, shadow, ts)
         VALUES ('g', 'sendText', 'sent', NULL, 'ik-new', 0, ?)`
      ).run(nowSec);
      db.prepare(
        `INSERT INTO llm_usage (
           ts, tier, model, prompt_tokens, cache_read_tokens,
           uncached_input_tokens, output_tokens, reasoning_tokens, cost_usd,
           is_peak, latency_ms, ok, shadow
         ) VALUES (?, 't1', 'group/fast', 100, 0, 100, 10, 0, 0.001, 0, 50, 1, 0)`
      ).run(nowSec);
    } finally {
      db.close();
    }

    const windowedStdout = execFileSync(
      process.execPath,
      [SHADOW_REPORT_SCRIPT, "--db", dbPath, "--hours", "24", "--json"],
      { encoding: "utf8" }
    );
    const windowed = JSON.parse(windowedStdout) as ShadowReportJson;
    expect(windowed.outboundSafety.liveBotActions).toBe(2);
    expect(windowed.outboundSafety.liveBotActionsInWindow).toBe(1);
    expect(windowed.llmUsage.liveCalls).toBe(1);
    expect(windowed.inboundEvents.failed).toBe(1);
    expect(windowed.goNoGoChecks.zeroLiveLlmCalls).toBe(false);
    expect(windowed.goNoGoChecks.zeroFailedInbox).toBe(false);
    expect("serviceActive" in windowed.goNoGoChecks).toBe(true);

    const allTimeStdout = execFileSync(
      process.execPath,
      [SHADOW_REPORT_SCRIPT, "--db", dbPath, "--hours", "0", "--json"],
      { encoding: "utf8" }
    );
    const allTime = JSON.parse(allTimeStdout) as ShadowReportJson;
    expect(allTime.outboundSafety.liveBotActions).toBe(2);
    expect(allTime.outboundSafety.liveBotActionsInWindow).toBe(2);
  });

  it("rejects empty or whitespace-only --hours values", () => {
    const dir = makeTempDir("wechat-bot-ts-shadow-hours-");
    const dbPath = join(dir, "bot-ts-shadow.db");
    const db = openDatabase(dbPath);
    db.close();

    for (const args of [
      [SHADOW_REPORT_SCRIPT, "--db", dbPath, "--hours="],
      [SHADOW_REPORT_SCRIPT, "--db", dbPath, "--hours=   "],
      [SHADOW_REPORT_SCRIPT, "--db", dbPath, "--hours", "   "]
    ]) {
      expect(() => execFileSync(process.execPath, args, { stdio: "pipe" })).toThrow();
    }
  });
});
