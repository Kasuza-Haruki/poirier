import type { AgentTool, AgentToolResult } from "@earendil-works/pi-agent-core";
import type { ImageContent, TextContent } from "@earendil-works/pi-ai";
import { formatTs, sanitizeUntrusted, splitGraphemes } from "../llm/text.js";
import type { WebSearchService } from "../mcp/web-search.js";
import { containsSensitive } from "../plugins/builtin/sensitive.js";
import type { SkillRegistry } from "../skills/loader.js";
import type { SqliteDatabase } from "../store/db.js";
import type { MediaRepo } from "../store/media-repo.js";
import type { MemoryItemRecord, MemoryRepo } from "../store/memory-repo.js";
import type { MessagesRepo } from "../store/messages-repo.js";
import { MemberRoster } from "../store/roster.js";
import { hashMemoryText, tokenizeText } from "../store/tokenizer.js";
import { prepareImageForModel, type CropRegion } from "../vision/prepare.js";

/**
 * Canonical 10-tool array in strict alphabetical order.
 * NEVER mutate, reorder, or conditionally omit entries between turns: DeepSeek prefix
 * caching requires byte-identical tool declarations across the entire epoch.
 */
export const CANONICAL_TOOL_NAMES = [
  "escalate_task",
  "get_group_stats",
  "inspect_image",
  "memory_propose",
  "memory_read",
  "memory_search",
  "mention_member",
  "read_skill",
  "search_group_history",
  "web_search"
] as const;

export type CanonicalToolName = (typeof CANONICAL_TOOL_NAMES)[number];

export interface EscalationRequest {
  taskSummary: string;
  suggestedTier: "T2" | "T3";
  reason: string;
}

export interface InspectedImageRecord {
  msgId: number;
  mediaId: number;
  filePath: string;
  detail: "high" | "low";
  region?: CropRegion | undefined;
  dataUrl: string;
  isPlaceholder: boolean;
}

export interface TurnToolState {
  groupId: string;
  userKey: string;
  nowSec: number;
  escalation: EscalationRequest | null;
  mentions: string[];
  inspectedImages: InspectedImageRecord[];
  imageDetails: Map<string, "high" | "low">;
  proposedMemoryIds: number[];
}

export interface CanonicalToolDeps {
  db: SqliteDatabase;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  mediaRepo: MediaRepo;
  skillRegistry?: SkillRegistry | undefined;
  webSearchService: WebSearchService;
  timezone?: string | undefined;
  maxImageBytes?: number | undefined;
  maxBodyBytes?: number | undefined;
}

const MAX_PROPOSED_MEMORY_GRAPHEMES = 200;
const FORBIDDEN_MENTION_TARGETS = new Set<string>([
  "所有人",
  "all",
  "everyone",
  "群成员",
  "未知"
]);

export function createTurnToolState(
  groupId: string,
  userKey: string,
  nowSec: number
): TurnToolState {
  return {
    groupId,
    userKey,
    nowSec: Math.trunc(nowSec),
    escalation: null,
    mentions: [],
    inspectedImages: [],
    imageDetails: new Map<string, "high" | "low">(),
    proposedMemoryIds: []
  };
}

/** Assert that a tool array matches CANONICAL_TOOL_NAMES verbatim and in order. */
export function assertCanonicalToolOrder(tools: readonly { name: string }[]): void {
  if (tools.length !== CANONICAL_TOOL_NAMES.length) {
    throw new Error(
      `Canonical tool count mismatch: expected ${CANONICAL_TOOL_NAMES.length}, got ${tools.length}`
    );
  }
  for (let i = 0; i < CANONICAL_TOOL_NAMES.length; i += 1) {
    const expected = CANONICAL_TOOL_NAMES[i];
    const actual = tools[i]?.name;
    if (actual !== expected) {
      throw new Error(
        `Canonical tool order mismatch at index ${i}: expected '${expected}', got '${String(actual)}'`
      );
    }
  }
}

function textResult(text: string, details: Record<string, unknown> = {}, isError = false): AgentToolResult<Record<string, unknown>> {
  const result: AgentToolResult<Record<string, unknown>> = {
    content: [{ type: "text", text } satisfies TextContent],
    details
  };
  if (isError) {
    result.isError = true;
  }
  return result;
}

