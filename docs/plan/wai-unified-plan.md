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

### Wave 5：新鲜度 / CI / 分发 / 静态解析与受管 LSP（定版，2026-12-25；收尾：LP-43/LP-41 已落地，LP-44 仅剩 LP-04 固定 runner 基线与仓库分支保护，LP-45 基础层+继承/作用域已落地、待同仓真值/性能对比，LP-42 受管工具试点已完成、jdtls 已明确 deprecated/不可用）

> 依据：已核对 CodeGraph 1.6.7 源码（`D:\GitRepo\AIRepo\codegraph\`）。其新鲜度机制 = 有界文件监听（mac/win 单递归流、Linux 按目录 inotify，scope 与索引共用 ignore 规则，≤2 pending 走 300ms 快切、大爆发走 2s debounce、≤500 文件走 scoped sync 否则全量对账）+ pending 逐文件台账（同步开始不清，成功后才移除 `lastSeen <= syncStarted`，失败保留）+ 查询期内容漂移校验（stat 快速路径、必要时 sha256；bounded budget；drifted 源码不切片/省略）+ MCP 逐文件 stale banner / footer / degraded banner + 5 次失败退避后降级明示。其语言支持无 LSP、无编译器/工具链进程：内嵌 tree-sitter 抽取 + 语言专用 extractor + 静态读 `tsconfig/jsconfig`、`go.mod`、`Cargo.toml`、`compile_commands.json` 等项目配置 + 语言 name-matcher/框架 resolver/合成器，覆盖率靠真值语料衡量。

**5.1 LP-43 外部编辑新鲜度（P0）**

- **根治边界与性能分层**（不得在每次读查询跑 `git status`/manifest 全量对账）：新鲜度分三层——① 权威台账 = 活跃 Workspace watcher 事件 + hook pending（内存 O(1) 查询）；② 响应校验 = 只对本次返回实际引用的文件做 stat/sha256（有界预算，stat 快路径为主）；③ 对账 = git/manifest 全量比对只在 lease 启动、status/overview 显式查询、watcher 降级恢复、手动刷新时执行。索引时于 `snapshot_files` 记录 `mtime_ms/size_bytes`（schema 随版本迁移一次，不每次读盘哈希）；watcher 与增量构建共用已装 Provider 扩展与 ignore 单点，不新增轮询/EventSource。
- **统一新鲜度账**：新增单一实现（`architecture/queries/freshness.ts` 或 `architecture/freshness.ts`），返回 `freshness = { state: fresh|stale|indexing|degraded|unknown, reason, changedFiles, pendingFiles[{ path, firstSeenMs, lastSeenMs, indexing }], oldestEditAgeMs, checkedAt }`；替换 `service.isStale` 内部逻辑，所有读查询（`symbols/explore/impact/change-context/dependencies/composition/check` 及 status/overview/evidence）统一携带，保留既有 `stale` 布尔字段兼容。
- **修正现有误判**：修复 `symbols` 未传 `workspaceId/workspaceRoot` 的 workspace 判断；非 git 项目不得用 `null === null` 判 fresh，改走 manifest 对比 / 内容漂移校验，验不了返回 `unknown/stale`。
- **活跃 Workspace 有界监听（ADR-LP-05 定版）**：按项目访问 lease 启动（有 active snapshot、未归档、架构启用；无 MCP/UI 访问后空闲 TTL 停；随项目关闭/daemon 退出释放）；mac/win 单递归 `fs.watch` + 有界 symlink 流，Linux 按目录 inotify + 上限与降级提示；过滤到已装 Provider 扩展名并复用索引 ignore 规则；scope 配置（`.gitignore`/项目配置）变化强制全量对账；`size/mtime` 与已索引元数据一致的事件忽略（防 Windows 读访问噪声）；目录删除/根消失走全量对账或停监听。
- **Scheduler 改造（待处理台账）**：`ArchitectureAutoIndexScheduler` 合并 hook 与 watcher 事件；pending 在同步开始不清、成功提交后仅移除 `lastSeen <= buildStarted` 的文件，同步中到达的编辑留给下一轮，失败保留；带 `indexing` 位；小批次允许 300ms 快窗（受 `autoIndex.delayMs` 约束），大批次维持原 debounce + maxWait。构建失败/锁竞争指数退避，连续失败达到阈值（5 次）后**明确降级**（`degraded` 原因可见、停止自动同步），有界恢复要等一次完整对账成功。
- **查询期漂移校验**：对响应中实际引用的文件按 snapshot 记录做 stat/hash 校验（有界预算：如 ≤50 文件 / 4MB / 200ms；超预算标 unchecked）；drifted 文件的源码切片不返回错误行号（整文件当前源码或省略并提示直接 Read）；用作非 git/监听不可用时的兜底。前端只展示新鲜度状态与刷新入口，不新增轮询。
- **MCP 呈现**：结果引用到 pending/changed 文件时顶部 `⚠️` banner 点名文件（含编辑时长、pending/indexing、建议直接读文件）；未被引用的 pending 文件放 footer；watcher 降级/恢复中输出全索引告警。结构化 `freshness` 同时保留在 JSON 摘要中。
- **验收/测试**：hook 编辑 pending 生命周期、watcher 事件与快速/大批量 debounce、同步中编辑保留、失败升级降级与恢复、scope 变化全量对账、非 git/workspace 正确性、查询期 drift 校验（stat 快路径/哈希/预算/省略源码）、MCP banner/footer、Web stale 展示。

**5.2 LP-44 CI 门禁（P0）**

- 扩 `.github/workflows/wai-ci.yml`：根 `tsc -b` + 各包/web `tsc --noEmit`；跑全部 `architecture-*.test.ts`、CLI architecture tests、核心 Provider 包测试；`check-licenses`、`privacy-scan --staged`、`architecture-cleanup-guard`；`pack-weave --skip-build` dry-run 并断言主包不含 Provider/语言依赖。
- Provider release dry-run 覆盖 provider、公共库（core/SDK）、平台 optional 包；PR 只跑变更相关包，main/定时全量；补齐 `platform-optional` 类型校验（`os`/`cpu`、精确版本 pin、无 install/postinstall、NOTICE/许可、大小/文件数）。
- 平台 install-smoke 矩阵（与 LP-41 共用脚本）在 ubuntu/windows/macos 跑：空 npm cache + 不可达 registry 的离线安装、缺失可选平台包降级、升级/回滚、checksum/许可/缺 tarball 失败不污染旧 prefix。
- bench：PR 先跑硬不变量（无 OOM/孤儿进程、snapshot ready、resolved 目标存在、增量成本异常斜率）；相对耗时/RSS 门禁按 LP-04 基线获批后在固定 runner 阻断，普通 PR 可先 advisory；加 concurrency cancel 与分支保护必需检查。

**5.3 LP-41 分发 / 离线闭包 / 平台矩阵（P1）**

- `release-provider.mjs` 支持 `platform-optional` 包类型与统一发布矩阵（由 package.json 枚举，不手写硬编码清单）。
- 新增离线 bundle 生成器（如 `scripts/wai-offline-bundle.mjs`）：输出 Provider + `@weavecode/*` 闭包 + 平台 optional + 公共 npm 依赖闭包（typescript/pyright/tree-sitter-wasms 等）+ `lock.json` v2（每个包 name/version/path/sha256/integrity/license/platform/optional）+ NOTICE/许可清单；生成时全量内容/许可/checksum 检查。
- CLI `providers install --offline` 升级：lock v2 强制 sha256/integrity；预检包名/平台/许可/tarball；临时 staging prefix 安装（本地 tarball 解析依赖，`--offline --ignore-scripts`）→ `validateProviderPackage` → 原子替换正式 prefix，保留备份供失败回滚；缺可选平台包诚实降级并给诊断，缺必需包预检失败不动旧安装；安装互斥 + 完成后刷新 discovery。
- 平台 smoke 同 LP-44；先在 TS + Python/Go tree-sitter + 本平台 native 包上闭环，再扩语言；WSL 等 CI 难覆盖项列为发布前手工矩阵项，不假装 CI 覆盖。

**5.4 LP-45 静态跨文件解析（新增，P1）与 LP-42 受管 LSP（P2，改范围）**

- **新增 LP-45（参考 CodeGraph 语言解析路线，不照搬其单文件大分支）**：根治前提 = 语言知识绝不回灌 server，也不把特例塞进现有 `syntax-call-resolver` 打补丁：Provider 输出/声明解析事实（module/import/package/namespace/include 路径、文件/符号作用域、接收者声明类型/容器、继承/实现、静态读取 `go.mod`/`Cargo.toml`/`tsconfig`/compile_commands 等配置），通用 resolver 只做作用域候选、优先级、证据与 `resolution_status` 裁决；协议扩展沿用可选能力/fail-closed，禁止 server 按语言分支。解析走批量索引 + 候选表/索引（qualified name、module、container、supertype），不在查询路径全表扫名；增量只失效 `definition_deltas` 影响的 consumer，复用既有 query worker/缓存预算。以 CodeGraph 同仓同场景做静态覆盖/误报漏报真值评测与性能基线（查询延迟/增量成本），边际收益不足时不强追。**不依赖 LSP/编译器/语言 SDK。**
- **LP-42 改范围为可选语义增强**：保留系统 PATH 优先；manifest 增加受管外部工具声明（版本、license/notice、按平台/架构的源 URL、sha256、archive、bin、verifyArgs），新增通用外部工具管理器（校验、安全解压、版本探测、账本、原子安装/回滚）；CLI/API/Web 仅显式授权安装（ConfirmDialog 展示源/版本/许可/校验和；离线条目本地归档校验；运行期零下载；project token 拒绝）；诊断区分 `external-bin-missing` / `runtime-environment-missing` / `build-metadata-missing` / `dependencies-unresolved`；缺工具降级且不影响 tree-sitter 基础索引；补齐 `jdtls` 参数/workspace 或明确不可用。首期试点工具为 rust-analyzer（gopls 官方 release 无预编译资产/checksum，不伪造声明），native sidecar 不做（X-2 ADR 已定运行时观测默认关闭）；jdtls 因通用 LSP 适配器尚不提供按 workspace 的 `-data` 参数，已标 deprecated 并在 README 明确不可用、推荐 tree-sitter-java。

**建议实施顺序**：LP-44 最小门禁先接 → LP-43 → LP-41 → LP-45（按真值集驱动，优先级高于受管 LSP）→ LP-42 可选试点。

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
| 2026-12-25 | Wave 5 / LP-43 | 已落地（`165dddcb`）：`freshness.ts` 统一新鲜度账 + 查询期引用文件 stat/hash 校验（有界预算）；有界 `fs.watch`（win/mac 单递归、Linux 按目录+上限）；pending 台账与自适应 debounce、失败退避/降级；MCP `⚠️` banner/footer；非 git manifest 对账与 workspace 参数修复；auto-index 3 + freshness 4 + M1 16 + providers 15 + cleanup guard 7 例通过 |
| 2026-12-25 | Wave 5 / LP-44 | 部分落地：`wai-ci.yml` 扩架构测试 glob、Provider TS 测试、各包 tsc、SDK/Python/Go/Rust provider release dry-run、并发取消；平台 `install-smoke`、bench 相对门禁与主包 pack 检查随 LP-41/LP-04 后续接入（TS provider dry-run 受 `workspace:^` 发布整形阻塞，归 LP-41 修） |
| 2026-12-26 | Wave 5 / LP-41 + LP-44 | LP-41 已落地：离线 bundle 生成器（本地闭包 + 外部依赖闭包 + lock v2 + NOTICE）、CLI lock v2 校验/平台过滤/staging 原子安装与既有 prefix 保留、`release-provider` workspace 范围整形与 platform-optional、TS provider dry-run 恢复；LP-44 补三平台 `install-smoke`（`scripts/wai-install-smoke.mjs`），真实空 cache/不可达 registry 离线安装与重复安装通过；补 `bench-smoke` 硬不变量，并接入 `pack-weave.test.mjs`（含主包 package.json 禁 Provider/typescript 断言）到 CI。剩余：bench 相对阈值门禁（待 LP-04 基线） |
| 2026-12-26 | Wave 5 / LP-45 | 基础层落地：tree-sitter core 新增 `moduleInfo` / `extractImportBindingsFromSource` 源级事实 hook（native 与 WASM 路径统一后处理 metadata，不强制退化 WASM）；Python/Go/Rust/Java/C#/C/C++ Provider 产出模块路径、import 绑定与局部声明类型提示（module metadata `localBindings`），静态读 `go.mod` / `Cargo.toml` / `compile_commands.json`，不调用 LSP/编译器/SDK；server 新增通用 `resolveModuleReferences`（模块前缀索引 + 符号缓存 + namespace/wildcard/named/局部类型绑定，不写语言分支），import 与 calls/instantiates 仅升 `partially-resolved` + 证据，保留置信度分级；新增 `architecture-static-resolution.test.ts` 覆盖七语言解析、局部实例方法调用与未导入调用保持 unresolved，`architecture-language-providers` 增加 Python 别名/相对包导入断言；根 tsc、server tsc、language/static/providers/M1 测试通过。剩余：继承/作用域细化、跨语言/同仓真值集对比与性能基线 |
| 2026-12-26 | Wave 5 / LP-42 | 基础层 + 显式安装/卸载/升级入口落地：core 增加受管外部工具声明类型（version/license/notice/archive/bin/verifyArgs + 按平台架构的 url/sha256/sizeBytes）、构建元数据需求 `requires.buildMetadata` 与诊断 `managedTools`（含 installedVersion）；新增 `providers/managed-tools.ts`（声明校验、zip/tar.gz 安全解压防穿越/符号链接/炸弹、sha256 校验、显式下载开关、verifyArgs 版本探测、账本 `data/architecture/tools/ledger.json` 含 installDir 与旧版本目录清理、staging 原子安装与失败回滚、卸载）；manifest 验证与 LSP launch 接入 PATH 优先 + 受管工具回落，受管工具缺失降级可见（degraded）且 runtime 跳过无 launch 的 LSP 候选；诊断代码收敛为 `external-bin-missing` / `dependencies-unresolved` / `runtime-environment-missing` / `build-metadata-missing`（`missingBuildMetadata` 按项目根检查，query providers 合并显示、runtime 必需缺失时跳过候选，clangd/gopls/rust-analyzer 声明 optional 构建元数据）；入口：CLI `install-tool` / `remove-tool`、server `POST /providers/tools/{install,uninstall}`（本地凭证闸，project token 403）、Web Provider 卡片受管工具状态/许可/sha、升级/卸载按钮与 `ConfirmDialog` 显式授权；验证：managed-tools 5 例（含受管升级清理、project token 403、build metadata）、CLI 7 例、providers 15 例、根/server/web/cli tsc 通过。**gopls 核实**：golang/tools 最新 releases（v0.18–v0.25）assets=0，官方分发为 `go install golang.org/x/tools/gopls@vX`（需 Go 工具链），无官方预编译二进制与 checksum，不伪造 managed 声明；改用有官方 release assets+sha256 digest 的 rust-analyzer 作为首个真实受管工具试点：manager 补单文件 `.gz` 解压，`weave-provider-rust-analyzer` manifest 声明六平台（win32/linux/darwin × x64/arm64）URL/sha256/sizeBytes/archive/bin/verifyArgs 与 MIT OR Apache-2.0 许可，PATH 优先仍生效。真实下载 smoke 已在 ClashMi 系统代理下完成（rust-analyzer 2026-12-21，18.3MB，sha256/sizeBytes 校验 + zip 解包 + `--version` 探测输出 0.3.3162 + 卸载，约 49s）；manager 补环境变量/Windows 注册表系统代理检测与 curl 下载回落（Node fetch 不读 Windows 系统代理）。CLI 补受管工具升级路径与真实 Prefix 下 install-tool→list→remove-tool 端到端 smoke；剩余：bench 相对阈值门禁（待 LP-04 固定 runner 基线） |
| 2026-12-26 | Wave 5 / LP-45 基线 | 新增 `scripts/wai-static-eval.mjs`（7 语言真值集 + 完整/增量计时）：本机 Windows x64 首次基线 22 文件 / 7 语言，期望正例 16（含构造/类引用）、期望负例 3；真值 16 TP / 0 FN / 0 FP（precision 1 / recall 1），负例 3/3 保持 unresolved，call 边 19 中 16 partially-resolved（84.2%），full ~2.9s、incremental ~1.2s（仅 7 文件重解析 / 10 文件复用）。managed-tools 6 例与 manifest 校验通过；rust-analyzer 真实下载 smoke 后续已在 ClashMi 系统代理下完成 |
| 2026-12-26 | Wave 5 / LP-44 收尾 | `wai-ci.yml` 接入 `wai-static-eval.mjs` 真值/性能门禁（precision/recall=1、负例全匹配、resolvedRate≥0.8、耗时正数）；bench-smoke 增同跑相对不变量（no-change/one-file 增量耗时 < full、RSS <2GiB）；`wai-bench-diff.mjs` 补 `--current/--advisory` 与 CLI 测试（9 例通过），CI 在 `scripts/wai-bench-baseline.json` 存在时以 `--percent 50 --advisory` 对比提示，固定 runner 基线（LP-04）获批后去 advisory 阻断。剩余仅 LP-04 基线 JSON 入库与阈值收紧 |
| 2026-12-27 | Wave 5 / 收尾 | LP-44 发布检查补齐：release dry-run 改由 package.json 枚举（25 个 provider/公共库），platform-optional 由 wai-native 四平台构建后 dry-run，native 包显式 `packageType: platform-optional`；install-smoke 补 Go、本平台 native 包、失败不污染旧 prefix、缺可选平台包降级；jdtls 标 deprecated 并明确不可用（建议 tree-sitter-java）；架构工具 check 补 `--base/--require-fresh/--reindex`、freshness 全量对账、scope 下推与例外输出。剩余：LP-04 固定 runner 基线与仓库分支保护（人工）；LP-45 深化/同仓对比与 M6 CodeGraph 替换评估延后至 Wave 5 收尾后 |
| 2026-12-27 | Wave 5 / LP-45 深化 | 继承/作用域细化：`localBindings` 带声明行号（Python/Rust/Java/C#/C++），resolver 按调用边 from 符号行段与调用行选作用域绑定（消除同名局部变量跨函数串线），并支持 `typeHierarchy` 基类/接口/impl 继承链上的成员解析（Python/Java/C#/C++/Rust Provider 产出，通用 resolver 不写语言分支）；Java/C++ 补局部变量绑定；tree-sitter core 与 Rust native 提取调用时合并 `object.name`（Java 实例调用得到接收者）；静态真值集扩至 26 文件/22 正例，precision/recall=1、negatives 3/3、resolvedRate 86.2%；新增继承/作用域断言，native 与 `WEAVE_WAI_NATIVE_DISABLED=1` WASM 两路径通过 |
| 2026-12-27 | M6 / 切换完成 | `buildStaticImpact` 修符号输入只查首 5000 符号的漏查、轻量边加载与服务端 evidence join 跳过（service.ts 9.2s→3.4s）；CLI 增加 `weave arch explore/impact/change-context`；同仓对比与低内存基准、差异/回退/清理清单落 replacement §7；M6-01..07/08 全部完成，已删除 weave `.codegraph/`、移除全局与项目本地 MCP 配置（CLI 包保留以便回退） |
