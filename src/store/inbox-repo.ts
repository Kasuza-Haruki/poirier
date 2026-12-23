import type { DriverEvent, EventKind } from "../driver/contract.js";
import type { SqliteDatabase } from "./db.js";

export type InboxStatus = "pending" | "running" | "done" | "failed";

export interface DriverCursor {
  epoch: string;
  seq: number;
  updatedAt: number;
}

export interface InboundEventRow {
  id: number;
  status: InboxStatus;
  attempts: number;
  lastError: string | null;
  createdAt: number;
  updatedAt: number;
  event: DriverEvent;
}

export interface EnqueueResult {
  insertedIds: number[];
  insertedCount: number;
  duplicateCount: number;
}

interface RawInboundRow {
  id: number;
  epoch: string;
  seq: number;
  group_id: string;
  sender_name: string;
  sender_key: string;
  sender_wxid: string | null;
  avatar_sig: string | null;
  kind: string;
  content: string;
  quote_sender: string | null;
  quote_content: string | null;
  media_path: string | null;
  mentions_json: string;
  is_self: number;
  ts: number;
  dedup_key: string;
  gap_detected: number;
  raw_json: string | null;
  status: InboxStatus;
  attempts: number;
  last_error: string | null;
  created_at: number;
  updated_at: number;
}

interface RawCursorRow {
  epoch: string;
  seq: number;
  updated_at: number;
}

const MAX_ERROR_LEN = 1000;

function parseMentions(json: string): string[] {
  try {
    const parsed: unknown = JSON.parse(json);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((x): x is string => typeof x === "string");
  } catch {
    return [];
  }
}

