export type EventKind =
  | "text"
  | "image"
  | "voice"
  | "file"
  | "sticker"
  | "system"
  | "other";

export type LoginState =
  | "logged_in"
  | "qr_required"
  | "confirm_required"
  | "unknown"
  | "crashed";

export interface RiskAlert {
  seq?: number | undefined;
  kind: string;
  text: string;
  ts: number;
}

export interface DriverEvent {
  seq: number;
  epoch: string;
  groupId: string;
  senderName: string;
  senderKey: string;
  senderWxid?: string | undefined;
  wxidVerified?: boolean | undefined;
  avatarSig?: string | undefined;
  senderNameImgB64?: string | undefined;
  groupName?: string | undefined;
  voiceStatus?: string | undefined;
  kind: EventKind;
  content: string;
  quoteSender?: string | undefined;
  quoteContent?: string | undefined;
  mediaPath?: string | undefined;
  mediaB64?: string | undefined;
  mediaMime?: string | undefined;
  mentions: string[];
  isSelf: boolean;
  ts: number;
  dedupKey: string;
  gapDetected?: boolean | undefined;
  raw?: Record<string, unknown> | undefined;
}

export type SendOutcomeStatus =
  | "sent"
  | "dropped"
  | "blocked"
  | "failed"
  | "shadow_blocked"
  | "unknown";

export interface SendOutcome {
  ok: boolean;
  status: SendOutcomeStatus;
  reason?: string | undefined;
  idempotencyKey?: string | undefined;
  seen?: boolean | undefined;
}

export interface HealthStatus {
  ok: boolean;
  version?: string | undefined;
  epoch?: string | undefined;
  loginState: string;
  wechatRunning: boolean;
  atspiNodes?: number | undefined;
  activeChat?: string | undefined;
  warnings: string[];
}

export interface SenderVerifyResult {
  ok: boolean;
  wxid?: string | undefined;
  displayName?: string | undefined;
  reason?: string | undefined;
}

export interface AvatarResult {
  ok: boolean;
  png?: Buffer | undefined;
  avatarSig?: string | undefined;
  reason?: string | undefined;
}

export interface SendTextParams {
  groupId: string;
  text: string;
  idempotencyKey: string;
  mentionNames?: string[] | undefined;
}

export interface SendImageParams {
  groupId: string;
  png: Buffer;
  idempotencyKey: string;
}

export interface VerifySenderParams {
  groupId: string;
  displayName: string;
  avatarSig: string;
  eventSeq?: number | undefined;
  dedupKey?: string | undefined;
}

export interface GetAvatarParams {
  groupId: string;
  displayName: string;
  avatarSig: string;
}

export interface ApplySettingsResult {
  ok: boolean;
  status?: "ok" | "shadow_blocked" | "failed" | undefined;
  results: Record<string, string>;
  reason?: string | undefined;
}

export interface LoginQrResult {
  ok: boolean;
  png?: Buffer | undefined;
  reason?: string | undefined;
}

export interface DumpA11yResult {
  ok: boolean;
  epoch?: string | undefined;
  app?: string | undefined;
  nodeCount: number;
  tree: unknown;
  reason?: string | undefined;
}

export interface PollResult {
  epoch: string;
  nextSeq: number;
  rawSeq?: number | undefined;
  events: DriverEvent[];
  epochChanged: boolean;
  loginState?: string | undefined;
  riskAlerts?: RiskAlert[] | undefined;
}

export interface TransportAdapter {
  health(): Promise<HealthStatus>;
  pollEvents(sinceSeq: number, waitMs?: number): Promise<PollResult>;
  sendText(params: SendTextParams): Promise<SendOutcome>;
  sendImage(params: SendImageParams): Promise<SendOutcome>;
  verifySender(params: VerifySenderParams): Promise<SenderVerifyResult>;
  getAvatar(params: GetAvatarParams): Promise<AvatarResult>;
  applySettings(): Promise<ApplySettingsResult>;
  loginQr(): Promise<LoginQrResult>;
  dumpA11y(): Promise<DumpA11yResult>;
  close(): Promise<void>;
}
