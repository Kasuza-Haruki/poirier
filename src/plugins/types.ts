import type { BotConfig } from "../config.js";
import type { DriverEvent, TransportAdapter } from "../driver/contract.js";
import type { OutboundGateway } from "../gateway/outbound-gateway.js";
import type { MemoryRepo } from "../store/memory-repo.js";
import type { MessagesRepo } from "../store/messages-repo.js";

export type PluginReply =
  | { kind: "text"; text: string; mentionNames?: string[] | undefined }
  | { kind: "image"; png: Buffer; caption?: string | undefined };

export function textReply(text: string, mentionNames?: string[]): PluginReply {
  if (mentionNames !== undefined) {
    return { kind: "text", text, mentionNames };
  }
  return { kind: "text", text };
}

export function imageReply(png: Buffer, caption?: string): PluginReply {
  if (caption !== undefined) {
    return { kind: "image", png, caption };
  }
  return { kind: "image", png };
}

export interface CardRendererPort {
  render(
    template: string,
    payload: Record<string, unknown>,
    meta: { groupId: string; userKey: string }
  ): Promise<Buffer>;
}

export interface BotControlPort {
  paused: boolean;
  setPaused(paused: boolean): void;
  getAvatarSig(groupId: string, displayName: string): string;
}

export interface PluginContext {
  config: BotConfig;
  adapter: TransportAdapter;
  gateway: OutboundGateway;
  messagesRepo: MessagesRepo;
  memoryRepo: MemoryRepo;
  renderer?: CardRendererPort | undefined;
  control: BotControlPort;
  registry: PluginRegistry;
  nowSec: () => number;
}

export type PluginLane = "T0" | "T1" | "T2" | "T3";

export interface PluginManifest {
  readonly name: string;
  readonly command: string;
  readonly usage: string;
  readonly description: string;
  readonly lane: PluginLane;
  readonly adminOnly?: boolean | undefined;
  readonly showInHelp?: boolean | undefined;
  readonly order: number;
  readonly reservedAliases?: readonly string[] | undefined;
  match(event: DriverEvent, ctx: PluginContext): boolean;
  handle(event: DriverEvent, ctx: PluginContext): Promise<PluginReply | null>;
  setup?(ctx: PluginContext): Promise<void> | void;
  close?(): Promise<void> | void;
}

export function normalizeReservedAlias(raw: string): string {
  return raw.trim().replace(/^@+/, "").trim().replace(/\s+/g, " ").toLowerCase();
}

export class PluginRegistry {
  private readonly byName = new Map<string, PluginManifest>();
  private sortedCache: PluginManifest[] | null = null;

  register(plugin: PluginManifest): this {
    const name = typeof plugin.name === "string" ? plugin.name.trim() : "";
    const command = typeof plugin.command === "string" ? plugin.command.trim() : "";
    if (!name) {
      throw new Error("Plugin manifest 'name' must be a non-empty string");
    }
    if (!command) {
      throw new Error(`Plugin '${name}' manifest 'command' must be a non-empty string`);
    }
    if (this.byName.has(name)) {
      throw new Error(`Duplicate plugin name: '${name}'`);
    }
    this.byName.set(name, plugin);
    this.sortedCache = null;
    return this;
  }

  plugins(): PluginManifest[] {
    if (this.sortedCache === null) {
      this.sortedCache = [...this.byName.values()].sort((a, b) => {
        if (a.order !== b.order) {
          return a.order - b.order;
        }
        return a.name.localeCompare(b.name);
      });
    }
    return [...this.sortedCache];
  }

  helpPlugins(): PluginManifest[] {
    return this.plugins().filter((plugin) => !plugin.adminOnly && plugin.showInHelp !== false);
  }

  reservedAliases(): Set<string> {
    const aliases = new Set<string>();
    for (const plugin of this.byName.values()) {
      if (!plugin.reservedAliases) {
        continue;
      }
      for (const raw of plugin.reservedAliases) {
        const normalized = normalizeReservedAlias(raw);
        if (normalized) {
          aliases.add(normalized);
        }
      }
    }
    return aliases;
  }

  findMatch(event: DriverEvent, ctx: PluginContext, lane?: PluginLane): PluginManifest | null {
    for (const plugin of this.plugins()) {
      if (lane !== undefined && plugin.lane !== lane) {
        continue;
      }
      if (plugin.match(event, ctx)) {
        return plugin;
      }
    }
    return null;
  }

  async setupAll(ctx: PluginContext): Promise<void> {
    for (const plugin of this.plugins()) {
      if (plugin.setup) {
        await plugin.setup(ctx);
      }
    }
  }

  async closeAll(): Promise<void> {
    const ordered = this.plugins().reverse();
    const errors: unknown[] = [];
    for (const plugin of ordered) {
      if (!plugin.close) {
        continue;
      }
      try {
        await plugin.close();
      } catch (error) {
        errors.push(error);
      }
    }
    if (errors.length === 1) {
      throw errors[0];
    }
    if (errors.length > 1) {
      throw new AggregateError(errors, "One or more plugins failed during closeAll()");
    }
  }
}
