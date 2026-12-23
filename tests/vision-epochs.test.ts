import { createHash } from "node:crypto";
import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  COMPACT_MAX_AGE_SEC,
  COMPACT_MAX_ENTRIES,
  COMPACT_MAX_TOKENS,
  EpochManager,
  IDLE_COMPACT_AFTER_SEC,
  IDLE_COMPACT_MIN_NEW_ENTRIES,
  IDLE_COMPACT_MIN_TOKENS,
  estimateTokens
} from "../src/memory/epochs.js";
import {
  DEFAULT_MIGRATIONS,
  getSchemaVersion,
  openDatabase,
  runMigrations,
  type SqliteDatabase
} from "../src/store/db.js";
import { MediaRepo, saveIncomingMediaB64 } from "../src/store/media-repo.js";
import { type MessageRecord, MessagesRepo } from "../src/store/messages-repo.js";
import { MIGRATION_002_V2_SCHEMA } from "../src/store/migrations/002_v2_schema.js";
import { MIGRATION_003_M3_VISION_EPOCHS } from "../src/store/migrations/003_m3_vision_epochs.js";
import {
  detectPlaceholder,
  prepareDownscaledFallback,
  prepareImageForModel
} from "../src/vision/prepare.js";

const BASE_TS = 1766200000;

function makeNoisyRawRgb(width: number, height: number, seed = 42): Buffer {
  const buf = Buffer.alloc(width * height * 3);
  let state = seed >>> 0;
  for (let i = 0; i < buf.length; i += 1) {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    buf[i] = (state >>> 16) & 0xff;
  }
  return buf;
}

function makeMessage(overrides: Partial<MessageRecord> & { id: number }): MessageRecord {
  return {
    groupId: "g1",
    senderKey: "sig_a:member_a",
    senderName: "member_a",
    wxid: null,
    kind: "text",
    content: "hello",
    tokens: "",
    senderTokens: "",
    quoteTokens: "",
    voiceStatus: null,
    dedupKey: `dk-${overrides.id}`,
    ts: BASE_TS + overrides.id,
    gapDetected: false,
    mediaPath: null,
    isSelf: false,
    quoteSender: null,
    quoteContent: null,
    ...overrides
  };
}

function getCols(db: SqliteDatabase, table: string): Set<string> {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(rows.map((r) => r.name));
}

