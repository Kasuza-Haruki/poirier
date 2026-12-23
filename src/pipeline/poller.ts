import type { PollResult, RiskAlert, TransportAdapter } from "../driver/contract.js";
import type { EnqueueResult, InboxRepo } from "../store/inbox-repo.js";

export interface DriverPollerOptions {
  adapter: TransportAdapter;
  inboxRepo: InboxRepo;
  pollWaitMs?: number | undefined;
  idleDelayMs?: number | undefined;
  errorBackoffMs?: number | undefined;
  maxErrorBackoffMs?: number | undefined;
  onEventsEnqueued?: ((result: EnqueueResult, poll: PollResult) => void) | undefined;
  onEpochChanged?: ((prevEpoch: string | null, nextEpoch: string, nextSeq: number) => void) | undefined;
  onRiskAlerts?: ((alerts: RiskAlert[]) => void) | undefined;
  onPollFailure?: ((error: unknown, consecutiveFailures: number) => void) | undefined;
  onPollRecovered?: ((previousFailures: number) => void) | undefined;
}

const DEFAULT_POLL_WAIT_MS = 1500;
const DEFAULT_IDLE_DELAY_MS = 50;
const DEFAULT_ERROR_BACKOFF_MS = 500;
const DEFAULT_MAX_ERROR_BACKOFF_MS = 5000;

export class DriverPoller {
  private readonly adapter: TransportAdapter;
  private readonly inboxRepo: InboxRepo;
  private readonly pollWaitMs: number;
  private readonly idleDelayMs: number;
  private readonly errorBackoffMs: number;
  private readonly maxErrorBackoffMs: number;
  private readonly onEventsEnqueued: ((result: EnqueueResult, poll: PollResult) => void) | undefined;
  private readonly onEpochChanged:
    | ((prevEpoch: string | null, nextEpoch: string, nextSeq: number) => void)
    | undefined;
  private readonly onRiskAlerts: ((alerts: RiskAlert[]) => void) | undefined;
  private readonly onPollFailure:
    | ((error: unknown, consecutiveFailures: number) => void)
    | undefined;
  private readonly onPollRecovered: ((previousFailures: number) => void) | undefined;

  private running = false;
  private stopping = false;
  private loopPromise: Promise<void> | null = null;
  private wakeSleep: (() => void) | null = null;

  private currentEpoch: string | null = null;
  private currentSeq = 0;
  private consecutiveFailures = 0;

  constructor(options: DriverPollerOptions) {
    this.adapter = options.adapter;
    this.inboxRepo = options.inboxRepo;
    this.pollWaitMs = options.pollWaitMs ?? DEFAULT_POLL_WAIT_MS;
    this.idleDelayMs = options.idleDelayMs ?? DEFAULT_IDLE_DELAY_MS;
    this.errorBackoffMs = options.errorBackoffMs ?? DEFAULT_ERROR_BACKOFF_MS;
    this.maxErrorBackoffMs = options.maxErrorBackoffMs ?? DEFAULT_MAX_ERROR_BACKOFF_MS;
    this.onEventsEnqueued = options.onEventsEnqueued;
    this.onEpochChanged = options.onEpochChanged;
    this.onRiskAlerts = options.onRiskAlerts;
    this.onPollFailure = options.onPollFailure;
    this.onPollRecovered = options.onPollRecovered;
  }

  public isRunning(): boolean {
    return this.running;
  }

  public getConsecutiveFailures(): number {
    return this.consecutiveFailures;
  }

  public getCursor(): { epoch: string | null; seq: number } {
    return { epoch: this.currentEpoch, seq: this.currentSeq };
  }

  public start(): void {
    if (this.running) {
      return;
    }
    this.initCursorFromStore();
    this.running = true;
    this.stopping = false;
    this.loopPromise = this.runLoop();
  }

  public async stop(): Promise<void> {
    if (!this.running && this.loopPromise === null) {
      return;
    }
    this.stopping = true;
    this.wakeSleep?.();
    const promise = this.loopPromise;
    this.loopPromise = null;
    if (promise !== null) {
      await promise;
    }
    this.running = false;
  }

  public async pollOnce(): Promise<EnqueueResult | null> {
    if (this.currentEpoch === null && this.currentSeq === 0) {
      this.initCursorFromStore();
    }

    let poll: PollResult;
    try {
      poll = await this.adapter.pollEvents(this.currentSeq, this.pollWaitMs);
    } catch (error) {
      this.consecutiveFailures += 1;
      this.onPollFailure?.(error, this.consecutiveFailures);
      return null;
    }

    const prevEpoch = this.currentEpoch;
    const epochChangedFromCursor =
      !poll.epochChanged &&
      prevEpoch !== null &&
      prevEpoch.length > 0 &&
      poll.epoch.length > 0 &&
      prevEpoch !== poll.epoch;
    const epochChanged = poll.epochChanged || epochChangedFromCursor;

    const alertSeqs = (poll.riskAlerts ?? [])
      .map((alert) => alert.seq)
      .filter((seq): seq is number => seq !== undefined);
    const nextCursorSeq = epochChangedFromCursor
      ? Math.max(poll.rawSeq ?? 0, ...alertSeqs)
      : poll.nextSeq;

    const eventsToPersist = epochChanged ? [] : poll.events;
    // Persist events AND updated cursor atomically BEFORE notifying downstream listeners.
    let result: EnqueueResult;
    try {
      result = this.inboxRepo.enqueueEvents(eventsToPersist, {
        epoch: poll.epoch,
        seq: nextCursorSeq
      });
    } catch (error) {
      this.consecutiveFailures += 1;
      this.onPollFailure?.(error, this.consecutiveFailures);
      return null;
    }

    if (this.consecutiveFailures > 0) {
      const recoveredFrom = this.consecutiveFailures;
      this.consecutiveFailures = 0;
      this.onPollRecovered?.(recoveredFrom);
    }

    this.currentEpoch = poll.epoch;
    this.currentSeq = nextCursorSeq;

    if (epochChanged) {
      this.onEpochChanged?.(prevEpoch, poll.epoch, nextCursorSeq);
    }
    if (poll.riskAlerts !== undefined && poll.riskAlerts.length > 0) {
      this.onRiskAlerts?.(poll.riskAlerts);
    }
    if (result.insertedCount > 0) {
      this.onEventsEnqueued?.(result, poll);
    }
    return result;
  }

  private initCursorFromStore(): void {
    const saved = this.inboxRepo.getCursor();
    if (saved !== null) {
      this.currentEpoch = saved.epoch;
      this.currentSeq = saved.seq;
    }
  }

  private async runLoop(): Promise<void> {
    try {
      while (!this.stopping) {
        const result = await this.pollOnce();
        if (this.stopping) {
          break;
        }
        if (result === null) {
          const exponent = Math.max(0, Math.min(this.consecutiveFailures - 1, 6));
          const backoff = Math.min(this.errorBackoffMs * 2 ** exponent, this.maxErrorBackoffMs);
          await this.sleep(backoff);
        } else if (result.insertedCount === 0 && this.idleDelayMs > 0) {
          await this.sleep(this.idleDelayMs);
        }
      }
    } finally {
      this.running = false;
    }
  }

  private sleep(ms: number): Promise<void> {
    if (ms <= 0 || this.stopping) {
      return Promise.resolve();
    }
    return new Promise<void>((resolve) => {
      const timer = setTimeout(() => {
        this.wakeSleep = null;
        resolve();
      }, ms);
      timer.unref?.();
      this.wakeSleep = () => {
        clearTimeout(timer);
        this.wakeSleep = null;
        resolve();
      };
    });
  }
}
