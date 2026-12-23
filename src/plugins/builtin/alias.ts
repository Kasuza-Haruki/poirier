/**
 * Custom wake aliases: /别名 添加|删除|列表 + AliasMatcher with boundary and cooldown gates.
 */

import type { DriverEvent } from "../../driver/contract.js";
import { splitGraphemes, stripQuoteBlock } from "../../llm/text.js";
import { AliasConflictError, type UserAliasRecord } from "../../store/messages-repo.js";
import { type PluginContext, type PluginManifest, textReply } from "../types.js";

// 300+ common Chinese/English chat stopwords ported verbatim from bot/features/alias.py.
const STOPWORD_WORDS = `
你好 您好 早上好 中午好 下午好 晚上好 早安 晚安 哈喽 嗨 在吗 在不在 在么 有人吗 大家好 各位好
好的 好滴 好嘞 好吧 好呀 好哦 行 行吧 可以 可以的 没问题 收到 收到啦 明白 明白了 了解 知道了 知道 懂了
嗯 嗯嗯 哦 哦哦 噢 额 呃 啊 哈 哈哈 哈哈哈 哈哈哈哈 嘿嘿 呵呵 嘻嘻 笑死 笑死我了 233 666 牛 牛逼 厉害 强
赞 棒 太棒了 不错 确实 真的 是的 对的 对啊 没错 对呀 不 不是 不要 没有 没 没事 没关系 谢谢 感谢 多谢 谢了
辛苦了 辛苦 不客气 客气了 什么 为什么 怎么 怎么办 怎么样 怎么弄 多少 哪里 哪儿 谁 哪个 哪些 几点 几号
是不是 能不能 可不可以 有没有 要不要 好不好 行不行 对不对 咋 咋办 咋回事 啥 啥意思 什么意思 怎么回事 怎么了
然后呢 后来呢 还有呢 今天 明天 昨天 现在 刚才 等会 等一会 马上 一会儿 时间 事情 东西 问题 地方 时候
大家 我们 你们 他们 自己 这个 那个 这些 那些 这样 那样 这里 那里 这边 那边 感觉 觉得 认为 应该 可能 大概
也许 好像 似乎 当然 其实 不过 但是 而且 所以 因为 如果 然后 还是 或者 已经 正在 准备 开始 结束 完成 出去
回来 过来 过去 出来 进去 上去 下来 吃饭 睡觉 起床 上班 下班 加班 休息 周末 放假 回家 出门 路上 到了 快到了
马上到 群主 管理员 老板 大佬 大佬们 群友 兄弟们 家人们 朋友们 同学们 各位 楼主 前排 围观 吃瓜 沙发 板凳
打卡 签到 冒泡 潜水 路过 划水 摸鱼 开会 接龙 投票 报名 截图 发一下 看一下 查一下 问一下 说一下 发我 给我
帮我 帮忙 麻烦 麻烦了 不好意思 抱歉 对不起 打扰了 感谢分享 学习了 学到了 收藏了 记下了 转发了 分享了
一下 一点点 一点 一些 有点 稍微 比较 非常 特别 太 很 挺 真 好 坏 大 小 多 少 快 慢 早 晚 新 旧 先 再 还 也
都 就 才 又 曾经 将要 刚刚 立刻 终于 一直 总是 经常 偶尔 有时 从来 永远 暂时 突然 忽然 果然 居然 竟然 难道
一个 两个 三个 几个 很多 好多 不少 全部 所有 每个 每天 每次 第一 第二 第三 一次 两次
hi hello hey ok okay yes no thanks thank sorry please lol lmao haha hhh hhhh wow nice good great cool fine sure
maybe yeah yep nope what why how who when where which can could should would will do does did is are am was were
be been the and or but if then so because this that these those it its he she they we you i me my your our their
here there now today tomorrow yesterday not dont cant wont
表情 图片 视频 语音 链接 文件 红包 转账 微信 手机 电脑 网络 信号 流量 电量 充电 下雨 天气 温度 冷不冷 热不热
吃饭了吗 睡了吗 干嘛 干嘛呢 在干嘛 做什么 干什么 忙吗 忙不忙 有空吗 有时间吗 方便吗 在忙吗 怎么样啊 好不好啊
是不是啊 对不对啊 行不行啊 哈哈哈哈哈哈 笑死啦 好家伙 我的天 天啊 我去 卧槽 草 离谱 绝了 无语 服了 服气
可以啊 行啊 好啊 对啊 是啊 没错啊 确实啊 真的吗 不会吧 怎么可能 是这样的 原来如此 明白了呢 知道了呢
早上 上午 中午 下午 晚上 凌晨 半夜 傍晚 今晚 昨晚 明晚 前天 后天 本周 上周 下周 这个月 上个月 下个月
今年 去年 明年 周一到周五 一 二 三 四 五 六 七 八 九 十 百 千 万
吃饭去 睡觉去 上班去 下班了 出门了 到家了 回来了 我来了 我走了 先走了 拜拜 再见 88 886 bye
哈哈哈啊 嗯呢 哦呢 好呢 是呢 行呢 可以呢 没事儿 没关系啦 谢谢啦 感谢啦 辛苦啦
`
  .trim()
  .split(/\s+/);

