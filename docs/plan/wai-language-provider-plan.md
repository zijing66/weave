# WAI 多语言语言解析 Provider 独立计划

> 状态：实施中（2026-12-24：P3-01/P3-02/P3-03/P3-04/P3-05 与 P3-07 基准已落地：Provider 协议 v2 状态化工作区、自适应批次、TS Program + SourceFile 复用与冷进程 scoped Program、并发发现、存储快照别名/低写放大增量合并、只读查询 worker 池 + FTS trigram 符号检索、WAL 被动 checkpoint；P3-06 Rust native kernel 已落地（常驻 NDJSON 子进程 + 四平台包 + GitHub Actions 矩阵 + WASM 自动回退）；见 docs/ARCHITECTURE-DETAIL.md §36）
> 输入：`WAI-Architecture-Design-0c62836dfb0c47fa.md`（§11–18、§46–55、§56–69）与当前仓库实现审计。
> 定位：WAI 主计划之外的多语言解析子计划，不改写既有里程碑；与 `WAI-Implementation-Plan.md` §13 的 Tree-sitter/通用 AST 回退触发条件衔接；涉及 core/schema/协议/生命周期改造须经 LP-0 立项门禁与主计划/ADR 登记。
> 原则：Static-first、Provider-first、Workspace-isolated、Evidence-driven、No implicit execution、Rebuildable projection、Cross-platform。
> 评审修订要点：补齐 Clean Up 清单（LP-C01–C13）与可机检 Clean Version；明确 syntax 不得跨文件 resolved；定义符号身份/证据合并/权威关系表；单一 schema v8 迁移规格；LP-1 试点 opt-in + 优先级 guard；detect/verify 分离；缓存/指纹完整输入；离线传递依赖闭包；测试/基准/CI 门禁与阶段依赖修正。

---

## 0. 结论摘要

1. **先修平台地基，再批量接语言**。当前真正的阻塞不是语法包不够，而是：
   - 多语言 manifest 路由被 `pipeline.ts` 的 `manifest.languages.length === 1` 限制卡死；
   - `normalizer.ts` 为空壳，缺少跨 Provider 合并、证据保留和来源（`ast/lsp/scip/compiler`）区分；
   - 缓存键 `workspaceContextHash` 固定为 `'baseline'`，`configHash` 不含 Provider 配置/外部工具版本；
   - Provider 每次构建新建并关闭进程，全局调度器 `defaultProviderScheduler` 跨项目/Workspace 串行；
   - `WriteQueue` 未被 pipeline 使用，多 Workspace 并发写入缺少统一写入口；
   - 安装 Provider 的 npm 调用尚未统一禁用生命周期脚本，制品 checksum/许可/离线安装未闭环；
   - LSP 只产出 symbols + 有限 references，不产出 imports/extends/implements/calls/instantiates。
2. **通用 tree-sitter 基线采用「公共核心包 + 每语言薄 Provider 包」**，不把所有 grammar 塞进一个巨包，也不放进 core/server 主包。
3. **运行时 WASM-first**：使用 `web-tree-sitter` + 固定版本 `.wasm` grammar，跨平台无原生编译；native kernel 仅作为后续经基准和 ADR 证明必要的可选加速器。
4. **语法不等于语义**：tree-sitter 只能产出语法事实和候选关系；跨文件 `resolved` 的 calls/references/extends/implements/instantiates 必须来自语义 Provider（Compiler/LSP/SCIP），并保留 `resolutionStatus`、`confidence`、`origin`、`analysisLevel` 与 Evidence；syntax Provider 不得产跨文件 resolved。
5. **先做 2 个试点语言验证引擎，再按语言准入流程扩展**：Python、Go 为首批，随后 Java、C#、Rust、C、C++ 等；TS/JS 先用于引擎对照，不取代现有 TypeScript 语义 Provider。
6. **CodeGraph 源码**：MIT 许可允许参考与选择性移植，但本计划推荐**借鉴设计与方法论，重写 WAI 自己的最小核心**；不整仓 fork、不接 CodeGraph 运行时/数据库、不复制其核心抽取器。
7. **最终交付必须是干净版本，不是在新层旁边长期保留旧路径**：
   - 替换 Provider/路由/归一化/缓存/生命周期时，同步删除旧分支、旧协议壳、空壳模块、未接线适配器、错误测试和陈旧文档；
   - 临时兼容只允许按迁移计划存在，必须登记清理项、兼容窗口和删除条件；影响已发布功能正确性的平行实现不得留到下一里程碑；仅不影响正确性的清理项可经批准延期（owner/到期版本/发布清单可见），旧路径残留/数据可信项不得延期；
   - 清理范围见 §2.4，Clean Version 验收见 §8.1；不满足清理门禁不得进入规模化语言扩展。
8. **立项门禁（与主计划 §13 对齐）**：现有 Go/Rust/Java/C#/C++ LSP manifest 包与 Python pyright 包覆盖能力先复现能力矩阵，证明“多语言 L1 缺口/外部工具依赖”触发条件已满足；本计划涉及 core/server/schema/协议/生命周期的前置改造需单独登记到 `WAI-Implementation-Plan.md` / ADR 并由用户批准后再开工（LP-0 门禁）；可推迟项（daemon 级共享池、native sidecar、WSL 跨边界、SCIP、协议 v2）只在数据证明后启动。

---

## 1. 目标与非目标

### 1.1 目标

- 建立可扩展的 Provider 平台，使新增语言/Provider 不需要改 core/server 的语言分支。
- 提供所有受支持语言的 L1 Syntax 基线（符号、声明、容器、import/export、基础关系、诊断、文件指标）。
- 在环境允许时叠加 L2 Static Semantic（TS Compiler、Pyright、LSP、SCIP 等），环境缺失时如实降级，不阻断 L1。
- 统一符号/关系/证据模型，支持多 Provider 证据合并、冲突保留、来源追踪和增量重建。
- 明确性能模型、缓存/失效规则、并发限制、资源治理和大仓库基准。
- 明确多平台（Windows/WSL/macOS/Linux，x64/arm64）npm/WASM/可选 native/外部二进制的打包、安装、校验、离线与升级策略。
- 新语言接入流程脚本化、门禁化、可维护，支持实验性/稳定/退役状态。

### 1.2 非目标（本独立计划不做）

- 不从零实现所有语言 AST、词法分析器、类型检查器或编译器。
- 不新建独立 WAI Daemon、Project 身份、MCP Registry、文件 watcher 或第二套图数据库。
- 不隐式安装依赖、执行项目构建/测试/启动脚本或运行目标项目。
- 不把语法同名猜测标成跨文件 `resolved` 语义关系。
- 不把 AI 推断自动升级为 approved 架构事实或强制规则。
- 不在没有基准和 ADR 的情况下把 native kernel 设为默认路径。
- 不在对比门槛通过前移除 `.codegraph` 索引或 MCP 配置。

---

## 2. 当前实现基线与关键缺口

### 2.1 已有基础

| 领域 | 现状 | 文件位置 |
|---|---|---|
| 协议/类型 | protocol v1；9 个 feature；7 个可上报 relation；manifest 内嵌 `package.json` | `packages/weave-core/src/architecture/provider.ts`、`model.ts` |
| SDK | `runProviderServer`、NDJSON JSON-RPC、`initialize/detect/analyze/cancel/shutdown`、稳定符号键、安全读取 | `packages/weave-provider-sdk/src/index.ts` |
| Provider 发现/校验 | 专用 prefix > extraPaths > 全局同级 > `npm root -g`；manifest 安全校验；外部二进制探测 | `packages/weave-server/src/daemon/architecture/providers/{discovery,manifest}.ts` |
| Host/运行时 | 子进程隔离、env allowlist、cwd=workspace、超时/取消、lease 账本；LSP Content-Length framing | `providers/{provider-host,runtime,lsp-adapter,lease-ledger}.ts` |
| 流水线 | 文件发现、blobHash 增量、analysis_cache、快照原子发布、GraphPatch/SSE | `architecture/index/{discover,pipeline}.ts`、`persistence/*` |
| 现有 Provider | TypeScript Compiler API、Python regex basic、Pyright LSP、gopls/rust-analyzer/csharp-ls/jdtls/clangd manifest LSP | `packages/weave-provider-*` |
| 发布/安装 | 独立 npm 包、独立 semver、`release-provider.mjs`、`weave arch providers install` | `scripts/release-provider.mjs`、`packages/weave-cli/src/commands/architecture/install.ts` |

### 2.2 P0 缺口（必须优先解决）

1. **多语言 Provider 路由被卡死**
   - `index/pipeline.ts` 只对 `manifest.languages.length === 1` 构建扩展名→语言映射；
   - `index/discover.ts` 的 `LANGUAGE_BY_EXT` 硬编码 `.ts/.tsx/.js/.py/.json`；
   - 结果：多语言 manifest（如 tree-sitter 通用 Provider）对 `.go/.rs/.java` 等文件得到 `language=null`，根本无法选中 Provider。

2. **来源、能力、归一化失真**
   - `providers/normalizer.ts` 只是 `validateProviderFileResult` 的 re-export；
   - `pipeline.ts` 按 manifest 的 `analysisLevel` 推 `origin`（`static-semantic`→`compiler`），LSP/SCIP 的 `lsp/scip` 来源永不写入；
   - `snapshot-store.ts` 把符号 `resolution_status` 硬编码为 `resolved`，把 `resolution` 机械映射为固定 confidence（resolved=1 / external=0.9 / 其他=0.4）；
   - `ProviderEdge`/`ProviderSymbol` 无法携带每边实际 `origin`、`analysisLevel`、`confidence`、candidates/metadata；
   - `provider-host.ts` 虽接收 `identityQuality`，但未校验，和 schema CHECK 不一致；
   - `provider_symbol_id` 恒为 NULL，`container` 不落库。

3. **关系集合多处漂移**
   - `weave-core` 的 `PROVIDER_RELATION_NAMES`、`EDGE_RELATIONS`、`provider-host.ts` 白名单、`schema.ts` CHECK 各维护一份且宽度不一致；
   - `contains` 不在 Provider/DB 关系中；设计文档的 `injects/registers/reflects/subscribes/publishes/generates/tests` 也不在 Provider 白名单内。

4. **缓存与 Workspace 隔离**
   - `pipeline.ts` 调用 `analysisCacheKey` 时传 `workspaceContextHash: 'baseline'`；
   - `projectContextHash` 只含 tsconfig aliases；
   - `configHash` 不含 Provider 设置、LSP 参数/初始化选项、外部工具实际版本；
   - `manifest.ts` 强制 `workspaceIsolation === true`，而非根据实际能力核验。

5. **调度/生命周期**
   - `provider-scheduler.ts` 是全局单一 FIFO 串行队列，所有 Provider/项目/Workspace 排队；
   - `pipeline.ts` 每次构建新建 `ProviderRuntime`，结束时 `runtime.close()` 杀掉所有 Provider/LSP 进程；
   - `runtime.analyze` 没有把 `deleted`/`reset` 稳定传给 Provider；
   - `workspaceFiles` 每批全量发送，大仓库可能撞 8MiB 消息上限；
   - Provider 子进程无受控 `nodeArgs` 白名单（WASM 需要 `--liftoff-only` 规避 V8 turboshaft OOM）；
   - 取消超时后不一定杀进程/回收子进程树，`WriteQueue` 未接入 pipeline。

6. **安装与供应链**
   - `installProvider` 的 `npm install --prefix` 未带 `--ignore-scripts`；
   - `ProviderDiagnostic.checksum` 恒为 null；
   - `release-provider.mjs` 未跑依赖许可/包内容/制品 hash 检查；
   - 外部二进制只有 `bin/reason/optional`，无来源/版本/checksum/license/授权状态；
   - 无离线安装闭包与平台包选择机制；无 WSL 路径/进程抽象。

### 2.3 P1 缺口

- 能力模型是扁平 `features[] + 3 boolean`，无设计文档 §13 的 per-capability `ProviderCapabilityDescriptor`（等级、环境要求、是否需项目执行/构建、增量、隔离）。
- `detect()` 返回能力未与 manifest 合并成“有效能力”，coverage/路由/UI 仍以 discovery 状态为准。
- LSP Adapter 只做 `documentSymbol` + 前 30 个符号 `references`，无 definition/implementation/callHierarchy/typeHierarchy/workspaceSymbol 语义边；不产 imports/extends/implements/calls/instantiates。
- `scip-adapter.ts` 存在但未接入任何 pipeline/runtime 路径。
- `runtime.ts` 的 `activeProviderForLanguage` 按 provider id 字典序选第一个，无用户偏好、优先级或语法/语义分层。
- 没有 tree-sitter 通用 Provider；`builtin-basic` 是 TS/JS 正则兜底。
- 无 per-provider 超时/并发/内存/资源限制配置，无可观测资源指标与缓存命中指标。

