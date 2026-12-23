/**
 * Pure TypeScript + `@resvg/resvg-js` 1080px (2x Retina of 540px) Google Bento
 * SVG/PNG fallback card renderer.
 *
 * Uses `@resvg/resvg-js` (Rust `resvg`/`fontdb`) instead of `satori` because
 * Linux Ubuntu ships CJK fonts as `.ttc` collections (e.g.
 * `/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc`) and Windows ships
 * `msyh.ttc`; `fontdb` loads `.ttc` collections natively.
 */

import { existsSync, statSync } from "node:fs";
import { Resvg } from "@resvg/resvg-js";
import sharp from "sharp";
import { redactSensitiveLeaks, splitGraphemes } from "../llm/text.js";

export const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
export const MAX_PNG_BYTES = 2 * 1024 * 1024;
export const DEFAULT_CANVAS_WIDTH = 1080;

const CARD_X = 48;
const CARD_W = DEFAULT_CANVAS_WIDTH - CARD_X * 2; // 984

const GOOGLE_BLUE = "#4285F4";
const GOOGLE_BLUE_DARK = "#1A73E8";
const GOOGLE_BLUE_DEEP = "#174EA6";
const GOOGLE_BLUE_TINT = "#E8F0FE";
const GOOGLE_BLUE_BORDER = "#D2E3FC";

const GOOGLE_RED = "#EA4335";
const GOOGLE_RED_DARK = "#D93025";
const GOOGLE_RED_TINT = "#FCE8E6";
const GOOGLE_RED_BORDER = "#FAD2CF";

const GOOGLE_YELLOW = "#FBBC04";
const GOOGLE_YELLOW_DARK = "#F9AB00";
const GOOGLE_YELLOW_TEXT = "#B06000";
const GOOGLE_YELLOW_TINT = "#FEF7E0";
const GOOGLE_YELLOW_BORDER = "#FDE293";

const GOOGLE_GREEN = "#34A853";
const GOOGLE_GREEN_TEXT = "#137333";
const GOOGLE_GREEN_TINT = "#E6F4EA";
const GOOGLE_GREEN_BORDER = "#CEEAD6";

const INK_PRIMARY = "#202124";
const INK_SECONDARY = "#5F6368";
const INK_MUTED = "#80868B";
const BORDER_CARD = "#E8EAED";
const BORDER_DIVIDER = "#F1F3F4";
const SURFACE_SOFT = "#F8F9FA";

const FONT_SANS =
  "Noto Sans CJK SC, Noto Sans SC, Microsoft YaHei, PingFang SC, Hiragino Sans GB, sans-serif";
const FONT_MONO =
  "Cascadia Mono, Consolas, SF Mono, Noto Sans CJK SC, Microsoft YaHei, monospace";

const CONTROL_CHARS_RE = /[\x00-\x08\x0b\x0c\x0e-\x1f]/g;
const AVATAR_DATA_URI_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const ASCII_CHUNK_TYPE_RE = /^[A-Za-z]{4}$/;
const WEBP_FOURCC_SET = new Set(["VP8 ", "VP8L", "VP8X"]);
const WIDE_PUNCT_SET = new Set(["“", "”", "‘", "’", "—", "…", "　"]);
const EXTENDED_PICTOGRAPHIC_RE = /\p{Extended_Pictographic}/u;

const DEFAULT_SYSTEM_FONT_CANDIDATES: readonly string[] = [
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansCJK-Bold.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Regular.ttc",
  "/usr/share/fonts/truetype/noto/NotoSansCJK-Bold.ttc",
  "/usr/share/fonts/opentype/noto/NotoSansSC-Regular.otf",
  "/usr/share/fonts/opentype/noto/NotoSansSC-Bold.otf",
  "C:\\Windows\\Fonts\\msyh.ttc",
  "C:\\Windows\\Fonts\\msyhbd.ttc"
];

interface TonePalette {
  bg: string;
  border: string;
  fg: string;
  solid: string;
}

const TONES: Record<"blue" | "red" | "yellow" | "green", TonePalette> = {
  blue: {
    bg: GOOGLE_BLUE_TINT,
    border: GOOGLE_BLUE_BORDER,
    fg: GOOGLE_BLUE_DARK,
    solid: GOOGLE_BLUE_DARK
  },
  red: {
    bg: GOOGLE_RED_TINT,
    border: GOOGLE_RED_BORDER,
    fg: GOOGLE_RED_DARK,
    solid: GOOGLE_RED
  },
  yellow: {
    bg: GOOGLE_YELLOW_TINT,
    border: GOOGLE_YELLOW_BORDER,
    fg: GOOGLE_YELLOW_TEXT,
    solid: GOOGLE_YELLOW_DARK
  },
  green: {
    bg: GOOGLE_GREEN_TINT,
    border: GOOGLE_GREEN_BORDER,
    fg: GOOGLE_GREEN_TEXT,
    solid: GOOGLE_GREEN
  }
};

const TONE_CYCLE: readonly ("blue" | "red" | "yellow" | "green")[] = [
  "blue",
  "red",
  "yellow",
  "green"
];

export interface FallbackRenderOptions {
  fontPaths?: readonly string[] | undefined;
  width?: number | undefined; // default 1080 (2x of 540px)
}

interface TextBlockOptions {
  x: number;
  y: number;
  lines: readonly string[];
  fontSize: number;
  lineHeight: number;
  fill: string;
  fontWeight?: number | string;
  fontFamily?: string;
  textAnchor?: "start" | "middle" | "end";
  letterSpacing?: number;
}

function stripControlChars(text: string): string {
  return text.replace(CONTROL_CHARS_RE, "");
}

function escapeXml(text: string): string {
  return stripControlChars(text)
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function detectValidatedImageMime(buf: Buffer): "image/png" | "image/jpeg" | "image/webp" | null {
  // PNG: 8-byte signature, valid IHDR (len=13, w>0, h>0), structural chunk walk, clean IEND at EOF.
  if (buf.length >= 45 && buf.subarray(0, 8).equals(PNG_MAGIC)) {
    const firstLen = buf.readUInt32BE(8);
    const firstType = buf.subarray(12, 16).toString("ascii");
    if (firstLen !== 13 || firstType !== "IHDR") {
      return null;
    }
    const width = buf.readUInt32BE(16);
    const height = buf.readUInt32BE(20);
    if (width === 0 || height === 0) {
      return null;
    }
    let pos = 8;
    while (pos + 12 <= buf.length) {
      const len = buf.readUInt32BE(pos);
      const chunkType = buf.subarray(pos + 4, pos + 8).toString("ascii");
      if (!ASCII_CHUNK_TYPE_RE.test(chunkType)) {
        return null;
      }
      const next = pos + 12 + len;
      if (len > buf.length || next > buf.length) {
        return null;
      }
      if (chunkType === "IEND") {
        return len === 0 && next === buf.length ? "image/png" : null;
      }
      pos = next;
    }
    return null;
  }

  // JPEG: SOI + valid marker [0xC0..0xFE], ending with EOI (0xFF 0xD9).
  if (
    buf.length >= 12 &&
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff &&
    (buf[3] ?? 0) >= 0xc0 &&
    (buf[3] ?? 0) <= 0xfe &&
    buf[buf.length - 2] === 0xff &&
    buf[buf.length - 1] === 0xd9
  ) {
    return "image/jpeg";
  }

  // WebP: RIFF header with matching file size, WEBP form type, and VP8/VP8L/VP8X chunk.
  if (
    buf.length >= 20 &&
    buf.subarray(0, 4).toString("ascii") === "RIFF" &&
    buf.readUInt32LE(4) === buf.length - 8 &&
    buf.subarray(8, 12).toString("ascii") === "WEBP" &&
    WEBP_FOURCC_SET.has(buf.subarray(12, 16).toString("ascii"))
  ) {
    return "image/webp";
  }

  return null;
}

function sanitizeAvatarDataUri(value: unknown): string {
  if (typeof value !== "string") {
    return "";
  }
  const trimmed = stripControlChars(value).trim();
  if (!trimmed) {
    return "";
  }
  const match = AVATAR_DATA_URI_RE.exec(trimmed);
  if (!match) {
    return "";
  }
  const declaredMime = match[1];
  const b64 = match[2];
  if (!declaredMime || !b64 || b64.length % 4 !== 0) {
    return "";
  }
  const decoded = Buffer.from(b64, "base64");
  if (detectValidatedImageMime(decoded) !== declaredMime) {
    return "";
  }
  return trimmed;
}

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function toCleanText(value: unknown, fallback = ""): string {
  if (typeof value === "string") {
    const cleaned = stripControlChars(value).replace(/\r\n/g, "\n").replace(/\r/g, "\n");
    return cleaned.length > 0 ? cleaned : fallback;
  }
  if (typeof value === "number" && Number.isFinite(value)) {
    return String(value);
  }
  if (typeof value === "boolean") {
    return String(value);
  }
  return fallback;
}

function toCleanTrimmed(value: unknown, fallback = ""): string {
  const raw = toCleanText(value, "").trim();
  return raw.length > 0 ? raw : fallback;
}

/**
 * Redact secrets and ALL model/vendor/gateway names for `token_daily` cards.
 */
function toBillText(value: unknown, fallback = ""): string {
  const raw = toCleanText(value, "");
  if (!raw) {
    return fallback;
  }
  const redacted = stripControlChars(
    redactSensitiveLeaks(raw, { stripModelNames: true })
  ).trim();
  return redacted.length > 0 ? redacted : fallback;
}

function toFiniteNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string") {
    const trimmed = value.trim();
    if (/^[+-]?(?:\d+\.?\d*|\.\d+)$/.test(trimmed)) {
      const parsed = Number(trimmed);
      if (Number.isFinite(parsed)) {
        return parsed;
      }
    }
  }
  return fallback;
}

function toArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function graphemeUnits(cluster: string): number {
  if (!cluster) {
    return 0;
  }
  const cp = cluster.codePointAt(0);
  if (cp === undefined) {
    return 0;
  }
  if (cp <= 0x7f) {
    return 1;
  }
  if (WIDE_PUNCT_SET.has(cluster) || EXTENDED_PICTOGRAPHIC_RE.test(cluster)) {
    return 2;
  }
  if (
    (cp >= 0x1100 && cp <= 0x115f) ||
    (cp >= 0x2e80 && cp <= 0xa4cf) ||
    (cp >= 0xac00 && cp <= 0xd7a3) ||
    (cp >= 0xf900 && cp <= 0xfaff) ||
    (cp >= 0xfe10 && cp <= 0xfe6f) ||
    (cp >= 0xff00 && cp <= 0xff60) ||
    (cp >= 0xffe0 && cp <= 0xffe6) ||
    (cp >= 0x20000 && cp <= 0x2fffd) ||
    (cp >= 0x30000 && cp <= 0x3fffd)
  ) {
    return 2;
  }
  return 1;
}

function measureUnits(text: string): number {
  let total = 0;
  for (const g of splitGraphemes(text)) {
    total += graphemeUnits(g);
  }
  return total;
}

function calcMaxUnits(maxWidthPx: number, fontSize: number, bold = false): number {
  const unitPx = fontSize * (bold ? 0.58 : 0.55);
  return Math.max(4, Math.floor(maxWidthPx / unitPx));
}

function truncateLineToUnits(line: string, maxUnits: number): string {
  if (measureUnits(line) <= maxUnits) {
    return line;
  }
  const target = Math.max(0, maxUnits - 2);
  let out = "";
  let used = 0;
  for (const g of splitGraphemes(line)) {
    const u = graphemeUnits(g);
    if (used + u > target) {
      break;
    }
    out += g;
    used += u;
  }
  return `${out.trimEnd()}…`;
}

function wrapText(rawText: string, maxUnits: number, maxLines?: number): string[] {
  const safeMax = Math.max(4, maxUnits);
  const normalized = stripControlChars(rawText)
    .replace(/\r\n/g, "\n")
    .replace(/\r/g, "\n")
    .replace(/\t/g, " ");

  if (!normalized.trim()) {
    return [];
  }

  const lines: string[] = [];
  const paragraphs = normalized.split("\n");

  for (const paragraph of paragraphs) {
    const trimmedParagraph = paragraph.trim();
    if (!trimmedParagraph) {
      if (lines.length > 0 && lines[lines.length - 1] !== "") {
        lines.push("");
      }
      continue;
    }

    const clusters = splitGraphemes(trimmedParagraph);
    let current: string[] = [];
    let currentUnits = 0;
    let lastSpaceIdx = -1;

    const flushLine = (endIdx?: number): void => {
      const slice = endIdx !== undefined ? current.slice(0, endIdx) : current;
      const lineText = slice.join("").trimEnd();
      lines.push(lineText);
    };

    for (let i = 0; i < clusters.length; i += 1) {
      const cluster = clusters[i] ?? "";
      const units = graphemeUnits(cluster);

      if (current.length === 0 && cluster === " ") {
        continue;
      }

      if (currentUnits + units > safeMax && current.length > 0) {
        const isAsciiWord = /^[A-Za-z0-9._/-]$/.test(cluster);
        const spaceTailChars = current.length - 1 - lastSpaceIdx;
        if (
          isAsciiWord &&
          lastSpaceIdx >= 0 &&
          spaceTailChars <= 18 &&
          lastSpaceIdx >= Math.floor(current.length * 0.5)
        ) {
          flushLine(lastSpaceIdx);
          const leftover = current.slice(lastSpaceIdx + 1);
          current = [];
          currentUnits = 0;
          lastSpaceIdx = -1;
          for (const ch of leftover) {
            if (current.length === 0 && ch === " ") {
              continue;
            }
            const cu = graphemeUnits(ch);
            current.push(ch);
            currentUnits += cu;
            if (ch === " ") {
              lastSpaceIdx = current.length - 1;
            }
          }
          if (current.length === 0 && cluster === " ") {
            continue;
          }
        } else {
          flushLine();
          current = [];
          currentUnits = 0;
          lastSpaceIdx = -1;
          if (cluster === " ") {
            continue;
          }
        }
      }

      current.push(cluster);
      currentUnits += units;
      if (cluster === " ") {
        lastSpaceIdx = current.length - 1;
      }
    }

    if (current.length > 0) {
      flushLine();
    }
  }

  while (lines.length > 0 && lines[lines.length - 1] === "") {
    lines.pop();
  }

  if (maxLines !== undefined && maxLines > 0 && lines.length > maxLines) {
    const kept = lines.slice(0, maxLines);
    kept[maxLines - 1] = truncateLineToUnits(kept[maxLines - 1] ?? "", safeMax);
    return kept;
  }
  return lines;
}

