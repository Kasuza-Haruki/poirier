#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import Database from "better-sqlite3";

const MEMORY_HIGH_BYTES = 384 * 1024 * 1024;
const UINT64_SAFE_LIMIT = 2 ** 62;
const SERVICE_NAME_RE = /^[A-Za-z0-9_.@-]+$/;

function printHelp() {
  console.log(
    [
      "Usage: node scripts/shadow-report.mjs [options]",
      "",
      "Reports sanitized shadow Go/No-Go metrics without message contents or PII.",
      "",
      "Options:",
      "  --db <path>        Shadow SQLite database path (default: data/bot-ts-shadow.db)",
      "  --service <name>   Systemd user unit name (default: bot-core-ts-shadow.service)",
      "  --hours <n>        LLM usage lookback window in hours; 0 = all time (default: 24)",
      "  --json             Emit JSON instead of formatted text",
      "  -h, --help         Show this help text"
    ].join("\n")
  );
}

function parseHours(raw) {
  if (raw === undefined || raw.trim().length === 0) {
    throw new Error("--hours must be a non-negative number");
  }
  const parsed = Number(raw.trim());
  if (!Number.isFinite(parsed) || parsed < 0) {
    throw new Error("--hours must be a non-negative number");
  }
  return parsed;
}

function parseArgs(argv) {
  let dbPath = "data/bot-ts-shadow.db";
  let serviceName = "bot-core-ts-shadow.service";
  let hours = 24;
  let jsonOutput = false;
  let showHelp = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--help" || arg === "-h") {
      showHelp = true;
    } else if (arg === "--json") {
      jsonOutput = true;
    } else if (arg === "--db") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --db");
      }
      dbPath = value;
    } else if (arg.startsWith("--db=")) {
      dbPath = arg.slice("--db=".length);
      if (!dbPath) {
        throw new Error("Missing value for --db=");
      }
    } else if (arg === "--service") {
      const value = argv[++i];
      if (!value || value.startsWith("--")) {
        throw new Error("Missing value for --service");
      }
      serviceName = value;
    } else if (arg.startsWith("--service=")) {
      serviceName = arg.slice("--service=".length);
      if (!serviceName) {
        throw new Error("Missing value for --service=");
      }
    } else if (arg === "--hours") {
      const raw = argv[++i];
      if (raw === undefined || raw.startsWith("--")) {
        throw new Error("Missing value for --hours");
      }
      hours = parseHours(raw);
    } else if (arg.startsWith("--hours=")) {
      const raw = arg.slice("--hours=".length);
      hours = parseHours(raw);
    } else {
      throw new Error(`Unknown argument: ${arg}`);
    }
  }

  if (!SERVICE_NAME_RE.test(serviceName)) {
    throw new Error("Invalid --service unit name");
  }

  return { dbPath, serviceName, hours, jsonOutput, showHelp };
}

function tableExists(db, name) {
  const row = db
    .prepare("SELECT 1 AS present FROM sqlite_master WHERE type = 'table' AND name = ? LIMIT 1")
    .get(name);
  return row !== undefined;
}

function readSystemdStats(serviceName) {
  if (process.platform !== "linux") {
    return null;
  }

  let output;
  try {
    output = execFileSync(
      "systemctl",
      [
        "--user",
        "show",
        serviceName,
        "--property=ActiveState,SubState,MemoryCurrent,NRestarts,ControlGroup"
      ],
      {
        encoding: "utf8",
        timeout: 5000,
        stdio: ["ignore", "pipe", "ignore"]
      }
    );
  } catch {
    return null;
  }

  const props = new Map();
  for (const line of output.split("\n")) {
    const eq = line.indexOf("=");
    if (eq > 0) {
      props.set(line.slice(0, eq).trim(), line.slice(eq + 1).trim());
    }
  }

  const activeState = props.get("ActiveState") || null;
  const subState = props.get("SubState") || null;
  const memRaw = props.get("MemoryCurrent") ?? "";
  let memoryCurrent = null;
  if (/^\d+$/.test(memRaw)) {
    const parsed = Number(memRaw);
    if (Number.isFinite(parsed) && parsed >= 0 && parsed < UINT64_SAFE_LIMIT) {
      memoryCurrent = parsed;
    }
  }
  const memoryMb =
    memoryCurrent !== null ? Number((memoryCurrent / (1024 * 1024)).toFixed(2)) : null;

  const restartsRaw = props.get("NRestarts") ?? "";
  const nRestarts = /^\d+$/.test(restartsRaw) ? Number.parseInt(restartsRaw, 10) : null;

  let oomKills = null;
  const controlGroup = props.get("ControlGroup") ?? "";
  if (controlGroup.startsWith("/")) {
    const cgroupRoot = "/sys/fs/cgroup";
    const eventsPath = resolve(cgroupRoot, controlGroup.slice(1), "memory.events");
    if (eventsPath.startsWith(`${cgroupRoot}/`)) {
      try {
        const text = readFileSync(eventsPath, "utf8");
        const match = text.match(/^oom_kill\s+(\d+)\s*$/m);
        if (match && match[1] !== undefined) {
          oomKills = Number.parseInt(match[1], 10);
        }
      } catch {
        oomKills = null;
      }
    }
  }

  return {
    activeState,
    subState,
    memoryCurrent,
    memoryMb,
    nRestarts,
    oomKills
  };
}

