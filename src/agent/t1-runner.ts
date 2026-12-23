import { createHash } from "node:crypto";
import {
  Agent,
  type AgentMessage,
  type BeforeToolCallContext,
  type BeforeToolCallResult
} from "@earendil-works/pi-agent-core";
import type {
  AssistantMessage,
  ImageContent,
  Message,
  Models,
  TextContent,
  ToolResultMessage,
  UserMessage
} from "@earendil-works/pi-ai";
import type { BotConfig } from "../config.js";
import type { DriverEvent } from "../driver/contract.js";
import {
  buildEpochSessionId,
  buildMagpieModel,
  isThinkingEnabledForTier,
  resolveModelIdForTier,
  type ClientRole,
  type LlmTier
} from "../llm/compat.js";
import {
  buildZone0SystemPrompt,
  enforceOutboundHygiene,
  isProactiveSkipToken,
  needsDsmlRetry
} from "../llm/dsml-filter.js";
import {
  extractEmojis,
  formatTs,
  normalizeEmojiKey,
  sanitizeUntrusted,
  splitSmartChunks,
  stripDisallowedEmojis
} from "../llm/text.js";
import type { DailyQuotaTracker, UsageSink } from "../llm/usage-tracker.js";
import type { WebSearchService } from "../mcp/web-search.js";
import type { ContextEntryRecord, EpochManager } from "../memory/epochs.js";
import type { SkillRegistry } from "../skills/loader.js";
import type { SqliteDatabase } from "../store/db.js";
import type { MediaRepo } from "../store/media-repo.js";
import type { MemoryItemRecord, MemoryRepo } from "../store/memory-repo.js";
import type { MessageRecord } from "../store/messages-repo.js";
import type { MessagesRepo } from "../store/messages-repo.js";
import {
  prepareDownscaledFallback,
  prepareImageForModel,
  type CropRegion
} from "../vision/prepare.js";
import { createMagpieStreamFn, VISION_PAYLOAD_ERROR_PREFIX } from "./pi-stream.js";
import {
  createCanonicalTools,
  createTurnToolState,
  type EscalationRequest
} from "./tools.js";

export const ZONE1_MAX_LINES = 200;
export const ZONE1_MAX_BYTES = 12 * 1024;
export const T1_DEFAULT_TIMEOUT_MS = 18_000;
export const T1_TEMPERATURE = 0.7;
export const VISION_FAIL_FALLBACK =
  "这张图太大或格式解析失败，我看不太清，方便重发或截一下重点吗";
export const TIMEOUT_FALLBACK = "刚才想太久超时了，你再问我一次吧";
export const GENERIC_ERROR_FALLBACK = "刚才脑子卡了一下，你再问我一次吧";

const DSML_RETRY_PROMPT =
  "上一条回复混入了内部工具标签，请不要输出任何工具标签或 XML 标记，直接用简洁的纯文本中文回答群友。";
const INLINE_DATA_URI_RE =
  /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=\s]+/gi;

function stripInlineDataUris(text: string): string {
  return text.replace(INLINE_DATA_URI_RE, "[图]");
}

const LEADING_ASSISTANT_LABEL_RE = /^(?:(?:\[回答\]|【回答】)\s*)+/;

const EMOJI_HINT_RECENT_REPLIES = 5;
const EMOJI_HARD_BLOCK_RECENT_REPLIES = 2;

function buildProactiveModeInstruction(
  mode: "followup" | "ambient",
  followupWindowSec: number
): string {
  if (mode === "followup") {
    return `【续聊判断】这是你刚回复后 ${followupWindowSec} 秒内的群友新发言，未 @ 你。如果接着你的话聊、有追问或能自然搭一句，简短接 1 句；明显无关或真插不上嘴时只输出 [SKIP]，不要解释。`;
  }
  return "【围观插话】你没被 @，看到大家在聊。只要有梗、有槽点、能接话或顺手捧哏，自然简短插 1 句（不超过 1-2 句）；只有明显无关或真插不上嘴时才只输出 [SKIP]，不要解释。";
}

/**
 * Collect up to `maxCount` recent assistant reply texts, newest first.
 * Zone 2 assistant entries come first; when fewer than `maxCount` exist,
 * self messages from the ambient pool supplement them (deduped by content
 * so the same reply living in both stores is never counted twice).
 */
function collectRecentAssistantTexts(
  zone2Entries: readonly ContextEntryRecord[],
  rawAmbientPool: readonly MessageRecord[],
  maxCount: number
): string[] {
  const out: string[] = [];
  for (let i = zone2Entries.length - 1; i >= 0 && out.length < maxCount; i -= 1) {
    const entry = zone2Entries[i];
    if (entry !== undefined && entry.role === "assistant" && entry.content.trim().length > 0) {
      out.push(entry.content);
    }
  }
  if (out.length < maxCount) {
    const seen = new Set(out);
    for (let i = rawAmbientPool.length - 1; i >= 0 && out.length < maxCount; i -= 1) {
      const msg = rawAmbientPool[i];
      if (
        msg !== undefined &&
        msg.isSelf &&
        msg.content.trim().length > 0 &&
        !seen.has(msg.content)
      ) {
        out.push(msg.content);
        seen.add(msg.content);
      }
    }
  }
  return out;
}

function stripAssistantLabel(text: string): string {
  return text.replace(LEADING_ASSISTANT_LABEL_RE, "");
}

export interface T1Budgets {
  maxRounds: number;
  maxSearches: number;
  maxTotalToolCalls: number;
}

const DEFAULT_T1_BUDGETS: T1Budgets = {
  maxRounds: 2,
  maxSearches: 1,
  maxTotalToolCalls: 4
};