### 2.4 现有不合理架构、冗余逻辑与清理清单（Cleanup Register）

清理不是“以后重构”的备注，而是本计划每个阶段的硬交付。原则：

- **替换不是叠加**：新 Provider/路由/缓存/生命周期落地时，旧路径必须在同一里程碑内删除或降级为明确的兼容适配器，不能长期双轨；
- **删掉不如不存在的抽象**：空壳模块、未被引用的 adapter/queue、重复枚举、重复校验、临时 fallback 必须有 owner 和删除条件；
- **不保留错误行为的测试**：断言当前 bug 的测试要随修复改写；不保留只为旧路径续命的 fixture；
- **文档同步**：`WAI-Implementation-Plan.md` / `docs/ARCHITECTURE-DETAIL.md` / `docs/DECISIONS.md` / `docs/plan/wai-codegraph-replacement.md` / Provider README 随清理同步，避免多份规则竞争。

| 编号 | 清理项 | 现状/位置 | 处置与完成判据 | 阶段 |
|---|---|---|---|---|
| LP-C01 | 单一枚举/模型源 | `weave-core/src/architecture/{provider,model}.ts`、`providers/provider-host.ts`、`persistence/schema.ts`、SDK、builtin 各自维护 feature/relation/level/identity 列表 | core 为唯一权威；schema CHECK/host 校验/SDK 类型/文档同步派生或生成校验；删除重复硬编码数组；新增枚举漂移测试 | LP-0 |
| LP-C02 | 移除硬编码语言路由 | `index/discover.ts` 的 `LANGUAGE_BY_EXT`、`index/pipeline.ts` 的 `languages.length===1`、builtin 特权分支、硬编码 `MIN_PROVIDER_INSTALL_COMMAND` | 路由完全由 manifest 的 `languages`/`extensionsByLanguage`/候选优先级驱动；删除 server 内语言名/扩展名特判；缺 Provider 的安装命令按语言/Provider 元数据生成；测试覆盖多语言 manifest、`.h` 多候选和未知扩展 | LP-2 |
| LP-C03 | 归一化/校验收口 | `providers/normalizer.ts` 仅 re-export；`provider-host.ts` 只做单文件校验；`snapshot-store.ts` 内联硬编码 origin/confidence/resolution；`container`/`provider_symbol_id` 丢失 | 写实独立 normalizer（输入校验、符号/边归一、多来源 evidence 合并、冲突记录），移除 `snapshot-store` 硬编码；`identityQuality` 白名单校验；`provider_symbol_id`/`parent_symbol_key`/`metadata` 落库；删除重复校验实现 | LP-0/LP-2 |
| LP-C04 | 未接线/空壳模块清理 | `providers/scip-adapter.ts` 未被 pipeline/runtime 引用；`persistence/writer.ts` 的 `WriteQueue` 未被 pipeline 使用；`providers/dev-watch.ts` 已由 `service.ts:30,168` 接线 | **决议：** `dev-watch` 保留并在 LP-2 补生产接线/开关回归测试；`WriteQueue` 在 LP-2 改为项目级写调度器并接入 pipeline；`scip-adapter` 不作为通用 Provider 接入，LP-3 只允许经显式离线导入命令接线，若 LP-3 不排期则在 Clean Version 前删除模块/公共导出/单测并从覆盖度声明移除，不允许悬空导出 | LP-0/LP-2/LP-3 |
| LP-C05 | 生命周期/调度去临时实现 | `provider-scheduler.ts` 全局单例 FIFO；`runtime.ts` 每次构建起新建 host、`close()` 全杀；`detect`/provider 失败标记整 Provider 跳过 | 服务级并发控制与优先级队列；daemon 级 Provider 池 + workspace lease + 空闲 TTL；失败只使当前能力/文件降级而非永久跳过；删除全局单例和每 build 冷启动路径；定义健康状态机/退避/lease PID 复用防护并补崩溃/取消/重启测试 | LP-2 |
| LP-C06 | 缓存键与上下文清理 | `pipeline.ts` 传 `workspaceContextHash: 'baseline'`；`projectContextHash` 只含 tsconfig；`configHash` 不含 Provider 配置/工具版本；`manifest.ts` 的入口指纹只扫 `.js/.mjs/.cjs/.json`，不含 `.wasm`/公共 core 版本；`providerSetHashOf` 不含 manifest 选项/LSP args | 统一缓存键构造函数；`ValidatedProvider.fingerprint` 纳入 Provider 包内容（含 `.wasm` sha256、grammar id/version/ABI/preParseVersion、NOTICE 元数据、公共 core 版本）+ 有效配置/选项 + LSP args/initOptions + 外部工具实际版本；`providerSetHashOf`/`architectureConfigHash` 纳入 `settings.providers`；真实 workspace 上下文哈希、项目配置文件摘要、结果 payload 版本入键；删除固定字面量和重复 hash 逻辑；逐因子失效测试 | LP-0/LP-1/LP-2 |
| LP-C07 | Provider 包与协议壳清理 | `weave-provider-python` 自行实现协议壳 + 手写 regex；`weave-provider-template` 与 SDK 协议重复；`jdtls` 空 args 实际不可运行；manifest-only LSP 包半成品状态不一 | 统一用 Provider SDK；`python-basic` 在新 tree-sitter Python 到位后退役或仅保留显式实验兜底（不进入默认路由/覆盖度）；`jdtls` 合并为一个工作项：支持工作区缓存参数则修复并验收，否则标不可用/移除；所有发布包要么可用，要么明确 `experimental/incompatible` 并给缺失依赖原因；`template` 只保留一种协议实现 | LP-1/LP-2/LP-3 |
| LP-C08 | 冗余 API/路由/前端数据镜像 | Provider 诊断/覆盖度/状态多处字段重复；触发 provider 变更的 UI/查询若存在平行状态缓存 | 以服务端有效能力/诊断为准，前端不拼第二套判断；删除重复 selector/mirror/死路由/死响应字段；更新 Provider 面板测试；未启用能力在 `ProviderDiagnostic`/coverage JSON 有明确字段并测试 | LP-2 |
| LP-C09 | 测试/文档/兼容债务清理 | 旧测试断言当前错误行为；文档中“已支持”与实际包不一致；迁移期双读开关无删除点 | **已登记待处置测试：** `architecture-providers.test.ts:766-789`（失败的 Provider 回落 builtin-basic）、`architecture-m4.test.ts:294-299`（崩溃 Provider 下仍含 builtin-basic evidence）、`architecture-providers.test.ts:702`（devWatch）；逐条按 §3.4 失败矩阵保留/改写/删除并登记目标断言。随每个替换点更新测试与文档；双读/toggle 登记 removal condition 并在同阶段验收前删除；Clean Version 验收检查无 TODO 型清理债务遗留 | 各阶段末 |
| LP-C10 | 临时实验路径清理 | `builtin-basic` 早期试验性 TS/JS 正则兜底与新 tree-sitter/TS Provider 并行时的旧分支；本计划产生的任何 feature flag/临时目录/临时脚本 | 明确唯一默认路径；`builtin-basic` 仅作为 manifest 化、可停用的 syntax fallback；实验代码不得进入推荐安装/覆盖统计；最终版本无“临时”“TODO 兼容”生产分支 | LP-3/LP-5 |
| LP-C11 | 清理守卫与 CI 承接 | 当前仓库无 vitest/tsc/privacy-scan CI，仅有 `licenses.yml`/`screen-capture.yml`；无静态守卫防止枚举漂移/语言名硬编码/未引用导出 | 新增 `architecture-cleanup-guard` 测试（详见 §8.2）并接入 CI；新增 CI job：typecheck、vitest、privacy-scan、release-provider dry-run、平台安装 smoke；LP-C01–C10 每项映射到守卫测试/命令与失败条件 | LP-0/LP-4 |
| LP-C12 | 隐藏调试/校验旁路清理 | `provider-host.ts:93-95` 的 `WEAVE_PROVIDER_INSPECT` 可注入任意 `--inspect`，绕过 `nodeArgs` 白名单；`validateProviderFileResult` 静默过滤非法边/符号不产诊断；`batch-framing.ts:73-76` 超长 `Content-Length` 帧直接 return 不清缓冲；`release-provider.mjs` 与 `semver-range.ts` 重复 manifest/semver 校验 | 移除 `WEAVE_PROVIDER_INSPECT` 或纳入受控白名单；非法结果产生诊断+partial；超长帧清空缓冲并断开/重启；复用同一 manifest/semver 校验实现并删除重复代码 | LP-2/LP-4 |
| LP-C13 | 空实现/死方法/前端副本清理 | `service.ts:390-397` `lazyMaybe` 空实现仍被 query-ops/workspaces 调用；`lsp-adapter.ts:619-649` `definition/workspaceSymbols/didChange` 无生产调用；`discovery.ts:230-261` 硬编码 TS/JS 基线/安装命令；`workspaces/ops.ts:507` 依赖 `LANGUAGE_BY_EXT`；web `lib/api/architecture.ts` 复制 ProviderDiagnostic/coverage 类型 | `lazyMaybe` 接入真实增量逻辑或删除；LSP 死方法接入或删；coverage 由有效能力/语言分类函数驱动；workspace 语言分类改用统一函数；前端类型复用/生成并补测试 | LP-2 |

---

## 3. 目标架构

### 3.1 分析层级与 Provider 类型

延续设计文档 §11：

| 层级 | 名称 | WAI 责任 | 典型 Provider |
|---|---|---|---|
| L1 | Syntax Intelligence | 无构建、无依赖即可得 AST/声明/import/基础关系 | tree-sitter Provider（WASM）、LSP documentSymbol 降级 |
| L2 | Static Semantic | 定义/引用/类型/调用/继承/实现；允许缺配置降级 | TypeScript Compiler、Pyright、LSP、SCIP |
| L3 | Build-aware | 宏展开/条件编译/构建图/生成代码；显式授权 | 专用 Build Provider（后续） |
| L4 | Runtime Evidence | 实际调用/反射/DI/插件运行行为 | 独立 Runtime Evidence 通道（不混入静态） |

Provider 角色分为：`syntax`（tree-sitter / 轻量解析）、`semantic`（compiler/LSP/SCIP）、`build`、`runtime`。角色影响路由和合并，但最终以实际 `detect/analyze` 返回的 `analysisLevel` 为准。

### 3.2 统一关系、符号身份与 Evidence 模型

1. **单一来源**：`weave-core/src/architecture/{provider,model}.ts` 提供 feature、relation、analysisLevel、origin、identityQuality、resolution 的唯一枚举；host 白名单、schema CHECK、SDK、builtin/basic、文档均从该来源派生或通过生成/校验测试对齐。当前 `model.ts` 的 `EDGE_RELATIONS` 漏了已使用的 `instantiates`，必须修正；`PROVIDER_RELATION_NAMES` 与 host 白名单不得再各自维护子集。
2. **权威关系表（规范）**：

| relation | 类别 | 允许来源/等级 | 允许 `resolved` 条件 | 存储/展示 |
|---|---|---|---|---|
| `imports` / `exports` | structural | syntax/static-semantic/build | 目标文件/符号可证；syntax 仅文件级 resolved，符号级需语义或显式规则 | edges；文件/符号证据 |
| `contains` | structural | 所有 | 父子符号层级 | **规范事实 = `symbols.parent_symbol_key`；Graph Projection 可物化 `contains` 边，不双写为独立事实源** |
| `extends` / `implements` | semantic | static-semantic/build/runtime | 语义 Provider 解析到类型符号；syntax 只出目标名候选 unresolved/ambiguous | edges |
| `calls` / `references` / `instantiates` | semantic | static-semantic/build/runtime | 语义 Provider 解析到符号且宿主校验目标存在/版本匹配；**syntax 不得产跨文件 resolved**，可产同文件明确绑定或 unresolved/inferred 候选 | edges |
| `loads-dynamically` | structural/semantic | syntax/static-semantic/build/runtime | 静态可证目标文件/符号可 resolved；否则 external/unresolved/inferred | edges；typeOnly/动态标记 |
| `injects` / `registers` / `reflects` / `subscribes` / `publishes` / `generates` / `tests` | dynamic | semantic/build/runtime/configuration/inferred | 有语义/配置/运行时证据可 resolved；仅字符串/命名模式推断必须 `origin=inferred` 且 `resolutionStatus=unresolved/partially-resolved`，不得冒充 resolved | edges + metadata/证据 |

   - 同步修正设计文档或登记扩展理由（设计附录 A.1 未列 `contains/exports/instantiates`，`loads-dynamically` 亦需纳入表）；`contains` 不再作为 `ProviderEdge.relation` 上报，Provider 通过符号父子层级表达，由投影统一生成边；
   - schema CHECK、host 白名单、SDK 类型、文档由同一权威表派生并经 CI 漂移测试，不允许任何硬编码子集。

