import { spawn, type ChildProcess, type SpawnOptions } from "node:child_process";
import { randomBytes } from "node:crypto";
import {
  closeSync,
  copyFileSync,
  existsSync,
  lstatSync,
  mkdirSync,
  openSync,
  readdirSync,
  readSync,
  realpathSync,
  rmSync
} from "node:fs";
import { basename, join, sep } from "node:path";
import type { BotConfig } from "../config.js";
import { DSML_EMPTY_FALLBACK, enforceOutboundHygiene } from "../llm/dsml-filter.js";
import { containsLeakedToolMarkup, redactSensitiveLeaks } from "../llm/text.js";
import type { DailyQuotaTracker, UsageSink } from "../llm/usage-tracker.js";
import type { HeavyTaskSlot } from "../gateway/heavy-slot.js";
import type { SwarmJobRecord, SwarmJobsRepo } from "../store/jobs-repo.js";
import { SwarmUdsProxy } from "./proxy.js";
import {
  buildPiArgs,
  buildSafeChildEnv,
  buildSandboxedCommand,
  resolveRuntimeReadOnlyDirs,
  writeIsolatedAgentConfig
} from "./sandbox.js";

const DEFAULT_GRACE_MS = 5_000;
const DEFAULT_LEASE_DURATION_SEC = 60;
const DEFAULT_LEASE_RENEW_INTERVAL_MS = 15_000;
const DEFAULT_MAX_REPLY_CHARS = 1_500;
const DEFAULT_MAX_ARTIFACT_FILES = 2;
const DEFAULT_MAX_ARTIFACT_BYTES = 10 * 1024 * 1024;
const STDOUT_CAP_BYTES = 4 * 1024 * 1024;
const STDERR_CAP_BYTES = 256 * 1024;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const SECRET_SK_RE = /(?<![A-Za-z0-9_])sk-[A-Za-z0-9_-]+/;
const SECRET_BEARER_RE = /\bBearer\s+\S+/i;
const SECRET_PATH_RE = /(?:\/|\\)secrets(?:\/|\\)/i;
const SECRET_ENV_NAME_RE = /\bMAGPIE_API_KEY\b/;

const DEFAULT_SYSTEM_RULES = [
  "你是隔离的后台分析与脚本执行任务进程，只能使用当前工作目录 /work。",
  "将生成的 PNG 图表保存到 /work/artifacts/ 目录（最多 2 张，每张不超过 10 MiB）。",
  "严禁输出 API 密钥、Token、环境变量、密钥路径、底层模型名称、厂商名称或网关名称。",
  "严禁输出 DSML 或 XML 工具标记。最终回答使用简洁纯文本要点。"
].join("\n");

export interface PiRunResult {
  status: "verifying_passed" | "failed" | "failed_budget" | "cancelled";
  replyText?: string | undefined;
  artifacts: string[];
  error?: string | undefined;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
}

export interface PiRunnerLogger {
  info?: ((...args: unknown[]) => void) | undefined;
  warn?: ((...args: unknown[]) => void) | undefined;
  error?: ((...args: unknown[]) => void) | undefined;
}

export type SpawnLike = (
  command: string,
  args: readonly string[],
  options: SpawnOptions
) => ChildProcess;

export interface PiRunnerOptions {
  config: BotConfig;
  jobsRepo: SwarmJobsRepo;
  heavySlot: HeavyTaskSlot;
  usageSink?: UsageSink | undefined;
  quotaTracker?: DailyQuotaTracker | undefined;
  fetchFn?: typeof globalThis.fetch | undefined;
  apiKey?: string | undefined;
  piBin?: string | undefined;
  spawnFn?: SpawnLike | undefined;
  graceMs?: number | undefined;
  leaseDurationSec?: number | undefined;
  leaseRenewIntervalMs?: number | undefined;
  artifactRetainDir?: string | undefined;
  shadow?: boolean | undefined;
  allowWebSearch?: boolean | undefined;
  swarmDepth?: number | undefined;
  runtimeReadOnlyDirs?: readonly string[] | undefined;
  systemRules?: string | undefined;
  logger?: PiRunnerLogger | undefined;
}

