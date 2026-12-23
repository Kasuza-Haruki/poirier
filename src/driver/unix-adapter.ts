import { randomUUID } from "node:crypto";
import { Agent, request, type Dispatcher } from "undici";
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

const DEFAULT_BASE_URL = "http://driver.local";
const DEFAULT_POLL_WAIT_MS = 1500;
const DEFAULT_POLL_TIMEOUT_MS = 10_000;
const DEFAULT_SEND_TIMEOUT_MS = 55_000;
const DEFAULT_VERIFY_TIMEOUT_MS = 25_000;
const DEFAULT_SETTINGS_TIMEOUT_MS = 35_000;
const DEFAULT_A11Y_TIMEOUT_MS = 20_000;
const DEFAULT_MAX_BODY_BYTES = 16 * 1024 * 1024;

const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

const VALID_EVENT_KINDS = new Set<EventKind>([
  "text",
  "image",
  "voice",
  "file",
  "sticker",
  "system",
  "other"
]);

export interface UnixDriverAdapterOptions {
  socketPath?: string | undefined;
  baseUrl?: string | undefined;
  dispatcher?: Dispatcher | undefined;
  pollWaitMs?: number | undefined;
  pollTimeoutMs?: number | undefined;
  sendTimeoutMs?: number | undefined;
  verifyTimeoutMs?: number | undefined;
  settingsTimeoutMs?: number | undefined;
  a11yTimeoutMs?: number | undefined;
  maxBodyBytes?: number | undefined;
}

function clampWaitMs(waitMs: number): number {
  if (!Number.isFinite(waitMs)) {
    return 0;
  }
  return Math.max(0, Math.min(2000, Math.trunc(waitMs)));
}

function toNonNegativeInt(value: unknown): number {
  const num = typeof value === "number" ? value : Number(value);
  if (!Number.isFinite(num) || num < 0) {
    return 0;
  }
  return Math.trunc(num);
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isValidImageBuffer(buf: Buffer): boolean {
  if (buf.byteLength === 0) {
    return false;
  }
  if (buf.byteLength >= PNG_MAGIC.byteLength && buf.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)) {
    return true;
  }
  if (buf.byteLength >= JPEG_MAGIC.byteLength && buf.subarray(0, JPEG_MAGIC.byteLength).equals(JPEG_MAGIC)) {
    return true;
  }
  return false;
}

function isTimeoutError(error: unknown): boolean {
  if (!(error instanceof Error)) {
    return false;
  }
  if (error.name === "AbortError" || error.name === "TimeoutError") {
    return true;
  }
  const code = (error as { code?: unknown }).code;
  if (
    code === "UND_ERR_HEADERS_TIMEOUT" ||
    code === "UND_ERR_BODY_TIMEOUT" ||
    code === "UND_ERR_CONNECT_TIMEOUT" ||
    code === "ETIMEDOUT"
  ) {
    return true;
  }
  return /timeout|timed out|aborted/i.test(error.message);
}