3. **跨 Provider 符号身份与证据合并（ADR-004 具体化）**：
   - **规范符号身份**：Provider 可继续上报自己的 `key`/`provider_symbol_id`/`identityQuality`，normalizer 生成 `canonicalSymbolKey`；首选 Provider 稳定 ID（SCIP/LSP/Compiler），否则用 `语言 | 模块/包限定 | qualifiedName | kind | 签名指纹` 归一，行/列/contentHash 不得进入规范键；重载/同名用签名/声明序号消歧并记录 `identityQuality`/候选；无法确定时保留多条并标 ambiguous，不静默合并；
   - **符号多来源**：`symbols` 保存规范符号（主来源字段 + `parent_symbol_key`/`exported`/`metadata_json`）；新增 `symbol_sources(snapshot_id, symbol_key, provider_id, provider_symbol_id, origin, analysis_level, identity_quality, identity_quality_score/evidence)` 保存各 Provider 的原始身份/证据，不丢 `container`/原始 key；
   - **边身份与多证据**：`edge_key = hash(relation | fromCanonicalKey | toCanonicalKey/ref)`（不含 Provider/origin）；新增 `edge_evidence(snapshot_id, edge_key, evidence_id, provider_id, origin, analysis_level, resolution_status, confidence, evidence_location, details_json)` 多行；`edges` 一行是合并后的主结果（按确定性规则选主：语义等级/来源优先级 → resolved > partially-resolved > ambiguous > unresolved；主结果选择须可解释；冲突保留所有 evidence 并写诊断）；
   - **替换而非覆盖**：禁止用 `INSERT OR REPLACE` 静默丢掉另一 Provider 的 evidence；写入前做唯一约束/upsert 合并；
   - **旧数据迁移**：v7 旧快照的 `file:` 合成 from 键、孤儿 resolved 边、缺 origin/evidence 的符号按 §3.6 迁移规格回填或强制重建。

4. **DTO 契约（新开发阶段单一版本）**：
   - `ProviderEdge` 增加可选：`origin`、`analysisLevel`、`resolutionStatus`、`confidence`、`candidates`、`metadata`、目标位置/范围（`toLocation/targetRange/selectionRange` 或明确引用的 unresolved target）；
   - `ProviderSymbol` 增加可选：`origin`、`analysisLevel`、`parentSymbolKey`/`container`、`metadata`、`nativeKind`、`identityQualityScore?`；
   - `ProviderFileResult` 增加实际 `analysisLevel`、grammar/tool 版本、parseErrors、`origin`、`degradedReasons`；
   - `resolution` 与 `confidence` 语义分离：前者回答“目标是否解析到具体符号”，后者只表达该关系证据强度。
5. **host 强制约束**：
   - syntax Provider 上报跨文件 `calls/references/extends/implements/instantiates` 为 `resolved` 时，host 必须降级为 unresolved/inferred 并记诊断，绝不入库为 resolved；
   - 实际 `analysisLevel` 低于 manifest 时，按实际等级写 symbols/edges/evidence；
   - `origin` 按 Provider 类型/transport 写 `ast`/`compiler`/`lsp`/`scip`/`build`/`runtime`，不再按等级猜；
   - `identityQuality` 必须属于白名单；`ProviderEdge.to` 给出目标位置但无目标符号时只能标 `partially-resolved`，宿主按目标文件/符号表匹配成功后才升级；
   - 非法字段/边/符号不得静默过滤：产生诊断并使文件 `partial/degraded`，禁止“看起来成功但丢数据”。

### 3.3 Manifest 与协议演进

- **单一协议与能力协商（新开发，不保留旧 Provider 适配路径）**：
  - 当前协议版本是唯一运行契约；所有 Provider 必须实现同一份 `capabilities`、生命周期、增量语义与 workspace manifest 接口，不维护旧 flat capabilities 回退、双协议读取或旧 Provider 兼容分支；协议不兼容时 fail-closed 并要求 Provider 同步升级。
  - `capabilityDetails`（per-feature analysisLevel/requirements/requiresProjectExecution/requiresBuildSuccess/supportsIncremental/supportsWorkspaceIsolation）、`statefulness: 'stateless'|'workspace-stateful'`、`maxConcurrentRequests`、请求预算均为明确的协议字段，不做旧格式默认推断。
  - `detect()` 返回**有效能力**（manifest ∩ initialize ∩ detect），宿主不信任 manifest 布尔值；声明与实际不一致（如 `incremental:true` 却不处理 `deleted/reset`）触发诊断/降级，测试覆盖。
  - `workspaceIsolation` 不再仅靠声明强制：宿主按实际进程/状态模型核验（每 workspace 独立宿主或可证无状态），不满足标 degraded/incompatible。
  - manifest 的 `lifecycle: 'experimental'|'stable'|'deprecated'`、`languages` + `extensionsByLanguage`、grammar 元数据、`priority`/`role`/`optionsSchema`/受控 `runtime.nodeArgs`、workspace manifest 摘要能力均作为当前契约字段定义。
- **SDK/core 依赖方向**：SDK 保持零依赖；core 类型权威通过生成协议常量/公共 protocol 包或 CI 漂移测试同步给 SDK，禁止 SDK 反向依赖 core；`release-provider.mjs` 公共依赖白名单同步维护。
- **Provider 指纹算法（唯一实现）**：
  - `providerFingerprint = sha256(规范化 manifest JSON + 发布文件清单与内容 hash（含 `.wasm`、NOTICE/许可、入口 JS）+ 运行时依赖版本（共享 core、web-tree-sitter、SDK）+ 外部工具实际版本/hash)`;
  - grammar 元数据（id/version/ABI/sha256/preParseVersion）单独进入 `providerSetHash` 与 `analysisCacheKey`，并保留 diagnostic 展示；
  - `entryFingerprint` 旧的 200 文件/2MiB/深度限制不得漏掉 `.wasm`/核心依赖，改为 manifest 声明的受控文件清单 hash（超限按清单摘要/逐文件 hash 处理）。
  - `providerSetHashOf` 纳入 manifest priority/options/role/nodeArgs；`architectureConfigHash` 纳入有效 `settings.providers`（extraPaths/extraPackages/disabled/devWatch 等）与相关配置，去掉无关的 `cache.location`。
  - 协议破坏性变更一次性同步宿主、SDK、内置 Provider、测试和发布制品，删除旧路径；旧版本明确报不兼容，不引入双读或灰度回退。
- `manifest.ts` 校验继续严格：受控命令、realpath、env allowlist、limits 钳制、外部二进制元数据校验；`release-provider.mjs` 与 `semver-range` 复用同一校验实现，不得两处漂移。
- 每个 build 由 pipeline 计算一次 workspace manifest 摘要/文件摘要并缓存，按批次复用，禁止每个 Provider/每批重复 `JSON.stringify + sha256`；大仓库需测试消息大小与序列化成本。

### 3.4 路由、优先级与降级

- **manifest 驱动路由**：移除 `languages.length === 1` 限制与 `LANGUAGE_BY_EXT` 硬编码；扩展名→语言/Provider 候选从所有 validated manifest 推导。**语言分类唯一来源** = core 中性语言/扩展名注册表 + validated manifest 聚合；未知扩展名策略明确（记为 unknown，不猜语言）；`workspaces/ops.ts` 等非路由调用改用同一分类函数，不能直接删掉 `LANGUAGE_BY_EXT` 后留空。
- **builtin-basic 契约**：作为 in-process 内置 syntax Provider 描述符参与统一路由（id、languages/extensions、role='syntax'、priority、capabilities、可停用开关、handler 注册），不再在 pipeline 写 `isBasicLanguage/processBuiltin` 特权分支；coverage 区分“内置 syntax 兜底”与“外部 semantic Provider”，不再硬编码 TS/JS 基线；补删除硬编码后 pipeline/discovery/workspace diff/未知扩展/禁用全部 Provider 的回归测试。
- **同语言多 Provider 共存**：至少先落单 Provider 优先级规则，禁止 syntax/regex Provider 按 id 字典序遮蔽 semantic Provider（现有 `python-basic` vs `python-pyright` 风险）；LP-1 试点 Provider 显式 opt-in、不进入默认路由；LP-2 完成语法+语义分层后按层合并；新增同语言多 Provider 同时安装的契约测试。
- **分层路由**：
  - 每个文件：一个 syntax 主 Provider + 可选的 semantic 增强 Provider（或单个 Provider 同时具备多层能力）；
  - Provider 不可用/缺失环境/启动失败 → 低层 Provider 继续产出 L1，并记 degraded reason；
  - `builtin-basic` 纳入统一 manifest 化路由，保留为显式标记的 syntax 兜底，不再在 server 里写语言特例分支。
- **确定性优先级**：
  1. 用户配置（语言→Provider 偏好/禁用；LP-20 需给出 settings schema 字段、校验、API/UI 与迁移测试）；
  2. 能力匹配与 `analysisLevel` 优先级（semantic/build/runtime 优先于 syntax 作为增强层，但语法证据保留）；
  3. manifest `priority`；
  4. provider id 字典序作为最终决胜；
  5. 冲突/被遮蔽记录 `shadowed`/诊断，不猜。
- **合并**：先做“单 Provider 独占 + 明确降级”，再做“syntax + semantic 证据合并”；合并规则唯一落在 normalizer，禁止路由层直接改 Provider 原始结果。
- **失败/降级矩阵（唯一契约，测试按此表断言）**：

| 场景 | 行为 | 诊断/状态 |
|---|---|---|
| Provider 启动失败/缺外部二进制 | 该 Provider 标 unavailable/degraded；同语言其他 Provider（含 builtin syntax fallback）按优先级接替；不得永久跳过整 Provider 的同语言后备 | `provider-start-failed`/`environment-missing`；coverage 如实显示 |
| 单文件解析失败/语法错误 | 文件 `partial/error`，保留可提取符号；其他文件继续；不因单文件失败丢弃整 Provider | 文件 reason + diagnostics；快照 partial + degradedReasons |
| 单文件超时/取消 | 请求内中止该文件/批次；按 §5.1 状态机进入 grace→kill→rebuild；不杀无关 Provider/Workspace | `parse-timeout-file`/`request-cancelled` |
| Provider 崩溃 | 当前构建受影响批次降级并可由下一健康 Provider/builtin fallback 接替；下次请求按退避重启（有限次数，崩溃循环熔断） | `process-crashed`；lease 清理；快照保留旧 ready |
| syntax Provider 上报跨文件 resolved | host 降级为 unresolved/inferred 并记诊断，绝不入库为 resolved | `syntax-resolved-downgraded` |
| semantic Provider 不可用/缺 SDK/配置 | 保留 syntax 结果并标 degraded，语义关系保持 unresolved/缺失 | `semantic-provider-unavailable`/配置缺失 reason |
| 恶意外部 Provider 忽略取消 | 超时→cancel→grace→杀进程树→清 lease/有状态缓存→重建；后续请求新实例恢复 | `cancel-timeout-killed`；无孤儿进程 |

现有测试处置见 LP-C09；不得继续把“整 Provider 失败后静默补 builtin-basic 且不标降级”当作正确行为。

### 3.5 通用 tree-sitter Syntax Provider

#### 包结构（推荐）

```text
packages/
  weave-provider-tree-sitter-core/       # 公共 npm 包：runtime、grammar registry/loader、spec/traverse、ranges、health
  weave-provider-tree-sitter-python/     # 每语言薄 Provider：manifest + LanguageSpec + pinned wasm + fixtures
  weave-provider-tree-sitter-go/
  weave-provider-tree-sitter-java/
  weave-provider-tree-sitter-csharp/
  weave-provider-tree-sitter-rust/
  weave-provider-tree-sitter-c/
  weave-provider-tree-sitter-cpp/
```

