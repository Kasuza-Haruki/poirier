/**
 * Proactive group interjection controller.
 *
 * Tracks per-group reply timing in memory and persists the per-group on/off
 * switch plus the daily proactive counter in the `plugin_state` table
 * (namespace `"proactive"`, scope keys `enabled` and `daily:<YYYY-MM-DD>`).
 */

import type { BotConfig } from "../config.js";
import type { DriverEvent } from "../driver/contract.js";
import { formatDate } from "../llm/text.js";
import type { SqliteDatabase } from "../store/db.js";

const PROACTIVE_NAMESPACE = "proactive";
const ENABLED_SCOPE_KEY = "enabled";
const DAILY_SCOPE_PREFIX = "daily:";

export type ProactiveMode = "followup" | "ambient";

interface GroupState {
  lastBotReplyAtSec: number;
  lastBotReplyWasProactive: boolean;
  consecutiveProactiveWithoutUserReply: number;
  lastProactiveAtSec: number;
  messagesSinceLastBotReply: number;
  inFlight: boolean;
  lastFollowupAttemptAtSec: number;
}

export interface ProactiveControllerOptions {
  db: SqliteDatabase;
  config: BotConfig;
}

export interface ProactiveEvaluateParams {
  groupId: string;
  event: DriverEvent;
  strippedText: string;
  shadowMode: boolean;
  paused: boolean;
  isQuiet: boolean;
  nowSec: number;
}

export interface ProactiveGroupStatus {
  enabled: boolean;
  dailyCount: number;
  dailyCap: number;
  messagesSinceLastBotReply: number;
  cooldownRemainingSec: number;
  consecutiveUnanswered: number;
}

function freshState(): GroupState {
  return {
    lastBotReplyAtSec: 0,
    lastBotReplyWasProactive: false,
    consecutiveProactiveWithoutUserReply: 0,
    lastProactiveAtSec: 0,
    messagesSinceLastBotReply: 0,
    inFlight: false,
    lastFollowupAttemptAtSec: 0
  };
}

function parseEnabledState(stateJson: string): boolean | null {
  try {
    const parsed: unknown = JSON.parse(stateJson);
    if (typeof parsed === "boolean") {
      return parsed;
    }
    if (typeof parsed === "object" && parsed !== null) {
      const enabled = (parsed as { enabled?: unknown }).enabled;
      if (typeof enabled === "boolean") {
        return enabled;
      }
    }
  } catch {
    // Corrupt state falls back to config default.
  }
  return null;
}

function parseDailyCount(stateJson: string): number {
  try {
    const parsed: unknown = JSON.parse(stateJson);
    if (typeof parsed === "number" && Number.isFinite(parsed)) {
      return Math.max(0, Math.trunc(parsed));
    }
    if (typeof parsed === "object" && parsed !== null) {
      const count = (parsed as { count?: unknown }).count;
      if (typeof count === "number" && Number.isFinite(count)) {
        return Math.max(0, Math.trunc(count));
      }
    }
  } catch {
    // Corrupt counter restarts at zero.
  }
  return 0;
}

export class ProactiveController {
  private readonly db: SqliteDatabase;
  private readonly config: BotConfig;
  private readonly states = new Map<string, GroupState>();

  constructor(options: ProactiveControllerOptions) {
    this.db = options.db;
    this.config = options.config;
  }

  private stateFor(groupId: string): GroupState {
    let state = this.states.get(groupId);
    if (state === undefined) {
      state = freshState();
      this.states.set(groupId, state);
    }
    return state;
  }

  private readStateJson(groupId: string, scopeKey: string): string | null {
    const row = this.db
      .prepare<[string, string, string], { state_json: string }>(
        `SELECT state_json FROM plugin_state
         WHERE namespace = ? AND group_id = ? AND scope_key = ?`
      )
      .get(PROACTIVE_NAMESPACE, groupId, scopeKey);
    return row?.state_json ?? null;
  }

  private writeStateJson(
    groupId: string,
    scopeKey: string,
    stateJson: string,
    nowSec: number
  ): void {
    const ts = Number.isFinite(nowSec) ? Math.trunc(nowSec) : Math.floor(Date.now() / 1000);
    this.db
      .prepare(
        `INSERT INTO plugin_state (
           namespace, group_id, scope_key, state_json, version, updated_at, expires_at
         ) VALUES (?, ?, ?, ?, 1, ?, NULL)
         ON CONFLICT(namespace, group_id, scope_key) DO UPDATE SET
           state_json = excluded.state_json,
           version = plugin_state.version + 1,
           updated_at = excluded.updated_at`
      )
      .run(PROACTIVE_NAMESPACE, groupId, scopeKey, stateJson, ts);
  }

