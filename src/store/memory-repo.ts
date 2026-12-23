import type { SqliteDatabase } from "./db.js";
import {
  MemberRoster,
  parseMemberMemoryLine,
  stripZeroWidth,
  type ParsedMemberMemory
} from "./roster.js";
import {
  buildFtsQuery,
  hashMemoryText,
  jaccardSimilarity,
  normalizeMemoryText,
  tokenizeText
} from "./tokenizer.js";

export { normalizeMemoryText, hashMemoryText, jaccardSimilarity };

const TOMBSTONE_JACCARD_THRESHOLD = 0.75;

export interface MemoryItemRecord {
  id: number;
  groupId: string;
  trustTier: string;
  scope: string;
  status: string;
  kind: string;
  entityKey: string | null;
  content: string;
  normalizedHash: string;
  tokens: string;
  entityTokens: string;
  confidence: number;
  ownerUserId: string | null;
  sourceLegacyId: number | null;
  evidenceMsgIdsJson: string;
  dreamRunId: number | null;
  supersededBy: number | null;
  hitCount: number;
  lastUsedAt: number | null;
  createdAt: number;
  updatedAt: number;
  expiresAt: number | null;
}

export interface MemoryAliasRecord {
  id: number;
  memoryItemId: number | null;
  groupId: string;
  canonical: string;
  alias: string;
  aliasKind: string;
  source: string;
  createdAt: number;
}

export interface MemoryTombstoneRecord {
  id: number;
  groupId: string;
  entityKey: string | null;
  normalizedText: string;
  normalizedHash: string;
  permanent: boolean;
  expiresAt: number | null;
  reason: string;
  dreamRunId: number | null;
  actor: string | null;
  createdAt: number;
}

export interface MemorySearchHit {
  item: MemoryItemRecord;
  bm25: number;
}

export interface PluginStateRecord<T = unknown> {
  state: T;
  version: number;
  updatedAt: number;
  expiresAt: number | null;
}

export interface PutPluginStateOptions {
  expectedVersion?: number | undefined;
  expiresAt?: number | null | undefined;
}

export interface PutPluginStateResult {
  ok: boolean;
  version: number;
}

interface RawMemoryItemRow {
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

interface RawMemoryAliasRow {
  id: number;
  memory_item_id: number | null;
  group_id: string;
  canonical: string;
  alias: string;
  alias_kind: string;
  source: string;
  created_at: number;
}

interface RawTombstoneRow {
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

interface RawMemorySearchRow extends RawMemoryItemRow {
  bm25_score: number;
}

interface RawPluginStateRow {
  state_json: string;
  version: number;
  updated_at: number;
  expires_at: number | null;
}

function toMemoryItemRecord(row: RawMemoryItemRow): MemoryItemRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    trustTier: row.trust_tier,
    scope: row.scope,
    status: row.status,
    kind: row.kind,
    entityKey: row.entity_key,
    content: row.content,
    normalizedHash: row.normalized_hash,
    tokens: row.tokens,
    entityTokens: row.entity_tokens,
    confidence: row.confidence,
    ownerUserId: row.owner_user_id,
    sourceLegacyId: row.source_legacy_id,
    evidenceMsgIdsJson: row.evidence_msg_ids_json,
    dreamRunId: row.dream_run_id,
    supersededBy: row.superseded_by,
    hitCount: row.hit_count,
    lastUsedAt: row.last_used_at,
    createdAt: row.created_at,
    updatedAt: row.updated_at,
    expiresAt: row.expires_at
  };
}

function toTombstoneRecord(row: RawTombstoneRow): MemoryTombstoneRecord {
  return {
    id: row.id,
    groupId: row.group_id,
    entityKey: row.entity_key,
    normalizedText: row.normalized_text,
    normalizedHash: row.normalized_hash,
    permanent: row.permanent === 1,
    expiresAt: row.expires_at,
    reason: row.reason,
    dreamRunId: row.dream_run_id,
    actor: row.actor,
    createdAt: row.created_at
  };
}

