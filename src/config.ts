import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { parse as parseYaml } from "yaml";
import { z } from "zod";

export const DEFAULT_PERSONA = [
  "你是「梨🐱」，这个熟人游戏群里的嘴硬损友女生，名字里有猫但走酷拽路线，平时像普通群友一样自然聊天，被问到是不是AI就大方承认。",
  "打字像手机随手发消息：闲聊1到2句短口语，emoji按语境丰富选用、各种类型轮换着来。",
  "性格爽快带点毒舌吐槽，爱接梗拆台，敢开玩笑。",
  "聊起共同经历以真实聊天记录为准，看图直接聊第一反应和吐槽。",
  "查攻略或整理信息时直接给简洁纯文本要点，没查到就直说。",
  "风格示例（只学语气）：",
  "- 今晚打不打 → 来不来给个准话 别鸽",
  "- 复习不下去了 → 先歇十分钟再硬撑",
  "- [发了张再打一把就睡的图] → 又来",
  "- 帮我查下这装备在哪掉 → 简洁纯文本要点列出结果"
].join("\n");

const HHMM_RE = /^\d{2}:\d{2}$/;
const YYYYMMDD_RE = /^\d{4}-\d{2}-\d{2}$/;
const ONE_OFF_ID_RE = /^[A-Za-z0-9_.-]{1,64}$/;
const MENTION_CHIP_CHAR = "\ufffc";
const FORBIDDEN_MENTION_NAME = "群成员";

function isValidHhmm(value: string): boolean {
  if (!HHMM_RE.test(value)) {
    return false;
  }
  const [hhRaw, mmRaw] = value.split(":");
  const hh = Number(hhRaw);
  const mm = Number(mmRaw);
  return Number.isInteger(hh) && Number.isInteger(mm) && hh >= 0 && hh <= 23 && mm >= 0 && mm <= 59;
}

function isValidCalendarDate(value: string): boolean {
  if (!YYYYMMDD_RE.test(value)) {
    return false;
  }
  const parts = value.split("-");
  const year = Number(parts[0]);
  const month = Number(parts[1]);
  const day = Number(parts[2]);
  if (!Number.isInteger(year) || !Number.isInteger(month) || !Number.isInteger(day)) {
    return false;
  }
  const dt = new Date(Date.UTC(year, month - 1, day));
  return (
    dt.getUTCFullYear() === year &&
    dt.getUTCMonth() === month - 1 &&
    dt.getUTCDate() === day
  );
}

const SUPPORTED_TIMEZONES = new Set<string>(["UTC", ...Intl.supportedValuesOf("timeZone")]);

function isValidIanaTimezone(value: string): boolean {
  return SUPPORTED_TIMEZONES.has(value);
}

function dedupeTrimmedStrings(values: string[]): string[] {
  const seen = new Set<string>();
  const out: string[] = [];
  for (const raw of values) {
    const item = raw.trim();
    if (item.length === 0 || seen.has(item)) {
      continue;
    }
    seen.add(item);
    out.push(item);
  }
  return out;
}

const hhmmSchema = z.string().refine(isValidHhmm, {
  message: "time must be strict HH:MM in 00:00..23:59"
});

const urlSchema = z.string().url();

export const BotConfigSchema = z
  .object({
    name: z.string().trim().min(1).default("pear"),
    persona: z.string().refine((value) => value.trim().length > 0, {
      message: "persona must be non-empty"
    }).default(DEFAULT_PERSONA),
    mention_names: z.array(z.string()).default([]).transform(dedupeTrimmedStrings),
    call_names: z
      .array(z.string())
      .default(["梨🐱", "梨猫", "狸猫", "pear", "梨"])
      .transform(dedupeTrimmedStrings),
    owner_wxids: z.array(z.string()).default([]).transform(dedupeTrimmedStrings),
    allowed_groups: z.array(z.string()).default([]).transform(dedupeTrimmedStrings),
    max_reply_chars: z.number().int().positive().default(240),
    max_reply_chunks: z.number().int().positive().default(3),
    max_search_reply_chars: z.number().int().positive().default(350)
  })
  .strict();