export interface T1AgentRunnerOptions {
  config: BotConfig;
  db: SqliteDatabase;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  mediaRepo: MediaRepo;
  epochManager: EpochManager;
  webSearchService: WebSearchService;
  skillRegistry?: SkillRegistry | undefined;
  role?: ClientRole | undefined;
  shadow?: boolean | undefined;
  models?: Models | undefined;
  fetchFn?: typeof globalThis.fetch | undefined;
  usageSink?: UsageSink | undefined;
  quotaTracker?: DailyQuotaTracker | undefined;
  clockMs?: (() => number) | undefined;
  apiKey?: string | undefined;
  onRawPayload?: ((payload: Record<string, unknown>) => void) | undefined;
}

export interface T1RunInput {
  groupId: string;
  event: DriverEvent;
  eventMsgId?: number | null | undefined;
  quoteMsgId?: number | null | undefined;
  queryText?: string | undefined;
  tier?: LlmTier | undefined;
  maxChars?: number | undefined;
  timeoutMs?: number | undefined;
  budgets?: Partial<T1Budgets> | undefined;
  nowSec?: number | undefined;
  signal?: AbortSignal | undefined;
  ambientMessages?: MessageRecord[] | undefined;
  skipZone2Commit?: boolean | undefined;
  proactiveMode?: "followup" | "ambient" | undefined;
}

export interface T1RunResult {
  ok: boolean;
  skipped?: boolean | undefined;
  reply: string;
  chunks?: string[] | undefined;
  epochKey: string;
  sessionId: string;
  mentions: string[];
  escalation: EscalationRequest | null;
  dsmlRetried: boolean;
  visionRetried: boolean;
  visionFailed: boolean;
  timedOut: boolean;
  committedToZone2: boolean;
  shouldCompact: boolean;
  proposedMemoryIds: number[];
  errorMessage?: string | undefined;
}

interface AttachedImageSource {
  msgId: number | null;
  filePath: string;
  region?: CropRegion | undefined;
  dataUrl: string;
  detail: "high" | "low";
  isPlaceholder: boolean;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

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

/**
 * Format resident Zone 1 core memories into a deterministic, byte-stable snapshot.
 * Never uses dynamic `1. 2. 3.` numbering so deleting one entry does not shift lines
 * below it. Enforces `<= 200` lines and `<= 12 KB` UTF-8 bytes, sorted stably by `id`.
 */
export function formatZone1MemorySnapshot(memories: readonly MemoryItemRecord[]): string {
  const activeCore = memories
    .filter((item) => item.status === "active" && item.scope === "core")
    .slice()
    .sort((a, b) => a.id - b.id);

  const openTag = "<group_memories>";
  const closeTag = "</group_memories>";
  if (activeCore.length === 0) {
    return `${openTag}\n（暂无核心记忆）\n${closeTag}`;
  }

  const lines: string[] = [openTag];
  let byteCount = Buffer.byteLength(`${openTag}\n${closeTag}`, "utf8");
  // Reserve 2 lines for opening and closing tags.
  const maxBodyLines = ZONE1_MAX_LINES - 2;

  for (const item of activeCore) {
    if (lines.length - 1 >= maxBodyLines) {
      break;
    }
    const clean = sanitizeUntrusted(item.content.replace(/\r?\n/g, " ").trim());
    if (!clean) {
      continue;
    }
    const line = `- ${clean}`;
    const lineBytes = Buffer.byteLength(`\n${line}`, "utf8");
    if (byteCount + lineBytes > ZONE1_MAX_BYTES) {
      break;
    }
    lines.push(line);
    byteCount += lineBytes;
  }

  if (lines.length === 1) {
    lines.push("（暂无核心记忆）");
  }
  lines.push(closeTag);
  return lines.join("\n");
}

function zone2EntryToMessage(
  entry: ContextEntryRecord,
  modelId: string,
  provider: string
): Message {
  const timestamp = entry.createdAt * 1000;
  if (entry.role === "assistant") {
    return {
      role: "assistant",
      content: [{ type: "text", text: stripAssistantLabel(entry.content) }],
      api: "openai-completions",
      provider,
      model: modelId,
      usage: makeEmptyUsage(),
      stopReason: "stop",
      timestamp
    } satisfies AssistantMessage;
  }
  return {
    role: "user",
    content: entry.content,
    timestamp
  } satisfies UserMessage;
}

/**
 * Enforce M12 `convertToLlm` invariants:
 * - Never throws.
 * - Preserves exact `assistant(toolCall)` <-> `toolResult` pairing (drops orphan `toolResult`
 *   and synthesizes error results for dangling `toolCall` IDs).
 * - Preserves `ThinkingContent` blocks so `pi-ai` echoes `reasoning_content` across tool rounds.
 * - Skips empty assistant messages with no text, thinking, or tool calls.
 */
function safeConvertToLlm(messages: AgentMessage[]): Message[] {
  try {
    const out: Message[] = [];
    let pendingToolCalls: Array<{ id: string; name: string }> = [];
    let answeredIds = new Set<string>();

    const flushPendingToolCalls = (): void => {
      if (pendingToolCalls.length === 0) {
        return;
      }
      for (const tc of pendingToolCalls) {
        if (!answeredIds.has(tc.id)) {
          out.push({
            role: "toolResult",
            toolCallId: tc.id,
            toolName: tc.name,
            content: [{ type: "text", text: "工具调用未完成" }],
            isError: true,
            timestamp: Date.now()
          } satisfies ToolResultMessage);
        }
      }
      pendingToolCalls = [];
      answeredIds = new Set<string>();
    };

    for (const rawMsg of messages) {
      if (typeof rawMsg !== "object" || rawMsg === null) {
        continue;
      }
      const role = (rawMsg as { role?: unknown }).role;
      if (role === "system") {
        flushPendingToolCalls();
        out.push(rawMsg as Message);
        continue;
      }
      if (role === "user") {
        flushPendingToolCalls();
        const userMsg = rawMsg as UserMessage;
        out.push(userMsg);
        continue;
      }
      if (role === "assistant") {
        flushPendingToolCalls();
        const assistantMsg = rawMsg as AssistantMessage;
        if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
          continue;
        }
        const blocks = Array.isArray(assistantMsg.content) ? assistantMsg.content : [];
        const hasText = blocks.some(
          (b) => b.type === "text" && typeof b.text === "string" && b.text.length > 0
        );
        const hasThinking = blocks.some(
          (b) => b.type === "thinking" && typeof b.thinking === "string" && b.thinking.trim().length > 0
        );
        const toolCalls = blocks
          .filter(
            (b): b is Extract<AssistantMessage["content"][number], { type: "toolCall" }> =>
              b.type === "toolCall" && typeof b.id === "string" && b.id.length > 0
          )
          .map((tc) => ({ id: tc.id, name: tc.name }));

        if (!hasText && !hasThinking && toolCalls.length === 0) {
          continue;
        }
        if (toolCalls.length > 0) {
          pendingToolCalls = toolCalls;
          answeredIds = new Set<string>();
        }
        out.push({
          ...assistantMsg,
          content: blocks.length > 0 ? blocks : [{ type: "text", text: "" }]
        });
        continue;
      }
      if (role === "toolResult") {
        const toolMsg = rawMsg as ToolResultMessage;
        if (
          typeof toolMsg.toolCallId !== "string" ||
          !pendingToolCalls.some((tc) => tc.id === toolMsg.toolCallId) ||
          answeredIds.has(toolMsg.toolCallId)
        ) {
          // Drop orphan or duplicate toolResult so OpenAI/DeepSeek never rejects the payload.
          continue;
        }
        answeredIds.add(toolMsg.toolCallId);
        out.push(toolMsg);
      }
    }

    flushPendingToolCalls();
    return out;
  } catch {
    return [];
  }
}

