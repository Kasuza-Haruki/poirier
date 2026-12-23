import { createHash } from "node:crypto";
import type { BotConfig } from "../config.js";
import type { DriverEvent } from "../driver/contract.js";
import type { MagpieLlmClient } from "../llm/client.js";
import { splitGraphemes } from "../llm/text.js";
import type { MemoryRepo } from "../store/memory-repo.js";
import { isForbiddenNickname, type AvatarNicknameRecord, type MessagesRepo } from "../store/messages-repo.js";
import { MemberRoster, stripZeroWidth } from "../store/roster.js";

export const AVATAR_SIG_CACHE_MAX = 500;
export const OCR_FAIL_COOLDOWN_SEC = 120;
export const OCR_FAIL_CACHE_MAX = 200;
export const OCR_BACKFILL_WINDOW_SEC = 86_400;
export const RENAME_OCR_COOLDOWN_SEC = 300;
export const RENAME_OCR_CACHE_MAX = 200;
export const OCR_TIMEOUT_MS = 15_000;
export const MAX_NICKNAME_GRAPHEMES = 28;

const OCR_PROMPT_TEXT =
  "只输出这张微信昵称截图里的文字（保留中英文和emoji），不要解释或加引号。若空白或看不清输出UNKNOWN。";

const STRIP_EDGE_CHARS_RE = /^[ \t'"“”‘’「」]+|[ \t'"“”‘’「」]+$/g;
const REJECT_SUBSTRINGS = [": ", "：", "(共", "（共", ">", "条)"] as const;
const REJECT_COUNT_RE = /[(（]\d+[)）]/;

export interface OcrWorkerLogger {
  warn(message: string): void;
  info?(message: string): void;
  error?(message: string): void;
}

export interface OcrWorkerOptions {
  llmClient: MagpieLlmClient;
  config: BotConfig;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  /** Clock returning Unix epoch seconds. Defaults to `() => Math.floor(Date.now() / 1000)`. */
  clockSec?: (() => number) | undefined;
  logger?: OcrWorkerLogger | undefined;
}

class LruMap<K, V> {
  private readonly maxSize: number;
  private readonly map = new Map<K, V>();

  constructor(maxSize: number) {
    this.maxSize = maxSize;
  }

  get(key: K): V | undefined {
    const value = this.map.get(key);
    if (value === undefined) {
      return undefined;
    }
    this.map.delete(key);
    this.map.set(key, value);
    return value;
  }

  set(key: K, value: V): void {
    this.map.delete(key);
    this.map.set(key, value);
    while (this.map.size > this.maxSize) {
      const oldest = this.map.keys().next();
      if (oldest.done) {
        break;
      }
      this.map.delete(oldest.value);
    }
  }

  delete(key: K): boolean {
    return this.map.delete(key);
  }
}

/** Clean and validate an OCR nickname string using grapheme-safe length checks. */
export function cleanOcrNickname(raw: string): string | null {
  const lines = (raw || "")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0);
  const first = lines[0];
  if (!first) {
    return null;
  }
  const name = first.replace(STRIP_EDGE_CHARS_RE, "");
  if (!name || splitGraphemes(name).length > MAX_NICKNAME_GRAPHEMES) {
    return null;
  }
  if (name.toUpperCase() === "UNKNOWN" || name === "未知") {
    return null;
  }
  for (const token of REJECT_SUBSTRINGS) {
    if (name.includes(token)) {
      return null;
    }
  }
  if (REJECT_COUNT_RE.test(name)) {
    return null;
  }
  return name;
}

const DATA_URL_PREFIX_RE = /^data:image\/[^;,]*;base64,/i;

/** SHA-256 prefix (16 lowercase hex chars) of the cleaned nickname-strip PNG base64. */
export function computeNickStripHash(imgB64: string): string {
  if (!imgB64) {
    return "";
  }
  const cleaned = imgB64.replace(/\s+/g, "").replace(DATA_URL_PREFIX_RE, "");
  if (!cleaned) {
    return "";
  }
  return createHash("sha256").update(cleaned, "utf8").digest("hex").slice(0, 16);
}