describe("vision/prepare", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "wgbot-vision-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("passes PNG images larger than 350 KB without blocking and preserves crisp PNG format", async () => {
    const width = 500;
    const height = 400;
    const pngBuf = await sharp(makeNoisyRawRgb(width, height, 7), {
      raw: { width, height, channels: 3 }
    })
      .png()
      .toBuffer();
    expect(pngBuf.byteLength).toBeGreaterThan(350 * 1024);

    const filePath = join(tempDir, "large-noisy.png");
    writeFileSync(filePath, pngBuf);

    const prepared = await prepareImageForModel(filePath, { detail: "high" });
    expect(prepared.mimeType).toBe("image/png");
    expect(prepared.width).toBe(width);
    expect(prepared.height).toBe(height);
    expect(prepared.byteSize).toBe(pngBuf.byteLength);
    expect(prepared.detail).toBe("high");
    expect(prepared.isPlaceholder).toBe(false);
    expect(Buffer.from(prepared.base64, "base64").equals(pngBuf)).toBe(true);
  });

  it("resizes high-detail images to <=2048px and low-detail images to <=768px", async () => {
    const largePath = join(tempDir, "wide.png");
    await sharp({
      create: { width: 3000, height: 1500, channels: 3, background: { r: 20, g: 120, b: 220 } }
    })
      .png()
      .toFile(largePath);

    const high = await prepareImageForModel(largePath, { detail: "high" });
    expect(high.width).toBe(2048);
    expect(high.height).toBe(1024);
    expect(high.mimeType).toBe("image/png");
    expect(high.detail).toBe("high");

    const low = await prepareImageForModel(largePath, { detail: "low" });
    expect(low.width).toBe(768);
    expect(low.height).toBe(384);
    expect(low.detail).toBe("low");
  });

  it("crops normalized region accurately and clamps edge regions to at least 16px", async () => {
    // 4-quadrant image: TL=red, TR=green, BL=blue, BR=yellow
    const width = 400;
    const height = 400;
    const raw = Buffer.alloc(width * height * 3);
    for (let y = 0; y < height; y += 1) {
      for (let x = 0; x < width; x += 1) {
        const idx = (y * width + x) * 3;
        if (x < 200 && y < 200) {
          raw[idx] = 255;
        } else if (x >= 200 && y < 200) {
          raw[idx + 1] = 255;
        } else if (x < 200 && y >= 200) {
          raw[idx + 2] = 255;
        } else {
          raw[idx] = 255;
          raw[idx + 1] = 255;
        }
      }
    }
    const quadPath = join(tempDir, "quad.png");
    await sharp(raw, { raw: { width, height, channels: 3 } }).png().toFile(quadPath);

    const cropped = await prepareImageForModel(quadPath, {
      detail: "high",
      region: { x: 0.55, y: 0.55, width: 0.25, height: 0.25 }
    });
    expect(cropped.width).toBe(100);
    expect(cropped.height).toBe(100);
    expect(cropped.mimeType).toBe("image/png");

    const stats = await sharp(Buffer.from(cropped.base64, "base64")).stats();
    expect(stats.channels[0]!.mean).toBeGreaterThan(240);
    expect(stats.channels[1]!.mean).toBeGreaterThan(240);
    expect(stats.channels[2]!.mean).toBeLessThan(15);

    const clamped = await prepareImageForModel(quadPath, {
      region: { x: 0.995, y: 0.995, width: 0.002, height: 0.002 }
    });
    expect(clamped.width).toBe(16);
    expect(clamped.height).toBe(16);

    // Image smaller than 16px clamps to image dimensions.
    const tinyPath = join(tempDir, "tiny10.png");
    await sharp({
      create: { width: 10, height: 8, channels: 3, background: { r: 10, g: 20, b: 30 } }
    })
      .png()
      .toFile(tinyPath);
    const tinyCropped = await prepareImageForModel(tinyPath, {
      region: { x: 0, y: 0, width: 0.5, height: 0.5 }
    });
    expect(tinyCropped.width).toBe(10);
    expect(tinyCropped.height).toBe(8);
  });

  it("detects placeholder images (<2500 B and small or low variance)", async () => {
    const smallSolidPath = join(tempDir, "small-solid.png");
    const smallSolid = await sharp({
      create: { width: 120, height: 120, channels: 3, background: { r: 240, g: 240, b: 240 } }
    })
      .png()
      .toBuffer();
    expect(smallSolid.byteLength).toBeLessThan(2500);
    writeFileSync(smallSolidPath, smallSolid);

    const largeSolidPath = join(tempDir, "large-solid.png");
    const largeSolid = await sharp({
      create: { width: 480, height: 480, channels: 3, background: { r: 128, g: 128, b: 128 } }
    })
      .png()
      .toBuffer();
    expect(largeSolid.byteLength).toBeLessThan(2500);
    writeFileSync(largeSolidPath, largeSolid);

    expect(await detectPlaceholder(smallSolidPath)).toBe(true);
    expect(await detectPlaceholder(largeSolidPath)).toBe(true);
    expect((await prepareImageForModel(smallSolidPath)).isPlaceholder).toBe(true);
    expect((await prepareImageForModel(largeSolidPath)).isPlaceholder).toBe(true);
  });

  it("falls back to JPEG when base64 payload exceeds maxBodyBytes and rejects oversized input", async () => {
    const noisyBuf = await sharp(makeNoisyRawRgb(320, 320, 99), {
      raw: { width: 320, height: 320, channels: 3 }
    })
      .png()
      .toBuffer();
    const noisyPath = join(tempDir, "noisy-limit.png");
    writeFileSync(noisyPath, noisyBuf);

    const maxBodyBytes = 120_000;
    const prepared = await prepareImageForModel(noisyPath, { maxBodyBytes });
    expect(prepared.mimeType).toBe("image/jpeg");
    expect(prepared.base64.length).toBeLessThanOrEqual(maxBodyBytes);

    await expect(
      prepareImageForModel(noisyPath, { maxImageBytes: 1000 })
    ).rejects.toThrow(/maxImageBytes/);

    const emptyPath = join(tempDir, "empty.png");
    writeFileSync(emptyPath, Buffer.alloc(0));
    await expect(prepareImageForModel(emptyPath)).rejects.toThrow(/empty/);
  });

  it("produces <=1024px JPEG low-detail downscaled fallback", async () => {
    const srcPath = join(tempDir, "fallback-src.png");
    await sharp({
      create: { width: 2400, height: 1800, channels: 4, background: { r: 30, g: 140, b: 90, alpha: 0.5 } }
    })
      .png()
      .toFile(srcPath);

    const fallback = await prepareDownscaledFallback(srcPath);
    expect(fallback.mimeType).toBe("image/jpeg");
    expect(fallback.detail).toBe("low");
    expect(fallback.width).toBe(1024);
    expect(fallback.height).toBe(768);
    expect(fallback.byteSize).toBeGreaterThan(0);

    const meta = await sharp(Buffer.from(fallback.base64, "base64")).metadata();
    expect(meta.format).toBe("jpeg");
    expect(meta.width).toBe(1024);
    expect(meta.height).toBe(768);
  });
});

