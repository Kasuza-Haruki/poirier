import type { BotConfig } from "../config.js";
import {
  buildThinkingPayload,
  expectedMagpieAgentName,
  isThinkingEnabledForTier,
  normalizeAsciiSessionId,
  resolveModelIdForTier,
  resolveUserAgent,
  type ClientRole,
  type LlmTier
} from "./compat.js";
import { redactSensitiveLeaks } from "./text.js";
import {
  DailyQuotaTracker,
  estimateCostUsd,
  extractUsageMetrics,
  isChinaWorkdayPeak,
  type UsageMetrics,
  type UsageSink
} from "./usage-tracker.js";

export class LlmError extends Error {
  readonly code: string;
  readonly statusCode: number | undefined;
  readonly retriable: boolean;

  constructor(
    message: string,
    opts?: {
      code?: string | undefined;
      statusCode?: number | undefined;
      retriable?: boolean | undefined;
      cause?: unknown;
    }
  ) {
    super(message, opts?.cause !== undefined ? { cause: opts.cause } : undefined);
    this.name = "LlmError";
    this.code = opts?.code ?? "llm_error";
    this.statusCode = opts?.statusCode;
    this.retriable = opts?.retriable ?? false;
  }
}

export class LlmQuotaExceededError extends LlmError {
  constructor(message = "daily_call_cap_reached") {
    super(message, { code: "daily_call_cap_reached", retriable: false });
    this.name = "LlmQuotaExceededError";
  }
}

export class LlmToolUnsupportedError extends LlmError {
  constructor(message: string, statusCode?: number) {
    super(message, { code: "tool_unsupported", statusCode, retriable: false });
    this.name = "LlmToolUnsupportedError";
  }
}

export class LlmVisionPayloadError extends LlmError {
  constructor(message: string, statusCode?: number) {
    super(message, { code: "vision_payload_rejected", statusCode, retriable: false });
    this.name = "LlmVisionPayloadError";
  }
}

export class LlmTimeoutError extends LlmError {
  constructor(message = "request_timeout", cause?: unknown) {
    super(message, { code: "timeout", retriable: true, cause });
    this.name = "LlmTimeoutError";
  }
}

export interface LlmTextPart {
  type: "text";
  text: string;
}

export interface LlmImageUrlPart {
  type: "image_url";
  image_url: {
    url: string;
    detail?: "low" | "high" | "auto" | undefined;
  };
}

export interface LlmToolCall {
  id: string;
  type: "function";
  function: {
    name: string;
    arguments: string;
  };
}

export type LlmContentPart = LlmTextPart | LlmImageUrlPart | Record<string, unknown>;

export interface LlmMessage {
  role: "system" | "user" | "assistant" | "tool";
  content: string | null | LlmContentPart[];
  tool_calls?: LlmToolCall[] | undefined;
  tool_call_id?: string | undefined;
  name?: string | undefined;
  reasoning_content?: string | undefined;
}

export interface LlmChatRequest {
  tier: LlmTier;
  messages: readonly LlmMessage[];
  model?: string | undefined;
  groupId?: string | undefined;
  maxTokens?: number | undefined;
  temperature?: number | undefined;
  timeoutMs?: number | undefined;
  responseFormat?: Record<string, unknown> | undefined;
  tools?: readonly Record<string, unknown>[] | undefined;
  toolChoice?: string | Record<string, unknown> | undefined;
  /** Override tier default thinking toggle. */
  thinking?: boolean | undefined;
  /** Sticky session key mapped to prompt_cache_key and session affinity headers. */
  sessionId?: string | undefined;
  /** Override client shadow flag for this call (defaults to client setting). */
  shadow?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface LlmChatResult {
  content: string;
  reasoningContent?: string | undefined;
  toolCalls: LlmToolCall[];
  finishReason?: string | undefined;
  model: string;
  usage: UsageMetrics;
  costUsd: number;
  latencyMs: number;
}

export type LlmStreamChunk =
  | { type: "text_delta"; delta: string }
  | { type: "reasoning_delta"; delta: string };

export interface MagpieLlmClientOptions {
  config: BotConfig;
  role?: ClientRole | undefined;
  shadow?: boolean | undefined;
  apiKey?: string | undefined;
  fetchFn?: typeof globalThis.fetch | undefined;
  usageSink?: UsageSink | undefined;
  quotaTracker?: DailyQuotaTracker | undefined;
  /** Clock returning Unix epoch milliseconds (e.g. `Date.now`), NOT seconds. */
  clock?: (() => number) | undefined;
  tz?: string | undefined;
}

const ZERO_USAGE: UsageMetrics = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0
};