export function isInvalidDisplayName(displayName: string, groupId: string): boolean {
  return isForbiddenNickname(displayName, groupId);
}

function normalizeMentionName(value: string): string {
  return stripZeroWidth(value || "")
    .replace(/^@+/, "")
    .trim()
    .toLowerCase();
}

export function hasSelfMentionContradiction(
  displayName: string,
  mentions?: readonly string[]
): boolean {
  const target = normalizeMentionName(displayName);
  if (!target || !mentions || mentions.length === 0) {
    return false;
  }
  return mentions.some((mention) => normalizeMentionName(mention) === target);
}

function applyResolvedName(event: DriverEvent, resolved: string, sig?: string): void {
  event.senderName = resolved;
  if (event.dedupKey.includes("|未知|")) {
    event.dedupKey = event.dedupKey.replace("|未知|", `|${resolved}|`);
  }
  if (event.wxidVerified) {
    return;
  }
  if (sig) {
    if (event.senderKey.startsWith(`${sig}:`)) {
      event.senderKey = `${sig}:${resolved}`;
    }
  } else if (event.senderKey.startsWith(":") || event.senderKey === "") {
    event.senderKey = `:${resolved}`;
  }
}

function makeAvatarCacheKey(groupId: string, displayName: string): string {
  return `${groupId}\0${displayName}`;
}

function makeNickKey(groupId: string, stripHash: string): string {
  return `${groupId}\0${stripHash}`;
}

/**
 * Independent background sender-nickname OCR worker.
 *
 * Always invokes the `ocr` tier with thinking disabled and bounded `ocr_max_tokens`,
 * coalesces concurrent requests per `(groupId, avatarSig)`, enforces LRU failure
 * and rename cooldowns, backfills unknown sender rows, and propagates renames into
 * structured memory aliases.
 */
export class OcrWorker {
  private readonly llmClient: MagpieLlmClient;
  private readonly config: BotConfig;
  private readonly messagesRepo: MessagesRepo;
  private readonly memoryRepo: MemoryRepo;
  private readonly clockSec: () => number;
  private readonly logger: OcrWorkerLogger;
  private readonly avatarSigs = new LruMap<string, string>(AVATAR_SIG_CACHE_MAX);
  private readonly ocrFailed = new LruMap<string, number>(OCR_FAIL_CACHE_MAX);
  private readonly nickStripCache = new LruMap<string, string>(AVATAR_SIG_CACHE_MAX);
  private readonly inflight = new Map<
    string,
    { promise: Promise<string | null>; persistedSigs: Set<string> }
  >();
  private readonly pendingTasks = new Set<Promise<void>>();

  constructor(opts: OcrWorkerOptions) {
    this.llmClient = opts.llmClient;
    this.config = opts.config;
    this.messagesRepo = opts.messagesRepo;
    this.memoryRepo = opts.memoryRepo;
    this.clockSec = opts.clockSec ?? (() => Math.floor(Date.now() / 1000));
    this.logger = opts.logger ?? {
      warn(message: string): void {
        console.warn(message);
      },
      info(message: string): void {
        console.info(message);
      },
      error(message: string): void {
        console.error(message);
      }
    };
  }

  rememberAvatarSig(groupId: string, displayName: string, avatarSig: string): void {
    if (!displayName || displayName === "未知" || !avatarSig) {
      return;
    }
    this.avatarSigs.set(makeAvatarCacheKey(groupId, displayName), avatarSig);
  }

  getAvatarSig(groupId: string, displayName: string): string {
    return this.avatarSigs.get(makeAvatarCacheKey(groupId, displayName)) ?? "";
  }

