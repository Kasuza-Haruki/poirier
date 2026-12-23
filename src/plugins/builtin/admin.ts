/**
 * Owner-only admin commands: /暂停, /恢复, /状态.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { stripQuoteBlock } from "../../llm/text.js";
import { type PluginContext, type PluginManifest, textReply } from "../types.js";
import { OWNER_ONLY_REPLY, verifyOwner } from "./owner.js";

const ADMIN_COMMANDS = new Set(["/暂停", "/恢复", "/状态"]);

function parseAdminCommand(content: string): string | null {
  const text = stripQuoteBlock(content);
  if (!text) {
    return null;
  }
  const token = text.split(/\s+/, 1)[0] ?? "";
  return ADMIN_COMMANDS.has(token) ? token : null;
}

export function createAdminPlugin(): PluginManifest {
  return {
    name: "admin",
    command: "/状态",
    usage: "/暂停 /恢复 /状态",
    description: "主人控制",
    lane: "T0",
    adminOnly: true,
    order: 5,
    reservedAliases: ["暂停", "恢复", "状态", "admin"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && parseAdminCommand(event.content) !== null;
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const cmd = parseAdminCommand(event.content);
      if (cmd === null) {
        return null;
      }
      if (!(await verifyOwner(event, ctx))) {
        return textReply(OWNER_ONLY_REPLY);
      }
      if (cmd === "/暂停") {
        ctx.control.setPaused(true);
        return textReply("已暂停自动回复。");
      }
      if (cmd === "/恢复") {
        ctx.control.setPaused(false);
        return textReply("已恢复自动回复。");
      }
      const status = ctx.gateway.status();
      const breakerOpen = status.breaker.open;
      const state = ctx.control.paused ? "已暂停" : "运行中";
      return textReply(
        `状态：${state} | 已发送 ${status.sent} 条 | 失败 ${status.failed} 条 | 熔断：${breakerOpen ? "开启" : "关闭"}`
      );
    }
  };
}
