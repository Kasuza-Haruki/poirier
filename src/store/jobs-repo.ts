import { randomBytes, randomUUID } from "node:crypto";
import type { SqliteDatabase } from "./db.js";

export type SwarmLane = "T2" | "T3";

export type SwarmJobStatus =
  | "queued"
  | "running"
  | "verifying"
  | "delivering"
  | "completed"
  | "failed"
  | "failed_budget"
  | "expired"
  | "cancelled"
  | "needs_verification";

export interface SwarmJobRecord {
  id: string;
  shortId: string;
  groupId: string;
  requesterKey: string;
  requesterName: string;
  requesterIsOwner: boolean;
  lane: SwarmLane;
  topic: string;
  prompt: string;
  status: SwarmJobStatus;
  resultText: string | null;
  artifacts: string[];
  error: string | null;
  pid: number | null;
  attempts: number;
  leaseUntil: number | null;
  ttlExpiresAt: number | null;
  llmCalls: number;
  inputTokens: number;
  outputTokens: number;
  costUsd: number;
  resolvedBy: string | null;
  resolvedAction: string | null;
  createdAt: number;
  startedAt: number | null;
  updatedAt: number;
  finishedAt: number | null;
}

export class InvalidJobTransitionError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "InvalidJobTransitionError";
  }
}

export const DEFAULT_JOB_TTL_SEC = 1800;

const ALLOWED_TRANSITIONS: Record<SwarmJobStatus, ReadonlySet<SwarmJobStatus>> = {
  queued: new Set(["running", "expired", "cancelled", "failed"]),
  running: new Set([
    "verifying",
    "failed",
    "failed_budget",
    "cancelled",
    "needs_verification"
  ]),
  verifying: new Set([
    "delivering",
    "failed",
    "failed_budget",
    "cancelled",
    "needs_verification"
  ]),
  delivering: new Set(["completed", "failed", "needs_verification"]),
  completed: new Set(),
  failed: new Set(),
  failed_budget: new Set(),
  expired: new Set(),
  cancelled: new Set(),
  needs_verification: new Set(["failed", "queued"])
};

const TERMINAL_STATUSES = new Set<SwarmJobStatus>([
  "completed",
  "failed",
  "failed_budget",
  "expired",
  "cancelled"
]);

interface RawSwarmJobRow {
  id: string;
  short_id: string;
  group_id: string;
  requester_key: string;
  requester_name: string;
  requester_is_owner: number;
  lane: string;
  topic: string;
  prompt: string;
  status: string;
  result_text: string | null;
  artifacts_json: string;
  error: string | null;
  pid: number | null;
  attempts: number;
  lease_until: number | null;
  ttl_expires_at: number | null;
  llm_calls: number;
  input_tokens: number;
  output_tokens: number;
  cost_usd: number;
  resolved_by: string | null;
  resolved_action: string | null;
  created_at: number;
  started_at: number | null;
  updated_at: number;
  finished_at: number | null;
}

function parseArtifacts(raw: string): string[] {
  try {
    const parsed: unknown = JSON.parse(raw);
    if (!Array.isArray(parsed)) {
      return [];
    }
    return parsed.filter((item): item is string => typeof item === "string");
  } catch {
    return [];
  }
}

function toRecord(row: RawSwarmJobRow): SwarmJobRecord {
  return {
    id: row.id,
    shortId: row.short_id,
    groupId: row.group_id,
    requesterKey: row.requester_key,
    requesterName: row.requester_name,
    requesterIsOwner: row.requester_is_owner === 1,
    lane: row.lane === "T2" ? "T2" : "T3",
    topic: row.topic,
    prompt: row.prompt,
    status: row.status as SwarmJobStatus,
    resultText: row.result_text,
    artifacts: parseArtifacts(row.artifacts_json),
    error: row.error,
    pid: row.pid,
    attempts: row.attempts,
    leaseUntil: row.lease_until,
    ttlExpiresAt: row.ttl_expires_at,
    llmCalls: row.llm_calls,
    inputTokens: row.input_tokens,
    outputTokens: row.output_tokens,
    costUsd: row.cost_usd,
    resolvedBy: row.resolved_by,
    resolvedAction: row.resolved_action,
    createdAt: row.created_at,
    startedAt: row.started_at,
    updatedAt: row.updated_at,
    finishedAt: row.finished_at
  };
}

function normalizeLookupId(idOrShort: string): string {
  return idOrShort.trim().replace(/^#+/, "");
}

function nonNegativeInt(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, Math.trunc(value));
}

