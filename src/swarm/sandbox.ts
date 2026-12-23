import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  readdirSync,
  realpathSync,
  rmSync,
  writeFileSync
} from "node:fs";
import { dirname, join, posix, resolve } from "node:path";

export const DEFAULT_SWARM_MAX_AGE_MS = 3_600_000;
const DEFAULT_POSIX_PATH = "/usr/local/bin:/usr/bin:/bin";
const DEFAULT_LANG = "C.UTF-8";
const DEFAULT_USER_NAME = "pi-worker";
const CPU_QUOTA_RE = /^\d+%$/;
const STANDARD_RO_BIND_ROOTS = ["/usr", "/bin", "/sbin", "/lib", "/lib64"] as const;
const FORBIDDEN_RUNTIME_SUBSTR_RE =
  /(?:^|\/)secrets(?:\/|$)|(?:^|\/)config\.yaml(?:\/|$)|(?:^|\/)driver\.sock(?:\/|$)|(?:^|\/)bot\.db(?:\/|$)/i;
const POSIX_USER_HOME_RE = /^\/(?:home|Users)\/[^/]+$/;

export interface SafeChildEnvOptions {
  agentDir: string;
  jobWorkDir: string;
  jobId: string;
  proxySocket: string;
  proxyToken: string;
  baseEnv?: NodeJS.ProcessEnv | undefined;
}

export interface PiArgsOptions {
  model: string;
  prompt: string;
  systemRules: string;
}

export interface SandboxedCommandOptions {
  mode: "bwrap" | "user";
  piBin: string;
  piArgs: readonly string[];
  jobWorkDir: string;
  agentDir: string;
  proxySocket: string;
  maxTimeoutSec: number;
  useSystemdScope?: boolean | undefined;
  memoryMaxMb?: number | undefined;
  memorySwapMaxMb?: number | undefined;
  tasksMax?: number | undefined;
  cpuQuota?: string | undefined;
  oomScoreAdjust?: number | undefined;
  userName?: string | undefined;
  jobId?: string | undefined;
  proxyToken?: string | undefined;
  runtimeReadOnlyDirs?: readonly string[] | undefined;
  env?: Readonly<Record<string, string | undefined>> | undefined;
}

export interface SandboxedCommandSpec {
  command: string;
  args: string[];
}

export interface IsolatedAgentConfigOptions {
  model: string;
  proxyBaseUrl: string;
  jobToken: string;
  contextWindow?: number | undefined;
}

function assertSafeArgValue(name: string, value: string): string {
  if (!value || value.includes("\0")) {
    throw new Error(`Invalid ${name}: must be non-empty without null bytes`);
  }
  return value;
}

function readCaseInsensitiveEnv(
  env: NodeJS.ProcessEnv,
  key: string
): string | undefined {
  const exact = env[key];
  if (typeof exact === "string") {
    return exact;
  }
  const target = key.toLowerCase();
  for (const [k, v] of Object.entries(env)) {
    if (k.toLowerCase() === target && typeof v === "string") {
      return v;
    }
  }
  return undefined;
}

/**
 * Build a strict allowlisted environment for isolated T3 `pi` child processes.
 * Strips all host secrets (`MAGPIE_API_KEY`, `ALERT_WEBHOOK_URL`, search keys, SSH vars, etc.)
 * and pins `HOME`, `TMPDIR`, `PI_CODING_AGENT_DIR`, and `SWARM_DEPTH="1"`.
 */
export function buildSafeChildEnv(options: SafeChildEnvOptions): Record<string, string> {
  const baseEnv = options.baseEnv ?? process.env;
  const pathVal =
    readCaseInsensitiveEnv(baseEnv, "PATH") ??
    (process.platform === "win32" ? "" : DEFAULT_POSIX_PATH);
  const langVal = readCaseInsensitiveEnv(baseEnv, "LANG") || DEFAULT_LANG;
  const lcAllVal = readCaseInsensitiveEnv(baseEnv, "LC_ALL") || langVal;
  const tmpDir = join(options.jobWorkDir, "tmp");

  return {
    PATH: pathVal,
    HOME: options.jobWorkDir,
    TMPDIR: tmpDir,
    LANG: langVal,
    LC_ALL: lcAllVal,
    PI_CODING_AGENT_DIR: options.agentDir,
    SWARM_DEPTH: "1",
    SWARM_JOB_ID: options.jobId,
    SWARM_PROXY_SOCKET: options.proxySocket,
    SWARM_PROXY_TOKEN: options.proxyToken
  };
}

