# WAI 关系图谱与可视化增强计划

> 状态：P0 全部完成（含分类卡摘要与 stale 修复，2026-12-24）；P1-2 Markdown 文档关系首版已落地，P1-1 框架路由已完成首批；显式跨语言契约（X-1）与 Sidecar IPC ADR（X-2，ADR-X-01）已于 2026-12-25 落地；健康指标语言无关化与补全评估已排入 §5（2026-12-24）。统一计划入口与总排期见 `docs/plan/wai-unified-plan.md`。
> 当前基线：P3-06 Rust native kernel 已落地（commit `61f13475`）；依赖图事实源仍为 `snapshots/symbols/edges/evidence` + Graph Projection。

## 1. 目标与范围

本次计划覆盖四类反馈：

1. **可视化过滤与聚焦**
   - 非源码/库依赖默认过滤展示，支持切换显示库依赖；
   - 依赖矩阵点击单元格时聚焦/十字线展示横纵坐标，避免长名称截断后看不清；
   - Overview 与 Provider 面板补齐后端已有字段的展示（见 §2.4）。
2. **框架路由识别**
   - CodeGraph 截图中的 Django/Flask/FastAPI/Express/Elysia/NestJS/Laravel/Drupal/CodeIgniter/Rails/Spring/Play/Gin/chi/gorilla 等框架路由感知。
3. **跨语言与文档关系串联**
   - 异构语言（如 TS ↔ Rust sidecar、TS ↔ Python、Markdown ↔ 代码/函数）之间的关系抽取与图串联。
4. **跨进程（sidecar）调用链**
   - 同代码库内 Node ↔ Rust sidecar 这类 IPC 调用是否能被识别/串联；先评估，未证明前不默认引入运行时依赖。

非目标：
- 不引入 CodeGraph 源码或其 `.codegraph` 私有索引；继续以 WAI 快照/投影为唯一事实源。
- 不把框架名、语言特例写死在 server/web；新增识别能力归 Provider 或独立抽取阶段，通过归一化 schema/投影暴露。
- 不把 `external:*` 前缀解析放进前端（分类归后端，web 只渲染）。

## 2. 工作包

### 2.1 P0 依赖类别分类与过滤（源码 vs 库依赖）

**现状问题**：`groupOfDependencyRef` 把所有未解析目标统一生成 `external:<name>`，里面同时包含：
- 真第三方库（`react`、`@codemirror/state`）；
- 本地未解析相对路径（`./util`、`../driver.js`）；
- 别名（`@/assets`）与未解析调用符号。
活体 weave 项目实测 `/dependencies` 128 节点中 97 个 `external:*`，365 条边中 363 条指向 external；`/graph/bootstrap` 30 节点中 24 个 external。直接隐藏 `external:*` 会误伤本地未解析关系。

**设计**：
1. 依赖聚合/投影层新增显式分类（唯一实现，建议 `graph-grouping.ts` / `graph-projection.ts`）：
   - `source`：解析到项目文件（module/package/unmapped）；
   - `external-library`：`imports`/`exports`/`loads-dynamically` 等导入类边 + 裸包名 specifier（`pkg`、`@scope/pkg`），排除 `./`、`../`、`/`、`@/`、`~`；
   - `unresolved-local`：本地风格路径/别名未解析；
   - `unresolved-symbol`：`calls`/`references` 等未解析符号。
2. `DependencyNode` / `GraphNodeDto` 输出显式 `kind`（`source | external-library | unresolved-local | unresolved-symbol`，或兼容字段 `origin` + `library:boolean`），projection 持久化该分类；Graph 已有 `kind:'external'` 的位置统一改为真实分类。
3. `/dependencies`、`/graph/bootstrap`、`/graph/expand` 增加 `includeExternal=0|1`（或 `includeLibrary`）：
   - 先在过滤后的边上应用 limit / pagination / matrix TopN，再返回；
   - 返回 `hiddenExternalNodes` / `hiddenExternalEdges`（或按分类计数）；
   - projection 保留全量，切换只改查询，不重建投影；
   - graph patch / SSE 增量帧遵守同一分类。
