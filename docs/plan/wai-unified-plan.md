# WAI 统一工作计划（关系图谱 / 可视化 / 健康指标 / 多语言）

> 状态：统一排期（2026-12-24）。本文件是 WAI 剩余工作的**单一计划入口**；历史里程碑细节保留在 `WAI-Implementation-Plan.md`、语言 Provider 细节保留在 `docs/plan/wai-language-provider-plan.md`，相对细节保留在 `docs/plan/wai-relation-and-visualization-plan.md`。冲突以本文件排期与验收为准。

## 1. 已完成基线

- P3-06 Rust native tree-sitter kernel 与多平台打包（`61f13475`）。
- 架构可视化交互：统一 `ChartCanvas`、Treemap/Sunburst 缩放平移、矩阵移动端图形化、TopN 聚合、Sigma 缩放重置（`9f260b6a`）。
- 依赖分类过滤（源码/库/未解析/local）、矩阵十字线与读数、Overview/Provider 明细对齐、架构分类卡摘要（`f7090c69`、`c11978d5`）。
- Markdown 文档关系首版（`.md/.mdx`、内置 `builtin-document`、后置 `resolveDocumentReferences`、文档节点投影、依赖矩阵默认隐藏文档）（`edcf73a0`、`db7a6491`）。
- 索引过期误报修复：git-only stamp 变化时用 manifest 对比判定新鲜度；SSE 失效链保持既有 `architecture` invalidate。

## 2. 统一待办池

| ID | 优先级 | 工作项 | 依赖 | 现状 |
|---|---|---|---|---|
| **H-0** | P1 | 健康指标纠错与诚实性：修 `contract-violation`（接 Contract Engine，allowed/forbidden 分开；Overview 不重复计数）；循环检测改依赖关系 + 排除 documentation + SCC；无快照/无模块/无 Provider 诚实 `na/partial`；结果字段统一（family/coverage/basis/thresholds） | 无 | 已完成（2026-12-24，Wave 1） |
| **H-1** | P1 | 健康指标语言无关框架：`architecture/health/metrics/` 注册表 + `HealthContext`；覆盖与可信度、边界与耦合、循环、治理与规则族；阈值档案；语言无关守卫测试 | H-0 | 已完成（2026-12-24，Wave 1） |
| **H-2** | P2 | 健康指标演进与 UI 对齐：基线相关的 `architecture-drift`/`api-instability`；`HealthPanel` 按族分组显示本地化名称/口径/阈值/覆盖率；无基线 N/A；可选外部证据指标保持诚实 N/A | H-1 | 已完成核心 + Wave 2 阈值配置（`architecture.healthThresholds`）；可选运行态指标按需后置 |
| **H-3** | P3 | 自定义指标扩展（项目级配置/插件）：先评估，不默认引入脚本执行/网络 | H-2 | 已完成评估（2026-12-25）：不默认引入脚本/网络；沿用内置指标注册表 + `architecture.healthThresholds` 声明式阈值；执行型自定义指标待插件沙箱另立项 |
| **D-1** | P2 | Markdown 关系收尾：图节点跳源码位置、impact/doc 过滤、代码围栏符号引用（可选）、多语言等价 fixture 扩展到 Markdown | 无 | 核心已完成（图节点打开源码、impact includeDocs、依赖 API includeDocs）；代码围栏/额外 fixture 可选后置 |
| **R-1** | P1 | 框架路由识别首批：统一 route 符号/边表达（复用 `registers`+metadata 或新 kind + schema/投影粒度）；先试点 3–4 个同文件可判框架（FastAPI/Flask、NestJS、Spring、Express/Gin 中选），延迟 Django/Elysia/Rails/Laravel/Drupal/CodeIgniter/Play | H-0/独立 | 已完成（2026-12-24，Wave 3：FastAPI/Flask、Spring、Gin、Express/NestJS） |
| **X-1** | P2 | 跨语言显式契约：显式路径/命令/JSON-RPC method/IDL 引用产 `inferred`/带证据边，不凭名字猜 | 无 | 已完成（2026-12-25）：`explicit-contract` 治理契约 + `contract-linker` 后置 pass，显式 key 两端校验，只产 inferred/partially-resolved 边 |
| **X-2** | P2 | Sidecar IPC ADR 与原型：显式 IPC 契约映射优先，运行时观测可选、默认关闭、证据分级 | X-1 | ADR 已完成（2026-12-25，`wai-sidecar-ipc-adr.md`）；原型按 ADR 默认不做，确有需求再启动 |

## 3. 统一排期

### Wave 1（当前）：健康指标纠错 + 语言无关框架

目标：先让现有健康指标可信，再一次性收口抽象模型。

