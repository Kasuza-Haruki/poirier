import type { BotConfig } from "../config.js";
import type { T1AgentRunner } from "../agent/t1-runner.js";
import type { DriverEvent, TransportAdapter } from "../driver/contract.js";
import type { OutboundGateway } from "../gateway/outbound-gateway.js";
import { isProactiveSkipToken } from "../llm/dsml-filter.js";
import { stripQuoteBlock } from "../llm/text.js";
import type { GroupCompactor } from "../memory/compactor.js";
import type { AliasMatcher } from "../plugins/builtin/alias.js";
import { runCompactCommand } from "../plugins/builtin/compact-cmd.js";
import { verifyOwner } from "../plugins/builtin/owner.js";
import type {
  BotControlPort,
  CardRendererPort,
  PluginContext,
  PluginRegistry
} from "../plugins/types.js";
import { formatSwarmAck, type SwarmPolicy } from "../router/policy.js";
import type { ProactiveController } from "../router/proactive.js";
import type { MessageRouter } from "../router/router.js";
import type { InboxRepo } from "../store/inbox-repo.js";
import type { SwarmJobsRepo } from "../store/jobs-repo.js";
import { type MediaRepo, saveIncomingMediaB64 } from "../store/media-repo.js";
import type { MemoryRepo } from "../store/memory-repo.js";
import type { MessagesRepo } from "../store/messages-repo.js";
import type { SwarmReconciler } from "../swarm/reconciler.js";
import type { ResearchWorker } from "../swarm/research-worker.js";
import type { OcrWorker } from "./ocr-worker.js";

export const DEFAULT_INBOX_BATCH_SIZE = 20;
export const DEFAULT_INBOX_POLL_INTERVAL_MS = 250;

const SELF_ECHO_TTL_SEC = 30;
const SELF_ECHO_MIN_NORM_LEN = 6;
const SELF_ECHO_MAX_ENTRIES_PER_GROUP = 50;

const T3_INTENT_HINT_RE =
  /(?:写(?:个|一个|份)?脚本|跑(?:一下|个)?代码|运行代码|执行代码|运行脚本|算一下数据|做(?:个|一份)?数据分析|数据分析|生成(?:个|张)?图表|画(?:个|张)?(?:折线图|柱状图|饼图|散点图|图表)|爬虫|批量处理|深度报告|导出(?:csv|excel|图表)|沙盒)/i;

export interface InboxDispatcherLogger {
  info?(message: string): void;
  warn(message: string): void;
  error?(message: string): void;
}

export interface InboxDispatcherOptions {
  config: BotConfig;
  adapter: TransportAdapter;
  gateway: OutboundGateway;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  mediaRepo: MediaRepo;
  inboxRepo: InboxRepo;
  ocrWorker: OcrWorker;
  registry: PluginRegistry;
  router: MessageRouter;
  policy: SwarmPolicy;
  jobsRepo: SwarmJobsRepo;
  t1Runner: T1AgentRunner;
  researchWorker: ResearchWorker;
  reconciler: SwarmReconciler;
  aliasMatcher: AliasMatcher;
  control: BotControlPort;
  proactiveController?: ProactiveController | undefined;
  renderer?: CardRendererPort | undefined;
  compactor?: GroupCompactor | undefined;
  shadowMode?: boolean | undefined;
  nowSec?: (() => number) | undefined;
  batchSize?: number | undefined;
  pollIntervalMs?: number | undefined;
  logger?: InboxDispatcherLogger | undefined;
}