  private dailyScopeKey(nowSec: number): string {
    return `${DAILY_SCOPE_PREFIX}${formatDate(Math.trunc(nowSec), this.config.limits.timezone)}`;
  }

  private getDailyCount(groupId: string, nowSec: number): number {
    const raw = this.readStateJson(groupId, this.dailyScopeKey(nowSec));
    return raw === null ? 0 : parseDailyCount(raw);
  }

  private incrementDailyCount(groupId: string, nowSec: number): void {
    const next = this.getDailyCount(groupId, nowSec) + 1;
    this.writeStateJson(groupId, this.dailyScopeKey(nowSec), JSON.stringify({ count: next }), nowSec);
  }

  public isGroupEnabled(groupId: string): boolean {
    const raw = this.readStateJson(groupId, ENABLED_SCOPE_KEY);
    if (raw !== null) {
      const parsed = parseEnabledState(raw);
      if (parsed !== null) {
        return parsed;
      }
    }
    return this.config.proactive.enabled;
  }

  public setGroupEnabled(groupId: string, enabled: boolean, nowSec?: number): void {
    const ts = nowSec ?? Math.floor(Date.now() / 1000);
    this.writeStateJson(groupId, ENABLED_SCOPE_KEY, JSON.stringify({ enabled }), ts);
  }

  public getGroupStatus(groupId: string, nowSec: number): ProactiveGroupStatus {
    const cfg = this.config.proactive;
    const state = this.stateFor(groupId);
    const effectiveCooldown =
      cfg.ambient_cooldown_sec *
      Math.pow(cfg.unanswered_backoff_multiplier, Math.min(state.consecutiveProactiveWithoutUserReply, 3));
    const elapsedSinceProactive =
      state.lastProactiveAtSec > 0 ? nowSec - state.lastProactiveAtSec : Number.POSITIVE_INFINITY;
    const cooldownRemainingSec = Number.isFinite(elapsedSinceProactive)
      ? Math.max(0, Math.ceil(effectiveCooldown - elapsedSinceProactive))
      : 0;
    return {
      enabled: this.isGroupEnabled(groupId),
      dailyCount: this.getDailyCount(groupId, nowSec),
      dailyCap: cfg.daily_cap_per_group,
      messagesSinceLastBotReply: state.messagesSinceLastBotReply,
      cooldownRemainingSec,
      consecutiveUnanswered: state.consecutiveProactiveWithoutUserReply
    };
  }

  public noteUserMessage(groupId: string): void {
    const state = this.stateFor(groupId);
    state.messagesSinceLastBotReply += 1;
    const cfg = this.config.proactive;
    if (
      cfg.consecutive_reset_messages > 0 &&
      state.consecutiveProactiveWithoutUserReply >= cfg.max_consecutive &&
      state.messagesSinceLastBotReply >= cfg.consecutive_reset_messages
    ) {
      state.consecutiveProactiveWithoutUserReply = 0;
    }
  }

  public noteAddressedBotReply(groupId: string, nowSec: number): void {
    const state = this.stateFor(groupId);
    state.lastBotReplyAtSec = nowSec;
    state.lastBotReplyWasProactive = false;
    state.consecutiveProactiveWithoutUserReply = 0;
    state.messagesSinceLastBotReply = 0;
    state.lastFollowupAttemptAtSec = 0;
  }

  public noteAmbientCheckAttempted(groupId: string): void {
    const state = this.stateFor(groupId);
    state.messagesSinceLastBotReply = 0;
  }

  public noteProactiveSent(groupId: string, nowSec: number): void {
    const state = this.stateFor(groupId);
    state.lastBotReplyAtSec = nowSec;
    state.lastProactiveAtSec = nowSec;
    state.lastBotReplyWasProactive = true;
    state.consecutiveProactiveWithoutUserReply += 1;
    state.messagesSinceLastBotReply = 0;
    this.incrementDailyCount(groupId, nowSec);
  }