4. 前端：
   - Composition「依赖矩阵」与「架构图」增加默认关闭的「显示库依赖」开关；
   - 矩阵 TopN 聚合先过滤库依赖；切换时重置矩阵缩放；
   - 显示「已隐藏 N 个库依赖」提示；
   - 只读 node.kind/origin，不解析 id 前缀。
5. 测试：
   - 单测覆盖相对路径/别名/裸包名/调用符号分类；
   - 后端查询过滤与分页/TopN 边界；
   - web 纯函数测试矩阵过滤/聚合；
   - 活体只读验证默认隐藏与切换。

### 2.2 P0 依赖矩阵点击聚焦与坐标十字线

**设计**：
- 点击 heatmap 单元格记录 `activeCell = { rowIndex, colIndex, rowName, colName, count }`，不改变 `dataZoom`。
- 视觉：
  - 高亮选中行/列所有单元格（描边/背景）及轴标签；
  - 从单元格中心向 X/Y 轴画十字线（overlay 或 axisPointer 风格），纵向/横向延伸至标签；
  - 固定读数条显示**完整** `行名 → 列名: count`（解决旋转/截断标签看不清）；
  - 再次点击同格、点击空白或 Esc 清除；键盘 Enter/Space 聚焦。
- 实现优先：复用 `EChartController` 增加像素换算/选中高亮能力，或在矩阵 canvas 外层叠 SVG/定位线，读取 `convertToPixel`；不得重建整个 option 导致 dataZoom 归零。
- 验收：桌面/移动端可点击；缩放状态下点击仍准确落在当前格；重置视图与筛选切换正确清理选中态。

### 2.3 P0 Overview / Provider 明细对齐（截图反馈）

补齐后端已有但前端未展示项，不新增后端能力：
- Overview 指标：`counts.unresolvedEdges`、`parseFailures`；`status.index.stats`（filesParsed/failed/reused/cacheHits/durationMs/peakRssBytes）、`cache`、`limits`、`degradedReasons`；`rulesEvaluatedAt`；按需折叠展示避免首屏过密。
- Provider 面板：展示 `/providers` 的 `installDir`/`installPrefix`、`discovery.sources/durationMs`、`activeLeaseCount`；每个 provider 可展开 `languages`/`extensions`/`analysisLevel`/`protocolVersion`/`source`/`lastError`/`shadowed`。
- 「未发现 Provider」区分「扫描来源为空」与「有 Provider 但不可用」，并提示安装命令/extraPaths。
- 注意：本地仓库内 provider 包不在 daemon discovery 范围属预期，不是前端缺陷。

### 2.3.1 P0-4 架构分类卡摘要（2026-12-24 补充）

- 架构分类卡副标题不再显示已批准 Module 数（本仓为 0），改为显示总览摘要：`索引文件数 · 不合规数量`（`counts.files`、`health.violationCount`）。
- 状态：全局视图显示「项目级」，查询加载中显示 `—`，项目未索引显示「未索引」，已索引显示 `{files} 文件 · {violations} 不合规`；待审提案角标保留。
- 数据继续复用现有 `/architecture/overview` query，不新增端点；`useDashboardCategory` 的 memo 依赖须包含架构摘要字段，避免 overview 返回后卡片不刷新。

### 2.3.2 P0-5 索引已过期误报修复（2026-12-24 补充）

- 现象：提交/切分支等只改 `.git/index` 或 git dirty 状态的操作会让 `workspaceGitStamp` 变化，文件内容其实与已索引快照一致，但 `isStale` 只看 stamp，于是页面长期挂「索引已过期」；autoIndex 只由 hook 编辑事件触发，不会因 git commit 重跑。
- 修复：`isStale` 在 stamp 不一致且 `workspace.dirty=0` 时，用快照 `snapshot_files` 作为 `previousFiles` 跑一次轻量 `discoverWorkspace`，若 `manifestHash === active.manifest_hash` 则视为新鲜并 `touchWorkspace` 更新 stamp；内容真的变了仍返回 stale。SSE `architecture` invalidator 保持现有行为（构建开始/进度/完成推 invalidate）。

### 2.4 P1 框架路由识别（Provider 能力面）

目标：识别截图所示框架的 route 定义并连接到 handler 符号。

