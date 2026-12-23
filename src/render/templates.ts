import { createHash } from "node:crypto";
import { redactSensitiveLeaks, splitGraphemes } from "../llm/text.js";

export const SUPPORTED_TEMPLATES = [
  "help",
  "fork",
  "forkrank",
  "changelog",
  "compact",
  "token_daily",
  "research"
] as const;

export type SupportedTemplate = (typeof SUPPORTED_TEMPLATES)[number];

const AVATAR_DATA_URI_RE = /^data:(image\/(?:png|jpeg|webp));base64,([A-Za-z0-9+/]+={0,2})$/;
const C0_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f]/g;
const PNG_MAGIC = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
const RIFF_MAGIC = Buffer.from("RIFF", "ascii");
const WEBP_MAGIC = Buffer.from("WEBP", "ascii");
const WEBP_VP8_CHUNKS = new Set(["VP8 ", "VP8L", "VP8X"]);

const FONT_SANS =
  '"Noto Sans SC", "Noto Sans CJK SC", "PingFang SC", "Hiragino Sans GB", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", sans-serif';
const FONT_MONO =
  '"SF Mono", "Cascadia Mono", "Consolas", "Noto Sans SC", "Noto Sans CJK SC", "Microsoft YaHei", "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", ui-monospace, monospace';
const FONT_SERIF =
  '"Noto Serif SC", "Source Han Serif SC", Georgia, "Apple Color Emoji", "Segoe UI Emoji", "Noto Color Emoji", serif';

const TEMPLATE_SCHEMA_VERSION = "google-bento-540-v2.0.0";

const GBAR_HTML =
  '<div class="gbar"><span class="b"></span><span class="r"></span><span class="y"></span><span class="g"></span></div>';
const GDOTS_HTML =
  '<span class="gdots"><i class="b"></i><i class="r"></i><i class="y"></i><i class="g"></i></span>';

const BASE_CSS = `
  * { box-sizing: border-box; margin: 0; padding: 0; }
  html, body { width: 540px; background: transparent; }
  body {
    font-family: ${FONT_SANS};
    color: #202124;
    -webkit-font-smoothing: antialiased;
  }
  .mono { font-family: ${FONT_MONO}; font-variant-numeric: tabular-nums; }
  .serif { font-family: ${FONT_SERIF}; }
  .gbar { position: absolute; top: 0; left: 0; right: 0; height: 5px; display: flex; z-index: 5; }
  .gbar span { flex: 1; }
  .gbar .b { background: #4285F4; }
  .gbar .r { background: #EA4335; }
  .gbar .y { background: #FBBC04; }
  .gbar .g { background: #34A853; }
  .gdots { display: inline-flex; gap: 4px; align-items: center; }
  .gdots i { width: 6px; height: 6px; border-radius: 50%; display: inline-block; }
  .gdots .b { background: #4285F4; }
  .gdots .r { background: #EA4335; }
  .gdots .y { background: #FBBC04; }
  .gdots .g { background: #34A853; }
  .content { position: relative; z-index: 2; }
  .card {
    background: #FFFFFF; border-radius: 26px; border: 1px solid #E8EAED;
    box-shadow: 0 1px 3px rgba(60, 64, 67, 0.08), 0 6px 20px -6px rgba(60, 64, 67, 0.07);
  }
`;

const HELP_CSS = `
  #card {
    position: relative; width: 540px; min-height: 660px; padding: 26px 24px 22px; box-sizing: border-box;
    background:
      radial-gradient(360px 280px at 8% 4%, rgba(211, 227, 253, 0.72) 0%, rgba(211, 227, 253, 0) 70%),
      radial-gradient(320px 260px at 96% 42%, rgba(254, 247, 224, 0.78) 0%, rgba(254, 247, 224, 0) 72%),
      radial-gradient(340px 260px at 14% 96%, rgba(230, 244, 234, 0.72) 0%, rgba(230, 244, 234, 0) 72%),
      linear-gradient(180deg, #F0F4F9 0%, #F8F9FA 100%);
    overflow: hidden;
  }
  .masthead { display: flex; justify-content: space-between; align-items: center; gap: 12px; margin-bottom: 18px; }
  .brand-row { display: flex; align-items: center; gap: 12px; }
  .brand-mark {
    width: 44px; height: 44px; border-radius: 15px; background: #FFFFFF;
    border: 1px solid rgba(32, 33, 36, 0.06); box-shadow: 0 2px 8px rgba(60, 64, 67, 0.09);
    display: flex; align-items: center; justify-content: center; flex: none;
  }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.7px; color: #5F6368; }
  .title { font-size: 30px; font-weight: 800; color: #202124; letter-spacing: -0.025em; margin-top: 2px; line-height: 1.15; }
  .pill.green {
    display: inline-flex; align-items: center; gap: 6px; padding: 8px 13px; border-radius: 999px;
    font-size: 13px; font-weight: 700; white-space: nowrap; flex: none;
    background: #E6F4EA; color: #137333; border: 1px solid #CEEAD6;
  }
  .pill .dot { width: 8px; height: 8px; border-radius: 50%; background: #34A853; }
  .hero {
    position: relative; overflow: hidden; display: flex; align-items: center; gap: 16px;
    padding: 22px; border-radius: 26px;
    background: linear-gradient(135deg, #1A73E8 0%, #4285F4 100%); color: #FFFFFF;
    box-shadow: 0 10px 26px -8px rgba(26, 115, 232, 0.48), 0 2px 6px rgba(26, 115, 232, 0.18);
  }
  .hero-rings { position: absolute; right: -26px; top: -32px; width: 170px; height: 170px; pointer-events: none; opacity: 0.16; }
  .hero-icon {
    position: relative; z-index: 1; width: 50px; height: 50px; border-radius: 17px; flex: none;
    background: rgba(255, 255, 255, 0.22); border: 1px solid rgba(255, 255, 255, 0.36);
    color: #FFFFFF; display: flex; align-items: center; justify-content: center;
  }
  .hero-main { position: relative; z-index: 1; flex: 1; min-width: 0; }
  .hero-cmd-row { display: flex; align-items: center; flex-wrap: wrap; gap: 8px; }
  .hero-cmd { font-size: 24px; font-weight: 800; color: #FFFFFF; letter-spacing: -0.015em; }
  .hero-pill {
    display: inline-flex; align-items: center; padding: 4px 11px; border-radius: 999px;
    font-size: 13px; font-weight: 700; background: #FFFFFF; color: #174EA6;
    box-shadow: 0 2px 6px rgba(10, 35, 90, 0.14);
  }
  .hero-desc { margin-top: 7px; font-size: 15.5px; color: rgba(255, 255, 255, 0.92); line-height: 1.48; }
  .duo { display: grid; grid-template-columns: 1fr 1fr; gap: 12px; margin-top: 14px; }
  .duo-tile {
    padding: 18px; border-radius: 24px; border: 1px solid rgba(32, 33, 36, 0.06);
    box-shadow: 0 1px 3px rgba(60, 64, 67, 0.07), 0 6px 18px -6px rgba(60, 64, 67, 0.08);
  }
  .duo-tile.green { background: linear-gradient(155deg, #E6F4EA 0%, #FFFFFF 76%); border-color: #CEEAD6; }
  .duo-tile.yellow { background: linear-gradient(155deg, #FEF7E0 0%, #FFFFFF 76%); border-color: #FDE293; }
  .duo-tile.blue { background: linear-gradient(155deg, #E8F0FE 0%, #FFFFFF 76%); border-color: #D2E3FC; }
  .duo-tile.red { background: linear-gradient(155deg, #FCE8E6 0%, #FFFFFF 76%); border-color: #FAD2CF; }
  .duo-top { display: flex; justify-content: space-between; align-items: center; margin-bottom: 12px; }
  .sq { width: 42px; height: 42px; border-radius: 14px; flex: none; display: flex; align-items: center; justify-content: center; }
  .sq.blue { background: #E8F0FE; color: #1A73E8; }
  .sq.green { background: #E6F4EA; color: #1E8E3E; }
  .sq.red { background: #FCE8E6; color: #D93025; }
  .sq.yellow { background: #FEF7E0; color: #B06000; }
  .sq.solid-green { background: #34A853; color: #FFFFFF; box-shadow: 0 4px 10px rgba(52, 168, 83, 0.28); }
  .sq.solid-yellow { background: #F9AB00; color: #FFFFFF; box-shadow: 0 4px 10px rgba(249, 171, 0, 0.30); }
  .idx-chip {
    font-size: 12.5px; font-weight: 700; color: #5F6368;
    background: rgba(255, 255, 255, 0.85); border: 1px solid #E8EAED;
    padding: 3px 9px; border-radius: 999px;
  }
  .duo-cmd { font-size: 19.5px; font-weight: 800; color: #202124; line-height: 1.25; }
  .duo-desc { margin-top: 5px; font-size: 14.5px; color: #5F6368; line-height: 1.45; }
  .cmd-card {
    margin-top: 14px; background: #FFFFFF; border-radius: 26px; border: 1px solid #E8EAED;
    box-shadow: 0 1px 3px rgba(60, 64, 67, 0.08), 0 6px 20px -6px rgba(60, 64, 67, 0.07);
    overflow: hidden;
  }
  .cmd-row { display: flex; align-items: center; gap: 14px; padding: 15px 18px; }
  .cmd-row + .cmd-row { border-top: 1px solid #F1F3F4; }
  .cmd-text { flex: 1; min-width: 0; }
  .cmd-name { font-size: 20px; font-weight: 700; color: #202124; line-height: 1.25; }
  .cmd-desc { margin-top: 3px; font-size: 15px; color: #5F6368; line-height: 1.45; }
  .cmd-idx {
    font-size: 13px; font-weight: 700; color: #80868B; flex: none;
    background: #F8F9FA; border: 1px solid #E8EAED; padding: 3px 9px; border-radius: 999px;
  }
  .footer {
    margin-top: 18px; padding-top: 14px; border-top: 1px solid rgba(32, 33, 36, 0.08);
    display: flex; align-items: center; justify-content: center; gap: 8px;
    font-size: 13px; font-weight: 500; color: #5F6368;
  }
`;

