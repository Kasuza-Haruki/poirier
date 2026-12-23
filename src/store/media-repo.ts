import { createHash, randomBytes } from "node:crypto";
import { access, mkdir, readFile, rename, unlink, writeFile } from "node:fs/promises";
import { extname, join } from "node:path";
import sharp from "sharp";
import { isPlaceholderFromStats, PLACEHOLDER_MAX_BYTES, PLACEHOLDER_MAX_DIM } from "../vision/prepare.js";
import type { SqliteDatabase } from "./db.js";

export interface MediaAssetRecord {
  id: number;
  groupId: string;
  msgId: number | null;
  quoteMsgId: number | null;
  sha256: string;
  mime: string;
  path: string;
  origPath: string | null;
  byteSize: number;
  width: number | null;
  height: number | null;
  isPlaceholder: boolean;
  fetchStatus: string;
  summary: string | null;
  createdAt: number;
}

export interface RegisterPassiveMediaInput {
  groupId: string;
  msgId: number;
  quoteMsgId?: number | null | undefined;
  localPath: string;
  nowSec: number;
}

interface RawMediaAssetRow {
  id: number;
  group_id: string;
  msg_id: number | null;
  quote_msg_id: number | null;
  sha256: string;
  mime: string;
  path: string;
  orig_path: string | null;
  byte_size: number;
  width: number | null;
  height: number | null;
  is_placeholder: number;
  fetch_status: string;
  summary: string | null;
  created_at: number;
}

interface RawJoinedMediaRow extends RawMediaAssetRow {
  mm_msg_id: number;
  mm_quote_msg_id: number | null;
}

function toMediaAssetRecord(
  row: RawMediaAssetRow,
  overrideMsgId?: number,
  overrideQuoteMsgId?: number | null
): MediaAssetRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    msgId: overrideMsgId !== undefined ? overrideMsgId : row.msg_id,
    quoteMsgId: overrideQuoteMsgId !== undefined ? overrideQuoteMsgId : row.quote_msg_id,
    sha256: row.sha256,
    mime: row.mime,
    path: row.path,
    origPath: row.orig_path,
    byteSize: row.byte_size,
    width: row.width,
    height: row.height,
    isPlaceholder: row.is_placeholder !== 0,
    fetchStatus: row.fetch_status,
    summary: row.summary,
    createdAt: row.created_at
  };
}

function formatToMime(format: string | undefined, filePath: string): string {
  switch (format) {
    case "png":
      return "image/png";
    case "jpeg":
      return "image/jpeg";
    case "webp":
      return "image/webp";
    case "gif":
      return "image/gif";
    case "bmp":
      return "image/bmp";
    case "tiff":
      return "image/tiff";
    case "avif":
      return "image/avif";
    default:
      return inferMimeFromExtension(filePath);
  }
}

function inferMimeFromExtension(filePath: string): string {
  switch (extname(filePath).toLowerCase()) {
    case ".png":
      return "image/png";
    case ".jpg":
    case ".jpeg":
      return "image/jpeg";
    case ".webp":
      return "image/webp";
    case ".gif":
      return "image/gif";
    case ".bmp":
      return "image/bmp";
    default:
      return "application/octet-stream";
  }
}

async function inspectBuffer(
  buffer: Buffer,
  filePath: string
): Promise<{
  mime: string;
  width: number | null;
  height: number | null;
  isPlaceholder: boolean;
}> {
  if (buffer.byteLength === 0) {
    return {
      mime: inferMimeFromExtension(filePath),
      width: null,
      height: null,
      isPlaceholder: true
    };
  }
  try {
    const meta = await sharp(buffer).metadata();
    const width = meta.width ?? null;
    const height = meta.height ?? null;
    const mime = formatToMime(meta.format, filePath);
    let isPlaceholder = false;
    if (buffer.byteLength < PLACEHOLDER_MAX_BYTES && width !== null && height !== null) {
      if (width <= PLACEHOLDER_MAX_DIM && height <= PLACEHOLDER_MAX_DIM) {
        isPlaceholder = true;
      } else {
        const stats = await sharp(buffer).stats();
        let maxStdev = 0;
        for (const ch of stats.channels) {
          if (Number.isFinite(ch.stdev) && ch.stdev > maxStdev) {
            maxStdev = ch.stdev;
          }
        }
        isPlaceholder = isPlaceholderFromStats({
          byteSize: buffer.byteLength,
          width,
          height,
          maxChannelStdev: maxStdev
        });
      }
    }
    return { mime, width, height, isPlaceholder };
  } catch {
    return {
      mime: inferMimeFromExtension(filePath),
      width: null,
      height: null,
      isPlaceholder: buffer.byteLength === 0
    };
  }
}