- 核心包不依赖私有包；语言包依赖核心包和固定版本 grammar/自身 vendored wasm；
- 每个语言包是独立 `@weavecode/weave-provider-*`，独立 semver、安装、停用、升级；
- fixtures 不进入发布包；`.wasm`、NOTICE/许可必须随包发布；
- 如需减少包数量，可在基准/用户确认后把部分小语言合并为语言族包，但核心/语言边界不变。

#### Grammar 管理

每个 grammar 固定记录：`id`、`version/tag/commit`、`npmPackage` 或 vendored 来源、`wasm` 文件名与 sha256、ABI、license、preParseVersion，并进入 Provider 指纹与缓存键。

- 精确版本锁定，禁止 `latest`、浮动 git ref；
- 优先有稳定预构建 `.wasm` 的 npm grammar；不健康则 vendored 或固定工具链构建并记录来源；
- 懒加载，按项目实际语言集合加载；按 CodeGraph 经验**顺序加载**避免 web-tree-sitter Node/WASM 竞态；
- 缓存 `Language`/`Parser`，按解析次数/内存阈值回收 worker/parser（WASM 线性内存不会自动收缩）；
- Provider 启动参数白名单允许 `--liftoff-only`（由 host 拼接，Provider 不可自拼 shell/NODE_OPTIONS）。

#### LanguageSpec 与通用 walker

`LanguageSpec` 以声明式节点/字段表为主，少量纯函数 hook 为辅：

- 节点类型：function/class/method/interface/struct/enum/typeAlias/variable/field/property/namespace/import/call；
- 字段：name/body/params/returnType/type/value/superclass/interfaces；
- hook：`extractImport`、`getSignature`、`getVisibility`、`isExported`、`getReceiverType`、`resolveName`、`preParse`、`visitNode`（受限逃逸口；必须经架构评审，能声明式表达的不允许写通用 hook，并登记使用清单）；
- LP-1 只实现最小节点/字段/遍历、偏移换算和等长 `preParse`；非等长 `preParse` + offset 映射在有具体 grammar 缺陷证据后再引入，避免提前泛化；
- 统一位置输出：内部 byte offset → 文件相对 `startLine/startColumn/endLine/endColumn`；列语义固定 UTF-16 code unit（对齐 LSP），由 core 统一转换并测试 BOM/CRLF/非 BMP/emoji。

#### preParse 与错误恢复

- `preParse` 是纯函数、版本化、优先保持长度不变（等长空格/保留换行）的 grammar 缺陷修正；若改变长度，必须提供 offset 映射，所有证据回到原文坐标；
- preParse 变更纳入缓存 key；
- `rootNode.hasError` 或 MISSING：文件 `status: 'partial'` + `reason:'parse-errors'`，保留 ERROR 之外合法声明；ERROR 子树内不生成伪声明；
- 单文件超时/超限通过 parser budget/取消中止，返回 partial/timeout，不拖垮 Provider；
- symbols/edges 达上限截断并标 `truncated`。

#### 健康检查

**快速 `detect` 与完整 `verify/health` 分离**（避免每次构建重复重健康检查）：

- `detect`：只做 ABI/依赖存在性/grammar 可加载/轻量自检，结果按 Provider 指纹 + grammar sha/ABI + 工具版本缓存（含负缓存失效）；每次 build 只查缓存/探测，不跑 20 次解析和 1MiB 样本；
- `verify/health`（CI、安装、`weave arch providers verify`、显式健康探测）：WAI 自行实现的完整检查（可参考但不要复制 CodeGraph 代码）：
  1. 读取 ABI，校验与当前 `web-tree-sitter` 支持的窗口兼容；
  2. 子进程按实际启动参数（含 `--liftoff-only`）运行；
  3. 同时加载该 Provider 会用到的 companion grammars；
  4. 合法样例重复解析（如 20 次）得到一致树 hash，无 ERROR；
  5. 1 MiB 自动生成样本在单文件预算内完成；
  6. 进程干净退出，不 OOM、不挂起；
  7. 失败 grammar 禁止发布/启用，运行时显式 degraded/incompatible；缓存健康结果并在 Provider/grammar/core 变更时失效。

### 3.6 跨文件 Resolution 与增量

当前 TS Provider 只输出已解析边，未解析引用直接丢弃；新计划增加独立 resolution 阶段：

- **L0 文件内事实**：符号、容器、同文件可唯一确定的引用/调用/继承候选；输出 `unresolved` 候选而非丢弃。
- **L1 import 解析**：语法 Provider 按 spec 规则解析相对路径、index、扩展名顺序、包根、模块根，产出 `imports` 文件级边；不跨文件猜 calls。
- **L2 语义解析**：Semantic Provider 给出 resolved 目标；宿主校验目标符号存在、文件在 workspace 内、快照/内容版本匹配。**Syntax-only Provider 不得把跨文件 calls/references/extends/implements/instantiates 升为 resolved**；仅可产出 unresolved/ambiguous/inferred 候选与结构性事实（imports/exports 文件级、contains 层级）。若某语言有 LanguageSpec 显式证明规则（如 Go package 规则），最多输出 `partially-resolved` + confidence 并需 G4 fixture 证明，不能冒充完整 resolved。
- **schema v8 迁移规格（LP-01 出完整 DDL，LP-2 单阶段完成迁移/写入，不在多阶段分散“已完成”）**：
  - 采用**仅追加表/列 + 必要索引**为主（避免为未必要的 `contains` 重建 `edges`；`contains` 由 `parent_symbol_key`/投影表达）；需改 CHECK 时按现有 v7 手工迁移表模式并在迁移事务后跑 `PRAGMA integrity_check`、行数/孤儿边统计；
  - 新表/列：`symbol_sources`、`edge_evidence`、`unresolved_refs`、`definition_deltas`、`symbols.parent_symbol_key/exported/metadata_json`、cache pin/refcount 字段；
  - 每个新表设置与 symbols/edges 同级的每文件/每快照条数、字段长度、去重 hash、截断标记；超预算时文件/快照标 `partial` + 明确 degraded reason；
  - 旧快照兼容/回填：缺 origin/evidence、孤儿 resolved 边、file: 合成键按迁移脚本回填或标 stale 强制重建；降级/高版本库（user_version > current）不得静默打开：明确 fail-closed、cache 隔离/重建或只读诊断路径，与主计划 §2.4 对齐；迁移前备份/校验、失败回滚测试纳入 §8；
- **增量修正**：
  - 新快照不能只按 from 文件未变复制跨文件边；必须识别 import 反向依赖、unresolved 名称/module 变化、目标符号 key 变化，重算受影响集合；
  - resolved 边必须满足“目标符号存在”一致性门禁，否则降级为 unresolved 并记诊断；
  - 删除文件后引用方转 unresolved/ambiguous；
  - `definitionDelta` 仅重算受影响名称/消费者，body-only 改动不触发全量解析。
- **缓存分层/命名空间（LP-2 退出前必须最小实现，LP-3 再优化）**：
  - 明确表/键命名空间：syntax parse cache 与 resolution cache 分开（表或 `cache_kind` + payload_version）；旧 `v:2` 缓存不得被新逻辑复用，升级时按 payload/schema 版本清理；
  - Syntax Parse Cache：contentHash + provider/version/完整 Provider 指纹（见 §3.3/§6.1）+ grammar sha/abi/preParseVersion + language（内容寻址，可跨 Workspace 共享）；
  - Resolution Cache：真实 workspaceContextHash + 项目上下文（tsconfig/go.mod/Cargo.toml/compile_commands/package.json 等）+ Provider 有效配置/外部工具版本 + workspace 隔离；
  - 活跃快照/构建租约对缓存条目做 pin/refcount，`analysis_cache.prune` 排除 pinned 条目并处理并发 prune/build 测试；
  - 绝不使用固定 `'baseline'`。
  - **LP-2 最低正确性保护**：即使 LP-3 才实现完整 `unresolved_refs/definition_deltas`，LP-2 退出前必须实现“修改/删除目标文件后，复用源文件不得保留陈旧跨文件 resolved 边”的最小门禁（保守禁用复用跨文件边或重算受影响文件 + resolved 目标存在检查）；LP-3 再做选择性优化。
- **文件读取/解码成本**：明确 host 发现阶段已读内容的复用策略，Provider 对同一文件只读一次（或复用内容寻址缓存），并记录重复读取次数/字节到基准指标；反向 import/消费者索引需给出存储结构与更新成本，`definition_delta` 按 name 重算在重载/同名/多语言下需有选择性测试，禁止用全仓线性重算冒充增量。

### 3.7 LSP / SCIP / Compiler 语义增强

- **TypeScript Provider**：保留 Compiler API L2；修正 `identityQuality`（语义解析时可用 compiler symbol）；`mode`/`deleted`/`reset` 与常驻缓存接好。
- **LSP Adapter**（基础能力探测/配置降级归 LP-24，语义关系增强归 LP-33，避免重复）：
  - 根据 server capabilities 探测并使用 `documentSymbol`、`definition`、`references`、`implementation`、`callHierarchy`、`typeHierarchy`、`workspace/symbol`；
  - 明确定义 LSP Location/LocationLink/CallHierarchyItem/TypeHierarchyItem → ProviderEdge/Symbol 映射；返回 URI/range/selectionRange 先作为 `toLocation/targetRange` 进入 unresolved/partially-resolved，宿主按目标文件/符号表匹配成功后才升级 resolved；目标符号不存在/内容版本不匹配 → unresolved/诊断；不得只写 `{file:target, resolution:'resolved'}` 而无目标符号证据；
  - 按语言与能力产出关系；无标准能力时只输出 `inferred`/低置信，注明来源；
  - references 批量/分页/预算化，不再只查前 30 个符号；
  - 项目配置探测（tsconfig、go.mod、Cargo.toml、compile_commands.json、pom/gradle、.csproj）决定实际 analysisLevel 与 degraded reasons；每语言缺失/损坏配置的 degradedReason 对照表进入验收；
  - 长驻 per-workspace 实例、workspace lease、空闲 TTL、取消/崩溃重启预算；支持受控启动参数/workdir/初始化选项；
  - 取消/超时状态机与 ProviderHost 统一（§5.1），Content-Length 超长帧必须清空缓冲、断开并重启，不得静默继续。
- **SCIP**：本计划不作为通用 Provider 接线；LP-3 若排期则走显式离线导入命令，记录 indexer tool/version/参数/license，映射 `scip-symbol` identity 与关系；若不排期则在 Clean Version 前删除 `scip-adapter.ts`、公共导出和死测试（见 LP-C04）。
- **框架/动态关系**：不写入核心；按独立 resolver/Provider 扩展，产出必须带 origin/证据，默认 `inferred`。

---

## 4. 扩展性与新语言接入

### 4.1 两级扩展

1. **新语言（L1 语法）**：新增 `weave-provider-tree-sitter-<lang>` 包，编写 `LanguageSpec` + pinned grammar + fixtures；不改 core/server。
2. **新 Provider（语义/构建/运行时）**：独立 npm 包实现 SDK 协议与 manifest；不改 core/server；通过能力协商与优先级接入。
3. **Provider 选项/扩展**：manifest `optionsSchema` + 项目/全局设置；变更进入 config hash 并触发失效。

### 4.2 语言接入 SOP（门禁 G1–G6，必须可判定）

每道门都必须产出可归档的证据文件（JSON/日志）并给出明确 pass/fail；未通过只能以 experimental 存在，不进入推荐安装与覆盖统计。

