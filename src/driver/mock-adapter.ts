import { randomUUID } from "node:crypto";
import type {
  ApplySettingsResult,
  AvatarResult,
  DriverEvent,
  DumpA11yResult,
  EventKind,
  GetAvatarParams,
  HealthStatus,
  LoginQrResult,
  PollResult,
  RiskAlert,
  SendImageParams,
  SenderVerifyResult,
  SendOutcome,
  SendTextParams,
  TransportAdapter,
  VerifySenderParams
} from "./contract.js";

export interface RecordedSentText {
  idempotencyKey: string;
  groupId: string;
  text: string;
  mentionNames: string[];
  seq: number;
}

export interface RecordedSentImage {
  idempotencyKey: string;
  groupId: string;
  png: Buffer;
  seq: number;
}

export interface PushGroupMessageOptions {
  groupId: string;
  senderName: string;
  content: string;
  kind?: EventKind | undefined;
  avatarSig?: string | undefined;
  senderWxid?: string | undefined;
  wxidVerified?: boolean | undefined;
  quoteSender?: string | undefined;
  quoteContent?: string | undefined;
  mediaPath?: string | undefined;
  mentions?: string[] | undefined;
  isSelf?: boolean | undefined;
  ts?: number | undefined;
  dedupKey?: string | undefined;
  gapDetected?: boolean | undefined;
  raw?: Record<string, unknown> | undefined;
}

export interface MockDriverAdapterOptions {
  epoch?: string | undefined;
  version?: string | undefined;
  loginState?: string | undefined;
  wechatRunning?: boolean | undefined;
}

export class MockDriverAdapter implements TransportAdapter {
  public epoch: string;
  public version: string;
  public seq = 0;
  public loginState: string;
  public wechatRunning: boolean;
  public activeChat: string | undefined;
  public warnings: string[] = [];

  public readonly sentTexts: RecordedSentText[] = [];
  public readonly sentImages: RecordedSentImage[] = [];
  public readonly verifyCalls: VerifySenderParams[] = [];
  public readonly avatarCalls: GetAvatarParams[] = [];
  public readonly pollCalls: Array<{ sinceSeq: number; waitMs: number }> = [];
  public applySettingsCalls = 0;
  public loginQrCalls = 0;
  public dumpA11yCalls = 0;
  public closed = false;

  public settingsResults: Record<string, string> = {
    disable_msg_sound: "ok",
    disable_call_sound: "ok",
    auto_voice_to_text: "ok"
  };

  private events: DriverEvent[] = [];
  private riskAlerts: RiskAlert[] = [];
  private lastObservedEpoch: string | null = null;
  private readonly verifiedWxids = new Map<string, string>();
  private readonly avatars = new Map<string, { png: Buffer; avatarSig?: string | undefined }>();
  private readonly idempotency = new Map<string, SendOutcome>();
  private readonly queuedSendOutcomes: SendOutcome[] = [];
  private loginQrPng: Buffer | null = null;
  private dumpA11yResult: DumpA11yResult = {
    ok: true,
    epoch: "",
    app: "wechat",
    nodeCount: 0,
    tree: {}
  };

  constructor(options: MockDriverAdapterOptions = {}) {
    this.epoch = options.epoch ?? randomUUID();
    this.version = options.version ?? "1.0.0-mock";
    this.loginState = options.loginState ?? "logged_in";
    this.wechatRunning = options.wechatRunning ?? true;
    this.dumpA11yResult.epoch = this.epoch;
  }

  public setVerifiedWxid(displayName: string, wxid: string, avatarSig = ""): void {
    this.verifiedWxids.set(displayName, wxid);
    if (avatarSig.length > 0) {
      this.verifiedWxids.set(`${avatarSig}:${displayName}`, wxid);
    }
  }

  public setAvatar(displayName: string, png: Buffer, avatarSig?: string): void {
    this.avatars.set(displayName, { png, avatarSig });
  }

  public setLoginQrPng(png: Buffer | null): void {
    this.loginQrPng = png;
  }

  public setDumpA11y(result: DumpA11yResult): void {
    this.dumpA11yResult = result;
  }