function estimatePillWidth(
  text: string,
  fontSize: number,
  padX: number,
  extra = 0
): number {
  const units = measureUnits(text);
  return Math.round(units * fontSize * 0.58 + padX * 2 + extra);
}

function firstGrapheme(text: string, fallback = "?"): string {
  const clusters = splitGraphemes(text.trim());
  return clusters[0] ?? fallback;
}

function svgTextLines(opts: TextBlockOptions): string {
  if (opts.lines.length === 0) {
    return "";
  }
  const attrs: string[] = [
    `x="${opts.x}"`,
    `font-family="${escapeXml(opts.fontFamily ?? FONT_SANS)}"`,
    `font-size="${opts.fontSize}"`,
    `fill="${opts.fill}"`
  ];
  if (opts.fontWeight !== undefined) {
    attrs.push(`font-weight="${opts.fontWeight}"`);
  }
  if (opts.textAnchor) {
    attrs.push(`text-anchor="${opts.textAnchor}"`);
  }
  if (opts.letterSpacing !== undefined) {
    attrs.push(`letter-spacing="${opts.letterSpacing}"`);
  }
  const spans = opts.lines
    .map((line, idx) => {
      const dy = idx === 0 ? opts.y : opts.y + idx * opts.lineHeight;
      return `<tspan x="${opts.x}" y="${dy}">${escapeXml(line || " ")}</tspan>`;
    })
    .join("");
  return `<text ${attrs.join(" ")}>${spans}</text>`;
}

function svgSingleText(
  x: number,
  y: number,
  text: string,
  fontSize: number,
  fill: string,
  opts?: {
    fontWeight?: number | string;
    fontFamily?: string;
    textAnchor?: "start" | "middle" | "end";
    letterSpacing?: number;
  }
): string {
  return svgTextLines({
    x,
    y,
    lines: [text],
    fontSize,
    lineHeight: fontSize,
    fill,
    ...(opts?.fontWeight !== undefined ? { fontWeight: opts.fontWeight } : {}),
    ...(opts?.fontFamily !== undefined ? { fontFamily: opts.fontFamily } : {}),
    ...(opts?.textAnchor !== undefined ? { textAnchor: opts.textAnchor } : {}),
    ...(opts?.letterSpacing !== undefined ? { letterSpacing: opts.letterSpacing } : {})
  });
}

function svgLeftAccentBar(
  id: string,
  x: number,
  y: number,
  w: number,
  h: number,
  rx: number,
  fill: string
): string {
  return (
    `<clipPath id="${id}"><rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}"/></clipPath>` +
    `<rect x="${x}" y="${y}" width="10" height="${h}" fill="${fill}" clip-path="url(#${id})"/>`
  );
}

function svgCardBox(
  x: number,
  y: number,
  w: number,
  h: number,
  rx = 52,
  fill = "#FFFFFF",
  stroke = BORDER_CARD,
  strokeWidth = 2
): string {
  return (
    `<rect x="${x}" y="${y + 6}" width="${w}" height="${h}" rx="${rx}" fill="#3C4043" opacity="0.04"/>` +
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${rx}" fill="${fill}" stroke="${stroke}" stroke-width="${strokeWidth}"/>`
  );
}

function svgGoogleDots(x: number, y: number, r = 6, gap = 20): string {
  return (
    `<circle cx="${x}" cy="${y}" r="${r}" fill="${GOOGLE_BLUE}"/>` +
    `<circle cx="${x + gap}" cy="${y}" r="${r}" fill="${GOOGLE_RED}"/>` +
    `<circle cx="${x + gap * 2}" cy="${y}" r="${r}" fill="${GOOGLE_YELLOW}"/>` +
    `<circle cx="${x + gap * 3}" cy="${y}" r="${r}" fill="${GOOGLE_GREEN}"/>`
  );
}

function svgPill(
  x: number,
  y: number,
  w: number,
  h: number,
  text: string,
  bg: string,
  border: string,
  fg: string,
  fontSize = 26,
  opts?: { dotColor?: string; fontFamily?: string; fontWeight?: number }
): string {
  const parts: string[] = [
    `<rect x="${x}" y="${y}" width="${w}" height="${h}" rx="${Math.round(h / 2)}" fill="${bg}" stroke="${border}" stroke-width="2"/>`
  ];
  const textY = Math.round(y + h / 2 + fontSize * 0.35);
  if (opts?.dotColor) {
    parts.push(`<circle cx="${x + 26}" cy="${y + Math.round(h / 2)}" r="8" fill="${opts.dotColor}"/>`);
    parts.push(
      svgSingleText(x + 44, textY, text, fontSize, fg, {
        fontWeight: opts.fontWeight ?? 700,
        fontFamily: opts.fontFamily ?? FONT_SANS
      })
    );
  } else {
    parts.push(
      svgSingleText(x + Math.round(w / 2), textY, text, fontSize, fg, {
        fontWeight: opts?.fontWeight ?? 700,
        fontFamily: opts?.fontFamily ?? FONT_SANS,
        textAnchor: "middle"
      })
    );
  }
  return parts.join("");
}

function svgSparkleIcon(cx: number, cy: number, scale: number, fill: string): string {
  return (
    `<g transform="translate(${cx - 14 * scale}, ${cy - 14 * scale}) scale(${scale})">` +
    `<path d="M14 2C15 8.5 19.5 13 26 14C19.5 15 15 19.5 14 26C13 19.5 8.5 15 2 14C8.5 13 13 8.5 14 2Z" fill="${fill}"/>` +
    `</g>`
  );
}

function svgBarChart(
  x: number,
  y: number,
  w: number,
  h: number,
  values: readonly number[],
  peakHighlight = true
): string {
  const bars = values.length > 0 ? values : new Array<number>(24).fill(0);
  const count = Math.min(24, Math.max(1, bars.length));
  const padded: number[] = [];
  for (let i = 0; i < count; i += 1) {
    padded.push(Math.max(0, toFiniteNumber(bars[i], 0)));
  }
  const maxVal = Math.max(0, ...padded);
  const gap = 8;
  const barW = (w - gap * (count - 1)) / count;
  const trackRx = Math.min(10, Math.floor(barW / 2));

  const out: string[] = [];
  for (let i = 0; i < count; i += 1) {
    const bx = x + i * (barW + gap);
    out.push(
      `<rect x="${bx.toFixed(1)}" y="${y}" width="${barW.toFixed(1)}" height="${h}" rx="${trackRx}" fill="${BORDER_DIVIDER}"/>`
    );
    const val = padded[i] ?? 0;
    if (maxVal > 0 && val > 0) {
      const fillH = Math.max(12, Math.round((val / maxVal) * h));
      const fy = y + h - fillH;
      const isPeak = peakHighlight && val === maxVal;
      out.push(
        `<rect x="${bx.toFixed(1)}" y="${fy}" width="${barW.toFixed(1)}" height="${fillH}" rx="${Math.min(trackRx, Math.floor(fillH / 2))}" fill="${isPeak ? GOOGLE_BLUE_DARK : "#8AB4F8"}"/>`
      );
    }
  }
  const axisY = y + h + 34;
  const labels: Array<[string, number, "start" | "middle" | "end"]> = [
    ["00:00", x, "start"],
    ["06:00", x + w * 0.25, "middle"],
    ["12:00", x + w * 0.5, "middle"],
    ["18:00", x + w * 0.75, "middle"],
    ["23:00", x + w, "end"]
  ];
  for (const [label, lx, anchor] of labels) {
    out.push(
      svgSingleText(Math.round(lx), axisY, label, 24, INK_MUTED, {
        fontFamily: FONT_MONO,
        fontWeight: 600,
        textAnchor: anchor
      })
    );
  }
  return out.join("");
}

function wrapCanvas(
  body: string,
  defs: string,
  height: number,
  opts?: { bgMode?: "bento" | "wallet" }
): { svg: string; width: number; height: number } {
  const safeHeight = Math.max(480, Math.ceil(height));
  const w = DEFAULT_CANVAS_WIDTH;
  const bgMode = opts?.bgMode ?? "bento";

  const background =
    bgMode === "wallet"
      ? `<rect width="${w}" height="${safeHeight}" fill="${SURFACE_SOFT}"/>` +
        `<ellipse cx="${w / 2}" cy="0" rx="560" ry="380" fill="url(#glowBlue)"/>`
      : `<rect width="${w}" height="${safeHeight}" fill="url(#bgGrad)"/>` +
        `<ellipse cx="140" cy="140" rx="500" ry="380" fill="url(#glowBlue)"/>` +
        `<ellipse cx="980" cy="${Math.round(safeHeight * 0.42)}" rx="460" ry="360" fill="url(#glowYellow)"/>` +
        `<ellipse cx="180" cy="${safeHeight - 80}" rx="480" ry="340" fill="url(#glowGreen)"/>`;

  const topBar =
    bgMode === "wallet"
      ? ""
      : `<rect x="0" y="0" width="270" height="10" fill="${GOOGLE_BLUE}"/>` +
        `<rect x="270" y="0" width="270" height="10" fill="${GOOGLE_RED}"/>` +
        `<rect x="540" y="0" width="270" height="10" fill="${GOOGLE_YELLOW}"/>` +
        `<rect x="810" y="0" width="270" height="10" fill="${GOOGLE_GREEN}"/>`;

  const svg =
    `<?xml version="1.0" encoding="UTF-8"?>` +
    `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${safeHeight}" viewBox="0 0 ${w} ${safeHeight}">` +
    `<defs>` +
    `<linearGradient id="bgGrad" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#F0F4F9"/>` +
    `<stop offset="100%" stop-color="#F8F9FA"/>` +
    `</linearGradient>` +
    `<linearGradient id="heroBlueGrad" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#1A73E8"/>` +
    `<stop offset="100%" stop-color="#4285F4"/>` +
    `</linearGradient>` +
    `<linearGradient id="walletDomeGrad" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#1A73E8"/>` +
    `<stop offset="58%" stop-color="#1967D2"/>` +
    `<stop offset="100%" stop-color="#4285F4"/>` +
    `</linearGradient>` +
    `<linearGradient id="goldTileGrad" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#FEF7E0"/>` +
    `<stop offset="75%" stop-color="#FFFFFF"/>` +
    `</linearGradient>` +
    `<linearGradient id="greenTileGrad" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#E6F4EA"/>` +
    `<stop offset="75%" stop-color="#FFFFFF"/>` +
    `</linearGradient>` +
    `<linearGradient id="blueSoftGrad" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#E8F0FE"/>` +
    `<stop offset="70%" stop-color="#FFFFFF"/>` +
    `</linearGradient>` +
    `<linearGradient id="billHeroGrad" x1="0" y1="0" x2="1" y2="1">` +
    `<stop offset="0%" stop-color="#FEF7E0"/>` +
    `<stop offset="56%" stop-color="#FFFFFF"/>` +
    `<stop offset="100%" stop-color="#E8F0FE"/>` +
    `</linearGradient>` +
    `<linearGradient id="amberBarGrad" x1="0" y1="0" x2="1" y2="0">` +
    `<stop offset="0%" stop-color="#F9AB00"/>` +
    `<stop offset="100%" stop-color="#FBBC04"/>` +
    `</linearGradient>` +
    `<linearGradient id="accentBlueYellow" x1="0" y1="0" x2="0" y2="1">` +
    `<stop offset="0%" stop-color="#F9AB00"/>` +
    `<stop offset="100%" stop-color="#1A73E8"/>` +
    `</linearGradient>` +
    `<radialGradient id="glowBlue" cx="50%" cy="50%" r="50%">` +
    `<stop offset="0%" stop-color="#D3E3FD" stop-opacity="0.72"/>` +
    `<stop offset="100%" stop-color="#D3E3FD" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<radialGradient id="glowYellow" cx="50%" cy="50%" r="50%">` +
    `<stop offset="0%" stop-color="#FEF7E0" stop-opacity="0.82"/>` +
    `<stop offset="100%" stop-color="#FEF7E0" stop-opacity="0"/>` +
    `</radialGradient>` +
    `<radialGradient id="glowGreen" cx="50%" cy="50%" r="50%">` +
    `<stop offset="0%" stop-color="#E6F4EA" stop-opacity="0.72"/>` +
    `<stop offset="100%" stop-color="#E6F4EA" stop-opacity="0"/>` +
    `</radialGradient>` +
    defs +
    `</defs>` +
    background +
    topBar +
    body +
    `</svg>`;

  return { svg, width: w, height: safeHeight };
}

function buildFooterSvg(y: number, text: string, mono = false): { svg: string; nextY: number } {
  const lineY = y;
  const textY = y + 48;
  const svg =
    `<line x1="${CARD_X}" y1="${lineY}" x2="${CARD_X + CARD_W}" y2="${lineY}" stroke="#202124" stroke-opacity="0.08" stroke-width="2"/>` +
    svgGoogleDots(CARD_X, textY - 8, 6, 18) +
    svgSingleText(CARD_X + 82, textY, text, 24, INK_SECONDARY, {
      fontWeight: mono ? 700 : 500,
      fontFamily: mono ? FONT_MONO : FONT_SANS
    });
  return { svg, nextY: textY + 46 };
}

