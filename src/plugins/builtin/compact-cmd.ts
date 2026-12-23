/**
 * /compact command metadata manifest (lane T2 so /help lists it while T0 ignores it)
 * and execution helper delegating to GroupCompactor.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { stripQuoteBlock } from "../../llm/text.js";
import type { GroupCompactor } from "../../memory/compactor.js";
import {
  type PluginContext,
  type PluginManifest,
  type PluginReply,
  imageReply,
  textReply
} from "../types.js";

const EMPTY_WINDOW_REPLY = "最近 24 小时群里还没人说话。";
const COMPACT_WINDOW_SEC = 86_400;

function isCompactCommand(content: string): boolean {
  const text = stripQuoteBlock(content);
  if (text === "/compact") {
    return true;
  }
  return text.startsWith("/compact") && /\s/.test(text[8] ?? "");
}

export async function runCompactCommand(
  compactor: Pick<GroupCompactor, "buildCompactCard">,
  event: DriverEvent,
  nowSec: number
): Promise<PluginReply> {
  const ts = Math.trunc(nowSec);
  const png = await compactor.buildCompactCard({
    groupId: event.groupId,
    groupName: event.groupName || event.groupId,
    startTs: ts - COMPACT_WINDOW_SEC,
    endTs: ts,
    nowSec: ts,
    titleLabel: "",
    useCache: true,
    userKey: ""
  });
  if (png === null) {
    return textReply(EMPTY_WINDOW_REPLY);
  }
  return imageReply(png);
}

export function createCompactPlugin(
  compactor?: Pick<GroupCompactor, "buildCompactCard">
): PluginManifest {
  return {
    name: "compact",
    command: "/compact",
    usage: "/compact",
    description: "看最近 24 小时的群聊小报",
    lane: "T2",
    showInHelp: true,
    order: 30,
    reservedAliases: ["compact"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && isCompactCommand(event.content);
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      if (compactor === undefined) {
        return null;
      }
      return runCompactCommand(compactor, event, ctx.nowSec());
    }
  };
}
