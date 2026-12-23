import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
  DEFAULT_MIGRATIONS,
  getSchemaVersion,
  openDatabase,
  runMigrations,
  type SqliteDatabase
} from "../src/store/db.js";
import { InboxRepo } from "../src/store/inbox-repo.js";
import {
  MemoryRepo,
  hashMemoryText,
  jaccardSimilarity,
  normalizeMemoryText
} from "../src/store/memory-repo.js";
import {
  AliasConflictError,
  MessagesRepo,
  isForbiddenNickname
} from "../src/store/messages-repo.js";
import { MemberRoster, parseMemberMemoryLine, stripZeroWidth } from "../src/store/roster.js";
import { buildFtsQuery, tokenizeText } from "../src/store/tokenizer.js";

const BASE_TS = 1766200000;
const DAY_SEC = 86400;

function listTables(db: SqliteDatabase): Set<string> {
  const rows = db
    .prepare("SELECT name FROM sqlite_master WHERE type = 'table'")
    .all() as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function getCols(db: SqliteDatabase, table: string): Set<string> {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function seedLegacyPythonV1Db(dbPath: string): void {
  const legacy = new Database(dbPath);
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
    CREATE INDEX idx_msg_group_ts ON messages(group_id, ts);

    CREATE VIRTUAL TABLE messages_fts USING fts5(
      tokens,
      group_id UNINDEXED,
      tokenize='unicode61'
    );

    CREATE TABLE user_aliases (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      alias TEXT NOT NULL,
      alias_raw TEXT NOT NULL,
      scope TEXT NOT NULL DEFAULT 'user',
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      UNIQUE(group_id, alias)
    );

    CREATE TABLE group_memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      expires_at INTEGER
    );

    CREATE TABLE fork_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT NOT NULL,
      from_user_id TEXT NOT NULL,
      from_name TEXT NOT NULL,
      to_user_id TEXT NOT NULL,
      to_name TEXT NOT NULL,
      reason TEXT NOT NULL DEFAULT '',
      ts INTEGER NOT NULL
    );

    CREATE TABLE rate_limits (
      key TEXT PRIMARY KEY,
      window_start INTEGER NOT NULL,
      count INTEGER NOT NULL
    );

    CREATE TABLE card_cache (
      hash TEXT PRIMARY KEY,
      path TEXT NOT NULL,
      template TEXT NOT NULL DEFAULT '',
      group_id TEXT NOT NULL DEFAULT '',
      user_key TEXT NOT NULL DEFAULT '',
      created_at INTEGER NOT NULL
    );

    -- Legacy 6-column bot_actions (missing idempotency_key and shadow)
    CREATE TABLE bot_actions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      group_id TEXT,
      action TEXT NOT NULL,
      status TEXT NOT NULL,
      error TEXT,
      ts INTEGER NOT NULL
    );

    CREATE TABLE avatar_nicknames (
      group_id TEXT NOT NULL,
      avatar_sig TEXT NOT NULL,
      display_name TEXT NOT NULL,
      source TEXT NOT NULL DEFAULT 'preview',
      updated_at INTEGER NOT NULL,
      PRIMARY KEY (group_id, avatar_sig)
    );

    CREATE TABLE scheduled_runs (
      job_name TEXT NOT NULL,
      group_id TEXT NOT NULL,
      run_date TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'sent',
      ran_at INTEGER NOT NULL,
      PRIMARY KEY (job_name, group_id, run_date)
    );
  `);

  legacy
    .prepare(
      `INSERT INTO messages (group_id, sender_key, sender_name, wxid, kind, content, tokens, voice_status, dedup_key, ts)
       VALUES (?, ?, ?, ?, 'text', ?, '', NULL, ?, ?)`
    )
    .run("test_group", "sig_1:alpha_old", "alpha_old", "wxid_test_1", "今天下午讨论部署方案", "leg-1", BASE_TS);
  legacy
    .prepare(
      `INSERT INTO messages (group_id, sender_key, sender_name, wxid, kind, content, tokens, voice_status, dedup_key, ts)
       VALUES (?, ?, ?, ?, 'text', ?, '咖啡', NULL, ?, ?)`
    )
    .run("test_group", "sig_2:beta", "beta", "wxid_test_2", "明天早上一起买咖啡", "leg-2", BASE_TS + 60);

  // Inject 3 rows into old messages_fts (+1 orphan row mimicking legacy drift).
  legacy.exec(`
    INSERT INTO messages_fts(rowid, tokens, group_id) VALUES (1, '部署', 'test_group');
    INSERT INTO messages_fts(rowid, tokens, group_id) VALUES (2, '咖啡', 'test_group');
    INSERT INTO messages_fts(rowid, tokens, group_id) VALUES (999, '孤儿旧索引', 'test_group');
  `);

  legacy
    .prepare(
      `INSERT INTO group_memories (group_id, owner_user_id, kind, content, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, NULL)`
    )
    .run(
      "test_group",
      "wxid_owner_0",
      "note",
      "成员[member_a]：微信名：alpha_old、alpha_alt（曾用符号），全名：Test Alpha，外号：a_nick",
      BASE_TS
    );
  legacy
    .prepare(
      `INSERT INTO group_memories (group_id, owner_user_id, kind, content, created_at, expires_at)
       VALUES (?, ?, ?, ?, ?, NULL)`
    )
    .run("test_group", "wxid_owner_0", "rule", "群里默认使用简短回复", BASE_TS + 10);

  legacy
    .prepare("INSERT INTO bot_actions (group_id, action, status, error, ts) VALUES (?, ?, ?, NULL, ?)")
    .run("test_group", "send_text", "sent", BASE_TS);

  legacy.pragma("user_version = 1");
  legacy.close();
}

describe("tokenizer helpers", () => {
  it("auto-initializes jieba cutForSearch without calling load(), emits CJK bigrams, and escapes FTS5 queries", () => {
    const tokens = tokenizeText("今天下午开会讨论部署方案");
    expect(tokens.length).toBeGreaterThan(0);
    // CJK bigrams must be included for 2-char Chinese matching.
    expect(tokens).toContain("天下");
    expect(tokens).toContain("午开");
    expect(tokens).toContain("部署");
    expect(tokens).toContain("方案");

    // Repeated calls remain deterministic and deduplicated.
    const parts = tokens.split(" ");
    expect(new Set(parts).size).toBe(parts.length);

    // Double quotes inside input are cleaned/doubled safely; punctuation-only returns "".
    const fts = buildFtsQuery('Hello "World" 测试方案!');
    expect(fts).toContain('"hello"');
    expect(fts).toContain('"world"');
    expect(fts).toContain('"测试"');
    expect(fts.split(" OR ").every((p) => p.startsWith('"') && p.endsWith('"'))).toBe(true);
    expect(buildFtsQuery("   !!! ...   ")).toBe("");
    expect(buildFtsQuery("")).toBe("");

    expect(normalizeMemoryText(" \u200bＡＢＣ  \t 测试\uFEFF ")).toBe("abc 测试");
    expect(hashMemoryText("ＡＢＣ   测试")).toBe(hashMemoryText("abc 测试"));
    expect(jaccardSimilarity("成员喜欢喝冰美式", "成员喜欢喝冰美式")).toBe(1);
    expect(jaccardSimilarity("", "")).toBe(0);
    expect(jaccardSimilarity("苹果 香蕉", "火箭 飞船")).toBe(0);
  });
});

describe("SQLite v0->v2 and legacy Python v1->v2 migrations", () => {
  let tempDir: string;
  let db: SqliteDatabase | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "wgbot-store-v2-"));
  });

  afterEach(() => {
    db?.close();
    db = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("creates all v2 tables and external-content FTS5 tables on a fresh database", () => {
    db = openDatabase(join(tempDir, "fresh.db"));
    const latestVersion = DEFAULT_MIGRATIONS.at(-1)!.version;
    expect(getSchemaVersion(db)).toBe(latestVersion);
    expect(runMigrations(db)).toBe(latestVersion); // idempotent

    const tables = listTables(db);
    const expected = [
      "messages",
      "user_aliases",
      "group_memories",
      "fork_events",
      "rate_limits",
      "card_cache",
      "bot_actions",
      "avatar_nicknames",
      "scheduled_runs",
      "driver_cursor",
      "inbound_events",
      "llm_usage",
      "memory_items",
      "memory_aliases",
      "memory_tombstones",
      "memory_journal",
      "dream_runs",
      "episodic_summaries",
      "context_epochs",
      "context_entries",
      "media_assets",
      "swarm_jobs",
      "plugin_state",
      "messages_fts",
      "memory_items_fts"
    ];
    for (const name of expected) {
      expect(tables.has(name), `missing table ${name}`).toBe(true);
    }

    const pluginCols = getCols(db, "plugin_state");
    expect([...pluginCols]).toEqual([
      "namespace",
      "group_id",
      "scope_key",
      "state_json",
      "version",
      "updated_at",
      "expires_at"
    ]);
  });

  it("upgrades a legacy Python v1 bot.db with 6-col bot_actions, +1 orphan FTS row, and group_memories migration", () => {
    const legacyPath = join(tempDir, "bot.db");
    seedLegacyPythonV1Db(legacyPath);

    db = openDatabase(legacyPath);
    expect(getSchemaVersion(db)).toBe(DEFAULT_MIGRATIONS.at(-1)!.version);

    // 1. M1 tables created despite starting at user_version=1.
    const tables = listTables(db);
    expect(tables.has("driver_cursor")).toBe(true);
    expect(tables.has("inbound_events")).toBe(true);
    expect(tables.has("llm_usage")).toBe(true);
    expect(tables.has("plugin_state")).toBe(true);

    // 2. bot_actions upgraded from 6 cols -> 8 cols preserving existing row.
    const botActionCols = getCols(db, "bot_actions");
    expect(botActionCols.has("idempotency_key")).toBe(true);
    expect(botActionCols.has("shadow")).toBe(true);
    const oldAction = db
      .prepare("SELECT action, status, idempotency_key, shadow FROM bot_actions WHERE id = 1")
      .get() as { action: string; status: string; idempotency_key: string | null; shadow: number };
    expect(oldAction).toEqual({
      action: "send_text",
      status: "sent",
      idempotency_key: null,
      shadow: 0
    });

    // 3. messages upgraded with missing columns and tokens/sender_tokens/quote_tokens backfilled.
    const msgCols = getCols(db, "messages");
    for (const col of [
      "gap_detected",
      "media_path",
      "is_self",
      "quote_sender",
      "quote_content",
      "sender_tokens",
      "quote_tokens"
    ]) {
      expect(msgCols.has(col), `missing messages.${col}`).toBe(true);
    }

    const ftsCount = (
      db.prepare("SELECT COUNT(*) AS c FROM messages_fts").get() as { c: number }
    ).c;
    const msgCount = (db.prepare("SELECT COUNT(*) AS c FROM messages").get() as { c: number }).c;
    expect(msgCount).toBe(2);
    expect(ftsCount).toBe(2); // orphan row 999 eliminated!

    const msgRepo = new MessagesRepo(db);
    const hits = msgRepo.searchMessages("test_group", "部署方案", { nowSec: BASE_TS + 120 });
    expect(hits).toHaveLength(1);
    expect(hits[0]?.message.content).toBe("今天下午讨论部署方案");

    const senderHits = msgRepo.searchMessages("test_group", "alpha_old", { nowSec: BASE_TS + 120 });
    expect(senderHits).toHaveLength(1);
    expect(senderHits[0]?.message.id).toBe(1);

    // 4. Legacy orphan row is gone from FTS.
    const orphanHits = msgRepo.searchMessages("test_group", "孤儿旧索引", { nowSec: BASE_TS + 120 });
    expect(orphanHits).toHaveLength(0);

    // 5. group_memories preserved intact AND migrated into memory_items + memory_aliases + FTS5.
    const legacyMemCount = (
      db.prepare("SELECT COUNT(*) AS c FROM group_memories").get() as { c: number }
    ).c;
    expect(legacyMemCount).toBe(2);

    const memRepo = new MemoryRepo(db);
    const core = memRepo.listCoreMemories("test_group");
    expect(core).toHaveLength(2);
    expect(core[0]).toMatchObject({
      trustTier: "owner_explicit",
      scope: "core",
      status: "active",
      kind: "member",
      entityKey: "member_a",
      sourceLegacyId: 1
    });
    expect(core[1]).toMatchObject({
      trustTier: "owner_explicit",
      scope: "core",
      status: "active",
      kind: "rule",
      entityKey: null,
      sourceLegacyId: 2
    });

    const aliasRows = db
      .prepare(
        "SELECT canonical, alias, alias_kind, source FROM memory_aliases WHERE group_id = 'test_group' ORDER BY id ASC"
      )
      .all() as Array<{ canonical: string; alias: string; alias_kind: string; source: string }>;
    expect(aliasRows).toEqual([
      { canonical: "member_a", alias: "alpha_old", alias_kind: "wechat_name", source: "legacy_migration" },
      { canonical: "member_a", alias: "alpha_alt", alias_kind: "wechat_name", source: "legacy_migration" },
      { canonical: "member_a", alias: "Test Alpha", alias_kind: "real_name", source: "legacy_migration" },
      { canonical: "member_a", alias: "a_nick", alias_kind: "nickname", source: "legacy_migration" }
    ]);

    const memSearch = memRepo.searchMemories("test_group", "简短回复");
    expect(memSearch).toHaveLength(1);
    expect(memSearch[0]?.item.sourceLegacyId).toBe(2);

    // 6. M1 InboxRepo operates seamlessly after upgrade.
    const inbox = new InboxRepo(db);
    expect(inbox.getCursor()).toBeNull();
    const res = inbox.enqueueEvents(
      [
        {
          seq: 1,
          epoch: "ep-v2",
          groupId: "test_group",
          senderName: "alpha_old",
          senderKey: "sig_1:alpha_old",
          kind: "text",
          content: "hi",
          mentions: [],
          isSelf: false,
          ts: BASE_TS + 200,
          dedupKey: "dk-v2-1"
        }
      ],
      { epoch: "ep-v2", seq: 1 }
    );
    expect(res.insertedCount).toBe(1);
  });
});

describe("MessagesRepo", () => {
  let db: SqliteDatabase;
  let repo: MessagesRepo;

  beforeEach(() => {
    db = openDatabase(":memory:");
    repo = new MessagesRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it("handles dedup, voice transcript FTS5 updates, recency decay, ±2 context, and includeSelf", () => {
    // Same dedup_key deduplicates.
    const m1 = repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:a",
      senderName: "member_a",
      content: "前置消息一",
      ts: BASE_TS,
      dedupKey: "d-1"
    });
    expect(m1.isUpdate).toBe(false);
    const m1Dup = repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:a",
      senderName: "member_a",
      content: "前置消息一",
      ts: BASE_TS + 10,
      dedupKey: "d-1"
    });
    expect(m1Dup).toEqual({ id: m1.id, isUpdate: true });

    // 300s identical (group_id, sender_name, content) text dedup with different dedupKey.
    const m1TextDup = repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:a",
      senderName: "member_a",
      content: "前置消息一",
      ts: BASE_TS + 250,
      dedupKey: "d-1-other"
    });
    expect(m1TextDup).toEqual({ id: m1.id, isUpdate: true });

    // Old matching message (60 days ago).
    const oldHit = repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:b",
      senderName: "member_b",
      content: "周末去爬香山看红叶",
      ts: BASE_TS - 60 * DAY_SEC,
      dedupKey: "old-1"
    });

    // Context messages around recent matching hit.
    repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:a",
      senderName: "member_a",
      content: "上下文前二",
      ts: BASE_TS + 1,
      dedupKey: "ctx-b2"
    });
    repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:b",
      senderName: "member_b",
      content: "上下文前一",
      ts: BASE_TS + 2,
      dedupKey: "ctx-b1"
    });
    const newHit = repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:c",
      senderName: "member_c",
      content: "周末去爬香山看红叶",
      ts: BASE_TS + 3,
      dedupKey: "new-1"
    });
    repo.insertMessage({
      groupId: "g1",
      senderKey: "bot:test",
      senderName: "bot_test",
      content: "机器人自我回复爬香山",
      ts: BASE_TS + 4,
      dedupKey: "self-1",
      isSelf: true
    });
    repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:a",
      senderName: "member_a",
      content: "上下文后一",
      ts: BASE_TS + 5,
      dedupKey: "ctx-a1"
    });
    repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:b",
      senderName: "member_b",
      content: "上下文后二",
      ts: BASE_TS + 6,
      dedupKey: "ctx-a2"
    });

    // Search excludes self by default and ranks recent hit ahead of 60d-old identical hit.
    const hits = repo.searchMessages("g1", "爬香山", {
      limit: 5,
      nowSec: BASE_TS + 10,
      contextRadius: 2
    });
    expect(hits.map((h) => h.message.id)).toEqual([newHit.id, oldHit.id]);
    expect(hits[0]!.score).toBeGreaterThan(hits[1]!.score);
    expect(hits[0]!.contextBefore.map((m) => m.content)).toEqual(["上下文前二", "上下文前一"]);
    expect(hits[0]!.contextAfter.map((m) => m.content)).toEqual(["上下文后一", "上下文后二"]);

    // includeSelf=true surfaces bot's own message consistently in search & recent.
    const withSelf = repo.searchMessages("g1", "机器人自我回复", {
      includeSelf: true,
      nowSec: BASE_TS + 10
    });
    expect(withSelf.some((h) => h.message.isSelf)).toBe(true);
    expect(
      repo.searchMessages("g1", "机器人自我回复", {
        includeSelf: false,
        nowSec: BASE_TS + 10
      })
    ).toHaveLength(0);
    expect(
      repo
        .searchMessages("g1", "爬香山", { includeSelf: false, nowSec: BASE_TS + 10 })
        .some((h) => h.message.isSelf)
    ).toBe(false);
    expect(
      repo
        .searchMessages("g1", "爬香山", { includeSelf: true, nowSec: BASE_TS + 10 })
        .some((h) => h.message.isSelf)
    ).toBe(true);
    expect(repo.getRecentMessages("g1", 20, { includeSelf: false }).some((m) => m.isSelf)).toBe(false);
    expect(repo.getRecentMessages("g1", 20, { includeSelf: true }).some((m) => m.isSelf)).toBe(true);

    // Voice placeholder -> transcript update triggers FTS5 update automatically.
    repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:v",
      senderName: "member_v",
      kind: "voice",
      content: "[语音 5秒]",
      voiceStatus: "pending",
      dedupKey: "voice-1",
      ts: BASE_TS + 20
    });
    expect(repo.searchMessages("g1", "量子计算研讨会", { nowSec: BASE_TS + 30 })).toHaveLength(0);
    expect(
      repo.updateVoiceTranscript("g1", "voice-1", "下周三开量子计算研讨会", "transcribed")
    ).toBe(true);
    const voiceHits = repo.searchMessages("g1", "量子计算研讨会", { nowSec: BASE_TS + 30 });
    expect(voiceHits).toHaveLength(1);
    expect(voiceHits[0]?.message.voiceStatus).toBe("transcribed");
    expect(repo.searchMessages("g1", "语音5秒", { nowSec: BASE_TS + 30 })).toHaveLength(0);

    // countMessagesSince flags + knownMembers.
    repo.insertMessage({
      groupId: "g1",
      senderKey: "s1:cmd",
      senderName: "member_a",
      content: "/help",
      ts: BASE_TS + 30,
      dedupKey: "cmd-1"
    });
    expect(
      repo.countMessagesSince("g1", BASE_TS, { excludeSelf: true, excludeCommands: true })
    ).toBe(7);
    expect(repo.knownMembers("g1").has("bot_test")).toBe(false);
    expect(repo.knownMembers("g1").has("member_v")).toBe(true);
  });

  it("enforces avatar nickname precedence, backfill FTS sync, fork events, and alias conflicts", () => {
    repo.setAvatarNickname("g1", "av_1", "preview_name", "preview", BASE_TS);
    repo.setAvatarNickname("g1", "av_1", "ocr_name", "ocr", BASE_TS + 1);
    // Lower rank must NOT overwrite higher rank unless force=true.
    repo.setAvatarNickname("g1", "av_1", "preview_stale", "preview", BASE_TS + 2);
    expect(repo.getAvatarNickname("g1", "av_1")?.displayName).toBe("ocr_name");
    repo.setAvatarNickname("g1", "av_1", "verified_name", "verified", BASE_TS + 3);
    repo.setAvatarNickname("g1", "av_1", "ocr_stale", "ocr", BASE_TS + 4);
    expect(repo.getAvatarNickname("g1", "av_1")).toMatchObject({
      displayName: "verified_name",
      source: "verified"
    });
    repo.setAvatarNickname("g1", "av_1", "forced_name", "preview", BASE_TS + 5, true);
    expect(repo.getAvatarNickname("g1", "av_1")?.displayName).toBe("forced_name");

    repo.insertMessage({
      groupId: "g1",
      senderKey: "av_1:未知",
      senderName: "未知",
      content: "测试回填消息",
      ts: BASE_TS + 10,
      dedupKey: "unk-1"
    });
    expect(repo.backfillUnknownSender("g1", "av_1", "backfilled_user", BASE_TS)).toBe(1);
    const bySender = repo.searchMessages("g1", "backfilled_user", { nowSec: BASE_TS + 20 });
    expect(bySender).toHaveLength(1);
    expect(bySender[0]?.message.senderName).toBe("backfilled_user");

    // Fork events.
    repo.addForkEvent("g1", "u1", "member_a", "u2", "member_b", "r1", BASE_TS);
    repo.addForkEvent("g1", "u3", "member_c", "u2", "member_b", "r2", BASE_TS + 50);
    expect(repo.lastForkPair("g1", "u1", "u2")).toBe(BASE_TS);
    expect(repo.lastForkByUser("g1", "u3")).toBe(BASE_TS + 50);
    expect(repo.lastForkInGroup("g1")).toBe(BASE_TS + 50);
    expect(repo.forkRank("g1", 5)).toEqual([
      { toUserId: "u2", toName: "member_b", count: 2, lastTs: BASE_TS + 50 }
    ]);

    // Aliases.
    const a1 = repo.addAlias("g1", "u1", "alpha", "Alpha", "user", BASE_TS);
    expect(a1.alias).toBe("alpha");
    expect(() => repo.addAlias("g1", "u2", "alpha", "Alpha", "group", BASE_TS + 1)).toThrow(
      AliasConflictError
    );
    repo.addAlias("g1", "u2", "group_nick", "GroupNick", "group", BASE_TS + 2);
    expect(repo.findAlias("g1", "alpha")?.ownerUserId).toBe("u1");
    expect(repo.listTriggerableAliases("g1", "u1").map((a) => a.alias)).toEqual([
      "group_nick",
      "alpha"
    ]);
    expect(repo.listTriggerableAliases("g1", "u3").map((a) => a.alias)).toEqual(["group_nick"]);
    expect(repo.countUserAliasesSince("g1", "u1", BASE_TS)).toBe(1);
    expect(repo.countGroupAliases("g1")).toBe(2);
    expect(repo.deleteAlias("g1", "u2", "alpha")).toBe(false);
    expect(repo.deleteAlias("g1", "u1", "alpha")).toBe(true);
    expect(repo.listAliases("g1", "u1")).toHaveLength(0);
  });

  it("rejects forbidden nicknames, ranks nick_ocr, and detects multi-sig collisions", () => {
    for (const bad of ["", "  ", "未知", "群成员", "我", "G1", " g1 ", "\u200b未知"]) {
      expect(isForbiddenNickname(bad, "g1")).toBe(true);
      repo.setAvatarNickname("g1", "av_bad", bad, "verified", BASE_TS);
      expect(repo.getAvatarNickname("g1", "av_bad")).toBeNull();
    }
    expect(isForbiddenNickname("member_a", "g1")).toBe(false);

    repo.insertMessage({
      groupId: "g1",
      senderKey: "av_bad:未知",
      senderName: "未知",
      content: "forbidden backfill target",
      ts: BASE_TS,
      dedupKey: "forbidden-backfill"
    });
    expect(repo.backfillUnknownSender("g1", "av_bad", "群成员", 0)).toBe(0);
    expect(repo.backfillUnknownSender("g1", "av_bad", "g1", 0)).toBe(0);
    expect(repo.backfillUnknownSender("g1", "av_bad", "未知", 0)).toBe(0);
    expect(repo.backfillUnknownSender("g1", "av_bad", "member_ok", 0)).toBe(1);

    // nick_ocr (rank 2) beats preview (rank 1) but does not overwrite verified (rank 3) without force.
    repo.setAvatarNickname("g1", "av_rank", "preview_name", "preview", BASE_TS);
    repo.setAvatarNickname("g1", "av_rank", "nick_name", "nick_ocr", BASE_TS + 1);
    expect(repo.getAvatarNickname("g1", "av_rank")).toMatchObject({
      displayName: "nick_name",
      source: "nick_ocr"
    });
    repo.setAvatarNickname("g1", "av_rank", "preview_late", "preview", BASE_TS + 2);
    expect(repo.getAvatarNickname("g1", "av_rank")?.displayName).toBe("nick_name");
    repo.setAvatarNickname("g1", "av_rank", "verified_name", "verified", BASE_TS + 3);
    repo.setAvatarNickname("g1", "av_rank", "nick_stale", "nick_ocr", BASE_TS + 4);
    expect(repo.getAvatarNickname("g1", "av_rank")).toMatchObject({
      displayName: "verified_name",
      source: "verified"
    });
    repo.setAvatarNickname("g1", "av_rank", "nick_forced", "nick_ocr", BASE_TS + 5, true);
    expect(repo.getAvatarNickname("g1", "av_rank")?.displayName).toBe("nick_forced");

    // Strip-hash helpers round-trip through avatar_sig = nick:<hash> with source nick_ocr.
    repo.setNicknameByStripHash("g1", "abc123", "strip_name", BASE_TS);
    expect(repo.getNicknameByStripHash("g1", "abc123")).toMatchObject({
      displayName: "strip_name",
      source: "nick_ocr",
      updatedAt: BASE_TS
    });
    repo.setNicknameByStripHash("g1", "abc123", "strip_name_2", BASE_TS + 1);
    expect(repo.getNicknameByStripHash("g1", "abc123")?.displayName).toBe("strip_name_2");
    repo.setAvatarNickname("g1", "nick:abc123", "verified_strip", "verified", BASE_TS + 2);
    repo.setNicknameByStripHash("g1", "abc123", "strip_stale", BASE_TS + 3);
    expect(repo.getNicknameByStripHash("g1", "abc123")).toMatchObject({
      displayName: "verified_strip",
      source: "verified"
    });
    repo.setNicknameByStripHash("g1", "abc123", "strip_forced", BASE_TS + 4, true);
    expect(repo.getNicknameByStripHash("g1", "abc123")?.displayName).toBe("strip_forced");
    expect(repo.getNicknameByStripHash("g1", "")).toBeNull();
    repo.setNicknameByStripHash("g1", "", "ignored_name", BASE_TS);
    expect(repo.getNicknameByStripHash("g1", "")).toBeNull();

    // Multi-sig collision check ignores the queried sig and nick:% rows.
    repo.setAvatarNickname("g1", "av_a", "shared_name", "ocr", BASE_TS);
    expect(repo.hasOtherAvatarSigWithName("g1", "av_b", "shared_name")).toBe(true);
    expect(repo.hasOtherAvatarSigWithName("g1", "av_a", "shared_name")).toBe(false);
    expect(repo.hasOtherAvatarSigWithName("g1", "av_x", "strip_forced")).toBe(false);
    expect(repo.hasOtherAvatarSigWithName("g1", "av_x", "未知")).toBe(false);
    expect(repo.hasOtherAvatarSigWithName("g1", "", "shared_name")).toBe(false);
    expect(repo.hasOtherAvatarSigWithName("g1", "av_x", "g1")).toBe(false);
  });
});

describe("MemoryRepo tombstones, roster sync, epochs, and plugin_state", () => {
  let db: SqliteDatabase;
  let repo: MemoryRepo;

  beforeEach(() => {
    db = openDatabase(":memory:");
    repo = new MemoryRepo(db);
  });

  afterEach(() => {
    db.close();
  });

  it("enforces permanent owner tombstones vs 14d prune tombstones, Jaccard block, owner override, and epoch invalidation", () => {
    db.prepare(
      `INSERT INTO context_epochs (group_id, epoch_key, status, created_at, updated_at)
       VALUES ('g1', 'ep-1', 'active', ?, ?)`
    ).run(BASE_TS, BASE_TS);

    const added = repo.addOwnerMemory("g1", "wxid_owner_1", "群友member_a每周五晚上固定打羽毛球", BASE_TS);
    expect(added.trustTier).toBe("owner_explicit");
    expect(added.scope).toBe("core");
    expect(
      (db.prepare("SELECT status FROM context_epochs WHERE epoch_key = 'ep-1'").get() as { status: string }).status
    ).toBe("invalidated");

    // Create a fresh active epoch to verify forget invalidates it.
    db.prepare(
      `INSERT INTO context_epochs (group_id, epoch_key, status, created_at, updated_at)
       VALUES ('g1', 'ep-2', 'active', ?, ?)`
    ).run(BASE_TS + 1, BASE_TS + 1);

    repo.addOwnerMemory("g1", "wxid_owner_1", "聚餐地点通常选在科技园南区", BASE_TS + 2);
    expect(repo.listCoreMemories("g1")).toHaveLength(2);

    // Forget by 1-based index -> permanent tombstone.
    expect(repo.forgetOwnerMemory("g1", "1", "wxid_owner_1", BASE_TS + 10)).toBe(true);
    expect(
      (db.prepare("SELECT status FROM context_epochs WHERE epoch_key = 'ep-2'").get() as { status: string }).status
    ).toBe("invalidated");

    const tombs = db
      .prepare("SELECT permanent, expires_at, reason FROM memory_tombstones WHERE group_id = 'g1'")
      .all() as Array<{ permanent: number; expires_at: number | null; reason: string }>;
    expect(tombs).toEqual([{ permanent: 1, expires_at: null, reason: "owner_forget" }]);

    // Permanent tombstone blocks exact and Jaccard >= 0.75 near-duplicate even 10 years later.
    const tenYearsLater = BASE_TS + 3650 * DAY_SEC;
    expect(repo.isTombstoned("g1", "群友member_a每周五晚上固定打羽毛球", tenYearsLater)).toBe(true);
    expect(repo.isTombstoned("g1", "群友member_a每周五晚上固定打羽毛球!", tenYearsLater)).toBe(true);
    expect(repo.isTombstoned("g1", "完全无关的新记忆关于猫咪", tenYearsLater)).toBe(false);

    // Forget by keyword substring.
    expect(repo.forgetOwnerMemory("g1", "科技园", "wxid_owner_1", BASE_TS + 11)).toBe(true);
    expect(repo.listCoreMemories("g1")).toHaveLength(0);
    expect(repo.searchMemories("g1", "科技园")).toHaveLength(0);

    // Owner /记住 explicitly overrides permanent tombstone.
    repo.addOwnerMemory("g1", "wxid_owner_1", "群友member_a每周五晚上固定打羽毛球", BASE_TS + 20);
    expect(repo.isTombstoned("g1", "群友member_a每周五晚上固定打羽毛球", BASE_TS + 21)).toBe(false);

    // 14-day dream prune tombstone expires cleanly after 14 days.
    const prune = repo.addPruneTombstone(
      "g1",
      "临时话题大家讨论过新款键盘轴体",
      null,
      14,
      BASE_TS + 100,
      7
    );
    expect(prune.permanent).toBe(false);
    expect(prune.expiresAt).toBe(BASE_TS + 100 + 14 * DAY_SEC);
    expect(repo.isTombstoned("g1", "临时话题大家讨论过新款键盘轴体", BASE_TS + 100 + 13 * DAY_SEC)).toBe(true);
    expect(repo.isTombstoned("g1", "临时话题大家讨论过新款键盘轴体", BASE_TS + 100 + 14 * DAY_SEC)).toBe(false);
    expect(repo.isTombstoned("g1", "临时话题大家讨论过新款键盘轴体", BASE_TS + 100 + 15 * DAY_SEC)).toBe(false);
  });

  it("isolates tombstone overrides by entity_key when owner adds a similar memory for another member", () => {
    const lineA =
      "成员[member_a]：微信名：shared_alpha_beta_gamma，全名：Alpha Beta Gamma Test，外号：shared_nick_one";
    const lineB =
      "成员[member_b]：微信名：shared_alpha_beta_gamma，全名：Alpha Beta Gamma Test，外号：shared_nick_one";
    expect(jaccardSimilarity(lineA, lineB)).toBeGreaterThanOrEqual(0.75);

    repo.addOwnerMemory("g1", "wxid_owner_1", lineA, BASE_TS);
    expect(repo.forgetOwnerMemory("g1", "member_a", "wxid_owner_1", BASE_TS + 1)).toBe(true);
    expect(repo.isTombstoned("g1", lineA, BASE_TS + 2, "member_a")).toBe(true);

    // Adding a high-similarity memory for member_b must NOT remove member_a's permanent tombstone.
    repo.addOwnerMemory("g1", "wxid_owner_1", lineB, BASE_TS + 3);
    expect(repo.isTombstoned("g1", lineA, BASE_TS + 4, "member_a")).toBe(true);
    const memberATombs = db
      .prepare(
        "SELECT id, entity_key, permanent FROM memory_tombstones WHERE group_id = 'g1' AND entity_key = 'member_a'"
      )
      .all() as Array<{ id: number; entity_key: string; permanent: number }>;
    expect(memberATombs).toHaveLength(1);
    expect(memberATombs[0]?.permanent).toBe(1);

    // Re-adding member_a explicitly DOES override member_a's tombstone.
    repo.addOwnerMemory("g1", "wxid_owner_1", lineA, BASE_TS + 5);
    expect(repo.isTombstoned("g1", lineA, BASE_TS + 6, "member_a")).toBe(false);
  });

  it("re-attaches orphaned memory_aliases on member re-add and rename back to a previous WeChat name", () => {
    repo.addOwnerMemory("g1", "wxid_owner_1", "成员[member_c]：微信名：old_wx", BASE_TS);
    expect(repo.forgetOwnerMemory("g1", "member_c", "wxid_owner_1", BASE_TS + 1)).toBe(true);
    expect(repo.getRoster("g1").entries).toHaveLength(0);

    // Re-add member_c with a different WeChat name, then rename back to old_wx.
    const readded = repo.addOwnerMemory("g1", "wxid_owner_1", "成员[member_c]：微信名：mid_wx", BASE_TS + 2);
    expect(repo.syncMemberWechatName("g1", "mid_wx", "old_wx", BASE_TS + 3)).toBe(true);

    const oldAliasRow = db
      .prepare(
        "SELECT memory_item_id FROM memory_aliases WHERE group_id = 'g1' AND canonical = 'member_c' AND alias = 'old_wx' AND alias_kind = 'wechat_name'"
      )
      .get() as { memory_item_id: number | null };
    expect(oldAliasRow.memory_item_id).toBe(readded.id);

    const rosterAfterRename = repo.getRoster("g1");
    expect(rosterAfterRename.resolveDisplayName("mid_wx")).toBe("member_c");
    expect(rosterAfterRename.resolveDisplayName("old_wx")).toBe("member_c");

    // Forget again and re-add directly with old_wx -> re-attaches directly to the new active item ID.
    expect(repo.forgetOwnerMemory("g1", "member_c", "wxid_owner_1", BASE_TS + 4)).toBe(true);
    const readdedDirect = repo.addOwnerMemory(
      "g1",
      "wxid_owner_1",
      "成员[member_c]：微信名：old_wx",
      BASE_TS + 5
    );
    const directAliasRow = db
      .prepare(
        "SELECT memory_item_id FROM memory_aliases WHERE group_id = 'g1' AND canonical = 'member_c' AND alias = 'old_wx' AND alias_kind = 'wechat_name'"
      )
      .get() as { memory_item_id: number | null };
    expect(directAliasRow.memory_item_id).toBe(readdedDirect.id);
    expect(repo.getRoster("g1").resolveDisplayName("old_wx")).toBe("member_c");
  });

  it("syncs WeChat renames into memory_aliases without deleting old names and excludes forgotten members from roster", () => {
    repo.addOwnerMemory(
      "g1",
      "wxid_owner_1",
      "成员[member_a]：微信名：old_alpha，全名：Alpha Test，外号：ali_a",
      BASE_TS
    );
    db.prepare(
      `INSERT INTO context_epochs (group_id, epoch_key, status, created_at, updated_at)
       VALUES ('g1', 'ep-rename', 'active', ?, ?)`
    ).run(BASE_TS + 1, BASE_TS + 1);

    expect(repo.syncMemberWechatName("g1", "old_alpha", "new_alpha", BASE_TS + 10)).toBe(true);
    expect(
      (db.prepare("SELECT status FROM context_epochs WHERE epoch_key = 'ep-rename'").get() as { status: string }).status
    ).toBe("invalidated");

    const roster = repo.getRoster("g1");
    expect(roster.resolveDisplayName("old_alpha")).toBe("member_a");
    expect(roster.resolveDisplayName("new_alpha")).toBe("member_a");
    expect(roster.resolveEntry("member_a")?.wechatNames).toEqual(["old_alpha", "new_alpha"]);

    // New WeChat name is indexed in memory_items_fts.
    const hits = repo.searchMemories("g1", "new_alpha");
    expect(hits).toHaveLength(1);
    expect(hits[0]?.item.entityKey).toBe("member_a");

    // Duplicate rename is a no-op.
    expect(repo.syncMemberWechatName("g1", "old_alpha", "new_alpha", BASE_TS + 11)).toBe(false);

    // Journal recorded add + rename.
    const actions = (
      db.prepare("SELECT action FROM memory_journal WHERE group_id = 'g1' ORDER BY id ASC").all() as Array<{ action: string }>
    ).map((r) => r.action);
    expect(actions).toEqual(["owner_add", "rename_alias_append"]);

    // Forgetting the member removes them from getRoster() (no ghost from memory_aliases).
    expect(repo.forgetOwnerMemory("g1", "member_a", "wxid_owner_1", BASE_TS + 20)).toBe(true);
    expect(repo.getRoster("g1").resolveDisplayName("new_alpha")).toBe("new_alpha");
    expect(repo.getRoster("g1").entries).toHaveLength(0);

    repo.rebuildFts();
  });

  it("supports plugin_state CAS versioning and TTL expiry", () => {
    expect(repo.getPluginState("game", "g1", "round", BASE_TS)).toBeNull();

    // Insert with wrong expectedVersion fails.
    expect(
      repo.putPluginState("game", "g1", "round", { step: 1 }, BASE_TS, { expectedVersion: 2 })
    ).toEqual({ ok: false, version: 0 });

    // Insert with expectedVersion=0 succeeds at version 1.
    expect(
      repo.putPluginState("game", "g1", "round", { step: 1 }, BASE_TS, {
        expectedVersion: 0,
        expiresAt: BASE_TS + 60
      })
    ).toEqual({ ok: true, version: 1 });

    // Stale expectedVersion fails and returns current version.
    expect(
      repo.putPluginState("game", "g1", "round", { step: 99 }, BASE_TS + 10, { expectedVersion: 0 })
    ).toEqual({ ok: false, version: 1 });

    // Matching expectedVersion succeeds and increments to version 2.
    expect(
      repo.putPluginState("game", "g1", "round", { step: 2 }, BASE_TS + 10, {
        expectedVersion: 1,
        expiresAt: BASE_TS + 60
      })
    ).toEqual({ ok: true, version: 2 });

    expect(repo.getPluginState<{ step: number }>("game", "g1", "round", BASE_TS + 59)).toEqual({
      state: { step: 2 },
      version: 2,
      updatedAt: BASE_TS + 10,
      expiresAt: BASE_TS + 60
    });

    // At expiry, get returns null and expectedVersion=2 fails while expectedVersion=0 resets to v1.
    expect(repo.getPluginState("game", "g1", "round", BASE_TS + 60)).toBeNull();
    expect(
      repo.putPluginState("game", "g1", "round", { step: 3 }, BASE_TS + 60, { expectedVersion: 2 })
    ).toEqual({ ok: false, version: 0 });
    expect(
      repo.putPluginState("game", "g1", "round", { step: 1 }, BASE_TS + 60, { expectedVersion: 0 })
    ).toEqual({ ok: true, version: 1 });
  });
});

describe("MemberRoster 5-tier matching", () => {
  it("parses lines and matches all 5 tiers accurately without ambiguous false positives", () => {
    expect(stripZeroWidth("\u200b hello \ufeff")).toBe("hello");
    expect(
      parseMemberMemoryLine("成员[member_a]：微信名：alpha（曾用符号）、alpha2，全名：Alpha Name，外号：小阿")
    ).toEqual({
      canonical: "member_a",
      wechatNames: ["alpha", "alpha2"],
      realName: "Alpha Name",
      aliases: ["小阿"],
      hasSymbolHint: true
    });

    const roster = MemberRoster.fromMemories([
      { id: 1, content: "成员[member_dot]：微信名：." },
      { id: 2, content: "成员[member_sym]：微信名：星辰大海（带符号），全名：陈星" },
      { id: 3, content: "成员[member_plain]：微信名：blue_sky，外号：老蓝" },
      { id: 4, content: "成员[member_dup1]：微信名：ab_cd" },
      { id: 5, content: "成员[member_dup2]：微信名：ab-cd" }
    ]);

    // Tier 1: exact case-insensitive across wechatNames/canonical/aliases/realName.
    expect(roster.resolveEntry("BLUE_SKY")?.canonical).toBe("member_plain");
    expect(roster.resolveEntry("老蓝")?.canonical).toBe("member_plain");
    expect(roster.resolveEntry("陈星")?.canonical).toBe("member_sym");
    expect(roster.resolveEntry("member_plain")?.canonical).toBe("member_plain");

    // Tier 2: single-char dot-equivalent.
    expect(roster.resolveEntry("。")?.canonical).toBe("member_dot");
    expect(roster.resolveEntry("·")?.canonical).toBe("member_dot");
    expect(roster.resolveEntry("・")?.canonical).toBe("member_dot");
    expect(roster.resolveEntry("•")?.canonical).toBe("member_dot");
    expect(roster.resolveEntry("．")?.canonical).toBe("member_dot");

    // Tier 3: symbol-stripped exact (unique hit only; ambiguous returns null).
    expect(roster.resolveEntry("blue-sky!!")?.canonical).toBe("member_plain");
    expect(roster.resolveEntry("ab!cd")).toBeNull();

    // Tier 4: hasSymbolHint substring match (unique hit only).
    expect(roster.resolveEntry("✨星辰大海✨vip")?.canonical).toBe("member_sym");

    // Tier 5: 「牢X」 2-char unique prefix rule.
    expect(roster.resolveEntry("牢蓝")?.canonical).toBe("member_plain");
    expect(roster.resolveEntry("牢陈")?.canonical).toBe("member_sym");

    // Placeholders, matchesWechatName, expandSenderNames, preferredWechatName.
    expect(MemberRoster.isPlaceholderSender("", "g1")).toBe(true);
    expect(MemberRoster.isPlaceholderSender("未知", "g1")).toBe(true);
    expect(MemberRoster.isPlaceholderSender("g1", "g1")).toBe(true);
    expect(roster.resolveDisplayName("未知", "g1")).toBeNull();
    expect(roster.resolveDisplayName("new_person", "g1")).toBe("new_person");
    expect(roster.matchesWechatName(roster.resolveEntry("member_dot")!, "。")).toBe(true);
    expect(roster.matchesWechatName(roster.resolveEntry("member_sym")!, "★星辰大海★")).toBe(true);
    expect(roster.expandSenderNames("老蓝")).toEqual(["老蓝", "blue_sky", "member_plain"]);
    expect(roster.preferredWechatName("member_plain", ["blue_sky"])).toBe("blue_sky");
    expect(roster.preferredWechatName("member_plain")).toBe("blue_sky");

    // Ambiguous dot-equivalent returns null.
    const dupDotRoster = MemberRoster.fromMemories([
      { id: 1, content: "成员[d1]：微信名：." },
      { id: 2, content: "成员[d2]：微信名：。" }
    ]);
    expect(dupDotRoster.resolveEntry("·")).toBeNull();

    // fromStructured keeps old WeChat names alongside appended renames.
    const structured = MemberRoster.fromStructured(
      [{ id: 10, kind: "member", entityKey: "member_x", content: "成员[member_x]：微信名：old_x" }],
      [
        { memoryItemId: 10, canonical: "member_x", alias: "old_x", aliasKind: "wechat_name" },
        { memoryItemId: 10, canonical: "member_x", alias: "new_x", aliasKind: "wechat_name" }
      ]
    );
    expect(structured.resolveDisplayName("old_x")).toBe("member_x");
    expect(structured.resolveDisplayName("new_x")).toBe("member_x");
  });
});
