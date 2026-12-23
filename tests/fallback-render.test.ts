import sharp from "sharp";
import { describe, expect, it } from "vitest";
import {
  MAX_PNG_BYTES,
  PNG_MAGIC,
  renderFallbackCard,
  renderFallbackSvg
} from "../src/render/fallback-canvas.js";

async function expectValidCardPng(png: Buffer, expectedWidth = 1080): Promise<{
  width: number;
  height: number;
  maxStdev: number;
}> {
  expect(png.subarray(0, 8).equals(PNG_MAGIC)).toBe(true);
  expect(png.byteLength).toBeGreaterThan(0);
  expect(png.byteLength).toBeLessThanOrEqual(MAX_PNG_BYTES);

  const meta = await sharp(png).metadata();
  expect(meta.format).toBe("png");
  expect(meta.width).toBe(expectedWidth);
  expect(meta.height).toBeDefined();
  expect(meta.height ?? 0).toBeGreaterThanOrEqual(400);

  const stats = await sharp(png).stats();
  const maxStdev = Math.max(...stats.channels.map((ch) => ch.stdev));
  expect(maxStdev).toBeGreaterThan(10);

  return {
    width: meta.width ?? 0,
    height: meta.height ?? 0,
    maxStdev
  };
}

const SAMPLE_PAYLOADS: Record<string, Record<string, unknown>> = {
  help: {
    title: "群聊指令指南",
    subtitle: "本群可用 · 5 条指令",
    bot_name: "pear",
    items: [
      { index: "01", name: "qa", usage: "/问", description: "提问并检索群聊上下文" },
      { index: "02", name: "search", usage: "/搜", description: "联网搜索最新公开资料" },
      { index: "03", name: "compact", usage: "/总结", description: "生成 24 小时群聊小报" },
      { index: "04", name: "fork", usage: "@群友 /x", description: "送出一张放逐登机牌" },
      { index: "05", name: "changelog", usage: "/更新日志", description: "查看近期功能改动" }
    ]
  },
  fork: {
    target_name: "测试群友甲",
    reason: "连续发了三条表情包刷屏",
    from_name: "测试群友乙",
    avatar_data_uri: "",
    bot_name: "pear"
  },
  forkrank: {
    group_name: "演示测试群",
    bot_name: "pear",
    entries: [
      { rank: 1, name: "测试群友甲", count: 12, last_time: "12-20 14:30" },
      { rank: 2, name: "测试群友乙", count: 7, last_time: "12-20 12:10" },
      { rank: 3, name: "测试群友丙", count: 4, last_time: "12-19 22:05" },
      { rank: 4, name: "测试群友丁", count: 2, last_time: "12-18 18:00" }
    ]
  },
  changelog: {
    bot_name: "pear",
    versions: [
      {
        version: "2.0.0",
        date: "2026-12-20",
        title: "卡片渲染全面升级",
        changes: [
          "新增 1080px 高清 Bento 矢量兜底渲染器",
          "支持 Linux 与 Windows 系统 `.ttc` 中文字体集合",
          "强化账单卡片敏感信息脱敏规则"
        ]
      }
    ]
  },
  compact: {
    group_name: "演示测试群",
    date: "2026-12-20",
    title_label: "24H 群聊小报",
    has_gap: true,
    headline: "大家集中讨论周末露营装备清单与咖啡手冲比例，顺便围观了两次翻车现场。",
    stats: {
      total: 328,
      speakers: 9,
      hourly: [
        2, 0, 0, 0, 0, 1, 3, 8, 15, 22, 18, 25,
        19, 14, 28, 35, 31, 22, 16, 20, 29, 14, 4, 2
      ],
      top_members: [
        { name: "群友A", count: 78 },
        { name: "群友B", count: 64 },
        { name: "群友C", count: 52 },
        { name: "群友D", count: 41 },
        { name: "群友E", count: 29 }
      ],
      keywords: ["露营", "手冲", "天幕", "温控壶", "周末天气"]
    },
    topics: [
      {
        title: "露营装备怎么减重",
        summary: "讨论了铝合金折叠椅和钛杯的性价比，结论是先买轻量睡垫。"
      },
      {
        title: "手冲水温与研磨度",
        summary: "浅烘豆建议 92℃ 配中细研磨，总萃取时间控制在 2 分 15 秒左右。"
      }
    ],
    quotes: [
      { text: "装备越轻，钱包也越轻。", nickname: "群友A" },
      { text: "这壶水倒下去的时候，香味确实不一样。", nickname: "群友B" }
    ],
    bot_name: "pear"
  },
  token_daily: {
    bot_name: "pear",
    schedule_time: "23:05",
    date: "2026-12-20",
    cost_source: "估算",
    cost_display: "¥0.42",
    cost_analogy: "约等于半颗糖的电费",
    read_analogy: "大约读完了半本短篇小说",
    calls: 46,
    chat_calls: 38,
    ocr_calls: 8,
    read_wan: "18.6万",
    out_wan: "1.4万",
    cache_hit_pct: 76.5,
    in_total: 186400,
    out_total: 14200,
    reasoning: 3200,
    avg_sec: 2.4,
    hourly_calls: [
      0, 0, 0, 0, 0, 0, 0, 1, 2, 4, 3, 5,
      2, 3, 6, 8, 4, 2, 1, 2, 2, 1, 0, 0
    ],
    peak_hour: "15:00",
    peak_calls: 8
  },
  research: {
    title: "中文字体集合 `.ttc` 在无头渲染中的兼容性评估",
    subtitle: "针对 Linux 与 Windows 环境对比测试",
    date: "2026-12-20",
    group_name: "演示测试群",
    bot_name: "pear",
    short_id: "r9x2k",
    summary: "Rust fontdb 原生支持读取 `.ttc` 字体集合，无需额外拆分 `.otf` 文件即可直接输出清晰中文矢量卡片。",
    findings: [
      {
        title: "零拆分加载系统字体",
        detail: "可直接加载 NotoSansCJK-Regular.ttc 与 msyh.ttc，减少部署体积与运维脚本。"
      },
      "默认以 1080px 宽度输出（2× Retina），同时控制单张图片体积不超过 2 MiB。"
    ],
    sources: [
      { title: "Resvg 文档", url: "https://example.invalid/docs/resvg" },
      "https://example.invalid/docs/fontdb"
    ]
  }
};

