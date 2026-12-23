import { EventEmitter } from "node:events";
import { spawn, type ChildProcess } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  utimesSync,
  writeFileSync
} from "node:fs";
import {
  createServer,
  request as httpRequest,
  type IncomingHttpHeaders,
  type Server
} from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { parseConfig, type BotConfig } from "../src/config.js";
import { HeavyTaskSlot } from "../src/gateway/heavy-slot.js";
import { DailyQuotaTracker, InMemoryUsageSink } from "../src/llm/usage-tracker.js";
import { openDatabase } from "../src/store/db.js";
import { SwarmJobsRepo } from "../src/store/jobs-repo.js";
import {
  collectVerifiedArtifacts,
  parsePiJsonlOutput,
  PiRunner,
  verifySwarmOutput,
  type SpawnLike
} from "../src/swarm/pi-runner.js";
import { SwarmUdsProxy } from "../src/swarm/proxy.js";
import {
  buildPiArgs,
  buildSafeChildEnv,
  buildSandboxedCommand,
  gcStaleSwarmDirs,
  resolveRuntimeReadOnlyDirs,
  writeIsolatedAgentConfig
} from "../src/swarm/sandbox.js";

const PNG_BYTES = Buffer.concat([
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]),
  Buffer.from("synthetic-png-body-data")
]);

const FAKE_UPSTREAM_KEY = "real-upstream-secret-token-987654321";

interface IpcResponse {
  status: number;
  headers: IncomingHttpHeaders;
  body: string;
}

function ipcRequest(
  socketPath: string,
  opts: {
    method?: string;
    path: string;
    headers?: Record<string, string>;
    body?: string | Buffer;
  }
): Promise<IpcResponse> {
  return new Promise((resolve, reject) => {
    const req = httpRequest(
      {
        socketPath,
        method: opts.method ?? "POST",
        path: opts.path,
        headers: opts.headers ?? {}
      },
      (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => {
          resolve({
            status: res.statusCode ?? 0,
            headers: res.headers,
            body: Buffer.concat(chunks).toString("utf8")
          });
        });
      }
    );
    req.on("error", reject);
    if (opts.body !== undefined) {
      req.write(opts.body);
    }
    req.end();
  });
}

async function startMockUpstream(
  handler: (
    reqUrl: string,
    method: string,
    headers: IncomingHttpHeaders,
    body: string,
    send: (status: number, headers: Record<string, string>, payload: string) => void
  ) => void
): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (c: Buffer) => chunks.push(c));
    req.on("end", () => {
      handler(
        req.url ?? "",
        req.method ?? "GET",
        req.headers,
        Buffer.concat(chunks).toString("utf8"),
        (status, headers, payload) => {
          res.writeHead(status, headers);
          res.end(payload);
        }
      );
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve) => {
        server.closeAllConnections?.();
        server.close(() => resolve());
      })
  };
}

function makeTestConfig(workDir: string, upstreamBaseUrl: string): BotConfig {
  return parseConfig({
    bot: {
      name: "testbot",
      owner_wxids: ["owner_001"],
      allowed_groups: ["group_alpha"]
    },
    llm: {
      base_url: `${upstreamBaseUrl}/v1`,
      t3_model: "tier3/pinned-model",
      swarm_user_agent: "wechat-bot-swarm-test/2.0",
      daily_call_cap: 100
    },
    search: {
      magpie_mcp_url: `${upstreamBaseUrl}/mcp/magpie/web-search`
    },
    swarm: {
      enabled: true,
      workDir,
      maxTimeoutSec: 30,
      maxLlmCalls: 5,
      maxInputTokens: 10_000,
      memAvailableMinMb: 512,
      sandboxMode: "bwrap"
    }
  });
}

function createTempDir(prefix: string): string {
  return mkdtempSync(join(tmpdir(), prefix));
}

function createScriptFile(dir: string, name: string, source: string): string {
  const fullPath = join(dir, name);
  writeFileSync(fullPath, source, "utf8");
  return fullPath;
}

const cleanupDirs: string[] = [];

afterEach(() => {
  for (const dir of cleanupDirs.splice(0)) {
    try {
      rmSync(dir, { recursive: true, force: true });
    } catch {
      // Ignore cleanup errors on Windows.
    }
  }
});

function trackTempDir(prefix: string): string {
  const dir = createTempDir(prefix);
  cleanupDirs.push(dir);
  return dir;
}

function trySymlink(target: string, path: string, type: "file" | "dir"): boolean {
  try {
    symlinkSync(target, path, type);
    return true;
  } catch {
    return false;
  }
}

