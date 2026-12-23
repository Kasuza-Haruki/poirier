import type {
  ApplySettingsResult,
  AvatarResult,
  DumpA11yResult,
  GetAvatarParams,
  HealthStatus,
  LoginQrResult,
  PollResult,
  SendImageParams,
  SenderVerifyResult,
  SendOutcome,
  SendTextParams,
  TransportAdapter,
  VerifySenderParams
} from "./contract.js";

/**
 * Strict endpoint allowlist for read-only shadow mode.
 * Any mutating endpoint (sendText, sendImage, applySettings) is physically blocked.
 * Read-only diagnostic endpoints `loginQr` (required by checkHealth) and `dumpA11y`
 * are permitted because they perform no mutations.
 */
export const SHADOW_ALLOWED_METHODS = [
  "health",
  "pollEvents",
  "verifySender",
  "getAvatar",
  "loginQr",
  "dumpA11y"
] as const;

export type ShadowBlockedEvent =
  | {
      method: "sendText";
      groupId: string;
      idempotencyKey: string;
      text: string;
      mentionNames?: string[] | undefined;
      ts: number;
    }
  | {
      method: "sendImage";
      groupId: string;
      idempotencyKey: string;
      imageBytes: number;
      ts: number;
    }
  | {
      method: "applySettings";
      ts: number;
    }
  | {
      method: "verifySender";
      groupId: string;
      ts: number;
    }
  | {
      method: "getAvatar";
      groupId: string;
      ts: number;
    };

export interface ShadowDriverAdapterOptions {
  onBlocked?: ((event: ShadowBlockedEvent) => void) | undefined;
  now?: (() => number) | undefined;
  /** When true, blocks UI-clicking probes (`verifySender`, `getAvatar`) without touching the inner driver. */
  blockUiProbes?: boolean | undefined;
}

export class ShadowDriverAdapter implements TransportAdapter {
  private readonly inner: TransportAdapter;
  private readonly onBlocked: ((event: ShadowBlockedEvent) => void) | undefined;
  private readonly now: () => number;
  private readonly blockUiProbes: boolean;

  constructor(inner: TransportAdapter, options: ShadowDriverAdapterOptions = {}) {
    this.inner = inner;
    this.onBlocked = options.onBlocked;
    this.now = options.now ?? (() => Date.now());
    this.blockUiProbes = options.blockUiProbes ?? false;
  }

  public health(): Promise<HealthStatus> {
    return this.inner.health();
  }

  public pollEvents(sinceSeq: number, waitMs?: number): Promise<PollResult> {
    return this.inner.pollEvents(sinceSeq, waitMs);
  }

  public async verifySender(params: VerifySenderParams): Promise<SenderVerifyResult> {
    if (this.blockUiProbes) {
      this.onBlocked?.({
        method: "verifySender",
        groupId: params.groupId,
        ts: this.now()
      });
      return { ok: false, reason: "shadow_mode" };
    }
    return this.inner.verifySender(params);
  }

  public async getAvatar(params: GetAvatarParams): Promise<AvatarResult> {
    if (this.blockUiProbes) {
      this.onBlocked?.({
        method: "getAvatar",
        groupId: params.groupId,
        ts: this.now()
      });
      return { ok: false, reason: "shadow_mode" };
    }
    return this.inner.getAvatar(params);
  }

  public loginQr(): Promise<LoginQrResult> {
    return this.inner.loginQr();
  }

  public dumpA11y(): Promise<DumpA11yResult> {
    return this.inner.dumpA11y();
  }

  public async sendText(params: SendTextParams): Promise<SendOutcome> {
    this.onBlocked?.({
      method: "sendText",
      groupId: params.groupId,
      idempotencyKey: params.idempotencyKey,
      text: params.text,
      mentionNames: params.mentionNames,
      ts: this.now()
    });
    return {
      ok: false,
      status: "shadow_blocked",
      reason: "shadow_mode",
      idempotencyKey: params.idempotencyKey,
      seen: false
    };
  }

  public async sendImage(params: SendImageParams): Promise<SendOutcome> {
    this.onBlocked?.({
      method: "sendImage",
      groupId: params.groupId,
      idempotencyKey: params.idempotencyKey,
      imageBytes: params.png.byteLength,
      ts: this.now()
    });
    return {
      ok: false,
      status: "shadow_blocked",
      reason: "shadow_mode",
      idempotencyKey: params.idempotencyKey,
      seen: false
    };
  }

  public async applySettings(): Promise<ApplySettingsResult> {
    this.onBlocked?.({
      method: "applySettings",
      ts: this.now()
    });
    return {
      ok: false,
      status: "shadow_blocked",
      reason: "shadow_mode",
      results: {}
    };
  }

  public close(): Promise<void> {
    return this.inner.close();
  }
}