function mapRawEvent(raw: unknown, epoch: string): DriverEvent | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const groupId = typeof raw.group_id === "string" ? raw.group_id : "";
  if (groupId.length === 0) {
    return null;
  }
  const sender = isPlainRecord(raw.sender) ? raw.sender : null;
  if (sender === null) {
    return null;
  }
  const senderName =
    typeof sender.display_name === "string"
      ? sender.display_name
      : sender.display_name == null
        ? ""
        : String(sender.display_name);
  const avatarSigRaw =
    typeof sender.avatar_sig === "string"
      ? sender.avatar_sig
      : sender.avatar_sig == null
        ? ""
        : String(sender.avatar_sig);
  const senderWxid =
    typeof sender.wxid === "string" && sender.wxid.length > 0 ? sender.wxid : undefined;
  const wxidVerified = sender.wxid_verified === true;
  const senderKey =
    wxidVerified && senderWxid !== undefined ? senderWxid : `${avatarSigRaw}:${senderName}`;

  const rawKind = typeof raw.kind === "string" ? raw.kind : "text";
  const kind: EventKind = VALID_EVENT_KINDS.has(rawKind as EventKind)
    ? (rawKind as EventKind)
    : "other";

  const content =
    typeof raw.body === "string"
      ? raw.body
      : typeof raw.content === "string"
        ? raw.content
        : "";

  let quoteSender: string | undefined;
  let quoteContent: string | undefined;
  if (isPlainRecord(raw.quote)) {
    if (typeof raw.quote.sender === "string" && raw.quote.sender.length > 0) {
      quoteSender = raw.quote.sender;
    }
    if (typeof raw.quote.content === "string" && raw.quote.content.length > 0) {
      quoteContent = raw.quote.content;
    }
  }

  const mediaPath =
    typeof raw.media_path === "string" && raw.media_path.length > 0 ? raw.media_path : undefined;
  const mediaB64 =
    typeof raw.media_b64 === "string" && raw.media_b64.length > 0 ? raw.media_b64 : undefined;
  const mediaMime =
    typeof raw.media_mime === "string" && raw.media_mime.length > 0 ? raw.media_mime : undefined;

  const senderNameImgB64 =
    typeof raw.sender_name_img_b64 === "string" && raw.sender_name_img_b64.length > 0
      ? raw.sender_name_img_b64
      : undefined;

  const groupName =
    typeof raw.group_name === "string" && raw.group_name.length > 0 ? raw.group_name : undefined;

  const voiceStatus =
    typeof raw.voice_status === "string" && raw.voice_status.length > 0
      ? raw.voice_status
      : undefined;

  const mentions = Array.isArray(raw.mentions)
    ? raw.mentions.filter((entry): entry is string => typeof entry === "string")
    : [];

  return {
    seq: toNonNegativeInt(raw.seq),
    epoch,
    groupId,
    senderName,
    senderKey,
    senderWxid,
    wxidVerified: wxidVerified || undefined,
    avatarSig: avatarSigRaw.length > 0 ? avatarSigRaw : undefined,
    senderNameImgB64,
    groupName,
    voiceStatus,
    kind,
    content,
    quoteSender,
    quoteContent,
    mediaPath,
    mediaB64,
    mediaMime,
    mentions,
    isSelf: raw.is_self === true,
    ts: toNonNegativeInt(raw.ts),
    dedupKey: typeof raw.dedup_key === "string" ? raw.dedup_key : "",
    gapDetected: raw.gap_detected === true ? true : undefined,
    raw
  };
}

function mapRiskAlert(raw: unknown): RiskAlert | null {
  if (!isPlainRecord(raw)) {
    return null;
  }
  const kind = typeof raw.kind === "string" ? raw.kind : "";
  const text = typeof raw.text === "string" ? raw.text : "";
  if (kind.length === 0) {
    return null;
  }
  const seq =
    typeof raw.seq === "number" && Number.isFinite(raw.seq) && raw.seq >= 0
      ? Math.trunc(raw.seq)
      : undefined;
  return {
    seq,
    kind,
    text,
    ts: toNonNegativeInt(raw.ts)
  };
}

function parseJsonObject(buf: Buffer): Record<string, unknown> | null {
  if (buf.byteLength === 0) {
    return {};
  }
  try {
    const parsed: unknown = JSON.parse(buf.toString("utf8"));
    return isPlainRecord(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function readBoundedBody(
  body: AsyncIterable<Uint8Array>,
  maxBytes: number
): Promise<Buffer> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of body) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.byteLength;
    if (total > maxBytes) {
      throw new Error(`response_too_large:${total}`);
    }
    chunks.push(buf);
  }
  return chunks.length === 1 && chunks[0] !== undefined ? chunks[0] : Buffer.concat(chunks, total);
}

export class UnixDriverAdapter implements TransportAdapter {
  private readonly baseUrl: string;
  private readonly dispatcher: Dispatcher;
  private readonly ownsDispatcher: boolean;
  private readonly pollWaitMs: number;
  private readonly pollTimeoutMs: number;
  private readonly sendTimeoutMs: number;
  private readonly verifyTimeoutMs: number;
  private readonly settingsTimeoutMs: number;
  private readonly a11yTimeoutMs: number;
  private readonly maxBodyBytes: number;

