import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import { mkdtempSync, rmSync } from "node:fs";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { DriverEvent } from "../src/driver/contract.js";
import { MockDriverAdapter } from "../src/driver/mock-adapter.js";
import {
  SHADOW_ALLOWED_METHODS,
  ShadowDriverAdapter,
  type ShadowBlockedEvent
} from "../src/driver/shadow-adapter.js";
import { UnixDriverAdapter } from "../src/driver/unix-adapter.js";
import { DriverPoller } from "../src/pipeline/poller.js";
import {
  backupDatabase,
  DEFAULT_MIGRATIONS,
  getSchemaVersion,
  openDatabase,
  runMigrations,
  type SqliteDatabase
} from "../src/store/db.js";
import { InboxRepo } from "../src/store/inbox-repo.js";

const VALID_PNG = Buffer.from([
  0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
  0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52
]);

interface RecordedRequest {
  method: string;
  url: string;
  body: string;
}

async function readReqBody(req: IncomingMessage): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const chunk of req) {
    chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
  }
  return Buffer.concat(chunks).toString("utf8");
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "content-type": "application/json; charset=utf-8",
    "content-length": Buffer.byteLength(body)
  });
  res.end(body);
}

async function listenTcp(
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
): Promise<{ server: Server; baseUrl: string; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const addr = server.address() as AddressInfo;
  return {
    server,
    baseUrl: `http://127.0.0.1:${addr.port}`,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

async function listenUds(
  socketPath: string,
  handler: (req: IncomingMessage, res: ServerResponse) => void | Promise<void>
): Promise<{ server: Server; close: () => Promise<void> }> {
  const server = createServer((req, res) => {
    void handler(req, res);
  });
  await new Promise<void>((resolve, reject) => {
    server.once("error", reject);
    server.listen(socketPath, () => {
      server.removeListener("error", reject);
      resolve();
    });
  });
  return {
    server,
    close: () =>
      new Promise<void>((resolve, reject) => {
        server.close((err) => (err ? reject(err) : resolve()));
      })
  };
}

function makeEvent(seq: number, overrides: Partial<DriverEvent> = {}): DriverEvent {
  return {
    seq,
    epoch: "epoch-1",
    groupId: "group-a",
    senderName: "Alice",
    senderKey: "sig-alice:Alice",
    kind: "text",
    content: `msg-${seq}`,
    mentions: [],
    isSelf: false,
    ts: 1766200000 + seq,
    dedupKey: `dedup-${seq}`,
    ...overrides
  };
}

describe("UnixDriverAdapter", () => {
  let tempDir: string;
  const cleanups: Array<() => Promise<void>> = [];

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "wgbot-unix-test-"));
  });

  afterEach(async () => {
    while (cleanups.length > 0) {
      const fn = cleanups.pop()!;
      await fn();
    }
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("handles health, poll, epoch change, since_seq > seq, send, verify, avatar, qr, settings, dump_a11y", async () => {
    const requests: RecordedRequest[] = [];
    let pollPhase: "normal" | "epoch2" | "ahead" = "normal";

    const srv = await listenTcp(async (req, res) => {
      const body = await readReqBody(req);
      const reqUrl = req.url ?? "/";
      requests.push({ method: req.method ?? "GET", url: reqUrl, body });

      if (reqUrl === "/health") {
        return sendJson(res, 200, {
          ok: true,
          version: "1.0.0",
          epoch: "ep-1",
          login_state: "logged_in",
          wechat_running: true,
          atspi_nodes: 123,
          active_chat: "group-a",
          warnings: []
        });
      }

      if (reqUrl.startsWith("/poll")) {
        if (pollPhase === "normal") {
          return sendJson(res, 200, {
            epoch: "ep-1",
            seq: 10,
            login_state: "logged_in",
            risk_alerts: [{ seq: 10, kind: "risk:notice", text: "test", ts: 1766200010 }],
            events: [
              {
                seq: 9,
                group_id: "group-a",
                sender: {
                  display_name: "Bob",
                  wxid: "wxid_bob",
                  wxid_verified: true,
                  avatar_sig: "av1"
                },
                kind: "text",
                body: "hello @梨",
                quote: { sender: "Alice", content: "hi" },
                media_path: "/tmp/a.png",
                mentions: ["梨"],
                is_self: false,
                gap_detected: true,
                dedup_key: "dk-9",
                ts: 1766200009
              },
              {
                // Malformed event without group_id must be skipped cleanly
                seq: 8,
                sender: { display_name: "Broken" }
              }
            ]
          });
        }
        if (pollPhase === "epoch2") {
          return sendJson(res, 200, {
            epoch: "ep-2",
            seq: 3,
            login_state: "logged_in",
            risk_alerts: [],
            events: [
              {
                seq: 2,
                group_id: "group-a",
                sender: { display_name: "Stale", avatar_sig: "av0" },
                kind: "text",
                body: "stale backlog",
                dedup_key: "dk-stale",
                ts: 1766200001
              }
            ]
          });
        }
        return sendJson(res, 200, {
          epoch: "ep-2",
          seq: 1,
          login_state: "logged_in",
          risk_alerts: [],
          events: []
        });
      }

      if (reqUrl === "/send_text") {
        const parsed = JSON.parse(body) as Record<string, unknown>;
        if (parsed.text === "ratelimit") {
          return sendJson(res, 429, { ok: false, error: "driver_rate_limited", message_seen: false });
        }
        return sendJson(res, 200, {
          ok: true,
          message_seen: true,
          duplicate: false,
          epoch: "ep-2",
          seq: 4,
          error: null
        });
      }

      if (reqUrl === "/send_image") {
        return sendJson(res, 200, {
          ok: true,
          message_seen: true,
          duplicate: false,
          epoch: "ep-2",
          seq: 5,
          error: null
        });
      }

      if (reqUrl === "/verify_sender") {
        return sendJson(res, 200, {
          ok: true,
          wxid: "wxid_verified_1",
          display_name: "Bob"
        });
      }

      if (reqUrl === "/get_avatar") {
        const parsed = JSON.parse(body) as { display_name: string };
        if (parsed.display_name === "bad") {
          return sendJson(res, 200, {
            ok: true,
            image_b64: Buffer.from("not-an-image").toString("base64")
          });
        }
        return sendJson(res, 200, {
          ok: true,
          image_b64: VALID_PNG.toString("base64"),
          mime: "image/png"
        });
      }

      if (reqUrl === "/apply_settings") {
        return sendJson(res, 200, {
          ok: true,
          results: {
            disable_msg_sound: "ok",
            disable_call_sound: "ok",
            auto_voice_to_text: "ok"
          }
        });
      }

      if (reqUrl === "/login_qr") {
        res.writeHead(200, {
          "content-type": "image/png",
          "content-length": VALID_PNG.byteLength
        });
        res.end(VALID_PNG);
        return;
      }

      if (reqUrl === "/dump_a11y") {
        return sendJson(res, 200, {
          ok: true,
          epoch: "ep-2",
          app: "wechat",
          node_count: 7,
          tree: { name: "wechat", children: [] }
        });
      }

      sendJson(res, 404, { ok: false, error: "not_found" });
    });
    cleanups.push(srv.close);

    const adapter = new UnixDriverAdapter({ baseUrl: srv.baseUrl });
    cleanups.push(() => adapter.close());

    const health = await adapter.health();
    expect(health).toEqual({
      ok: true,
      version: "1.0.0",
      epoch: "ep-1",
      loginState: "logged_in",
      wechatRunning: true,
      atspiNodes: 123,
      activeChat: "group-a",
      warnings: []
    });

    // wait_ms must clamp to [0, 2000]
    const poll1 = await adapter.pollEvents(0, 9999);
    expect(requests.find((r) => r.url.startsWith("/poll"))?.url).toBe("/poll?since_seq=0&wait_ms=2000");
    expect(poll1.epoch).toBe("ep-1");
    expect(poll1.epochChanged).toBe(false);
    expect(poll1.nextSeq).toBe(10);
    expect(poll1.rawSeq).toBe(10);
    expect(poll1.events).toHaveLength(1);
    expect(poll1.events[0]).toMatchObject({
      seq: 9,
      epoch: "ep-1",
      groupId: "group-a",
      senderName: "Bob",
      senderKey: "wxid_bob",
      senderWxid: "wxid_bob",
      avatarSig: "av1",
      kind: "text",
      content: "hello @梨",
      quoteSender: "Alice",
      quoteContent: "hi",
      mediaPath: "/tmp/a.png",
      mentions: ["梨"],
      isSelf: false,
      gapDetected: true,
      dedupKey: "dk-9",
      ts: 1766200009
    });
    expect(poll1.riskAlerts).toHaveLength(1);

    // Epoch change drops stale backlog and resets cursor to new epoch seq
    pollPhase = "epoch2";
    const poll2 = await adapter.pollEvents(poll1.nextSeq, -10);
    expect(poll2.epoch).toBe("ep-2");
    expect(poll2.epochChanged).toBe(true);
    expect(poll2.events).toEqual([]);
    expect(poll2.nextSeq).toBe(3);

    // since_seq > seq resets cleanly instead of sticking forever
    pollPhase = "ahead";
    const poll3 = await adapter.pollEvents(50, 0);
    expect(poll3.epochChanged).toBe(false);
    expect(poll3.nextSeq).toBe(1);
    expect(poll3.rawSeq).toBe(1);

    const textRes = await adapter.sendText({
      groupId: "group-a",
      text: "hello",
      idempotencyKey: "k-1",
      mentionNames: ["Bob"]
    });
    expect(textRes).toEqual({ ok: true, status: "sent", idempotencyKey: "k-1", seen: true });
    const textBody = JSON.parse(requests.find((r) => r.url === "/send_text")!.body);
    expect(textBody).toEqual({
      idempotency_key: "k-1",
      group_id: "group-a",
      text: "hello",
      mention_names: ["Bob"]
    });

    const rlRes = await adapter.sendText({
      groupId: "group-a",
      text: "ratelimit",
      idempotencyKey: "k-rl"
    });
    expect(rlRes).toEqual({
      ok: false,
      status: "blocked",
      reason: "driver_rate_limited",
      idempotencyKey: "k-rl",
      seen: false
    });

    const imgRes = await adapter.sendImage({
      groupId: "group-a",
      png: VALID_PNG,
      idempotencyKey: "k-img"
    });
    expect(imgRes).toEqual({ ok: true, status: "sent", idempotencyKey: "k-img", seen: true });
    const imgBody = JSON.parse(requests.find((r) => r.url === "/send_image")!.body);
    expect(imgBody).toEqual({
      idempotency_key: "k-img",
      group_id: "group-a",
      image_b64: VALID_PNG.toString("base64"),
      mime: "image/png"
    });

    const verify = await adapter.verifySender({
      groupId: "group-a",
      displayName: "Bob",
      avatarSig: "av1",
      eventSeq: 9,
      dedupKey: "dk-9"
    });
    expect(verify).toEqual({ ok: true, wxid: "wxid_verified_1", displayName: "Bob" });
    expect(JSON.parse(requests.find((r) => r.url === "/verify_sender")!.body)).toEqual({
      group_id: "group-a",
      display_name: "Bob",
      avatar_sig: "av1",
      event_seq: 9,
      dedup_key: "dk-9"
    });

    const avatar = await adapter.getAvatar({
      groupId: "group-a",
      displayName: "Bob",
      avatarSig: "av1"
    });
    expect(avatar.ok).toBe(true);
    expect(avatar.png?.equals(VALID_PNG)).toBe(true);

    const badAvatar = await adapter.getAvatar({
      groupId: "group-a",
      displayName: "bad",
      avatarSig: "av2"
    });
    expect(badAvatar).toEqual({ ok: false, avatarSig: "av2", reason: "invalid_image_magic" });

    const qr = await adapter.loginQr();
    expect(qr.ok).toBe(true);
    expect(qr.png?.equals(VALID_PNG)).toBe(true);

    const settings = await adapter.applySettings();
    expect(settings.ok).toBe(true);
    expect(settings.status).toBe("ok");
    expect(settings.results.disable_msg_sound).toBe("ok");

    const a11y = await adapter.dumpA11y();
    expect(a11y).toMatchObject({ ok: true, epoch: "ep-2", app: "wechat", nodeCount: 7 });
  });

  it("returns status=unknown with ZERO retry on send timeout, ui_timeout, and socket disconnect", async () => {
    let sendTextHits = 0;
    let sendImageHits = 0;
    let uiTimeoutHits = 0;
    const timers: NodeJS.Timeout[] = [];

    const srv = await listenTcp(async (req, res) => {
      await readReqBody(req);
      if (req.url === "/send_text") {
        sendTextHits += 1;
        if (sendTextHits === 1) {
          // Stall past adapter sendTimeoutMs
          const t = setTimeout(() => {
            if (!res.writableEnded) {
              sendJson(res, 200, { ok: true, message_seen: true });
            }
          }, 400);
          timers.push(t);
          return;
        }
        uiTimeoutHits += 1;
        return sendJson(res, 503, { ok: false, error: "ui_timeout", message_seen: false });
      }
      if (req.url === "/send_image") {
        sendImageHits += 1;
        req.socket.destroy();
        return;
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    });
    cleanups.push(async () => {
      for (const t of timers) clearTimeout(t);
      await srv.close();
    });

    const adapter = new UnixDriverAdapter({
      baseUrl: srv.baseUrl,
      sendTimeoutMs: 80
    });
    cleanups.push(() => adapter.close());

    const timedOut = await adapter.sendText({
      groupId: "group-a",
      text: "slow message",
      idempotencyKey: "k-timeout"
    });
    expect(timedOut).toEqual({
      ok: false,
      status: "unknown",
      reason: "send_timeout",
      idempotencyKey: "k-timeout",
      seen: false
    });
    expect(sendTextHits).toBe(1);

    const uiTimedOut = await adapter.sendText({
      groupId: "group-a",
      text: "ui stall",
      idempotencyKey: "k-ui-timeout"
    });
    expect(uiTimedOut).toEqual({
      ok: false,
      status: "unknown",
      reason: "ui_timeout",
      idempotencyKey: "k-ui-timeout",
      seen: false
    });
    expect(uiTimeoutHits).toBe(1);

    const disconnected = await adapter.sendImage({
      groupId: "group-a",
      png: VALID_PNG,
      idempotencyKey: "k-drop"
    });
    expect(disconnected).toEqual({
      ok: false,
      status: "unknown",
      reason: "transport_error",
      idempotencyKey: "k-drop",
      seen: false
    });
    expect(sendImageHits).toBe(1);
  });

  it("classifies empty send response bodies as unknown on 200/5xx and failed on 4xx", async () => {
    let mode: "empty200" | "empty503" | "empty400" = "empty200";
    const srv = await listenTcp(async (req, res) => {
      await readReqBody(req);
      if (req.url === "/send_text") {
        const status = mode === "empty200" ? 200 : mode === "empty503" ? 503 : 400;
        res.writeHead(status, { "content-length": 0 });
        res.end();
        return;
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    });
    cleanups.push(srv.close);

    const adapter = new UnixDriverAdapter({ baseUrl: srv.baseUrl });
    cleanups.push(() => adapter.close());

    expect(
      await adapter.sendText({
        groupId: "group-a",
        text: "empty-200",
        idempotencyKey: "k-empty-200"
      })
    ).toEqual({
      ok: false,
      status: "unknown",
      reason: "empty_response_http_200",
      idempotencyKey: "k-empty-200",
      seen: false
    });

    mode = "empty503";
    expect(
      await adapter.sendText({
        groupId: "group-a",
        text: "empty-503",
        idempotencyKey: "k-empty-503"
      })
    ).toEqual({
      ok: false,
      status: "unknown",
      reason: "empty_response_http_503",
      idempotencyKey: "k-empty-503",
      seen: false
    });

    mode = "empty400";
    expect(
      await adapter.sendText({
        groupId: "group-a",
        text: "empty-400",
        idempotencyKey: "k-empty-400"
      })
    ).toEqual({
      ok: false,
      status: "failed",
      reason: "empty_response_http_400",
      idempotencyKey: "k-empty-400",
      seen: false
    });
  });

  it("communicates over a real IPC socket (UDS on POSIX, named pipe on Windows) via undici Agent", async () => {
    const sockPath =
      process.platform === "win32"
        ? `\\\\.\\pipe\\wgbot-uds-${process.pid}-${randomUUID()}`
        : join(tempDir, "driver.sock");
    const srv = await listenUds(sockPath, (req, res) => {
      if (req.url === "/health") {
        return sendJson(res, 200, {
          ok: true,
          version: "1.0.0-uds",
          epoch: "uds-ep-1",
          login_state: "logged_in",
          wechat_running: true,
          atspi_nodes: 55,
          warnings: []
        });
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    });
    cleanups.push(srv.close);

    const adapter = new UnixDriverAdapter({ socketPath: sockPath });
    cleanups.push(() => adapter.close());

    const health = await adapter.health();
    expect(health.ok).toBe(true);
    expect(health.version).toBe("1.0.0-uds");
    expect(health.epoch).toBe("uds-ep-1");
    expect(health.atspiNodes).toBe(55);
  });

  it("parses media_b64 + media_mime from poll events and omits empty values", async () => {
    const b64 = VALID_PNG.toString("base64");
    const srv = await listenTcp(async (req, res) => {
      if ((req.url ?? "").startsWith("/poll")) {
        return sendJson(res, 200, {
          epoch: "ep-media",
          seq: 2,
          login_state: "logged_in",
          risk_alerts: [],
          events: [
            {
              seq: 1,
              group_id: "group-a",
              sender: { display_name: "Alice", avatar_sig: "av-a" },
              kind: "image",
              body: "",
              media_b64: b64,
              media_mime: "image/png",
              dedup_key: "dk-media-1",
              ts: 1766200100
            },
            {
              seq: 2,
              group_id: "group-a",
              sender: { display_name: "Alice", avatar_sig: "av-a" },
              kind: "image",
              body: "",
              media_b64: "",
              media_mime: "",
              dedup_key: "dk-media-2",
              ts: 1766200101
            }
          ]
        });
      }
      sendJson(res, 404, { ok: false, error: "not_found" });
    });
    cleanups.push(srv.close);

    const adapter = new UnixDriverAdapter({ baseUrl: srv.baseUrl });
    cleanups.push(() => adapter.close());

    const poll = await adapter.pollEvents(0, 0);
    expect(poll.events).toHaveLength(2);
    expect(poll.events[0]).toMatchObject({
      seq: 1,
      kind: "image",
      mediaB64: b64,
      mediaMime: "image/png"
    });
    expect(poll.events[0]!.mediaPath).toBeUndefined();
    expect(poll.events[1]!.mediaB64).toBeUndefined();
    expect(poll.events[1]!.mediaMime).toBeUndefined();
  });
});

describe("ShadowDriverAdapter", () => {
  it("enforces strict endpoint allowlist and blocks all mutating calls with audit callback", async () => {
    const inner = new MockDriverAdapter({ epoch: "ep-shadow" });
    inner.setVerifiedWxid("Alice", "wxid_alice", "av-a");
    inner.setAvatar("Alice", VALID_PNG, "av-a");
    inner.setLoginQrPng(VALID_PNG);
    inner.pushGroupMessage({ groupId: "g1", senderName: "Alice", content: "hello" });

    const blocked: ShadowBlockedEvent[] = [];
    const shadow = new ShadowDriverAdapter(inner, {
      onBlocked: (evt) => blocked.push(evt),
      now: () => 1766200999000
    });

    expect(SHADOW_ALLOWED_METHODS).toEqual([
      "health",
      "pollEvents",
      "verifySender",
      "getAvatar",
      "loginQr",
      "dumpA11y"
    ]);

    // Allowed read endpoints pass through
    expect((await shadow.health()).ok).toBe(true);
    expect((await shadow.pollEvents(0, 0)).events).toHaveLength(1);
    expect(
      await shadow.verifySender({ groupId: "g1", displayName: "Alice", avatarSig: "av-a" })
    ).toEqual({ ok: true, wxid: "wxid_alice", displayName: "Alice" });
    expect(
      (await shadow.getAvatar({ groupId: "g1", displayName: "Alice", avatarSig: "av-a" })).ok
    ).toBe(true);
    expect((await shadow.loginQr()).ok).toBe(true);
    expect((await shadow.dumpA11y()).ok).toBe(true);

    // Mutating endpoints are physically blocked
    const textOut = await shadow.sendText({
      groupId: "g1",
      text: "should never send",
      idempotencyKey: "s-1",
      mentionNames: ["Alice"]
    });
    expect(textOut).toEqual({
      ok: false,
      status: "shadow_blocked",
      reason: "shadow_mode",
      idempotencyKey: "s-1",
      seen: false
    });

    const imgOut = await shadow.sendImage({
      groupId: "g1",
      png: VALID_PNG,
      idempotencyKey: "s-2"
    });
    expect(imgOut).toEqual({
      ok: false,
      status: "shadow_blocked",
      reason: "shadow_mode",
      idempotencyKey: "s-2",
      seen: false
    });

    const settingsOut = await shadow.applySettings();
    expect(settingsOut).toEqual({
      ok: false,
      status: "shadow_blocked",
      reason: "shadow_mode",
      results: {}
    });

    expect(inner.sentTexts).toHaveLength(0);
    expect(inner.sentImages).toHaveLength(0);
    expect(inner.applySettingsCalls).toBe(0);
    expect(blocked).toHaveLength(3);
    expect(blocked.map((b) => b.method)).toEqual(["sendText", "sendImage", "applySettings"]);
    expect(blocked[0]?.ts).toBe(1766200999000);

    await shadow.close();
    expect(inner.closed).toBe(true);
  });

  it("blocks UI-clicking verifySender and getAvatar probes when blockUiProbes is true", async () => {
    const inner = new MockDriverAdapter({ epoch: "ep-shadow-ui" });
    inner.setVerifiedWxid("Alice", "wxid_alice", "av-a");
    inner.setAvatar("Alice", VALID_PNG, "av-a");
    inner.pushGroupMessage({ groupId: "g1", senderName: "Alice", content: "hello" });

    const blocked: ShadowBlockedEvent[] = [];
    const shadow = new ShadowDriverAdapter(inner, {
      onBlocked: (evt) => blocked.push(evt),
      now: () => 1766201000000,
      blockUiProbes: true
    });

    // Pure read-only endpoints still work
    expect((await shadow.health()).ok).toBe(true);
    expect((await shadow.pollEvents(0, 0)).events).toHaveLength(1);

    // UI-clicking probes are blocked without calling inner adapter
    expect(
      await shadow.verifySender({ groupId: "g1", displayName: "Alice", avatarSig: "av-a" })
    ).toEqual({ ok: false, reason: "shadow_mode" });
    expect(
      await shadow.getAvatar({ groupId: "g1", displayName: "Alice", avatarSig: "av-a" })
    ).toEqual({ ok: false, reason: "shadow_mode" });

    expect(inner.verifyCalls).toHaveLength(0);
    expect(inner.avatarCalls).toHaveLength(0);
    expect(blocked).toEqual([
      { method: "verifySender", groupId: "g1", ts: 1766201000000 },
      { method: "getAvatar", groupId: "g1", ts: 1766201000000 }
    ]);
  });
});

describe("SQLite core, InboxRepo & Online Backup", () => {
  let tempDir: string;
  let dbPath: string;
  let db: SqliteDatabase | null = null;

  beforeEach(() => {
    tempDir = mkdtempSync(join(tmpdir(), "wgbot-db-test-"));
    dbPath = join(tempDir, "bot.db");
    db = openDatabase(dbPath);
  });

  afterEach(() => {
    db?.close();
    db = null;
    rmSync(tempDir, { recursive: true, force: true });
  });

  it("configures WAL pragmas, user_version=2, and M1+v2 tables including llm_usage.shadow", () => {
    const conn = db!;
    expect(String(conn.pragma("journal_mode", { simple: true })).toLowerCase()).toBe("wal");
    expect(conn.pragma("busy_timeout", { simple: true })).toBe(5000);
    expect(conn.pragma("synchronous", { simple: true })).toBe(1); // NORMAL
    expect(conn.pragma("foreign_keys", { simple: true })).toBe(1);
    const latestVersion = DEFAULT_MIGRATIONS.at(-1)!.version;
    expect(getSchemaVersion(conn)).toBe(latestVersion);

    const tables = conn
      .prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name")
      .all() as Array<{ name: string }>;
    const names = tables.map((t) => t.name);
    expect(names).toContain("inbound_events");
    expect(names).toContain("driver_cursor");
    expect(names).toContain("bot_actions");
    expect(names).toContain("llm_usage");

    const usageCols = conn.prepare("PRAGMA table_info(llm_usage)").all() as Array<{
      name: string;
      dflt_value: string | null;
    }>;
    const shadowCol = usageCols.find((c) => c.name === "shadow");
    expect(shadowCol).toBeDefined();
    expect(shadowCol?.dflt_value).toBe("0");

    // Re-running migrations is idempotent; higher version applies cleanly
    expect(runMigrations(conn)).toBe(latestVersion);
    const nextVersion = latestVersion + 1;
    expect(
      runMigrations(conn, [
        { version: latestVersion, name: "ignored", sql: "INVALID SQL SHOULD NOT RUN" },
        { version: nextVersion, name: "next_test", sql: "CREATE TABLE test_next (id INTEGER PRIMARY KEY);" }
      ])
    ).toBe(nextVersion);
    expect(getSchemaVersion(conn)).toBe(nextVersion);
  });

  it("persists a 50-event burst atomically with cursor and deduplicates repeats", () => {
    const repo = new InboxRepo(db!);
    const burst = Array.from({ length: 50 }, (_, idx) => makeEvent(idx + 1));

    const started = performance.now();
    const res = repo.enqueueEvents(burst, { epoch: "epoch-1", seq: 50 });
    const elapsedMs = performance.now() - started;

    expect(res.insertedCount).toBe(50);
    expect(res.duplicateCount).toBe(0);
    expect(repo.getCursor()).toEqual({
      epoch: "epoch-1",
      seq: 50,
      updatedAt: expect.any(Number)
    });
    expect(repo.countByStatus()).toEqual({ pending: 50, running: 0, done: 0, failed: 0 });
    expect(elapsedMs).toBeLessThan(100);

    // Replay same batch -> zero duplicates inserted
    const replay = repo.enqueueEvents(burst, { epoch: "epoch-1", seq: 50 });
    expect(replay.insertedCount).toBe(0);
    expect(replay.duplicateCount).toBe(50);

    // Different seq with same dedup_key in same group is skipped; empty dedup_key still uses UNIQUE(epoch, seq)
    const dedupMixed = repo.enqueueEvents([
      makeEvent(51, { dedupKey: "dedup-10" }),
      makeEvent(52, { dedupKey: "" }),
      makeEvent(52, { dedupKey: "" }),
      makeEvent(53, { dedupKey: "dedup-in-batch" }),
      makeEvent(54, { dedupKey: "dedup-in-batch" })
    ]);
    expect(dedupMixed.insertedCount).toBe(2);
    expect(dedupMixed.duplicateCount).toBe(3);
  });

  it("recovers orphaned running rows on restart and preserves group ordering", () => {
    const repo1 = new InboxRepo(db!);
    repo1.enqueueEvents(
      [
        makeEvent(1, { groupId: "g1" }),
        makeEvent(2, { groupId: "g2" }),
        makeEvent(3, { groupId: "g1" })
      ],
      { epoch: "epoch-1", seq: 3 }
    );

    const g1First = repo1.claimNextForGroup("g1");
    expect(g1First?.event.seq).toBe(1);
    expect(g1First?.status).toBe("running");
    expect(g1First?.attempts).toBe(1);

    const batch = repo1.claimNextBatch(1);
    expect(batch).toHaveLength(1);
    expect(batch[0]?.event.seq).toBe(2);

    // Simulate process crash & restart
    db!.close();
    db = openDatabase(dbPath);
    const repo2 = new InboxRepo(db);
    expect(repo2.countByStatus()).toEqual({ pending: 1, running: 2, done: 0, failed: 0 });

    const recovered = repo2.recoverOrphanedRunning();
    expect(recovered).toBe(2);
    expect(repo2.countByStatus()).toEqual({ pending: 3, running: 0, done: 0, failed: 0 });

    const replayed = repo2.claimNextBatch(3);
    expect(replayed.map((r) => r.event.seq)).toEqual([1, 2, 3]);
    expect(replayed.map((r) => r.attempts)).toEqual([2, 2, 1]);

    expect(repo2.markDone(replayed[0]!.id)).toBe(true);
    expect(repo2.markFailed(replayed[1]!.id, "boom")).toBe(true);
    expect(repo2.countByStatus()).toEqual({ pending: 0, running: 1, done: 1, failed: 1 });
  });

  it("rolls back both events and cursor if insert fails mid-transaction", () => {
    const conn = db!;
    const repo = new InboxRepo(conn);
    repo.enqueueEvents([makeEvent(1)], { epoch: "epoch-1", seq: 1 });
    conn.exec(`
      CREATE TRIGGER fail_seq_3
      BEFORE INSERT ON inbound_events
      WHEN NEW.seq = 3
      BEGIN
        SELECT RAISE(ABORT, 'simulated_disk_error');
      END;
    `);

    expect(() =>
      repo.enqueueEvents([makeEvent(2), makeEvent(3)], { epoch: "epoch-1", seq: 3 })
    ).toThrow(/simulated_disk_error/);

    expect(repo.getCursor()?.seq).toBe(1);
    expect(repo.countByStatus().pending).toBe(1);
  });

  it("round-trips media_b64 and media_mime through InboxRepo raw_json hydration", () => {
    const repo = new InboxRepo(db!);
    const b64 = VALID_PNG.toString("base64");
    const res = repo.enqueueEvents(
      [
        makeEvent(1, {
          kind: "image",
          mediaB64: b64,
          mediaMime: "image/png",
          raw: { media_b64: b64, media_mime: "image/png" }
        })
      ],
      { epoch: "epoch-1", seq: 1 }
    );
    expect(res.insertedCount).toBe(1);

    const claimed = repo.claimNextBatch(1);
    expect(claimed).toHaveLength(1);
    expect(claimed[0]!.event.mediaPath).toBeUndefined();
    expect(claimed[0]!.event.mediaB64).toBe(b64);
    expect(claimed[0]!.event.mediaMime).toBe("image/png");
    expect(claimed[0]!.event.raw).toEqual({ media_b64: b64, media_mime: "image/png" });
  });

  it("round-trips senderNameImgB64, groupName, and voiceStatus via raw_json hydration", () => {
    const repo = new InboxRepo(db!);
    const res = repo.enqueueEvents(
      [
        makeEvent(1, {
          raw: {
            sender_name_img_b64: "aW1n",
            group_name: "测试群名",
            voice_status: "transcribed"
          }
        }),
        makeEvent(2, {
          raw: {
            sender_name_img_b64: "",
            group_name: "",
            voice: { status: "pending" }
          }
        })
      ],
      { epoch: "epoch-hydrate", seq: 2 }
    );
    expect(res.insertedCount).toBe(2);

    const claimed = repo.claimNextBatch(2);
    expect(claimed).toHaveLength(2);
    expect(claimed[0]!.event.senderNameImgB64).toBe("aW1n");
    expect(claimed[0]!.event.groupName).toBe("测试群名");
    expect(claimed[0]!.event.voiceStatus).toBe("transcribed");
    expect(claimed[1]!.event.senderNameImgB64).toBeUndefined();
    expect(claimed[1]!.event.groupName).toBeUndefined();
    expect(claimed[1]!.event.voiceStatus).toBe("pending");
  });

  it("creates a consistent snapshot via Online Backup API while WAL is active", async () => {
    const conn = db!;
    const repo = new InboxRepo(conn);
    repo.enqueueEvents(
      Array.from({ length: 10 }, (_, idx) => makeEvent(idx + 1)),
      { epoch: "epoch-bak", seq: 10 }
    );

    const backupPath = join(tempDir, "nested", "bot-backup.db");
    const meta = await backupDatabase(conn, backupPath);
    expect(meta.remainingPages).toBe(0);

    const backupDb = openDatabase(backupPath, { readonly: true });
    try {
      expect(getSchemaVersion(backupDb)).toBe(DEFAULT_MIGRATIONS.at(-1)!.version);
      const count = backupDb
        .prepare("SELECT COUNT(*) AS cnt FROM inbound_events")
        .get() as { cnt: number };
      expect(count.cnt).toBe(10);
      const cursor = backupDb
        .prepare("SELECT epoch, seq FROM driver_cursor WHERE id = 1")
        .get() as { epoch: string; seq: number };
      expect(cursor).toEqual({ epoch: "epoch-bak", seq: 10 });
    } finally {
      backupDb.close();
    }
  });
});

describe("DriverPoller", () => {
  let db: SqliteDatabase;

  beforeEach(() => {
    db = openDatabase(":memory:");
  });

  afterEach(() => {
    db.close();
  });

  it("persists events and cursor before notifying listeners, and handles restart epoch change", async () => {
    const adapter = new MockDriverAdapter({ epoch: "ep-a" });
    const repo = new InboxRepo(db);

    let rowsVisibleInsideCallback = 0;
    let cursorVisibleInsideCallback = 0;
    const epochChanges: Array<[string | null, string, number]> = [];
    const alertsSeen: string[] = [];

    const poller = new DriverPoller({
      adapter,
      inboxRepo: repo,
      pollWaitMs: 0,
      idleDelayMs: 5,
      onEventsEnqueued: () => {
        rowsVisibleInsideCallback = repo.countByStatus().pending;
        cursorVisibleInsideCallback = repo.getCursor()?.seq ?? -1;
      },
      onEpochChanged: (prev, next, seq) => {
        epochChanges.push([prev, next, seq]);
      },
      onRiskAlerts: (alerts) => {
        for (const a of alerts) alertsSeen.push(a.kind);
      }
    });

    adapter.pushGroupMessage({ groupId: "g1", senderName: "Alice", content: "one" });
    adapter.pushGroupMessage({ groupId: "g1", senderName: "Bob", content: "two" });
    adapter.pushRiskAlert("security_verification", "verify");

    const res1 = await poller.pollOnce();
    expect(res1?.insertedCount).toBe(2);
    expect(rowsVisibleInsideCallback).toBe(2);
    expect(cursorVisibleInsideCallback).toBe(3);
    expect(alertsSeen).toEqual(["security_verification"]);

    // Simulate process restart with persisted cursor ("ep-a", 3) while stateless adapter is already on "ep-b" seq 1
    const restartedAdapter = new MockDriverAdapter({ epoch: "ep-b" });
    restartedAdapter.pushGroupMessage({ groupId: "g1", senderName: "Old", content: "stale" });
    const restartedPoller = new DriverPoller({
      adapter: restartedAdapter,
      inboxRepo: repo,
      pollWaitMs: 0,
      idleDelayMs: 5,
      onEpochChanged: (prev, next, seq) => {
        epochChanges.push([prev, next, seq]);
      }
    });

    const res2 = await restartedPoller.pollOnce();
    expect(res2?.insertedCount).toBe(0);
    expect(epochChanges).toEqual([["ep-a", "ep-b", 1]]);
    expect(repo.getCursor()).toMatchObject({ epoch: "ep-b", seq: 1 });
    expect(repo.countByStatus().pending).toBe(2);
  });

  it("tracks consecutive poll failures, notifies breaker callbacks, and stops cleanly", async () => {
    const adapter = new MockDriverAdapter({ epoch: "ep-fail" });
    const repo = new InboxRepo(db);
    const failures: number[] = [];
    const recovered: number[] = [];

    let shouldFail = true;
    const origPoll = adapter.pollEvents.bind(adapter);
    vi.spyOn(adapter, "pollEvents").mockImplementation(async (since, wait) => {
      if (shouldFail) {
        throw new Error("socket_down");
      }
      return origPoll(since, wait);
    });

    const poller = new DriverPoller({
      adapter,
      inboxRepo: repo,
      pollWaitMs: 0,
      idleDelayMs: 5,
      errorBackoffMs: 10,
      maxErrorBackoffMs: 20,
      onPollFailure: (_err, count) => failures.push(count),
      onPollRecovered: (prev) => recovered.push(prev)
    });

    expect(await poller.pollOnce()).toBeNull();
    expect(await poller.pollOnce()).toBeNull();
    expect(await poller.pollOnce()).toBeNull();
    expect(failures).toEqual([1, 2, 3]);
    expect(poller.getConsecutiveFailures()).toBe(3);

    shouldFail = false;
    expect((await poller.pollOnce())?.insertedCount).toBe(0);
    expect(recovered).toEqual([3]);
    expect(poller.getConsecutiveFailures()).toBe(0);

    poller.start();
    expect(poller.isRunning()).toBe(true);
    await new Promise((r) => setTimeout(r, 25));
    await poller.stop();
    expect(poller.isRunning()).toBe(false);
    await poller.stop(); // idempotent
  });

  it("catches enqueueEvents DB failures, preserves cursor, and retries cleanly in runLoop", async () => {
    const adapter = new MockDriverAdapter({ epoch: "ep-db-fail" });
    const repo = new InboxRepo(db);
    adapter.pushGroupMessage({ groupId: "g1", senderName: "Alice", content: "persist-me" });

    const failures: Array<[string, number]> = [];
    const recovered: number[] = [];
    const enqueuedCounts: number[] = [];

    let failTimes = 1;
    const origEnqueue = repo.enqueueEvents.bind(repo);
    vi.spyOn(repo, "enqueueEvents").mockImplementation((events, cursor) => {
      if (failTimes > 0) {
        failTimes -= 1;
        throw new Error("sqlite_busy");
      }
      return origEnqueue(events, cursor);
    });

    const poller = new DriverPoller({
      adapter,
      inboxRepo: repo,
      pollWaitMs: 0,
      idleDelayMs: 5,
      errorBackoffMs: 10,
      maxErrorBackoffMs: 20,
      onEventsEnqueued: (res) => enqueuedCounts.push(res.insertedCount),
      onPollFailure: (err, count) =>
        failures.push([err instanceof Error ? err.message : String(err), count]),
      onPollRecovered: (prev) => recovered.push(prev)
    });

    poller.start();
    await new Promise((r) => setTimeout(r, 50));
    await expect(poller.stop()).resolves.toBeUndefined();

    expect(failures).toEqual([["sqlite_busy", 1]]);
    expect(recovered).toEqual([1]);
    expect(enqueuedCounts).toEqual([1]);
    expect(poller.getConsecutiveFailures()).toBe(0);
    expect(poller.getCursor()).toEqual({ epoch: "ep-db-fail", seq: 1 });
    expect(repo.getCursor()).toMatchObject({ epoch: "ep-db-fail", seq: 1 });
    expect(repo.countByStatus().pending).toBe(1);
  });
});
