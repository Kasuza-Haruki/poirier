/**
 * Owner-only T0 control plugin for proactive group interjection:
 * /插话 on|off|status
 */

import type { DriverEvent } from "../../driver/contract.js";
import { stripQuoteBlock } from "../../llm/text.js";
import type { ProactiveController } from "../../router/proactive.js";
import { type PluginContext, type PluginManifest, textReply } from "../types.js";
import { OWNER_ONLY_REPLY, verifyOwner } from "./owner.js";

type ProactiveControlCommand = "on" | "off" | "status";

const PROACTIVE_CMD_RE = /^\/插话\s+(on|off|status)$/i;

function parseProactiveCommand(content: string): ProactiveControlCommand | null {
  const text = stripQuoteBlock(content);
  const match = PROACTIVE_CMD_RE.exec(text);
  if (match === null) {
    return null;
  }
  const sub = (match[1] ?? "").toLowerCase();
  if (sub === "on" || sub === "off") {
    return sub;
  }
  return "status";
}

export interface ProactiveControlPluginDeps {
  proactiveController: ProactiveController;
}

export function createProactiveControlPlugin(
  deps: ProactiveControlPluginDeps
): PluginManifest {
  return {
    name: "proactive-control",
    command: "/插话",
    usage: "/插话 on|off|status",
    description: "开关或查看本群主动插话状态",
    lane: "T0",
    showInHelp: true,
    order: 9,
    reservedAliases: ["插话"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && parseProactiveCommand(event.content) !== null;
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const cmd = parseProactiveCommand(event.content);
      if (cmd === null) {
        return null;
      }
      if (!(await verifyOwner(event, ctx))) {
        return textReply(OWNER_ONLY_REPLY);
      }

      const groupId = event.groupId;
      const now = ctx.nowSec();
      const controller = deps.proactiveController;

      if (cmd === "on") {
        controller.setGroupEnabled(groupId, true, now);
        return textReply("已开启本群主动插话。");
      }
      if (cmd === "off") {
        controller.setGroupEnabled(groupId, false, now);
        return textReply("已关闭本群主动插话。");
      }

      const status = controller.getGroupStatus(groupId, now);
      const enabledLabel = status.enabled ? "开启" : "关闭";
      const cooldownLabel =
        status.cooldownRemainingSec > 0 ? `${status.cooldownRemainingSec} 秒` : "就绪";
      return textReply(
        `本群主动插话：${enabledLabel}\n今日已插话：${status.dailyCount}/${status.dailyCap}\n连续未获回应：${status.consecutiveUnanswered}\n冷却：${cooldownLabel}`
      );
    }
  };
}