describe("migration 003_m3_vision_epochs", () => {
  let tempDir: string;
  let db: SqliteDatabase | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "wgbot-mig003-"));
  });

  afterEach(() => {
    db?.close();
    db = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("adds M3 columns and message_media idempotently on fresh DB, v2 DB, and legacy Python v1 DB", () => {
    const latestVersion = DEFAULT_MIGRATIONS.at(-1)!.version;
    expect(latestVersion).toBeGreaterThanOrEqual(3);

    // Fresh DB
    db = openDatabase(join(tempDir, "fresh.db"));
    expect(getSchemaVersion(db)).toBe(latestVersion);

    const epochCols = getCols(db, "context_epochs");
    expect(epochCols.has("zone1_text")).toBe(true);
    expect(epochCols.has("last_msg_id")).toBe(true);

    const mediaCols = getCols(db, "media_assets");
    for (const col of ["msg_id", "quote_msg_id", "is_placeholder", "fetch_status", "orig_path"]) {
      expect(mediaCols.has(col), `missing media_assets.${col}`).toBe(true);
    }

    const tables = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
      .all() as Array<{ name: string }>;
    expect(tables.map((t) => t.name)).toContain("message_media");

    const indexes = db
      .prepare("SELECT name FROM sqlite_master WHERE type = 'index'")
      .all() as Array<{ name: string }>;
    expect(indexes.map((i) => i.name)).toContain("idx_message_media_group_created");

    // Direct re-run of upgradeV3 is idempotent.
    expect(() => MIGRATION_003_M3_VISION_EPOCHS.up!(db!)).not.toThrow();
    db.close();

    // v2 DB -> v3 upgrade
    const v2Path = join(tempDir, "v2.db");
    const v2Raw = new Database(v2Path);
    runMigrations(v2Raw, [MIGRATION_002_V2_SCHEMA]);
    expect(getSchemaVersion(v2Raw)).toBe(2);
    expect(getCols(v2Raw, "context_epochs").has("zone1_text")).toBe(false);
    v2Raw.close();

    db = openDatabase(v2Path);
    expect(getSchemaVersion(db)).toBe(latestVersion);
    expect(getCols(db, "context_epochs").has("zone1_text")).toBe(true);
    expect(getCols(db, "media_assets").has("fetch_status")).toBe(true);
    db.close();

    // Legacy Python v1 DB -> v3 upgrade
    const legacyPath = join(tempDir, "legacy.db");
    const legacy = new Database(legacyPath);
    legacy.exec(`
      CREATE TABLE messages (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        sender_key TEXT NOT NULL,
        sender_name TEXT NOT NULL,
        wxid TEXT,
        kind TEXT NOT NULL DEFAULT 'text',
        content TEXT NOT NULL,
        tokens TEXT NOT NULL DEFAULT '',
        voice_status TEXT,
        dedup_key TEXT NOT NULL,
        ts INTEGER NOT NULL,
        UNIQUE(group_id, dedup_key)
      );
      CREATE VIRTUAL TABLE messages_fts USING fts5(tokens, group_id UNINDEXED, tokenize='unicode61');
      CREATE TABLE group_memories (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT NOT NULL,
        owner_user_id TEXT NOT NULL,
        kind TEXT NOT NULL,
        content TEXT NOT NULL,
        created_at INTEGER NOT NULL,
        expires_at INTEGER
      );
      CREATE TABLE bot_actions (
        id INTEGER PRIMARY KEY AUTOINCREMENT,
        group_id TEXT,
        action TEXT NOT NULL,
        status TEXT NOT NULL,
        error TEXT,
        ts INTEGER NOT NULL
      );
    `);
    legacy.pragma("user_version = 1");
    legacy.close();

    db = openDatabase(legacyPath);
    expect(getSchemaVersion(db)).toBe(latestVersion);
    expect(getCols(db, "context_epochs").has("last_msg_id")).toBe(true);
    expect(getCols(db, "media_assets").has("is_placeholder")).toBe(true);
  });
});