/** Detect whether any message carries an image content part. */
export function hasImagePayload(messages: readonly LlmMessage[]): boolean {
  for (const msg of messages) {
    if (!Array.isArray(msg.content)) {
      continue;
    }
    for (const part of msg.content) {
      if (typeof part !== "object" || part === null) {
        continue;
      }
      const partType = (part as { type?: unknown }).type;
      if (partType === "image_url" || partType === "image") {
        return true;
      }
    }
  }
  return false;
}

/**
 * Normalize assistant messages so `content` is `""` instead of `null`/`undefined`
 * when `requiresNonNullAssistantContent` is enabled. Never mutates caller input.
 */
export function normalizeMessages(
  messages: readonly LlmMessage[],
  compat: Pick<BotConfig["llm"]["compat"], "requiresNonNullAssistantContent">
): LlmMessage[] {
  if (!compat.requiresNonNullAssistantContent) {
    return [...messages];
  }
  return messages.map((msg) => {
    if (msg.role === "assistant" && (msg.content === null || msg.content === undefined)) {
      return { ...msg, content: "" };
    }
    return msg;
  });
}

function classifyHttpError(
  status: number,
  bodyText: string,
  hasTools: boolean,
  hasImages: boolean
): LlmError {
  const snippet = redactSensitiveLeaks(bodyText.slice(0, 200));
  const detail = `http_${status}: ${snippet}`;

  if (status >= 500) {
    return new LlmError(detail, { code: `http_${status}`, statusCode: status, retriable: true });
  }

  // Phase 0 invariant: HTTP 400/413/422 with image payload must NEVER be misclassified
  // as LlmToolUnsupportedError (would wrongly disable tools on vision payload errors).
  if (hasImages && (status === 400 || status === 413 || status === 422)) {
    return new LlmVisionPayloadError(detail, status);
  }

  if (!hasImages && hasTools && (status === 400 || status === 404 || status === 422)) {
    return new LlmToolUnsupportedError(detail, status);
  }

  return new LlmError(detail, { code: `http_${status}`, statusCode: status, retriable: false });
}

function isAbortError(error: unknown): boolean {
  return error instanceof Error && (error.name === "AbortError" || error.name === "TimeoutError");
}

function createAttemptSignal(
  timeoutMs: number,
  callerSignal?: AbortSignal
): { signal: AbortSignal; cleanup: () => void; didTimeout: () => boolean } {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new DOMException("request_timeout", "TimeoutError"));
  }, timeoutMs);

  const onCallerAbort = (): void => {
    controller.abort(callerSignal?.reason);
  };
  if (callerSignal) {
    if (callerSignal.aborted) {
      onCallerAbort();
    } else {
      callerSignal.addEventListener("abort", onCallerAbort, { once: true });
    }
  }

  return {
    signal: controller.signal,
    cleanup: () => {
      clearTimeout(timer);
      if (callerSignal) {
        callerSignal.removeEventListener("abort", onCallerAbort);
      }
    },
    didTimeout: () => timedOut
  };
}

function parseToolCalls(raw: unknown): LlmToolCall[] {
  if (!Array.isArray(raw)) {
    return [];
  }
  const out: LlmToolCall[] = [];
  for (const item of raw) {
    if (typeof item !== "object" || item === null) {
      continue;
    }
    const rec = item as Record<string, unknown>;
    const fn = typeof rec.function === "object" && rec.function !== null
      ? (rec.function as Record<string, unknown>)
      : undefined;
    const name = typeof fn?.name === "string" ? fn.name : "";
    if (!name) {
      continue;
    }
    out.push({
      id: typeof rec.id === "string" ? rec.id : "",
      type: "function",
      function: {
        name,
        arguments: typeof fn?.arguments === "string" ? fn.arguments : "{}"
      }
    });
  }
  return out;
}

interface StreamToolCallAccum {
  id: string;
  name: string;
  arguments: string;
}