function extractFinalAssistantText(messages: readonly AgentMessage[]): {
  text: string;
  lastError: string | undefined;
  lastStopReason: AssistantMessage["stopReason"] | undefined;
} {
  let lastError: string | undefined;
  let lastStopReason: AssistantMessage["stopReason"] | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const msg = messages[i];
    if (!msg || typeof msg !== "object" || (msg as { role?: unknown }).role !== "assistant") {
      continue;
    }
    const assistantMsg = msg as AssistantMessage;
    lastStopReason ??= assistantMsg.stopReason;
    if (assistantMsg.stopReason === "error" || assistantMsg.stopReason === "aborted") {
      lastError ??= assistantMsg.errorMessage ?? assistantMsg.stopReason;
      continue;
    }
    const text = (assistantMsg.content ?? [])
      .filter((block): block is TextContent => block.type === "text")
      .map((block) => block.text)
      .join("")
      .trim();
    return { text, lastError, lastStopReason };
  }
  return { text: "", lastError, lastStopReason };
}

function patchMessageImages(
  messages: readonly AgentMessage[],
  replacements: ReadonlyMap<string, { base64: string; mimeType: "image/png" | "image/jpeg" | "image/webp" }>
): AgentMessage[] {
  if (replacements.size === 0) {
    return [...messages];
  }
  return messages.map((msg) => {
    if (!msg || typeof msg !== "object") {
      return msg;
    }
    const role = (msg as { role?: unknown }).role;
    if (role !== "user" && role !== "toolResult") {
      return msg;
    }
    const content = (msg as { content?: unknown }).content;
    if (!Array.isArray(content)) {
      return msg;
    }
    let changed = false;
    const nextContent = content.map((block) => {
      if (typeof block !== "object" || block === null || (block as { type?: unknown }).type !== "image") {
        return block;
      }
      const img = block as ImageContent;
      const key = `data:${img.mimeType};base64,${img.data}`;
      const replacement = replacements.get(key);
      if (!replacement) {
        return block;
      }
      changed = true;
      return {
        type: "image",
        data: replacement.base64,
        mimeType: replacement.mimeType
      } satisfies ImageContent;
    });
    if (!changed) {
      return msg;
    }
    return { ...msg, content: nextContent } as AgentMessage;
  });
}

function stripTrailingFailedAssistant(messages: readonly AgentMessage[]): AgentMessage[] {
  const out = [...messages];
  while (out.length > 0) {
    const tail = out[out.length - 1];
    if (tail && typeof tail === "object" && (tail as { role?: unknown }).role === "assistant") {
      const stopReason = (tail as AssistantMessage).stopReason;
      if (stopReason === "error" || stopReason === "aborted") {
        out.pop();
        continue;
      }
    }
    break;
  }
  return out;
}

/**
 * T1/T2 interactive group-chat agent runner powered by `@earendil-works/pi-agent-core@1.10.0`.
 *
 * Implements the 4-zone prefix-cache layout:
 * - Zone 0 (frozen system prompt + canonical 10-tool array)
 * - Zone 1 (frozen epoch core memory snapshot)
 * - Zone 2 (append-only ambient chatter + sanitized QA history)
 * - Zone 3 (ephemeral per-turn tail with CST time, asker, quotes, recent image IDs,
 *   recalled non-core memories, and direct attached images — NEVER committed to Zone 2)
 */
export class T1AgentRunner {
  private readonly config: BotConfig;
  private readonly db: SqliteDatabase;
  private readonly messagesRepo: MessagesRepo;
  private readonly memoryRepo: MemoryRepo;
  private readonly mediaRepo: MediaRepo;
  private readonly epochManager: EpochManager;
  private readonly webSearchService: WebSearchService;
  private readonly skillRegistry: SkillRegistry | undefined;
  private readonly role: ClientRole;
  private readonly shadow: boolean;
  private readonly models: Models | undefined;
  private readonly fetchFn: typeof globalThis.fetch | undefined;
  private readonly usageSink: UsageSink | undefined;
  private readonly quotaTracker: DailyQuotaTracker | undefined;
  private readonly clockMs: () => number;
  private readonly apiKey: string | undefined;
  private readonly onRawPayload: ((payload: Record<string, unknown>) => void) | undefined;

