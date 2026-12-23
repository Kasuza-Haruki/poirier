import {
  McpAbortError,
  McpClient,
  McpConnectionClosedError,
  McpSessionExpiredError,
  StreamableHttpTransport,
  type CallToolResult,
  type McpFetch,
  type McpRequestOptions,
  type StreamableHttpTransportOptions
} from "@earendil-works/pi-mcp";
import { redactSensitiveLeaks } from "../llm/text.js";

const DEFAULT_CLIENT_NAME = "wechat-group-bot-ts";
const DEFAULT_CLIENT_VERSION = "2.0.0";
const DEFAULT_TIMEOUT_MS = 15_000;

export interface McpLogger {
  warn(message: string): void;
}

export interface McpServerConfig {
  readonly name: string;
  readonly url: string;
  readonly headers?: Record<string, string> | undefined;
  readonly timeoutMs?: number | undefined;
  readonly connectTimeoutMs?: number | undefined;
}

export interface McpCallOptions {
  readonly timeoutMs?: number | undefined;
  readonly signal?: AbortSignal | undefined;
}

export interface McpManagerOptions {
  readonly fetchFn?: McpFetch | undefined;
  readonly clientName?: string | undefined;
  readonly clientVersion?: string | undefined;
  readonly defaultTimeoutMs?: number | undefined;
  readonly defaultConnectTimeoutMs?: number | undefined;
  readonly logger?: McpLogger | undefined;
}

interface ManagedConnection {
  client: McpClient | null;
  connecting: Promise<McpClient> | null;
}

function serverKey(server: McpServerConfig): string {
  return `${server.name}\0${server.url}`;
}

function isReconnectableError(error: unknown): boolean {
  return error instanceof McpSessionExpiredError || error instanceof McpConnectionClosedError;
}