/** Build the hardened headless `pi -p` CLI arguments for a T3 swarm worker. */
export function buildPiArgs(options: PiArgsOptions): string[] {
  const model = assertSafeArgValue("model", options.model.trim());
  if (options.prompt.includes("\0")) {
    throw new Error("Invalid prompt: must not contain null bytes");
  }
  if (options.systemRules.includes("\0")) {
    throw new Error("Invalid systemRules: must not contain null bytes");
  }

  return [
    "-p",
    "--mode",
    "json",
    "--no-session",
    "--no-extensions",
    "--no-mcp",
    "--no-skills",
    "--no-context-files",
    "--no-prompt-templates",
    "--no-themes",
    "--provider",
    "bot-proxy",
    "--model",
    model,
    "--tools",
    "read,write,edit,bash",
    "--append-system-prompt",
    options.systemRules,
    options.prompt
  ];
}

function buildSystemdScopeArgs(options: SandboxedCommandOptions): string[] {
  const memoryMaxMb = Math.max(64, Math.floor(options.memoryMaxMb ?? 512));
  const memorySwapMaxMb = Math.max(0, Math.floor(options.memorySwapMaxMb ?? 128));
  const tasksMax = Math.max(8, Math.floor(options.tasksMax ?? 64));
  const cpuQuota = options.cpuQuota ?? "150%";
  if (!CPU_QUOTA_RE.test(cpuQuota)) {
    throw new Error(`Invalid cpuQuota '${cpuQuota}': expected format like '150%'`);
  }
  const oomScoreAdjust = Math.trunc(options.oomScoreAdjust ?? 600);
  if (oomScoreAdjust < -1000 || oomScoreAdjust > 1000) {
    throw new Error(`Invalid oomScoreAdjust ${oomScoreAdjust}: expected -1000..1000`);
  }

  // Intentionally NEVER set RuntimeMaxSec=; timeout + parent watchdog own hard deadline.
  return [
    "systemd-run",
    "--user",
    "--scope",
    "--quiet",
    "-p",
    `MemoryMax=${memoryMaxMb}M`,
    "-p",
    `MemorySwapMax=${memorySwapMaxMb}M`,
    "-p",
    `TasksMax=${tasksMax}`,
    "-p",
    `CPUQuota=${cpuQuota}`,
    "-p",
    `OOMScoreAdjust=${oomScoreAdjust}`,
    "--"
  ];
}

function normalizePosixPath(raw: string): string {
  const replaced = raw.replace(/\\/g, "/");
  const normalized = posix.normalize(replaced);
  if (normalized.length > 1 && normalized.endsWith("/")) {
    return normalized.slice(0, -1);
  }
  return normalized;
}

function isUnderStandardRoRoot(normalizedDir: string): boolean {
  return STANDARD_RO_BIND_ROOTS.some(
    (root) => normalizedDir === root || normalizedDir.startsWith(`${root}/`)
  );
}

function isForbiddenRuntimeDir(rawDir: string, homeDir?: string): boolean {
  if (!rawDir || rawDir.includes("\0")) {
    return true;
  }
  const normalized = normalizePosixPath(rawDir);
  if (!normalized.startsWith("/")) {
    return true;
  }
  if (
    normalized === "/" ||
    normalized === "/home" ||
    normalized === "/root" ||
    normalized === "/Users" ||
    POSIX_USER_HOME_RE.test(normalized)
  ) {
    return true;
  }
  if (homeDir && homeDir.trim().length > 0) {
    const normHome = normalizePosixPath(homeDir.trim());
    if (normalized === normHome) {
      return true;
    }
  }
  return FORBIDDEN_RUNTIME_SUBSTR_RE.test(normalized);
}

