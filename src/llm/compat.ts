import { createHash } from "node:crypto";
import {
  createModels,
  createProvider,
  lazyApi,
  withClientIdentity,
  type AuthContext,
  type ClientIdentity,
  type Model,
  type Models,
  type OpenAICompletionsCompat,
  type ProviderAuth
} from "@earendil-works/pi-ai";
import type { BotConfig } from "../config.js";

export type ClientRole = "live" | "shadow" | "swarm";
export type LlmTier = keyof BotConfig["llm"]["thinking"];

export const MAGPIE_PROVIDER_ID = "magpie";

const DEFAULT_USER_AGENTS: Record<ClientRole, string> = {
  live: "wechat-bot-ts/2.0",
  shadow: "wechat-bot-ts-shadow/2.0",
  swarm: "wechat-bot-swarm/2.0"
};

/** Resolve the full HTTP User-Agent string for the given client role. */
export function resolveUserAgent(
  role: ClientRole,
  llmConfig?: Pick<BotConfig["llm"], "user_agent" | "shadow_user_agent" | "swarm_user_agent">
): string {
  if (!llmConfig) {
    return DEFAULT_USER_AGENTS[role];
  }
  switch (role) {
    case "live":
      return llmConfig.user_agent;
    case "shadow":
      return llmConfig.shadow_user_agent;
    case "swarm":
      return llmConfig.swarm_user_agent;
  }
}

/**
 * Predict the agent ID recorded by Magpie usage.jsonl: Phase 0 verified that
 * Magpie strips the HTTP User-Agent at the first `/` delimiter.
 */
export function expectedMagpieAgentName(userAgent: string): string {
  const slashIdx = userAgent.indexOf("/");
  const base = slashIdx === -1 ? userAgent : userAgent.slice(0, slashIdx);
  return base.trim();
}

/** Build a pi-ai ClientIdentity with attribution disabled and role-scoped User-Agent. */
export function buildClientIdentity(
  role: ClientRole,
  llmConfig?: Pick<BotConfig["llm"], "user_agent" | "shadow_user_agent" | "swarm_user_agent">
): ClientIdentity {
  return {
    userAgent: { custom: resolveUserAgent(role, llmConfig) },
    attribution: null
  };
}

/** Map config compat settings to pi-ai@1.10.0 OpenAICompletionsCompat. */
export function buildOpenAICompletionsCompat(
  compatConfig: BotConfig["llm"]["compat"]
): OpenAICompletionsCompat {
  const compat: OpenAICompletionsCompat = {
    supportsStore: compatConfig.supportsStore,
    supportsDeveloperRole: compatConfig.supportsDeveloperRole,
    supportsReasoningEffort: compatConfig.supportsReasoningEffort,
    supportsUsageInStreaming: compatConfig.supportsUsageInStreaming,
    supportsFinishReason: compatConfig.supportsFinishReason,
    maxTokensField: compatConfig.maxTokensField,
    requiresNonNullAssistantContent: compatConfig.requiresNonNullAssistantContent,
    requiresReasoningContentOnAssistantMessages:
      compatConfig.requiresReasoningContentOnAssistantMessages,
    promptCacheKeyMode: compatConfig.promptCacheKeyMode,
    sendSessionAffinityHeaders: compatConfig.sendSessionAffinityHeaders,
    supportsMidConvoSystemMessages: compatConfig.supportsMidConvoSystemMessages,
    supportsMidConvoToolAdditions: compatConfig.supportsMidConvoToolAdditions
  };

  if (compatConfig.thinkingFormat !== "none") {
    compat.thinkingFormat = compatConfig.thinkingFormat;
  }
  if (compatConfig.sessionAffinityFormat === "openai") {
    compat.sessionAffinityFormat = "openai";
  }

  return compat;
}

/** Resolve the configured model ID for a logical execution tier. */
export function resolveModelIdForTier(llmConfig: BotConfig["llm"], tier: LlmTier): string {
  switch (tier) {
    case "ocr":
    case "t1":
      return llmConfig.fast_model;
    case "t2":
    case "compaction":
    case "dreaming":
      return llmConfig.smart_model;
    case "t3":
      return llmConfig.t3_model;
  }
}

/** Determine whether thinking is enabled by default for the given tier. */
export function isThinkingEnabledForTier(llmConfig: BotConfig["llm"], tier: LlmTier): boolean {
  return llmConfig.thinking[tier];
}

/**
 * Build the DeepSeek/Volcengine thinking payload.
 * Phase 0 probe verified that `reasoning_effort` is ignored by Volcengine;
 * thinking is disabled ONLY via `{ thinking: { type: "disabled" } }`.
 */
export function buildThinkingPayload(
  enabled: boolean
): { thinking: { type: "disabled" } } | Record<string, never> {
  if (enabled) {
    return {};
  }
  return { thinking: { type: "disabled" } };
}

