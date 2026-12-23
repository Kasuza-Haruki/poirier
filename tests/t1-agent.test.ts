import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { normalizeContext } from "@earendil-works/pi-ai";
import sharp from "sharp";
import { afterEach, describe, expect, it } from "vitest";
import { createMagpieStreamFn, VISION_PAYLOAD_ERROR_PREFIX } from "../src/agent/pi-stream.js";
import {
  formatZone1MemorySnapshot,
  GENERIC_ERROR_FALLBACK,
  T1_TEMPERATURE,
  T1AgentRunner,
  TIMEOUT_FALLBACK,
  VISION_FAIL_FALLBACK
} from "../src/agent/t1-runner.js";
import {
  assertCanonicalToolOrder,
  CANONICAL_TOOL_NAMES,
  createCanonicalTools,
  createTurnToolState
} from "../src/agent/tools.js";
import { parseConfig, type BotConfig } from "../src/config.js";
import type { DriverEvent } from "../src/driver/contract.js";
import { buildMagpieModel, normalizeAsciiSessionId } from "../src/llm/compat.js";
import {
  DSML_EMPTY_FALLBACK,
  enforceOutboundHygiene
} from "../src/llm/dsml-filter.js";
import { DailyQuotaTracker, InMemoryUsageSink } from "../src/llm/usage-tracker.js";
import type { WebSearchResponse, WebSearchService } from "../src/mcp/web-search.js";
import { EpochManager } from "../src/memory/epochs.js";
import { SkillRegistry } from "../src/skills/loader.js";
import { openDatabase, type SqliteDatabase } from "../src/store/db.js";
import { MediaRepo } from "../src/store/media-repo.js";
import { MemoryRepo } from "../src/store/memory-repo.js";
import { MessagesRepo } from "../src/store/messages-repo.js";

interface CapturedRequest {
  body: Record<string, unknown>;
  headers: IncomingMessage["headers"];
}

type MockToolCallSpec = {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
};

type MockReply =
  | {
      kind: "sse";
      text?: string;
      reasoning?: string;
      toolCalls?: MockToolCallSpec[];
      usage?: {
        promptTokens: number;
        cachedTokens: number;
        completionTokens: number;
        reasoningTokens?: number;
      };
      delayMs?: number;
    }
  | {
      kind: "http";
      status: number;
      body: string;
      delayMs?: number;
    };