/**
 * Discover read-only runtime directories required for user-installed `pi` / `node`
 * binaries (e.g. `~/.local/bin`, `~/.local/pi-cli`, `~/.local/node`) inside `bwrap`.
 * Strictly refuses `/`, `$HOME` itself, POSIX user home roots, and any path referencing
 * `secrets`, `config.yaml`, `driver.sock`, or `bot.db`.
 */
export function resolveRuntimeReadOnlyDirs(
  piBin: string,
  nodeExecPath: string = process.execPath,
  homeDir: string | undefined = process.env.HOME
): string[] {
  const candidates: string[] = [];
  const collectFromBinary = (binPath: string): void => {
    const trimmed = binPath.trim();
    if (!trimmed || trimmed.includes("\0")) {
      return;
    }
    const pushBinaryDirs = (p: string): void => {
      const normalized = normalizePosixPath(p);
      if (!normalized.startsWith("/")) {
        return;
      }
      const binDir = posix.dirname(normalized);
      candidates.push(binDir);
      if (posix.basename(binDir) === "bin") {
        candidates.push(posix.dirname(binDir));
      }
      const nmIdx = normalized.indexOf("/node_modules/");
      if (nmIdx > 0) {
        candidates.push(normalized.slice(0, nmIdx));
      }
    };

    pushBinaryDirs(trimmed);
    try {
      const real = realpathSync(trimmed);
      pushBinaryDirs(real);
    } catch {
      // Binary may not exist on the current host (e.g. cross-platform audit).
    }
  };

  collectFromBinary(piBin);
  collectFromBinary(nodeExecPath);

  const seen = new Set<string>();
  const result: string[] = [];
  for (const raw of candidates) {
    const normalized = normalizePosixPath(raw);
    if (
      !normalized.startsWith("/") ||
      seen.has(normalized) ||
      isUnderStandardRoRoot(normalized) ||
      isForbiddenRuntimeDir(normalized, homeDir)
    ) {
      continue;
    }
    seen.add(normalized);
    result.push(normalized);
  }
  return result;
}

function assertValidRuntimeReadOnlyDirs(
  dirs: readonly string[] | undefined,
  homeDir?: string
): string[] {
  if (!dirs || dirs.length === 0) {
    return [];
  }
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of dirs) {
    if (!raw || raw.includes("\0")) {
      throw new Error("Invalid runtimeReadOnlyDirs entry: empty or contains null byte");
    }
    const normalized = normalizePosixPath(raw);
    if (isForbiddenRuntimeDir(normalized, homeDir)) {
      throw new Error(`Forbidden runtimeReadOnlyDirs path: ${normalized}`);
    }
    if (isUnderStandardRoRoot(normalized) || seen.has(normalized)) {
      continue;
    }
    seen.add(normalized);
    out.push(normalized);
  }
  return out;
}

function buildBwrapPath(
  basePath: string,
  piBin: string,
  runtimeDirs: readonly string[],
  homeDir?: string
): string {
  const entries: string[] = [];
  const addEntry = (raw: string): void => {
    if (!raw || raw.includes("\0")) {
      return;
    }
    const normalized = normalizePosixPath(raw);
    if (!normalized.startsWith("/") || entries.includes(normalized)) {
      return;
    }
    entries.push(normalized);
  };

  const normPi = normalizePosixPath(piBin);
  if (normPi.startsWith("/")) {
    const piDir = posix.dirname(normPi);
    if (!isUnderStandardRoRoot(piDir) && !isForbiddenRuntimeDir(piDir, homeDir)) {
      addEntry(piDir);
    }
  }
  for (const dir of runtimeDirs) {
    if (posix.basename(dir) === "bin") {
      addEntry(dir);
    } else {
      addEntry(`${dir}/bin`);
    }
  }
  for (const part of basePath.split(":")) {
    if (part.trim().length > 0) {
      entries.push(part.trim());
    }
  }
  return entries.join(":");
}

const UNIX_USER_RE = /^[a-z_][a-z0-9_-]{0,31}$/;

/**
 * Build the POSIX sandboxed command spec for a T3 `pi` worker.
 * Always wraps with `timeout --kill-after=5 <maxTimeoutSec>` and never emits `RuntimeMaxSec=`.
 * Never binds `secrets/`, `config.yaml`, `driver.sock`, `bot.db`, or host `HOME`.
 */