function inferIncomingExtension(mediaMime: string | undefined, raw: Buffer): string {
  const mime = mediaMime?.trim().toLowerCase().split(";")[0]?.trim();
  switch (mime) {
    case "image/png":
      return "png";
    case "image/webp":
      return "webp";
    case "image/gif":
      return "gif";
    case "image/jpeg":
    case "image/jpg":
      return "jpg";
    default:
      break;
  }
  if (raw.length >= 4 && raw[0] === 0x89 && raw[1] === 0x50 && raw[2] === 0x4e && raw[3] === 0x47) {
    return "png";
  }
  if (
    raw.length >= 12 &&
    raw.toString("ascii", 0, 4) === "RIFF" &&
    raw.toString("ascii", 8, 12) === "WEBP"
  ) {
    return "webp";
  }
  if (raw.length >= 4 && raw[0] === 0x47 && raw[1] === 0x49 && raw[2] === 0x46 && raw[3] === 0x38) {
    return "gif";
  }
  if (raw.length >= 3 && raw[0] === 0xff && raw[1] === 0xd8 && raw[2] === 0xff) {
    return "jpg";
  }
  return "jpg";
}

/**
 * Decode an incoming driver `media_b64` payload and atomically persist it under
 * `mediaDir` as `<sha256[:16]>.<ext>`. Returns the file path, or null when the
 * payload is empty, malformed, or exceeds `maxBytes`.
 */
export async function saveIncomingMediaB64(
  mediaDir: string,
  mediaB64: string,
  mediaMime?: string | undefined,
  maxBytes: number = 10 * 1024 * 1024
): Promise<string | null> {
  const cleaned = mediaB64.replace(/\s+/g, "");
  if (cleaned.length === 0) {
    return null;
  }
  if (cleaned.length > Math.ceil(maxBytes / 3) * 4) {
    return null;
  }
  if (cleaned.length % 4 !== 0) {
    return null;
  }
  if (!/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    return null;
  }
  const raw = Buffer.from(cleaned, "base64");
  if (raw.byteLength === 0 || raw.byteLength > maxBytes) {
    return null;
  }

  const ext = inferIncomingExtension(mediaMime, raw);
  const digest = createHash("sha256").update(raw).digest("hex").slice(0, 16);
  const target = join(mediaDir, `${digest}.${ext}`);
  await mkdir(mediaDir, { recursive: true });

  try {
    await access(target);
    return target;
  } catch {
    // Target does not exist yet; fall through and write it.
  }

  const tmpPath = join(
    mediaDir,
    `.tmp-${digest}-${process.pid}-${randomBytes(4).toString("hex")}`
  );
  try {
    await writeFile(tmpPath, raw);
    try {
      await rename(tmpPath, target);
    } catch (err) {
      try {
        await access(target);
        await unlink(tmpPath).catch(() => undefined);
        return target;
      } catch {
        throw err;
      }
    }
    return target;
  } catch (err) {
    await unlink(tmpPath).catch(() => undefined);
    throw err;
  }
}

export class MediaRepo {
  private readonly db: SqliteDatabase;

  constructor(db: SqliteDatabase) {
    this.db = db;
  }

  public async registerPassiveMedia(input: RegisterPassiveMediaInput): Promise<MediaAssetRecord> {
    const buffer = await readFile(input.localPath);
    const sha256 = createHash("sha256").update(buffer).digest("hex");
    const byteSize = buffer.byteLength;
    const ts = Math.trunc(input.nowSec);
    const quoteMsgId = input.quoteMsgId ?? null;
    const info = await inspectBuffer(buffer, input.localPath);

    const tx = this.db.transaction((): MediaAssetRecord => {
      const existingLink = this.db
        .prepare<[number], { group_id: string }>(
          "SELECT group_id FROM message_media WHERE msg_id = ?"
        )
        .get(input.msgId);
      if (existingLink !== undefined && existingLink.group_id !== input.groupId) {
        throw new Error(`msg_id ${input.msgId} is already linked to a different group`);
      }

      this.db
        .prepare(
          `INSERT INTO media_assets (
             group_id, msg_id, quote_msg_id, sha256, mime, path, orig_path,
             byte_size, width, height, is_placeholder, fetch_status, summary, created_at
           ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'passive', NULL, ?)
           ON CONFLICT(group_id, sha256) DO UPDATE SET
             msg_id = COALESCE(media_assets.msg_id, excluded.msg_id),
             quote_msg_id = COALESCE(media_assets.quote_msg_id, excluded.quote_msg_id),
             path = excluded.path,
             orig_path = COALESCE(media_assets.orig_path, excluded.orig_path),
             byte_size = excluded.byte_size,
             width = COALESCE(excluded.width, media_assets.width),
             height = COALESCE(excluded.height, media_assets.height),
             is_placeholder = excluded.is_placeholder`
        )
        .run(
          input.groupId,
          input.msgId,
          quoteMsgId,
          sha256,
          info.mime,
          input.localPath,
          input.localPath,
          byteSize,
          info.width,
          info.height,
          info.isPlaceholder ? 1 : 0,
          ts
        );

      const assetRow = this.db
        .prepare<[string, string], RawMediaAssetRow>(
          `SELECT id, group_id, msg_id, quote_msg_id, sha256, mime, path, orig_path,
                  byte_size, width, height, is_placeholder, fetch_status, summary, created_at
           FROM media_assets
           WHERE group_id = ? AND sha256 = ?`
        )
        .get(input.groupId, sha256);
      if (assetRow === undefined) {
        throw new Error(`Failed to load upserted media_asset for sha256 ${sha256}`);
      }

      this.db
        .prepare(
          `INSERT INTO message_media (msg_id, group_id, media_id, quote_msg_id, created_at)
           VALUES (?, ?, ?, ?, ?)
           ON CONFLICT(msg_id) DO UPDATE SET
             media_id = excluded.media_id,
             quote_msg_id = COALESCE(excluded.quote_msg_id, message_media.quote_msg_id)`
        )
        .run(input.msgId, input.groupId, assetRow.id, quoteMsgId, ts);

      const linkRow = this.db
        .prepare<[number, string], { msg_id: number; quote_msg_id: number | null }>(
          "SELECT msg_id, quote_msg_id FROM message_media WHERE msg_id = ? AND group_id = ?"
        )
        .get(input.msgId, input.groupId);

      return toMediaAssetRecord(
        assetRow,
        linkRow?.msg_id ?? input.msgId,
        linkRow?.quote_msg_id ?? quoteMsgId
      );
    });

    return tx();
  }