function buildEntityTokens(
  entityKey: string | null,
  parsed: ParsedMemberMemory | null,
  extraNames: readonly string[] = []
): string {
  const parts: string[] = [];
  if (entityKey) {
    parts.push(entityKey);
  }
  if (parsed !== null) {
    parts.push(...parsed.wechatNames);
    if (parsed.realName) {
      parts.push(parsed.realName);
    }
    parts.push(...parsed.aliases);
  }
  parts.push(...extraNames);
  const combined = parts.filter((part) => part.length > 0).join(" ");
  return combined ? tokenizeText(combined) : "";
}

function escapeLike(text: string): string {
  return text.replace(/\\/g, "\\\\").replace(/%/g, "\\%").replace(/_/g, "\\_");
}

export class MemoryRepo {
  private readonly db: SqliteDatabase;
  private readonly txAddOwnerMemory;
  private readonly txForgetOwnerMemory;
  private readonly txSyncMemberWechatName;
  private readonly txPutPluginState;

  constructor(db: SqliteDatabase) {
    this.db = db;

    this.txAddOwnerMemory = db.transaction(
      (
        groupId: string,
        ownerUserId: string,
        content: string,
        nowSec: number,
        kind?: string
      ): MemoryItemRecord => {
        const cleaned = stripZeroWidth(content);
        if (!cleaned) {
          throw new Error("Memory content must not be empty");
        }
        const ts = Math.trunc(nowSec);
        const parsed = parseMemberMemoryLine(cleaned);
        const effectiveKind = kind ?? (parsed !== null ? "member" : "fact");
        const entityKey = parsed !== null ? parsed.canonical : null;
        const normalizedText = normalizeMemoryText(cleaned);
        const normalizedHash = hashMemoryText(cleaned);
        const tokens = tokenizeText(cleaned);
        const entityTokens = buildEntityTokens(entityKey, parsed);

        // Owner /记住 explicitly overrides matching tombstones within the same entity scope.
        const existingTombstones = this.db
          .prepare<[string], RawTombstoneRow>(
            "SELECT * FROM memory_tombstones WHERE group_id = ?"
          )
          .all(groupId);
        const deleteTombstone = this.db.prepare<[number]>(
          "DELETE FROM memory_tombstones WHERE id = ?"
        );
        for (const tomb of existingTombstones) {
          const isExactMatch =
            tomb.normalized_hash === normalizedHash || tomb.normalized_text === normalizedText;
          if (isExactMatch) {
            if (tomb.entity_key === null || entityKey === null || tomb.entity_key === entityKey) {
              deleteTombstone.run(tomb.id);
            }
            continue;
          }
          if (
            (tomb.entity_key ?? null) === (entityKey ?? null) &&
            jaccardSimilarity(tomb.normalized_text, normalizedText) >= TOMBSTONE_JACCARD_THRESHOLD
          ) {
            deleteTombstone.run(tomb.id);
          }
        }

        const info = this.db
          .prepare(
            `INSERT INTO memory_items (
               group_id, trust_tier, scope, status, kind, entity_key, content,
               normalized_hash, tokens, entity_tokens, confidence, owner_user_id,
               source_legacy_id, evidence_msg_ids_json, created_at, updated_at, expires_at
             ) VALUES (
               ?, 'owner_explicit', 'core', 'active', ?, ?, ?,
               ?, ?, ?, 1.0, ?,
               NULL, '[]', ?, ?, NULL
             )`
          )
          .run(
            groupId,
            effectiveKind,
            entityKey,
            cleaned,
            normalizedHash,
            tokens,
            entityTokens,
            ownerUserId,
            ts,
            ts
          );
        const itemId = Number(info.lastInsertRowid);

        if (parsed !== null) {
          const stmtInsertAlias = this.db.prepare(
            `INSERT INTO memory_aliases (
               memory_item_id, group_id, canonical, alias, alias_kind, source, created_at
             ) VALUES (?, ?, ?, ?, ?, 'owner_explicit', ?)
             ON CONFLICT(group_id, canonical, alias, alias_kind) DO UPDATE SET
               memory_item_id = excluded.memory_item_id,
               source = excluded.source,
               created_at = excluded.created_at`
          );
          for (const wn of parsed.wechatNames) {
            stmtInsertAlias.run(itemId, groupId, parsed.canonical, wn, "wechat_name", ts);
          }
          if (parsed.realName) {
            stmtInsertAlias.run(itemId, groupId, parsed.canonical, parsed.realName, "real_name", ts);
          }
          for (const alias of parsed.aliases) {
            stmtInsertAlias.run(itemId, groupId, parsed.canonical, alias, "nickname", ts);
          }
        }

        const created = this.db
          .prepare<[number], RawMemoryItemRow>("SELECT * FROM memory_items WHERE id = ?")
          .get(itemId);
        if (created === undefined) {
          throw new Error(`Failed to reload inserted memory item: ${itemId}`);
        }
        const record = toMemoryItemRecord(created);

        this.db
          .prepare(
            `INSERT INTO memory_journal (
               group_id, memory_item_id, action, before_json, after_json, actor, reason, created_at
             ) VALUES (?, ?, 'owner_add', NULL, ?, ?, 'owner_add', ?)`
          )
          .run(groupId, itemId, JSON.stringify(record), ownerUserId, ts);

        this.invalidateActiveEpoch(groupId, ts);
        return record;
      }
    );

    this.txForgetOwnerMemory = db.transaction(
      (groupId: string, selector: string, actor: string, nowSec: number): boolean => {
        const sel = stripZeroWidth(selector);
        if (!sel) {
          return false;
        }
        const ts = Math.trunc(nowSec);
        const activeRows = this.db
          .prepare<[string, number], RawMemoryItemRow>(
            `SELECT * FROM memory_items
             WHERE group_id = ?
               AND scope = 'core'
               AND status = 'active'
               AND (expires_at IS NULL OR expires_at > ?)
             ORDER BY id ASC`
          )
          .all(groupId, ts);

        let target: RawMemoryItemRow | undefined;
        if (/^\d+$/.test(sel)) {
          const idx = Number.parseInt(sel, 10);
          if (idx >= 1 && idx <= activeRows.length) {
            target = activeRows[idx - 1];
          }
        } else {
          const selLow = sel.toLowerCase();
          for (let i = activeRows.length - 1; i >= 0; i -= 1) {
            const candidate = activeRows[i];
            if (candidate !== undefined && candidate.content === sel) {
              target = candidate;
              break;
            }
          }
          if (target === undefined) {
            for (let i = activeRows.length - 1; i >= 0; i -= 1) {
              const candidate = activeRows[i];
              if (candidate !== undefined && candidate.content.toLowerCase().includes(selLow)) {
                target = candidate;
                break;
              }
            }
          }
        }

        if (target === undefined) {
          return false;
        }

        const beforeRecord = toMemoryItemRecord(target);
        this.db
          .prepare("UPDATE memory_items SET status = 'deleted', updated_at = ? WHERE id = ?")
          .run(ts, target.id);

        const normalizedText = normalizeMemoryText(target.content);
        const normalizedHash = hashMemoryText(target.content);
        this.db
          .prepare(
            `INSERT INTO memory_tombstones (
               group_id, entity_key, normalized_text, normalized_hash,
               permanent, expires_at, reason, dream_run_id, actor, created_at
             ) VALUES (?, ?, ?, ?, 1, NULL, 'owner_forget', NULL, ?, ?)`
          )
          .run(groupId, target.entity_key, normalizedText, normalizedHash, actor, ts);

        this.db
          .prepare(
            `INSERT INTO memory_journal (
               group_id, memory_item_id, action, before_json, after_json, actor, reason, created_at
             ) VALUES (?, ?, 'owner_forget', ?, ?, ?, 'owner_forget', ?)`
          )
          .run(
            groupId,
            target.id,
            JSON.stringify(beforeRecord),
            JSON.stringify({ ...beforeRecord, status: "deleted", updatedAt: ts }),
            actor,
            ts
          );

        this.invalidateActiveEpoch(groupId, ts);
        return true;
      }
    );

    this.txSyncMemberWechatName = db.transaction(
      (
        groupId: string,
        oldName: string,
        newName: string,
        nowSec: number,
        source: string
      ): boolean => {
        const cleanOld = stripZeroWidth(oldName);
        const cleanNew = stripZeroWidth(newName);
        if (!groupId || !cleanOld || !cleanNew || cleanNew === "未知" || cleanOld === cleanNew) {
          return false;
        }
        const ts = Math.trunc(nowSec);
        const roster = this.getRoster(groupId, ts);
        const entry = roster.resolveEntry(cleanOld);
        if (entry === null || !roster.matchesWechatName(entry, cleanOld)) {
          return false;
        }
        const cleanNewLow = cleanNew.toLowerCase();
        if (entry.wechatNames.some((wn) => stripZeroWidth(wn).toLowerCase() === cleanNewLow)) {
          return false;
        }

        const existingAliases = this.db
          .prepare<[string, string], RawMemoryAliasRow>(
            `SELECT ma.*
             FROM memory_aliases ma
             LEFT JOIN memory_items mi ON mi.id = ma.memory_item_id
             WHERE ma.group_id = ?
               AND ma.canonical = ?
               AND ma.alias_kind = 'wechat_name'
               AND (ma.memory_item_id IS NULL OR mi.status = 'active')
             ORDER BY ma.id ASC`
          )
          .all(groupId, entry.canonical);
        if (existingAliases.some((row) => stripZeroWidth(row.alias).toLowerCase() === cleanNewLow)) {
          return false;
        }

        const itemId = entry.memoryId > 0 ? entry.memoryId : null;
        this.db
          .prepare(
            `INSERT INTO memory_aliases (
               memory_item_id, group_id, canonical, alias, alias_kind, source, created_at
             ) VALUES (?, ?, ?, ?, 'wechat_name', ?, ?)
             ON CONFLICT(group_id, canonical, alias, alias_kind) DO UPDATE SET
               memory_item_id = excluded.memory_item_id,
               source = excluded.source,
               created_at = excluded.created_at`
          )
          .run(itemId, groupId, entry.canonical, cleanNew, source, ts);

        // Update entity_tokens so FTS5 indexes the new WeChat name without deleting old aliases.
        if (itemId !== null) {
          const item = this.db
            .prepare<[number], RawMemoryItemRow>("SELECT * FROM memory_items WHERE id = ?")
            .get(itemId);
          if (item !== undefined) {
            const parsed = parseMemberMemoryLine(item.content);
            const allAliasNames = [
              ...existingAliases.map((row) => row.alias),
              cleanNew
            ];
            const updatedEntityTokens = buildEntityTokens(entry.canonical, parsed, allAliasNames);
            this.db
              .prepare("UPDATE memory_items SET entity_tokens = ?, updated_at = ? WHERE id = ?")
              .run(updatedEntityTokens, ts, itemId);
          }
        }

        this.db
          .prepare(
            `INSERT INTO memory_journal (
               group_id, memory_item_id, action, before_json, after_json, actor, reason, created_at
             ) VALUES (?, ?, 'rename_alias_append', ?, ?, ?, 'wechat_rename', ?)`
          )
          .run(
            groupId,
            itemId,
            JSON.stringify({
              canonical: entry.canonical,
              wechatNames: entry.wechatNames
            }),
            JSON.stringify({
              canonical: entry.canonical,
              wechatNames: [...entry.wechatNames, cleanNew],
              oldName: cleanOld,
              newName: cleanNew
            }),
            source,
            ts
          );

        this.invalidateActiveEpoch(groupId, ts);
        return true;
      }
    );

    this.txPutPluginState = db.transaction(
      (
        namespace: string,
        groupId: string,
        scopeKey: string,
        state: unknown,
        nowSec: number,
        options?: PutPluginStateOptions
      ): PutPluginStateResult => {
        const ts = Math.trunc(nowSec);
        const stateJson = JSON.stringify(state);
        const expiresAt = options?.expiresAt ?? null;
        const expectedVersion = options?.expectedVersion;

        const existing = this.db
          .prepare<[string, string, string], RawPluginStateRow>(
            `SELECT state_json, version, updated_at, expires_at
             FROM plugin_state
             WHERE namespace = ? AND group_id = ? AND scope_key = ?`
          )
          .get(namespace, groupId, scopeKey);

        const isExpired =
          existing !== undefined && existing.expires_at !== null && existing.expires_at <= ts;

        if (existing === undefined || isExpired) {
          if (expectedVersion !== undefined && expectedVersion !== 0) {
            return { ok: false, version: 0 };
          }
          if (existing === undefined) {
            this.db
              .prepare(
                `INSERT INTO plugin_state (
                   namespace, group_id, scope_key, state_json, version, updated_at, expires_at
                 ) VALUES (?, ?, ?, ?, 1, ?, ?)`
              )
              .run(namespace, groupId, scopeKey, stateJson, ts, expiresAt);
          } else {
            this.db
              .prepare(
                `UPDATE plugin_state
                 SET state_json = ?, version = 1, updated_at = ?, expires_at = ?
                 WHERE namespace = ? AND group_id = ? AND scope_key = ?`
              )
              .run(stateJson, ts, expiresAt, namespace, groupId, scopeKey);
          }
          return { ok: true, version: 1 };
        }

        if (expectedVersion !== undefined && expectedVersion !== existing.version) {
          return { ok: false, version: existing.version };
        }

        const nextVersion = existing.version + 1;
        this.db
          .prepare(
            `UPDATE plugin_state
             SET state_json = ?, version = ?, updated_at = ?, expires_at = ?
             WHERE namespace = ? AND group_id = ? AND scope_key = ?`
          )
          .run(stateJson, nextVersion, ts, expiresAt, namespace, groupId, scopeKey);
        return { ok: true, version: nextVersion };
      }
    );
  }

