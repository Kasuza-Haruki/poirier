# 贡献指南

感谢你关注 Poirier。本文说明协作流程、代码约定、隐私检查与持续集成规划。

## 1. GitHub Flow 协作流程

1. 从最新的 `main` 拉出分支：
   - 新功能使用 `feat/<简短主题>`。
   - 缺陷修复使用 `fix/<简短主题>`。
2. 在本地完成最小完整改动。
3. 本地运行全部检查：

   ```bash
   pnpm typecheck
   pnpm build
   pnpm test
   ```

4. 推送分支并创建 Pull Request，按模板填写说明与验证结果。
5. 通过评审与 CI 后，使用 **Squash & Merge** 合入 `main`。

约定：

- 一个 PR 只做一件事，便于评审与回滚。
- 不直接向 `main` 推送提交。
- 涉及行为变更时，同步更新测试与相关文档。

## 2. 代码约定

- 模块系统：`NodeNext` ESM，导入路径带 `.js` 后缀。
- 类型检查：`strict`、`exactOptionalPropertyTypes`、`noUncheckedIndexedAccess` 全部开启。
- 保持改动最小：不添加未经请求的抽象、配置项或预留代码。
- 面向用户的自然语言输出参考 ASD-STE100 简化原则，表达直接、句子短。
- 注释只解释“为什么”，不复述代码表面行为。
- 配置项使用 Zod schema 定义默认值与边界，并同步更新 `config.example.yaml`。
- 提示词分层：动态内容只进入 Zone 3，Zone 0/1/2 保持字节级稳定。
- 测试要求：
  - 新行为需要新增单元测试或集成测试。
  - 边界值、错误路径与回归面优先覆盖。
  - 不依赖真实网络、真实账号或真实群数据。

## 3. 隐私与密钥检查清单

提交前逐项确认：

- [ ] 未提交 `config.yaml`、`secrets/`、`data/`、`*.db*`、`.env*`。
- [ ] 未包含真实成员昵称、wxid、群名、头像或聊天记录。
- [ ] 未包含服务器地址、内网 IP、私钥路径或部署脚本中的敏感信息。
- [ ] 未包含 API Key、令牌、Webhook 地址或账号凭证。
- [ ] 测试夹具只使用合成数据与示例域名。
- [ ] 文档与注释中没有真实用户信息或内部运维细节。

## 4. GitHub Actions CI/CD

当前工作流为 `.github/workflows/ci.yml`，在 `push` 到 `main` 和所有 PR 上运行：

| 作业 | 内容 |
| --- | --- |
| `build-and-test` | `pnpm install --frozen-lockfile`、`pnpm typecheck`、`pnpm build`、`node dist/index.js --check-config --config config.example.yaml`、`pnpm test:coverage`，并发布覆盖率摘要 |
| `security` | 禁止文件守卫、Gitleaks 密钥扫描（规则见 `.gitleaks.toml`）、`pnpm audit --prod --audit-level=high` |
| `hygiene` | `scripts/*.sh` 语法检查、PR 标题 Conventional Commits 检查 |

约定：

- 覆盖率阈值：statements `80%`、branches `70%`、functions `85%`、lines `80%`。本地运行 `pnpm test:coverage` 即可验证。
- Gitleaks 使用默认规则。`.gitleaks.toml` 只允许 `tests/*.test.ts` 中的合成假密钥夹具，不跳过 `tests/`，也不削弱其他位置的扫描。
- `pnpm audit` 当前因上游 `sharp` 与 `zod` 公告而失败，该步骤设为非阻塞警告。上游依赖升级在独立 PR 中处理。
- PR 标题必须符合 Conventional Commits：`type(scope)!: 描述`。允许的 `type` 为 `feat`、`fix`、`docs`、`style`、`refactor`、`perf`、`test`、`build`、`ci`、`chore`、`revert`。
- 分支保护可绑定必选状态检查：`build-and-test`、`security`、`hygiene`。

计划中的工作流：

| 工作流 | 触发条件 | 步骤 |
| --- | --- | --- |
| `release.yml` | 推送 `v*` 标签 | 校验 `changelog.yaml`、构建产物、生成 GitHub Release |

后续可补充：

- 多平台（Linux / Windows）测试矩阵。
- 文档链接检查。
