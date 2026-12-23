const ZERO_WIDTH_RE = /[\u200b\u200c\u200d\ufeff]/g;
const KEEP_ALNUM_CJK_RE = /[^a-zA-Z0-9\u4e00-\u9fff]+/g;
const MEMBER_LINE_RE = /^成员\[([^\]]+)\]([：:]\s*)(.+)$/;
const CLAUSE_PREFIX_RE = /^(微信名|全名|外号)(\s*[：:]?\s*)(.*)$/;
const PAREN_NOTE_RE = /（[^）]*）|\([^)]*\)/g;
const NAME_SPLIT_RE = /[、/，,]+/;

const DOT_EQUIV = new Set<string>([".", "。", "·", "・", "•", "．"]);

export function getDotEquivalents(): readonly string[] {
  return [...DOT_EQUIV];
}

export function isDotEquivalent(value: string): boolean {
  return DOT_EQUIV.has(value);
}

/** Remove invisible zero-width characters and trim outer whitespace. */
export function stripZeroWidth(value: string): string {
  return (value || "").replace(ZERO_WIDTH_RE, "").trim();
}

function stripSymbols(value: string): string {
  return stripZeroWidth(value).replace(KEEP_ALNUM_CJK_RE, "").toLowerCase();
}

function splitTopLevelCommas(text: string): Array<[string, string]> {
  const parts: Array<[string, string]> = [];
  let depth = 0;
  let start = 0;
  const n = text.length;
  for (let i = 0; i < n; i += 1) {
    const ch = text[i];
    if (ch === "(" || ch === "（") {
      depth += 1;
    } else if ((ch === ")" || ch === "）") && depth > 0) {
      depth -= 1;
    } else if (depth === 0 && (ch === "，" || ch === ",")) {
      let sepEnd = i + 1;
      while (sepEnd < n && (text[sepEnd] === " " || text[sepEnd] === "\t")) {
        sepEnd += 1;
      }
      parts.push([text.slice(start, i), text.slice(i, sepEnd)]);
      start = sepEnd;
      i = sepEnd - 1;
    }
  }
  if (start < n) {
    parts.push([text.slice(start), ""]);
  }
  return parts;
}

function splitNames(raw: string): string[] {
  const withoutNotes = (raw || "").replace(PAREN_NOTE_RE, "");
  const names: string[] = [];
  for (const piece of withoutNotes.split(NAME_SPLIT_RE)) {
    const cleaned = stripZeroWidth(piece);
    if (cleaned) {
      names.push(cleaned);
    }
  }
  return names;
}

function appendUniqueCaseInsensitive(list: string[], candidate: string): void {
  const cleaned = stripZeroWidth(candidate);
  if (!cleaned) {
    return;
  }
  const low = cleaned.toLowerCase();
  if (!list.some((existing) => stripZeroWidth(existing).toLowerCase() === low)) {
    list.push(cleaned);
  }
}

export interface MemberEntry {
  memoryId: number;
  canonical: string;
  wechatNames: string[];
  realName: string;
  aliases: string[];
  hasSymbolHint: boolean;
}

export interface ParsedMemberMemory {
  canonical: string;
  wechatNames: string[];
  realName: string;
  aliases: string[];
  hasSymbolHint: boolean;
}

export interface RosterMemoryInput {
  id?: number | undefined;
  content: string;
}

export interface StructuredRosterItem {
  id: number;
  content: string;
  kind?: string | undefined;
  entityKey?: string | null | undefined;
  wechatNames?: readonly string[] | undefined;
  realName?: string | undefined;
  aliases?: readonly string[] | undefined;
  hasSymbolHint?: boolean | undefined;
}

export interface StructuredRosterAlias {
  memoryItemId?: number | null | undefined;
  canonical: string;
  alias: string;
  aliasKind: string;
}

export function parseMemberMemoryLine(content: string): ParsedMemberMemory | null {
  const cleaned = stripZeroWidth(content);
  const match = MEMBER_LINE_RE.exec(cleaned);
  if (match === null) {
    return null;
  }
  const canonical = stripZeroWidth(match[1] ?? "");
  if (!canonical) {
    return null;
  }
  const body = match[3] ?? "";
  const wechatNames: string[] = [];
  let realName = "";
  const aliases: string[] = [];
  let hasSymbolHint = false;

  for (const [rawSeg] of splitTopLevelCommas(body)) {
    const seg = stripZeroWidth(rawSeg);
    if (!seg) {
      continue;
    }
    const pm = CLAUSE_PREFIX_RE.exec(seg);
    if (pm === null) {
      continue;
    }
    const key = pm[1] ?? "";
    const value = pm[3] ?? "";
    if (key === "微信名") {
      if (value.includes("符号")) {
        hasSymbolHint = true;
      }
      for (const name of splitNames(value)) {
        appendUniqueCaseInsensitive(wechatNames, name);
      }
    } else if (key === "全名") {
      const cleanedReal = stripZeroWidth(value.replace(PAREN_NOTE_RE, ""));
      if (cleanedReal) {
        realName = cleanedReal;
      }
    } else if (key === "外号") {
      for (const alias of splitNames(value)) {
        appendUniqueCaseInsensitive(aliases, alias);
      }
    }
  }

  return {
    canonical,
    wechatNames,
    realName,
    aliases,
    hasSymbolHint
  };
}