| 门 | 输入与命令 | 通过条件（fail 即阻断） |
|---|---|---|
| **G1 来源与许可** | 锁定 grammar 版本/tag/commit/npm 包；生成 NOTICE/许可清单；运行许可门禁脚本 | 许可证在允许清单（MIT/BSD/Apache-2.0/ISC/Unlicense 等；SPDX 解析失败、拒认/无许可证、未记录来源即 fail）；源码/构建来源、wasm sha256、ABI 入库；NOTICE 与许可随包进入 tarball |
| **G2 Grammar 健康检查** | `scripts/check-wai-grammar.mjs <lang>`；同一子进程加载 companion grammars；20 次合法样例解析 + 1MiB（MAX_FILE_BYTES=1048576）样本在单文件解析预算（默认 10s，可配置上限）内完成 | 每次解析树 shape hash 完全一致、无 ERROR、无 OOM/挂起/进程崩溃；ABI 在 `web-tree-sitter` 支持窗口；预算超时 fail；失败 grammar 禁止发布/启用 |
| **G3 AST 勘查与 Spec** | `scripts/wai-dump-ast.mjs <lang>`；提交 `LanguageSpec` 与 hook 清单 | 声明构造均有映射；`visitNode`/非等长 `preParse` 有评审记录与最小复现；import/模块根规则明确；不支持的宏/模板/条件编译写入限制清单 |
| **G4 Fixture/协议/增量** | `conformance runner --provider <pkg>`（真实子进程/ProviderHost → Snapshot） | fixture 覆盖类/接口/函数/方法/字段/枚举/嵌套/import/export/继承/实现/调用候选/Unicode/BOM/CRLF/错误恢复/空文件/大文件截断/方言；对每条 `relation × analysisLevel × origin × resolutionStatus` 按矩阵断言；syntax 不得出现跨文件 `resolved`（负向断言）；重复运行一致；LP-1 fixture 只做单文件/删除/重解析，跨文件 `unresolved_refs/definition_deltas` 完整断言归 LP-3；双 Workspace/取消/超时/崩溃/LSP 叠加失败回退均有 fixture |
| **G5 真实仓库基准** | `wai-bench --provider <pkg> --corpus manifest`（固定 repo+commit 或确定性生成器、硬件/OS/Node 指纹）；基线 JSON 入库 | 小/中/大三档：记录 full/增量耗时、P50/P95 解析、峰值 RSS、partial/error 率、符号/边/unresolved/ambiguous 比例、缓存命中；与已冻结基线/已有 TS Provider 对照，阈值按 LP-04 规格；0 崩溃/OOM；CodeGraph 对照只在 LP-5，不作为 G5 前提 |
| **G6 打包与发布校验** | 新增 `weave arch providers verify <pkg|tgz>`（语法/安装/许可/内容/自检）；`release-provider.mjs --dry-run`；build/test/pack；tarball 离线安装烟雾（指定平台） | manifest/grammar/限流字段完整；tarball 解包检查：`.wasm`/NOTICE 在包内、fixtures/测试/私有依赖不在包内、无 install/postinstall 下载脚本、文件数/大小在预算内、制品 sha256/checksum 记录；安装后 `verify` 与 probe 通过；`engines`/core 版本兼容；README/CHANGELOG/Provider 矩阵/owner/退役流程更新 |

补充规则：

- **再认证**：grammar、core runtime、Provider 版本或 preParse 变更必须重跑 G2/G4/G5，并在 Provider 指纹/cache key 中体现；
- **install scripts 兼容**：G1 登记 grammar/LSP npm 包是否含 install/postinstall 脚本；依赖脚本的包要么固定版本并预置，要么在 `--ignore-scripts` 下验证可用，否则不得进入推荐安装；
- **离线安装**：G6 的离线烟雾使用本地 `.tgz` + lock/checksum/NOTICE 闭包并在断网/无 registry 环境下执行；多 tgz 离线闭包安装由 LP-1/LP-4 承接，LP-0 只验收单包安装安全与校验模型；
- **健康命令**：现有 `weave arch providers probe` 仅用于单文件分析冒烟，不替代 G2/G6 的 `verify` 门禁。

### 4.3 首批语言建议

| 阶段 | 语言 | 理由 |
|---|---|---|
| 引擎验证 | TypeScript/JavaScript | 仓库自身可做最大 fixture；与现有 TS Compiler Provider/builtin-basic 对照；不取代语义 Provider |
| 正式首批 | Python | 当前 python-basic 为 regex，缺口大；grammar 成熟；Pyright 可叠加语义 |
| 正式首批 | Go | grammar 稳定、package/import 规则清晰；可验证未解析引用与 import resolution；gopls 可叠加 |
| 第二梯队 | Java | 企业项目多、JDT LS 重；无 JDK 也能出结构图 |
| 第二梯队 | C# | csharp-ls 依赖外部环境；可复用 OO/命名空间模型 |
| 第二梯队 | Rust | rust-analyzer 重；先做结构/模块/use，宏交语义层 |
| 后续 | C → C++ | 先 C 后 C++；C++ 宏/模板/条件编译最复杂，标 experimental/partial；clangd 可选增强 |
| 后续 | PHP、Ruby | 动态特性/框架多，先语法层 |
| 更后 | Kotlin/Swift/Dart/其他 | 按用户需求与 grammar 维护状态；不含 ArkTS/Terraform/模板语言首批 |

---

## 5. 性能架构

### 5.0 第三阶段目标（一次性收口，不分阶段交付）

目标不是局部调参，而是把 WAI 的性能路径一次性固定为目标架构，后续实现只按此验收：

| 编号 | 目标工作包 | 硬要求 | 验收 |
|---|---|---|---|
| P3-01 协议 | Provider 协议 v2 单一契约，不兼容旧 Provider | `workspace/open` 一次发送 workspace manifest，`analyze` 批次不再重复传全量文件列表；manifest 声明最大文件数/字节数/响应字节数、状态化能力与堆参数 | 旧协议 Provider fail-closed；TS 全量所有文件进入 Provider；无协议超限 fallback |
| P3-02 解析流水线 | bounded 解析/写入流水线 | 发现并发、Provider 批次按文件数与字节数自适应、响应超限二分重试、崩溃后重建；单个文件失败不拖垮同 Provider 其余文件 | 1,974 个 TS/JS 文件无 OOM、无整批回退；记录每批耗时与峰值 RSS |
| P3-03 TS 语义 | 单次 Program + 增量 Program | 同一 workspace 会话只建一个 TypeScript Program；增量构建复用 `oldProgram`；TypeChecker 与目标符号解析缓存；并行读文件；诊断默认按需开启 | 语义符号/调用/引用/继承/实例化完整产出；stale resolved 边显著下降；增量批次不重建全量 Program（冷进程除外） |
| P3-04 快照写入 | 低写放大快照 | 发现不受 git 状态命令拖慢；批量事务写入；语句缓存；复用文件发布时迁移而非全量复制；保留策略删除不影响旧 active 可用性 | 增量 leaf/central 的重复文件数线性成本下降；无整快照复制；失败发布保留旧快照 |
| P3-05 查询与并发 | 读写分离 | SQLite WAL + 读放大；重型 explore/impact/graph 查询走只读 query worker；FTS/搜索路径索引化；写入不阻塞查询事件循环 | 查询延迟不退化；并发查询不占满主线程；读连接不卡住 WAL checkpoint |
| P3-06 Native 路径 | Rust extraction kernel（可选加速层） | native syntax/provider 与 WASM/Node 保持同一归一化输出；按文件回退；打包按平台分发、无运行时下载；纯热路径不跨 JS 边界 | 大仓 parse 阶段吞吐提升；输出 invariants/确定性通过；缺 native 二进制自动回退 |
| P3-07 基准门禁 | 固定语料与环境可重复 | 同一 HEAD 快照测量 full、no-change、leaf、central 与查询；报告必须写清 WAI/CodeGraph 口径，不以节点/边总数代替正确性 | 基准 JSON 可重跑；不得用 partial 快照作为性能结论；优化前后差异可归因 |

**一步到位实施顺序（同一次交付内完成，不拆批）**：

1. 先落 P3-01/P3-02/P3-03 基础，保证全量语义图完整且不 OOM；
2. 同步落 P3-04，消除增量整图复制/删除写放大；
3. 再落 P3-05，保证查询与写入互不阻塞；
4. 在 P3-07 的固定语料上验证后，接入 P3-06 native 加速层；native 不可用或未达标时保持同一逻辑路径回退，不另建第二套语义实现。

**退出条件**：上述七个工作包全部有代码、测试、基准证据；默认路径无旧协议/旧快照双轨；任何降级都进入 `analysisLevel/resolutionStatus/degradedReasons`，不得静默丢失语义边。

**第二轮落地状态（2026-12-24）**：P3-04 新增 `index_snapshots.storage_snapshot_id` 存储别名与 `mergeSnapshotIntoStorage`（只删/移变更与非复用文件的行，复用文件原地保留；`applyRetention` 保留 storage root；FTS trigram 触发器随 symbols 增删改同步）；P3-03 增 TS Provider `SourceFile` 内容哈希缓存与冷进程 scoped Program（非 reset 增量只以请求文件 + tsconfig `.d.ts` 为 roots，后续批次扩展 roots 复用旧 Program；实测冷进程叶子 3.0s / 中心 3.1s，热态 1.43s / 3.26s）；P3-05 新增只读 `ArchitectureQueryPool` query worker（overview/explore/impact/graph/composition/dependencies，只读连接 + `busy_timeout` + `query_only`，缺投影时回落主线程建投影后 worker 续读）、`symbols_fts` trigram 符号检索（短于 3 字符/特殊字符回落 LIKE）、pipeline 末尾 checkpoint 改 `PASSIVE`。P3-06（Rust native extraction kernel）已落地（2026-12-24）：`packages/wai-tree-sitter-native` 常驻 NDJSON 子进程在 Rust 内完成 16 语言解析与归一化抽取，Kotlin 用上游兼容 `tree-sitter-kotlin-sg`；`weave-provider-tree-sitter-core/src/native.ts` 按 `WEAVE_WAI_NATIVE_BIN` / 平台 optionalDependency / 本地 target 解析二进制，缺二进制、崩溃或单文件 error 自动回退 WASM/Node；四平台平台包与 `.github/workflows/wai-native.yml` 构建上传；样例 16/16 输出一致、conformance/回退校验通过。

### 5.1 调度与生命周期

- 替换 `defaultProviderScheduler` 全局 FIFO：
  - daemon 级总并发预算；
  - 每 Project、Workspace、Provider 配额；
  - 优先级：当前 Agent 编辑 Workspace > 当前选中 Workspace > 其他活跃 Workspace > 后台 baseline；
  - LSP 按 Workspace 串行请求；WASM worker 池放在**每个 per-(workspace, provider) Provider 子进程内**按 Workspace 隔离（这是 LP-1/LP-2 的实现模型）；跨 Workspace 共享 broker 需要独立 ADR/协议/生命周期与测试，本计划不默认启用；
  - 支持取消、暂停、排队上限、低配降级。
- Provider 进程池/租约提升到 daemon 级：
  - 每 `(projectId, workspaceId, providerId)` 常驻、空闲 TTL（默认 60s 可配）回收；
  - 构建结束释放 lease 而非直接 `close()`；Workspace 删除/daemon 停机才关闭；
  - 有状态 LSP/TS Program 不跨 Workspace 共享；Worker 池随 Provider 宿主进程隔离；仅纯语法内容缓存可按 contentHash 跨 Workspace 复用。
- Provider 健康/租约状态机：
  - 状态：`starting → available/degraded → error/degraded → restarting → incompatible/disabled`；transient 错误有限重试+退避，连续失败熔断，不能把失败永久缓存为“本 build 跳过”；
  - lease 记录 pid + 进程启动时间/token，daemon 重启后对账清理，防 PID 复用幽灵 lease；
  - 故障注入测试覆盖启动失败、崩溃循环、忽略取消、单文件失败 vs Provider 失败边界。
- 取消/超时状态机（ProviderHost/LspProviderHost/worker 统一）：
  1. AbortSignal/超时 → 发 `$/cancelRequest`；
  2. 宽限期（默认 2s）内等优雅结束；
  3. 超时仍不退出 → kill 进程树（Windows `taskkill /T`、POSIX 进程组），清理 lease 与有状态缓存；
  4. 记录 `cancel-timeout-killed`，下个请求按需重建实例，禁止孤儿进程；
  5. stdin 写入遵守背压并设置有界队列；LSP 超长 `Content-Length` 帧清空缓冲并断开/重启，不静默卡死。
- 消息与协议：
  - 每个 build 只计算一次 workspace manifest 摘要/文件摘要，建立有状态 workspace 会话；后续批次只传增量/摘要；所有 Provider 同步升级，不保留旧 `workspaceFiles` 批次回退；
  - 传 `deleted`、`changedFiles`、`reset`、mode、上下文摘要；
  - 增加受控 `nodeArgs` 白名单、消息大小、stdout 总字节与结果数组上限。

### 5.2 WASM/worker 内存