function parseRawObject(json: string | null): Record<string, unknown> | undefined {
  if (json === null || json.length === 0) {
    return undefined;
  }
  try {
    const parsed: unknown = JSON.parse(json);
    return typeof parsed === "object" && parsed !== null && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function toInboundEventRow(row: RawInboundRow): InboundEventRow {
  const rawObj = parseRawObject(row.raw_json);
  const rawMediaB64 = rawObj?.["media_b64"];
  const rawMediaMime = rawObj?.["media_mime"];
  const mediaB64 =
    typeof rawMediaB64 === "string" && rawMediaB64.length > 0 ? rawMediaB64 : undefined;
  const mediaMime =
    typeof rawMediaMime === "string" && rawMediaMime.length > 0 ? rawMediaMime : undefined;
  const rawSenderNameImgB64 = rawObj?.["sender_name_img_b64"];
  const senderNameImgB64 =
    typeof rawSenderNameImgB64 === "string" && rawSenderNameImgB64.length > 0
      ? rawSenderNameImgB64
      : undefined;
  const rawGroupName = rawObj?.["group_name"];
  const groupName =
    typeof rawGroupName === "string" && rawGroupName.length > 0 ? rawGroupName : undefined;
  const rawVoiceStatus = rawObj?.["voice_status"];
  const rawVoice = rawObj?.["voice"];
  const nestedVoiceStatus =
    typeof rawVoice === "object" &&
    rawVoice !== null &&
    !Array.isArray(rawVoice) &&
    typeof (rawVoice as Record<string, unknown>)["status"] === "string"
      ? ((rawVoice as Record<string, unknown>)["status"] as string)
      : undefined;
  const voiceStatus =
    typeof rawVoiceStatus === "string" && rawVoiceStatus.length > 0
      ? rawVoiceStatus
      : nestedVoiceStatus !== undefined && nestedVoiceStatus.length > 0
        ? nestedVoiceStatus
        : undefined;
  return {
    id: row.id,
    status: row.status,
    attempts: row.attempts,
    lastError: row.last_error,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    event: {
      seq: row.seq,
      epoch: row.epoch,
      groupId: row.group_id,
      senderName: row.sender_name,
      senderKey: row.sender_key,
      senderWxid: row.sender_wxid ?? undefined,
      avatarSig: row.avatar_sig ?? undefined,
      kind: row.kind as EventKind,
      content: row.content,
      quoteSender: row.quote_sender ?? undefined,
      quoteContent: row.quote_content ?? undefined,
      mediaPath: row.media_path ?? undefined,
      mediaB64,
      mediaMime,
      senderNameImgB64,
      groupName,
      voiceStatus,
      mentions: parseMentions(row.mentions_json),
      isSelf: row.is_self === 1,
      ts: row.ts,
      dedupKey: row.dedup_key,
      gapDetected: row.gap_detected === 1 ? true : undefined,
      raw: rawObj
    }
  };
}

export class InboxRepo {
  private readonly db: SqliteDatabase;
  private readonly now: () => number;

  private readonly stmtGetCursor;
  private readonly stmtSaveCursor;
  private readonly stmtHasDedupKey;
  private readonly stmtInsertEvent;
  private readonly stmtSelectPendingBatch;
  private readonly stmtSelectPendingForGroup;
  private readonly stmtMarkRunning;
  private readonly stmtMarkDone;
  private readonly stmtMarkFailed;
  private readonly stmtRecoverRunning;
  private readonly stmtCountByStatus;

  private readonly txEnqueue;
  private readonly txClaimBatch;
  private readonly txClaimForGroup;

  constructor(db: SqliteDatabase, now: () => number = () => Date.now()) {
    this.db = db;
    this.now = now;

    this.stmtGetCursor = db.prepare<[], RawCursorRow>(
      "SELECT epoch, seq, updated_at FROM driver_cursor WHERE id = 1"
    );
    this.stmtSaveCursor = db.prepare(
      `INSERT INTO driver_cursor (id, epoch, seq, updated_at)
       VALUES (1, ?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET
         epoch = excluded.epoch,
         seq = excluded.seq,
         updated_at = excluded.updated_at`
    );
    this.stmtHasDedupKey = db.prepare<[string, string], { present: number }>(
      "SELECT 1 AS present FROM inbound_events WHERE group_id = ? AND dedup_key = ? LIMIT 1"
    );
    this.stmtInsertEvent = db.prepare(
      `INSERT OR IGNORE INTO inbound_events (
         epoch, seq, group_id, sender_name, sender_key, sender_wxid, avatar_sig,
         kind, content, quote_sender, quote_content, media_path, mentions_json,
         is_self, ts, dedup_key, gap_detected, raw_json,
         status, attempts, last_error, created_at, updated_at
       ) VALUES (
         ?, ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?, ?,
         ?, ?, ?, ?, ?,
         'pending', 0, NULL, ?, ?
       )`
    );
    this.stmtSelectPendingBatch = db.prepare<[number], RawInboundRow>(
      "SELECT * FROM inbound_events WHERE status = 'pending' ORDER BY id ASC LIMIT ?"
    );
    this.stmtSelectPendingForGroup = db.prepare<[string], RawInboundRow>(
      "SELECT * FROM inbound_events WHERE group_id = ? AND status = 'pending' ORDER BY id ASC LIMIT 1"
    );
    this.stmtMarkRunning = db.prepare(
      `UPDATE inbound_events
       SET status = 'running', attempts = attempts + 1, updated_at = ?
       WHERE id = ? AND status = 'pending'`
    );
    this.stmtMarkDone = db.prepare(
      `UPDATE inbound_events
       SET status = 'done', last_error = NULL, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'running')`
    );
    this.stmtMarkFailed = db.prepare(
      `UPDATE inbound_events
       SET status = 'failed', last_error = ?, updated_at = ?
       WHERE id = ? AND status IN ('pending', 'running')`
    );
    this.stmtRecoverRunning = db.prepare(
      `UPDATE inbound_events
       SET status = 'pending', updated_at = ?
       WHERE status = 'running'`
    );
    this.stmtCountByStatus = db.prepare<[], { status: InboxStatus; count: number }>(
      "SELECT status, COUNT(*) AS count FROM inbound_events GROUP BY status"
    );

    this.txEnqueue = db.transaction(
      (events: readonly DriverEvent[], cursor?: { epoch: string; seq: number }): EnqueueResult => {
        const tsNow = this.now();
        const insertedIds: number[] = [];
        let duplicateCount = 0;
        const batchDedupKeys = new Set<string>();

        for (const event of events) {
          const dedupKey = event.dedupKey ?? "";
          if (dedupKey.length > 0) {
            const composite = `${event.groupId}\0${dedupKey}`;
            if (batchDedupKeys.has(composite) || this.stmtHasDedupKey.get(event.groupId, dedupKey) !== undefined) {
              duplicateCount += 1;
              continue;
            }
            batchDedupKeys.add(composite);
          }

          const info = this.stmtInsertEvent.run(
            event.epoch,
            Math.trunc(event.seq),
            event.groupId,
            event.senderName,
            event.senderKey,
            event.senderWxid ?? null,
            event.avatarSig ?? null,
            event.kind,
            event.content,
            event.quoteSender ?? null,
            event.quoteContent ?? null,
            event.mediaPath ?? null,
            JSON.stringify(event.mentions),
            event.isSelf ? 1 : 0,
            Math.trunc(event.ts),
            dedupKey,
            event.gapDetected === true ? 1 : 0,
            event.raw !== undefined ? JSON.stringify(event.raw) : null,
            tsNow,
            tsNow
          );

          if (info.changes === 1) {
            insertedIds.push(Number(info.lastInsertRowid));
          } else {
            duplicateCount += 1;
          }
        }

        if (cursor !== undefined) {
          this.stmtSaveCursor.run(cursor.epoch, Math.max(0, Math.trunc(cursor.seq)), tsNow);
        }

        return {
          insertedIds,
          insertedCount: insertedIds.length,
          duplicateCount
        };
      }
    );

    this.txClaimBatch = db.transaction((limit: number): InboundEventRow[] => {
      const cap = Math.trunc(limit);
      if (cap <= 0) {
        return [];
      }
      const rows = this.stmtSelectPendingBatch.all(cap);
      if (rows.length === 0) {
        return [];
      }
      const tsNow = this.now();
      const claimed: InboundEventRow[] = [];
      for (const row of rows) {
        const res = this.stmtMarkRunning.run(tsNow, row.id);
        if (res.changes === 1) {
          claimed.push(
            toInboundEventRow({
              ...row,
              status: "running",
              attempts: row.attempts + 1,
              updated_at: tsNow
            })
          );
        }
      }
      return claimed;
    });

    this.txClaimForGroup = db.transaction((groupId: string): InboundEventRow | null => {
      const row = this.stmtSelectPendingForGroup.get(groupId);
      if (row === undefined) {
        return null;
      }
      const tsNow = this.now();
      const res = this.stmtMarkRunning.run(tsNow, row.id);
      if (res.changes !== 1) {
        return null;
      }
      return toInboundEventRow({
        ...row,
        status: "running",
        attempts: row.attempts + 1,
        updated_at: tsNow
      });
    });
  }

  public getCursor(): DriverCursor | null {
    const row = this.stmtGetCursor.get();
    if (row === undefined) {
      return null;
    }
    return {
      epoch: row.epoch,
      seq: row.seq,
      updatedAt: row.updated_at
    };
  }

  public saveCursor(epoch: string, seq: number): void {
    this.stmtSaveCursor.run(epoch, Math.max(0, Math.trunc(seq)), this.now());
  }

  public enqueueEvents(
    events: readonly DriverEvent[],
    cursor?: { epoch: string; seq: number }
  ): EnqueueResult {
    return this.txEnqueue(events, cursor);
  }

  public claimNextBatch(limit: number): InboundEventRow[] {
    return this.txClaimBatch(limit);
  }

  public claimNextForGroup(groupId: string): InboundEventRow | null {
    return this.txClaimForGroup(groupId);
  }

  public markDone(id: number): boolean {
    const info = this.stmtMarkDone.run(this.now(), id);
    return info.changes === 1;
  }

  public markFailed(id: number, error: string): boolean {
    const trimmed = error.length > MAX_ERROR_LEN ? error.slice(0, MAX_ERROR_LEN) : error;
    const info = this.stmtMarkFailed.run(trimmed, this.now(), id);
    return info.changes === 1;
  }

  public recoverOrphanedRunning(): number {
    const info = this.stmtRecoverRunning.run(this.now());
    return info.changes;
  }

  public countByStatus(): Record<InboxStatus, number> {
    const counts: Record<InboxStatus, number> = {
      pending: 0,
      running: 0,
      done: 0,
      failed: 0
    };
    for (const row of this.stmtCountByStatus.all()) {
      counts[row.status] = row.count;
    }
    return counts;
  }

  public getDb(): SqliteDatabase {
    return this.db;
  }
}
