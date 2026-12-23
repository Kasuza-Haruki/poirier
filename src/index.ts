#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { type BotConfig, ConfigError, evaluateStartupGuards, loadConfig } from "./config.js";
import { createBotRuntime } from "./runtime.js";

const DEFAULT_CONFIG_PATH = "config.yaml";

export interface CliArgs {
  configPath: string;
  checkConfig: boolean;
  run: boolean;
  showVersion: boolean;
  showHelp: boolean;
}

export interface CliIo {
  stdout?: ((line: string) => void) | undefined;
  stderr?: ((line: string) => void) | undefined;
}

export interface BotRuntimeLike {
  start(): Promise<void>;
  stop(): Promise<void>;
}

export interface RunMainOptions extends CliIo {
  createRuntime?: ((config: BotConfig) => BotRuntimeLike | Promise<BotRuntimeLike>) | undefined;
  signal?: AbortSignal | undefined;
}

export function readPackageVersion(): string {
  const moduleDir = dirname(fileURLToPath(import.meta.url));
  const pkgPath = resolve(moduleDir, "..", "package.json");
  const raw = readFileSync(pkgPath, "utf8");
  const parsed = JSON.parse(raw) as { version?: unknown };
  if (typeof parsed.version !== "string" || parsed.version.length === 0) {
    throw new Error(`Invalid package version in ${pkgPath}`);
  }
  return parsed.version;
}

export function parseCliArgs(argv: readonly string[]): CliArgs {
  let configPath = DEFAULT_CONFIG_PATH;
  let checkConfig = false;
  let run = false;
  let showVersion = false;
  let showHelp = false;

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === undefined || arg === "--") {
      continue;
    }
    if (arg === "--config") {
      const value = argv[i + 1];
      if (value === undefined || value.startsWith("--")) {
        throw new ConfigError("Missing value for --config");
      }
      configPath = value;
      i += 1;
      continue;
    }
    if (arg.startsWith("--config=")) {
      const value = arg.slice("--config=".length);
      if (value.length === 0) {
        throw new ConfigError("Missing value for --config=");
      }
      configPath = value;
      continue;
    }
    if (arg === "--check-config") {
      checkConfig = true;
      continue;
    }
    if (arg === "--run") {
      run = true;
      continue;
    }
    if (arg === "--version" || arg === "-v") {
      showVersion = true;
      continue;
    }
    if (arg === "--help" || arg === "-h") {
      showHelp = true;
      continue;
    }
    throw new ConfigError(`Unknown CLI argument: ${arg}`);
  }

  return { configPath, checkConfig, run, showVersion, showHelp };
}

function printHelp(writeOut: (line: string) => void): void {
  writeOut("Usage: wechat-group-bot [--config <path>] [--check-config] [--run] [--version] [--help]");
}

export function runCli(argv: readonly string[], io: CliIo = {}): number {
  const stdout = io.stdout ?? ((line: string) => process.stdout.write(`${line}\n`));
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  try {
    const args = parseCliArgs(argv);
    if (args.showHelp) {
      printHelp(stdout);
      return 0;
    }
    if (args.showVersion) {
      stdout(readPackageVersion());
      return 0;
    }

    const config = loadConfig(args.configPath);
    const startup = evaluateStartupGuards(config);

    for (const warning of startup.warnings) {
      stderr(`WARNING: ${warning}`);
    }

    if (args.checkConfig) {
      stdout(
        JSON.stringify({
          ok: true,
          configPath: resolve(args.configPath),
          driverMode: config.driver.mode,
          t3Enabled: startup.t3Enabled,
          ownerCommandsEnabled: startup.ownerCommandsEnabled,
          thinking: config.llm.thinking,
          nightlyDreamTime: config.schedule.nightly_dream.time,
          warnings: startup.warnings
        })
      );
      return 0;
    }

    stderr("Use runMain() or invoke the CLI entrypoint directly with --run to start the runtime.");
    return 1;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`ERROR: ${message}`);
    return 1;
  }
}

export async function runMain(argv: readonly string[], io: RunMainOptions = {}): Promise<number> {
  const stderr = io.stderr ?? ((line: string) => process.stderr.write(`${line}\n`));

  let args: CliArgs;
  try {
    args = parseCliArgs(argv);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`ERROR: ${message}`);
    return 1;
  }

  if (args.showHelp || args.showVersion || args.checkConfig || !args.run) {
    return runCli(argv, io);
  }

  let runtime: BotRuntimeLike | null = null;
  let keepAlive: ReturnType<typeof setInterval> | null = null;
  let onSigInt: (() => void) | null = null;
  let onSigTerm: (() => void) | null = null;
  let onAbort: (() => void) | null = null;

  const clearKeepAlive = (): void => {
    if (keepAlive !== null) {
      clearInterval(keepAlive);
      keepAlive = null;
    }
  };

  try {
    const config = loadConfig(args.configPath);
    const startup = evaluateStartupGuards(config);
    for (const warning of startup.warnings) {
      stderr(`WARNING: ${warning}`);
    }

    runtime = await (io.createRuntime
      ? io.createRuntime(config)
      : createBotRuntime(config));

    let shutdownResolved = false;
    const shutdown = new Promise<void>((resolveShutdown) => {
      const trigger = (): void => {
        clearKeepAlive();
        if (!shutdownResolved) {
          shutdownResolved = true;
          resolveShutdown();
        }
      };

      onSigInt = trigger;
      onSigTerm = trigger;
      process.once("SIGINT", trigger);
      process.once("SIGTERM", trigger);

      if (io.signal !== undefined) {
        if (io.signal.aborted) {
          trigger();
        } else {
          onAbort = trigger;
          io.signal.addEventListener("abort", trigger, { once: true });
        }
      }
    });

    if (!shutdownResolved) {
      // Keep Node's event loop alive because poller and dispatcher timers are unref'd.
      keepAlive = setInterval(() => {}, 60_000);
    }
    await runtime.start();
    await shutdown;
    return 0;
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    stderr(`ERROR: ${message}`);
    return 1;
  } finally {
    clearKeepAlive();
    if (onSigInt !== null) {
      process.removeListener("SIGINT", onSigInt);
    }
    if (onSigTerm !== null) {
      process.removeListener("SIGTERM", onSigTerm);
    }
    if (onAbort !== null && io.signal !== undefined) {
      io.signal.removeEventListener("abort", onAbort);
    }
    if (runtime !== null) {
      try {
        await runtime.stop();
      } catch (stopErr) {
        const detail = stopErr instanceof Error ? stopErr.message : String(stopErr);
        stderr(`ERROR: shutdown failed: ${detail}`);
      }
    }
  }
}

function isDirectEntrypoint(): boolean {
  const entry = process.argv[1];
  if (entry === undefined) {
    return false;
  }
  return resolve(entry) === fileURLToPath(import.meta.url);
}

if (isDirectEntrypoint()) {
  void runMain(process.argv.slice(2)).then((code) => {
    process.exitCode = code;
  });
}
