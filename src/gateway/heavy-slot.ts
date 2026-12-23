import { readFileSync } from "node:fs";
import { performance } from "node:perf_hooks";

export const DEFAULT_PI_MEM_AVAILABLE_MIN_MB = 900;
export const DEFAULT_PLAYWRIGHT_MEM_AVAILABLE_MIN_MB = 1100;
const MEM_AVAILABLE_RE = /^MemAvailable:\s+(\d+)\s+kB\s*$/m;

export type HeavyTaskKind = "pi" | "playwright";

export type MemAvailableReader = () => number | null | Promise<number | null>;

export class HeavySlotInsufficientMemoryError extends Error {
  readonly kind: HeavyTaskKind;
  readonly availableMb: number | null;
  readonly requiredMb: number;

  constructor(kind: HeavyTaskKind, availableMb: number | null, requiredMb: number) {
    const detail =
      availableMb === null
        ? `unable to read MemAvailable (required >= ${requiredMb} MiB)`
        : `available=${availableMb} MiB, required >= ${requiredMb} MiB`;
    super(`Insufficient memory for heavy task '${kind}': ${detail}`);
    this.name = "HeavySlotInsufficientMemoryError";
    this.kind = kind;
    this.availableMb = availableMb;
    this.requiredMb = requiredMb;
  }
}

export class HeavySlotTimeoutError extends Error {
  readonly kind: HeavyTaskKind;
  readonly waitTimeoutMs: number;

  constructor(kind: HeavyTaskKind, waitTimeoutMs: number) {
    super(`Timed out after ${waitTimeoutMs}ms waiting for heavy task slot (${kind})`);
    this.name = "HeavySlotTimeoutError";
    this.kind = kind;
    this.waitTimeoutMs = waitTimeoutMs;
  }
}

export interface HeavySlotLease {
  readonly kind: HeavyTaskKind;
  readonly label: string | null;
  readonly availableMb: number;
  readonly requiredMb: number;
  readonly acquiredAt: number;
  release(): void;
}

export interface HeavySlotStatus {
  readonly busy: boolean;
  readonly holderKind: HeavyTaskKind | null;
  readonly holderLabel: string | null;
  readonly queued: number;
  readonly acquiredAt: number | null;
}

export interface HeavyTaskSlotOptions {
  readonly piMemAvailableMinMb?: number | undefined;
  readonly playwrightMemAvailableMinMb?: number | undefined;
  readonly readMemAvailableMb?: MemAvailableReader | undefined;
  /** Monotonic clock returning seconds. Defaults to performance.now() / 1000. */
  readonly clock?: (() => number) | undefined;
}

export interface AcquireHeavySlotOptions {
  readonly label?: string | undefined;
  readonly minAvailableMb?: number | undefined;
  readonly waitTimeoutMs?: number | undefined;
}

interface SlotWaiter {
  readonly kind: HeavyTaskKind;
  readonly grant: () => void;
  settled: boolean;
  timer: ReturnType<typeof setTimeout> | null;
}

/**
 * Reads `MemAvailable` from Linux `/proc/meminfo` and returns whole MiB (floored).
 * Returns `null` when the file is unavailable or does not contain `MemAvailable`.
 */
export function readLinuxMemAvailableMb(meminfoPath = "/proc/meminfo"): number | null {
  let content: string;
  try {
    content = readFileSync(meminfoPath, "utf8");
  } catch {
    return null;
  }
  const match = MEM_AVAILABLE_RE.exec(content);
  if (match === null) {
    return null;
  }
  const kbRaw = match[1];
  if (kbRaw === undefined) {
    return null;
  }
  const kb = Number(kbRaw);
  if (!Number.isFinite(kb) || kb < 0) {
    return null;
  }
  return Math.floor(kb / 1024);
}

/**
 * Process-wide mutual-exclusion slot shared by Playwright (650M) and T3 `pi` (512M).
 *
 * Guarantees:
 * - At most 1 heavy task holds the slot at any time.
 * - The lock is acquired strictly BEFORE the `MemAvailable` pre-flight check.
 * - On insufficient or unreadable memory, the lock is released immediately before
 *   throwing `HeavySlotInsufficientMemoryError`.
 * - Leases release idempotently so double-release never corrupts the queue.
 */
export class HeavyTaskSlot {
  readonly piMemAvailableMinMb: number;
  readonly playwrightMemAvailableMinMb: number;