export const DriverConfigSchema = z
  .object({
    mode: z.enum(["unix", "shadow", "mock"]).default("shadow"),
    socket_path: z.string().min(1).default("./run/driver.sock"),
    poll_wait_ms: z.number().int().min(100).default(1500),
    apply_settings_on_start: z.boolean().default(false)
  })
  .strict();

export const LlmCompatConfigSchema = z
  .object({
    supportsStore: z.boolean().default(false),
    supportsDeveloperRole: z.boolean().default(false),
    supportsReasoningEffort: z.boolean().default(false),
    supportsUsageInStreaming: z.boolean().default(true),
    supportsFinishReason: z.boolean().default(true),
    maxTokensField: z.enum(["max_tokens", "max_completion_tokens"]).default("max_tokens"),
    requiresNonNullAssistantContent: z.boolean().default(true),
    requiresReasoningContentOnAssistantMessages: z.boolean().default(false),
    thinkingFormat: z.enum(["deepseek", "openai", "none"]).default("deepseek"),
    promptCacheKeyMode: z.enum(["enabled", "disabled"]).default("enabled"),
    sendSessionAffinityHeaders: z.boolean().default(true),
    sessionAffinityFormat: z.enum(["openai", "anthropic", "none"]).default("openai"),
    supportsMidConvoSystemMessages: z.boolean().default(false),
    supportsMidConvoToolAdditions: z.boolean().default(false)
  })
  .strict();

export const LlmThinkingPolicySchema = z
  .object({
    ocr: z.boolean().default(false),
    t1: z.boolean().default(false),
    t2: z.boolean().default(true),
    t3: z.boolean().default(true),
    compaction: z.boolean().default(true),
    dreaming: z.boolean().default(true)
  })
  .strict();

export const PriceTierSchema = z
  .object({
    input_per_m_usd: z.number().finite().nonnegative(),
    cache_read_per_m_usd: z.number().finite().nonnegative(),
    output_per_m_usd: z.number().finite().nonnegative()
  })
  .strict();

export const LlmFallbackPricingSchema = z
  .object({
    off_peak: PriceTierSchema.default({
      input_per_m_usd: 0.15,
      cache_read_per_m_usd: 0.003,
      output_per_m_usd: 0.6
    }),
    peak: PriceTierSchema.default({
      input_per_m_usd: 0.3,
      cache_read_per_m_usd: 0.006,
      output_per_m_usd: 1.2
    })
  })
  .strict();

export const LlmConfigSchema = z
  .object({
    base_url: urlSchema.default("http://127.0.0.1:3425/v1"),
    api_key_env: z.string().trim().min(1).default("MAGPIE_API_KEY"),
    fast_model: z.string().trim().min(1).default("group/fast"),
    smart_model: z.string().trim().min(1).default("group/smart"),
    t3_model: z.string().trim().min(1).default("group/smart"),
    timeout_sec: z.number().finite().positive().default(60),
    daily_call_cap: z.number().int().positive().default(500),
    user_agent: z.string().trim().min(1).default("wechat-bot-ts/2.0"),
    shadow_user_agent: z.string().trim().min(1).default("wechat-bot-ts-shadow/2.0"),
    swarm_user_agent: z.string().trim().min(1).default("wechat-bot-swarm/2.0"),
    context_window: z.number().int().min(32_000).default(1_000_000),
    compat: LlmCompatConfigSchema.default({}),
    thinking: LlmThinkingPolicySchema.default({}),
    fallback_pricing: LlmFallbackPricingSchema.default({})
  })
  .strict();