  private epoch: string | null = null;
  private lastSeq = 0;
  private closed = false;

  constructor(options: UnixDriverAdapterOptions) {
    this.baseUrl = (options.baseUrl ?? DEFAULT_BASE_URL).replace(/\/+$/, "");
    if (options.dispatcher !== undefined) {
      this.dispatcher = options.dispatcher;
      this.ownsDispatcher = false;
    } else if (options.socketPath !== undefined && options.socketPath.length > 0) {
      this.dispatcher = new Agent({
        connect: {
          socketPath: options.socketPath
        }
      });
      this.ownsDispatcher = true;
    } else {
      this.dispatcher = new Agent();
      this.ownsDispatcher = true;
    }
    this.pollWaitMs = clampWaitMs(options.pollWaitMs ?? DEFAULT_POLL_WAIT_MS);
    this.pollTimeoutMs = options.pollTimeoutMs ?? DEFAULT_POLL_TIMEOUT_MS;
    this.sendTimeoutMs = options.sendTimeoutMs ?? DEFAULT_SEND_TIMEOUT_MS;
    this.verifyTimeoutMs = options.verifyTimeoutMs ?? DEFAULT_VERIFY_TIMEOUT_MS;
    this.settingsTimeoutMs = options.settingsTimeoutMs ?? DEFAULT_SETTINGS_TIMEOUT_MS;
    this.a11yTimeoutMs = options.a11yTimeoutMs ?? DEFAULT_A11Y_TIMEOUT_MS;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
  }

  public getEpoch(): string | null {
    return this.epoch;
  }

  public getLastSeq(): number {
    return this.lastSeq;
  }

  public setCursor(epoch: string, seq: number): void {
    this.epoch = epoch.length > 0 ? epoch : null;
    this.lastSeq = toNonNegativeInt(seq);
  }

  private async httpRequest(
    method: "GET" | "POST",
    pathAndQuery: string,
    timeoutMs: number,
    jsonBody?: Record<string, unknown>
  ): Promise<{ statusCode: number; body: Buffer }> {
    if (this.closed) {
      throw new Error("adapter_closed");
    }
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    timer.unref?.();
    const url = `${this.baseUrl}${pathAndQuery}`;
    const headers: Record<string, string> = {};
    let bodyStr: string | undefined;
    if (jsonBody !== undefined) {
      bodyStr = JSON.stringify(jsonBody);
      headers["content-type"] = "application/json";
    }
    try {
      const response = await request(url, {
        method,
        dispatcher: this.dispatcher,
        headers,
        body: bodyStr ?? null,
        signal: controller.signal,
        headersTimeout: timeoutMs,
        bodyTimeout: timeoutMs
      });
      const body = await readBoundedBody(response.body, this.maxBodyBytes);
      return { statusCode: response.statusCode, body };
    } finally {
      clearTimeout(timer);
    }
  }

  public async health(): Promise<HealthStatus> {
    try {
      const { statusCode, body } = await this.httpRequest("GET", "/health", this.pollTimeoutMs);
      if (statusCode < 200 || statusCode >= 300) {
        return {
          ok: false,
          epoch: this.epoch ?? undefined,
          loginState: "unknown",
          wechatRunning: false,
          warnings: [`http_${statusCode}`]
        };
      }
      const data = parseJsonObject(body);
      if (data === null) {
        return {
          ok: false,
          epoch: this.epoch ?? undefined,
          loginState: "unknown",
          wechatRunning: false,
          warnings: ["invalid_json"]
        };
      }
      const warnings = Array.isArray(data.warnings)
        ? data.warnings.map((w) => String(w))
        : [];
      return {
        ok: data.ok === true,
        version: typeof data.version === "string" ? data.version : undefined,
        epoch: typeof data.epoch === "string" ? data.epoch : undefined,
        loginState: typeof data.login_state === "string" ? data.login_state : "unknown",
        wechatRunning: data.wechat_running === true,
        atspiNodes:
          typeof data.atspi_nodes === "number" && Number.isFinite(data.atspi_nodes)
            ? Math.trunc(data.atspi_nodes)
            : undefined,
        activeChat: typeof data.active_chat === "string" ? data.active_chat : undefined,
        warnings
      };
    } catch (error) {
      const msg = error instanceof Error ? error.message : String(error);
      return {
        ok: false,
        epoch: this.epoch ?? undefined,
        loginState: "unknown",
        wechatRunning: false,
        warnings: [msg]
      };
    }
  }

