import type { BotConfig } from "../config.js";
import type { DriverEvent } from "../driver/contract.js";
import type { MagpieLlmClient } from "../llm/client.js";
import { splitGraphemes } from "../llm/text.js";
import type { MemoryRepo } from "../store/memory-repo.js";
import type { MessagesRepo } from "../store/messages-repo.js";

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

function applyResolvedName(event: DriverEvent, resolved: string): void {
  event.senderName = resolved;
  if (event.dedupKey.includes("|未知|")) {
    event.dedupKey = event.dedupKey.replace("|未知|", `|${resolved}|`);
  }
}

function makeAvatarCacheKey(groupId: string, displayName: string): string {
  return `${groupId}\0${displayName}`;
}

function makeSigKey(groupId: string, avatarSig: string): string {
  return `${groupId}\0${avatarSig}`;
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
  private readonly renameOcrChecked = new LruMap<string, number>(RENAME_OCR_CACHE_MAX);
  private readonly inflight = new Map<string, Promise<string | null>>();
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
    sigKey: string,
    task: () => Promise<string | null>
  ): Promise<string | null> {
    const existing = this.inflight.get(sigKey);
    if (existing) {
      return existing;
    }
    const promise = task().finally(() => {
      if (this.inflight.get(sigKey) === promise) {
        this.inflight.delete(sigKey);
      }
    });
    this.inflight.set(sigKey, promise);
    return promise;
  }

  async resolveEvent(event: DriverEvent): Promise<void> {
    const sig = event.avatarSig;
    if (!sig) {
      return;
    }
    const groupId = event.groupId;
    const sigKey = makeSigKey(groupId, sig);
    const nowSec = this.clockSec();
    const cached = this.messagesRepo.getAvatarNickname(groupId, sig);

    if (event.senderName === "" || event.senderName === "未知") {
      if (cached) {
        applyResolvedName(event, cached.displayName);
        this.rememberAvatarSig(groupId, cached.displayName, sig);
        return;
      }
      if (!event.senderNameImgB64 || !this.config.vision.enabled) {
        return;
      }
      const lastFail = this.ocrFailed.get(sigKey);
      if (lastFail !== undefined && nowSec - lastFail < OCR_FAIL_COOLDOWN_SEC) {
        return;
      }
      const imgB64 = event.senderNameImgB64;
      const resolved = await this.runCoalesced(sigKey, async () => {
        const ocrName = await this.ocrSenderNickname(imgB64, groupId);
        const doneAt = this.clockSec();
        if (ocrName) {
          this.ocrFailed.delete(sigKey);
          this.messagesRepo.setAvatarNickname(groupId, sig, ocrName, "ocr", doneAt);
          this.messagesRepo.backfillUnknownSender(
            groupId,
            sig,
            ocrName,
            Math.max(0, doneAt - OCR_BACKFILL_WINDOW_SEC)
          );
        } else {
          this.ocrFailed.set(sigKey, doneAt);
        }
        return ocrName;
      });
      if (resolved) {
        applyResolvedName(event, resolved);
        this.rememberAvatarSig(groupId, resolved, sig);
      }
      return;
    }

    if (event.wxidVerified) {
      this.messagesRepo.setAvatarNickname(groupId, sig, event.senderName, "verified", nowSec);
      this.messagesRepo.backfillUnknownSender(
        groupId,
        sig,
        event.senderName,
        Math.max(0, nowSec - OCR_BACKFILL_WINDOW_SEC)
      );
      if (cached && cached.displayName && cached.displayName !== event.senderName) {
        this.memoryRepo.syncMemberWechatName(
          groupId,
          cached.displayName,
          event.senderName,
          nowSec,
          "wxid_verified"
        );
      }
      this.rememberAvatarSig(groupId, event.senderName, sig);
      return;
    }

    if (cached && cached.displayName !== event.senderName) {
      const oldName = cached.displayName;
      const oldSource = cached.source;
      if (event.senderNameImgB64 && this.config.vision.enabled) {
        const lastChecked = this.renameOcrChecked.get(sigKey);
        if (lastChecked === undefined || nowSec - lastChecked >= RENAME_OCR_COOLDOWN_SEC) {
          this.renameOcrChecked.set(sigKey, nowSec);
          const imgB64 = event.senderNameImgB64;
          const ocrName = await this.runCoalesced(sigKey, () =>
            this.ocrSenderNickname(imgB64, groupId)
          );
          if (ocrName && ocrName !== oldName) {
            const doneAt = this.clockSec();
            applyResolvedName(event, ocrName);
            this.rememberAvatarSig(groupId, ocrName, sig);
            this.messagesRepo.setAvatarNickname(groupId, sig, ocrName, "ocr", doneAt, true);
            this.messagesRepo.backfillUnknownSender(
              groupId,
              sig,
              ocrName,
              Math.max(0, doneAt - OCR_BACKFILL_WINDOW_SEC)
            );
            this.memoryRepo.syncMemberWechatName(groupId, oldName, ocrName, doneAt, "ocr_rename");
            this.logger.info?.(`member WeChat name updated: ${oldName} -> ${ocrName}`);
            return;
          }
          if (ocrName === oldName) {
            event.senderName = oldName;
            this.rememberAvatarSig(groupId, oldName, sig);
            return;
          }
        }
      }
      if (oldSource === "ocr" || oldSource === "verified") {
        event.senderName = oldName;
        this.rememberAvatarSig(groupId, oldName, sig);
      } else {
        this.messagesRepo.setAvatarNickname(groupId, sig, event.senderName, "preview", nowSec);
        this.messagesRepo.backfillUnknownSender(
          groupId,
          sig,
          event.senderName,
          Math.max(0, nowSec - OCR_BACKFILL_WINDOW_SEC)
        );
        this.rememberAvatarSig(groupId, event.senderName, sig);
      }
      return;
    }

    if (cached && (cached.source === "ocr" || cached.source === "verified")) {
      event.senderName = cached.displayName;
      this.rememberAvatarSig(groupId, cached.displayName, sig);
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
