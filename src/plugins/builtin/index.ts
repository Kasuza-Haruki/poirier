/**
 * Built-in deterministic T0 plugins covering all 11 core commands.
 */

import type { GroupCompactor } from "../../memory/compactor.js";
import type { NightlyDreamer } from "../../memory/dreamer.js";
import type { ProactiveController } from "../../router/proactive.js";
import type { SwarmPolicy } from "../../router/policy.js";
import type { SwarmJobsRepo } from "../../store/jobs-repo.js";
import type { PluginManifest } from "../types.js";
import { createAdminPlugin } from "./admin.js";
import { createAliasPlugin } from "./alias.js";
import { createChangelogPlugin } from "./changelog.js";
import { createCompactPlugin } from "./compact-cmd.js";
import { createDreamPlugin } from "./dream-cmd.js";
import { createForkPlugin, createForkRankPlugin } from "./fork.js";
import { createHelpPlugin } from "./help.js";
import { createMemoryPlugin } from "./memory.js";
import { createProactiveControlPlugin } from "./proactive-control.js";
import { createSwarmControlPlugin } from "./swarm-cmd.js";

export { createAdminPlugin } from "./admin.js";
export {
  AliasMatcher,
  type AliasMatch,
  type AliasMatcherOptions,
  createAliasPlugin,
  normalizeAlias,
  STOPWORDS,
  validateAlias
} from "./alias.js";
export {
  type ChangelogVersion,
  createChangelogPlugin,
  DEFAULT_CHANGELOG_PATH,
  loadChangelogVersions
} from "./changelog.js";
export { createCompactPlugin, runCompactCommand } from "./compact-cmd.js";
export { createDreamPlugin } from "./dream-cmd.js";
export {
  createForkPlugin,
  createForkRankPlugin,
  MAX_REASON_CHARS,
  type ParsedX,
  parseXCommand
} from "./fork.js";
export {
  buildHelpPayload,
  createHelpPlugin,
  type HelpPayload,
  type HelpPayloadItem
} from "./help.js";
export {
  createMemoryPlugin,
  MEMORY_MAX_LEN,
  MEMORY_MAX_PER_GROUP
} from "./memory.js";
export { OWNER_ONLY_REPLY, verifyOwner } from "./owner.js";
export {
  createProactiveControlPlugin,
  type ProactiveControlPluginDeps
} from "./proactive-control.js";
export { containsSensitive, SENSITIVE_KEYWORDS } from "./sensitive.js";
export {
  createSwarmControlPlugin,
  type SwarmControlPluginDeps
} from "./swarm-cmd.js";

export interface BuiltinT0PluginsOptions {
  changelogPath?: string | undefined;
}

export interface AllBuiltinPluginsOptions extends BuiltinT0PluginsOptions {
  compactor?: Pick<GroupCompactor, "buildCompactCard"> | undefined;
  dreamer?: NightlyDreamer | undefined;
  swarmPolicy?: SwarmPolicy | undefined;
  jobsRepo?: SwarmJobsRepo | undefined;
  proactiveController?: ProactiveController | undefined;
  onCancelRunningSwarm?: ((jobId: string) => void | boolean) | undefined;
}

export function createBuiltinT0Plugins(options: BuiltinT0PluginsOptions = {}): PluginManifest[] {
  return [
    createAdminPlugin(),
    createMemoryPlugin(),
    createForkPlugin(),
    createForkRankPlugin(),
    createChangelogPlugin(options.changelogPath),
    createHelpPlugin(),
    createAliasPlugin()
  ];
}

/**
 * Registers the core 7 built-in T0 plugins plus `/compact` (T2 metadata so `/help` lists it),
 * owner-only `/dream` (when `dreamer` is provided), and owner-only `/swarm` control
 * (when both `swarmPolicy` and `jobsRepo` are provided).
 */
export function createAllBuiltinPlugins(options: AllBuiltinPluginsOptions = {}): PluginManifest[] {
  const plugins: PluginManifest[] = [
    ...createBuiltinT0Plugins({ changelogPath: options.changelogPath }),
    createCompactPlugin(options.compactor)
  ];
  if (options.dreamer !== undefined) {
    plugins.push(createDreamPlugin(options.dreamer));
  }
  if (options.swarmPolicy !== undefined && options.jobsRepo !== undefined) {
    plugins.push(
      createSwarmControlPlugin({
        jobsRepo: options.jobsRepo,
        policy: options.swarmPolicy,
        onCancelRunning: options.onCancelRunningSwarm
      })
    );
  }
  if (options.proactiveController !== undefined) {
    plugins.push(
      createProactiveControlPlugin({ proactiveController: options.proactiveController })
    );
  }
  return plugins;
}