export const STOPWORDS: ReadonlySet<string> = new Set(STOPWORD_WORDS);

const BASE_RESERVED_TERMS = [
  "help",
  "compact",
  "forkrank",
  "x",
  "搜",
  "更新日志",
  "别名",
  "暂停",
  "恢复",
  "状态",
  "fork",
  "search",
  "alias",
  "admin",
  "qa",
  "changelog",
  "pear",
  "lily",
  "豆包"
] as const;

const CJK_OR_LETTER_RE = /[\u4e00-\u9fffA-Za-z]/;
const ALNUM_OR_CJK_RE = /[\p{L}\p{N}_\u4e00-\u9fff]/u;
const WS_OR_FOUR_PER_EM_RE = /[\s\u2005]/;

export function normalizeAlias(raw: string): string {
  return (raw || "").trim().replace(/^@+/, "").replace(/\s+/g, "").toLowerCase();
}

function parseAliasArgs(content: string): string | null {
  const text = stripQuoteBlock(content);
  if (!text.startsWith("/别名")) {
    return null;
  }
  if (text.length === 3) {
    return "";
  }
  if (/\s/.test(text[3] ?? "")) {
    return text.slice(3).trim();
  }
  return null;
}

function readDateTimeParts(
  epochMs: number,
  tzName: string
): { year: number; month: number; day: number; hour: number; minute: number; second: number } {
  const parts = new Intl.DateTimeFormat("en-CA", {
    timeZone: tzName,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
    hourCycle: "h23"
  }).formatToParts(new Date(epochMs));
  const map = new Map(parts.map((part) => [part.type, Number(part.value)]));
  return {
    year: map.get("year") ?? 1970,
    month: map.get("month") ?? 1,
    day: map.get("day") ?? 1,
    hour: (map.get("hour") ?? 0) % 24,
    minute: map.get("minute") ?? 0,
    second: map.get("second") ?? 0
  };
}

function computeTimezoneDayStartSec(nowSec: number, tzName: string): number {
  const targetDate = readDateTimeParts(nowSec * 1000, tzName);
  const utcMidnightMs = Date.UTC(targetDate.year, targetDate.month - 1, targetDate.day, 0, 0, 0);
  let candidateMs = utcMidnightMs;
  for (let i = 0; i < 2; i += 1) {
    const local = readDateTimeParts(candidateMs, tzName);
    const localAsUtcMs = Date.UTC(
      local.year,
      local.month - 1,
      local.day,
      local.hour,
      local.minute,
      local.second
    );
    const diffMs = localAsUtcMs - utcMidnightMs;
    if (diffMs === 0) {
      break;
    }
    candidateMs -= diffMs;
  }
  return Math.floor(candidateMs / 1000);
}

function collectReservedTerms(ctx: PluginContext): Set<string> {
  const reserved = new Set<string>();
  for (const term of BASE_RESERVED_TERMS) {
    const norm = normalizeAlias(term);
    if (norm) {
      reserved.add(norm);
    }
  }
  for (const term of ctx.registry.reservedAliases()) {
    const norm = normalizeAlias(term);
    if (norm) {
      reserved.add(norm);
    }
  }
  return reserved;
}