function nonNegativeFloat(value: number | undefined): number {
  if (value === undefined || !Number.isFinite(value)) {
    return 0;
  }
  return Math.max(0, value);
}

export class SwarmJobsRepo {
  private readonly db: SqliteDatabase;
  private readonly txCreateJob;
  private readonly txClaimNextQueued;
  private readonly txTransition;
  private readonly txExpireStaleQueued;
  private readonly txResolveNeedsVerification;
  private readonly txCancelJob;

  constructor(db: SqliteDatabase) {
    this.db = db;

    this.txCreateJob = db.transaction(
      (input: {
        groupId: string;
        requesterKey: string;
        requesterName: string;
        requesterIsOwner: boolean;
        lane: SwarmLane;
        topic: string;
        prompt: string;
        nowSec: number;
        ttlSec?: number | undefined;
      }): SwarmJobRecord => {
        const ts = Math.trunc(input.nowSec);
        const id = randomUUID();
        const shortId = this.allocateShortId();
        const ttlSec = input.ttlSec ?? DEFAULT_JOB_TTL_SEC;
        const ttlExpiresAt = ttlSec > 0 ? ts + Math.trunc(ttlSec) : null;

        this.db
          .prepare(
            `INSERT INTO swarm_jobs (
               id, short_id, group_id, requester_key, requester_name,
               requester_is_owner, lane, topic, prompt, status,
               result_text, artifacts_json, error, pid, attempts,
               lease_until, ttl_expires_at, llm_calls, input_tokens,
               output_tokens, cost_usd, resolved_by, resolved_action,
               created_at, started_at, updated_at, finished_at
             ) VALUES (
               ?, ?, ?, ?, ?,
               ?, ?, ?, ?, 'queued',
               NULL, '[]', NULL, NULL, 0,
               NULL, ?, 0, 0,
               0, 0, NULL, NULL,
               ?, NULL, ?, NULL
             )`
          )
          .run(
            id,
            shortId,
            input.groupId,
            input.requesterKey,
            input.requesterName,
            input.requesterIsOwner ? 1 : 0,
            input.lane,
            input.topic,
            input.prompt,
            ttlExpiresAt,
            ts,
            ts
          );

        return this.mustGetById(id);
      }
    );

    this.txClaimNextQueued = db.transaction(
      (
        lane: SwarmLane,
        nowSec: number,
        leaseDurationSec: number,
        maxAttempts: number
      ): SwarmJobRecord | null => {
        const ts = Math.trunc(nowSec);
        const capAttempts = Math.max(1, Math.trunc(maxAttempts));
        const leaseUntil = ts + Math.max(1, Math.trunc(leaseDurationSec));

        const candidate = this.db
          .prepare<[string, number, number], RawSwarmJobRow>(
            `SELECT * FROM swarm_jobs
             WHERE lane = ?
               AND status = 'queued'
               AND attempts < ?
               AND (ttl_expires_at IS NULL OR ttl_expires_at > ?)
             ORDER BY created_at ASC, rowid ASC
             LIMIT 1`
          )
          .get(lane, capAttempts, ts);

        if (candidate === undefined) {
          return null;
        }

        const info = this.db
          .prepare<[number, number, number, string]>(
            `UPDATE swarm_jobs
             SET status = 'running',
                 attempts = attempts + 1,
                 started_at = COALESCE(started_at, ?),
                 lease_until = ?,
                 updated_at = ?
             WHERE id = ? AND status = 'queued'`
          )
          .run(ts, leaseUntil, ts, candidate.id);

        if (info.changes !== 1) {
          return null;
        }

        return this.mustGetById(candidate.id);
      }
    );

    this.txTransition = db.transaction(
      (
        jobId: string,
        fromStatuses: readonly SwarmJobStatus[],
        toStatus: SwarmJobStatus,
        patch: {
          resultText?: string | null;
          artifacts?: string[];
          error?: string | null;
          leaseUntil?: number | null;
          pid?: number | null;
        },
        nowSec: number
      ): SwarmJobRecord => {
        const row = this.db
          .prepare<[string], RawSwarmJobRow>("SELECT * FROM swarm_jobs WHERE id = ?")
          .get(jobId);
        if (row === undefined) {
          throw new InvalidJobTransitionError(`Swarm job not found: ${jobId}`);
        }

        const current = row.status as SwarmJobStatus;
        if (!fromStatuses.includes(current)) {
          throw new InvalidJobTransitionError(
            `Cannot transition job ${row.short_id} (${jobId}) from '${current}' to '${toStatus}' (expected one of: ${fromStatuses.join(", ")})`
          );
        }
        const allowedTargets = ALLOWED_TRANSITIONS[current];
        if (!allowedTargets.has(toStatus)) {
          throw new InvalidJobTransitionError(
            `Disallowed transition for job ${row.short_id} (${jobId}): '${current}' -> '${toStatus}'`
          );
        }

        const ts = Math.trunc(nowSec);
        const resultText =
          patch.resultText !== undefined ? patch.resultText : row.result_text;
        const artifactsJson =
          patch.artifacts !== undefined
            ? JSON.stringify(patch.artifacts)
            : row.artifacts_json;
        const error = patch.error !== undefined ? patch.error : row.error;
        const pid = patch.pid !== undefined ? patch.pid : row.pid;
        const leaseUntil =
          patch.leaseUntil !== undefined
            ? patch.leaseUntil
            : TERMINAL_STATUSES.has(toStatus) || toStatus === "needs_verification"
              ? null
              : row.lease_until;
        const startedAt =
          toStatus === "running" && row.started_at === null ? ts : row.started_at;
        const finishedAt = TERMINAL_STATUSES.has(toStatus) ? ts : null;

        this.db
          .prepare(
            `UPDATE swarm_jobs
             SET status = ?,
                 result_text = ?,
                 artifacts_json = ?,
                 error = ?,
                 pid = ?,
                 lease_until = ?,
                 started_at = ?,
                 finished_at = ?,
                 updated_at = ?
             WHERE id = ? AND status = ?`
          )
          .run(
            toStatus,
            resultText,
            artifactsJson,
            error,
            pid,
            leaseUntil,
            startedAt,
            finishedAt,
            ts,
            jobId,
            current
          );

        return this.mustGetById(jobId);
      }
    );

    this.txExpireStaleQueued = db.transaction((nowSec: number): SwarmJobRecord[] => {
      const ts = Math.trunc(nowSec);
      const stale = this.db
        .prepare<[number], RawSwarmJobRow>(
          `SELECT * FROM swarm_jobs
           WHERE status = 'queued'
             AND ttl_expires_at IS NOT NULL
             AND ttl_expires_at <= ?
           ORDER BY created_at ASC, rowid ASC`
        )
        .all(ts);

      if (stale.length === 0) {
        return [];
      }

      const stmtExpire = this.db.prepare<[number, number, string]>(
        `UPDATE swarm_jobs
         SET status = 'expired',
             lease_until = NULL,
             finished_at = ?,
             updated_at = ?,
             error = COALESCE(error, '排队超时未执行')
         WHERE id = ? AND status = 'queued'`
      );

      const expired: SwarmJobRecord[] = [];
      for (const row of stale) {
        const info = stmtExpire.run(ts, ts, row.id);
        if (info.changes === 1) {
          expired.push(this.mustGetById(row.id));
        }
      }
      return expired;
    });

    this.txResolveNeedsVerification = db.transaction(
      (
        idOrShort: string,
        action: "mark-failed" | "retry",
        actor: string,
        nowSec: number,
        groupId?: string
      ): SwarmJobRecord | null => {
        const existing = this.getByIdOrShortId(idOrShort, groupId);
        if (existing === null) {
          return null;
        }
        if (existing.status !== "needs_verification") {
          throw new InvalidJobTransitionError(
            `Job ${existing.shortId} is '${existing.status}', not 'needs_verification'`
          );
        }

        const ts = Math.trunc(nowSec);
        if (action === "mark-failed") {
          this.db
            .prepare(
              `UPDATE swarm_jobs
               SET status = 'failed',
                   lease_until = NULL,
                   pid = NULL,
                   resolved_by = ?,
                   resolved_action = 'mark-failed',
                   finished_at = ?,
                   updated_at = ?,
                   error = COALESCE(error, '主人已确认标记失败')
               WHERE id = ? AND status = 'needs_verification'`
            )
            .run(actor, ts, ts, existing.id);
        } else {
          // Reset attempts and always refresh queue TTL so manual retries never expire right away.
          const refreshedTtl = ts + DEFAULT_JOB_TTL_SEC;
          this.db
            .prepare(
              `UPDATE swarm_jobs
               SET status = 'queued',
                   attempts = 0,
                   lease_until = NULL,
                   pid = NULL,
                   error = NULL,
                   ttl_expires_at = ?,
                   resolved_by = ?,
                   resolved_action = 'retry',
                   finished_at = NULL,
                   updated_at = ?
               WHERE id = ? AND status = 'needs_verification'`
            )
            .run(refreshedTtl, actor, ts, existing.id);
        }

        return this.mustGetById(existing.id);
      }
    );

    this.txCancelJob = db.transaction(
      (
        idOrShort: string,
        actor: string,
        nowSec: number,
        groupId?: string
      ): SwarmJobRecord | null => {
        const existing = this.getByIdOrShortId(idOrShort, groupId);
        if (existing === null) {
          return null;
        }
        if (existing.status !== "queued" && existing.status !== "running") {
          throw new InvalidJobTransitionError(
            `Cannot cancel job ${existing.shortId} in status '${existing.status}'`
          );
        }

        const ts = Math.trunc(nowSec);
        this.db
          .prepare(
            `UPDATE swarm_jobs
             SET status = 'cancelled',
                 lease_until = NULL,
                 resolved_by = ?,
                 resolved_action = 'cancel',
                 finished_at = ?,
                 updated_at = ?,
                 error = COALESCE(error, '已由主人取消')
             WHERE id = ? AND status IN ('queued', 'running')`
          )
          .run(actor, ts, ts, existing.id);

        return this.mustGetById(existing.id);
      }
    );
  }

