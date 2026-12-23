/**
 * 3-stage, 4-tier message router (IGNORE / T0 / T1 / T2 / T3 / REJECTED).
 */

import type { EscalationRequest } from "../agent/tools.js";
import type { BotConfig } from "../config.js";
import type { DriverEvent } from "../driver/contract.js";
import { stripQuoteBlock } from "../llm/text.js";
import type { PluginContext, PluginManifest } from "../plugins/types.js";
import { extractShortTopic, type SwarmPolicy } from "./policy.js";

export type RouteDecision =
  | { lane: "IGNORE"; reason: string }
  | { lane: "T0"; plugin: PluginManifest; reason: string }
  | { lane: "T1"; queryText: string; searchFocus?: boolean; reason: string }
  | { lane: "T2"; queryText: string; topic: string; reason: string }
  | { lane: "T3"; prompt: string; topic: string; reason: string }
  | { lane: "REJECTED"; replyText: string; reason: string };

export interface MessageRouterOptions {
  config: BotConfig;
  policy: SwarmPolicy;
}

const EXPLICIT_T3_RE = /^\/(?:swarm|pi)(?:\s+([\s\S]*))?$/i;
const EXPLICIT_DEEP_SEARCH_RE = /^\/深搜(?:\s+([\s\S]*))?$/;
const EXPLICIT_COMPACT_RE = /^\/compact(?:\s+([\s\S]*))?$/i;
const EXPLICIT_SEARCH_RE = /^\/搜(?:\s+([\s\S]*))?$/;

const HEURISTIC_T3_RE =
  /(写(?:个|一个|份)?脚本|跑(?:一下|个)?代码|运行代码|执行代码|算一下数据|做(?:个|一份)?数据分析|数据分析|生成(?:个|张)?图表|画(?:个|张)?(?:折线图|柱状图|饼图|散点图|图表)|爬虫|批量处理|深度报告|导出(?:csv|excel|图表)|沙盒)/i;

const HEURISTIC_T2_RE =
  /(深度调研|深搜|详细调研|深入调研|最近几天总结|总结这周|本周总结|近几天.{0,4}总结|多源对比|多角度对比|写份报告|写个报告|写一份报告|全面对比|做个调研)/i;

const STAGE_C_DOWNGRADE_REASONS = new Set([
  "members_disabled",
  "group_daily_cap",
  "user_cooldown"
]);

function extractCommandCandidate(event: DriverEvent, strippedText: string): string {
  const fromStripped = stripQuoteBlock(strippedText).trim();
  if (fromStripped.length > 0) {
    return fromStripped;
  }
  return stripQuoteBlock(event.content).trim();
}

export class MessageRouter {
  private readonly policy: SwarmPolicy;

  constructor(options: MessageRouterOptions) {
    // Keep config reference option aligned with callers that construct router with { config, policy }.
    void options.config;
    this.policy = options.policy;
  }