  public evaluate(params: ProactiveEvaluateParams): ProactiveMode | null {
    const { groupId, event, strippedText, shadowMode, paused, isQuiet, nowSec } = params;
    const cfg = this.config.proactive;

    if (shadowMode) {
      return null;
    }
    if (!this.isGroupEnabled(groupId)) {
      return null;
    }
    if (paused || isQuiet) {
      return null;
    }
    const state = this.stateFor(groupId);
    if (state.inFlight) {
      return null;
    }
    if (event.kind !== "text") {
      return null;
    }
    if (strippedText.trimStart().startsWith("/")) {
      return null;
    }
    if (event.mentions.length > 0) {
      return null;
    }
    if (this.getDailyCount(groupId, nowSec) >= cfg.daily_cap_per_group) {
      return null;
    }
    if (state.consecutiveProactiveWithoutUserReply >= cfg.max_consecutive) {
      return null;
    }

    if (
      cfg.followup_window_sec > 0 &&
      state.lastBotReplyAtSec > 0 &&
      !state.lastBotReplyWasProactive &&
      nowSec - state.lastBotReplyAtSec <= cfg.followup_window_sec &&
      (state.lastFollowupAttemptAtSec === 0 ||
        nowSec - state.lastFollowupAttemptAtSec >= cfg.followup_throttle_sec)
    ) {
      return "followup";
    }

    const effectiveCooldown =
      cfg.ambient_cooldown_sec *
      Math.pow(cfg.unanswered_backoff_multiplier, Math.min(state.consecutiveProactiveWithoutUserReply, 3));
    const enoughMessages = state.messagesSinceLastBotReply >= cfg.ambient_min_messages;
    const replyGapOk = nowSec - state.lastBotReplyAtSec >= cfg.ambient_cooldown_sec;
    const proactiveGapOk =
      state.lastProactiveAtSec === 0 || nowSec - state.lastProactiveAtSec >= effectiveCooldown;
    if (enoughMessages && replyGapOk && proactiveGapOk) {
      return "ambient";
    }

    return null;
  }

  /** Evaluate and atomically mark the group as having a proactive turn in flight. */
  public tryReserve(params: ProactiveEvaluateParams): ProactiveMode | null {
    const mode = this.evaluate(params);
    if (mode !== null) {
      this.stateFor(params.groupId).inFlight = true;
    }
    return mode;
  }

  public releaseInFlight(groupId: string): void {
    this.stateFor(groupId).inFlight = false;
  }

  public noteFollowupCheckAttempted(groupId: string, nowSec: number): void {
    this.stateFor(groupId).lastFollowupAttemptAtSec = nowSec;
  }

  /**
   * Re-check live gates immediately before running a reserved proactive turn.
   * Caller already owns the `inFlight` slot, so this ignores `state.inFlight`.
   */
  public canProceedInFlight(
    params: ProactiveEvaluateParams,
    mode: ProactiveMode
  ): boolean {
    const { groupId, event, strippedText, shadowMode, paused, isQuiet, nowSec } = params;
    const cfg = this.config.proactive;

    if (shadowMode) {
      return false;
    }
    if (!this.isGroupEnabled(groupId)) {
      return false;
    }
    if (paused || isQuiet) {
      return false;
    }
    if (event.kind !== "text") {
      return false;
    }
    if (strippedText.trimStart().startsWith("/")) {
      return false;
    }
    if (event.mentions.length > 0) {
      return false;
    }
    if (this.getDailyCount(groupId, nowSec) >= cfg.daily_cap_per_group) {
      return false;
    }
    const state = this.stateFor(groupId);
    if (state.consecutiveProactiveWithoutUserReply >= cfg.max_consecutive) {
      return false;
    }

    if (mode === "followup") {
      return (
        cfg.followup_window_sec > 0 &&
        state.lastBotReplyAtSec > 0 &&
        !state.lastBotReplyWasProactive &&
        nowSec - state.lastBotReplyAtSec <= cfg.followup_window_sec &&
        (state.lastFollowupAttemptAtSec === 0 ||
          nowSec - state.lastFollowupAttemptAtSec >= cfg.followup_throttle_sec)
      );
    }

    const effectiveCooldown =
      cfg.ambient_cooldown_sec *
      Math.pow(cfg.unanswered_backoff_multiplier, Math.min(state.consecutiveProactiveWithoutUserReply, 3));
    const enoughMessages = state.messagesSinceLastBotReply >= cfg.ambient_min_messages;
    const replyGapOk = nowSec - state.lastBotReplyAtSec >= cfg.ambient_cooldown_sec;
    const proactiveGapOk =
      state.lastProactiveAtSec === 0 || nowSec - state.lastProactiveAtSec >= effectiveCooldown;
    return enoughMessages && replyGapOk && proactiveGapOk;
  }
}
