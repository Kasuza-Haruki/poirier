/**
 * Read-only MEMORY.md mirror generator and atomic dream-run undo replay.
 */

import { randomBytes } from "node:crypto";
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { SqliteDatabase } from "../store/db.js";
import type { MemoryRepo } from "../store/memory-repo.js";

export const MEMORY_MIRROR_HEADER = "<!-- AUTO-GENERATED READ-ONLY MIRROR; DO NOT EDIT MANUALLY -->";

export interface RawMemoryItemRow {
  id: number;
  group_id: string;
  trust_tier: string;
  scope: string;
  status: string;
  kind: string;
  entity_key: string | null;
  content: string;
  normalized_hash: string;
  tokens: string;
  entity_tokens: string;
  confidence: number;
  owner_user_id: string | null;
  source_legacy_id: number | null;
  evidence_msg_ids_json: string;
  dream_run_id: number | null;
  superseded_by: number | null;
  hit_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

export interface RawMemoryAliasRow {
  id: number;
  memory_item_id: number | null;
  group_id: string;
  canonical: string;
  alias: string;
  alias_kind: string;
  source: string;
  created_at: number;
}

export interface RawMemoryTombstoneRow {
  id: number;
  group_id: string;
  entity_key: string | null;
  normalized_text: string;
  normalized_hash: string;
  permanent: number;
  expires_at: number | null;
  reason: string;
  dream_run_id: number | null;
  actor: string | null;
  created_at: number;
}

export interface RawDreamRunRow {
  id: number;
  group_id: string;
  run_date: string;
  status: string;
  window_start: number;
  window_end: number;
  stats_json: string;
  error: string | null;
  started_at: number;
  finished_at: number | null;
}

interface RawMemoryJournalRow {
  id: number;
  group_id: string;
  dream_run_id: number | null;
  memory_item_id: number | null;
  action: string;
  before_json: string | null;
  after_json: string | null;
  actor: string | null;
  reason: string | null;
  created_at: number;
}

export interface AppendJournalInput {
  groupId: string;
  dreamRunId?: number | null | undefined;
  memoryItemId?: number | null | undefined;
  action: string;
  before?: unknown;
  after?: unknown;
  actor?: string | null | undefined;
  reason?: string | null | undefined;
  createdAt: number;
}

export interface MirrorLogger {
  warn(message: string, ...args: unknown[]): void;
}

export interface UndoDreamRunOptions {
  groupId: string;
  runId: number;
  actor: string;
  nowSec: number;
  mirrorPath?: string | undefined;
  logger?: MirrorLogger | undefined;
}

export interface UndoDreamRunResult {
  ok: boolean;
  restoredItems: number;
  deletedItems: number;
  revertedAliases: number;
  deletedTombstones: number;
  skippedOwnerApproved: number;
  epochsInvalidated: number;
  mirrorWarning?: string | undefined;
  error?: string | undefined;
}

export function appendJournalEntry(db: SqliteDatabase, input: AppendJournalInput): number {
  const beforeJson =
    input.before === undefined || input.before === null ? null : JSON.stringify(input.before);
  const afterJson =
    input.after === undefined || input.after === null ? null : JSON.stringify(input.after);
  const info = db
    .prepare(
      `INSERT INTO memory_journal (
         group_id, dream_run_id, memory_item_id, action,
         before_json, after_json, actor, reason, created_at
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`
    )
    .run(
      input.groupId,
      input.dreamRunId ?? null,
      input.memoryItemId ?? null,
      input.action,
      beforeJson,
      afterJson,
      input.actor ?? null,
      input.reason ?? null,
      Math.trunc(input.createdAt)
    );
  return Number(info.lastInsertRowid);
}

function flattenLine(text: string): string {
  return text.replace(/\r?\n+/g, " ").replace(/-->/g, "--›").trim();
}

function formatEpochIso(tsSec: number | null): string {
  if (tsSec === null || !Number.isFinite(tsSec)) {
    return "n/a";
  }
  return new Date(Math.trunc(tsSec) * 1000).toISOString();
}

function listMirrorGroupIds(db: SqliteDatabase, groupIds?: readonly string[]): string[] {
  if (groupIds !== undefined) {
    const unique = new Set<string>();
    for (const raw of groupIds) {
      const id = raw.trim();
      if (id.length > 0) {
        unique.add(id);
      }
    }
    return [...unique].sort((a, b) => a.localeCompare(b));
  }
  const rows = db
    .prepare<[], { group_id: string }>(
      `SELECT DISTINCT group_id FROM memory_items
       UNION
       SELECT DISTINCT group_id FROM memory_aliases
       UNION
       SELECT DISTINCT group_id FROM dream_runs
       ORDER BY group_id ASC`
    )
    .all();
  return rows.map((row) => row.group_id);
}

export function renderMemoryMarkdown(db: SqliteDatabase, groupIds?: readonly string[]): string {
  const groups = listMirrorGroupIds(db, groupIds);
  const lines: string[] = [MEMORY_MIRROR_HEADER, "", "# Memory Mirror", ""];

  if (groups.length === 0) {
    lines.push("_No memory data._", "");
    return lines.join("\n");
  }

  const stmtItems = db.prepare<[string], RawMemoryItemRow>(
    `SELECT * FROM memory_items
     WHERE group_id = ? AND status IN ('active', 'pending_review')
     ORDER BY id ASC`
  );
  const stmtAliases = db.prepare<[string], RawMemoryAliasRow>(
    `SELECT * FROM memory_aliases
     WHERE group_id = ?
     ORDER BY canonical ASC, alias_kind ASC, id ASC`
  );
  const stmtLatestRun = db.prepare<[string], RawDreamRunRow>(
    `SELECT * FROM dream_runs
     WHERE group_id = ?
     ORDER BY id DESC
     LIMIT 1`
  );

  for (const groupId of groups) {
    const items = stmtItems.all(groupId);
    const core = items.filter((item) => item.status === "active" && item.scope === "core");
    const topic = items.filter((item) => item.status === "active" && item.scope === "topic");
    const pending = items.filter((item) => item.status === "pending_review");
    const aliases = stmtAliases.all(groupId);
    const latestRun = stmtLatestRun.get(groupId);

    lines.push(`## Group: ${flattenLine(groupId)}`, "");

    lines.push("### Latest Dream Run");
    if (latestRun === undefined) {
      lines.push("- _None_");
    } else {
      lines.push(
        `- id: ${latestRun.id} | run_date: ${flattenLine(latestRun.run_date)} | status: ${latestRun.status} | window: ${formatEpochIso(latestRun.window_start)} .. ${formatEpochIso(latestRun.window_end)} | finished_at: ${formatEpochIso(latestRun.finished_at)}`
      );
      if (latestRun.stats_json && latestRun.stats_json !== "{}") {
        lines.push(`- stats: \`${flattenLine(latestRun.stats_json)}\``);
      }
      if (latestRun.error) {
        lines.push(`- error: ${flattenLine(latestRun.error)}`);
      }
    }
    lines.push("");

    lines.push("### Core Memories");
    if (core.length === 0) {
      lines.push("- _None_");
    } else {
      for (const item of core) {
        const entityTag = item.entity_key ? ` [${flattenLine(item.entity_key)}]` : "";
        lines.push(
          `- #${item.id} (${item.trust_tier}, ${item.kind})${entityTag}: ${flattenLine(item.content)}`
        );
      }
    }
    lines.push("");

    lines.push("### Topic Memories");
    if (topic.length === 0) {
      lines.push("- _None_");
    } else {
      for (const item of topic) {
        const entityTag = item.entity_key ? ` [${flattenLine(item.entity_key)}]` : "";
        lines.push(
          `- #${item.id} (${item.trust_tier}, ${item.kind})${entityTag}: ${flattenLine(item.content)}`
        );
      }
    }
    lines.push("");

    lines.push("### Pending Review");
    if (pending.length === 0) {
      lines.push("- _None_");
    } else {
      for (const item of pending) {
        const entityTag = item.entity_key ? ` [${flattenLine(item.entity_key)}]` : "";
        lines.push(
          `- #${item.id} (${item.trust_tier}, ${item.kind})${entityTag}: ${flattenLine(item.content)}`
        );
      }
    }
    lines.push("");

    lines.push("### Member Aliases");
    if (aliases.length === 0) {
      lines.push("- _None_");
    } else {
      for (const row of aliases) {
        lines.push(
          `- ${flattenLine(row.canonical)} -> ${flattenLine(row.alias)} (${row.alias_kind}, source=${row.source})`
        );
      }
    }
    lines.push("");
  }

  return lines.join("\n");
}

export function writeMemoryMirrorAtomic(
  db: SqliteDatabase,
  mirrorPath: string,
  groupIds?: readonly string[]
): string {
  const resolvedPath = resolve(mirrorPath);
  mkdirSync(dirname(resolvedPath), { recursive: true });
  const content = renderMemoryMarkdown(db, groupIds);
  const rand = randomBytes(6).toString("hex");
  const tmpPath = `${resolvedPath}.${process.pid}.${rand}.tmp`;
  try {
    writeFileSync(tmpPath, content, "utf8");
    renameSync(tmpPath, resolvedPath);
  } catch (error) {
    rmSync(tmpPath, { force: true });
    throw error;
  }
  return resolvedPath;
}

export function tryWriteMemoryMirror(
  db: SqliteDatabase,
  mirrorPath: string,
  logger?: MirrorLogger
): string | undefined {
  try {
    writeMemoryMirrorAtomic(db, mirrorPath);
    return undefined;
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    logger?.warn(`Failed to write MEMORY.md mirror (${mirrorPath}): ${detail}`);
    return detail;
  }
}

function parseJsonObject<T>(raw: string | null, label: string): T {
  if (!raw) {
    throw new Error(`Missing JSON payload for ${label}`);
  }
  const parsed: unknown = JSON.parse(raw);
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object for ${label}`);
  }
  return parsed as T;
}

function parseIdFromPayload(
  rawJson: string | null,
  fallbackId: number | null,
  label: string
): number | null {
  if (rawJson) {
    const obj = parseJsonObject<Record<string, unknown>>(rawJson, label);
    const rawId = obj["id"];
    if (typeof rawId === "number" && Number.isInteger(rawId) && rawId > 0) {
      return rawId;
    }
  }
  if (fallbackId !== null && Number.isInteger(fallbackId) && fallbackId > 0) {
    return fallbackId;
  }
  return null;
}

function restoreRawMemoryItem(db: SqliteDatabase, row: RawMemoryItemRow, groupId: string): void {
  if (row.group_id !== groupId) {
    throw new Error(`Cross-group restore blocked for memory_items#${row.id}`);
  }
  db.prepare(
    `INSERT INTO memory_items (
       id, group_id, trust_tier, scope, status, kind, entity_key, content,
       normalized_hash, tokens, entity_tokens, confidence, owner_user_id,
       source_legacy_id, evidence_msg_ids_json, dream_run_id, superseded_by,
       hit_count, last_used_at, created_at, updated_at, expires_at
     ) VALUES (
       ?, ?, ?, ?, ?, ?, ?, ?,
       ?, ?, ?, ?, ?,
       ?, ?, ?, ?,
       ?, ?, ?, ?, ?
     )
     ON CONFLICT(id) DO UPDATE SET
       group_id = excluded.group_id,
       trust_tier = excluded.trust_tier,
       scope = excluded.scope,
       status = excluded.status,
       kind = excluded.kind,
       entity_key = excluded.entity_key,
       content = excluded.content,
       normalized_hash = excluded.normalized_hash,
       tokens = excluded.tokens,
       entity_tokens = excluded.entity_tokens,
       confidence = excluded.confidence,
       owner_user_id = excluded.owner_user_id,
       source_legacy_id = excluded.source_legacy_id,
       evidence_msg_ids_json = excluded.evidence_msg_ids_json,
       dream_run_id = excluded.dream_run_id,
       superseded_by = excluded.superseded_by,
       hit_count = excluded.hit_count,
       last_used_at = excluded.last_used_at,
       created_at = excluded.created_at,
       updated_at = excluded.updated_at,
       expires_at = excluded.expires_at`
  ).run(
    row.id,
    row.group_id,
    row.trust_tier,
    row.scope,
    row.status,
    row.kind,
    row.entity_key,
    row.content,
    row.normalized_hash,
    row.tokens,
    row.entity_tokens,
    row.confidence,
    row.owner_user_id,
    row.source_legacy_id,
    row.evidence_msg_ids_json,
    row.dream_run_id,
    row.superseded_by,
    row.hit_count,
    row.last_used_at,
    row.created_at,
    row.updated_at,
    row.expires_at
  );
}

