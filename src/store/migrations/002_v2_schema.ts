import type { Database as SqliteDatabase } from "better-sqlite3";
import { parseMemberMemoryLine } from "../roster.js";
import { hashMemoryText, tokenizeText } from "../tokenizer.js";

export interface MigrationDefinition {
  readonly version: number;
  readonly name: string;
  readonly sql?: string | undefined;
  readonly up?: ((db: SqliteDatabase) => void) | undefined;
}

const V2_TABLES_SQL = `
-- === Legacy Python v1 tables (exact column parity for direct bot.db upgrade) ===
CREATE TABLE IF NOT EXISTS messages (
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
  gap_detected INTEGER NOT NULL DEFAULT 0,
  media_path TEXT,
  is_self INTEGER NOT NULL DEFAULT 0,
  quote_sender TEXT,
  quote_content TEXT,
  sender_tokens TEXT NOT NULL DEFAULT '',
  quote_tokens TEXT NOT NULL DEFAULT '',
  UNIQUE(group_id, dedup_key)
);
CREATE INDEX IF NOT EXISTS idx_msg_group_ts ON messages(group_id, ts);

CREATE TABLE IF NOT EXISTS user_aliases (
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

CREATE TABLE IF NOT EXISTS group_memories (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  owner_user_id TEXT NOT NULL,
  kind TEXT NOT NULL,
  content TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_mem_group_owner ON group_memories(group_id, owner_user_id);

CREATE TABLE IF NOT EXISTS fork_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  from_user_id TEXT NOT NULL,
  from_name TEXT NOT NULL,
  to_user_id TEXT NOT NULL,
  to_name TEXT NOT NULL,
  reason TEXT NOT NULL DEFAULT '',
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_fork_group_to ON fork_events(group_id, to_user_id);
CREATE INDEX IF NOT EXISTS idx_fork_group_from_ts ON fork_events(group_id, from_user_id, ts);

CREATE TABLE IF NOT EXISTS rate_limits (
  key TEXT PRIMARY KEY,
  window_start INTEGER NOT NULL,
  count INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS card_cache (
  hash TEXT PRIMARY KEY,
  path TEXT NOT NULL,
  template TEXT NOT NULL DEFAULT '',
  group_id TEXT NOT NULL DEFAULT '',
  user_key TEXT NOT NULL DEFAULT '',
  created_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS bot_actions (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT,
  action TEXT NOT NULL,
  status TEXT NOT NULL,
  error TEXT,
  idempotency_key TEXT,
  shadow INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_bot_actions_group_ts ON bot_actions(group_id, ts);

CREATE TABLE IF NOT EXISTS avatar_nicknames (
  group_id TEXT NOT NULL,
  avatar_sig TEXT NOT NULL,
  display_name TEXT NOT NULL,
  source TEXT NOT NULL DEFAULT 'preview',
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (group_id, avatar_sig)
);

CREATE TABLE IF NOT EXISTS scheduled_runs (
  job_name TEXT NOT NULL,
  group_id TEXT NOT NULL,
  run_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'sent',
  ran_at INTEGER NOT NULL,
  PRIMARY KEY (job_name, group_id, run_date)
);

-- === M1 tables (created idempotently when upgrading legacy Python user_version=1 DB) ===
CREATE TABLE IF NOT EXISTS driver_cursor (
  id INTEGER PRIMARY KEY CHECK (id = 1),
  epoch TEXT NOT NULL,
  seq INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS inbound_events (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch TEXT NOT NULL,
  seq INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  sender_name TEXT NOT NULL,
  sender_key TEXT NOT NULL,
  sender_wxid TEXT,
  avatar_sig TEXT,
  kind TEXT NOT NULL DEFAULT 'text',
  content TEXT NOT NULL DEFAULT '',
  quote_sender TEXT,
  quote_content TEXT,
  media_path TEXT,
  mentions_json TEXT NOT NULL DEFAULT '[]',
  is_self INTEGER NOT NULL DEFAULT 0,
  ts INTEGER NOT NULL,
  dedup_key TEXT NOT NULL,
  gap_detected INTEGER NOT NULL DEFAULT 0,
  raw_json TEXT,
  status TEXT NOT NULL DEFAULT 'pending' CHECK (status IN ('pending', 'running', 'done', 'failed')),
  attempts INTEGER NOT NULL DEFAULT 0,
  last_error TEXT,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  UNIQUE(epoch, seq)
);
CREATE INDEX IF NOT EXISTS idx_inbound_status_id ON inbound_events(status, id);
CREATE INDEX IF NOT EXISTS idx_inbound_group_status_id ON inbound_events(group_id, status, id);
CREATE INDEX IF NOT EXISTS idx_inbound_group_dedup ON inbound_events(group_id, dedup_key);

CREATE TABLE IF NOT EXISTS llm_usage (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  ts INTEGER NOT NULL,
  tier TEXT NOT NULL,
  model TEXT NOT NULL DEFAULT '',
  group_id TEXT,
  prompt_tokens INTEGER NOT NULL DEFAULT 0,
  cache_read_tokens INTEGER NOT NULL DEFAULT 0,
  uncached_input_tokens INTEGER NOT NULL DEFAULT 0,
  output_tokens INTEGER NOT NULL DEFAULT 0,
  reasoning_tokens INTEGER NOT NULL DEFAULT 0,
  cost_usd REAL NOT NULL DEFAULT 0,
  is_peak INTEGER NOT NULL DEFAULT 0,
  latency_ms INTEGER NOT NULL DEFAULT 0,
  ok INTEGER NOT NULL DEFAULT 1,
  error TEXT,
  shadow INTEGER NOT NULL DEFAULT 0,
  user_agent TEXT NOT NULL DEFAULT ''
);
CREATE INDEX IF NOT EXISTS idx_llm_usage_ts ON llm_usage(ts);
CREATE INDEX IF NOT EXISTS idx_llm_usage_shadow_ts ON llm_usage(shadow, ts);
CREATE INDEX IF NOT EXISTS idx_llm_usage_tier_ts ON llm_usage(tier, ts);

-- === New v2 tables ===
CREATE TABLE IF NOT EXISTS memory_items (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  trust_tier TEXT NOT NULL DEFAULT 'owner_explicit',
  scope TEXT NOT NULL DEFAULT 'core',
  status TEXT NOT NULL DEFAULT 'active',
  kind TEXT NOT NULL DEFAULT 'fact',
  entity_key TEXT,
  content TEXT NOT NULL,
  normalized_hash TEXT NOT NULL,
  tokens TEXT NOT NULL DEFAULT '',
  entity_tokens TEXT NOT NULL DEFAULT '',
  confidence REAL NOT NULL DEFAULT 1.0,
  owner_user_id TEXT,
  source_legacy_id INTEGER,
  evidence_msg_ids_json TEXT NOT NULL DEFAULT '[]',
  dream_run_id INTEGER,
  superseded_by INTEGER,
  hit_count INTEGER NOT NULL DEFAULT 0,
  last_used_at INTEGER,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_memory_items_group_scope_status
  ON memory_items(group_id, scope, status, id);
CREATE INDEX IF NOT EXISTS idx_memory_items_group_hash
  ON memory_items(group_id, normalized_hash);
CREATE INDEX IF NOT EXISTS idx_memory_items_group_entity
  ON memory_items(group_id, entity_key);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_items_legacy_id
  ON memory_items(source_legacy_id) WHERE source_legacy_id IS NOT NULL;

CREATE TABLE IF NOT EXISTS memory_aliases (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  memory_item_id INTEGER,
  group_id TEXT NOT NULL,
  canonical TEXT NOT NULL,
  alias TEXT NOT NULL,
  alias_kind TEXT NOT NULL DEFAULT 'wechat_name',
  source TEXT NOT NULL DEFAULT 'manual',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_aliases_group_canonical
  ON memory_aliases(group_id, canonical);
CREATE INDEX IF NOT EXISTS idx_memory_aliases_item
  ON memory_aliases(memory_item_id);
CREATE UNIQUE INDEX IF NOT EXISTS idx_memory_aliases_unique
  ON memory_aliases(group_id, canonical, alias, alias_kind);

CREATE TABLE IF NOT EXISTS memory_tombstones (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  entity_key TEXT,
  normalized_text TEXT NOT NULL,
  normalized_hash TEXT NOT NULL,
  permanent INTEGER NOT NULL DEFAULT 0,
  expires_at INTEGER,
  reason TEXT NOT NULL,
  dream_run_id INTEGER,
  actor TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_tombstones_group_hash
  ON memory_tombstones(group_id, normalized_hash);
CREATE INDEX IF NOT EXISTS idx_memory_tombstones_group_expires
  ON memory_tombstones(group_id, expires_at);

CREATE TABLE IF NOT EXISTS memory_journal (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  dream_run_id INTEGER,
  memory_item_id INTEGER,
  action TEXT NOT NULL,
  before_json TEXT,
  after_json TEXT,
  actor TEXT,
  reason TEXT,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_memory_journal_group_ts
  ON memory_journal(group_id, created_at);
CREATE INDEX IF NOT EXISTS idx_memory_journal_item
  ON memory_journal(memory_item_id);

CREATE TABLE IF NOT EXISTS dream_runs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  run_date TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'running',
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  stats_json TEXT NOT NULL DEFAULT '{}',
  error TEXT,
  started_at INTEGER NOT NULL,
  finished_at INTEGER,
  UNIQUE(group_id, run_date)
);

CREATE TABLE IF NOT EXISTS episodic_summaries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  epoch_id INTEGER,
  window_start INTEGER NOT NULL,
  window_end INTEGER NOT NULL,
  msg_count INTEGER NOT NULL DEFAULT 0,
  summary_text TEXT NOT NULL,
  topics_json TEXT NOT NULL DEFAULT '[]',
  participants_json TEXT NOT NULL DEFAULT '[]',
  source_msg_ids_json TEXT NOT NULL DEFAULT '[]',
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_episodic_summaries_group_window
  ON episodic_summaries(group_id, window_start, window_end);

CREATE TABLE IF NOT EXISTS context_epochs (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  epoch_key TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'active',
  zone0_hash TEXT NOT NULL DEFAULT '',
  zone1_hash TEXT NOT NULL DEFAULT '',
  prefix_hash TEXT NOT NULL DEFAULT '',
  prefix_tokens_est INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  invalidated_at INTEGER,
  UNIQUE(group_id, epoch_key)
);
CREATE INDEX IF NOT EXISTS idx_context_epochs_group_status
  ON context_epochs(group_id, status, id);

CREATE TABLE IF NOT EXISTS context_entries (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  epoch_id INTEGER NOT NULL,
  group_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  role TEXT NOT NULL,
  content TEXT NOT NULL,
  source_msg_id INTEGER,
  tokens_est INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  UNIQUE(epoch_id, seq)
);
CREATE INDEX IF NOT EXISTS idx_context_entries_epoch_seq
  ON context_entries(epoch_id, seq);

CREATE TABLE IF NOT EXISTS media_assets (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  group_id TEXT NOT NULL,
  sha256 TEXT NOT NULL,
  mime TEXT NOT NULL,
  path TEXT NOT NULL,
  byte_size INTEGER NOT NULL DEFAULT 0,
  width INTEGER,
  height INTEGER,
  summary TEXT,
  created_at INTEGER NOT NULL,
  UNIQUE(group_id, sha256)
);

CREATE TABLE IF NOT EXISTS swarm_jobs (
  id TEXT PRIMARY KEY,
  group_id TEXT NOT NULL,
  requester_key TEXT NOT NULL,
  requester_name TEXT NOT NULL,
  lane TEXT NOT NULL DEFAULT 'T3',
  prompt TEXT NOT NULL,
  status TEXT NOT NULL DEFAULT 'queued',
  result_text TEXT,
  artifacts_json TEXT NOT NULL DEFAULT '[]',
  error TEXT,
  pid INTEGER,
  attempts INTEGER NOT NULL DEFAULT 0,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  updated_at INTEGER NOT NULL,
  finished_at INTEGER
);
CREATE INDEX IF NOT EXISTS idx_swarm_jobs_status_created
  ON swarm_jobs(status, created_at);
CREATE INDEX IF NOT EXISTS idx_swarm_jobs_group_created
  ON swarm_jobs(group_id, created_at);

CREATE TABLE IF NOT EXISTS plugin_state (
  namespace TEXT NOT NULL,
  group_id TEXT NOT NULL,
  scope_key TEXT NOT NULL,
  state_json TEXT NOT NULL,
  version INTEGER NOT NULL DEFAULT 1,
  updated_at INTEGER NOT NULL,
  expires_at INTEGER,
  PRIMARY KEY(namespace, group_id, scope_key)
);
CREATE INDEX IF NOT EXISTS idx_plugin_state_expires
  ON plugin_state(expires_at) WHERE expires_at IS NOT NULL;
`;