export function buildSandboxedCommand(
  options: SandboxedCommandOptions
): SandboxedCommandSpec {
  const piBin = assertSafeArgValue("piBin", options.piBin);
  const jobWorkDir = assertSafeArgValue("jobWorkDir", options.jobWorkDir);
  const agentDir = assertSafeArgValue("agentDir", options.agentDir);
  const proxySocket = assertSafeArgValue("proxySocket", options.proxySocket);
  if (!Number.isFinite(options.maxTimeoutSec) || options.maxTimeoutSec <= 0) {
    throw new Error(`Invalid maxTimeoutSec: ${options.maxTimeoutSec}`);
  }
  const timeoutSec = Math.max(1, Math.floor(options.maxTimeoutSec));

  const envSrc = options.env ?? {};
  const safePath = envSrc.PATH && !envSrc.PATH.includes("\0") ? envSrc.PATH : DEFAULT_POSIX_PATH;
  const safeLang = envSrc.LANG && !envSrc.LANG.includes("\0") ? envSrc.LANG : DEFAULT_LANG;
  const safeLcAll = envSrc.LC_ALL && !envSrc.LC_ALL.includes("\0") ? envSrc.LC_ALL : safeLang;
  const jobId = options.jobId ?? envSrc.SWARM_JOB_ID;
  const proxyToken = options.proxyToken ?? envSrc.SWARM_PROXY_TOKEN;

  const args: string[] = ["--kill-after=5", String(timeoutSec)];
  const useSystemdScope =
    options.useSystemdScope ?? (options.mode === "bwrap");
  if (useSystemdScope) {
    args.push(...buildSystemdScopeArgs(options));
  }

  if (options.mode === "bwrap") {
    const runtimeDirs = assertValidRuntimeReadOnlyDirs(
      options.runtimeReadOnlyDirs,
      process.env.HOME
    );
    const bwrapPath = buildBwrapPath(safePath, piBin, runtimeDirs, process.env.HOME);
    args.push(
      "bwrap",
      "--unshare-net",
      "--unshare-pid",
      "--die-with-parent",
      "--new-session",
      "--clearenv",
      "--ro-bind",
      "/usr",
      "/usr",
      "--ro-bind",
      "/lib",
      "/lib",
      "--ro-bind-try",
      "/lib64",
      "/lib64",
      "--ro-bind",
      "/bin",
      "/bin",
      "--ro-bind",
      "/sbin",
      "/sbin",
      "--ro-bind-try",
      "/etc/alternatives",
      "/etc/alternatives"
    );
    for (const dir of runtimeDirs) {
      args.push("--ro-bind-try", dir, dir);
    }
    args.push(
      "--proc",
      "/proc",
      "--dev",
      "/dev",
      "--tmpfs",
      "/tmp",
      "--bind",
      jobWorkDir,
      "/work",
      "--chdir",
      "/work",
      "--bind",
      agentDir,
      "/agent",
      "--bind",
      proxySocket,
      "/run/proxy.sock",
      "--setenv",
      "HOME",
      "/work",
      "--setenv",
      "TMPDIR",
      "/tmp",
      "--setenv",
      "PATH",
      bwrapPath,
      "--setenv",
      "LANG",
      safeLang,
      "--setenv",
      "LC_ALL",
      safeLcAll,
      "--setenv",
      "PI_CODING_AGENT_DIR",
      "/agent",
      "--setenv",
      "SWARM_DEPTH",
      "1",
      "--setenv",
      "SWARM_PROXY_SOCKET",
      "/run/proxy.sock"
    );
    if (jobId && !jobId.includes("\0")) {
      args.push("--setenv", "SWARM_JOB_ID", jobId);
    }
    if (proxyToken && !proxyToken.includes("\0")) {
      args.push("--setenv", "SWARM_PROXY_TOKEN", proxyToken);
    }
    args.push("--", piBin, ...options.piArgs);
    return { command: "timeout", args };
  }

  const userName = options.userName ?? DEFAULT_USER_NAME;
  if (!UNIX_USER_RE.test(userName)) {
    throw new Error(`Invalid sandbox userName '${userName}'`);
  }
  args.push(
    "sudo",
    "-n",
    "-u",
    userName,
    "--",
    "env",
    "-i",
    `HOME=${jobWorkDir}`,
    `TMPDIR=${join(jobWorkDir, "tmp")}`,
    `PATH=${safePath}`,
    `LANG=${safeLang}`,
    `LC_ALL=${safeLcAll}`,
    `PI_CODING_AGENT_DIR=${agentDir}`,
    "SWARM_DEPTH=1",
    `SWARM_PROXY_SOCKET=${proxySocket}`
  );
  if (jobId && !jobId.includes("\0")) {
    args.push(`SWARM_JOB_ID=${jobId}`);
  }
  if (proxyToken && !proxyToken.includes("\0")) {
    args.push(`SWARM_PROXY_TOKEN=${proxyToken}`);
  }
  args.push(piBin, ...options.piArgs);
  return { command: "timeout", args };
}