  public async pollEvents(sinceSeq: number, waitMs?: number): Promise<PollResult> {
    const effectiveSince = toNonNegativeInt(sinceSeq);
    const effectiveWait = clampWaitMs(waitMs ?? this.pollWaitMs);
    const qs = `?since_seq=${effectiveSince}&wait_ms=${effectiveWait}`;
    const { statusCode, body } = await this.httpRequest("GET", `/poll${qs}`, this.pollTimeoutMs);
    if (statusCode < 200 || statusCode >= 300) {
      throw new Error(`poll_http_${statusCode}`);
    }
    const data = parseJsonObject(body);
    if (data === null) {
      throw new Error("poll_invalid_json");
    }

    const epoch = typeof data.epoch === "string" ? data.epoch : "";
    const rawSeq = toNonNegativeInt(data.seq);
    const epochChanged = this.epoch !== null && epoch !== this.epoch;
    if (this.epoch !== epoch) {
      this.epoch = epoch;
    }

    const rawEvents = Array.isArray(data.events) ? data.events : [];
    const rawAlerts = Array.isArray(data.risk_alerts) ? data.risk_alerts : [];

    let events: DriverEvent[] = [];
    for (const rawEvent of rawEvents) {
      const mapped = mapRawEvent(rawEvent, epoch);
      if (mapped !== null) {
        events.push(mapped);
      }
    }

    const riskAlerts: RiskAlert[] = [];
    for (const rawAlert of rawAlerts) {
      const mapped = mapRiskAlert(rawAlert);
      if (mapped !== null) {
        riskAlerts.push(mapped);
      }
    }

    const alertSeqs = riskAlerts
      .map((alert) => alert.seq)
      .filter((seq): seq is number => seq !== undefined);

    let nextSeq: number;
    if (epochChanged) {
      // Driver restarted with a new epoch: drop stale backlog and reset cursor to latest.
      events = [];
      nextSeq = Math.max(rawSeq, ...alertSeqs);
    } else if (effectiveSince > rawSeq && events.length === 0 && riskAlerts.length === 0) {
      // Cursor is ahead of driver's current seq (e.g. cold restart after driver reset).
      nextSeq = rawSeq;
    } else {
      const eventSeqs = events.map((event) => event.seq);
      nextSeq = Math.max(effectiveSince, rawSeq, ...eventSeqs, ...alertSeqs);
    }

    this.lastSeq = nextSeq;
    return {
      epoch,
      nextSeq,
      rawSeq,
      events,
      epochChanged,
      loginState: typeof data.login_state === "string" ? data.login_state : "unknown",
      riskAlerts
    };
  }

  public async sendText(params: SendTextParams): Promise<SendOutcome> {
    const idempotencyKey = params.idempotencyKey.trim() || randomUUID();
    const payload: Record<string, unknown> = {
      idempotency_key: idempotencyKey,
      group_id: params.groupId,
      text: params.text,
      mention_names: [...(params.mentionNames ?? [])]
    };
    return this.postSend("/send_text", payload, idempotencyKey);
  }

  public async sendImage(params: SendImageParams): Promise<SendOutcome> {
    const idempotencyKey = params.idempotencyKey.trim() || randomUUID();
    const payload: Record<string, unknown> = {
      idempotency_key: idempotencyKey,
      group_id: params.groupId,
      image_b64: params.png.toString("base64"),
      mime: "image/png"
    };
    return this.postSend("/send_image", payload, idempotencyKey);
  }