function summarizeError(err: unknown): string {
  const raw = err instanceof Error ? err.message || err.name : String(err);
  return raw.replace(/\s+/g, " ").trim().slice(0, 240) || "unknown_error";
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

function normalizeName(name: string): string {
  return name.trim().replace(/^@+/, "").replace(/\s+/g, " ").toLowerCase();
}

function isGroupAllowed(config: BotConfig, groupId: string): boolean {
  const allowed = config.bot.allowed_groups;
  if (allowed.includes("*")) {
    return true;
  }
  return allowed.includes(groupId);
}

function extractQuoteMsgId(event: DriverEvent): number | null {
  const raw = event.raw;
  if (!raw) {
    return null;
  }
  const candidate = raw["quote_msg_id"] ?? raw["quoteMsgId"];
  if (typeof candidate === "number" && Number.isSafeInteger(candidate) && candidate > 0) {
    return candidate;
  }
  return null;
}

const ASCII_ONLY_RE = /^[\x00-\x7f]+$/;

// Fruit, idiom, and food compounds that contain 梨 but are not a call-name.
const LI_COMPOUND_RE =
  /冰糖雪梨|库尔勒香梨|带雨梨花|孔融让梨|雪花梨|砀山梨|香酥梨|鸭嘴梨|分梨|皇冠梨|丰水梨|南果梨|秋月梨|雪梨|鸭梨|凤梨|鳄梨|冻梨|香梨|贡梨|酥梨|白梨|青梨|红梨|啤梨|梨子|梨儿|梨花|梨树|梨园|梨膏|梨汤|梨汁|梨水|梨肉|梨核|梨皮|梨干|梨涡|梨形|梨木|梨白/g;
// Quantifier or food-verb prefixes directly before 梨 (e.g. 一个梨, 买个梨, 吃梨, 卖梨).
const LI_QUANTIFIER_VERB_RE =
  /把梨(?:给|洗|切|削|啃|吃|炖|烤|蒸)|(?:吃|买|削|啃|切|炖|烤|蒸|洗|摘|剥|咬|种|卖)了?(?:[一二两三四五六七八九十半几整每]?[个颗只斤箱袋份])?梨|(?:[一二两三四五六七八九十半几整每]|这|那)[个颗只斤箱袋份]梨/g;

function matchLiCallName(text: string): boolean {
  const stripped = text.replace(LI_COMPOUND_RE, "").replace(LI_QUANTIFIER_VERB_RE, "");
  return stripped.includes("梨");
}

function matchSingleCjkCallName(text: string, ch: string): boolean {
  const c = escapeRegExp(ch);
  if (new RegExp(`^${c}[！!？?~～。\\s]*$`).test(text)) {
    return true;
  }
  if (
    new RegExp(
      `^${c}(?:[,，、:：!\\s！？?]|呀|啊|呢|妹|姐|哥|你|帮|来|看|评|说|觉得|快|给|在|咋|怎|问|懂|知)`
    ).test(text)
  ) {
    return true;
  }
  if (new RegExp(`(?:问问|问下|叫|喊|找|老|牢|小)${c}(?![子花膏汁茶树园])`).test(text)) {
    return true;
  }
  return false;
}

function matchCallName(text: string, name: string): boolean {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return false;
  }
  if (trimmed === "梨") {
    return matchLiCallName(text);
  }
  if (trimmed === "梨猫") {
    return /(?<![雪鸭凤冻秋])梨猫/.test(text);
  }
  if (trimmed === "狸猫") {
    return /(?<!(?:[大橘黑白花野只]|一只|几只|家(?:的)?|田园|中华|流浪|宠物|养了?))狸猫/.test(
      text
    );
  }
  const chars = Array.from(trimmed);
  if (ASCII_ONLY_RE.test(trimmed)) {
    const normalized = text.normalize("NFKC");
    const re = new RegExp(`(?<![A-Za-z0-9_])${escapeRegExp(trimmed)}(?![A-Za-z0-9_])`, "i");
    return re.test(normalized);
  }
  if (chars.length === 1) {
    return matchSingleCjkCallName(text, trimmed);
  }
  return text.toLowerCase().includes(trimmed.toLowerCase());
}

function matchesAnyCallName(text: string, callNames: readonly string[]): boolean {
  for (const name of callNames) {
    if (matchCallName(text, name)) {
      return true;
    }
  }
  return false;
}

function detectAddressing(
  event: DriverEvent,
  config: BotConfig,
  textWithoutQuote: string,
  aliasMatcher: AliasMatcher,
  ctx: PluginContext
): { isAddressed: boolean; isSlashCmd: boolean; firstToken: string; strippedText: string } {
  const isSlashCmd = event.kind === "text" && textWithoutQuote.startsWith("/");
  const firstToken = isSlashCmd ? (textWithoutQuote.split(/\s+/, 1)[0] ?? "") : "";

  const explicitBotNames = [...new Set([config.bot.name, ...config.bot.mention_names])]
    .map((n) => n.trim())
    .filter((n) => n.length > 0)
    .sort((a, b) => b.length - a.length);
  const botNames = [
    ...new Set([config.bot.name, ...config.bot.mention_names, ...config.bot.call_names])
  ]
    .map((n) => n.trim())
    .filter((n) => n.length > 0)
    .sort((a, b) => b.length - a.length);
  const botNormSet = new Set(botNames.map(normalizeName));
  const explicitNormSet = new Set(explicitBotNames.map(normalizeName));

  const mentionedInArray = event.mentions.some((m) => botNormSet.has(normalizeName(m)));
  const callNameAllowed = event.mentions.length === 0 || mentionedInArray;
  const prefixCandidateNames = callNameAllowed
    ? botNames
    : botNames.filter((name) => explicitNormSet.has(normalizeName(name)));
  const quoteSenderNorm = event.quoteSender ? normalizeName(event.quoteSender) : "";
  const quotedBot = quoteSenderNorm.length > 0 && botNormSet.has(quoteSenderNorm);

  let prefixMatched = false;
  let stripped = textWithoutQuote;
  if (event.kind === "text" && textWithoutQuote.length > 0) {
    for (const name of prefixCandidateNames) {
      const re = new RegExp(`^@?${escapeRegExp(name)}(?:[\\s\\u2005,:，：]+|$)`, "i");
      const match = re.exec(textWithoutQuote);
      if (match !== null) {
        prefixMatched = true;
        stripped = textWithoutQuote.slice(match[0].length).trim();
        break;
      }
    }
  }

  if (mentionedInArray && !prefixMatched && stripped.length > 0) {
    for (const name of botNames) {
      const inlineRe = new RegExp(`@${escapeRegExp(name)}[\\s\\u2005]*`, "gi");
      stripped = stripped.replace(inlineRe, "");
    }
    stripped = stripped.trim();
  }

  if (isSlashCmd || mentionedInArray || prefixMatched) {
    const strippedText = quotedBot && stripped.length === 0 ? "（引用回复）" : stripped;
    return {
      isAddressed: true,
      isSlashCmd,
      firstToken,
      strippedText
    };
  }

  if (quotedBot) {
    return {
      isAddressed: true,
      isSlashCmd: false,
      firstToken: "",
      strippedText: stripped.length > 0 ? stripped : "（引用回复）"
    };
  }

  if (
    event.kind === "text" &&
    callNameAllowed &&
    matchesAnyCallName(textWithoutQuote, [...config.bot.call_names, ...config.bot.mention_names])
  ) {
    return {
      isAddressed: true,
      isSlashCmd: false,
      firstToken: "",
      strippedText: textWithoutQuote
    };
  }

  const aliasMatch = aliasMatcher.match(event, ctx);
  if (aliasMatch !== null) {
    return {
      isAddressed: true,
      isSlashCmd: false,
      firstToken: "",
      strippedText: aliasMatch.question
    };
  }

  return {
    isAddressed: false,
    isSlashCmd: false,
    firstToken: "",
    strippedText: textWithoutQuote
  };
}

