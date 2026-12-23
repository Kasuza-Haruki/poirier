import { createHash } from "node:crypto";
import type { SqliteDatabase } from "../store/db.js";
import type { MessageRecord } from "../store/messages-repo.js";

export const COMPACT_MAX_TOKENS = 256_000;
export const COMPACT_MAX_ENTRIES = 2_000;
export const COMPACT_MAX_AGE_SEC = 259_200;
export const IDLE_COMPACT_AFTER_SEC = 1_800;
export const IDLE_COMPACT_MIN_TOKENS = 24_000;
export const IDLE_COMPACT_MIN_NEW_ENTRIES = 30;

export interface EpochCompactionThresholds {
  maxTokens: number;
  maxEntries: number;
  maxAgeSec: number;
  idleEnabled: boolean;
  idleAfterSec: number;
  idleMinTokens: number;
  idleMinNewEntries: number;
}

const CJK_CHAR_RE = /[\u3400-\u4dbf\u4e00-\u9fff\uf900-\ufaff]/g;
const DATA_IMAGE_URI_RE = /data:image\/[a-zA-Z0-9.+-]+;base64,[A-Za-z0-9+/=]+/g;

export interface ContextEpochRecord {
  id: number;
  groupId: string;
  epochKey: string;
  status: string;
  zone0Hash: string;
  zone1Hash: string;
  zone1Text: string;
  prefixHash: string;
  prefixTokensEst: number;
  lastMsgId: number;
  createdAt: number;
  updatedAt: number;
  invalidatedAt: number | null;
}

export interface ContextEntryRecord {
  id: number;
  epochId: number;
  groupId: string;
  seq: number;
  role: "user" | "assistant";
  content: string;
  sourceMsgId: number | null;
  tokensEst: number;
  createdAt: number;
}

interface RawContextEpochRow {
  id: number;
  group_id: string;
  epoch_key: string;
  status: string;
  zone0_hash: string;
  zone1_hash: string;
  zone1_text: string;
  prefix_hash: string;
  prefix_tokens_est: number;
  last_msg_id: number;
  created_at: number;
  updated_at: number;
  invalidated_at: number | null;
}

interface RawContextEntryRow {
  id: number;
  epoch_id: number;
  group_id: string;
  seq: number;
  role: string;
  content: string;
  source_msg_id: number | null;
  tokens_est: number;
  created_at: number;
}

function sha256Hex(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}

export function estimateTokens(text: string): number {
  if (!text) {
    return 0;
  }
  const cjkMatches = text.match(CJK_CHAR_RE);
  const cjkCount = cjkMatches ? cjkMatches.length : 0;
  const otherCount = text.length - cjkCount;
  return Math.ceil(cjkCount * 1.5 + otherCount / 4);
}

function toEpochRecord(row: RawContextEpochRow): ContextEpochRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    epochKey: row.epoch_key,
    status: row.status,
    zone0Hash: row.zone0_hash,
    zone1Hash: row.zone1_hash,
    zone1Text: row.zone1_text,
    prefixHash: row.prefix_hash,
    prefixTokensEst: row.prefix_tokens_est,
    lastMsgId: row.last_msg_id,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    invalidatedAt: row.invalidated_at
  };
}

function toEntryRecord(row: RawContextEntryRow): ContextEntryRecord {
  const role: "user" | "assistant" = row.role === "assistant" ? "assistant" : "user";
  return {
    id: row.id,
    epochId: row.epoch_id,
    groupId: row.group_id,
    seq: row.seq,
    role,
    content: row.content,
    sourceMsgId: row.source_msg_id,
    tokensEst: row.tokens_est,
    createdAt: row.created_at
  };
}

function formatAmbientMessage(msg: MessageRecord): string {
  const sender = msg.senderName || msg.senderKey || "unknown";
  const isImage = msg.kind === "image" || (msg.mediaPath !== null && msg.mediaPath.length > 0);
  const body = isImage
    ? `[图 #${msg.id}]`
    : msg.content.replace(DATA_IMAGE_URI_RE, `[图 #${msg.id}]`);
  if (msg.quoteSender || msg.quoteContent) {
    const quoteBody = (msg.quoteContent ?? "").replace(DATA_IMAGE_URI_RE, `[图 #${msg.id}]`);
    const quotePrefix = msg.quoteSender ? `${msg.quoteSender}: ` : "";
    return `[#${msg.id}] ${sender}（回复 ${quotePrefix}${quoteBody}）: ${body}`;
  }
  return `[#${msg.id}] ${sender}: ${body}`;
}