describe("fallback-canvas (@resvg/resvg-js)", () => {
  for (const [template, payload] of Object.entries(SAMPLE_PAYLOADS)) {
    it(`renders ${template} template to valid 1080px PNG`, async () => {
      const { svg, width, height } = renderFallbackSvg(template, payload);
      expect(width).toBe(1080);
      expect(height).toBeGreaterThanOrEqual(400);
      expect(svg).toContain("<svg");
      expect(svg).toContain("</svg>");

      const png = await renderFallbackCard(template, payload);
      await expectValidCardPng(png, 1080);
    }, 30_000);
  }

  it("renders unknown templates as a generic card", async () => {
    const payload = {
      title: "自定义状态卡",
      subtitle: "未知模板兜底",
      bot_name: "pear",
      queue_depth: 3,
      healthy: true,
      note: "全部指标正常"
    };
    const { svg } = renderFallbackSvg("custom_unknown_card", payload);
    expect(svg).toContain("CUSTOM_UNKNOWN_CARD");
    expect(svg).toContain("自定义状态卡");

    const png = await renderFallbackCard("custom_unknown_card", payload);
    await expectValidCardPng(png, 1080);
  }, 30_000);

  it("renders empty/minimal states for list templates", async () => {
    for (const [tpl, payload] of [
      ["help", { items: [] }],
      ["help", { items: [{ index: "01", name: "qa", usage: "/问", description: "提问" }, { index: "02", name: "help", usage: "/help", description: "帮助" }] }],
      ["forkrank", { entries: [] }],
      ["changelog", { versions: [] }]
    ] as const) {
      const png = await renderFallbackCard(tpl, payload);
      await expectValidCardPng(png, 1080);
    }
  }, 30_000);

  it("embeds validated sharp-generated PNG/JPEG/WebP avatar_data_uri in fork card", async () => {
    const baseImg = sharp({
      create: {
        width: 64,
        height: 64,
        channels: 4,
        background: { r: 66, g: 133, b: 244, alpha: 1 }
      }
    }).composite([
      {
        input: Buffer.from(
          '<svg width="64" height="64"><circle cx="32" cy="32" r="20" fill="#FBBC04"/></svg>'
        ),
        top: 0,
        left: 0
      }
    ]);
    const variants: Array<{ mime: string; buf: Buffer }> = [
      { mime: "image/png", buf: await baseImg.clone().png().toBuffer() },
      { mime: "image/jpeg", buf: await baseImg.clone().jpeg().toBuffer() },
      { mime: "image/webp", buf: await baseImg.clone().webp().toBuffer() }
    ];

    for (const { mime, buf } of variants) {
      const avatarUri = `data:${mime};base64,${buf.toString("base64")}`;
      const payload = {
        ...SAMPLE_PAYLOADS["fork"],
        avatar_data_uri: avatarUri
      };
      const { svg } = renderFallbackSvg("fork", payload);
      expect(svg).toContain(`<image href="${avatarUri}"`);

      const png = await renderFallbackCard("fork", payload);
      await expectValidCardPng(png, 1080);
    }
  }, 30_000);

  it("rejects forged, truncated, and MIME-mismatched avatar data URIs", () => {
    const forgedPng = Buffer.concat([PNG_MAGIC, Buffer.from("<script>alert(1)</script>")]);
    const forgedJpeg = Buffer.from([0xff, 0xd8, 0xff, 0x00, 0x3c]);
    const forgedWebp = Buffer.from("RIFF1234WEBP<script>");
    const validPng = Buffer.from(
      "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg==",
      "base64"
    );

    const rejectedUris = [
      `data:image/png;base64,${forgedPng.toString("base64")}`,
      `data:image/jpeg;base64,${forgedJpeg.toString("base64")}`,
      `data:image/webp;base64,${forgedWebp.toString("base64")}`,
      "data:image/png;base64,iVBORw0KGgo=",
      `data:image/jpeg;base64,${validPng.toString("base64")}`,
      `data:image/webp;base64,${validPng.toString("base64")}`,
      "data:image/png;base64,abc"
    ];

    for (const badUri of rejectedUris) {
      const { svg } = renderFallbackSvg("fork", {
        ...SAMPLE_PAYLOADS["fork"],
        avatar_data_uri: badUri
      });
      expect(svg).not.toContain("<image");
    }
  });

  it("rejects MIME-mismatched real JPEG/WebP tagged as PNG", async () => {
    const baseImg = sharp({
      create: {
        width: 8,
        height: 8,
        channels: 4,
        background: { r: 52, g: 168, b: 83, alpha: 1 }
      }
    });
    const jpegBuf = await baseImg.clone().jpeg().toBuffer();
    const webpBuf = await baseImg.clone().webp().toBuffer();

    for (const badUri of [
      `data:image/png;base64,${jpegBuf.toString("base64")}`,
      `data:image/png;base64,${webpBuf.toString("base64")}`
    ]) {
      const { svg } = renderFallbackSvg("fork", {
        ...SAMPLE_PAYLOADS["fork"],
        avatar_data_uri: badUri
      });
      expect(svg).not.toContain("<image");
    }
  });

  it("escapes XSS, strips control chars, and rejects invalid avatar URIs", async () => {
    const hostilePayload = {
      target_name: `<script>alert("x")</script>\x00\x07\x0b\x0c\x1f`,
      reason: `bad '&<> "quote" \x01\x02reason`,
      from_name: `<b>sender</b>`,
      bot_name: `pear" onload="evil()`
    };

    for (const badUri of [
      "javascript:alert(1)",
      "https://evil.example/avatar.png",
      "data:image/svg+xml;base64,PHN2Zz48L3N2Zz4=",
      'data:image/png;base64,AAAA" onload="alert(1)'
    ]) {
      const { svg } = renderFallbackSvg("fork", {
        ...hostilePayload,
        avatar_data_uri: badUri
      });
      expect(svg).not.toContain("<script");
      expect(svg).not.toContain("<image");
      expect(svg).not.toMatch(/[\x00-\x08\x0b\x0c\x0e-\x1f]/);
      expect(svg).toContain("&lt;script&gt;");
      expect(svg).toContain("&amp;");
    }

    const png = await renderFallbackCard("fork", {
      ...hostilePayload,
      avatar_data_uri: "data:image/svg+xml;base64,PHN2Zz4="
    });
    await expectValidCardPng(png, 1080);
  }, 30_000);

  it("wraps long mixed CJK/ASCII payloads cleanly without overflowing", async () => {
    const longCjk =
      "这是一段非常非常长的中文和English混合测试文本用来验证grapheme安全换行逻辑不会拆断字符也不会冲破Bento卡片边界，".repeat(
        4
      );
    const shortCompact = renderFallbackSvg("compact", {
      ...SAMPLE_PAYLOADS["compact"],
      headline: "短标题"
    });
    const longCompact = renderFallbackSvg("compact", {
      ...SAMPLE_PAYLOADS["compact"],
      headline: longCjk,
      topics: [{ title: longCjk, summary: longCjk }],
      quotes: [{ text: longCjk, nickname: "测试用户" }]
    });

    expect(longCompact.height).toBeGreaterThan(shortCompact.height);
    expect((longCompact.svg.match(/<tspan /g) ?? []).length).toBeGreaterThan(15);

    const png = await renderFallbackCard("compact", {
      ...SAMPLE_PAYLOADS["compact"],
      headline: longCjk,
      topics: [{ title: longCjk, summary: longCjk }]
    });
    await expectValidCardPng(png, 1080);
  }, 30_000);

  it("strips ALL model, vendor, gateway, and secret names from token_daily SVG", async () => {
    const poisoned = {
      bot_name: "pear deepseek magpie",
      schedule_time: "23:05 anthropic",
      date: "2026-12-20 claude",
      cost_source: "gpt-4 估算",
      cost_display: "¥1.23 via deepseek-chat",
      cost_analogy: "相当于用了 magpie 和 openai",
      read_analogy: "今天跑了 claude-3-opus 与 anthropic 还有 gemini volcengine",
      calls: "42 deepseek",
      chat_calls: "30 gpt-4",
      ocr_calls: "12 claude",
      read_wan: "10万 magpie",
      out_wan: "2万 anthropic",
      cache_hit_pct: "80% deepseek",
      in_total: "999 openai",
      out_total: "111 gemini",
      reasoning: "50 horse/alpha",
      avg_sec: "1.5 volcengine",
      hourly_calls: [1, 2, 3],
      peak_hour: "14:00 deepseek sk-1234567890abcdefghijklmnop",
      peak_calls: "9 magpie"
    };

    const { svg } = renderFallbackSvg("token_daily", poisoned);
    const lower = svg.toLowerCase();
    for (const forbidden of [
      "deepseek",
      "magpie",
      "gpt-4",
      "anthropic",
      "claude",
      "openai",
      "gemini",
      "volcengine",
      "horse/",
      "sk-1234567890"
    ]) {
      expect(lower).not.toContain(forbidden);
    }

    const png = await renderFallbackCard("token_daily", poisoned);
    await expectValidCardPng(png, 1080);
  }, 30_000);

  it("strips all expanded vendor/model tokens across every token_daily text field", () => {
    const tokens = [
      "qwen-max",
      "kimi-k2",
      "moonshot",
      "doubao-1.5",
      "glm-4",
      "mistral-large",
      "llama-3.1",
      "grok-2",
      "bedrock",
      "aws",
      "azure",
      "ernie",
      "baidu",
      "bytedance",
      "zhipu",
      "tongyi",
      "dashscope",
      "chatglm",
      "mixtral",
      "pixtral",
      "meta",
      "xai",
      "cohere",
      "command-r",
      "wenxin",
      "hunyuan",
      "tencent",
      "baichuan",
      "minimax",
      "internlm",
      "o1-preview",
      "o3-mini",
      "chatgpt"
    ] as const;
    const textFields = [
      "bot_name",
      "cost_source",
      "cost_analogy",
      "read_analogy",
      "date",
      "schedule_time",
      "peak_hour",
      "cost_display",
      "read_wan",
      "out_wan"
    ] as const;

    for (const token of tokens) {
      const poisoned: Record<string, unknown> = {
        ...SAMPLE_PAYLOADS["token_daily"]
      };
      for (const field of textFields) {
        poisoned[field] = `调用了${token}测试`;
      }
      const { svg } = renderFallbackSvg("token_daily", poisoned);
      expect(svg.toLowerCase(), `token leaked: ${token}`).not.toContain(token.toLowerCase());
    }
  });

  it("supports custom width and gracefully ignores missing fontPaths", async () => {
    const png = await renderFallbackCard("help", SAMPLE_PAYLOADS["help"]!, {
      width: 540,
      fontPaths: ["/nonexistent/path/to/missing.ttc"]
    });
    await expectValidCardPng(png, 540);
  }, 30_000);
});
