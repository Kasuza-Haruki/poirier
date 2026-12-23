import { spawn } from "node:child_process";
import { createHash, randomBytes } from "node:crypto";
import {
  accessSync,
  closeSync,
  constants,
  existsSync,
  mkdtempSync,
  mkdirSync,
  openSync,
  readFileSync,
  readdirSync,
  renameSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import sharp from "sharp";
import type { BotConfig } from "../config.js";
import { HeavySlotInsufficientMemoryError, type HeavyTaskSlot } from "../gateway/heavy-slot.js";
import type { CardRendererPort } from "../plugins/types.js";
import type { SqliteDatabase } from "../store/db.js";
import { renderFallbackCard } from "./fallback-canvas.js";
import { TEMPLATE_DIGEST, normalizeCardPayload, renderCardHtml } from "./templates.js";

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_PNG_BYTES = 2 * 1024 * 1024;
const BG_FALLBACK = { r: 248, g: 249, b: 250 } as const; // #F8F9FA Google Light Surface

const WINDOWS_BROWSER_PATHS = [
  "C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe",
  "C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe",
  "C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe"
] as const;

const POSIX_BROWSER_CANDIDATES = [
  "google-chrome",
  "google-chrome-stable",
  "chromium",
  "chromium-browser",
  "msedge"
] as const;

const CHROMIUM_REVISION_RE = /^chromium-(\d+)$/;
const HEADLESS_SHELL_REVISION_RE = /^chromium_headless_shell-(\d+)$/;

let warnedNoSystemdRun = false;

export class RenderError extends Error {
  override readonly cause?: unknown;

  constructor(message: string, options?: { cause?: unknown }) {
    super(message);
    this.name = "RenderError";
    if (options && "cause" in options) {
      this.cause = options.cause;
    }
  }
}

export interface BrowserInfo {
  readonly binary: string;
  readonly name: string;
}

export interface FindChromiumOptions {
  browserBin?: string | null | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  homeDir?: string | undefined;
  platform?: NodeJS.Platform | undefined;
  whichFn?: ((cmd: string) => string | null) | undefined;
}

export interface BuildChromiumCommandOptions {
  platform?: NodeJS.Platform | undefined;
  whichFn?: ((cmd: string) => string | null) | undefined;
  onWarn?: ((message: string) => void) | undefined;
}

export interface CardRendererLogger {
  info?(message: string): void;
  warn(message: string): void;
  error?(message: string): void;
}

export interface CardRendererOptions {
  config: BotConfig;
  heavySlot?: HeavyTaskSlot | undefined;
  db?: SqliteDatabase | undefined;
  browserBin?: string | null | undefined;
  findBrowserFn?: (() => BrowserInfo | null) | undefined;
  execBrowserFn?:
    | ((cmd: string, args: string[], outPng: string, timeoutMs: number) => Promise<void>)
    | undefined;
  platform?: NodeJS.Platform | undefined;
  homeDir?: string | undefined;
  whichFn?: ((cmd: string) => string | null) | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  logger?: CardRendererLogger | undefined;
}

function isExistingFile(filePath: string): boolean {
  try {
    return statSync(filePath).isFile();
  } catch {
    return false;
  }
}

function isExecutableFile(filePath: string, platform: NodeJS.Platform): boolean {
  if (!isExistingFile(filePath)) {
    return false;
  }
  if (platform === "win32") {
    return true;
  }
  try {
    accessSync(filePath, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

function defaultWhich(
  cmd: string,
  platform: NodeJS.Platform = process.platform,
  env: NodeJS.ProcessEnv = process.env
): string | null {
  const pathEnv = env["PATH"] ?? env["Path"] ?? "";
  if (!pathEnv) {
    return null;
  }
  const sep = platform === "win32" ? ";" : ":";
  const dirs = pathEnv.split(sep).filter((d) => d.length > 0);
  const exts =
    platform === "win32"
      ? (env["PATHEXT"] ?? ".EXE;.CMD;.BAT;.COM")
          .split(";")
          .filter((ext) => ext.length > 0)
      : [""];

  for (const dir of dirs) {
    for (const ext of exts) {
      const candidate = join(dir, platform === "win32" && !cmd.includes(".") ? `${cmd}${ext}` : cmd);
      if (isExecutableFile(candidate, platform)) {
        return candidate;
      }
    }
  }
  return null;
}

function classifyBrowserName(binPath: string): string {
  const low = binPath.toLowerCase();
  if (low.includes("headless_shell")) {
    return "headless_shell";
  }
  if (low.includes("chrome")) {
    return "chrome";
  }
  if (low.includes("edge") || low.includes("msedge")) {
    return "msedge";
  }
  return "chromium";
}

function findPlaywrightCachedBinary(
  cacheRoot: string,
  dirPattern: RegExp,
  relativeBinarySegments: readonly string[],
  platform: NodeJS.Platform
): BrowserInfo | null {
  let entries: string[];
  try {
    entries = readdirSync(cacheRoot);
  } catch {
    return null;
  }
  const matches: Array<{ revision: number; dirName: string }> = [];
  for (const dirName of entries) {
    const m = dirPattern.exec(dirName);
    if (!m?.[1]) {
      continue;
    }
    const revision = Number(m[1]);
    if (Number.isFinite(revision)) {
      matches.push({ revision, dirName });
    }
  }
  matches.sort((a, b) => b.revision - a.revision);
  for (const item of matches) {
    const candidate = join(cacheRoot, item.dirName, ...relativeBinarySegments);
    if (isExecutableFile(candidate, platform)) {
      return { binary: candidate, name: classifyBrowserName(candidate) };
    }
  }
  return null;
}

/**
 * Locate Chromium binary in deterministic priority order:
 * 1. explicit `browserBin`
 * 2. `env.BOT_BROWSER_BIN`
 * 3. `<homeDir>/.cache/ms-playwright/chromium-*\/chrome-linux64/chrome` (POSIX only, highest revision)
 * 4. `<homeDir>/.cache/ms-playwright/chromium_headless_shell-*\/chrome-linux/headless_shell` (POSIX only, highest revision)
 * 5. Windows Chrome/Edge standard paths (on win32)
 * 6. POSIX PATH binaries
 */
export function findChromiumBinary(options: FindChromiumOptions = {}): BrowserInfo | null {
  const env = options.env ?? process.env;
  const platform = options.platform ?? process.platform;
  const home = options.homeDir ?? env["HOME"] ?? env["USERPROFILE"] ?? homedir();
  const which = options.whichFn ?? ((cmd: string) => defaultWhich(cmd, platform, env));

  const explicit = options.browserBin?.trim();
  if (explicit && isExecutableFile(explicit, platform)) {
    return { binary: explicit, name: classifyBrowserName(explicit) };
  }

  const envBin = env["BOT_BROWSER_BIN"]?.trim();
  if (envBin && isExecutableFile(envBin, platform)) {
    return { binary: envBin, name: classifyBrowserName(envBin) };
  }

  if (platform !== "win32") {
    const playwrightCache = join(home, ".cache", "ms-playwright");
    const cachedChromium = findPlaywrightCachedBinary(
      playwrightCache,
      CHROMIUM_REVISION_RE,
      ["chrome-linux64", "chrome"],
      platform
    );
    if (cachedChromium !== null) {
      return cachedChromium;
    }

    const cachedShell = findPlaywrightCachedBinary(
      playwrightCache,
      HEADLESS_SHELL_REVISION_RE,
      ["chrome-linux", "headless_shell"],
      platform
    );
    if (cachedShell !== null) {
      return cachedShell;
    }
  }

  if (platform === "win32") {
    for (const candidate of WINDOWS_BROWSER_PATHS) {
      if (isExistingFile(candidate)) {
        return { binary: candidate, name: classifyBrowserName(candidate) };
      }
    }
  }

  if (platform !== "win32" || options.whichFn !== undefined) {
    for (const name of POSIX_BROWSER_CANDIDATES) {
      const found = which(name);
      if (found) {
        return { binary: found, name };
      }
    }
  }

  return null;
}

/**
 * Build command prefix for Chromium, wrapping in a systemd user scope with
 * `MemoryMax=650M` (and optional `--slice=...`, never `RuntimeMaxSec=`) on POSIX
 * when `config.render.isolate_cgroup` is true and `systemd-run` is available.
 */
export function buildChromiumCommand(
  config: BotConfig,
  browserBin: string,
  options: BuildChromiumCommandOptions = {}
): string[] {
  const platform = options.platform ?? process.platform;
  const isPosix = platform !== "win32";
  const which = options.whichFn ?? ((cmd: string) => defaultWhich(cmd, platform, process.env));

  if (config.render.isolate_cgroup && isPosix) {
    if (which("systemd-run") !== null) {
      const cmd = ["systemd-run", "--user", "--scope", "-p", "MemoryMax=650M"];
      const slice = config.render.systemd_slice.trim();
      if (slice.length > 0) {
        cmd.push(`--slice=${slice}`);
      }
      cmd.push("--", browserBin);
      return cmd;
    }
    const msg =
      "isolate_cgroup=true but systemd-run not found; running Chromium without cgroup isolation";
    if (options.onWarn) {
      options.onWarn(msg);
    } else if (!warnedNoSystemdRun) {
      warnedNoSystemdRun = true;
      console.warn(msg);
    }
  }

  return [browserBin];
}

function stableJsonValue(value: unknown, seen = new WeakSet<object>()): unknown {
  if (value === null || value === undefined) {
    return value === undefined ? null : value;
  }
  if (typeof value === "number" || typeof value === "boolean" || typeof value === "string") {
    return value;
  }
  if (typeof value === "bigint") {
    return value.toString();
  }
  if (typeof value !== "object") {
    return String(value);
  }
  if (value instanceof Date) {
    return {
      __type: "Date",
      value: Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString()
    };
  }
  if (value instanceof RegExp) {
    return { __type: "RegExp", source: value.source, flags: value.flags };
  }
  if (Buffer.isBuffer(value) || value instanceof Uint8Array) {
    return {
      __type: "Bytes",
      sha256: createHash("sha256").update(value).digest("hex")
    };
  }
  if (seen.has(value)) {
    return "[Circular]";
  }
  seen.add(value);
  try {
    if (Array.isArray(value)) {
      return value.map((item) => stableJsonValue(item, seen));
    }
    if (value instanceof Map) {
      const entries = [...value.entries()]
        .map(([k, v]) => [stableJsonValue(k, seen), stableJsonValue(v, seen)] as const)
        .sort((a, b) => {
          const sa = JSON.stringify(a);
          const sb = JSON.stringify(b);
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
      return { __type: "Map", entries };
    }
    if (value instanceof Set) {
      const values = [...value.values()]
        .map((item) => stableJsonValue(item, seen))
        .sort((a, b) => {
          const sa = JSON.stringify(a);
          const sb = JSON.stringify(b);
          return sa < sb ? -1 : sa > sb ? 1 : 0;
        });
      return { __type: "Set", values };
    }
    const out = Object.create(null) as Record<string, unknown>;
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort();
    for (const key of keys) {
      const val = record[key];
      if (val !== undefined) {
        Object.defineProperty(out, key, {
          value: stableJsonValue(val, seen),
          enumerable: true,
          configurable: true,
          writable: true
        });
      }
    }
    return out;
  } finally {
    seen.delete(value);
  }
}

/** Deterministic sha256 digest of `(template, normalizedPayload)`. */
export function payloadHash(template: string, payload: Record<string, unknown>): string {
  const normalized = normalizeCardPayload(payload);
  const blob = `${template}|${JSON.stringify(stableJsonValue(normalized))}`;
  return createHash("sha256").update(blob, "utf8").digest("hex");
}

function isValidPng(data: Buffer): boolean {
  return data.byteLength >= PNG_MAGIC.byteLength && data.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC);
}

function buildHeadlessArgs(
  profileDir: string,
  outPng: string,
  fileUrl: string
): string[] {
  return [
    "--headless=new",
    "--disable-gpu",
    "--no-sandbox",
    "--disable-dev-shm-usage",
    "--hide-scrollbars",
    "--no-first-run",
    "--disable-extensions",
    "--disable-sync",
    "--disable-background-networking",
    "--disable-default-apps",
    "--disable-crash-reporter",
    "--default-background-color=00000000",
    "--force-device-scale-factor=2",
    "--window-size=540,3800",
    `--user-data-dir=${profileDir}`,
    `--screenshot=${outPng}`,
    fileUrl
  ];
}

function killProcessTree(pid: number | undefined, childKill: () => boolean, isPosix: boolean): void {
  if (isPosix && pid !== undefined && pid > 0) {
    try {
      process.kill(-pid, "SIGKILL");
      return;
    } catch {
      // Fall through to direct child kill if process group already exited.
    }
  }
  try {
    childKill();
  } catch {
    // Ignore already-exited process errors.
  }
}

export async function execChromiumSubprocess(
  cmd: string,
  args: string[],
  outPng: string,
  errPath: string,
  timeoutMs: number,
  isPosix: boolean
): Promise<void> {
  const errFd = openSync(errPath, "w");
  let errFdClosed = false;
  const closeErrFd = (): void => {
    if (!errFdClosed) {
      errFdClosed = true;
      try {
        closeSync(errFd);
      } catch {
        // Ignore close errors.
      }
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      let settled = false;
      let timedOut = false;

      const child = spawn(cmd, args, {
        stdio: ["ignore", "ignore", errFd],
        detached: isPosix
      });
      closeErrFd();

      const timer = setTimeout(() => {
        if (settled) {
          return;
        }
        timedOut = true;
        killProcessTree(child.pid, () => child.kill("SIGKILL"), isPosix);
      }, timeoutMs);
      if (typeof timer.unref === "function") {
        timer.unref();
      }

      const finish = (err?: RenderError): void => {
        if (settled) {
          return;
        }
        settled = true;
        clearTimeout(timer);
        if (err) {
          reject(err);
        } else {
          resolve();
        }
      };

      child.once("error", (err) => {
        finish(new RenderError(`chromium_spawn_failed: ${err.message}`, { cause: err }));
      });

      child.once("close", (code, signal) => {
        if (timedOut) {
          finish(new RenderError(`chromium_timeout after ${timeoutMs}ms`));
          return;
        }
        const hasOutput = existsSync(outPng) && statSync(outPng).size > 0;
        if (code !== 0 || !hasOutput) {
          let stderrTail = "";
          try {
            stderrTail = readFileSync(errPath, "utf8").slice(0, 300).trim();
          } catch {
            stderrTail = "";
          }
          finish(
            new RenderError(
              `chromium_failed (code=${String(code)}, signal=${String(signal)}): ${stderrTail}`
            )
          );
          return;
        }
        finish();
      });
    });
  } finally {
    closeErrFd();
  }
}

export async function postProcessScreenshot(rawPng: Buffer): Promise<Buffer> {
  const { data, info } = await sharp(rawPng)
    .ensureAlpha()
    .raw()
    .toBuffer({ resolveWithObject: true });

  const width = info.width;
  const height = info.height;
  const rowStride = width * 4;

  let lastOpaqueRow = -1;
  for (let y = height - 1; y >= 0; y -= 1) {
    const rowStart = y * rowStride;
    for (let x = 0; x < width; x += 1) {
      if ((data[rowStart + x * 4 + 3] ?? 0) > 0) {
        lastOpaqueRow = y;
        break;
      }
    }
    if (lastOpaqueRow !== -1) {
      break;
    }
  }

  const trimHeight = lastOpaqueRow >= 0 ? Math.min(height, lastOpaqueRow + 1) : height;
  const baseFlattened = await sharp(data, { raw: { width, height, channels: 4 } })
    .extract({ left: 0, top: 0, width, height: trimHeight })
    .flatten({ background: BG_FALLBACK })
    .png({ compressionLevel: 9 })
    .toBuffer();

  if (baseFlattened.byteLength <= MAX_PNG_BYTES) {
    return baseFlattened;
  }

  let output = baseFlattened;
  let scale = 0.9;
  while (output.byteLength > MAX_PNG_BYTES && scale > 0.2) {
    output = await sharp(baseFlattened)
      .resize(Math.max(1, Math.round(width * scale)), Math.max(1, Math.round(trimHeight * scale)))
      .png({ compressionLevel: 9 })
      .toBuffer();
    scale *= 0.9;
  }
  return output;
}

/**
 * Two-tier card renderer with atomic disk caching, SQLite `card_cache` index,
 * `HeavyTaskSlot` memory admission for Chromium, and `@resvg/resvg-js` fallback.
 */
export class CardRenderer implements CardRendererPort {
  private readonly config: BotConfig;
  private readonly cacheDir: string;
  private readonly heavySlot: HeavyTaskSlot | undefined;
  private readonly db: SqliteDatabase | undefined;
  private readonly browserBin: string | null | undefined;
  private readonly findBrowserFn: (() => BrowserInfo | null) | undefined;
  private readonly execBrowserFn:
    | ((cmd: string, args: string[], outPng: string, timeoutMs: number) => Promise<void>)
    | undefined;
  private readonly platform: NodeJS.Platform;
  private readonly homeDir: string | undefined;
  private readonly whichFn: ((cmd: string) => string | null) | undefined;
  private readonly env: NodeJS.ProcessEnv | undefined;
  private readonly logger: CardRendererLogger;
  private warnedNoSystemd = false;

  constructor(options: CardRendererOptions) {
    this.config = options.config;
    this.cacheDir = options.config.render.cache_dir;
    this.heavySlot = options.heavySlot;
    this.db = options.db;
    this.browserBin = options.browserBin;
    this.findBrowserFn = options.findBrowserFn;
    this.execBrowserFn = options.execBrowserFn;
    this.platform = options.platform ?? process.platform;
    this.homeDir = options.homeDir;
    this.whichFn = options.whichFn;
    this.env = options.env;
    this.logger = options.logger ?? {
      warn(message: string): void {
        console.warn(message);
      }
    };
  }

  private computeCacheKey(template: string, normalizedPayload: Record<string, unknown>): string {
    const mode = this.config.render.mode.toLowerCase();
    const pHash = payloadHash(template, normalizedPayload);
    return createHash("sha256")
      .update(`${pHash}|${mode}|${TEMPLATE_DIGEST}`, "utf8")
      .digest("hex");
  }

  private readCacheHit(cachePath: string): Buffer | null {
    if (!existsSync(cachePath)) {
      return null;
    }
    try {
      const data = readFileSync(cachePath);
      return isValidPng(data) ? data : null;
    } catch {
      return null;
    }
  }

  private writeCacheAtomic(cachePath: string, png: Buffer): void {
    mkdirSync(this.cacheDir, { recursive: true });
    const tmpPath = `${cachePath}.${process.pid}.${randomBytes(4).toString("hex")}.tmp`;
    try {
      writeFileSync(tmpPath, png);
      renameSync(tmpPath, cachePath);
    } catch (err) {
      try {
        if (existsSync(tmpPath)) {
          unlinkSync(tmpPath);
        }
      } catch {
        // Ignore cleanup failure.
      }
      throw err;
    }
  }

  private upsertCardCacheRow(
    hash: string,
    cachePath: string,
    template: string,
    meta: { groupId: string; userKey: string }
  ): void {
    if (!this.db) {
      return;
    }
    try {
      this.db
        .prepare(
          `INSERT INTO card_cache (hash, path, template, group_id, user_key, created_at)
           VALUES (?, ?, ?, ?, ?, ?)
           ON CONFLICT(hash) DO UPDATE SET
             path = excluded.path,
             template = excluded.template,
             group_id = excluded.group_id,
             user_key = excluded.user_key,
             created_at = excluded.created_at`
        )
        .run(hash, cachePath, template, meta.groupId, meta.userKey, Math.floor(Date.now() / 1000));
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn(`card_cache upsert failed for ${template}: ${detail}`);
    }
  }

  private resolveBrowser(): BrowserInfo | null {
    if (this.findBrowserFn) {
      return this.findBrowserFn();
    }
    return findChromiumBinary({
      browserBin: this.browserBin,
      env: this.env,
      homeDir: this.homeDir,
      platform: this.platform,
      whichFn: this.whichFn
    });
  }

  private async renderWithChromium(
    template: string,
    normalizedPayload: Record<string, unknown>
  ): Promise<Buffer> {
    const browser = this.resolveBrowser();
    if (browser === null) {
      throw new RenderError("no_chromium_binary");
    }

    const lease = this.heavySlot
      ? await this.heavySlot.acquire("playwright", {
          label: `render:${template}`,
          minAvailableMb: this.config.swarm.playwrightMemAvailableMinMb
        })
      : undefined;

    let tmpDir: string | null = null;
    try {
      tmpDir = mkdtempSync(join(tmpdir(), "bot-card-"));
      const htmlPath = join(tmpDir, "card.html");
      const profileDir = join(tmpDir, "profile");
      const outPng = join(tmpDir, "out.png");
      const errPath = join(tmpDir, "browser.err");
      mkdirSync(profileDir, { recursive: true });
      writeFileSync(htmlPath, renderCardHtml(template, normalizedPayload), "utf8");

      const prefix = buildChromiumCommand(this.config, browser.binary, {
        platform: this.platform,
        whichFn: this.whichFn,
        onWarn: (msg) => {
          if (!this.warnedNoSystemd) {
            this.warnedNoSystemd = true;
            this.logger.warn(msg);
          }
        }
      });
      const cmd = prefix[0] ?? browser.binary;
      const args = [
        ...prefix.slice(1),
        ...buildHeadlessArgs(profileDir, outPng, pathToFileURL(htmlPath).href)
      ];
      const timeoutMs = Math.max(1000, Math.round(this.config.render.playwright_timeout_sec * 1000));

      if (this.execBrowserFn) {
        await this.execBrowserFn(cmd, args, outPng, timeoutMs);
      } else {
        await execChromiumSubprocess(
          cmd,
          args,
          outPng,
          errPath,
          timeoutMs,
          this.platform !== "win32"
        );
      }

      if (!existsSync(outPng) || statSync(outPng).size === 0) {
        throw new RenderError("chromium_missing_output_png");
      }
      const rawPng = readFileSync(outPng);
      if (!isValidPng(rawPng)) {
        throw new RenderError("chromium_invalid_png");
      }
      const processed = await postProcessScreenshot(rawPng);
      this.logger.info?.(`card render template=${template} backend=chromium:${browser.name}`);
      return processed;
    } finally {
      if (tmpDir !== null) {
        try {
          rmSync(tmpDir, { recursive: true, force: true });
        } catch {
          // Ignore temp cleanup errors.
        }
      }
      lease?.release();
    }
  }

  async render(
    template: string,
    payload: Record<string, unknown>,
    meta: { groupId: string; userKey: string }
  ): Promise<Buffer> {
    const normalized = normalizeCardPayload(payload);
    const cacheKey = this.computeCacheKey(template, normalized);
    const cachePath = join(this.cacheDir, `${cacheKey}.png`);

    const cached = this.readCacheHit(cachePath);
    if (cached !== null) {
      return cached;
    }

    const mode = this.config.render.mode.toLowerCase();
    let png: Buffer | null = null;

    if (mode !== "satori") {
      try {
        png = await this.renderWithChromium(template, normalized);
      } catch (err) {
        if (mode === "playwright") {
          if (err instanceof RenderError) {
            throw err;
          }
          const detail = err instanceof Error ? err.message : String(err);
          throw new RenderError(`playwright_render_failed (${template}): ${detail}`, {
            cause: err
          });
        }
        const reason =
          err instanceof HeavySlotInsufficientMemoryError
            ? `insufficient_memory (${err.message})`
            : err instanceof Error
              ? err.message
              : String(err);
        this.logger.warn(
          `chromium render failed for ${template}, falling back to resvg: ${reason}`
        );
        png = null;
      }
    }

    if (png === null) {
      png = await renderFallbackCard(template, normalized, {
        fontPaths: this.config.render.font_paths
      });
    }

    if (!isValidPng(png)) {
      throw new RenderError("renderer produced invalid PNG");
    }

    try {
      this.writeCacheAtomic(cachePath, png);
    } catch (err) {
      const detail = err instanceof Error ? err.message : String(err);
      this.logger.warn(`card cache write failed for ${template}: ${detail}`);
    }

    this.upsertCardCacheRow(cacheKey, cachePath, template, meta);
    return png;
  }
}
