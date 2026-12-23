import { randomBytes, timingSafeEqual } from "node:crypto";
import { chmodSync, mkdirSync, unlinkSync } from "node:fs";
import {
  createServer,
  type IncomingMessage,
  type Server,
  type ServerResponse
} from "node:http";
import { dirname, join } from "node:path";
import type { BotConfig } from "../config.js";
import { expectedMagpieAgentName } from "../llm/compat.js";
import { redactSensitiveLeaks } from "../llm/text.js";
import {
  DailyQuotaTracker,
  estimateCostUsd,
  extractUsageMetrics,
  isChinaWorkdayPeak,
  type UsageMetrics,
  type UsageSink
} from "../llm/usage-tracker.js";

const DEFAULT_MAX_BODY_BYTES = 2 * 1024 * 1024;
const CHAT_COMPLETIONS_ROUTE = "/v1/chat/completions";
const WEB_SEARCH_ROUTE = "/mcp/magpie/web-search";
const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/;
const ENCODED_TRAVERSAL_RE = /%2e|%2f|%5c/i;

const ZERO_USAGE: UsageMetrics = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0
};

export interface SwarmProxyUsage {
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  cacheReadTokens: number;
  cacheWriteTokens: number;
  reasoningTokens: number;
  costUsd: number;
}

export interface SwarmUdsProxyOptions {
  config: BotConfig;
  jobId: string;
  socketPath?: string | undefined;
  token?: string | undefined;
  apiKey?: string | undefined;
  quotaTracker?: DailyQuotaTracker | undefined;
  usageSink?: UsageSink | undefined;
  fetchFn?: typeof globalThis.fetch | undefined;
  allowWebSearch?: boolean | undefined;
  shadow?: boolean | undefined;
  maxLlmCalls?: number | undefined;
  maxInputTokens?: number | undefined;
  maxBodyBytes?: number | undefined;
  groupId?: string | undefined;
  clock?: (() => number) | undefined;
  tz?: string | undefined;
  onBudgetExceeded?: ((reason: string) => void) | undefined;
}

function sanitizeIdForSocket(id: string): string {
  const cleaned = id.replace(/[^a-zA-Z0-9_-]/g, "").slice(0, 24);
  return cleaned || "job";
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function sendJson(
  res: ServerResponse,
  status: number,
  body: Record<string, unknown>
): void {
  if (res.destroyed || res.writableEnded) {
    return;
  }
  const payload = JSON.stringify(body);
  if (!res.headersSent) {
    res.writeHead(status, {
      "Content-Type": "application/json",
      "Content-Length": Buffer.byteLength(payload)
    });
  }
  res.end(payload);
}

function sendError(
  res: ServerResponse,
  status: number,
  message: string,
  type = "proxy_error"
): void {
  sendJson(res, status, { error: { message, type } });
}

function isUnsafeRawUrl(rawUrl: string): boolean {
  if (!rawUrl || !rawUrl.startsWith("/")) {
    return true;
  }
  if (CONTROL_CHAR_RE.test(rawUrl)) {
    return true;
  }
  if (rawUrl.includes("..") || rawUrl.includes("\\") || rawUrl.includes("//")) {
    return true;
  }
  if (ENCODED_TRAVERSAL_RE.test(rawUrl)) {
    return true;
  }
  return false;
}

function isWindowsPipePath(socketPath: string): boolean {
  return socketPath.startsWith("\\\\.\\pipe\\");
}

function unlinkSocketIfPosix(socketPath: string): void {
  if (process.platform === "win32" || isWindowsPipePath(socketPath)) {
    return;
  }
  try {
    unlinkSync(socketPath);
  } catch {
    // Socket may not exist yet or was already removed.
  }
}

class PayloadTooLargeError extends Error {
  constructor() {
    super("payload_too_large");
    this.name = "PayloadTooLargeError";
  }
}

async function readBodyWithLimit(
  req: IncomingMessage,
  maxBytes: number
): Promise<Buffer> {
  const clHeader = req.headers["content-length"];
  if (typeof clHeader === "string") {
    const declared = Number.parseInt(clHeader, 10);
    if (Number.isFinite(declared) && declared > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError();
    }
  }

  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > maxBytes) {
      req.resume();
      throw new PayloadTooLargeError();
    }
    chunks.push(buf);
  }
  return Buffer.concat(chunks, total);
}

/**
 * Per-job UDS (POSIX `0600`) / Named Pipe (win32) proxy guarding upstream LLM & MCP access
 * for sandboxed T3 `pi` child processes. Enforces bearer auth, strict route allowlist,
 * model pinning, real-key injection, per-job call/input-token budgets, shared daily quota,
 * and `tier: "t3"` usage accounting.
 */