function helpIconGlyph(name: string, cx: number, cy: number, color: string): string {
  switch (name) {
    case "search":
      return (
        `<circle cx="${cx - 4}" cy="${cy - 4}" r="12" fill="none" stroke="${color}" stroke-width="4"/>` +
        `<line x1="${cx + 5}" y1="${cy + 5}" x2="${cx + 14}" y2="${cy + 14}" stroke="${color}" stroke-width="4" stroke-linecap="round"/>`
      );
    case "compact":
      return (
        `<rect x="${cx - 14}" y="${cy - 14}" width="28" height="28" rx="6" fill="none" stroke="${color}" stroke-width="4"/>` +
        `<line x1="${cx - 7}" y1="${cy - 5}" x2="${cx + 7}" y2="${cy - 5}" stroke="${color}" stroke-width="3.5" stroke-linecap="round"/>` +
        `<line x1="${cx - 7}" y1="${cy + 3}" x2="${cx + 7}" y2="${cy + 3}" stroke="${color}" stroke-width="3.5" stroke-linecap="round"/>` +
        `<line x1="${cx - 7}" y1="${cy + 10}" x2="${cx + 2}" y2="${cy + 10}" stroke="${color}" stroke-width="3.5" stroke-linecap="round"/>`
      );
    case "fork":
      return `<path d="M${cx + 14} ${cy - 13} L${cx - 2} ${cy + 15} L${cx - 5} ${cy + 3} L${cx - 15} ${cy - 2} Z" fill="none" stroke="${color}" stroke-width="3.8" stroke-linejoin="round"/>`;
    case "forkrank":
      return `<path d="M${cx - 13} ${cy + 10} L${cx - 13} ${cy - 8} L${cx - 5} ${cy} L${cx} ${cy - 12} L${cx + 5} ${cy} L${cx + 13} ${cy - 8} L${cx + 13} ${cy + 10} Z" fill="none" stroke="${color}" stroke-width="3.8" stroke-linejoin="round"/>`;
    case "changelog":
      return (
        `<circle cx="${cx}" cy="${cy}" r="13" fill="none" stroke="${color}" stroke-width="3.8"/>` +
        `<path d="M${cx} ${cy - 7} L${cx} ${cy + 1} L${cx + 6} ${cy + 5}" fill="none" stroke="${color}" stroke-width="3.8" stroke-linecap="round" stroke-linejoin="round"/>`
      );
    default:
      return (
        `<rect x="${cx - 14}" y="${cy - 14}" width="28" height="28" rx="7" fill="none" stroke="${color}" stroke-width="3.8"/>` +
        `<path d="M${cx - 7} ${cy - 5} L${cx - 1} ${cy} L${cx - 7} ${cy + 5} M${cx + 2} ${cy + 5} L${cx + 8} ${cy + 5}" fill="none" stroke="${color}" stroke-width="3.6" stroke-linecap="round" stroke-linejoin="round"/>`
      );
  }
}

/* -------------------------------------------------------------------------- */
/* Template 1: help                                                           */
/* -------------------------------------------------------------------------- */