  private async postSend(
    path: "/send_text" | "/send_image",
    payload: Record<string, unknown>,
    idempotencyKey: string
  ): Promise<SendOutcome> {
    let statusCode: number;
    let body: Buffer;
    try {
      const res = await this.httpRequest("POST", path, this.sendTimeoutMs, payload);
      statusCode = res.statusCode;
      body = res.body;
    } catch (error) {
      // Never blind-retry a send after timeout or disconnect: outcome is unknown.
      return {
        ok: false,
        status: "unknown",
        reason: isTimeoutError(error) ? "send_timeout" : "transport_error",
        idempotencyKey,
        seen: false
      };
    }

    if (body.byteLength === 0) {
      return {
        ok: false,
        status: statusCode >= 400 && statusCode < 500 ? "failed" : "unknown",
        reason: `empty_response_http_${statusCode}`,
        idempotencyKey,
        seen: false
      };
    }

    const data = parseJsonObject(body);
    if (data === null) {
      return {
        ok: false,
        status: statusCode >= 400 && statusCode < 500 ? "failed" : "unknown",
        reason: `invalid_response_http_${statusCode}`,
        idempotencyKey,
        seen: false
      };
    }

    const driverError =
      typeof data.error === "string" && data.error.length > 0 ? data.error : undefined;
    const seen = data.message_seen === true;

    if (statusCode === 429) {
      return {
        ok: false,
        status: "blocked",
        reason: driverError ?? "driver_rate_limited",
        idempotencyKey,
        seen
      };
    }

    if (statusCode >= 400) {
      const isAmbiguous = driverError === "ui_timeout";
      return {
        ok: false,
        status: isAmbiguous ? "unknown" : "failed",
        reason: driverError ?? `http_${statusCode}`,
        idempotencyKey,
        seen
      };
    }

    if (data.ok === true) {
      return {
        ok: true,
        status: "sent",
        idempotencyKey,
        seen
      };
    }

    return {
      ok: false,
      status: driverError === "ui_timeout" ? "unknown" : "failed",
      reason: driverError ?? "send_failed",
      idempotencyKey,
      seen
    };
  }

  public async verifySender(params: VerifySenderParams): Promise<SenderVerifyResult> {
    const payload: Record<string, unknown> = {
      group_id: params.groupId,
      display_name: params.displayName,
      avatar_sig: params.avatarSig,
      event_seq: params.eventSeq ?? null,
      dedup_key: params.dedupKey ?? null
    };
    try {
      const { statusCode, body } = await this.httpRequest(
        "POST",
        "/verify_sender",
        this.verifyTimeoutMs,
        payload
      );
      if (statusCode >= 400) {
        return {
          ok: false,
          displayName: params.displayName,
          reason: `http_${statusCode}`
        };
      }
      const data = parseJsonObject(body);
      if (data === null) {
        return {
          ok: false,
          displayName: params.displayName,
          reason: "invalid_json"
        };
      }
      return {
        ok: data.ok === true,
        wxid: typeof data.wxid === "string" && data.wxid.length > 0 ? data.wxid : undefined,
        displayName:
          typeof data.display_name === "string" ? data.display_name : params.displayName,
        reason: typeof data.error === "string" && data.error.length > 0 ? data.error : undefined
      };
    } catch (error) {
      return {
        ok: false,
        displayName: params.displayName,
        reason: isTimeoutError(error) ? "verify_timeout" : "transport_error"
      };
    }
  }