  private readonly readMemAvailableMb: MemAvailableReader;
  private readonly clock: () => number;
  private held = false;
  private holderKind: HeavyTaskKind | null = null;
  private holderLabel: string | null = null;
  private acquiredAt: number | null = null;
  private readonly waiters: SlotWaiter[] = [];

  constructor(options: HeavyTaskSlotOptions = {}) {
    this.piMemAvailableMinMb = options.piMemAvailableMinMb ?? DEFAULT_PI_MEM_AVAILABLE_MIN_MB;
    this.playwrightMemAvailableMinMb =
      options.playwrightMemAvailableMinMb ?? DEFAULT_PLAYWRIGHT_MEM_AVAILABLE_MIN_MB;
    this.readMemAvailableMb = options.readMemAvailableMb ?? (() => readLinuxMemAvailableMb());
    this.clock = options.clock ?? (() => performance.now() / 1000);
  }

  private requiredMbFor(kind: HeavyTaskKind, override?: number): number {
    const value =
      override ?? (kind === "pi" ? this.piMemAvailableMinMb : this.playwrightMemAvailableMinMb);
    if (!Number.isFinite(value) || value < 0) {
      throw new RangeError(`minAvailableMb must be a non-negative finite number, got ${value}`);
    }
    return value;
  }

  private acquireLock(kind: HeavyTaskKind, waitTimeoutMs?: number): Promise<void> {
    if (!this.held) {
      this.held = true;
      this.holderKind = kind;
      return Promise.resolve();
    }
    return new Promise<void>((resolve, reject) => {
      const waiter: SlotWaiter = {
        kind,
        settled: false,
        timer: null,
        grant: () => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          if (waiter.timer !== null) {
            clearTimeout(waiter.timer);
            waiter.timer = null;
          }
          this.holderKind = kind;
          resolve();
        }
      };
      if (waitTimeoutMs !== undefined) {
        if (!Number.isFinite(waitTimeoutMs) || waitTimeoutMs < 0) {
          reject(new RangeError(`waitTimeoutMs must be a non-negative finite number`));
          return;
        }
        waiter.timer = setTimeout(() => {
          if (waiter.settled) {
            return;
          }
          waiter.settled = true;
          const idx = this.waiters.indexOf(waiter);
          if (idx >= 0) {
            this.waiters.splice(idx, 1);
          }
          reject(new HeavySlotTimeoutError(kind, waitTimeoutMs));
        }, waitTimeoutMs);
        if (typeof waiter.timer.unref === "function") {
          waiter.timer.unref();
        }
      }
      this.waiters.push(waiter);
    });
  }

  private releaseLock(): void {
    this.holderKind = null;
    this.holderLabel = null;
    this.acquiredAt = null;
    while (this.waiters.length > 0) {
      const next = this.waiters.shift();
      if (next !== undefined && !next.settled) {
        next.grant();
        return;
      }
    }
    this.held = false;
  }

  async acquire(
    kind: HeavyTaskKind,
    options: AcquireHeavySlotOptions = {}
  ): Promise<HeavySlotLease> {
    const requiredMb = this.requiredMbFor(kind, options.minAvailableMb);
    const label = options.label ?? null;

    await this.acquireLock(kind, options.waitTimeoutMs);
    this.holderLabel = label;

    let availableMb: number | null;
    try {
      availableMb = await this.readMemAvailableMb();
    } catch (err) {
      this.releaseLock();
      throw err;
    }

    if (availableMb === null || !Number.isFinite(availableMb) || availableMb < requiredMb) {
      this.releaseLock();
      const safeAvailable = availableMb !== null && Number.isFinite(availableMb) ? availableMb : null;
      throw new HeavySlotInsufficientMemoryError(kind, safeAvailable, requiredMb);
    }

    const acquiredAt = this.clock();
    this.acquiredAt = acquiredAt;
    let released = false;

    return {
      kind,
      label,
      availableMb,
      requiredMb,
      acquiredAt,
      release: () => {
        if (released) {
          return;
        }
        released = true;
        this.releaseLock();
      }
    };
  }

  async run<T>(
    kind: HeavyTaskKind,
    task: (lease: HeavySlotLease) => Promise<T>,
    options: AcquireHeavySlotOptions = {}
  ): Promise<T> {
    const lease = await this.acquire(kind, options);
    try {
      return await task(lease);
    } finally {
      lease.release();
    }
  }

  status(): HeavySlotStatus {
    return {
      busy: this.held,
      holderKind: this.holderKind,
      holderLabel: this.holderLabel,
      queued: this.waiters.length,
      acquiredAt: this.acquiredAt
    };
  }
}
