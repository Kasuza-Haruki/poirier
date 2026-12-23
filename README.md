<!-- Logo placeholder: reserved for 梨🐱's hand-drawn artwork -->

# Poirier · 梨🐱

[![Node](https://img.shields.io/badge/Node-%3E%3D22.19-339933?logo=nodejs&logoColor=white)](https://nodejs.org/)
[![TypeScript](https://img.shields.io/badge/TypeScript-5.8-3178C6?logo=typescript&logoColor=white)](https://www.typescriptlang.org/)
[![License](https://img.shields.io/badge/License-MIT-green.svg)](LICENSE)
[![Vitest](https://img.shields.io/badge/Tested%20with-Vitest-6E9F18?logo=vitest&logoColor=white)](https://vitest.dev/)
[![CI](https://github.com/Kasuza-Haruki/poirier/actions/workflows/ci.yml/badge.svg)](https://github.com/Kasuza-Haruki/poirier/actions/workflows/ci.yml)

**Poirier** 是法语里的“梨树”，也是本项目的名字。它是一套用 TypeScript 写的微信群聊 Agent 内核，目前为 **梨🐱** 提供动力。

项目基于 `@earendil-works/pi-agent-core`，以 **4 区前缀缓存**、**混合记忆**、**主动插话** 和 **出站三层防护** 为核心设计。驱动层通过 Unix Socket 解耦，所以内核可以独立测试，也可以接入不同驱动。

> 状态：`v2.0.0-alpha.0`，处于活跃开发阶段。

## 架构总览

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/assets/architecture-dark.svg">
  <source media="(prefers-color-scheme: light)" srcset="docs/assets/architecture-light.svg">
  <img alt="Poirier (梨🐱) 系统架构总览" src="docs/assets/architecture-light.svg" width="100%">
</picture>

消息经外部微信驱动进入持久化收件箱与 4-Lane 路由，T1/T2 依托 4-Zone 前缀缓存与 SQLite 混合记忆推理，T3 在 `bwrap` 沙箱隔离执行，所有回复统一经 Outbound Gateway 限流与净化后出站。

## 核心特性

| 模块 | 说明 |
| --- | --- |
| 4 区前缀缓存 | Zone 0（人设与规则）和 Zone 1（核心记忆）保持字节级稳定。动态信息只进入 Zone 3，让模型前缀缓存命中率更高。 |
| 4-Lane 路由 | T0 确定性插件、T1 轻量 Agent、T2 深度推理、T3 Swarm 任务各走独立通道。 |
| 混合记忆 | SQLite 持久化核心记忆、话题记忆、成员名册与别名。支持中文分词检索与夜间自动整理。 |
| 主动插话 | 支持续聊判断与围观插话。内置频率、冷却、每日上限、连续未回复退避与消息重置机制。 |
| 3 层 Emoji 轮换防复读 | 人设鼓励丰富轮换各类 emoji + Zone 3 临时换用提醒 + 出站硬过滤，只删除最近 2 条回复里重复的 emoji，让表达保持多样。 |
| 出站安全 | 三层防护：提示词纪律、DSML 泄漏重试、出站硬过滤（Markdown、密钥、模型名、内部标签）。 |
| 多模态与技能 | 支持图片理解、OCR、搜索工具、技能目录与卡片渲染。无渲染环境时自动降级为纯文本。 |
| 影子模式 | `driver.mode: "shadow"` 只记录不发送，适合上线前演练与回归观察。 |

## 快速开始

环境要求：Node.js >= 22.19，pnpm。

```bash
pnpm install
pnpm typecheck
pnpm build
pnpm test
```

复制示例配置并填写真实值：

```bash
cp config.example.yaml config.yaml
```

检查配置是否合法：

```bash
node dist/index.js --check-config --config config.example.yaml
```

本地开发可以直接使用 `mock` 驱动：

```yaml
driver:
  mode: "mock"
```

### 模型接入

`llm.base_url` 支持任何 OpenAI 兼容接口，**不强制依赖 Magpie**：

- 使用 Magpie 时，保持默认 `base_url` 和 `api_key_env` 即可。
- 不使用 Magpie 时，把 `base_url` 指向你的 OpenAI 兼容端点，并把 `api_key_env` 设为存放密钥的环境变量名。
- 搜索能力可选。`search.provider` 支持 `magpie_mcp`、`exa_mcp`、`bocha`、`tavily`，也可以通过 `fallback_provider` 配置降级。

## 驱动契约

驱动层通过 Unix Socket 与内核通信，默认路径为 `./run/driver.sock`（见 `config.yaml` 的 `driver.socket_path`）。

完整的请求/响应类型、事件字段、发送结果与健康检查结构，请阅读：

- [`src/driver/contract.ts`](src/driver/contract.ts)

## 人设与提示词工程

Poirier 的人设写在 `bot.persona` 中，并作为 Zone 0 的冻结前缀参与缓存。提示词分层、Emoji 防复读设计、`[SKIP]` 协议与 `<untrusted>` 注入防护，请阅读：

- [`docs/persona-guide.md`](docs/persona-guide.md)

## 协作与持续集成

项目采用 GitHub Flow：从 `main` 拉出 `feat/*` 或 `fix/*` 分支，本地通过检查后提交 PR，再 Squash & Merge 合入 `main`。

代码约定、隐私检查清单与 CI/CD 规划，请阅读：

- [`CONTRIBUTING.md`](CONTRIBUTING.md)

## 免责声明

本项目仅用于个人与熟人小群的实验和探索。使用前请遵守微信及相关平台的服务条款。请勿用于骚扰、营销、批量自动化或其他违规用途。因使用不当产生的后果由使用者自行承担。

## 许可证

[MIT](LICENSE) © 2026 Kasuza-Haruki