**设计要点**：
1. 新增 route 抽取归语言 Provider（或独立 framework adapter Provider），输出统一节点/边：
   - 建议新增 symbol kind `route`（或 `metadata.route = {framework, method, path}` 挂在 route 符号上）；`ProviderSymbolKind` 与 core `SymbolKind` 同步扩展并更新 schema/校验/UI 图标；
   - 边关系优先复用 `references` 或 `registers`（`route` → handler symbol/function/class），带 evidence 行号与框架元数据；网络调用关系与代码调用区分用 metadata，不复用未解析 `calls`。
2. 首批可行框架（按 AST 可判性）：
   - Python：Flask/FastAPI decorator；Django `urls.py` `path/re_path/url/include`（含 `.as_view()`/CBV 有限支持）；
   - TS/JS：Express `app.get`/`router.post`、NestJS `@Controller/@Get/@Post`、Elysia 链式 `.get/.post/.route`；
   - Java：Spring `@RequestMapping/@GetMapping/@PostMapping`；
   - Go：Gin、chi、gorilla/mux；
   - Ruby：Rails `routes.rb` 常见 `get '/x', to: 'users#index'`；
   - PHP：Laravel `Route::get/post/resource` 常见形态。
3. 后续/高风险：Drupal YAML/hook、CodeIgniter 约定、Play `conf/routes`（非源码文件）、跨文件前缀组合（NestJS setGlobalPrefix、Elysia group/guard/plugin）需专门规则与更强测试，标 experimental/degraded。
4. Graph/查询：projection 包含 route 节点；Map/Composition 可按 framework/route 过滤；查询可按 URL 定位 handler。
5. 验收：每框架至少 1 份 fixture + conformance + 确定性测试；无法解析时诚实缺失不伪造。

### 2.5 P1 异构语言与 Markdown 文档关系串联

**现状**：Provider 只解析自身语言；文档（`.md` 等）当前仅作为 `snapshot_files` 的 other 类型存在，无符号/边；无跨语言类型解析。已有 `references` 关系与 `to_symbol_key` 可复用来表达已解析目标。

**分三层评估/实施**：
1. **Markdown → 代码/符号（P1-先行）**
   - 新增文档解析 Provider（或索引后置 linker）：识别
     - Markdown 链接到源码文件（相对路径 `./x.ts`、`../pkg/src/a.ts`、锚点 `#symbol`）；
     - 行内代码/代码块中的符号引用（`Class.method`、`file.ts#symbol`、`package/src/x.ts` 可验证路径）；
     - 标题/section 锚点与显式符号名匹配（需唯一或标 ambiguous）。
   - 输出：文档 module/heading 符号 + `references` 边（`from: doc file/module` → `to: 目标文件/符号 key` 或 unresolved ref），evidence 精确到文档行/列；优先只产确定匹配，模糊匹配标 inferred/metadata，不做全局名称乱连。
   - 增量失效：文档变化重解析；代码符号改名/删除时通过已有 `definition_deltas` / unresolved refs 机制失效或降级。
   - UI：Map/Composition/依赖矩阵支持按关系过滤 references/docs；文档节点可跳源码位置。
2. **跨语言符号关系（TS ↔ Rust/Python 等）**
   - 静态 cross-language 调用在无 IDL/契约时通常不可靠；首批只支持显式协议/路径/命名约定：
     - 显式字符串/路径引用（例如 CLI 命令名、JSON-RPC method、生成代码路径、`.proto`/OpenAPI/IDL 若纳入）；
     - 共享 schema/DSL 文件解析（可选后续）。
   - 默认不凭函数名跨语言猜边；不确定性用 `inferred` + `unresolved`，不冒充 `resolved`。