  public setLoginState(state: string): void {
    this.loginState = state;
  }

  public setWechatRunning(running: boolean): void {
    this.wechatRunning = running;
  }

  public queueSendOutcome(outcome: SendOutcome): void {
    this.queuedSendOutcomes.push(outcome);
  }

  public failNextSends(count: number, outcome: SendOutcome): void {
    for (let i = 0; i < count; i += 1) {
      this.queuedSendOutcomes.push({ ...outcome });
    }
  }

  public rotateEpoch(nextEpoch?: string, resetSeq = true): string {
    this.epoch = nextEpoch ?? randomUUID();
    if (resetSeq) {
      this.seq = 0;
      this.events = [];
      this.riskAlerts = [];
    }
    this.dumpA11yResult = { ...this.dumpA11yResult, epoch: this.epoch };
    return this.epoch;
  }

  public pushRiskAlert(kind: string, text: string, ts?: number): RiskAlert {
    this.seq += 1;
    const alert: RiskAlert = {
      seq: this.seq,
      kind,
      text,
      ts: ts ?? Math.floor(Date.now() / 1000)
    };
    this.riskAlerts.push(alert);
    return alert;
  }

  public pushEvent(event: Omit<DriverEvent, "seq" | "epoch"> & { seq?: number; epoch?: string }): DriverEvent {
    this.seq += 1;
    const seq = event.seq ?? this.seq;
    if (seq > this.seq) {
      this.seq = seq;
    }
    const stored: DriverEvent = {
      ...event,
      seq,
      epoch: event.epoch ?? this.epoch,
      ts: event.ts || Math.floor(Date.now() / 1000),
      dedupKey:
        event.dedupKey ||
        `${event.groupId}|${event.kind}|${event.senderName}|${event.content.trim().replace(/\s+/g, " ")}|${seq}`
    };
    this.events.push(stored);
    return stored;
  }

  public pushGroupMessage(opts: PushGroupMessageOptions): DriverEvent {
    const avatarSig = opts.avatarSig ?? "";
    const senderKey =
      opts.wxidVerified === true && opts.senderWxid !== undefined && opts.senderWxid.length > 0
        ? opts.senderWxid
        : `${avatarSig}:${opts.senderName}`;
    return this.pushEvent({
      groupId: opts.groupId,
      senderName: opts.senderName,
      senderKey,
      senderWxid: opts.senderWxid,
      avatarSig: avatarSig.length > 0 ? avatarSig : undefined,
      kind: opts.kind ?? "text",
      content: opts.content,
      quoteSender: opts.quoteSender,
      quoteContent: opts.quoteContent,
      mediaPath: opts.mediaPath,
      mentions: [...(opts.mentions ?? [])],
      isSelf: opts.isSelf ?? false,
      ts: opts.ts ?? Math.floor(Date.now() / 1000),
      dedupKey: opts.dedupKey ?? "",
      gapDetected: opts.gapDetected,
      raw: opts.raw
    });
  }

  public async health(): Promise<HealthStatus> {
    return {
      ok: this.wechatRunning,
      version: this.version,
      epoch: this.epoch,
      loginState: this.loginState,
      wechatRunning: this.wechatRunning,
      atspiNodes: this.wechatRunning ? 42 : 0,
      activeChat: this.activeChat,
      warnings: [...this.warnings]
    };
  }

  public async pollEvents(sinceSeq: number, waitMs = 0): Promise<PollResult> {
    const effectiveSince = Math.max(0, Math.trunc(sinceSeq));
    this.pollCalls.push({ sinceSeq: effectiveSince, waitMs });
    const epochChanged = this.lastObservedEpoch !== null && this.lastObservedEpoch !== this.epoch;
    this.lastObservedEpoch = this.epoch;

    if (epochChanged) {
      return {
        epoch: this.epoch,
        nextSeq: this.seq,
        rawSeq: this.seq,
        events: [],
        epochChanged: true,
        loginState: this.loginState,
        riskAlerts: [...this.riskAlerts]
      };
    }

    const events = this.events.filter((e) => e.seq > effectiveSince);
    const alerts = this.riskAlerts.filter((a) => (a.seq ?? 0) > effectiveSince);
    const nextSeq =
      effectiveSince > this.seq && events.length === 0 && alerts.length === 0
        ? this.seq
        : Math.max(
            effectiveSince,
            this.seq,
            ...events.map((e) => e.seq),
            ...alerts.map((a) => a.seq ?? 0)
          );
    return {
      epoch: this.epoch,
      nextSeq,
      rawSeq: this.seq,
      events,
      epochChanged: false,
      loginState: this.loginState,
      riskAlerts: alerts
    };
  }