const FORK_CSS = `
  #card {
    position: relative; width: 540px; min-height: 660px; padding: 22px; box-sizing: border-box;
    background:
      radial-gradient(380px 260px at 50% 0%, rgba(211, 227, 253, 0.7) 0%, rgba(211, 227, 253, 0) 74%),
      #F8F9FA;
  }
  .pass {
    position: relative; background: #FFFFFF; border-radius: 28px;
    border: 1px solid rgba(32, 33, 36, 0.07);
    box-shadow: 0 2px 6px rgba(60, 64, 67, 0.08), 0 14px 32px -10px rgba(26, 115, 232, 0.16);
  }
  .pass-hero {
    position: relative; overflow: hidden;
    background: linear-gradient(145deg, #1A73E8 0%, #1967D2 58%, #4285F4 100%);
    color: #FFFFFF; padding: 18px 22px 24px; border-radius: 28px 28px 0 0;
  }
  .orbit-bg { position: absolute; right: -28px; top: -24px; width: 210px; height: 210px; opacity: 0.14; pointer-events: none; }
  .pass-topbar {
    position: relative; z-index: 2; display: flex; justify-content: space-between; align-items: center;
    gap: 10px; margin-bottom: 20px;
  }
  .head-left { display: flex; align-items: center; gap: 9px; font-size: 14.5px; font-weight: 700; letter-spacing: 0.8px; }
  .head-pill {
    padding: 5px 12px; border-radius: 999px; font-size: 13px; font-weight: 700; white-space: nowrap;
    background: rgba(255, 255, 255, 0.2); border: 1px solid rgba(255, 255, 255, 0.36); color: #FFFFFF;
  }
  .passenger-row { position: relative; z-index: 2; display: flex; align-items: center; gap: 16px; padding-right: 118px; }
  .avatar {
    width: 88px; height: 88px; border-radius: 50%; flex: none; object-fit: cover;
    border: 3.5px solid #FFFFFF; background: #E8F0FE;
    box-shadow: 0 6px 18px rgba(10, 35, 90, 0.28);
  }
  .avatar-fallback {
    width: 88px; height: 88px; border-radius: 50%; flex: none;
    border: 3.5px solid #FFFFFF; background: rgba(255, 255, 255, 0.22);
    color: #FFFFFF; display: flex; align-items: center; justify-content: center;
    font-size: 38px; font-weight: 800; box-shadow: 0 6px 18px rgba(10, 35, 90, 0.22);
  }
  .who { min-width: 0; flex: 1; }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.4px; color: rgba(255, 255, 255, 0.82); }
  .target-name {
    font-size: 33px; font-weight: 800; color: #FFFFFF; letter-spacing: -0.02em;
    margin-top: 4px; line-height: 1.15; overflow-wrap: anywhere;
  }
  .gstripe { display: flex; height: 4px; }
  .gstripe span { flex: 1; }
  .gstripe .b { background: #4285F4; }
  .gstripe .r { background: #EA4335; }
  .gstripe .y { background: #FBBC04; }
  .gstripe .g { background: #34A853; }
  .pass-body { position: relative; padding: 22px 22px 18px; }
  .stamp-wrap {
    position: absolute; top: -108px; right: 20px; z-index: 4; width: 100px; height: 100px; border-radius: 50%;
    background: rgba(255, 255, 255, 0.97); box-shadow: 0 8px 20px rgba(10, 35, 90, 0.28);
    transform: rotate(-11deg); display: flex; align-items: center; justify-content: center;
  }
  .stamp { width: 96px; height: 96px; display: block; }
  .route {
    display: flex; align-items: center; gap: 10px;
    background: #F8FAFD; border: 1px solid #E8EAED; border-radius: 20px; padding: 14px 16px;
  }
  .station-code { font-size: 11.5px; font-weight: 800; letter-spacing: 1.5px; }
  .station.from .station-code { color: #1A73E8; }
  .station.to .station-code { color: #EA4335; }
  .station-name { font-size: 22px; font-weight: 800; color: #202124; margin-top: 3px; line-height: 1.2; }
  .station.to { text-align: right; }
  .route-line { flex: 1; height: 34px; min-width: 60px; }
  .reason-box {
    position: relative; overflow: hidden; margin-top: 14px; background: #FEF7E0;
    border-radius: 18px; padding: 15px 18px 15px 22px;
  }
  .reason-box::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 5px; background: #FBBC04; }
  .reason-label { font-size: 12px; font-weight: 800; letter-spacing: 1.4px; color: #B06000; }
  .reason-text { font-size: 21px; font-weight: 800; color: #202124; margin-top: 5px; line-height: 1.4; overflow-wrap: anywhere; }
  .reason-from { font-size: 14px; font-weight: 500; color: #5F6368; margin-top: 8px; }
  .perf { position: relative; height: 0; border-top: 2px dashed #DADCE0; margin: 4px 18px; }
  .notch { position: absolute; top: -15px; width: 28px; height: 28px; border-radius: 50%; background: #F8F9FA; }
  .notch.left { left: -32px; }
  .notch.right { right: -32px; }
  .stub { padding: 18px 22px 22px; }
  .stub-cols { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; }
  .meta-label { font-size: 11.5px; font-weight: 700; letter-spacing: 1.1px; color: #80868B; }
  .meta-value { font-size: 20px; font-weight: 800; color: #202124; margin-top: 4px; line-height: 1.25; }
  .status-pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 5px 12px; border-radius: 999px;
    background: #E6F4EA; border: 1px solid #CEEAD6; color: #137333; font-size: 15px; font-weight: 700; margin-top: 3px;
  }
  .status-dot { width: 8px; height: 8px; border-radius: 50%; background: #34A853; }
  .barcode { display: block; margin: 16px auto 0; }
  .stub-foot { text-align: center; font-size: 11px; font-weight: 700; letter-spacing: 1.5px; color: #80868B; margin-top: 10px; }
`;

const FORKRANK_CSS = `
  #card {
    position: relative; display: flex; flex-direction: column;
    width: 540px; min-height: 620px; padding: 26px 24px 22px; box-sizing: border-box;
    background:
      radial-gradient(360px 260px at 88% 4%, rgba(254, 247, 224, 0.85) 0%, rgba(254, 247, 224, 0) 72%),
      radial-gradient(340px 260px at 8% 92%, rgba(211, 227, 253, 0.65) 0%, rgba(211, 227, 253, 0) 70%),
      linear-gradient(180deg, #F0F4F9 0%, #F8F9FA 100%);
    overflow: hidden;
  }
  .content { display: flex; flex-direction: column; flex: 1; }
  .masthead { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.6px; color: #5F6368; }
  .title { font-size: 31px; font-weight: 800; color: #202124; letter-spacing: -0.025em; margin-top: 4px; line-height: 1.18; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 7px 13px; border-radius: 999px;
    font-size: 13px; font-weight: 700; background: #FFFFFF; border: 1px solid #DADCE0; color: #5F6368; white-space: nowrap;
  }
  .champion { padding: 22px; background: linear-gradient(135deg, #FEF7E0 0%, #FFFFFF 72%); border-color: #FDE293; }
  .champ-top { display: flex; align-items: center; gap: 14px; }
  .crown-badge {
    width: 44px; height: 44px; border-radius: 15px; background: #F9AB00; color: #FFFFFF; flex: none;
    display: flex; align-items: center; justify-content: center;
    box-shadow: 0 5px 14px rgba(249, 171, 0, 0.34);
  }
  .champ-avatar {
    width: 58px; height: 58px; border-radius: 50%; flex: none;
    background: linear-gradient(135deg, #FBBC04, #F9AB00); color: #FFFFFF;
    font-size: 24px; font-weight: 800; display: flex; align-items: center; justify-content: center;
  }
  .champ-info { flex: 1; min-width: 0; }
  .champ-name { font-size: 24px; font-weight: 800; color: #202124; overflow-wrap: anywhere; line-height: 1.2; }
  .champ-time { font-size: 13px; color: #5F6368; margin-top: 4px; }
  .champ-count { font-size: 36px; font-weight: 800; color: #B06000; white-space: nowrap; }
  .champ-count small { font-size: 16px; font-weight: 700; margin-left: 2px; }
  .champ-bar { height: 10px; border-radius: 999px; background: #FEF7E0; margin-top: 16px; overflow: hidden; }
  .champ-bar-fill { height: 100%; width: 100%; border-radius: 999px; background: linear-gradient(90deg, #F9AB00 0%, #FBBC04 100%); }
  .list { margin-top: 14px; padding: 6px 20px; }
  .row { display: grid; grid-template-columns: 40px 1fr; gap: 12px; align-items: start; padding: 16px 0; border-bottom: 1px solid #F1F3F4; }
  .row:last-child { border-bottom: none; }
  .rank-badge {
    width: 36px; height: 36px; border-radius: 50%; display: flex; align-items: center; justify-content: center;
    font-size: 15px; font-weight: 800; margin-top: 2px;
  }
  .rank-2 { background: #E8F0FE; color: #1A73E8; }
  .rank-3 { background: #FCE8E6; color: #D93025; }
  .rank-x { background: #E6F4EA; color: #137333; }
  .who-top { display: flex; align-items: baseline; justify-content: space-between; gap: 10px; }
  .who-name { font-size: 20px; font-weight: 700; color: #202124; overflow-wrap: anywhere; line-height: 1.25; }
  .count { font-size: 20px; font-weight: 800; color: #202124; white-space: nowrap; flex: none; }
  .who-time { font-size: 13px; color: #80868B; margin-top: 3px; }
  .track { height: 9px; border-radius: 999px; background: #F1F3F4; overflow: hidden; margin-top: 9px; }
  .fill { height: 100%; border-radius: 999px; }
  .fill-2 { background: linear-gradient(90deg, #1A73E8 0%, #4285F4 100%); }
  .fill-3 { background: linear-gradient(90deg, #D93025 0%, #EA4335 100%); }
  .fill-x { background: linear-gradient(90deg, #1E8E3E 0%, #34A853 100%); }
  .empty {
    min-height: 460px; padding: 40px 24px; display: flex; flex-direction: column;
    align-items: center; justify-content: center; text-align: center;
  }
  .empty-icon {
    width: 56px; height: 56px; border-radius: 16px; background: #E8F0FE; color: #1A73E8;
    display: flex; align-items: center; justify-content: center; margin-bottom: 14px;
  }
  .empty-title { font-size: 20px; font-weight: 700; color: #202124; }
  .empty-sub { font-size: 15px; color: #5F6368; margin-top: 8px; line-height: 1.5; }
  .foot {
    margin-top: auto; padding-top: 18px; display: flex; align-items: center; justify-content: center; gap: 8px;
    font-size: 12px; font-weight: 700; letter-spacing: 1.4px; color: #80868B;
  }
`;

