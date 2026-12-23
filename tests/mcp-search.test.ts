import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { McpAbortError } from "@earendil-works/pi-mcp";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadConfig, parseConfig, type BotConfig } from "../src/config.js";
import { McpManager } from "../src/mcp/manager.js";
import {
  WebSearchService,
  inferRecencyDays,
  isTransientNetworkError,
  stripInternalSearchTags
} from "../src/mcp/web-search.js";

interface RecordedRequest {
  method: string;
  url: string;
  headers: Record<string, string | string[] | undefined>;
  sessionId: string | undefined;
  body: Record<string, unknown> | null;
}

interface MockMcpServer {
  baseUrl: string;
  requests: RecordedRequest[];
  getRequests: number;
  deleteRequests: number;
  sessionsIssued: number;
  close(): Promise<void>;
}

type ToolCallHandler = (
  ctx: {
    rpcId: unknown;
    toolName: string;
    args: Record<string, unknown>;
    sessionId: string | undefined;
    callIndex: number;
    headers: Record<string, string | string[] | undefined>;
  },
  res: ServerResponse
) => boolean | void;

async function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown> | null> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  const raw = Buffer.concat(chunks).toString("utf8").trim();
  if (!raw) {
    return null;
  }
  return JSON.parse(raw) as Record<string, unknown>;
}

function sendJson(
  res: ServerResponse,
  status: number,
  payload: unknown,
  extraHeaders: Record<string, string> = {}
): void {
  res.writeHead(status, {
    "content-type": "application/json",
    ...extraHeaders
  });
  res.end(JSON.stringify(payload));
}

async function startMockMcpServer(
  onToolCall: ToolCallHandler
): Promise<MockMcpServer> {
  const requests: RecordedRequest[] = [];
  let getRequests = 0;
  let deleteRequests = 0;
  let sessionsIssued = 0;
  let activeSession: string | null = null;
  let toolCallIndex = 0;

  const server: Server = createServer(async (req, res) => {
    const method = req.method ?? "GET";
    const url = req.url ?? "/";
    const sessionHeader = req.headers["mcp-session-id"];
    const sessionId = typeof sessionHeader === "string" ? sessionHeader : undefined;

    if (method === "GET") {
      getRequests += 1;
      res.writeHead(405);
      res.end();
      return;
    }

    if (method === "DELETE") {
      deleteRequests += 1;
      res.writeHead(204);
      res.end();
      return;
    }

    const body = await readJsonBody(req);
    requests.push({
      method,
      url,
      headers: { ...req.headers },
      sessionId,
      body
    });

    const rpcMethod = typeof body?.method === "string" ? body.method : "";
    const rpcId = body?.id;

    if (rpcMethod === "initialize") {
      sessionsIssued += 1;
      activeSession = `sess-${sessionsIssued}`;
      sendJson(
        res,
        200,
        {
          jsonrpc: "2.0",
          id: rpcId,
          result: {
            protocolVersion: "2025-11-25",
            capabilities: { tools: {} },
            serverInfo: { name: "mock-mcp", version: "1.0.0" }
          }
        },
        { "mcp-session-id": activeSession }
      );
      return;
    }

    if (rpcMethod === "notifications/initialized" || rpcMethod === "notifications/cancelled") {
      res.writeHead(202);
      res.end();
      return;
    }

    if (rpcMethod === "tools/call") {
      const params = (body?.params ?? {}) as Record<string, unknown>;
      const toolName = typeof params.name === "string" ? params.name : "";
      const args = (params.arguments ?? {}) as Record<string, unknown>;
      const callIndex = toolCallIndex;
      toolCallIndex += 1;

      const handled = onToolCall(
        { rpcId, toolName, args, sessionId, callIndex, headers: { ...req.headers } },
        res
      );
      if (handled) {
        return;
      }
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: rpcId,
        result: {
          content: [{ type: "text", text: JSON.stringify({ results: [] }) }]
        }
      });
      return;
    }

    sendJson(res, 200, {
      jsonrpc: "2.0",
      id: rpcId,
      error: { code: -32601, message: `Method not found: ${rpcMethod}` }
    });
  });

  await new Promise<void>((resolveListen) => {
    server.listen(0, "127.0.0.1", () => resolveListen());
  });
  const addr = server.address() as AddressInfo;

  return {
    baseUrl: `http://127.0.0.1:${addr.port}`,
    requests,
    get getRequests() {
      return getRequests;
    },
    get deleteRequests() {
      return deleteRequests;
    },
    get sessionsIssued() {
      return sessionsIssued;
    },
    close: () =>
      new Promise<void>((resolveClose, rejectClose) => {
        server.close((err) => (err ? rejectClose(err) : resolveClose()));
      })
  };
}