async function startMockOpenAiServer(
  handler: (req: CapturedRequest, callIndex: number, signal: AbortSignal) => MockReply | Promise<MockReply>
): Promise<{
  baseUrl: string;
  requests: CapturedRequest[];
  close: () => Promise<void>;
}> {
  const requests: CapturedRequest[] = [];
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    const controller = new AbortController();
    req.on("close", () => controller.abort());
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      void (async () => {
        const raw = Buffer.concat(chunks).toString("utf8");
        const body = raw ? (JSON.parse(raw) as Record<string, unknown>) : {};
        const captured: CapturedRequest = { body, headers: req.headers };
        const idx = requests.length;
        requests.push(captured);

        let reply: MockReply;
        try {
          reply = await handler(captured, idx, controller.signal);
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500, { "content-type": "application/json" });
            res.end(JSON.stringify({ error: { message: String(err) } }));
          }
          return;
        }

        if (reply.delayMs && reply.delayMs > 0) {
          await new Promise<void>((resolve) => {
            const t = setTimeout(resolve, reply.delayMs);
            controller.signal.addEventListener("abort", () => {
              clearTimeout(t);
              resolve();
            }, { once: true });
          });
          if (controller.signal.aborted || res.destroyed) {
            return;
          }
        }

        if (reply.kind === "http") {
          res.writeHead(reply.status, { "content-type": "application/json" });
          res.end(reply.body);
          return;
        }

        res.writeHead(200, {
          "content-type": "text/event-stream; charset=utf-8",
          "cache-control": "no-cache",
          connection: "keep-alive"
        });

        const sendChunk = (payload: Record<string, unknown>): void => {
          if (!res.destroyed) {
            res.write(`data: ${JSON.stringify(payload)}\n\n`);
          }
        };

        const chunkId = `chatcmpl-test-${idx}`;
        const model = String(body.model ?? "group/fast");

        if (reply.reasoning) {
          sendChunk({
            id: chunkId,
            object: "chat.completion.chunk",
            model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", reasoning_content: reply.reasoning },
                finish_reason: null
              }
            ]
          });
        }

        if (reply.text !== undefined && reply.text.length > 0) {
          sendChunk({
            id: chunkId,
            object: "chat.completion.chunk",
            model,
            choices: [
              {
                index: 0,
                delta: { role: "assistant", content: reply.text },
                finish_reason: null
              }
            ]
          });
        }

        if (reply.toolCalls && reply.toolCalls.length > 0) {
          for (let ti = 0; ti < reply.toolCalls.length; ti += 1) {
            const tc = reply.toolCalls[ti]!;
            sendChunk({
              id: chunkId,
              object: "chat.completion.chunk",
              model,
              choices: [
                {
                  index: 0,
                  delta: {
                    tool_calls: [
                      {
                        index: ti,
                        id: tc.id,
                        type: "function",
                        function: {
                          name: tc.name,
                          arguments: JSON.stringify(tc.arguments)
                        }
                      }
                    ]
                  },
                  finish_reason: null
                }
              ]
            });
          }
        }

        const finishReason =
          reply.toolCalls && reply.toolCalls.length > 0 ? "tool_calls" : "stop";
        sendChunk({
          id: chunkId,
          object: "chat.completion.chunk",
          model,
          choices: [{ index: 0, delta: {}, finish_reason: finishReason }]
        });

        const usage = reply.usage ?? {
          promptTokens: 1000,
          cachedTokens: 800,
          completionTokens: 40,
          reasoningTokens: reply.reasoning ? 15 : 0
        };
        sendChunk({
          id: chunkId,
          object: "chat.completion.chunk",
          model,
          choices: [],
          usage: {
            prompt_tokens: usage.promptTokens,
            completion_tokens: usage.completionTokens,
            total_tokens: usage.promptTokens + usage.completionTokens,
            prompt_tokens_details: { cached_tokens: usage.cachedTokens },
            completion_tokens_details: { reasoning_tokens: usage.reasoningTokens ?? 0 }
          }
        });

        res.write("data: [DONE]\n\n");
        res.end();
      })();
    });
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address() as AddressInfo;
  return {
    baseUrl: `http://127.0.0.1:${address.port}/v1`,
    requests,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

function makeTestConfig(baseUrl: string): BotConfig {
  return parseConfig({
    bot: {
      name: "testbot",
      persona: "你是测试群里的吐槽机器人，简短口语纯文本回复。",
      owner_wxids: ["owner_test_wxid"],
      allowed_groups: ["grp_test_1"],
      max_reply_chars: 240,
      max_search_reply_chars: 350
    },
    llm: {
      base_url: baseUrl,
      api_key_env: "TEST_MAGPIE_KEY",
      fast_model: "group/fast",
      smart_model: "group/smart",
      t3_model: "group/smart",
      thinking: {
        ocr: false,
        t1: false,
        t2: true,
        t3: true,
        compaction: true,
        dreaming: true
      }
    },
    vision: {
      enabled: true,
      max_image_bytes: 10 * 1024 * 1024,
      max_body_bytes: 9 * 1024 * 1024
    }
  });
}

function makeEvent(overrides: Partial<DriverEvent> & { seq: number; content: string }): DriverEvent {
  return {
    epoch: "drv-e1",
    groupId: "grp_test_1",
    senderName: "wx_alpha",
    senderKey: "sig_a:wx_alpha",
    kind: "text",
    mentions: [],
    isSelf: false,
    ts: 1_766_200_000 + overrides.seq * 10,
    dedupKey: `dedup-${overrides.seq}`,
    ...overrides
  };
}

function makeMockWebSearchService(
  onSearch?: (query: string) => WebSearchResponse
): { service: WebSearchService; calls: string[] } {
  const calls: string[] = [];
  const service = {
    async search(params: { query: string }): Promise<WebSearchResponse> {
      calls.push(params.query);
      if (onSearch) {
        return onSearch(params.query);
      }
      return {
        ok: true,
        provider: "mock_mcp",
        query: params.query,
        cached: false,
        hits: [
          {
            title: "测试搜索结果",
            url: "https://example.com/guide",
            snippet: "这是一个简洁的攻略摘要 [2026-12-20]",
            publishedDate: "2026-12-20",
            source: "mock_mcp"
          }
        ],
        formattedContext:
          "<web_results>\n- [2026-12-20] 测试搜索结果: 这是一个简洁的攻略摘要 https://example.com/guide\n</web_results>"
      };
    },
    async fetchUrl() {
      return { ok: true, content: "mock page body" };
    },
    async close() {}
  } as unknown as WebSearchService;
  return { service, calls };
}

async function createLargeHighDetailPng(filePath: string, width = 1200, height = 900): Promise<number> {
  // Pseudo-random RGB noise yields a real >350KB non-placeholder PNG.
  const buf = Buffer.allocUnsafe(width * height * 3);
  let seed = 0x12345678;
  for (let i = 0; i < buf.length; i += 1) {
    seed = (seed * 1664525 + 1013904223) >>> 0;
    buf[i] = (seed >>> 24) & 0xff;
  }
  const png = await sharp(buf, { raw: { width, height, channels: 3 } })
    .png({ compressionLevel: 1 })
    .toBuffer();
  writeFileSync(filePath, png);
  return png.byteLength;
}

describe("M3 T1 Agent Runner, Canonical Tools, Magpie StreamFn & DSML Filter", () => {
  const cleanups: Array<() => Promise<void> | void> = [];

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
  });

  function setupTestEnv(baseUrl: string) {
    const tmpDir = mkdtempSync(join(tmpdir(), "wgb-t1-test-"));
    const db: SqliteDatabase = openDatabase(":memory:");
    const skillsDir = join(tmpDir, "skills");
    mkdirSync(join(skillsDir, "game-guide"), { recursive: true });
    writeFileSync(
      join(skillsDir, "game-guide", "SKILL.md"),
      "---\nname: game-guide\ndescription: 游戏配装与攻略查询技能\n---\n# 攻略指引\n先搜最新补丁。\n",
      "utf8"
    );
    const skillRegistry = new SkillRegistry(skillsDir).load();
    const messagesRepo = new MessagesRepo(db);
    const memoryRepo = new MemoryRepo(db);
    const mediaRepo = new MediaRepo(db);
    const epochManager = new EpochManager(db);
    const usageSink = new InMemoryUsageSink();
    const config = makeTestConfig(baseUrl);

    cleanups.push(() => {
      db.close();
      rmSync(tmpDir, { recursive: true, force: true });
    });

    return {
      tmpDir,
      db,
      config,
      skillRegistry,
      messagesRepo,
      memoryRepo,
      mediaRepo,
      epochManager,
      usageSink
    };
  }

  it("1. 3-turn byte-identical prefix, canonical 10-tool alphabetical order, zero Zone 3/base64 leakage & cache usage", async () => {
    const server = await startMockOpenAiServer((_req, idx) => ({
      kind: "sse",
      text: `回复第${idx + 1}轮`,
      usage: {
        promptTokens: 2000,
        cachedTokens: 1600,
        completionTokens: 30
      }
    }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_200_000;

    // Seed core memory (Zone 1) and topic memory (recalled into Zone 3 only).
    env.memoryRepo.addOwnerMemory(
      groupId,
      "owner_test_wxid",
      "成员[member_a]：微信名：wx_alpha，外号：老A",
      baseTs
    );
    env.db
      .prepare(
        `INSERT INTO memory_items (
           group_id, trust_tier, scope, status, kind, entity_key, content,
           normalized_hash, tokens, entity_tokens, confidence, owner_user_id,
           evidence_msg_ids_json, created_at, updated_at
         ) VALUES (?, 'dream_inferred', 'topic', 'active', 'fact', NULL, ?, ?, ?, '', 0.8, NULL, '[]', ?, ?)`
      )
      .run(
        groupId,
        "今晚大家约了联机副本",
        "hash_topic_raid",
        "今晚 大家 约了 联机 副本",
        baseTs,
        baseTs
      );

    // Seed ambient messages 1, 2 and Turn 1 question 3.
    env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "今晚九点开组",
      ts: baseTs + 10
    });
    env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_b:wx_beta",
      senderName: "wx_beta",
      content: "我先吃个饭",
      ts: baseTs + 20
    });
    const q1 = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "今晚联机副本玩啥",
      ts: baseTs + 30
    });

    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      skillRegistry: env.skillRegistry,
      usageSink: env.usageSink,
      clockMs: () => (baseTs + 30) * 1000
    });

    const r1 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 3, content: "今晚联机副本玩啥", ts: baseTs + 30 }),
      eventMsgId: q1.id,
      nowSec: baseTs + 30
    });
    expect(r1.ok).toBe(true);

    // Add new ambient message 4 and Turn 2 question 5.
    env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_b:wx_beta",
      senderName: "wx_beta",
      content: "饭吃完了上线",
      ts: baseTs + 90
    });
    const q2 = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_b:wx_beta",
      senderName: "wx_beta",
      content: "明天几点集合",
      ts: baseTs + 100
    });

    const r2 = await runner.runTurn({
      groupId,
      event: makeEvent({
        seq: 5,
        senderName: "wx_beta",
        senderKey: "sig_b:wx_beta",
        content: "明天几点集合",
        ts: baseTs + 100
      }),
      eventMsgId: q2.id,
      nowSec: baseTs + 100
    });
    expect(r2.ok).toBe(true);

    // Turn 3 question 6.
    const q3 = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "再确认下人数",
      ts: baseTs + 160
    });
    const r3 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 6, content: "再确认下人数", ts: baseTs + 160 }),
      eventMsgId: q3.id,
      nowSec: baseTs + 160
    });
    expect(r3.ok).toBe(true);

    expect(server.requests).toHaveLength(3);
    const [req1, req2, req3] = server.requests.map((r) => r.body);

    // Canonical 10-tool array in strict alphabetical order & byte-identical across turns.
    const tools1 = req1!.tools as Array<{ function: { name: string } }>;
    assertCanonicalToolOrder(tools1.map((t) => ({ name: t.function.name })));
    expect(tools1.map((t) => t.function.name)).toEqual([...CANONICAL_TOOL_NAMES]);
    expect(JSON.stringify(req2!.tools)).toBe(JSON.stringify(req1!.tools));
    expect(JSON.stringify(req3!.tools)).toBe(JSON.stringify(req1!.tools));

    // Byte-identical messages[0] across Turns 1-3.
    const msgs1 = req1!.messages as Array<Record<string, unknown>>;
    const msgs2 = req2!.messages as Array<Record<string, unknown>>;
    const msgs3 = req3!.messages as Array<Record<string, unknown>>;
    expect(JSON.stringify(msgs2[0])).toBe(JSON.stringify(msgs1[0]));
    expect(JSON.stringify(msgs3[0])).toBe(JSON.stringify(msgs1[0]));

    // Turn 1 Zone 2 ambient entry stays byte-identical in Turns 2 & 3.
    expect(JSON.stringify(msgs2[1])).toBe(JSON.stringify(msgs1[1]));
    expect(JSON.stringify(msgs3[1])).toBe(JSON.stringify(msgs1[1]));

    // Turn 2's full Zone 2 prefix (everything before Zone 3 tail) matches Turn 3's leading prefix byte-for-byte.
    const turn2Zone2 = msgs2.slice(0, -1);
    expect(JSON.stringify(msgs3.slice(0, turn2Zone2.length))).toBe(JSON.stringify(turn2Zone2));

    // Query entries directly for r1's epoch key.
    const epochRow = env.db
      .prepare<[string], { id: number }>("SELECT id FROM context_epochs WHERE epoch_key = ?")
      .get(r1.epochKey)!;
    const storedEntries = env.epochManager.getEntries(epochRow.id);
    expect(storedEntries.length).toBeGreaterThanOrEqual(7);
    for (const entry of storedEntries) {
      expect(entry.content).not.toContain("本轮上下文");
      expect(entry.content).not.toContain("CST]");
      expect(entry.content).not.toContain("<recalled_memory>");
      expect(entry.content).not.toContain("近期群图ID");
      expect(entry.content).not.toContain("data:image/");
    }

    // Thinking disabled, no reasoning_effort, consistent prompt_cache_key.
    for (const body of [req1!, req2!, req3!]) {
      expect(body.thinking).toEqual({ type: "disabled" });
      expect(body).not.toHaveProperty("reasoning_effort");
      expect(body.prompt_cache_key).toBe(r1.sessionId);
    }
    expect(r2.epochKey).toBe(r1.epochKey);
    expect(r3.epochKey).toBe(r1.epochKey);

    // Verify usageSink records cacheRead from prompt_tokens_details.cached_tokens.
    const usageRecords = env.usageSink.getRecords();
    expect(usageRecords).toHaveLength(3);
    expect(usageRecords[0]!.metrics.cacheReadTokens).toBe(1600);
    expect(usageRecords[0]!.metrics.inputTokens).toBe(400);
    expect(usageRecords[0]!.costUsd).toBeGreaterThan(0);
  });

  it("2. multi-turn tool call echoes reasoning_content + non-null content + paired tool result (tier: t2)", async () => {
    const server = await startMockOpenAiServer((_req, idx) => {
      if (idx === 0) {
        return {
          kind: "sse",
          reasoning: "先查一下群聊活跃度统计",
          toolCalls: [
            {
              id: "call_stats_1",
              name: "get_group_stats",
              arguments: { hours: 24 }
            }
          ],
          usage: {
            promptTokens: 1200,
            cachedTokens: 0,
            completionTokens: 50,
            reasoningTokens: 20
          }
        };
      }
      return {
        kind: "sse",
        text: "最近挺热闹的",
        usage: {
          promptTokens: 1400,
          cachedTokens: 1100,
          completionTokens: 20,
          reasoningTokens: 0
        }
      };
    });
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    env.messagesRepo.insertMessage({
      groupId: "grp_test_1",
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "冒泡测试",
      ts: 1_766_200_010
    });

    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      usageSink: env.usageSink,
      clockMs: () => 1_766_200_050 * 1000
    });

    const result = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 2, content: "今天群里活跃吗", ts: 1_766_200_050 }),
      tier: "t2",
      nowSec: 1_766_200_050
    });

    expect(result.ok).toBe(true);
    expect(result.reply).toBe("最近挺热闹的");
    expect(server.requests).toHaveLength(2);

    const round1 = server.requests[0]!.body;
    expect(round1.thinking).toEqual({ type: "enabled" });
    expect(round1).not.toHaveProperty("reasoning_effort");

    const round2Msgs = server.requests[1]!.body.messages as Array<Record<string, unknown>>;
    const assistantIdx = round2Msgs.findIndex(
      (m) => m.role === "assistant" && Array.isArray(m.tool_calls)
    );
    expect(assistantIdx).toBeGreaterThan(0);
    const assistantMsg = round2Msgs[assistantIdx]!;
    expect(assistantMsg.reasoning_content).toBe("先查一下群聊活跃度统计");
    expect(assistantMsg.content).toBe("");
    const toolResultMsg = round2Msgs[assistantIdx + 1]!;
    expect(toolResultMsg.role).toBe("tool");
    expect(toolResultMsg.tool_call_id).toBe("call_stats_1");

    const usageRecords = env.usageSink.getRecords();
    expect(usageRecords[0]!.metrics.reasoningTokens).toBe(20);
  });

  it("3. vision stage V1: detail=high, inspect_image crop, zero base64 leak, HTTP 400 downscale retry & double-400 honest failure", async () => {
    const mode = { value: "direct" as "direct" | "crop" | "retry_ok" | "double_400" };
    const server = await startMockOpenAiServer((_req, idx) => {
      if (mode.value === "direct") {
        return { kind: "sse", text: idx === 0 ? "看清了是测试图" : "上一张图我记得" };
      }
      if (mode.value === "crop") {
        if (idx === 0) {
          return {
            kind: "sse",
            toolCalls: [
              {
                id: "call_img_1",
                name: "inspect_image",
                arguments: {
                  msg_id: 101,
                  detail: "high",
                  region: { x: 0.5, y: 0.5, width: 0.5, height: 0.5 }
                }
              }
            ]
          };
        }
        return { kind: "sse", text: "右下角看清了" };
      }
      if (mode.value === "retry_ok") {
        if (idx === 0) {
          return {
            kind: "http",
            status: 400,
            body: JSON.stringify({ error: { message: "image payload too large" } })
          };
        }
        return { kind: "sse", text: "压缩后看清了" };
      }
      return {
        kind: "http",
        status: 400,
        body: JSON.stringify({ error: { message: "unsupported image format" } })
      };
    });
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const largePngPath = join(env.tmpDir, "large.png");
    const pngBytes = await createLargeHighDetailPng(largePngPath, 1200, 900);
    expect(pngBytes).toBeGreaterThan(350 * 1024);

    const baseTs = 1_766_201_000;
    const msgInsert = env.messagesRepo.insertMessage({
      groupId: "grp_test_1",
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      kind: "image",
      content: "[图片]",
      mediaPath: largePngPath,
      ts: baseTs
    });
    await env.mediaRepo.registerPassiveMedia({
      groupId: "grp_test_1",
      msgId: msgInsert.id,
      localPath: largePngPath,
      nowSec: baseTs
    });
    // Also register msg_id=101 for the crop test.
    await env.mediaRepo.registerPassiveMedia({
      groupId: "grp_test_1",
      msgId: 101,
      localPath: largePngPath,
      nowSec: baseTs + 1
    });

    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => (baseTs + 10) * 1000
    });

    // 3a. Direct image -> detail: "high", Turn 2 has zero base64.
    const rDirect1 = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 1, kind: "image", content: "看看这图", mediaPath: largePngPath, ts: baseTs + 2 }),
      eventMsgId: msgInsert.id,
      nowSec: baseTs + 2
    });
    expect(rDirect1.ok).toBe(true);
    const req1Msgs = server.requests[0]!.body.messages as Array<{ content: unknown }>;
    const req1Tail = req1Msgs[req1Msgs.length - 1]!.content as Array<Record<string, unknown>>;
    const imgPart1 = req1Tail.find((p) => p.type === "image_url") as {
      image_url: { url: string; detail?: string };
    };
    expect(imgPart1.image_url.detail).toBe("high");
    expect(imgPart1.image_url.url.startsWith("data:image/png;base64,")).toBe(true);

    const rDirect2 = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 2, content: "刚才那张图怎么样", ts: baseTs + 20 }),
      nowSec: baseTs + 20
    });
    expect(rDirect2.ok).toBe(true);
    const req2Json = JSON.stringify(server.requests[1]!.body.messages);
    expect(req2Json).not.toContain("data:image/");
    expect(req2Json).toContain(`[图 #${msgInsert.id}]`);

    // 3b. inspect_image tool call with crop region.
    server.requests.length = 0;
    mode.value = "crop";
    const rCrop = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 3, content: "放大看右下角", ts: baseTs + 30 }),
      nowSec: baseTs + 30
    });
    expect(rCrop.ok).toBe(true);
    expect(rCrop.reply).toBe("右下角看清了");
    const cropRound2Msgs = server.requests[1]!.body.messages as Array<{ content: unknown }>;
    const cropToolUserMsg = cropRound2Msgs.find(
      (m) =>
        Array.isArray(m.content) &&
        m.content.some((p: Record<string, unknown>) => p.type === "image_url")
    )!;
    const cropImgPart = (cropToolUserMsg.content as Array<Record<string, unknown>>).find(
      (p) => p.type === "image_url"
    ) as { image_url: { url: string; detail?: string } };
    expect(cropImgPart.image_url.detail).toBe("high");
    const cropB64 = cropImgPart.image_url.url.split(",")[1]!;
    const cropMeta = await sharp(Buffer.from(cropB64, "base64")).metadata();
    expect(cropMeta.width).toBe(600);
    expect(cropMeta.height).toBe(450);

    // 3c. HTTP 400 triggers 1 downscaled fallback retry (JPEG <= 1024px, detail: "low").
    server.requests.length = 0;
    mode.value = "retry_ok";
    const rRetry = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 4, kind: "image", content: "再看看", mediaPath: largePngPath, ts: baseTs + 40 }),
      eventMsgId: msgInsert.id,
      nowSec: baseTs + 40
    });
    expect(rRetry.ok).toBe(true);
    expect(rRetry.visionRetried).toBe(true);
    expect(rRetry.visionFailed).toBe(false);
    expect(rRetry.reply).toBe("压缩后看清了");
    expect(server.requests).toHaveLength(2);
    const retryMsgs = server.requests[1]!.body.messages as Array<{ content: unknown }>;
    const retryTail = retryMsgs[retryMsgs.length - 1]!.content as Array<Record<string, unknown>>;
    const retryImg = retryTail.find((p) => p.type === "image_url") as {
      image_url: { url: string; detail?: string };
    };
    expect(retryImg.image_url.detail).toBe("low");
    expect(retryImg.image_url.url.startsWith("data:image/jpeg;base64,")).toBe(true);
    const retryMeta = await sharp(Buffer.from(retryImg.image_url.url.split(",")[1]!, "base64")).metadata();
    expect(Math.max(retryMeta.width ?? 0, retryMeta.height ?? 0)).toBeLessThanOrEqual(1024);

    // 3d. Double HTTP 400 returns honest failure notice and does NOT commit to Zone 2.
    server.requests.length = 0;
    mode.value = "double_400";
    const epochBeforeFail = env.db
      .prepare<[string], { id: number }>("SELECT id FROM context_epochs WHERE epoch_key = ?")
      .get(rRetry.epochKey)!;
    const countBeforeFail = env.epochManager.getEntries(epochBeforeFail.id).length;

    const rFail = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 5, kind: "image", content: "看这张坏图", mediaPath: largePngPath, ts: baseTs + 50 }),
      eventMsgId: msgInsert.id,
      nowSec: baseTs + 50
    });
    expect(rFail.ok).toBe(false);
    expect(rFail.visionRetried).toBe(true);
    expect(rFail.visionFailed).toBe(true);
    expect(rFail.committedToZone2).toBe(false);
    expect(rFail.reply).toBe(VISION_FAIL_FALLBACK);
    expect(rFail.errorMessage).toContain(VISION_PAYLOAD_ERROR_PREFIX);
    expect(env.epochManager.getEntries(epochBeforeFail.id)).toHaveLength(countBeforeFail);
  });

  it("4. 3-layer DSML enforcement: Layer 2 retry keeps 10-tool array + tool_choice=none, Layer 3 strips persistent leaks", async () => {
    const scenario = { mode: "retry_clean" as "retry_clean" | "persist_dirty" };
    const server = await startMockOpenAiServer((_req, idx) => {
      if (scenario.mode === "retry_clean") {
        if (idx === 0) {
          return {
            kind: "sse",
            text: '<｜DSML｜calls><｜DSML｜invoke name="web_search"></｜DSML｜invoke></｜DSML｜calls>泄露'
          };
        }
        return { kind: "sse", text: "干净回答" };
      }
      return {
        kind: "sse",
        text: "<tool_call>bad</tool_call> 用了 deepseek-chat 和 magpie，密钥 sk-proj-abcdefghijklmnop123456 [2026-12-20] [来源:https://example.com] **粗体答案**"
      };
    });
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => 1_766_202_000 * 1000
    });

    // Layer 2 retry cleans up DSML while keeping exact 10-tool array & setting tool_choice: "none".
    const rClean = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 1, content: "帮我查下", ts: 1_766_202_000 }),
      nowSec: 1_766_202_000
    });
    expect(rClean.ok).toBe(true);
    expect(rClean.dsmlRetried).toBe(true);
    expect(rClean.reply).toBe("干净回答");
    expect(server.requests).toHaveLength(2);
    expect(JSON.stringify(server.requests[1]!.body.tools)).toBe(
      JSON.stringify(server.requests[0]!.body.tools)
    );
    expect(server.requests[1]!.body.tool_choice).toBe("none");

    // Layer 3 strips persistent markup, internal tags, secrets, model/gateway names, and Markdown.
    server.requests.length = 0;
    scenario.mode = "persist_dirty";
    const rDirty = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 2, content: "再说一遍", ts: 1_766_202_010 }),
      nowSec: 1_766_202_010
    });
    expect(rDirty.ok).toBe(true);
    expect(rDirty.dsmlRetried).toBe(true);
    expect(rDirty.reply).not.toMatch(/tool_call|DSML|deepseek|magpie|sk-proj-|2026-12-20|来源:|\*\*/i);
    expect(rDirty.reply).toContain("粗体答案");

    // Empty output after stripping returns DSML_EMPTY_FALLBACK.
    expect(
      enforceOutboundHygiene("<｜DSML｜calls>only markup</｜DSML｜calls>", {
        botName: "testbot",
        maxChars: 240
      })
    ).toBe(DSML_EMPTY_FALLBACK);
  });

  it("5. T1 budgets (maxSearches=1, maxTotalToolCalls=4) & timeout abort", async () => {
    let callMode: "budgets" | "timeout" = "budgets";
    const server = await startMockOpenAiServer((_req, idx) => {
      if (callMode === "timeout") {
        return { kind: "sse", text: "迟到的回复", delayMs: 600 };
      }
      if (idx === 0) {
        return {
          kind: "sse",
          toolCalls: [
            { id: "ws_1", name: "web_search", arguments: { query: "q1" } },
            { id: "ws_2", name: "web_search", arguments: { query: "q2" } }
          ]
        };
      }
      if (idx === 1) {
        return {
          kind: "sse",
          toolCalls: [
            { id: "st_1", name: "get_group_stats", arguments: { hours: 1 } },
            { id: "st_2", name: "get_group_stats", arguments: { hours: 2 } },
            { id: "st_3", name: "get_group_stats", arguments: { hours: 3 } },
            { id: "st_4", name: "get_group_stats", arguments: { hours: 4 } }
          ]
        };
      }
      return { kind: "sse", text: "预算控制后直接回答" };
    });
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const { service: webSearchService, calls: searchCalls } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => 1_766_203_000 * 1000
    });

    const rBudget = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 1, content: "帮我搜搜并统计", ts: 1_766_203_000 }),
      budgets: { maxRounds: 3, maxSearches: 1, maxTotalToolCalls: 4 },
      nowSec: 1_766_203_000
    });
    expect(rBudget.ok).toBe(true);
    expect(rBudget.reply).toBe("预算控制后直接回答");
    // Only 1 web_search actually executed despite 2 calls.
    expect(searchCalls).toHaveLength(1);
    expect(searchCalls[0]).toBe("q1");

    // Verify 2nd web_search and 5th total tool call were blocked cleanly with budget message.
    const round2Msgs = server.requests[1]!.body.messages as Array<{ role: string; tool_call_id?: string; content?: string }>;
    const blockedWs2 = round2Msgs.find((m) => m.role === "tool" && m.tool_call_id === "ws_2");
    expect(blockedWs2?.content).toContain("搜索预算已用完");

    const round3Msgs = server.requests[2]!.body.messages as Array<{ role: string; tool_call_id?: string; content?: string }>;
    const blockedSt4 = round3Msgs.find((m) => m.role === "tool" && m.tool_call_id === "st_4");
    expect(blockedSt4?.content).toContain("工具预算已用完");

    // Canonical 10-tool array stays untouched on every round.
    expect(JSON.stringify(server.requests[2]!.body.tools)).toBe(
      JSON.stringify(server.requests[0]!.body.tools)
    );

    // Timeout abort test.
    callMode = "timeout";
    const startMs = Date.now();
    const rTimeout = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 2, content: "快点回答", ts: 1_766_203_010 }),
      timeoutMs: 120,
      nowSec: 1_766_203_010
    });
    const elapsedMs = Date.now() - startMs;
    expect(rTimeout.ok).toBe(false);
    expect(rTimeout.timedOut).toBe(true);
    expect(rTimeout.committedToZone2).toBe(false);
    expect(rTimeout.reply).toBe(TIMEOUT_FALLBACK);
    expect(elapsedMs).toBeLessThan(1500);
  });

  it("6. Zone 1 epoch invalidation, canonical tools guardrails, quota guard & runSearchCommand", async () => {
    const server = await startMockOpenAiServer((_req, idx) => ({
      kind: "sse",
      text: `epoch-reply-${idx + 1}`
    }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_204_000;
    env.memoryRepo.addOwnerMemory(
      groupId,
      "owner_test_wxid",
      "成员[member_a]：微信名：wx_alpha，外号：老A",
      baseTs
    );
    env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "旧消息关于通关秘籍",
      ts: baseTs + 1
    });
    env.memoryRepo.addOwnerMemory(groupId, "owner_test_wxid", "临时要忘掉的记忆", baseTs + 2);
    env.memoryRepo.forgetOwnerMemory(groupId, "临时要忘掉的记忆", "owner_test_wxid", baseTs + 3);

    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      skillRegistry: env.skillRegistry,
      clockMs: () => (baseTs + 10) * 1000
    });

    const r1 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 1, content: "你好", ts: baseTs + 10 }),
      nowSec: baseTs + 10
    });
    expect(r1.ok).toBe(true);
    const sys1 = String((server.requests[0]!.body.messages as Array<{ content: string }>)[0]!.content);
    expect(sys1).not.toContain("群规：禁止剧透");

    // Owner /记住 invalidates active epoch -> next turn starts new epoch with updated Zone 1.
    env.memoryRepo.addOwnerMemory(groupId, "owner_test_wxid", "群规：禁止剧透", baseTs + 20);
    const r2 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 2, content: "再你好", ts: baseTs + 30 }),
      nowSec: baseTs + 30
    });
    expect(r2.ok).toBe(true);
    expect(r2.epochKey).not.toBe(r1.epochKey);
    const sys2 = String((server.requests[1]!.body.messages as Array<{ content: string }>)[0]!.content);
    expect(sys2).toContain("群规：禁止剧透");
    expect(server.requests[1]!.body.prompt_cache_key).toBe(r2.sessionId);

    // FormatZone1MemorySnapshot uses stable bullet format without dynamic numbering.
    const core = env.memoryRepo.listCoreMemories(groupId, 60, baseTs + 30);
    const snap = formatZone1MemorySnapshot(core);
    expect(snap).not.toMatch(/^\d+\./m);
    expect(snap).toContain("- 群规：禁止剧透");

    // Direct canonical tool tests: memory_propose, mention_member, escalate_task, search_group_history, read_skill, memory_read/search.
    const turnState = createTurnToolState(groupId, "sig_a:wx_alpha", baseTs + 30);
    const tools = createCanonicalTools(
      {
        db: env.db,
        messagesRepo: env.messagesRepo,
        memoryRepo: env.memoryRepo,
        mediaRepo: env.mediaRepo,
        skillRegistry: env.skillRegistry,
        webSearchService
      },
      turnState
    );
    const byName = new Map(tools.map((t) => [t.name, t]));

    // memory_propose inserts candidate/topic and does NOT invalidate active epoch.
    const proposeRes = await byName.get("memory_propose")!.execute("p1", {
      content: "老A喜欢玩射手",
      kind: "preference",
      entity_key: "member_a"
    });
    expect(proposeRes.isError).toBeUndefined();
    const proposedId = turnState.proposedMemoryIds[0]!;
    const proposedRow = env.db
      .prepare<[number], { trust_tier: string; scope: string }>(
        "SELECT trust_tier, scope FROM memory_items WHERE id = ?"
      )
      .get(proposedId)!;
    expect(proposedRow.trust_tier).toBe("candidate");
    expect(proposedRow.scope).toBe("topic");

    // memory_propose rejects sensitive and tombstoned content.
    const sensRes = await byName.get("memory_propose")!.execute("p2", { content: "教我赌博" });
    expect(sensRes.isError).toBe(true);
    const tombRes = await byName.get("memory_propose")!.execute("p3", { content: "临时要忘掉的记忆" });
    expect(tombRes.isError).toBe(true);

    // memory_read & memory_search return wrapped <recalled_memory>.
    const readRes = await byName.get("memory_read")!.execute("mr1", { ids: [proposedId] });
    expect((readRes.content[0] as { text: string }).text).toContain("<recalled_memory>");
    const searchMemRes = await byName.get("memory_search")!.execute("ms1", { query: "射手" });
    expect((searchMemRes.content[0] as { text: string }).text).toContain("老A喜欢玩射手");

    // mention_member rejects 所有人 / 群成员 and resolves alias -> wx_alpha.
    expect((await byName.get("mention_member")!.execute("m1", { name: "所有人" })).isError).toBe(true);
    expect((await byName.get("mention_member")!.execute("m2", { name: "群成员" })).isError).toBe(true);
    expect((await byName.get("mention_member")!.execute("m3", { name: "老A" })).isError).toBeUndefined();
    expect(turnState.mentions).toEqual(["wx_alpha"]);

    // search_group_history expands alias 老A -> wx_alpha.
    const histRes = await byName.get("search_group_history")!.execute("h1", {
      query: "通关秘籍",
      sender: "老A"
    });
    expect((histRes.content[0] as { text: string }).text).toContain("旧消息关于通关秘籍");

    // escalate_task records escalation request.
    const escRes = await byName.get("escalate_task")!.execute("e1", {
      task_summary: "生成年度周报卡片",
      suggested_tier: "T3",
      reason: "需要后台渲染"
    });
    expect(escRes.isError).toBeUndefined();
    expect(turnState.escalation).toEqual({
      taskSummary: "生成年度周报卡片",
      suggestedTier: "T3",
      reason: "需要后台渲染"
    });

    // read_skill loads SKILL.md.
    const skillRes = await byName.get("read_skill")!.execute("sk1", { name: "game-guide" });
    expect((skillRes.content[0] as { text: string }).text).toContain("先搜最新补丁");

    // Daily quota exceeded returns error stream without throwing.
    const exhaustedQuota = new DailyQuotaTracker(1, { clock: () => baseTs * 1000 });
    expect(exhaustedQuota.tryConsume(false)).toBe(true);
    const quotaStreamFn = createMagpieStreamFn({
      config: env.config,
      tier: "t1",
      quotaTracker: exhaustedQuota
    });
    const model = buildMagpieModel(env.config, "live", "group/fast");
    const errStream = await quotaStreamFn(model, normalizeContext({ messages: [] }));
    const finalMsg = await errStream.result();
    expect(finalMsg.stopReason).toBe("error");
    expect(finalMsg.errorMessage).toBe("daily_quota_exceeded");

    // runSearchCommand formats search results cleanly without leaked internal tags.
    const cmdRes = await runner.runSearchCommand({
      groupId,
      userKey: "sig_a:wx_alpha",
      query: "最新补丁"
    });
    expect(cmdRes.ok).toBe(true);
    expect(cmdRes.text).toContain("测试搜索结果");
    expect(cmdRes.text).not.toContain("[2026-12-20]");
  });

  it("7. M-1/S-2/S-7 regressions: deduplicate current event in ambientMessages (eventMsgId & dedupKey + groupId), fail closed on DSML retry HTTP 500, strip inline data URIs from Zone 2", async () => {
    let scenario: "m1" | "s2" | "s7" = "m1";
    const server = await startMockOpenAiServer((_req, idx) => {
      if (scenario === "m1") {
        return { kind: "sse", text: "收到一次" };
      }
      if (scenario === "s2") {
        if (idx === 0) {
          return {
            kind: "sse",
            text: '<｜DSML｜calls><｜DSML｜invoke name="web_search"></｜DSML｜invoke></｜DSML｜calls>泄露原文'
          };
        }
        return {
          kind: "http",
          status: 500,
          body: JSON.stringify({ error: { message: "upstream boom" } })
        };
      }
      return {
        kind: "sse",
        text: "这是回放图 data:image/png;base64,QUJDREVGR0hJSktMTU5PUA== 完毕"
      };
    });
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_205_000;
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => (baseTs + 30) * 1000
    });

    // M-1a: explicit ambientMessages includes current event #2 (matched by eventMsgId) and another group's msg.
    env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "前置闲聊一",
      ts: baseTs + 1
    });
    const cur1 = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "重复检查问题一",
      dedupKey: "dedup-m1-a",
      ts: baseTs + 2
    });
    const otherGrp = env.messagesRepo.insertMessage({
      groupId: "grp_other",
      senderKey: "sig_x:wx_other",
      senderName: "wx_other",
      content: "别群消息不得混入",
      ts: baseTs + 3
    });
    const recentWithOther = [
      ...env.messagesRepo.getRecentMessages(groupId, 20, { includeSelf: true }),
      ...env.messagesRepo.getRecentMessages("grp_other", 20, { includeSelf: true })
    ];
    expect(otherGrp.id).toBeGreaterThan(0);

    const rM1a = await runner.runTurn({
      groupId,
      event: makeEvent({
        seq: 2,
        content: "重复检查问题一",
        dedupKey: "dedup-m1-a",
        ts: baseTs + 2
      }),
      eventMsgId: cur1.id,
      ambientMessages: recentWithOther,
      nowSec: baseTs + 2
    });
    expect(rM1a.ok).toBe(true);

    const epochRow = env.db
      .prepare<[string], { id: number }>("SELECT id FROM context_epochs WHERE epoch_key = ?")
      .get(rM1a.epochKey)!;
    const entriesAfterM1a = env.epochManager.getEntries(epochRow.id);
    const joinedM1a = entriesAfterM1a.map((e) => e.content).join("\n---\n");
    expect(joinedM1a).toContain("前置闲聊一");
    expect(joinedM1a).not.toContain("别群消息不得混入");
    expect(joinedM1a.match(/重复检查问题一/g)?.length ?? 0).toBe(1);

    // M-1b: NO eventMsgId provided, matched solely by dedupKey inside ambientMessages.
    const cur2 = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_b:wx_beta",
      senderName: "wx_beta",
      content: "重复检查问题二",
      dedupKey: "dedup-m1-b",
      ts: baseTs + 10
    });
    expect(cur2.id).toBeGreaterThan(cur1.id);
    const rM1b = await runner.runTurn({
      groupId,
      event: makeEvent({
        seq: 3,
        senderName: "wx_beta",
        senderKey: "sig_b:wx_beta",
        content: "重复检查问题二",
        dedupKey: "dedup-m1-b",
        ts: baseTs + 10
      }),
      ambientMessages: env.messagesRepo.getRecentMessages(groupId, 20, { includeSelf: true }),
      nowSec: baseTs + 10
    });
    expect(rM1b.ok).toBe(true);
    const entriesAfterM1b = env.epochManager.getEntries(epochRow.id);
    const joinedM1b = entriesAfterM1b.map((e) => e.content).join("\n---\n");
    expect(joinedM1b.match(/重复检查问题二/g)?.length ?? 0).toBe(1);

    // S-2: DSML leak on Round 1 + HTTP 500 on Layer 2 retry -> fail closed without Zone 2 commit.
    server.requests.length = 0;
    scenario = "s2";
    const countBeforeS2 = entriesAfterM1b.length;
    const rS2 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 4, content: "触发DSML重试500", dedupKey: "dedup-s2", ts: baseTs + 20 }),
      nowSec: baseTs + 20
    });
    expect(rS2.ok).toBe(false);
    expect(rS2.dsmlRetried).toBe(true);
    expect(rS2.committedToZone2).toBe(false);
    expect(rS2.reply).toBe(GENERIC_ERROR_FALLBACK);
    expect(rS2.reply).not.toContain("泄露原文");
    expect(env.epochManager.getEntries(epochRow.id)).toHaveLength(countBeforeS2);

    // S-7: Inline data:image/...;base64,... in both user query and assistant reply stripped to [图] in Zone 2.
    server.requests.length = 0;
    scenario = "s7";
    const rS7 = await runner.runTurn({
      groupId,
      event: makeEvent({
        seq: 5,
        content: "看看 data:image/png;base64,iVBORw0KGgoAAAANSUhEUg== 这张",
        dedupKey: "dedup-s7",
        ts: baseTs + 30
      }),
      nowSec: baseTs + 30
    });
    expect(rS7.ok).toBe(true);
    const finalEntries = env.epochManager.getEntries(epochRow.id);
    const tailPair = finalEntries.slice(-2);
    expect(tailPair[0]!.content).toContain("[图]");
    expect(tailPair[0]!.content).not.toContain("data:image/");
    expect(tailPair[0]!.content).not.toContain("iVBORw0KGgo");
    expect(tailPair[1]!.content).toContain("[图]");
    expect(tailPair[1]!.content).not.toContain("data:image/");
    expect(tailPair[1]!.content).not.toContain("QUJDREVGR0hJSktMTU5PUA");
  });

  it("8. uses printable-ASCII session IDs in T1AgentRunner and createMagpieStreamFn for Chinese group names", async () => {
    const server = await startMockOpenAiServer(() => ({ kind: "sse", text: "你好，收到测试" }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const chineseGroup = "测试中文群_回归";
    const baseTs = 1_766_206_000;
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => baseTs * 1000
    });

    const turnRes = await runner.runTurn({
      groupId: chineseGroup,
      event: makeEvent({
        seq: 1,
        groupId: chineseGroup,
        content: "@testbot 你好",
        dedupKey: "dedup-cn-1",
        ts: baseTs
      }),
      nowSec: baseTs
    });
    expect(turnRes.ok).toBe(true);
    expect(turnRes.sessionId).toMatch(/^ep_[0-9a-f]{32}$/);
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.body.prompt_cache_key).toBe(turnRes.sessionId);
    const firstHeader =
      server.requests[0]!.headers["x-session-id"] ??
      server.requests[0]!.headers["x-prompt-cache-key"] ??
      server.requests[0]!.headers["session_id"];
    if (firstHeader !== undefined) {
      expect(String(firstHeader)).toMatch(/^[\x21-\x7e]+$/);
    }

    // Direct createMagpieStreamFn call with raw Chinese sessionId
    server.requests.length = 0;
    const rawCnSession = "group:测试中文群_回归:epoch:manual";
    const expectedSafe = normalizeAsciiSessionId(rawCnSession);
    const streamFn = createMagpieStreamFn({
      config: env.config,
      tier: "t1",
      apiKey: "local-loopback"
    });
    const model = buildMagpieModel(env.config, "live", "group/fast");
    const stream = await streamFn(
      model,
      normalizeContext({ messages: [{ role: "user", content: "hi", timestamp: baseTs * 1000 }] }),
      { sessionId: rawCnSession }
    );
    const msg = await stream.result();
    expect(msg.stopReason).not.toBe("error");
    expect(server.requests).toHaveLength(1);
    expect(server.requests[0]!.body.prompt_cache_key).toBe(expectedSafe);
    const streamHeader =
      server.requests[0]!.headers["x-session-id"] ??
      server.requests[0]!.headers["x-prompt-cache-key"] ??
      server.requests[0]!.headers["session_id"];
    if (streamHeader !== undefined) {
      expect(String(streamHeader)).toBe(expectedSafe);
    }
  });

  it("8b. Zone 2 assistant entries omit [回答] and legacy labeled entries are stripped before the LLM request", async () => {
    const server = await startMockOpenAiServer((_req, idx) => ({
      kind: "sse",
      text: idx === 0 ? "你好呀" : "收到啦"
    }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_207_000;
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => (baseTs + 20) * 1000
    });

    const r1 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 1, content: "在吗", dedupKey: "dedup-label-1", ts: baseTs + 10 }),
      nowSec: baseTs + 10
    });
    expect(r1.ok).toBe(true);

    const epochRow = env.db
      .prepare<[string], { id: number }>("SELECT id FROM context_epochs WHERE epoch_key = ?")
      .get(r1.epochKey)!;
    const entriesAfterR1 = env.epochManager.getEntries(epochRow.id);
    const committedAssistant = entriesAfterR1.filter((e) => e.role === "assistant");
    expect(committedAssistant).toHaveLength(1);
    expect(committedAssistant[0]!.content).toBe("你好呀");
    expect(committedAssistant[0]!.content.startsWith("[回答]")).toBe(false);

    // Seed a legacy Zone 2 row with the old `[回答] [回答] ` prefix.
    env.epochManager.appendQaTurn(
      epochRow.id,
      groupId,
      "[提问] wx_alpha: 旧问题",
      "[回答] [回答] 你好呀",
      null,
      baseTs + 15
    );

    server.requests.length = 0;
    const r2 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 2, content: "再问一次", dedupKey: "dedup-label-2", ts: baseTs + 20 }),
      nowSec: baseTs + 20
    });
    expect(r2.ok).toBe(true);
    expect(server.requests).toHaveLength(1);

    const requestMsgs = server.requests[0]!.body.messages as Array<{
      role: string;
      content: unknown;
    }>;
    const assistantMsgs = requestMsgs.filter((m) => m.role === "assistant");
    expect(assistantMsgs.length).toBeGreaterThanOrEqual(2);
    const assistantJson = JSON.stringify(assistantMsgs);
    expect(assistantJson).toContain("你好呀");
    expect(assistantJson).not.toContain("[回答]");
  });

  it("9. web_search T1 answer (~500 chars) is not truncated at 240 and splits cleanly into <= max_reply_chunks chunks", async () => {
    const longSearchReply = [
      "一、今晚副本安排：" + "20:00 集合，20:30 开打，22:00 结束，记得提前十分钟上线检查装备。".repeat(3),
      "二、掉落路线：" + "先刷门口小怪，再打精英怪，最后开宝箱，别漏掉隐藏房间的收集品。".repeat(3),
      "三、配装建议：" + "优先堆暴击和冷却缩减，鞋子换移速，坦克记得带减伤饰品和药水。".repeat(3),
      "四、注意事项：" + "记得带药水，别抢坦克的仇恨，治疗优先保前排，输出站位分散。".repeat(3),
      "五、备用方案：" + "如果掉线就换副本，改打日常任务，或者去拍卖行看看新上架的装备。".repeat(3)
    ].join("\n");
    expect(longSearchReply.length).toBeGreaterThan(400);

    const server = await startMockOpenAiServer((_req, idx) => {
      if (idx === 0) {
        return {
          kind: "sse",
          toolCalls: [
            { id: "ws_chunk_1", name: "web_search", arguments: { query: "今晚副本攻略" } }
          ]
        };
      }
      return { kind: "sse", text: longSearchReply };
    });
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const { service: webSearchService, calls: searchCalls } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      usageSink: env.usageSink,
      clockMs: () => 1_766_207_000 * 1000
    });

    const result = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 1, content: "帮我查下今晚副本攻略", ts: 1_766_207_000 }),
      nowSec: 1_766_207_000
    });

    expect(searchCalls).toHaveLength(1);
    expect(result.ok).toBe(true);
    expect(result.reply.length).toBeGreaterThan(240);
    expect(result.chunks).toBeDefined();
    expect(result.chunks!.length).toBeGreaterThanOrEqual(2);
    expect(result.chunks!.length).toBeLessThanOrEqual(env.config.bot.max_reply_chunks);
    for (const chunk of result.chunks!) {
      expect(chunk.length).toBeGreaterThan(0);
      expect(chunk.length).toBeLessThanOrEqual(env.config.bot.max_search_reply_chars);
    }
    expect(result.chunks!.join("\n")).toBe(result.reply);
    // Full content preserved (not truncated at 240).
    expect(result.reply.replace(/\s+/g, "")).toBe(longSearchReply.replace(/\s+/g, ""));
    expect(result.reply).toContain("五、备用方案");
  });

  it("10. normal T1 turn (~400 chars, no search) splits into 2 chunks <= 240 instead of truncating", async () => {
    const longNormalReply = [
      "第一段：" + "今晚的活动安排已经确定，大家按时上线不要迟到，群里会提前十分钟提醒。".repeat(3),
      "第二段：" + "明天下午三点继续讨论下周计划，有空的群友可以提前准备一下想法。".repeat(3),
      "第三段：" + "周末副本的装备分配规则还是老样子，输出优先拿武器，坦克优先拿防具。".repeat(3),
      "第四段：" + "最后提醒一下大家早点休息，别熬夜太晚影响第二天上班和上学状态。".repeat(3)
    ].join("\n");
    expect(longNormalReply.length).toBeGreaterThan(380);

    const server = await startMockOpenAiServer(() => ({ kind: "sse", text: longNormalReply }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      usageSink: env.usageSink,
      clockMs: () => 1_766_208_000 * 1000
    });

    const result = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 1, content: "说说这周安排", ts: 1_766_208_000 }),
      nowSec: 1_766_208_000
    });

    expect(result.ok).toBe(true);
    expect(result.chunks).toBeDefined();
    expect(result.chunks!.length).toBe(2);
    for (const chunk of result.chunks!) {
      expect(chunk.length).toBeLessThanOrEqual(env.config.bot.max_reply_chars);
    }
    expect(result.reply.length).toBeGreaterThan(240);
    expect(result.chunks!.join("\n")).toBe(result.reply);
    expect(result.reply.replace(/\s+/g, "")).toBe(longNormalReply.replace(/\s+/g, ""));
  });

  it("11. explicit input.maxChars override still caps strictly with a single chunk", async () => {
    const longReply = "字".repeat(500);
    const server = await startMockOpenAiServer(() => ({ kind: "sse", text: longReply }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      usageSink: env.usageSink,
      clockMs: () => 1_766_209_000 * 1000
    });

    const result = await runner.runTurn({
      groupId: "grp_test_1",
      event: makeEvent({ seq: 1, content: "长一点回答", ts: 1_766_209_000 }),
      maxChars: 100,
      nowSec: 1_766_209_000
    });

    expect(result.ok).toBe(true);
    expect(result.chunks).toHaveLength(1);
    expect(result.chunks![0]).toBe(result.reply);
    expect(result.reply.length).toBeLessThanOrEqual(100);
  });

  it("12. T1 temperature=0.7 and proactive mode zero-tool, prefix-stable, [SKIP] skip without Zone 2 commit", async () => {
    const server = await startMockOpenAiServer((_req, idx) => {
      if (idx === 0) {
        return { kind: "sse", text: "正常回复" };
      }
      if (idx === 1) {
        return { kind: "sse", text: "续聊一句" };
      }
      if (idx === 2) {
        return {
          kind: "sse",
          toolCalls: [
            { id: "ws_proactive_1", name: "web_search", arguments: { query: "不该搜" } }
          ]
        };
      }
      return { kind: "sse", text: "[SKIP]" };
    });
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_210_000;
    const { service: webSearchService, calls: searchCalls } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => (baseTs + 30) * 1000
    });

    env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "前置闲聊",
      ts: baseTs
    });
    const q1 = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "今晚玩啥",
      ts: baseTs + 10
    });

    const r1 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 1, content: "今晚玩啥", ts: baseTs + 10, dedupKey: "pro-1" }),
      eventMsgId: q1.id,
      nowSec: baseTs + 10
    });
    expect(r1.ok).toBe(true);
    expect(r1.reply).toBe("正常回复");
    expect(T1_TEMPERATURE).toBe(0.7);
    expect(server.requests[0]!.body.temperature).toBe(0.7);

    const f1 = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_b:wx_beta",
      senderName: "wx_beta",
      content: "那明天呢",
      ts: baseTs + 20
    });
    const r2 = await runner.runTurn({
      groupId,
      event: makeEvent({
        seq: 2,
        senderName: "wx_beta",
        senderKey: "sig_b:wx_beta",
        content: "那明天呢",
        ts: baseTs + 20,
        dedupKey: "pro-2"
      }),
      eventMsgId: f1.id,
      proactiveMode: "followup",
      nowSec: baseTs + 20
    });
    expect(r2.ok).toBe(true);
    expect(r2.skipped).toBeFalsy();
    expect(r2.reply).toBe("续聊一句");
    expect(r2.chunks).toEqual(["续聊一句"]);
    expect(r2.committedToZone2).toBe(true);

    expect(server.requests).toHaveLength(2);
    const reqNormal = server.requests[0]!.body;
    const reqFollowup = server.requests[1]!.body;
    expect(reqFollowup.temperature).toBe(0.7);
    expect(JSON.stringify(reqFollowup.tools)).toBe(JSON.stringify(reqNormal.tools));
    const msgsNormal = reqNormal.messages as Array<Record<string, unknown>>;
    const msgsFollowup = reqFollowup.messages as Array<Record<string, unknown>>;
    expect(JSON.stringify(msgsFollowup.slice(0, 2))).toBe(JSON.stringify(msgsNormal.slice(0, 2)));
    expect(JSON.stringify(msgsFollowup[msgsFollowup.length - 1])).toContain("【续聊判断】");
    expect(JSON.stringify(msgsNormal[msgsNormal.length - 1])).not.toContain("【续聊判断】");

    // Ambient mode: tool call is blocked (zero tools), final [SKIP] writes 0 Zone 2 entries.
    const epochRow = env.db
      .prepare<[string], { id: number }>("SELECT id FROM context_epochs WHERE epoch_key = ?")
      .get(r2.epochKey)!;
    const entriesBefore = env.epochManager.getEntries(epochRow.id).length;
    const amb = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "大家聊得挺开心",
      ts: baseTs + 30
    });
    const r3 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 3, content: "大家聊得挺开心", ts: baseTs + 30, dedupKey: "pro-3" }),
      eventMsgId: amb.id,
      proactiveMode: "ambient",
      nowSec: baseTs + 30
    });
    expect(r3.ok).toBe(true);
    expect(r3.skipped).toBe(true);
    expect(r3.reply).toBe("");
    expect(r3.chunks).toEqual([]);
    expect(r3.committedToZone2).toBe(false);
    expect(searchCalls).toHaveLength(0);
    expect(env.epochManager.getEntries(epochRow.id)).toHaveLength(entriesBefore);
    const reqAmbient = server.requests[2]!.body;
    expect(JSON.stringify(reqAmbient.tools)).toBe(JSON.stringify(reqNormal.tools));
    const msgsAmbient = reqAmbient.messages as Array<Record<string, unknown>>;
    expect(JSON.stringify(msgsAmbient[msgsAmbient.length - 1])).toContain("【围观插话】");
  });

  it("13. 3-layer emoji anti-repeat: Zone 3 hint from last 5 replies, Zone 0/1/2 prefix byte-identical, hard strip of last-2 emojis before reply & Zone 2 commit", async () => {
    const replies = ["哈哈😹", "好耶🔥😹", "这次用❤️和😹和🔥", "🎉", "❤"];
    const server = await startMockOpenAiServer((_req, idx) => ({
      kind: "sse",
      text: replies[idx] ?? "多余回复"
    }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_220_000;
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => (baseTs + 50) * 1000
    });

    const runOne = async (seq: number) => {
      const ts = baseTs + seq * 10;
      const q = env.messagesRepo.insertMessage({
        groupId,
        senderKey: "sig_a:wx_alpha",
        senderName: "wx_alpha",
        content: `第${seq}个问题`,
        ts
      });
      return runner.runTurn({
        groupId,
        event: makeEvent({ seq, content: `第${seq}个问题`, ts, dedupKey: `emoji-${seq}` }),
        eventMsgId: q.id,
        nowSec: ts
      });
    };

    const r1 = await runOne(1);
    expect(r1.ok).toBe(true);
    expect(r1.reply).toBe("哈哈😹");

    const r2 = await runOne(2);
    expect(r2.ok).toBe(true);
    expect(r2.reply).toBe("好耶🔥");

    const r3 = await runOne(3);
    expect(r3.ok).toBe(true);
    expect(r3.reply).toBe("这次用❤️和和");

    const r4 = await runOne(4);
    expect(r4.ok).toBe(true);
    expect(r4.reply).toBe("🎉");

    const r5 = await runOne(5);
    expect(r5.ok).toBe(true);
    expect(r5.reply).toBe("❤");

    expect(server.requests).toHaveLength(5);
    const bodies = server.requests.map((r) => r.body);
    const msgLists = bodies.map((b) => b.messages as Array<Record<string, unknown>>);

    // Zone 0/1/2 prefix byte-identical across turns; hint only lives in Zone 3 tail.
    for (let i = 0; i < msgLists.length; i += 1) {
      expect(JSON.stringify(msgLists[i]![0])).toBe(JSON.stringify(msgLists[0]![0]));
      const zone2Only = msgLists[i]!.slice(0, -1);
      for (const msg of zone2Only) {
        expect(JSON.stringify(msg)).not.toContain("[表达提醒]");
      }
      if (i > 0) {
        const prevZone2 = msgLists[i - 1]!.slice(0, -1);
        expect(JSON.stringify(msgLists[i]!.slice(0, prevZone2.length))).toBe(
          JSON.stringify(prevZone2)
        );
      }
    }

    const tail = (i: number) => JSON.stringify(msgLists[i]!.at(-1));
    // Turn 1: no prior replies -> no hint.
    expect(tail(0)).not.toContain("[表达提醒]");
    // Turn 2: hint from last reply (😹) with positive rotation wording.
    expect(tail(1)).toContain("[表达提醒]");
    expect(tail(1)).toContain("最近刚用过 😹");
    expect(tail(1)).toContain("优先换其他不同类型的 emoji");
    // Turn 3: last replies are 好耶🔥 and 哈哈😹 (newest first).
    expect(tail(2)).toContain("最近刚用过 🔥 😹");
    // Turn 5: last 5 replies dedupe ❤️ by normalized key and keep first-seen form.
    expect(tail(4)).toContain("最近刚用过 🎉 ❤️ 🔥 😹");
    expect(tail(4)).toContain("优先换其他不同类型的 emoji");

    // Hard Layer 3 strip happens before reply return and Zone 2 commit.
    const epochRow = env.db
      .prepare<[string], { id: number }>("SELECT id FROM context_epochs WHERE epoch_key = ?")
      .get(r1.epochKey)!;
    const assistantEntries = env.epochManager
      .getEntries(epochRow.id)
      .filter((entry) => entry.role === "assistant")
      .map((entry) => entry.content);
    expect(assistantEntries).toEqual(["哈哈😹", "好耶🔥", "这次用❤️和和", "🎉", "❤"]);
    // Emoji-only reply stripped to empty is kept intact, never replaced by fallback.
    expect(r5.reply).not.toBe(DSML_EMPTY_FALLBACK);
    expect(r5.reply.trim().length).toBeGreaterThan(0);
  });

  it("14. emoji recent-reply collection falls back to isSelf messages in the ambient pool", async () => {
    const server = await startMockOpenAiServer(() => ({
      kind: "sse",
      text: "好的☀️和🎉"
    }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_230_000;
    env.messagesRepo.insertBotReply({
      groupId,
      botName: "testbot",
      content: "昨天说过☀️",
      ts: baseTs
    });
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => (baseTs + 20) * 1000
    });
    const q = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "在吗",
      ts: baseTs + 10
    });
    const r = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 1, content: "在吗", ts: baseTs + 10, dedupKey: "emoji-fallback-1" }),
      eventMsgId: q.id,
      nowSec: baseTs + 10
    });
    expect(r.ok).toBe(true);
    expect(r.reply).toBe("好的和🎉");
    const msgs = server.requests[0]!.body.messages as Array<Record<string, unknown>>;
    expect(JSON.stringify(msgs.at(-1))).toContain("最近刚用过 ☀️");
  });

  it("15. proactive reply consisting solely of a blocked repeated emoji skips silently without Zone 2 commit", async () => {
    const replies = ["哈哈😹", "😹", "多余回复"];
    const server = await startMockOpenAiServer((_req, idx) => ({
      kind: "sse",
      text: replies[idx] ?? "多余回复"
    }));
    cleanups.push(server.close);

    const env = setupTestEnv(server.baseUrl);
    const groupId = "grp_test_1";
    const baseTs = 1_766_240_000;
    const { service: webSearchService } = makeMockWebSearchService();
    const runner = new T1AgentRunner({
      config: env.config,
      db: env.db,
      messagesRepo: env.messagesRepo,
      memoryRepo: env.memoryRepo,
      mediaRepo: env.mediaRepo,
      epochManager: env.epochManager,
      webSearchService,
      clockMs: () => (baseTs + 30) * 1000
    });

    const q = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_a:wx_alpha",
      senderName: "wx_alpha",
      content: "第一问",
      ts: baseTs + 10
    });
    const r1 = await runner.runTurn({
      groupId,
      event: makeEvent({ seq: 1, content: "第一问", ts: baseTs + 10, dedupKey: "pro-emoji-1" }),
      eventMsgId: q.id,
      nowSec: baseTs + 10
    });
    expect(r1.ok).toBe(true);
    expect(r1.reply).toBe("哈哈😹");

    const epochRow = env.db
      .prepare<[string], { id: number }>("SELECT id FROM context_epochs WHERE epoch_key = ?")
      .get(r1.epochKey)!;
    const entriesBefore = env.epochManager.getEntries(epochRow.id).length;

    const amb = env.messagesRepo.insertMessage({
      groupId,
      senderKey: "sig_b:wx_beta",
      senderName: "wx_beta",
      content: "群里有人接话吗",
      ts: baseTs + 20
    });
    const r2 = await runner.runTurn({
      groupId,
      event: makeEvent({
        seq: 2,
        senderName: "wx_beta",
        senderKey: "sig_b:wx_beta",
        content: "群里有人接话吗",
        ts: baseTs + 20,
        dedupKey: "pro-emoji-2"
      }),
      eventMsgId: amb.id,
      proactiveMode: "ambient",
      nowSec: baseTs + 20
    });
    expect(r2.ok).toBe(true);
    expect(r2.skipped).toBe(true);
    expect(r2.reply).toBe("");
    expect(r2.chunks).toEqual([]);
    expect(r2.committedToZone2).toBe(false);
    expect(env.epochManager.getEntries(epochRow.id)).toHaveLength(entriesBefore);
  });
});