- 解析在每个 Provider 子进程内的 worker_threads 加载 WASM，主进程只收归一化结果；不保留 AST/tree。
- 每 worker 配置最大文件字节、单文件符号/边上限、连续处理文件数、RSS/堆阈值、超时；
- 达到阈值终止并重建 worker（不依赖 WASM 释放归还 RSS）；崩溃/超时 worker 不影响整批，有有限重试。
- grammar 懒加载、Parser/Language 缓存、失败缓存；启动参数固定 `--liftoff-only` 等白名单。
- 注意每个 worker 持有独立 `Parser/Language`/线性内存，grammar 内存随 worker 数倍增；worker 数按实际 CPU/内存/Provider 配额计算并暴露指标。

### 5.3 缓存、写入与可观测

- 路径 `WriteQueue` 改为**项目级写调度器**并真正接入 pipeline：所有写（发现、快照、cache touch、lease 状态、进度）唯一入口；明确事务边界/分块大小上限（按文件数/字节/时间三者取先到）、取消/失败回滚、building 快照不可见、ready 原子切换、失败保留旧 ready。
- 同步 SQLite 不阻塞事件循环：`node:sqlite` 的 `DatabaseSync` 同步写必须放入受控 writer worker（或经基准批准的单事务毫秒级预算 + 时间片）；不得在等待 Provider/网络时持有事务。
- WAL/checkpoint 归项目写调度器统一管理：一个项目 DB 只有一个写执行者；禁止单个 build 直接切换 `wal_autocheckpoint` 或在其他 Workspace 写入时执行 `wal_checkpoint(TRUNCATE)`；补并发 Workspace 构建/发布/保留策略测试与失败恢复。
- 缓存键分为语法缓存与 resolution 缓存（见 §3.6），补全真实 workspace/config/grammar/外部工具版本、结果 payload 版本；活跃快照/构建租约 pin 缓存条目，prune 排除 pinned 条目并测试并发 prune。
- 指标（输出到 Provider 诊断 JSON 与 bench JSON，不新建指标数据库；保留策略随现有诊断/日志）：
  - 索引：full/incremental 时间、文件/符号/边吞吐、解析 P50/P95、partial/error、队列等待；
  - 资源：Provider 进程数/RSS/堆/WASM 内存、worker 回收次数、取消/kill 延迟、孤儿进程数；
  - 正确性：缓存命中/失效分布、resolved 目标存在率、unresolved/ambiguous 比例、Workspace 隔离检查；
  - SQLite：写队列深度、事务 p50/p95、WAL/checkpoint、busy/retry；
  - Provider 诊断：错误/超时/重启次数、stderr 摘要、checksum (expected/observed)/version/license/lease。
- 阈值不预先承诺绝对秒数：先冻结基线（硬件/OS/Node/项目规模），PR 做相对回归门禁，定期跑大仓。

---

## 6. 多平台分发与打包

### 6.1 既有方向与加固

- 沿用现有：独立 `@weavecode/weave-provider-*` npm 包、独立 semver、专用安装 prefix `<data>/architecture/providers/`、显式 `weave arch providers install/remove/update`、运行期零网络/零隐式下载；主包 `pack-weave.mjs` 继续禁止 Provider 和语言依赖。
- 立即加固（LP-0 范围）：安装命令统一带 `--ignore-scripts`（并先核对现有 pyright 等 LSP npm 包是否依赖 install/postinstall 脚本；能力矩阵登记该字段，依赖脚本的包须固定版本/预置或下线）；`release-provider.mjs` 增加许可/包内容/大小/制品 hash 检查；区分 `expectedChecksum`（可信来源/npm integrity/离线 lock）与 `observedChecksum`（安装/二进制观察值），诊断显示两者与失败语义；安装/更新前展示来源、版本、许可、大小和将执行命令。
- 离线安装机制（LP-1/LP-4）：`weave arch providers install --offline <lock/manifest>` 先校验每个 `.tgz` 的 sha256/integrity、许可/NOTICE，再一次性安装闭包到临时 prefix，成功后原子替换；安装环境不访问 registry（断网测试验证）；`updateProvider` 默认固定版本，禁止隐式 `@latest` 或用显式 `--latest`/版本参数。
- 运行期零网络验证：在子进程/测试注入无网代理或禁用 DNS/registry，断言 Provider 运行与索引无外连；不只检查命令字符串。

### 6.2 包形态

| 类型 | 打包/分发 | 运行时 | 备注 |
|---|---|---|---|
| tree-sitter WASM Provider | 公共 core 包 + 每语言 Provider 包（`.wasm` + JS + manifest）；精确版本/hash/NOTICE | 跨平台单包；worker 内 WASM | 默认路径；无原生编译、无系统工具链 |
| Native sidecar（后续） | 主包 + `optionalDependencies` 平台包（`os`/`cpu` 字段，精确 pin），内放预编译二进制/许可证/checksum | 平台包选择；无 `postinstall` 下载/编译 | 仅当基准/能力证明必须时；主包解析平台包失败报 `platform-package-missing`，回退 WASM |
| LSP npm 包 | 依赖 `lsp.package` + bin，manifest-only | 当前 probe/适配器 | 保持现有 |
| LSP 外部二进制 | 系统发现优先；记录路径/版本/hash/来源/license | 缺失为 incompatible/degraded | 受管下载仅显式授权/可选/可离线；运行时不自动下载 |
| 纯 JS Provider | 独立 npm 包 | Node 子进程 | TS/轻量胶水继续使用 |

- 公共 core 包需按公共 `@weavecode/weave-provider-*` 发布：给 `release-provider.mjs` 增加包类型校验（`provider` / 公共 `library` / `platform-optional`），支持发布非 Provider 公共库 core；语言包对 core 使用精确/受控兼容 pin，禁止 `^` 漂移到不兼容 future core；平台包强制 `os`/`cpu`、精确版本 pin、无 postinstall 下载脚本；继续禁止私有/`workspace:` 运行时依赖。
- release 门禁：pack 后解包/读取实际 tarball 校验内容白名单（`.wasm`/NOTICE 在、fixtures/测试/私有依赖不在）、许可/NOTICE、文件数/大小、制品 sha256；许可检查覆盖目标 Provider 的完整依赖闭包与 vendored grammar/外部二进制（不能只跑根仓 pnpm licenses）。
- 离线安装包（含传递依赖闭包）：Provider 主包 `.tgz` + 共享 core/SDK/language tool 传递依赖 `.tgz` 或预置本地 npm cache/离线 store + 匹配平台 optional 包 `.tgz` + lock/integrity/checksum/license/NOTICE 清单；`install --offline <lock>` 使用 `npm --offline --ignore-scripts` 与本地源，先校验闭包中每个 tarball 的 sha256/integrity 与许可，一次安装到临时 prefix 后原子替换；空网络/空 npm cache 环境测试；缺任何必需/可选平台包时诚实降级并显示缺失项。checksum 对象明确为 tarball 及二进制/安装文件，诊断显示 expected/observed；公共 `@weavecode/*` 依赖白名单同步修改 `release-provider.mjs` 与 `install.ts`。
- 包大小/文件数门禁：grammar 不进主包；fixtures 不进发布包；监控 `tree-sitter-wasms`（unpacked 约 51.8MB）、`web-tree-sitter`（约 4.7MB）及多 grammar 体积；LP-0 建立初始预算，超预算 fail 或需批准。
- 平台矩阵（范围明确）：**daemon 所在平台**：Windows 原生、Linux x64/arm64、macOS x64/arm64；WSL2 按“daemon 运行在 WSL 内（Linux 平台）”支持；**Windows daemon ↔ WSL 工作区跨边界进程/路径桥接不在本计划范围**，若需要另立工作项与 ADR（当前 ProviderHost/LSP 假设宿主平台路径/进程）。测试包括 pack/install/offline/启动/取消/进程树清理/路径边界/Windows junction/大小写、WSL(daemon in WSL) 路径；Windows Job/进程树 supervisor 为 LP-4 工作项，不依赖 Unix Shell。
- CI 承载：当前仓库 `.github/workflows` 仅有 licenses/screen-capture；LP-4 新增 CI workflow 工作项（typecheck、vitest、privacy-scan、release-provider/verify dry-run、平台 install-smoke 矩阵），作为合并/发布必需检查；不依赖人工本地跑绿。

---

## 7. 里程碑与 WBS

> 每阶段独立可合并、可验收、可回滚；先完成度最高的门禁再扩大范围。

### LP-0：基线、契约与信任基础

| 工作项 | 内容 | 验收 |
|---|---|---|
| LP-00 | 冻结当前基准与 Provider 能力/缺依赖矩阵（含 install scripts 字段）；定义机器可读 benchmark schema/固定语料清单/环境指纹；盘点 manifest 与实际能力差异 | 基线 JSON、测试全绿、P0 缺陷登记并附 failing test/todo；语料/硬件/阈值记录位置确定 |
| LP-01 | 统一 core 单一枚举源；定义当前唯一 DTO/manifest 契约（含 workspace manifest 摘要能力）；定义 schema v8 迁移与回滚设计 | 协议契约 fixture、迁移/回滚测试计划、枚举漂移/非法值拒绝测试；旧协议输入明确拒绝 |
| LP-02 | 写实 `normalizer.ts`：origin/analysisLevel 真实传递、resolution/confidence 分离、identityQuality 校验、多来源证据合并/冲突规则；syntax resolved 降级守卫 | 单测+fixture round-trip；无硬编码 resolved/confidence；中心化负向用例通过 |
| LP-03 | 安装安全：`--ignore-scripts`（先核对现有 LSP 包 install scripts 兼容）、单包 license/内容/hash 模型、`expectedChecksum`/`observedChecksum`、外部二进制元数据模型 | 安装烟雾、篡改/缺 license 拒绝、诊断 checksum 非空；不要求完整多 tgz 离线闭包（归 LP-1/LP-4） |
| LP-04 | 测试工具：WAI grammar health check、dump-ast、conformance fixture runner、bench 基线与 diff 门禁、`providers verify` 基础命令 | 工具可独立运行并输出 JSON/exit code；CI 可调用（workflow 本身在 LP-4） |
| LP-05 | 执行 LP-C01/C03/C04/C06 已具备条件的部分：单一枚举源、写实 normalizer、统一缓存键构造器、清理已确认空壳导出；未具备条件项（WriteQueue 接线/grammar 版本/外部工具版本）登记 owner/目标阶段并在 LP-2/LP-3 验收 | 无重复枚举；normalizer/哈希回归通过；清理登记表无未归属项 |
| LP-06 | 登记清理债务表（唯一文件/字段：id、owner、phase、removalCondition、evidenceTest、approvedDeferral）、Clean Version 检查清单与 `architecture-cleanup-guard` 测试骨架（owner、删除条件、兼容窗口、守卫命令） | 指引文档/测试骨架落地；后续阶段引用并可机检 |
| LP-07 | 立项门禁：复现现有 LSP/pyright Provider 能力/缺依赖矩阵，登记受影响的主计划/ADR/里程碑并获用户批准；确认可推迟项清单 | 能力矩阵与批准记录归档；未批准不得改 core/schema/协议 |

退出：新协议契约在宿主、SDK、Provider 与发布包内一致；旧协议 Provider 明确拒绝；P0 缺陷已登记并有失败用例/归属阶段（不要求全部在本阶段修复）；许可/安装安全/单包校验通过；LP-0 范围内的清理完成，未完成项有 owner/阶段。完整离线闭包、P0 路由/调度修复分别由 LP-4/LP-2 验收。

### LP-1：通用 tree-sitter 核心 + TS/JS 试点

| 工作项 | 内容 | 验收 |
|---|---|---|
| LP-10 | `weave-provider-tree-sitter-core`：最小 grammar registry/loader/health、LanguageSpec/walker、范围换算、错误恢复、parser 回收（等长 preParse；非等长延迟） | core 单测；ABI/健康/Unicode/错误恢复/取消；hook 使用清单 |
| LP-11 | TS/JS LanguageSpec 与**显式 opt-in**试点 Provider 包（不进入默认路由，避免在 LP-2 前遮蔽 TS 语义 Provider）；与 builtin/TS Provider 通过 probe/fixture 对照；同时落单 Provider 优先级 guard（禁止 syntax 遮蔽 semantic，覆盖 python-basic/pyright） | fixture + 单文件/删除增量 + 固定基线；仅通过 probe/settings 显式启用；不改变现有 TS 默认行为；多 Provider 同装契约测试通过 |
| LP-12 | 每个 Provider 宿主进程内 worker 池/启动参数白名单/结果限制/诊断 | WASM OOM 场景：`--liftoff-only`、worker 回收、无崩溃；per-workspace 隔离 |
| LP-13 | 执行 LP-C07 前半：template 统一用 SDK；核实并删除重复协议壳；为 TS 试点登记删除/晋升条件 | 无重复协议实现；旧临时路径有删除条件；不因试点影响 TS 语义能力 |

