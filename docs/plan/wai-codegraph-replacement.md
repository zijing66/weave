# WAI 代码探索能力与 codegraph 替代调研

> 状态：M6-01 只读审计完成（2026-12-23），M6-02 方案经用户确认（2026-12-23），M6-03/04/05/06/08 已收口，M6-07 切换完成（2026-12-27：已停止 CodeGraph daemon/MCP 进程、删除 `.codegraph/`、移除全局及 weave 本地 MCP 配置；保留 CLI 包以便按需回退）。采集归 Provider（builtin-basic 早期试验性兜底）、前期支持导出筛选后的提示词手动贴入 Agent、提案/审批项目域 Agent MCP/skill 闭环（同项目跨会话可信）、同代码索引与性能对比通过后移除 codegraph。未复制 codegraph 源码。
> 计划入口：`WAI-Implementation-Plan.md` §11。

## 1. 审计对象

- 本机命令：`C:\nvm4w\nodejs\codegraph` → `@colbymchenry/codegraph@1.6.2`
- 平台包：`@colbymchenry/codegraph-win32-x64@1.6.2`（自包含 bundled runtime）
- 许可证：npm 包与平台包均声明 `MIT`（README License 节同为 MIT）
- 运行依赖：`optionalDependencies` 按平台分发预编译 runtime（win32-x64/darwin-arm64/darwin-x64/linux-arm64/linux-x64/win32-arm64），主包本身无第三方 npm 依赖声明
- 遥测：默认收集匿名使用统计（工具/语言/命令计数，声明不含代码、路径、符号名、查询与 IP）；支持 `CODEGRAPH_TELEMETRY=0` / `DO_NOT_TRACK=1` / `codegraph telemetry off`

## 2. 能力清单（来源：已安装包 README 与 `dist/*.d.ts`）

| 维度 | 现状 |
|---|---|
| 解析形态 | 原生 Rust kernel（tree-sitter 系）；20+ 语言编译解析，其余语言走 TS fallback；支持 30+ 扩展名（TS/JS/ArkTS/Python/Go/Rust/Java/C#/VB.NET/PHP/Ruby/C/C++/ObjC/Metal/CUDA/Swift/Kotlin/Scala/Dart/Svelte/Vue/Astro/Liquid/Pascal/Lua/Luau/R/CFML/COBOL/Solidity/Terraform/Nix/Erlang 等） |
| 图内容 | 节点 kind：import/property/function/method/file/interface/type_alias/variable/class/component/struct/enum 等；边 kind：calls/contains/imports/references/instantiates/implements/extends |
| 探索工具 | 默认只列 1 个 MCP 工具 `codegraph_explore`：一次返回相关符号原文 + 调用路径（含动态派发跳转）+ blast radius；其余 `node/search/callers/callees/impact/files/status` 仍可通过 `CODEGRAPH_MCP_TOOLS` 或 CLI 启出 |
| 索引与刷新 | 本地 `.codegraph/codegraph.db`（SQLite WAL）；后台 daemon + 原生文件 watcher 防抖自动同步；连接时 `(size, mtime)` + 内容 hash 对账；响应带 pending 文件新鲜度提示 |
| 扫描范围 | 默认跳过依赖/构建/缓存目录与 `.gitignore`；`codegraph.json` 支持 `exclude` / `include` / `deprioritize`；默认忽略 >1MB 文件 |
| 源码读取 | `codegraph_explore` 可按文件/符号返回当前带行号源码；未索引时提示回退内置读取工具 |
| 运行形态 | 单项目 daemon（跨 MCP 客户端复用）+ 每会话 proxy，支持 `projectPath` 跨已索引项目查询 |

## 3. 本仓库实测（只读查询 `.codegraph/codegraph.db`）