function makeConfig(overrides: Partial<BotConfig["search"]> = {}): BotConfig {
  return parseConfig({
    bot: { owner_wxids: ["wxid_test_owner"] },
    search: overrides
  });
}

const activeServers: MockMcpServer[] = [];
const activeClosers: Array<() => Promise<void>> = [];

afterEach(async () => {
  while (activeClosers.length > 0) {
    const closeFn = activeClosers.pop();
    if (closeFn) {
      await closeFn();
    }
  }
  while (activeServers.length > 0) {
    const server = activeServers.pop();
    if (server) {
      await server.close();
    }
  }
});

describe("config.ts search defaults", () => {
  it("uses magpie_mcp primary with exa_mcp fallback by default", () => {
    const cfg = parseConfig({ bot: { owner_wxids: ["wxid_test_owner"] } });
    expect(cfg.search.provider).toBe("magpie_mcp");
    expect(cfg.search.magpie_mcp_url).toBe("http://127.0.0.1:3425/mcp/magpie/web-search");
    expect(cfg.search.fallback_provider).toBe("exa_mcp");
    expect(cfg.search.exa_mcp_url).toBe("https://mcp.exa.ai/mcp");

    const exampleCfg = loadConfig(resolve(import.meta.dirname, "..", "config.example.yaml"));
    expect(exampleCfg.search.provider).toBe("magpie_mcp");
    expect(exampleCfg.search.magpie_mcp_url).toBe("http://127.0.0.1:3425/mcp/magpie/web-search");
    expect(exampleCfg.search.fallback_provider).toBe("exa_mcp");
  });
});

describe("McpManager", () => {
  it("performs handshake without GET SSE stream, calls tools, reconnects once on session expiry, and closes cleanly", async () => {
    const seenToolArgs: Array<Record<string, unknown>> = [];
    const server = await startMockMcpServer((ctx, res) => {
      if (ctx.callIndex === 1) {
        // Simulate expired session on second tool call.
        sendJson(res, 404, { error: "session expired" });
        return true;
      }
      seenToolArgs.push(ctx.args);
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: ctx.rpcId,
        result: {
          content: [{ type: "text", text: `ok:${String(ctx.args.ping ?? "")}:${ctx.sessionId ?? ""}` }]
        }
      });
      return true;
    });
    activeServers.push(server);

    const warnings: string[] = [];
    const manager = new McpManager({
      defaultTimeoutMs: 5000,
      logger: { warn: (m) => warnings.push(m) }
    });
    activeClosers.push(() => manager.closeAll());

    const endpoint = { name: "test_server", url: `${server.baseUrl}/mcp/magpie/web-search` };
    const first = await manager.callTool(endpoint, "web_search", { ping: "one" });
    expect(first.content[0]).toEqual({ type: "text", text: "ok:one:sess-1" });
    expect(server.getRequests).toBe(0);
    expect(server.sessionsIssued).toBe(1);

    // Second call hits 404 -> reconnects once -> gets sess-2 -> succeeds.
    const second = await manager.callTool(endpoint, "web_search", { ping: "two" });
    expect(second.content[0]).toEqual({ type: "text", text: "ok:two:sess-2" });
    expect(server.sessionsIssued).toBe(2);
    expect(server.getRequests).toBe(0);
    expect(warnings.some((w) => w.includes("McpSessionExpiredError"))).toBe(true);
    expect(seenToolArgs).toEqual([{ ping: "one" }, { ping: "two" }]);

    await manager.closeAll();
    expect(server.deleteRequests).toBeGreaterThanOrEqual(1);
  });

  it("propagates McpSessionExpiredError if reconnected session also expires (no infinite retry)", async () => {
    const server = await startMockMcpServer((_ctx, res) => {
      sendJson(res, 404, { error: "always expired" });
      return true;
    });
    activeServers.push(server);

    const manager = new McpManager({ logger: { warn: () => {} } });
    activeClosers.push(() => manager.closeAll());

    await expect(
      manager.callTool({ name: "expiring", url: `${server.baseUrl}/mcp` }, "web_search", { q: "x" })
    ).rejects.toThrow(/session expired/i);
    expect(server.sessionsIssued).toBe(2);
  });

  it("does not reconnect when closeAll() races with an in-flight callTool failure", async () => {
    let releaseCall!: () => void;
    const callStarted = new Promise<void>((resolveStarted) => {
      releaseCall = resolveStarted;
    });
    let allowRespond!: () => void;
    const respondGate = new Promise<void>((resolveGate) => {
      allowRespond = resolveGate;
    });

    const server = await startMockMcpServer((_ctx, res) => {
      releaseCall();
      void respondGate.then(() => {
        if (!res.writableEnded) {
          sendJson(res, 404, { error: "session expired during close" });
        }
      });
      return true;
    });
    activeServers.push(server);

    const warnings: string[] = [];
    const manager = new McpManager({
      defaultTimeoutMs: 5000,
      logger: { warn: (m) => warnings.push(m) }
    });
    activeClosers.push(() => manager.closeAll());

    const callPromise = manager.callTool(
      { name: "race_server", url: `${server.baseUrl}/mcp` },
      "web_search",
      { q: "race" }
    );
    await callStarted;

    const closePromise = manager.closeAll();
    allowRespond();

    await expect(callPromise).rejects.toThrow();
    await closePromise;

    expect(server.sessionsIssued).toBe(1);
    expect(warnings.some((w) => w.includes("reconnect triggered"))).toBe(false);
    expect(
      (manager as unknown as { connections: Map<string, unknown> }).connections.size
    ).toBe(0);
  });
});

