# WAI 代码探索能力与 codegraph 替代调研

> 状态：M6-01 只读审计完成（2026-12-23），M6-02 方案经用户确认（2026-12-23）：采集归 Provider（builtin-basic 早期试验性兜底）、前期支持导出筛选后的提示词手动贴入 Agent、提案/审批项目域 Agent MCP/skill 闭环（同项目跨会话可信）、同代码索引与性能对比通过后移除 codegraph。未复制 codegraph 源码。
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
| 源码探索 | `architecture_find_symbol` 等 19 个只读/提案/审批 MCP 工具、`POST /architecture/explore` + `architecture_explore`（源码切片/callers/callees/callPaths/blastRadius/预算） | 已落地；Provider `instantiates` 与 M6-04 stat 增量已补；待同仓 codegraph 对比与更全语言覆盖 |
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