export interface ParsedPiOutput {
  ok: boolean;
  text: string;
  error?: string | undefined;
}

export interface VerifySwarmOutputOptions {
  botName: string;
  apiKey?: string | undefined;
  maxChars?: number | undefined;
  extraSecrets?: readonly string[] | undefined;
}

export interface VerifySwarmOutputResult {
  ok: boolean;
  text: string;
  reason?: string | undefined;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sanitizeDirToken(raw: string): string {
  const cleaned = raw.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 32);
  return cleaned || "job";
}

function extractMessageText(message: unknown): string {
  if (!isPlainObject(message)) {
    return "";
  }
  const content = message.content;
  if (typeof content === "string") {
    return content;
  }
  if (!Array.isArray(content)) {
    return "";
  }
  const parts: string[] = [];
  for (const block of content) {
    if (isPlainObject(block) && block.type === "text" && typeof block.text === "string") {
      parts.push(block.text);
    }
  }
  return parts.join("\n");
}

/**
 * Strictly parse `pi -p --mode json` JSONL stdout.
 * Rejects empty output, any non-JSON / non-object line, explicit error results,
 * or streams without assistant text.
 */
export function parsePiJsonlOutput(stdout: string): ParsedPiOutput {
  const lines = stdout.split(/\r?\n/).filter((line) => line.trim().length > 0);
  if (lines.length === 0) {
    return { ok: false, text: "", error: "empty_jsonl_output" };
  }

  let resultText = "";
  let messageEndText = "";
  let agentEndText = "";
  let lastError: string | undefined;
  let explicitError = false;
  let sawSuccessResult = false;

  for (const line of lines) {
    let parsed: unknown;
    try {
      parsed = JSON.parse(line);
    } catch {
      return { ok: false, text: "", error: "invalid_jsonl_output" };
    }
    if (!isPlainObject(parsed)) {
      return { ok: false, text: "", error: "invalid_jsonl_output" };
    }

    const type = parsed.type;
    if (type === "error") {
      if (typeof parsed.message === "string" && parsed.message.trim().length > 0) {
        lastError = parsed.message.trim();
      } else if (typeof parsed.error === "string" && parsed.error.trim().length > 0) {
        lastError = parsed.error.trim();
      } else {
        lastError = "pi_error_event";
      }
      explicitError = true;
      continue;
    }

    if (type === "result") {
      if (
        parsed.isError === true ||
        parsed.is_error === true ||
        (typeof parsed.error === "string" && parsed.error.trim().length > 0)
      ) {
        const msg =
          typeof parsed.error === "string" && parsed.error.trim().length > 0
            ? parsed.error.trim()
            : typeof parsed.text === "string" && parsed.text.trim().length > 0
              ? parsed.text.trim()
              : "pi_result_error";
        return { ok: false, text: "", error: msg };
      }
      if (typeof parsed.text === "string" && parsed.text.trim().length > 0) {
        resultText = parsed.text;
        sawSuccessResult = true;
      } else if (typeof parsed.result === "string" && parsed.result.trim().length > 0) {
        resultText = parsed.result;
        sawSuccessResult = true;
      } else if (isPlainObject(parsed.message)) {
        const extracted = extractMessageText(parsed.message);
        if (extracted.trim().length > 0) {
          resultText = extracted;
          sawSuccessResult = true;
        }
      }
      continue;
    }

    if (type === "message_end" && isPlainObject(parsed.message)) {
      if (parsed.message.role === "assistant") {
        if (parsed.message.stopReason === "error") {
          const msg =
            typeof parsed.message.errorMessage === "string" &&
            parsed.message.errorMessage.trim().length > 0
              ? parsed.message.errorMessage.trim()
              : "assistant_stop_error";
          lastError = msg;
          explicitError = true;
        }
        const extracted = extractMessageText(parsed.message);
        if (extracted.trim().length > 0) {
          messageEndText = extracted;
        }
      }
      continue;
    }

    if (type === "agent_end" && Array.isArray(parsed.messages)) {
      for (let i = parsed.messages.length - 1; i >= 0; i -= 1) {
        const msg = parsed.messages[i];
        if (isPlainObject(msg) && msg.role === "assistant") {
          if (msg.stopReason === "error") {
            const errMsg =
              typeof msg.errorMessage === "string" && msg.errorMessage.trim().length > 0
                ? msg.errorMessage.trim()
                : "assistant_stop_error";
            lastError = errMsg;
            explicitError = true;
          }
          const extracted = extractMessageText(msg);
          if (extracted.trim().length > 0) {
            agentEndText = extracted;
            break;
          }
        }
      }
    }
  }

  if (explicitError && !sawSuccessResult) {
    return { ok: false, text: "", error: lastError ?? "pi_error_event" };
  }
  const finalText = (resultText || messageEndText || agentEndText).trim();
  if (!finalText) {
    return {
      ok: false,
      text: "",
      error: lastError ?? "missing_assistant_text"
    };
  }
  return { ok: true, text: finalText };
}