  private async ocrSenderNickname(imgB64: string, groupId: string): Promise<string | null> {
    if (!this.config.vision.enabled || !imgB64) {
      return null;
    }
    const imageUrl = imgB64.startsWith("data:")
      ? imgB64
      : `data:image/png;base64,${imgB64}`;
    let raw: string;
    try {
      const result = await this.llmClient.chat({
        tier: "ocr",
        groupId,
        maxTokens: this.config.vision.ocr_max_tokens,
        temperature: 0,
        timeoutMs: OCR_TIMEOUT_MS,
        thinking: false,
        messages: [
          {
            role: "user",
            content: [
              { type: "text", text: OCR_PROMPT_TEXT },
              { type: "image_url", image_url: { url: imageUrl } }
            ]
          }
        ]
      });
      raw = result.content;
    } catch (error) {
      const detail = error instanceof Error ? error.message : String(error);
      this.logger.warn(`sender nickname OCR failed: ${detail}`);
      return null;
    }
    return cleanOcrNickname(raw);
  }

  private runCoalesced(
    key: string,
    task: () => Promise<string | null>
  ): { promise: Promise<string | null>; persistedSigs: Set<string> } {
    const existing = this.inflight.get(key);
    if (existing) {
      return existing;
    }
    const entry: { promise: Promise<string | null>; persistedSigs: Set<string> } = {
      promise: Promise.resolve(null),
      persistedSigs: new Set<string>()
    };
    entry.promise = task().finally(() => {
      if (this.inflight.get(key) === entry) {
        this.inflight.delete(key);
      }
    });
    this.inflight.set(key, entry);
    return entry;
  }

  private async resolveOcrNameFromStrip(
    groupId: string,
    stripHash: string,
    imgB64: string,
    nowSec: number
  ): Promise<{ name: string | null; persistedSigs: Set<string> | null }> {
    const nickKey = makeNickKey(groupId, stripHash);
    const memHit = this.nickStripCache.get(nickKey);
    if (memHit !== undefined) {
      if (!isInvalidDisplayName(memHit, groupId)) {
        return { name: memHit, persistedSigs: null };
      }
      this.nickStripCache.delete(nickKey);
    }
    const dbHit = this.messagesRepo.getNicknameByStripHash?.(groupId, stripHash);
    if (dbHit && !isInvalidDisplayName(dbHit.displayName, groupId)) {
      this.nickStripCache.set(nickKey, dbHit.displayName);
      return { name: dbHit.displayName, persistedSigs: null };
    }
    if (!this.config.vision.enabled) {
      return { name: null, persistedSigs: null };
    }
    const lastFail = this.ocrFailed.get(nickKey);
    if (lastFail !== undefined && nowSec - lastFail < OCR_FAIL_COOLDOWN_SEC) {
      return { name: null, persistedSigs: null };
    }
    const { promise, persistedSigs } = this.runCoalesced(nickKey, async () => {
      const result = await this.ocrSenderNickname(imgB64, groupId);
      const doneAt = this.clockSec();
      if (result && !isInvalidDisplayName(result, groupId)) {
        this.ocrFailed.delete(nickKey);
        this.nickStripCache.set(nickKey, result);
        this.messagesRepo.setNicknameByStripHash?.(groupId, stripHash, result, doneAt);
        return result;
      }
      this.ocrFailed.set(nickKey, doneAt);
      return null;
    });
    const name = await promise;
    return { name, persistedSigs };
  }

