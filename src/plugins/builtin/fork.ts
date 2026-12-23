/**
 * @群友 /x [理由] and /forkrank plugins with renderer card support and plain-text fallback.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { formatTs, stripQuoteBlock, truncateGraphemes } from "../../llm/text.js";
import { type PluginContext, type PluginManifest, imageReply, textReply } from "../types.js";

const SPLIT_RE = /[\s\u2005]+/;
const MANUAL_MENTION_RE = /^@([^\s\u2005/]+)[\u2005\s]+/;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47]);
const JPEG_MAGIC = Buffer.from([0xff, 0xd8, 0xff]);

export const MAX_REASON_CHARS = 20;

export interface ParsedX {
  isX: boolean;
  target: string | null;
  structured: boolean;
  reason: string;
}

function toBotNameSet(botNames: string | readonly string[]): Set<string> {
  const names = typeof botNames === "string" ? [botNames] : botNames;
  const out = new Set<string>();
  for (const name of names) {
    const cleaned = name.trim().toLowerCase();
    if (cleaned) {
      out.add(cleaned);
    }
  }
  return out;
}

export function parseXCommand(
  body: string,
  mentions: readonly string[],
  botNames: string | readonly string[]
): ParsedX {
  const namesLower = toBotNameSet(botNames);
  const text = stripQuoteBlock(body);
  const tokens = text
    .trim()
    .split(SPLIT_RE)
    .filter((token) => token.length > 0);
  const stripped = [...tokens];
  while (stripped.length > 0 && stripped[0]?.startsWith("@")) {
    stripped.shift();
  }

  if (stripped[0] !== "/x") {
    return { isX: false, target: null, structured: false, reason: "" };
  }
  const reasonTokens = stripped.slice(1);

  let target: string | null = null;
  let structured = false;
  const cleanMentions = mentions
    .map((m) => m.replace(/^@+/, "").trim())
    .filter((m) => m.length > 0 && !namesLower.has(m.toLowerCase()) && m !== "所有人");

  if (cleanMentions.length > 0) {
    target = cleanMentions[0] ?? null;
    structured = target !== null;
  } else {
    const m = MANUAL_MENTION_RE.exec(text.trim());
    if (m?.[1]) {
      target = m[1];
    }
  }

  return {
    isX: true,
    target,
    structured,
    reason: reasonTokens.join(" ").trim()
  };
}

function getBotNames(ctx: PluginContext): string[] {
  return [ctx.config.bot.name, ...ctx.config.bot.mention_names];
}

function toAvatarDataUri(png: Buffer | undefined): string {
  if (!png || png.length === 0) {
    return "";
  }
  let mime = "image/png";
  if (png.length >= 4 && png.subarray(0, 4).equals(PNG_MAGIC)) {
    mime = "image/png";
  } else if (png.length >= 3 && png.subarray(0, 3).equals(JPEG_MAGIC)) {
    mime = "image/jpeg";
  }
  return `data:${mime};base64,${png.toString("base64")}`;
}

export function createForkPlugin(): PluginManifest {
  return {
    name: "fork",
    command: "@群友 /x",
    usage: "@群友 /x",
    description: "送他一张「叉出去」",
    lane: "T0",
    order: 40,
    reservedAliases: ["x", "fork"],

    match(event: DriverEvent, ctx: PluginContext) {
      if (event.kind !== "text") {
        return false;
      }
      return parseXCommand(event.content, event.mentions, getBotNames(ctx)).isX;
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const botNames = getBotNames(ctx);
      const botNamesLower = toBotNameSet(botNames);
      const parsed = parseXCommand(event.content, event.mentions, botNames);
      if (!parsed.isX) {
        return null;
      }

      const target = parsed.target;
      if (!target) {
        return textReply("要叉谁？@一下群友，比如 @张三 /x 理由");
      }
      if (target === "所有人") {
        return textReply("不能叉所有人。");
      }
      if (botNamesLower.has(target.toLowerCase())) {
        return textReply("不能叉机器人自己。");
      }
      if (target === event.senderName) {
        return textReply("不能叉自己哦。");
      }

      const groupId = event.groupId;
      if (!parsed.structured) {
        const known = ctx.messagesRepo.knownMembers(groupId);
        if (!known.has(target)) {
          return textReply("没找到这位群友。");
        }
      }

      const now = ctx.nowSec();
      const forkCfg = ctx.config.fork;
      const fromKey = event.senderKey;

      const lastPair = ctx.messagesRepo.lastForkPair(groupId, fromKey, target);
      if (lastPair !== null && now - lastPair < forkCfg.pair_cooldown_sec) {
        return null;
      }
      const lastUser = ctx.messagesRepo.lastForkByUser(groupId, fromKey);
      if (lastUser !== null && now - lastUser < forkCfg.user_cooldown_sec) {
        return null;
      }
      const lastGroup = ctx.messagesRepo.lastForkInGroup(groupId);
      if (lastGroup !== null && now - lastGroup < forkCfg.group_cooldown_sec) {
        return null;
      }

      const reason = truncateGraphemes(parsed.reason, MAX_REASON_CHARS);
      ctx.messagesRepo.addForkEvent(
        groupId,
        fromKey,
        event.senderName,
        target,
        target,
        reason,
        now
      );

      let avatarPng: Buffer | undefined;
      const avatarSig = ctx.control.getAvatarSig(groupId, target);
      try {
        const avatarRes = await ctx.adapter.getAvatar({
          groupId,
          displayName: target,
          avatarSig
        });
        if (avatarRes.ok && avatarRes.png) {
          avatarPng = avatarRes.png;
        }
      } catch {
        avatarPng = undefined;
      }

      if (ctx.renderer) {
        const payload: Record<string, unknown> = {
          target_name: target,
          reason,
          from_name: event.senderName,
          avatar_data_uri: toAvatarDataUri(avatarPng),
          bot_name: ctx.config.bot.name
        };
        const png = await ctx.renderer.render("fork", payload, {
          groupId,
          userKey: fromKey
        });
        return imageReply(png);
      }

      return textReply(
        reason
          ? `${event.senderName} 把 @${target} 叉出去了（理由：${reason}）`
          : `${event.senderName} 把 @${target} 叉出去了！`
      );
    }
  };
}

function isForkRankCommand(content: string): boolean {
  const text = stripQuoteBlock(content);
  if (text === "/forkrank") {
    return true;
  }
  return text.startsWith("/forkrank") && /\s/.test(text[9] ?? "");
}

export function createForkRankPlugin(): PluginManifest {
  return {
    name: "forkrank",
    command: "/forkrank",
    usage: "/forkrank",
    description: "看看谁被叉得最多",
    lane: "T0",
    order: 50,
    reservedAliases: ["forkrank"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && isForkRankCommand(event.content);
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const groupId = event.groupId;
      const tz = ctx.config.limits.timezone;
      const rank = ctx.messagesRepo.forkRank(groupId, 10);
      if (rank.length === 0) {
        return textReply("本群还没人上过榜。");
      }

      const entries = rank.map((item, idx) => ({
        rank: idx + 1,
        name: item.toName,
        count: item.count,
        last_time: formatTs(item.lastTs, tz)
      }));
      const groupName = event.groupName || groupId;

      if (ctx.renderer) {
        const png = await ctx.renderer.render(
          "forkrank",
          {
            group_name: groupName,
            entries,
            bot_name: ctx.config.bot.name
          },
          {
            groupId,
            userKey: event.senderKey
          }
        );
        return imageReply(png);
      }

      const lines = [
        `${groupName} 叉榜`,
        ...entries.map((entry) => `${entry.rank}. ${entry.name} - ${entry.count}次（最近 ${entry.last_time}）`)
      ];
      return textReply(lines.join("\n"));
    }
  };
}