/**
 * Verifying gate for T3 swarm output.
 * Rejects secret leaks (actual `apiKey`, `extraSecrets`, `sk-`, `Bearer `, `/secrets/`,
 * `MAGPIE_API_KEY`) and unrecoverable raw DSML/XML tool markup outright.
 * Applies `enforceOutboundHygiene(..., { stripModelNames: true })` so no model/vendor/Magpie
 * name ever reaches the group.
 */
export function verifySwarmOutput(
  rawText: string,
  options: VerifySwarmOutputOptions
): VerifySwarmOutputResult {
  const trimmed = (rawText || "").trim();
  if (!trimmed) {
    return { ok: false, text: "", reason: "empty_output" };
  }
  if (containsLeakedToolMarkup(trimmed)) {
    return { ok: false, text: "", reason: "leaked_tool_markup" };
  }
  const apiKey = options.apiKey?.trim() ?? "";
  if (apiKey.length >= 8 && trimmed.includes(apiKey)) {
    return { ok: false, text: "", reason: "leaked_api_key" };
  }
  if (options.extraSecrets) {
    for (const secret of options.extraSecrets) {
      const s = secret.trim();
      if (s.length >= 8 && trimmed.includes(s)) {
        return { ok: false, text: "", reason: "leaked_secret" };
      }
    }
  }
  if (
    SECRET_SK_RE.test(trimmed) ||
    SECRET_BEARER_RE.test(trimmed) ||
    SECRET_PATH_RE.test(trimmed) ||
    SECRET_ENV_NAME_RE.test(trimmed)
  ) {
    return { ok: false, text: "", reason: "leaked_secret_pattern" };
  }

  const cleaned = enforceOutboundHygiene(trimmed, {
    botName: options.botName,
    maxChars: options.maxChars ?? DEFAULT_MAX_REPLY_CHARS,
    stripModelNames: true
  });
  if (!cleaned || (cleaned === DSML_EMPTY_FALLBACK && trimmed !== DSML_EMPTY_FALLBACK)) {
    return { ok: false, text: "", reason: "hygiene_emptied_output" };
  }
  return { ok: true, text: cleaned };
}

function hasPngMagic(filePath: string): boolean {
  let fd: number | null = null;
  try {
    fd = openSync(filePath, "r");
    const header = Buffer.alloc(8);
    const bytesRead = readSync(fd, header, 0, 8, 0);
    return bytesRead === 8 && header.equals(PNG_MAGIC);
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {
        // Ignore close errors.
      }
    }
  }
}

/**
 * Collect verified PNG artifacts strictly inside `artifactsDir`.
 * Rejects symlinks, path escapes (`realpathSync` containment), non-PNG files,
 * invalid PNG magic bytes, and files larger than `maxBytes`.
 */