/**
 * 4-lane non-blocking inbound event dispatcher.
 *
 * - T0 deterministic commands run immediately and NEVER wait on the per-group T1 chain.
 * - T1 interactive agent turns serialize per group via `groupQueues`.
 * - T2 deep research submits asynchronously to `ResearchWorker` (global cap 2).
 * - T3 heavy sandbox jobs persist into `SwarmJobsRepo` and wake `SwarmReconciler`.
 */
export class InboxDispatcher {
  private readonly config: BotConfig;
  private readonly adapter: TransportAdapter;
  private readonly gateway: OutboundGateway;
  private readonly messagesRepo: MessagesRepo;
  private readonly memoryRepo: MemoryRepo;
  private readonly mediaRepo: MediaRepo;
  private readonly inboxRepo: InboxRepo;
  private readonly ocrWorker: OcrWorker;
  private readonly registry: PluginRegistry;
  private readonly router: MessageRouter;
  private readonly jobsRepo: SwarmJobsRepo;
  private readonly t1Runner: T1AgentRunner;
  private readonly researchWorker: ResearchWorker;
  private readonly reconciler: SwarmReconciler;
  private readonly aliasMatcher: AliasMatcher;
  private readonly control: BotControlPort;
  private readonly proactiveController: ProactiveController | undefined;
  private readonly renderer: CardRendererPort | undefined;
  private readonly compactor: GroupCompactor | undefined;
  private readonly shadowMode: boolean;
  private readonly nowSec: () => number;
  private readonly batchSize: number;
  private readonly pollIntervalMs: number;
  private readonly logger: InboxDispatcherLogger;

  private readonly groupQueues = new Map<string, Promise<void>>();
  private readonly recentBotEchoes = new Map<
    string,
    Array<{ norm: string; expiresAtSec: number }>
  >();
  private readonly activeT1Tasks = new Set<Promise<void>>();
  private readonly activeCompactTasks = new Set<Promise<void>>();
  private timer: ReturnType<typeof setInterval> | null = null;
  private inflightDrain: Promise<number> | null = null;
  private stopped = false;

  constructor(options: InboxDispatcherOptions) {
    this.config = options.config;
    this.adapter = options.adapter;
    this.gateway = options.gateway;
    this.messagesRepo = options.messagesRepo;
    this.memoryRepo = options.memoryRepo;
    this.mediaRepo = options.mediaRepo;
    this.inboxRepo = options.inboxRepo;
    this.ocrWorker = options.ocrWorker;
    this.registry = options.registry;
    this.router = options.router;
    this.jobsRepo = options.jobsRepo;
    this.t1Runner = options.t1Runner;
    this.researchWorker = options.researchWorker;
    this.reconciler = options.reconciler;
    this.aliasMatcher = options.aliasMatcher;
    this.control = options.control;
    this.proactiveController = options.proactiveController;
    this.renderer = options.renderer;
    this.compactor = options.compactor;
    this.shadowMode = options.shadowMode ?? false;
    this.nowSec = options.nowSec ?? (() => Math.floor(Date.now() / 1000));
    this.batchSize = Math.max(1, Math.trunc(options.batchSize ?? DEFAULT_INBOX_BATCH_SIZE));
    this.pollIntervalMs = Math.max(
      20,
      Math.trunc(options.pollIntervalMs ?? DEFAULT_INBOX_POLL_INTERVAL_MS)
    );
    this.logger = options.logger ?? {
      warn(message: string): void {
        console.warn(message);
      }
    };
  }