- 索引文件：`codegraph.db` 约 188MB（2026-12-23 快照），WAL 8KB；元数据记录 `indexed_with_version=1.6.2`、`extraction_version=27`
- 图规模：`nodes` 37,994；`edges` 114,306；`files` 1,934；`unresolved_refs` 118,196
- 节点分布：import 11,211 / property 9,037 / function 8,132 / constant 2,671 / method 2,241 / file 1,929 / interface 1,538 / type_alias 505 / variable 454 / class 230 / component 13 等
- 边分布：calls 40,433 / contains 36,068 / imports 21,835 / references 13,898 / instantiates 2,030 / implements 26 / extends 16
- 语言分布：typescript 1,520 / tsx 370 / javascript 35 / yaml 5 / csharp 2 / rust 2
- 观察到的限制：`project_metadata` 中 `index_files_discovered=620` 与 `files` 表 1,934 行不一致；索引带 `indexed_dirty_paths`（未同步工作区改动），说明本地索引可能滞后于工作区

## 4. WAI 现状与差距

| 能力 | WAI 现状 | 差距 |
|---|---|---|
| 符号与依赖图 | 有 symbols/edges 与快照/证据模型；TS Provider 输出 imports / exports / loads-dynamically / extends / implements / calls / references / instantiates（2026-12-23 起，schema v7） | 多语言 Provider 覆盖仍有限 |
| 源码探索 | `architecture_find_symbol` 等 19 个只读/提案/审批 MCP 工具、`POST /architecture/explore` + `architecture_explore`（源码切片/callers/callees/callPaths/blastRadius/预算）；CLI `weave arch explore` / `impact` / `change-context` | 已落地；Provider `instantiates` 与 M6-04 stat 增量已补；同仓对比见第 7 节 |
| 源码切片 | 证据模型存路径/行号；未提供按符号返回原文的安全读取接口 | 需新增只读 source slice 查询与行号校验、预算截断 |
| 多语言 | TS Provider + `builtin-basic`（TS/JS 语法兜底）+ pyright LSP + SCIP 导入 | 未安装 Provider 的语言只到基础扫描/少符号；需按语言补齐独立 Provider，且把 server 内 TS/JS 硬编码收敛为 manifest 路由 |
| 增量刷新 | 手动 reindex + 后端 hook 编辑事件防抖 autoIndex（合并批次后增量重建，读页面不触发）、快照版本化、Graph Projection、GraphPatch、SSE 失效 | 外部编辑器等无 hook 改动不在自动同步范围；探索面缓存复用现有增量与 GraphPatch，不另建第二事实源 |
| 索引形态 | 治理知识 + 快照 + 投影分层，可重建；WAI 自身 `.weave/architecture/cache` | 不复制 codegraph 的 `.codegraph` 独立索引与 daemon；统一收敛到 WAI 快照/投影 |
| 许可证/依赖 | 现有依赖已过许可证检查（PR-4 CI） | 继续坚持只参考数据模型/算法思想，不复制源码，不引入不相容依赖 |

## 5. M6-02 方案输入（待评审确认）

1. **单一事实源**：继续以 WAI 快照 `symbols` / `edges` / `evidence` 为唯一图事实源；调用图边进入快照，探索查询基于投影/缓存，不引入 `.codegraph` 式并行索引。
2. **Provider 扩展**：增强 `@weavecode/weave-provider-typescript` 输出 `calls` / `references` / `instantiates` / `implements` / `extends`（带行号与证据）；语言路由改为 manifest 驱动，`builtin-basic` 只保留声明式 syntax 兜底（M6-08）。
3. **统一探索面**：新增 `POST /projects/:id/architecture/explore` 与 MCP `architecture_explore`，输入符号/文件/自然语言关键词 + 预算，输出源码切片、callers/callees、调用路径、blast radius、未解析/不确定标注与 evidenceRefs；分页/字符预算/只读安全与现有 MCP 对账规则一致。
4. **增量刷新**：复用现有快照增量/GraphPatch/SSE 失效/后端事件防抖 autoIndex；读查询不触发索引，保持手动 reindex + 事件驱动自动增量与可重建缓存。
5. **离线与低配**：探索查询不触发网络、不执行项目脚本；在低配/无 WebGL 环境记录基准；索引与查询路径设预算。
6. **切换门槛**：并行双跑（WAI 与 codegraph）对照常用场景（源码定位、调用关系、调用路径、影响面、增量更新）无降级后，再由用户确认下线 `.codegraph` 索引与 MCP 配置。

## 5.1 同仓对比基准（2026-12-23，weave 仓）