  public addOwnerMemory(
    groupId: string,
    ownerUserId: string,
    content: string,
    nowSec: number,
    kind?: string
  ): MemoryItemRecord {
    return this.txAddOwnerMemory(groupId, ownerUserId, content, nowSec, kind);
  }

  public listCoreMemories(groupId: string, limit = 60, nowSec?: number): MemoryItemRecord[] {
    const cap = Math.max(1, Math.min(Math.trunc(limit), 500));
    if (nowSec === undefined) {
      return this.db
        .prepare<[string, number], RawMemoryItemRow>(
          `SELECT * FROM memory_items
           WHERE group_id = ? AND scope = 'core' AND status = 'active'
           ORDER BY id ASC LIMIT ?`
        )
        .all(groupId, cap)
        .map(toMemoryItemRecord);
    }
    return this.db
      .prepare<[string, number, number], RawMemoryItemRow>(
        `SELECT * FROM memory_items
         WHERE group_id = ? AND scope = 'core' AND status = 'active'
           AND (expires_at IS NULL OR expires_at > ?)
         ORDER BY id ASC LIMIT ?`
      )
      .all(groupId, Math.trunc(nowSec), cap)
      .map(toMemoryItemRecord);
  }

  public forgetOwnerMemory(
    groupId: string,
    selector: string,
    actor: string,
    nowSec: number
  ): boolean {
    return this.txForgetOwnerMemory(groupId, selector, actor, nowSec);
  }