  private persistOcrIdentity(
    groupId: string,
    sig: string,
    cached: AvatarNicknameRecord | null,
    validCached: AvatarNicknameRecord | null,
    ocrName: string,
    doneAt: number
  ): void {
    const cachedIsForbidden = cached !== null && isInvalidDisplayName(cached.displayName, groupId);
    const shouldForce =
      validCached !== null &&
      validCached.displayName !== ocrName &&
      validCached.source !== "verified";
    if (shouldForce || cachedIsForbidden) {
      this.messagesRepo.setAvatarNickname(groupId, sig, ocrName, "ocr", doneAt, true);
    } else {
      this.messagesRepo.setAvatarNickname(groupId, sig, ocrName, "ocr", doneAt);
    }
    this.messagesRepo.backfillUnknownSender(
      groupId,
      sig,
      ocrName,
      Math.max(0, doneAt - OCR_BACKFILL_WINDOW_SEC)
    );
    this.rememberAvatarSig(groupId, ocrName, sig);

    if (
      validCached === null ||
      validCached.displayName === ocrName ||
      validCached.source === "verified"
    ) {
      return;
    }
    const oldName = validCached.displayName;
    const otherOwner = this.messagesRepo.hasOtherAvatarSigWithName?.(groupId, sig, oldName) ?? false;
    if (otherOwner) {
      this.logger.info?.(
        `skipped member rename ${oldName} -> ${ocrName}: another avatar sig owns ${oldName}`
      );
      return;
    }
    const memories = this.memoryRepo.listCoreMemories?.(groupId, 60, doneAt) ?? [];
    const roster = MemberRoster.fromMemories(memories);
    const target = roster.resolveEntry(ocrName);
    if (target !== null) {
      const oldLow = stripZeroWidth(oldName).toLowerCase();
      const targetNames = [target.canonical, target.realName, ...target.wechatNames, ...target.aliases].map(
        (n) => stripZeroWidth(n).toLowerCase()
      );
      if (!targetNames.includes(oldLow)) {
        this.logger.info?.(
          `skipped cross-member rename ${oldName} -> ${ocrName}: target member card does not own ${oldName}`
        );
        return;
      }
    }
    this.memoryRepo.syncMemberWechatName(groupId, oldName, ocrName, doneAt, "ocr_rename");
    this.logger.info?.(`member WeChat name updated: ${oldName} -> ${ocrName}`);
  }

