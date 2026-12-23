/**
 * /help: dynamically list all registered non-admin help plugins.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { stripQuoteBlock } from "../../llm/text.js";
import {
  type PluginContext,
  type PluginManifest,
  type PluginRegistry,
  imageReply,
  textReply
} from "../types.js";

export interface HelpPayloadItem {
  index: string;
  usage: string;
  description: string;
  name: string;
}

export interface HelpPayload {
  title: string;
  subtitle: string;
  bot_name: string;
  items: HelpPayloadItem[];
}

export function buildHelpPayload(registry: PluginRegistry, botName = "pear"): HelpPayload {
  const plugins = registry.helpPlugins();
  const items: HelpPayloadItem[] = plugins.map((plugin, idx) => ({
    index: String(idx + 1).padStart(2, "0"),
    usage: plugin.usage,
    description: plugin.description,
    name: plugin.name
  }));
  return {
    title: "群聊指令指南",
    subtitle: `本群可用 · ${items.length} 条指令`,
    bot_name: botName,
    items
  };
}

function isHelpCommand(content: string): boolean {
  const text = stripQuoteBlock(content);
  if (text === "/help") {
    return true;
  }
  return text.startsWith("/help") && /\s/.test(text[5] ?? "");
}

function formatHelpFallback(payload: HelpPayload): string {
  const lines = [`${payload.title}（${payload.subtitle}）`];
  for (const item of payload.items) {
    lines.push(`${item.index}. ${item.usage} - ${item.description}`);
  }
  return lines.join("\n");
}

export function createHelpPlugin(): PluginManifest {
  return {
    name: "help",
    command: "/help",
    usage: "/help",
    description: "查看本群玩法",
    lane: "T0",
    order: 70,
    reservedAliases: ["help"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && isHelpCommand(event.content);
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const payload = buildHelpPayload(ctx.registry, ctx.config.bot.name);
      if (ctx.renderer) {
        const png = await ctx.renderer.render(
          "help",
          payload as unknown as Record<string, unknown>,
          {
            groupId: event.groupId,
            userKey: event.senderKey
          }
        );
        return imageReply(png);
      }
      return textReply(formatHelpFallback(payload));
    }
  };
}
