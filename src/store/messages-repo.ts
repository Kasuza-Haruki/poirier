import { createHash } from "node:crypto";
import type { SqliteDatabase } from "./db.js";
import { getDotEquivalents, isDotEquivalent, stripZeroWidth } from "./roster.js";
import { buildFtsQuery, tokenizeText } from "./tokenizer.js";

const TEXT_DEDUP_TTL_SEC = 300;
const RECENCY_HALF_LIFE_SEC = 30 * 86400;

const NICKNAME_SOURCE_RANK: Record<string, number> = {
  preview: 1,
  ocr: 2,
  nick_ocr: 2,
  verified: 3
};

const FORBIDDEN_NICKNAMES: ReadonlySet<string> = new Set(["", "未知", "群成员", "我"]);

/** True when a display name must never be cached or backfilled as a sender identity. */
export function isForbiddenNickname(displayName: string, groupId: string): boolean {
  const name = stripZeroWidth(displayName || "");
  if (FORBIDDEN_NICKNAMES.has(name)) {
    return true;
  }
  const gid = stripZeroWidth(groupId || "");
  return gid.length > 0 && name.toLowerCase() === gid.toLowerCase();
}

export class AliasConflictError extends Error {
  public readonly alias: string;

  constructor(alias: string) {
    super(`Alias already exists: ${alias}`);
    this.name = "AliasConflictError";
    this.alias = alias;
  }
}

export interface MessageRecord {
  id: number;
  groupId: string;
  senderKey: string;
  senderName: string;
  wxid: string | null;
  kind: string;
  content: string;
  tokens: string;
  senderTokens: string;
  quoteTokens: string;
  voiceStatus: string | null;
  dedupKey: string;
  ts: number;
  gapDetected: boolean;
  mediaPath: string | null;
  isSelf: boolean;
  quoteSender: string | null;
  quoteContent: string | null;
}

export interface InsertMessageInput {
  groupId: string;
  senderKey: string;
  senderName: string;
  wxid?: string | null | undefined;
  kind?: string | undefined;
  content: string;
  voiceStatus?: string | null | undefined;
  dedupKey?: string | undefined;
  ts: number;
  gapDetected?: boolean | undefined;
  mediaPath?: string | null | undefined;
  isSelf?: boolean | undefined;
  quoteSender?: string | null | undefined;
  quoteContent?: string | null | undefined;
}

export interface InsertMessageResult {
  id: number;
  isUpdate: boolean;
}

export interface MessageSearchOptions {
  limit?: number | undefined;
  includeSelf?: boolean | undefined;
  senderNames?: readonly string[] | undefined;
  nowSec?: number | undefined;
  contextRadius?: number | undefined;
}

export interface MessageSearchHit {
  message: MessageRecord;
  bm25: number;
  score: number;
  contextBefore: MessageRecord[];
  contextAfter: MessageRecord[];
}

export interface ForkRankEntry {
  toUserId: string;
  toName: string;
  count: number;
  lastTs: number;
}

export interface UserAliasRecord {
  id: number;
  groupId: string;
  ownerUserId: string;
  alias: string;
  aliasRaw: string;
  scope: string;
  enabled: boolean;
  createdAt: number;
}

export interface AvatarNicknameRecord {
  displayName: string;
  source: string;
  updatedAt: number;
}

interface RawMessageRow {
  id: number;
  group_id: string;
  sender_key: string;
  sender_name: string;
  wxid: string | null;
  kind: string;
  content: string;
  tokens: string;
  sender_tokens: string;
  quote_tokens: string;
  voice_status: string | null;
  dedup_key: string;
  ts: number;
  gap_detected: number;
  media_path: string | null;
  is_self: number;
  quote_sender: string | null;
  quote_content: string | null;
}

interface RawAliasRow {
  id: number;
  group_id: string;
  owner_user_id: string;
  alias: string;
  alias_raw: string;
  scope: string;
  enabled: number;
  created_at: number;
}

interface RawSearchRow extends RawMessageRow {
  bm25_score: number;
}