退出：TS/JS 试点通过 G1–G4 与 G5 的“现有 Provider/固定基线对照”（不做 CodeGraph 对照）；tarball 本地/registry 安装与校验通过（完整离线闭包/多 tgz 安装归 LP-4）；多 grammar 共存健康；无跨 Workspace 污染；LP-C07 前半清理完成。

### LP-2：路由、生命周期、缓存与既有 Provider 收口

| 工作项 | 内容 | 验收 |
|---|---|---|
| LP-20 | 移除 `languages.length===1` 限制与硬编码扩展表；manifest 驱动路由、multi-language mapping、priority/override、builtin-basic 统一参与；新增 settings 语言→Provider 偏好/禁用 schema+校验+API/UI 与迁移测试 | 新增多语言 Provider fixture 正确路由；无 server 语言名分支；settings/coverage 测试通过 |
| LP-21 | 分层路由（syntax + semantic）与 normalizer 合并；实现 §3.2 Symbol Identity/Evidence Merge 与 schema v8 完整迁移/写入（symbol_sources/edge_evidence/unresolved_refs/definition_deltas/parent/budgets/迁移回滚）；LP-2 退出前最小跨文件失效与 resolved 目标存在门禁 | 同一文件无重复边；冲突保留证据；coverage/byLevel 驱动于有效能力；迁移/回滚/旧快照/旧cache失效测试通过；修改/删除目标文件后无陈旧 resolved 边 |
| LP-22 | 常驻 Provider 池、workspace lease、空闲 TTL、per-workspace 隔离；deleted/reset/workspace 摘要传递；健康/恢复状态机、取消超时状态机、lease PID 复用防护、stdin 背压/超长帧处理 | 多 Workspace 并发隔离；构建间 PID 复用不冷启动；挂死/忽略取消/半消息/超大输出测试无孤儿进程 |
| LP-23 | 调度器分 lane/配额/优先级；pipeline 接入项目级写调度器（同步 SQLite offload/时间预算、WAL/checkpoint 归属）；修正 workspaceContextHash/configHash/Provider 指纹（含 wasm/core/options/工具版本/settings） | 多 Workspace 基准与并发写/checkpoint 测试；无写竞争；逐因子变更必 cache miss/snapshot stale |
| LP-24 | TS/Python/LSP 基础收口：TS 语义 identity/mode/deleted；Python pyright 叠加；LSP 能力探测/配置降级（不在此做完整语义边增强，归 LP-33）；jdtls/clangd 参数模板与可用/下线二选一收口 | 缺依赖时语法仍成功；jdtls 要么可用并测试要么明确不可用/移除；配置缺失/损坏 degradedReason 对照表通过 |
| LP-25 | 执行 LP-C02/C04/C05/C06/C07/C08/C09 清理：删除硬编码路由、未接线模块（dev-watch 保留并测试；WriteQueue 接线；scip 按 LP-C04 决议）、全局调度器/每 build 冷启动旧路径、重复诊断/前端镜像；更新 C09 登记测试与文档 | 清理守卫测试通过；静态检查无 server 语言名分支；路由/隔离/缓存/调度回归通过；旧测试和旧文档引用更新；Provider 包全部有可用/实验/不可用明确状态 |

退出：路由/缓存/隔离回归通过；builtin-basic 仅显式兜底；旧 Provider 可停用/回退；所有旧路由/旧生命周期路径已删除，无长期并行实现；取消/崩溃/租约/并发写测试通过。

### LP-3：语言扩展与解析深化

| 工作项 | 内容 | 验收 |
|---|---|---|
| LP-30 | Python、Go tree-sitter 语言包（fix Python basic 缺口；Go package/import 规则）；通过 G1–G6 与增量 fixture | 通过 G1–G6；真实仓库基准登记到同一基线文件；LSP 叠加降级 |
| LP-31 | 基于 LP-21 schema v8 优化 unresolved_refs/definition_deltas、反向 consumer 选择性重算、重载/同名/多语言误判测试 | 修改/删除/重命名/跨文件 fixture 增量正确；选择性/成本预算通过 |
| LP-32 | 在 Python/Go 稳定并评审后再推进 Java/C#/Rust/C/C++（先评估语言族包合并/模板化）；单语言独立验收 | 每语言独立 G1–G6；C++ 标 experimental/partial；不并行铺 7 套发布资产 |
| LP-33 | LSP 语义边增强（callHierarchy/typeHierarchy/implementation/references 批量）与 SCIP 显式导入路径二选一：排期则接显式 CLI 导入，否则删除 scip-adapter/导出/测试并在 coverage 标未启用 | 语义证据/置信度正确；性能不退化；未启用可见 |
| LP-45 | 静态跨文件解析增强（定版 2026-12-25，见 `wai-unified-plan.md` Wave 5）：Provider 输出/声明模块/类型/作用域解析提示 + 通用 resolver 消费，静态读 `go.mod`/`Cargo.toml`/`tsconfig`/compile_commands 等配置，不调用 LSP/编译器/SDK；优先 Go/Rust/Java/C#/C/C++，以 CodeGraph 同仓真值集驱动 | 无编译环境，imports/模块/成员/继承调用解析覆盖提升；不按语言写 server 分支；证据与置信度分级、误报漏报可度量 |
| LP-34 | 执行 LP-C07/C10：Python tree-sitter 到位后退役/降级 python-basic；builtin-basic 仅 manifest 化兜底；删除旧 regex 默认路径与过时兼容分支 | 默认路由唯一；旧路径不再参与覆盖统计；相关测试/文档清理完成 |

退出：首批语言按 G5 阈值通过并登记到基线文件（不要求与 codegraph 对比）；不能把推断当 resolved；禁用任意 Provider 后基础索引仍成立；旧临时/实验路径完成清理（或经批准延期且非旧路径/数据可信项并带 owner/到期版本）。

### LP-4：性能、分发与多平台

| 工作项 | 内容 | 验收 |
|---|---|---|
| LP-40 | 大仓性能调优：worker 预读/回收、并发/内存/超时/取消、低配降级（不重复实现 LP-12 worker 池） | 固定语料按 LP-04 阈值门禁通过；无 OOM/孤儿进程；记录基准 JSON |
| LP-41 | 分发：core+语言包发布类型与矩阵、离线闭包（多 tgz/lock/checksum/NOTICE）、平台矩阵（daemon host 平台 + WSL daemon in WSL）、`release-provider` 扩展、`providers verify`（2026-12-25 落地方案定版见 `wai-unified-plan.md` Wave 5） | 各平台离线安装/升级/回滚烟雾；主包仍禁止 Provider；包内容/许可/NOTICE/hash 门禁通过 |
| LP-42 | 可选 native sidecar ADR 与试点（仅数据证明必要）；受管 LSP 二进制显式安装/校验（默认不下载）；平台包缺失回退（2026-12-25 改范围：LP-45 静态解析优先，受管 LSP 降为可选语义增强，详见 `wai-unified-plan.md` Wave 5） | 失败回退 WASM/基础层；无 runtime 下载；许可/校验闭环；平台包解析/缺失测试 |
| LP-43 | 新鲜度：在 LP-4 开工前关闭 ADR-LP-05；按批准策略实现 Hook/手动刷新与外部编辑对账/监听（2026-12-25 定版见 `wai-unified-plan.md` Wave 5） | 陈旧状态可见且在批准窗口内；不静默返回旧结果；两种更新路径测试 |
| LP-44 | CI 落地：typecheck、vitest、privacy-scan、release-provider/verify dry-run、平台 install-smoke 矩阵、bench 相对门禁（2026-12-25 落地方案定版见 `wai-unified-plan.md` Wave 5） | workflow 合并/发布必需检查生效；失败阻断 |

退出：平台矩阵与基准阈值通过；升级/回滚可逆；离线安装与运行期零网络测试通过；CI 必需检查生效。

### LP-5：与 CodeGraph 对比与退场

| 工作项 | 内容 | 验收 |
|---|---|---|
| LP-50 | 开工前批准 ADR-LP-06（真值场景/指标/签核方式）；同仓/同场景真值集与覆盖对比（符号定位、调用/依赖、调用路径、影响面、错误类型） | ADR 已批准；按语言列出覆盖/误报/漏报，不以原始节点数替代 |
| LP-51 | 首次/增量新鲜度、查询延迟、内存、离线行为；Hook 与普通编辑器两种更新路径 | 达到批准门槛；陈旧结果可见且在批准窗口内 |
| LP-52 | 用户签核（可追溯签核记录文件/评审单版本）后移除 `.codegraph` 指引与配置 | 不自动删除用户索引；可回退；WAI 数据独立可重建 |
| LP-53 | Clean Version 终检：清理登记表关闭、无平行实现/空壳/死代码、文档与代码一致、依赖许可与架构检查通过 | §8.1 全绿 + §8.2 守卫通过；仅不影响已发布功能正确性的项可经用户批准延期（带 owner/到期版本并显示在发布清单）；任何旧路径残留/数据可信项不得延期 |

退场门槛由用户签核；ADR-LP-06 未批准前不得开工 LP-5；在未解决外部编辑新鲜度和多语言语义可信度前不移除 CodeGraph。

---

## 8. 测试与验收矩阵

| 层 | 内容 | 硬门槛 |
|---|---|---|
| 契约/单元 | manifest/能力协商、路由优先级、符号键、位置换算、normalizer、缓存键、降级原因；契约覆盖用例与 manifest 能力双向校验；Snapshot 状态机/Overlay diff/Cleanup 幂等 | 不变量零违反；声明能力均有契约用例；缺失能力映射测试失败 |
| Fixture e2e | 真实 Provider 子进程 + ProviderHost + Service 生成快照 | 必需符号/关系命中；禁止关系为 0；evidence/行号/contentHash 合法；重复运行确定 |
| 缺依赖/降级 | TS 无依赖、Python 无 venv、Go 缺模块、Rust 宏失败、C++ 无 compile_commands、LSP 未安装/启动失败 | 语法层完成；语义层诚实降级；不触发安装/构建；按 §3.4 失败矩阵断言 |
| Workspace/并发 | 共享进程多 root、同名不同内容、worktree 变更/删除/untracked、取消/崩溃；并发写/checkpoint/保留策略 | 无跨 Workspace 污染；取消互不影响；发布原子；无写竞争/WAL 破坏 |
| 崩溃/超时 | 启动卡死、半消息、超大输出、忽略取消、分析中崩溃、Daemon 重启、残留进程、PID 复用 lease | Daemon 不退出；有界结束；无残留；状态机恢复有上限；无幽灵 lease |
| 迁移兼容 | v7→v8 迁移/回滚、旧 v1 Provider 双读、旧快照读取/重建、syntax resolved 不变量查询、数据不变量检查 | 迁移后可重查/可重建；不合法旧数据 fail-closed/重建而非冒称 resolved；双读兼容 fixture 通过 |
| 清理/架构纪律 | `architecture-cleanup-guard`（§8.2）、静态扫描语言名/扩展名硬编码、重复枚举、未引用导出、旧路径负向回归、失败 Provider 降级矩阵 | 守卫命令全绿；新增违规即失败；旧测试已按 LP-C09 清单处置 |
| 性能 | 冷/热、单文件/无变化增量、查询延迟、峰值 RSS、进程数、回收、重复读取、缓存命中、SQLite 写耗时 | 按 §8.3 基线/阈值/命令判定；无未批准退化；增量成本斜率/比值门禁通过 |
| 安全 | 设计 §66 全覆盖 + 安装供应链 + 跨 project 作用域 + Workspace 删除竞态 + Cache GC 误删 + daemon 强杀后子进程清理 + tarball 路径穿越/symlink/TOCTOU + install script 实际生效 + Windows junction/大小写/短名 + 恶意项目配置 args 注入 | 高危清单零接受（high 零接受、medium 必须登记并阻断发布）；不执行项目命令；拒绝码与用例匹配 |
| 打包/许可/平台 | 每个 grammar/二进制许可与 NOTICE、tarball 内容/大小/hash、离线安装、主包排除 Provider；平台矩阵（Win/Linux/macOS x64/arm64、WSL daemon in WSL） | 许可闭包清单通过；包自包含；断网安装不访问 registry、不执行脚本；平台 smoke 全绿；运行期零外连 |