  public addPruneTombstone(
    groupId: string,
    content: string,
    entityKey: string | null,
    ttlDays: number,
    nowSec: number,
    dreamRunId?: number | null
  ): MemoryTombstoneRecord {
    const ts = Math.trunc(nowSec);
    const expiresAt = ts + Math.round(ttlDays * 86400);
    const normalizedText = normalizeMemoryText(content);
    const normalizedHash = hashMemoryText(content);
    const info = this.db
      .prepare(
        `INSERT INTO memory_tombstones (
           group_id, entity_key, normalized_text, normalized_hash,
           permanent, expires_at, reason, dream_run_id, actor, created_at
         ) VALUES (?, ?, ?, ?, 0, ?, 'dream_prune', ?, 'dreamer', ?)`
      )
      .run(
        groupId,
        entityKey,
        normalizedText,
        normalizedHash,
        expiresAt,
        dreamRunId ?? null,
        ts
      );
    const row = this.db
      .prepare<[number], RawTombstoneRow>("SELECT * FROM memory_tombstones WHERE id = ?")
      .get(Number(info.lastInsertRowid));
    if (row === undefined) {
      throw new Error("Failed to reload inserted prune tombstone");
    }
    return toTombstoneRecord(row);
  }

  public isTombstoned(
    groupId: string,
    content: string,
    nowSec: number,
    entityKey?: string | null
  ): boolean {
    const ts = Math.trunc(nowSec);
    const normalizedText = normalizeMemoryText(content);
    const normalizedHash = hashMemoryText(content);
    const rows = this.db
      .prepare<[string, number], RawTombstoneRow>(
        `SELECT * FROM memory_tombstones
         WHERE group_id = ?
           AND (permanent = 1 OR expires_at IS NULL OR expires_at > ?)`
      )
      .all(groupId, ts);

    for (const row of rows) {
      if (row.normalized_hash === normalizedHash || row.normalized_text === normalizedText) {
        return true;
      }
      if (
        entityKey != null &&
        row.entity_key !== null &&
        row.entity_key !== entityKey
      ) {
        continue;
      }
      if (jaccardSimilarity(row.normalized_text, normalizedText) >= TOMBSTONE_JACCARD_THRESHOLD) {
        return true;
      }
    }
    return false;
  }