function toMessageRecord(row: RawMessageRow): MessageRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    senderKey: row.sender_key,
    senderName: row.sender_name,
    wxid: row.wxid,
    kind: row.kind,
    content: row.content,
    tokens: row.tokens,
    senderTokens: row.sender_tokens,
    quoteTokens: row.quote_tokens,
    voiceStatus: row.voice_status,
    dedupKey: row.dedup_key,
    ts: row.ts,
    gapDetected: row.gap_detected === 1,
    mediaPath: row.media_path,
    isSelf: row.is_self === 1,
    quoteSender: row.quote_sender,
    quoteContent: row.quote_content
  };
}

function toAliasRecord(row: RawAliasRow): UserAliasRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    ownerUserId: row.owner_user_id,
    alias: row.alias,
    aliasRaw: row.alias_raw,
    scope: row.scope,
    enabled: row.enabled === 1,
    createdAt: row.created_at
  };
}

function escapeLike(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

function buildQuoteTokens(quoteSender: string | null, quoteContent: string | null): string {
  const combined = [quoteSender ?? "", quoteContent ?? ""].filter((p) => p.length > 0).join(" ");
  return combined ? tokenizeText(combined) : "";
}

function isUniqueConstraintError(error: unknown): boolean {
  if (typeof error !== "object" || error === null) {
    return false;
  }
  const code = (error as { code?: unknown }).code;
  if (code === "SQLITE_CONSTRAINT_UNIQUE" || code === "SQLITE_CONSTRAINT_PRIMARYKEY") {
    return true;
  }
  const message = error instanceof Error ? error.message : String(error);
  return message.includes("UNIQUE constraint failed");
}

function computeSearchScore(rawBm25: number, messageTs: number, nowSec: number): number {
  // SQLite FTS5 bm25() returns smaller (more negative) values for stronger matches.
  // Keep affinity strictly positive and monotonic even on tiny corpora where bm25 >= 0.
  const bm25Affinity = rawBm25 <= 0 ? 1 + -rawBm25 : 1 / (1 + rawBm25);
  const ageSec = Math.max(0, nowSec - messageTs);
  const recencyDecay = Math.pow(0.5, ageSec / RECENCY_HALF_LIFE_SEC);
  return bm25Affinity * recencyDecay;
}

function buildSenderClause(
  colPrefix: string,
  senderNames: readonly string[] | undefined
): { sql: string; params: string[] } {
  if (senderNames === undefined || senderNames.length === 0) {
    return { sql: "", params: [] };
  }
  const cleanedList = senderNames.map((n) => n.trim()).filter((n) => n.length > 0);
  if (cleanedList.length === 0) {
    return { sql: "", params: [] };
  }
  const clauses: string[] = [];
  const params: string[] = [];
  let dotAdded = false;
  const dotChars = getDotEquivalents();

  for (const cand of cleanedList) {
    if (isDotEquivalent(cand)) {
      if (!dotAdded) {
        dotAdded = true;
        const placeholders = dotChars.map(() => "?").join(",");
        clauses.push(`LOWER(${colPrefix}sender_name) IN (${placeholders})`);
        for (const ch of dotChars) {
          params.push(ch.toLowerCase());
        }
      }
    } else {
      clauses.push(`LOWER(${colPrefix}sender_name) LIKE ? ESCAPE '\\'`);
      params.push(`%${escapeLike(cand.toLowerCase())}%`);
    }
  }

  if (clauses.length === 0) {
    return { sql: "", params: [] };
  }
  if (clauses.length === 1) {
    return { sql: ` AND ${clauses[0]}`, params };
  }
  return { sql: ` AND (${clauses.join(" OR ")})`, params };
}

export class MessagesRepo {
  private readonly db: SqliteDatabase;
  private readonly txInsertMessage;

  constructor(db: SqliteDatabase) {
    this.db = db;

    this.txInsertMessage = db.transaction((input: InsertMessageInput): InsertMessageResult => {
      const kind = input.kind ?? "text";
      const eventTs = Math.trunc(input.ts);
      let content = input.content ?? "";
      if (kind === "voice" && !content) {
        content = "[语音]";
      } else if (kind === "image" && !content) {
        content = "[图片]";
      }

      const defaultKey = `${input.groupId}|${kind}|${input.senderName}|${content
        .trim()
        .replace(/\s+/g, " ")}`;
      let dedupKey = input.dedupKey && input.dedupKey.length > 0 ? input.dedupKey : defaultKey;

      const tokens = tokenizeText(content);
      const senderTokens = tokenizeText(input.senderName);
      const quoteSender = input.quoteSender ?? null;
      const quoteContent = input.quoteContent ?? null;
      const quoteTokens = buildQuoteTokens(quoteSender, quoteContent);
      const voiceStatus = input.voiceStatus ?? null;

      const existing = this.db
        .prepare<[string, string], { id: number; kind: string; ts: number }>(
          "SELECT id, kind, ts FROM messages WHERE group_id = ? AND dedup_key = ?"
        )
        .get(input.groupId, dedupKey);

      if (existing !== undefined) {
        if (existing.kind === "voice" && kind === "voice") {
          this.db
            .prepare(
              `UPDATE messages
               SET content = ?, tokens = ?, voice_status = ?, sender_name = ?, sender_tokens = ?
               WHERE id = ?`
            )
            .run(content, tokens, voiceStatus, input.senderName, senderTokens, existing.id);
          return { id: existing.id, isUpdate: true };
        }

        if (kind === "text" && Math.abs(eventTs - existing.ts) > TEXT_DEDUP_TTL_SEC) {
          const likePattern = `${escapeLike(dedupKey)}#%`;
          const latest = this.db
            .prepare<[string, string], { id: number; ts: number }>(
              `SELECT id, ts FROM messages
               WHERE group_id = ? AND dedup_key LIKE ? ESCAPE '\\'
               ORDER BY ts DESC, id DESC LIMIT 1`
            )
            .get(input.groupId, likePattern);
          if (latest !== undefined && Math.abs(eventTs - latest.ts) <= TEXT_DEDUP_TTL_SEC) {
            return { id: latest.id, isUpdate: true };
          }
          const baseNewKey = `${dedupKey}#${eventTs}`;
          let candidate = baseNewKey;
          let suffix = 2;
          const stmtCheck = this.db.prepare<[string, string], { present: number }>(
            "SELECT 1 AS present FROM messages WHERE group_id = ? AND dedup_key = ?"
          );
          while (stmtCheck.get(input.groupId, candidate) !== undefined) {
            candidate = `${baseNewKey}_${suffix}`;
            suffix += 1;
          }
          dedupKey = candidate;
        } else {
          return { id: existing.id, isUpdate: true };
        }
      }

      // 300s identical text dedup (same sender_name OR unknown placeholder backfill).
      if (kind === "text" && content.length > 0) {
        const nearRows = this.db
          .prepare<[string, string, number, number], { id: number; sender_name: string }>(
            `SELECT id, sender_name FROM messages
             WHERE group_id = ? AND kind = 'text' AND content = ? AND ABS(ts - ?) <= ?
             ORDER BY id DESC LIMIT 10`
          )
          .all(input.groupId, content, eventTs, TEXT_DEDUP_TTL_SEC);

        for (const near of nearRows) {
          if (near.sender_name === input.senderName) {
            return { id: near.id, isUpdate: true };
          }
          if (near.sender_name === "未知" || input.senderName === "未知") {
            if (near.sender_name === "未知" && input.senderName !== "" && input.senderName !== "未知") {
              this.db
                .prepare(
                  "UPDATE messages SET sender_name = ?, sender_key = ?, sender_tokens = ? WHERE id = ?"
                )
                .run(input.senderName, input.senderKey, senderTokens, near.id);
            }
            return { id: near.id, isUpdate: true };
          }
        }
      }

      const info = this.db
        .prepare(
          `INSERT INTO messages (
             group_id, sender_key, sender_name, wxid, kind, content,
             tokens, sender_tokens, quote_tokens, voice_status, dedup_key, ts,
             gap_detected, media_path, is_self, quote_sender, quote_content
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
        )
        .run(
          input.groupId,
          input.senderKey,
          input.senderName,
          input.wxid ?? null,
          kind,
          content,
          tokens,
          senderTokens,
          quoteTokens,
          voiceStatus,
          dedupKey,
          eventTs,
          input.gapDetected === true ? 1 : 0,
          input.mediaPath ?? null,
          input.isSelf === true ? 1 : 0,
          quoteSender,
          quoteContent
        );

      return { id: Number(info.lastInsertRowid), isUpdate: false };
    });
  }

  public insertMessage(input: InsertMessageInput): InsertMessageResult {
    return this.txInsertMessage(input);
  }

  public insertBotReply(params: {
    groupId: string;
    botName: string;
    content: string;
    ts: number;
  }): InsertMessageResult {
    const digest = createHash("sha256").update(params.content, "utf8").digest("hex").slice(0, 8);
    return this.insertMessage({
      groupId: params.groupId,
      senderKey: `bot:${params.botName}`,
      senderName: params.botName,
      kind: "text",
      content: params.content,
      dedupKey: `bot|${params.groupId}|${Math.trunc(params.ts)}|${digest}`,
      ts: params.ts,
      isSelf: true
    });
  }

  public updateVoiceTranscript(
    groupId: string,
    dedupKey: string,
    content: string,
    voiceStatus: string | null = "transcribed"
  ): boolean {
    const tokens = tokenizeText(content);
    const info = this.db
      .prepare(
        `UPDATE messages
         SET content = ?, tokens = ?, voice_status = ?
         WHERE group_id = ? AND dedup_key = ? AND kind = 'voice'`
      )
      .run(content, tokens, voiceStatus, groupId, dedupKey);
    return info.changes > 0;
  }

  public searchMessages(
    groupId: string,
    query: string,
    options: MessageSearchOptions = {}
  ): MessageSearchHit[] {
    const limit = Math.max(1, Math.min(Math.trunc(options.limit ?? 10), 80));
    const includeSelf = options.includeSelf === true;
    const contextRadius = Math.max(0, Math.min(Math.trunc(options.contextRadius ?? 0), 10));
    const nowSec = options.nowSec ?? Math.floor(Date.now() / 1000);
    const fetchPool = Math.max(limit * 5, 50);

    const selfClauseM = includeSelf ? "" : " AND m.is_self = 0";
    const selfClause = includeSelf ? "" : " AND is_self = 0";
    const senderM = buildSenderClause("m.", options.senderNames);
    const senderPlain = buildSenderClause("", options.senderNames);

    const ftsQuery = buildFtsQuery(query);
    let candidateRows: RawSearchRow[] = [];

    if (ftsQuery.length > 0) {
      try {
        candidateRows = this.db
          .prepare<unknown[], RawSearchRow>(
            `SELECT m.*, bm25(messages_fts) AS bm25_score
             FROM messages_fts
             JOIN messages m ON m.id = messages_fts.rowid
             WHERE messages_fts MATCH ?
               AND m.group_id = ?
               AND m.kind != 'system'
               ${selfClauseM}
               ${senderM.sql}
             ORDER BY bm25(messages_fts) ASC
             LIMIT ?`
          )
          .all(ftsQuery, groupId, ...senderM.params, fetchPool);
      } catch {
        candidateRows = [];
      }
    }

    if (candidateRows.length === 0) {
      const raw = query.trim();
      if (raw.length > 0) {
        const like = `%${escapeLike(raw)}%`;
        const plainRows = this.db
          .prepare<unknown[], RawMessageRow>(
            `SELECT * FROM messages
             WHERE group_id = ?
               AND kind != 'system'
               ${selfClause}
               ${senderPlain.sql}
               AND (
                 content LIKE ? ESCAPE '\\'
                 OR sender_name LIKE ? ESCAPE '\\'
                 OR COALESCE(quote_content, '') LIKE ? ESCAPE '\\'
               )
             ORDER BY ts DESC, id DESC
             LIMIT ?`
          )
          .all(groupId, ...senderPlain.params, like, like, like, fetchPool);
        candidateRows = plainRows.map((row) => ({ ...row, bm25_score: 0 }));
      }
    }

    const scored = candidateRows
      .map((row) => {
        const message = toMessageRecord(row);
        const bm25 = Number.isFinite(row.bm25_score) ? row.bm25_score : 0;
        const score = computeSearchScore(bm25, message.ts, nowSec);
        return { message, bm25, score };
      })
      .sort((a, b) => {
        if (b.score !== a.score) {
          return b.score - a.score;
        }
        if (b.message.ts !== a.message.ts) {
          return b.message.ts - a.message.ts;
        }
        return b.message.id - a.message.id;
      })
      .slice(0, limit);

    if (contextRadius === 0) {
      return scored.map((item) => ({
        ...item,
        contextBefore: [],
        contextAfter: []
      }));
    }

    const stmtBefore = this.db.prepare<[string, number, number, number, number], RawMessageRow>(
      `SELECT * FROM messages
       WHERE group_id = ?
         AND kind != 'system'
         ${selfClause}
         AND (ts < ? OR (ts = ? AND id < ?))
       ORDER BY ts DESC, id DESC
       LIMIT ?`
    );
    const stmtAfter = this.db.prepare<[string, number, number, number, number], RawMessageRow>(
      `SELECT * FROM messages
       WHERE group_id = ?
         AND kind != 'system'
         ${selfClause}
         AND (ts > ? OR (ts = ? AND id > ?))
       ORDER BY ts ASC, id ASC
       LIMIT ?`
    );

    return scored.map((item) => {
      const m = item.message;
      const before = stmtBefore
        .all(groupId, m.ts, m.ts, m.id, contextRadius)
        .reverse()
        .map(toMessageRecord);
      const after = stmtAfter.all(groupId, m.ts, m.ts, m.id, contextRadius).map(toMessageRecord);
      return {
        ...item,
        contextBefore: before,
        contextAfter: after
      };
    });
  }

  public getRecentMessages(
    groupId: string,
    limit: number,
    options: { includeSelf?: boolean | undefined; beforeTs?: number | undefined } = {}
  ): MessageRecord[] {
    const cap = Math.max(1, Math.min(Math.trunc(limit), 500));
    const selfClause = options.includeSelf === true ? "" : " AND is_self = 0";
    let rows: RawMessageRow[];
    if (options.beforeTs === undefined) {
      rows = this.db
        .prepare<[string, number], RawMessageRow>(
          `SELECT * FROM messages
           WHERE group_id = ? ${selfClause}
           ORDER BY ts DESC, id DESC
           LIMIT ?`
        )
        .all(groupId, cap);
    } else {
      rows = this.db
        .prepare<[string, number, number], RawMessageRow>(
          `SELECT * FROM messages
           WHERE group_id = ? AND ts <= ? ${selfClause}
           ORDER BY ts DESC, id DESC
           LIMIT ?`
        )
        .all(groupId, Math.trunc(options.beforeTs), cap);
    }
    return rows.reverse().map(toMessageRecord);
  }

  public countMessagesSince(
    groupId: string,
    sinceTs: number,
    options: { excludeSelf?: boolean | undefined; excludeCommands?: boolean | undefined } = {}
  ): number {
    const selfClause = options.excludeSelf === true ? " AND is_self = 0" : "";
    const cmdClause = options.excludeCommands === true ? " AND LTRIM(content) NOT LIKE '/%'" : "";
    const row = this.db
      .prepare<[string, number], { c: number }>(
        `SELECT COUNT(*) AS c FROM messages
         WHERE group_id = ? AND ts >= ? ${selfClause} ${cmdClause}`
      )
      .get(groupId, Math.trunc(sinceTs));
    return row?.c ?? 0;
  }

  public knownMembers(groupId: string): Set<string> {
    const rows = this.db
      .prepare<[string], { sender_name: string }>(
        "SELECT DISTINCT sender_name FROM messages WHERE group_id = ? AND is_self = 0"
      )
      .all(groupId);
    const out = new Set<string>();
    for (const row of rows) {
      if (row.sender_name) {
        out.add(row.sender_name);
      }
    }
    return out;
  }

  public getAvatarNickname(groupId: string, avatarSig: string): AvatarNicknameRecord | null {
    if (!groupId || !avatarSig) {
      return null;
    }
    const row = this.db
      .prepare<[string, string], { display_name: string; source: string; updated_at: number }>(
        `SELECT display_name, source, updated_at
         FROM avatar_nicknames
         WHERE group_id = ? AND avatar_sig = ?`
      )
      .get(groupId, avatarSig);
    if (row === undefined) {
      return null;
    }
    return {
      displayName: row.display_name,
      source: row.source,
      updatedAt: row.updated_at
    };
  }

  public setAvatarNickname(
    groupId: string,
    avatarSig: string,
    displayName: string,
    source: string,
    nowSec: number,
    force = false
  ): void {
    const name = displayName.trim();
    if (!groupId || !avatarSig || isForbiddenNickname(name, groupId)) {
      return;
    }
    const newRank = NICKNAME_SOURCE_RANK[source] ?? 0;
    const existing = this.db
      .prepare<[string, string], { source: string }>(
        "SELECT source FROM avatar_nicknames WHERE group_id = ? AND avatar_sig = ?"
      )
      .get(groupId, avatarSig);
    if (existing !== undefined && !force) {
      const curRank = NICKNAME_SOURCE_RANK[existing.source] ?? 0;
      if (newRank < curRank) {
        return;
      }
    }
    this.db
      .prepare(
        `INSERT INTO avatar_nicknames (group_id, avatar_sig, display_name, source, updated_at)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(group_id, avatar_sig) DO UPDATE SET
           display_name = excluded.display_name,
           source = excluded.source,
           updated_at = excluded.updated_at`
      )
      .run(groupId, avatarSig, name, source, Math.trunc(nowSec));
  }

  public backfillUnknownSender(
    groupId: string,
    avatarSig: string,
    displayName: string,
    sinceTs: number
  ): number {
    const name = displayName.trim();
    if (!groupId || !avatarSig || isForbiddenNickname(name, groupId)) {
      return 0;
    }
    const senderTokens = tokenizeText(name);
    const info = this.db
      .prepare(
        `UPDATE messages
         SET sender_name = ?, sender_key = ?, sender_tokens = ?
         WHERE group_id = ? AND sender_key = ? AND sender_name = '未知' AND ts >= ?`
      )
      .run(
        name,
        `${avatarSig}:${name}`,
        senderTokens,
        groupId,
        `${avatarSig}:未知`,
        Math.trunc(sinceTs)
      );
    return info.changes;
  }

  public getNicknameByStripHash(
    groupId: string,
    stripHash: string
  ): AvatarNicknameRecord | null {
    if (!stripHash) {
      return null;
    }
    return this.getAvatarNickname(groupId, `nick:${stripHash}`);
  }

  public setNicknameByStripHash(
    groupId: string,
    stripHash: string,
    displayName: string,
    nowSec: number,
    force = false
  ): void {
    if (!stripHash) {
      return;
    }
    this.setAvatarNickname(groupId, `nick:${stripHash}`, displayName, "nick_ocr", nowSec, force);
  }

  public hasOtherAvatarSigWithName(
    groupId: string,
    avatarSig: string,
    displayName: string
  ): boolean {
    if (!groupId || !avatarSig) {
      return false;
    }
    const name = displayName.trim();
    if (isForbiddenNickname(name, groupId)) {
      return false;
    }
    const row = this.db
      .prepare<[string, string, string], { present: number }>(
        `SELECT 1 AS present FROM avatar_nicknames
         WHERE group_id = ? AND display_name = ? AND avatar_sig <> ? AND avatar_sig NOT LIKE 'nick:%'
         LIMIT 1`
      )
      .get(groupId, name, avatarSig);
    return row !== undefined;
  }

  public addForkEvent(
    groupId: string,
    fromUserId: string,
    fromName: string,
    toUserId: string,
    toName: string,
    reason: string,
    ts: number
  ): number {
    const info = this.db
      .prepare(
        `INSERT INTO fork_events (group_id, from_user_id, from_name, to_user_id, to_name, reason, ts)
         VALUES (?, ?, ?, ?, ?, ?, ?)`
      )
      .run(groupId, fromUserId, fromName, toUserId, toName, reason, Math.trunc(ts));
    return Number(info.lastInsertRowid);
  }

  public lastForkPair(groupId: string, fromUserId: string, toUserId: string): number | null {
    const row = this.db
      .prepare<[string, string, string], { ts: number | null }>(
        "SELECT MAX(ts) AS ts FROM fork_events WHERE group_id = ? AND from_user_id = ? AND to_user_id = ?"
      )
      .get(groupId, fromUserId, toUserId);
    return row?.ts ?? null;
  }

  public lastForkByUser(groupId: string, fromUserId: string): number | null {
    const row = this.db
      .prepare<[string, string], { ts: number | null }>(
        "SELECT MAX(ts) AS ts FROM fork_events WHERE group_id = ? AND from_user_id = ?"
      )
      .get(groupId, fromUserId);
    return row?.ts ?? null;
  }

  public lastForkInGroup(groupId: string): number | null {
    const row = this.db
      .prepare<[string], { ts: number | null }>(
        "SELECT MAX(ts) AS ts FROM fork_events WHERE group_id = ?"
      )
      .get(groupId);
    return row?.ts ?? null;
  }

  public forkRank(groupId: string, limit = 10): ForkRankEntry[] {
    const rows = this.db
      .prepare<
        [string, number],
        { to_user_id: string; to_name: string; count: number; last_ts: number }
      >(
        `SELECT to_user_id, MAX(to_name) AS to_name, COUNT(*) AS count, MAX(ts) AS last_ts
         FROM fork_events
         WHERE group_id = ?
         GROUP BY to_user_id
         ORDER BY count DESC, last_ts DESC
         LIMIT ?`
      )
      .all(groupId, Math.max(1, Math.min(Math.trunc(limit), 100)));
    return rows.map((row) => ({
      toUserId: row.to_user_id,
      toName: row.to_name,
      count: row.count,
      lastTs: row.last_ts
    }));
  }

  public addAlias(
    groupId: string,
    ownerUserId: string,
    alias: string,
    aliasRaw: string,
    scope: string,
    createdAt: number
  ): UserAliasRecord {
    try {
      const info = this.db
        .prepare(
          `INSERT INTO user_aliases (group_id, owner_user_id, alias, alias_raw, scope, enabled, created_at)
           VALUES (?, ?, ?, ?, ?, 1, ?)`
        )
        .run(groupId, ownerUserId, alias, aliasRaw, scope, Math.trunc(createdAt));
      const row = this.db
        .prepare<[number], RawAliasRow>("SELECT * FROM user_aliases WHERE id = ?")
        .get(Number(info.lastInsertRowid));
      if (row === undefined) {
        throw new Error(`Failed to reload inserted alias: ${alias}`);
      }
      return toAliasRecord(row);
    } catch (error) {
      if (isUniqueConstraintError(error)) {
        throw new AliasConflictError(alias);
      }
      throw error;
    }
  }

  public findAlias(groupId: string, alias: string): UserAliasRecord | null {
    const row = this.db
      .prepare<[string, string], RawAliasRow>(
        "SELECT * FROM user_aliases WHERE group_id = ? AND alias = ?"
      )
      .get(groupId, alias);
    return row !== undefined ? toAliasRecord(row) : null;
  }

  public deleteAlias(groupId: string, ownerUserId: string, alias: string): boolean {
    const info = this.db
      .prepare(
        "DELETE FROM user_aliases WHERE group_id = ? AND owner_user_id = ? AND alias = ?"
      )
      .run(groupId, ownerUserId, alias);
    return info.changes > 0;
  }

  public listAliases(groupId: string, ownerUserId?: string): UserAliasRecord[] {
    if (ownerUserId === undefined) {
      return this.db
        .prepare<[string], RawAliasRow>(
          "SELECT * FROM user_aliases WHERE group_id = ? ORDER BY id ASC"
        )
        .all(groupId)
        .map(toAliasRecord);
    }
    return this.db
      .prepare<[string, string], RawAliasRow>(
        "SELECT * FROM user_aliases WHERE group_id = ? AND owner_user_id = ? ORDER BY id ASC"
      )
      .all(groupId, ownerUserId)
      .map(toAliasRecord);
  }

  public listTriggerableAliases(groupId: string, senderKey: string): UserAliasRecord[] {
    return this.db
      .prepare<[string, string], RawAliasRow>(
        `SELECT * FROM user_aliases
         WHERE group_id = ? AND enabled = 1
           AND (owner_user_id = ? OR scope = 'group')
         ORDER BY LENGTH(alias) DESC`
      )
      .all(groupId, senderKey)
      .map(toAliasRecord);
  }

  public countUserAliasesSince(groupId: string, ownerUserId: string, sinceTs: number): number {
    const row = this.db
      .prepare<[string, string, number], { c: number }>(
        `SELECT COUNT(*) AS c FROM user_aliases
         WHERE group_id = ? AND owner_user_id = ? AND created_at >= ?`
      )
      .get(groupId, ownerUserId, Math.trunc(sinceTs));
    return row?.c ?? 0;
  }

  public countGroupAliases(groupId: string): number {
    const row = this.db
      .prepare<[string], { c: number }>(
        "SELECT COUNT(*) AS c FROM user_aliases WHERE group_id = ?"
      )
      .get(groupId);
    return row?.c ?? 0;
  }
}