function asRecord(value: unknown): Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {};
}

function asNonEmptyString(value: unknown): string {
  return typeof value === "string" ? value.trim() : "";
}

function asIntInRange(value: unknown, fallback: number, min: number, max: number): number {
  if (typeof value !== "number" || !Number.isFinite(value)) {
    return fallback;
  }
  return Math.max(min, Math.min(max, Math.trunc(value)));
}

function parseCropRegion(raw: unknown): CropRegion | undefined {
  if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
    return undefined;
  }
  const rec = raw as Record<string, unknown>;
  const x = rec.x;
  const y = rec.y;
  const width = rec.width;
  const height = rec.height;
  if (
    typeof x !== "number" ||
    typeof y !== "number" ||
    typeof width !== "number" ||
    typeof height !== "number" ||
    !Number.isFinite(x) ||
    !Number.isFinite(y) ||
    !Number.isFinite(width) ||
    !Number.isFinite(height) ||
    width <= 0 ||
    height <= 0
  ) {
    return undefined;
  }
  return { x, y, width, height };
}

interface RawMemoryRow {
  id: number;
  group_id: string;
  trust_tier: string;
  scope: string;
  status: string;
  kind: string;
  entity_key: string | null;
  content: string;
  normalized_hash: string;
  tokens: string;
  entity_tokens: string;
  confidence: number;
  owner_user_id: string | null;
  source_legacy_id: number | null;
  evidence_msg_ids_json: string;
  dream_run_id: number | null;
  superseded_by: number | null;
  hit_count: number;
  last_used_at: number | null;
  created_at: number;
  updated_at: number;
  expires_at: number | null;
}

function formatMemoryLine(item: Pick<MemoryItemRecord, "id" | "scope" | "trustTier" | "kind" | "content">): string {
  return `- [id=${item.id} scope=${item.scope} tier=${item.trustTier} kind=${item.kind}] ${sanitizeUntrusted(item.content)}`;
}

/**
 * Create the canonical 10-tool array bound to `deps` and mutable per-turn `turnState`.
 * Tools are ALWAYS registered in strict alphabetical order matching `CANONICAL_TOOL_NAMES`.
 */
