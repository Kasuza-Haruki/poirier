import { readdirSync, readFileSync, realpathSync, statSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";
import { parse as parseYaml } from "yaml";

export const SKILL_FILE_NAME = "SKILL.md";
export const MAX_SKILL_BYTES = 64 * 1024;
export const SKILL_NAME_RE = /^[a-z0-9][a-z0-9-_]{0,63}$/;

const FRONTMATTER_RE = /^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/;

export interface SkillMetadata {
  readonly name: string;
  readonly description: string;
  readonly relativePath: string;
}

interface SkillEntry extends SkillMetadata {
  readonly absolutePath: string;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toPosixRelative(relPath: string): string {
  return relPath.split(sep).join("/");
}

function assertContainedRealPath(
  rootReal: string,
  candidatePath: string,
  label: string,
  allowRoot = false
): { realPath: string; relativePath: string } {
  let realPath: string;
  try {
    realPath = realpathSync(candidatePath);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Skill path cannot be resolved (${label}): ${detail}`);
  }

  const rel = relative(rootReal, realPath);
  if (
    (!allowRoot && rel === "") ||
    rel === ".." ||
    rel.startsWith(`..${sep}`) ||
    rel.startsWith("../") ||
    rel.startsWith("..\\") ||
    isAbsolute(rel)
  ) {
    throw new Error(`Skill path escapes root directory (${label})`);
  }

  return { realPath, relativePath: toPosixRelative(rel) };
}

function readSkillFileCapped(realPath: string, label: string): string {
  const stats = statSync(realPath);
  if (!stats.isFile()) {
    throw new Error(`Skill path is not a regular file (${label})`);
  }
  if (stats.size > MAX_SKILL_BYTES) {
    throw new Error(
      `Skill file exceeds ${MAX_SKILL_BYTES} byte limit (${label}: ${stats.size} bytes)`
    );
  }
  const buf = readFileSync(realPath);
  if (buf.byteLength > MAX_SKILL_BYTES) {
    throw new Error(
      `Skill file exceeds ${MAX_SKILL_BYTES} byte limit (${label}: ${buf.byteLength} bytes)`
    );
  }
  return buf.toString("utf8");
}

function parseSkillFrontmatter(content: string, label: string): { name: string; description: string } {
  const clean = content.startsWith("\uFEFF") ? content.slice(1) : content;
  const match = FRONTMATTER_RE.exec(clean);
  if (!match || match[1] === undefined) {
    throw new Error(`Skill file missing YAML frontmatter (${label})`);
  }

  let parsed: unknown;
  try {
    parsed = parseYaml(match[1]);
  } catch (error) {
    const detail = error instanceof Error ? error.message : String(error);
    throw new Error(`Invalid YAML frontmatter in skill (${label}): ${detail}`);
  }

  if (!isPlainObject(parsed)) {
    throw new Error(`Skill frontmatter must be a YAML mapping (${label})`);
  }

  const rawName = parsed.name;
  if (typeof rawName !== "string" || !SKILL_NAME_RE.test(rawName)) {
    throw new Error(
      `Invalid skill name in '${label}': must match ${SKILL_NAME_RE.source}`
    );
  }

  const rawDesc = parsed.description;
  if (typeof rawDesc !== "string" || rawDesc.trim().length === 0) {
    throw new Error(`Invalid skill description in '${label}': must be a non-empty string`);
  }

  return {
    name: rawName,
    description: rawDesc.trim()
  };
}

/**
 * Progressive `SKILL.md` registry exposing a byte-stable metadata index for Zone 0
 * prompts and strictly contained, size-capped on-demand reads.
 */
export class SkillRegistry {
  readonly skillsDir: string;
  private rootReal: string | null = null;
  private skills = new Map<string, SkillEntry>();

  constructor(skillsDir: string) {
    this.skillsDir = resolve(skillsDir);
  }

  load(): this {
    const rootReal = realpathSync(this.skillsDir);
    const rootStats = statSync(rootReal);
    if (!rootStats.isDirectory()) {
      throw new Error(`Skills path is not a directory: ${this.skillsDir}`);
    }

    const nextSkills = new Map<string, SkillEntry>();
    const visitedDirs = new Set<string>();

    const walk = (dirPath: string): void => {
      const { realPath: currentDirReal } = assertContainedRealPath(
        rootReal,
        dirPath,
        dirPath,
        true
      );
      if (visitedDirs.has(currentDirReal)) {
        return;
      }
      visitedDirs.add(currentDirReal);

      const entries = readdirSync(currentDirReal, { withFileTypes: true }).sort((a, b) =>
        a.name.localeCompare(b.name)
      );

      for (const entry of entries) {
        if (entry.name.startsWith(".")) {
          continue;
        }
        const childPath = join(currentDirReal, entry.name);
        if (entry.isDirectory()) {
          walk(childPath);
          continue;
        }
        if (entry.isSymbolicLink()) {
          const { realPath: targetReal } = assertContainedRealPath(
            rootReal,
            childPath,
            childPath,
            false
          );
          const targetStats = statSync(targetReal);
          if (targetStats.isDirectory()) {
            walk(targetReal);
            continue;
          }
          if (entry.name === SKILL_FILE_NAME && targetStats.isFile()) {
            registerSkillFile(childPath);
          }
          continue;
        }
        if (entry.isFile() && entry.name === SKILL_FILE_NAME) {
          registerSkillFile(childPath);
        }
      }
    };

    const registerSkillFile = (candidatePath: string): void => {
      const { realPath, relativePath } = assertContainedRealPath(
        rootReal,
        candidatePath,
        candidatePath,
        false
      );
      const content = readSkillFileCapped(realPath, relativePath);
      const meta = parseSkillFrontmatter(content, relativePath);
      if (nextSkills.has(meta.name)) {
        throw new Error(`Duplicate skill name '${meta.name}' in ${relativePath}`);
      }
      nextSkills.set(meta.name, {
        name: meta.name,
        description: meta.description,
        relativePath,
        absolutePath: candidatePath
      });
    };

    walk(rootReal);
    this.rootReal = rootReal;
    this.skills = nextSkills;
    return this;
  }

  reload(): this {
    return this.load();
  }

  listSkills(): SkillMetadata[] {
    return [...this.skills.values()]
      .sort((a, b) => a.name.localeCompare(b.name))
      .map(({ name, description, relativePath }) => ({
        name,
        description,
        relativePath
      }));
  }

  buildIndexPrompt(): string {
    const items = this.listSkills();
    if (items.length === 0) {
      return "";
    }
    const lines = items.map((item) => {
      const compactDesc = item.description.replace(/\s+/g, " ").trim();
      return `- ${item.name} (${item.relativePath}): ${compactDesc}`;
    });
    return ["可用技能索引（按需读取全文，勿臆测未读内容）：", ...lines].join("\n");
  }

  readSkill(name: string): string {
    if (
      typeof name !== "string" ||
      name.includes("..") ||
      name.includes("/") ||
      name.includes("\\") ||
      !SKILL_NAME_RE.test(name)
    ) {
      throw new Error(`Invalid skill name: '${String(name)}'`);
    }

    const entry = this.skills.get(name);
    if (!entry) {
      throw new Error(`Unknown skill: '${name}'`);
    }

    const rootReal = this.rootReal ?? realpathSync(this.skillsDir);
    const { realPath, relativePath } = assertContainedRealPath(
      rootReal,
      entry.absolutePath,
      name,
      false
    );
    const content = readSkillFileCapped(realPath, relativePath);
    const parsed = parseSkillFrontmatter(content, relativePath);
    if (parsed.name !== name) {
      throw new Error(
        `Skill name mismatch for '${name}' in ${relativePath}: found '${parsed.name}'`
      );
    }
    return content;
  }
}