/**
 * Write an isolated `models.json` pointing `bot-proxy` at the per-job proxy URL
 * using ONLY the ephemeral per-job token (never the host API key). Mode `0o600`.
 */
export function writeIsolatedAgentConfig(
  agentDir: string,
  options: IsolatedAgentConfigOptions
): string {
  const model = assertSafeArgValue("model", options.model.trim());
  const proxyBaseUrl = assertSafeArgValue("proxyBaseUrl", options.proxyBaseUrl.trim());
  const jobToken = assertSafeArgValue("jobToken", options.jobToken);
  new URL(proxyBaseUrl);

  mkdirSync(agentDir, { recursive: true, mode: 0o700 });
  const configPath = join(agentDir, "models.json");
  const payload = {
    providers: {
      "bot-proxy": {
        baseUrl: proxyBaseUrl,
        api: "openai-completions",
        apiKey: jobToken,
        models: [
          {
            id: model,
            name: `Bot Proxy (${model})`,
            reasoning: true,
            input: ["text"],
            contextWindow: options.contextWindow ?? 1_000_000,
            maxTokens: 8_192
          }
        ]
      }
    }
  };
  writeFileSync(configPath, `${JSON.stringify(payload, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600
  });
  try {
    chmodSync(configPath, 0o600);
  } catch {
    // Best-effort on filesystems without POSIX chmod semantics.
  }
  return configPath;
}

/**
 * Remove stale child directories inside `workDir` whose mtime is strictly older than `maxAgeMs`.
 * Never deletes `workDir` itself, non-directory files, or symlinks (nor follows symlinks).
 */
export function gcStaleSwarmDirs(
  workDir: string,
  nowMs: number,
  maxAgeMs = DEFAULT_SWARM_MAX_AGE_MS
): string[] {
  if (!workDir || !existsSync(workDir) || !Number.isFinite(nowMs) || !Number.isFinite(maxAgeMs)) {
    return [];
  }
  const absWorkDir = resolve(workDir);
  let rootStat;
  try {
    rootStat = lstatSync(absWorkDir);
  } catch {
    return [];
  }
  if (rootStat.isSymbolicLink() || !rootStat.isDirectory()) {
    return [];
  }

  let realWorkDir: string;
  try {
    realWorkDir = realpathSync(absWorkDir);
  } catch {
    return [];
  }

  let entries;
  try {
    entries = readdirSync(realWorkDir, { withFileTypes: true });
  } catch {
    return [];
  }

  const removed: string[] = [];
  for (const entry of entries) {
    if (entry.isSymbolicLink() || !entry.isDirectory()) {
      continue;
    }
    const candidatePath = join(realWorkDir, entry.name);
    try {
      const stat = lstatSync(candidatePath);
      if (stat.isSymbolicLink() || !stat.isDirectory()) {
        continue;
      }
      const realCandidate = realpathSync(candidatePath);
      if (realCandidate === realWorkDir || dirname(realCandidate) !== realWorkDir) {
        continue;
      }
      if (nowMs - stat.mtimeMs > maxAgeMs) {
        rmSync(candidatePath, { recursive: true, force: true });
        removed.push(candidatePath);
      }
    } catch {
      // Ignore concurrent removal or unreadable entries.
    }
  }
  return removed;
}