export class EpochManager {
  private readonly db: SqliteDatabase;
  private readonly thresholds: EpochCompactionThresholds;

  constructor(db: SqliteDatabase, thresholds?: Partial<EpochCompactionThresholds>) {
    this.db = db;
    this.thresholds = {
      maxTokens: thresholds?.maxTokens ?? COMPACT_MAX_TOKENS,
      maxEntries: thresholds?.maxEntries ?? COMPACT_MAX_ENTRIES,
      maxAgeSec: thresholds?.maxAgeSec ?? COMPACT_MAX_AGE_SEC,
      idleEnabled: thresholds?.idleEnabled ?? true,
      idleAfterSec: thresholds?.idleAfterSec ?? IDLE_COMPACT_AFTER_SEC,
      idleMinTokens: thresholds?.idleMinTokens ?? IDLE_COMPACT_MIN_TOKENS,
      idleMinNewEntries: thresholds?.idleMinNewEntries ?? IDLE_COMPACT_MIN_NEW_ENTRIES
    };
  }

  public getOrCreateActiveEpoch(
    groupId: string,
    zone0Hash: string,
    zone1Text: string,
    nowSec: number
  ): ContextEpochRecord {
    const ts = Math.trunc(nowSec);
    const zone1Hash = sha256Hex(zone1Text);

    const tx = this.db.transaction((): ContextEpochRecord => {
      const active = this.db
        .prepare<[string], RawContextEpochRow>(
          `SELECT id, group_id, epoch_key, status, zone0_hash, zone1_hash, zone1_text,
                  prefix_hash, prefix_tokens_est, last_msg_id, created_at, updated_at, invalidated_at
           FROM context_epochs
           WHERE group_id = ? AND status = 'active'
           ORDER BY id DESC
           LIMIT 1`
        )
        .get(groupId);

      if (
        active !== undefined &&
        active.zone0_hash === zone0Hash &&
        active.zone1_hash === zone1Hash
      ) {
        return toEpochRecord(active);
      }

      this.invalidateActiveEpoch(groupId, ts);

      const countRow = this.db
        .prepare<[string], { cnt: number }>(
          "SELECT COUNT(*) AS cnt FROM context_epochs WHERE group_id = ?"
        )
        .get(groupId);
      const nextSeq = (countRow?.cnt ?? 0) + 1;
      const epochKey = `${groupId}:e${nextSeq}:${ts}`;
      const prefixHash = sha256Hex(`${zone0Hash}:${zone1Hash}`);
      const prefixTokensEst = estimateTokens(zone1Text);

      const info = this.db
        .prepare(
          `INSERT INTO context_epochs (
             group_id, epoch_key, status, zone0_hash, zone1_hash, zone1_text,
             prefix_hash, prefix_tokens_est, last_msg_id, created_at, updated_at, invalidated_at
           ) VALUES (?, ?, 'active', ?, ?, ?, ?, ?, 0, ?, ?, NULL)`
        )
        .run(groupId, epochKey, zone0Hash, zone1Hash, zone1Text, prefixHash, prefixTokensEst, ts, ts);

      const inserted = this.db
        .prepare<[number], RawContextEpochRow>(
          `SELECT id, group_id, epoch_key, status, zone0_hash, zone1_hash, zone1_text,
                  prefix_hash, prefix_tokens_est, last_msg_id, created_at, updated_at, invalidated_at
           FROM context_epochs
           WHERE id = ?`
        )
        .get(Number(info.lastInsertRowid));
      if (inserted === undefined) {
        throw new Error(`Failed to load newly created context_epoch ${epochKey}`);
      }
      return toEpochRecord(inserted);
    });

    return tx();
  }

