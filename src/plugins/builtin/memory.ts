/**
 * Owner-only long-term memory commands: /记住, /记忆, /忘掉.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { splitGraphemes, stripQuoteBlock } from "../../llm/text.js";
import { type PluginContext, type PluginManifest, textReply } from "../types.js";
import { OWNER_ONLY_REPLY, verifyOwner } from "./owner.js";
import { containsSensitive } from "./sensitive.js";

export const MEMORY_MAX_LEN = 120;
export const MEMORY_MAX_PER_GROUP = 60;

const MEMORY_COMMANDS = ["/记住", "/记忆", "/忘掉"] as const;

function parseMemoryCommand(content: string): { cmd: string; arg: string } | null {
  const text = stripQuoteBlock(content);
  if (!text) {
    return null;
  }
  for (const cmd of MEMORY_COMMANDS) {
    if (text === cmd) {
      return { cmd, arg: "" };
    }
    if (text.startsWith(cmd) && /\s/.test(text[cmd.length] ?? "")) {
      return { cmd, arg: text.slice(cmd.length).trim() };
    }
  }
  return null;
}

export function createMemoryPlugin(): PluginManifest {
  return {
    name: "memory",
    command: "/记住",
    usage: "/记住 事实",
    description: "记住或查看群里的长期记忆",
    lane: "T0",
    adminOnly: true,
    showInHelp: false,
    order: 35,
    reservedAliases: ["记住", "记忆", "忘掉", "memory"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && parseMemoryCommand(event.content) !== null;
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const parsed = parseMemoryCommand(event.content);
      if (parsed === null) {
        return null;
      }
      if (!(await verifyOwner(event, ctx))) {
        return textReply(OWNER_ONLY_REPLY);
      }

      const { cmd, arg } = parsed;
      const groupId = event.groupId;
      const now = ctx.nowSec();

      if (cmd === "/记住") {
        if (!arg) {
          return textReply(`用法：/记住 事实（最多${MEMORY_MAX_LEN}字）`);
        }
        if (splitGraphemes(arg).length > MEMORY_MAX_LEN) {
          return textReply(`太长了，最多记住${MEMORY_MAX_LEN}个字。`);
        }
        if (containsSensitive(arg)) {
          return textReply("这个内容不适合记下来。");
        }
        const existing = ctx.memoryRepo.listCoreMemories(groupId, MEMORY_MAX_PER_GROUP, now);
        if (existing.length >= MEMORY_MAX_PER_GROUP) {
          return textReply(
            `群里最多记住${MEMORY_MAX_PER_GROUP}条长期记忆，先用 /忘掉 删掉旧的吧。`
          );
        }
        ctx.memoryRepo.addOwnerMemory(groupId, event.senderKey, arg, now, "fact");
        return textReply(`记住了：${arg}`);
      }

      if (cmd === "/记忆") {
        const memories = ctx.memoryRepo.listCoreMemories(groupId, MEMORY_MAX_PER_GROUP, now);
        if (memories.length === 0) {
          return textReply("目前还没记住什么长期记忆，发 /记住 内容 来让我记。");
        }
        const lines = memories.map((item, idx) => `${idx + 1}. ${item.content}`);
        return textReply(lines.join("\n"));
      }

      if (cmd === "/忘掉") {
        if (!arg) {
          return textReply("用法：/忘掉 编号或关键词");
        }
        const deleted = ctx.memoryRepo.forgetOwnerMemory(
          groupId,
          arg,
          event.senderKey,
          ctx.nowSec()
        );
        return textReply(deleted ? "忘掉了" : "没找到这条记忆");
      }

      return null;
    }
  };
}
