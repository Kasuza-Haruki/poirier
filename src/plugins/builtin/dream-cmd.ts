/**
 * Owner-only T0 command plugin: /dream status|run|pending|approve|reject|undo.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { stripQuoteBlock } from "../../llm/text.js";
import type { NightlyDreamer } from "../../memory/dreamer.js";
import { type PluginContext, type PluginManifest, textReply } from "../types.js";
import { OWNER_ONLY_REPLY, verifyOwner } from "./owner.js";

const DREAM_USAGE = "用法：/dream status | run | pending | approve <id> | reject <id> | undo <run_id>";

function parseDreamCommand(content: string): { sub: string; arg: string } | null {
  const text = stripQuoteBlock(content);
  if (!text) {
    return null;
  }
  if (text === "/dream") {
    return { sub: "status", arg: "" };
  }
  if (!text.startsWith("/dream") || !/\s/.test(text[6] ?? "")) {
    return null;
  }
  const rest = text.slice(6).trim();
  if (!rest) {
    return { sub: "status", arg: "" };
  }
  const spaceIdx = rest.search(/\s/);
  if (spaceIdx === -1) {
    return { sub: rest.toLowerCase(), arg: "" };
  }
  return {
    sub: rest.slice(0, spaceIdx).toLowerCase(),
    arg: rest.slice(spaceIdx).trim()
  };
}

function parsePositiveInt(raw: string): number | null {
  if (!/^\d+$/.test(raw)) {
    return null;
  }
  const value = Number.parseInt(raw, 10);
  return Number.isSafeInteger(value) && value > 0 ? value : null;
}

export function createDreamPlugin(dreamer: NightlyDreamer): PluginManifest {
  return {
    name: "dream",
    command: "/dream",
    usage: "/dream status|run|pending|approve <id>|reject <id>|undo <run_id>",
    description: "夜间记忆整理管理",
    lane: "T0",
    adminOnly: true,
    showInHelp: false,
    order: 36,
    reservedAliases: ["dream"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && parseDreamCommand(event.content) !== null;
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const parsed = parseDreamCommand(event.content);
      if (parsed === null) {
        return null;
      }
      if (!(await verifyOwner(event, ctx))) {
        return textReply(OWNER_ONLY_REPLY);
      }

      const groupId = event.groupId;
      const now = ctx.nowSec();
      const { sub, arg } = parsed;

      if (sub === "status") {
        const status = dreamer.getStatus(groupId, now);
        const latest = status.latestRun
          ? `#${status.latestRun.id} (${status.latestRun.run_date}, ${status.latestRun.status})`
          : "无";
        const running = status.runningRun ? `运行中 #${status.runningRun.id}` : "空闲";
        return textReply(
          `dream 状态：${running} | 最近运行：${latest} | core ${status.activeCoreCount} | topic ${status.activeTopicCount} | 待审核 ${status.pendingCount} | 有效墓碑 ${status.activeTombstoneCount}`
        );
      }

      if (sub === "run") {
        const res = await dreamer.runDream(groupId, now, { force: true });
        if (res.skipped) {
          return textReply(`已跳过 dream：${res.reason ?? res.gate ?? "gate_blocked"}`);
        }
        if (!res.ok) {
          return textReply(`dream 失败 (#${res.runId ?? "-"}): ${res.error ?? "unknown_error"}`);
        }
        const s = res.stats;
        return textReply(
          `dream 完成 #${res.runId} (${res.runDate}) | 新增 ${s.addedItems} 候选 ${s.addedCandidates} 冲突 ${s.pendingConflicts} 晋升 ${s.promotedItems} 更新 ${s.updatedItems} 取代 ${s.supersededItems} 清理 ${s.prunedItems} 别名 ${s.addedAliases}`
        );
      }

      if (sub === "pending") {
        const items = dreamer.listPending(groupId);
        if (items.length === 0) {
          return textReply("暂无待审核的记忆冲突。");
        }
        const lines = items.map((item) => `${item.id}. ${item.content}`);
        return textReply(lines.join("\n"));
      }

      if (sub === "approve") {
        const id = parsePositiveInt(arg);
        if (id === null) {
          return textReply("用法：/dream approve <id>");
        }
        const res = dreamer.approvePending(groupId, id, event.senderKey, now);
        if (!res.ok || !res.item) {
          return textReply(`未找到待审核记忆 #${id}`);
        }
        return textReply(`已批准 #${id} 并晋升为 core：${res.item.content}`);
      }

      if (sub === "reject") {
        const id = parsePositiveInt(arg);
        if (id === null) {
          return textReply("用法：/dream reject <id>");
        }
        const res = dreamer.rejectPending(groupId, id, event.senderKey, now);
        if (!res.ok) {
          return textReply(`未找到待审核记忆 #${id}`);
        }
        return textReply(`已拒绝 #${id} 并加入冷却墓碑。`);
      }

      if (sub === "undo") {
        const runId = parsePositiveInt(arg);
        if (runId === null) {
          return textReply("用法：/dream undo <run_id>");
        }
        const res = dreamer.undoRun(groupId, runId, event.senderKey, now);
        if (!res.ok) {
          return textReply(`无法回滚 #${runId}：${res.error ?? "unknown_error"}`);
        }
        return textReply(
          `已回滚 #${runId} | 恢复 ${res.restoredItems} 删除 ${res.deletedItems} 别名 ${res.revertedAliases} 墓碑 ${res.deletedTombstones} epoch失效 ${res.epochsInvalidated}`
        );
      }

      return textReply(DREAM_USAGE);
    }
  };
}