  public appendAmbientBatch(
    epochId: number,
    groupId: string,
    messages: MessageRecord[],
    nowSec: number
  ): ContextEntryRecord | null {
    const ts = Math.trunc(nowSec);

    const tx = this.db.transaction((): ContextEntryRecord | null => {
      const epoch = this.db
        .prepare<[number, string], RawContextEpochRow>(
          `SELECT id, group_id, epoch_key, status, zone0_hash, zone1_hash, zone1_text,
                  prefix_hash, prefix_tokens_est, last_msg_id, created_at, updated_at, invalidated_at
           FROM context_epochs
           WHERE id = ? AND group_id = ?`
        )
        .get(epochId, groupId);
      if (epoch === undefined) {
        throw new Error(`Context epoch ${epochId} not found for group ${groupId}`);
      }
      if (epoch.status !== "active") {
        throw new Error(`Cannot append ambient batch to non-active epoch ${epochId}`);
      }

      const uniqueById = new Map<number, MessageRecord>();
      for (const msg of messages) {
        if (msg.groupId !== groupId || msg.id <= epoch.last_msg_id) {
          continue;
        }
        if (!uniqueById.has(msg.id)) {
          uniqueById.set(msg.id, msg);
        }
      }
      const fresh = [...uniqueById.values()].sort((a, b) => a.id - b.id);
      if (fresh.length === 0) {
        return null;
      }

      const content = fresh.map(formatAmbientMessage).join("\n");
      const tokensEst = estimateTokens(content);
      const lastMsg = fresh[fresh.length - 1]!;
      const nextSeqRow = this.db
        .prepare<[number], { next_seq: number }>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM context_entries WHERE epoch_id = ?"
        )
        .get(epochId);
      const nextSeq = nextSeqRow?.next_seq ?? 1;

      const info = this.db
        .prepare(
          `INSERT INTO context_entries (
             epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at
           ) VALUES (?, ?, ?, 'user', ?, ?, ?, ?)`
        )
        .run(epochId, groupId, nextSeq, content, lastMsg.id, tokensEst, ts);

      this.db
        .prepare(
          `UPDATE context_epochs
           SET last_msg_id = ?, prefix_tokens_est = prefix_tokens_est + ?, updated_at = ?
           WHERE id = ? AND group_id = ?`
        )
        .run(lastMsg.id, tokensEst, ts, epochId, groupId);

      const entryRow = this.db
        .prepare<[number], RawContextEntryRow>(
          `SELECT id, epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at
           FROM context_entries
           WHERE id = ?`
        )
        .get(Number(info.lastInsertRowid));
      if (entryRow === undefined) {
        throw new Error(`Failed to load inserted ambient entry for epoch ${epochId}`);
      }
      return toEntryRecord(entryRow);
    });