  start(): void {
    if (this.timer !== null) {
      return;
    }
    this.stopped = false;
    this.inboxRepo.recoverOrphanedRunning();
    this.timer = setInterval(() => {
      void this.drainPendingOnce();
    }, this.pollIntervalMs);
    if (typeof this.timer.unref === "function") {
      this.timer.unref();
    }
    void this.drainPendingOnce();
  }

  async stop(): Promise<void> {
    this.stopped = true;
    if (this.timer !== null) {
      clearInterval(this.timer);
      this.timer = null;
    }
    if (this.inflightDrain !== null) {
      await this.inflightDrain;
    }
    await this.awaitIdle();
  }

  isGroupIdle(groupId: string): boolean {
    return !this.groupQueues.has(groupId);
  }

  private normalizeEchoText(text: string): string {
    return text.trim().replace(/\s+/g, " ");
  }

  private recordRecentBotEcho(groupId: string, text: string, nowSec: number): void {
    if (this.shadowMode) {
      return;
    }
    const norm = this.normalizeEchoText(text);
    if (norm.length < SELF_ECHO_MIN_NORM_LEN) {
      return;
    }
    const existing = this.recentBotEchoes.get(groupId) ?? [];
    const active = existing.filter((entry) => entry.expiresAtSec >= nowSec);
    while (active.length >= SELF_ECHO_MAX_ENTRIES_PER_GROUP) {
      active.shift();
    }
    active.push({ norm, expiresAtSec: nowSec + SELF_ECHO_TTL_SEC });
    this.recentBotEchoes.set(groupId, active);
  }

  private consumeRecentBotEcho(groupId: string, text: string, nowSec: number): boolean {
    const existing = this.recentBotEchoes.get(groupId);
    if (existing === undefined) {
      return false;
    }
    const active = existing.filter((entry) => entry.expiresAtSec >= nowSec);
    if (active.length === 0) {
      this.recentBotEchoes.delete(groupId);
    } else {
      this.recentBotEchoes.set(groupId, active);
    }
    const norm = this.normalizeEchoText(text);
    if (norm.length < SELF_ECHO_MIN_NORM_LEN) {
      return false;
    }
    const idx = active.findIndex((entry) => entry.norm === norm && entry.expiresAtSec >= nowSec);
    if (idx === -1) {
      return false;
    }
    active.splice(idx, 1);
    if (active.length === 0) {
      this.recentBotEchoes.delete(groupId);
    } else {
      this.recentBotEchoes.set(groupId, active);
    }
    return true;
  }

  private persistBotReply(groupId: string, content: string, ts = this.nowSec()): void {
    if (this.shadowMode) {
      return;
    }
    try {
      if (content.trim().length === 0) {
        return;
      }
      this.messagesRepo.insertBotReply({
        groupId,
        botName: this.config.bot.name,
        content,
        ts
      });
    } catch (err) {
      this.logger.warn(`bot reply persist failed (group=${groupId}): ${summarizeError(err)}`);
    }
  }

  /** Record a successfully sent outbound bot text bubble for persistence + echo consumption. */
  private recordSentBotText(groupId: string, content: string): void {
    if (this.shadowMode) {
      return;
    }
    const ts = this.nowSec();
    this.persistBotReply(groupId, content, ts);
    this.recordRecentBotEcho(groupId, content, ts);
  }

  async awaitIdle(): Promise<void> {
    while (this.activeT1Tasks.size > 0 || this.activeCompactTasks.size > 0) {
      await Promise.allSettled([...this.activeT1Tasks, ...this.activeCompactTasks]);
    }
    await this.researchWorker.awaitIdle();
    await this.reconciler.awaitIdle();
  }

  async dispatchEvent(event: DriverEvent): Promise<void> {
    await this.dispatchEventInternal(event, true);
  }

  async drainPendingOnce(limit: number = this.batchSize): Promise<number> {
    if (this.inflightDrain !== null) {
      await this.inflightDrain;
      return 0;
    }
    const drainPromise = this.runDrainBatch(limit).finally(() => {
      this.inflightDrain = null;
    });
    this.inflightDrain = drainPromise;
    return drainPromise;
  }

  private async runDrainBatch(limit: number): Promise<number> {
    if (this.stopped) {
      return 0;
    }
    const rows = this.inboxRepo.claimNextBatch(limit);
    for (const row of rows) {
      try {
        // Non-blocking T1 dispatch inside drain loop so a slow T1 never blocks T0 rows behind it.
        await this.dispatchEventInternal(row.event, false);
        this.inboxRepo.markDone(row.id);
      } catch (err) {
        const detail = summarizeError(err);
        this.inboxRepo.markFailed(row.id, detail);
        this.logger.warn(`inbox row ${row.id} failed: ${detail}`);
      }
    }
    return rows.length;
  }

  private buildPluginContext(): PluginContext {
    return {
      config: this.config,
      adapter: this.adapter,
      gateway: this.gateway,
      messagesRepo: this.messagesRepo,
      memoryRepo: this.memoryRepo,
      renderer: this.renderer,
      control: this.control,
      registry: this.registry,
      nowSec: this.nowSec
    };
  }