/**
 * Deterministic 5-tier member resolver built from structured `成员[外号]：...`
 * memory lines and/or structured `memory_items` + `memory_aliases` rows.
 */
export class MemberRoster {
  public readonly entries: MemberEntry[];

  constructor(entries: readonly MemberEntry[]) {
    this.entries = entries.map((entry) => ({
      memoryId: entry.memoryId,
      canonical: entry.canonical,
      wechatNames: [...entry.wechatNames],
      realName: entry.realName,
      aliases: [...entry.aliases],
      hasSymbolHint: entry.hasSymbolHint
    }));
  }

  public static fromMemories(memories: readonly RosterMemoryInput[]): MemberRoster {
    const entries: MemberEntry[] = [];
    for (const mem of memories) {
      const parsed = parseMemberMemoryLine(mem.content);
      if (parsed === null) {
        continue;
      }
      entries.push({
        memoryId: Math.trunc(mem.id ?? 0),
        canonical: parsed.canonical,
        wechatNames: parsed.wechatNames,
        realName: parsed.realName,
        aliases: parsed.aliases,
        hasSymbolHint: parsed.hasSymbolHint
      });
    }
    return new MemberRoster(entries);
  }

  public static fromStructured(
    items: readonly StructuredRosterItem[],
    aliasRows: readonly StructuredRosterAlias[] = []
  ): MemberRoster {
    const entries: MemberEntry[] = [];
    const byId = new Map<number, MemberEntry>();
    const byCanonical = new Map<string, MemberEntry>();

    const register = (entry: MemberEntry): void => {
      entries.push(entry);
      if (entry.memoryId > 0) {
        byId.set(entry.memoryId, entry);
      }
      const key = stripZeroWidth(entry.canonical).toLowerCase();
      if (key && !byCanonical.has(key)) {
        byCanonical.set(key, entry);
      }
    };

    for (const item of items) {
      const parsed = parseMemberMemoryLine(item.content);
      const canonical = stripZeroWidth(parsed?.canonical ?? item.entityKey ?? "");
      if (parsed === null && item.kind !== "member") {
        continue;
      }
      if (!canonical) {
        continue;
      }
      const wechatNames: string[] = [];
      for (const name of parsed?.wechatNames ?? []) {
        appendUniqueCaseInsensitive(wechatNames, name);
      }
      for (const name of item.wechatNames ?? []) {
        appendUniqueCaseInsensitive(wechatNames, name);
      }
      const aliases: string[] = [];
      for (const alias of parsed?.aliases ?? []) {
        appendUniqueCaseInsensitive(aliases, alias);
      }
      for (const alias of item.aliases ?? []) {
        appendUniqueCaseInsensitive(aliases, alias);
      }
      const entry: MemberEntry = {
        memoryId: Math.trunc(item.id),
        canonical,
        wechatNames,
        realName: stripZeroWidth(parsed?.realName || item.realName || ""),
        aliases,
        hasSymbolHint: (parsed?.hasSymbolHint ?? false) || (item.hasSymbolHint ?? false)
      };
      register(entry);
    }

    for (const row of aliasRows) {
      const alias = stripZeroWidth(row.alias);
      if (!alias) {
        continue;
      }
      const canonical = stripZeroWidth(row.canonical);
      let entry =
        row.memoryItemId != null && row.memoryItemId > 0
          ? byId.get(Math.trunc(row.memoryItemId))
          : undefined;
      if (entry === undefined && canonical) {
        entry = byCanonical.get(canonical.toLowerCase());
      }
      if (entry === undefined) {
        if (!canonical) {
          continue;
        }
        entry = {
          memoryId: row.memoryItemId != null ? Math.trunc(row.memoryItemId) : 0,
          canonical,
          wechatNames: [],
          realName: "",
          aliases: [],
          hasSymbolHint: false
        };
        register(entry);
      }
      if (row.aliasKind === "wechat_name") {
        appendUniqueCaseInsensitive(entry.wechatNames, alias);
      } else if (row.aliasKind === "real_name") {
        if (!entry.realName) {
          entry.realName = alias;
        }
      } else {
        appendUniqueCaseInsensitive(entry.aliases, alias);
      }
    }

    return new MemberRoster(entries);
  }

  public static isPlaceholderSender(name: string, groupId = ""): boolean {
    const cleaned = stripZeroWidth(name);
    if (!cleaned || cleaned === "未知") {
      return true;
    }
    const gid = stripZeroWidth(groupId);
    return gid.length > 0 && cleaned === gid;
  }

  private entryAllNames(entry: MemberEntry): string[] {
    const names = [...entry.wechatNames, entry.canonical, ...entry.aliases];
    if (entry.realName) {
      names.push(entry.realName);
    }
    return names;
  }