function restoreRawMemoryAlias(db: SqliteDatabase, row: RawMemoryAliasRow, groupId: string): void {
  if (row.group_id !== groupId) {
    throw new Error(`Cross-group restore blocked for memory_aliases#${row.id}`);
  }
  db.prepare(
    `INSERT INTO memory_aliases (
       id, memory_item_id, group_id, canonical, alias, alias_kind, source, created_at
     ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
     ON CONFLICT(id) DO UPDATE SET
       memory_item_id = excluded.memory_item_id,
       group_id = excluded.group_id,
       canonical = excluded.canonical,
       alias = excluded.alias,
       alias_kind = excluded.alias_kind,
       source = excluded.source,
       created_at = excluded.created_at`
  ).run(
    row.id,
    row.memory_item_id,
    row.group_id,
    row.canonical,
    row.alias,
    row.alias_kind,
    row.source,
    row.created_at
  );
}

export function undoDreamRun(
  db: SqliteDatabase,
  memoryRepo: MemoryRepo,
  opts: UndoDreamRunOptions
): UndoDreamRunResult {
  const { groupId, runId, actor, mirrorPath, logger } = opts;
  const ts = Math.trunc(opts.nowSec);

  const txUndo = db.transaction((): UndoDreamRunResult => {
    const runRow = db
      .prepare<[number, string], RawDreamRunRow>(
        "SELECT * FROM dream_runs WHERE id = ? AND group_id = ?"
      )
      .get(runId, groupId);

    if (runRow === undefined) {
      return {
        ok: false,
        restoredItems: 0,
        deletedItems: 0,
        revertedAliases: 0,
        deletedTombstones: 0,
        skippedOwnerApproved: 0,
        epochsInvalidated: 0,
        error: "run_not_found"
      };
    }
    if (runRow.status === "running") {
      return {
        ok: false,
        restoredItems: 0,
        deletedItems: 0,
        revertedAliases: 0,
        deletedTombstones: 0,
        skippedOwnerApproved: 0,
        epochsInvalidated: 0,
        error: "run_still_running"
      };
    }
    if (runRow.status === "undone") {
      return {
        ok: false,
        restoredItems: 0,
        deletedItems: 0,
        revertedAliases: 0,
        deletedTombstones: 0,
        skippedOwnerApproved: 0,
        epochsInvalidated: 0,
        error: "run_already_undone"
      };
    }

    const entries = db
      .prepare<[number, string], RawMemoryJournalRow>(
        `SELECT * FROM memory_journal
         WHERE dream_run_id = ? AND group_id = ?
         ORDER BY id DESC`
      )
      .all(runId, groupId);

    const stmtGetItemTier = db.prepare<[number, string], { trust_tier: string }>(
      "SELECT trust_tier FROM memory_items WHERE id = ? AND group_id = ?"
    );
    const stmtDeleteItem = db.prepare<[number, string]>(
      "DELETE FROM memory_items WHERE id = ? AND group_id = ?"
    );
    const stmtDeleteAlias = db.prepare<[number, string]>(
      "DELETE FROM memory_aliases WHERE id = ? AND group_id = ?"
    );
    const stmtDeleteTombstone = db.prepare<[number, string]>(
      "DELETE FROM memory_tombstones WHERE id = ? AND group_id = ?"
    );

    let restoredItems = 0;
    let deletedItems = 0;
    let revertedAliases = 0;
    let deletedTombstones = 0;
    let skippedOwnerApproved = 0;

    for (const entry of entries) {
      switch (entry.action) {
        case "dream_add_item":
        case "dream_pending_conflict": {
          const itemId = parseIdFromPayload(entry.after_json, entry.memory_item_id, entry.action);
          if (itemId !== null) {
            const currentRow = stmtGetItemTier.get(itemId, groupId);
            if (currentRow?.trust_tier === "owner_explicit") {
              skippedOwnerApproved += 1;
              break;
            }
            deletedItems += stmtDeleteItem.run(itemId, groupId).changes;
          }
          break;
        }
        case "dream_update_item":
        case "dream_promote_item":
        case "dream_prune_item":
        case "dream_supersede_item": {
          const before = parseJsonObject<RawMemoryItemRow>(entry.before_json, entry.action);
          const currentRow = stmtGetItemTier.get(before.id, groupId);
          if (currentRow?.trust_tier === "owner_explicit" && before.trust_tier !== "owner_explicit") {
            skippedOwnerApproved += 1;
            break;
          }
          restoreRawMemoryItem(db, before, groupId);
          restoredItems += 1;
          break;
        }
        case "dream_add_alias": {
          if (entry.before_json === null) {
            const aliasId = parseIdFromPayload(entry.after_json, null, entry.action);
            if (aliasId !== null) {
              revertedAliases += stmtDeleteAlias.run(aliasId, groupId).changes;
            }
          } else {
            const before = parseJsonObject<RawMemoryAliasRow>(entry.before_json, entry.action);
            restoreRawMemoryAlias(db, before, groupId);
            revertedAliases += 1;
          }
          break;
        }
        case "dream_add_tombstone": {
          const tombId = parseIdFromPayload(entry.after_json, null, entry.action);
          if (tombId !== null) {
            deletedTombstones += stmtDeleteTombstone.run(tombId, groupId).changes;
          }
          break;
        }
        default:
          break;
      }
    }

    deletedTombstones += db
      .prepare<[number, string]>(
        "DELETE FROM memory_tombstones WHERE dream_run_id = ? AND group_id = ?"
      )
      .run(runId, groupId).changes;

    db.exec("INSERT INTO memory_items_fts(memory_items_fts) VALUES('rebuild');");

    db.prepare<[number, string]>(
      "UPDATE dream_runs SET status = 'undone' WHERE id = ? AND group_id = ?"
    ).run(runId, groupId);

    appendJournalEntry(db, {
      groupId,
      dreamRunId: runId,
      memoryItemId: null,
      action: "dream_undo",
      before: runRow,
      after: {
        ...runRow,
        status: "undone",
        restoredItems,
        deletedItems,
        revertedAliases,
        deletedTombstones,
        skippedOwnerApproved
      },
      actor,
      reason: "dream_undo",
      createdAt: ts
    });

    const epochsInvalidated = memoryRepo.invalidateActiveEpoch(groupId, ts);

    return {
      ok: true,
      restoredItems,
      deletedItems,
      revertedAliases,
      deletedTombstones,
      skippedOwnerApproved,
      epochsInvalidated
    };
  });

  const result = txUndo();
  if (result.ok && mirrorPath) {
    const mirrorWarning = tryWriteMemoryMirror(db, mirrorPath, logger);
    if (mirrorWarning !== undefined) {
      return { ...result, mirrorWarning };
    }
  }
  return result;
}