export function createCanonicalTools(
  deps: CanonicalToolDeps,
  turnState: TurnToolState
): AgentTool<any>[] {
  const tz = deps.timezone ?? "Asia/Shanghai";

  const escalateTaskTool: AgentTool<any> = {
    name: "escalate_task",
    label: "Escalate Task",
    description:
      "当任务需要深度分析、多步推理、代码生成或长时后台执行时，请求升级到更高算力档位（T2 或 T3）。",
    parameters: {
      type: "object",
      properties: {
        task_summary: { type: "string", description: "需要升级的任务摘要" },
        suggested_tier: {
          type: "string",
          enum: ["T2", "T3"],
          description: "建议升级的档位：T2（深度分析）或 T3（重型后台任务）"
        },
        reason: { type: "string", description: "升级原因" }
      },
      required: ["task_summary", "suggested_tier", "reason"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const taskSummary = asNonEmptyString(params.task_summary);
      const reason = asNonEmptyString(params.reason);
      const suggestedTier = params.suggested_tier;
      if (!taskSummary || !reason || (suggestedTier !== "T2" && suggestedTier !== "T3")) {
        return textResult("参数无效：需要非空 task_summary、reason 和 suggested_tier(T2/T3)。", {}, true);
      }
      turnState.escalation = { taskSummary, suggestedTier, reason };
      return textResult(
        `已记录升级请求（目标档位 ${suggestedTier}）：${sanitizeUntrusted(taskSummary)}`,
        { escalation: turnState.escalation }
      );
    }
  };

  const getGroupStatsTool: AgentTool<any> = {
    name: "get_group_stats",
    label: "Get Group Stats",
    description: "统计当前群近期活跃消息数、活跃发言者排行和分叉排行。",
    parameters: {
      type: "object",
      properties: {
        hours: {
          type: "integer",
          minimum: 1,
          maximum: 168,
          description: "统计最近多少小时，默认 24"
        }
      },
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const hours = asIntInRange(params.hours, 24, 1, 168);
      const sinceTs = turnState.nowSec - hours * 3600;
      const total = deps.messagesRepo.countMessagesSince(turnState.groupId, sinceTs, {
        excludeSelf: true,
        excludeCommands: true
      });
      const recent = deps.messagesRepo.getRecentMessages(turnState.groupId, 500, {
        includeSelf: false
      });
      const roster = deps.memoryRepo.getRoster(turnState.groupId, turnState.nowSec);
      const speakerCounts = new Map<string, number>();
      for (const msg of recent) {
        if (msg.ts < sinceTs || msg.kind === "system") {
          continue;
        }
        const resolved = roster.resolveDisplayName(msg.senderName, turnState.groupId) ?? msg.senderName;
        const safeName = sanitizeUntrusted(resolved);
        speakerCounts.set(safeName, (speakerCounts.get(safeName) ?? 0) + 1);
      }
      const topSpeakers = [...speakerCounts.entries()]
        .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
        .slice(0, 5)
        .map(([name, count]) => `${name}(${count}条)`);
      const forks = deps.messagesRepo
        .forkRank(turnState.groupId, 5)
        .map((entry) => `${sanitizeUntrusted(entry.toName)}(${entry.count}次)`);

      const lines = [
        `最近 ${hours} 小时非指令消息：${total} 条`,
        topSpeakers.length > 0
          ? `发言活跃：${topSpeakers.join("、")}`
          : "发言活跃：暂无",
        forks.length > 0 ? `分叉排行：${forks.join("、")}` : "分叉排行：暂无"
      ];
      return textResult(lines.join("\n"), { hours, total, topSpeakers, forks });
    }
  };

  const inspectImageTool: AgentTool<any> = {
    name: "inspect_image",
    label: "Inspect Image",
    description:
      "读取当前群指定 msg_id 的图片并返回给视觉模型查看。可选 detail(high/low) 和归一化 region(0..1) 用于放大查看图中小字或局部区域。",
    parameters: {
      type: "object",
      properties: {
        msg_id: { type: "integer", description: "群消息 ID（如 [图 #123] 中的 123）" },
        detail: {
          type: "string",
          enum: ["high", "low"],
          description: "图片解析精度，默认 high"
        },
        region: {
          type: "object",
          description: "可选归一化裁剪区域（取值 0..1）",
          properties: {
            x: { type: "number" },
            y: { type: "number" },
            width: { type: "number" },
            height: { type: "number" }
          },
          required: ["x", "y", "width", "height"],
          additionalProperties: false
        }
      },
      required: ["msg_id"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const rawMsgId = params.msg_id;
      if (typeof rawMsgId !== "number" || !Number.isInteger(rawMsgId) || rawMsgId <= 0) {
        return textResult("参数无效：msg_id 必须是正整数。", {}, true);
      }
      const msgId = rawMsgId;
      const detail: "high" | "low" = params.detail === "low" ? "low" : "high";
      const region = params.region !== undefined ? parseCropRegion(params.region) : undefined;
      if (params.region !== undefined && region === undefined) {
        return textResult("参数无效：region 需要有效的 x、y、width、height 数字且宽高 > 0。", {}, true);
      }

      const asset = deps.mediaRepo.getByMsgId(turnState.groupId, msgId);
      if (asset === null) {
        return textResult(`未找到当前群消息 #${msgId} 对应的图片。`, { msgId }, true);
      }

      try {
        const prepareOpts: {
          detail: "high" | "low";
          region?: CropRegion;
          maxImageBytes?: number;
          maxBodyBytes?: number;
        } = { detail };
        if (region !== undefined) {
          prepareOpts.region = region;
        }
        if (deps.maxImageBytes !== undefined) {
          prepareOpts.maxImageBytes = deps.maxImageBytes;
        }
        if (deps.maxBodyBytes !== undefined) {
          prepareOpts.maxBodyBytes = deps.maxBodyBytes;
        }

        const prepared = await prepareImageForModel(asset.path, prepareOpts);
        const dataUrl = `data:${prepared.mimeType};base64,${prepared.base64}`;
        turnState.imageDetails.set(dataUrl, prepared.detail);
        turnState.inspectedImages.push({
          msgId,
          mediaId: asset.id,
          filePath: asset.path,
          detail: prepared.detail,
          region,
          dataUrl,
          isPlaceholder: prepared.isPlaceholder
        });

        const caption = prepared.isPlaceholder
          ? `消息 #${msgId} 的图片似乎是占位图或纯色模糊图（${prepared.width}x${prepared.height}, ${prepared.byteSize}B），请勿臆测内容，如实告诉群友没拿到原图。`
          : `已加载消息 #${msgId} 的图片（${prepared.width}x${prepared.height}, detail=${prepared.detail}${region ? `, crop=${region.x},${region.y},${region.width},${region.height}` : ""}）。`;

        const content: (TextContent | ImageContent)[] = [
          { type: "text", text: caption },
          { type: "image", data: prepared.base64, mimeType: prepared.mimeType }
        ];
        return {
          content,
          details: {
            msgId,
            mediaId: asset.id,
            width: prepared.width,
            height: prepared.height,
            byteSize: prepared.byteSize,
            detail: prepared.detail,
            isPlaceholder: prepared.isPlaceholder,
            region
          }
        };
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`图片 #${msgId} 加载失败：${sanitizeUntrusted(msg.slice(0, 120))}`, { msgId }, true);
      }
    }
  };

  const memoryProposeTool: AgentTool<any> = {
    name: "memory_propose",
    label: "Propose Candidate Memory",
    description:
      "将一条值得长期观察的群聊事实或偏好提议为候选记忆（candidate/topic）。不会直接写入核心记忆 Zone 1，也不覆盖群主删除过的墓碑记忆。",
    parameters: {
      type: "object",
      properties: {
        content: { type: "string", description: "简短客观的候选记忆内容" },
        kind: {
          type: "string",
          enum: ["fact", "preference", "event", "joke"],
          description: "记忆类别，默认 fact"
        },
        entity_key: { type: "string", description: "可选关联实体名称" }
      },
      required: ["content"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const content = asNonEmptyString(params.content);
      if (!content) {
        return textResult("候选记忆内容不能为空。", {}, true);
      }
      if (splitGraphemes(content).length > MAX_PROPOSED_MEMORY_GRAPHEMES) {
        return textResult(`候选记忆过长，请精简到 ${MAX_PROPOSED_MEMORY_GRAPHEMES} 字以内。`, {}, true);
      }
      if (containsSensitive(content)) {
        return textResult("候选记忆包含敏感内容，已拒绝记录。", {}, true);
      }

      const rawKind = params.kind;
      const kind =
        rawKind === "preference" || rawKind === "event" || rawKind === "joke"
          ? rawKind
          : "fact";
      const entityKey = asNonEmptyString(params.entity_key) || null;

      if (deps.memoryRepo.isTombstoned(turnState.groupId, content, turnState.nowSec, entityKey)) {
        return textResult("该记忆曾被删除或淘汰（处于墓碑冷却期），已拒绝重新添加。", { tombstoned: true }, true);
      }

      const normalizedHash = hashMemoryText(content);
      const existing = deps.db
        .prepare<[string, string], { id: number; scope: string; trust_tier: string }>(
          `SELECT id, scope, trust_tier FROM memory_items
           WHERE group_id = ? AND normalized_hash = ? AND status = 'active'
           LIMIT 1`
        )
        .get(turnState.groupId, normalizedHash);
      if (existing !== undefined) {
        return textResult(
          `相似记忆已存在（id=${existing.id}, scope=${existing.scope}），无需重复提议。`,
          { duplicateId: existing.id }
        );
      }

      const tokens = tokenizeText(content);
      const entityTokens = entityKey ? tokenizeText(entityKey) : "";
      const ts = Math.trunc(turnState.nowSec);

      const insertCandidate = deps.db.transaction((): number => {
        const info = deps.db
          .prepare(
            `INSERT INTO memory_items (
               group_id, trust_tier, scope, status, kind, entity_key, content,
               normalized_hash, tokens, entity_tokens, confidence, owner_user_id,
               source_legacy_id, evidence_msg_ids_json, created_at, updated_at, expires_at
             ) VALUES (
               ?, 'candidate', 'topic', 'active', ?, ?, ?,
               ?, ?, ?, 0.5, ?,
               NULL, '[]', ?, ?, NULL
             )`
          )
          .run(
            turnState.groupId,
            kind,
            entityKey,
            content,
            normalizedHash,
            tokens,
            entityTokens,
            turnState.userKey,
            ts,
            ts
          );
        const itemId = Number(info.lastInsertRowid);
        deps.db
          .prepare(
            `INSERT INTO memory_journal (
               group_id, memory_item_id, action, before_json, after_json, actor, reason, created_at
             ) VALUES (?, ?, 'candidate_propose', NULL, ?, ?, 'tool_memory_propose', ?)`
          )
          .run(
            turnState.groupId,
            itemId,
            JSON.stringify({
              id: itemId,
              trustTier: "candidate",
              scope: "topic",
              kind,
              entityKey,
              content
            }),
            turnState.userKey,
            ts
          );
        return itemId;
      });

      const itemId = insertCandidate();
      turnState.proposedMemoryIds.push(itemId);
      return textResult(
        `已记录候选记忆（id=${itemId}, scope=topic, tier=candidate），待夜间整理审核。`,
        { id: itemId, scope: "topic", trustTier: "candidate" }
      );
    }
  };

  const memoryReadTool: AgentTool<any> = {
    name: "memory_read",
    label: "Read Memories",
    description: "按 ID 读取当前群的活跃记忆详情。",
    parameters: {
      type: "object",
      properties: {
        ids: {
          type: "array",
          items: { type: "integer" },
          minItems: 1,
          maxItems: 10,
          description: "要读取的记忆 ID 列表"
        }
      },
      required: ["ids"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const rawIds = params.ids;
      if (!Array.isArray(rawIds) || rawIds.length === 0) {
        return textResult("参数无效：ids 必须是非空整数数组。", {}, true);
      }
      const validIds = [
        ...new Set(
          rawIds
            .filter((item): item is number => typeof item === "number" && Number.isInteger(item) && item > 0)
            .slice(0, 10)
        )
      ];
      if (validIds.length === 0) {
        return textResult("参数无效：没有有效的正整数记忆 ID。", {}, true);
      }
      const placeholders = validIds.map(() => "?").join(",");
      const rows = deps.db
        .prepare<unknown[], RawMemoryRow>(
          `SELECT * FROM memory_items
           WHERE group_id = ?
             AND status = 'active'
             AND (expires_at IS NULL OR expires_at > ?)
             AND id IN (${placeholders})
           ORDER BY id ASC`
        )
        .all(turnState.groupId, Math.trunc(turnState.nowSec), ...validIds);

      if (rows.length === 0) {
        return textResult("未找到匹配的有效记忆。", { ids: validIds, count: 0 });
      }
      const body = rows
        .map((row) =>
          formatMemoryLine({
            id: row.id,
            scope: row.scope,
            trustTier: row.trust_tier,
            kind: row.kind,
            content: row.content
          })
        )
        .join("\n");
      return textResult(`<recalled_memory>\n${body}\n</recalled_memory>`, {
        count: rows.length,
        ids: rows.map((r) => r.id)
      });
    }
  };

  const memorySearchTool: AgentTool<any> = {
    name: "memory_search",
    label: "Search Memories",
    description: "使用关键词 BM25 检索当前群长期记忆（含主题记忆和成员信息）。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索关键词" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "返回条数上限，默认 5"
        }
      },
      required: ["query"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const query = asNonEmptyString(params.query);
      if (!query) {
        return textResult("参数无效：query 不能为空。", {}, true);
      }
      const limit = asIntInRange(params.limit, 5, 1, 10);
      const hits = deps.memoryRepo.searchMemories(turnState.groupId, query, limit, turnState.nowSec);
      if (hits.length === 0) {
        return textResult("未检索到相关群记忆。", { count: 0 });
      }
      const body = hits.map((hit) => formatMemoryLine(hit.item)).join("\n");
      return textResult(`<recalled_memory>\n${body}\n</recalled_memory>`, {
        count: hits.length,
        ids: hits.map((hit) => hit.item.id)
      });
    }
  };

  const mentionMemberTool: AgentTool<any> = {
    name: "mention_member",
    label: "Mention Member",
    description: "在本次回复中 @ 一位具体群成员（禁止 @所有人 或「群成员」）。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "群成员微信名、外号或真名" }
      },
      required: ["name"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const rawName = asNonEmptyString(params.name).replace(/^@+/, "").trim();
      if (!rawName || FORBIDDEN_MENTION_TARGETS.has(rawName.toLowerCase())) {
        return textResult("禁止 @所有人、「群成员」或空名称。", {}, true);
      }

      const roster = deps.memoryRepo.getRoster(turnState.groupId, turnState.nowSec);
      const observedSet = deps.messagesRepo.knownMembers(turnState.groupId);
      const observedNames = [...observedSet];

      let resolved = roster.preferredWechatName(rawName, observedNames);
      if (resolved === null) {
        const low = rawName.toLowerCase();
        for (const candidate of observedNames) {
          const trimmed = candidate.trim();
          if (
            !trimmed ||
            MemberRoster.isPlaceholderSender(trimmed, turnState.groupId) ||
            FORBIDDEN_MENTION_TARGETS.has(trimmed.toLowerCase())
          ) {
            continue;
          }
          if (trimmed.toLowerCase() === low) {
            resolved = trimmed;
            break;
          }
        }
      }

      if (
        resolved === null ||
        !resolved.trim() ||
        FORBIDDEN_MENTION_TARGETS.has(resolved.trim().toLowerCase())
      ) {
        return textResult(`未在当前群匹配到可 @ 的成员「${sanitizeUntrusted(rawName)}」。`, {}, true);
      }

      const finalName = resolved.trim();
      if (!turnState.mentions.includes(finalName)) {
        turnState.mentions.push(finalName);
      }
      return textResult(`已添加 @${sanitizeUntrusted(finalName)}。`, { mention: finalName });
    }
  };

  const readSkillTool: AgentTool<any> = {
    name: "read_skill",
    label: "Read Skill",
    description: "按技能索引中的名称按需读取完整技能文档（SKILL.md）。",
    parameters: {
      type: "object",
      properties: {
        name: { type: "string", description: "技能名称（仅小写字母、数字、连字符和下划线）" }
      },
      required: ["name"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const name = asNonEmptyString(params.name);
      if (!name) {
        return textResult("参数无效：name 不能为空。", {}, true);
      }
      if (!deps.skillRegistry) {
        return textResult("技能库未加载。", {}, true);
      }
      try {
        const content = deps.skillRegistry.readSkill(name);
        return textResult(content, { name, bytes: Buffer.byteLength(content, "utf8") });
      } catch (error) {
        const msg = error instanceof Error ? error.message : String(error);
        return textResult(`读取技能失败：${sanitizeUntrusted(msg.slice(0, 120))}`, { name }, true);
      }
    }
  };

  const searchGroupHistoryTool: AgentTool<any> = {
    name: "search_group_history",
    label: "Search Group History",
    description: "检索当前群历史聊天记录，支持可选发言者（自动展开外号和历史微信名）并返回上下文。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "搜索关键词" },
        sender: { type: "string", description: "可选发言者名字、外号或微信名" },
        limit: {
          type: "integer",
          minimum: 1,
          maximum: 10,
          description: "返回条数上限，默认 5"
        },
        include_self: {
          type: "boolean",
          description: "是否包含机器人自身发言，默认 false"
        }
      },
      required: ["query"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams) {
      const params = asRecord(rawParams);
      const query = asNonEmptyString(params.query);
      if (!query) {
        return textResult("参数无效：query 不能为空。", {}, true);
      }
      const limit = asIntInRange(params.limit, 5, 1, 10);
      const includeSelf = params.include_self === true;
      const senderInput = asNonEmptyString(params.sender);

      const roster = deps.memoryRepo.getRoster(turnState.groupId, turnState.nowSec);
      const senderNames = senderInput ? roster.expandSenderNames(senderInput) : undefined;

      const hits = deps.messagesRepo.searchMessages(turnState.groupId, query, {
        limit,
        includeSelf,
        senderNames,
        nowSec: turnState.nowSec,
        contextRadius: 2
      });
      if (hits.length === 0) {
        return textResult("未检索到匹配的群聊记录。", { count: 0 });
      }

      const fmtMsg = (m: {
        id: number;
        ts: number;
        senderName: string;
        content: string;
        kind: string;
        mediaPath: string | null;
      }): string => {
        const display = roster.resolveDisplayName(m.senderName, turnState.groupId) ?? m.senderName;
        const imgTag = m.kind === "image" || m.mediaPath ? ` [图 #${m.id}]` : "";
        return `[#${m.id} ${formatTs(m.ts, tz)} ${sanitizeUntrusted(display)}] ${sanitizeUntrusted(m.content)}${imgTag}`;
      };

      const blocks = hits.map((hit, idx) => {
        const lines = [
          `--- 命中 ${idx + 1} ---`,
          ...hit.contextBefore.map((m) => `  ${fmtMsg(m)}`),
          `* ${fmtMsg(hit.message)}`,
          ...hit.contextAfter.map((m) => `  ${fmtMsg(m)}`)
        ];
        return lines.join("\n");
      });
      return textResult(`<chat_history>\n${blocks.join("\n")}\n</chat_history>`, {
        count: hits.length,
        msgIds: hits.map((h) => h.message.id)
      });
    }
  };

  const webSearchTool: AgentTool<any> = {
    name: "web_search",
    label: "Web Search",
    description: "联网检索实时新闻、攻略或资料。可传 recency_days 限定近期天数。",
    parameters: {
      type: "object",
      properties: {
        query: { type: "string", description: "检索查询词" },
        recency_days: {
          type: "integer",
          minimum: 1,
          maximum: 365,
          description: "可选时效性天数过滤"
        },
        count: {
          type: "integer",
          minimum: 1,
          maximum: 8,
          description: "可选结果条数"
        }
      },
      required: ["query"],
      additionalProperties: false
    },
    async execute(_toolCallId, rawParams, signal) {
      const params = asRecord(rawParams);
      const query = asNonEmptyString(params.query);
      if (!query) {
        return textResult("参数无效：query 不能为空。", {}, true);
      }
      const searchParams: {
        query: string;
        groupId: string;
        userKey: string;
        count?: number;
        recencyDays?: number;
        signal?: AbortSignal;
      } = {
        query,
        groupId: turnState.groupId,
        userKey: turnState.userKey
      };
      if (typeof params.recency_days === "number" && Number.isFinite(params.recency_days) && params.recency_days >= 1) {
        searchParams.recencyDays = Math.min(365, Math.trunc(params.recency_days));
      }
      if (typeof params.count === "number" && Number.isFinite(params.count) && params.count >= 1) {
        searchParams.count = Math.min(8, Math.trunc(params.count));
      }
      if (signal !== undefined) {
        searchParams.signal = signal;
      }

      const res = await deps.webSearchService.search(searchParams);
      if (!res.ok) {
        return textResult(
          sanitizeUntrusted(res.error ?? "联网搜索暂时不可用。"),
          { provider: res.provider, cached: res.cached },
          true
        );
      }
      return textResult(
        res.formattedContext || "<web_results>\n（未找到相关结果）\n</web_results>",
        {
          provider: res.provider,
          cached: res.cached,
          hitCount: res.hits.length,
          recencyDays: res.recencyDays
        }
      );
    }
  };

  const tools: AgentTool<any>[] = [
    escalateTaskTool,
    getGroupStatsTool,
    inspectImageTool,
    memoryProposeTool,
    memoryReadTool,
    memorySearchTool,
    mentionMemberTool,
    readSkillTool,
    searchGroupHistoryTool,
    webSearchTool
  ];

  assertCanonicalToolOrder(tools);
  return tools;
}