  private allocateShortId(): string {
    const stmtExists = this.db.prepare<[string], { present: number }>(
      "SELECT 1 AS present FROM swarm_jobs WHERE short_id = ? LIMIT 1"
    );
    for (let attempt = 0; attempt < 32; attempt += 1) {
      const candidate = randomBytes(3).toString("hex");
      if (stmtExists.get(candidate) === undefined) {
        return candidate;
      }
    }
    throw new Error("Failed to allocate unique 6-char hex shortId for swarm job");
  }

  private mustGetById(id: string): SwarmJobRecord {
    const row = this.db
      .prepare<[string], RawSwarmJobRow>("SELECT * FROM swarm_jobs WHERE id = ?")
      .get(id);
    if (row === undefined) {
      throw new Error(`Swarm job disappeared after write: ${id}`);
    }
    return toRecord(row);
  }

  public createJob(input: {
    groupId: string;
    requesterKey: string;
    requesterName: string;
    requesterIsOwner: boolean;
    lane: SwarmLane;
    topic: string;
    prompt: string;
    nowSec: number;
    ttlSec?: number;
  }): SwarmJobRecord {
    return this.txCreateJob(input);
  }

  public getByIdOrShortId(idOrShort: string, groupId?: string): SwarmJobRecord | null {
    const key = normalizeLookupId(idOrShort);
    if (!key) {
      return null;
    }
    const lowerKey = key.toLowerCase();
    const row =
      groupId !== undefined
        ? this.db
            .prepare<[string, string, string], RawSwarmJobRow>(
              `SELECT * FROM swarm_jobs
               WHERE group_id = ? AND (id = ? OR lower(short_id) = ?)
               LIMIT 1`
            )
            .get(groupId, key, lowerKey)
        : this.db
            .prepare<[string, string], RawSwarmJobRow>(
              `SELECT * FROM swarm_jobs
               WHERE id = ? OR lower(short_id) = ?
               LIMIT 1`
            )
            .get(key, lowerKey);
    return row !== undefined ? toRecord(row) : null;
  }

