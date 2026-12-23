/**
 * Sensitive keyword guard ported from bot/core/search.py.
 */

export const SENSITIVE_KEYWORDS = [
  "赌博",
  "博彩",
  "色情",
  "黄片",
  "毒品",
  "冰毒",
  "大麻",
  "暴恐",
  "恐怖袭击",
  "枪支",
  "买枪",
  "自杀",
  "自残",
  "翻墙",
  "诈骗",
  "洗钱",
  "人体器官",
  "邪教"
] as const;

export function containsSensitive(text: string): boolean {
  const low = (text || "").toLowerCase();
  return SENSITIVE_KEYWORDS.some((kw) => low.includes(kw));
}
