import type { StreamFn } from "@earendil-works/pi-agent-core";
import {
  createAssistantMessageEventStream,
  type Api,
  type AssistantMessage,
  type AssistantMessageEventStream,
  type Model,
  type Models,
  type SimpleStreamOptions,
  type TranscriptContext
} from "@earendil-works/pi-ai";
import type { BotConfig } from "../config.js";
import {
  buildMagpieModels,
  expectedMagpieAgentName,
  normalizeAsciiSessionId,
  resolveUserAgent,
  type ClientRole,
  type LlmTier
} from "../llm/compat.js";
import { redactSensitiveLeaks } from "../llm/text.js";
import {
  DailyQuotaTracker,
  estimateCostUsd,
  isChinaWorkdayPeak,
  type UsageMetrics,
  type UsageSink
} from "../llm/usage-tracker.js";

export const VISION_PAYLOAD_ERROR_PREFIX = "VISION_PAYLOAD_ERROR:";

export interface MagpieStreamFnOptions {
  config: BotConfig;
  role?: ClientRole | undefined;
  tier: LlmTier;
  shadow?: boolean | undefined;
  groupId?: string | undefined;
  models?: Models | undefined;
  fetchFn?: typeof globalThis.fetch | undefined;
  usageSink?: UsageSink | undefined;
  quotaTracker?: DailyQuotaTracker | undefined;
  /** Clock returning Unix epoch milliseconds (`Date.now`), NOT seconds. */
  clockMs?: (() => number) | undefined;
  /** Return desired OpenAI `image_url.detail` (`"high"` | `"low"`) for a given URL/dataUrl. */
  getImageDetail?: ((url: string) => "high" | "low" | undefined) | undefined;
  /** Optional observer receiving the final outgoing JSON request payload after mutations. */
  onRawPayload?: ((payload: Record<string, unknown>) => void) | undefined;
  /** When returning true, forces `payload.tool_choice = "none"` while keeping tools intact. */
  forceToolChoiceNone?: (() => boolean) | undefined;
  temperature?: number | undefined;
  maxTokens?: number | undefined;
  maxRetries?: number | undefined;
  apiKey?: string | undefined;
}

const ZERO_METRICS: UsageMetrics = {
  inputTokens: 0,
  outputTokens: 0,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  reasoningTokens: 0,
  totalTokens: 0
};

function makeEmptyUsage(): AssistantMessage["usage"] {
  return {
    input: 0,
    output: 0,
    cacheRead: 0,
    cacheWrite: 0,
    totalTokens: 0,
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 }
  };
}

function makeErrorAssistantMessage(
  model: Model<Api>,
  stopReason: "error" | "aborted",
  errorMessage: string,
  timestampMs: number
): AssistantMessage {
  return {
    role: "assistant",
    content: [{ type: "text", text: "" }],
    api: model.api,
    provider: model.provider,
    model: model.id,
    usage: makeEmptyUsage(),
    stopReason,
    errorMessage,
    timestamp: timestampMs
  };
}

function emitErrorStream(
  model: Model<Api>,
  stopReason: "error" | "aborted",
  errorMessage: string,
  timestampMs: number
): AssistantMessageEventStream {
  const out = createAssistantMessageEventStream();
  const msg = makeErrorAssistantMessage(model, stopReason, errorMessage, timestampMs);
  out.push({ type: "error", reason: stopReason, error: msg });
  out.end(msg);
  return out;
}

function injectImageDetails(
  payload: unknown,
  getImageDetail?: (url: string) => "high" | "low" | undefined
): boolean {
  if (typeof payload !== "object" || payload === null || Array.isArray(payload)) {
    return false;
  }
  const messages = (payload as Record<string, unknown>).messages;
  if (!Array.isArray(messages)) {
    return false;
  }
  let sawImages = false;
  for (const msg of messages) {
    if (typeof msg !== "object" || msg === null) {
      continue;
    }
    const content = (msg as Record<string, unknown>).content;
    if (!Array.isArray(content)) {
      continue;
    }
    for (const part of content) {
      if (typeof part !== "object" || part === null) {
        continue;
      }
      const partRec = part as Record<string, unknown>;
      if (partRec.type !== "image_url") {
        continue;
      }
      const imageUrl = partRec.image_url;
      if (typeof imageUrl !== "object" || imageUrl === null) {
        continue;
      }
      const urlRec = imageUrl as Record<string, unknown>;
      if (typeof urlRec.url !== "string") {
        continue;
      }
      urlRec.detail = getImageDetail?.(urlRec.url) ?? "high";
      sawImages = true;
    }
  }
  return sawImages;
}

function bodyHasImageUrl(body: RequestInit["body"]): boolean {
  if (typeof body !== "string") {
    return false;
  }
  return body.includes('"image_url"');
}