function collectReport(dbPath, serviceName, hours) {
  const absDbPath = resolve(dbPath);
  const db = new Database(absDbPath, { readonly: true, fileMustExist: true });

  try {
    const rawVersion = db.pragma("user_version", { simple: true });
    const schemaVersion =
      typeof rawVersion === "number" && Number.isFinite(rawVersion) ? Math.trunc(rawVersion) : 0;

    let driverCursor = null;
    if (tableExists(db, "driver_cursor")) {
      const row = db
        .prepare("SELECT epoch, seq, updated_at FROM driver_cursor WHERE id = 1")
        .get();
      if (row) {
        driverCursor = {
          epoch: String(row.epoch),
          seq: Number(row.seq),
          updatedAt: Number(row.updated_at)
        };
      }
    }

    const inboundEvents = {
      done: 0,
      failed: 0,
      pending: 0,
      running: 0,
      total: 0
    };
    if (tableExists(db, "inbound_events")) {
      const rows = db
        .prepare("SELECT status, COUNT(*) AS cnt FROM inbound_events GROUP BY status")
        .all();
      for (const row of rows) {
        const cnt = Number(row.cnt) || 0;
        if (row.status === "done") inboundEvents.done = cnt;
        else if (row.status === "failed") inboundEvents.failed = cnt;
        else if (row.status === "pending") inboundEvents.pending = cnt;
        else if (row.status === "running") inboundEvents.running = cnt;
        inboundEvents.total += cnt;
      }
    }

    // bot_actions.ts and llm_usage.ts are stored as Unix epoch seconds.
    const cutoffSec = hours > 0 ? Math.floor(Date.now() / 1000) - Math.round(hours * 3600) : null;

    let liveBotActions = 0;
    let liveBotActionsInWindow = 0;
    const shadowBlockedActions = [];
    if (tableExists(db, "bot_actions")) {
      const liveRow = db
        .prepare("SELECT COUNT(*) AS cnt FROM bot_actions WHERE shadow = 0")
        .get();
      liveBotActions = Number(liveRow?.cnt) || 0;

      if (cutoffSec !== null) {
        const windowRow = db
          .prepare("SELECT COUNT(*) AS cnt FROM bot_actions WHERE shadow = 0 AND ts >= ?")
          .get(cutoffSec);
        liveBotActionsInWindow = Number(windowRow?.cnt) || 0;
      } else {
        liveBotActionsInWindow = liveBotActions;
      }

      const blockedRows = db
        .prepare(
          `SELECT action, status, COUNT(*) AS cnt
           FROM bot_actions
           WHERE shadow = 1
           GROUP BY action, status
           ORDER BY cnt DESC, action ASC, status ASC`
        )
        .all();
      for (const row of blockedRows) {
        shadowBlockedActions.push({
          action: String(row.action),
          status: String(row.status),
          count: Number(row.cnt) || 0
        });
      }
    }

    const llmUsage = {
      liveCalls: 0,
      shadowCalls: 0,
      okCalls: 0,
      errorCalls: 0,
      inputTokens: 0,
      cacheReadTokens: 0,
      cacheHitPct: 0,
      outputTokens: 0,
      reasoningTokens: 0,
      avgLatencyMs: 0,
      estimatedShadowCostUsd: 0
    };
    if (tableExists(db, "llm_usage")) {
      const whereClause = cutoffSec !== null ? "WHERE ts >= ?" : "";
      const params = cutoffSec !== null ? [cutoffSec] : [];

      const row = db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN shadow = 0 THEN 1 ELSE 0 END), 0) AS live_calls,
             COALESCE(SUM(CASE WHEN shadow = 1 THEN 1 ELSE 0 END), 0) AS shadow_calls,
             COALESCE(SUM(CASE WHEN shadow = 1 AND ok = 1 THEN 1 ELSE 0 END), 0) AS ok_calls,
             COALESCE(SUM(CASE WHEN shadow = 1 AND ok = 0 THEN 1 ELSE 0 END), 0) AS error_calls,
             COALESCE(SUM(CASE WHEN shadow = 1 THEN prompt_tokens ELSE 0 END), 0) AS input_tokens,
             COALESCE(SUM(CASE WHEN shadow = 1 THEN cache_read_tokens ELSE 0 END), 0) AS cache_read_tokens,
             COALESCE(SUM(CASE WHEN shadow = 1 THEN output_tokens ELSE 0 END), 0) AS output_tokens,
             COALESCE(SUM(CASE WHEN shadow = 1 THEN reasoning_tokens ELSE 0 END), 0) AS reasoning_tokens,
             COALESCE(AVG(CASE WHEN shadow = 1 THEN latency_ms ELSE NULL END), 0) AS avg_latency_ms,
             COALESCE(SUM(CASE WHEN shadow = 1 THEN cost_usd ELSE 0 END), 0) AS total_cost_usd
           FROM llm_usage
           ${whereClause}`
        )
        .get(...params);

      if (row) {
        llmUsage.liveCalls = Number(row.live_calls) || 0;
        llmUsage.shadowCalls = Number(row.shadow_calls) || 0;
        llmUsage.okCalls = Number(row.ok_calls) || 0;
        llmUsage.errorCalls = Number(row.error_calls) || 0;
        llmUsage.inputTokens = Number(row.input_tokens) || 0;
        llmUsage.cacheReadTokens = Number(row.cache_read_tokens) || 0;
        llmUsage.outputTokens = Number(row.output_tokens) || 0;
        llmUsage.reasoningTokens = Number(row.reasoning_tokens) || 0;
        llmUsage.avgLatencyMs = Number((Number(row.avg_latency_ms) || 0).toFixed(1));
        llmUsage.estimatedShadowCostUsd = Number((Number(row.total_cost_usd) || 0).toFixed(6));
        llmUsage.cacheHitPct =
          llmUsage.inputTokens > 0
            ? Number(((llmUsage.cacheReadTokens / llmUsage.inputTokens) * 100).toFixed(2))
            : 0;
      }
    }

    const epochs = {
      active: 0,
      invalidated: 0,
      maxPrefixTokensEst: 0
    };
    if (tableExists(db, "context_epochs")) {
      const row = db
        .prepare(
          `SELECT
             COALESCE(SUM(CASE WHEN status = 'active' THEN 1 ELSE 0 END), 0) AS active_cnt,
             COALESCE(SUM(CASE WHEN status = 'invalidated' THEN 1 ELSE 0 END), 0) AS invalidated_cnt,
             COALESCE(MAX(prefix_tokens_est), 0) AS max_prefix_tokens
           FROM context_epochs`
        )
        .get();
      if (row) {
        epochs.active = Number(row.active_cnt) || 0;
        epochs.invalidated = Number(row.invalidated_cnt) || 0;
        epochs.maxPrefixTokensEst = Number(row.max_prefix_tokens) || 0;
      }
    }

    const systemd = readSystemdStats(serviceName);
    const goNoGoChecks = {
      serviceActive:
        systemd !== null
          ? systemd.activeState === "active" && systemd.subState === "running"
          : null,
      zeroLiveLlmCalls: llmUsage.liveCalls === 0,
      zeroFailedInbox: inboundEvents.failed === 0,
      zeroOomKills: systemd && systemd.oomKills !== null ? systemd.oomKills === 0 : null,
      memoryWithinLimit:
        systemd && systemd.memoryCurrent !== null
          ? systemd.memoryCurrent < MEMORY_HIGH_BYTES
          : null
    };

    return {
      schemaVersion,
      hours,
      driverCursor,
      inboundEvents,
      outboundSafety: {
        liveBotActions,
        liveBotActionsInWindow,
        shadowBlockedActions
      },
      llmUsage,
      epochs,
      systemd,
      goNoGoChecks
    };
  } finally {
    db.close();
  }
}

function formatCheck(value) {
  if (value === true) return "PASS";
  if (value === false) return "FAIL";
  return "N/A";
}

function formatTextReport(report) {
  const lines = [];
  lines.push(`Shadow Report (schema v${report.schemaVersion}, llm window: ${report.hours === 0 ? "all" : `${report.hours}h`})`);
  lines.push(
    report.driverCursor
      ? `Driver cursor: epoch=${report.driverCursor.epoch} seq=${report.driverCursor.seq}`
      : "Driver cursor: none"
  );
  lines.push(
    `Inbound events: total=${report.inboundEvents.total} done=${report.inboundEvents.done} failed=${report.inboundEvents.failed} pending=${report.inboundEvents.pending} running=${report.inboundEvents.running}`
  );
  lines.push(
    `Outbound safety: liveBotActions=${report.outboundSafety.liveBotActions} liveBotActionsInWindow=${report.outboundSafety.liveBotActionsInWindow}`
  );
  for (const item of report.outboundSafety.shadowBlockedActions) {
    lines.push(`  shadow blocked: action=${item.action} status=${item.status} count=${item.count}`);
  }
  lines.push(
    `LLM usage: liveCalls=${report.llmUsage.liveCalls} shadowCalls=${report.llmUsage.shadowCalls} ok=${report.llmUsage.okCalls} err=${report.llmUsage.errorCalls}`
  );
  lines.push(
    `  tokens: input=${report.llmUsage.inputTokens} cacheRead=${report.llmUsage.cacheReadTokens} (${report.llmUsage.cacheHitPct}%) output=${report.llmUsage.outputTokens} reasoning=${report.llmUsage.reasoningTokens}`
  );
  lines.push(
    `  latency/cost: avgLatencyMs=${report.llmUsage.avgLatencyMs} estShadowCostUsd=$${report.llmUsage.estimatedShadowCostUsd}`
  );
  lines.push(
    `Epochs: active=${report.epochs.active} invalidated=${report.epochs.invalidated} maxPrefixTokensEst=${report.epochs.maxPrefixTokensEst}`
  );
  if (report.systemd) {
    lines.push(
      `Systemd: state=${report.systemd.activeState ?? "unknown"}/${report.systemd.subState ?? "unknown"} memMb=${report.systemd.memoryMb ?? "n/a"} restarts=${report.systemd.nRestarts ?? "n/a"} oomKills=${report.systemd.oomKills ?? "n/a"}`
    );
  } else {
    lines.push("Systemd: unavailable");
  }
  lines.push(
    `Go/No-Go: serviceActive=${formatCheck(report.goNoGoChecks.serviceActive)} zeroLiveLlmCalls=${formatCheck(report.goNoGoChecks.zeroLiveLlmCalls)} zeroFailedInbox=${formatCheck(report.goNoGoChecks.zeroFailedInbox)} zeroOomKills=${formatCheck(report.goNoGoChecks.zeroOomKills)} memoryWithinLimit=${formatCheck(report.goNoGoChecks.memoryWithinLimit)}`
  );
  return lines.join("\n");
}

function main() {
  let args;
  try {
    args = parseArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`ERROR: ${err instanceof Error ? err.message : String(err)}`);
    process.exitCode = 1;
    return;
  }

  if (args.showHelp) {
    printHelp();
    return;
  }

  let report;
  try {
    report = collectReport(args.dbPath, args.serviceName, args.hours);
  } catch (err) {
    console.error(`ERROR: failed to read shadow DB (${err instanceof Error ? err.message : String(err)})`);
    process.exitCode = 1;
    return;
  }

  if (args.jsonOutput) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatTextReport(report));
  }
}

main();