  private enqueueGroupT1(groupId: string, task: () => Promise<void>): Promise<void> {
    const prev = this.groupQueues.get(groupId) ?? Promise.resolve();
    const run = prev
      .catch(() => undefined)
      .then(task)
      .catch((err) => {
        this.logger.warn(`T1 lane error (group=${groupId}): ${summarizeError(err)}`);
      })
      .finally(() => {
        this.activeT1Tasks.delete(run);
        if (this.groupQueues.get(groupId) === run) {
          this.groupQueues.delete(groupId);
        }
      });
    this.groupQueues.set(groupId, run);
    this.activeT1Tasks.add(run);
    return run;
  }

  private async dispatchEventInternal(event: DriverEvent, awaitT1: boolean): Promise<void> {
    // 1. Ignore self messages and non-allowlisted groups.
    if (event.isSelf || !isGroupAllowed(this.config, event.groupId)) {
      return;
    }

    // 2. Resolve sender nickname BEFORE persisting/routing to avoid senderName race.
    try {
      await this.ocrWorker.resolveEvent(event);
    } catch (err) {
      this.logger.warn(`sender OCR resolve failed: ${summarizeError(err)}`);
    }

    const nowSec = Math.trunc(this.nowSec());

    // 3. Voice transcription in-place update skips re-routing / LLM.
    if (event.kind === "voice" && event.voiceStatus) {
      if (
        event.dedupKey.length > 0 &&
        this.messagesRepo.updateVoiceTranscript(
          event.groupId,
          event.dedupKey,
          event.content,
          event.voiceStatus
        )
      ) {
        return;
      }
    }

    let resolvedMediaPath = event.mediaPath;
    if (!resolvedMediaPath) {
      const mediaB64 =
        event.mediaB64 ??
        (typeof event.raw?.media_b64 === "string" && event.raw.media_b64.length > 0
          ? event.raw.media_b64
          : undefined);
      const mediaMime =
        event.mediaMime ??
        (typeof event.raw?.media_mime === "string" && event.raw.media_mime.length > 0
          ? event.raw.media_mime
          : undefined);
      if (mediaB64) {
        try {
          const saved = await saveIncomingMediaB64(
            this.config.storage.media_dir,
            mediaB64,
            mediaMime,
            this.config.vision.max_image_bytes
          );
          if (saved !== null) {
            resolvedMediaPath = saved;
          }
        } catch (err) {
          this.logger.warn(
            `incoming media_b64 save failed (group=${event.groupId}): ${summarizeError(err)}`
          );
        }
      }
    }
    const originalMediaPath = event.mediaPath;
    const effectiveEvent: DriverEvent =
      resolvedMediaPath !== undefined && resolvedMediaPath !== originalMediaPath
        ? { ...event, mediaPath: resolvedMediaPath }
        : event;
    event = effectiveEvent;

    // Suppress one-time WeChat echo of our own reply when the driver cannot resolve sender.
    if (
      event.kind === "text" &&
      (!event.senderName || event.senderName === "未知" || event.senderName === "群成员") &&
      this.consumeRecentBotEcho(event.groupId, event.content, nowSec)
    ) {
      return;
    }

    const inserted = this.messagesRepo.insertMessage({
      groupId: event.groupId,
      senderKey: event.senderKey,
      senderName: event.senderName,
      wxid: event.senderWxid ?? null,
      kind: event.kind,
      content: event.content,
      voiceStatus: event.voiceStatus ?? null,
      dedupKey: event.dedupKey,
      ts: event.ts,
      gapDetected: event.gapDetected,
      mediaPath: resolvedMediaPath ?? null,
      isSelf: false,
      quoteSender: event.quoteSender ?? null,
      quoteContent: event.quoteContent ?? null
    });

    if (event.kind === "voice" && event.voiceStatus && inserted.isUpdate) {
      return;
    }

    const quoteMsgId = extractQuoteMsgId(event);
    if (resolvedMediaPath) {
      try {
        await this.mediaRepo.registerPassiveMedia({
          groupId: effectiveEvent.groupId,
          msgId: inserted.id,
          quoteMsgId,
          localPath: resolvedMediaPath,
          nowSec
        });
      } catch (err) {
        this.logger.warn(`passive media register failed (msg=${inserted.id}): ${summarizeError(err)}`);
      }
    }

    const pluginCtx = this.buildPluginContext();
    const textWithoutQuote = stripQuoteBlock(event.content);

    // 4. Determine addressing & slash command status.
    const addressing = detectAddressing(
      event,
      this.config,
      textWithoutQuote,
      this.aliasMatcher,
      pluginCtx
    );

    // 5. Lazy owner verification memoized per event (never called on casual chatter).
    let ownerChecked = false;
    let ownerValue = false;
    const resolveOwner = async (): Promise<boolean> => {
      if (!ownerChecked) {
        ownerChecked = true;
        ownerValue = await verifyOwner(event, pluginCtx);
      }
      return ownerValue;
    };

    // 6. Paused gate: persist messages silently, only allow owner /恢复 and /状态 through.
    if (this.control.paused) {
      if (addressing.firstToken !== "/恢复" && addressing.firstToken !== "/状态") {
        return;
      }
      if (!(await resolveOwner())) {
        return;
      }
    }

    // Verify owner only when needed for routing (non-T0 /swarm or /pi, or Stage B T3 heuristic).
    const matchesT0 = this.registry.findMatch(event, pluginCtx, "T0") !== null;
    const needsPreRouteOwnerCheck =
      !matchesT0 &&
      (addressing.firstToken === "/swarm" ||
        addressing.firstToken === "/pi" ||
        (addressing.isAddressed &&
          !addressing.isSlashCmd &&
          T3_INTENT_HINT_RE.test(addressing.strippedText)));

    const isOwnerForRoute = needsPreRouteOwnerCheck ? await resolveOwner() : ownerValue;

    // 7. Route event through 3-stage 4-tier router.
    const decision = this.router.routeEvent(event, pluginCtx, {
      isOwner: isOwnerForRoute,
      isAddressed: addressing.isAddressed,
      strippedText: addressing.strippedText,
      nowSec
    });

    switch (decision.lane) {
      case "IGNORE": {
        if (event.kind === "text" && !event.content.trim().startsWith("/")) {
          this.proactiveController?.noteUserMessage(event.groupId);
        }
        const proactiveMode =
          this.proactiveController?.tryReserve({
            groupId: event.groupId,
            event,
            strippedText: addressing.strippedText,
            shadowMode: this.shadowMode,
            paused: this.control.paused,
            isQuiet: this.gateway.isQuiet(nowSec),
            nowSec
          }) ?? null;
        if (proactiveMode !== null) {
          const mode = proactiveMode;
          const t1Promise = this.enqueueGroupT1(event.groupId, async () => {
            try {
              const execNowSec = Math.trunc(this.nowSec());
              const canProceed =
                this.proactiveController?.canProceedInFlight(
                  {
                    groupId: event.groupId,
                    event,
                    strippedText: addressing.strippedText,
                    shadowMode: this.shadowMode,
                    paused: this.control.paused,
                    isQuiet: this.gateway.isQuiet(execNowSec),
                    nowSec: execNowSec
                  },
                  mode
                ) ?? false;
              if (!canProceed) {
                return;
              }
              if (mode === "ambient") {
                this.proactiveController?.noteAmbientCheckAttempted(event.groupId);
              } else {
                this.proactiveController?.noteFollowupCheckAttempted(event.groupId, execNowSec);
              }
              const result = await this.t1Runner.runTurn({
                groupId: event.groupId,
                event,
                eventMsgId: inserted.id,
                quoteMsgId,
                queryText: event.content,
                tier: "t1",
                proactiveMode: mode,
                nowSec: execNowSec
              });
              if (
                result.skipped ||
                !result.ok ||
                result.reply.trim().length === 0 ||
                isProactiveSkipToken(result.reply)
              ) {
                return;
              }
              const sent = await this.gateway.sendText(event.groupId, result.reply, {
                userKey: event.senderKey,
                idempotencyPrefix: `proactive:${inserted.id}`
              });
              if (!this.shadowMode && sent.ok) {
                this.recordSentBotText(event.groupId, result.reply);
                this.proactiveController?.noteProactiveSent(event.groupId, this.nowSec());
              }
            } finally {
              this.proactiveController?.releaseInFlight(event.groupId);
            }
          });
          if (awaitT1) {
            await t1Promise;
          }
        }
        return;
      }

      case "REJECTED":
        await this.gateway.sendText(event.groupId, decision.replyText, {
          userKey: event.senderKey,
          bypassCooldown: true,
          idempotencyPrefix: `rej:${inserted.id}`
        });
        return;

      case "T0": {
        // Never wait on per-group T1 promise chain.
        const reply = await decision.plugin.handle(event, pluginCtx);
        if (reply === null) {
          return;
        }
        if (reply.kind === "text") {
          const sent = await this.gateway.sendText(event.groupId, reply.text, {
            userKey: event.senderKey,
            mentionNames: reply.mentionNames,
            bypassCooldown: true,
            idempotencyPrefix: `t0:${decision.plugin.name}:${inserted.id}`
          });
          if (sent.ok) {
            this.recordSentBotText(event.groupId, reply.text);
          }
        } else {
          await this.gateway.sendImage(event.groupId, reply.png, {
            userKey: event.senderKey,
            bypassCooldown: true,
            idempotencyPrefix: `t0:${decision.plugin.name}:${inserted.id}`
          });
          if (reply.caption) {
            const sentCaption = await this.gateway.sendText(event.groupId, reply.caption, {
              userKey: event.senderKey,
              bypassCooldown: true,
              idempotencyPrefix: `t0:${decision.plugin.name}:${inserted.id}:cap`
            });
            if (sentCaption.ok) {
              this.recordSentBotText(event.groupId, reply.caption);
            }
          }
        }
        return;
      }

      case "T1": {
        const shouldCompactRef = { needed: false };
        const t1Promise = this.enqueueGroupT1(event.groupId, async () => {
          if (decision.searchFocus) {
            const searchRes = await this.t1Runner.runSearchCommand({
              groupId: event.groupId,
              userKey: event.senderKey,
              query: decision.queryText
            });
            if (searchRes.chunks && searchRes.chunks.length > 1) {
              const chunksToSend = searchRes.chunks.filter((c) => c.trim().length > 0);
              const results = await this.gateway.sendTextChunks(event.groupId, chunksToSend, {
                userKey: event.senderKey,
                idempotencyPrefix: `search:${inserted.id}`
              });
              for (let i = 0; i < results.length; i += 1) {
                const chunk = chunksToSend[i];
                if (results[i]?.ok && chunk !== undefined) {
                  this.recordSentBotText(event.groupId, chunk);
                }
              }
            } else {
              const sent = await this.gateway.sendText(event.groupId, searchRes.text, {
                userKey: event.senderKey,
                idempotencyPrefix: `search:${inserted.id}`
              });
              if (sent.ok) {
                this.recordSentBotText(event.groupId, searchRes.text);
              }
            }
            return;
          }

          const result = await this.t1Runner.runTurn({
            groupId: event.groupId,
            event,
            eventMsgId: inserted.id,
            quoteMsgId,
            queryText: decision.queryText,
            tier: "t1",
            nowSec
          });

          if (result.escalation !== null) {
            const escIsOwner =
              result.escalation.suggestedTier === "T3" ? await resolveOwner() : ownerValue;
            const esc = this.router.evaluateEscalation(result.escalation, {
              groupId: event.groupId,
              requesterKey: event.senderKey,
              requesterIsOwner: escIsOwner,
              nowSec: this.nowSec()
            });

            if (esc.lane === "T2") {
              if (this.shadowMode) {
                this.logger.info?.(`shadow_skip_t2 reason=escalation group=${event.groupId}`);
                return;
              }
              await this.enqueueAndAckT2({
                event,
                eventMsgId: inserted.id,
                quoteMsgId,
                queryText: esc.prompt,
                topic: esc.topic,
                requesterIsOwner: escIsOwner,
                nowSec: this.nowSec()
              });
              return;
            }
            if (esc.lane === "T3") {
              if (this.shadowMode) {
                this.logger.info?.(`shadow_skip_t3 reason=escalation group=${event.groupId}`);
                return;
              }
              await this.enqueueAndAckT3({
                event,
                prompt: esc.prompt,
                topic: esc.topic,
                requesterIsOwner: escIsOwner,
                nowSec: this.nowSec()
              });
              return;
            }

            const denialText =
              result.reply.trim() || esc.userMessage || "当前暂时无法升级处理这个任务。";
            await this.gateway.sendText(event.groupId, denialText, {
              userKey: event.senderKey,
              bypassCooldown: true,
              idempotencyPrefix: `t1-deny:${inserted.id}`
            });
            return;
          }

          const chunks = (
            result.chunks && result.chunks.length > 0 ? result.chunks : [result.reply]
          ).filter((c) => c.trim().length > 0);
          let anySent = false;
          if (chunks.length > 1) {
            const results = await this.gateway.sendTextChunks(event.groupId, chunks, {
              userKey: event.senderKey,
              mentionNames: result.mentions.length > 0 ? result.mentions : undefined,
              idempotencyPrefix: `t1:${inserted.id}`
            });
            for (let i = 0; i < results.length; i += 1) {
              const chunk = chunks[i];
              if (results[i]?.ok && chunk !== undefined) {
                this.recordSentBotText(event.groupId, chunk);
                anySent = true;
              }
            }
          } else if (chunks.length === 1) {
            const sent = await this.gateway.sendText(event.groupId, chunks[0]!, {
              userKey: event.senderKey,
              mentionNames: result.mentions.length > 0 ? result.mentions : undefined,
              idempotencyPrefix: `t1:${inserted.id}`
            });
            if (sent.ok) {
              this.recordSentBotText(event.groupId, chunks[0]!);
              anySent = true;
            }
          }
          if (anySent && !this.shadowMode) {
            this.proactiveController?.noteAddressedBotReply(event.groupId, this.nowSec());
          }
          if (!this.shadowMode && result.shouldCompact && this.compactor !== undefined) {
            shouldCompactRef.needed = true;
          }
        });
        const afterT1: Promise<void> = t1Promise
          .then(async () => {
            if (
              !shouldCompactRef.needed ||
              this.stopped ||
              this.shadowMode ||
              this.compactor === undefined ||
              !this.isGroupIdle(event.groupId)
            ) {
              return;
            }
            await this.compactor.compactEpochIfNeeded(event.groupId, {
              nowSec: this.nowSec(),
              isGroupIdle: (gid) => this.isGroupIdle(gid)
            });
          })
          .catch((err) => {
            this.logger.warn(
              `epoch auto-compact error (group=${event.groupId}): ${summarizeError(err)}`
            );
          })
          .finally(() => {
            this.activeCompactTasks.delete(afterT1);
          });
        this.activeCompactTasks.add(afterT1);
        if (awaitT1) {
          await t1Promise;
        }
        return;
      }

      case "T2": {
        if (decision.reason === "explicit_compact" && this.compactor !== undefined) {
          if (this.shadowMode) {
            this.logger.info?.(`shadow_skip_t2 reason=explicit_compact group=${event.groupId}`);
            return;
          }
          const compactor = this.compactor;
          const compactTask: Promise<void> = this.runExplicitCompact(
            compactor,
            event,
            inserted.id,
            nowSec
          )
            .catch((err) => {
              this.logger.warn(
                `compact lane error (group=${event.groupId}): ${summarizeError(err)}`
              );
            })
            .finally(() => {
              this.activeCompactTasks.delete(compactTask);
            });
          this.activeCompactTasks.add(compactTask);
          if (awaitT1) {
            await compactTask;
          }
          return;
        }
        if (this.shadowMode) {
          this.logger.info?.(`shadow_skip_t2 reason=${decision.reason} group=${event.groupId}`);
          return;
        }
        await this.enqueueAndAckT2({
          event,
          eventMsgId: inserted.id,
          quoteMsgId,
          queryText: decision.queryText,
          topic: decision.topic,
          requesterIsOwner: isOwnerForRoute,
          nowSec
        });
        return;
      }

      case "T3": {
        if (this.shadowMode) {
          this.logger.info?.(`shadow_skip_t3 reason=${decision.reason} group=${event.groupId}`);
          return;
        }
        await this.enqueueAndAckT3({
          event,
          prompt: decision.prompt,
          topic: decision.topic,
          requesterIsOwner: isOwnerForRoute,
          nowSec
        });
        return;
      }
    }
  }