- 命令：`node scripts/wai-bench.mjs --project . --global-cache [--with-ts-provider]`（临时 data 目录 + 全局 cache，不改项目缓存）
- WAI（builtin-basic 语法兜底）：full 32.1s，files 2177 / symbols 45,700 / edges 11,980（partial）；incrementalNoChange 2.0s，incrementalOneFile 2.2s；explore 688ms；overview 596ms；status 270ms。
- WAI（TS Provider + 临时 data 目录）：full 85.3s，symbols 38,462 / edges 43,778（partial）；incrementalNoChange 2.4s，incrementalOneFile 2.0s；explore 1,179ms；overview 1,302ms；status 281ms。
- codegraph（既有 `.codegraph` 索引只读）：status 38,355 nodes / 115,318 edges / 1,941 files；query 1,261ms，explore 2,053ms，callers 1,063ms（CLI 进程启动含在内）。
- 评估：查询面耗时已可对比（explore 1.2s vs 2.1s），但 WAI provider 快照仍 partial、边规模与覆盖语言明显少于 codegraph；**尚未达到移除 codegraph 的门槛**，继续补多语言 Provider 覆盖、TS Provider 边解析/去重与低配增量。

## 6. 本阶段结论

用户确认（2026-12-23）：
- `builtin-basic` 采集效率/准确度有限、支持语言有限，定位为早期试验性语法兜底；语义采集与多语言覆盖交给 Provider，server/pipeline 不再硬编码语言路由。
- 前期提供筛选后的架构/证据提示词导出，用户可手动贴入 Agent；Runtime Evidence 与知识提案在项目作用域内由 Agent 通过 MCP/skill 完成提案与审批闭环（同一项目跨会话身份可信）。
- codegraph 移除门槛：对同一代码库做索引与性能测试对比，通过后移除 `.codegraph` 索引与 MCP 配置。

- codegraph 可被 WAI 替代的关键缺口不是图可视化，而是：**细粒度调用边、统一源码探索接口、按需增量刷新、多语言 Provider 覆盖与 manifest 路由**。
- 许可证与运行形态不构成阻塞；按计划先完成 M6-02 方案评审，再进入 M6-03/04/05/06/07/08 实施。

## 7. 替换就绪验收（2026-12-27）

**验收结论**：WAI 已具备 codegraph 核心探索能力（源码切片、符号/调用关系、调用路径、影响面、证据与增量刷新），M6-07 切换收尾于 2026-12-27 执行完成（见 §7.4）。

### 7.1 当前对比（同一 weave 仓，Windows x64 / Node 24）

| 场景 | WAI | CodeGraph 1.6.7（只读现有索引） | 说明 |
|---|---:|---:|---|
| 索引规模 | 2,394 files / 22,931 symbols / 105,873 edges（partial 仅 `binary-skipped`） | 2,051 files / 41,784 nodes / 125,385 edges / 196.7 MB | 边模型不同（CodeGraph 含大量 `contains` 等），不能直接等价比较 |
| 全量索引 | 133.2s（单次；机器负载波动，此前同脚本 82.9s） | 56.5s（历史报告；本次未重建） | WAI 全量仍慢于 CodeGraph，属一次性成本 |
| 无变更增量 | 2.56s | 3.1s（历史报告） | WAI 更快 |
| 单文件增量 | 0.71s | 1.43s（历史报告） | WAI 更快 |
| explore（暖态） | 0.30–0.65s | 1.11–1.19s | WAI 返回同样含源码切片/callers/callees/callPaths/blastRadius，文本更紧凑 |
| change-context | 0.25–0.35s | context 约 2.1s（历史报告） | WAI 带预算裁剪与知识/规则字段 |
| impact（文件） | service.ts 3.4s（优化后；含 ruleRisks/tests/cycles/runtimeEvidence；未优化前 9.2s） | impact（符号）0.51–0.64s | WAI 额外计算规则/循环/测试/运行态证据，且输入为文件粒度；热查询可接受但大文件仍慢于 CodeGraph |
| status | 0.15s | 7.7s（本次 CLI；历史报告约 3s） | WAI 进程内查询 |
| 内存（全量 benchmark 进程） | RSS 约 1.04GB / heap 526MB | — | 低配边界：`NODE_OPTIONS=--max-old-space-size=1024` 跑 200 文件合成仓通过（full 3.7s、explore 23ms、RSS 未超 1GiB 上限） |

