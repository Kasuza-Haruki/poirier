import { mkdirSync } from "node:fs";
import { dirname, resolve } from "node:path";
import Database, { type BackupMetadata, type Database as SqliteDatabase } from "better-sqlite3";
import { MIGRATION_001_M1_CORE } from "./migrations/001_m1_core.js";
import { MIGRATION_002_V2_SCHEMA } from "./migrations/002_v2_schema.js";
import { MIGRATION_003_M3_VISION_EPOCHS } from "./migrations/003_m3_vision_epochs.js";
import { MIGRATION_004_M4_SWARM_JOBS } from "./migrations/004_m4_swarm_jobs.js";

export interface Migration {
  readonly version: number;
  readonly name: string;
  readonly sql?: string | undefined;
  readonly up?: ((db: SqliteDatabase) => void) | undefined;
}

export type { SqliteDatabase, BackupMetadata };

export const DEFAULT_MIGRATIONS: readonly Migration[] = [
  MIGRATION_001_M1_CORE,
  MIGRATION_002_V2_SCHEMA,
  MIGRATION_003_M3_VISION_EPOCHS,
  MIGRATION_004_M4_SWARM_JOBS
];

export interface OpenDatabaseOptions {
  busyTimeoutMs?: number | undefined;
  readonly?: boolean | undefined;
  migrations?: readonly Migration[] | undefined;
  runMigrations?: boolean | undefined;
}

export function getSchemaVersion(db: SqliteDatabase): number {
  const value = db.pragma("user_version", { simple: true });
  return typeof value === "number" && Number.isFinite(value) ? Math.trunc(value) : 0;
}

export function runMigrations(
  db: SqliteDatabase,
  migrations: readonly Migration[] = DEFAULT_MIGRATIONS
): number {
  const sorted = [...migrations].sort((a, b) => a.version - b.version);
  let current = getSchemaVersion(db);

  for (const migration of sorted) {
    if (!Number.isInteger(migration.version) || migration.version <= 0) {
      throw new Error(`Invalid migration version: ${migration.version} (${migration.name})`);
    }
    if (migration.version <= current) {
      continue;
    }
    const apply = db.transaction(() => {
      if (migration.sql !== undefined && migration.sql.trim().length > 0) {
        db.exec(migration.sql);
      }
      if (migration.up !== undefined) {
        migration.up(db);
      }
      db.pragma(`user_version = ${migration.version}`);
    });
    apply();
    current = migration.version;
  }

  return current;
}

export function openDatabase(dbPath: string, options: OpenDatabaseOptions = {}): SqliteDatabase {
  const isMemory = dbPath === ":memory:";
  const resolvedPath = isMemory ? dbPath : resolve(dbPath);
  if (!isMemory && options.readonly !== true) {
    mkdirSync(dirname(resolvedPath), { recursive: true });
  }

  const db = new Database(resolvedPath, {
    readonly: options.readonly ?? false
  });

  const busyTimeoutMs = options.busyTimeoutMs ?? 5000;
  db.pragma(`busy_timeout = ${Math.max(0, Math.trunc(busyTimeoutMs))}`);
  db.pragma("foreign_keys = ON");
  if (options.readonly !== true) {
    db.pragma("journal_mode = WAL");
    db.pragma("synchronous = NORMAL");
    if (options.runMigrations !== false) {
      runMigrations(db, options.migrations ?? DEFAULT_MIGRATIONS);
    }
  }

  return db;
}

export async function backupDatabase(
  db: SqliteDatabase,
  destPath: string
): Promise<BackupMetadata> {
  const resolvedDest = resolve(destPath);
  mkdirSync(dirname(resolvedDest), { recursive: true });
  return db.backup(resolvedDest);
}
