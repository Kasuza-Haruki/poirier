import { existsSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { T1AgentRunner } from "./agent/t1-runner.js";
import { type BotConfig, evaluateStartupGuards } from "./config.js";
import type { TransportAdapter } from "./driver/contract.js";
import { ShadowDriverAdapter, type ShadowBlockedEvent } from "./driver/shadow-adapter.js";
import { UnixDriverAdapter } from "./driver/unix-adapter.js";
import { AlertManager } from "./gateway/alerts.js";
import { CircuitBreaker } from "./gateway/circuit-breaker.js";
import { HeavyTaskSlot, type MemAvailableReader } from "./gateway/heavy-slot.js";
import { OutboundGateway } from "./gateway/outbound-gateway.js";
import { JobRegistry } from "./jobs/job-registry.js";
import {
  DailyScheduler,
  createDailyCompactJob,
  createDailyTokenJob,
  createNightlyDreamJob
} from "./jobs/scheduler.js";
import { MagpieLlmClient } from "./llm/client.js";
import { type FetchLike, buildDailyUsageReport } from "./llm/magpie-usage.js";
import { DailyQuotaTracker, SqliteUsageSink } from "./llm/usage-tracker.js";
import { McpManager } from "./mcp/manager.js";
import { WebSearchService } from "./mcp/web-search.js";
import { GroupCompactor } from "./memory/compactor.js";
import { NightlyDreamer } from "./memory/dreamer.js";
import { EpochManager } from "./memory/epochs.js";
import { InboxDispatcher } from "./pipeline/inbox-dispatcher.js";
import { OcrWorker } from "./pipeline/ocr-worker.js";
import { DriverPoller } from "./pipeline/poller.js";
import { AliasMatcher, createAllBuiltinPlugins } from "./plugins/builtin/index.js";
import { loadPluginsFromDir } from "./plugins/loader.js";
import { type BotControlPort, type PluginContext, PluginRegistry } from "./plugins/types.js";
import { type BrowserInfo, CardRenderer } from "./render/renderer.js";
import { ProactiveController } from "./router/proactive.js";
import { SwarmPolicy } from "./router/policy.js";
import { MessageRouter } from "./router/router.js";
import { SkillRegistry } from "./skills/loader.js";
import { type SqliteDatabase, openDatabase } from "./store/db.js";
import { InboxRepo } from "./store/inbox-repo.js";
import { SwarmJobsRepo } from "./store/jobs-repo.js";
import { MediaRepo } from "./store/media-repo.js";
import { MemoryRepo } from "./store/memory-repo.js";
import { MessagesRepo } from "./store/messages-repo.js";
import { PiRunner, type SpawnLike } from "./swarm/pi-runner.js";
import { SwarmReconciler } from "./swarm/reconciler.js";
import { ResearchWorker } from "./swarm/research-worker.js";

export interface RuntimeLogger {
  info(message: string): void;
  warn(message: string): void;
  error(message: string): void;
}

export interface BotRuntimeOverrides {
  readonly db?: SqliteDatabase | undefined;
  readonly adapter?: TransportAdapter | undefined;
  readonly fetchFn?: typeof globalThis.fetch | undefined;
  readonly usageFetchFn?: FetchLike | undefined;
  readonly discoverAuthUrlFn?: (() => Promise<string | null>) | undefined;
  readonly clockSec?: (() => number) | undefined;
  readonly clockMs?: (() => number) | undefined;
  readonly sleeper?: ((sec: number) => Promise<void>) | undefined;
  readonly rng?: (() => number) | undefined;
  readonly apiKey?: string | undefined;
  readonly changelogPath?: string | undefined;
  readonly skillsDir?: string | undefined;
  readonly externalPluginsDir?: string | undefined;
  readonly browserBin?: string | null | undefined;
  readonly findBrowserFn?: (() => BrowserInfo | null) | undefined;
  readonly readMemAvailableMb?: MemAvailableReader | undefined;
  readonly piBin?: string | undefined;
  readonly spawnFn?: SpawnLike | undefined;
  readonly logger?: RuntimeLogger | undefined;
  readonly schedulerTickMs?: number | undefined;
  readonly schedulerRetryCooldownSec?: number | undefined;
  readonly inboxPollIntervalMs?: number | undefined;
  readonly pollerIdleDelayMs?: number | undefined;
  readonly reconcilerIntervalMs?: number | undefined;
  readonly researchSlotPollIntervalMs?: number | undefined;
  readonly onIdleTick?: ((nowSec: number) => Promise<void> | void) | undefined;
  readonly readArtifact?: ((filePath: string) => Buffer | Promise<Buffer>) | undefined;
  readonly idleCompactPollMs?: number | undefined;
}

const defaultLogger: RuntimeLogger = {
  info(message: string): void {
    console.info(message);
  },
  warn(message: string): void {
    console.warn(message);
  },
  error(message: string): void {
    console.error(message);
  }
};

function summarizeError(err: unknown): string {
  return err instanceof Error ? err.message || err.name : String(err);
}

function recordShadowBlockedAction(
  db: SqliteDatabase,
  ev: ShadowBlockedEvent,
  logger: RuntimeLogger
): void {
  try {
    const groupId = ev.method === "applySettings" ? null : ev.groupId;
    const idempotencyKey =
      ev.method === "sendText" || ev.method === "sendImage" ? ev.idempotencyKey : null;
    db.prepare(
      `INSERT INTO bot_actions (group_id, action, status, error, idempotency_key, shadow, ts)
       VALUES (?, ?, 'shadow_blocked', 'shadow_mode', ?, 1, ?)`
    ).run(groupId, `shadow_blocked:${ev.method}`, idempotencyKey, Math.trunc(ev.ts));
  } catch (err) {
    logger.warn(`shadow bot_actions log failed: ${summarizeError(err)}`);
  }
}

export interface BotRuntimeDeps {
  readonly config: BotConfig;
  readonly shadowMode: boolean;
  readonly t3Enabled: boolean;
  readonly db: SqliteDatabase;
  readonly ownsDb: boolean;
  readonly adapter: TransportAdapter;
  readonly ownsAdapter: boolean;
  readonly breaker: CircuitBreaker;
  readonly alerts: AlertManager;
  readonly heavySlot: HeavyTaskSlot;
  readonly gateway: OutboundGateway;
  readonly quotaTracker: DailyQuotaTracker;
  readonly usageSink: SqliteUsageSink;
  readonly llmClient: MagpieLlmClient;
  readonly messagesRepo: MessagesRepo;
  readonly memoryRepo: MemoryRepo;
  readonly mediaRepo: MediaRepo;
  readonly inboxRepo: InboxRepo;
  readonly jobsRepo: SwarmJobsRepo;
  readonly epochManager: EpochManager;
  readonly skillRegistry: SkillRegistry | undefined;
  readonly mcpManager: McpManager;
  readonly webSearchService: WebSearchService;
  readonly renderer: CardRenderer;
  readonly ocrWorker: OcrWorker;
  readonly t1Runner: T1AgentRunner;
  readonly swarmPolicy: SwarmPolicy;
  readonly router: MessageRouter;
  readonly researchWorker: ResearchWorker;
  readonly piRunner: PiRunner;
  readonly reconciler: SwarmReconciler;
  readonly compactor: GroupCompactor;
  readonly dreamer: NightlyDreamer;
  readonly control: BotControlPort;
  readonly pluginRegistry: PluginRegistry;
  readonly aliasMatcher: AliasMatcher;
  readonly proactiveController: ProactiveController;
  readonly dispatcher: InboxDispatcher;
  readonly poller: DriverPoller;
  readonly jobRegistry: JobRegistry;
  readonly scheduler: DailyScheduler;
  readonly logger: RuntimeLogger;
  readonly clockSec: () => number;
  readonly externalPluginsDir: string | undefined;
  readonly idleCompactPollMs: number | undefined;
}

/**
 * Full v2 runtime container wiring storage, driver, gateway, LLM, MCP, rendering,
 * compaction, dreaming, 4-lane dispatcher, reconciler, and daily scheduler.
 *
 * Shadow mode physically wraps the driver in `ShadowDriverAdapter`, forces
 * `CardRenderer` to `satori` (zero Playwright), marks LLM usage as `shadow = 1`,
 * skips T2/T3 in `InboxDispatcher`, and refuses to start `SwarmReconciler` or
 * `DailyScheduler`.
 */
export class BotRuntime {
  public readonly config: BotConfig;
  public readonly shadowMode: boolean;
  public readonly t3Enabled: boolean;
  public readonly db: SqliteDatabase;
  public readonly adapter: TransportAdapter;
  public readonly gateway: OutboundGateway;
  public readonly messagesRepo: MessagesRepo;
  public readonly memoryRepo: MemoryRepo;
  public readonly mediaRepo: MediaRepo;
  public readonly inboxRepo: InboxRepo;
  public readonly jobsRepo: SwarmJobsRepo;
  public readonly epochManager: EpochManager;
  public readonly renderer: CardRenderer;
  public readonly compactor: GroupCompactor;
  public readonly dreamer: NightlyDreamer;
  public readonly control: BotControlPort;
  public readonly pluginRegistry: PluginRegistry;
  public readonly proactiveController: ProactiveController;
  public readonly dispatcher: InboxDispatcher;
  public readonly poller: DriverPoller;
  public readonly reconciler: SwarmReconciler;
  public readonly researchWorker: ResearchWorker;
  public readonly scheduler: DailyScheduler;
  public readonly jobRegistry: JobRegistry;
  public readonly mcpManager: McpManager;
  public readonly ocrWorker: OcrWorker;
  public readonly llmClient: MagpieLlmClient;
  public readonly swarmPolicy: SwarmPolicy;

  private readonly ownsDb: boolean;
  private readonly ownsAdapter: boolean;
  private readonly logger: RuntimeLogger;
  private readonly clockSec: () => number;
  private readonly externalPluginsDir: string | undefined;
  private readonly idleCompactPollMs: number | undefined;

  private started = false;
  private stopPromise: Promise<void> | null = null;
  private idleCompactTimer: NodeJS.Timeout | null = null;
  private idleSweepPromise: Promise<number> | null = null;

  constructor(deps: BotRuntimeDeps) {
    this.config = deps.config;
    this.shadowMode = deps.shadowMode;
    this.t3Enabled = deps.t3Enabled;
    this.db = deps.db;
    this.ownsDb = deps.ownsDb;
    this.adapter = deps.adapter;
    this.ownsAdapter = deps.ownsAdapter;
    this.gateway = deps.gateway;
    this.messagesRepo = deps.messagesRepo;
    this.memoryRepo = deps.memoryRepo;
    this.mediaRepo = deps.mediaRepo;
    this.inboxRepo = deps.inboxRepo;
    this.jobsRepo = deps.jobsRepo;
    this.epochManager = deps.epochManager;
    this.renderer = deps.renderer;
    this.compactor = deps.compactor;
    this.dreamer = deps.dreamer;
    this.control = deps.control;
    this.pluginRegistry = deps.pluginRegistry;
    this.proactiveController = deps.proactiveController;
    this.dispatcher = deps.dispatcher;
    this.poller = deps.poller;
    this.reconciler = deps.reconciler;
    this.researchWorker = deps.researchWorker;
    this.scheduler = deps.scheduler;
    this.jobRegistry = deps.jobRegistry;
    this.mcpManager = deps.mcpManager;
    this.ocrWorker = deps.ocrWorker;
    this.llmClient = deps.llmClient;
    this.swarmPolicy = deps.swarmPolicy;
    this.logger = deps.logger;
    this.clockSec = deps.clockSec;
    this.externalPluginsDir = deps.externalPluginsDir;
    this.idleCompactPollMs = deps.idleCompactPollMs;
  }

  private buildPluginContext(): PluginContext {
    return {
      config: this.config,
      adapter: this.adapter,
      gateway: this.gateway,
      messagesRepo: this.messagesRepo,
      memoryRepo: this.memoryRepo,
      renderer: this.renderer,
      control: this.control,
      registry: this.pluginRegistry,
      nowSec: this.clockSec
    };
  }

  public async start(): Promise<void> {
    if (this.started) {
      return;
    }
    this.started = true;
    this.stopPromise = null;

    if (this.externalPluginsDir !== undefined && existsSync(this.externalPluginsDir)) {
      const external = await loadPluginsFromDir(this.externalPluginsDir);
      for (const manifest of external) {
        this.pluginRegistry.register(manifest);
      }
    }

    try {
      const health = await this.adapter.health();
      if (!health.ok || health.loginState !== "logged_in") {
        this.logger.warn(
          `driver health probe warning: ok=${String(health.ok)} loginState=${health.loginState} wechatRunning=${String(health.wechatRunning)}`
        );
      }
    } catch (err) {
      this.logger.warn(`driver health probe failed: ${summarizeError(err)}`);
    }

    if (!this.shadowMode && this.config.driver.apply_settings_on_start) {
      try {
        const applied = await this.adapter.applySettings();
        if (!applied.ok) {
          this.logger.warn(`driver applySettings returned not ok: ${applied.reason ?? "unknown"}`);
        }
      } catch (err) {
        this.logger.warn(`driver applySettings failed: ${summarizeError(err)}`);
      }
    }

    try {
      const backfilled = await this.mediaRepo.backfillFromMessages();
      if (backfilled > 0) {
        this.logger.info(`media backfill registered ${backfilled} legacy message(s)`);
      }
    } catch (err) {
      this.logger.warn(`media backfill failed: ${summarizeError(err)}`);
    }

    await this.pluginRegistry.setupAll(this.buildPluginContext());
    this.dispatcher.start();
    this.poller.start();

    if (!this.shadowMode) {
      if (this.t3Enabled) {
        this.reconciler.start();
      }
      this.scheduler.start();
      if (this.config.context.idle_compact_enabled) {
        const intervalMs =
          this.idleCompactPollMs ?? this.config.context.idle_compact_poll_sec * 1000;
        this.idleCompactTimer = setInterval(() => {
          if (this.idleSweepPromise !== null) {
            return;
          }
          this.idleSweepPromise = this.runIdleCompactionSweep()
            .catch((err: unknown) => {
              this.logger.warn(`idle_compact sweep failed: ${summarizeError(err)}`);
              return 0;
            })
            .finally(() => {
              this.idleSweepPromise = null;
            });
        }, intervalMs);
        this.idleCompactTimer.unref();
      }
    } else {
      this.logger.info("BotRuntime started in shadow mode (scheduler, reconciler, T2/T3, Playwright disabled)");
    }
  }

  public async runIdleCompactionSweep(): Promise<number> {
    if (!this.started || this.shadowMode || !this.config.context.idle_compact_enabled) {
      return 0;
    }
    let rotated = 0;
    const epochs = this.epochManager.listActiveEpochs();
    for (const epoch of epochs) {
      if (!this.started || this.shadowMode) {
        break;
      }
      const nowSec = this.clockSec();
      if (
        !this.dispatcher.isGroupIdle(epoch.groupId) ||
        !this.epochManager.shouldIdleCompact(epoch, nowSec)
      ) {
        continue;
      }
      try {
        const res = await this.compactor.compactEpochIfNeeded(epoch.groupId, {
          nowSec,
          reason: "idle",
          isGroupIdle: (gid) => this.dispatcher.isGroupIdle(gid)
        });
        if (res.compacted) {
          rotated += 1;
          this.logger.info(
            `idle_compact rotated oldEpoch=${epoch.id} newEpoch=${res.newEpochId ?? 0} kept=${res.keptMessages ?? 0} summaryId=${res.summaryId ?? 0}`
          );
        }
      } catch (err) {
        this.logger.warn(`idle_compact failed epoch=${epoch.id}: ${summarizeError(err)}`);
      }
    }
    return rotated;
  }

  public async stop(): Promise<void> {
    if (this.stopPromise !== null) {
      return this.stopPromise;
    }
    this.stopPromise = this.runStop();
    return this.stopPromise;
  }

  private async runStop(): Promise<void> {
    this.started = false;
    const step = async (label: string, fn: () => Promise<void> | void): Promise<void> => {
      try {
        await fn();
      } catch (err) {
        this.logger.warn(`shutdown step '${label}' failed: ${summarizeError(err)}`);
      }
    };

    await step("poller.stop", () => this.poller.stop());
    await step("idleCompact.stop", async () => {
      if (this.idleCompactTimer !== null) {
        clearInterval(this.idleCompactTimer);
        this.idleCompactTimer = null;
      }
      if (this.idleSweepPromise !== null) {
        await this.idleSweepPromise;
      }
    });
    await step("scheduler.stop", () => this.scheduler.stop());
    await step("reconciler.stop", () => this.reconciler.stop());
    await step("researchWorker.stop", () => this.researchWorker.stop());
    await step("dispatcher.stop", () => this.dispatcher.stop());
    await step("ocrWorker.awaitIdle", () => this.ocrWorker.awaitIdle());
    await step("mcpManager.closeAll", () => this.mcpManager.closeAll());
    await step("pluginRegistry.closeAll", () => this.pluginRegistry.closeAll());
    if (this.ownsAdapter) {
      await step("adapter.close", () => this.adapter.close());
    }
    if (this.ownsDb) {
      await step("db.close", () => {
        this.db.close();
      });
    }
  }
}

function loadDefaultSkillRegistry(
  overrides: BotRuntimeOverrides,
  logger: RuntimeLogger
): SkillRegistry | undefined {
  const defaultSkillsDir = resolve(
    dirname(fileURLToPath(import.meta.url)),
    "..",
    "skills"
  );
  const targetDir = overrides.skillsDir ?? defaultSkillsDir;
  if (!existsSync(targetDir)) {
    return undefined;
  }
  try {
    return new SkillRegistry(targetDir).load();
  } catch (err) {
    logger.warn(`skill registry load failed (${targetDir}): ${summarizeError(err)}`);
    return undefined;
  }
}

export function createBotRuntime(
  config: BotConfig,
  overrides: BotRuntimeOverrides = {}
): BotRuntime {
  const startup = evaluateStartupGuards(config);
  const logger = overrides.logger ?? defaultLogger;
  for (const warning of startup.warnings) {
    logger.warn(warning);
  }

  const shadowMode = config.driver.mode === "shadow";
  const clockSec = overrides.clockSec ?? (() => Math.floor(Date.now() / 1000));
  const clockMs = overrides.clockMs ?? (() => Math.trunc(clockSec() * 1000));

  const ownsDb = overrides.db === undefined;
  const db = overrides.db ?? openDatabase(config.storage.db_path);

  const ownsAdapter = overrides.adapter === undefined;
  const rawAdapter =
    overrides.adapter ??
    new UnixDriverAdapter({
      socketPath: config.driver.socket_path,
      pollWaitMs: config.driver.poll_wait_ms
    });

  const adapter: TransportAdapter = shadowMode
    ? new ShadowDriverAdapter(rawAdapter, {
        now: () => Math.trunc(clockSec()),
        blockUiProbes: true,
        onBlocked: (ev) => recordShadowBlockedAction(db, ev, logger)
      })
    : rawAdapter;

  const breaker = new CircuitBreaker({
    failureThreshold: config.limits.breaker_failures,
    cooldownSec: config.limits.breaker_cooldown_sec,
    clock: clockSec
  });
  const webhookUrl = process.env[config.alerts.webhook_url_env] ?? null;
  const alerts = new AlertManager({
    webhookUrl,
    throttleSec: config.alerts.throttle_sec,
    clock: clockSec,
    logger
  });
  const heavySlot = new HeavyTaskSlot({
    piMemAvailableMinMb: config.swarm.memAvailableMinMb,
    playwrightMemAvailableMinMb: config.swarm.playwrightMemAvailableMinMb,
    readMemAvailableMb: overrides.readMemAvailableMb,
    clock: clockSec
  });
  const gateway = new OutboundGateway(adapter, config, {
    alerts,
    breaker,
    clock: clockSec,
    wallClock: clockSec,
    sleeper: overrides.sleeper,
    rng: overrides.rng,
    logger
  });

  const quotaTracker = new DailyQuotaTracker(config.llm.daily_call_cap, {
    tz: config.limits.timezone,
    clock: clockMs
  });
  const usageSink = new SqliteUsageSink(db);
  const llmClient = new MagpieLlmClient({
    config,
    role: shadowMode ? "shadow" : "live",
    shadow: shadowMode,
    apiKey: overrides.apiKey,
    fetchFn: overrides.fetchFn,
    usageSink,
    quotaTracker,
    clock: clockMs,
    tz: config.limits.timezone
  });

  const messagesRepo = new MessagesRepo(db);
  const memoryRepo = new MemoryRepo(db);
  const mediaRepo = new MediaRepo(db);
  const inboxRepo = new InboxRepo(db, clockMs);
  const jobsRepo = new SwarmJobsRepo(db);
  const epochManager = new EpochManager(db, {
    maxTokens: config.context.compact_max_tokens,
    maxEntries: config.context.compact_max_entries,
    maxAgeSec: config.context.compact_max_age_sec,
    idleEnabled: config.context.idle_compact_enabled,
    idleAfterSec: config.context.idle_compact_after_sec,
    idleMinTokens: config.context.idle_compact_min_tokens,
    idleMinNewEntries: config.context.idle_compact_min_new_entries
  });

  const skillRegistry = loadDefaultSkillRegistry(overrides, logger);
  const mcpManager = new McpManager({
    fetchFn: overrides.fetchFn,
    logger
  });
  const webSearchService = new WebSearchService({
    config,
    fetchFn: overrides.fetchFn,
    clockSec,
    mcpManager,
    logger
  });

  const effectiveRenderConfig: BotConfig = shadowMode
    ? { ...config, render: { ...config.render, mode: "satori" } }
    : config;
  const renderer = new CardRenderer({
    config: effectiveRenderConfig,
    heavySlot,
    db,
    browserBin: overrides.browserBin,
    findBrowserFn: overrides.findBrowserFn,
    logger
  });

  const ocrWorker = new OcrWorker({
    llmClient,
    config,
    messagesRepo,
    memoryRepo,
    clockSec,
    logger
  });

  const t1Runner = new T1AgentRunner({
    config,
    db,
    messagesRepo,
    memoryRepo,
    mediaRepo,
    epochManager,
    webSearchService,
    skillRegistry,
    role: shadowMode ? "shadow" : "live",
    shadow: shadowMode,
    fetchFn: overrides.fetchFn,
    usageSink,
    quotaTracker,
    clockMs,
    apiKey: overrides.apiKey
  });

  const swarmPolicy = new SwarmPolicy({
    config,
    memoryRepo,
    jobsRepo,
    quotaTracker,
    shadow: shadowMode
  });
  const router = new MessageRouter({ config, policy: swarmPolicy });

  const researchWorker = new ResearchWorker({
    config,
    jobsRepo,
    t1Runner,
    heavySlot,
    gateway,
    alertManager: alerts,
    slotPollIntervalMs: overrides.researchSlotPollIntervalMs,
    clockSec,
    logger
  });
  const piRunner = new PiRunner({
    config,
    jobsRepo,
    heavySlot,
    usageSink,
    quotaTracker,
    fetchFn: overrides.fetchFn,
    apiKey: overrides.apiKey,
    piBin: overrides.piBin,
    spawnFn: overrides.spawnFn,
    shadow: shadowMode,
    logger: {
      info: (...args: unknown[]) => logger.info(args.map(String).join(" ")),
      warn: (...args: unknown[]) => logger.warn(args.map(String).join(" ")),
      error: (...args: unknown[]) => logger.error(args.map(String).join(" "))
    }
  });
  const reconciler = new SwarmReconciler({
    config,
    jobsRepo,
    policy: swarmPolicy,
    piRunner,
    gateway,
    alertManager: alerts,
    clockSec,
    intervalMs: overrides.reconcilerIntervalMs,
    readArtifact: overrides.readArtifact,
    logger
  });

  const compactor = new GroupCompactor({
    db,
    config,
    llm: llmClient,
    memoryRepo,
    epochManager,
    renderer,
    nowSec: clockSec
  });
  const dreamer = new NightlyDreamer({
    db,
    config,
    llm: llmClient,
    memoryRepo,
    mirrorPath: config.storage.memory_mirror_path,
    logger
  });

  let paused = false;
  const control: BotControlPort = {
    get paused(): boolean {
      return paused;
    },
    set paused(value: boolean) {
      paused = value;
    },
    setPaused(value: boolean): void {
      paused = value;
    },
    getAvatarSig(groupId: string, displayName: string): string {
      return ocrWorker.getAvatarSig(groupId, displayName);
    }
  };

  const proactiveController = new ProactiveController({ db, config });
  const pluginRegistry = new PluginRegistry();
  const builtins = createAllBuiltinPlugins({
    changelogPath: overrides.changelogPath,
    compactor,
    dreamer: shadowMode ? undefined : dreamer,
    swarmPolicy,
    jobsRepo,
    proactiveController,
    onCancelRunningSwarm: (jobId) => reconciler.cancelRunning(jobId)
  });
  for (const plugin of builtins) {
    pluginRegistry.register(plugin);
  }

  const aliasMatcher = new AliasMatcher({
    cooldownSec: config.alias.cooldown_sec,
    clockSec
  });

  const dispatcher = new InboxDispatcher({
    config,
    adapter,
    gateway,
    messagesRepo,
    memoryRepo,
    mediaRepo,
    inboxRepo,
    ocrWorker,
    registry: pluginRegistry,
    router,
    policy: swarmPolicy,
    jobsRepo,
    t1Runner,
    researchWorker,
    reconciler,
    aliasMatcher,
    control,
    proactiveController,
    renderer,
    compactor,
    shadowMode,
    nowSec: clockSec,
    pollIntervalMs: overrides.inboxPollIntervalMs,
    logger
  });

  const poller = new DriverPoller({
    adapter,
    inboxRepo,
    pollWaitMs: config.driver.poll_wait_ms,
    idleDelayMs: overrides.pollerIdleDelayMs,
    onEventsEnqueued: () => {
      void dispatcher.drainPendingOnce();
    },
    onRiskAlerts: (riskAlerts) => {
      void gateway.handleRiskAlerts(riskAlerts);
    },
    onPollFailure: (error) => {
      const detail = error instanceof Error ? error.message : String(error);
      void gateway.recordPollFailure(detail);
    },
    onPollRecovered: () => {
      gateway.notePollHealthy();
    }
  });

  const jobRegistry = new JobRegistry()
    .register(
      createDailyCompactJob((params) =>
        compactor.buildCompactCard({
          groupId: params.groupId,
          groupName: params.groupName,
          startTs: params.startTs,
          endTs: params.endTs,
          nowSec: params.nowSec,
          titleLabel: params.titleLabel,
          useCache: params.useCache
        })
      )
    )
    .register(
      createDailyTokenJob(async ({ groupId, runDate, tzName, nowSec, scheduleTime }) => {
        const summary = await buildDailyUsageReport(runDate, {
          config,
          db,
          tzName,
          nowSec,
          fetchFn: overrides.usageFetchFn,
          discoverAuthUrlFn: overrides.discoverAuthUrlFn
        });
        if (summary.calls === 0) {
          return null;
        }
        const payload = summary.toCardPayload(config.bot.name, scheduleTime);
        return renderer.render("token_daily", payload, {
          groupId,
          userKey: "scheduler"
        });
      })
    )
    .register(
      createNightlyDreamJob(async ({ groupId, runDate, nowSec }) => {
        const res = await dreamer.runDream(groupId, nowSec, { runDate });
        if (res.mirrorWarning) {
          logger.warn(
            `nightly_dream mirror warning group=${groupId} date=${runDate}: ${res.mirrorWarning}`
          );
        }
        if (res.skipped) {
          return "skipped_empty";
        }
        return res.ok ? "completed" : "retry";
      })
    );

  const scheduler = new DailyScheduler({
    db,
    config,
    gateway,
    registry: jobRegistry,
    control,
    clockSec,
    tickMs: overrides.schedulerTickMs,
    retryCooldownSec: overrides.schedulerRetryCooldownSec,
    onIdleTick: overrides.onIdleTick,
    logger
  });

  return new BotRuntime({
    config,
    shadowMode,
    t3Enabled: startup.t3Enabled,
    db,
    ownsDb,
    adapter,
    ownsAdapter,
    breaker,
    alerts,
    heavySlot,
    gateway,
    quotaTracker,
    usageSink,
    llmClient,
    messagesRepo,
    memoryRepo,
    mediaRepo,
    inboxRepo,
    jobsRepo,
    epochManager,
    skillRegistry,
    mcpManager,
    webSearchService,
    renderer,
    ocrWorker,
    t1Runner,
    swarmPolicy,
    router,
    researchWorker,
    piRunner,
    reconciler,
    compactor,
    dreamer,
    control,
    pluginRegistry,
    aliasMatcher,
    proactiveController,
    dispatcher,
    poller,
    jobRegistry,
    scheduler,
    logger,
    clockSec,
    externalPluginsDir: overrides.externalPluginsDir,
    idleCompactPollMs: overrides.idleCompactPollMs
  });
}
