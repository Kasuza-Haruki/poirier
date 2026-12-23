import type { Database as SqliteDatabase } from "better-sqlite3";
import type { MigrationDefinition } from "./002_v2_schema.js";

const M3_VISION_EPOCHS_SQL = `
CREATE TABLE IF NOT EXISTS message_media (
  msg_id INTEGER PRIMARY KEY,
  group_id TEXT NOT NULL,
  media_id INTEGER NOT NULL,
  quote_msg_id INTEGER,
  created_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_message_media_group_created
  ON message_media(group_id, created_at);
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

function upgradeV3(db: SqliteDatabase): void {
  const epochCols = getTableColumns(db, "context_epochs");
  ensureColumn(db, "context_epochs", epochCols, "zone1_text", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "context_epochs", epochCols, "last_msg_id", "INTEGER NOT NULL DEFAULT 0");

  const mediaCols = getTableColumns(db, "media_assets");
  ensureColumn(db, "media_assets", mediaCols, "msg_id", "INTEGER");
  ensureColumn(db, "media_assets", mediaCols, "quote_msg_id", "INTEGER");
  ensureColumn(db, "media_assets", mediaCols, "is_placeholder", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "media_assets", mediaCols, "fetch_status", "TEXT NOT NULL DEFAULT 'passive'");
  ensureColumn(db, "media_assets", mediaCols, "orig_path", "TEXT");
}

export const MIGRATION_003_M3_VISION_EPOCHS: MigrationDefinition = {
  version: 3,
  name: "003_m3_vision_epochs",
  sql: M3_VISION_EPOCHS_SQL,
  up: upgradeV3
};