3. **落地进展（P1-2 首版，2026-12-24）**
   - core `LANGUAGE_EXTENSIONS` 增加 `markdown: ['.md', '.mdx']`；新增内置 `builtin-document`（`providers/builtin-document/markdown.ts`）：文档 module 符号 + 标题 section 符号（`namespace` + metadata `documentSection/slug/level`）、Markdown 链接（相对路径/仓库根路径/`#anchor`）、行内代码路径与符号引用（`file.ts#symbol`、`Name()`、`CamelCase`）产 `references` 边，evidence 精确到文档行列，跳过代码围栏和外部 URL。
   - `persistence/document-resolver.ts` 在快照发布前统一解析文档边：目标文件 module、文件内符号/标题 slug、全局唯一符号；解析不到时回落目标文件 module 标 `partially-resolved`，多候选标 `ambiguous`，不伪造 resolved。`snapshot-store` 为文档边把目标文件写入 `unresolved_refs.module_specifier` 供增量失效；pipeline 对 pending 文档引用在目标变更时重解析。
   - 图投影（builder v3）把文档边表达为 `doc:<file>` 节点（绿色）与 `symbol:<key>` 目标节点（粉色），架构图默认展示文档→代码/符号关联；依赖矩阵/`/dependencies` 默认隐藏文档节点（`includeDocs=1` 可展开）。文档语言首次落库由 pipeline 的 `languagesChanged` 检查触发，不改 configHash，避免升级后强制全量标 stale。

4. **Sidecar 跨进程调用（P2 评估，2026-12-25 已定案）**
   - 2026-12-25：X-1 显式契约落地（治理契约 `explicit-contract` + `persistence/contract-linker.ts`，只产 inferred/partially-resolved 边）；X-2 见 `docs/plan/wai-sidecar-ipc-adr.md`（ADR-X-01），运行时观测默认关闭、原型默认不实现。
   - 现状：Node spawn Rust sidecar 经 stdio JSON，静态模型无跨进程边；`runtime-evidence` 只是旁路事实，不形成可遍历调用链。
   - 候选方案（评估后择一）：
     - 显式 IPC 契约（方法名 ↔ handler 符号映射，产出 `calls`/`references` 带 `origin: 'ipc-contract'`）；
     - 运行时观测（请求关联 id/OTel，产出 runtime-evidence 边，默认关闭）；
   - 不在无证据时自动按 `spawn` 字符串猜；需要保留 `origin`/`analysisLevel`/证据与回退语义。

### 2.6 P2 全局图查询/UI 配套

- 关系筛选扩展：`references` 与新 route/doc 关系的图投影、矩阵、搜索筛选；
- 图例/计数区分 source/library/unresolved/doc/route；
- MCP/explore/impact 遵循相同分类与过滤参数；
- 所有新增查询走只读 query worker + 投影，不扫全量快照。

### 2.7 子 agent 评估后的实施调整（2026-12-24）

- **P0-1 分类不改分组 kind**：新增独立 `category` 字段（`source | external-library | unresolved-local | unresolved-symbol`）与 `includeExternal` 参数；API 默认 `includeExternal=true` 保持模块详情/MCP/旧客户端兼容，前端显式传 false 默认隐藏；投影 `dependencyProjectionConfigHash` builder 升 v2；`queryDependencyProjection`/fallback 先过滤再 caps，`graph/bootstrap`、`graph/expand` 在 SQL 的 `LIMIT/OFFSET` 前过滤，`graph/patch` 同样过滤隐藏节点/边；前端 graph cache key 与 query key 含过滤标志，最终渲染再按 `node.category/kind` 防 patch 回流；分类需覆盖 `to_ref=null`、Windows 路径、别名 `@/`/`~/`/`#`、`node:`、`@scope/pkg/sub`；workspace 包/别名误判风险留待测试与后续增强（当前基于 specifier 形态 + relation）。
- **P0-2**：不改 option 写选中态；用 `EChart` click params 的完整 `data/value/dataIndex/pixel` + `onBackgroundClick` + `onViewportChange`，DOM overlay 画十字线并显示完整行/列读数；`EChart` 增 `preserveZoom` 在 option 因尺寸/布局更新时恢复 dataZoom，避免 resize 清空缩放；选中态在数据/筛选/缩放/尺寸变化时清除；Esc 由 ChartCanvas 重置缩放并连带清选中。
- **P0-3**：`stats/cache/limits/degradedReasons` 来自 `/status`，由 `ArchitecturePanel` 传给 `OverviewView` 折叠展示；Provider 面板改走 `useArchitectureProviders`（`/providers`）展示 installDir/discovery/activeLeaseCount 与可展开诊断；`rulesEvaluatedAt` 为请求时动态值，不展示为真实评估时间。
- **P1 框架路由**：不能直接把 route 加进 module/package 投影（同包 route→handler 会被自环丢弃）；先定 route 的 symbol/edge 表达（复用 `registers` + metadata 或新增 kind + schema v11）、投影粒度与单活 provider 约束（framework adapter 需并入语言 Provider 或改多活模型）；首批建议 FastAPI/Flask、NestJS、Spring、Express/Gin 中选 3–4 个同文件可判试点，Django/Elysia/Rails/Laravel/Drupal/CodeIgniter/Play 延后。
- **P1 Markdown**：`.md/.mdx` 不在 `LANGUAGE_EXTENSIONS`，需扩发现/语言表与文档 Provider（先产未解析 references）+ 服务端后置 `resolveDocumentReferences` pass（provider 看不到目标文件符号）；文档边需排除出默认依赖矩阵/impact 或单列 category；复用 `unresolved_refs`/增量失效查询并补文档引用失效链路。
- **P2 跨语言/sidecar**：当前无跨语言解析器与 IPC 契约，`runtime_evidence` 不写 edges、不参与 impact；先立 ADR（显式 IPC 契约 vs 运行时观测），默认关闭/证据分级，不进入本轮实现。