  public syncMemberWechatName(
    groupId: string,
    oldName: string,
    newName: string,
    nowSec: number,
    source = "ocr_rename"
  ): boolean {
    return this.txSyncMemberWechatName(groupId, oldName, newName, nowSec, source);
  }

  public getRoster(groupId: string, nowSec?: number): MemberRoster {
    const items =
      nowSec === undefined
        ? this.db
            .prepare<[string], RawMemoryItemRow>(
              `SELECT * FROM memory_items
               WHERE group_id = ? AND status = 'active'
                 AND (kind = 'member' OR content LIKE '成员[%')
               ORDER BY id ASC`
            )
            .all(groupId)
        : this.db
            .prepare<[string, number], RawMemoryItemRow>(
              `SELECT * FROM memory_items
               WHERE group_id = ? AND status = 'active'
                 AND (expires_at IS NULL OR expires_at > ?)
                 AND (kind = 'member' OR content LIKE '成员[%')
               ORDER BY id ASC`
            )
            .all(groupId, Math.trunc(nowSec));

    const activeItemIds = new Set(items.map((item) => item.id));
    const aliases = this.db
      .prepare<[string], RawMemoryAliasRow>(
        "SELECT * FROM memory_aliases WHERE group_id = ? ORDER BY id ASC"
      )
      .all(groupId)
      .filter((alias) => alias.memory_item_id === null || activeItemIds.has(alias.memory_item_id));

    return MemberRoster.fromStructured(
      items.map((item) => ({
        id: item.id,
        kind: item.kind,
        entityKey: item.entity_key,
        content: item.content
      })),
      aliases.map((alias) => ({
        memoryItemId: alias.memory_item_id,
        canonical: alias.canonical,
        alias: alias.alias,
        aliasKind: alias.alias_kind
      }))
    );
  }