const CHANGELOG_CSS = `
  #card {
    position: relative; width: 540px; min-height: 600px; padding: 26px 24px 24px; box-sizing: border-box;
    background:
      radial-gradient(360px 260px at 88% 4%, rgba(211, 227, 253, 0.72) 0%, rgba(211, 227, 253, 0) 70%),
      radial-gradient(320px 240px at 10% 96%, rgba(230, 244, 234, 0.72) 0%, rgba(230, 244, 234, 0) 72%),
      linear-gradient(180deg, #F0F4F9 0%, #F8F9FA 100%);
    overflow: hidden;
  }
  .masthead { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.6px; color: #5F6368; }
  .title { font-size: 31px; font-weight: 800; color: #202124; letter-spacing: -0.025em; margin-top: 4px; line-height: 1.18; }
  .pill {
    display: inline-flex; align-items: center; gap: 7px; padding: 8px 13px; border-radius: 999px;
    font-size: 13px; font-weight: 700; letter-spacing: 1px; background: #FFFFFF; border: 1px solid #DADCE0;
    color: #5F6368; white-space: nowrap; flex: none; margin-top: 4px;
  }
  .release {
    display: flex; flex-direction: column; min-height: 420px; padding: 24px; margin-bottom: 14px;
    background: #FFFFFF; border-radius: 26px; border: 1px solid #E8EAED;
    box-shadow: 0 1px 3px rgba(60, 64, 67, 0.08), 0 6px 20px -6px rgba(60, 64, 67, 0.07);
  }
  .release:last-child { margin-bottom: 0; }
  .vhead { display: flex; align-items: center; gap: 12px; }
  .vbadge {
    display: inline-flex; align-items: center; padding: 5px 14px; border-radius: 999px;
    background: #1A73E8; color: #FFFFFF; font-size: 15px; font-weight: 800;
    box-shadow: 0 4px 10px rgba(26, 115, 232, 0.25);
  }
  .vdate { font-size: 14px; font-weight: 600; color: #5F6368; }
  .vtitle { font-size: 22px; font-weight: 800; color: #202124; margin-top: 16px; line-height: 1.35; }
  .changes { margin-top: 16px; }
  .change { display: flex; align-items: flex-start; gap: 12px; font-size: 17px; color: #202124; line-height: 1.55; margin-top: 14px; }
  .change:first-child { margin-top: 0; }
  .chk {
    width: 26px; height: 26px; border-radius: 50%; flex: none; margin-top: 1px;
    background: #E6F4EA; color: #34A853; display: flex; align-items: center; justify-content: center;
  }
  .release-foot {
    margin-top: auto; padding-top: 18px; border-top: 1px solid #F1F3F4;
    display: flex; align-items: center; justify-content: space-between;
    font-size: 12px; font-weight: 700; letter-spacing: 1.4px; color: #80868B;
  }
`;

const COMPACT_CSS = `
  #card {
    position: relative; width: 540px; min-height: 640px; padding: 26px 24px 24px; box-sizing: border-box;
    background:
      radial-gradient(360px 260px at 8% 3%, rgba(211, 227, 253, 0.65) 0%, rgba(211, 227, 253, 0) 70%),
      radial-gradient(320px 260px at 95% 40%, rgba(254, 247, 224, 0.7) 0%, rgba(254, 247, 224, 0) 70%),
      linear-gradient(180deg, #F0F4F9 0%, #F8F9FA 100%);
    overflow: hidden;
  }
  .masthead { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
  .eyebrow-row { display: flex; align-items: center; gap: 7px; }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.6px; color: #5F6368; }
  .title { font-size: 31px; font-weight: 800; color: #202124; letter-spacing: -0.025em; margin-top: 5px; line-height: 1.18; }
  .meta { display: flex; flex-direction: column; align-items: flex-end; gap: 7px; flex: none; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 999px;
    font-size: 13px; font-weight: 700; background: #FFFFFF; border: 1px solid #DADCE0; color: #5F6368; white-space: nowrap;
  }
  .pill.warn { background: #FEF7E0; border-color: #FDE293; color: #B06000; }
  .headline-card {
    position: relative; overflow: hidden; padding: 19px 20px 19px 24px;
    background: linear-gradient(135deg, #E8F0FE 0%, #FFFFFF 65%); border-color: #D2E3FC;
  }
  .headline-card::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 5px; background: #1A73E8; }
  .eyebrow-blue { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 800; letter-spacing: 1.4px; color: #1A73E8; }
  .headline { font-size: 22px; font-weight: 800; color: #202124; line-height: 1.42; margin-top: 6px; }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 12px; }
  .kpi { padding: 15px 14px; border-radius: 22px; }
  .kpi.blue { background: #E8F0FE; border-color: #D2E3FC; color: #174EA6; }
  .kpi.green { background: #E6F4EA; border-color: #CEEAD6; color: #137333; }
  .kpi.yellow { background: #FEF7E0; border-color: #FDE293; color: #B06000; }
  .kpi-label { display: flex; align-items: center; gap: 5px; font-size: 13px; font-weight: 700; }
  .kpi-num { font-size: 30px; font-weight: 800; margin-top: 6px; line-height: 1.1; letter-spacing: -0.015em; }
  .section { padding: 19px 20px; margin-top: 12px; }
  .section-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 13px; }
  .card-title { font-size: 18px; font-weight: 800; color: #202124; display: flex; align-items: center; gap: 8px; }
  .peak-pill {
    font-size: 12.5px; font-weight: 700; color: #1A73E8;
    background: #E8F0FE; border: 1px solid #D2E3FC; padding: 3px 10px; border-radius: 999px;
  }
  .chart { display: flex; align-items: flex-end; gap: 4px; height: 112px; }
  .bar-track { flex: 1; height: 100%; border-radius: 999px; background: #F1F3F4; display: flex; align-items: flex-end; overflow: hidden; }
  .bar-fill { width: 100%; border-radius: 999px; background: #8AB4F8; }
  .bar-fill.peak { background: #1A73E8; }
  .axis { display: flex; justify-content: space-between; font-size: 12px; font-weight: 600; color: #80868B; margin-top: 8px; }
  .member { display: flex; align-items: center; gap: 10px; height: 42px; }
  .rank-badge {
    width: 28px; height: 28px; border-radius: 50%; font-size: 14px; font-weight: 800; flex: none;
    display: flex; align-items: center; justify-content: center;
  }
  .rank-1 { background: #E8F0FE; color: #1A73E8; }
  .rank-2 { background: #FCE8E6; color: #D93025; }
  .rank-3 { background: #FEF7E0; color: #B06000; }
  .rank-4 { background: #E6F4EA; color: #137333; }
  .rank-5 { background: #E8F0FE; color: #1A73E8; }
  .m-name { width: 96px; font-size: 17px; font-weight: 700; color: #202124; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; flex: none; }
  .m-track { flex: 1; height: 10px; border-radius: 999px; background: #F1F3F4; overflow: hidden; }
  .m-fill { display: block; height: 100%; border-radius: 999px; background: linear-gradient(90deg, #1A73E8 0%, #4285F4 100%); }
  .m-count { width: 34px; text-align: right; font-size: 17px; font-weight: 800; color: #202124; flex: none; }
  .chips { display: flex; flex-wrap: wrap; gap: 8px; }
  .kw {
    padding: 7px 13px; border-radius: 999px; background: #F8F9FA; border: 1px solid #DADCE0;
    font-size: 15.5px; font-weight: 600; color: #202124;
  }
  .topic { display: flex; gap: 12px; padding: 14px 0; border-bottom: 1px solid #F1F3F4; }
  .topic:last-child { border-bottom: none; padding-bottom: 0; }
  .topic:first-child { padding-top: 0; }
  .t-idx {
    font-size: 13.5px; font-weight: 800; color: #1A73E8; background: #E8F0FE;
    padding: 3px 9px; border-radius: 999px; height: fit-content; margin-top: 1px; flex: none;
  }
  .t-title { font-size: 18px; font-weight: 700; color: #202124; line-height: 1.35; }
  .t-summary { font-size: 15.5px; color: #5F6368; margin-top: 4px; line-height: 1.5; }
  .quotes { margin-top: 16px; }
  .section-label { font-size: 19px; font-weight: 800; color: #202124; margin-bottom: 11px; }
  .quote { position: relative; overflow: hidden; padding: 18px 20px; margin-bottom: 11px; }
  .quote:last-child { margin-bottom: 0; }
  .q-mark { position: absolute; right: 16px; top: -8px; font-size: 74px; line-height: 1; font-weight: 700; }
  .q-mark.blue { color: #D2E3FC; }
  .q-mark.green { color: #CEEAD6; }
  .q-text { position: relative; z-index: 1; font-size: 18px; color: #202124; line-height: 1.65; }
  .q-who { position: relative; z-index: 1; text-align: right; font-size: 14px; font-weight: 600; color: #5F6368; margin-top: 8px; }
`;