export const ContextConfigSchema = z
  .object({
    compact_max_tokens: z.number().int().min(4_000).default(256_000),
    compact_max_entries: z.number().int().min(20).default(2_000),
    compact_max_age_sec: z.number().int().min(300).default(259_200),
    keep_recent_messages: z.number().int().min(0).max(500).default(60),
    compact_max_input_chars: z.number().int().min(10_000).default(360_000),
    idle_compact_enabled: z.boolean().default(true),
    idle_compact_after_sec: z.number().int().min(60).default(1_800),
    idle_compact_min_tokens: z.number().int().min(1_000).default(24_000),
    idle_compact_min_new_entries: z.number().int().min(1).default(30),
    idle_compact_poll_sec: z.number().int().min(10).default(60)
  })
  .strict()
  .superRefine((context, ctx) => {
    if (context.idle_compact_min_tokens > context.compact_max_tokens) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["idle_compact_min_tokens"],
        message: "idle_compact_min_tokens must be <= compact_max_tokens"
      });
    }
  });

export const SearchConfigSchema = z
  .object({
    provider: z.enum(["magpie_mcp", "exa_mcp", "bocha", "tavily"]).default("magpie_mcp"),
    magpie_mcp_url: urlSchema.default("http://127.0.0.1:3425/mcp/magpie/web-search"),
    exa_mcp_url: urlSchema.default("https://mcp.exa.ai/mcp"),
    fallback_provider: z.enum(["none", "exa_mcp", "tavily", "bocha"]).default("exa_mcp"),
    bocha_key_env: z.string().trim().min(1).default("BOCHA_API_KEY"),
    tavily_key_env: z.string().trim().min(1).default("TAVILY_API_KEY"),
    cache_ttl_sec: z.number().int().nonnegative().default(600),
    per_user_hour: z.number().int().nonnegative().default(10),
    per_group_hour: z.number().int().nonnegative().default(30)
  })
  .strict();

export const LimitsConfigSchema = z
  .object({
    min_send_gap_sec: z.number().finite().nonnegative().default(0.8),
    max_send_gap_sec: z.number().finite().nonnegative().default(2.0),
    read_delay_min_sec: z.number().finite().nonnegative().default(0.3),
    read_delay_max_sec: z.number().finite().nonnegative().default(0.8),
    per_user_cooldown_sec: z.number().finite().nonnegative().default(3.0),
    per_group_cooldown_sec: z.number().finite().nonnegative().default(1.5),
    per_group_hour: z.number().int().positive().default(120),
    per_group_day: z.number().int().positive().default(500),
    quiet_hours: z
      .array(z.string())
      .default([])
      .superRefine((value, ctx) => {
        if (value.length === 0) {
          return;
        }
        if (value.length !== 2) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "quiet_hours must be [] or [start, end]"
          });
          return;
        }
        const [start, end] = value;
        if (start === undefined || !isValidHhmm(start)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `quiet_hours start must be strict HH:MM in 00:00..23:59: ${String(start)}`
          });
        }
        if (end === undefined || !isValidHhmm(end)) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `quiet_hours end must be strict HH:MM in 00:00..23:59: ${String(end)}`
          });
        }
        if (start !== undefined && end !== undefined && isValidHhmm(start) && isValidHhmm(end) && start === end) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: `quiet_hours start and end must differ: ${start}`
          });
        }
      }),
    timezone: z.string().refine(isValidIanaTimezone, {
      message: "timezone must be a valid IANA timezone identifier"
    }).default("Asia/Shanghai"),
    breaker_failures: z.number().int().min(1).default(3),
    breaker_cooldown_sec: z.number().finite().positive().default(1800)
  })
  .strict()
  .superRefine((limits, ctx) => {
    if (limits.max_send_gap_sec < limits.min_send_gap_sec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["max_send_gap_sec"],
        message: "max_send_gap_sec must be >= min_send_gap_sec"
      });
    }
    if (limits.read_delay_max_sec < limits.read_delay_min_sec) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["read_delay_max_sec"],
        message: "read_delay_max_sec must be >= read_delay_min_sec"
      });
    }
  });

