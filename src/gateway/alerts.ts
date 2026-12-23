import { performance } from "node:perf_hooks";

export const DEFAULT_ALERT_THROTTLE_SEC = 300;
export const DEFAULT_RISK_ALERT_THROTTLE_SEC = 60;
export const DEFAULT_ALERT_TIMEOUT_MS = 10_000;
const ALERT_HISTORY_MAX = 200;

export interface AlertResult {
  readonly sent: boolean;
  readonly throttled: boolean;
  readonly error?: string | undefined;
}

export interface AlertHistoryEntry {
  readonly title: string;
  readonly body: string;
  readonly hasImage: boolean;
  readonly imageDelivered: boolean;
  readonly ts: number;
  readonly error: string | null;
}

export interface AlertSendOptions {
  readonly imagePng?: Buffer | undefined;
  readonly now?: number | undefined;
}

export type AlertFetchLike = (
  input: string,
  init?: RequestInit
) => Promise<{ ok: boolean; status: number; body?: { cancel?: () => Promise<unknown> } | null }>;

export interface AlertLogger {
  warn(message: string): void;
}

export interface AlertManagerOptions {
  readonly webhookUrl?: string | null | undefined;
  readonly throttleSec?: number | undefined;
  readonly riskThrottleSec?: number | undefined;
  readonly timeoutMs?: number | undefined;
  /** Monotonic clock returning seconds. Defaults to performance.now() / 1000. */
  readonly clock?: (() => number) | undefined;
  readonly fetchFn?: AlertFetchLike | undefined;
  readonly feishuUpload?: ((png: Buffer) => Promise<string>) | undefined;
  readonly logger?: AlertLogger | undefined;
}

interface TextPayload {
  msg_type: "text";
  content: { text: string };
  image_base64?: string;
  image_mime?: "image/png";
}

interface ImagePayload {
  msg_type: "image";
  content: { image_key: string };
}