export function collectVerifiedArtifacts(
  artifactsDir: string,
  maxFiles = DEFAULT_MAX_ARTIFACT_FILES,
  maxBytes = DEFAULT_MAX_ARTIFACT_BYTES
): string[] {
  if (!artifactsDir || maxFiles <= 0 || maxBytes < 8 || !existsSync(artifactsDir)) {
    return [];
  }
  let dirStat;
  try {
    dirStat = lstatSync(artifactsDir);
  } catch {
    return [];
  }
  if (dirStat.isSymbolicLink() || !dirStat.isDirectory()) {
    return [];
  }

  let realRoot: string;
  try {
    realRoot = realpathSync(artifactsDir);
  } catch {
    return [];
  }
  const rootPrefix = realRoot.endsWith(sep) ? realRoot : `${realRoot}${sep}`;

  let entries;
  try {
    entries = readdirSync(realRoot, { withFileTypes: true }).sort((a, b) =>
      a.name.localeCompare(b.name)
    );
  } catch {
    return [];
  }

  const verified: string[] = [];
  for (const entry of entries) {
    if (verified.length >= maxFiles) {
      break;
    }
    if (entry.isSymbolicLink() || !entry.isFile()) {
      continue;
    }
    if (!entry.name.toLowerCase().endsWith(".png")) {
      continue;
    }
    const candidate = join(realRoot, entry.name);
    try {
      const stat = lstatSync(candidate);
      if (stat.isSymbolicLink() || !stat.isFile()) {
        continue;
      }
      if (stat.size < 8 || stat.size > maxBytes) {
        continue;
      }
      const realCandidate = realpathSync(candidate);
      if (!realCandidate.startsWith(rootPrefix)) {
        continue;
      }
      if (!hasPngMagic(realCandidate)) {
        continue;
      }
      verified.push(realCandidate);
    } catch {
      // Skip unreadable or racing files.
    }
  }
  return verified;
}

class BoundedBufferCollector {
  private readonly maxBytes: number;
  private readonly chunks: Buffer[] = [];
  private totalBytes = 0;
  private _truncated = false;

  constructor(maxBytes: number) {
    this.maxBytes = maxBytes;
  }

  push(chunk: Buffer | string): void {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    if (this.totalBytes >= this.maxBytes) {
      if (buf.length > 0) {
        this._truncated = true;
      }
      return;
    }
    const remaining = this.maxBytes - this.totalBytes;
    if (buf.length > remaining) {
      this.chunks.push(buf.subarray(0, remaining));
      this.totalBytes += remaining;
      this._truncated = true;
      return;
    }
    this.chunks.push(buf);
    this.totalBytes += buf.length;
  }

  get truncated(): boolean {
    return this._truncated;
  }

  toString(): string {
    return Buffer.concat(this.chunks, this.totalBytes).toString("utf8");
  }
}

function sendSignalToChild(child: ChildProcess, signal: NodeJS.Signals): void {
  if (child.pid !== undefined && process.platform !== "win32") {
    try {
      process.kill(-child.pid, signal);
      return;
    } catch {
      // Fall back to direct child kill if group signal fails (e.g. ESRCH or mocked spawn).
    }
  }
  try {
    child.kill(signal);
  } catch {
    // Process may already have exited.
  }
}

type KillReason = "cancelled" | "timeout" | "budget";

/**
 * Isolated T3 `pi` runner with `SWARM_DEPTH` guard, `HeavyTaskSlot` gating,
 * per-job `SwarmUdsProxy`, hard parent watchdog (`SIGTERM` -> grace -> `SIGKILL`),
 * lease renewal, bounded stdout/stderr capture, strict JSONL + verifying gate,
 * and contained PNG artifact extraction.
 */
export class PiRunner {
  private readonly config: BotConfig;
  private readonly jobsRepo: SwarmJobsRepo;
  private readonly heavySlot: HeavyTaskSlot;
  private readonly usageSink: UsageSink | undefined;
  private readonly quotaTracker: DailyQuotaTracker | undefined;
  private readonly fetchFn: typeof globalThis.fetch | undefined;
  private readonly apiKey: string;
  private readonly piBin: string;
  private readonly spawnFn: SpawnLike;
  private readonly graceMs: number;
  private readonly leaseDurationSec: number;
  private readonly leaseRenewIntervalMs: number;
  private readonly artifactRetainDir: string | undefined;
  private readonly shadow: boolean;
  private readonly allowWebSearch: boolean;
  private readonly swarmDepth: number | undefined;
  private readonly runtimeReadOnlyDirs: readonly string[] | undefined;
  private readonly systemRules: string;
  private readonly logger: PiRunnerLogger | undefined;
  private readonly activeJobs = new Map<string, { kill: (reason: KillReason) => void }>();