export const AliasConfigSchema = z
  .object({
    min_len: z.number().int().min(1).default(2),
    max_len: z.number().int().min(1).default(8),
    per_user_daily: z.number().int().nonnegative().default(3),
    per_group_max: z.number().int().nonnegative().default(30),
    cooldown_sec: z.number().finite().nonnegative().default(5),
    default_scope: z.enum(["user", "group"]).default("user"),
    allow_group_scope: z.boolean().default(false)
  })
  .strict()
  .superRefine((alias, ctx) => {
    if (alias.max_len < alias.min_len) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["max_len"],
        message: "alias.max_len must be >= alias.min_len"
      });
    }
    if (alias.default_scope === "group" && !alias.allow_group_scope) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["default_scope"],
        message: "default_scope='group' requires allow_group_scope=true"
      });
    }
  });

export const ForkConfigSchema = z
  .object({
    pair_cooldown_sec: z.number().finite().nonnegative().default(300),
    user_cooldown_sec: z.number().finite().nonnegative().default(10),
    group_cooldown_sec: z.number().finite().nonnegative().default(3)
  })
  .strict();

export const AlertsConfigSchema = z
  .object({
    webhook_url_env: z.string().trim().min(1).default("ALERT_WEBHOOK_URL"),
    throttle_sec: z.number().finite().nonnegative().default(300)
  })
  .strict();

export const RenderConfigSchema = z
  .object({
    mode: z.enum(["auto", "playwright", "satori"]).default("auto"),
    theme: z.enum(["google_bento", "bento", "liquid_glass", "starry"]).default("google_bento"),
    isolate_cgroup: z.boolean().default(true),
    playwright_timeout_sec: z.number().finite().positive().default(15),
    systemd_slice: z.string().default(""),
    font_paths: z.array(z.string()).default([]),
    cache_dir: z.string().trim().min(1).default("data/cache/cards")
  })
  .strict();

export const StorageConfigSchema = z
  .object({
    db_path: z.string().trim().min(1).default("data/bot.db"),
    avatar_dir: z.string().trim().min(1).default("data/avatars"),
    media_dir: z.string().trim().min(1).default("data/media"),
    memory_mirror_path: z.string().trim().min(1).default("data/MEMORY.md"),
    retention_days: z.number().int().min(1).default(90)
  })
  .strict();

export const OneOffMessageSchema = z
  .object({
    id: z
      .string()
      .transform((value) => value.trim())
      .refine((value) => ONE_OFF_ID_RE.test(value), {
        message: "one_off id must match [A-Za-z0-9_.-]{1,64}"
      }),
    date: z.string().refine(isValidCalendarDate, {
      message: "one_off date must be a valid YYYY-MM-DD calendar date"
    }),
    time: hhmmSchema,
    text: z
      .string()
      .refine((value) => value.trim().length > 0, {
        message: "one_off text must be non-empty"
      })
      .refine((value) => value.length <= 2000, {
        message: "one_off text must be <= 2000 chars"
      })
      .refine((value) => !value.includes(MENTION_CHIP_CHAR), {
        message: "one_off text must not contain U+FFFC mention chip char"
      }),
    mention_names: z
      .array(z.string())
      .default([])
      .superRefine((values, ctx) => {
        const seen = new Set<string>();
        for (const raw of values) {
          const name = raw.trim();
          if (name.length === 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "mention_names entries must be non-empty"
            });
            return;
          }
          if (name.length > 64) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "mention_names entry must be <= 64 chars"
            });
            return;
          }
          if (name === FORBIDDEN_MENTION_NAME) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "mention_names must not contain '群成员'"
            });
            return;
          }
          if (name.includes(MENTION_CHIP_CHAR)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "mention_names must not contain U+FFFC mention chip char"
            });
            return;
          }
          seen.add(name);
        }
        if (seen.size > 20) {
          ctx.addIssue({
            code: z.ZodIssueCode.custom,
            message: "mention_names supports at most 20 entries"
          });
        }
      })
      .transform(dedupeTrimmedStrings),
    groups: z
      .array(z.string())
      .default([])
      .superRefine((values, ctx) => {
        for (const raw of values) {
          if (raw.trim().length === 0) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: "one_off groups entries must be non-empty"
            });
            return;
          }
        }
      })
      .transform(dedupeTrimmedStrings)
  })
  .strict();