export class SwarmUdsProxy {
  private readonly config: BotConfig;
  private readonly _socketPath: string;
  private readonly _token: string;
  private readonly tokenBuf: Buffer;
  private readonly apiKey: string;
  private readonly quotaTracker: DailyQuotaTracker | undefined;
  private readonly usageSink: UsageSink | undefined;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly allowWebSearch: boolean;
  private readonly shadow: boolean;
  private readonly maxLlmCalls: number;
  private readonly maxInputTokens: number;
  private readonly maxBodyBytes: number;
  private readonly groupId: string | undefined;
  private readonly clock: () => number;
  private readonly tz: string;
  private readonly userAgent: string;
  private readonly agentName: string;
  private readonly onBudgetExceeded: ((reason: string) => void) | undefined;

  private server: Server | null = null;
  private started = false;
  private closed = false;
  private readonly activeUpstreams = new Set<AbortController>();

  private _budgetExceeded = false;
  private _budgetReason: string | null = null;

  private llmCalls = 0;
  private inputTokens = 0;
  private outputTokens = 0;
  private cacheReadTokens = 0;
  private cacheWriteTokens = 0;
  private reasoningTokens = 0;
  private costUsd = 0;

  constructor(options: SwarmUdsProxyOptions) {
    this.config = options.config;
    const safeId = sanitizeIdForSocket(options.jobId);
    const suffix = randomBytes(4).toString("hex");
    if (options.socketPath) {
      this._socketPath = options.socketPath;
    } else if (process.platform === "win32") {
      this._socketPath = `\\\\.\\pipe\\pi-swarm-${safeId}-${suffix}`;
    } else {
      this._socketPath = join(options.config.swarm.workDir, `proxy-${safeId}-${suffix}.sock`);
    }

    this._token = options.token ?? randomBytes(32).toString("hex");
    this.tokenBuf = Buffer.from(this._token, "utf8");
    this.apiKey =
      options.apiKey !== undefined
        ? options.apiKey
        : (process.env[options.config.llm.api_key_env] ?? "");
    this.quotaTracker = options.quotaTracker;
    this.usageSink = options.usageSink;
    this.fetchFn = options.fetchFn ?? globalThis.fetch;
    this.allowWebSearch = options.allowWebSearch ?? false;
    this.shadow = options.shadow ?? false;
    this.maxLlmCalls = options.maxLlmCalls ?? options.config.swarm.maxLlmCalls;
    this.maxInputTokens = options.maxInputTokens ?? options.config.swarm.maxInputTokens;
    this.maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
    this.groupId = options.groupId;
    this.clock = options.clock ?? Date.now;
    this.tz = options.tz ?? options.config.limits.timezone;
    this.userAgent = options.config.llm.swarm_user_agent;
    this.agentName = expectedMagpieAgentName(this.userAgent);
    this.onBudgetExceeded = options.onBudgetExceeded;
  }

  get socketPath(): string {
    return this._socketPath;
  }

  get token(): string {
    return this._token;
  }

  get budgetExceeded(): boolean {
    return this._budgetExceeded;
  }

  get budgetReason(): string | null {
    return this._budgetReason;
  }

  getUsage(): SwarmProxyUsage {
    return {
      llmCalls: this.llmCalls,
      inputTokens: this.inputTokens,
      outputTokens: this.outputTokens,
      cacheReadTokens: this.cacheReadTokens,
      cacheWriteTokens: this.cacheWriteTokens,
      reasoningTokens: this.reasoningTokens,
      costUsd: this.costUsd
    };
  }

  private get totalPromptTokens(): number {
    return this.inputTokens + this.cacheReadTokens + this.cacheWriteTokens;
  }

  private markBudgetExceeded(reason: string): void {
    const first = !this._budgetExceeded;
    this._budgetExceeded = true;
    if (this._budgetReason === null) {
      this._budgetReason = reason;
    }
    if (first && this.onBudgetExceeded) {
      this.onBudgetExceeded(reason);
    }
  }

  private redactErrorMessage(msg: string): string {
    let cleaned = msg;
    if (this.apiKey && this.apiKey.length >= 4) {
      cleaned = cleaned.replaceAll(this.apiKey, "[REDACTED]");
    }
    cleaned = cleaned.replaceAll(this._token, "[REDACTED]");
    return redactSensitiveLeaks(cleaned).slice(0, 200);
  }