function renderHelpSvg(payload: Record<string, unknown>): {
  svg: string;
  width: number;
  height: number;
} {
  const botName = toCleanTrimmed(payload["bot_name"], "pear");
  const title = toCleanTrimmed(payload["title"], "群聊指令指南");
  const rawSubtitle = toCleanTrimmed(payload["subtitle"], "");
  const rawItems = toArray(payload["items"]);
  const items = rawItems
    .filter(isPlainRecord)
    .map((item, idx) => ({
      index: toCleanTrimmed(item["index"], String(idx + 1).padStart(2, "0")),
      usage: toCleanTrimmed(item["usage"], toCleanTrimmed(item["name"], "/cmd")),
      description: toCleanTrimmed(item["description"], ""),
      name: toCleanTrimmed(item["name"], "")
    }));

  const parts: string[] = [];
  let y = 56;

  // Masthead
  parts.push(svgCardBox(CARD_X, y, 88, 88, 30, "#FFFFFF", "rgba(32,33,36,0.08)", 2));
  parts.push(svgSparkleIcon(CARD_X + 44, y + 44, 1.9, GOOGLE_BLUE));
  parts.push(`<circle cx="${CARD_X + 64}" cy="${y + 24}" r="5" fill="${GOOGLE_RED}"/>`);
  parts.push(`<circle cx="${CARD_X + 24}" cy="${y + 64}" r="4.5" fill="${GOOGLE_YELLOW}"/>`);
  parts.push(`<circle cx="${CARD_X + 66}" cy="${y + 64}" r="4" fill="${GOOGLE_GREEN}"/>`);

  const pillText = `${items.length} 条可用`;
  const pillW = Math.min(260, estimatePillWidth(pillText, 25, 24, 24));
  parts.push(
    svgPill(
      CARD_X + CARD_W - pillW,
      y + 18,
      pillW,
      54,
      pillText,
      GOOGLE_GREEN_TINT,
      GOOGLE_GREEN_BORDER,
      GOOGLE_GREEN_TEXT,
      25,
      { dotColor: GOOGLE_GREEN }
    )
  );

  parts.push(
    svgSingleText(CARD_X + 112, y + 26, `${botName.toUpperCase()} ASSISTANT`, 22, INK_SECONDARY, {
      fontWeight: 700,
      letterSpacing: 3
    })
  );
  const titleLines = wrapText(title, calcMaxUnits(CARD_W - 120 - pillW, 56, true), 2);
  parts.push(
    svgTextLines({
      x: CARD_X + 112,
      y: y + 84,
      lines: titleLines,
      fontSize: 56,
      lineHeight: 66,
      fill: INK_PRIMARY,
      fontWeight: 800
    })
  );
  y += Math.max(108, 42 + titleLines.length * 66);

  if (rawSubtitle) {
    const subLines = wrapText(rawSubtitle, calcMaxUnits(CARD_W - 112, 26), 2);
    parts.push(
      svgTextLines({
        x: CARD_X + 112,
        y: y + 10,
        lines: subLines,
        fontSize: 26,
        lineHeight: 36,
        fill: INK_SECONDARY,
        fontWeight: 500
      })
    );
    y += subLines.length * 36 + 22;
  } else {
    y += 18;
  }

  const defsExtra: string[] = [];

  if (items.length === 0) {
    parts.push(svgCardBox(CARD_X, y, CARD_W, 300, 48));
    parts.push(
      svgSingleText(CARD_X + CARD_W / 2, y + 148, "暂无可用指令", 38, INK_PRIMARY, {
        fontWeight: 800,
        textAnchor: "middle"
      })
    );
    parts.push(
      svgSingleText(CARD_X + CARD_W / 2, y + 200, "请联系群主启用插件", 28, INK_SECONDARY, {
        textAnchor: "middle"
      })
    );
    y += 332;
  } else {
    // Hero (01)
    const hero = items[0]!;
    const heroDesc =
      hero.name === "qa"
        ? "问问题、查群聊记录，句首 @我 就能聊"
        : hero.description || "直接发送指令即可触发";
    const heroUsageLines = wrapText(hero.usage, calcMaxUnits(CARD_W - 210, 46, true), 2);
    const heroDescLines = wrapText(heroDesc, calcMaxUnits(CARD_W - 210, 30), 4);
    const heroH = Math.max(
      210,
      58 + heroUsageLines.length * 56 + 44 + heroDescLines.length * 42 + 44
    );

    const clipId = "helpHeroClip";
    defsExtra.push(
      `<clipPath id="${clipId}"><rect x="${CARD_X}" y="${y}" width="${CARD_W}" height="${heroH}" rx="52"/></clipPath>`
    );
    parts.push(
      `<rect x="${CARD_X}" y="${y + 10}" width="${CARD_W}" height="${heroH}" rx="52" fill="${GOOGLE_BLUE_DARK}" opacity="0.16"/>`
    );
    parts.push(
      `<rect x="${CARD_X}" y="${y}" width="${CARD_W}" height="${heroH}" rx="52" fill="url(#heroBlueGrad)"/>`
    );
    parts.push(
      `<g clip-path="url(#${clipId})" opacity="0.18">` +
        `<circle cx="${CARD_X + CARD_W - 40}" cy="${y + 60}" r="96" fill="none" stroke="#FFFFFF" stroke-width="4"/>` +
        `<circle cx="${CARD_X + CARD_W - 40}" cy="${y + 60}" r="160" fill="none" stroke="#FFFFFF" stroke-width="3" stroke-dasharray="12 12"/>` +
        `<circle cx="${CARD_X + CARD_W - 40}" cy="${y + 60}" r="224" fill="none" stroke="#FFFFFF" stroke-width="2"/>` +
        `</g>`
    );

    parts.push(
      `<rect x="${CARD_X + 42}" y="${y + 44}" width="100" height="100" rx="34" fill="#FFFFFF" fill-opacity="0.22" stroke="#FFFFFF" stroke-opacity="0.4" stroke-width="2"/>`
    );
    parts.push(svgSparkleIcon(CARD_X + 92, y + 94, 1.8, "#FFFFFF"));

    let hy = y + 84;
    parts.push(
      svgTextLines({
        x: CARD_X + 174,
        y: hy,
        lines: heroUsageLines,
        fontSize: 46,
        lineHeight: 56,
        fill: "#FFFFFF",
        fontWeight: 800
      })
    );
    hy += (heroUsageLines.length - 1) * 56 + 18;
    const hintText = `或 @${botName} 直接问`;
    const hintW = Math.min(CARD_W - 220, estimatePillWidth(hintText, 24, 22));
    parts.push(svgPill(CARD_X + 174, hy, hintW, 48, hintText, "#FFFFFF", "#FFFFFF", GOOGLE_BLUE_DEEP, 24));
    hy += 88;
    parts.push(
      svgTextLines({
        x: CARD_X + 174,
        y: hy,
        lines: heroDescLines,
        fontSize: 30,
        lineHeight: 42,
        fill: "#FFFFFF",
        fontWeight: 500
      })
    );
    y += heroH + 28;

    // Duo Row (02 & 03)
    if (items.length >= 3) {
      const tileGap = 24;
      const tileW = (CARD_W - tileGap) / 2;
      const duo = [items[1]!, items[2]!];
      const duoMeta = duo.map((item) => {
        const uLines = wrapText(item.usage, calcMaxUnits(tileW - 72, 37, true), 2);
        const dLines = wrapText(item.description, calcMaxUnits(tileW - 72, 27), 4);
        const h = 152 + uLines.length * 46 + dLines.length * 38 + 38;
        return { item, uLines, dLines, h };
      });
      const maxDuoH = Math.max(280, duoMeta[0]!.h, duoMeta[1]!.h);

      for (let i = 0; i < 2; i += 1) {
        const meta = duoMeta[i]!;
        const tx = CARD_X + i * (tileW + tileGap);
        const tone = i === 0 ? TONES.green : TONES.yellow;
        const gradId = i === 0 ? "greenTileGrad" : "goldTileGrad";
        parts.push(svgCardBox(tx, y, tileW, maxDuoH, 48, `url(#${gradId})`, tone.border, 2));
        parts.push(
          `<rect x="${tx + 36}" y="${y + 34}" width="84" height="84" rx="28" fill="${tone.solid}"/>`
        );
        parts.push(helpIconGlyph(meta.item.name, tx + 78, y + 76, "#FFFFFF"));

        const idxW = Math.max(76, estimatePillWidth(meta.item.index, 24, 18));
        parts.push(
          svgPill(
            tx + tileW - 36 - idxW,
            y + 52,
            idxW,
            46,
            meta.item.index,
            "#FFFFFF",
            BORDER_CARD,
            INK_SECONDARY,
            24,
            { fontFamily: FONT_MONO }
          )
        );
        const uy = y + 170;
        parts.push(
          svgTextLines({
            x: tx + 36,
            y: uy,
            lines: meta.uLines,
            fontSize: 37,
            lineHeight: 46,
            fill: INK_PRIMARY,
            fontWeight: 800
          })
        );
        parts.push(
          svgTextLines({
            x: tx + 36,
            y: uy + (meta.uLines.length - 1) * 46 + 44,
            lines: meta.dLines,
            fontSize: 27,
            lineHeight: 38,
            fill: INK_SECONDARY
          })
        );
      }
      y += maxDuoH + 28;
    }

    // Remaining List (04+ or 02 when length === 2)
    const rest = items.length >= 3 ? items.slice(3) : items.slice(1);
    if (rest.length > 0) {
      const toneMap: Record<string, "blue" | "red" | "yellow" | "green"> = {
        fork: "red",
        forkrank: "yellow",
        changelog: "blue",
        help: "green",
        search: "green",
        compact: "yellow"
      };
      const rowLayouts = rest.map((item, idx) => {
        const toneName = toneMap[item.name] ?? TONE_CYCLE[idx % TONE_CYCLE.length]!;
        const uLines = wrapText(item.usage, calcMaxUnits(CARD_W - 290, 38, true), 2);
        const dLines = wrapText(item.description, calcMaxUnits(CARD_W - 290, 28), 3);
        const rowH = Math.max(132, 34 + uLines.length * 46 + dLines.length * 38 + 30);
        return { item, tone: TONES[toneName], uLines, dLines, rowH };
      });
      const listH = rowLayouts.reduce((sum, r) => sum + r.rowH, 0);
      parts.push(svgCardBox(CARD_X, y, CARD_W, listH, 52));

      let ry = y;
      for (let i = 0; i < rowLayouts.length; i += 1) {
        const row = rowLayouts[i]!;
        if (i > 0) {
          parts.push(
            `<line x1="${CARD_X + 36}" y1="${ry}" x2="${CARD_X + CARD_W - 36}" y2="${ry}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
          );
        }
        const iconY = ry + Math.round((row.rowH - 84) / 2);
        parts.push(
          `<rect x="${CARD_X + 36}" y="${iconY}" width="84" height="84" rx="28" fill="${row.tone.bg}"/>`
        );
        parts.push(helpIconGlyph(row.item.name, CARD_X + 78, iconY + 42, row.tone.fg));

        const textTop = ry + 62;
        parts.push(
          svgTextLines({
            x: CARD_X + 148,
            y: textTop,
            lines: row.uLines,
            fontSize: 38,
            lineHeight: 46,
            fill: INK_PRIMARY,
            fontWeight: 700
          })
        );
        if (row.dLines.length > 0) {
          parts.push(
            svgTextLines({
              x: CARD_X + 148,
              y: textTop + (row.uLines.length - 1) * 46 + 40,
              lines: row.dLines,
              fontSize: 28,
              lineHeight: 38,
              fill: INK_SECONDARY
            })
          );
        }

        const idxW = Math.max(78, estimatePillWidth(row.item.index, 24, 18));
        parts.push(
          svgPill(
            CARD_X + CARD_W - 36 - idxW,
            ry + Math.round((row.rowH - 48) / 2),
            idxW,
            48,
            row.item.index,
            SURFACE_SOFT,
            BORDER_CARD,
            INK_MUTED,
            24,
            { fontFamily: FONT_MONO }
          )
        );
        ry += row.rowH;
      }
      y += listH + 36;
    }
  }

  const footer = buildFooterSvg(y, `普通群聊保持静默 · 仅 @${botName} 或 / 指令触发`);
  parts.push(footer.svg);
  const totalHeight = Math.max(1320, footer.nextY);
  return wrapCanvas(parts.join(""), defsExtra.join(""), totalHeight);
}

/* -------------------------------------------------------------------------- */
/* Template 2: fork                                                           */
/* -------------------------------------------------------------------------- */

function renderForkSvg(payload: Record<string, unknown>): {
  svg: string;
  width: number;
  height: number;
} {
  const botName = toCleanTrimmed(payload["bot_name"], "pear");
  const targetName = toCleanTrimmed(payload["target_name"], "神秘群友");
  const reason = toCleanTrimmed(payload["reason"], "看他不顺眼");
  const fromName = toCleanTrimmed(payload["from_name"], "");
  const avatarUri = sanitizeAvatarDataUri(payload["avatar_data_uri"]);

  const targetLines = wrapText(targetName, calcMaxUnits(460, 62, true), 3);
  const reasonLines = wrapText(reason, calcMaxUnits(CARD_W - 156, 40, true), 6);
  const fromLines = fromName ? wrapText(`发起人 · ${fromName}`, calcMaxUnits(CARD_W - 156, 28), 2) : [];

  const domeH = Math.max(360, 198 + targetLines.length * 72 + 54);
  const routeY = 44 + domeH + 8 + 48;
  const routeH = 148;
  const reasonY = routeY + routeH + 28;
  const reasonH = Math.max(176, 84 + reasonLines.length * 52 + (fromLines.length > 0 ? 18 + fromLines.length * 36 : 0) + 34);
  const perfY = reasonY + reasonH + 40;
  const stubH = 310;
  const passH = perfY + stubH - 44;

  const parts: string[] = [];
  const defs: string[] = [];

  const domeClipId = "forkDomeClip";
  const avatarClipId = "forkAvatarClip";
  defs.push(
    `<clipPath id="${domeClipId}">` +
      `<path d="M${CARD_X} ${44 + 56} Q${CARD_X} 44 ${CARD_X + 56} 44 L${CARD_X + CARD_W - 56} 44 Q${CARD_X + CARD_W} 44 ${CARD_X + CARD_W} ${44 + 56} L${CARD_X + CARD_W} ${44 + domeH} L${CARD_X} ${44 + domeH} Z"/>` +
      `</clipPath>`
  );
  defs.push(
    `<clipPath id="${avatarClipId}"><circle cx="${CARD_X + 132}" cy="${44 + 216}" r="88"/></clipPath>`
  );

  // Main pass shell
  parts.push(svgCardBox(CARD_X, 44, CARD_W, passH, 56, "#FFFFFF", "rgba(32,33,36,0.08)", 2));

  // Hero blue dome
  parts.push(
    `<g clip-path="url(#${domeClipId})">` +
      `<rect x="${CARD_X}" y="44" width="${CARD_W}" height="${domeH}" fill="url(#walletDomeGrad)"/>` +
      `<circle cx="${CARD_X + CARD_W - 44}" cy="${44 + 92}" r="96" fill="none" stroke="#FFFFFF" stroke-opacity="0.16" stroke-width="4"/>` +
      `<circle cx="${CARD_X + CARD_W - 44}" cy="${44 + 92}" r="168" fill="none" stroke="#FFFFFF" stroke-opacity="0.14" stroke-width="3" stroke-dasharray="12 12"/>` +
      `<circle cx="${CARD_X + CARD_W - 44}" cy="${44 + 92}" r="240" fill="none" stroke="#FFFFFF" stroke-opacity="0.1" stroke-width="2"/>` +
      `</g>`
  );

  // Top bar inside dome
  parts.push(helpIconGlyph("fork", CARD_X + 62, 44 + 58, "#FFFFFF"));
  parts.push(
    svgSingleText(
      CARD_X + 94,
      44 + 68,
      `${botName.toUpperCase()} AIRLINES · 放逐登机牌`,
      28,
      "#FFFFFF",
      { fontWeight: 700, letterSpacing: 1.5 }
    )
  );
  parts.push(
    svgPill(
      CARD_X + CARD_W - 186,
      44 + 34,
      142,
      50,
      "LX-404",
      "#FFFFFF",
      "#FFFFFF",
      GOOGLE_BLUE_DEEP,
      25,
      { fontFamily: FONT_MONO }
    )
  );

  // Avatar
  const avCx = CARD_X + 132;
  const avCy = 44 + 216;
  parts.push(`<circle cx="${avCx}" cy="${avCy}" r="94" fill="#FFFFFF"/>`);
  if (avatarUri) {
    parts.push(`<circle cx="${avCx}" cy="${avCy}" r="88" fill="${GOOGLE_BLUE_TINT}"/>`);
    parts.push(
      `<image href="${escapeXml(avatarUri)}" x="${avCx - 88}" y="${avCy - 88}" width="176" height="176" preserveAspectRatio="xMidYMid slice" clip-path="url(#${avatarClipId})"/>`
    );
  } else {
    parts.push(`<circle cx="${avCx}" cy="${avCy}" r="88" fill="#1557B0"/>`);
    parts.push(
      svgSingleText(avCx, avCy + 26, firstGrapheme(targetName, "?"), 74, "#FFFFFF", {
        fontWeight: 800,
        textAnchor: "middle"
      })
    );
  }

  // Target name
  parts.push(
    svgSingleText(CARD_X + 258, 44 + 170, "PASSENGER · 涉事群友", 22, "#DCE8FC", {
      fontWeight: 700,
      letterSpacing: 2.5
    })
  );
  parts.push(
    svgTextLines({
      x: CARD_X + 258,
      y: 44 + 240,
      lines: targetLines,
      fontSize: 62,
      lineHeight: 72,
      fill: "#FFFFFF",
      fontWeight: 800
    })
  );

  // 4-color Google ribbon
  const ribY = 44 + domeH;
  const segW = CARD_W / 4;
  parts.push(
    `<rect x="${CARD_X}" y="${ribY}" width="${segW}" height="8" fill="${GOOGLE_BLUE}"/>` +
      `<rect x="${CARD_X + segW}" y="${ribY}" width="${segW}" height="8" fill="${GOOGLE_RED}"/>` +
      `<rect x="${CARD_X + segW * 2}" y="${ribY}" width="${segW}" height="8" fill="${GOOGLE_YELLOW}"/>` +
      `<rect x="${CARD_X + segW * 3}" y="${ribY}" width="${segW}" height="8" fill="${GOOGLE_GREEN}"/>`
  );

  // Red circular stamp
  const stCx = CARD_X + CARD_W - 140;
  const stCy = ribY - 46;
  parts.push(
    `<g transform="rotate(-11 ${stCx} ${stCy})">` +
      `<circle cx="${stCx}" cy="${stCy}" r="100" fill="#FFFFFF" fill-opacity="0.97" stroke="#3C4043" stroke-opacity="0.08" stroke-width="2"/>` +
      `<circle cx="${stCx}" cy="${stCy}" r="88" fill="none" stroke="${GOOGLE_RED}" stroke-width="6"/>` +
      `<circle cx="${stCx}" cy="${stCy}" r="73" fill="none" stroke="${GOOGLE_RED}" stroke-width="3" stroke-dasharray="8 5"/>` +
      svgSingleText(stCx, stCy + 8, "已叉出去", 33, GOOGLE_RED, {
        fontWeight: 800,
        textAnchor: "middle"
      }) +
      svgSingleText(stCx, stCy + 42, "EJECTED", 16, GOOGLE_RED, {
        fontFamily: FONT_MONO,
        fontWeight: 700,
        textAnchor: "middle",
        letterSpacing: 4
      }) +
      `</g>`
  );

  // Route strip
  parts.push(
    `<rect x="${CARD_X + 44}" y="${routeY}" width="${CARD_W - 88}" height="${routeH}" rx="40" fill="#F8FAFD" stroke="${BORDER_CARD}" stroke-width="2"/>`
  );
  parts.push(
    svgSingleText(CARD_X + 78, routeY + 54, "CHAT · FROM", 22, GOOGLE_BLUE_DARK, {
      fontFamily: FONT_MONO,
      fontWeight: 800,
      letterSpacing: 2.5
    })
  );
  parts.push(
    svgSingleText(CARD_X + 78, routeY + 108, "群聊现场", 42, INK_PRIMARY, {
      fontWeight: 800
    })
  );
  parts.push(
    svgSingleText(CARD_X + CARD_W - 78, routeY + 54, "ORBIT · TO", 22, GOOGLE_RED, {
      fontFamily: FONT_MONO,
      fontWeight: 800,
      letterSpacing: 2.5,
      textAnchor: "end"
    })
  );
  parts.push(
    svgSingleText(CARD_X + CARD_W - 78, routeY + 108, "近地轨道", 42, INK_PRIMARY, {
      fontWeight: 800,
      textAnchor: "end"
    })
  );
  const arcX1 = CARD_X + 300;
  const arcX2 = CARD_X + CARD_W - 300;
  const arcY = routeY + 86;
  parts.push(
    `<path d="M${arcX1} ${arcY} Q${Math.round((arcX1 + arcX2) / 2)} ${arcY - 46} ${arcX2} ${arcY}" fill="none" stroke="${GOOGLE_BLUE}" stroke-width="5" stroke-dasharray="10 10" stroke-linecap="round"/>` +
      `<circle cx="${arcX1}" cy="${arcY}" r="8" fill="${GOOGLE_BLUE_DARK}"/>` +
      `<circle cx="${arcX2}" cy="${arcY}" r="8" fill="${GOOGLE_RED}"/>`
  );

  // Reason box
  const rBoxX = CARD_X + 44;
  const rBoxW = CARD_W - 88;
  parts.push(
    `<rect x="${rBoxX}" y="${reasonY}" width="${rBoxW}" height="${reasonH}" rx="36" fill="${GOOGLE_YELLOW_TINT}"/>` +
      svgLeftAccentBar("forkReasonClip", rBoxX, reasonY, rBoxW, reasonH, 36, GOOGLE_YELLOW)
  );
  parts.push(
    svgSingleText(rBoxX + 42, reasonY + 46, "放逐理由", 24, GOOGLE_YELLOW_TEXT, {
      fontWeight: 800,
      letterSpacing: 2.5
    })
  );
  parts.push(
    svgTextLines({
      x: rBoxX + 42,
      y: reasonY + 104,
      lines: reasonLines,
      fontSize: 40,
      lineHeight: 52,
      fill: INK_PRIMARY,
      fontWeight: 800
    })
  );
  if (fromLines.length > 0) {
    parts.push(
      svgTextLines({
        x: rBoxX + 42,
        y: reasonY + 104 + (reasonLines.length - 1) * 52 + 48,
        lines: fromLines,
        fontSize: 28,
        lineHeight: 36,
        fill: INK_SECONDARY,
        fontWeight: 500
      })
    );
  }

  // Perforation & notches
  parts.push(
    `<line x1="${CARD_X + 36}" y1="${perfY}" x2="${CARD_X + CARD_W - 36}" y2="${perfY}" stroke="#DADCE0" stroke-width="4" stroke-dasharray="12 10"/>` +
      `<circle cx="${CARD_X}" cy="${perfY}" r="28" fill="${SURFACE_SOFT}"/>` +
      `<circle cx="${CARD_X + CARD_W}" cy="${perfY}" r="28" fill="${SURFACE_SOFT}"/>`
  );

  // Stub columns
  const colY = perfY + 60;
  const col1 = CARD_X + 48;
  const col2 = CARD_X + 360;
  const col3 = CARD_X + 670;
  parts.push(svgSingleText(col1, colY, "登机口", 22, INK_MUTED, { fontWeight: 700 }));
  parts.push(
    svgSingleText(col1, colY + 52, "0X", 40, INK_PRIMARY, {
      fontWeight: 800,
      fontFamily: FONT_MONO
    })
  );
  parts.push(svgSingleText(col2, colY, "座位", 22, INK_MUTED, { fontWeight: 700 }));
  parts.push(svgSingleText(col2, colY + 52, "太空舱", 40, INK_PRIMARY, { fontWeight: 800 }));
  parts.push(svgSingleText(col3, colY, "状态", 22, INK_MUTED, { fontWeight: 700 }));
  parts.push(
    svgPill(col3, colY + 14, 174, 54, "已发射", GOOGLE_GREEN_TINT, GOOGLE_GREEN_BORDER, GOOGLE_GREEN_TEXT, 28, {
      dotColor: GOOGLE_GREEN
    })
  );

  // Barcode
  const bars: readonly [number, number][] = [
    [0, 8], [14, 4], [24, 10], [40, 4], [50, 6], [62, 10], [78, 4], [88, 8], [102, 4],
    [112, 10], [128, 6], [140, 4], [150, 8], [164, 4], [174, 10], [190, 4], [200, 6],
    [212, 8], [226, 4], [236, 10], [252, 4], [262, 8], [276, 4], [286, 10], [302, 4],
    [312, 8], [326, 4], [336, 10], [352, 6]
  ];
  const barX0 = Math.round((DEFAULT_CANVAS_WIDTH - 360) / 2);
  const barY0 = perfY + 162;
  for (const [dx, bw] of bars) {
    parts.push(`<rect x="${barX0 + dx}" y="${barY0}" width="${bw}" height="74" fill="${INK_PRIMARY}"/>`);
  }
  parts.push(
    svgSingleText(
      DEFAULT_CANVAS_WIDTH / 2,
      barY0 + 114,
      `${botName.toUpperCase()} · GROUP MEME`,
      22,
      INK_MUTED,
      { fontFamily: FONT_MONO, fontWeight: 700, textAnchor: "middle", letterSpacing: 3 }
    )
  );

  const totalHeight = Math.max(1320, 44 + passH + 48);
  return wrapCanvas(parts.join(""), defs.join(""), totalHeight, { bgMode: "wallet" });
}

/* -------------------------------------------------------------------------- */
/* Template 3: forkrank                                                       */
/* -------------------------------------------------------------------------- */

function renderForkRankSvg(payload: Record<string, unknown>): {
  svg: string;
  width: number;
  height: number;
} {
  const botName = toCleanTrimmed(payload["bot_name"], "pear");
  const groupName = toCleanTrimmed(payload["group_name"], "");
  const entries = toArray(payload["entries"])
    .filter(isPlainRecord)
    .map((entry, idx) => ({
      rank: Math.max(1, Math.round(toFiniteNumber(entry["rank"], idx + 1))),
      name: toCleanTrimmed(entry["name"], "未知群友"),
      count: Math.max(0, Math.round(toFiniteNumber(entry["count"], 0))),
      lastTime: toCleanTrimmed(entry["last_time"], "")
    }));

  const parts: string[] = [];
  let y = 58;

  // Masthead
  parts.push(
    svgSingleText(CARD_X, y + 20, "FORK LEADERBOARD", 22, INK_SECONDARY, {
      fontWeight: 700,
      letterSpacing: 3
    })
  );
  parts.push(svgSingleText(CARD_X, y + 86, "群内叉榜", 60, INK_PRIMARY, { fontWeight: 800 }));
  if (groupName) {
    const truncatedGroup = truncateLineToUnits(groupName, 20);
    const pillW = Math.min(440, estimatePillWidth(truncatedGroup, 26, 26));
    parts.push(
      svgPill(CARD_X + CARD_W - pillW, y + 26, pillW, 56, truncatedGroup, "#FFFFFF", "#DADCE0", INK_SECONDARY, 26)
    );
  }
  y += 126;

  if (entries.length === 0) {
    parts.push(svgCardBox(CARD_X, y, CARD_W, 740, 52));
    parts.push(
      `<rect x="${DEFAULT_CANVAS_WIDTH / 2 - 56}" y="${y + 220}" width="112" height="112" rx="32" fill="${GOOGLE_BLUE_TINT}"/>`
    );
    parts.push(helpIconGlyph("forkrank", DEFAULT_CANVAS_WIDTH / 2, y + 276, GOOGLE_BLUE_DARK));
    parts.push(
      svgSingleText(DEFAULT_CANVAS_WIDTH / 2, y + 402, "本群还没人上过榜", 40, INK_PRIMARY, {
        fontWeight: 700,
        textAnchor: "middle"
      })
    );
    parts.push(
      svgSingleText(
        DEFAULT_CANVAS_WIDTH / 2,
        y + 462,
        "发送 @群友 /x 理由，送出第一张「叉出去」",
        28,
        INK_SECONDARY,
        { textAnchor: "middle" }
      )
    );
    y += 780;
  } else {
    const champ = entries[0]!;
    const maxCount = Math.max(1, champ.count);
    const champNameLines = wrapText(champ.name, calcMaxUnits(420, 46, true), 2);
    const champH = Math.max(230, 122 + champNameLines.length * 56 + (champ.lastTime ? 38 : 0) + 64);

    parts.push(
      svgCardBox(CARD_X, y, CARD_W, champH, 52, "url(#goldTileGrad)", GOOGLE_YELLOW_BORDER, 2)
    );
    parts.push(
      `<rect x="${CARD_X + 42}" y="${y + 46}" width="88" height="88" rx="30" fill="${GOOGLE_YELLOW_DARK}"/>`
    );
    parts.push(helpIconGlyph("forkrank", CARD_X + 86, y + 90, "#FFFFFF"));

    parts.push(
      `<circle cx="${CARD_X + 206}" cy="${y + 90}" r="56" fill="url(#amberBarGrad)"/>`
    );
    parts.push(
      svgSingleText(CARD_X + 206, y + 108, firstGrapheme(champ.name, "?"), 46, "#FFFFFF", {
        fontWeight: 800,
        textAnchor: "middle"
      })
    );

    parts.push(
      svgTextLines({
        x: CARD_X + 292,
        y: y + 84,
        lines: champNameLines,
        fontSize: 46,
        lineHeight: 56,
        fill: INK_PRIMARY,
        fontWeight: 800
      })
    );
    if (champ.lastTime) {
      parts.push(
        svgSingleText(
          CARD_X + 292,
          y + 84 + (champNameLines.length - 1) * 56 + 44,
          `最近被叉 · ${champ.lastTime}`,
          26,
          INK_SECONDARY,
          { fontFamily: FONT_MONO }
        )
      );
    }
    parts.push(
      svgSingleText(
        CARD_X + CARD_W - 44,
        y + 106,
        `${champ.count} 次`,
        60,
        GOOGLE_YELLOW_TEXT,
        { fontFamily: FONT_MONO, fontWeight: 800, textAnchor: "end" }
      )
    );

    const barY = y + champH - 60;
    parts.push(
      `<rect x="${CARD_X + 42}" y="${barY}" width="${CARD_W - 84}" height="20" rx="10" fill="${GOOGLE_YELLOW_TINT}"/>` +
        `<rect x="${CARD_X + 42}" y="${barY}" width="${CARD_W - 84}" height="20" rx="10" fill="url(#amberBarGrad)"/>`
    );
    y += champH + 28;

    const rest = entries.slice(1);
    if (rest.length > 0) {
      const rowMeta = rest.map((entry) => {
        const nameLines = wrapText(entry.name, calcMaxUnits(CARD_W - 310, 38, true), 2);
        const rowH = Math.max(150, 56 + nameLines.length * 46 + (entry.lastTime ? 36 : 0) + 54);
        return { entry, nameLines, rowH };
      });
      const listH = rowMeta.reduce((sum, r) => sum + r.rowH, 0) + 16;
      parts.push(svgCardBox(CARD_X, y, CARD_W, listH, 52));

      let ry = y + 8;
      for (let i = 0; i < rowMeta.length; i += 1) {
        const { entry, nameLines, rowH } = rowMeta[i]!;
        if (i > 0) {
          parts.push(
            `<line x1="${CARD_X + 40}" y1="${ry}" x2="${CARD_X + CARD_W - 40}" y2="${ry}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
          );
        }
        const tone =
          entry.rank === 2 ? TONES.blue : entry.rank === 3 ? TONES.red : TONES.green;
        parts.push(
          `<circle cx="${CARD_X + 76}" cy="${ry + 62}" r="36" fill="${tone.bg}"/>` +
            svgSingleText(CARD_X + 76, ry + 73, String(entry.rank), 30, tone.fg, {
              fontFamily: FONT_MONO,
              fontWeight: 800,
              textAnchor: "middle"
            })
        );
        parts.push(
          svgTextLines({
            x: CARD_X + 136,
            y: ry + 66,
            lines: nameLines,
            fontSize: 38,
            lineHeight: 46,
            fill: INK_PRIMARY,
            fontWeight: 700
          })
        );
        parts.push(
          svgSingleText(
            CARD_X + CARD_W - 42,
            ry + 66,
            `${entry.count} 次`,
            38,
            INK_PRIMARY,
            { fontFamily: FONT_MONO, fontWeight: 800, textAnchor: "end" }
          )
        );
        let afterNameY = ry + 66 + (nameLines.length - 1) * 46;
        if (entry.lastTime) {
          afterNameY += 38;
          parts.push(
            svgSingleText(CARD_X + 136, afterNameY, `最近 · ${entry.lastTime}`, 24, INK_MUTED, {
              fontFamily: FONT_MONO
            })
          );
        }
        const trackW = CARD_W - 178;
        const trackY = ry + rowH - 38;
        const fillW = Math.max(18, Math.round((entry.count / maxCount) * trackW));
        parts.push(
          `<rect x="${CARD_X + 136}" y="${trackY}" width="${trackW}" height="18" rx="9" fill="${BORDER_DIVIDER}"/>` +
            `<rect x="${CARD_X + 136}" y="${trackY}" width="${fillW}" height="18" rx="9" fill="${tone.solid}"/>`
        );
        ry += rowH;
      }
      y += listH + 36;
    }
  }

  const footer = buildFooterSvg(y, `${botName.toUpperCase()} · FORK LEADERBOARD`, true);
  parts.push(footer.svg);
  return wrapCanvas(parts.join(""), "", Math.max(880, footer.nextY));
}