    return tx();
  }

  public appendQaTurn(
    epochId: number,
    groupId: string,
    userText: string,
    assistantText: string,
    sourceMsgId: number | null,
    nowSec: number
  ): { userEntry: ContextEntryRecord; assistantEntry: ContextEntryRecord } {
    const ts = Math.trunc(nowSec);

    const tx = this.db.transaction((): { userEntry: ContextEntryRecord; assistantEntry: ContextEntryRecord } => {
      const epoch = this.db
        .prepare<[number, string], { id: number; status: string }>(
          "SELECT id, status FROM context_epochs WHERE id = ? AND group_id = ?"
        )
        .get(epochId, groupId);
      if (epoch === undefined) {
        throw new Error(`Context epoch ${epochId} not found for group ${groupId}`);
      }
      if (epoch.status !== "active") {
        throw new Error(`Cannot append QA turn to non-active epoch ${epochId}`);
      }

      const nextSeqRow = this.db
        .prepare<[number], { next_seq: number }>(
          "SELECT COALESCE(MAX(seq), 0) + 1 AS next_seq FROM context_entries WHERE epoch_id = ?"
        )
        .get(epochId);
      const userSeq = nextSeqRow?.next_seq ?? 1;
      const assistantSeq = userSeq + 1;

      const userTokens = estimateTokens(userText);
      const assistantTokens = estimateTokens(assistantText);

      const stmtInsert = this.db.prepare(
        `INSERT INTO context_entries (
           epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at
         ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
      );
      const userInfo = stmtInsert.run(
        epochId,
        groupId,
        userSeq,
        "user",
        userText,
        sourceMsgId,
        userTokens,
        ts
      );
      const assistantInfo = stmtInsert.run(
        epochId,
        groupId,
        assistantSeq,
        "assistant",
        assistantText,
        sourceMsgId,
        assistantTokens,
        ts
      );

      this.db
        .prepare(
          `UPDATE context_epochs
           SET prefix_tokens_est = prefix_tokens_est + ?, updated_at = ?
           WHERE id = ? AND group_id = ?`
        )
        .run(userTokens + assistantTokens, ts, epochId, groupId);

      const stmtSelect = this.db.prepare<[number], RawContextEntryRow>(
        `SELECT id, epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at
         FROM context_entries
         WHERE id = ?`
      );
      const userRow = stmtSelect.get(Number(userInfo.lastInsertRowid));
      const assistantRow = stmtSelect.get(Number(assistantInfo.lastInsertRowid));
      if (userRow === undefined || assistantRow === undefined) {
        throw new Error(`Failed to load inserted QA turn entries for epoch ${epochId}`);
      }
      return {
        userEntry: toEntryRecord(userRow),
        assistantEntry: toEntryRecord(assistantRow)
      };
    });

    return tx();
  }

  public getEntries(epochId: number): ContextEntryRecord[] {
    const rows = this.db
      .prepare<[number], RawContextEntryRow>(
        `SELECT id, epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at
         FROM context_entries
         WHERE epoch_id = ?
         ORDER BY seq ASC`
      )
      .all(epochId);
    return rows.map(toEntryRecord);
  }

  public invalidateActiveEpoch(groupId: string, nowSec: number): number {
    const ts = Math.trunc(nowSec);
    const info = this.db
      .prepare(
        `UPDATE context_epochs
         SET status = 'invalidated', invalidated_at = ?, updated_at = ?
         WHERE group_id = ? AND status = 'active'`
      )
      .run(ts, ts, groupId);
    return info.changes;
  }

  public listActiveEpochs(): ContextEpochRecord[] {
    const rows = this.db
      .prepare<[], RawContextEpochRow>(
        `SELECT id, group_id, epoch_key, status, zone0_hash, zone1_hash, zone1_text,
                prefix_hash, prefix_tokens_est, last_msg_id, created_at, updated_at, invalidated_at
         FROM context_epochs
         WHERE status = 'active'
         ORDER BY id ASC`
      )
      .all();
    return rows.map(toEpochRecord);
  }

  public shouldCompact(epoch: ContextEpochRecord, nowSec: number): boolean {
    if (epoch.prefixTokensEst >= this.thresholds.maxTokens) {
      return true;
    }
    if (nowSec - epoch.createdAt >= this.thresholds.maxAgeSec) {
      return true;
    }
    const row = this.db
      .prepare<[number], { cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM context_entries WHERE epoch_id = ?"
      )
      .get(epoch.id);
    return (row?.cnt ?? 0) >= this.thresholds.maxEntries;
  }

  public shouldIdleCompact(epoch: ContextEpochRecord, nowSec: number): boolean {
    if (!this.thresholds.idleEnabled) {
      return false;
    }
    if (epoch.prefixTokensEst < this.thresholds.idleMinTokens) {
      return false;
    }
    const newEntries = this.db
      .prepare<[number, number], { cnt: number }>(
        "SELECT COUNT(*) AS cnt FROM context_entries WHERE epoch_id = ? AND created_at > ?"
      )
      .get(epoch.id, epoch.createdAt);
    if ((newEntries?.cnt ?? 0) < this.thresholds.idleMinNewEntries) {
      return false;
    }
    const activity = this.db
      .prepare<[string], { last_ts: number | null }>(
        "SELECT MAX(ts) AS last_ts FROM messages WHERE group_id = ? AND kind != 'system'"
      )
      .get(epoch.groupId);
    const lastActivitySec = Math.max(epoch.updatedAt, activity?.last_ts ?? 0);
    return nowSec - lastActivitySec >= this.thresholds.idleAfterSec;
  }
}