  constructor(options: T1AgentRunnerOptions) {
    this.config = options.config;
    this.db = options.db;
    this.messagesRepo = options.messagesRepo;
    this.memoryRepo = options.memoryRepo;
    this.mediaRepo = options.mediaRepo;
    this.epochManager = options.epochManager;
    this.webSearchService = options.webSearchService;
    this.skillRegistry = options.skillRegistry;
    this.role = options.role ?? "live";
    this.shadow = options.shadow ?? this.role === "shadow";
    this.models = options.models;
    this.fetchFn = options.fetchFn;
    this.usageSink = options.usageSink;
    this.quotaTracker = options.quotaTracker;
    this.clockMs = options.clockMs ?? Date.now;
    this.apiKey = options.apiKey;
    this.onRawPayload = options.onRawPayload;
  }

  /** Execute one interactive turn through the 4-zone prefix-cached `Agent` loop. */
  async runTurn(input: T1RunInput): Promise<T1RunResult> {
    const nowSec = Math.trunc(input.nowSec ?? this.clockMs() / 1000);
    const tz = this.config.limits.timezone;
    const tier: LlmTier = input.tier ?? "t1";
    const maxChunks = Math.max(1, this.config.bot.max_reply_chunks);
    const thinkingEnabled = isThinkingEnabledForTier(this.config.llm, tier);
    const timeoutMs =
      input.timeoutMs ?? (thinkingEnabled ? 30_000 : T1_DEFAULT_TIMEOUT_MS);
    const proactiveMode = input.proactiveMode;
    const isProactive = proactiveMode !== undefined;
    const budgets: T1Budgets = isProactive
      ? { maxRounds: 1, maxSearches: 0, maxTotalToolCalls: 0 }
      : {
          maxRounds: input.budgets?.maxRounds ?? DEFAULT_T1_BUDGETS.maxRounds,
          maxSearches: input.budgets?.maxSearches ?? DEFAULT_T1_BUDGETS.maxSearches,
          maxTotalToolCalls:
            input.budgets?.maxTotalToolCalls ?? DEFAULT_T1_BUDGETS.maxTotalToolCalls
        };
    const effectiveMaxChars = isProactive ? this.config.proactive.max_chars : input.maxChars;

    const skillIndexPrompt = this.skillRegistry?.buildIndexPrompt();
    const zone0Text = buildZone0SystemPrompt(this.config, skillIndexPrompt);
    const zone0Hash = sha256Hex(zone0Text);

    const coreMemories = this.memoryRepo.listCoreMemories(input.groupId, 60, nowSec);
    const freshZone1Text = formatZone1MemorySnapshot(coreMemories);
    const epoch = this.epochManager.getOrCreateActiveEpoch(
      input.groupId,
      zone0Hash,
      freshZone1Text,
      nowSec
    );
    const systemPrompt = `${zone0Text}\n\n${epoch.zone1Text}`;
    const sessionId = buildEpochSessionId(input.groupId, epoch.epochKey);

    const existingEntries = this.epochManager.getEntries(epoch.id);
    const maxSeenMsgId = existingEntries.reduce(
      (maxId, entry) => Math.max(maxId, entry.sourceMsgId ?? 0),
      epoch.lastMsgId
    );

    const rawAmbientPool =
      input.ambientMessages !== undefined
        ? input.ambientMessages
        : this.messagesRepo.getRecentMessages(input.groupId, 100, { includeSelf: true });

    const resolvedEventMsgId =
      input.eventMsgId ??
      (input.event.dedupKey.length > 0
        ? (rawAmbientPool.find(
            (m) => m.groupId === input.groupId && m.dedupKey === input.event.dedupKey
          )?.id ?? null)
        : null);

    const isCurrentEvent = (m: MessageRecord): boolean =>
      (resolvedEventMsgId !== null && m.id === resolvedEventMsgId) ||
      (input.event.dedupKey.length > 0 && m.dedupKey === input.event.dedupKey);

    const ambientCandidates = rawAmbientPool.filter(
      (m) => m.groupId === input.groupId && m.id > maxSeenMsgId && !isCurrentEvent(m)
    );

    if (ambientCandidates.length > 0) {
      this.epochManager.appendAmbientBatch(epoch.id, input.groupId, ambientCandidates, nowSec);
    }

    const zone2Entries = this.epochManager.getEntries(epoch.id);
    const modelId = resolveModelIdForTier(this.config.llm, tier);
    const model = buildMagpieModel(this.config, this.role, modelId);
    const zone2Messages = zone2Entries.map((entry) =>
      zone2EntryToMessage(entry, model.id, model.provider)
    );

    const turnState = createTurnToolState(input.groupId, input.event.senderKey, nowSec);
    const tools = createCanonicalTools(
      {
        db: this.db,
        messagesRepo: this.messagesRepo,
        memoryRepo: this.memoryRepo,
        mediaRepo: this.mediaRepo,
        skillRegistry: this.skillRegistry,
        webSearchService: this.webSearchService,
        timezone: tz,
        maxImageBytes: this.config.vision.max_image_bytes,
        maxBodyBytes: this.config.vision.max_body_bytes
      },
      turnState
    );

    const roster = this.memoryRepo.getRoster(input.groupId, nowSec);
    const askerName =
      roster.resolveDisplayName(input.event.senderName, input.groupId) ?? input.event.senderName;
    const rawQuery = (input.queryText ?? input.event.content ?? "").trim();

    // Prepare direct attached image(s) from the event or its quoted message.
    const attachedImages: AttachedImageSource[] = [];
    const seenMediaKeys = new Set<string>();
    const loadDirectImage = async (
      msgId: number | null,
      filePath: string | null
    ): Promise<void> => {
      if (!filePath) {
        return;
      }
      const dedupKey = msgId !== null ? `msg:${msgId}` : `path:${filePath}`;
      if (seenMediaKeys.has(dedupKey) || seenMediaKeys.has(`path:${filePath}`)) {
        return;
      }
      seenMediaKeys.add(dedupKey);
      seenMediaKeys.add(`path:${filePath}`);
      try {
        const prepared = await prepareImageForModel(filePath, {
          detail: "high",
          maxImageBytes: this.config.vision.max_image_bytes,
          maxBodyBytes: this.config.vision.max_body_bytes
        });
        const dataUrl = `data:${prepared.mimeType};base64,${prepared.base64}`;
        turnState.imageDetails.set(dataUrl, prepared.detail);
        attachedImages.push({
          msgId,
          filePath,
          dataUrl,
          detail: prepared.detail,
          isPlaceholder: prepared.isPlaceholder
        });
      } catch {
        // Leave explicit note in Zone 3 without silently hallucinating image contents.
      }
    };

    const eventMediaAsset =
      input.eventMsgId != null
        ? this.mediaRepo.getByMsgId(input.groupId, input.eventMsgId)
        : null;
    if (eventMediaAsset) {
      await loadDirectImage(input.eventMsgId ?? null, eventMediaAsset.path);
    } else if (input.event.mediaPath) {
      await loadDirectImage(input.eventMsgId ?? null, input.event.mediaPath);
    }

    const quoteMediaAsset =
      input.quoteMsgId != null
        ? this.mediaRepo.getByMsgId(input.groupId, input.quoteMsgId)
        : null;
    if (quoteMediaAsset) {
      await loadDirectImage(input.quoteMsgId ?? null, quoteMediaAsset.path);
    }

    // Build ephemeral Zone 3 message (NEVER persisted to Zone 2).
    const recentMedia = this.mediaRepo.listRecentGroupMedia(input.groupId, 8);
    const recentMediaHints = recentMedia
      .filter((m) => m.msgId !== null)
      .map((m) => {
        const sum = m.summary ? ` ${sanitizeUntrusted(m.summary.slice(0, 24))}` : "";
        return `[图 #${m.msgId}${sum}]`;
      });

    const recalledHits = rawQuery
      ? this.memoryRepo
          .searchMemories(input.groupId, rawQuery, 6, nowSec)
          .filter((hit) => hit.item.scope !== "core")
      : [];

    const zone3Lines: string[] = [
      `[本轮上下文 时间=${formatTs(nowSec, tz)} CST]`
    ];
    const recentAssistantTexts = collectRecentAssistantTexts(
      zone2Entries,
      rawAmbientPool,
      EMOJI_HINT_RECENT_REPLIES
    );
    const recentEmojiDisplay: string[] = [];
    const recentEmojiKeys = new Set<string>();
    for (const text of recentAssistantTexts) {
      for (const emoji of extractEmojis(text)) {
        const key = normalizeEmojiKey(emoji);
        if (!recentEmojiKeys.has(key)) {
          recentEmojiKeys.add(key);
          recentEmojiDisplay.push(emoji);
        }
      }
    }
    const recent2BlockedKeys = new Set<string>();
    for (const text of recentAssistantTexts.slice(0, EMOJI_HARD_BLOCK_RECENT_REPLIES)) {
      for (const emoji of extractEmojis(text)) {
        recent2BlockedKeys.add(normalizeEmojiKey(emoji));
      }
    }
    if (recentMediaHints.length > 0) {
      zone3Lines.push(`近期群图ID: ${recentMediaHints.join(" ")}`);
    }
    if (recalledHits.length > 0) {
      zone3Lines.push("<recalled_memory>");
      for (const hit of recalledHits) {
        zone3Lines.push(`- ${sanitizeUntrusted(hit.item.content)}`);
      }
      zone3Lines.push("</recalled_memory>");
    }
    if (input.event.quoteContent || input.quoteMsgId != null) {
      const qSender = input.event.quoteSender
        ? sanitizeUntrusted(
            roster.resolveDisplayName(input.event.quoteSender, input.groupId) ??
              input.event.quoteSender
          )
        : "群友";
      const qIdHint = input.quoteMsgId != null ? ` [#${input.quoteMsgId}]` : "";
      const qBody = input.event.quoteContent
        ? sanitizeUntrusted(input.event.quoteContent)
        : "[图片]";
      zone3Lines.push(`<untrusted>引用${qIdHint} ${qSender}: ${qBody}</untrusted>`);
    }
    for (const img of attachedImages) {
      if (img.isPlaceholder) {
        const tag = img.msgId !== null ? `#${img.msgId}` : "当前";
        zone3Lines.push(`[图 ${tag} 检测为占位或模糊图，请勿臆测画面内容]`);
      }
    }
    const questionImgHint =
      input.event.kind === "image" && input.eventMsgId != null
        ? ` [图 #${input.eventMsgId}]`
        : "";
    zone3Lines.push(
      `提问者(${sanitizeUntrusted(askerName)}): ${sanitizeUntrusted(rawQuery || "（发了一张图片）")}${questionImgHint}`
    );
    if (proactiveMode !== undefined) {
      zone3Lines.push(
        buildProactiveModeInstruction(proactiveMode, this.config.proactive.followup_window_sec)
      );
    }
    if (recentEmojiDisplay.length > 0) {
      zone3Lines.push(
        `[表达提醒] 最近刚用过 ${recentEmojiDisplay.join(" ")}，这轮优先换其他不同类型的 emoji，丰富多样地搭配。`
      );
    }

    const zone3Content: (TextContent | ImageContent)[] = [
      { type: "text", text: zone3Lines.join("\n") },
      ...attachedImages.map((img): ImageContent => {
        const commaIdx = img.dataUrl.indexOf(",");
        const header = img.dataUrl.slice(5, commaIdx);
        const mimeType = header.split(";")[0] ?? "image/png";
        const data = img.dataUrl.slice(commaIdx + 1);
        return { type: "image", data, mimeType };
      })
    ];
    const zone3Message: UserMessage = {
      role: "user",
      content: zone3Content,
      timestamp: nowSec * 1000
    };

    // Budget & DSML retry state scoped to this turn.
    let toolRoundsUsed = 0;
    let totalToolCalls = 0;
    let searchCalls = 0;
    let forceNoTools = false;
    const seenAssistantMsgs = new WeakSet<object>();

    const streamFn = createMagpieStreamFn({
      config: this.config,
      role: this.role,
      tier,
      shadow: this.shadow,
      groupId: input.groupId,
      models: this.models,
      fetchFn: this.fetchFn,
      usageSink: this.usageSink,
      quotaTracker: this.quotaTracker,
      clockMs: this.clockMs,
      getImageDetail: (url) => turnState.imageDetails.get(url) ?? "high",
      onRawPayload: this.onRawPayload,
      forceToolChoiceNone: () => forceNoTools,
      apiKey: this.apiKey,
      temperature: T1_TEMPERATURE
    });

    const beforeToolCall = async (
      ctx: BeforeToolCallContext
    ): Promise<BeforeToolCallResult | undefined> => {
      if (forceNoTools) {
        return {
          block: true,
          reason: "本轮禁止继续调用工具，请直接用简洁纯文本回答群友。"
        };
      }
      if (!seenAssistantMsgs.has(ctx.assistantMessage)) {
        seenAssistantMsgs.add(ctx.assistantMessage);
        toolRoundsUsed += 1;
      }
      if (toolRoundsUsed > budgets.maxRounds) {
        return {
          block: true,
          reason: "本轮工具预算已用完，请直接用简洁纯文本回答群友。"
        };
      }
      if (totalToolCalls >= budgets.maxTotalToolCalls) {
        return {
          block: true,
          reason: "本轮工具预算已用完，请直接用简洁纯文本回答群友。"
        };
      }
      if (ctx.toolCall.name === "web_search" && searchCalls >= budgets.maxSearches) {
        return {
          block: true,
          reason: "本轮搜索预算已用完，请直接用已有信息回答群友。"
        };
      }
      totalToolCalls += 1;
      if (ctx.toolCall.name === "web_search") {
        searchCalls += 1;
      }
      return undefined;
    };

    const createAgent = (initialMessages: AgentMessage[]): Agent =>
      new Agent({
        initialState: {
          systemPrompt,
          model,
          thinkingLevel: thinkingEnabled ? "medium" : "off",
          tools,
          messages: initialMessages
        },
        convertToLlm: safeConvertToLlm,
        streamFn,
        beforeToolCall,
        sessionId
      });

    let timedOut = false;
    let externallyAborted = false;
    let visionRetried = false;
    let visionFailed = false;
    let dsmlRetried = false;
    let activeAgent: Agent | null = null;

    const makeProactiveSkip = (params?: {
      dsmlRetried?: boolean;
      visionRetried?: boolean;
      visionFailed?: boolean;
      timedOut?: boolean;
      errorMessage?: string | undefined;
    }): T1RunResult => ({
      ok: true,
      skipped: true,
      reply: "",
      chunks: [],
      epochKey: epoch.epochKey,
      sessionId,
      mentions: turnState.mentions,
      escalation: turnState.escalation,
      dsmlRetried: params?.dsmlRetried ?? dsmlRetried,
      visionRetried: params?.visionRetried ?? visionRetried,
      visionFailed: params?.visionFailed ?? visionFailed,
      timedOut: params?.timedOut ?? false,
      committedToZone2: false,
      shouldCompact: this.epochManager.shouldCompact(epoch, nowSec),
      proposedMemoryIds: turnState.proposedMemoryIds,
      errorMessage: params?.errorMessage
    });

    const timer = setTimeout(() => {
      timedOut = true;
      activeAgent?.abort();
    }, timeoutMs);

    const onExternalAbort = (): void => {
      externallyAborted = true;
      activeAgent?.abort();
    };
    if (input.signal) {
      if (input.signal.aborted) {
        onExternalAbort();
      } else {
        input.signal.addEventListener("abort", onExternalAbort, { once: true });
      }
    }

    try {
      let agent = createAgent(zone2Messages);
      activeAgent = agent;

      if (!externallyAborted && !timedOut) {
        await agent.prompt(zone3Message);
      }

      let outcome = extractFinalAssistantText(agent.state.messages);

      // Single HTTP 400/413/422 vision downscale retry — NEVER silently drop images.
      const hasAnyImages =
        attachedImages.length > 0 || turnState.inspectedImages.length > 0;
      const isVisionError =
        outcome.lastError !== undefined &&
        outcome.lastError.includes(VISION_PAYLOAD_ERROR_PREFIX);

      if (isVisionError && hasAnyImages && !timedOut && !externallyAborted) {
        visionRetried = true;
        const replacements = new Map<
          string,
          { base64: string; mimeType: "image/png" | "image/jpeg" | "image/webp" }
        >();
        const sources: Array<{ filePath: string; region?: CropRegion | undefined; dataUrl: string }> = [
          ...attachedImages.map((img) => ({
            filePath: img.filePath,
            dataUrl: img.dataUrl
          })),
          ...turnState.inspectedImages.map((img) => ({
            filePath: img.filePath,
            region: img.region,
            dataUrl: img.dataUrl
          }))
        ];
        let downscaleOk = true;
        for (const src of sources) {
          if (replacements.has(src.dataUrl)) {
            continue;
          }
          try {
            const fallbackOpts: { region?: CropRegion; maxBodyBytes?: number } = {
              maxBodyBytes: this.config.vision.max_body_bytes
            };
            if (src.region !== undefined) {
              fallbackOpts.region = src.region;
            }
            const downscaled = await prepareDownscaledFallback(src.filePath, fallbackOpts);
            const nextUrl = `data:${downscaled.mimeType};base64,${downscaled.base64}`;
            replacements.set(src.dataUrl, {
              base64: downscaled.base64,
              mimeType: downscaled.mimeType
            });
            turnState.imageDetails.set(nextUrl, "low");
          } catch {
            downscaleOk = false;
            break;
          }
        }

        if (!downscaleOk) {
          visionFailed = true;
          if (isProactive) {
            return makeProactiveSkip({
              visionRetried,
              visionFailed: true,
              errorMessage: outcome.lastError
            });
          }
          return {
            ok: false,
            reply: VISION_FAIL_FALLBACK,
            chunks: [VISION_FAIL_FALLBACK],
            epochKey: epoch.epochKey,
            sessionId,
            mentions: turnState.mentions,
            escalation: turnState.escalation,
            dsmlRetried,
            visionRetried,
            visionFailed: true,
            timedOut: false,
            committedToZone2: false,
            shouldCompact: this.epochManager.shouldCompact(epoch, nowSec),
            proposedMemoryIds: turnState.proposedMemoryIds,
            errorMessage: outcome.lastError
          };
        }

        const cleanedMessages = patchMessageImages(
          stripTrailingFailedAssistant(agent.state.messages),
          replacements
        );
        agent = createAgent(cleanedMessages);
        activeAgent = agent;
        await agent.continue();
        outcome = extractFinalAssistantText(agent.state.messages);

        if (
          outcome.lastError !== undefined &&
          outcome.lastError.includes(VISION_PAYLOAD_ERROR_PREFIX)
        ) {
          visionFailed = true;
          if (isProactive) {
            return makeProactiveSkip({
              visionRetried,
              visionFailed: true,
              errorMessage: outcome.lastError
            });
          }
          return {
            ok: false,
            reply: VISION_FAIL_FALLBACK,
            chunks: [VISION_FAIL_FALLBACK],
            epochKey: epoch.epochKey,
            sessionId,
            mentions: turnState.mentions,
            escalation: turnState.escalation,
            dsmlRetried,
            visionRetried,
            visionFailed: true,
            timedOut: false,
            committedToZone2: false,
            shouldCompact: this.epochManager.shouldCompact(epoch, nowSec),
            proposedMemoryIds: turnState.proposedMemoryIds,
            errorMessage: outcome.lastError
          };
        }
      }

      if (timedOut || outcome.lastStopReason === "aborted") {
        const isTimeout = timedOut;
        const abortReply = isTimeout ? TIMEOUT_FALLBACK : GENERIC_ERROR_FALLBACK;
        if (isProactive) {
          return makeProactiveSkip({
            timedOut: isTimeout,
            errorMessage: isTimeout ? "timeout" : (outcome.lastError ?? "aborted")
          });
        }
        return {
          ok: false,
          reply: abortReply,
          chunks: [abortReply],
          epochKey: epoch.epochKey,
          sessionId,
          mentions: turnState.mentions,
          escalation: turnState.escalation,
          dsmlRetried,
          visionRetried,
          visionFailed,
          timedOut: isTimeout,
          committedToZone2: false,
          shouldCompact: this.epochManager.shouldCompact(epoch, nowSec),
          proposedMemoryIds: turnState.proposedMemoryIds,
          errorMessage: isTimeout ? "timeout" : (outcome.lastError ?? "aborted")
        };
      }

      if (!outcome.text && outcome.lastError !== undefined) {
        if (isProactive) {
          return makeProactiveSkip({ errorMessage: outcome.lastError });
        }
        return {
          ok: false,
          reply: GENERIC_ERROR_FALLBACK,
          chunks: [GENERIC_ERROR_FALLBACK],
          epochKey: epoch.epochKey,
          sessionId,
          mentions: turnState.mentions,
          escalation: turnState.escalation,
          dsmlRetried,
          visionRetried,
          visionFailed,
          timedOut: false,
          committedToZone2: false,
          shouldCompact: this.epochManager.shouldCompact(epoch, nowSec),
          proposedMemoryIds: turnState.proposedMemoryIds,
          errorMessage: outcome.lastError
        };
      }

      // Layer 2 DSML detection + clean synthesis retry preserving canonical 10-tool array.
      let rawReply = outcome.text;
      if (needsDsmlRetry(rawReply) && !timedOut && !externallyAborted) {
        dsmlRetried = true;
        forceNoTools = true;
        await agent.prompt(DSML_RETRY_PROMPT);
        const retryOutcome = extractFinalAssistantText(agent.state.messages);
        if (
          timedOut ||
          retryOutcome.lastStopReason === "error" ||
          retryOutcome.lastStopReason === "aborted"
        ) {
          if (isProactive) {
            return makeProactiveSkip({
              errorMessage: timedOut
                ? "timeout"
                : (retryOutcome.lastError ?? retryOutcome.lastStopReason)
            });
          }
          return {
            ok: false,
            reply: timedOut ? TIMEOUT_FALLBACK : GENERIC_ERROR_FALLBACK,
            chunks: [timedOut ? TIMEOUT_FALLBACK : GENERIC_ERROR_FALLBACK],
            epochKey: epoch.epochKey,
            sessionId,
            mentions: turnState.mentions,
            escalation: turnState.escalation,
            dsmlRetried,
            visionRetried,
            visionFailed,
            timedOut,
            committedToZone2: false,
            shouldCompact: this.epochManager.shouldCompact(epoch, nowSec),
            proposedMemoryIds: turnState.proposedMemoryIds,
            errorMessage: timedOut
              ? "timeout"
              : (retryOutcome.lastError ?? retryOutcome.lastStopReason)
          };
        }
        if (retryOutcome.text) {
          rawReply = retryOutcome.text;
        }
      }

      // Proactive mode: empty reply or explicit [SKIP] -> silent skip, no Zone 2 commit.
      if (isProactive && (rawReply.trim().length === 0 || isProactiveSkipToken(rawReply))) {
        return makeProactiveSkip();
      }

      // Layer 3 hard outbound enforcement + emoji anti-repeat hard dedup.
      const applyEmojiDedup = (cleaned: string): string => {
        if (recent2BlockedKeys.size === 0) {
          return cleaned;
        }
        const deduped = stripDisallowedEmojis(cleaned, recent2BlockedKeys);
        if (deduped.trim().length > 0) {
          return deduped;
        }
        // Proactive replies with nothing left after stripping become a silent skip;
        // normal replies keep the original text instead of falling back.
        return isProactive ? "" : cleaned;
      };
      let finalReply: string;
      let chunks: string[];
      if (effectiveMaxChars !== undefined) {
        finalReply = applyEmojiDedup(
          enforceOutboundHygiene(rawReply, {
            botName: this.config.bot.name,
            maxChars: effectiveMaxChars,
            stripModelNames: true
          })
        );
        chunks = [finalReply];
      } else {
        const chunkChars =
          searchCalls > 0
            ? Math.max(this.config.bot.max_reply_chars, this.config.bot.max_search_reply_chars)
            : this.config.bot.max_reply_chars;
        const cleaned = applyEmojiDedup(
          enforceOutboundHygiene(rawReply, {
            botName: this.config.bot.name,
            maxChars: Math.max(chunkChars * maxChunks * 2, 4096),
            stripModelNames: true
          })
        );
        const split = splitSmartChunks(cleaned, chunkChars, maxChunks);
        chunks = split.length > 0 ? split : [cleaned];
        finalReply = chunks.join("\n");
      }

      if (isProactive && finalReply.trim().length === 0) {
        return makeProactiveSkip();
      }
      if (isProactive && isProactiveSkipToken(finalReply)) {
        return makeProactiveSkip();
      }

      // Commit clean QA turn to Zone 2 ONLY (ZERO base64, ZERO Zone 3 metadata).
      let committedToZone2 = false;
      if (!input.skipZone2Commit) {
        const imgIdsForZone2 = new Set<number>();
        for (const img of attachedImages) {
          if (img.msgId !== null) {
            imgIdsForZone2.add(img.msgId);
          }
        }
        for (const img of turnState.inspectedImages) {
          imgIdsForZone2.add(img.msgId);
        }
        const imgPlaceholders = [...imgIdsForZone2]
          .sort((a, b) => a - b)
          .map((id) => `[图 #${id}]`)
          .join(" ");
        const cleanQuery = stripInlineDataUris(sanitizeUntrusted(rawQuery || "（图片）"));
        const cleanUserLine = `[提问] ${sanitizeUntrusted(askerName)}: ${cleanQuery}${imgPlaceholders ? ` ${imgPlaceholders}` : ""}`;
        const cleanAssistantLine = stripAssistantLabel(stripInlineDataUris(finalReply));
        this.epochManager.appendQaTurn(
          epoch.id,
          input.groupId,
          cleanUserLine,
          cleanAssistantLine,
          resolvedEventMsgId,
          nowSec
        );
        committedToZone2 = true;
      }

      const refreshedEpoch = this.epochManager.getOrCreateActiveEpoch(
        input.groupId,
        zone0Hash,
        epoch.zone1Text,
        nowSec
      );
      return {
        ok: true,
        reply: finalReply,
        chunks,
        epochKey: epoch.epochKey,
        sessionId,
        mentions: turnState.mentions,
        escalation: turnState.escalation,
        dsmlRetried,
        visionRetried,
        visionFailed: false,
        timedOut: false,
        committedToZone2,
        shouldCompact: this.epochManager.shouldCompact(refreshedEpoch, nowSec),
        proposedMemoryIds: turnState.proposedMemoryIds
      };
    } finally {
      clearTimeout(timer);
      if (input.signal) {
        input.signal.removeEventListener("abort", onExternalAbort);
      }
    }
  }