### 7.2 工具与能力对齐

- MCP：`weave-architecture` 提供 19 个工具，覆盖 `architecture_explore`、`architecture_find_symbol`、`architecture_change_context`、`architecture_analyze_impact`、`architecture_dependencies`、`architecture_evidence` 等；M3 18 例通过（含 MCP 转发与项目作用域、预算裁剪、callers/callees 定向过滤）。
- CLI：本轮补 `weave arch explore` / `weave arch impact` / `weave arch change-context`（支持 `--query/--symbols/--files/--budget/--max-depth/--json`），与 MCP/REST 共用 `ArchitectureService`，无 daemon 进程内运行；CLI architecture 测试通过。
- 增量新鲜度：LP-43 有界监听 + pending 台账 + 查询期 drift 校验；`weave arch check` 补 freshness 严格模式/`--base`/`--reindex`；外部编辑不由 hook 触发时仍可通过 `status` 的 freshness 如实标 stale。
- 语言覆盖：weave 仓库实际 TS/TSX/JS 走 TS 语义 Provider，Rust/C# 可由 tree-sitter Provider 覆盖；其余语言按需显式安装 Provider，缺失/降级如实显示原因（不假装覆盖）。
- 静态解析：LP-45 Provider 事实 + 通用 resolver 已补继承链与作用域绑定，静态真值集 26 文件 / 22 正例 / 3 负例，precision/recall=1、resolvedRate 86.2%，native/WASM 两路径通过。

### 7.3 已知差异与边界（如实记录）

1. WAI 全量首次索引仍慢于 CodeGraph（TS 语义 Provider 使用 TypeScript Compiler API；CodeGraph 用 Rust tree-sitter），全量成本为一次性；增量与查询已领先。
2. 大中心文件的 `impact` 因额外计算规则风险/测试/循环/运行态证据，耗时高于 CodeGraph 的符号级 impact；已做轻量边加载（跳过 evidence join 与无模块时的 boundary 扫描）和符号输入定向查询，service.ts 从 9.2s 降至 3.4s，后续可按需进一步延迟计算可选段。
3. 语言广度：CodeGraph 开箱支持 30+ 语言，WAI 默认覆盖目标仓语言，其它语言需安装 Provider/LSP；未覆盖语言在 coverage/诊断中如实显示 degraded/missing。
4. 关系模型：CodeGraph 包含 `contains` 等结构边，WAI 当前以 imports/exports/calls/instantiates/references/extends/implements 为主；调用查询与影响分析按自身模型与证据分级返回。

### 7.4 切换与回退清单（M6-07，2026-12-27 已执行）

- **切换到 WAI**：已默认使用 `weave-architecture` MCP / `weave arch explore|impact|change-context`；`.mcp.json` 仅登记 `weave-architecture`。架构页 MCP 开关开启时会同步把 WAI 使用指令块写入项目指令文件（`<!-- weave-architecture:start/end -->`，关闭开关时在无剩余安装后移除）。
- **已执行清理**：
  1. 停止 weave 的 CodeGraph daemon/MCP 进程（`daemon.pid` → pid 40704，及其后续 MCP 进程树）；
  2. `codegraph uninit -f` 删除本地 `.codegraph/`（`codegraph.db` 196.77MB，已确认目录不存在）；
  3. `codegraph uninstall --location global --target all --yes --keep-cli` 移除全局 MCP 配置（Claude Code、Cursor、Hermes Agent）；
  4. `claude mcp remove codegraph -s local` 移除 weave 项目本地条目；其他项目本地条目未动；
  5. 移除 `.gitignore` 的 `.codegraph/` 条目；在 `docs/DECISIONS.md` 记录切换结论。
- **回退**：全局 CLI 包 `@colbymchenry/codegraph` 保留（本轮未卸载）；如需回退，重新 `codegraph install`、建索引并恢复 MCP 配置即可，WAI 快照与缓存独立不受影响。