describe("saveIncomingMediaB64", () => {
  let tempDir: string;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "wgbot-incoming-media-"));
  });

  afterEach(() => {
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("saves PNG, JPEG, and WebP payloads with mime-derived extensions and dedupes existing files", async () => {
    const png = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 200, g: 30, b: 30 } }
    })
      .png()
      .toBuffer();
    const jpeg = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 30, g: 200, b: 30 } }
    })
      .jpeg()
      .toBuffer();
    const webp = await sharp({
      create: { width: 24, height: 24, channels: 3, background: { r: 30, g: 30, b: 200 } }
    })
      .webp()
      .toBuffer();

    const mediaDir = join(tempDir, "media");
    const pngPath = await saveIncomingMediaB64(mediaDir, png.toString("base64"), "image/png");
    expect(pngPath).not.toBeNull();
    const pngDigest = createHash("sha256").update(png).digest("hex").slice(0, 16);
    expect(pngPath).toBe(join(mediaDir, `${pngDigest}.png`));
    expect(Buffer.compare(readFileSync(pngPath!), png)).toBe(0);

    const jpegPath = await saveIncomingMediaB64(mediaDir, jpeg.toString("base64"), "image/jpeg");
    expect(jpegPath).toMatch(/\.jpg$/);
    expect(Buffer.compare(readFileSync(jpegPath!), jpeg)).toBe(0);

    const webpPath = await saveIncomingMediaB64(
      mediaDir,
      webp.toString("base64"),
      "image/webp"
    );
    expect(webpPath).toMatch(/\.webp$/);

    // Re-saving the same PNG returns the existing path without leaving temp files.
    const pngAgain = await saveIncomingMediaB64(mediaDir, png.toString("base64"), "image/png");
    expect(pngAgain).toBe(pngPath);
    const leftovers = readdirSync(mediaDir).filter((name) => name.startsWith(".tmp-"));
    expect(leftovers).toEqual([]);
  });

  it("falls back to magic bytes when mediaMime is missing or unknown", async () => {
    const mediaDir = join(tempDir, "magic");
    const pngMagic = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 0x01]);
    const jpegMagic = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x01]);
    const gifMagic = Buffer.from("GIF89a", "ascii");
    const webpMagic = Buffer.concat([
      Buffer.from("RIFF", "ascii"),
      Buffer.from([0x10, 0x00, 0x00, 0x00]),
      Buffer.from("WEBP", "ascii"),
      Buffer.from([0x01])
    ]);

    expect(await saveIncomingMediaB64(mediaDir, pngMagic.toString("base64"))).toMatch(/\.png$/);
    expect(
      await saveIncomingMediaB64(mediaDir, jpegMagic.toString("base64"), "application/octet-stream")
    ).toMatch(/\.jpg$/);
    expect(await saveIncomingMediaB64(mediaDir, gifMagic.toString("base64"))).toMatch(/\.gif$/);
    expect(await saveIncomingMediaB64(mediaDir, webpMagic.toString("base64"))).toMatch(/\.webp$/);
  });

  it("rejects empty, invalid, and oversized base64 payloads", async () => {
    const mediaDir = join(tempDir, "reject");
    expect(await saveIncomingMediaB64(mediaDir, "")).toBeNull();
    expect(await saveIncomingMediaB64(mediaDir, "   \n\t")).toBeNull();
    expect(await saveIncomingMediaB64(mediaDir, "not-base64!!!")).toBeNull();
    expect(await saveIncomingMediaB64(mediaDir, "abc")).toBeNull();
    expect(await saveIncomingMediaB64(mediaDir, "====")).toBeNull();

    const raw = Buffer.alloc(120, 0x41);
    const b64 = raw.toString("base64");
    expect(await saveIncomingMediaB64(mediaDir, b64, "image/png", 64)).toBeNull();
    expect(await saveIncomingMediaB64(mediaDir, b64, "image/png", 120)).not.toBeNull();

    // Whitespace inside base64 is stripped before decoding.
    const spaced = `${b64.slice(0, 8)}\n ${b64.slice(8)}`;
    expect(await saveIncomingMediaB64(mediaDir, spaced, "image/png", 120)).not.toBeNull();
  });
});