/**
 * Production OpenAI-compatible client targeting Magpie with explicit tier thinking policy,
 * non-null assistant normalization, vision-safe error classification, single transient retry,
 * and automatic usage/cost recording.
 */
export class MagpieLlmClient {
  private readonly config: BotConfig;
  private readonly role: ClientRole;
  private readonly defaultShadow: boolean;
  private readonly apiKey: string;
  private readonly fetchFn: typeof globalThis.fetch;
  private readonly usageSink: UsageSink | undefined;
  private readonly quotaTracker: DailyQuotaTracker;
  private readonly clock: () => number;
  private readonly tz: string;
  private readonly userAgent: string;
  private readonly agentName: string;

  constructor(opts: MagpieLlmClientOptions) {
    this.config = opts.config;
    this.role = opts.role ?? "live";
    this.defaultShadow = opts.shadow ?? this.role === "shadow";
    this.apiKey =
      opts.apiKey !== undefined
        ? opts.apiKey
        : (process.env[opts.config.llm.api_key_env] ?? "");
    this.fetchFn = opts.fetchFn ?? globalThis.fetch;
    this.usageSink = opts.usageSink;
    this.clock = opts.clock ?? Date.now;
    this.tz = opts.tz ?? opts.config.limits.timezone;
    this.quotaTracker =
      opts.quotaTracker ??
      new DailyQuotaTracker(opts.config.llm.daily_call_cap, {
        tz: this.tz,
        clock: this.clock
      });
    this.userAgent = resolveUserAgent(this.role, opts.config.llm);
    this.agentName = expectedMagpieAgentName(this.userAgent);
  }

  getQuotaTracker(): DailyQuotaTracker {
    return this.quotaTracker;
  }

  private buildRequest(request: LlmChatRequest, stream: boolean): {
    url: string;
    headers: Record<string, string>;
    body: Record<string, unknown>;
    model: string;
    thinkingEnabled: boolean;
    hasImages: boolean;
    hasTools: boolean;
    timeoutMs: number;
    shadow: boolean;
  } {
    const compat = this.config.llm.compat;
    const model = request.model ?? resolveModelIdForTier(this.config.llm, request.tier);
    const thinkingEnabled =
      request.thinking ?? isThinkingEnabledForTier(this.config.llm, request.tier);
    const normalized = normalizeMessages(request.messages, compat);
    const hasImages = hasImagePayload(normalized);
    const hasTools = Array.isArray(request.tools) && request.tools.length > 0;
    const shadow = request.shadow ?? this.defaultShadow;

    const url = `${this.config.llm.base_url.replace(/\/+$/, "")}/chat/completions`;
    const headers: Record<string, string> = {
      "Content-Type": "application/json",
      "User-Agent": this.userAgent
    };
    if (this.apiKey) {
      headers.Authorization = `Bearer ${this.apiKey}`;
    }
    const safeSessionId = request.sessionId
      ? normalizeAsciiSessionId(request.sessionId)
      : undefined;
    if (
      safeSessionId &&
      compat.sendSessionAffinityHeaders &&
      compat.sessionAffinityFormat === "openai"
    ) {
      headers["x-session-id"] = safeSessionId;
      headers["x-prompt-cache-key"] = safeSessionId;
    }

    const maxTokensField = compat.maxTokensField;
    const maxTokensValue = request.maxTokens ?? (request.tier === "ocr" ? this.config.vision.ocr_max_tokens : 2048);

    const body: Record<string, unknown> = {
      model,
      messages: normalized,
      [maxTokensField]: maxTokensValue,
      temperature: request.temperature ?? 0.3,
      stream,
      ...buildThinkingPayload(thinkingEnabled)
    };
    if (stream && compat.supportsUsageInStreaming) {
      body.stream_options = { include_usage: true };
    }
    if (request.responseFormat !== undefined) {
      body.response_format = request.responseFormat;
    }
    if (request.tools !== undefined) {
      body.tools = request.tools;
    }
    if (request.toolChoice !== undefined) {
      body.tool_choice = request.toolChoice;
    }
    if (safeSessionId && compat.promptCacheKeyMode === "enabled") {
      body.prompt_cache_key = safeSessionId;
    }

    const timeoutMs = request.timeoutMs ?? this.config.llm.timeout_sec * 1000;
    return { url, headers, body, model, thinkingEnabled, hasImages, hasTools, timeoutMs, shadow };
  }