export function validateAlias(
  raw: string,
  event: DriverEvent,
  ctx: PluginContext
): { ok: true; normalized: string; error: "" } | { ok: false; normalized: string; error: string } {
  const cfg = ctx.config.alias;
  const trimmed = (raw || "").trim();
  const normalized = normalizeAlias(raw);
  if (!normalized) {
    return { ok: false, normalized, error: "别名不能为空。" };
  }
  const len = splitGraphemes(normalized).length;
  if (len < cfg.min_len || len > cfg.max_len) {
    return {
      ok: false,
      normalized,
      error: `别名长度需要在 ${cfg.min_len} 到 ${cfg.max_len} 个字之间。`
    };
  }
  if (!CJK_OR_LETTER_RE.test(normalized)) {
    return { ok: false, normalized, error: "别名不能是纯数字、符号或表情。" };
  }
  if (STOPWORDS.has(normalized) || STOPWORDS.has(trimmed)) {
    return { ok: false, normalized, error: "这个名字太常见，容易误触发，换一个吧。" };
  }

  const botName = normalizeAlias(ctx.config.bot.name);
  const mentionNorms = new Set(
    ctx.config.bot.mention_names
      .map((name) => normalizeAlias(name))
      .filter((name) => name.length > 0)
  );
  const reserved = collectReservedTerms(ctx);
  if (normalized === botName || mentionNorms.has(normalized) || reserved.has(normalized)) {
    return { ok: false, normalized, error: "这个名字和已有指令或机器人重名了。" };
  }
  if (normalized.startsWith("/") || normalized.startsWith("@")) {
    return { ok: false, normalized, error: "别名不能以 / 或 @ 开头。" };
  }

  const known = ctx.messagesRepo.knownMembers(event.groupId);
  const knownNorm = new Set<string>();
  for (const name of known) {
    const norm = normalizeAlias(name);
    if (norm) {
      knownNorm.add(norm);
    }
  }
  if (knownNorm.has(normalized)) {
    return { ok: false, normalized, error: "这个名字和已有指令或群友重名了。" };
  }

  const existing = ctx.messagesRepo.findAlias(event.groupId, normalized);
  if (existing !== null) {
    return { ok: false, normalized, error: "这个别名已经被占用了。" };
  }
  return { ok: true, normalized, error: "" };
}

export function createAliasPlugin(): PluginManifest {
  return {
    name: "alias",
    command: "/别名",
    usage: "/别名 <词>",
    description: "添加/删除/列表别名",
    lane: "T0",
    showInHelp: false,
    order: 80,
    reservedAliases: ["别名", "alias"],

    match(event: DriverEvent, _ctx: PluginContext) {
      return event.kind === "text" && parseAliasArgs(event.content) !== null;
    },

    async handle(event: DriverEvent, ctx: PluginContext) {
      const args = parseAliasArgs(event.content);
      if (args === null) {
        return null;
      }
      if (!args) {
        return textReply("用法：/别名 添加 词 / 删除 词 / 列表");
      }
      const match = /^(\S+)(?:\s+([\s\S]*))?$/.exec(args);
      const sub = match?.[1] ?? "";
      const arg = (match?.[2] ?? "").trim();
      const groupId = event.groupId;
      const senderKey = event.senderKey;

      if (sub === "添加") {
        if (!arg) {
          return textReply("用法：/别名 添加 词");
        }
        const check = validateAlias(arg, event, ctx);
        if (!check.ok) {
          return textReply(check.error);
        }
        const cfg = ctx.config.alias;
        const now = ctx.nowSec();
        const dayStart = computeTimezoneDayStartSec(now, ctx.config.limits.timezone);
        const userCount = ctx.messagesRepo.countUserAliasesSince(groupId, senderKey, dayStart);
        if (userCount >= cfg.per_user_daily) {
          return textReply("今天注册的别名太多了，明天再试。");
        }
        const groupCount = ctx.messagesRepo.countGroupAliases(groupId);
        if (groupCount >= cfg.per_group_max) {
          return textReply("本群的别名数量已经满了。");
        }
        try {
          ctx.messagesRepo.addAlias(
            groupId,
            senderKey,
            check.normalized,
            arg,
            cfg.default_scope,
            now
          );
        } catch (error) {
          if (error instanceof AliasConflictError) {
            return textReply("这个别名已经被占用了。");
          }
          throw error;
        }
        return textReply(`可以，以后你喊「${arg}」我就应。我本体还是${ctx.config.bot.name}。`);
      }

      if (sub === "删除") {
        if (!arg) {
          return textReply("用法：/别名 删除 词");
        }
        const normalized = normalizeAlias(arg);
        const deleted = ctx.messagesRepo.deleteAlias(groupId, senderKey, normalized);
        if (deleted) {
          return textReply(`已删除别名「${arg}」。`);
        }
        return textReply("没找到这个别名。");
      }

      if (sub === "列表") {
        const aliases = ctx.messagesRepo
          .listAliases(groupId)
          .filter((item) => item.ownerUserId === senderKey || item.scope === "group");
        if (aliases.length === 0) {
          return textReply("你还没有注册别名。");
        }
        const names = aliases.map((item) => item.aliasRaw).join("、");
        return textReply(`可用别名：${names}`);
      }

      return textReply("用法：/别名 添加 词 / 删除 词 / 列表");
    }
  };
}