describe("MediaRepo", () => {
  let tempDir: string;
  let db: SqliteDatabase;
  let repo: MediaRepo;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "wgbot-media-"));
    db = openDatabase(":memory:");
    repo = new MediaRepo(db);
  });

  afterEach(() => {
    db.close();
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("deduplicates sha256 per group, maps msg_id/quote_msg_id, isolates groups, lists recent, and updates summary", async () => {
    const imgBuf = await sharp(makeNoisyRawRgb(260, 260, 12), {
      raw: { width: 260, height: 260, channels: 3 }
    })
      .png()
      .toBuffer();
    const imgPath1 = join(tempDir, "img1.png");
    const imgPath2 = join(tempDir, "img1-copy.png");
    const placeholderPath = join(tempDir, "placeholder.png");
    const jpgPath = join(tempDir, "photo.jpg");

    writeFileSync(imgPath1, imgBuf);
    writeFileSync(imgPath2, imgBuf);
    await sharp({
      create: { width: 80, height: 80, channels: 3, background: { r: 200, g: 200, b: 200 } }
    })
      .png()
      .toFile(placeholderPath);
    await sharp(makeNoisyRawRgb(240, 180, 33), {
      raw: { width: 240, height: 180, channels: 3 }
    })
      .jpeg({ quality: 85 })
      .toFile(jpgPath);

    const expectedSha = createHash("sha256").update(imgBuf).digest("hex");

    const r1 = await repo.registerPassiveMedia({
      groupId: "g1",
      msgId: 101,
      localPath: imgPath1,
      nowSec: BASE_TS
    });
    expect(r1.sha256).toBe(expectedSha);
    expect(r1.mime).toBe("image/png");
    expect(r1.width).toBe(260);
    expect(r1.height).toBe(260);
    expect(r1.isPlaceholder).toBe(false);
    expect(r1.fetchStatus).toBe("passive");
    expect(r1.msgId).toBe(101);
    expect(r1.quoteMsgId).toBeNull();
    expect(r1.origPath).toBe(imgPath1);

    // Same bytes in same group -> deduped media_assets row, distinct message_media link
    const r2 = await repo.registerPassiveMedia({
      groupId: "g1",
      msgId: 102,
      quoteMsgId: 99,
      localPath: imgPath2,
      nowSec: BASE_TS + 10
    });
    expect(r2.id).toBe(r1.id);
    expect(r2.msgId).toBe(102);
    expect(r2.quoteMsgId).toBe(99);
    expect(r2.origPath).toBe(imgPath1);

    // Same bytes in different group -> separate media_assets row
    const g2Asset = await repo.registerPassiveMedia({
      groupId: "g2",
      msgId: 201,
      localPath: imgPath1,
      nowSec: BASE_TS + 20
    });
    expect(g2Asset.id).not.toBe(r1.id);

    const ph = await repo.registerPassiveMedia({
      groupId: "g1",
      msgId: 103,
      localPath: placeholderPath,
      nowSec: BASE_TS + 30
    });
    expect(ph.isPlaceholder).toBe(true);

    const jpg = await repo.registerPassiveMedia({
      groupId: "g1",
      msgId: 104,
      localPath: jpgPath,
      nowSec: BASE_TS + 40
    });
    expect(jpg.mime).toBe("image/jpeg");
    expect(jpg.isPlaceholder).toBe(false);

    // Strict group-scoped getByMsgId
    expect(repo.getByMsgId("g1", 101)?.id).toBe(r1.id);
    expect(repo.getByMsgId("g1", 102)?.quoteMsgId).toBe(99);
    expect(repo.getByMsgId("g2", 101)).toBeNull();
    expect(repo.getByMsgId("g1", 201)).toBeNull();

    // Fallback to media_assets.msg_id when message_media row is absent
    db.prepare(
      `INSERT INTO media_assets (group_id, msg_id, sha256, mime, path, byte_size, created_at)
       VALUES ('g1', 555, 'legacy_sha_555', 'image/png', '/tmp/legacy.png', 1234, ?)`
    ).run(BASE_TS + 50);
    expect(repo.getByMsgId("g1", 555)?.sha256).toBe("legacy_sha_555");
    expect(repo.getByMsgId("g2", 555)).toBeNull();

    // updateSummary
    repo.updateSummary(r1.id, "架构流程图截图");
    expect(repo.getByMsgId("g1", 101)?.summary).toBe("架构流程图截图");
    expect(repo.getByMsgId("g1", 102)?.summary).toBe("架构流程图截图");

    // listRecentGroupMedia strictly scoped, newest first, honors limit and sinceTs
    const recentAll = repo.listRecentGroupMedia("g1");
    expect(recentAll.map((a) => a.id)).toEqual([
      repo.getByMsgId("g1", 555)!.id,
      jpg.id,
      ph.id,
      r1.id
    ]);
    expect(repo.listRecentGroupMedia("g1", 2).map((a) => a.id)).toEqual([
      repo.getByMsgId("g1", 555)!.id,
      jpg.id
    ]);
    expect(repo.listRecentGroupMedia("g1", 8, BASE_TS + 35).map((a) => a.id)).toEqual([
      repo.getByMsgId("g1", 555)!.id,
      jpg.id
    ]);
    expect(repo.listRecentGroupMedia("g2")).toHaveLength(1);
  });

  it("backfills legacy messages.media_path rows into media_assets/message_media and skips missing files idempotently", async () => {
    const imgBuf = await sharp(makeNoisyRawRgb(80, 80, 5), {
      raw: { width: 80, height: 80, channels: 3 }
    })
      .png()
      .toBuffer();
    const file1 = join(tempDir, "legacy-1.png");
    const file2 = join(tempDir, "legacy-2.png");
    writeFileSync(file1, imgBuf);
    writeFileSync(file2, imgBuf);
    const missingFile = join(tempDir, "missing.png");

    const messages = new MessagesRepo(db);
    const m1 = messages.insertMessage({
      groupId: "g1",
      senderKey: "s1",
      senderName: "甲",
      kind: "image",
      content: "[图片]",
      mediaPath: file1,
      ts: BASE_TS + 1,
      dedupKey: "bf-1"
    });
    const m2 = messages.insertMessage({
      groupId: "g1",
      senderKey: "s1",
      senderName: "甲",
      kind: "image",
      content: "[图片]",
      mediaPath: missingFile,
      ts: BASE_TS + 2,
      dedupKey: "bf-2"
    });
    const m3 = messages.insertMessage({
      groupId: "g1",
      senderKey: "s1",
      senderName: "甲",
      content: "无图消息",
      ts: BASE_TS + 3,
      dedupKey: "bf-3"
    });
    const m4 = messages.insertMessage({
      groupId: "g2",
      senderKey: "s2",
      senderName: "乙",
      kind: "image",
      content: "[图片]",
      mediaPath: file2,
      ts: BASE_TS + 4,
      dedupKey: "bf-4"
    });

    const registered = await repo.backfillFromMessages();
    expect(registered).toBe(2);

    const a1 = repo.getByMsgId("g1", m1.id);
    expect(a1).not.toBeNull();
    expect(a1!.path).toBe(file1);
    expect(a1!.mime).toBe("image/png");
    expect(a1!.fetchStatus).toBe("passive");
    expect(a1!.createdAt).toBe(BASE_TS + 1);

    expect(repo.getByMsgId("g1", m2.id)).toBeNull();
    expect(repo.getByMsgId("g1", m3.id)).toBeNull();
    expect(repo.getByMsgId("g2", m4.id)?.path).toBe(file2);

    // Second run is idempotent: no unregistered rows remain.
    expect(await repo.backfillFromMessages()).toBe(0);
  });

  it("backfillFromMessages honors the limit option", async () => {
    const file = join(tempDir, "limit.png");
    writeFileSync(file, Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));
    const messages = new MessagesRepo(db);
    for (let i = 1; i <= 3; i += 1) {
      messages.insertMessage({
        groupId: "g1",
        senderKey: "s1",
        senderName: "甲",
        kind: "image",
        content: "[图片]",
        mediaPath: file,
        ts: BASE_TS + i,
        dedupKey: `limit-bf-${i}`
      });
    }
    expect(await repo.backfillFromMessages({ limit: 2 })).toBe(2);
    expect(await repo.backfillFromMessages({ limit: 2 })).toBe(1);
    expect(await repo.backfillFromMessages({ limit: 2 })).toBe(0);
  });
});