  public async getAvatar(params: GetAvatarParams): Promise<AvatarResult> {
    const payload: Record<string, unknown> = {
      group_id: params.groupId,
      display_name: params.displayName,
      avatar_sig: params.avatarSig
    };
    try {
      const { statusCode, body } = await this.httpRequest(
        "POST",
        "/get_avatar",
        this.verifyTimeoutMs,
        payload
      );
      if (statusCode >= 400) {
        return { ok: false, avatarSig: params.avatarSig, reason: `http_${statusCode}` };
      }
      const data = parseJsonObject(body);
      if (data === null) {
        return { ok: false, avatarSig: params.avatarSig, reason: "invalid_json" };
      }
      if (data.ok !== true || typeof data.image_b64 !== "string" || data.image_b64.length === 0) {
        return {
          ok: false,
          avatarSig: params.avatarSig,
          reason: typeof data.error === "string" && data.error.length > 0 ? data.error : "avatar_unavailable"
        };
      }
      const png = Buffer.from(data.image_b64, "base64");
      if (!isValidImageBuffer(png)) {
        return { ok: false, avatarSig: params.avatarSig, reason: "invalid_image_magic" };
      }
      return { ok: true, png, avatarSig: params.avatarSig };
    } catch (error) {
      return {
        ok: false,
        avatarSig: params.avatarSig,
        reason: isTimeoutError(error) ? "avatar_timeout" : "transport_error"
      };
    }
  }

  public async applySettings(): Promise<ApplySettingsResult> {
    const fallbackResults: Record<string, string> = {
      disable_msg_sound: "failed",
      disable_call_sound: "failed",
      auto_voice_to_text: "failed"
    };
    try {
      const { statusCode, body } = await this.httpRequest(
        "POST",
        "/apply_settings",
        this.settingsTimeoutMs,
        {}
      );
      const data = parseJsonObject(body);
      if (statusCode >= 400 || data === null) {
        return {
          ok: false,
          status: "failed",
          results: fallbackResults,
          reason: data && typeof data.error === "string" ? data.error : `http_${statusCode}`
        };
      }
      const results: Record<string, string> = {};
      if (isPlainRecord(data.results)) {
        for (const [k, v] of Object.entries(data.results)) {
          results[k] = String(v);
        }
      }
      const ok = data.ok === true;
      return {
        ok,
        status: ok ? "ok" : "failed",
        results,
        reason: typeof data.error === "string" && data.error.length > 0 ? data.error : undefined
      };
    } catch (error) {
      return {
        ok: false,
        status: "failed",
        results: fallbackResults,
        reason: isTimeoutError(error) ? "settings_timeout" : "transport_error"
      };
    }
  }

  public async loginQr(): Promise<LoginQrResult> {
    try {
      const { statusCode, body } = await this.httpRequest("GET", "/login_qr", this.pollTimeoutMs);
      if (
        statusCode === 200 &&
        body.byteLength >= PNG_MAGIC.byteLength &&
        body.subarray(0, PNG_MAGIC.byteLength).equals(PNG_MAGIC)
      ) {
        return { ok: true, png: body };
      }
      const data = parseJsonObject(body);
      return {
        ok: false,
        reason:
          data && typeof data.error === "string" && data.error.length > 0
            ? data.error
            : `http_${statusCode}`
      };
    } catch (error) {
      return {
        ok: false,
        reason: isTimeoutError(error) ? "login_qr_timeout" : "transport_error"
      };
    }
  }

  public async dumpA11y(): Promise<DumpA11yResult> {
    try {
      const { statusCode, body } = await this.httpRequest("GET", "/dump_a11y", this.a11yTimeoutMs);
      const data = parseJsonObject(body);
      if (statusCode >= 400 || data === null) {
        return {
          ok: false,
          epoch: this.epoch ?? undefined,
          nodeCount: 0,
          tree: null,
          reason: data && typeof data.error === "string" ? data.error : `http_${statusCode}`
        };
      }
      return {
        ok: data.ok === true,
        epoch: typeof data.epoch === "string" ? data.epoch : undefined,
        app: typeof data.app === "string" ? data.app : undefined,
        nodeCount: toNonNegativeInt(data.node_count),
        tree: data.tree ?? null,
        reason: typeof data.error === "string" && data.error.length > 0 ? data.error : undefined
      };
    } catch (error) {
      return {
        ok: false,
        epoch: this.epoch ?? undefined,
        nodeCount: 0,
        tree: null,
        reason: isTimeoutError(error) ? "dump_a11y_timeout" : "transport_error"
      };
    }
  }

  public async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;
    if (this.ownsDispatcher) {
      await this.dispatcher.close();
    }
  }
}