function extractMetricsFromMessage(message: AssistantMessage): UsageMetrics {
  const usage = message.usage;
  const inputTokens = Math.max(0, usage.input);
  const outputTokens = Math.max(0, usage.output);
  const cacheReadTokens = Math.max(0, usage.cacheRead);
  const cacheWriteTokens = Math.max(0, usage.cacheWrite);
  const reasoningTokens = Math.min(outputTokens, Math.max(0, usage.reasoning ?? 0));
  const computedTotal = inputTokens + outputTokens + cacheReadTokens + cacheWriteTokens;
  return {
    inputTokens,
    outputTokens,
    cacheReadTokens,
    cacheWriteTokens,
    reasoningTokens,
    totalTokens: Math.max(computedTotal, usage.totalTokens)
  };
}

/**
 * Build a `pi-agent-core` `StreamFn` backed by `pi-ai` `Models.streamSimple` pointing at Magpie.
 *
 * Guarantees:
 * - Never throws or rejects: quota exhaustion, auth/network errors, and vision HTTP 400/413/422
 *   failures are encoded in the returned `AssistantMessageEventStream`.
 * - Injects `image_url.detail` (default `"high"`) and optional `tool_choice: "none"` in `onPayload`.
 * - Tags HTTP 400/413/422 responses containing `image_url` with `VISION_PAYLOAD_ERROR_PREFIX`.
 * - Records token usage (including `cacheRead` and `reasoning`) and 6-tier cost via `usageSink`.
 */