describe("EpochManager", () => {
  let db: SqliteDatabase;
  let epochs: EpochManager;

  beforeEach(() => {
    db = openDatabase(":memory:");
    epochs = new EpochManager(db);
  });

  afterEach(() => {
    db.close();
  });

  it("freezes active epoch when zone0/zone1 hashes match and rotates on change or invalidation", () => {
    const e1 = epochs.getOrCreateActiveEpoch("g1", "z0-a", "核心规则：简短回答", BASE_TS);
    expect(e1.status).toBe("active");
    expect(e1.zone1Text).toBe("核心规则：简短回答");
    expect(e1.lastMsgId).toBe(0);
    expect(e1.prefixTokensEst).toBe(estimateTokens("核心规则：简短回答"));

    // Identical zone0Hash + zone1Text returns exact same frozen epoch unchanged.
    const e1Again = epochs.getOrCreateActiveEpoch("g1", "z0-a", "核心规则：简短回答", BASE_TS + 60);
    expect(e1Again).toEqual(e1);

    // Changing zone1Text invalidates e1 and creates e2.
    const e2 = epochs.getOrCreateActiveEpoch("g1", "z0-a", "核心规则：更新内容", BASE_TS + 120);
    expect(e2.id).not.toBe(e1.id);
    expect(e2.epochKey).not.toBe(e1.epochKey);
    expect(e2.zone1Text).toBe("核心规则：更新内容");

    const oldRow = db
      .prepare("SELECT status, invalidated_at FROM context_epochs WHERE id = ?")
      .get(e1.id) as { status: string; invalidated_at: number | null };
    expect(oldRow).toEqual({ status: "invalidated", invalidated_at: BASE_TS + 120 });

    // Explicit invalidateActiveEpoch allows rotating even with identical hashes.
    expect(epochs.invalidateActiveEpoch("g1", BASE_TS + 180)).toBe(1);
    const e3 = epochs.getOrCreateActiveEpoch("g1", "z0-a", "核心规则：更新内容", BASE_TS + 180);
    expect(e3.id).not.toBe(e2.id);
    expect(e3.epochKey).toContain(":e3:");
  });

  it("appends ambient batches with [图 #id] placeholders (never base64) and sequential QA turns", () => {
    const ep = epochs.getOrCreateActiveEpoch("g1", "z0", "zone1", BASE_TS);
    const fakeBase64 = "data:image/png;base64," + "A".repeat(200);

    const entry = epochs.appendAmbientBatch(
      ep.id,
      "g1",
      [
        makeMessage({ id: 12, kind: "image", content: fakeBase64, mediaPath: "/tmp/pic.png" }),
        makeMessage({ id: 10, content: "先讨论一下上线时间" }),
        makeMessage({ id: 11, kind: "text", content: "附带截图", mediaPath: "/tmp/shot.png" }),
        makeMessage({ id: 13, groupId: "g2", content: "other group leak" })
      ],
      BASE_TS + 5
    );
    expect(entry).not.toBeNull();
    expect(entry!.seq).toBe(1);
    expect(entry!.role).toBe("user");
    expect(entry!.sourceMsgId).toBe(12);
    expect(entry!.content).not.toContain("AAAA");
    expect(entry!.content).not.toContain("data:image");
    expect(entry!.content).not.toContain("other group leak");

    const lines = entry!.content.split("\n");
    expect(lines).toEqual([
      "[#10] member_a: 先讨论一下上线时间",
      "[#11] member_a: [图 #11]",
      "[#12] member_a: [图 #12]"
    ]);

    // Repeating same messages returns null (lastMsgId already 12).
    expect(
      epochs.appendAmbientBatch(
        ep.id,
        "g1",
        [makeMessage({ id: 10, content: "dup" }), makeMessage({ id: 12, content: "dup" })],
        BASE_TS + 6
      )
    ).toBeNull();

    // QA turn appends sequential user + assistant entries without advancing lastMsgId.
    const qa = epochs.appendQaTurn(ep.id, "g1", "什么时候上线？", "明天下午三点。", 15, BASE_TS + 10);
    expect(qa.userEntry.seq).toBe(2);
    expect(qa.userEntry.role).toBe("user");
    expect(qa.assistantEntry.seq).toBe(3);
    expect(qa.assistantEntry.role).toBe("assistant");
    expect(qa.assistantEntry.sourceMsgId).toBe(15);

    const all = epochs.getEntries(ep.id);
    expect(all.map((e) => `${e.seq}:${e.role}`)).toEqual(["1:user", "2:user", "3:assistant"]);

    const updated = epochs.getOrCreateActiveEpoch("g1", "z0", "zone1", BASE_TS + 20);
    expect(updated.lastMsgId).toBe(12);
    expect(updated.prefixTokensEst).toBe(
      estimateTokens("zone1") + entry!.tokensEst + qa.userEntry.tokensEst + qa.assistantEntry.tokensEst
    );

    // Invalidated epoch rejects further appends.
    epochs.invalidateActiveEpoch("g1", BASE_TS + 30);
    expect(() =>
      epochs.appendAmbientBatch(ep.id, "g1", [makeMessage({ id: 20, content: "late" })], BASE_TS + 31)
    ).toThrow(/non-active/);
  });

  it("triggers shouldCompact at 256k tokens, 2000 entries, and 72h age", () => {
    expect(COMPACT_MAX_TOKENS).toBe(256_000);
    expect(COMPACT_MAX_ENTRIES).toBe(2_000);
    expect(COMPACT_MAX_AGE_SEC).toBe(259_200);

    const ep = epochs.getOrCreateActiveEpoch("g1", "z0", "short", BASE_TS);
    expect(epochs.shouldCompact(ep, BASE_TS + COMPACT_MAX_AGE_SEC - 1)).toBe(false);
    expect(epochs.shouldCompact(ep, BASE_TS + COMPACT_MAX_AGE_SEC)).toBe(true);
    expect(epochs.shouldCompact({ ...ep, prefixTokensEst: COMPACT_MAX_TOKENS - 1 }, BASE_TS)).toBe(false);
    expect(epochs.shouldCompact({ ...ep, prefixTokensEst: COMPACT_MAX_TOKENS }, BASE_TS)).toBe(true);

    // Insert 1999 entries -> false, 2000th -> true.
    const insertEntry = db.prepare(
      `INSERT INTO context_entries (epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at)
       VALUES (?, 'g1', ?, 'user', 'x', NULL, 1, ?)`
    );
    const seedEntries = db.transaction((start: number, end: number) => {
      for (let i = start; i <= end; i += 1) {
        insertEntry.run(ep.id, i, BASE_TS);
      }
    });
    seedEntries(1, COMPACT_MAX_ENTRIES - 1);
    expect(epochs.shouldCompact(ep, BASE_TS)).toBe(false);

    insertEntry.run(ep.id, COMPACT_MAX_ENTRIES, BASE_TS);
    expect(epochs.shouldCompact(ep, BASE_TS)).toBe(true);
  });

  it("honors custom EpochCompactionThresholds", () => {
    const custom = new EpochManager(db, {
      maxTokens: 5_000,
      maxEntries: 20,
      maxAgeSec: 600,
      idleEnabled: false
    });
    const ep = custom.getOrCreateActiveEpoch("g1", "z0", "short", BASE_TS);
    expect(custom.shouldCompact({ ...ep, prefixTokensEst: 4_999 }, BASE_TS)).toBe(false);
    expect(custom.shouldCompact({ ...ep, prefixTokensEst: 5_000 }, BASE_TS)).toBe(true);
    expect(custom.shouldCompact(ep, BASE_TS + 599)).toBe(false);
    expect(custom.shouldCompact(ep, BASE_TS + 600)).toBe(true);

    const insertEntry = db.prepare(
      `INSERT INTO context_entries (epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at)
       VALUES (?, 'g1', ?, 'user', 'x', NULL, 1, ?)`
    );
    const seedEntries = db.transaction((count: number, offset: number) => {
      for (let i = 1; i <= count; i += 1) {
        insertEntry.run(ep.id, offset + i, BASE_TS + 1);
      }
    });
    seedEntries(19, 0);
    expect(custom.shouldCompact(ep, BASE_TS)).toBe(false);
    seedEntries(1, 19);
    expect(custom.shouldCompact(ep, BASE_TS)).toBe(true);

    // idleEnabled: false disables idle compaction even when all other gates pass.
    expect(
      custom.shouldIdleCompact({ ...ep, prefixTokensEst: 5_000 }, BASE_TS + 100_000)
    ).toBe(false);
  });

  it("shouldIdleCompact triggers after 30min silence, blocked by recent ambient messages, fresh epochs, and low tokens", () => {
    expect(IDLE_COMPACT_AFTER_SEC).toBe(1_800);
    expect(IDLE_COMPACT_MIN_TOKENS).toBe(24_000);
    expect(IDLE_COMPACT_MIN_NEW_ENTRIES).toBe(30);

    const messagesRepo = new MessagesRepo(db);
    const ep = epochs.getOrCreateActiveEpoch("g1", "z0", "zone1", BASE_TS);

    // Under idleMinTokens -> never idle compacts.
    expect(epochs.shouldIdleCompact(ep, BASE_TS + 100_000)).toBe(false);
    const insertEntry = db.prepare(
      `INSERT INTO context_entries (epoch_id, group_id, seq, role, content, source_msg_id, tokens_est, created_at)
       VALUES (?, 'g1', ?, 'user', 'x', NULL, 10, ?)`
    );
    const seedEntries = db.transaction((count: number, createdAt: number, offset: number) => {
      for (let i = 1; i <= count; i += 1) {
        insertEntry.run(ep.id, offset + i, createdAt);
      }
    });

    // Freshly compacted epoch: entries created at epoch.createdAt do not count as new.
    seedEntries(IDLE_COMPACT_MIN_NEW_ENTRIES, BASE_TS, 0);
    messagesRepo.insertMessage({
      groupId: "g1",
      senderKey: "s1",
      senderName: "member_a",
      content: "old message",
      ts: BASE_TS + 50,
      dedupKey: "idle-old"
    });
    const hot = { ...ep, prefixTokensEst: IDLE_COMPACT_MIN_TOKENS };
    expect(epochs.shouldIdleCompact(hot, BASE_TS + 10_000)).toBe(false);

    // New entries created after epoch.createdAt count toward idleMinNewEntries.
    seedEntries(IDLE_COMPACT_MIN_NEW_ENTRIES - 1, BASE_TS + 1, 100);
    expect(epochs.shouldIdleCompact(hot, BASE_TS + 10_000)).toBe(false);
    seedEntries(1, BASE_TS + 1, 200);
    // Last activity = max(updatedAt=BASE_TS, last msg ts=BASE_TS+50).
    const silentAt = BASE_TS + 50 + IDLE_COMPACT_AFTER_SEC;
    expect(epochs.shouldIdleCompact(hot, silentAt - 1)).toBe(false);
    expect(epochs.shouldIdleCompact(hot, silentAt)).toBe(true);

    // A recent ambient message blocks idle compaction.
    messagesRepo.insertMessage({
      groupId: "g1",
      senderKey: "s1",
      senderName: "member_a",
      content: "fresh chatter",
      ts: silentAt - 5,
      dedupKey: "idle-fresh"
    });
    expect(epochs.shouldIdleCompact(hot, silentAt)).toBe(false);
    expect(epochs.shouldIdleCompact(hot, silentAt - 5 + IDLE_COMPACT_AFTER_SEC)).toBe(true);

    // listActiveEpochs returns the active epoch.
    expect(epochs.listActiveEpochs().map((e) => e.id)).toEqual([ep.id]);
  });
});