  private async runExplicitCompact(
    compactor: GroupCompactor,
    event: DriverEvent,
    insertedId: number,
    nowSec: number
  ): Promise<void> {
    const reply = await runCompactCommand(compactor, event, nowSec);
    if (reply.kind === "image") {
      await this.gateway.sendImage(event.groupId, reply.png, {
        userKey: event.senderKey,
        bypassCooldown: true,
        idempotencyPrefix: `compact:${insertedId}`
      });
      if (reply.caption) {
        await this.gateway.sendText(event.groupId, reply.caption, {
          userKey: event.senderKey,
          bypassCooldown: true,
          idempotencyPrefix: `compact:${insertedId}:cap`
        });
      }
      return;
    }
    await this.gateway.sendText(event.groupId, reply.text, {
      userKey: event.senderKey,
      mentionNames: reply.mentionNames,
      bypassCooldown: true,
      idempotencyPrefix: `compact:${insertedId}`
    });
  }

  private async enqueueAndAckT2(params: {
    event: DriverEvent;
    eventMsgId: number;
    quoteMsgId: number | null;
    queryText: string;
    topic: string;
    requesterIsOwner: boolean;
    nowSec: number;
  }): Promise<void> {
    const { event, eventMsgId, quoteMsgId, queryText, topic, requesterIsOwner, nowSec } = params;
    const job = this.jobsRepo.createJob({
      groupId: event.groupId,
      requesterKey: event.senderKey,
      requesterName: event.senderName,
      requesterIsOwner,
      lane: "T2",
      topic,
      prompt: queryText,
      nowSec
    });
    await this.gateway.sendText(
      event.groupId,
      formatSwarmAck({
        requesterName: event.senderName,
        topic,
        shortId: job.shortId,
        lane: "T2"
      }),
      {
        bypassCooldown: true,
        idempotencyPrefix: `t2-ack:${job.shortId}`
      }
    );
    this.researchWorker.submit({
      groupId: event.groupId,
      event,
      eventMsgId,
      quoteMsgId,
      queryText,
      topic,
      requesterIsOwner,
      nowSec,
      existingJob: job
    });
  }

  private async enqueueAndAckT3(params: {
    event: DriverEvent;
    prompt: string;
    topic: string;
    requesterIsOwner: boolean;
    nowSec: number;
  }): Promise<void> {
    const { event, prompt, topic, requesterIsOwner, nowSec } = params;
    const job = this.jobsRepo.createJob({
      groupId: event.groupId,
      requesterKey: event.senderKey,
      requesterName: event.senderName,
      requesterIsOwner,
      lane: "T3",
      topic,
      prompt,
      nowSec
    });
    await this.gateway.sendText(
      event.groupId,
      formatSwarmAck({
        requesterName: event.senderName,
        topic,
        shortId: job.shortId,
        lane: "T3"
      }),
      {
        bypassCooldown: true,
        idempotencyPrefix: `t3-ack:${job.shortId}`
      }
    );
    this.reconciler.triggerNow();
  }
}