export function createMagpieStreamFn(options: MagpieStreamFnOptions): StreamFn {
  const role: ClientRole = options.role ?? "live";
  const shadow = options.shadow ?? role === "shadow";
  const models = options.models ?? buildMagpieModels(options.config, role);
  const baseFetch = options.fetchFn ?? globalThis.fetch;
  const clockMs = options.clockMs ?? Date.now;
  const tz = options.config.limits.timezone;
  const userAgent = resolveUserAgent(role, options.config.llm);
  const agentName = expectedMagpieAgentName(userAgent);

  return (
    model: Model<Api>,
    context: TranscriptContext,
    callOptions?: SimpleStreamOptions
  ): AssistantMessageEventStream => {
    const startedMs = clockMs();
    try {
      if (options.quotaTracker && !options.quotaTracker.tryConsume(shadow)) {
        options.usageSink?.record({
          tsMs: startedMs,
          tier: options.tier,
          model: model.id,
          userAgent,
          agent: agentName,
          groupId: options.groupId,
          shadow,
          latencyMs: 0,
          ok: false,
          errorCode: "daily_quota_exceeded",
          metrics: ZERO_METRICS,
          costUsd: 0,
          isPeak: isChinaWorkdayPeak(startedMs, tz),
          thinkingEnabled: callOptions?.reasoning !== undefined,
          hasImages: false
        });
        return emitErrorStream(model, "error", "daily_quota_exceeded", startedMs);
      }

      const thinkingEnabled = callOptions?.reasoning !== undefined;
      let payloadHasImages = false;
      let sawVisionHttpError = false;
      let visionErrorDetail = "";
      let usageRecorded = false;

      const recordUsageOnce = (
        ok: boolean,
        metrics: UsageMetrics,
        errorCode?: string
      ): void => {
        if (usageRecorded || !options.usageSink) {
          return;
        }
        usageRecorded = true;
        const latencyMs = Math.max(0, clockMs() - startedMs);
        const isPeak = isChinaWorkdayPeak(startedMs, tz);
        const costUsd = estimateCostUsd(
          metrics,
          options.config.llm.fallback_pricing,
          startedMs,
          tz
        );
        options.usageSink.record({
          tsMs: startedMs,
          tier: options.tier,
          model: model.id,
          userAgent,
          agent: agentName,
          groupId: options.groupId,
          shadow,
          latencyMs,
          ok,
          errorCode,
          metrics,
          costUsd,
          isPeak,
          thinkingEnabled,
          hasImages: payloadHasImages
        });
      };

      const wrappedFetch: typeof globalThis.fetch = async (input, init) => {
        const hasImages = payloadHasImages || bodyHasImageUrl(init?.body);
        if (hasImages) {
          payloadHasImages = true;
        }
        const resp = await baseFetch(input, init);
        if (hasImages && (resp.status === 400 || resp.status === 413 || resp.status === 422)) {
          const rawBody = await resp.text().catch(() => "");
          const snippet = redactSensitiveLeaks(rawBody.slice(0, 240));
          sawVisionHttpError = true;
          visionErrorDetail = `${VISION_PAYLOAD_ERROR_PREFIX} http_${resp.status}: ${snippet}`;
          const headers = new Headers(resp.headers);
          headers.set("content-type", "application/json");
          headers.delete("content-length");
          return new Response(
            JSON.stringify({
              error: {
                message: visionErrorDetail,
                type: "vision_payload_error",
                code: resp.status
              }
            }),
            {
              status: resp.status,
              statusText: resp.statusText,
              headers
            }
          );
        }
        return resp;
      };

      const wrappedOnPayload: SimpleStreamOptions["onPayload"] = async (payload, targetModel) => {
        let current: unknown = payload;
        if (callOptions?.onPayload) {
          const next = await callOptions.onPayload(current, targetModel);
          if (next !== undefined) {
            current = next;
          }
        }
        if (injectImageDetails(current, options.getImageDetail)) {
          payloadHasImages = true;
        }
        if (
          options.forceToolChoiceNone?.() &&
          typeof current === "object" &&
          current !== null &&
          !Array.isArray(current)
        ) {
          (current as Record<string, unknown>).tool_choice = "none";
        }
        if (
          options.onRawPayload &&
          typeof current === "object" &&
          current !== null &&
          !Array.isArray(current)
        ) {
          options.onRawPayload(current as Record<string, unknown>);
        }
        return current;
      };

      const mergedOptions: SimpleStreamOptions = {
        ...callOptions,
        fetch: wrappedFetch,
        onPayload: wrappedOnPayload,
        maxRetries: callOptions?.maxRetries ?? options.maxRetries ?? 0
      };
      if (callOptions?.sessionId !== undefined && callOptions.sessionId.length > 0) {
        mergedOptions.sessionId = normalizeAsciiSessionId(callOptions.sessionId);
      }
      if (mergedOptions.temperature === undefined && options.temperature !== undefined) {
        mergedOptions.temperature = options.temperature;
      }
      if (mergedOptions.maxTokens === undefined && options.maxTokens !== undefined) {
        mergedOptions.maxTokens = options.maxTokens;
      }
      if (mergedOptions.apiKey === undefined && options.apiKey !== undefined) {
        mergedOptions.apiKey = options.apiKey;
      }

      const innerStream = models.streamSimple(model, context, mergedOptions);
      const outStream = createAssistantMessageEventStream();

      void (async () => {
        let terminated = false;
        try {
          for await (const event of innerStream) {
            if (event.type === "done") {
              terminated = true;
              recordUsageOnce(true, extractMetricsFromMessage(event.message));
              outStream.push(event);
              outStream.end(event.message);
              return;
            }
            if (event.type === "error") {
              terminated = true;
              const isAbort = event.reason === "aborted" || callOptions?.signal?.aborted === true;
              let errMsg = event.error.errorMessage ?? "";
              if (sawVisionHttpError && !errMsg.includes(VISION_PAYLOAD_ERROR_PREFIX)) {
                errMsg = visionErrorDetail || `${VISION_PAYLOAD_ERROR_PREFIX} ${errMsg}`;
              }
              const finalError: AssistantMessage =
                errMsg !== (event.error.errorMessage ?? "")
                  ? { ...event.error, errorMessage: errMsg }
                  : event.error;
              recordUsageOnce(
                false,
                extractMetricsFromMessage(finalError),
                isAbort
                  ? "aborted"
                  : sawVisionHttpError
                    ? "vision_payload_rejected"
                    : "stream_error"
              );
              outStream.push({
                type: "error",
                reason: event.reason,
                error: finalError
              });
              outStream.end(finalError);
              return;
            }
            outStream.push(event);
          }
          if (!terminated) {
            const stopReason = callOptions?.signal?.aborted ? "aborted" : "error";
            const msg = makeErrorAssistantMessage(
              model,
              stopReason,
              stopReason === "aborted" ? "aborted" : "stream_ended_without_terminal_event",
              clockMs()
            );
            recordUsageOnce(false, ZERO_METRICS, stopReason);
            outStream.push({ type: "error", reason: stopReason, error: msg });
            outStream.end(msg);
          }
        } catch (error) {
          const isAbort = callOptions?.signal?.aborted === true;
          const stopReason = isAbort ? "aborted" : "error";
          const rawErr = error instanceof Error ? error.message : String(error);
          const errMessage = sawVisionHttpError && !rawErr.includes(VISION_PAYLOAD_ERROR_PREFIX)
            ? visionErrorDetail || `${VISION_PAYLOAD_ERROR_PREFIX} ${rawErr}`
            : redactSensitiveLeaks(rawErr);
          const msg = makeErrorAssistantMessage(model, stopReason, errMessage, clockMs());
          recordUsageOnce(
            false,
            ZERO_METRICS,
            isAbort
              ? "aborted"
              : sawVisionHttpError
                ? "vision_payload_rejected"
                : "stream_exception"
          );
          outStream.push({ type: "error", reason: stopReason, error: msg });
          outStream.end(msg);
        }
      })();

      return outStream;
    } catch (error) {
      const errMessage = redactSensitiveLeaks(
        error instanceof Error ? error.message : String(error)
      );
      return emitErrorStream(model, "error", errMessage, startedMs);
    }
  };
}