/* -------------------------------------------------------------------------- */
/* Template 4: changelog                                                      */
/* -------------------------------------------------------------------------- */

function renderChangelogSvg(payload: Record<string, unknown>): {
  svg: string;
  width: number;
  height: number;
} {
  const botName = toCleanTrimmed(payload["bot_name"], "pear");
  const versions = toArray(payload["versions"])
    .filter(isPlainRecord)
    .map((ver) => {
      const rawChanges = ver["changes"] ?? ver["items"] ?? [];
      const changes = Array.isArray(rawChanges)
        ? rawChanges.map((c) => toCleanTrimmed(c, "")).filter(Boolean)
        : typeof rawChanges === "string" && rawChanges.trim()
          ? [stripControlChars(rawChanges.trim())]
          : [];
      return {
        version: toCleanTrimmed(ver["version"], ""),
        date: toCleanTrimmed(ver["date"], ""),
        title: toCleanTrimmed(ver["title"], ""),
        changes
      };
    });

  const parts: string[] = [];
  let y = 58;

  // Masthead
  parts.push(
    svgSingleText(CARD_X, y + 20, "RELEASE NOTES", 22, INK_SECONDARY, {
      fontWeight: 700,
      letterSpacing: 3
    })
  );
  parts.push(svgSingleText(CARD_X, y + 86, "更新日志", 60, INK_PRIMARY, { fontWeight: 800 }));

  const badgeText = botName.toUpperCase();
  const badgeW = Math.min(340, estimatePillWidth(badgeText, 24, 24, 82));
  const badgeX = CARD_X + CARD_W - badgeW;
  parts.push(
    `<rect x="${badgeX}" y="${y + 24}" width="${badgeW}" height="58" rx="29" fill="#FFFFFF" stroke="#DADCE0" stroke-width="2"/>` +
      svgGoogleDots(badgeX + 26, y + 53, 6, 16) +
      svgSingleText(badgeX + 98, y + 62, badgeText, 24, INK_SECONDARY, {
        fontFamily: FONT_MONO,
        fontWeight: 700
      })
  );
  y += 126;

  if (versions.length === 0) {
    parts.push(svgCardBox(CARD_X, y, CARD_W, 380, 52));
    parts.push(
      svgSingleText(DEFAULT_CANVAS_WIDTH / 2, y + 190, "暂时还没有更新记录", 38, INK_PRIMARY, {
        fontWeight: 700,
        textAnchor: "middle"
      })
    );
    y += 420;
  } else {
    for (const ver of versions) {
      const vLabel = ver.version ? `v${ver.version}` : "未命名版本";
      const titleLines = ver.title ? wrapText(ver.title, calcMaxUnits(CARD_W - 96, 42, true), 3) : [];
      const changeBlocks = ver.changes.map((ch) =>
        wrapText(ch, calcMaxUnits(CARD_W - 172, 33), 6)
      );

      let cardInner = 112; // vhead
      if (titleLines.length > 0) {
        cardInner += titleLines.length * 56 + 26;
      }
      for (const lines of changeBlocks) {
        cardInner += Math.max(54, lines.length * 48) + 26;
      }
      cardInner += 88; // footer inside release card
      const cardH = Math.max(360, cardInner);

      parts.push(svgCardBox(CARD_X, y, CARD_W, cardH, 52));
      const vW = Math.min(340, estimatePillWidth(vLabel, 28, 28));
      parts.push(
        svgPill(CARD_X + 48, y + 44, vW, 56, vLabel, GOOGLE_BLUE_DARK, GOOGLE_BLUE_DARK, "#FFFFFF", 28, {
          fontFamily: FONT_MONO,
          fontWeight: 800
        })
      );
      if (ver.date) {
        parts.push(
          svgSingleText(CARD_X + 48 + vW + 24, y + 81, ver.date, 28, INK_SECONDARY, {
            fontFamily: FONT_MONO,
            fontWeight: 600
          })
        );
      }

      let cy = y + 148;
      if (titleLines.length > 0) {
        parts.push(
          svgTextLines({
            x: CARD_X + 48,
            y: cy,
            lines: titleLines,
            fontSize: 42,
            lineHeight: 56,
            fill: INK_PRIMARY,
            fontWeight: 800
          })
        );
        cy += titleLines.length * 56 + 22;
      }

      for (const lines of changeBlocks) {
        const chkCx = CARD_X + 74;
        const chkCy = cy - 11;
        parts.push(
          `<circle cx="${chkCx}" cy="${chkCy}" r="24" fill="${GOOGLE_GREEN_TINT}"/>` +
            `<path d="M${chkCx - 10} ${chkCy} L${chkCx - 3} ${chkCy + 7} L${chkCx + 11} ${chkCy - 7}" fill="none" stroke="${GOOGLE_GREEN}" stroke-width="5" stroke-linecap="round" stroke-linejoin="round"/>`
        );
        parts.push(
          svgTextLines({
            x: CARD_X + 122,
            y: cy,
            lines,
            fontSize: 33,
            lineHeight: 48,
            fill: INK_PRIMARY
          })
        );
        cy += Math.max(54, lines.length * 48) + 26;
      }

      const footY = y + cardH - 64;
      parts.push(
        `<line x1="${CARD_X + 48}" y1="${footY}" x2="${CARD_X + CARD_W - 48}" y2="${footY}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
      );
      parts.push(
        svgSingleText(
          CARD_X + 48,
          footY + 38,
          `${botName.toUpperCase()} · RELEASE NOTES`,
          22,
          INK_MUTED,
          { fontFamily: FONT_MONO, fontWeight: 700, letterSpacing: 2 }
        )
      );
      parts.push(svgGoogleDots(CARD_X + CARD_W - 104, footY + 30, 6, 16));

      y += cardH + 28;
    }
  }

  return wrapCanvas(parts.join(""), "", Math.max(760, y + 36));
}

/* -------------------------------------------------------------------------- */
/* Template 5: compact                                                        */
/* -------------------------------------------------------------------------- */

function renderCompactSvg(payload: Record<string, unknown>): {
  svg: string;
  width: number;
  height: number;
} {
  const groupName = toCleanTrimmed(payload["group_name"], "群聊日报");
  const date = toCleanTrimmed(payload["date"], "--");
  const titleLabel = toCleanTrimmed(payload["title_label"], "24H 群聊小报");
  const hasGap = Boolean(payload["has_gap"]);
  const headline = toCleanTrimmed(payload["headline"], "今日群内聊天活跃。");
  const stats = isPlainRecord(payload["stats"]) ? payload["stats"] : {};
  const totalMsgs = Math.max(0, Math.round(toFiniteNumber(stats["total"], 0)));
  const speakers = Math.max(0, Math.round(toFiniteNumber(stats["speakers"], 0)));
  const hourly = toArray(stats["hourly"]).slice(0, 24).map((v) => Math.max(0, toFiniteNumber(v, 0)));
  while (hourly.length < 24) {
    hourly.push(0);
  }
  const maxHourly = Math.max(0, ...hourly);
  const peakIdx = maxHourly > 0 ? hourly.indexOf(maxHourly) : -1;
  const peakLabel = peakIdx >= 0 ? `${String(peakIdx).padStart(2, "0")}:00` : "--";

  const topMembers = toArray(stats["top_members"])
    .filter(isPlainRecord)
    .slice(0, 5)
    .map((m) => ({
      name: toCleanTrimmed(m["name"], "群友"),
      count: Math.max(0, Math.round(toFiniteNumber(m["count"], 0)))
    }));
  const keywords = toArray(stats["keywords"])
    .map((k) => toCleanTrimmed(k, ""))
    .filter(Boolean);
  const topics = toArray(payload["topics"])
    .filter(isPlainRecord)
    .map((t) => ({
      title: toCleanTrimmed(t["title"], ""),
      summary: toCleanTrimmed(t["summary"], "")
    }))
    .filter((t) => t.title || t.summary);
  const quotes = toArray(payload["quotes"])
    .filter(isPlainRecord)
    .map((q) => ({
      text: toCleanTrimmed(q["text"], ""),
      nickname: toCleanTrimmed(q["nickname"], "群友")
    }))
    .filter((q) => q.text);

  const parts: string[] = [];
  let y = 56;

  // Masthead
  parts.push(svgGoogleDots(CARD_X + 6, y + 12, 6, 16));
  parts.push(
    svgSingleText(CARD_X + 82, y + 20, `DAILY DIGEST · ${titleLabel}`, 22, INK_SECONDARY, {
      fontWeight: 700,
      letterSpacing: 2.5
    })
  );
  const dateW = Math.min(260, estimatePillWidth(date, 24, 22));
  parts.push(
    svgPill(CARD_X + CARD_W - dateW, y + 2, dateW, 50, date, "#FFFFFF", "#DADCE0", INK_SECONDARY, 24, {
      fontFamily: FONT_MONO
    })
  );
  if (hasGap) {
    const warnText = "部分消息可能有遗漏";
    const warnW = estimatePillWidth(warnText, 22, 20);
    parts.push(
      svgPill(
        CARD_X + CARD_W - warnW,
        y + 62,
        warnW,
        46,
        warnText,
        GOOGLE_YELLOW_TINT,
        GOOGLE_YELLOW_BORDER,
        GOOGLE_YELLOW_TEXT,
        22
      )
    );
  }
  const titleMaxW = CARD_W - Math.max(dateW, hasGap ? 260 : 0) - 24;
  const gLines = wrapText(groupName, calcMaxUnits(titleMaxW, 58, true), 2);
  parts.push(
    svgTextLines({
      x: CARD_X,
      y: y + 86,
      lines: gLines,
      fontSize: 58,
      lineHeight: 68,
      fill: INK_PRIMARY,
      fontWeight: 800
    })
  );
  y += Math.max(hasGap ? 132 : 112, 34 + gLines.length * 68) + 18;

  // Headline card
  const hlLines = wrapText(headline, calcMaxUnits(CARD_W - 104, 42, true), 6);
  const hlH = 92 + hlLines.length * 56 + 34;
  parts.push(svgCardBox(CARD_X, y, CARD_W, hlH, 48, "url(#blueSoftGrad)", GOOGLE_BLUE_BORDER, 2));
  parts.push(svgLeftAccentBar("compactHeadlineClip", CARD_X, y, CARD_W, hlH, 48, GOOGLE_BLUE_DARK));
  parts.push(svgSparkleIcon(CARD_X + 60, y + 50, 0.9, GOOGLE_BLUE_DARK));
  parts.push(
    svgSingleText(CARD_X + 86, y + 58, "今日主线", 24, GOOGLE_BLUE_DARK, {
      fontWeight: 800,
      letterSpacing: 2.5
    })
  );
  parts.push(
    svgTextLines({
      x: CARD_X + 48,
      y: y + 114,
      lines: hlLines,
      fontSize: 42,
      lineHeight: 56,
      fill: INK_PRIMARY,
      fontWeight: 800
    })
  );
  y += hlH + 24;

  // 3 KPI squircles
  const kpiGap = 20;
  const kpiW = (CARD_W - kpiGap * 2) / 3;
  const kpiH = 162;
  const kpis: Array<{ label: string; value: string; tone: TonePalette }> = [
    { label: "消息总数", value: String(totalMsgs), tone: TONES.blue },
    { label: "发言人数", value: String(speakers), tone: TONES.green },
    { label: "高峰时段", value: peakLabel, tone: TONES.yellow }
  ];
  for (let i = 0; i < kpis.length; i += 1) {
    const kpi = kpis[i]!;
    const kx = CARD_X + i * (kpiW + kpiGap);
    parts.push(svgCardBox(kx, y, kpiW, kpiH, 44, kpi.tone.bg, kpi.tone.border, 2));
    parts.push(svgSingleText(kx + 28, y + 54, kpi.label, 25, kpi.tone.fg, { fontWeight: 700 }));
    parts.push(
      svgSingleText(kx + 28, y + 122, kpi.value, 54, kpi.tone.fg, {
        fontFamily: FONT_MONO,
        fontWeight: 800
      })
    );
  }
  y += kpiH + 24;

  // 24h bar chart
  const chartCardH = 382;
  parts.push(svgCardBox(CARD_X, y, CARD_W, chartCardH, 48));
  parts.push(svgSingleText(CARD_X + 40, y + 56, "24 小时活跃", 34, INK_PRIMARY, { fontWeight: 800 }));
  if (peakIdx >= 0) {
    const pText = `峰值 ${peakLabel}`;
    const pW = estimatePillWidth(pText, 24, 20);
    parts.push(
      svgPill(
        CARD_X + CARD_W - 40 - pW,
        y + 24,
        pW,
        46,
        pText,
        GOOGLE_BLUE_TINT,
        GOOGLE_BLUE_BORDER,
        GOOGLE_BLUE_DARK,
        24,
        { fontFamily: FONT_MONO }
      )
    );
  }
  parts.push(svgBarChart(CARD_X + 40, y + 96, CARD_W - 80, 224, hourly, true));
  y += chartCardH + 24;

  // Top members
  if (topMembers.length > 0) {
    const maxMember = Math.max(1, topMembers[0]?.count ?? 1);
    const mCardH = 104 + topMembers.length * 80 + 20;
    parts.push(svgCardBox(CARD_X, y, CARD_W, mCardH, 48));
    parts.push(
      svgSingleText(CARD_X + 40, y + 58, "活跃群友 Top 5", 34, INK_PRIMARY, { fontWeight: 800 })
    );
    const rankColors: readonly TonePalette[] = [
      TONES.blue,
      TONES.red,
      TONES.yellow,
      TONES.green,
      TONES.blue
    ];
    let my = y + 124;
    for (let i = 0; i < topMembers.length; i += 1) {
      const m = topMembers[i]!;
      const tone = rankColors[i % rankColors.length]!;
      parts.push(
        `<circle cx="${CARD_X + 68}" cy="${my - 10}" r="26" fill="${tone.bg}"/>` +
          svgSingleText(CARD_X + 68, my - 1, String(i + 1), 26, tone.fg, {
            fontFamily: FONT_MONO,
            fontWeight: 800,
            textAnchor: "middle"
          })
      );
      const displayName = truncateLineToUnits(m.name, 12);
      parts.push(svgSingleText(CARD_X + 114, my, displayName, 32, INK_PRIMARY, { fontWeight: 700 }));
      const trackX = CARD_X + 340;
      const trackW = CARD_W - 470;
      const fillW = Math.max(14, Math.round((m.count / maxMember) * trackW));
      parts.push(
        `<rect x="${trackX}" y="${my - 20}" width="${trackW}" height="20" rx="10" fill="${BORDER_DIVIDER}"/>` +
          `<rect x="${trackX}" y="${my - 20}" width="${fillW}" height="20" rx="10" fill="${GOOGLE_BLUE_DARK}"/>`
      );
      parts.push(
        svgSingleText(CARD_X + CARD_W - 42, my, String(m.count), 32, INK_PRIMARY, {
          fontFamily: FONT_MONO,
          fontWeight: 800,
          textAnchor: "end"
        })
      );
      my += 80;
    }
    y += mCardH + 24;
  }

  // Keywords
  if (keywords.length > 0) {
    const chipRows: Array<Array<{ text: string; w: number; color: string }>> = [];
    const maxRowW = CARD_W - 80;
    let curRow: Array<{ text: string; w: number; color: string }> = [];
    let curW = 0;
    const hashColors = [GOOGLE_BLUE, GOOGLE_RED, GOOGLE_YELLOW_DARK, GOOGLE_GREEN];
    for (let i = 0; i < keywords.length; i += 1) {
      const kw = truncateLineToUnits(keywords[i]!, 24);
      const chipText = `# ${kw}`;
      const w = Math.min(maxRowW, estimatePillWidth(chipText, 28, 24));
      if (curRow.length > 0 && curW + 14 + w > maxRowW) {
        chipRows.push(curRow);
        curRow = [];
        curW = 0;
      }
      curRow.push({ text: kw, w, color: hashColors[i % hashColors.length]! });
      curW += (curRow.length > 1 ? 14 : 0) + w;
    }
    if (curRow.length > 0) {
      chipRows.push(curRow);
    }
    const kwCardH = 104 + chipRows.length * 72 + 24;
    parts.push(svgCardBox(CARD_X, y, CARD_W, kwCardH, 48));
    parts.push(svgSingleText(CARD_X + 40, y + 58, "热门关键词", 34, INK_PRIMARY, { fontWeight: 800 }));
    let cy = y + 96;
    for (const row of chipRows) {
      let cx = CARD_X + 40;
      for (const chip of row) {
        parts.push(
          `<rect x="${cx}" y="${cy}" width="${chip.w}" height="56" rx="28" fill="${SURFACE_SOFT}" stroke="#DADCE0" stroke-width="2"/>` +
            svgSingleText(cx + 24, cy + 38, "#", 28, chip.color, { fontWeight: 800 }) +
            svgSingleText(cx + 50, cy + 38, chip.text, 28, INK_PRIMARY, { fontWeight: 600 })
        );
        cx += chip.w + 14;
      }
      cy += 72;
    }
    y += kwCardH + 24;
  }

  // Topics
  if (topics.length > 0) {
    const topicLayouts = topics.map((t) => {
      const tLines = t.title ? wrapText(t.title, calcMaxUnits(CARD_W - 170, 34, true), 3) : [];
      const sLines = t.summary ? wrapText(t.summary, calcMaxUnits(CARD_W - 170, 29), 5) : [];
      const h = Math.max(82, tLines.length * 46 + (sLines.length > 0 ? 12 + sLines.length * 42 : 0)) + 44;
      return { tLines, sLines, h };
    });
    const tCardH = 98 + topicLayouts.reduce((s, r) => s + r.h, 0) + 12;
    parts.push(svgCardBox(CARD_X, y, CARD_W, tCardH, 48));
    parts.push(svgSingleText(CARD_X + 40, y + 58, "今日话题", 34, INK_PRIMARY, { fontWeight: 800 }));
    let ty = y + 96;
    for (let i = 0; i < topicLayouts.length; i += 1) {
      const row = topicLayouts[i]!;
      if (i > 0) {
        parts.push(
          `<line x1="${CARD_X + 40}" y1="${ty}" x2="${CARD_X + CARD_W - 40}" y2="${ty}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
        );
      }
      const idxLabel = String(i + 1).padStart(2, "0");
      parts.push(
        svgPill(
          CARD_X + 40,
          ty + 22,
          68,
          44,
          idxLabel,
          GOOGLE_BLUE_TINT,
          GOOGLE_BLUE_BORDER,
          GOOGLE_BLUE_DARK,
          25,
          { fontFamily: FONT_MONO, fontWeight: 800 }
        )
      );
      let textY = ty + 54;
      if (row.tLines.length > 0) {
        parts.push(
          svgTextLines({
            x: CARD_X + 128,
            y: textY,
            lines: row.tLines,
            fontSize: 34,
            lineHeight: 46,
            fill: INK_PRIMARY,
            fontWeight: 700
          })
        );
        textY += row.tLines.length * 46 + 8;
      }
      if (row.sLines.length > 0) {
        parts.push(
          svgTextLines({
            x: CARD_X + 128,
            y: textY,
            lines: row.sLines,
            fontSize: 29,
            lineHeight: 42,
            fill: INK_SECONDARY
          })
        );
      }
      ty += row.h;
    }
    y += tCardH + 28;
  }

  // Quotes
  if (quotes.length > 0) {
    parts.push(svgSingleText(CARD_X, y + 32, "金句摘录", 38, INK_PRIMARY, { fontWeight: 800 }));
    y += 56;
    for (let i = 0; i < quotes.length; i += 1) {
      const q = quotes[i]!;
      const qLines = wrapText(q.text, calcMaxUnits(CARD_W - 96, 35), 6);
      const qH = 56 + qLines.length * 52 + 54;
      parts.push(svgCardBox(CARD_X, y, CARD_W, qH, 48));
      parts.push(
        svgSingleText(
          CARD_X + CARD_W - 44,
          y + 114,
          "“",
          140,
          i % 2 === 0 ? GOOGLE_BLUE_BORDER : GOOGLE_GREEN_BORDER,
          { fontWeight: 800, textAnchor: "end" }
        )
      );
      parts.push(
        svgTextLines({
          x: CARD_X + 44,
          y: y + 72,
          lines: qLines,
          fontSize: 35,
          lineHeight: 52,
          fill: INK_PRIMARY,
          fontWeight: 500
        })
      );
      parts.push(
        svgSingleText(
          CARD_X + CARD_W - 44,
          y + qH - 30,
          `— ${truncateLineToUnits(q.nickname, 22)}`,
          27,
          INK_SECONDARY,
          { fontWeight: 600, textAnchor: "end" }
        )
      );
      y += qH + 22;
    }
  }

  return wrapCanvas(parts.join(""), "", Math.max(1280, y + 32));
}

/* -------------------------------------------------------------------------- */
/* Template 6: token_daily (HARD REDLINE: stripModelNames on ALL text fields) */
/* -------------------------------------------------------------------------- */

function renderTokenDailySvg(payload: Record<string, unknown>): {
  svg: string;
  width: number;
  height: number;
} {
  // Every dynamic text field passes through redactSensitiveLeaks(..., { stripModelNames: true }).
  // Numeric fields are strictly coerced to finite numbers so strings can never sneak through.
  const botName = toBillText(payload["bot_name"], "梨🐱");
  const scheduleTime = toBillText(payload["schedule_time"], "23:05");
  const billDate = toBillText(payload["date"], "--");
  const costSource = toBillText(payload["cost_source"], "估算");
  const costDisplay = toBillText(payload["cost_display"], "¥0.00");
  const costAnalogy = toBillText(payload["cost_analogy"], "几乎没怎么花电费");
  const readAnalogy = toBillText(payload["read_analogy"], "今天还没读多少字");
  const calls = Math.max(0, Math.round(toFiniteNumber(payload["calls"], 0)));
  const chatCalls = Math.max(0, Math.round(toFiniteNumber(payload["chat_calls"], 0)));
  const ocrCalls = Math.max(0, Math.round(toFiniteNumber(payload["ocr_calls"], 0)));
  const readWan = toBillText(payload["read_wan"], "0");
  const outWan = toBillText(payload["out_wan"], "0");
  const cacheHitPct = Math.max(0, Math.min(100, toFiniteNumber(payload["cache_hit_pct"], 0)));
  const inTotal = Math.max(0, Math.round(toFiniteNumber(payload["in_total"], 0)));
  const outTotal = Math.max(0, Math.round(toFiniteNumber(payload["out_total"], 0)));
  const reasoning = Math.max(0, Math.round(toFiniteNumber(payload["reasoning"], 0)));
  const avgSec = Math.max(0, toFiniteNumber(payload["avg_sec"], 0));
  const hourly = toArray(payload["hourly_calls"])
    .slice(0, 24)
    .map((v) => Math.max(0, toFiniteNumber(v, 0)));
  while (hourly.length < 24) {
    hourly.push(0);
  }
  const maxHourly = Math.max(0, ...hourly);
  const peakHour = toBillText(payload["peak_hour"], "--");
  const peakCalls = Math.max(0, Math.round(toFiniteNumber(payload["peak_calls"], 0)));

  const parts: string[] = [];
  let y = 56;

  // Masthead
  parts.push(svgGoogleDots(CARD_X + 6, y + 12, 6, 16));
  parts.push(
    svgSingleText(CARD_X + 82, y + 20, "PEAR DAILY BILL · 每日营业账单", 22, INK_SECONDARY, {
      fontWeight: 700,
      letterSpacing: 2.5
    })
  );
  const dateW = Math.min(280, estimatePillWidth(billDate, 24, 22));
  parts.push(
    svgPill(
      CARD_X + CARD_W - dateW,
      y + 2,
      dateW,
      50,
      billDate,
      "#FFFFFF",
      "#DADCE0",
      INK_SECONDARY,
      24,
      { fontFamily: FONT_MONO }
    )
  );
  const titleLines = wrapText(`${botName} 今日开销日报`, calcMaxUnits(CARD_W - dateW - 24, 54, true), 2);
  parts.push(
    svgTextLines({
      x: CARD_X,
      y: y + 84,
      lines: titleLines,
      fontSize: 54,
      lineHeight: 64,
      fill: INK_PRIMARY,
      fontWeight: 800
    })
  );
  const subY = y + 84 + (titleLines.length - 1) * 64 + 42;
  const subLines = wrapText(
    `每天 ${scheduleTime} 自动播报 · 陪大家聊天用了多少字、花了多少电费`,
    calcMaxUnits(CARD_W, 25),
    2
  );
  parts.push(
    svgTextLines({
      x: CARD_X,
      y: subY,
      lines: subLines,
      fontSize: 25,
      lineHeight: 36,
      fill: INK_SECONDARY,
      fontWeight: 500
    })
  );
  y = subY + subLines.length * 36 + 24;

  // Hero cost card
  const analogyLines = wrapText(costAnalogy, calcMaxUnits(CARD_W - 120, 26, true), 2);
  const costLines = wrapText(costDisplay, calcMaxUnits(CARD_W - 120, 82, true), 2);
  const heroSubLines = wrapText(
    `共营业 ${calls} 次（群聊 ${chatCalls} 次 · 认人识图 ${ocrCalls} 次）`,
    calcMaxUnits(CARD_W - 104, 28, true),
    2
  );
  const heroH = 92 + costLines.length * 90 + (analogyLines.length > 0 ? 64 : 0) + heroSubLines.length * 40 + 40;
  parts.push(
    svgCardBox(CARD_X, y, CARD_W, heroH, 52, "url(#billHeroGrad)", GOOGLE_YELLOW_BORDER, 2)
  );
  parts.push(
    svgLeftAccentBar("billHeroClip", CARD_X, y, CARD_W, heroH, 52, "url(#accentBlueYellow)")
  );
  parts.push(
    svgSingleText(CARD_X + 52, y + 54, `今日电费账单（${costSource}）`, 25, GOOGLE_YELLOW_TEXT, {
      fontWeight: 800,
      letterSpacing: 1.5
    })
  );
  let hy = y + 140;
  parts.push(
    svgTextLines({
      x: CARD_X + 52,
      y: hy,
      lines: costLines,
      fontSize: 82,
      lineHeight: 90,
      fill: INK_PRIMARY,
      fontFamily: FONT_MONO,
      fontWeight: 800
    })
  );
  hy += (costLines.length - 1) * 90 + 30;
  if (analogyLines.length > 0) {
    const aText = analogyLines[0]!;
    const aW = Math.min(CARD_W - 104, estimatePillWidth(aText, 26, 24));
    parts.push(
      svgPill(CARD_X + 52, hy, aW, 52, aText, "#FFFFFF", GOOGLE_YELLOW_BORDER, GOOGLE_YELLOW_TEXT, 26)
    );
    hy += 88;
  }
  parts.push(
    svgTextLines({
      x: CARD_X + 52,
      y: hy,
      lines: heroSubLines,
      fontSize: 28,
      lineHeight: 40,
      fill: INK_SECONDARY,
      fontWeight: 600
    })
  );
  y += heroH + 24;

  // 3 KPI squircles
  const kpiGap = 20;
  const kpiW = (CARD_W - kpiGap * 2) / 3;
  const kpiH = 158;
  const kpis: Array<{ label: string; value: string; tone: TonePalette }> = [
    { label: "读了多少字", value: truncateLineToUnits(readWan, 10), tone: TONES.blue },
    { label: "回复多少字", value: truncateLineToUnits(outWan, 10), tone: TONES.green },
    { label: "记忆省脑力", value: `${cacheHitPct.toFixed(1)}%`, tone: TONES.yellow }
  ];
  for (let i = 0; i < kpis.length; i += 1) {
    const kpi = kpis[i]!;
    const kx = CARD_X + i * (kpiW + kpiGap);
    parts.push(svgCardBox(kx, y, kpiW, kpiH, 44, kpi.tone.bg, kpi.tone.border, 2));
    parts.push(svgSingleText(kx + 26, y + 52, kpi.label, 25, kpi.tone.fg, { fontWeight: 700 }));
    parts.push(
      svgSingleText(kx + 26, y + 118, kpi.value, 46, kpi.tone.fg, {
        fontFamily: FONT_MONO,
        fontWeight: 800
      })
    );
  }
  y += kpiH + 24;

  // Reading analogy card
  const readLines = wrapText(readAnalogy, calcMaxUnits(CARD_W - 84, 34, true), 4);
  const footNote = `原始计量：输入 ${inTotal} · 输出 ${outTotal} Token（含思考 ${reasoning}）· 均响应 ${avgSec.toFixed(1)}s`;
  const footLines = wrapText(footNote, calcMaxUnits(CARD_W - 84, 23), 3);
  const readCardH = 92 + readLines.length * 48 + 30 + footLines.length * 34 + 34;
  parts.push(svgCardBox(CARD_X, y, CARD_W, readCardH, 48));
  parts.push(
    svgSingleText(CARD_X + 40, y + 56, "今日阅读量折算", 34, INK_PRIMARY, { fontWeight: 800 })
  );
  const rTextY = y + 112;
  parts.push(
    svgTextLines({
      x: CARD_X + 40,
      y: rTextY,
      lines: readLines,
      fontSize: 34,
      lineHeight: 48,
      fill: INK_PRIMARY,
      fontWeight: 700
    })
  );
  const rDivY = rTextY + (readLines.length - 1) * 48 + 30;
  parts.push(
    `<line x1="${CARD_X + 40}" y1="${rDivY}" x2="${CARD_X + CARD_W - 40}" y2="${rDivY}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
  );
  parts.push(
    svgTextLines({
      x: CARD_X + 40,
      y: rDivY + 34,
      lines: footLines,
      fontSize: 23,
      lineHeight: 34,
      fill: INK_MUTED,
      fontFamily: FONT_MONO
    })
  );
  y += readCardH + 24;

  // 24h distribution card
  const chartCardH = 390;
  parts.push(svgCardBox(CARD_X, y, CARD_W, chartCardH, 48));
  parts.push(
    svgSingleText(CARD_X + 40, y + 56, "24 小时营业分布", 34, INK_PRIMARY, { fontWeight: 800 })
  );
  if (maxHourly > 0) {
    const pText = `高峰 ${peakHour}（${peakCalls} 次）`;
    const pW = Math.min(400, estimatePillWidth(pText, 23, 20));
    parts.push(
      svgPill(
        CARD_X + CARD_W - 40 - pW,
        y + 24,
        pW,
        46,
        truncateLineToUnits(pText, 26),
        GOOGLE_BLUE_TINT,
        GOOGLE_BLUE_BORDER,
        GOOGLE_BLUE_DARK,
        23,
        { fontFamily: FONT_MONO }
      )
    );
  }
  parts.push(svgBarChart(CARD_X + 40, y + 100, CARD_W - 80, 224, hourly, true));
  y += chartCardH + 34;

  const footer = buildFooterSvg(y, `${botName} 自动播报 · 仅统计本群营业消耗 · 每天 ${scheduleTime}`);
  parts.push(footer.svg);
  return wrapCanvas(parts.join(""), "", Math.max(1460, footer.nextY));
}

/* -------------------------------------------------------------------------- */
/* Template 7: research                                                       */
/* -------------------------------------------------------------------------- */

function renderResearchSvg(payload: Record<string, unknown>): {
  svg: string;
  width: number;
  height: number;
} {
  const botName = toCleanTrimmed(payload["bot_name"], "pear");
  const title = toCleanTrimmed(payload["title"], "深度调研报告");
  const subtitle = toCleanTrimmed(payload["subtitle"], "");
  const date = toCleanTrimmed(payload["date"], "");
  const groupName = toCleanTrimmed(payload["group_name"], "");
  const shortId = toCleanTrimmed(payload["short_id"], "");
  const summary = toCleanTrimmed(payload["summary"], "暂无摘要。");

  const findings = toArray(payload["findings"]).map((item) => {
    if (typeof item === "string") {
      return { title: "", body: stripControlChars(item.trim()), tag: "" };
    }
    if (isPlainRecord(item)) {
      return {
        title: toCleanTrimmed(item["title"], toCleanTrimmed(item["heading"], "")),
        body: toCleanTrimmed(
          item["detail"],
          toCleanTrimmed(item["summary"], toCleanTrimmed(item["text"], ""))
        ),
        tag: toCleanTrimmed(item["tag"], toCleanTrimmed(item["confidence"], ""))
      };
    }
    return { title: "", body: "", tag: "" };
  }).filter((f) => f.title || f.body);

  const sources = toArray(payload["sources"]).map((item) => {
    if (typeof item === "string") {
      return { title: "", url: stripControlChars(item.trim()) };
    }
    if (isPlainRecord(item)) {
      return {
        title: toCleanTrimmed(item["title"], toCleanTrimmed(item["domain"], "")),
        url: toCleanTrimmed(item["url"], toCleanTrimmed(item["link"], ""))
      };
    }
    return { title: "", url: "" };
  }).filter((s) => s.title || s.url);

  const parts: string[] = [];
  let y = 56;

  // Masthead
  parts.push(svgGoogleDots(CARD_X + 6, y + 12, 6, 16));
  parts.push(
    svgSingleText(CARD_X + 82, y + 20, "DEEP RESEARCH · 深度调研报告", 22, INK_SECONDARY, {
      fontWeight: 700,
      letterSpacing: 2.5
    })
  );
  let rightOffset = 0;
  if (date) {
    const dW = Math.min(240, estimatePillWidth(date, 23, 20));
    parts.push(
      svgPill(CARD_X + CARD_W - dW, y, dW, 46, date, "#FFFFFF", "#DADCE0", INK_SECONDARY, 23, {
        fontFamily: FONT_MONO
      })
    );
    rightOffset = dW + 12;
  }
  if (shortId) {
    const idText = `#${shortId}`;
    const idW = Math.min(180, estimatePillWidth(idText, 22, 18));
    parts.push(
      svgPill(
        CARD_X + CARD_W - rightOffset - idW,
        y,
        idW,
        46,
        idText,
        GOOGLE_BLUE_TINT,
        GOOGLE_BLUE_BORDER,
        GOOGLE_BLUE_DARK,
        22,
        { fontFamily: FONT_MONO }
      )
    );
  }
  const titleLines = wrapText(title, calcMaxUnits(CARD_W, 52, true), 4);
  parts.push(
    svgTextLines({
      x: CARD_X,
      y: y + 96,
      lines: titleLines,
      fontSize: 52,
      lineHeight: 64,
      fill: INK_PRIMARY,
      fontWeight: 800
    })
  );
  y += 96 + (titleLines.length - 1) * 64 + 36;

  if (subtitle || groupName) {
    const subParts = [subtitle, groupName].filter(Boolean).join(" · ");
    const subLines = wrapText(subParts, calcMaxUnits(CARD_W, 27), 2);
    parts.push(
      svgTextLines({
        x: CARD_X,
        y: y + 10,
        lines: subLines,
        fontSize: 27,
        lineHeight: 38,
        fill: INK_SECONDARY,
        fontWeight: 500
      })
    );
    y += subLines.length * 38 + 22;
  } else {
    y += 14;
  }

  // Summary Hero Card
  const sumLines = wrapText(summary, calcMaxUnits(CARD_W - 104, 33), 10);
  const sumH = 92 + sumLines.length * 48 + 38;
  parts.push(svgCardBox(CARD_X, y, CARD_W, sumH, 48, "url(#blueSoftGrad)", GOOGLE_BLUE_BORDER, 2));
  parts.push(svgLeftAccentBar("researchSummaryClip", CARD_X, y, CARD_W, sumH, 48, GOOGLE_BLUE));
  parts.push(svgSparkleIcon(CARD_X + 58, y + 50, 0.9, GOOGLE_BLUE_DARK));
  parts.push(
    svgSingleText(CARD_X + 86, y + 58, "核心结论", 25, GOOGLE_BLUE_DARK, {
      fontWeight: 800,
      letterSpacing: 2.5
    })
  );
  parts.push(
    svgTextLines({
      x: CARD_X + 48,
      y: y + 114,
      lines: sumLines,
      fontSize: 33,
      lineHeight: 48,
      fill: INK_PRIMARY,
      fontWeight: 500
    })
  );
  y += sumH + 26;

  // Findings
  if (findings.length > 0) {
    const findingLayouts = findings.map((f, idx) => {
      const tone = TONES[TONE_CYCLE[idx % TONE_CYCLE.length]!];
      const fTitleLines = f.title ? wrapText(f.title, calcMaxUnits(CARD_W - 180, 34, true), 3) : [];
      const fBodyLines = f.body ? wrapText(f.body, calcMaxUnits(CARD_W - 180, 29), 8) : [];
      const h =
        Math.max(
          74,
          fTitleLines.length * 46 + (fBodyLines.length > 0 ? (fTitleLines.length > 0 ? 10 : 0) + fBodyLines.length * 42 : 0)
        ) + 48;
      return { f, tone, fTitleLines, fBodyLines, h };
    });
    const fCardH = 98 + findingLayouts.reduce((s, r) => s + r.h, 0) + 12;
    parts.push(svgCardBox(CARD_X, y, CARD_W, fCardH, 48));
    parts.push(svgSingleText(CARD_X + 40, y + 58, "关键发现", 34, INK_PRIMARY, { fontWeight: 800 }));
    let fy = y + 96;
    for (let i = 0; i < findingLayouts.length; i += 1) {
      const row = findingLayouts[i]!;
      if (i > 0) {
        parts.push(
          `<line x1="${CARD_X + 40}" y1="${fy}" x2="${CARD_X + CARD_W - 40}" y2="${fy}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
        );
      }
      parts.push(
        svgPill(
          CARD_X + 40,
          fy + 22,
          68,
          44,
          String(i + 1).padStart(2, "0"),
          row.tone.bg,
          row.tone.border,
          row.tone.fg,
          24,
          { fontFamily: FONT_MONO, fontWeight: 800 }
        )
      );
      let ty = fy + 54;
      if (row.fTitleLines.length > 0) {
        parts.push(
          svgTextLines({
            x: CARD_X + 128,
            y: ty,
            lines: row.fTitleLines,
            fontSize: 34,
            lineHeight: 46,
            fill: INK_PRIMARY,
            fontWeight: 700
          })
        );
        ty += row.fTitleLines.length * 46 + 6;
      }
      if (row.fBodyLines.length > 0) {
        parts.push(
          svgTextLines({
            x: CARD_X + 128,
            y: ty,
            lines: row.fBodyLines,
            fontSize: 29,
            lineHeight: 42,
            fill: INK_SECONDARY
          })
        );
      }
      fy += row.h;
    }
    y += fCardH + 26;
  }

  // Sources
  if (sources.length > 0) {
    const srcLayouts = sources.map((s) => {
      const labelLines = s.title ? wrapText(s.title, calcMaxUnits(CARD_W - 150, 28, true), 2) : [];
      const urlLines = s.url ? wrapText(s.url, calcMaxUnits(CARD_W - 150, 23), 3) : [];
      const h =
        Math.max(
          54,
          labelLines.length * 38 + (urlLines.length > 0 ? (labelLines.length > 0 ? 6 : 0) + urlLines.length * 32 : 0)
        ) + 34;
      return { labelLines, urlLines, h };
    });
    const sCardH = 98 + srcLayouts.reduce((s, r) => s + r.h, 0) + 12;
    parts.push(svgCardBox(CARD_X, y, CARD_W, sCardH, 48));
    parts.push(svgSingleText(CARD_X + 40, y + 58, "参考来源", 34, INK_PRIMARY, { fontWeight: 800 }));
    let sy = y + 96;
    for (let i = 0; i < srcLayouts.length; i += 1) {
      const row = srcLayouts[i]!;
      if (i > 0) {
        parts.push(
          `<line x1="${CARD_X + 40}" y1="${sy}" x2="${CARD_X + CARD_W - 40}" y2="${sy}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
        );
      }
      parts.push(
        svgSingleText(CARD_X + 40, sy + 44, `[${i + 1}]`, 24, GOOGLE_BLUE_DARK, {
          fontFamily: FONT_MONO,
          fontWeight: 700
        })
      );
      let ty = sy + 44;
      if (row.labelLines.length > 0) {
        parts.push(
          svgTextLines({
            x: CARD_X + 106,
            y: ty,
            lines: row.labelLines,
            fontSize: 28,
            lineHeight: 38,
            fill: INK_PRIMARY,
            fontWeight: 600
          })
        );
        ty += row.labelLines.length * 38 + 4;
      }
      if (row.urlLines.length > 0) {
        parts.push(
          svgTextLines({
            x: CARD_X + 106,
            y: ty,
            lines: row.urlLines,
            fontSize: 23,
            lineHeight: 32,
            fill: GOOGLE_BLUE_DARK,
            fontFamily: FONT_MONO
          })
        );
      }
      sy += row.h;
    }
    y += sCardH + 34;
  }

  const footerText = shortId
    ? `${botName.toUpperCase()} · DEEP RESEARCH · #${shortId}`
    : `${botName.toUpperCase()} · DEEP RESEARCH`;
  const footer = buildFooterSvg(y, footerText, true);
  parts.push(footer.svg);
  return wrapCanvas(parts.join(""), "", Math.max(1200, footer.nextY));
}

/* -------------------------------------------------------------------------- */
/* Generic fallback for unknown templates                                     */
/* -------------------------------------------------------------------------- */

function stringifyValueCompact(value: unknown): string {
  if (typeof value === "string") {
    return stripControlChars(value);
  }
  if (typeof value === "number" || typeof value === "boolean") {
    return String(value);
  }
  if (value === null || value === undefined) {
    return "";
  }
  try {
    return stripControlChars(JSON.stringify(value));
  } catch {
    return String(value);
  }
}

function renderGenericSvg(
  template: string,
  payload: Record<string, unknown>
): { svg: string; width: number; height: number } {
  const safeTemplate = toCleanTrimmed(template, "card");
  const title = toCleanTrimmed(payload["title"], safeTemplate);
  const subtitle = toCleanTrimmed(payload["subtitle"], "");
  const botName = toCleanTrimmed(payload["bot_name"], "pear");

  const entries = Object.entries(payload)
    .filter(([k]) => k !== "title" && k !== "subtitle" && k !== "avatar_data_uri" && k !== "avatar_bytes")
    .slice(0, 24)
    .map(([k, v]) => ({
      key: stripControlChars(k),
      val: stringifyValueCompact(v)
    }))
    .filter((e) => e.val.length > 0);

  const parts: string[] = [];
  let y = 56;

  parts.push(svgGoogleDots(CARD_X + 6, y + 12, 6, 16));
  parts.push(
    svgSingleText(CARD_X + 82, y + 20, `CARD · ${safeTemplate.toUpperCase()}`, 22, INK_SECONDARY, {
      fontWeight: 700,
      letterSpacing: 2.5
    })
  );
  const titleLines = wrapText(title, calcMaxUnits(CARD_W, 54, true), 3);
  parts.push(
    svgTextLines({
      x: CARD_X,
      y: y + 92,
      lines: titleLines,
      fontSize: 54,
      lineHeight: 64,
      fill: INK_PRIMARY,
      fontWeight: 800
    })
  );
  y += 92 + (titleLines.length - 1) * 64 + 34;

  if (subtitle) {
    const subLines = wrapText(subtitle, calcMaxUnits(CARD_W, 28), 3);
    parts.push(
      svgTextLines({
        x: CARD_X,
        y: y + 10,
        lines: subLines,
        fontSize: 28,
        lineHeight: 40,
        fill: INK_SECONDARY
      })
    );
    y += subLines.length * 40 + 22;
  } else {
    y += 14;
  }

  if (entries.length === 0) {
    parts.push(svgCardBox(CARD_X, y, CARD_W, 240, 48));
    parts.push(
      svgSingleText(DEFAULT_CANVAS_WIDTH / 2, y + 130, "无附加字段内容", 34, INK_SECONDARY, {
        textAnchor: "middle"
      })
    );
    y += 280;
  } else {
    const layouts = entries.map((e) => {
      const valLines = wrapText(e.val, calcMaxUnits(CARD_W - 88, 29), 6);
      return { key: e.key, valLines, h: 48 + valLines.length * 40 + 26 };
    });
    const cardH = layouts.reduce((s, r) => s + r.h, 0) + 16;
    parts.push(svgCardBox(CARD_X, y, CARD_W, cardH, 48));
    let ry = y + 8;
    for (let i = 0; i < layouts.length; i += 1) {
      const row = layouts[i]!;
      if (i > 0) {
        parts.push(
          `<line x1="${CARD_X + 40}" y1="${ry}" x2="${CARD_X + CARD_W - 40}" y2="${ry}" stroke="${BORDER_DIVIDER}" stroke-width="2"/>`
        );
      }
      parts.push(
        svgSingleText(CARD_X + 44, ry + 38, truncateLineToUnits(row.key, 32), 23, GOOGLE_BLUE_DARK, {
          fontFamily: FONT_MONO,
          fontWeight: 700
        })
      );
      parts.push(
        svgTextLines({
          x: CARD_X + 44,
          y: ry + 78,
          lines: row.valLines,
          fontSize: 29,
          lineHeight: 40,
          fill: INK_PRIMARY
        })
      );
      ry += row.h;
    }
    y += cardH + 34;
  }

  const footer = buildFooterSvg(y, `${botName.toUpperCase()} · ${safeTemplate.toUpperCase()}`, true);
  parts.push(footer.svg);
  return wrapCanvas(parts.join(""), "", Math.max(960, footer.nextY));
}

/* -------------------------------------------------------------------------- */
/* Public API                                                                 */
/* -------------------------------------------------------------------------- */

function collectExistingFontFiles(fontPaths?: readonly string[]): string[] {
  const candidates =
    fontPaths && fontPaths.length > 0 ? fontPaths : DEFAULT_SYSTEM_FONT_CANDIDATES;
  const seen = new Set<string>();
  const out: string[] = [];
  for (const rawPath of candidates) {
    const p = rawPath.trim();
    if (!p || seen.has(p)) {
      continue;
    }
    seen.add(p);
    try {
      if (existsSync(p) && statSync(p).isFile()) {
        out.push(p);
      }
    } catch {
      // Ignore unreadable candidate font paths.
    }
  }
  return out;
}

function assertPngMagic(buffer: Buffer): void {
  if (buffer.byteLength < PNG_MAGIC.byteLength || !buffer.subarray(0, 8).equals(PNG_MAGIC)) {
    throw new Error("Fallback renderer did not produce a valid PNG buffer");
  }
}

async function optimizePngSize(png: Buffer, targetWidth: number): Promise<Buffer> {
  if (png.byteLength <= MAX_PNG_BYTES) {
    return png;
  }

  let current = await sharp(png)
    .png({ compressionLevel: 9, palette: true, quality: 90 })
    .toBuffer();
  assertPngMagic(current);
  if (current.byteLength <= MAX_PNG_BYTES) {
    return current;
  }

  let width = targetWidth;
  for (let attempt = 0; attempt < 6 && current.byteLength > MAX_PNG_BYTES; attempt += 1) {
    width = Math.max(320, Math.round(width * 0.85));
    current = await sharp(png)
      .resize({ width, withoutEnlargement: true })
      .png({ compressionLevel: 9, palette: true, quality: 85 })
      .toBuffer();
    assertPngMagic(current);
  }
  return current;
}

/**
 * Render a Google Bento fallback SVG document (`1080px` wide) for any of the
 * 7 supported templates or a clean generic card for unknown templates.
 */
export function renderFallbackSvg(
  template: string,
  payload: Record<string, unknown>
): { svg: string; width: number; height: number } {
  const safePayload = isPlainRecord(payload) ? payload : {};
  switch (template) {
    case "help":
      return renderHelpSvg(safePayload);
    case "fork":
      return renderForkSvg(safePayload);
    case "forkrank":
      return renderForkRankSvg(safePayload);
    case "changelog":
      return renderChangelogSvg(safePayload);
    case "compact":
      return renderCompactSvg(safePayload);
    case "token_daily":
      return renderTokenDailySvg(safePayload);
    case "research":
      return renderResearchSvg(safePayload);
    default:
      return renderGenericSvg(template, safePayload);
  }
}

/**
 * Rasterize a fallback card to PNG via `@resvg/resvg-js` (supporting `.ttc`
 * system font collections natively on Linux and Windows).
 */
export async function renderFallbackCard(
  template: string,
  payload: Record<string, unknown>,
  options?: FallbackRenderOptions
): Promise<Buffer> {
  const { svg } = renderFallbackSvg(template, payload);
  const rawWidth = options?.width ?? DEFAULT_CANVAS_WIDTH;
  const width =
    Number.isFinite(rawWidth) && rawWidth > 0 ? Math.round(rawWidth) : DEFAULT_CANVAS_WIDTH;
  const existingFontFiles = collectExistingFontFiles(options?.fontPaths);

  const resvg = new Resvg(svg, {
    fitTo: { mode: "width", value: width },
    font: {
      fontFiles: existingFontFiles,
      loadSystemFonts: true,
      defaultFontFamily: "Noto Sans CJK SC"
    }
  });
  const rendered = resvg.render();
  const png = Buffer.from(rendered.asPng());
  assertPngMagic(png);
  return optimizePngSize(png, width);
}