  private recordUsage(params: {
    tsMs: number;
    tier: LlmTier;
    model: string;
    groupId?: string | undefined;
    shadow: boolean;
    latencyMs: number;
    ok: boolean;
    errorCode?: string | undefined;
    metrics: UsageMetrics;
    thinkingEnabled: boolean;
    hasImages: boolean;
  }): number {
    const isPeak = isChinaWorkdayPeak(params.tsMs, this.tz);
    const costUsd = estimateCostUsd(
      params.metrics,
      this.config.llm.fallback_pricing,
      params.tsMs,
      this.tz
    );
    this.usageSink?.record({
      tsMs: params.tsMs,
      tier: params.tier,
      model: params.model,
      userAgent: this.userAgent,
      agent: this.agentName,
      groupId: params.groupId,
      shadow: params.shadow,
      latencyMs: params.latencyMs,
      ok: params.ok,
      errorCode: params.errorCode,
      metrics: params.metrics,
      costUsd,
      isPeak,
      thinkingEnabled: params.thinkingEnabled,
      hasImages: params.hasImages
    });
    return costUsd;
  }

  private async fetchWithRetry(
    prepared: ReturnType<MagpieLlmClient["buildRequest"]>,
    callerSignal?: AbortSignal
  ): Promise<{ resp: Response; attemptSignal: ReturnType<typeof createAttemptSignal> }> {
    let lastError: LlmError | undefined;
    const bodyJson = JSON.stringify(prepared.body);

    for (let attempt = 0; attempt < 2; attempt += 1) {
      const attemptSignal = createAttemptSignal(prepared.timeoutMs, callerSignal);
      let handedOff = false;
      try {
        const resp = await this.fetchFn(prepared.url, {
          method: "POST",
          headers: prepared.headers,
          body: bodyJson,
          signal: attemptSignal.signal
        });

        if (resp.ok) {
          handedOff = true;
          return { resp, attemptSignal };
        }

        const errText = await resp.text().catch(() => "");
        const classified = classifyHttpError(
          resp.status,
          errText,
          prepared.hasTools,
          prepared.hasImages
        );
        if (classified.retriable && attempt === 0 && !callerSignal?.aborted) {
          lastError = classified;
          continue;
        }
        throw classified;
      } catch (error) {
        if (error instanceof LlmError) {
          throw error;
        }
        if (callerSignal?.aborted) {
          throw new LlmError("aborted", { code: "aborted", retriable: false, cause: error });
        }
        const wrapped = attemptSignal.didTimeout() || isAbortError(error)
          ? new LlmTimeoutError("request_timeout", error)
          : new LlmError(`transport_error: ${error instanceof Error ? error.message : String(error)}`, {
              code: "transport_error",
              retriable: true,
              cause: error
            });
        lastError = wrapped;
        if (attempt === 0) {
          continue;
        }
        throw wrapped;
      } finally {
        if (!handedOff) {
          attemptSignal.cleanup();
        }
      }
    }

    throw lastError ?? new LlmError("unknown_error");
  }

  private raceWithAbort<T>(
    promise: Promise<T>,
    attemptSignal: ReturnType<typeof createAttemptSignal>,
    callerSignal: AbortSignal | undefined,
    onAbort?: () => void
  ): Promise<T> {
    const buildAbortErr = (): LlmError => {
      if (callerSignal?.aborted) {
        return new LlmError("aborted", { code: "aborted", retriable: false });
      }
      return new LlmTimeoutError("request_timeout");
    };

    if (attemptSignal.signal.aborted) {
      onAbort?.();
      promise.catch(() => {});
      return Promise.reject(buildAbortErr());
    }

    return new Promise<T>((resolve, reject) => {
      let settled = false;
      const handleAbort = (): void => {
        if (settled) {
          return;
        }
        settled = true;
        attemptSignal.signal.removeEventListener("abort", handleAbort);
        onAbort?.();
        reject(buildAbortErr());
      };

      attemptSignal.signal.addEventListener("abort", handleAbort, { once: true });
      promise.then(
        (value) => {
          if (settled) {
            return;
          }
          settled = true;
          attemptSignal.signal.removeEventListener("abort", handleAbort);
          resolve(value);
        },
        (error: unknown) => {
          if (settled) {
            return;
          }
          settled = true;
          attemptSignal.signal.removeEventListener("abort", handleAbort);
          if (attemptSignal.signal.aborted) {
            reject(
              callerSignal?.aborted
                ? new LlmError("aborted", { code: "aborted", retriable: false, cause: error })
                : new LlmTimeoutError("request_timeout", error)
            );
            return;
          }
          reject(error);
        }
      );
    });
  }