describe("SwarmUdsProxy (real IPC)", () => {
  it("enforces bearer auth (401), strict route allowlist (403), and body size limit (413)", async () => {
    const workDir = trackTempDir("swarm-proxy-auth-");
    let upstreamCalls = 0;
    const upstream = await startMockUpstream((_url, _method, _headers, _body, send) => {
      upstreamCalls += 1;
      send(200, { "Content-Type": "application/json" }, JSON.stringify({ choices: [] }));
    });
    const proxy = new SwarmUdsProxy({
      config: makeTestConfig(workDir, upstream.baseUrl),
      jobId: "job-auth-01",
      apiKey: FAKE_UPSTREAM_KEY,
      maxBodyBytes: 128
    });
    await proxy.start();
    try {
      // 401 checks (missing, bad scheme, shorter length, equal length wrong value)
      const rMissing = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        body: "{}"
      });
      expect(rMissing.status).toBe(401);

      const rShort = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        headers: { Authorization: "Bearer short" },
        body: "{}"
      });
      expect(rShort.status).toBe(401);

      const wrongSameLen = proxy.token.slice(0, -1) + (proxy.token.endsWith("0") ? "1" : "0");
      const rWrong = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        headers: { Authorization: `Bearer ${wrongSameLen}` },
        body: "{}"
      });
      expect(rWrong.status).toBe(401);

      const rScheme = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        headers: { Authorization: `Basic ${proxy.token}` },
        body: "{}"
      });
      expect(rScheme.status).toBe(401);

      const authHeaders = {
        Authorization: `Bearer ${proxy.token}`,
        "Content-Type": "application/json"
      };

      // 403 checks on forbidden routes, traversal, encodings, double slashes, and GET
      const blockedPaths = [
        "/v1/magpie/admin/keys",
        "/mcp/magpie/settings",
        "/mcp/magpie/mailbox",
        "/mcp/magpie/memory",
        "/mcp/magpie/web-search",
        "/api/usage",
        "/v1/models",
        "/../../api/usage",
        "/v1/chat/completions%2f..",
        "/v1/chat%2e/completions",
        "//v1/chat/completions",
        "/v1\\chat\\completions",
        "/v1/chat/completions?debug=1"
      ];
      for (const path of blockedPaths) {
        const resp = await ipcRequest(proxy.socketPath, {
          path,
          headers: authHeaders,
          body: "{}"
        });
        expect(resp.status, `expected 403 for ${path}`).toBe(403);
      }

      const rGet = await ipcRequest(proxy.socketPath, {
        method: "GET",
        path: "/v1/chat/completions",
        headers: authHeaders
      });
      expect(rGet.status).toBe(403);

      // 413 body limit check
      const rTooBig = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        headers: authHeaders,
        body: JSON.stringify({ pad: "x".repeat(256) })
      });
      expect(rTooBig.status).toBe(413);

      expect(upstreamCalls).toBe(0);
    } finally {
      await proxy.close();
      await upstream.close();
    }

    if (process.platform !== "win32") {
      expect(existsSync(proxy.socketPath)).toBe(false);
    }
  });

  it("pins model, injects real apiKey, streams SSE, and records tier t3 usage", async () => {
    const workDir = trackTempDir("swarm-proxy-llm-");
    const seenRequests: Array<{ url: string; headers: IncomingHttpHeaders; body: Record<string, unknown> }> = [];
    const upstream = await startMockUpstream((url, _method, headers, body, send) => {
      const parsed = JSON.parse(body) as Record<string, unknown>;
      seenRequests.push({ url, headers, body: parsed });

      if (parsed.stream === true) {
        const sse = [
          `data: ${JSON.stringify({ choices: [{ delta: { content: "hi " } }] })}`,
          `data: ${JSON.stringify({ choices: [{ delta: { content: "ok" } }], usage: { prompt_tokens: 120, completion_tokens: 30, prompt_tokens_details: { cached_tokens: 40 } } })}`,
          "data: [DONE]",
          ""
        ].join("\n\n");
        send(200, { "Content-Type": "text/event-stream" }, sse);
        return;
      }

      send(
        200,
        { "Content-Type": "application/json" },
        JSON.stringify({
          id: "resp-1",
          choices: [{ message: { role: "assistant", content: "done" } }],
          usage: { prompt_tokens: 100, completion_tokens: 25 }
        })
      );
    });

    const usageSink = new InMemoryUsageSink();
    const quotaTracker = new DailyQuotaTracker(10);
    const proxy = new SwarmUdsProxy({
      config: makeTestConfig(workDir, upstream.baseUrl),
      jobId: "job-llm-01",
      apiKey: FAKE_UPSTREAM_KEY,
      usageSink,
      quotaTracker,
      groupId: "group_alpha"
    });
    await proxy.start();
    try {
      const headers = {
        Authorization: `Bearer ${proxy.token}`,
        "Content-Type": "application/json"
      };

      const rJson = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        headers,
        body: JSON.stringify({
          model: "evil/override-model",
          messages: [{ role: "user", content: "hello" }]
        })
      });
      expect(rJson.status).toBe(200);
      expect(rJson.body).not.toContain(FAKE_UPSTREAM_KEY);

      const rSse = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        headers,
        body: JSON.stringify({
          model: "another/model",
          stream: true,
          messages: [{ role: "user", content: "stream" }]
        })
      });
      expect(rSse.status).toBe(200);
      expect(rSse.body).toContain("data: [DONE]");

      expect(seenRequests).toHaveLength(2);
      for (const req of seenRequests) {
        expect(req.url).toBe("/v1/chat/completions");
        expect(req.body.model).toBe("tier3/pinned-model");
        expect(req.headers.authorization).toBe(`Bearer ${FAKE_UPSTREAM_KEY}`);
        expect(req.headers.authorization).not.toContain(proxy.token);
        expect(req.headers["user-agent"]).toBe("wechat-bot-swarm-test/2.0");
      }

      const usage = proxy.getUsage();
      expect(usage.llmCalls).toBe(2);
      expect(usage.inputTokens).toBe(180); // 100 uncached + (120 - 40) uncached
      expect(usage.cacheReadTokens).toBe(40);
      expect(usage.outputTokens).toBe(55);
      expect(usage.costUsd).toBeGreaterThan(0);

      const records = usageSink.getRecords();
      expect(records).toHaveLength(2);
      expect(records[0]?.tier).toBe("t3");
      expect(records[1]?.tier).toBe("t3");
      expect(records[0]?.model).toBe("tier3/pinned-model");
      expect(records[1]?.metrics.cacheReadTokens).toBe(40);
      expect(quotaTracker.getUsedToday()).toBe(2);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("enforces maxLlmCalls, maxInputTokens, and shared DailyQuotaTracker with 429", async () => {
    const workDir = trackTempDir("swarm-proxy-budget-");
    let upstreamCalls = 0;
    const upstream = await startMockUpstream((_url, _method, _headers, _body, send) => {
      upstreamCalls += 1;
      send(
        200,
        { "Content-Type": "application/json" },
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "ok" } }],
          usage: { prompt_tokens: 600, completion_tokens: 10 }
        })
      );
    });

    const onBudget = vi.fn();
    const proxyCalls = new SwarmUdsProxy({
      config: makeTestConfig(workDir, upstream.baseUrl),
      jobId: "job-cap-calls",
      apiKey: FAKE_UPSTREAM_KEY,
      maxLlmCalls: 1,
      onBudgetExceeded: onBudget
    });
    await proxyCalls.start();
    try {
      const headers = {
        Authorization: `Bearer ${proxyCalls.token}`,
        "Content-Type": "application/json"
      };
      expect(
        (await ipcRequest(proxyCalls.socketPath, { path: "/v1/chat/completions", headers, body: "{}" })).status
      ).toBe(200);
      const rBlocked = await ipcRequest(proxyCalls.socketPath, {
        path: "/v1/chat/completions",
        headers,
        body: "{}"
      });
      expect(rBlocked.status).toBe(429);
      expect(proxyCalls.budgetExceeded).toBe(true);
      expect(proxyCalls.budgetReason).toBe("max_llm_calls_exceeded");
      expect(onBudget).toHaveBeenCalledWith("max_llm_calls_exceeded");
    } finally {
      await proxyCalls.close();
    }

    const proxyTokens = new SwarmUdsProxy({
      config: makeTestConfig(workDir, upstream.baseUrl),
      jobId: "job-cap-tokens",
      apiKey: FAKE_UPSTREAM_KEY,
      maxLlmCalls: 5,
      maxInputTokens: 600
    });
    await proxyTokens.start();
    try {
      const headers = {
        Authorization: `Bearer ${proxyTokens.token}`,
        "Content-Type": "application/json"
      };
      expect(
        (await ipcRequest(proxyTokens.socketPath, { path: "/v1/chat/completions", headers, body: "{}" })).status
      ).toBe(200);
      const rBlocked = await ipcRequest(proxyTokens.socketPath, {
        path: "/v1/chat/completions",
        headers,
        body: "{}"
      });
      expect(rBlocked.status).toBe(429);
      expect(proxyTokens.budgetExceeded).toBe(true);
      expect(proxyTokens.budgetReason).toBe("max_input_tokens_exceeded");
    } finally {
      await proxyTokens.close();
    }

    const exhaustedQuota = new DailyQuotaTracker(1);
    expect(exhaustedQuota.tryConsume(false)).toBe(true);
    const proxyQuota = new SwarmUdsProxy({
      config: makeTestConfig(workDir, upstream.baseUrl),
      jobId: "job-cap-daily",
      apiKey: FAKE_UPSTREAM_KEY,
      quotaTracker: exhaustedQuota
    });
    await proxyQuota.start();
    try {
      const headers = {
        Authorization: `Bearer ${proxyQuota.token}`,
        "Content-Type": "application/json"
      };
      const rBlocked = await ipcRequest(proxyQuota.socketPath, {
        path: "/v1/chat/completions",
        headers,
        body: "{}"
      });
      expect(rBlocked.status).toBe(429);
      expect(proxyQuota.budgetExceeded).toBe(true);
      expect(proxyQuota.budgetReason).toBe("daily_call_cap_reached");
    } finally {
      await proxyQuota.close();
      await upstream.close();
    }

    expect(upstreamCalls).toBe(2);
  });

  it("S3: pre-call token estimate rejects oversized first prompt with 429 before hitting upstream", async () => {
    const workDir = trackTempDir("swarm-proxy-s3-");
    let upstreamCalls = 0;
    const upstream = await startMockUpstream((_url, _method, _headers, _body, send) => {
      upstreamCalls += 1;
      send(200, { "Content-Type": "application/json" }, JSON.stringify({ choices: [] }));
    });
    const proxy = new SwarmUdsProxy({
      config: makeTestConfig(workDir, upstream.baseUrl),
      jobId: "job-s3-estimate",
      apiKey: FAKE_UPSTREAM_KEY,
      maxInputTokens: 100
    });
    await proxy.start();
    try {
      const resp = await ipcRequest(proxy.socketPath, {
        path: "/v1/chat/completions",
        headers: {
          Authorization: `Bearer ${proxy.token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({
          messages: [{ role: "user", content: "a".repeat(600) }]
        })
      });
      expect(resp.status).toBe(429);
      expect(proxy.budgetExceeded).toBe(true);
      expect(proxy.budgetReason).toBe("max_input_tokens_exceeded");
      expect(upstreamCalls).toBe(0);
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });

  it("forwards /mcp/magpie/web-search only when allowWebSearch is true and strips child auth", async () => {
    const workDir = trackTempDir("swarm-proxy-search-");
    let seenHeaders: IncomingHttpHeaders | undefined;
    let seenBody = "";
    const upstream = await startMockUpstream((url, _method, headers, body, send) => {
      if (url === "/mcp/magpie/web-search") {
        seenHeaders = headers;
        seenBody = body;
        send(200, { "Content-Type": "application/json" }, JSON.stringify({ hits: ["ok"] }));
        return;
      }
      send(404, { "Content-Type": "application/json" }, "{}");
    });

    const proxy = new SwarmUdsProxy({
      config: makeTestConfig(workDir, upstream.baseUrl),
      jobId: "job-search-on",
      apiKey: FAKE_UPSTREAM_KEY,
      allowWebSearch: true
    });
    await proxy.start();
    try {
      const resp = await ipcRequest(proxy.socketPath, {
        path: "/mcp/magpie/web-search",
        headers: {
          Authorization: `Bearer ${proxy.token}`,
          "Content-Type": "application/json"
        },
        body: JSON.stringify({ query: "vitest" })
      });
      expect(resp.status).toBe(200);
      expect(JSON.parse(resp.body)).toEqual({ hits: ["ok"] });
      expect(seenHeaders?.authorization).toBeUndefined();
      expect(seenHeaders?.["user-agent"]).toBe("wechat-bot-swarm-test/2.0");
      expect(JSON.parse(seenBody)).toEqual({ query: "vitest" });
    } finally {
      await proxy.close();
      await upstream.close();
    }
  });
});

describe("sandbox helpers audit", () => {
  it("buildSafeChildEnv strictly whitelists keys and strips host secrets", () => {
    const env = buildSafeChildEnv({
      agentDir: "/tmp/job/agent",
      jobWorkDir: "/tmp/job/work",
      jobId: "job-123",
      proxySocket: "/run/proxy.sock",
      proxyToken: "ephemeral-token",
      baseEnv: {
        PATH: "/usr/bin",
        LANG: "en_US.UTF-8",
        MAGPIE_API_KEY: "secret-magpie",
        ALERT_WEBHOOK_URL: "https://hooks.example.com/secret",
        BOCHA_API_KEY: "secret-bocha",
        TAVILY_API_KEY: "secret-tavily",
        MAGPIE_WEB_KEY: "secret-web",
        SSH_AUTH_SOCK: "/tmp/ssh.sock",
        HOME: "/home/host-user"
      }
    });

    expect(Object.keys(env).sort()).toEqual([
      "HOME",
      "LANG",
      "LC_ALL",
      "PATH",
      "PI_CODING_AGENT_DIR",
      "SWARM_DEPTH",
      "SWARM_JOB_ID",
      "SWARM_PROXY_SOCKET",
      "SWARM_PROXY_TOKEN",
      "TMPDIR"
    ]);
    expect(env.SWARM_DEPTH).toBe("1");
    expect(env.HOME).toBe("/tmp/job/work");
    expect(env.TMPDIR).toBe(join("/tmp/job/work", "tmp"));
    expect(env.MAGPIE_API_KEY).toBeUndefined();
    expect(env.ALERT_WEBHOOK_URL).toBeUndefined();
    expect(env.BOCHA_API_KEY).toBeUndefined();
    expect(env.TAVILY_API_KEY).toBeUndefined();
    expect(env.MAGPIE_WEB_KEY).toBeUndefined();
    expect(env.SSH_AUTH_SOCK).toBeUndefined();
  });

  it("buildPiArgs emits exact hardened headless pi flags", () => {
    const args = buildPiArgs({
      model: "tier3/pinned-model",
      prompt: "compute 2+2",
      systemRules: "rules here"
    });
    expect(args).toEqual([
      "-p",
      "--mode",
      "json",
      "--no-session",
      "--no-extensions",
      "--no-mcp",
      "--no-skills",
      "--no-context-files",
      "--no-prompt-templates",
      "--no-themes",
      "--provider",
      "bot-proxy",
      "--model",
      "tier3/pinned-model",
      "--tools",
      "read,write,edit,bash",
      "--append-system-prompt",
      "rules here",
      "compute 2+2"
    ]);
  });

  it("buildSandboxedCommand enforces bwrap/user hardening with zero RuntimeMaxSec= or secret mounts", () => {
    const piArgs = buildPiArgs({
      model: "tier3/pinned-model",
      prompt: "analyze",
      systemRules: "rules"
    });
    const bwrap = buildSandboxedCommand({
      mode: "bwrap",
      piBin: "/usr/local/bin/pi",
      piArgs,
      jobWorkDir: "/var/swarm/j1/work",
      agentDir: "/var/swarm/j1/agent",
      proxySocket: "/var/swarm/j1/run/proxy.sock",
      maxTimeoutSec: 240,
      jobId: "j1",
      proxyToken: "tok-1",
      env: { MAGPIE_API_KEY: "must-never-appear" }
    });

    expect(bwrap.command).toBe("timeout");
    expect(bwrap.args.slice(0, 2)).toEqual(["--kill-after=5", "240"]);
    const joined = bwrap.args.join(" ");
    expect(joined).toContain("MemoryMax=512M");
    expect(joined).toContain("MemorySwapMax=128M");
    expect(joined).toContain("TasksMax=64");
    expect(joined).toContain("CPUQuota=150%");
    expect(joined).toContain("OOMScoreAdjust=600");
    expect(joined).not.toContain("RuntimeMaxSec=");
    expect(bwrap.args).toContain("--unshare-net");
    expect(bwrap.args).toContain("--unshare-pid");
    expect(bwrap.args).toContain("--die-with-parent");
    expect(bwrap.args).toContain("--new-session");
    expect(bwrap.args).toContain("--clearenv");
    expect(joined).not.toContain("secrets/");
    expect(joined).not.toContain("config.yaml");
    expect(joined).not.toContain("driver.sock");
    expect(joined).not.toContain("bot.db");
    expect(joined).not.toContain("must-never-appear");

    const userMode = buildSandboxedCommand({
      mode: "user",
      piBin: "/usr/local/bin/pi",
      piArgs,
      jobWorkDir: "/var/swarm/j2/work",
      agentDir: "/var/swarm/j2/agent",
      proxySocket: "/var/swarm/j2/run/proxy.sock",
      maxTimeoutSec: 120
    });
    expect(userMode.command).toBe("timeout");
    expect(userMode.args.slice(0, 2)).toEqual(["--kill-after=5", "120"]);
    expect(userMode.args).toContain("pi-worker");
    expect(userMode.args.join(" ")).not.toContain("RuntimeMaxSec=");
  });

  it("M2: bwrap mounts runtimeReadOnlyDirs via --ro-bind-try, updates PATH, and rejects $HOME/secrets/config/driver/db", () => {
    const piArgs = buildPiArgs({
      model: "tier3/pinned-model",
      prompt: "analyze",
      systemRules: "rules"
    });
    const runtimeDirs = [
      "/home/ubuntu/.local/bin",
      "/home/ubuntu/.local/pi-cli",
      "/home/ubuntu/.local/node"
    ];
    const bwrap = buildSandboxedCommand({
      mode: "bwrap",
      piBin: "/home/ubuntu/.local/bin/pi",
      piArgs,
      jobWorkDir: "/var/swarm/j3/work",
      agentDir: "/var/swarm/j3/agent",
      proxySocket: "/var/swarm/j3/run/proxy.sock",
      maxTimeoutSec: 180,
      runtimeReadOnlyDirs: runtimeDirs
    });

    for (const dir of runtimeDirs) {
      const idx = bwrap.args.indexOf(dir);
      expect(idx, `expected --ro-bind-try for ${dir}`).toBeGreaterThan(0);
      expect(bwrap.args[idx - 1]).toBe("--ro-bind-try");
      expect(bwrap.args[idx + 1]).toBe(dir);
    }

    const pathIdx = bwrap.args.indexOf("PATH");
    expect(pathIdx).toBeGreaterThan(0);
    const bwrapPath = bwrap.args[pathIdx + 1] ?? "";
    expect(bwrapPath).toContain("/home/ubuntu/.local/bin");
    expect(bwrapPath).toContain("/home/ubuntu/.local/node/bin");

    for (const forbidden of [
      "/home/ubuntu",
      "/",
      "/home/ubuntu/secrets",
      "/home/ubuntu/secrets/env",
      "/home/ubuntu/bot/config.yaml",
      "/home/ubuntu/bot/run/driver.sock",
      "/home/ubuntu/bot/data/bot.db"
    ]) {
      expect(() =>
        buildSandboxedCommand({
          mode: "bwrap",
          piBin: "/home/ubuntu/.local/bin/pi",
          piArgs,
          jobWorkDir: "/var/swarm/j3/work",
          agentDir: "/var/swarm/j3/agent",
          proxySocket: "/var/swarm/j3/run/proxy.sock",
          maxTimeoutSec: 180,
          runtimeReadOnlyDirs: [forbidden]
        })
      ).toThrow(/Forbidden runtimeReadOnlyDirs/);
    }

    const discovered = resolveRuntimeReadOnlyDirs(
      "/home/ubuntu/.local/pi-cli/node_modules/@earendil-works/pi-coding-agent/dist/cli.js",
      "/home/ubuntu/.local/node/bin/node",
      "/home/ubuntu"
    );
    expect(discovered).toContain("/home/ubuntu/.local/pi-cli");
    expect(discovered).toContain("/home/ubuntu/.local/node/bin");
    expect(discovered).toContain("/home/ubuntu/.local/node");
    expect(discovered).not.toContain("/home/ubuntu");
    expect(discovered).not.toContain("/");

    // Directly placed inside $HOME must still refuse $HOME itself.
    const directInHome = resolveRuntimeReadOnlyDirs(
      "/home/ubuntu/pi",
      "/usr/bin/node",
      "/home/ubuntu"
    );
    expect(directInHome).toEqual([]);
  });

  it("writeIsolatedAgentConfig writes models.json with ephemeral token only", () => {
    const dir = trackTempDir("swarm-agent-cfg-");
    const cfgPath = writeIsolatedAgentConfig(dir, {
      model: "tier3/pinned-model",
      proxyBaseUrl: "http+unix://%2Frun%2Fproxy.sock/v1",
      jobToken: "ephemeral-job-token"
    });
    const parsed = JSON.parse(readFileSync(cfgPath, "utf8")) as {
      providers: Record<string, { apiKey: string; baseUrl: string }>;
    };
    expect(parsed.providers["bot-proxy"]?.apiKey).toBe("ephemeral-job-token");
    expect(parsed.providers["bot-proxy"]?.baseUrl).toBe("http+unix://%2Frun%2Fproxy.sock/v1");
    if (process.platform !== "win32") {
      expect(statSync(cfgPath).mode & 0o777).toBe(0o600);
    }
  });

  it("gcStaleSwarmDirs removes only stale child directories and preserves workDir/fresh/files/symlinks", () => {
    const workDir = trackTempDir("swarm-gc-");
    const outsideDir = trackTempDir("swarm-gc-outside-");
    const staleDir = join(workDir, "job-stale");
    const freshDir = join(workDir, "job-fresh");
    const plainFile = join(workDir, "keep.txt");
    mkdirSync(staleDir);
    mkdirSync(freshDir);
    writeFileSync(plainFile, "ok", "utf8");

    const nowMs = Date.now();
    const oldSec = (nowMs - 4_000_000) / 1000;
    const recentSec = (nowMs - 60_000) / 1000;
    utimesSync(staleDir, oldSec, oldSec);
    utimesSync(freshDir, recentSec, recentSec);
    utimesSync(plainFile, oldSec, oldSec);

    const linkedPath = join(workDir, "link-to-outside");
    const symlinkCreated = trySymlink(outsideDir, linkedPath, "dir");

    const removed = gcStaleSwarmDirs(workDir, nowMs, 3_600_000);
    expect(removed).toContain(staleDir);
    expect(existsSync(staleDir)).toBe(false);
    expect(existsSync(freshDir)).toBe(true);
    expect(existsSync(plainFile)).toBe(true);
    expect(existsSync(workDir)).toBe(true);
    if (symlinkCreated) {
      expect(existsSync(outsideDir)).toBe(true);
    }
  });
});

describe("PiRunner parsing, verifying gate, artifacts, and real child execution", () => {
  function setupRunnerEnv(opts?: {
    memMb?: number | null;
    maxTimeoutSec?: number;
    sandboxMode?: "bwrap" | "user";
    piBin?: string;
    spawnFn?: SpawnLike;
    graceMs?: number;
    swarmDepth?: number;
    upstreamBaseUrl?: string;
    artifactRetainDir?: string;
  }) {
    const workDir = trackTempDir("swarm-runner-");
    const db = openDatabase(":memory:");
    const jobsRepo = new SwarmJobsRepo(db);
    const baseUrl = opts?.upstreamBaseUrl ?? "http://127.0.0.1:1";
    const cfg = makeTestConfig(workDir, baseUrl);
    const config: BotConfig = {
      ...cfg,
      swarm: {
        ...cfg.swarm,
        ...(opts?.maxTimeoutSec !== undefined ? { maxTimeoutSec: opts.maxTimeoutSec } : {}),
        ...(opts?.sandboxMode !== undefined ? { sandboxMode: opts.sandboxMode } : {})
      }
    };
    const heavySlot = new HeavyTaskSlot({
      piMemAvailableMinMb: 512,
      readMemAvailableMb: () => (opts?.memMb === undefined ? 2048 : opts.memMb)
    });
    const usageSink = new InMemoryUsageSink();
    const runner = new PiRunner({
      config,
      jobsRepo,
      heavySlot,
      usageSink,
      apiKey: FAKE_UPSTREAM_KEY,
      piBin: opts?.piBin ?? process.execPath,
      spawnFn: opts?.spawnFn,
      graceMs: opts?.graceMs ?? 150,
      leaseDurationSec: 30,
      leaseRenewIntervalMs: 100,
      artifactRetainDir: opts?.artifactRetainDir,
      swarmDepth: opts?.swarmDepth
    });
    const job = jobsRepo.createJob({
      groupId: "group_alpha",
      requesterKey: "member_001",
      requesterName: "MemberA",
      requesterIsOwner: false,
      lane: "T3",
      topic: "unit-test",
      prompt: "run analysis",
      nowSec: 1_700_000_000
    });
    const claimed = jobsRepo.claimNextQueued("T3", 1_700_000_000, 30, 2)!;
    return { workDir, db, jobsRepo, heavySlot, usageSink, runner, job: claimed ?? job };
  }

  it("parsePiJsonlOutput and verifySwarmOutput reject corrupt JSONL, secrets, and DSML, and strip model names", () => {
    expect(parsePiJsonlOutput("").ok).toBe(false);
    expect(parsePiJsonlOutput("not json at all").ok).toBe(false);
    expect(
      parsePiJsonlOutput(
        JSON.stringify({
          type: "message_end",
          message: { role: "assistant", content: [{ type: "text", text: "all good" }] }
        })
      )
    ).toEqual({ ok: true, text: "all good" });

    // M3: partial text paired with error or stopReason="error" must fail closed unless followed by non-error result.
    expect(
      parsePiJsonlOutput(
        [
          JSON.stringify({
            type: "message_end",
            message: { role: "assistant", content: "partial draft" }
          }),
          JSON.stringify({ type: "error", message: "stream_interrupted" })
        ].join("\n")
      )
    ).toEqual({ ok: false, text: "", error: "stream_interrupted" });

    expect(
      parsePiJsonlOutput(
        JSON.stringify({
          type: "message_end",
          message: {
            role: "assistant",
            stopReason: "error",
            errorMessage: "upstream_reset",
            content: "half answer"
          }
        })
      )
    ).toEqual({ ok: false, text: "", error: "upstream_reset" });

    expect(
      parsePiJsonlOutput(
        JSON.stringify({
          type: "agent_end",
          messages: [
            {
              role: "assistant",
              stopReason: "error",
              errorMessage: "aborted_mid_turn",
              content: "incomplete"
            }
          ]
        })
      )
    ).toEqual({ ok: false, text: "", error: "aborted_mid_turn" });

    expect(
      parsePiJsonlOutput(
        [
          JSON.stringify({ type: "error", message: "transient_retry" }),
          JSON.stringify({ type: "result", text: "recovered final answer" })
        ].join("\n")
      )
    ).toEqual({ ok: true, text: "recovered final answer" });

    expect(
      verifySwarmOutput(`leak ${FAKE_UPSTREAM_KEY}`, { botName: "testbot", apiKey: FAKE_UPSTREAM_KEY }).ok
    ).toBe(false);
    expect(verifySwarmOutput("token sk-1234567890", { botName: "testbot" }).ok).toBe(false);
    expect(verifySwarmOutput("Authorization: Bearer abcdefgh", { botName: "testbot" }).ok).toBe(false);
    expect(verifySwarmOutput("path /home/x/secrets/key", { botName: "testbot" }).ok).toBe(false);
    expect(verifySwarmOutput("env MAGPIE_API_KEY leaked", { botName: "testbot" }).ok).toBe(false);
    expect(
      verifySwarmOutput('<｜DSML｜invoke name="bash">ls</｜DSML｜invoke>', { botName: "testbot" }).ok
    ).toBe(false);

    const stripped = verifySwarmOutput(
      "任务完成，使用了 deepseek-chat 和 magpie 以及 openai 接口",
      { botName: "testbot" }
    );
    expect(stripped.ok).toBe(true);
    expect(stripped.text).not.toMatch(/deepseek|magpie|openai/i);
  });

  it("collectVerifiedArtifacts accepts valid PNGs only and blocks invalid magic bytes, .txt, and symlinks", () => {
    const root = trackTempDir("swarm-artifacts-");
    const outside = trackTempDir("swarm-artifacts-out-");
    writeFileSync(join(root, "a-valid.png"), PNG_BYTES);
    writeFileSync(join(root, "b-valid.png"), PNG_BYTES);
    writeFileSync(join(root, "c-third.png"), PNG_BYTES);
    writeFileSync(join(root, "fake.png"), Buffer.from("not-really-a-png"));
    writeFileSync(join(root, "note.txt"), PNG_BYTES);
    const outsidePng = join(outside, "escape.png");
    writeFileSync(outsidePng, PNG_BYTES);
    trySymlink(outsidePng, join(root, "0-link.png"), "file");

    const found = collectVerifiedArtifacts(root, 2, 10 * 1024 * 1024);
    expect(found).toHaveLength(2);
    expect(found[0]?.endsWith("a-valid.png")).toBe(true);
    expect(found[1]?.endsWith("b-valid.png")).toBe(true);
  });

  it("runs real child process over IPC proxy, verifies JSONL + PNG artifact, strips model names, and cleans up jobRoot", async () => {
    const upstream = await startMockUpstream((url, _method, headers, body, send) => {
      expect(url).toBe("/v1/chat/completions");
      expect(headers.authorization).toBe(`Bearer ${FAKE_UPSTREAM_KEY}`);
      const parsed = JSON.parse(body) as Record<string, unknown>;
      expect(parsed.model).toBe("tier3/pinned-model");
      send(
        200,
        { "Content-Type": "application/json" },
        JSON.stringify({
          choices: [{ message: { role: "assistant", content: "proxy-ok" } }],
          usage: { prompt_tokens: 50, completion_tokens: 15 }
        })
      );
    });
    const scriptDir = trackTempDir("swarm-script-ok-");
    const retainDir = trackTempDir("swarm-retain-");
    const script = createScriptFile(
      scriptDir,
      "mock-pi-ok.mjs",
      `
import { writeFileSync } from "node:fs";
import { request } from "node:http";
import { join } from "node:path";

const sock = process.env.SWARM_PROXY_SOCKET;
const tok = process.env.SWARM_PROXY_TOKEN;
const res = await new Promise((resolve, reject) => {
  const req = request({
    socketPath: sock,
    method: "POST",
    path: "/v1/chat/completions",
    headers: { Authorization: "Bearer " + tok, "Content-Type": "application/json" }
  }, (r) => {
    const chunks = [];
    r.on("data", (c) => chunks.push(c));
    r.on("end", () => resolve({ status: r.statusCode, body: Buffer.concat(chunks).toString("utf8") }));
  });
  req.on("error", reject);
  req.end(JSON.stringify({ model: "child-override", messages: [{ role: "user", content: "hi" }] }));
});
if (res.status !== 200) { process.exit(2); }
if (process.env.MAGPIE_API_KEY) { process.exit(3); }
const png = Buffer.concat([Buffer.from([0x89,0x50,0x4e,0x47,0x0d,0x0a,0x1a,0x0a]), Buffer.from("chart")]);
writeFileSync(join(process.cwd(), "artifacts", "chart.png"), png);
writeFileSync(join(process.cwd(), "artifacts", "bad.png"), Buffer.from("nope"));
console.log(JSON.stringify({
  type: "message_end",
  message: { role: "assistant", content: "分析完成，来源 deepseek-chat 与 magpie 已处理" }
}));
`
    );

    const envReal = setupRunnerEnv({
      upstreamBaseUrl: upstream.baseUrl,
      artifactRetainDir: retainDir,
      sandboxMode: "user",
      spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [script], opts)
    });

    try {
      const result = await envReal.runner.runJob(envReal.job);
      expect(result.status).toBe("verifying_passed");
      expect(result.replyText).toBeDefined();
      expect(result.replyText).not.toMatch(/deepseek|magpie/i);
      expect(result.artifacts).toHaveLength(1);
      expect(existsSync(result.artifacts[0]!)).toBe(true);
      expect(readFileSync(result.artifacts[0]!).subarray(0, 8)).toEqual(PNG_BYTES.subarray(0, 8));
      expect(result.llmCalls).toBe(1);
      expect(result.inputTokens).toBe(50);
      expect(result.outputTokens).toBe(15);
      expect(result.costUsd).toBeGreaterThan(0);

      const stored = envReal.jobsRepo.getByIdOrShortId(envReal.job.id)!;
      expect(stored.pid).toBeNull();
      expect(stored.llmCalls).toBe(1);
      expect(envReal.heavySlot.status().busy).toBe(false);
    } finally {
      envReal.db.close();
      await upstream.close();
    }
  });

  it("handles hanging watchdog timeout, killJob cancellation, non-zero exit, corrupt JSONL, secret/DSML gate, SWARM_DEPTH, and low memory", async () => {
    const scriptDir = trackTempDir("swarm-script-err-");
    const hangScript = createScriptFile(scriptDir, "hang.mjs", "setInterval(() => {}, 10000);");
    const failScript = createScriptFile(scriptDir, "fail.mjs", "console.error('boom'); process.exit(7);");
    const corruptScript = createScriptFile(scriptDir, "corrupt.mjs", "console.log('garbage text');");
    const leakScript = createScriptFile(
      scriptDir,
      "leak.mjs",
      `console.log(JSON.stringify({ type: "message_end", message: { role: "assistant", content: "key is sk-abcdef123456" } }));`
    );
    const dsmlScript = createScriptFile(
      scriptDir,
      "dsml.mjs",
      `console.log(JSON.stringify({ type: "result", text: "<｜DSML｜calls><｜DSML｜invoke name=\\"bash\\"/></｜DSML｜calls>" }));`
    );

    // 1. Timeout watchdog -> failed_budget
    const hangEnv = setupRunnerEnv({
      maxTimeoutSec: 0.25,
      graceMs: 100,
      spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [hangScript], opts)
    });
    const hangRes = await hangEnv.runner.runJob(hangEnv.job);
    expect(hangRes.status).toBe("failed_budget");
    expect(hangRes.error).toBe("timeout_exceeded");
    expect(hangEnv.jobsRepo.getByIdOrShortId(hangEnv.job.id)?.pid).toBeNull();
    hangEnv.db.close();

    // 2. killJob cancellation -> cancelled
    const cancelEnv = setupRunnerEnv({
      maxTimeoutSec: 10,
      graceMs: 100,
      spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [hangScript], opts)
    });
    const cancelPromise = cancelEnv.runner.runJob(cancelEnv.job);
    await new Promise((r) => setTimeout(r, 120));
    expect(cancelEnv.runner.killJob(cancelEnv.job.id)).toBe(true);
    const cancelRes = await cancelPromise;
    expect(cancelRes.status).toBe("cancelled");
    expect(cancelEnv.jobsRepo.getByIdOrShortId(cancelEnv.job.id)?.pid).toBeNull();
    cancelEnv.db.close();

    // 3. Non-zero exit -> failed
    const failEnv = setupRunnerEnv({
      spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [failScript], opts)
    });
    const failRes = await failEnv.runner.runJob(failEnv.job);
    expect(failRes.status).toBe("failed");
    expect(failRes.error).toContain("exit_7");
    failEnv.db.close();

    // 4. Corrupt JSONL -> failed
    const corruptEnv = setupRunnerEnv({
      spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [corruptScript], opts)
    });
    const corruptRes = await corruptEnv.runner.runJob(corruptEnv.job);
    expect(corruptRes.status).toBe("failed");
    expect(corruptRes.error).toBe("invalid_jsonl_output");
    corruptEnv.db.close();

    // 5. Secret leak -> failed
    const leakEnv = setupRunnerEnv({
      spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [leakScript], opts)
    });
    const leakRes = await leakEnv.runner.runJob(leakEnv.job);
    expect(leakRes.status).toBe("failed");
    expect(leakRes.error).toBe("leaked_secret_pattern");
    leakEnv.db.close();

    // 6. DSML leak -> failed
    const dsmlEnv = setupRunnerEnv({
      spawnFn: (_cmd, _args, opts) => spawn(process.execPath, [dsmlScript], opts)
    });
    const dsmlRes = await dsmlEnv.runner.runJob(dsmlEnv.job);
    expect(dsmlRes.status).toBe("failed");
    expect(dsmlRes.error).toBe("leaked_tool_markup");
    dsmlEnv.db.close();

    // 7. SWARM_DEPTH=1 -> hard reject without spawning
    const spawnSpy = vi.fn(() => {
      throw new Error("should not spawn");
    });
    const depthEnv = setupRunnerEnv({ swarmDepth: 1, spawnFn: spawnSpy });
    const depthRes = await depthEnv.runner.runJob(depthEnv.job);
    expect(depthRes.status).toBe("failed");
    expect(depthRes.error).toBe("swarm_recursion_blocked");
    expect(spawnSpy).not.toHaveBeenCalled();
    depthEnv.db.close();

    // 8. Insufficient memory -> hard reject without spawning
    const memEnv = setupRunnerEnv({ memMb: 200, spawnFn: spawnSpy });
    const memRes = await memEnv.runner.runJob(memEnv.job);
    expect(memRes.status).toBe("failed");
    expect(memRes.error).toContain("Insufficient memory");
    expect(spawnSpy).not.toHaveBeenCalled();
    expect(memEnv.heavySlot.status().busy).toBe(false);
    memEnv.db.close();
  });

  it("escalates watchdog from SIGTERM to SIGKILL when child ignores SIGTERM", async () => {
    const signals: Array<NodeJS.Signals | number | undefined> = [];
    const env = setupRunnerEnv({
      maxTimeoutSec: 0.08,
      graceMs: 60,
      spawnFn: () => {
        const fake = new EventEmitter() as ChildProcess;
        Object.assign(fake, {
          pid: 999999,
          stdout: new EventEmitter(),
          stderr: new EventEmitter(),
          kill: (sig?: NodeJS.Signals | number) => {
            signals.push(sig);
            if (sig === "SIGKILL") {
              setImmediate(() => fake.emit("close", null, "SIGKILL"));
            }
            return true;
          }
        });
        return fake;
      }
    });

    try {
      const result = await env.runner.runJob(env.job);
      expect(result.status).toBe("failed_budget");
      expect(signals).toEqual(["SIGTERM", "SIGKILL"]);
    } finally {
      env.db.close();
    }
  });

  it("S6: renews lease while queued on HeavyTaskSlot and skips spawn if job left running", async () => {
    const spawnSpy = vi.fn(() => {
      throw new Error("must not spawn after cancel");
    });
    const env = setupRunnerEnv({ spawnFn: spawnSpy });
    const blocker = await env.heavySlot.acquire("playwright", {
      label: "card:blocker",
      minAvailableMb: 512
    });
    let fakeNowSec = 1_700_000_010;
    const initialLease = env.jobsRepo.getByIdOrShortId(env.job.id)!.leaseUntil!;
    const runPromise = env.runner.runJob(env.job, { nowSec: () => fakeNowSec });

    try {
      await new Promise((r) => setTimeout(r, 180));
      const renewedLease = env.jobsRepo.getByIdOrShortId(env.job.id)!.leaseUntil!;
      expect(renewedLease).toBeGreaterThan(initialLease);

      env.jobsRepo.cancelJob(env.job.id, "owner_001", fakeNowSec);
      blocker.release();

      const res = await runPromise;
      expect(res.status).toBe("cancelled");
      expect(res.error).toContain("cancelled");
      expect(spawnSpy).not.toHaveBeenCalled();
      expect(env.heavySlot.status().busy).toBe(false);
    } finally {
      blocker.release();
      env.db.close();
    }
  });
});