1. **H-0 纠错与诚实性**
   - `contract-violation` 真正读取 approved contracts 的 `forbidden-dependencies` / `allowed-dependencies`；新增 `allowed-boundary-violation`；Overview `violationCount` 按独立规则计数，不再把同一批 forbidden 重复计算。
   - `circular-dependency` 仅使用 resolved 的 `imports`/`exports`/`loads-dynamically`，排除 `origin='documentation'`，使用 SCC（迭代 Kosaraju）统计组件，报告循环组件数与证据。
   - 无 active snapshot 返回**全部注册指标**为 `na`；无 approved modules 时 `forbidden-dependency`/`module-coupling`/`unmodeled-files-ratio` 为 `na`；无 Provider/解析失败通过 coverage 与 `partial` 诚实表达。
   - 统一字段：`family`、`formulaVersion`、`thresholds`、`coverage`、`basis`、`status`（含 `partial`）、`reason`、`evidenceRefs`；`wai-health-v2`。
2. **H-1 抽象注册表与指标族**
   - 新增 `architecture/health/metrics/{model,context,coverage,structure,governance,index}.ts`；`workspaces/compare.ts` 的 `healthMetrics` 只做委托。
   - 覆盖与可信度：`resolution-coverage`、`unresolved-edge-ratio`、`parse-failure-rate`、`semantic-analysis-coverage`、`fact-coverage`。
   - 边界与耦合：`forbidden-dependency`、`contract-violation`、`allowed-boundary-violation`、`module-coupling`、`unmodeled-files-ratio`。
   - 循环：`circular-dependency`（SCC）。
   - 治理：`knowledge-staleness`、`knowledge-coverage`、`rule-violation`（使用既有 check 结果，无规则诚实 `na`）。
   - 外部：`test-health` 保持 N/A。
3. **H-2（本轮范围）UI 与演化指标**
   - `architecture-drift` 改为与上一快照的跨模块边差异（无基线 `na`）；`api-instability` 改为导出符号删除/签名变化（无基线 `na`）。
   - `HealthPanel` 按 family 分组，显示本地化指标名、公式版本、阈值、coverage/degradedReasons、proxy 标记与证据明细；未知指标 id 回退显示原文。
   - `auditHealthMetrics` 补齐 family/coverage/basis 字段，保持 append 在治理族。

验收：上述指标均有 `family/coverage/basis/formulaVersion`；contract/cycle/overview 不再重复计数且文档边不参与循环；无快照/无模块/无基线/无外部证据均不伪装 `ok`；TS/Python/合成多语言等价快照输出相同；server/web/root tsc 与 architecture 相关测试通过。

### Wave 2：健康指标配置化与文档关系收尾（核心已完成，2026-12-24）

- H-2：`architecture.healthThresholds` 进入 settings schema/normalize 并贯通 WorkspaceOps/QueryOps/query-worker；缺省沿用默认阈值，覆盖值随指标结果 `thresholds` 返回并影响 status。
- D-1：架构图 doc/symbol 节点详情增加「打开源码」入口（经 `ArchitecturePanel` 的 `onOpenFile` 打开项目文件）；Impact 默认排除 `origin='documentation'` 边并支持 `includeDocs:true`；依赖 API 前端参数补 `includeDocs`（矩阵默认隐藏文档）。
- 可选后置：阈值配置 UI 表单、runtime-evidence 覆盖率指标、代码围栏符号引用、更多语言等价 fixture。
- 验收：阈值覆盖影响 status 且响应携带实际阈值；文档边不进入默认 impact/依赖矩阵；回归全绿。

### Wave 3：框架路由首批（R-1）（已完成，2026-12-24）

- 统一 route 事实表达：复用 `registers` 关系 + `metadata.route = {framework, method, path}`，不新增 symbol kind / schema 迁移。
- Provider 侧抽取：Python（FastAPI/Flask decorator）、Java（Spring mapping + 类级前缀）、Go（Gin/chi 注册与方法/Group 前缀）、TypeScript（Express 注册、NestJS decorator + Controller 前缀）；同文件按 handler 名解析目标符号，找不到落 `unresolved` + `to.ref`。
- 投影侧：dependency projection v4 生成 `route` 节点（`kind/category='route'`，name 为 `METHOD path`，path 指向源文件）与 `symbol` route handler 节点，route→handler `registers` 边直接进 graph bootstrap/expand/patch；`/dependencies` 与文档/库过滤同口径默认隐藏 route，`includeRoutes` 可显式展开；健康指标 cycle/coupling 排除 `registers`（依赖关系白名单与 `crossModuleEdges` 过滤）。
- Web：图节点类型与配色增加 `route`，节点详情可打开源文件，关系筛选增加 `registers`。
- 验收：各框架 fixture 断言 route metadata/行号/handler 符号键；投影测试断言图可见且依赖视图隐藏；不使用语言分支的健康指标与既有回归通过。