  constructor(options: PiRunnerOptions) {
    this.config = options.config;
    this.jobsRepo = options.jobsRepo;
    this.heavySlot = options.heavySlot;
    this.usageSink = options.usageSink;
    this.quotaTracker = options.quotaTracker;
    this.fetchFn = options.fetchFn;
    this.apiKey =
      options.apiKey !== undefined
        ? options.apiKey
        : (process.env[options.config.llm.api_key_env] ?? "");
    this.piBin = options.piBin ?? "pi";
    this.spawnFn = options.spawnFn ?? ((cmd, args, opts) => spawn(cmd, [...args], opts));
    this.graceMs = Math.max(50, options.graceMs ?? DEFAULT_GRACE_MS);
    this.leaseDurationSec = Math.max(5, Math.floor(options.leaseDurationSec ?? DEFAULT_LEASE_DURATION_SEC));
    this.leaseRenewIntervalMs = Math.max(
      100,
      options.leaseRenewIntervalMs ?? DEFAULT_LEASE_RENEW_INTERVAL_MS
    );
    this.artifactRetainDir = options.artifactRetainDir;
    this.shadow = options.shadow ?? false;
    this.allowWebSearch = options.allowWebSearch ?? false;
    this.swarmDepth = options.swarmDepth;
    this.runtimeReadOnlyDirs = options.runtimeReadOnlyDirs;
    this.systemRules = options.systemRules ?? DEFAULT_SYSTEM_RULES;
    this.logger = options.logger;
  }

  killJob(jobId: string): boolean {
    const active = this.activeJobs.get(jobId);
    if (!active) {
      return false;
    }
    active.kill("cancelled");
    return true;
  }

  private sanitizeError(raw: string, proxyToken?: string): string {
    let cleaned = raw;
    if (this.apiKey && this.apiKey.length >= 4) {
      cleaned = cleaned.replaceAll(this.apiKey, "[REDACTED]");
    }
    if (proxyToken && proxyToken.length >= 4) {
      cleaned = cleaned.replaceAll(proxyToken, "[REDACTED]");
    }
    return redactSensitiveLeaks(cleaned, { stripModelNames: true }).slice(0, 240);
  }

  private retainVerifiedArtifacts(jobId: string, verifiedPaths: string[]): string[] {
    if (verifiedPaths.length === 0) {
      return [];
    }
    const safeJobId = sanitizeDirToken(jobId);
    const targetRoot = this.artifactRetainDir
      ? join(this.artifactRetainDir, safeJobId)
      : join(this.config.swarm.workDir, `retained-${safeJobId}-${randomBytes(3).toString("hex")}`);
    mkdirSync(targetRoot, { recursive: true, mode: 0o700 });

    const retained: string[] = [];
    for (const srcPath of verifiedPaths) {
      const destPath = join(targetRoot, basename(srcPath));
      copyFileSync(srcPath, destPath);
      retained.push(destPath);
    }
    return retained;
  }

