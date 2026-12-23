import { readdirSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { pathToFileURL } from "node:url";
import type { PluginLane, PluginManifest } from "./types.js";

const VALID_LANES = new Set<string>(["T0", "T1", "T2", "T3"]);
const TEST_FILE_RE = /\.test\./i;
const DTS_FILE_RE = /\.d\.[cm]?ts$/i;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === "string" && value.trim().length > 0;
}

function formatSource(source?: string): string {
  return source ? ` (${source})` : "";
}

/** Validate a plugin manifest fail-closed before registration. */
export function assertValidPluginManifest(
  value: unknown,
  source?: string
): asserts value is PluginManifest {
  const ctx = formatSource(source);
  if (!isPlainObject(value)) {
    throw new Error(`Invalid plugin manifest${ctx}: expected an object`);
  }
  if (!isNonEmptyString(value.name)) {
    throw new Error(`Invalid plugin manifest${ctx}: 'name' must be a non-empty string`);
  }
  const label = `${value.name}${ctx}`;
  if (!isNonEmptyString(value.command)) {
    throw new Error(`Invalid plugin manifest '${label}': 'command' must be a non-empty string`);
  }
  if (!isNonEmptyString(value.usage)) {
    throw new Error(`Invalid plugin manifest '${label}': 'usage' must be a non-empty string`);
  }
  if (!isNonEmptyString(value.description)) {
    throw new Error(`Invalid plugin manifest '${label}': 'description' must be a non-empty string`);
  }
  if (typeof value.lane !== "string" || !VALID_LANES.has(value.lane as PluginLane)) {
    throw new Error(
      `Invalid plugin manifest '${label}': 'lane' must be one of T0, T1, T2, T3`
    );
  }
  if (typeof value.order !== "number" || !Number.isFinite(value.order)) {
    throw new Error(`Invalid plugin manifest '${label}': 'order' must be a finite number`);
  }
  if (value.adminOnly !== undefined && typeof value.adminOnly !== "boolean") {
    throw new Error(`Invalid plugin manifest '${label}': 'adminOnly' must be a boolean`);
  }
  if (value.showInHelp !== undefined && typeof value.showInHelp !== "boolean") {
    throw new Error(`Invalid plugin manifest '${label}': 'showInHelp' must be a boolean`);
  }
  if (value.reservedAliases !== undefined) {
    if (
      !Array.isArray(value.reservedAliases) ||
      !value.reservedAliases.every((alias) => typeof alias === "string")
    ) {
      throw new Error(
        `Invalid plugin manifest '${label}': 'reservedAliases' must be an array of strings`
      );
    }
  }
  if (typeof value.match !== "function") {
    throw new Error(`Invalid plugin manifest '${label}': 'match' must be a function`);
  }
  if (typeof value.handle !== "function") {
    throw new Error(`Invalid plugin manifest '${label}': 'handle' must be a function`);
  }
  if (value.setup !== undefined && typeof value.setup !== "function") {
    throw new Error(`Invalid plugin manifest '${label}': 'setup' must be a function`);
  }
  if (value.close !== undefined && typeof value.close !== "function") {
    throw new Error(`Invalid plugin manifest '${label}': 'close' must be a function`);
  }
}

function isLoadablePluginFile(fileName: string): boolean {
  if (fileName.startsWith(".")) {
    return false;
  }
  if (TEST_FILE_RE.test(fileName) || DTS_FILE_RE.test(fileName)) {
    return false;
  }
  return fileName.endsWith(".js") || fileName.endsWith(".mjs");
}

function findDirEntryFile(subDirPath: string): string | null {
  for (const candidate of ["index.js", "index.mjs"]) {
    const fullPath = join(subDirPath, candidate);
    try {
      if (statSync(fullPath).isFile()) {
        return fullPath;
      }
    } catch {
      // Candidate does not exist or is unreadable; check next entry filename.
    }
  }
  return null;
}

function discoverPluginEntryFiles(dirPath: string): string[] {
  const absDir = resolve(dirPath);
  const entries = readdirSync(absDir, { withFileTypes: true }).sort((a, b) =>
    a.name.localeCompare(b.name)
  );
  const files: string[] = [];
  for (const entry of entries) {
    if (entry.name.startsWith(".")) {
      continue;
    }
    const fullPath = join(absDir, entry.name);
    if (entry.isDirectory()) {
      const entryFile = findDirEntryFile(fullPath);
      if (entryFile !== null) {
        files.push(entryFile);
      }
      continue;
    }
    if (entry.isFile() && isLoadablePluginFile(entry.name)) {
      files.push(fullPath);
      continue;
    }
    if (entry.isSymbolicLink()) {
      let stats;
      try {
        stats = statSync(fullPath);
      } catch {
        continue;
      }
      if (stats.isDirectory()) {
        const entryFile = findDirEntryFile(fullPath);
        if (entryFile !== null) {
          files.push(entryFile);
        }
      } else if (stats.isFile() && isLoadablePluginFile(entry.name)) {
        files.push(fullPath);
      }
    }
  }
  return files;
}

function extractManifests(mod: Record<string, unknown>, filePath: string): PluginManifest[] {
  const candidates: unknown[] = [];
  const seenRefs = new Set<unknown>();
  let foundAnyExport = false;

  const pushUnique = (item: unknown): void => {
    if (item !== null && typeof item === "object") {
      if (seenRefs.has(item)) {
        return;
      }
      seenRefs.add(item);
    }
    candidates.push(item);
  };

  if ("default" in mod && mod.default !== undefined) {
    foundAnyExport = true;
    if (Array.isArray(mod.default)) {
      for (const item of mod.default) {
        pushUnique(item);
      }
    } else {
      pushUnique(mod.default);
    }
  }

  if ("plugin" in mod && mod.plugin !== undefined) {
    foundAnyExport = true;
    pushUnique(mod.plugin);
  }

  if ("plugins" in mod && mod.plugins !== undefined) {
    foundAnyExport = true;
    if (!Array.isArray(mod.plugins)) {
      throw new Error(`Invalid plugin module (${filePath}): named export 'plugins' must be an array`);
    }
    for (const item of mod.plugins) {
      pushUnique(item);
    }
  }

  if (!foundAnyExport) {
    throw new Error(
      `Invalid plugin module (${filePath}): must export 'default', 'plugin', or 'plugins'`
    );
  }

  const manifests: PluginManifest[] = [];
  for (const candidate of candidates) {
    assertValidPluginManifest(candidate, filePath);
    manifests.push(candidate);
  }
  return manifests;
}

/**
 * Dynamically load plugin manifests from immediate subdirectories (`index.js`/`index.mjs`)
 * and top-level `.js`/`.mjs` files in `dirPath`.
 */
export async function loadPluginsFromDir(dirPath: string): Promise<PluginManifest[]> {
  const entryFiles = discoverPluginEntryFiles(dirPath);
  const loaded: PluginManifest[] = [];
  const seenNames = new Set<string>();

  for (const filePath of entryFiles) {
    const mod = (await import(pathToFileURL(filePath).href)) as Record<string, unknown>;
    const manifests = extractManifests(mod, filePath);
    for (const manifest of manifests) {
      if (seenNames.has(manifest.name)) {
        throw new Error(`Duplicate plugin name '${manifest.name}' loaded from ${filePath}`);
      }
      seenNames.add(manifest.name);
      loaded.push(manifest);
    }
  }

  return loaded.sort((a, b) => {
    if (a.order !== b.order) {
      return a.order - b.order;
    }
    return a.name.localeCompare(b.name);
  });
}