  public listJobs(options?: {
    groupId?: string;
    lane?: SwarmLane;
    status?: SwarmJobStatus | SwarmJobStatus[];
    limit?: number;
  }): SwarmJobRecord[] {
    const clauses: string[] = [];
    const params: unknown[] = [];

    if (options?.groupId !== undefined) {
      clauses.push("group_id = ?");
      params.push(options.groupId);
    }
    if (options?.lane !== undefined) {
      clauses.push("lane = ?");
      params.push(options.lane);
    }
    if (options?.status !== undefined) {
      const statuses = Array.isArray(options.status) ? options.status : [options.status];
      if (statuses.length === 0) {
        return [];
      }
      clauses.push(`status IN (${statuses.map(() => "?").join(", ")})`);
      params.push(...statuses);
    }

    const whereSql = clauses.length > 0 ? `WHERE ${clauses.join(" AND ")}` : "";
    const cap = Math.max(1, Math.min(Math.trunc(options?.limit ?? 50), 200));
    params.push(cap);

    return this.db
      .prepare<unknown[], RawSwarmJobRow>(
        `SELECT * FROM swarm_jobs ${whereSql} ORDER BY created_at DESC, rowid DESC LIMIT ?`
      )
      .all(...params)
      .map(toRecord);
  }

  public claimNextQueued(
    lane: SwarmLane,
    nowSec: number,
    leaseDurationSec: number,
    maxAttempts = 2
  ): SwarmJobRecord | null {
    return this.txClaimNextQueued(lane, nowSec, leaseDurationSec, maxAttempts);
  }