  public async sendText(params: SendTextParams): Promise<SendOutcome> {
    const cached = params.idempotencyKey ? this.idempotency.get(params.idempotencyKey) : undefined;
    if (cached !== undefined) {
      return { ...cached };
    }
    const injected = this.queuedSendOutcomes.shift();
    if (injected !== undefined) {
      return { ...injected, idempotencyKey: injected.idempotencyKey ?? params.idempotencyKey };
    }
    this.seq += 1;
    this.sentTexts.push({
      idempotencyKey: params.idempotencyKey,
      groupId: params.groupId,
      text: params.text,
      mentionNames: [...(params.mentionNames ?? [])],
      seq: this.seq
    });
    const outcome: SendOutcome = {
      ok: true,
      status: "sent",
      idempotencyKey: params.idempotencyKey,
      seen: true
    };
    if (params.idempotencyKey) {
      this.idempotency.set(params.idempotencyKey, outcome);
    }
    return outcome;
  }

  public async sendImage(params: SendImageParams): Promise<SendOutcome> {
    const cached = params.idempotencyKey ? this.idempotency.get(params.idempotencyKey) : undefined;
    if (cached !== undefined) {
      return { ...cached };
    }
    const injected = this.queuedSendOutcomes.shift();
    if (injected !== undefined) {
      return { ...injected, idempotencyKey: injected.idempotencyKey ?? params.idempotencyKey };
    }
    this.seq += 1;
    this.sentImages.push({
      idempotencyKey: params.idempotencyKey,
      groupId: params.groupId,
      png: Buffer.from(params.png),
      seq: this.seq
    });
    const outcome: SendOutcome = {
      ok: true,
      status: "sent",
      idempotencyKey: params.idempotencyKey,
      seen: true
    };
    if (params.idempotencyKey) {
      this.idempotency.set(params.idempotencyKey, outcome);
    }
    return outcome;
  }

  public async verifySender(params: VerifySenderParams): Promise<SenderVerifyResult> {
    this.verifyCalls.push({ ...params });
    const wxid =
      this.verifiedWxids.get(`${params.avatarSig}:${params.displayName}`) ??
      this.verifiedWxids.get(params.displayName);
    if (wxid === undefined) {
      return { ok: false, displayName: params.displayName, reason: "not_found" };
    }
    return { ok: true, wxid, displayName: params.displayName };
  }

  public async getAvatar(params: GetAvatarParams): Promise<AvatarResult> {
    this.avatarCalls.push({ ...params });
    const entry = this.avatars.get(params.displayName);
    if (entry === undefined) {
      return { ok: false, avatarSig: params.avatarSig, reason: "not_found" };
    }
    return { ok: true, png: Buffer.from(entry.png), avatarSig: entry.avatarSig ?? params.avatarSig };
  }

  public async applySettings(): Promise<ApplySettingsResult> {
    this.applySettingsCalls += 1;
    return {
      ok: true,
      status: "ok",
      results: { ...this.settingsResults }
    };
  }

  public async loginQr(): Promise<LoginQrResult> {
    this.loginQrCalls += 1;
    if (this.loginQrPng === null) {
      return { ok: false, reason: "already_logged_in" };
    }
    return { ok: true, png: Buffer.from(this.loginQrPng) };
  }

  public async dumpA11y(): Promise<DumpA11yResult> {
    this.dumpA11yCalls += 1;
    return { ...this.dumpA11yResult };
  }

  public async close(): Promise<void> {
    this.closed = true;
  }
}