## 3. 实施顺序与验收

| 阶段 | 内容 | 验收 |
|---|---|---|
| P0-1 | 依赖分类 + 后端查询参数 + 前端开关 | 分类单测、API 过滤/TopN/分页测试、活体默认隐藏与切换、构建通过 |
| P0-2 | 矩阵点击十字线/读数 | web 单测/活体点击验证、缩放后坐标准确、dataZoom 不丢 |
| P0-3 | Overview/Provider 明细对齐 | web 结构/交互验证、无新增报错 |
| P0-4 | 架构分类卡摘要（索引文件数/不合规数量） | 项目视图显示摘要、全局/未索引/加载态正确、web tsc 通过 |
| P0-5 | 索引过期误报修复（git-only stamp） | commit 后同 manifest 不 stale、真实编辑仍 stale 单测通过 |
| P1-1 | 框架路由首批（Flask/FastAPI/Express/NestJS/Spring/Gin/Rails/Laravel 等） | 每框架 fixture、conformance、确定性、UI 图筛选 |
| P1-2 | Markdown→代码/符号 references（首版已落地） | 路径/锚点/符号匹配单测、增量失效测试、图投影与默认过滤验证 |
| P2 | 跨语言显式契约、sidecar IPC、更多框架 | 先提交 ADR/评估结果，再按可行性实施 |

## 4. 风险与约束

- **误分类风险**：未解析 `calls` 不能直接当库依赖；分类必须基于边关系 + specifier 形态 + 解析结果。
- **分页一致性**：过滤必须在 limit/pagination 前执行，否则页大小/截断含义漂移。
- **图 patch/SSE**：实时更新须遵循同一分类，避免隐藏节点回流。
- **文档链接噪声**：只自动确认能定位到文件/符号的引用；模糊名称标 ambiguous/inferred，不能制造假 resolved 边。
- **跨语言串边成本**：静态跨语言调用不可靠；无契约/运行时证据时宁缺毋滥。
- **架构纪律**：schema/枚举变更同步 core/server/web/schema 迁移/清理守卫测试；web 不写框架/语言特判；新增逻辑按功能域拆分。

## 5. 健康指标语言无关化与补全（2026-12-24 评估）

### 5.1 评估结论

当前健康指标是 `healthMetrics()` 中固定写死的 8 项（另加 2 项审计指标），按 `wai-health-v1` 计算。问题不在于指标数量少，而在于**口径绑定在临时实现上、缺少语言无关的抽象定义与完整性声明**：