  public searchMemories(
    groupId: string,
    query: string,
    limit = 10,
    nowSec?: number
  ): MemorySearchHit[] {
    const cap = Math.max(1, Math.min(Math.trunc(limit), 100));
    const ftsQuery = buildFtsQuery(query);
    const expiryClauseM =
      nowSec === undefined ? "" : " AND (m.expires_at IS NULL OR m.expires_at > ?)";
    const expiryClause = nowSec === undefined ? "" : " AND (expires_at IS NULL OR expires_at > ?)";
    const expiryArgs = nowSec === undefined ? [] : [Math.trunc(nowSec)];

    let rows: RawMemorySearchRow[] = [];
    if (ftsQuery.length > 0) {
      try {
        rows = this.db
          .prepare<unknown[], RawMemorySearchRow>(
            `SELECT m.*, bm25(memory_items_fts) AS bm25_score
             FROM memory_items_fts
             JOIN memory_items m ON m.id = memory_items_fts.rowid
             WHERE memory_items_fts MATCH ?
               AND m.group_id = ?
               AND m.status = 'active'
               ${expiryClauseM}
             ORDER BY bm25(memory_items_fts) ASC
             LIMIT ?`
          )
          .all(ftsQuery, groupId, ...expiryArgs, cap);
      } catch {
        rows = [];
      }
    }

    if (rows.length === 0) {
      const raw = query.trim();
      if (raw.length > 0) {
        const like = `%${escapeLike(raw)}%`;
        const plain = this.db
          .prepare<unknown[], RawMemoryItemRow>(
            `SELECT * FROM memory_items
             WHERE group_id = ? AND status = 'active'
               ${expiryClause}
               AND (content LIKE ? ESCAPE '\\' OR COALESCE(entity_key, '') LIKE ? ESCAPE '\\')
             ORDER BY updated_at DESC, id DESC
             LIMIT ?`
          )
          .all(groupId, ...expiryArgs, like, like, cap);
        rows = plain.map((r) => ({ ...r, bm25_score: 0 }));
      }
    }

    return rows.map((row) => ({
      item: toMemoryItemRecord(row),
      bm25: Number.isFinite(row.bm25_score) ? row.bm25_score : 0
    }));
  }