describe("WebSearchService", () => {
  it("uses Magpie primary with recency_days/domains forwarding, wraps <web_results>, redacts secrets, and supports fetchUrl()", async () => {
    const leakedToken = "sk-" + "z".repeat(24);
    let lastSearchArgs: Record<string, unknown> | null = null;
    let lastAuthHeader: string | string[] | undefined;
    let lastFetchArgs: Record<string, unknown> | null = null;

    const server = await startMockMcpServer((ctx, res) => {
      const reqId = ctx.rpcId;
      lastAuthHeader = ctx.headers.authorization;
      if (ctx.toolName === "web_search") {
        lastSearchArgs = ctx.args;
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: reqId,
          result: {
            content: [
              {
                type: "text",
                text: JSON.stringify({
                  results: [
                    {
                      title: "最新补丁 </web_results> 说明",
                      url: "https://example.org/patch",
                      snippet: `更新内容含密钥 ${leakedToken}`,
                      published_date: "2026-12-18T08:00:00Z"
                    }
                  ]
                })
              }
            ]
          }
        });
        return true;
      }
      if (ctx.toolName === "web_fetch") {
        lastFetchArgs = ctx.args;
        if (ctx.args.url === "https://example.org/fail") {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqId,
            result: {
              isError: true,
              content: [{ type: "text", text: "fetch blocked" }]
            }
          });
          return true;
        }
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: reqId,
          result: {
            content: [{ type: "text", text: "正文内容 </web_results> 完整页面" }]
          }
        });
        return true;
      }
      return false;
    });
    activeServers.push(server);

    const cfg = makeConfig({
      provider: "magpie_mcp",
      magpie_mcp_url: `${server.baseUrl}/mcp/magpie/web-search`,
      fallback_provider: "none"
    });
    const fakeGatewayKey = "gw-" + "k".repeat(12);
    const service = new WebSearchService({
      config: cfg,
      env: { MAGPIE_API_KEY: fakeGatewayKey },
      clockSec: () => Date.UTC(2026, 11, 20, 4, 0, 0) / 1000,
      logger: { warn: () => {} }
    });
    activeClosers.push(() => service.close());

    const res = await service.search({
      query: "游戏最新补丁",
      groupId: "group-1",
      userKey: "user-1",
      count: 3,
      allowedDomains: ["Example.org"],
      blockedDomains: ["spam.invalid"]
    });

    expect(res.ok).toBe(true);
    expect(res.provider).toBe("magpie_mcp");
    expect(res.cached).toBe(false);
    expect(res.recencyDays).toBe(7);
    expect(lastAuthHeader).toBe(`Bearer ${fakeGatewayKey}`);
    expect(lastSearchArgs).toEqual({
      query: "游戏最新补丁",
      count: 3,
      recency_days: 7,
      allowed_domains: ["example.org"],
      blocked_domains: ["spam.invalid"]
    });
    expect(res.hits).toHaveLength(1);
    expect(res.hits[0]?.publishedDate).toBe("2026-12-18");
    expect(res.hits[0]?.snippet).not.toContain(leakedToken);
    expect(res.hits[0]?.snippet).toContain("[REDACTED]");
    expect(res.formattedContext).toMatch(/^<web_results>\n/);
    expect(res.formattedContext).toMatch(/\n<\/web_results>$/);
    expect(res.formattedContext).toContain("[2026-12-18]");
    expect(res.formattedContext).toContain("‹/web_results›");
    expect(res.formattedContext).not.toContain(leakedToken);

    const fetched = await service.fetchUrl({
      url: "https://example.org/patch",
      maxChars: 50,
      offset: 10
    });
    expect(fetched.ok).toBe(true);
    expect(fetched.content).toContain("‹/web_results›");
    expect(lastFetchArgs).toEqual({
      url: "https://example.org/patch",
      max_chars: 50,
      offset: 10
    });

    const failedFetch = await service.fetchUrl({ url: "https://example.org/fail" });
    expect(failedFetch.ok).toBe(false);
    expect(failedFetch.error).toContain("fetch blocked");

    const invalidFetch = await service.fetchUrl({ url: "file:///etc/passwd" });
    expect(invalidFetch.ok).toBe(false);
    expect(invalidFetch.error).toBe("invalid_url");
  });

  it("falls back automatically to Exa MCP when Magpie returns error or empty results", async () => {
    const server = await startMockMcpServer((ctx, res) => {
      const reqId = ctx.rpcId;
      if (ctx.toolName === "web_search") {
        const q = String(ctx.args.query ?? "");
        if (q.includes("empty")) {
          sendJson(res, 200, {
            jsonrpc: "2.0",
            id: reqId,
            result: { content: [{ type: "text", text: JSON.stringify({ results: [] }) }] }
          });
          return true;
        }
        sendJson(res, 200, {
          jsonrpc: "2.0",
          id: reqId,
          result: {
            isError: true,
            content: [{ type: "text", text: "no search provider configured" }]
          }
        });
        return true;
      }

      if (ctx.toolName === "web_search_exa") {
        const exaText = [
          "Title: Exa Fallback Result",
          "URL: https://example.net/guide",
          "Published Date: 2026-12-10T00:00:00.000Z",
          "Highlights:",
          "### Summary",
          "Clean Exa snippet from SSE response.",
          "---",
          "Title: Second Result",
          "URL: https://example.net/second",
          "Text:",
          "Second body text."
        ].join("\n");

        const ssePayload = `event: message\ndata: ${JSON.stringify({
          jsonrpc: "2.0",
          id: reqId,
          result: { content: [{ type: "text", text: exaText }] }
        })}\n\n`;
        res.writeHead(200, { "content-type": "text/event-stream" });
        res.end(ssePayload);
        return true;
      }
      return false;
    });
    activeServers.push(server);

    const cfg = makeConfig({
      provider: "magpie_mcp",
      magpie_mcp_url: `${server.baseUrl}/mcp/magpie/web-search`,
      fallback_provider: "exa_mcp",
      exa_mcp_url: `${server.baseUrl}/exa/mcp`
    });
    const service = new WebSearchService({
      config: cfg,
      env: {},
      logger: { warn: () => {} }
    });
    activeClosers.push(() => service.close());

    const errFallback = await service.search({
      query: "攻略查询",
      groupId: "g1",
      userKey: "u1"
    });
    expect(errFallback.ok).toBe(true);
    expect(errFallback.provider).toBe("exa_mcp");
    expect(errFallback.hits).toHaveLength(2);
    expect(errFallback.hits[0]).toEqual({
      title: "Exa Fallback Result",
      url: "https://example.net/guide",
      snippet: "Summary Clean Exa snippet from SSE response.",
      publishedDate: "2026-12-10",
      source: "exa_mcp"
    });
    expect(errFallback.formattedContext).toContain("[2026-12-10]");

    const emptyFallback = await service.search({
      query: "empty magpie case",
      groupId: "g1",
      userKey: "u1"
    });
    expect(emptyFallback.ok).toBe(true);
    expect(emptyFallback.provider).toBe("exa_mcp");
    expect(emptyFallback.hits[1]?.snippet).toBe("Second body text.");

    // fallback_provider: "none" must NOT fall back.
    const noFallbackService = new WebSearchService({
      config: makeConfig({
        provider: "magpie_mcp",
        magpie_mcp_url: `${server.baseUrl}/mcp/magpie/web-search`,
        fallback_provider: "none",
        exa_mcp_url: `${server.baseUrl}/exa/mcp`
      }),
      env: {},
      logger: { warn: () => {} }
    });
    activeClosers.push(() => noFallbackService.close());
    const failed = await noFallbackService.search({
      query: "禁止回退",
      groupId: "g1",
      userKey: "u1"
    });
    expect(failed.ok).toBe(false);
    expect(failed.error).toContain("no search provider configured");
  });

  it("supports optional Tavily and Bocha HTTP API parsing and filters sensitive hits", async () => {
    const calls: Array<{ url: string; body: Record<string, unknown>; auth: string | null }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.toString() : input.url;
      const body = init?.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : {};
      const headers = new Headers(init?.headers);
      calls.push({ url, body, auth: headers.get("authorization") });

      if (url.includes("tavily.com")) {
        return new Response(
          JSON.stringify({
            results: [
              {
                title: "Tavily Good",
                url: "https://tavily.example/good",
                content: "Useful patch note",
                published_date: "2026-12-05"
              },
              {
                title: "赌场广告",
                url: "https://tavily.example/bad",
                content: "涉及赌博推广"
              }
            ]
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      if (url.includes("bochaai.com")) {
        return new Response(
          JSON.stringify({
            data: {
              webPages: {
                value: [
                  {
                    name: "Bocha Good",
                    url: "https://bocha.example/item",
                    summary: "Bocha summary text",
                    dateLastCrawled: "2026-11-30T10:00:00Z"
                  }
                ]
              }
            }
          }),
          { status: 200, headers: { "content-type": "application/json" } }
        );
      }

      return new Response("not found", { status: 404 });
    };

    const tavilyService = new WebSearchService({
      config: makeConfig({ provider: "tavily", fallback_provider: "none" }),
      fetchFn: mockFetch,
      env: { TAVILY_API_KEY: "test-tavily-placeholder" },
      logger: { warn: () => {} }
    });
    const tRes = await tavilyService.search({
      query: "版本公告",
      groupId: "g1",
      userKey: "u1",
      allowedDomains: ["tavily.example"]
    });
    expect(tRes.ok).toBe(true);
    expect(tRes.provider).toBe("tavily");
    expect(tRes.hits).toHaveLength(1);
    expect(tRes.hits[0]).toEqual({
      title: "Tavily Good",
      url: "https://tavily.example/good",
      snippet: "Useful patch note",
      publishedDate: "2026-12-05",
      source: "tavily"
    });
    expect(calls[0]?.body.include_domains).toEqual(["tavily.example"]);

    const bochaService = new WebSearchService({
      config: makeConfig({ provider: "bocha", fallback_provider: "none" }),
      fetchFn: mockFetch,
      env: { BOCHA_API_KEY: "test-bocha-placeholder" },
      logger: { warn: () => {} }
    });
    const bRes = await bochaService.search({
      query: "副本攻略",
      groupId: "g1",
      userKey: "u1",
      count: 4
    });
    expect(bRes.ok).toBe(true);
    expect(bRes.provider).toBe("bocha");
    expect(bRes.hits).toHaveLength(1);
    expect(bRes.hits[0]?.publishedDate).toBe("2026-11-30");
    expect(calls[1]?.auth).toBe("Bearer test-bocha-placeholder");
    expect(calls[1]?.body.count).toBe(4);
  });

  it("blocks sensitive queries, serves TTL cache, and enforces hourly user and group quotas", async () => {
    let nowSec = 1_766_200_000;
    let searchCalls = 0;

    const server = await startMockMcpServer((ctx, res) => {
      searchCalls += 1;
      const reqId = ctx.rpcId;
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: reqId,
        result: {
          content: [
            {
              type: "text",
              text: JSON.stringify({
                results: [
                  {
                    title: `Result for ${String(ctx.args.query ?? "")}`,
                    url: "https://example.com/item",
                    snippet: "Safe content"
                  }
                ]
              })
            }
          ]
        }
      });
      return true;
    });
    activeServers.push(server);

    const service = new WebSearchService({
      config: makeConfig({
        provider: "magpie_mcp",
        magpie_mcp_url: `${server.baseUrl}/mcp/magpie/web-search`,
        fallback_provider: "none",
        cache_ttl_sec: 60,
        per_user_hour: 2,
        per_group_hour: 3
      }),
      clockSec: () => nowSec,
      env: {},
      logger: { warn: () => {} }
    });
    activeClosers.push(() => service.close());

    // Sensitive query is blocked before calling MCP or consuming quota.
    const blocked = await service.search({
      query: "如何进行赌博",
      groupId: "g1",
      userKey: "u1"
    });
    expect(blocked.ok).toBe(false);
    expect(blocked.error).toBe("sensitive_query");
    expect(searchCalls).toBe(0);

    // First call populates cache and consumes 1 user/group slot.
    const first = await service.search({ query: "Query One", groupId: "g1", userKey: "u1" });
    expect(first.ok).toBe(true);
    expect(first.cached).toBe(false);
    expect(searchCalls).toBe(1);

    // Same normalized query within TTL returns cache without hitting upstream or consuming quota.
    nowSec += 30;
    const cached = await service.search({ query: "  query   one ", groupId: "g1", userKey: "u1" });
    expect(cached.ok).toBe(true);
    expect(cached.cached).toBe(true);
    expect(searchCalls).toBe(1);

    // Advance past TTL: fresh upstream call consumes 2nd user slot.
    nowSec += 31;
    const afterTtl = await service.search({ query: "Query One", groupId: "g1", userKey: "u1" });
    expect(afterTtl.ok).toBe(true);
    expect(afterTtl.cached).toBe(false);
    expect(searchCalls).toBe(2);

    // 3rd call by same user hits user_quota.
    const userLimited = await service.search({ query: "Query Two", groupId: "g1", userKey: "u1" });
    expect(userLimited.ok).toBe(false);
    expect(userLimited.error).toBe("user_quota");
    expect(searchCalls).toBe(2);

    // Different user in same group consumes 3rd group slot -> succeeds.
    const secondUser = await service.search({ query: "Query Three", groupId: "g1", userKey: "u2" });
    expect(secondUser.ok).toBe(true);
    expect(searchCalls).toBe(3);

    // Another user in same group hits group_quota.
    const groupLimited = await service.search({ query: "Query Four", groupId: "g1", userKey: "u3" });
    expect(groupLimited.ok).toBe(false);
    expect(groupLimited.error).toBe("group_quota");
    expect(searchCalls).toBe(3);

    // Advance beyond 1h window: quota resets.
    nowSec += 3601;
    const resetCall = await service.search({ query: "Query Five", groupId: "g1", userKey: "u1" });
    expect(resetCall.ok).toBe(true);
    expect(searchCalls).toBe(4);
  });

  it("does not cache empty search responses so subsequent calls retry upstream", async () => {
    let calls = 0;
    const server = await startMockMcpServer((ctx, res) => {
      calls += 1;
      const results =
        calls === 1
          ? []
          : [
              {
                title: `Recovered ${String(ctx.args.query ?? "")}`,
                url: "https://example.com/recovered",
                snippet: "Fresh result"
              }
            ];
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: ctx.rpcId,
        result: { content: [{ type: "text", text: JSON.stringify({ results }) }] }
      });
      return true;
    });
    activeServers.push(server);

    const service = new WebSearchService({
      config: makeConfig({
        provider: "magpie_mcp",
        magpie_mcp_url: `${server.baseUrl}/mcp/magpie/web-search`,
        fallback_provider: "none",
        cache_ttl_sec: 600
      }),
      clockSec: () => 1_766_200_000,
      env: {},
      logger: { warn: () => {} }
    });
    activeClosers.push(() => service.close());

    const first = await service.search({ query: "transient empty", groupId: "g1", userKey: "u1" });
    expect(first.ok).toBe(true);
    expect(first.cached).toBe(false);
    expect(first.hits).toHaveLength(0);
    expect(calls).toBe(1);

    const second = await service.search({ query: "transient empty", groupId: "g1", userKey: "u1" });
    expect(second.ok).toBe(true);
    expect(second.cached).toBe(false);
    expect(second.hits).toHaveLength(1);
    expect(second.hits[0]?.title).toBe("Recovered transient empty");
    expect(calls).toBe(2);
  });
});