  /** Send a non-streaming chat completion request with tier thinking policy and usage logging. */
  async chat(request: LlmChatRequest): Promise<LlmChatResult> {
    const prepared = this.buildRequest(request, false);
    if (!this.quotaTracker.tryConsume(prepared.shadow)) {
      throw new LlmQuotaExceededError();
    }

    const startedMs = this.clock();
    let attemptSignal: ReturnType<typeof createAttemptSignal> | undefined;
    try {
      const fetched = await this.fetchWithRetry(prepared, request.signal);
      attemptSignal = fetched.attemptSignal;
      const resp = fetched.resp;

      let data: unknown;
      let bodyReader: ReadableStreamDefaultReader<Uint8Array> | undefined;
      try {
        if (!resp.body) {
          throw new LlmError("bad_response: empty body", { code: "bad_response" });
        }
        bodyReader = resp.body.getReader();
        const activeReader = bodyReader;
        const decoder = new TextDecoder();
        let rawText = "";
        while (true) {
          const { done, value } = await this.raceWithAbort(
            activeReader.read(),
            attemptSignal,
            request.signal,
            () => {
              void activeReader.cancel().catch(() => {});
            }
          );
          if (done) {
            break;
          }
          rawText += decoder.decode(value, { stream: true });
        }
        rawText += decoder.decode();
        data = JSON.parse(rawText);
      } catch (error) {
        if (bodyReader) {
          await bodyReader.cancel().catch(() => {});
        }
        if (error instanceof LlmError) {
          throw error;
        }
        if (request.signal?.aborted) {
          throw new LlmError("aborted", { code: "aborted", retriable: false, cause: error });
        }
        if (attemptSignal.didTimeout() || isAbortError(error)) {
          throw new LlmTimeoutError("request_timeout", error);
        }
        throw new LlmError("bad_response: invalid JSON", { code: "bad_response", cause: error });
      } finally {
        if (bodyReader) {
          try {
            bodyReader.releaseLock();
          } catch {
            // Lock may already be released by canceled stream.
          }
        }
      }
      if (typeof data !== "object" || data === null) {
        throw new LlmError("bad_response: root not object", { code: "bad_response" });
      }
      const root = data as Record<string, unknown>;
      const choices = root.choices;
      if (!Array.isArray(choices) || choices.length === 0) {
        throw new LlmError("bad_response: missing choices", { code: "bad_response" });
      }
      const firstChoice = choices[0];
      if (typeof firstChoice !== "object" || firstChoice === null) {
        throw new LlmError("bad_response: invalid choice", { code: "bad_response" });
      }
      const choiceRec = firstChoice as Record<string, unknown>;
      const message = choiceRec.message;
      if (typeof message !== "object" || message === null) {
        throw new LlmError("bad_response: message not object", { code: "bad_response" });
      }
      const msgRec = message as Record<string, unknown>;
      const content = typeof msgRec.content === "string" ? msgRec.content.trim() : "";
      const reasoningContent =
        typeof msgRec.reasoning_content === "string" ? msgRec.reasoning_content : undefined;
      const toolCalls = parseToolCalls(msgRec.tool_calls);
      const finishReason =
        typeof choiceRec.finish_reason === "string" ? choiceRec.finish_reason : undefined;
      const metrics = extractUsageMetrics(root.usage);
      const latencyMs = Math.max(0, this.clock() - startedMs);
      const costUsd = this.recordUsage({
        tsMs: startedMs,
        tier: request.tier,
        model: prepared.model,
        groupId: request.groupId,
        shadow: prepared.shadow,
        latencyMs,
        ok: true,
        metrics,
        thinkingEnabled: prepared.thinkingEnabled,
        hasImages: prepared.hasImages
      });

      return {
        content,
        reasoningContent,
        toolCalls,
        finishReason,
        model: prepared.model,
        usage: metrics,
        costUsd,
        latencyMs
      };
    } catch (error) {
      const err =
        error instanceof LlmError
          ? error
          : new LlmError(error instanceof Error ? error.message : String(error), { cause: error });
      this.recordUsage({
        tsMs: startedMs,
        tier: request.tier,
        model: prepared.model,
        groupId: request.groupId,
        shadow: prepared.shadow,
        latencyMs: Math.max(0, this.clock() - startedMs),
        ok: false,
        errorCode: err.code,
        metrics: ZERO_USAGE,
        thinkingEnabled: prepared.thinkingEnabled,
        hasImages: prepared.hasImages
      });
      throw err;
    } finally {
      attemptSignal?.cleanup();
    }
  }

