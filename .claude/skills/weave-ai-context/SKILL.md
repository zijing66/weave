---
name: weave-ai-context
description: weave 两个「面向 AI 的门面」的保鲜手册——① dashboard AI 助手的提示上下文（docs/ARCHITECTURE.md + docs/FEATURES.md + docs/CHANGELOG.md 头部切片 + 内置市场 SKILL.md 装配），② 内置 MCP 服务的用户可见面（服务描述与工具清单）。功能更新触到 CLI 命令、daemon 路由、设置项、内置包清单、内置 MCP 工具面、提醒/问答行为语义后都要过一遍；版本号 bump / 发版时查 CHANGELOG.md 是否有对应版本节；用户说「更新 AI 助手提示 / 检查 MCP 描述 / 审计提示词」时同样使用。纯内部重构（无用户可见面变化）不需要。
---

# weave AI 门面保鲜（AI 助手提示上下文 + 内置 MCP 面）

两个门面都是「用户（或 AI 宿主）认识 weave 的窗口」，代码变了它们漂了，AI 就在替旧版本
说话。本 skill 管「何时查、查什么、怎么修」；大规模逐条审计可派 `ai-prompt-auditor`
子 agent（事实锚表在它的定义里），日常收尾自查按本手册即可。

## 1. AI 助手提示上下文

### 装配事实（改什么生效）

- 装配单点 = `packages/weave-server/src/daemon/ai-context.ts` 的 `buildSystemPrompt`：
  固定前言 + `docs/ARCHITECTURE.md` + `docs/FEATURES.md` + `docs/CHANGELOG.md`
  （**只注头部 6k 字符切片**——文件新版本在顶，头切即最近变更，旧版本排越后越先退役）
  + 内置市场全部 `SKILL.md`（`<dataRoot>/market/weave` 运行时可达），合计 60k 字符安全网。
- **无进程内缓存**：每次请求现场装配——改源文件即时生效，daemon 不用重启。
- `docs/FEATURES.md` 是 `findDocsDir` 的命中判据（存在性 marker），**永不可删**。

### changelog（CHANGELOG.md 保鲜）

- `docs/CHANGELOG.md` 按「版本节 + 精炼要点」写，**新版本在顶**；「未发布」节随开发滚动补。
- **版本号 bump / 发版时**：把「未发布」节改名成对应版本节（补日期），新建空「未发布」节——
  否则 AI 助手拿到的永远是「未发布」，版本事实漂移。
- 节内条目从当版 git log（`git log <上版 tag>..<本版 tag>`）提炼，按「新功能 / 修复」分组，
  面向用户能感知的能力写，不抄提交原文；文件头部 6k 字符内应覆盖最近 2~3 个版本。

### 触发后查什么

| 改动类型 | 查 |
|---|---|
| CLI 命令增删改 | FEATURES.md 的命令节 + `weave-user-guide` 的 SKILL.md |
| daemon 路由/设置项/SSE 域 | FEATURES.md 对应能力节（设置键名与默认值逐字对） |
| 内置包/插件清单 | FEATURES.md 清单节 + 内置市场各 SKILL.md |
| 启动生命周期/默认用户级 skill 安装 | FEATURES.md 资源管理节 + `weave-user-guide` 的 SKILL.md + CHANGELOG |
| 行为语义变化（投递/提醒/问答/编排） | FEATURES.md 行为描述 + user-guide |
| 用户可见的新功能/修复（收尾时） | CHANGELOG.md「未发布」节补一行精炼要点 |
| 版本号 bump / 发版 | CHANGELOG.md「未发布」节改名成版本节 |

核对法：抽文档里的**可验证主张**（命令名、默认值、端口、路径、包名）逐条对代码权威；
反向看代码里新出的**用户可感知**能力文档只字未提的补上。出处记 file:line，改文档不做
文风重写。

## 2. 内置 MCP 服务面

### 双表事实（唯一注册点）

- 用户可见描述 = `packages/weave-server/src/install/builtin-mcp.ts` 的
  `BUILTIN_MCP_SERVERS`（web 资源管理直接展示）。
- 工具实现注册 = `packages/weave-server/src/daemon/mcp/registry.ts` 的 `MCP_SERVERS`
  （工具清单来自各命名空间 `mcp/{orchestration,sessions,projects,events}.ts` 的
  `*_TOOLS`）。**加服务 = 两表同步一行**（registry 注释载明）。

### 触发后查什么（三样，缺一即漂）

1. **两表对齐**：`BUILTIN_MCP_SERVERS` 与 `MCP_SERVERS` 的 name/path 一一对应
   （单方面加行 = 编译不报但 web 展示与实际面脱节）。
2. **描述覆盖工具面**：某命名空间新增/删除工具后，该服务的 `description` 是否仍
   如实（description 是一句话能力清单，工具面变了它就旧了）。顺带查
   `docs/FEATURES.md` 的 MCP 节是否覆盖新工具。
3. **孤儿工具**：`*_TOOLS` 里有而对应 daemon REST 路由已删的工具（转发会 404）
   ——工具面只转发 daemon API，路由删了工具必须跟着退役。

### 修法

- 描述漂移：改 `builtin-mcp.ts` 的 `description`（一句话，说清「管什么 + 仅本机」），
  同步 FEATURES.md；跑受影响命名空间的测试（`vitest run <文件> --maxWorkers=1`，
  PowerShell 通道）。
- 结构变化（加服务/删工具）：改两表 + `mcp/__tests__/registry.test.ts` 的对账测试
  兜底，工具面与路由的对账测试不许红。

## 3. 收尾

- 提示词源与 MCP 描述的改动跟触发它的功能**同一笔或紧跟一笔提交**（滞后一版就漂）。
- 大批量漂移（>10 条）或跨多域时派 `ai-prompt-auditor` 子 agent 做全量审计，本手册
  的核对法与它一致；小额漂移直接改，不起 agent。