  private verifyAuth(req: IncomingMessage): boolean {
    const header = req.headers.authorization;
    if (typeof header !== "string") {
      return false;
    }
    const spaceIdx = header.indexOf(" ");
    if (spaceIdx <= 0) {
      return false;
    }
    const scheme = header.slice(0, spaceIdx);
    if (scheme.toLowerCase() !== "bearer") {
      return false;
    }
    const candidate = header.slice(spaceIdx + 1);
    if (!candidate || candidate.includes(" ")) {
      return false;
    }
    const candidateBuf = Buffer.from(candidate, "utf8");
    if (candidateBuf.length !== this.tokenBuf.length) {
      return false;
    }
    return timingSafeEqual(candidateBuf, this.tokenBuf);
  }

  private recordUsage(params: {
    tsMs: number;
    latencyMs: number;
    ok: boolean;
    errorCode?: string | undefined;
    metrics: UsageMetrics;
    hasImages: boolean;
  }): void {
    const isPeak = isChinaWorkdayPeak(params.tsMs, this.tz);
    const costUsd = estimateCostUsd(
      params.metrics,
      this.config.llm.fallback_pricing,
      params.tsMs,
      this.tz
    );
    this.inputTokens += params.metrics.inputTokens;
    this.outputTokens += params.metrics.outputTokens;
    this.cacheReadTokens += params.metrics.cacheReadTokens;
    this.cacheWriteTokens += params.metrics.cacheWriteTokens;
    this.reasoningTokens += params.metrics.reasoningTokens;
    this.costUsd += costUsd;

    this.usageSink?.record({
      tsMs: params.tsMs,
      tier: "t3",
      model: this.config.llm.t3_model,
      userAgent: this.userAgent,
      agent: this.agentName,
      groupId: this.groupId,
      shadow: this.shadow,
      latencyMs: params.latencyMs,
      ok: params.ok,
      errorCode: params.errorCode,
      metrics: params.metrics,
      costUsd,
      isPeak,
      thinkingEnabled: this.config.llm.thinking.t3,
      hasImages: params.hasImages
    });
  }

  private detectImages(messages: unknown): boolean {
    if (!Array.isArray(messages)) {
      return false;
    }
    for (const msg of messages) {
      if (!isPlainObject(msg) || !Array.isArray(msg.content)) {
        continue;
      }
      for (const part of msg.content) {
        if (isPlainObject(part) && (part.type === "image_url" || part.type === "image")) {
          return true;
        }
      }
    }
    return false;
  }

  private async handleChatCompletions(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    let rawBody: Buffer;
    try {
      rawBody = await readBodyWithLimit(req, this.maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, "payload_too_large", "invalid_request_error");
        return;
      }
      sendError(res, 400, "invalid_request_body", "invalid_request_error");
      return;
    }

    let parsed: unknown;
    try {
      parsed = JSON.parse(rawBody.toString("utf8"));
    } catch {
      sendError(res, 400, "invalid_json", "invalid_request_error");
      return;
    }
    if (!isPlainObject(parsed)) {
      sendError(res, 400, "json_object_required", "invalid_request_error");
      return;
    }

    if (this.llmCalls >= this.maxLlmCalls) {
      this.markBudgetExceeded("max_llm_calls_exceeded");
      sendError(res, 429, "max_llm_calls_exceeded", "budget_exceeded");
      return;
    }
    if (this.totalPromptTokens >= this.maxInputTokens) {
      this.markBudgetExceeded("max_input_tokens_exceeded");
      sendError(res, 429, "max_input_tokens_exceeded", "budget_exceeded");
      return;
    }
    const estimatedInputTokens = Math.ceil(rawBody.byteLength / 4);
    if (this.totalPromptTokens + estimatedInputTokens > this.maxInputTokens) {
      this.markBudgetExceeded("max_input_tokens_exceeded");
      sendError(res, 429, "max_input_tokens_exceeded", "budget_exceeded");
      return;
    }
    if (this.quotaTracker && !this.quotaTracker.tryConsume(this.shadow)) {
      this.markBudgetExceeded("daily_call_cap_reached");
      sendError(res, 429, "daily_call_cap_reached", "budget_exceeded");
      return;
    }

    // Reserve call slot synchronously before awaiting upstream I/O.
    this.llmCalls += 1;

    // Pin model unconditionally regardless of what the child requested.
    const outboundPayload: Record<string, unknown> = {
      ...parsed,
      model: this.config.llm.t3_model
    };
    const isStreamRequested = outboundPayload.stream === true;
    if (isStreamRequested && this.config.llm.compat.supportsUsageInStreaming) {
      const existingOpts = isPlainObject(outboundPayload.stream_options)
        ? outboundPayload.stream_options
        : {};
      outboundPayload.stream_options = { ...existingOpts, include_usage: true };
    }