  public getByMsgId(groupId: string, msgId: number): MediaAssetRecord | null {
    const joined = this.db
      .prepare<[string, number, string], RawJoinedMediaRow>(
        `SELECT ma.id, ma.group_id, mm.msg_id AS mm_msg_id, mm.quote_msg_id AS mm_quote_msg_id,
                ma.msg_id, ma.quote_msg_id, ma.sha256, ma.mime, ma.path, ma.orig_path,
                ma.byte_size, ma.width, ma.height, ma.is_placeholder, ma.fetch_status,
                ma.summary, ma.created_at
         FROM message_media mm
         JOIN media_assets ma ON ma.id = mm.media_id
         WHERE mm.group_id = ? AND mm.msg_id = ? AND ma.group_id = ?
         LIMIT 1`
      )
      .get(groupId, msgId, groupId);
    if (joined !== undefined) {
      return toMediaAssetRecord(joined, joined.mm_msg_id, joined.mm_quote_msg_id);
    }

    const fallback = this.db
      .prepare<[string, number], RawMediaAssetRow>(
        `SELECT id, group_id, msg_id, quote_msg_id, sha256, mime, path, orig_path,
                byte_size, width, height, is_placeholder, fetch_status, summary, created_at
         FROM media_assets
         WHERE group_id = ? AND msg_id = ?
         ORDER BY id DESC
         LIMIT 1`
      )
      .get(groupId, msgId);
    return fallback !== undefined ? toMediaAssetRecord(fallback) : null;
  }

  public listRecentGroupMedia(
    groupId: string,
    limit: number = 8,
    sinceTs?: number
  ): MediaAssetRecord[] {
    const safeLimit = Math.max(0, Math.trunc(limit));
    if (safeLimit === 0) {
      return [];
    }
    if (sinceTs !== undefined) {
      const rows = this.db
        .prepare<[string, number, number], RawMediaAssetRow>(
          `SELECT id, group_id, msg_id, quote_msg_id, sha256, mime, path, orig_path,
                  byte_size, width, height, is_placeholder, fetch_status, summary, created_at
           FROM media_assets
           WHERE group_id = ? AND created_at >= ?
           ORDER BY created_at DESC, id DESC
           LIMIT ?`
        )
        .all(groupId, Math.trunc(sinceTs), safeLimit);
      return rows.map((row) => toMediaAssetRecord(row));
    }

    const rows = this.db
      .prepare<[string, number], RawMediaAssetRow>(
        `SELECT id, group_id, msg_id, quote_msg_id, sha256, mime, path, orig_path,
                byte_size, width, height, is_placeholder, fetch_status, summary, created_at
         FROM media_assets
         WHERE group_id = ?
         ORDER BY created_at DESC, id DESC
         LIMIT ?`
      )
      .all(groupId, safeLimit);
    return rows.map((row) => toMediaAssetRecord(row));
  }

  public updateSummary(mediaId: number, summary: string): void {
    this.db
      .prepare<[string, number]>("UPDATE media_assets SET summary = ? WHERE id = ?")
      .run(summary, mediaId);
  }

  public async backfillFromMessages(options?: { limit?: number }): Promise<number> {
    const limit = Math.max(1, Math.trunc(options?.limit ?? 500));
    const rows = this.db
      .prepare<[number], { id: number; group_id: string; media_path: string; ts: number }>(
        `SELECT id, group_id, media_path, ts
         FROM messages
         WHERE media_path IS NOT NULL AND media_path != ''
           AND id NOT IN (SELECT msg_id FROM message_media)
         ORDER BY id DESC
         LIMIT ?`
      )
      .all(limit);
    let registered = 0;
    for (const row of rows) {
      try {
        await access(row.media_path);
        await this.registerPassiveMedia({
          groupId: row.group_id,
          msgId: row.id,
          localPath: row.media_path,
          nowSec: row.ts
        });
        registered += 1;
      } catch {
        continue;
      }
    }
    return registered;
  }
}