  async resolveEvent(event: DriverEvent): Promise<void> {
    const groupId = event.groupId;
    const sig = event.avatarSig || "";
    const nowSec = this.clockSec();

    // Step 1: sanitize forbidden incoming sender names when the event carries identity context.
    const hasIdentityContext =
      sig.length > 0 ||
      Boolean(event.senderNameImgB64) ||
      event.wxidVerified === true ||
      event.senderKey.startsWith(":");
    let incomingWasUnknown = event.senderName === "" || event.senderName === "未知";
    if (hasIdentityContext) {
      const incomingInvalid = isInvalidDisplayName(event.senderName, groupId);
      incomingWasUnknown = incomingWasUnknown || incomingInvalid;
      if (incomingInvalid && event.senderName !== "未知") {
        event.senderName = "未知";
        if (!event.wxidVerified) {
          if (sig && event.senderKey.startsWith(`${sig}:`)) {
            event.senderKey = `${sig}:未知`;
          } else if (!sig && event.senderKey.startsWith(":")) {
            event.senderKey = ":未知";
          }
        }
      }
    }
    const cached = sig ? this.messagesRepo.getAvatarNickname(groupId, sig) : null;
    const validCached =
      cached && !isInvalidDisplayName(cached.displayName, groupId) ? cached : null;

    // Step 2: wxid-verified senders are trusted and persist as verified.
    if (event.wxidVerified && sig && !incomingWasUnknown) {
      this.messagesRepo.setAvatarNickname(groupId, sig, event.senderName, "verified", nowSec);
      this.messagesRepo.backfillUnknownSender(
        groupId,
        sig,
        event.senderName,
        Math.max(0, nowSec - OCR_BACKFILL_WINDOW_SEC)
      );
      if (validCached && validCached.displayName && validCached.displayName !== event.senderName) {
        this.memoryRepo.syncMemberWechatName(
          groupId,
          validCached.displayName,
          event.senderName,
          nowSec,
          "wxid_verified"
        );
      }
      this.rememberAvatarSig(groupId, event.senderName, sig);
      if (event.senderNameImgB64) {
        const stripHash = computeNickStripHash(event.senderNameImgB64);
        if (stripHash) {
          this.nickStripCache.set(makeNickKey(groupId, stripHash), event.senderName);
          this.messagesRepo.setNicknameByStripHash?.(
            groupId,
            stripHash,
            event.senderName,
            nowSec,
            true
          );
        }
      }
      return;
    }
    if (event.wxidVerified) {
      return;
    }

    // Step 3: authoritative nickname-strip PNG hash + OCR path.
    if (event.senderNameImgB64) {
      const stripHash = computeNickStripHash(event.senderNameImgB64);
      if (stripHash) {
        const { name: ocrName, persistedSigs } = await this.resolveOcrNameFromStrip(
          groupId,
          stripHash,
          event.senderNameImgB64,
          nowSec
        );
        if (ocrName) {
          if (hasSelfMentionContradiction(ocrName, event.mentions)) {
            this.logger.warn(`sender OCR name contradicted self-mention; ignoring`);
          } else if (
            validCached !== null &&
            validCached.source === "verified" &&
            validCached.displayName !== ocrName &&
            !hasSelfMentionContradiction(validCached.displayName, event.mentions)
          ) {
            applyResolvedName(event, validCached.displayName, sig || undefined);
            this.rememberAvatarSig(groupId, validCached.displayName, sig);
            return;
          } else {
            const doneAt = this.clockSec();
            applyResolvedName(event, ocrName, sig || undefined);
            if (sig && (persistedSigs === null || !persistedSigs.has(sig))) {
              persistedSigs?.add(sig);
              this.persistOcrIdentity(groupId, sig, cached, validCached, ocrName, doneAt);
            }
            return;
          }
        }
      }
    }

    // Step 4: fallback resolution from cached rows / incoming preview name.
    if (!sig) {
      return;
    }
    const cachedContradicts =
      validCached !== null && hasSelfMentionContradiction(validCached.displayName, event.mentions);
    if (incomingWasUnknown) {
      if (validCached && !cachedContradicts) {
        applyResolvedName(event, validCached.displayName, sig);
        this.rememberAvatarSig(groupId, validCached.displayName, sig);
      }
      return;
    }
    if (hasSelfMentionContradiction(event.senderName, event.mentions)) {
      if (validCached && !cachedContradicts) {
        applyResolvedName(event, validCached.displayName, sig);
        this.rememberAvatarSig(groupId, validCached.displayName, sig);
      } else {
        event.senderName = "未知";
      }
      return;
    }
    if (validCached && (validCached.source === "ocr" || validCached.source === "verified")) {
      if (validCached.displayName !== event.senderName) {
        applyResolvedName(event, validCached.displayName, sig);
      }
      this.rememberAvatarSig(groupId, validCached.displayName, sig);
      return;
    }
    const collides = this.messagesRepo.hasOtherAvatarSigWithName?.(groupId, sig, event.senderName) ?? false;
    if (collides) {
      this.logger.warn(`refused preview cache collision for avatar sig`);
      return;
    }
    this.messagesRepo.setAvatarNickname(groupId, sig, event.senderName, "preview", nowSec);
    this.messagesRepo.backfillUnknownSender(
      groupId,
      sig,
      event.senderName,
      Math.max(0, nowSec - OCR_BACKFILL_WINDOW_SEC)
    );
    this.rememberAvatarSig(groupId, event.senderName, sig);
  }

  schedule(event: DriverEvent): void {
    const task = this.resolveEvent(event)
      .catch((error: unknown) => {
        const detail = error instanceof Error ? error.message : String(error);
        this.logger.warn(`background OCR resolution failed: ${detail}`);
      })
      .finally(() => {
        this.pendingTasks.delete(task);
      });
    this.pendingTasks.add(task);
  }

  async awaitIdle(): Promise<void> {
    while (this.pendingTasks.size > 0) {
      await Promise.allSettled([...this.pendingTasks]);
    }
  }
}
