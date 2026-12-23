/**
 * Code-side access control, quotas, kill-switch persistence, and ack formatting for T2/T3 swarm jobs.
 */

import type { BotConfig } from "../config.js";
import {
  normalizeWs,
  redactSensitiveLeaks,
  splitGraphemes,
  stripQuoteBlock,
  truncateGraphemes
} from "../llm/text.js";
import type { DailyQuotaTracker } from "../llm/usage-tracker.js";
import type { SwarmJobsRepo, SwarmLane } from "../store/jobs-repo.js";
import type { MemoryRepo } from "../store/memory-repo.js";

const POLICY_NAMESPACE = "swarm_policy";
const POLICY_GLOBAL_GROUP = "*";
const POLICY_ENABLED_KEY = "enabled";
const DEFAULT_TOPIC_MAX_GRAPHEMES = 14;

export interface SwarmAccessDecision {
  allowed: boolean;
  reason: string;
  userMessage?: string | undefined;
}

export interface SwarmPolicyOptions {
  config: BotConfig;
  memoryRepo: MemoryRepo;
  jobsRepo: SwarmJobsRepo;
  quotaTracker?: DailyQuotaTracker | undefined;
  shadow?: boolean | undefined;
}

interface StoredEnabledState {
  enabled: boolean;
  actor: string;
  updatedAt: number;
}

function readDateTimeParts(
  epochMs: number,
  tzName: string
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tzName,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(epochMs));
  const map = new Map(parts.map((part) => [part.type, Number(part.value)]));
  return {
    year: map.get("year") ?? 1970,
    month: map.get("month") ?? 1,
    day: map.get("day") ?? 1,
    hour: (map.get("hour") ?? 0) % 24,
    minute: map.get("minute") ?? 0,
    second: map.get("second") ?? 0
  };
}

function computeTimezoneDayStartSec(nowSec: number, tzName: string): number {
  const targetDate = readDateTimeParts(nowSec * 1000, tzName);
  const utcMidnightMs = Date.UTC(targetDate.year, targetDate.month - 1, targetDate.day, 0, 0, 0);
  let candidateMs = utcMidnightMs;
  for (let i = 0; i < 2; i += 1) {
    const local = readDateTimeParts(candidateMs, tzName);
    const localAsUtcMs = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second
    );
    const diffMs = localAsUtcMs - utcMidnightMs;
    if (diffMs === 0) {
      break;
    }
    candidateMs -= diffMs;
  }
  return Math.floor(candidateMs / 1000);
}

function resolveSwarmDepth(explicit?: number): number {
  if (explicit !== undefined) {
    return Number.isFinite(explicit) ? explicit : 1;
  }
  const raw = process.env.SWARM_DEPTH;
  if (raw === undefined || raw.trim() === "") {
    return 0;
  }
  const parsed = Number(raw);
  return Number.isFinite(parsed) ? parsed : 1;
}

export class SwarmPolicy {
  private readonly config: BotConfig;
  private readonly memoryRepo: MemoryRepo;
  private readonly jobsRepo: SwarmJobsRepo;
  private readonly quotaTracker: DailyQuotaTracker | undefined;
  private readonly shadow: boolean;

  constructor(options: SwarmPolicyOptions) {
    this.config = options.config;
    this.memoryRepo = options.memoryRepo;
    this.jobsRepo = options.jobsRepo;
    this.quotaTracker = options.quotaTracker;
    this.shadow = options.shadow ?? false;
  }

  public isEnabled(nowSec?: number): boolean {
    const record = this.memoryRepo.getPluginState<StoredEnabledState | boolean>(
      POLICY_NAMESPACE,
      POLICY_GLOBAL_GROUP,
      POLICY_ENABLED_KEY,
      nowSec
    );
    if (record === null) {
      return this.config.swarm.enabled;
    }
    if (typeof record.state === "boolean") {
      return record.state;
    }
    if (
      typeof record.state === "object" &&
      record.state !== null &&
      typeof record.state.enabled === "boolean"
    ) {
      return record.state.enabled;
    }
    return this.config.swarm.enabled;
  }

  public setEnabled(enabled: boolean, actor: string, nowSec: number): void {
    const payload: StoredEnabledState = {
      enabled,
      actor,
      updatedAt: Math.trunc(nowSec)
    };
    this.memoryRepo.putPluginState(
      POLICY_NAMESPACE,
      POLICY_GLOBAL_GROUP,
      POLICY_ENABLED_KEY,
      payload,
      nowSec
    );
  }