  public invalidateActiveEpoch(
    groupId: string,
    nowSec: number = Math.floor(Date.now() / 1000)
  ): number {
    const ts = Math.trunc(nowSec);
    const info = this.db
      .prepare(
        `UPDATE context_epochs
         SET status = 'invalidated', invalidated_at = ?, updated_at = ?
         WHERE group_id = ? AND status = 'active'`
      )
      .run(ts, ts, groupId);
    return info.changes;
  }

  public rebuildFts(): void {
    this.db.exec(`
      INSERT INTO messages_fts(messages_fts) VALUES('rebuild');
      INSERT INTO memory_items_fts(memory_items_fts) VALUES('rebuild');
    `);
  }

  public getPluginState<T = unknown>(
    namespace: string,
    groupId: string,
    scopeKey: string,
    nowSec?: number
  ): PluginStateRecord<T> | null {
    const row = this.db
      .prepare<[string, string, string], RawPluginStateRow>(
        `SELECT state_json, version, updated_at, expires_at
         FROM plugin_state
         WHERE namespace = ? AND group_id = ? AND scope_key = ?`
      )
      .get(namespace, groupId, scopeKey);
    if (row === undefined) {
      return null;
    }
    const ts = Math.trunc(nowSec ?? Math.floor(Date.now() / 1000));
    if (row.expires_at !== null && row.expires_at <= ts) {
      return null;
    }
    return {
      state: JSON.parse(row.state_json) as T,
      version: row.version,
      updatedAt: row.updated_at,
      expiresAt: row.expires_at
    };
  }

  public putPluginState(
    namespace: string,
    groupId: string,
    scopeKey: string,
    state: unknown,
    nowSec: number,
    options?: PutPluginStateOptions
  ): PutPluginStateResult {
    return this.txPutPluginState(namespace, groupId, scopeKey, state, nowSec, options);
  }
}