  public renewLease(jobId: string, leaseUntil: number, nowSec: number): boolean {
    const info = this.db
      .prepare<[number, number, string]>(
        `UPDATE swarm_jobs
         SET lease_until = ?, updated_at = ?
         WHERE id = ? AND status IN ('running', 'verifying', 'delivering')`
      )
      .run(Math.trunc(leaseUntil), Math.trunc(nowSec), jobId);
    return info.changes === 1;
  }

  public setPid(jobId: string, pid: number | null, nowSec: number): void {
    this.db
      .prepare<[number | null, number, string]>(
        "UPDATE swarm_jobs SET pid = ?, updated_at = ? WHERE id = ?"
      )
      .run(pid !== null ? Math.trunc(pid) : null, Math.trunc(nowSec), jobId);
  }

  public transition(
    jobId: string,
    fromStatuses: readonly SwarmJobStatus[],
    toStatus: SwarmJobStatus,
    patch: {
      resultText?: string | null;
      artifacts?: string[];
      error?: string | null;
      leaseUntil?: number | null;
      pid?: number | null;
    },
    nowSec: number
  ): SwarmJobRecord {
    return this.txTransition(jobId, fromStatuses, toStatus, patch, nowSec);
  }

  public recordUsage(
    jobId: string,
    usage: {
      llmCalls?: number;
      inputTokens?: number;
      outputTokens?: number;
      costUsd?: number;
    },
    nowSec: number
  ): void {
    this.db
      .prepare<[number, number, number, number, number, string]>(
        `UPDATE swarm_jobs
         SET llm_calls = llm_calls + ?,
             input_tokens = input_tokens + ?,
             output_tokens = output_tokens + ?,
             cost_usd = cost_usd + ?,
             updated_at = ?
         WHERE id = ?`
      )
      .run(
        nonNegativeInt(usage.llmCalls),
        nonNegativeInt(usage.inputTokens),
        nonNegativeInt(usage.outputTokens),
        nonNegativeFloat(usage.costUsd),
        Math.trunc(nowSec),
        jobId
      );
  }

  public expireStaleQueued(nowSec: number): SwarmJobRecord[] {
    return this.txExpireStaleQueued(nowSec);
  }

  public findExpiredLeases(nowSec: number): SwarmJobRecord[] {
    return this.db
      .prepare<[number], RawSwarmJobRow>(
        `SELECT * FROM swarm_jobs
         WHERE status IN ('running', 'verifying', 'delivering')
           AND lease_until IS NOT NULL
           AND lease_until <= ?
         ORDER BY created_at ASC, rowid ASC`
      )
      .all(Math.trunc(nowSec))
      .map(toRecord);
  }

  public resolveNeedsVerification(
    idOrShort: string,
    action: "mark-failed" | "retry",
    actor: string,
    nowSec: number,
    groupId?: string
  ): SwarmJobRecord | null {
    return this.txResolveNeedsVerification(idOrShort, action, actor, nowSec, groupId);
  }

  public cancelJob(
    idOrShort: string,
    actor: string,
    nowSec: number,
    groupId?: string
  ): SwarmJobRecord | null {
    return this.txCancelJob(idOrShort, actor, nowSec, groupId);
  }

  public countGroupMemberJobsSince(groupId: string, lane: SwarmLane, sinceTs: number): number {
    const row = this.db
      .prepare<[string, string, number], { cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM swarm_jobs
         WHERE group_id = ?
           AND lane = ?
           AND requester_is_owner = 0
           AND created_at >= ?`
      )
      .get(groupId, lane, Math.trunc(sinceTs));
    return row?.cnt ?? 0;
  }

  public lastMemberJobTs(
    groupId: string,
    lane: SwarmLane,
    requesterKey: string
  ): number | null {
    const row = this.db
      .prepare<[string, string, string], { last_ts: number | null }>(
        `SELECT MAX(created_at) AS last_ts FROM swarm_jobs
         WHERE group_id = ?
           AND lane = ?
           AND requester_key = ?
           AND requester_is_owner = 0`
      )
      .get(groupId, lane, requesterKey);
    return row?.last_ts ?? null;
  }

  public countPendingJobs(lane: SwarmLane): number {
    const row = this.db
      .prepare<[string], { cnt: number }>(
        `SELECT COUNT(*) AS cnt FROM swarm_jobs
         WHERE lane = ?
           AND status IN ('queued', 'running', 'verifying', 'delivering')`
      )
      .get(lane);
    return row?.cnt ?? 0;
  }
}