### Wave 4：跨语言显式契约与 sidecar（X-1/X-2）（已完成，2026-12-25）

- X-1：治理契约新增 `spec.kind: explicit-contract`（`contractKind` = jsonrpc-method/cli-command/ipc-method/path/generated-artifact，显式 `key` + `from`/`to` 符号选择器，需 approved）；`persistence/contract-linker.ts` 在快照发布后仅当两端符号源码 span 都含该 key 的字面量时写入边（`origin:'inferred'`、`resolution_status:'partially-resolved'`、默认 confidence 0.8、带契约文件/行与 key 行 metadata），契约变更/删除时清理旧推断边；不按名字猜边。
- X-2：提交 `docs/plan/wai-sidecar-ipc-adr.md`（ADR-X-01）：显式契约优先、运行时观测默认关闭且证据分级、不按 spawn/字符串/同名猜边；原型默认不实现，确有需求再按 ADR 接入。
- 验收：显式契约 fixture 串联成功（TS client → Rust handler 仅在有契约且两端含 key 时出现 inferred 边）；无契约/缺 key 零跨语言推断边；ADR 与 DECISIONS/ARCHITECTURE-DETAIL 落档。
- H-3 评估（同批完成）：自定义指标暂不引入执行型扩展，沿用内置指标注册表与 `architecture.healthThresholds` 声明式阈值；脚本/插件型指标待独立沙箱方案立项。

## 4. 全局约束

- 指标/关系抽取必须抽象于归一化模型，不按语言、扩展名、Provider id 或具体 AST 节点写指标分支；语言差异只影响 Provider 的事实覆盖率与 `partial/na`。
- 所有新增查询走只读 query worker/投影；不扫全量快照、不新增轮询、不新增 EventSource。
- 不改既有 API 字段兼容性；health 响应扩展字段向后兼容，`partial` 状态前端兜底显示。
- 文件按功能域拆分（源码 ≥800 行必须拆）；web 复用共享基元与 i18n 键；提交前 tsc、定向 vitest、`node scripts/privacy-scan.mjs --staged`。
- daemon 由用户手动启动/停止；不代启，不硬杀。

## 5. 进度记录

| 日期 | 阶段 | 结果 |
|---|---|---|
| 2026-12-24 | Wave 1 / H-0 | 已完成：指标注册表、contract/cycle 纠错、无快照/无模块/无 Provider 诚实状态；`formulaVersion='wai-health-v2'` |
| 2026-12-24 | Wave 1 / H-1 | 已完成：覆盖/边界/循环/治理/演化/API 17 项指标与统一字段；语言无关守卫与多语言等价 fixture 通过 |
| 2026-12-24 | Wave 1 / H-2 | 核心已完成：健康面板按族分组显示本地化名称/口径/阈值/覆盖率/降级原因；阈值设置与运行态指标留 Wave 2 |
| 2026-12-24 | Wave 2 | 核心已完成：`architecture.healthThresholds` 设置贯通与生效；架构图 doc/symbol 节点打开源码；Impact 默认过滤 documentation、依赖 API 增 `includeDocs` |
| 2026-12-24 | Wave 3 | 已完成：框架路由复用 `registers` + `metadata.route`；Python（FastAPI/Flask）、Java（Spring）、Go（Gin/chi）、TS（Express/NestJS）抽取；投影 v4 生成 route/symbol 节点，图可见、依赖/耦合/循环默认排除 |
| 2026-12-24 | Provider 收口 | 已完成：移除 `builtin-basic`，无可用 Provider 禁止索引（`provider-required`）；未索引项目扫描语言并下发推荐安装项，Web 一键安装；开发模式本地包闭包 tarball 安装 / 发布模式 npm registry 安装 |
| 2026-12-24 | 图形体验 | 已完成：架构关系图绝对层级加载（根节点 `project:root`、默认 3 层、聚焦后可加层、移除分页）；根节点显著样式；组合 treemap/sunburst 纳入根节点并默认 3 层；图搜索防抖直接过滤节点（无结果列表）；`builtin-document` 作为内置 Provider 展示与覆盖统计 |
| 2026-12-25 | Wave 4 / X-1 | 已完成：`explicit-contract` 契约 + `contract-linker` 后置 pass，显式 key 两端校验，只产 inferred/partially-resolved 跨语言边；fixture 验证有契约命中、无契约/缺 key 零边 |
| 2026-12-25 | Wave 4 / X-2 | 已完成：ADR-X-01（`docs/plan/wai-sidecar-ipc-adr.md`），显式契约优先、运行时观测默认关闭、证据分级；不按名字猜边，原型默认不实现 |
| 2026-12-25 | H-3 评估 | 已完成评估：不默认引入执行型自定义指标/网络；沿用内置指标 + 声明式 `healthThresholds`，脚本/插件型待沙箱另立项 |
