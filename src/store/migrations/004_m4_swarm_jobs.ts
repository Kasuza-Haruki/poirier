import type { Database as SqliteDatabase } from "better-sqlite3";
import type { MigrationDefinition } from "./002_v2_schema.js";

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

function upgradeV4(db: SqliteDatabase): void {
  const cols = getTableColumns(db, "swarm_jobs");
  ensureColumn(db, "swarm_jobs", cols, "short_id", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "swarm_jobs", cols, "requester_is_owner", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "swarm_jobs", cols, "topic", "TEXT NOT NULL DEFAULT ''");
  ensureColumn(db, "swarm_jobs", cols, "lease_until", "INTEGER");
  ensureColumn(db, "swarm_jobs", cols, "ttl_expires_at", "INTEGER");
  ensureColumn(db, "swarm_jobs", cols, "llm_calls", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "swarm_jobs", cols, "input_tokens", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "swarm_jobs", cols, "output_tokens", "INTEGER NOT NULL DEFAULT 0");
  ensureColumn(db, "swarm_jobs", cols, "cost_usd", "REAL NOT NULL DEFAULT 0");
  ensureColumn(db, "swarm_jobs", cols, "resolved_by", "TEXT");
  ensureColumn(db, "swarm_jobs", cols, "resolved_action", "TEXT");

  // Backfill short_id deterministically for any pre-existing v2/v3 rows without one.
  const emptyShortRows = db
    .prepare<[], { id: string }>("SELECT id FROM swarm_jobs WHERE short_id = '' ORDER BY created_at ASC")
    .all();
  if (emptyShortRows.length > 0) {
    const existingRows = db
      .prepare<[], { short_id: string }>("SELECT short_id FROM swarm_jobs WHERE short_id != ''")
      .all();
    const used = new Set(existingRows.map((row) => row.short_id.toLowerCase()));
    const updateShort = db.prepare<[string, string]>(
      "UPDATE swarm_jobs SET short_id = ? WHERE id = ?"
    );
    for (const row of emptyShortRows) {
      const hex = row.id.replace(/[^a-fA-F0-9]/g, "").toLowerCase();
      let candidate = hex.slice(0, 6).padEnd(6, "0");
      let nonce = 0;
      while (used.has(candidate)) {
        nonce += 1;
        candidate = nonce.toString(16).padStart(6, "0").slice(-6);
      }
      used.add(candidate);
      updateShort.run(candidate, row.id);
    }
  }

  db.exec(`
CREATE INDEX IF NOT EXISTS idx_swarm_jobs_short_id
  ON swarm_jobs(short_id);
CREATE INDEX IF NOT EXISTS idx_swarm_jobs_group_member_ts
  ON swarm_jobs(group_id, lane, requester_is_owner, created_at);
CREATE INDEX IF NOT EXISTS idx_swarm_jobs_group_req_ts
  ON swarm_jobs(group_id, lane, requester_key, requester_is_owner, created_at);
`);
}

export const MIGRATION_004_M4_SWARM_JOBS: MigrationDefinition = {
  version: 4,
  name: "004_m4_swarm_jobs",
  up: upgradeV4
};