const TOKEN_DAILY_CSS = `
  #card {
    position: relative; width: 540px; min-height: 740px; padding: 26px 24px 24px; box-sizing: border-box;
    background:
      radial-gradient(360px 260px at 8% 3%, rgba(254, 247, 224, 0.78) 0%, rgba(254, 247, 224, 0) 70%),
      radial-gradient(340px 260px at 94% 38%, rgba(211, 227, 253, 0.65) 0%, rgba(211, 227, 253, 0) 70%),
      linear-gradient(180deg, #F0F4F9 0%, #F8F9FA 100%);
    overflow: hidden;
  }
  .masthead { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
  .eyebrow-row { display: flex; align-items: center; gap: 7px; }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.5px; color: #5F6368; }
  .title { font-size: 29px; font-weight: 800; color: #202124; letter-spacing: -0.025em; margin-top: 5px; line-height: 1.2; }
  .subtitle { font-size: 13px; font-weight: 500; color: #5F6368; margin-top: 6px; line-height: 1.45; }
  .meta { display: flex; flex-direction: column; align-items: flex-end; gap: 7px; flex: none; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 7px 12px; border-radius: 999px;
    font-size: 13px; font-weight: 700; background: #FFFFFF; border: 1px solid #DADCE0; color: #5F6368; white-space: nowrap;
  }
  .hero-card {
    position: relative; overflow: hidden; padding: 20px 22px 20px 26px;
    background: linear-gradient(135deg, #FEF7E0 0%, #FFFFFF 56%, #E8F0FE 100%); border-color: #FDE293;
  }
  .hero-card::before {
    content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 5px;
    background: linear-gradient(180deg, #F9AB00 0%, #1A73E8 100%);
  }
  .hero-eyebrow { font-size: 12.5px; font-weight: 800; letter-spacing: 1.2px; color: #B06000; }
  .hero-row { display: flex; align-items: baseline; flex-wrap: wrap; gap: 10px 12px; margin-top: 8px; }
  .hero-cost { font-size: 46px; font-weight: 800; color: #202124; line-height: 1.05; letter-spacing: -0.03em; }
  .analogy-pill {
    display: inline-flex; align-items: center; padding: 5px 12px; border-radius: 999px;
    background: #FFFFFF; border: 1px solid #FDE293; color: #B06000; font-size: 13.5px; font-weight: 700;
  }
  .hero-sub { margin-top: 10px; font-size: 14px; font-weight: 600; color: #5F6368; line-height: 1.5; }
  .kpis { display: grid; grid-template-columns: repeat(3, 1fr); gap: 10px; margin-top: 12px; }
  .kpi { padding: 15px 13px; border-radius: 22px; }
  .kpi.blue { background: #E8F0FE; border-color: #D2E3FC; color: #174EA6; }
  .kpi.green { background: #E6F4EA; border-color: #CEEAD6; color: #137333; }
  .kpi.yellow { background: #FEF7E0; border-color: #FDE293; color: #B06000; }
  .kpi-label { font-size: 12.5px; font-weight: 700; }
  .kpi-num { font-size: 25px; font-weight: 800; margin-top: 7px; line-height: 1.15; letter-spacing: -0.015em; }
  .section { padding: 18px 20px; margin-top: 12px; }
  .section-head { display: flex; align-items: center; justify-content: space-between; gap: 8px; margin-bottom: 12px; }
  .card-title { font-size: 17px; font-weight: 800; color: #202124; }
  .peak-pill {
    font-size: 12px; font-weight: 700; color: #1A73E8;
    background: #E8F0FE; border: 1px solid #D2E3FC; padding: 3px 10px; border-radius: 999px; white-space: nowrap;
  }
  .reading-text { font-size: 17.5px; font-weight: 700; color: #202124; line-height: 1.5; }
  .reading-foot {
    margin-top: 10px; padding-top: 10px; border-top: 1px solid #F1F3F4;
    font-size: 12px; font-weight: 500; color: #80868B; line-height: 1.5;
  }
  .chart { display: flex; align-items: flex-end; gap: 4px; height: 118px; }
  .bar-track {
    flex: 1; height: 100%; border-radius: 999px; background: #F1F3F4;
    display: flex; align-items: flex-end; overflow: hidden;
  }
  .bar-fill { width: 100%; border-radius: 999px; background: #8AB4F8; }
  .bar-fill.peak { background: #1A73E8; }
  .axis { display: flex; justify-content: space-between; font-size: 12px; font-weight: 600; color: #80868B; margin-top: 8px; }
  .footer {
    margin-top: 18px; padding-top: 13px; border-top: 1px solid #E8EAED;
    text-align: center; font-size: 12px; font-weight: 600; color: #80868B;
  }
`;

const RESEARCH_CSS = `
  #card {
    position: relative; width: 540px; min-height: 620px; padding: 26px 24px 24px; box-sizing: border-box;
    background:
      radial-gradient(360px 260px at 8% 3%, rgba(211, 227, 253, 0.72) 0%, rgba(211, 227, 253, 0) 70%),
      radial-gradient(320px 240px at 94% 48%, rgba(230, 244, 234, 0.70) 0%, rgba(230, 244, 234, 0) 72%),
      radial-gradient(320px 240px at 14% 96%, rgba(254, 247, 224, 0.65) 0%, rgba(254, 247, 224, 0) 72%),
      linear-gradient(180deg, #F0F4F9 0%, #F8F9FA 100%);
    overflow: hidden;
  }
  .masthead { display: flex; justify-content: space-between; align-items: flex-start; gap: 12px; margin-bottom: 16px; }
  .head-main { flex: 1; min-width: 0; }
  .eyebrow-row { display: flex; align-items: center; gap: 7px; }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.6px; color: #5F6368; }
  .title { font-size: 28px; font-weight: 800; color: #202124; letter-spacing: -0.025em; margin-top: 5px; line-height: 1.24; overflow-wrap: anywhere; }
  .subtitle { font-size: 14px; font-weight: 500; color: #5F6368; margin-top: 6px; line-height: 1.48; overflow-wrap: anywhere; }
  .meta { display: flex; flex-direction: column; align-items: flex-end; gap: 6px; flex: none; }
  .pill {
    display: inline-flex; align-items: center; gap: 6px; padding: 6px 12px; border-radius: 999px;
    font-size: 12.5px; font-weight: 700; background: #FFFFFF; border: 1px solid #DADCE0; color: #5F6368; white-space: nowrap;
  }
  .pill.blue { background: #E8F0FE; border-color: #D2E3FC; color: #174EA6; }
  .summary-card {
    position: relative; overflow: hidden; padding: 19px 20px 19px 24px;
    background: linear-gradient(135deg, #E8F0FE 0%, #FFFFFF 68%); border-color: #D2E3FC;
  }
  .summary-card::before { content: ""; position: absolute; left: 0; top: 0; bottom: 0; width: 5px; background: #1A73E8; }
  .eyebrow-blue { display: flex; align-items: center; gap: 6px; font-size: 12px; font-weight: 800; letter-spacing: 1.4px; color: #1A73E8; }
  .summary-text { font-size: 17px; font-weight: 600; color: #202124; line-height: 1.58; margin-top: 7px; overflow-wrap: anywhere; }
  .section { padding: 19px 20px; margin-top: 12px; }
  .section-head { display: flex; align-items: center; justify-content: space-between; margin-bottom: 12px; }
  .card-title { font-size: 17.5px; font-weight: 800; color: #202124; }
  .count-chip {
    font-size: 12px; font-weight: 700; color: #137333;
    background: #E6F4EA; border: 1px solid #CEEAD6; padding: 3px 10px; border-radius: 999px;
  }
  .finding { display: flex; gap: 12px; padding: 12px 0; border-bottom: 1px solid #F1F3F4; }
  .finding:first-child { padding-top: 0; }
  .finding:last-child { border-bottom: none; padding-bottom: 0; }
  .f-idx {
    font-size: 12.5px; font-weight: 800; padding: 3px 9px; border-radius: 999px;
    height: fit-content; margin-top: 1px; flex: none;
  }
  .f-idx.b { color: #174EA6; background: #E8F0FE; }
  .f-idx.g { color: #137333; background: #E6F4EA; }
  .f-idx.y { color: #B06000; background: #FEF7E0; }
  .f-idx.r { color: #C5221F; background: #FCE8E6; }
  .f-body { flex: 1; min-width: 0; }
  .f-title { font-size: 16.5px; font-weight: 700; color: #202124; line-height: 1.4; overflow-wrap: anywhere; }
  .f-detail { font-size: 14.5px; color: #5F6368; margin-top: 4px; line-height: 1.52; overflow-wrap: anywhere; }
  .source-list { display: flex; flex-direction: column; gap: 8px; }
  .source-row {
    display: flex; align-items: flex-start; gap: 10px; padding: 10px 12px;
    border-radius: 14px; background: #F8F9FA; border: 1px solid #E8EAED;
  }
  .s-dot {
    width: 22px; height: 22px; border-radius: 50%; flex: none; margin-top: 1px;
    background: #FFFFFF; border: 1px solid #DADCE0; color: #5F6368;
    font-size: 11.5px; font-weight: 800; display: flex; align-items: center; justify-content: center;
  }
  .s-main { flex: 1; min-width: 0; }
  .s-label { font-size: 14px; font-weight: 700; color: #202124; line-height: 1.38; overflow-wrap: anywhere; }
  .s-url { font-size: 12px; font-weight: 500; color: #5F6368; margin-top: 2px; overflow-wrap: anywhere; }
  .footer {
    margin-top: 18px; padding-top: 13px; border-top: 1px solid rgba(32, 33, 36, 0.08);
    display: flex; align-items: center; justify-content: center; gap: 8px;
    font-size: 12px; font-weight: 700; letter-spacing: 1.3px; color: #80868B;
  }
`;

const GENERIC_CSS = `
  #card {
    position: relative; width: 540px; min-height: 420px; padding: 26px 24px 24px; box-sizing: border-box;
    background:
      radial-gradient(360px 260px at 8% 4%, rgba(211, 227, 253, 0.68) 0%, rgba(211, 227, 253, 0) 70%),
      linear-gradient(180deg, #F0F4F9 0%, #F8F9FA 100%);
    overflow: hidden;
  }
  .eyebrow { font-size: 11.5px; font-weight: 700; letter-spacing: 1.6px; color: #5F6368; }
  .title { font-size: 28px; font-weight: 800; color: #202124; margin-top: 4px; line-height: 1.2; overflow-wrap: anywhere; }
  .subtitle { font-size: 14px; color: #5F6368; margin-top: 6px; line-height: 1.45; overflow-wrap: anywhere; }
  .section { padding: 18px 20px; margin-top: 14px; }
  .kv { padding: 10px 0; border-bottom: 1px solid #F1F3F4; }
  .kv:first-child { padding-top: 0; }
  .kv:last-child { border-bottom: none; padding-bottom: 0; }
  .kv-k { font-size: 12px; font-weight: 700; color: #80868B; letter-spacing: 0.8px; }
  .kv-v { font-size: 15.5px; font-weight: 600; color: #202124; margin-top: 3px; line-height: 1.48; overflow-wrap: anywhere; }
  .footer {
    margin-top: 16px; padding-top: 12px; border-top: 1px solid #E8EAED;
    display: flex; align-items: center; justify-content: center; gap: 8px;
    font-size: 12px; font-weight: 600; color: #80868B;
  }
`;