    const hasImages = this.detectImages(outboundPayload.messages);
    const upstreamUrl = `${this.config.llm.base_url.replace(/\/+$/, "")}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": this.userAgent
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }

    const controller = new AbortController();
    this.activeUpstreams.add(controller);
    const onClose = (): void => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.once("close", onClose);

    const startedMs = this.clock();
    try {
      const upstreamResp = await this.fetchFn(upstreamUrl, {
        method: "POST",
        headers,
        body: JSON.stringify(outboundPayload),
        signal: controller.signal
      });

      const contentType = upstreamResp.headers.get("content-type") ?? "";
      const isSse = contentType.toLowerCase().includes("text/event-stream");

      if (isSse && upstreamResp.body) {
        res.writeHead(upstreamResp.status, {
          "Content-Type": contentType,
          "Cache-Control": "no-cache"
        });

        const reader = upstreamResp.body.getReader();
        const decoder = new TextDecoder();
        let lineBuffer = "";
        let lastRawUsage: unknown;

        const processLine = (line: string): void => {
          const trimmed = line.trim();
          if (!trimmed.startsWith("data:")) {
            return;
          }
          const data = trimmed.slice(5).trim();
          if (!data || data === "[DONE]") {
            return;
          }
          try {
            const chunk: unknown = JSON.parse(data);
            if (isPlainObject(chunk) && chunk.usage !== undefined && chunk.usage !== null) {
              lastRawUsage = chunk.usage;
            }
          } catch {
            // Ignore malformed SSE JSON chunks while still forwarding bytes.
          }
        };

        try {
          while (true) {
            const { done, value } = await reader.read();
            if (done) {
              break;
            }
            if (!res.destroyed && !res.writableEnded) {
              res.write(value);
            }
            lineBuffer += decoder.decode(value, { stream: true });
            const lines = lineBuffer.split(/\r?\n/);
            lineBuffer = lines.pop() ?? "";
            for (const line of lines) {
              processLine(line);
            }
          }
          lineBuffer += decoder.decode();
          if (lineBuffer.trim().length > 0) {
            processLine(lineBuffer);
          }
        } finally {
          try {
            reader.releaseLock();
          } catch {
            // Stream may already be canceled.
          }
        }

        if (!res.destroyed && !res.writableEnded) {
          res.end();
        }

        const metrics = lastRawUsage !== undefined ? extractUsageMetrics(lastRawUsage) : ZERO_USAGE;
        this.recordUsage({
          tsMs: startedMs,
          latencyMs: Math.max(0, this.clock() - startedMs),
          ok: upstreamResp.ok,
          errorCode: upstreamResp.ok ? undefined : `http_${upstreamResp.status}`,
          metrics,
          hasImages
        });
        if (this.totalPromptTokens > this.maxInputTokens) {
          this.markBudgetExceeded("max_input_tokens_exceeded");
        }
        return;
      }

      const respText = await upstreamResp.text();
      let metrics = ZERO_USAGE;
      try {
        const respJson: unknown = JSON.parse(respText);
        if (isPlainObject(respJson) && respJson.usage !== undefined && respJson.usage !== null) {
          metrics = extractUsageMetrics(respJson.usage);
        }
      } catch {
        // Non-JSON upstream error body; leave metrics zeroed.
      }

      this.recordUsage({
        tsMs: startedMs,
        latencyMs: Math.max(0, this.clock() - startedMs),
        ok: upstreamResp.ok,
        errorCode: upstreamResp.ok ? undefined : `http_${upstreamResp.status}`,
        metrics,
        hasImages
      });
      if (this.totalPromptTokens > this.maxInputTokens) {
        this.markBudgetExceeded("max_input_tokens_exceeded");
      }

      const respBuf = Buffer.from(respText, "utf8");
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(upstreamResp.status, {
          "Content-Type": contentType || "application/json",
          "Content-Length": respBuf.length
        });
        res.end(respBuf);
      }
    } catch (err) {
      const detail = this.redactErrorMessage(err instanceof Error ? err.message : String(err));
      this.recordUsage({
        tsMs: startedMs,
        latencyMs: Math.max(0, this.clock() - startedMs),
        ok: false,
        errorCode: controller.signal.aborted ? "aborted" : "upstream_error",
        metrics: ZERO_USAGE,
        hasImages
      });
      if (!res.headersSent) {
        sendError(res, 502, `upstream_error: ${detail}`, "upstream_error");
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } finally {
      res.removeListener("close", onClose);
      this.activeUpstreams.delete(controller);
    }
  }

  private async handleWebSearch(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    let rawBody: Buffer;
    try {
      rawBody = await readBodyWithLimit(req, this.maxBodyBytes);
    } catch (err) {
      if (err instanceof PayloadTooLargeError) {
        sendError(res, 413, "payload_too_large", "invalid_request_error");
        return;
      }
      sendError(res, 400, "invalid_request_body", "invalid_request_error");
      return;
    }

    const controller = new AbortController();
    this.activeUpstreams.add(controller);
    const onClose = (): void => {
      if (!res.writableEnded) {
        controller.abort();
      }
    };
    res.once("close", onClose);

    try {
      const upstreamResp = await this.fetchFn(this.config.search.magpie_mcp_url, {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          "User-Agent": this.userAgent
        },
        body: new Uint8Array(rawBody),
        signal: controller.signal
      });
      const contentType = upstreamResp.headers.get("content-type") ?? "application/json";
      const respBytes = Buffer.from(await upstreamResp.arrayBuffer());
      if (!res.destroyed && !res.writableEnded) {
        res.writeHead(upstreamResp.status, {
          "Content-Type": contentType,
          "Content-Length": respBytes.length
        });
        res.end(respBytes);
      }
    } catch (err) {
      const detail = this.redactErrorMessage(err instanceof Error ? err.message : String(err));
      if (!res.headersSent) {
        sendError(res, 502, `upstream_error: ${detail}`, "upstream_error");
      } else if (!res.destroyed && !res.writableEnded) {
        res.end();
      }
    } finally {
      res.removeListener("close", onClose);
      this.activeUpstreams.delete(controller);
    }
  }

  private async handleRequest(
    req: IncomingMessage,
    res: ServerResponse
  ): Promise<void> {
    if (!this.verifyAuth(req)) {
      req.resume();
      sendError(res, 401, "unauthorized", "auth_error");
      return;
    }

    const rawUrl = req.url ?? "";
    if (isUnsafeRawUrl(rawUrl) || req.method !== "POST") {
      req.resume();
      sendError(res, 403, "forbidden", "policy_error");
      return;
    }

    if (rawUrl === CHAT_COMPLETIONS_ROUTE) {
      await this.handleChatCompletions(req, res);
      return;
    }

    if (rawUrl === WEB_SEARCH_ROUTE && this.allowWebSearch) {
      await this.handleWebSearch(req, res);
      return;
    }

    req.resume();
    sendError(res, 403, "forbidden", "policy_error");
  }

  async start(): Promise<void> {
    if (this.started) {
      return;
    }
    if (this.closed) {
      throw new Error("SwarmUdsProxy is already closed");
    }

    if (process.platform !== "win32" && !isWindowsPipePath(this._socketPath)) {
      mkdirSync(dirname(this._socketPath), { recursive: true, mode: 0o700 });
      unlinkSocketIfPosix(this._socketPath);
    }

    const server = createServer((req, res) => {
      void this.handleRequest(req, res).catch((err) => {
        const detail = this.redactErrorMessage(err instanceof Error ? err.message : String(err));
        if (!res.headersSent) {
          sendError(res, 500, `internal_error: ${detail}`, "proxy_error");
        } else if (!res.destroyed && !res.writableEnded) {
          res.end();
        }
      });
    });

    await new Promise<void>((resolve, reject) => {
      const onError = (err: Error): void => {
        server.removeListener("listening", onListening);
        reject(err);
      };
      const onListening = (): void => {
        server.removeListener("error", onError);
        resolve();
      };
      server.once("error", onError);
      server.once("listening", onListening);
      server.listen(this._socketPath);
    });

    if (process.platform !== "win32" && !isWindowsPipePath(this._socketPath)) {
      try {
        chmodSync(this._socketPath, 0o600);
      } catch (err) {
        await new Promise<void>((resolve) => server.close(() => resolve()));
        unlinkSocketIfPosix(this._socketPath);
        throw err;
      }
    }

    this.server = server;
    this.started = true;
  }

  async close(): Promise<void> {
    if (this.closed) {
      return;
    }
    this.closed = true;

    for (const controller of this.activeUpstreams) {
      controller.abort();
    }
    this.activeUpstreams.clear();

    const server = this.server;
    this.server = null;
    if (server) {
      server.closeAllConnections?.();
      await new Promise<void>((resolve) => {
        server.close(() => resolve());
      });
    }

    unlinkSocketIfPosix(this._socketPath);
  }
}