  public routeEvent(
    event: DriverEvent,
    ctx: PluginContext,
    options: {
      isOwner: boolean;
      isAddressed: boolean;
      strippedText: string;
      nowSec: number;
    }
  ): RouteDecision {
    // Stage A.1: Deterministic T0 plugins (including /swarm control subcommands, /help, /状态, etc.).
    const t0Plugin = ctx.registry.findMatch(event, ctx, "T0");
    if (t0Plugin !== null) {
      return {
        lane: "T0",
        plugin: t0Plugin,
        reason: `t0_plugin:${t0Plugin.name}`
      };
    }

    const candidateText = event.kind === "text"
      ? extractCommandCandidate(event, options.strippedText)
      : stripQuoteBlock(options.strippedText).trim();

    // Stage A.2: Explicit /swarm <prompt> or /pi <prompt> (control subcommands already handled by T0).
    if (event.kind === "text") {
      const t3Match = EXPLICIT_T3_RE.exec(candidateText);
      if (t3Match !== null) {
        const prompt = (t3Match[1] ?? "").trim();
        if (!prompt) {
          return {
            lane: "REJECTED",
            replyText: "用法：/swarm 任务描述（或 /pi 任务描述）",
            reason: "empty_swarm_prompt"
          };
        }
        const access = this.policy.canEnqueueT3({
          groupId: event.groupId,
          requesterKey: event.senderKey,
          requesterIsOwner: options.isOwner,
          isAddressed: true,
          nowSec: options.nowSec
        });
        if (!access.allowed) {
          return {
            lane: "REJECTED",
            replyText: access.userMessage ?? "当前无法创建后台深度任务。",
            reason: access.reason
          };
        }
        return {
          lane: "T3",
          prompt,
          topic: extractShortTopic(prompt),
          reason: "explicit_swarm_command"
        };
      }

      // Stage A.3: Explicit /深搜 or /compact -> T2.
      const deepMatch = EXPLICIT_DEEP_SEARCH_RE.exec(candidateText);
      if (deepMatch !== null) {
        const queryText = (deepMatch[1] ?? "").trim();
        if (!queryText) {
          return {
            lane: "REJECTED",
            replyText: "用法：/深搜 查询内容",
            reason: "empty_deep_search_query"
          };
        }
        return {
          lane: "T2",
          queryText,
          topic: extractShortTopic(queryText),
          reason: "explicit_deep_search"
        };
      }

      const compactMatch = EXPLICIT_COMPACT_RE.exec(candidateText);
      if (compactMatch !== null) {
        const focus = (compactMatch[1] ?? "").trim();
        const queryText = focus || "总结今天群聊重点";
        return {
          lane: "T2",
          queryText,
          topic: extractShortTopic(focus || "群聊总结"),
          reason: "explicit_compact"
        };
      }

      // Stage A.4: Explicit /搜 -> T1 with searchFocus.
      const searchMatch = EXPLICIT_SEARCH_RE.exec(candidateText);
      if (searchMatch !== null) {
        const queryText = (searchMatch[1] ?? "").trim();
        if (!queryText) {
          return {
            lane: "REJECTED",
            replyText: "用法：/搜 关键词",
            reason: "empty_search_query"
          };
        }
        return {
          lane: "T1",
          queryText,
          searchFocus: true,
          reason: "explicit_search"
        };
      }
    }

    // Stage A.5: Non-addressed chatter is ignored with zero LLM calls.
    if (!options.isAddressed) {
      return {
        lane: "IGNORE",
        reason: "not_addressed"
      };
    }

    // Stage B: Addressed natural language heuristics.
    if (HEURISTIC_T3_RE.test(candidateText)) {
      const access = this.policy.canEnqueueT3({
        groupId: event.groupId,
        requesterKey: event.senderKey,
        requesterIsOwner: options.isOwner,
        isAddressed: true,
        nowSec: options.nowSec
      });
      if (access.allowed) {
        return {
          lane: "T3",
          prompt: candidateText,
          topic: extractShortTopic(candidateText),
          reason: "heuristic_t3"
        };
      }
      if (access.reason === "daily_call_cap") {
        return {
          lane: "REJECTED",
          replyText: access.userMessage ?? "今天整体调用额度用完了，明天再试试。",
          reason: access.reason
        };
      }
      return {
        lane: "T2",
        queryText: candidateText,
        topic: extractShortTopic(candidateText),
        reason: `downgraded_t3_to_t2:${access.reason}`
      };
    }

    if (HEURISTIC_T2_RE.test(candidateText)) {
      return {
        lane: "T2",
        queryText: candidateText,
        topic: extractShortTopic(candidateText),
        reason: "heuristic_t2"
      };
    }

    return {
      lane: "T1",
      queryText: candidateText,
      reason: "default_t1"
    };
  }

  public evaluateEscalation(
    escalation: EscalationRequest,
    input: {
      groupId: string;
      requesterKey: string;
      requesterIsOwner: boolean;
      nowSec: number;
    }
  ): {
    lane: "T2" | "T3" | "DENIED";
    topic: string;
    prompt: string;
    reason: string;
    userMessage?: string;
  } {
    const prompt = escalation.taskSummary.trim();
    const topic = extractShortTopic(prompt);

    if (escalation.suggestedTier === "T2") {
      return {
        lane: "T2",
        topic,
        prompt,
        reason: escalation.reason || "escalate_t2"
      };
    }

    const access = this.policy.canEnqueueT3({
      groupId: input.groupId,
      requesterKey: input.requesterKey,
      requesterIsOwner: input.requesterIsOwner,
      isAddressed: true,
      nowSec: input.nowSec
    });

    if (access.allowed) {
      return {
        lane: "T3",
        topic,
        prompt,
        reason: escalation.reason || "escalate_t3"
      };
    }

    if (STAGE_C_DOWNGRADE_REASONS.has(access.reason)) {
      return {
        lane: "T2",
        topic,
        prompt,
        reason: `downgraded_t3_to_t2:${access.reason}`,
        ...(access.userMessage !== undefined ? { userMessage: access.userMessage } : {})
      };
    }

    return {
      lane: "DENIED",
      topic,
      prompt,
      reason: access.reason,
      ...(access.userMessage !== undefined ? { userMessage: access.userMessage } : {})
    };
  }
}