  async runJob(
    job: SwarmJobRecord,
    options?: { signal?: AbortSignal | undefined; nowSec?: (() => number) | undefined }
  ): Promise<PiRunResult> {
    const nowSec = options?.nowSec ?? (() => Math.floor(Date.now() / 1000));
    const depth = this.swarmDepth ?? Number(process.env.SWARM_DEPTH || 0);
    if (!Number.isFinite(depth) || depth >= 1) {
      return {
        status: "failed",
        artifacts: [],
        error: "swarm_recursion_blocked",
        llmCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0
      };
    }

    if (options?.signal?.aborted) {
      return {
        status: "cancelled",
        artifacts: [],
        error: "cancelled_before_start",
        llmCalls: 0,
        inputTokens: 0,
        outputTokens: 0,
        costUsd: 0
      };
    }

    let lease: Awaited<ReturnType<HeavyTaskSlot["acquire"]>> | null = null;
    let leaseTimer: ReturnType<typeof setInterval> | null = null;
    let settled = false;
    let proxy: SwarmUdsProxy | null = null;
    let killFn: ((reason: KillReason) => void) | null = null;
    let jobRootCreated = false;

    const safeId = sanitizeDirToken(job.id);
    const jobRoot = join(
      this.config.swarm.workDir,
      `job-${safeId}-${randomBytes(4).toString("hex")}`
    );
    const jobWorkDir = join(jobRoot, "work");
    const artifactsDir = join(jobWorkDir, "artifacts");
    const tmpDir = join(jobWorkDir, "tmp");
    const agentDir = join(jobRoot, "agent");
    const runDir = join(jobRoot, "run");

    const stopLeaseTimer = (): void => {
      if (leaseTimer !== null) {
        clearInterval(leaseTimer);
        leaseTimer = null;
      }
    };

    try {
      // S6: start lease renewal before potentially waiting on HeavyTaskSlot.
      leaseTimer = setInterval(() => {
        if (settled) {
          return;
        }
        try {
          const ts = nowSec();
          this.jobsRepo.renewLease(job.id, ts + this.leaseDurationSec, ts);
        } catch (err) {
          this.logger?.warn?.("Failed to renew swarm job lease", job.shortId, err);
        }
        if (proxy?.budgetExceeded) {
          killFn?.("budget");
        }
      }, this.leaseRenewIntervalMs);
      if (typeof leaseTimer.unref === "function") {
        leaseTimer.unref();
      }

      try {
        lease = await this.heavySlot.acquire("pi", {
          label: `pi:${job.shortId}`,
          minAvailableMb: this.config.swarm.memAvailableMinMb
        });
      } catch (err) {
        const detail = err instanceof Error ? err.message : String(err);
        return {
          status: "failed",
          artifacts: [],
          error: this.sanitizeError(detail),
          llmCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0
        };
      }

      // S6: re-check job state after waiting for the heavy slot so cancelled/expired jobs never spawn.
      if (options?.signal?.aborted) {
        return {
          status: "cancelled",
          artifacts: [],
          error: "cancelled_while_waiting",
          llmCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0
        };
      }
      const latestJob = this.jobsRepo.getByIdOrShortId(job.id);
      if (latestJob === null || latestJob.status !== "running") {
        return {
          status: latestJob?.status === "cancelled" ? "cancelled" : "failed",
          artifacts: [],
          error:
            latestJob === null
              ? "job_not_found"
              : `job_no_longer_running:${latestJob.status}`,
          llmCalls: 0,
          inputTokens: 0,
          outputTokens: 0,
          costUsd: 0
        };
      }

      jobRootCreated = true;
      mkdirSync(artifactsDir, { recursive: true, mode: 0o700 });
      mkdirSync(tmpDir, { recursive: true, mode: 0o700 });
      mkdirSync(agentDir, { recursive: true, mode: 0o700 });
      mkdirSync(runDir, { recursive: true, mode: 0o700 });

      const socketOverride =
        process.platform === "win32" ? undefined : join(runDir, "proxy.sock");

      proxy = new SwarmUdsProxy({
        config: this.config,
        jobId: job.id,
        socketPath: socketOverride,
        apiKey: this.apiKey,
        quotaTracker: this.quotaTracker,
        usageSink: this.usageSink,
        fetchFn: this.fetchFn,
        allowWebSearch: this.allowWebSearch,
        shadow: this.shadow,
        groupId: job.groupId,
        onBudgetExceeded: () => {
          killFn?.("budget");
        }
      });
      await proxy.start();

      const advertisedSocket =
        process.platform !== "win32" && this.config.swarm.sandboxMode === "bwrap"
          ? "/run/proxy.sock"
          : proxy.socketPath;
      const proxyBaseUrl = `http+unix://${encodeURIComponent(advertisedSocket)}/v1`;
      writeIsolatedAgentConfig(agentDir, {
        model: this.config.llm.t3_model,
        proxyBaseUrl,
        jobToken: proxy.token,
        contextWindow: this.config.llm.context_window
      });

      const safeEnv = buildSafeChildEnv({
        agentDir,
        jobWorkDir,
        jobId: job.id,
        proxySocket: advertisedSocket,
        proxyToken: proxy.token
      });

      const piArgs = buildPiArgs({
        model: this.config.llm.t3_model,
        prompt: job.prompt,
        systemRules: this.systemRules
      });

      let command: string;
      let args: string[];
      if (process.platform === "win32") {
        command = this.piBin;
        args = piArgs;
      } else {
        const runtimeReadOnlyDirs =
          this.runtimeReadOnlyDirs ?? resolveRuntimeReadOnlyDirs(this.piBin, process.execPath);
        const spec = buildSandboxedCommand({
          mode: this.config.swarm.sandboxMode,
          piBin: this.piBin,
          piArgs,
          jobWorkDir,
          agentDir,
          proxySocket: proxy.socketPath,
          maxTimeoutSec: this.config.swarm.maxTimeoutSec,
          jobId: job.id,
          proxyToken: proxy.token,
          runtimeReadOnlyDirs,
          env: safeEnv
        });
        command = spec.command;
        args = spec.args;
      }

      const stdoutCollector = new BoundedBufferCollector(STDOUT_CAP_BYTES);
      const stderrCollector = new BoundedBufferCollector(STDERR_CAP_BYTES);

      let child: ChildProcess;
      try {
        child = this.spawnFn(command, args, {
          cwd: jobWorkDir,
          env: safeEnv,
          stdio: ["ignore", "pipe", "pipe"],
          detached: process.platform !== "win32",
          windowsHide: true
        });
      } catch (err) {
        const usage = proxy.getUsage();
        this.jobsRepo.recordUsage(job.id, usage, nowSec());
        return {
          status: "failed",
          artifacts: [],
          error: this.sanitizeError(err instanceof Error ? err.message : String(err), proxy.token),
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }

      if (child.pid !== undefined) {
        this.jobsRepo.setPid(job.id, child.pid, nowSec());
      }

      let killReason: KillReason | null = null;
      let graceTimer: ReturnType<typeof setTimeout> | null = null;
      let watchdogTimer: ReturnType<typeof setTimeout> | null = null;

      const clearTimers = (): void => {
        if (graceTimer !== null) {
          clearTimeout(graceTimer);
          graceTimer = null;
        }
        if (watchdogTimer !== null) {
          clearTimeout(watchdogTimer);
          watchdogTimer = null;
        }
        stopLeaseTimer();
      };

      const triggerKill = (reason: KillReason): void => {
        if (killReason === null) {
          killReason = reason;
        }
        if (settled) {
          return;
        }
        sendSignalToChild(child, "SIGTERM");
        if (graceTimer === null) {
          graceTimer = setTimeout(() => {
            if (!settled) {
              sendSignalToChild(child, "SIGKILL");
            }
          }, this.graceMs);
          if (typeof graceTimer.unref === "function") {
            graceTimer.unref();
          }
        }
      };
      killFn = triggerKill;
      this.activeJobs.set(job.id, { kill: triggerKill });

      const onAbort = (): void => {
        triggerKill("cancelled");
      };
      if (options?.signal) {
        if (options.signal.aborted) {
          triggerKill("cancelled");
        } else {
          options.signal.addEventListener("abort", onAbort, { once: true });
        }
      }

      watchdogTimer = setTimeout(() => {
        triggerKill("timeout");
      }, this.config.swarm.maxTimeoutSec * 1000);
      if (typeof watchdogTimer.unref === "function") {
        watchdogTimer.unref();
      }

      if (proxy.budgetExceeded) {
        triggerKill("budget");
      }

      child.stdout?.on("data", (chunk: Buffer | string) => stdoutCollector.push(chunk));
      child.stderr?.on("data", (chunk: Buffer | string) => stderrCollector.push(chunk));

      const exitOutcome = await new Promise<{
        code: number | null;
        signal: NodeJS.Signals | null;
        spawnError: Error | null;
      }>((resolve) => {
        let done = false;
        const finish = (outcome: {
          code: number | null;
          signal: NodeJS.Signals | null;
          spawnError: Error | null;
        }): void => {
          if (done) {
            return;
          }
          done = true;
          settled = true;
          clearTimers();
          resolve(outcome);
        };

        child.once("error", (err) => {
          finish({ code: null, signal: null, spawnError: err });
        });
        child.once("close", (code, signal) => {
          finish({ code, signal, spawnError: null });
        });
      });

      options?.signal?.removeEventListener("abort", onAbort);
      this.activeJobs.delete(job.id);
      this.jobsRepo.setPid(job.id, null, nowSec());

      const usage = proxy.getUsage();
      this.jobsRepo.recordUsage(job.id, usage, nowSec());

      if (killReason === "cancelled") {
        return {
          status: "cancelled",
          artifacts: [],
          error: "cancelled",
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }
      if (killReason === "timeout") {
        return {
          status: "failed_budget",
          artifacts: [],
          error: "timeout_exceeded",
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }
      if (killReason === "budget" || proxy.budgetExceeded) {
        return {
          status: "failed_budget",
          artifacts: [],
          error: proxy.budgetReason ?? "budget_exceeded",
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }
      if (exitOutcome.spawnError !== null) {
        return {
          status: "failed",
          artifacts: [],
          error: this.sanitizeError(exitOutcome.spawnError.message, proxy.token),
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }
      if (exitOutcome.code !== 0 || exitOutcome.signal !== null) {
        const stderrSnippet = stderrCollector.toString().trim();
        const rawErr = stderrSnippet
          ? `exit_${exitOutcome.code ?? exitOutcome.signal}: ${stderrSnippet}`
          : `exit_${exitOutcome.code ?? exitOutcome.signal}`;
        return {
          status: "failed",
          artifacts: [],
          error: this.sanitizeError(rawErr, proxy.token),
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }
      if (stdoutCollector.truncated) {
        return {
          status: "failed",
          artifacts: [],
          error: "stdout_truncated",
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }

      const parsed = parsePiJsonlOutput(stdoutCollector.toString());
      if (!parsed.ok) {
        return {
          status: "failed",
          artifacts: [],
          error: parsed.error ?? "invalid_jsonl_output",
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }

      const verified = verifySwarmOutput(parsed.text, {
        botName: this.config.bot.name,
        apiKey: this.apiKey,
        maxChars: DEFAULT_MAX_REPLY_CHARS,
        extraSecrets: [proxy.token]
      });
      if (!verified.ok) {
        return {
          status: "failed",
          artifacts: [],
          error: verified.reason ?? "verification_failed",
          llmCalls: usage.llmCalls,
          inputTokens: usage.inputTokens,
          outputTokens: usage.outputTokens,
          costUsd: usage.costUsd
        };
      }

      const verifiedArtifacts = collectVerifiedArtifacts(
        artifactsDir,
        DEFAULT_MAX_ARTIFACT_FILES,
        DEFAULT_MAX_ARTIFACT_BYTES
      );
      const finalArtifacts = this.retainVerifiedArtifacts(job.id, verifiedArtifacts);

      return {
        status: "verifying_passed",
        replyText: verified.text,
        artifacts: finalArtifacts,
        llmCalls: usage.llmCalls,
        inputTokens: usage.inputTokens,
        outputTokens: usage.outputTokens,
        costUsd: usage.costUsd
      };
    } finally {
      settled = true;
      stopLeaseTimer();
      this.activeJobs.delete(job.id);
      if (proxy !== null) {
        await proxy.close();
      }
      if (jobRootCreated) {
        try {
          rmSync(jobRoot, { recursive: true, force: true });
        } catch (err) {
          this.logger?.warn?.("Failed to remove swarm job directory", jobRoot, err);
        }
      }
      lease?.release();
    }
  }
}