  /** Execute `/搜 <query>` directly through `WebSearchService` with outbound hygiene. */
  async runSearchCommand(params: {
    groupId: string;
    userKey: string;
    query: string;
    recencyDays?: number | undefined;
    maxChars?: number | undefined;
    signal?: AbortSignal | undefined;
  }): Promise<{
    ok: boolean;
    text: string;
    chunks?: string[] | undefined;
    provider: string;
    cached: boolean;
    error?: string | undefined;
  }> {
    const searchArgs: {
      query: string;
      groupId: string;
      userKey: string;
      recencyDays?: number;
      signal?: AbortSignal;
    } = {
      query: params.query,
      groupId: params.groupId,
      userKey: params.userKey
    };
    if (params.recencyDays !== undefined) {
      searchArgs.recencyDays = params.recencyDays;
    }
    if (params.signal !== undefined) {
      searchArgs.signal = params.signal;
    }

    const res = await this.webSearchService.search(searchArgs);
    if (!res.ok) {
      const errorText = enforceOutboundHygiene(res.error ?? "搜索暂时不可用", {
        botName: this.config.bot.name,
        maxChars: params.maxChars ?? this.config.bot.max_search_reply_chars,
        stripModelNames: true
      });
      return {
        ok: false,
        text: errorText,
        chunks: [errorText],
        provider: res.provider,
        cached: res.cached,
        error: res.error
      };
    }

    const summaryLines =
      res.hits.length > 0
        ? res.hits.slice(0, 4).map((hit) => {
            const snippet = hit.snippet.replace(/\s+/g, " ").trim().slice(0, 80);
            return `${hit.title}${snippet ? `：${snippet}` : ""} ${hit.url}`;
          })
        : ["未找到相关结果"];

    let text: string;
    let chunks: string[];
    if (params.maxChars !== undefined) {
      text = enforceOutboundHygiene(summaryLines.join("\n"), {
        botName: this.config.bot.name,
        maxChars: params.maxChars,
        stripModelNames: true
      });
      chunks = [text];
    } else {
      const chunkChars = Math.max(
        this.config.bot.max_reply_chars,
        this.config.bot.max_search_reply_chars
      );
      const maxChunks = Math.max(1, this.config.bot.max_reply_chunks);
      const cleaned = enforceOutboundHygiene(summaryLines.join("\n"), {
        botName: this.config.bot.name,
        maxChars: Math.max(chunkChars * maxChunks * 2, 4096),
        stripModelNames: true
      });
      const split = splitSmartChunks(cleaned, chunkChars, maxChunks);
      chunks = split.length > 0 ? split : [cleaned];
      text = chunks.join("\n");
    }
    return {
      ok: true,
      text,
      chunks,
      provider: res.provider,
      cached: res.cached
    };
  }
}