function raceWithAbort<T>(promise: Promise<T>, signal?: AbortSignal, onAbort?: () => void): Promise<T> {
  if (!signal) {
    return promise;
  }
  if (signal.aborted) {
    onAbort?.();
    return Promise.reject(new McpAbortError());
  }
  return new Promise<T>((resolve, reject) => {
    const handleAbort = () => {
      onAbort?.();
      reject(new McpAbortError());
    };
    signal.addEventListener("abort", handleAbort, { once: true });
    promise.then(
      (value) => {
        signal.removeEventListener("abort", handleAbort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", handleAbort);
        reject(error);
      }
    );
  });
}

/**
 * Manages Streamable HTTP MCP client connections backed by @earendil-works/pi-mcp.
 * Sets openGetStream: false so stateless HTTP servers never spin background GET SSE streams.
 */
export class McpManager {
  private readonly fetchFn: McpFetch | undefined;
  private readonly clientName: string;
  private readonly clientVersion: string;
  private readonly defaultTimeoutMs: number;
  private readonly defaultConnectTimeoutMs: number;
  private readonly logger: McpLogger;
  private readonly connections = new Map<string, ManagedConnection>();
  private generation = 0;

  constructor(options: McpManagerOptions = {}) {
    this.fetchFn = options.fetchFn;
    this.clientName = options.clientName ?? DEFAULT_CLIENT_NAME;
    this.clientVersion = options.clientVersion ?? DEFAULT_CLIENT_VERSION;
    this.defaultTimeoutMs = options.defaultTimeoutMs ?? DEFAULT_TIMEOUT_MS;
    this.defaultConnectTimeoutMs = options.defaultConnectTimeoutMs ?? this.defaultTimeoutMs;
    this.logger = options.logger ?? {
      warn(message: string): void {
        console.warn(message);
      }
    };
  }

  /** Connect (or reuse) a client for the given server and invoke a tool, reconnecting once on session expiry/close. */
  async callTool(
    server: McpServerConfig,
    toolName: string,
    args?: Record<string, unknown>,
    options: McpCallOptions = {}
  ): Promise<CallToolResult> {
    const timeoutMs = options.timeoutMs ?? server.timeoutMs ?? this.defaultTimeoutMs;
    const reqOptions: McpRequestOptions = {
      timeoutMs,
      ...(options.signal !== undefined ? { signal: options.signal } : {})
    };

    const startGen = this.generation;
    const key = serverKey(server);
    let client = await this.getClient(server, options.signal);

    try {
      return await client.callTool(toolName, args, reqOptions);
    } catch (error) {
      if (this.generation !== startGen || !isReconnectableError(error) || options.signal?.aborted) {
        throw error;
      }
      const reason = error instanceof Error ? error.name : "reconnectable_error";
      this.logger.warn(`mcp reconnect triggered (server=${server.name}, reason=${reason})`);
      await this.resetConnection(key, client);
      client = await this.getClient(server, options.signal);
      return await client.callTool(toolName, args, reqOptions);
    }
  }

  /** Discard and close any cached or in-flight connection entry for the given server. */
  async resetServer(server: McpServerConfig): Promise<void> {
    const key = serverKey(server);
    const entry = this.connections.get(key);
    if (!entry) {
      return;
    }
    const oldClient = entry.client;
    entry.client = null;
    entry.connecting = null;
    this.connections.delete(key);
    if (oldClient) {
      await oldClient.close().catch(() => undefined);
    }
  }

  /** Close all active MCP client connections and reset internal state. */
  async closeAll(): Promise<void> {
    this.generation += 1;
    const clientsToClose: McpClient[] = [];
    for (const entry of this.connections.values()) {
      if (entry.client) {
        clientsToClose.push(entry.client);
        entry.client = null;
      }
      entry.connecting = null;
    }
    this.connections.clear();
    await Promise.allSettled(clientsToClose.map((client) => client.close()));
  }

  private async getClient(server: McpServerConfig, signal?: AbortSignal): Promise<McpClient> {
    if (signal?.aborted) {
      throw new McpAbortError();
    }
    const key = serverKey(server);
    let entry = this.connections.get(key);
    if (!entry) {
      entry = { client: null, connecting: null };
      this.connections.set(key, entry);
    }

    if (entry.client && entry.client.connectionState === "connected") {
      return entry.client;
    }

    let connectPromise = entry.connecting;
    if (!connectPromise) {
      const startGen = this.generation;
      const targetEntry = entry;
      let pendingClient: McpClient | null = null;
      const createdPromise = this.createAndConnect(server, (client) => {
        pendingClient = client;
      })
        .then(async (client) => {
          if (this.generation !== startGen || this.connections.get(key) !== targetEntry) {
            await client.close().catch(() => undefined);
            throw new McpConnectionClosedError("MCP manager closed during connect");
          }
          targetEntry.client = client;
          return client;
        })
        .catch((error) => {
          if (pendingClient) {
            void pendingClient.close().catch(() => undefined);
          }
          throw error;
        })
        .finally(() => {
          if (targetEntry.connecting === createdPromise) {
            targetEntry.connecting = null;
          }
        });
      targetEntry.connecting = createdPromise;
      connectPromise = createdPromise;
    }

    return raceWithAbort(connectPromise, signal);
  }

  private async createAndConnect(
    server: McpServerConfig,
    onClientCreated: (client: McpClient) => void
  ): Promise<McpClient> {
    const transportOptions: StreamableHttpTransportOptions = {
      url: server.url,
      openGetStream: false,
      ...(server.headers !== undefined ? { headers: server.headers } : {}),
      ...(this.fetchFn !== undefined ? { fetch: this.fetchFn } : {})
    };
    const transport = new StreamableHttpTransport(transportOptions);
    const requestTimeoutMs = server.timeoutMs ?? this.defaultTimeoutMs;
    const connectTimeoutMs = server.connectTimeoutMs ?? this.defaultConnectTimeoutMs;
    const client = new McpClient({
      name: this.clientName,
      version: this.clientVersion,
      requestTimeoutMs,
      connectTimeoutMs
    });
    onClientCreated(client);

    const key = serverKey(server);
    client.onError((error) => {
      const safe = redactSensitiveLeaks(error.message || error.name);
      this.logger.warn(`mcp transport error (server=${server.name}, detail=${safe})`);
    });
    client.onClose(() => {
      const entry = this.connections.get(key);
      if (entry && entry.client === client) {
        entry.client = null;
      }
    });

    await client.connect(transport);
    return client;
  }

  private async resetConnection(key: string, failedClient: McpClient): Promise<void> {
    const entry = this.connections.get(key);
    if (entry && entry.client === failedClient) {
      entry.client = null;
    }
    await failedClient.close().catch(() => undefined);
  }
}