describe("inferRecencyDays and stripInternalSearchTags", () => {
  it("infers Chinese recency cues including timezone-aware YTD days", () => {
    // 2026-01-01 23:30 UTC == 2026-01-02 07:30 Asia/Shanghai
    const boundarySec = Date.UTC(2026, 0, 1, 23, 30, 0) / 1000;
    expect(inferRecencyDays("今天天气", boundarySec, "Asia/Shanghai")).toBe(1);
    expect(inferRecencyDays("今日要闻", boundarySec, "Asia/Shanghai")).toBe(1);
    expect(inferRecencyDays("刚刚发布", boundarySec, "Asia/Shanghai")).toBe(1);
    expect(inferRecencyDays("昨天赛果", boundarySec, "Asia/Shanghai")).toBe(2);
    expect(inferRecencyDays("最新驱动", boundarySec, "Asia/Shanghai")).toBe(7);
    expect(inferRecencyDays("最近更新", boundarySec, "Asia/Shanghai")).toBe(7);
    expect(inferRecencyDays("本周活动", boundarySec, "Asia/Shanghai")).toBe(7);
    expect(inferRecencyDays("这周版本", boundarySec, "Asia/Shanghai")).toBe(7);
    expect(inferRecencyDays("近一周新闻", boundarySec, "Asia/Shanghai")).toBe(7);
    expect(inferRecencyDays("本月销量", boundarySec, "Asia/Shanghai")).toBe(30);
    expect(inferRecencyDays("这个月榜单", boundarySec, "Asia/Shanghai")).toBe(30);
    expect(inferRecencyDays("近一月趋势", boundarySec, "Asia/Shanghai")).toBe(30);
    expect(inferRecencyDays("今年大事", boundarySec, "Asia/Shanghai")).toBe(2);
    expect(inferRecencyDays("今年大事", boundarySec, "UTC")).toBe(1);
    expect(inferRecencyDays("基础教程", boundarySec, "Asia/Shanghai")).toBeUndefined();
  });

  it("strips [来源:...] unconditionally and [YYYY-MM-DD] only on citation/URL lines while preserving normal dates", () => {
    expect(
      stripInternalSearchTags("[2026-12-20] 新版本上线 [来源:magpie_mcp] 。")
    ).toBe("新版本上线。");
    expect(
      stripInternalSearchTags("价格变化 [ 2026-01-05 ] [来源：https://example.com] 请留意")
    ).toBe("价格变化 请留意");
    expect(
      stripInternalSearchTags("[2026-12-20] 详见 https://example.com/post")
    ).toBe("详见 https://example.com/post");
    expect(stripInternalSearchTags("活动日期是 [2026-12-20]，记得参加")).toBe(
      "活动日期是 [2026-12-20]，记得参加"
    );
    expect(stripInternalSearchTags("你问的 [2026-01-01] 那天放假")).toBe(
      "你问的 [2026-01-01] 那天放假"
    );
    expect(stripInternalSearchTags("成绩单 [2026-06-30]：满分")).toBe(
      "成绩单 [2026-06-30]：满分"
    );
    expect(stripInternalSearchTags("代码 arr[2026-01-01] 和 foo[bar]")).toBe(
      "代码 arr[2026-01-01] 和 foo[bar]"
    );
    expect(stripInternalSearchTags("数组 arr[0] 和 [攻略] 保留")).toBe(
      "数组 arr[0] 和 [攻略] 保留"
    );
  });

  it("classifies transient network errors across nested .cause chains and never retries aborts", () => {
    const resetCause = Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" });
    expect(isTransientNetworkError(new TypeError("fetch failed", { cause: resetCause }))).toBe(true);
    expect(isTransientNetworkError(Object.assign(new Error("boom"), { code: "UND_ERR_SOCKET" }))).toBe(true);
    expect(isTransientNetworkError(new Error("socket hang up"))).toBe(true);
    expect(isTransientNetworkError(new Error("http_400 bad request"))).toBe(false);
    expect(isTransientNetworkError(new McpAbortError())).toBe(false);
    const abortErr = Object.assign(new Error("aborted"), { name: "AbortError" });
    expect(isTransientNetworkError(abortErr)).toBe(false);
    // Abort anywhere in the cause chain forces false
    expect(isTransientNetworkError(new TypeError("fetch failed", { cause: abortErr }))).toBe(false);
    // Cyclic cause terminates safely
    const cyclic: Record<string, unknown> = { message: "unrelated" };
    cyclic.cause = cyclic;
    expect(isTransientNetworkError(cyclic)).toBe(false);
  });

  it("retries exa_mcp once on transient ECONNRESET, caps at 2 attempts, and skips non-transient/abort errors", async () => {
    const cfg = makeConfig({
      provider: "exa_mcp",
      exa_mcp_url: "https://example.invalid/mcp",
      fallback_provider: "none"
    });
    const makeTransientError = (): TypeError =>
      new TypeError("fetch failed", {
        cause: Object.assign(new Error("read ECONNRESET"), { code: "ECONNRESET" })
      });
    const okResult = {
      content: [
        {
          type: "text" as const,
          text: "Title: Synth Hit\nURL: https://example.org/hit\nPublished Date: 2026-12-20\nHighlights:\nRetry succeeded\n"
        }
      ]
    };

    // 1. Transient failure on attempt 1 -> resetServer + 1 retry -> succeeds
    const warns1: string[] = [];
    const manager1 = new McpManager({ logger: { warn: (m) => warns1.push(m) } });
    const resetSpy1 = vi.spyOn(manager1, "resetServer").mockResolvedValue(undefined);
    let callCount1 = 0;
    vi.spyOn(manager1, "callTool").mockImplementation(async () => {
      callCount1 += 1;
      if (callCount1 === 1) {
        throw makeTransientError();
      }
      return okResult;
    });
    const svc1 = new WebSearchService({
      config: cfg,
      mcpManager: manager1,
      exaRetryDelayMs: 0,
      logger: { warn: (m) => warns1.push(m) }
    });
    const res1 = await svc1.search({ query: "retry once ok", groupId: "g1", userKey: "u1" });
    expect(res1.ok).toBe(true);
    expect(res1.provider).toBe("exa_mcp");
    expect(callCount1).toBe(2);
    expect(resetSpy1).toHaveBeenCalledTimes(1);
    expect(warns1.some((w) => w.includes("exa_mcp transient network error, retrying once"))).toBe(true);

    // 2. Transient failure on both attempts -> fails cleanly after exactly 2 attempts
    const manager2 = new McpManager({ logger: { warn: () => {} } });
    const resetSpy2 = vi.spyOn(manager2, "resetServer").mockResolvedValue(undefined);
    let callCount2 = 0;
    vi.spyOn(manager2, "callTool").mockImplementation(async () => {
      callCount2 += 1;
      throw makeTransientError();
    });
    const svc2 = new WebSearchService({
      config: cfg,
      mcpManager: manager2,
      exaRetryDelayMs: 0,
      logger: { warn: () => {} }
    });
    const res2 = await svc2.search({ query: "retry twice fail", groupId: "g1", userKey: "u2" });
    expect(res2.ok).toBe(false);
    expect(callCount2).toBe(2);
    expect(resetSpy2).toHaveBeenCalledTimes(1);

    // 3. Tool isError: true -> NO retry
    const manager3 = new McpManager({ logger: { warn: () => {} } });
    const resetSpy3 = vi.spyOn(manager3, "resetServer").mockResolvedValue(undefined);
    let callCount3 = 0;
    vi.spyOn(manager3, "callTool").mockImplementation(async () => {
      callCount3 += 1;
      return { isError: true, content: [{ type: "text", text: "bad query" }] };
    });
    const svc3 = new WebSearchService({
      config: cfg,
      mcpManager: manager3,
      exaRetryDelayMs: 0,
      logger: { warn: () => {} }
    });
    const res3 = await svc3.search({ query: "tool error", groupId: "g1", userKey: "u3" });
    expect(res3.ok).toBe(false);
    expect(callCount3).toBe(1);
    expect(resetSpy3).not.toHaveBeenCalled();

    // 4. Aborted signal -> NO retry even on transient error
    const ac = new AbortController();
    const manager4 = new McpManager({ logger: { warn: () => {} } });
    const resetSpy4 = vi.spyOn(manager4, "resetServer").mockResolvedValue(undefined);
    let callCount4 = 0;
    vi.spyOn(manager4, "callTool").mockImplementation(async () => {
      callCount4 += 1;
      ac.abort();
      throw makeTransientError();
    });
    const svc4 = new WebSearchService({
      config: cfg,
      mcpManager: manager4,
      exaRetryDelayMs: 0,
      logger: { warn: () => {} }
    });
    const res4 = await svc4.search({
      query: "aborted",
      groupId: "g1",
      userKey: "u4",
      signal: ac.signal
    });
    expect(res4.ok).toBe(false);
    expect(callCount4).toBe(1);
    expect(resetSpy4).not.toHaveBeenCalled();
  });

  it("McpManager.resetServer safely discards an existing connection and allows clean reconnect", async () => {
    const server = await startMockMcpServer((ctx, res) => {
      sendJson(res, 200, {
        jsonrpc: "2.0",
        id: ctx.rpcId,
        result: { content: [{ type: "text", text: `session=${ctx.sessionId ?? "none"}` }] }
      });
      return true;
    });
    activeServers.push(server);

    const manager = new McpManager({ logger: { warn: () => {} } });
    activeClosers.push(() => manager.closeAll());
    const srvCfg = { name: "exa_mcp", url: `${server.baseUrl}/mcp` };

    const first = await manager.callTool(srvCfg, "web_search_exa", { query: "a" });
    expect((first.content[0] as { text: string }).text).toContain("session=sess-1");

    await manager.resetServer(srvCfg);
    await manager.resetServer({ name: "missing", url: `${server.baseUrl}/missing` });

    const second = await manager.callTool(srvCfg, "web_search_exa", { query: "b" });
    expect((second.content[0] as { text: string }).text).toContain("session=sess-2");
    expect(server.sessionsIssued).toBe(2);
  });
});