/** Strip C0 control chars and escape untrusted text for HTML text nodes and double-quoted attributes. */
export function escapeHtml(value: unknown): string {
  const text = (value === null || value === undefined ? "" : String(value)).replace(
    C0_CONTROL_RE,
    ""
  );
  return text
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function isAsciiLetters4(buf: Buffer, offset: number): boolean {
  for (let i = 0; i < 4; i += 1) {
    const b = buf[offset + i];
    if (b === undefined || !((b >= 0x41 && b <= 0x5a) || (b >= 0x61 && b <= 0x7a))) {
      return false;
    }
  }
  return true;
}

function isValidPngStructure(buf: Buffer): boolean {
  if (buf.length < 45 || !buf.subarray(0, 8).equals(PNG_MAGIC)) {
    return false;
  }
  const ihdrLen = buf.readUInt32BE(8);
  const ihdrType = buf.subarray(12, 16).toString("ascii");
  if (ihdrLen !== 13 || ihdrType !== "IHDR") {
    return false;
  }
  const width = buf.readUInt32BE(16);
  const height = buf.readUInt32BE(20);
  if (width === 0 || height === 0) {
    return false;
  }
  let pos = 8;
  while (pos + 12 <= buf.length) {
    const len = buf.readUInt32BE(pos);
    if (!isAsciiLetters4(buf, pos + 4)) {
      return false;
    }
    const chunkType = buf.subarray(pos + 4, pos + 8).toString("ascii");
    const next = pos + 12 + len;
    if (len > buf.length || next > buf.length) {
      return false;
    }
    if (chunkType === "IEND") {
      return len === 0 && next === buf.length;
    }
    pos = next;
  }
  return false;
}

function isValidJpegStructure(buf: Buffer): boolean {
  if (buf.length < 12) {
    return false;
  }
  const marker = buf[3];
  return (
    buf[0] === 0xff &&
    buf[1] === 0xd8 &&
    buf[2] === 0xff &&
    marker !== undefined &&
    marker >= 0xc0 &&
    marker <= 0xfe &&
    buf[buf.length - 2] === 0xff &&
    buf[buf.length - 1] === 0xd9
  );
}

function isValidWebpStructure(buf: Buffer): boolean {
  if (buf.length < 20) {
    return false;
  }
  return (
    buf.subarray(0, 4).equals(RIFF_MAGIC) &&
    buf.readUInt32LE(4) === buf.length - 8 &&
    buf.subarray(8, 12).equals(WEBP_MAGIC) &&
    WEBP_VP8_CHUNKS.has(buf.subarray(12, 16).toString("ascii"))
  );
}

function detectImageMime(bytes: Uint8Array): "image/png" | "image/jpeg" | "image/webp" | null {
  const buf = Buffer.isBuffer(bytes)
    ? bytes
    : Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  if (isValidPngStructure(buf)) {
    return "image/png";
  }
  if (isValidJpegStructure(buf)) {
    return "image/jpeg";
  }
  if (isValidWebpStructure(buf)) {
    return "image/webp";
  }
  return null;
}

/** Allow ONLY structurally valid base64-encoded PNG, JPEG, or WebP data URIs. */
export function sanitizeAvatarDataUri(uri: unknown): string {
  if (typeof uri !== "string") {
    return "";
  }
  const trimmed = uri.trim();
  const match = AVATAR_DATA_URI_RE.exec(trimmed);
  if (match === null) {
    return "";
  }
  const declaredMime = match[1];
  const b64 = match[2];
  if (!declaredMime || !b64 || b64.length % 4 !== 0) {
    return "";
  }
  const decoded = Buffer.from(b64, "base64");
  if (detectImageMime(decoded) !== declaredMime) {
    return "";
  }
  return trimmed;
}

/**
 * Shallow-clone payload, strip raw `avatar_bytes`, convert valid image bytes
 * into `avatar_data_uri`, and reject any non-image or non-allowlisted URI.
 */
export function normalizeCardPayload(payload: Record<string, unknown>): Record<string, unknown> {
  const normalized: Record<string, unknown> = { ...payload };
  const rawAvatar = normalized["avatar_bytes"];
  delete normalized["avatar_bytes"];

  let safeUri = sanitizeAvatarDataUri(normalized["avatar_data_uri"]);
  if (!safeUri && rawAvatar instanceof Uint8Array && rawAvatar.byteLength > 0) {
    const mime = detectImageMime(rawAvatar);
    if (mime !== null) {
      const buf = Buffer.isBuffer(rawAvatar)
        ? rawAvatar
        : Buffer.from(rawAvatar.buffer, rawAvatar.byteOffset, rawAvatar.byteLength);
      safeUri = sanitizeAvatarDataUri(`data:${mime};base64,${buf.toString("base64")}`);
    }
  }
  normalized["avatar_data_uri"] = safeUri;
  return normalized;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function asString(value: unknown, fallback = ""): string {
  if (value === null || value === undefined) {
    return fallback;
  }
  const str = String(value);
  return str.length > 0 ? str : fallback;
}

function asNumber(value: unknown, fallback = 0): number {
  if (typeof value === "number" && Number.isFinite(value)) {
    return value;
  }
  if (typeof value === "string" && value.trim().length > 0) {
    const parsed = Number(value);
    if (Number.isFinite(parsed)) {
      return parsed;
    }
  }
  return fallback;
}

function asInt(value: unknown, fallback = 0): number {
  return Math.trunc(asNumber(value, fallback));
}

function asArray(value: unknown): unknown[] {
  return Array.isArray(value) ? value : [];
}

function firstGrapheme(text: string, fallback = "?"): string {
  const parts = splitGraphemes(text.trim());
  return parts[0] ?? fallback;
}

function wrapDocument(css: string, bodyHtml: string): string {
  return [
    "<!DOCTYPE html>",
    '<html lang="zh-CN">',
    "<head>",
    '<meta charset="utf-8">',
    `<style>${BASE_CSS}${css}</style>`,
    "</head>",
    "<body>",
    bodyHtml,
    "</body>",
    "</html>"
  ].join("\n");
}

function renderHelpIcon(name: string): string {
  switch (name) {
    case "fork":
      return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>';
    case "forkrank":
      return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M7 6H4a3 3 0 0 0 3 5M17 6h3a3 3 0 0 1-3 5"/></svg>';
    case "changelog":
      return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 12a9 9 0 1 0 3-6.7L3 8"/><path d="M3 3v5h5"/><path d="M12 8v4l2.5 1.5"/></svg>';
    case "help":
      return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M9.5 9a2.5 2.5 0 1 1 4.2 1.8c-.9.7-1.7 1.2-1.7 2.4"/><circle cx="12" cy="17" r="0.8" fill="currentColor"/></svg>';
    case "search":
      return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>';
    case "compact":
      return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8M8 13h8M8 17h5"/></svg>';
    default:
      return '<svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 9l3 3-3 3M13 15h3"/></svg>';
  }
}

function renderHelpHtml(payload: Record<string, unknown>): string {
  const botName = asString(payload["bot_name"], "pear");
  const title = asString(payload["title"], "群聊指令指南");
  const items = asArray(payload["items"])
    .filter(isRecord)
    .map((item, idx) => ({
      name: asString(item["name"]),
      usage: asString(item["usage"]),
      description: asString(item["description"]),
      index: asString(item["index"], String(idx + 1).padStart(2, "0"))
    }));

  const hero = items[0];
  const heroHtml = hero
    ? `<div class="hero">
      <svg class="hero-rings" viewBox="0 0 180 180" fill="none" xmlns="http://www.w3.org/2000/svg">
        <circle cx="110" cy="70" r="36" stroke="#FFFFFF" stroke-width="2"/>
        <circle cx="110" cy="70" r="64" stroke="#FFFFFF" stroke-width="1.5" stroke-dasharray="6 6"/>
        <circle cx="110" cy="70" r="92" stroke="#FFFFFF" stroke-width="1"/>
      </svg>
      <div class="hero-icon">
        <svg width="25" height="25" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-2.9-.4-4.1-1.1L3 21l1.6-5.4A8.5 8.5 0 1 1 21 12z"/><path d="M12 8.2l1 2.6 2.6 1-2.6 1-1 2.6-1-2.6-2.6-1 2.6-1 1-2.6z"/></svg>
      </div>
      <div class="hero-main">
        <div class="hero-cmd-row">
          <span class="hero-cmd">${escapeHtml(hero.usage)}</span>
          <span class="hero-pill">或 @${escapeHtml(botName)} 直接问</span>
        </div>
        <div class="hero-desc">${hero.name === "qa" ? "问问题、查群聊记录，句首 @我 就能聊" : escapeHtml(hero.description)}</div>
      </div>
    </div>`
    : "";

  let duoHtml = "";
  if (items.length >= 3) {
    const duoTiles = items.slice(1, 3).map((item, idx) => {
      const duoTone = idx === 0 ? "green" : "yellow";
      let sqClass = duoTone;
      let iconSvg =
        '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="3" y="3" width="18" height="18" rx="4"/><path d="M8 9l3 3-3 3M13 15h3"/></svg>';
      if (item.name === "search") {
        sqClass = "solid-green";
        iconSvg =
          '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><circle cx="11" cy="11" r="7"/><path d="M20 20l-3.5-3.5"/></svg>';
      } else if (item.name === "compact") {
        sqClass = "solid-yellow";
        iconSvg =
          '<svg width="21" height="21" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><rect x="4" y="4" width="16" height="16" rx="3"/><path d="M8 9h8M8 13h8M8 17h5"/></svg>';
      }
      return `<div class="duo-tile ${duoTone}">
        <div class="duo-top">
          <div class="sq ${sqClass}">${iconSvg}</div>
          <span class="idx-chip mono">${escapeHtml(item.index)}</span>
        </div>
        <div class="duo-cmd">${escapeHtml(item.usage)}</div>
        <div class="duo-desc">${escapeHtml(item.description)}</div>
      </div>`;
    });
    duoHtml = `<div class="duo">${duoTiles.join("\n")}</div>`;
  }

  const restItems = items.length >= 3 ? items.slice(3) : items.slice(1);
  const toneMap: Record<string, string> = {
    fork: "red",
    forkrank: "yellow",
    changelog: "blue",
    help: "green",
    search: "green",
    compact: "yellow"
  };
  const tones = ["red", "yellow", "blue", "green"] as const;
  const restHtml =
    restItems.length > 0
      ? `<div class="cmd-card">${restItems
          .map((item, idx) => {
            const tone = toneMap[item.name] ?? tones[idx % 4] ?? "blue";
            return `<div class="cmd-row">
              <div class="sq ${tone}">${renderHelpIcon(item.name)}</div>
              <div class="cmd-text">
                <div class="cmd-name">${escapeHtml(item.usage)}</div>
                <div class="cmd-desc">${escapeHtml(item.description)}</div>
              </div>
              <span class="cmd-idx mono">${escapeHtml(item.index)}</span>
            </div>`;
          })
          .join("\n")}</div>`
      : "";

  const body = `<div id="card">
  ${GBAR_HTML}
  <div class="content">
    <div class="masthead">
      <div class="brand-row">
        <div class="brand-mark">
          <svg width="26" height="26" viewBox="0 0 28 28" fill="none" xmlns="http://www.w3.org/2000/svg">
            <path d="M14 3C14.9 9.2 18.8 13.1 25 14C18.8 14.9 14.9 18.8 14 25C13.1 18.8 9.2 14.9 3 14C9.2 13.1 13.1 9.2 14 3Z" fill="#4285F4"/>
            <circle cx="22" cy="6" r="2.6" fill="#EA4335"/>
            <circle cx="6" cy="22" r="2.3" fill="#FBBC04"/>
            <circle cx="22.5" cy="22" r="2.1" fill="#34A853"/>
          </svg>
        </div>
        <div>
          <div class="eyebrow">${escapeHtml(botName.toUpperCase())} ASSISTANT</div>
          <div class="title">${escapeHtml(title)}</div>
        </div>
      </div>
      <span class="pill green"><span class="dot"></span>${items.length} 条可用</span>
    </div>
    ${heroHtml}
    ${duoHtml}
    ${restHtml}
    <div class="footer">
      ${GDOTS_HTML}
      <span>普通群聊保持静默 · 仅 @${escapeHtml(botName)} 或 / 指令触发</span>
    </div>
  </div>
</div>`;

  return wrapDocument(HELP_CSS, body);
}

function renderForkHtml(payload: Record<string, unknown>): string {
  const botName = asString(payload["bot_name"], "pear");
  const targetName = asString(payload["target_name"]);
  const reason = asString(payload["reason"], "看他不顺眼");
  const fromName = asString(payload["from_name"]);
  const avatarUri = sanitizeAvatarDataUri(payload["avatar_data_uri"]);

  const avatarHtml = avatarUri
    ? `<img class="avatar" src="${escapeHtml(avatarUri)}" alt="avatar">`
    : `<div class="avatar-fallback">${escapeHtml(firstGrapheme(targetName))}</div>`;

  const body = `<div id="card">
  <div class="pass">
    <div class="pass-hero">
      <svg class="orbit-bg" viewBox="0 0 200 200" fill="none" xmlns="http://www.w3.org/2000/svg">
        <circle cx="130" cy="70" r="46" stroke="#FFFFFF" stroke-width="2"/>
        <circle cx="130" cy="70" r="82" stroke="#FFFFFF" stroke-width="1.5" stroke-dasharray="6 6"/>
        <circle cx="130" cy="70" r="118" stroke="#FFFFFF" stroke-width="1"/>
      </svg>
      <div class="pass-topbar">
        <div class="head-left">
          <svg width="20" height="20" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M22 2L11 13"/><path d="M22 2l-7 20-4-9-9-4 20-7z"/></svg>
          <span>${escapeHtml(botName.toUpperCase())} AIRLINES · 放逐登机牌</span>
        </div>
        <span class="head-pill mono">LX-404</span>
      </div>
      <div class="passenger-row">
        ${avatarHtml}
        <div class="who">
          <div class="eyebrow">PASSENGER · 涉事群友</div>
          <div class="target-name">${escapeHtml(targetName)}</div>
        </div>
      </div>
    </div>
    <div class="gstripe"><span class="b"></span><span class="r"></span><span class="y"></span><span class="g"></span></div>
    <div class="pass-body">
      <div class="stamp-wrap">
        <svg class="stamp" viewBox="0 0 118 118" xmlns="http://www.w3.org/2000/svg">
          <circle cx="59" cy="59" r="54" fill="none" stroke="#EA4335" stroke-width="3.2"/>
          <circle cx="59" cy="59" r="45" fill="none" stroke="#EA4335" stroke-width="1.5" stroke-dasharray="4 2.5"/>
          <text x="59" y="61" text-anchor="middle" font-family="Noto Sans SC, Microsoft YaHei, sans-serif" font-size="17" font-weight="800" fill="#EA4335">已叉出去</text>
          <text x="59" y="79" text-anchor="middle" font-family="Consolas, monospace" font-size="8.2" font-weight="700" letter-spacing="2.2" fill="#EA4335">EJECTED</text>
        </svg>
      </div>
      <div class="route">
        <div class="station from">
          <div class="station-code mono">CHAT · FROM</div>
          <div class="station-name">群聊现场</div>
        </div>
        <svg class="route-line" viewBox="0 0 200 34" preserveAspectRatio="none" xmlns="http://www.w3.org/2000/svg">
          <path d="M6 22 C 54 6, 136 6, 188 20" fill="none" stroke="#4285F4" stroke-width="2.2" stroke-dasharray="5 5" stroke-linecap="round"/>
          <circle cx="6" cy="22" r="3.6" fill="#1A73E8"/>
          <circle cx="188" cy="20" r="3.6" fill="#EA4335"/>
          <g transform="translate(174 8) rotate(20)"><path d="M0 0l12 5-12 5 2.6-5L0 0z" fill="#1A73E8"/></g>
        </svg>
        <div class="station to">
          <div class="station-code mono">ORBIT · TO</div>
          <div class="station-name">近地轨道</div>
        </div>
      </div>
      <div class="reason-box">
        <div class="reason-label">放逐理由</div>
        <div class="reason-text">${escapeHtml(reason)}</div>
        ${fromName ? `<div class="reason-from">发起人 · ${escapeHtml(fromName)}</div>` : ""}
      </div>
    </div>
    <div class="perf"><div class="notch left"></div><div class="notch right"></div></div>
    <div class="stub">
      <div class="stub-cols">
        <div class="meta"><div class="meta-label">登机口</div><div class="meta-value mono">0X</div></div>
        <div class="meta"><div class="meta-label">座位</div><div class="meta-value">太空舱</div></div>
        <div class="meta"><div class="meta-label">状态</div><span class="status-pill"><span class="status-dot"></span>已发射</span></div>
      </div>
      <svg class="barcode" width="180" height="44" viewBox="0 0 180 44" xmlns="http://www.w3.org/2000/svg" fill="#202124">
        <rect x="0" y="0" width="4" height="44"/><rect x="7" y="0" width="2" height="44"/><rect x="12" y="0" width="5" height="44"/>
        <rect x="20" y="0" width="2" height="44"/><rect x="25" y="0" width="3" height="44"/><rect x="31" y="0" width="5" height="44"/>
        <rect x="39" y="0" width="2" height="44"/><rect x="44" y="0" width="4" height="44"/><rect x="51" y="0" width="2" height="44"/>
        <rect x="56" y="0" width="5" height="44"/><rect x="64" y="0" width="3" height="44"/><rect x="70" y="0" width="2" height="44"/>
        <rect x="75" y="0" width="4" height="44"/><rect x="82" y="0" width="2" height="44"/><rect x="87" y="0" width="5" height="44"/>
        <rect x="95" y="0" width="2" height="44"/><rect x="100" y="0" width="3" height="44"/><rect x="106" y="0" width="4" height="44"/>
        <rect x="113" y="0" width="2" height="44"/><rect x="118" y="0" width="5" height="44"/><rect x="126" y="0" width="2" height="44"/>
        <rect x="131" y="0" width="4" height="44"/><rect x="138" y="0" width="2" height="44"/><rect x="143" y="0" width="5" height="44"/>
        <rect x="151" y="0" width="2" height="44"/><rect x="156" y="0" width="4" height="44"/><rect x="163" y="0" width="2" height="44"/>
        <rect x="168" y="0" width="5" height="44"/><rect x="176" y="0" width="3" height="44"/>
      </svg>
      <div class="stub-foot mono">${escapeHtml(botName.toUpperCase())} · GROUP MEME</div>
    </div>
  </div>
</div>`;

  return wrapDocument(FORK_CSS, body);
}

function renderForkRankHtml(payload: Record<string, unknown>): string {
  const botName = asString(payload["bot_name"], "pear");
  const groupName = asString(payload["group_name"]);
  const entries = asArray(payload["entries"])
    .filter(isRecord)
    .map((entry, idx) => ({
      rank: asInt(entry["rank"], idx + 1),
      name: asString(entry["name"]),
      count: Math.max(0, asInt(entry["count"], 0)),
      lastTime: asString(entry["last_time"])
    }));

  let mainHtml: string;
  const champ = entries[0];
  if (champ) {
    const maxCount = champ.count > 0 ? champ.count : 1;
    const listEntries = entries.slice(1);
    const listHtml =
      listEntries.length > 0
        ? `<div class="card list">${listEntries
            .map((entry) => {
              const rankClass = entry.rank === 2 ? "rank-2" : entry.rank === 3 ? "rank-3" : "rank-x";
              const fillClass = entry.rank === 2 ? "fill-2" : entry.rank === 3 ? "fill-3" : "fill-x";
              const pct = Math.max(0, Math.min(100, (entry.count / maxCount) * 100));
              return `<div class="row">
                <div class="rank-badge mono ${rankClass}">${entry.rank}</div>
                <div>
                  <div class="who-top">
                    <span class="who-name">${escapeHtml(entry.name)}</span>
                    <span class="count mono">${entry.count} 次</span>
                  </div>
                  ${entry.lastTime ? `<div class="who-time mono">最近 · ${escapeHtml(entry.lastTime)}</div>` : ""}
                  <div class="track"><div class="fill ${fillClass}" style="width: ${pct.toFixed(1)}%;"></div></div>
                </div>
              </div>`;
            })
            .join("\n")}</div>`
        : "";
    mainHtml = `<div class="card champion">
      <div class="champ-top">
        <div class="crown-badge">
          <svg width="24" height="24" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M3 7l4 4 5-7 5 7 4-4v11a1 1 0 0 1-1 1H4a1 1 0 0 1-1-1V7z"/></svg>
        </div>
        <div class="champ-avatar">${escapeHtml(firstGrapheme(champ.name))}</div>
        <div class="champ-info">
          <div class="champ-name">${escapeHtml(champ.name)}</div>
          ${champ.lastTime ? `<div class="champ-time mono">最近被叉 · ${escapeHtml(champ.lastTime)}</div>` : ""}
        </div>
        <div class="champ-count mono">${champ.count}<small> 次</small></div>
      </div>
      <div class="champ-bar"><div class="champ-bar-fill"></div></div>
    </div>
    ${listHtml}`;
  } else {
    mainHtml = `<div class="card empty">
      <div class="empty-icon">
        <svg width="26" height="26" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M8 21h8M12 17v4M7 4h10v5a5 5 0 0 1-10 0V4z"/><path d="M7 6H4a3 3 0 0 0 3 5M17 6h3a3 3 0 0 1-3 5"/></svg>
      </div>
      <div class="empty-title">本群还没人上过榜</div>
      <div class="empty-sub">发送 @群友 /x 理由，送出第一张「叉出去」</div>
    </div>`;
  }

  const body = `<div id="card">
  ${GBAR_HTML}
  <div class="content">
    <div class="masthead">
      <div>
        <div class="eyebrow">FORK LEADERBOARD</div>
        <div class="title">群内叉榜</div>
      </div>
      ${groupName ? `<span class="pill">${escapeHtml(groupName)}</span>` : ""}
    </div>
    ${mainHtml}
    <div class="foot mono">
      ${GDOTS_HTML}
      <span>${escapeHtml(botName.toUpperCase())} · FORK LEADERBOARD</span>
    </div>
  </div>
</div>`;

  return wrapDocument(FORKRANK_CSS, body);
}

function renderChangelogHtml(payload: Record<string, unknown>): string {
  const botName = asString(payload["bot_name"], "pear");
  const versions = asArray(payload["versions"])
    .filter(isRecord)
    .map((ver) => ({
      version: asString(ver["version"]),
      date: asString(ver["date"]),
      title: asString(ver["title"]),
      changes: asArray(ver["changes"]).map((c) => asString(c))
    }));

  const releasesHtml = versions
    .map((ver) => {
      const changesHtml = ver.changes
        .map(
          (change) => `<div class="change">
            <span class="chk"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.6" stroke-linecap="round" stroke-linejoin="round"><path d="M5 13l4 4L19 7"/></svg></span>
            <span>${escapeHtml(change)}</span>
          </div>`
        )
        .join("\n");
      return `<div class="release">
        <div class="vhead">
          <span class="vbadge mono">v${escapeHtml(ver.version)}</span>
          <span class="vdate mono">${escapeHtml(ver.date)}</span>
        </div>
        ${ver.title ? `<div class="vtitle">${escapeHtml(ver.title)}</div>` : ""}
        <div class="changes">${changesHtml}</div>
        <div class="release-foot mono">
          <span>${escapeHtml(botName.toUpperCase())} · RELEASE NOTES</span>
          ${GDOTS_HTML}
        </div>
      </div>`;
    })
    .join("\n");

  const body = `<div id="card">
  ${GBAR_HTML}
  <div class="content">
    <div class="masthead">
      <div>
        <div class="eyebrow">RELEASE NOTES</div>
        <div class="title">更新日志</div>
      </div>
      <span class="pill mono">${GDOTS_HTML}${escapeHtml(botName.toUpperCase())}</span>
    </div>
    ${releasesHtml}
  </div>
</div>`;

  return wrapDocument(CHANGELOG_CSS, body);
}

function renderCompactHtml(payload: Record<string, unknown>): string {
  const titleLabel = asString(payload["title_label"], "24H 群聊小报");
  const groupName = asString(payload["group_name"]);
  const date = asString(payload["date"]);
  const hasGap = Boolean(payload["has_gap"]);
  const headline = asString(payload["headline"]);
  const stats = isRecord(payload["stats"]) ? payload["stats"] : {};
  const total = asInt(stats["total"], 0);
  const speakers = asInt(stats["speakers"], 0);
  const hourly = asArray(stats["hourly"])
    .slice(0, 24)
    .map((v) => Math.max(0, asNumber(v, 0)));
  const maxVal = hourly.length > 0 ? Math.max(...hourly) : 0;
  const peakIdx = maxVal > 0 ? hourly.indexOf(maxVal) : -1;
  const peakLabel = peakIdx >= 0 ? `${String(peakIdx).padStart(2, "0")}:00` : "--";

  const topMembers = asArray(stats["top_members"])
    .filter(isRecord)
    .map((m) => ({
      name: asString(m["name"]),
      count: Math.max(0, asInt(m["count"], 0))
    }));
  const maxMember = topMembers[0]?.count && topMembers[0].count > 0 ? topMembers[0].count : 1;

  const keywords = asArray(stats["keywords"]).map((kw) => asString(kw));
  const kwColors = ["#4285F4", "#EA4335", "#F9AB00", "#34A853"] as const;

  const topics = asArray(payload["topics"])
    .filter(isRecord)
    .map((t) => ({
      title: asString(t["title"]),
      summary: asString(t["summary"])
    }));

  const quotes = asArray(payload["quotes"])
    .filter(isRecord)
    .map((q) => ({
      text: asString(q["text"]),
      nickname: asString(q["nickname"])
    }));

  const barsHtml = hourly
    .map((v) => {
      if (maxVal > 0 && v > 0) {
        const pct = ((v / maxVal) * 100).toFixed(1);
        const peakClass = v === maxVal ? "peak" : "";
        return `<div class="bar-track"><div class="bar-fill ${peakClass}" style="height: ${pct}%;"></div></div>`;
      }
      return '<div class="bar-track"></div>';
    })
    .join("");

  const membersHtml = topMembers
    .map((m, idx) => {
      const rankNum = idx + 1;
      const rankClass = `rank-${(idx % 5) + 1}`;
      const pct = Math.max(0, Math.min(100, (m.count / maxMember) * 100));
      return `<div class="member">
        <span class="rank-badge mono ${rankClass}">${rankNum}</span>
        <span class="m-name">${escapeHtml(m.name)}</span>
        <span class="m-track"><span class="m-fill" style="width: ${pct.toFixed(1)}%;"></span></span>
        <span class="m-count mono">${m.count}</span>
      </div>`;
    })
    .join("\n");

  const keywordsHtml = keywords
    .map((kw, idx) => {
      const color = kwColors[idx % 4] ?? "#4285F4";
      return `<span class="kw"><span style="color: ${color}; font-weight: 800;">#</span> ${escapeHtml(kw)}</span>`;
    })
    .join("");

  const topicsHtml =
    topics.length > 0
      ? `<div class="card section">
          <div class="section-head"><div class="card-title">今日话题</div></div>
          ${topics
            .map(
              (t, idx) => `<div class="topic">
                <div class="t-idx mono">${String(idx + 1).padStart(2, "0")}</div>
                <div>
                  <div class="t-title">${escapeHtml(t.title)}</div>
                  ${t.summary ? `<div class="t-summary">${escapeHtml(t.summary)}</div>` : ""}
                </div>
              </div>`
            )
            .join("\n")}
        </div>`
      : "";

  const quotesHtml =
    quotes.length > 0
      ? `<div class="quotes">
          <div class="section-label">金句摘录</div>
          ${quotes
            .map(
              (q, idx) => `<div class="card quote">
                <div class="q-mark serif ${idx % 2 === 0 ? "blue" : "green"}">“</div>
                <div class="q-text serif">${escapeHtml(q.text)}</div>
                <div class="q-who">— ${escapeHtml(q.nickname)}</div>
              </div>`
            )
            .join("\n")}
        </div>`
      : "";

  const body = `<div id="card">
  ${GBAR_HTML}
  <div class="content">
    <div class="masthead">
      <div>
        <div class="eyebrow-row">
          ${GDOTS_HTML}
          <span class="eyebrow">DAILY DIGEST · ${escapeHtml(titleLabel)}</span>
        </div>
        <div class="title">${escapeHtml(groupName)}</div>
      </div>
      <div class="meta">
        <span class="pill mono">${escapeHtml(date)}</span>
        ${hasGap ? '<span class="pill warn">部分消息可能有遗漏</span>' : ""}
      </div>
    </div>
    <div class="card headline-card">
      <div class="eyebrow-blue">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4L12 2z"/></svg>
        今日主线
      </div>
      <div class="headline">${escapeHtml(headline)}</div>
    </div>
    <div class="kpis">
      <div class="card kpi blue">
        <div class="kpi-label">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12a8.5 8.5 0 0 1-8.5 8.5c-1.5 0-2.9-.4-4.1-1.1L3 21l1.6-5.4A8.5 8.5 0 1 1 21 12z"/></svg>
          消息总数
        </div>
        <div class="kpi-num mono">${total}</div>
      </div>
      <div class="card kpi green">
        <div class="kpi-label">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M16 21v-2a4 4 0 0 0-4-4H6a4 4 0 0 0-4 4v2"/><circle cx="9" cy="7" r="4"/><path d="M22 21v-2a4 4 0 0 0-3-3.87M16 3.13a4 4 0 0 1 0 7.75"/></svg>
          发言人数
        </div>
        <div class="kpi-num mono">${speakers}</div>
      </div>
      <div class="card kpi yellow">
        <div class="kpi-label">
          <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/></svg>
          高峰时段
        </div>
        <div class="kpi-num mono">${escapeHtml(peakLabel)}</div>
      </div>
    </div>
    <div class="card section">
      <div class="section-head">
        <div class="card-title">24 小时活跃</div>
        ${peakIdx >= 0 ? `<span class="peak-pill mono">峰值 ${escapeHtml(peakLabel)}</span>` : ""}
      </div>
      <div class="chart">${barsHtml}</div>
      <div class="axis mono"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>
    </div>
    <div class="card section">
      <div class="section-head"><div class="card-title">活跃群友 Top 5</div></div>
      ${membersHtml}
    </div>
    <div class="card section">
      <div class="section-head"><div class="card-title">热门关键词</div></div>
      <div class="chips">${keywordsHtml}</div>
    </div>
    ${topicsHtml}
    ${quotesHtml}
  </div>
</div>`;

  return wrapDocument(COMPACT_CSS, body);
}

/** Redact secrets AND model/vendor/gateway names before escaping for token_daily HTML. */
function billEsc(value: unknown, fallback = ""): string {
  const raw = asString(value, fallback);
  return escapeHtml(redactSensitiveLeaks(raw, { stripModelNames: true }));
}

function renderTokenDailyHtml(payload: Record<string, unknown>): string {
  const bot = billEsc(payload["bot_name"], "梨🐱");
  const sched = billEsc(payload["schedule_time"], "23:05");
  const billDate = billEsc(payload["date"], "--");
  const srcLabel = billEsc(payload["cost_source"], "估算");
  const displayCost = billEsc(payload["cost_display"], "¥0.00");
  const costAnalogy = billEsc(payload["cost_analogy"], "几乎没怎么花电费");
  const readAnalogy = billEsc(payload["read_analogy"], "今天还没读多少字");
  const totalCalls = asInt(payload["calls"], 0);
  const chatCalls = asInt(payload["chat_calls"], 0);
  const ocrCalls = asInt(payload["ocr_calls"], 0);
  const readWan = billEsc(payload["read_wan"], "0");
  const outWan = billEsc(payload["out_wan"], "0");
  const hitPct = asNumber(payload["cache_hit_pct"], 0).toFixed(1);
  const inTok = asInt(payload["in_total"], 0);
  const outTok = asInt(payload["out_total"], 0);
  const reasTok = asInt(payload["reasoning"], 0);
  const avgSec = asNumber(payload["avg_sec"], 0).toFixed(1);

  const rawHourly = asArray(payload["hourly_calls"]).slice(0, 24);
  const hourly =
    rawHourly.length > 0
      ? rawHourly.map((v) => Math.max(0, asNumber(v, 0)))
      : Array.from({ length: 24 }, () => 0);
  const maxVal = hourly.length > 0 ? Math.max(...hourly) : 0;
  const peakHour = billEsc(payload["peak_hour"], "--");
  const peakCalls = asInt(payload["peak_calls"], 0);

  const barsHtml = hourly
    .map((v) => {
      if (maxVal > 0 && v > 0) {
        const pct = ((v / maxVal) * 100).toFixed(1);
        const peakClass = v === maxVal ? "peak" : "";
        return `<div class="bar-track"><div class="bar-fill ${peakClass}" style="height: ${pct}%;"></div></div>`;
      }
      return '<div class="bar-track"></div>';
    })
    .join("");

  const body = `<div id="card">
  ${GBAR_HTML}
  <div class="content">
    <div class="masthead">
      <div>
        <div class="eyebrow-row">
          ${GDOTS_HTML}
          <span class="eyebrow">PEAR DAILY BILL · 每日营业账单</span>
        </div>
        <div class="title">${bot} 今日开销日报</div>
        <div class="subtitle">每天 ${sched} 自动播报 · 陪大家聊天用了多少字、花了多少电费</div>
      </div>
      <div class="meta">
        <span class="pill mono">${billDate}</span>
      </div>
    </div>
    <div class="card hero-card">
      <div class="hero-eyebrow">今日电费账单（${srcLabel}）</div>
      <div class="hero-row">
        <span class="hero-cost mono">${displayCost}</span>
        <span class="analogy-pill">${costAnalogy}</span>
      </div>
      <div class="hero-sub">共营业 ${totalCalls} 次（群聊 ${chatCalls} 次 · 认人识图 ${ocrCalls} 次）</div>
    </div>
    <div class="kpis">
      <div class="card kpi blue">
        <div class="kpi-label">读了多少字</div>
        <div class="kpi-num mono">${readWan}</div>
      </div>
      <div class="card kpi green">
        <div class="kpi-label">回复多少字</div>
        <div class="kpi-num mono">${outWan}</div>
      </div>
      <div class="card kpi yellow">
        <div class="kpi-label">记忆省脑力</div>
        <div class="kpi-num mono">${hitPct}%</div>
      </div>
    </div>
    <div class="card section">
      <div class="section-head"><div class="card-title">今日阅读量折算</div></div>
      <div class="reading-text">${readAnalogy}</div>
      <div class="reading-foot mono">原始计量：输入 ${inTok} · 输出 ${outTok} Token（含思考 ${reasTok}）· 均响应 ${avgSec}s</div>
    </div>
    <div class="card section">
      <div class="section-head">
        <div class="card-title">24 小时营业分布</div>
        ${maxVal > 0 ? `<span class="peak-pill mono">高峰 ${peakHour}（${peakCalls} 次）</span>` : ""}
      </div>
      <div class="chart">${barsHtml}</div>
      <div class="axis mono"><span>00:00</span><span>06:00</span><span>12:00</span><span>18:00</span><span>23:00</span></div>
    </div>
    <div class="footer">${bot} 自动播报 · 仅统计本群营业消耗 · 每天 ${sched}</div>
  </div>
</div>`;

  return wrapDocument(TOKEN_DAILY_CSS, body);
}

interface ResearchFinding {
  title: string;
  detail: string;
}

interface ResearchSource {
  label: string;
  url: string;
}

function parseResearchFindings(raw: unknown): ResearchFinding[] {
  const out: ResearchFinding[] = [];
  for (const item of asArray(raw)) {
    if (typeof item === "string") {
      if (item.trim().length > 0) {
        out.push({ title: item.trim(), detail: "" });
      }
    } else if (isRecord(item)) {
      const title = asString(item["title"] ?? item["label"] ?? item["heading"]);
      const detail = asString(item["detail"] ?? item["summary"] ?? item["text"] ?? item["body"]);
      if (title || detail) {
        out.push({ title: title || detail, detail: title ? detail : "" });
      }
    }
  }
  return out;
}

function parseResearchSources(raw: unknown): ResearchSource[] {
  const out: ResearchSource[] = [];
  for (const item of asArray(raw)) {
    if (typeof item === "string") {
      if (item.trim().length > 0) {
        out.push({ label: item.trim(), url: "" });
      }
    } else if (isRecord(item)) {
      const label = asString(item["title"] ?? item["label"] ?? item["domain"] ?? item["name"]);
      const url = asString(item["url"] ?? item["href"] ?? item["link"]);
      if (label || url) {
        out.push({ label: label || url, url: label ? url : "" });
      }
    }
  }
  return out;
}

function renderResearchHtml(payload: Record<string, unknown>): string {
  const botName = asString(payload["bot_name"], "pear");
  const title = asString(payload["title"], "深度调研简报");
  const subtitle = asString(payload["subtitle"]);
  const date = asString(payload["date"]);
  const groupName = asString(payload["group_name"]);
  const shortId = asString(payload["short_id"]);
  const summary = asString(payload["summary"]);
  const findings = parseResearchFindings(payload["findings"]);
  const sources = parseResearchSources(payload["sources"]);

  const idxTones = ["b", "g", "y", "r"] as const;
  const findingsHtml =
    findings.length > 0
      ? `<div class="card section">
          <div class="section-head">
            <div class="card-title">关键发现</div>
            <span class="count-chip mono">${findings.length} 条</span>
          </div>
          ${findings
            .map((f, idx) => {
              const tone = idxTones[idx % 4] ?? "b";
              return `<div class="finding">
                <span class="f-idx mono ${tone}">${String(idx + 1).padStart(2, "0")}</span>
                <div class="f-body">
                  <div class="f-title">${escapeHtml(f.title)}</div>
                  ${f.detail ? `<div class="f-detail">${escapeHtml(f.detail)}</div>` : ""}
                </div>
              </div>`;
            })
            .join("\n")}
        </div>`
      : "";

  const sourcesHtml =
    sources.length > 0
      ? `<div class="card section">
          <div class="section-head">
            <div class="card-title">参考来源</div>
            <span class="pill mono">${sources.length}</span>
          </div>
          <div class="source-list">
            ${sources
              .map(
                (s, idx) => `<div class="source-row">
                  <span class="s-dot mono">${idx + 1}</span>
                  <div class="s-main">
                    <div class="s-label">${escapeHtml(s.label)}</div>
                    ${s.url ? `<div class="s-url mono">${escapeHtml(s.url)}</div>` : ""}
                  </div>
                </div>`
              )
              .join("\n")}
          </div>
        </div>`
      : "";

  const metaPills: string[] = [];
  if (shortId) {
    metaPills.push(`<span class="pill blue mono">#${escapeHtml(shortId)}</span>`);
  }
  if (date) {
    metaPills.push(`<span class="pill mono">${escapeHtml(date)}</span>`);
  }
  if (groupName) {
    metaPills.push(`<span class="pill">${escapeHtml(groupName)}</span>`);
  }

  const body = `<div id="card">
  ${GBAR_HTML}
  <div class="content">
    <div class="masthead">
      <div class="head-main">
        <div class="eyebrow-row">
          ${GDOTS_HTML}
          <span class="eyebrow">DEEP RESEARCH · 深度调研</span>
        </div>
        <div class="title">${escapeHtml(title)}</div>
        ${subtitle ? `<div class="subtitle">${escapeHtml(subtitle)}</div>` : ""}
      </div>
      ${metaPills.length > 0 ? `<div class="meta">${metaPills.join("")}</div>` : ""}
    </div>
    ${
      summary
        ? `<div class="card summary-card">
            <div class="eyebrow-blue">
              <svg width="14" height="14" viewBox="0 0 24 24" fill="currentColor"><path d="M12 2l2.4 7.6L22 12l-7.6 2.4L12 22l-2.4-7.6L2 12l7.6-2.4L12 2z"/></svg>
              核心结论
            </div>
            <div class="summary-text">${escapeHtml(summary)}</div>
          </div>`
        : ""
    }
    ${findingsHtml}
    ${sourcesHtml}
    <div class="footer mono">
      ${GDOTS_HTML}
      <span>${escapeHtml(botName.toUpperCase())} · RESEARCH BRIEF</span>
    </div>
  </div>
</div>`;

  return wrapDocument(RESEARCH_CSS, body);
}

function renderGenericHtml(template: string, payload: Record<string, unknown>): string {
  const botName = asString(payload["bot_name"], "pear");
  const title = asString(payload["title"], template || "卡片");
  const subtitle = asString(payload["subtitle"]);

  const hiddenKeys = new Set(["avatar_data_uri", "avatar_bytes", "title", "subtitle", "bot_name"]);
  const rows: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (hiddenKeys.has(key) || value === null || value === undefined || value === "") {
      continue;
    }
    let text: string;
    if (typeof value === "object") {
      try {
        text = JSON.stringify(value) ?? String(value);
      } catch {
        text = String(value);
      }
    } else {
      text = String(value);
    }
    rows.push(
      `<div class="kv"><div class="kv-k mono">${escapeHtml(key)}</div><div class="kv-v">${escapeHtml(text)}</div></div>`
    );
  }

  const body = `<div id="card">
  ${GBAR_HTML}
  <div class="content">
    <div class="eyebrow">${escapeHtml((template || "CARD").toUpperCase())}</div>
    <div class="title">${escapeHtml(title)}</div>
    ${subtitle ? `<div class="subtitle">${escapeHtml(subtitle)}</div>` : ""}
    ${rows.length > 0 ? `<div class="card section">${rows.join("\n")}</div>` : ""}
    <div class="footer">
      ${GDOTS_HTML}
      <span>${escapeHtml(botName.toUpperCase())} · CARD</span>
    </div>
  </div>
</div>`;

  return wrapDocument(GENERIC_CSS, body);
}

export const TEMPLATE_DIGEST = createHash("sha256")
  .update(
    [
      TEMPLATE_SCHEMA_VERSION,
      SUPPORTED_TEMPLATES.join(","),
      BASE_CSS,
      HELP_CSS,
      FORK_CSS,
      FORKRANK_CSS,
      CHANGELOG_CSS,
      COMPACT_CSS,
      TOKEN_DAILY_CSS,
      RESEARCH_CSS,
      GENERIC_CSS,
      renderHelpHtml.toString(),
      renderForkHtml.toString(),
      renderForkRankHtml.toString(),
      renderChangelogHtml.toString(),
      renderCompactHtml.toString(),
      renderTokenDailyHtml.toString(),
      renderResearchHtml.toString(),
      renderGenericHtml.toString()
    ].join("\n--\n")
  )
  .digest("hex");

/**
 * Render a 540px Google Bento HTML document for any supported card template
 * (or a clean escaped generic card for unknown templates).
 */
export function renderCardHtml(template: string, payload: Record<string, unknown>): string {
  const normalized = normalizeCardPayload(payload);
  switch (template) {
    case "help":
      return renderHelpHtml(normalized);
    case "fork":
      return renderForkHtml(normalized);
    case "forkrank":
      return renderForkRankHtml(normalized);
    case "changelog":
      return renderChangelogHtml(normalized);
    case "compact":
      return renderCompactHtml(normalized);
    case "token_daily":
      return renderTokenDailyHtml(normalized);
    case "research":
      return renderResearchHtml(normalized);
    default:
      return renderGenericHtml(template, normalized);
  }
}