  /** Stream a chat completion via SSE, yielding deltas and returning aggregated result. */
  async *chatStream(
    request: LlmChatRequest
  ): AsyncGenerator<LlmStreamChunk, LlmChatResult, void> {
    const prepared = this.buildRequest(request, true);
    if (!this.quotaTracker.tryConsume(prepared.shadow)) {
      throw new LlmQuotaExceededError();
    }

    const startedMs = this.clock();
    let content = "";
    let reasoningContent = "";
    let finishReason: string | undefined;
    let rawUsage: unknown;
    const toolAccums = new Map<number, StreamToolCallAccum>();
    let attemptSignal: ReturnType<typeof createAttemptSignal> | undefined;
    let reader: ReadableStreamDefaultReader<Uint8Array> | undefined;
    let completed = false;
    let usageRecorded = false;

    const currentMetrics = (): UsageMetrics =>
      rawUsage !== undefined ? extractUsageMetrics(rawUsage) : ZERO_USAGE;

    const recordOnce = (ok: boolean, errorCode?: string): number => {
      if (usageRecorded) {
        return 0;
      }
      usageRecorded = true;
      return this.recordUsage({
        tsMs: startedMs,
        tier: request.tier,
        model: prepared.model,
        groupId: request.groupId,
        shadow: prepared.shadow,
        latencyMs: Math.max(0, this.clock() - startedMs),
        ok,
        errorCode,
        metrics: currentMetrics(),
        thinkingEnabled: prepared.thinkingEnabled,
        hasImages: prepared.hasImages
      });
    };

    try {
      const fetched = await this.fetchWithRetry(prepared, request.signal);
      attemptSignal = fetched.attemptSignal;
      const resp = fetched.resp;
      if (!resp.body) {
        throw new LlmError("bad_response: empty stream body", { code: "bad_response" });
      }

      reader = resp.body.getReader();
      const activeReader = reader;
      const activeSignal = attemptSignal;
      const decoder = new TextDecoder();
      let buffer = "";

      const processLine = (line: string): LlmStreamChunk[] => {
        const trimmed = line.trim();
        if (!trimmed.startsWith("data:")) {
          return [];
        }
        const payload = trimmed.slice(5).trim();
        if (!payload || payload === "[DONE]") {
          return [];
        }
        let parsed: unknown;
        try {
          parsed = JSON.parse(payload);
        } catch {
          return [];
        }
        if (typeof parsed !== "object" || parsed === null) {
          return [];
        }
        const chunk = parsed as Record<string, unknown>;
        if (chunk.usage !== undefined && chunk.usage !== null) {
          rawUsage = chunk.usage;
        }
        if (chunk.error !== undefined && chunk.error !== null) {
          const rawErr = chunk.error;
          let errMessage = "stream_error";
          let errCode = "stream_error";
          let statusCode: number | undefined;
          if (typeof rawErr === "string") {
            errMessage = rawErr;
          } else if (typeof rawErr === "object") {
            const errRec = rawErr as Record<string, unknown>;
            if (typeof errRec.message === "string" && errRec.message.length > 0) {
              errMessage = errRec.message;
            } else {
              errMessage = JSON.stringify(rawErr);
            }
            if (typeof errRec.code === "string" && errRec.code.length > 0) {
              errCode = errRec.code;
            } else if (typeof errRec.code === "number" && Number.isInteger(errRec.code) && errRec.code >= 100 && errRec.code < 600) {
              statusCode = errRec.code;
            }
            if (typeof errRec.status === "number" && Number.isInteger(errRec.status) && errRec.status >= 100 && errRec.status < 600) {
              statusCode = errRec.status;
            }
          }
          throw new LlmError(redactSensitiveLeaks(errMessage.slice(0, 200)), {
            code: errCode,
            statusCode,
            retriable: false
          });
        }
        const choices = chunk.choices;
        if (!Array.isArray(choices) || choices.length === 0) {
          return [];
        }
        const first = choices[0];
        if (typeof first !== "object" || first === null) {
          return [];
        }
        const choiceRec = first as Record<string, unknown>;
        if (typeof choiceRec.finish_reason === "string") {
          finishReason = choiceRec.finish_reason;
        }
        const delta = choiceRec.delta;
        if (typeof delta !== "object" || delta === null) {
          return [];
        }
        const deltaRec = delta as Record<string, unknown>;
        const emitted: LlmStreamChunk[] = [];
        if (typeof deltaRec.reasoning_content === "string" && deltaRec.reasoning_content.length > 0) {
          reasoningContent += deltaRec.reasoning_content;
          emitted.push({ type: "reasoning_delta", delta: deltaRec.reasoning_content });
        }
        if (typeof deltaRec.content === "string" && deltaRec.content.length > 0) {
          content += deltaRec.content;
          emitted.push({ type: "text_delta", delta: deltaRec.content });
        }
        if (Array.isArray(deltaRec.tool_calls)) {
          for (const rawTc of deltaRec.tool_calls) {
            if (typeof rawTc !== "object" || rawTc === null) {
              continue;
            }
            const tcRec = rawTc as Record<string, unknown>;
            const index = typeof tcRec.index === "number" ? tcRec.index : 0;
            const prev = toolAccums.get(index) ?? { id: "", name: "", arguments: "" };
            if (typeof tcRec.id === "string") {
              prev.id = tcRec.id;
            }
            const fn = typeof tcRec.function === "object" && tcRec.function !== null
              ? (tcRec.function as Record<string, unknown>)
              : undefined;
            if (typeof fn?.name === "string") {
              prev.name += fn.name;
            }
            if (typeof fn?.arguments === "string") {
              prev.arguments += fn.arguments;
            }
            toolAccums.set(index, prev);
          }
        }
        return emitted;
      };

      while (true) {
        const { done, value } = await this.raceWithAbort(
          activeReader.read(),
          activeSignal,
          request.signal,
          () => {
            void activeReader.cancel().catch(() => {});
          }
        );
        if (done) {
          break;
        }
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split(/\r?\n/);
        buffer = lines.pop() ?? "";
        for (const line of lines) {
          for (const event of processLine(line)) {
            yield event;
          }
        }
      }

      buffer += decoder.decode();
      if (buffer.trim().length > 0) {
        for (const line of buffer.split(/\r?\n/)) {
          if (line.trim().length > 0) {
            for (const event of processLine(line)) {
              yield event;
            }
          }
        }
      }

      if (
        !finishReason &&
        content.length === 0 &&
        reasoningContent.length === 0 &&
        toolAccums.size === 0
      ) {
        throw new LlmError("bad_response: empty stream without finish_reason", {
          code: "bad_response"
        });
      }

      const toolCalls: LlmToolCall[] = [...toolAccums.entries()]
        .sort(([a], [b]) => a - b)
        .map(([, acc]) => ({
          id: acc.id,
          type: "function",
          function: {
            name: acc.name,
            arguments: acc.arguments || "{}"
          }
        }));

      const metrics = currentMetrics();
      const latencyMs = Math.max(0, this.clock() - startedMs);
      const costUsd = recordOnce(true);
      completed = true;

      return {
        content: content.trim(),
        reasoningContent: reasoningContent || undefined,
        toolCalls,
        finishReason,
        model: prepared.model,
        usage: metrics,
        costUsd,
        latencyMs
      };
    } catch (error) {
      const err =
        error instanceof LlmError
          ? error
          : new LlmError(error instanceof Error ? error.message : String(error), { cause: error });
      recordOnce(false, err.code);
      throw err;
    } finally {
      if (!completed && reader) {
        await reader.cancel().catch(() => {});
        try {
          reader.releaseLock();
        } catch {
          // Lock may already be released by canceled stream.
        }
      } else if (reader) {
        try {
          reader.releaseLock();
        } catch {
          // Ignore already-released lock.
        }
      }
      attemptSignal?.cleanup();
      if (!usageRecorded) {
        recordOnce(false, "consumer_aborted");
      }
    }
  }
}