/** Build a pi-ai@1.10.0 OpenAI-completions model pointing at Magpie. */
export function buildMagpieModel(
  config: BotConfig,
  role: ClientRole = "live",
  modelIdOverride?: string
): Model<"openai-completions"> {
  const id =
    modelIdOverride ??
    (role === "swarm" ? config.llm.t3_model : config.llm.fast_model);
  const baseUrl = config.llm.base_url.replace(/\/+$/, "");
  const offPeak = config.llm.fallback_pricing.off_peak;

  return {
    id,
    name: `Magpie ${id}`,
    api: "openai-completions",
    provider: MAGPIE_PROVIDER_ID,
    baseUrl,
    input: ["text", "image"],
    reasoning: true,
    thinkingLevelMap: { off: "off" },
    contextWindow: config.llm.context_window,
    maxTokens: 8_192,
    cost: {
      input: offPeak.input_per_m_usd,
      output: offPeak.output_per_m_usd,
      cacheRead: offPeak.cache_read_per_m_usd,
      cacheWrite: 0
    },
    compat: buildOpenAICompletionsCompat(config.llm.compat)
  };
}

function isLoopbackBaseUrl(baseUrl: string): boolean {
  try {
    const host = new URL(baseUrl).hostname.toLowerCase();
    return host === "127.0.0.1" || host === "localhost" || host === "::1";
  } catch {
    return false;
  }
}

const PRINTABLE_ASCII_HEADER_RE = /^[\x21-\x7e]+$/;

/**
 * Ensures HTTP session affinity headers and `prompt_cache_key` contain only
 * printable non-whitespace ASCII characters so Undici never throws ByteString errors.
 */
export function normalizeAsciiSessionId(sessionId: string): string {
  if (PRINTABLE_ASCII_HEADER_RE.test(sessionId)) {
    return sessionId;
  }
  const digest = createHash("sha256").update(sessionId, "utf8").digest("hex").slice(0, 32);
  return `sid_${digest}`;
}

/**
 * Builds a deterministic, printable-ASCII session ID per `(groupId, epochKey)`
 * without exposing raw group names in HTTP headers or `prompt_cache_key`.
 */
export function buildEpochSessionId(groupId: string, epochKey: string): string {
  const digest = createHash("sha256")
    .update(`${groupId}\0${epochKey}`, "utf8")
    .digest("hex")
    .slice(0, 32);
  return `ep_${digest}`;
}

function createMagpieAuth(config: BotConfig): ProviderAuth {
  const envName = config.llm.api_key_env;
  const loopback = isLoopbackBaseUrl(config.llm.base_url);

  const resolveKey = async (
    ctx: AuthContext,
    storedKey?: string
  ): Promise<{ apiKey: string; source: string } | undefined> => {
    const trimmedStored = (storedKey ?? "").trim();
    if (trimmedStored.length > 0) {
      return { apiKey: trimmedStored, source: "credential" };
    }
    const envValue = (await ctx.env(envName))?.trim() ?? "";
    if (envValue.length > 0) {
      return { apiKey: envValue, source: envName };
    }
    if (loopback) {
      // Avoid `magpie-*` prefix because Magpie parses `Bearer magpie-<name>` as an agent-override token.
      return { apiKey: "local-loopback", source: "local-loopback" };
    }
    return undefined;
  };

  return {
    apiKey: {
      name: `Magpie API Key (${envName})`,
      async resolve({ ctx, credential }) {
        const resolved = await resolveKey(ctx, credential?.key);
        if (!resolved) {
          return undefined;
        }
        return {
          auth: { apiKey: resolved.apiKey },
          source: resolved.source
        };
      },
      async check({ ctx, credential }) {
        const resolved = await resolveKey(ctx, credential?.key);
        if (!resolved) {
          return undefined;
        }
        return { type: "api_key", source: resolved.source };
      },
      async login(interaction) {
        const key = (
          await interaction.prompt({ type: "secret", message: `Enter ${envName}` })
        ).trim();
        return { type: "api_key", key };
      }
    }
  };
}

/** Build a pi-ai Models registry with Magpie provider and role-specific ClientIdentity. */
export function buildMagpieModels(config: BotConfig, role: ClientRole = "live"): Models {
  const modelIds = new Set<string>([
    config.llm.fast_model,
    config.llm.smart_model,
    config.llm.t3_model
  ]);
  const modelsList: Model<"openai-completions">[] = [];
  for (const modelId of modelIds) {
    modelsList.push(buildMagpieModel(config, role, modelId));
  }

  const models = createModels();
  models.setProvider(
    createProvider({
      id: MAGPIE_PROVIDER_ID,
      name: "Magpie Local Gateway",
      baseUrl: config.llm.base_url.replace(/\/+$/, ""),
      auth: createMagpieAuth(config),
      models: modelsList,
      api: lazyApi(() => import("@earendil-works/pi-ai/api/openai-completions"))
    })
  );

  return withClientIdentity(models, buildClientIdentity(role, config.llm));
}
