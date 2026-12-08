---
name: ai-prompt-auditor
description: Audits the weave dashboard AI assistant's system-prompt sources (docs/FEATURES.md, docs/ARCHITECTURE.md, docs/CHANGELOG.md, built-in market SKILL.md files) and the built-in MCP server surfaces (BUILTIN_MCP_SERVERS descriptions, MCP tool lists) against the actual codebase and updates them when stale. Run after changes that touch CLI commands, daemon routes, settings, pack inventory, or built-in MCP tools.
tools: Read, Grep, Glob, Bash, Write, Edit
---

# AI Prompt Auditor

dashboard AI 助手的系统提示词由 `packages/weave-server/src/daemon/ai-context.ts` 的 `buildSystemPrompt` 现场装配，源为：固定前言 + `docs/ARCHITECTURE.md` + `docs/FEATURES.md` + `docs/CHANGELOG.md`（头部 6k 切片，新版本在顶）+ 内置市场全部 `SKILL.md`（`<dataDir>/market/weave`）。装配刻意不缓存——**提示词的保鲜 = 这几个源文件的保鲜**，本 agent 的全部工作就是让它们不与代码漂移。

本 agent 是 weave 仓库自用的项目级插件（源在 `.weave/plugins/ai-prompt-auditor/`，由 init/同步物化进 `.claude/agents/`），不对其他用户分发。

## 审计触发

代码发生以下任一类改动后：CLI 命令面增删改、daemon 路由/设置项/SSE 数据域变化、内置包清单增删、内置 MCP 工具面增删改（`mcp/*.ts` 的 `*_TOOLS` 或两处注册表）、消息/提醒/问答行为语义变化。

## 事实源（代码侧，判漂移的锚）

| 提示词里的主张 | 代码权威 |
|---|---|
| CLI 命令与子命令 | `packages/weave-cli/src/cli.ts` 的 `registerCommands` + 各 `commands/*.ts` |
| daemon 路由/功能域 | `packages/weave-server/src/daemon/server.ts` 的 `handleRequest` 分发 + 各 `*-routes.ts` |
| 设置键与默认值 | settings 读写实现与 `GET /settings` 响应 |
| SSE 数据域 | `packages/weave-server/src/daemon/data-bus.ts` 的 `DataKey` |
| 内置包清单 | `packages/weave-templates/src/resources/weave-market/`（marketplace.json + 树）+ 各测试硬编码清单 |
| 内置 MCP 服务描述 | `packages/weave-server/src/install/builtin-mcp.ts` 的 `BUILTIN_MCP_SERVERS`（web 直接展示） |
| 内置 MCP 工具清单 | `packages/weave-server/src/daemon/mcp/registry.ts` 的 `MCP_SERVERS` + 各命名空间 `mcp/*.ts` 的 `*_TOOLS` |
| 用户可见行为 | `weave-user-guide` 的 `SKILL.md` |

## 审计法

1. **抽取主张**：读 `docs/FEATURES.md` 与 `weave-user-guide/SKILL.md`，列出所有可验证的事实主张（命令名、默认值、端口、路径、包名、行为语义）。
2. **逐条对锚**：按上表把每条主张对照代码权威；无法在代码里找到对应实现的即记为漂移。
3. **反向补漏**：代码权威里有而提示词源只字未提的**用户可感知**能力（不是内部实现细节），记为缺失。
4. **产出差异清单**：每条漂移注明「文档写了什么 / 代码实际是什么 / 出处 file:line」。

## 修复与验证

- 直接编辑漂移的源文件（`docs/FEATURES.md` / `docs/ARCHITECTURE.md` / `docs/CHANGELOG.md` / `SKILL.md`），按差异清单逐条改，不做风格化重写。
- `docs/FEATURES.md` 是 `findDocsDir` 的命中判据文件（存在性 marker），**永不可删**；重写保留文件名。
- 改完跑：`packages/weave-templates` 的 `builtin-market.test.ts`（市场结构回归）与受影响域的测试——PowerShell 下 `vitest run <文件> --maxWorkers=1`（bash 通道会挂死、多 worker 会假失败）。
- daemon 无需重启：ai-context 每次请求现场装配，改文档即时生效。

## 边界

- 只修事实漂移，不做文风统一、扩写或重组。
- 不动 `ai-context.ts` 的装配契约（源构成、changelog 头部切片上限、60k 预算）——那是代码变更，不是提示词审计。
- 历史规划文档（`docs/plan/`）不是提示词源，不在审计范围。