const FEISHU_HOOK_TOKEN_RE = /(\/open-apis\/bot\/(?:v\d+\/)?hook\/)[^\s/?#"']+/gi;
const URL_WITH_QUERY_RE = /https?:\/\/[^\s"'<>]+/gi;

export function isFeishuWebhook(url: string | null | undefined): boolean {
  const low = (url ?? "").toLowerCase();
  return (
    low.includes("open.feishu.cn") ||
    low.includes("open.larksuite.com") ||
    low.includes("/open-apis/bot/")
  );
}

function redactWebhookSecrets(message: string, webhookUrl: string | null): string {
  let sanitized = message;
  if (webhookUrl && webhookUrl.length > 0) {
    sanitized = sanitized.replaceAll(webhookUrl, "[redacted-webhook]");
    try {
      const parsed = new URL(webhookUrl);
      if (parsed.pathname && parsed.pathname.length > 1) {
        sanitized = sanitized.replaceAll(parsed.pathname, "/[redacted-path]");
      }
      if (parsed.search && parsed.search.length > 1) {
        sanitized = sanitized.replaceAll(parsed.search, "?[redacted]");
      }
    } catch {
      // Malformed URL already replaced literally above.
    }
  }
  sanitized = sanitized.replace(FEISHU_HOOK_TOKEN_RE, "$1[redacted]");
  sanitized = sanitized.replace(URL_WITH_QUERY_RE, "[redacted-url]");
  return sanitized;
}

function formatError(err: unknown, webhookUrl: string | null): string {
  if (err instanceof Error) {
    if (err.name === "AbortError") {
      return "timeout";
    }
    return redactWebhookSecrets(err.message || err.name, webhookUrl);
  }
  return redactWebhookSecrets(String(err), webhookUrl);
}

/**
 * Throttled webhook alert manager for Feishu bots and structured receivers.
 *
 * - Updates throttle timestamps only after confirmed HTTP 2xx delivery.
 * - Enforces a 10s request timeout by default.
 * - Never logs webhook URLs, tokens, or query parameters.
 */
export class AlertManager {
  readonly throttleSec: number;
  readonly riskThrottleSec: number;
  readonly timeoutMs: number;
  readonly clock: () => number;

  lastSent: number | null = null;
  readonly lastSentByKey = new Map<string, number>();
  readonly history: AlertHistoryEntry[] = [];

  private readonly webhookUrl: string | null;
  private readonly fetchFn: AlertFetchLike;
  private readonly feishuUpload: ((png: Buffer) => Promise<string>) | undefined;
  private readonly logger: AlertLogger;

  constructor(options: AlertManagerOptions = {}) {
    const trimmed = options.webhookUrl?.trim();
    this.webhookUrl = trimmed && trimmed.length > 0 ? trimmed : null;
    this.throttleSec = options.throttleSec ?? DEFAULT_ALERT_THROTTLE_SEC;
    this.riskThrottleSec = options.riskThrottleSec ?? DEFAULT_RISK_ALERT_THROTTLE_SEC;
    this.timeoutMs = options.timeoutMs ?? DEFAULT_ALERT_TIMEOUT_MS;
    this.clock = options.clock ?? (() => performance.now() / 1000);
    this.fetchFn = options.fetchFn ?? ((input, init) => globalThis.fetch(input, init));
    this.feishuUpload = options.feishuUpload;
    this.logger = options.logger ?? {
      warn(message: string): void {
        console.warn(message);
      }
    };
  }

  private throttleFor(title: string): number {
    return title.startsWith("risk:") ? this.riskThrottleSec : this.throttleSec;
  }

  private buildTextPayload(title: string, body: string, imagePng?: Buffer): TextPayload {
    const feishu = isFeishuWebhook(this.webhookUrl);
    const baseText = `[${title}] ${body}`;
    if (!imagePng) {
      return { msg_type: "text", content: { text: baseText } };
    }
    if (feishu) {
      const text =
        this.feishuUpload === undefined
          ? `${baseText}（检测到登录二维码图片，但当前 Feishu Webhook 未配置图片上传，请查看 bot 日志或配置结构化接收器）`
          : baseText;
      return { msg_type: "text", content: { text } };
    }
    return {
      msg_type: "text",
      content: { text: baseText },
      image_base64: imagePng.toString("base64"),
      image_mime: "image/png"
    };
  }

  private recordHistory(entry: AlertHistoryEntry): void {
    this.history.push(entry);
    if (this.history.length > ALERT_HISTORY_MAX) {
      this.history.splice(0, this.history.length - ALERT_HISTORY_MAX);
    }
  }

  private async postJson(url: string, payload: TextPayload | ImagePayload): Promise<void> {
    const controller = new AbortController();
    const timer = setTimeout(() => {
      controller.abort();
    }, this.timeoutMs);
    if (typeof timer.unref === "function") {
      timer.unref();
    }
    try {
      const resp = await this.fetchFn(url, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify(payload),
        signal: controller.signal
      });
      if (!resp.ok) {
        if (typeof resp.body?.cancel === "function") {
          void resp.body.cancel().catch(() => undefined);
        }
        throw new Error(`http_${resp.status}`);
      }
      if (typeof resp.body?.cancel === "function") {
        void resp.body.cancel().catch(() => undefined);
      }
    } finally {
      clearTimeout(timer);
    }
  }

  async send(title: string, body: string, options: AlertSendOptions = {}): Promise<AlertResult> {
    const now = options.now === undefined ? this.clock() : options.now;
    const last = this.lastSentByKey.get(title);
    if (last !== undefined && now - last < this.throttleFor(title)) {
      return { sent: false, throttled: true };
    }
    if (this.webhookUrl === null) {
      return { sent: false, throttled: false, error: "no_webhook" };
    }

    const imagePng = options.imagePng;
    const feishu = isFeishuWebhook(this.webhookUrl);
    let imageDelivered = imagePng !== undefined && !feishu;
    const payload = this.buildTextPayload(title, body, imagePng);

    try {
      await this.postJson(this.webhookUrl, payload);
      if (imagePng && feishu && this.feishuUpload !== undefined) {
        const imageKey = await this.feishuUpload(imagePng);
        const imagePayload: ImagePayload = {
          msg_type: "image",
          content: { image_key: imageKey }
        };
        await this.postJson(this.webhookUrl, imagePayload);
        imageDelivered = true;
      }
    } catch (err) {
      const error = formatError(err, this.webhookUrl);
      this.logger.warn(`alert delivery failed (title=${title}, reason=${error})`);
      this.recordHistory({
        title,
        body,
        hasImage: imagePng !== undefined,
        imageDelivered: false,
        ts: now,
        error
      });
      return { sent: false, throttled: false, error };
    }

    this.lastSent = now;
    this.lastSentByKey.set(title, now);
    this.recordHistory({
      title,
      body,
      hasImage: imagePng !== undefined,
      imageDelivered,
      ts: now,
      error: null
    });
    return { sent: true, throttled: false };
  }
}