1. **计算误合并**：`contract-violation` 直接复用 `forbidden-dependency` 的值（`knowledge.contracts` 未参与计算），Overview 又把两者相加导致重复计数；`allowed-dependencies` 契约未生效。
2. **循环检测口径失真**：`circular-dependency` 使用所有 `resolved` 文件边做有界 DFS，不区分 `imports`/`calls`/`references`/`documentation`，调用边和 Markdown 文档互链都会被算成循环依赖；路径长度 ≤7、最多 10 个循环会漏报。
3. **占位 / 伪 0**：`api-instability`、`test-health` 永远 N/A；无已批准模块时 `forbidden-dependency`/`module-coupling` 返回 `ok 0` 而不是「无测量基础」；无快照返回列表还少了 2 项。
4. **缺覆盖语义**：Provider 缺失、解析失败、未解析边分类、分析等级、证据覆盖度都没有进入健康指标；Provider 覆盖不足时仍可能显示绿色指标，违背“健康”含义。
5. **阈值/文案硬编码**：耦合阈值 20、drift 阈值 0.5 写死在函数里；UI 直接显示原始 id 与 `formulaVersion`，无指标名称、阈值、口径说明。
6. **不可扩展**：没有指标注册表与统一上下文，新增场景只能往 `healthMetrics()` 里塞分支，容易继续长成语言或 Provider 特判。

**目标原则**：指标定义是**抽象架构事实的度量**，必须跨语言成立——只消费 WAI 归一化模型（`symbols`、`edges`、`relation`、`resolution_status`、`origin`、`analysis_level`、`symbol.kind`、`exported`、`signature`、`evidence`）、已批准知识（modules/contracts/rules）与快照/Provider 元数据；**不得**按扩展名、宿主语言、Provider id 或具体语法节点写指标分支。语言特有的只是 Provider 产出这些归一化事实的能力差异，应体现在指标的 `coverage`/`degraded`/`na` 语义里，而不是另写指标。

### 5.2 抽象指标模型

每项指标统一声明并返回：

```
{
  id, family, formulaVersion,
  scope: 'snapshot' | 'module' | 'file' | 'symbol',
  value: number | null, unit?: string,
  status: 'ok' | 'warning' | 'error' | 'partial' | 'na',
  thresholds?: { warning?: number; error?: number; comparator?: 'gt'|'gte'|'lt'|'lte' },
  coverage: { evaluated: number; total: number; ratio?: number; degradedReasons: string[] },
  basis: { sources: Array<'graph'|'modules'|'contracts'|'rules'|'snapshots'|'providers'|'runtime'|'test-evidence'>; proxy?: boolean },
  reason?: string, evidenceRefs: string[]
}
```

- **诚实性规则**：缺必需数据源 → `na` + reason；数据源可用但覆盖不足 → `partial`（不得 `ok`）；占位/代理指标显式 `proxy:true`；未测量绝不伪装成 0。
- **语言无关规则**：`architecture/health/metrics/*` 目录内禁止出现扩展名、语言名、Provider id、具体 AST 节点判断；需要的新语义事实先进 core 归一化模型/Provider 契约，再由指标统一消费；守卫测试用合成快照验证同一结构在 TS/Python/Rust 等不同语言 fixture 上输出一致。
- **阈值规则**：默认档案 + 项目/workspace 配置覆盖；返回值携带实际使用的阈值，前端不猜。

### 5.3 指标族与覆盖范围

| 指标族 | 指标（均语言无关） | 数据源与说明 |
|---|---|---|
| **覆盖与可信度** | provider-coverage、parse-failure-rate、resolution-coverage（resolved/partially-resolved/unresolved 分布）、analysis-level-coverage、evidence-coverage | `/status`、snapshot_files、edges、providers；缺 Provider / 解析失败必须反映为 `partial`/`na` 与 degradedReasons |
| **边界与耦合** | forbidden-dependency、allowed-boundary-violation、module-coupling（max/avg 跨模块边）、coupling-concentration（fan-in/out）、unmodeled-files-ratio | modules + 归一化边；只按模块配置与关系图计算，不按语言；无 approved modules → `na` |
| **循环与可达** | dependency-cycle-count/size（仅 imports/exports/loads-dynamically，排除 documentation origin；SCC，非有界 DFS）、layer-direction-violation（若配置允许方向） | 归一化依赖图；所有循环基于 SCC 统计并返回截断计数 |
| **契约与规则** | contract-violation（forbidden + allowed 契约分开计数，复用 Contract Engine）、rule-violation（mandatory 阻断 / deterministic）、advisory-observation、exception-suppressed | contracts、rules、exceptions；修掉与 forbidden 的重复计数 |
| **知识治理** | knowledge-staleness、knowledge-coverage（已批准模块覆盖文件比例）、pending-proposals、rule-coverage | knowledge + 项目文件；现状 docRef 校验保留 |
| **演进与漂移** | architecture-drift（相对 approved modules/contracts 的结构漂移）、new-cross-boundary-edges、removed-boundary-edges、snapshot-age | 需基线快照（上一快照或选定基线）；无基线时 `na` 或明确 `proxy:true` 的未解析边占比代理，不混用 |
| **API 稳定性** | api-surface-change-rate、breaking-api-changes（导出符号删除/签名变化/可见性变化）、api-fan-in-impact | 需要两次快照 diff + `exported`/`signature` 归一化字段；单快照 `na` |
| **测试健康（可选外部）** | test-link-coverage、test-evidence-staleness | 只消费归一化 test 关系或显式 CI 证据输入；无证据源 `na`，不按语言框架特判 |
| **运行态（可选）** | runtime-evidence-coverage、runtime-evidence-staleness | 仅 runtime-evidence 通道开启且有数据时计算，否则 `na` |

