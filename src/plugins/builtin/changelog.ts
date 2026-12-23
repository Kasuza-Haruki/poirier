/**
 * /更新日志: read changelog.yaml and render as card or plain-text fallback.
 */

import { existsSync, readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { parse as parseYaml } from "yaml";
import type { DriverEvent } from "../../driver/contract.js";
import { stripQuoteBlock } from "../../llm/text.js";
import { type PluginContext, type PluginManifest, imageReply, textReply } from "../types.js";

export interface ChangelogVersion {
  version: string;
  date: string;
  title: string;
  changes: string[];
}

export const DEFAULT_CHANGELOG_PATH = resolve(
  dirname(fileURLToPath(import.meta.url)),
  "../../../changelog.yaml"
);

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

export function loadChangelogVersions(changelogPath: string): ChangelogVersion[] {
  if (!existsSync(changelogPath)) {
    return [];
  }
  let parsed: unknown;
  try {
    parsed = parseYaml(readFileSync(changelogPath, "utf8"));
  } catch {
    return [];
  }
  const versions = isPlainRecord(parsed) ? parsed["versions"] : parsed;
  if (!Array.isArray(versions)) {
    return [];
  }
  const out: ChangelogVersion[] = [];
  for (const item of versions) {
    if (!isPlainRecord(item)) {
      continue;
    }
    const rawChanges = item["changes"] ?? item["items"] ?? [];
    const changes =
      typeof rawChanges === "string"
        ? [rawChanges]
        : Array.isArray(rawChanges)
          ? rawChanges.map((c) => String(c))
          : [];
    out.push({
      version: String(item["version"] ?? ""),
      date: String(item["date"] ?? ""),
      title: String(item["title"] ?? ""),
      changes
    });
  }
  return out;
}

function isChangelogCommand(content: string): boolean {
  const text = stripQuoteBlock(content);
  if (text === "/更新日志") {
    return true;
  }
  return text.startsWith("/更新日志") && /\s/.test(text[5] ?? "");
}

function formatChangelogFallback(versions: ChangelogVersion[]): string {
  const blocks: string[] = [];
  for (const entry of versions) {
    const label = entry.version ? `v${entry.version}` : "未命名版本";
    const meta = [label, entry.date ? `(${entry.date})` : "", entry.title]
      .filter(Boolean)
      .join(" ");
    if (entry.changes.length === 0) {
      blocks.push(meta);
    } else {
      blocks.push([meta, ...entry.changes.map((c) => `- ${c}`)].join("\n"));
    }
  }
  return blocks.join("\n\n");
}

export function createChangelogPlugin(changelogPath?: string): PluginManifest {
  const resolvedPath = changelogPath ? resolve(changelogPath) : DEFAULT_CHANGELOG_PATH;
  return {
    name: "changelog",
    command: "/更新日志",
    usage: "/更新日志",
    description: "看看又整了什么活",
    lane: "T0",
    order: 60,
    reservedAliases: ["更新日志", "changelog"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && isChangelogCommand(event.content);
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const versions = loadChangelogVersions(resolvedPath);
      if (versions.length === 0) {
        return textReply("暂时还没有更新记录。");
      }
      if (ctx.renderer) {
        const png = await ctx.renderer.render(
          "changelog",
          {
            versions,
            bot_name: ctx.config.bot.name
          },
          {
            groupId: event.groupId,
            userKey: event.senderKey
          }
        );
        return imageReply(png);
      }
      return textReply(formatChangelogFallback(versions));
    }
  };
}