  public matchesWechatName(entry: MemberEntry, name: string): boolean {
    const cleaned = stripZeroWidth(name);
    if (!cleaned) {
      return false;
    }
    const low = cleaned.toLowerCase();
    for (const wn of entry.wechatNames) {
      if (stripZeroWidth(wn).toLowerCase() === low) {
        return true;
      }
    }
    if (DOT_EQUIV.has(cleaned)) {
      return entry.wechatNames.some((wn) => DOT_EQUIV.has(stripZeroWidth(wn)));
    }
    const cn = stripSymbols(cleaned);
    if (cn.length >= 2) {
      for (const wn of entry.wechatNames) {
        const wcn = stripSymbols(wn);
        if (wcn.length >= 2 && wcn === cn) {
          return true;
        }
      }
      if (entry.hasSymbolHint) {
        for (const wn of entry.wechatNames) {
          const wcn = stripSymbols(wn);
          if (wcn.length >= 2 && cn.includes(wcn)) {
            return true;
          }
        }
      }
    }
    return false;
  }

  public resolveEntry(name: string): MemberEntry | null {
    const cleaned = stripZeroWidth(name);
    if (!cleaned || this.entries.length === 0) {
      return null;
    }
    const low = cleaned.toLowerCase();

    // Tier 1: Exact case-insensitive match across wechatNames, canonical, aliases, realName.
    for (const entry of this.entries) {
      for (const cand of this.entryAllNames(entry)) {
        if (stripZeroWidth(cand).toLowerCase() === low) {
          return entry;
        }
      }
    }

    // Tier 2: Single-character dot-equivalent match (unique hit only).
    if (DOT_EQUIV.has(cleaned)) {
      const dotHits = this.entries.filter((entry) =>
        entry.wechatNames.some((wn) => DOT_EQUIV.has(stripZeroWidth(wn)))
      );
      return dotHits.length === 1 ? (dotHits[0] ?? null) : null;
    }

    const cn = stripSymbols(cleaned);
    if (!cn) {
      return null;
    }

    // Tier 3: Symbol-stripped exact match (len >= 2, unique hit only).
    const exactHits = this.entries.filter((entry) =>
      this.entryAllNames(entry).some((cand) => {
        const wcn = stripSymbols(cand);
        return wcn.length >= 2 && wcn === cn;
      })
    );
    if (exactHits.length === 1) {
      return exactHits[0] ?? null;
    }
    if (exactHits.length > 1) {
      return null;
    }

    // Tier 4: Symbol-hint substring match (len >= 2, unique hit only).
    const subHits = this.entries.filter((entry) => {
      if (!entry.hasSymbolHint) {
        return false;
      }
      return entry.wechatNames.some((wn) => {
        const wcn = stripSymbols(wn);
        return wcn.length >= 2 && cn.includes(wcn);
      });
    });
    if (subHits.length === 1) {
      return subHits[0] ?? null;
    }

    // Tier 5: Universal 「牢X」 2-char prefix rule (unique hit only).
    if (cn.length === 2 && cn.startsWith("牢")) {
      const ch = cn[1] ?? "";
      if (ch) {
        const laoHits = this.entries.filter((entry) => {
          const targets = [entry.canonical, ...entry.aliases];
          if (entry.realName) {
            targets.push(entry.realName);
          }
          return targets.some((t) => stripZeroWidth(t).toLowerCase().includes(ch));
        });
        if (laoHits.length === 1) {
          return laoHits[0] ?? null;
        }
      }
    }

    return null;
  }

  public resolveDisplayName(senderName: string, groupId = ""): string | null {
    if (MemberRoster.isPlaceholderSender(senderName, groupId)) {
      return null;
    }
    const cleaned = stripZeroWidth(senderName);
    const entry = this.resolveEntry(cleaned);
    return entry !== null ? entry.canonical : cleaned;
  }

  public expandSenderNames(queryName: string): string[] {
    const cleaned = stripZeroWidth(queryName);
    if (!cleaned) {
      return [];
    }
    const entry = this.resolveEntry(cleaned);
    if (entry === null) {
      return [cleaned];
    }
    const out: string[] = [];
    const seen = new Set<string>();
    const rawList = [
      cleaned,
      ...entry.wechatNames,
      entry.canonical,
      entry.realName,
      ...entry.aliases
    ];
    for (const raw of rawList) {
      const val = stripZeroWidth(raw);
      if (!val) {
        continue;
      }
      const key = val.toLowerCase();
      if (!seen.has(key)) {
        seen.add(key);
        out.push(val);
      }
    }
    return out;
  }

  public preferredWechatName(
    name: string,
    observedNames?: readonly string[]
  ): string | null {
    const entry = this.resolveEntry(name);
    if (entry === null) {
      return null;
    }
    if (observedNames !== undefined) {
      for (const obs of observedNames) {
        const obsClean = stripZeroWidth(obs);
        if (!obsClean || obsClean === "未知") {
          continue;
        }
        const obsEntry = this.resolveEntry(obsClean);
        if (obsEntry !== null && obsEntry.memoryId === entry.memoryId) {
          return obsClean;
        }
      }
    }
    if (entry.wechatNames.length > 0) {
      return entry.wechatNames[0] ?? entry.canonical;
    }
    return entry.canonical;
  }
}