  public canEnqueueT3(input: {
    groupId: string;
    requesterKey: string;
    requesterIsOwner: boolean;
    isAddressed: boolean;
    nowSec: number;
    swarmDepth?: number;
  }): SwarmAccessDecision {
    if (this.config.bot.owner_wxids.length === 0) {
      return {
        allowed: false,
        reason: "owner_wxids_empty",
        userMessage: "后台深度任务未配置主人身份，暂不可用。"
      };
    }

    if (!input.isAddressed) {
      return {
        allowed: false,
        reason: "not_addressed"
      };
    }

    if (resolveSwarmDepth(input.swarmDepth) >= 1) {
      return {
        allowed: false,
        reason: "swarm_depth_exceeded",
        userMessage: "当前执行环境不允许再派发后台任务。"
      };
    }

    if (!this.isEnabled(input.nowSec)) {
      return {
        allowed: false,
        reason: "swarm_disabled",
        userMessage: "后台深度任务已暂停，等主人重新开启后再试。"
      };
    }

    if (this.quotaTracker !== undefined && !this.quotaTracker.canConsume(this.shadow)) {
      return {
        allowed: false,
        reason: "daily_call_cap",
        userMessage: "今天整体调用额度用完了，明天再试试。"
      };
    }

    if (this.jobsRepo.countPendingJobs("T3") >= this.config.swarm.queueMax) {
      return {
        allowed: false,
        reason: "queue_full",
        userMessage: "后台任务队列已满，稍后再试试。"
      };
    }

    if (!input.requesterIsOwner) {
      if (!this.config.swarm.allowMembers) {
        return {
          allowed: false,
          reason: "members_disabled",
          userMessage: "后台深度任务目前只对主人开放。"
        };
      }

      const dayStartSec = computeTimezoneDayStartSec(input.nowSec, this.config.limits.timezone);
      const memberUsedToday = this.jobsRepo.countGroupMemberJobsSince(
        input.groupId,
        "T3",
        dayStartSec
      );
      if (memberUsedToday >= this.config.swarm.groupDailyCap) {
        return {
          allowed: false,
          reason: "group_daily_cap",
          userMessage: `本群今天深度任务额度（${this.config.swarm.groupDailyCap}次）已用完，明天再来。`
        };
      }

      const cooldownSec = this.config.swarm.userCooldownSec;
      if (cooldownSec > 0) {
        const lastTs = this.jobsRepo.lastMemberJobTs(input.groupId, "T3", input.requesterKey);
        if (lastTs !== null && input.nowSec - lastTs < cooldownSec) {
          const remainSec = Math.max(1, Math.ceil(cooldownSec - (input.nowSec - lastTs)));
          return {
            allowed: false,
            reason: "user_cooldown",
            userMessage: `你刚派过一个深度任务，请等 ${remainSec} 秒后再试。`
          };
        }
      }
    }

    return {
      allowed: true,
      reason: "ok"
    };
  }
}

export function extractShortTopic(text: string, maxGraphemes = DEFAULT_TOPIC_MAX_GRAPHEMES): string {
  const withoutQuote = stripQuoteBlock(text);
  const withoutCmd = withoutQuote.replace(/^\/(?:swarm|pi|深搜|搜|compact)\s+/i, "");
  const normalized = normalizeWs(withoutCmd).replace(/^[，。！？：；、,.!?:;\s]+/, "");
  const redacted = redactSensitiveLeaks(normalized, { stripModelNames: true });
  if (!redacted) {
    return "这个任务";
  }
  const limit = Math.max(1, Math.trunc(maxGraphemes));
  if (splitGraphemes(redacted).length <= limit) {
    return redacted;
  }
  return truncateGraphemes(redacted, limit);
}

export function formatSwarmAck(input: {
  requesterName: string;
  topic: string;
  shortId: string;
  lane: SwarmLane;
}): string {
  const cleanName = normalizeWs(redactSensitiveLeaks(input.requesterName, { stripModelNames: true })) || "你";
  const cleanTopic = extractShortTopic(input.topic, DEFAULT_TOPIC_MAX_GRAPHEMES);
  const cleanId = input.shortId.trim().replace(/^#+/, "");
  if (input.lane === "T2") {
    return `收到，${cleanName}，我帮你深挖一下「${cleanTopic}」（#${cleanId}），查好发群里。`;
  }
  return `收到，${cleanName}，正在后台处理「${cleanTopic}」（#${cleanId}），弄完发群里。`;
}