function getTableColumns(db: SqliteDatabase, table: string): Set<string> {
  const rows = db.pragma(`table_info(${table})`) as Array<{ name: string }>;
  return new Set(rows.map((row) => row.name));
}

function ensureColumn(
  db: SqliteDatabase,
  table: string,
  cols: Set<string>,
  column: string,
  definitionSql: string
): void {
  if (!cols.has(column)) {
    db.exec(`ALTER TABLE ${table} ADD COLUMN ${column} ${definitionSql}`);
    cols.add(column);
  }
}

interface LegacyMessageRow {
  id: number;
  content: string;
  tokens: string;
  sender_name: string;
  sender_tokens: string;
  quote_sender: string | null;
  quote_content: string | null;
  quote_tokens: string;
}

interface LegacyMemoryRow {
  id: number;
  group_id: string;
  owner_user_id: string;
  kind: string;
  content: string;
  created_at: number;
  expires_at: number | null;
}

function upgradeV2(db: SqliteDatabase): void {
  // Idempotent column upgrades for legacy 6-col bot_actions and older messages tables.
  const botActionCols = getTableColumns(db, "bot_actions");
  ensureColumn(db, "bot_actions", botActionCols, "idempotency_key", "TEXT");
  ensureColumn(db, "bot_actions", botActionCols, "shadow", "INTEGER NOT NULL DEFAULT 0");

  const msgCols = getTableColumns(db, "messages");
  ensureColumn(db, "messages", msgCols, "gap_detected", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "messages", msgCols, "media_path", "TEXT");
  ensureColumn(db, "messages", msgCols, "is_self", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "messages", msgCols, "quote_sender", "TEXT");
  ensureColumn(db, "messages", msgCols, "quote_content", "TEXT");
  ensureColumn(db, "messages", msgCols, "sender_tokens", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "messages", msgCols, "quote_tokens", "TEXT NOT NULL DEFAULT ''");

  // Backfill empty search token columns on existing messages before rebuilding FTS5.
  const rowsToBackfill = db
    .prepare<[], LegacyMessageRow>(
      `SELECT id, content, tokens, sender_name, sender_tokens, quote_sender, quote_content, quote_tokens
       FROM messages
       WHERE (tokens = '' AND content != '')
          OR (sender_tokens = '' AND sender_name != '')
          OR (quote_tokens = '' AND (COALESCE(quote_sender, '') != '' OR COALESCE(quote_content, '') != ''))`
    )
    .all();

  if (rowsToBackfill.length > 0) {
    const updateTokens = db.prepare<[string, string, string, number]>(
      "UPDATE messages SET tokens = ?, sender_tokens = ?, quote_tokens = ? WHERE id = ?"
    );
    for (const row of rowsToBackfill) {
      const tokens = row.tokens || (row.content ? tokenizeText(row.content) : "");
      const senderTokens =
        row.sender_tokens || (row.sender_name ? tokenizeText(row.sender_name) : "");
      const quoteCombined = [row.quote_sender ?? "", row.quote_content ?? ""]
        .filter((part) => part.length > 0)
        .join(" ");
      const quoteTokens = row.quote_tokens || (quoteCombined ? tokenizeText(quoteCombined) : "");
      updateTokens.run(tokens, senderTokens, quoteTokens, row.id);
    }
  }

  // Recreate external-content FTS5 table for messages (eliminating legacy orphan rows).
  db.exec(`
DROP TRIGGER IF EXISTS trg_messages_ai;
DROP TRIGGER IF EXISTS trg_messages_ad;
DROP TRIGGER IF EXISTS trg_messages_au;
DROP TABLE IF EXISTS messages_fts;

CREATE VIRTUAL TABLE messages_fts USING fts5(
  tokens,
  sender_tokens,
  quote_tokens,
  group_id UNINDEXED,
  content='messages',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER trg_messages_ai AFTER INSERT ON messages BEGIN
  INSERT INTO messages_fts(rowid, tokens, sender_tokens, quote_tokens, group_id)
  VALUES (new.id, new.tokens, new.sender_tokens, new.quote_tokens, new.group_id);
END;

CREATE TRIGGER trg_messages_ad AFTER DELETE ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, tokens, sender_tokens, quote_tokens, group_id)
  VALUES ('delete', old.id, old.tokens, old.sender_tokens, old.quote_tokens, old.group_id);
END;

CREATE TRIGGER trg_messages_au AFTER UPDATE OF tokens, sender_tokens, quote_tokens, group_id ON messages BEGIN
  INSERT INTO messages_fts(messages_fts, rowid, tokens, sender_tokens, quote_tokens, group_id)
  VALUES ('delete', old.id, old.tokens, old.sender_tokens, old.quote_tokens, old.group_id);
  INSERT INTO messages_fts(rowid, tokens, sender_tokens, quote_tokens, group_id)
  VALUES (new.id, new.tokens, new.sender_tokens, new.quote_tokens, new.group_id);
END;

INSERT INTO messages_fts(messages_fts) VALUES('rebuild');

DROP TRIGGER IF EXISTS trg_memory_items_ai;
DROP TRIGGER IF EXISTS trg_memory_items_ad;
DROP TRIGGER IF EXISTS trg_memory_items_au;
DROP TABLE IF EXISTS memory_items_fts;

CREATE VIRTUAL TABLE memory_items_fts USING fts5(
  tokens,
  entity_tokens,
  group_id UNINDEXED,
  content='memory_items',
  content_rowid='id',
  tokenize='unicode61'
);

CREATE TRIGGER trg_memory_items_ai AFTER INSERT ON memory_items BEGIN
  INSERT INTO memory_items_fts(rowid, tokens, entity_tokens, group_id)
  VALUES (new.id, new.tokens, new.entity_tokens, new.group_id);
END;

CREATE TRIGGER trg_memory_items_ad AFTER DELETE ON memory_items BEGIN
  INSERT INTO memory_items_fts(memory_items_fts, rowid, tokens, entity_tokens, group_id)
  VALUES ('delete', old.id, old.tokens, old.entity_tokens, old.group_id);
END;

CREATE TRIGGER trg_memory_items_au AFTER UPDATE OF tokens, entity_tokens, group_id ON memory_items BEGIN
  INSERT INTO memory_items_fts(memory_items_fts, rowid, tokens, entity_tokens, group_id)
  VALUES ('delete', old.id, old.tokens, old.entity_tokens, old.group_id);
  INSERT INTO memory_items_fts(rowid, tokens, entity_tokens, group_id)
  VALUES (new.id, new.tokens, new.entity_tokens, new.group_id);
END;
`);

  // Migrate legacy group_memories rows into memory_items + memory_aliases without altering group_memories.
  const legacyMemories = db
    .prepare<[], LegacyMemoryRow>(
      "SELECT id, group_id, owner_user_id, kind, content, created_at, expires_at FROM group_memories ORDER BY id ASC"
    )
    .all();

  if (legacyMemories.length > 0) {
    const stmtHasLegacy = db.prepare<[number], { present: number }>(
      "SELECT 1 AS present FROM memory_items WHERE source_legacy_id = ? LIMIT 1"
    );
    const stmtInsertItem = db.prepare(
      `INSERT INTO memory_items (
         group_id, trust_tier, scope, status, kind, entity_key, content,
         normalized_hash, tokens, entity_tokens, confidence, owner_user_id,
         source_legacy_id, evidence_msg_ids_json, created_at, updated_at, expires_at
       ) VALUES (
         ?, 'owner_explicit', 'core', 'active', ?, ?, ?,
         ?, ?, ?, 1.0, ?,
         ?, '[]', ?, ?, ?
       )`
    );
    const stmtInsertAlias = db.prepare(
      `INSERT OR IGNORE INTO memory_aliases (
         memory_item_id, group_id, canonical, alias, alias_kind, source, created_at
       ) VALUES (?, ?, ?, ?, ?, 'legacy_migration', ?)`
    );

    for (const mem of legacyMemories) {
      if (stmtHasLegacy.get(mem.id) !== undefined) {
        continue;
      }
      const parsed = parseMemberMemoryLine(mem.content);
      const kind = parsed !== null ? "member" : mem.kind;
      const entityKey = parsed !== null ? parsed.canonical : null;
      const normalizedHash = hashMemoryText(mem.content);
      const tokens = tokenizeText(mem.content);
      const entityText =
        parsed !== null
          ? [parsed.canonical, ...parsed.wechatNames, parsed.realName, ...parsed.aliases]
              .filter((part) => part.length > 0)
              .join(" ")
          : "";
      const entityTokens = entityText ? tokenizeText(entityText) : "";

      const info = stmtInsertItem.run(
        mem.group_id,
        kind,
        entityKey,
        mem.content,
        normalizedHash,
        tokens,
        entityTokens,
        mem.owner_user_id,
        mem.id,
        mem.created_at,
        mem.created_at,
        mem.expires_at
      );
      const itemId = Number(info.lastInsertRowid);

      if (parsed !== null) {
        for (const wn of parsed.wechatNames) {
          stmtInsertAlias.run(itemId, mem.group_id, parsed.canonical, wn, "wechat_name", mem.created_at);
        }
        if (parsed.realName) {
          stmtInsertAlias.run(
            itemId,
            mem.group_id,
            parsed.canonical,
            parsed.realName,
            "real_name",
            mem.created_at
          );
        }
        for (const alias of parsed.aliases) {
          stmtInsertAlias.run(itemId, mem.group_id, parsed.canonical, alias, "nickname", mem.created_at);
        }
      }
    }
  }

  db.exec("INSERT INTO memory_items_fts(memory_items_fts) VALUES('rebuild');");
}

export const MIGRATION_002_V2_SCHEMA: MigrationDefinition = {
  version: 2,
  name: "002_v2_schema",
  sql: V2_TABLES_SQL,
  up: upgradeV2
};
