/**
 * Owner-only T0 control plugin for swarm jobs:
 * /swarm off|on|list|show <id>|cancel <id>|resolve <id> mark-failed|retry
 *
 * Freeform `/swarm <prompt>` messages are intentionally NOT matched here so
 * MessageRouter routes them to T3.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { formatTs, redactSensitiveLeaks, stripQuoteBlock } from "../../llm/text.js";
import type { SwarmPolicy } from "../../router/policy.js";
import {
  InvalidJobTransitionError,
  type SwarmJobRecord,
  type SwarmJobsRepo
} from "../../store/jobs-repo.js";
import { type PluginContext, type PluginManifest, textReply } from "../types.js";
import { OWNER_ONLY_REPLY, verifyOwner } from "./owner.js";

type SwarmControlCommand =
  | { kind: "off" }
  | { kind: "on" }
  | { kind: "list" }
  | { kind: "show"; id: string }
  | { kind: "cancel"; id: string }
  | { kind: "resolve"; id: string; action: "mark-failed" | "retry" };

const SIMPLE_CMD_RE = /^\/swarm\s+(off|on|list)$/i;
const SHOW_CMD_RE = /^\/swarm\s+show\s+(\S+)$/i;
const CANCEL_CMD_RE = /^\/swarm\s+cancel\s+(\S+)$/i;
const RESOLVE_CMD_RE = /^\/swarm\s+resolve\s+(\S+)\s+(mark-failed|retry)$/i;

function parseSwarmControlCommand(content: string): SwarmControlCommand | null {
  const text = stripQuoteBlock(content).trim();
  if (!text) {
    return null;
  }

  const simpleMatch = SIMPLE_CMD_RE.exec(text);
  if (simpleMatch !== null) {
    const sub = (simpleMatch[1] ?? "").toLowerCase();
    if (sub === "off") {
      return { kind: "off" };
    }
    if (sub === "on") {
      return { kind: "on" };
    }
    return { kind: "list" };
  }

  const showMatch = SHOW_CMD_RE.exec(text);
  if (showMatch !== null) {
    return { kind: "show", id: showMatch[1] ?? "" };
  }

  const cancelMatch = CANCEL_CMD_RE.exec(text);
  if (cancelMatch !== null) {
    return { kind: "cancel", id: cancelMatch[1] ?? "" };
  }

  const resolveMatch = RESOLVE_CMD_RE.exec(text);
  if (resolveMatch !== null) {
    const actionRaw = (resolveMatch[2] ?? "").toLowerCase();
    const action = actionRaw === "retry" ? "retry" : "mark-failed";
    return { kind: "resolve", id: resolveMatch[1] ?? "", action };
  }

  return null;
}

function cleanDisplayId(raw: string): string {
  return raw.trim().replace(/^#+/, "");
}

function formatJobSummaryLine(job: SwarmJobRecord, tz: string): string {
  const topic = redactSensitiveLeaks(job.topic || job.prompt.slice(0, 14), {
    stripModelNames: true
  });
  return `#${job.shortId} [${job.lane}] ${job.status} | ${topic} | ${formatTs(job.createdAt, tz)}`;
}

function formatJobDetail(job: SwarmJobRecord, tz: string): string {
  const topic = redactSensitiveLeaks(job.topic || "（无标题）", { stripModelNames: true });
  const lines = [
    `任务 #${job.shortId}（${job.lane}）`,
    `状态：${job.status}`,
    `主题：${topic}`,
    `发起人：${redactSensitiveLeaks(job.requesterName, { stripModelNames: true })}${job.requesterIsOwner ? "（主人）" : ""}`,
    `尝试次数：${job.attempts}`,
    `调用/Token：${job.llmCalls} 次 | in=${job.inputTokens} out=${job.outputTokens}`,
    `创建：${formatTs(job.createdAt, tz)}`
  ];
  if (job.startedAt !== null) {
    lines.push(`开始：${formatTs(job.startedAt, tz)}`);
  }
  if (job.finishedAt !== null) {
    lines.push(`结束：${formatTs(job.finishedAt, tz)}`);
  }
  if (job.error) {
    lines.push(`错误：${redactSensitiveLeaks(job.error, { stripModelNames: true })}`);
  }
  if (job.resolvedAction) {
    lines.push(`人工处理：${job.resolvedAction}`);
  }
  return lines.join("\n");
}

export interface SwarmControlPluginDeps {
  jobsRepo: SwarmJobsRepo;
  policy: SwarmPolicy;
  onCancelRunning?: ((jobId: string) => void | boolean) | undefined;
}

export function createSwarmControlPlugin(deps: SwarmControlPluginDeps): PluginManifest {
  return {
    name: "swarm-control",
    command: "/swarm",
    usage: "/swarm off|on|list|show|cancel|resolve",
    description: "主人后台任务控制",
    lane: "T0",
    adminOnly: true,
    showInHelp: false,
    order: 8,
    reservedAliases: ["swarm", "pi"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && parseSwarmControlCommand(event.content) !== null;
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const cmd = parseSwarmControlCommand(event.content);
      if (cmd === null) {
        return null;
      }
      if (!(await verifyOwner(event, ctx))) {
        return textReply(OWNER_ONLY_REPLY);
      }

      const now = ctx.nowSec();
      const tz = ctx.config.limits.timezone;

      if (cmd.kind === "off") {
        deps.policy.setEnabled(false, event.senderKey, now);
        return textReply("已关闭后台深度任务（/swarm）。");
      }

      if (cmd.kind === "on") {
        deps.policy.setEnabled(true, event.senderKey, now);
        return textReply("已开启后台深度任务（/swarm）。");
      }

      if (cmd.kind === "list") {
        const jobs = deps.jobsRepo.listJobs({ groupId: event.groupId, limit: 15 });
        const enabledLabel = deps.policy.isEnabled(now) ? "开启" : "关闭";
        if (jobs.length === 0) {
          return textReply(`后台任务开关：${enabledLabel}\n本群暂无任务记录。`);
        }
        const lines = jobs.map((job) => formatJobSummaryLine(job, tz));
        return textReply(`后台任务开关：${enabledLabel}\n${lines.join("\n")}`);
      }

      if (cmd.kind === "show") {
        const cleanId = cleanDisplayId(cmd.id);
        const job = deps.jobsRepo.getByIdOrShortId(cleanId, event.groupId);
        if (job === null) {
          return textReply(`没找到任务 #${cleanId}。`);
        }
        return textReply(formatJobDetail(job, tz));
      }

      if (cmd.kind === "cancel") {
        const cleanId = cleanDisplayId(cmd.id);
        const existing = deps.jobsRepo.getByIdOrShortId(cleanId, event.groupId);
        if (existing === null) {
          return textReply(`没找到任务 #${cleanId}。`);
        }
        let cancelled: SwarmJobRecord | null;
        try {
          cancelled = deps.jobsRepo.cancelJob(existing.id, event.senderKey, now, event.groupId);
        } catch (error) {
          if (error instanceof InvalidJobTransitionError) {
            return textReply(`任务 #${existing.shortId} 当前状态为 ${existing.status}，无法取消。`);
          }
          throw error;
        }
        if (cancelled === null) {
          return textReply(`没找到任务 #${cleanId}。`);
        }
        let killed = false;
        if (existing.status === "running" && deps.onCancelRunning !== undefined) {
          killed = Boolean(deps.onCancelRunning(cancelled.id));
        }
        return textReply(
          killed
            ? `已取消任务 #${cancelled.shortId}，并发送终止信号。`
            : `已取消任务 #${cancelled.shortId}。`
        );
      }

      const cleanId = cleanDisplayId(cmd.id);
      const existing = deps.jobsRepo.getByIdOrShortId(cleanId, event.groupId);
      if (existing === null) {
        return textReply(`没找到任务 #${cleanId}。`);
      }
      try {
        const resolved = deps.jobsRepo.resolveNeedsVerification(
          existing.id,
          cmd.action,
          event.senderKey,
          now,
          event.groupId
        );
        if (resolved === null) {
          return textReply(`没找到任务 #${cleanId}。`);
        }
        return textReply(
          cmd.action === "retry"
            ? `任务 #${resolved.shortId} 已重新入队等待执行。`
            : `任务 #${resolved.shortId} 已标记为失败。`
        );
      } catch (error) {
        if (error instanceof InvalidJobTransitionError) {
          return textReply(
            `任务 #${existing.shortId} 当前状态为 ${existing.status}，仅 needs_verification 可人工处理。`
          );
        }
        throw error;
      }
    }
  };
}