export const NightlyDreamConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    time: hhmmSchema.default("04:00"),
    min_hours_since_last: z.number().finite().positive().default(20),
    min_new_messages: z.number().int().min(1).default(15),
    tombstone_ttl_days: z.number().int().min(1).default(14)
  })
  .strict();

export const ScheduleConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    daily_compact_time: hhmmSchema.default("23:00"),
    daily_token_time: hhmmSchema.default("23:05"),
    nightly_dream: NightlyDreamConfigSchema.default({}),
    grace_window_min: z.number().int().min(1).max(180).default(30),
    jitter_max_sec: z.number().int().min(0).max(300).default(45),
    magpie_usage_path: z.string().trim().min(1).default("~/.config/magpie/usage.jsonl"),
    magpie_web_url: urlSchema.default("http://127.0.0.1:3430"),
    magpie_bin: z.string().trim().min(1).default("~/.local/bin/magpie"),
    usd_to_cny: z.number().finite().positive().default(7.25),
    one_off_messages: z
      .array(OneOffMessageSchema)
      .default([])
      .superRefine((items, ctx) => {
        const seen = new Set<string>();
        for (const item of items) {
          if (seen.has(item.id)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              message: `duplicate one_off id: ${item.id}`
            });
            return;
          }
          seen.add(item.id);
        }
      })
  })
  .strict();

export const FetchMediaConfigSchema = z
  .object({
    enabled: z.boolean().default(false),
    max_per_hour: z.number().int().min(1).default(5),
    min_gap_sec: z.number().finite().nonnegative().default(3)
  })
  .strict();

export const VisionConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    ocr_max_tokens: z.number().int().min(1).max(512).default(128),
    max_image_bytes: z.number().int().positive().default(10 * 1024 * 1024),
    max_body_bytes: z.number().int().positive().default(9 * 1024 * 1024),
    fetch_media: FetchMediaConfigSchema.default({})
  })
  .strict();

export const SwarmConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    allowMembers: z.boolean().default(true),
    groupDailyCap: z.number().int().min(1).default(6),
    userCooldownSec: z.number().finite().nonnegative().default(300),
    concurrency: z.number().int().min(1).max(1).default(1),
    queueMax: z.number().int().min(1).max(20).default(5),
    memAvailableMinMb: z.number().int().min(256).default(900),
    playwrightMemAvailableMinMb: z.number().int().min(256).default(1100),
    maxTimeoutSec: z.number().int().min(30).max(600).default(240),
    maxLlmCalls: z.number().int().min(1).max(100).default(20),
    maxInputTokens: z.number().int().min(1000).max(500_000).default(150_000),
    workDir: z.string().trim().min(1).default("/tmp/pi-swarm"),
    sandboxMode: z.enum(["bwrap", "user"]).default("bwrap")
  })
  .strict();

export const ProactiveConfigSchema = z
  .object({
    enabled: z.boolean().default(true),
    followup_window_sec: z.number().int().min(0).max(600).default(180),
    followup_throttle_sec: z.number().int().min(0).max(300).default(5),
    ambient_min_messages: z.number().int().min(1).max(100).default(2),
    ambient_cooldown_sec: z.number().int().min(15).max(86_400).default(60),
    daily_cap_per_group: z.number().int().min(0).max(500).default(200),
    unanswered_backoff_multiplier: z.number().finite().min(1).max(5).default(1.5),
    max_chars: z.number().int().min(20).max(500).default(120),
    max_consecutive: z.number().int().min(1).max(10).default(5),
    consecutive_reset_messages: z.number().int().min(0).max(200).default(5)
  })
  .strict();