export interface AliasMatch {
  alias: UserAliasRecord;
  question: string;
}

export interface AliasMatcherOptions {
  /** Per-(groupId, alias) cooldown in seconds. Defaults to 25. */
  cooldownSec?: number | undefined;
  /** Optional clock returning seconds (falls back to ctx.nowSec()). */
  clockSec?: (() => number) | undefined;
}

export class AliasMatcher {
  private readonly cooldownSec: number;
  private readonly clockSec: (() => number) | undefined;
  private readonly lastTrigger = new Map<string, number>();

  constructor(options: AliasMatcherOptions = {}) {
    this.cooldownSec = options.cooldownSec ?? 25;
    this.clockSec = options.clockSec;
  }

  static matchOne(text: string, alias: string): string | null {
    let s = (text || "").trimStart();
    if (s.startsWith("@")) {
      s = s.slice(1).trimStart();
    }
    if (!s || !alias) {
      return null;
    }

    const aliasChars = Array.from(alias);
    let idx = 0;
    let matched = 0;
    while (idx < s.length && matched < aliasChars.length) {
      const codePoint = s.codePointAt(idx);
      if (codePoint === undefined) {
        break;
      }
      const ch = String.fromCodePoint(codePoint);
      if (WS_OR_FOUR_PER_EM_RE.test(ch)) {
        idx += ch.length;
        continue;
      }
      if (ch.toLowerCase() !== aliasChars[matched]) {
        return null;
      }
      matched += 1;
      idx += ch.length;
    }

    if (matched !== aliasChars.length) {
      return null;
    }

    const rest = s.slice(idx);
    if (!rest) {
      return "";
    }
    const firstCodePoint = rest.codePointAt(0);
    if (firstCodePoint === undefined) {
      return "";
    }
    const first = String.fromCodePoint(firstCodePoint);
    if (WS_OR_FOUR_PER_EM_RE.test(first)) {
      return rest.trim();
    }
    if (ALNUM_OR_CJK_RE.test(first)) {
      // e.g. "澄o宝宝们" must not trigger the alias "澄o宝宝".
      return null;
    }
    return rest.trim();
  }

  match(event: DriverEvent, ctx: PluginContext): AliasMatch | null {
    if (event.kind !== "text") {
      return null;
    }
    const text = stripQuoteBlock(event.content);
    if (!text || text.startsWith("/")) {
      return null;
    }
    const aliases = ctx.messagesRepo.listTriggerableAliases(event.groupId, event.senderKey);
    if (aliases.length === 0) {
      return null;
    }
    const now = this.clockSec ? this.clockSec() : ctx.nowSec();
    for (const aliasRow of aliases) {
      const remainder = AliasMatcher.matchOne(text, aliasRow.alias);
      if (remainder === null) {
        continue;
      }
      const key = `${event.groupId}\0${aliasRow.alias}`;
      const last = this.lastTrigger.get(key);
      if (last !== undefined && now - last < this.cooldownSec) {
        return null;
      }
      this.lastTrigger.set(key, now);
      return {
        alias: aliasRow,
        question: remainder || "你好"
      };
    }
    return null;
  }
}