> 表中的“无数据源”项保留 N/A，不以假计算补位；后续可通过 Provider/外部采集器扩展**事实来源**，指标定义本身不变。

### 5.4 分阶段实施

> 实施状态（2026-12-24）：H-0、H-1 已完成，H-2 核心已完成（17 项 `wai-health-v2` 指标 + HealthPanel 族分组）；阈值设置/可选运行态指标留 Wave 2，详见 `docs/plan/wai-unified-plan.md`。

| 阶段 | 内容 | 验收 |
|---|---|---|
| **H-0 纠错与诚实性（P1，先做）** | 修 `contract-violation`（接 Contract Engine，allowed/forbidden 分开；Overview 不再重复相加）；循环检测改依赖关系 + 排除 documentation + SCC 统计与截断；无快照返回全量注册指标均为 `na`；无 approved modules 时 boundary 指标 `na` 并说明；扩展结果字段（family/status partial/coverage/basis/thresholds）；统一指标单元测试 | contract/cycle/overview 断言通过；无重复计数；无快照/无模块/无 Provider 均不伪装 `ok`；tsc + 相关 vitest 全绿 |
| **H-1 抽象指标框架（P1）** | 在 `architecture/health/metrics/` 建指标注册表与统一 `HealthContext`（快照/边/模块/契约/规则/Provider 覆盖/基线），每指标独立评估器；落覆盖与可信度、边界与耦合、循环、契约与规则、知识治理族；阈值档案进设置；语言无关守卫测试与多语言等价 fixture | 指标定义无语言/扩展名/Provider-id 分支；同一归一化图在 TS/Python/Rust fixture 输出一致；每项都有 coverage/na/thresholds/formulaVersion；query worker 路径与主线程同源 |
| **H-2 演进与 UI 对齐（P2）** | 增加需基线的演进/API 稳定性指标（复用 snapshot diff/definition_deltas；无基线 `na`）；可选测试/运行态指标按事实源接入；HealthPanel 按族分组显示本地化名称、口径、阈值、覆盖率与证据，Overview 摘要同源；默认阈值设置 UI/配置 | 单快照 N/A 正确；有基线时 API 变化可复现；无原始 id 裸显示；移动端表格可读；SSE 失效一致 |
| **H-3 扩展边界（如需要）** | 评估项目级自定义指标配置/插件；只在明确需求后开，不默认引入脚本执行或网络 | 另行 WBS，不阻塞 H-0..H-2 |

### 5.5 风险与约束

- **不要制造“全绿”假象**：缺 Provider、解析失败、无模块知识时健康摘要应显式 `partial/na`，并在 Overview 引导补 Provider/补知识。
- **文档/跨语言边不污染基础健康**：`documentation` origin 的边默认不参与循环/耦合/漂移强指标，需要文档指标时单独一族；`calls/references` 与 dependency relations 分离。
- **历史指标成本**：API 稳定性/漂移需选基线与快照保留策略，避免每次请求扫全量快照；复用现有 projection/query worker，必要时缓存派生结果。
- **兼容性**：`/architecture/health` 返回字段扩展保持旧字段可用；新增 `partial` 状态前端向后兼容（未知状态按 warning/other 呈现）；`formulaVersion` 升 v2 时旧客户端仍可读。