性能/质量初始口径：记录当前基线（`builtin-basic` full 约 32s/partial；TS Provider full 约 85s/partial；codegraph 约 115k edges）作为起点；不承诺未测得的绝对秒数/规模；真实语义另建标注语料，按语言报告精确率/召回率/置信度分布。

### 8.1 Clean Version（干净版本）验收标准

LP-5 完成前（最迟发布版前）必须同时满足：

1. **单一权威**：Provider feature/relation/analysisLevel/origin/identityQuality/resolution 只在 `weave-core` 定义，host/schema/SDK/文档无重复硬编码漂移；有漂移自动测试（枚举集合相等 + 非法值拒绝）。
2. **无平行路径**：不存在“新路由 + 旧硬编码语言表”“新 normalizer + 旧 snapshot 硬编码”“新调度器 + 旧全局单例”“新常驻池 + 旧每 build 冷启动”长期并存；兼容开关有删除日期/条件且已清理。
3. **无空壳/死代码**：`normalizer`、`scip-adapter`、`WriteQueue`、`dev-watch` 等模块按 LP-C04 决议有生产调用和测试，或删除/明确标为未启用并在诊断 JSON/CLI/UI 可见；无未引用的导出、死路由、死开关、断言旧 bug 的测试。
4. **Provider 包干净**：manifest 增加 `lifecycle`（experimental/stable/deprecated）与运行时 `ProviderStatus` 分离；所有发布/推荐的 Provider 包有明确状态（可用/实验/不可用）和依赖诊断（含 install/postinstall 字段）；`jdtls` 已修复并验收或下线；`python-basic`/`builtin-basic` 不伪装为语义/全语言支持；`template` 只保留一套 SDK 协议实现；无 install/postinstall 依赖未声明。
5. **数据可信**：每条持久化边/符号都有正确 origin/analysisLevel/resolutionStatus/evidence；不存在硬编码 resolved/confidence；syntax 不得产跨文件 resolved；缓存键/失效规则完整且测试覆盖；旧快照不符时 fail-closed/重建可执行；coverage DTO 含 layer/effectiveAnalysisLevel/degradedReasons，不再只有单层 status。
6. **架构与过程**：LP-C01–C13 全部关闭；仅允许**不影响已发布功能正确性**的项经用户批准延期，必须带 owner/到期版本并显示在发布清单；任何旧路径残留（旧路由/整 Provider 跳过/冷启动）、数据可信（硬编码 resolved、错误来源）、未登记空壳/死代码一律不得延期；无新增语言名分支/未登记冗余；文档与代码一致（`WAI-Implementation-Plan.md`、`docs/ARCHITECTURE-DETAIL.md`、`docs/DECISIONS.md`、`docs/plan/wai-codegraph-replacement.md`、`docs/FEATURES.md`、`docs/ARCHITECTURE.md`、`docs/CHANGELOG.md`、Provider README）；`wai-bench` 基线可复现。
7. **发布门禁与命令**：CI 必需检查全绿：`npx tsc -b`、各包/web `npx tsc --noEmit`、相关 `vitest --maxWorkers=1 --dir <主工作区>`、`node scripts/check-licenses.mjs`、`node scripts/privacy-scan.mjs --staged`、`node scripts/release-provider.mjs <pkg> --dry-run`、`node scripts/pack-weave.mjs --skip-build`、平台 install-smoke、`architecture-cleanup-guard`；主包不含 Provider；清理项通过评审并由用户确认。Clean Version 不变量 SQL/测试：resolved edge 的 to_symbol 必须存在于同 snapshot（或显式 external/ref）、active snapshot 新增字段不为空、server 源码无语言名字面量扫描范围有测试清单。

### 8.2 Cleanup Guard 与清理项验收映射

新增 `architecture-cleanup-guard` 测试/脚本（落 `packages/weave-server/src/daemon/__tests__/architecture-cleanup-guard.test.ts` 或等价）并接入 CI；每项清理必须有守卫命令与失败条件：

| 清理项 | 守卫断言/命令（示例） | 失败条件 |
|---|---|---|
| LP-C01 | core 枚举集合 = host 白名单 = schema CHECK 集合 = SDK 类型；非法 relation/identityQuality 写入拒绝 | 任一处集合不等或非法值被接受 |
| LP-C02 | 静态扫描 `weave-server`/`weave-core`/web 不得出现语言名/扩展名路由表；仅新增 manifest 即可路由 fixture 语言 | 扫描命中硬编码语言表/分支；新 manifest 不改 server 无法路由 |
| LP-C03 | syntax Provider 发跨文件 resolved 被降级+诊断；禁止 `snapshot-store` 硬编码 resolved/confidence；origin 写 lsp/scip/compiler/ast | 任一条直接入库为 resolved 或来源错写 |
| LP-C04 | `dev-watch` 有生产接线测试；`WriteQueue` 是 pipeline 唯一写入口（静态/运行时断言）；`scip-adapter` 生产引用或已删除导出 | 存在未接线导出/空壳 re-export 未被登记 |
| LP-C05 | 构建间 PID 复用不冷启动；失败只降级当前能力；忽略取消/挂死触发 kill+重建无孤儿；PID 复用 lease 清理 | 失败导致整 Provider 跳过、进程残留或冷启动回归 |
| LP-C06 | 逐因子用例：改 `.wasm`/grammar 版本/core 版本/Provider options/LSP args/workspace 配置/外部工具版本 → cache miss/snapshot stale | 任一因子变更仍命中旧缓存 |
| LP-C07 | 所有 Provider 包 manifest 状态自检；template/协议实现单一；`jdtls` 可用或明确下线 | 存在重复协议壳、不可运行却声明 available 的包 |
| LP-C08 | coverage/诊断驱动于有效能力；未启用能力字段存在且 UI/API 测试；无平行前端镜像 | 前端/后端第二套判断或字段缺失 |
| LP-C09 | LP-C09 登记测试逐一有结果/替换断言；无断言旧 bug 测试；文档引用同步 | 旧行为测试仍锁定或文档残留 |
| LP-C10 | 默认路由唯一；builtin-basic 仅 manifest 化 fallback；实验 Provider 不在推荐/覆盖统计 | 多默认路径、实验路径进入覆盖 |
| LP-C11 | CI 必需检查存在并运行（typecheck/vitest/privacy-scan/release dry-run/platform smoke） | 任一必需检查缺失或非阻断 |
| LP-C12 | 调试入口受控（无任意 inspect 注入）、非法结果产诊断、超长帧断开重启、release 校验复用同一实现 | 绕过白名单/静默过滤/重复校验任一存在 |
| LP-C13 | `lazyMaybe`/LSP 死方法/coverage 基线/语言分类/前端类型副本均有接入或删除并有测试 | 死实现或副本仍存在 |

### 8.3 性能基线与门禁规格

- **基准产物**：`scripts/wai-bench.mjs` 扩展输出结构化 JSON：环境指纹（OS/架构/CPU/内存/Node/weave 版本/ground commit）、语料标识（repo+commit 或确定性生成器 seed + 文件清单 hash）、full/增量耗时、解析 P50/P95、峰值 RSS（非仅当前 RSS）、Provider 进程/worker 数量与回收次数、孤儿进程、partial/error 率、符号/边/unresolved/ambiguous、缓存命中/失效分布、SQLite 写队列/事务 p50/p95/WAL/checkpoint、重复读取次数/字节。
- **语料**：LP-0 固定 `bench/corpora.json`：小型/中型/大型（真实仓库固定 commit 或确定性生成器）与硬件档/跑测环境；PR 用快速合成小语料，定期 CI 跑中型/大仓；任何语料/环境变更需版本化记录，不允许用“约”数代替。
- **门禁阈值**：LP-0 建立基线文件后由用户批准写入配置；默认建议 PR 门禁：核心 P95 耗时/峰值 RSS 相对基线退化 >15% 且超过基线 3σ 失败；硬失败项：OOM/崩溃/孤儿进程/partial 异常增长/resolved 目标不存在/增量成本斜率接近线性（以比值/斜率测试判定）；阈值与批准记录纳入仓库，变更需评审。
- **运行期零网络**：在无网络/禁用 DNS 或 registry 的环境运行索引与 Provider smoke，断言无外连和安装期不访问 registry。
- **真实语义准确率**：按语言维护标注语料，报告精确率/召回率/置信度分布；语法 fixture 通过不等价于语义调用关系准确，未达阈值前按实际证据等级展示。

---

## 9. 风险与待确认决策（ADR）

### 9.1 风险

1. AST 误当类型检查，生成调用图假阳性 → 强制 analysisLevel/origin/resolution/confidence 分离 + 禁止 syntax resolved。
2. Grammar 维护、节点类型漂移、ABI/许可证问题 → pinned version、健康门禁、NOTICE、deprecation 流程。
3. WASM OOM/内存膨胀、解析器挂起 → `--liftoff-only`、worker 回收、超时预算、崩溃隔离。
4. 共享进程 Workspace 文档/取消串扰 → 有状态 LSP/Program 不跨 workspace；无状态 WASM 仅按请求上下文隔离。
5. 缓存未计入 grammar/Provider 版本/配置/外部工具版本 → 分层缓存键 + 变更失效测试。
6. 多 Provider 符号身份/边合并冲突 → normalizer 规则、证据保留、歧义不静默覆盖。
7. 安装期脚本执行与供应链 → `--ignore-scripts`、checksum/lock/许可/离线清单。
8. 以图规模代替任务效果 → LP-5 真值集与用户签核。

### 9.2 需要确认的 ADR

| ADR | 选项 | 建议 |
|---|---|---|
| ADR-LP-01 分发形态 | A. 共享 core 包 + 每语言薄 Provider；B. 单个多语言巨包 | 推荐 A；体积/隔离/独立版本可控；需扩展 `release-provider.mjs` 允许公共 core 依赖 |
| ADR-LP-02 语法运行时 | A. WASM-first，后续可选 native；B. 直接 native 平台包 | 推荐 A；先用同一试点对照，native 仅数据证明后立 ADR |
| ADR-LP-03 协议/关系演进 | 新开发阶段采用单一新协议 | 2026-12-24 用户裁决：不兼容旧 Provider；宿主、SDK、Provider、测试和制品同批升级，旧协议 fail-closed，不保留双读 |
| ADR-LP-04 路由/合并 | A. 分层 syntax + semantic，合并证据；B. 每语言单 Provider 独占 | 推荐 A（支持 graceful degradation），但 LP-1/2 先落单 Provider + 降级，合并规则渐进 |
| ADR-LP-05 外部编辑新鲜度 | A. 仅 Hook/手动刷新；B. 活跃 Workspace 对账/监听 | 2026-12-25 定版（见 `wai-unified-plan.md` Wave 5）：活跃 Workspace 有界监听 + pending 逐文件台账 + 查询期内容漂移校验 + 显式 stale banner/footer，监听降级明示并回退手动刷新；不新增轮询 |
| ADR-LP-06 CodeGraph 退场标准 | 以真值场景覆盖/错误/性能/新鲜度 + 用户签核 | 不以节点/边总数持平作标准；对比通过前不移除 |

---

## 10. 建议实施顺序

1. **先 LP-0**：统一枚举/协议/manifest、写实 normalizer、安装 `--ignore-scripts`/checksum、测试工具与基准；同步启动 LP-C01/C03/C04/C06 清理并登记清理债务。
2. **再 LP-1**：tree-sitter core + TS/JS 试点；验证 grammar/worker/preParse/范围/错误恢复/打包；清理重复协议壳与旧临时路径。
3. **同时优先 LP-2 的地基改造与清理**：去掉 `languages.length===1` 与硬编码语言表、manifest 路由、常驻生命周期、调度/WriteQueue、缓存键/来源修复，并删除被替换的旧路由/旧生命周期/死模块/重复诊断。
4. **再 LP-3**：Python、Go 正式语言包按 SOP 逐语言门禁；随后 Java/C#/Rust/C/C++；每接入一种语言同步退役对应 regex/临时实现。
5. **语义增强与分发**：先补 LSP/SCIP 可信语义与证据；再做 native/受管 LSP 的可选分发。
6. **最后 LP-5**：同仓真值集对比、外部编辑新鲜度解决、用户签核后退场 CodeGraph。

**验收底线**：任何语言层都不得把 AST 名字匹配说成跨文件语义解析；任何 resolved 边必须有目标符号存在与证据；任何降级（缺 grammar/健康失败/超时/截断/缺 LSP 环境）都必须显式出现在 analysisLevel、resolutionStatus、degradedReasons 与 Index Status 中。