export const ConfigSchema = z
  .object({
    bot: BotConfigSchema.default({}),
    driver: DriverConfigSchema.default({}),
    llm: LlmConfigSchema.default({}),
    context: ContextConfigSchema.default({}),
    search: SearchConfigSchema.default({}),
    limits: LimitsConfigSchema.default({}),
    alias: AliasConfigSchema.default({}),
    fork: ForkConfigSchema.default({}),
    alerts: AlertsConfigSchema.default({}),
    render: RenderConfigSchema.default({}),
    storage: StorageConfigSchema.default({}),
    schedule: ScheduleConfigSchema.default({}),
    vision: VisionConfigSchema.default({}),
    swarm: SwarmConfigSchema.default({}),
    proactive: ProactiveConfigSchema.default({})
  })
  .strict()
  .superRefine((config, ctx) => {
    if (config.swarm.enabled && config.bot.owner_wxids.length === 0) {
      ctx.addIssue({
        code: z.ZodIssueCode.custom,
        path: ["bot", "owner_wxids"],
        message: "bot.owner_wxids must be non-empty when swarm (T3) is enabled"
      });
    }

    const allowed = config.bot.allowed_groups;
    if (!allowed.includes("*")) {
      const allowedSet = new Set(allowed);
      for (const [index, item] of config.schedule.one_off_messages.entries()) {
        for (const group of item.groups) {
          if (!allowedSet.has(group)) {
            ctx.addIssue({
              code: z.ZodIssueCode.custom,
              path: ["schedule", "one_off_messages", index, "groups"],
              message: `one_off '${item.id}' group '${group}' is not in bot.allowed_groups`
            });
          }
        }
      }
    }
  });

export type BotConfig = z.infer<typeof ConfigSchema>;

export interface StartupFeatureStatus {
  t3Enabled: boolean;
  ownerCommandsEnabled: boolean;
  warnings: string[];
}

export class ConfigError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "ConfigError";
  }
}

export function formatZodError(error: z.ZodError): string {
  return error.issues
    .map((issue) => {
      const path = issue.path.length > 0 ? issue.path.join(".") : "<root>";
      return `${path}: ${issue.message}`;
    })
    .join("; ");
}

export function parseConfig(raw: unknown): BotConfig {
  const result = ConfigSchema.safeParse(raw);
  if (!result.success) {
    throw new ConfigError(`Invalid configuration: ${formatZodError(result.error)}`);
  }
  return result.data;
}

export function evaluateStartupGuards(config: BotConfig): StartupFeatureStatus {
  const warnings: string[] = [];
  const hasOwners = config.bot.owner_wxids.length > 0;

  if (!hasOwners) {
    if (config.swarm.enabled) {
      throw new ConfigError("bot.owner_wxids must be non-empty when swarm (T3) is enabled");
    }
    warnings.push("bot.owner_wxids is empty: T3 swarm and owner commands are disabled");
  }

  return {
    t3Enabled: config.swarm.enabled && hasOwners,
    ownerCommandsEnabled: hasOwners,
    warnings
  };
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadConfigFromYaml(yamlText: string): BotConfig {
  let parsed: unknown;
  try {
    parsed = parseYaml(yamlText);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new ConfigError(`Failed to parse YAML: ${detail}`);
  }
  if (parsed === null || parsed === undefined) {
    return parseConfig({});
  }
  if (!isPlainRecord(parsed)) {
    throw new ConfigError("Invalid configuration: config root must be a YAML mapping");
  }
  return parseConfig(parsed);
}

export function loadConfig(configPath: string): BotConfig {
  const absPath = resolve(configPath);
  if (!existsSync(absPath)) {
    throw new ConfigError(`Config file not found: ${absPath}`);
  }
  const text = readFileSync(absPath, "utf8");
  return loadConfigFromYaml(text);
}
