# WAI vs CodeGraph 性能对比（2026-12-24，含 P3-04/P3-05 第二轮）

- 语料：weave 仓库 `HEAD = e3f465a4` 导出快照（2,393 个跟踪文件），WAI 与 CodeGraph 使用同一份临时快照。
- 环境：Windows x64 / Node v24.19.0 / 24 逻辑核 / 32 GiB；WAI 最终数字为本轮代码在 `wai-bench-final-snap` 快照副本上的实测。
- WAI 模式：
  - `builtin`：内置语法兜底，无外部 Provider（首轮数字保留作参考）。
  - `ts`：`packages/weave-provider-typescript` 语义 Provider（协议 v2 / `workspace/open` / Program + `SourceFile` 缓存）。
  - 使用临时 data 目录 + 全局 cache，不改项目缓存；查询走只读 query worker（2 线程），主线程不阻塞。
- CodeGraph：`@colbymchenry/codegraph@1.6.2`，在快照目录内新建 `.codegraph`；遥测关闭；数据为同日同语料测量结果（含其 Rust native kernel）。
- 查询耗时为 4–5 次运行的中位数；CodeGraph CLI 数值含进程启动（~0.3s），WAI 为进程内 service 调用。

## 全量索引

| 实现 | 墙钟耗时 | 文件 | 符号/节点 | 边 | 状态 / 说明 |
|---|---:|---:|---:|---:|---|
| WAI builtin（首轮参考） | 41.2s | 2,318 | 46,499 | 12,209 | partial |
| WAI TS Provider（终轮） | 82.9s | 2,317（indexed；present 2,317） | 15,223 | 66,843 | partial，仅 `binary-skipped`；15,223 symbols / 66,843 evidence |
| CodeGraph | 56.5s（CLI 自报索引 9.7s） | 1,992 | 39,045 | 116,496 | DB ≈ 188 MB |

说明：两边语言覆盖与边模型不同（CodeGraph 包含大量 `contains`、imports、属性等关系），边数不能直接等价；WAI 的 `partial` 来自 `binary-skipped`，非 Provider 失败。

## 增量索引

| 场景 | WAI builtin（首轮参考） | WAI TS Provider（终轮） | CodeGraph |
|---|---:|---:|---:|
| 无变更增量 | 2.1s | 0.53s | 3.1s |
| 叶子文件修改 | 24.5s | **1.43s**（parsed 1 / reused 1,973） | 5.4s |
| 中心文件修改（`model.ts`） | 35.4s | **3.26s**（parsed 4 / reused 1,970） | 16.0s |
| 冷进程首次增量（叶子 / 中心） | — | **3.0s / 3.1s**（seed 全量后新进程实测） | 未单独测 |

说明：WAI TS 热态数字为 Provider 进程已持有 Program 的增量（同一次 `wai-compare` 运行内先全量后增量）；`SourceFile` 内容哈希缓存使未变文件不重解析，冷进程首次增量改走 scoped Program（请求文件 + tsconfig `.d.ts` 为 roots，按需加载 import 图），语义边与全量 Program 输出一致，延迟从约 15s 降至 3.0–3.1s。全量索引本次独立 seed 实测 79.2s（同轮基准脚本 82.9s，属运行波动）。终轮 `mergeSnapshotIntoStorage` 在 storage snapshot 上只处理变更/删除/元数据文件（叶子增量合并阶段约 20ms、中心约 0.2s），不再迁 6 万级 edges/evidence 行；`symbols_fts` 触发器随 symbols 同步。

## 查询速度

| 查询 | WAI builtin（首轮参考） | WAI TS Provider（终轮） | CodeGraph |
|---|---:|---:|---:|
| status | 49ms | **9ms** | 3,086ms |
| overview | 359ms | **1,021ms** | — |
| explore “buildArchitectureSnapshot” | 738ms | **1,104ms** | 2,212ms（explore） |
| explore “architecture provider indexing” | 643ms | **1,089ms** | 2,274ms |
| 按符号 explore（`symbols: ["buildArchitectureSnapshot"]`） | 424ms | **1,081ms** | — |
| symbol query | — | — | 1,057ms |
| callers | — | — | 733ms |

补充实测：只读 query worker 生效时，并发 `Promise.all(overview, overview, explore)` 期间主线程 20ms 定时器最大漂移 **16ms**（同步主线程回落时为 906ms）；符号查询走 FTS5 trigram（短查询/特殊字符回落 LIKE）。

## 总体判断

- **查询速度：WAI 领先**，尤其 status/overview/explore；CodeGraph CLI 查询含启动与库打开开销；WAI 重型查询已移出主线程，只读连接不阻塞主线程（WAL checkpoint 用 PASSIVE）。
- **全量索引：WAI 慢于 CodeGraph**（82.9s vs 56.5s；CodeGraph 带 Rust native kernel，WAI 当前仍走 WASM tree-sitter + TS Compiler API）；WAI 全量产出完整 1,974 个 TS/JS 文件语义图（15,223 symbols / 66,843 edges）。
- **增量索引：WAI 热态已反超**（叶子 1.43s vs 5.4s、中心 3.26s vs 16.0s）；冷进程首次增量经 scoped Program 优化后约 3.0–3.1s。
- **剩余待办**：P3-06 Rust native extraction kernel 尚未落地（无跨平台 native 二进制与打包通道）；当前保持 WASM/Node 回退路径，不以此报告声称 native 加速已完成。

## MCP 搜索对比：定位「图表 loading 蒙版渲染完成回调」关键修改（2026-12-24）

任务：找出 `ChartLoadingMask` 的渲染完成退出链路（定义、调用方、`onRendered` / `scheduleRendered` / `renderedCompositionKey` 的衔接）。当前仓库同一份代码上直接调用两套 MCP（WAI `/mcp/architecture` 项目 10，snapshot `a0545380…`；CodeGraph MCP / CLI 同仓 index，CLI 与 MCP 输出同源），未另开 worktree（两套索引均绑定当前项目路径，同版本对比更一致）。

| 路径 | 调用 | 耗时（warm 中位） | 返回量 | 定位结果 |
|---|---|---:|---:|---|
| WAI MCP | `architecture_find_symbol("ChartLoadingMask")` | **0.22s** | 1.4KB | 精确命中唯一函数 `ChartCanvas.tsx:208-235`，带 stableSymbolKey/span |
| WAI MCP | `architecture_explore(symbols:[key], budget=12000)` | **1.67s** | 8.6KB | 源码切片 + callers=2 + callees=1 + blastRadius（direct/transitive）+ budget 明细，无噪声 |
| WAI MCP 合计 | 两步 | **~1.9s**（首次冷启动 explore 10.6s） | **~10KB** | 直接得到调用链答案 |
| CodeGraph MCP/CLI | `explore "ChartLoadingMask onRendered scheduleRendered renderedCompositionKey ..."` | **~2.4s**（首次 6.1s） | 13.8KB | 命中 EChart/SigmaGraphCanvas/ChartCanvas 源码与动态渲染链接，但 45 symbols/7 files 混入 `LoadedPluginInfo`、pet/stage、SideQuestionDialog、conv-loading-tip 等 4 个无关文件，且 CompositionView/MapView 只给动态链接未给源码 |
| CodeGraph CLI | `context "ChartLoadingMask render completion loading mask"` | **~2.1s** | 3.4KB | 入口点摘要，信息少于源码+调用链 |
| 纯 ripgrep（无 MCP） | `rg` 六个关键字 | 1.08s | 50 行/6 文件 | 只能定位候选文件，仍需逐文件阅读拼调用链 |

结论：该任务下 WAI MCP 组合（符号检索 + explore）热态略快（~1.9s vs ~2.4s）、返回量更小且精确，带 callers/callees/blastRadius/budget，无无关符号噪声；CodeGraph 输出更偏源码原文、会跨词泛化召回无关文件；纯 rg 只适合做粗定位。WAI 首次 explore 冷启动 10.6s 是当前明显短板（后续可观察 query worker/DB mmap 预热）。

**实测暴露的 explore 缺陷与修复**：首轮 explore 返回 callers=`TreemapChart→useChartZoomPan`、callees=`useChartZoomPan→clampScale`，并非 `ChartLoadingMask` 的调用关系——`loadEdges` 20k 上限按 relation 排序在 74k 边仓库裁掉 references/imports，且 symbol-only 查询误按整个文件匹配。已修复（见 2026-12-24 DECISIONS / ARCHITECTURE-DETAIL）：symbol 检索与源码切片结果仍可直接使用；explore 的 callers/callees 修复前不可直接交给 Agent，修复后带正确 relation/fromName/toName，调用方为 CompositionView、ArchitectureMapView（references）。M3 14 例含 symbol-only 回归用例通过。


## WAI 输出体量与查询定向化（2026-12-24 追加）

追问「返回的内容是否太多，是否会占用太多上下文」后的实测与修复：

- 修复前 `architecture_explore(query:"TreemapChart", maxSymbols:3)`：MCP 响应 27,058B，其中 text 14,150B（pretty JSON，约 4.0k tokens）；`budget.truncated=true` 且 `sourceSlices` 被先裁剪为空，剩下的主要是含 40 位 symbolKey/evidenceKey 的 callers/callees；同时全量 `loadEdges` 在 74k 边快照上约 7.9s（daemon 与自动增量索引并发时体感更慢）。
- 修复后同一查询（默认 budgetChars=12000）：MCP 响应 24,731B，text 11,925B（紧凑 JSON，约 3.4k tokens），含 3 段 `sourceSlices`（function 体 + 截断头段 + 引用片段）、callers=4、callees=9（紧凑对象）、callPaths=5、blastRadius；REST explore warm 0.30–0.61s。
- 同轮把 change-context/impact 也改为定向边查询：change-context 3.8s→0.25s；impact 9.9s→~3.5s（其中 `runArchitectureCheck` 约 2.4s、未解析 to_ref 扫描约 1.1s，其余为定向查询）。
- 结论：WAI explore 的模型可见上下文降到 ~3.4k tokens（低于 CodeGraph explore 的 13.8KB ≈4k tokens），且本轮在 12k budget 内优先保留源码切片；需要更省上下文时可显式传更小 `budgetChars`（如 8000 → text 约 8.0KB ≈2.3k tokens）。

## 第二轮：预算公平裁剪 / 规则 facts / overview 瘦身（2026-12-24 追加）

四项并行评估落地后的实测（weave 项目 10，热态、无并发索引时）：

| 项目 | 优化前 | 优化后 |
|---|---:|---:|
| explore MCP text（默认 budget 12000） | 11.9KB（裁剪偏置，budget 6000 时只剩源码无元数据） | 11.9KB（~3.4k tokens），元数据与源码兼顾 |
| explore budget 6000 | — | 5.9KB（~1.7k tokens），各元数据段保留首条 + 源码切片按行截断 |
| overview 响应 | 16.4KB（providers 13.3KB） | **6.3KB**（providers 3.2KB） |
| impact 响应耗时 | ~3.5s（check 2.4s + unresolved 1.1s） | **0.46–0.55s** |
| change-context | 0.28s | 0.28s |
| check（当前无 approved 规则） | ~2.4s | **27ms** |

说明：explore 裁剪顺序改为贪心公平（先清 evidenceRefs/unresolvedEdges，再每次从最大的元数据段弹一项且每段至少留 1 项，之后才逐行截断 sourceSlices）；impact 的未解析扫描改用 `idx_edges_unresolved` 索引 + SQL 预筛（1.0–1.5s→45–117ms）；`runArchitectureCheck` 在无可评估规则时短路不再加载 facts，`loadRuleFacts` 改惰性 getter + 去 symbols/evidence JOIN（有规则时导入类规则只加载 imports/exports 边）；overview providers 只保留展示字段，完整诊断仍在 `/providers`。验证：architecture m1/providers/governance/health-metrics/m3 共 62 例通过，根/server/web tsc 通过。

## 第三轮：准确性修复与 live 复核（2026-12-24 追加）

- **预算是否影响上下文**：同一自然语言 query 实测 budgetChars 12000/6000/4000 对应 MCP text 11,955/5,965/3,980B（≈3.4k/1.7k/1.1k tokens）；精确符号查询仅 3.4KB，未触顶时 budget 不生效。
- **精度修复**：`resolveSymbols` 加相对最高分阈值后，`ChartLoadingMask render completion loading mask` 从 8 个符号（混杂 `RENDER`、`mask`、statusline render、GraphRenderer 等）收敛为仅 `ChartLoadingMask`；预算裁剪同步裁剪被删符号的 slices/callers/callees/callPaths，输出不再出现“符号列表删了但派生数据还在”。
- **三方对照（同 query `ChartLoadingMask onRendered scheduleRendered renderedCompositionKey`）**：WAI find_symbol+explore 约 4KB（~1.1k tokens，快、准但不跟局部回调）；WAI 自然语言 rich 查询 11.9KB（~3.4k tokens）且已修复符号混杂；CodeGraph explore 12.3KB（~3.5k tokens，含动态派发链与源码）；默认 Agent rg 定位 6.4KB（~1.8k tokens）不足以回答，`rg -C6` ~56KB（~16k tokens），读 6 个相关文件 ~96KB（~27.5k tokens）。
- **live 复核**：重装工作区新版 TS provider 并全量 reindex 后，`ChartLoadingMask` explore 的 callees 为 `cn`/`useT`（此前因旧 provider 副本 `@/` 别名 unresolved 丢失），说明当前 live 精度已恢复；`onRendered`/`scheduleRendered` 属 props/局部函数，仍不在 WAI 符号检索面内（CodeGraph 可见）。

## 第四轮：8 目标准确性修复与 live 复核（2026-12-25）

按用户「全部修复，并且需要根治。注意抽象」修复上一轮 8 目标对照暴露的 5 类问题，并重装工作区 TS Provider + 全量 reindex（snapshot `a794da90…`，partial 仅 `binary-skipped`）后 live 复核：

- **调用方聚合 / 测试降噪**：`deriveSessionStatus` callers 现为 5 条聚合项，含 `status`（`session-scope.tsx:114`，即 SessionScopeProvider）与 `statusOf`（`pet/aggregate.ts:78`）；`session-scope.test.ts:49,57,74,75,81,94` 与 `session-status.test.ts:36…262` 各自合并为一条 `lines` 数组并排在非测试调用方之后。
- **嵌套函数归属**：`clampScale` callers 由外层 `useChartZoomPan` 修正为 `clampView:55`、`zoomAt:79`；`deriveSessionStatus` callers 中 `statusOf` 不再记到 `aggregate`。
- **嵌套符号 / 局部回调**：`find_symbol("useChartZoomPan")` 已能列出 `bindHost`/`clampView`/`apply`/`zoomAt`/`reset`/`zoomBy`/`onWheel`/`onClickCapture`/`onPointerDown`/`onPointerMove`/`finishPointer` 等嵌套函数符号；`useChartZoomPan` explore callees 现含这些局部符号。
- **语法 Provider 调用解析**：Rust 等 tree-sitter Provider 的未解析 calls 在发布前按「同语言 + 唯一函数名」解析为 `partially-resolved`；单测覆盖 `main.rs` 的 `skipped_result` 回连 `extract.rs`，重名调用保持 `unresolved`。
- **精确名优先**：`find_symbol("loadRuleFacts")` 返回顺序为 `loadRuleFacts@facts.ts:51` 第一、`LoadRuleFactsOptions@facts.ts:47` 第二。
- **体量复核**：live `explore ChartLoadingMask`（默认 budget）MCP text **4,850B**（callers=2/callees=2/slices=1，未截断）；`explore clampScale` **3,469B**；`explore deriveSessionStatus` 11,995B（预算按 12k 截断）；`find ChartLoadingMask` 910B。

## 第五轮：重评 WAI 输出质量（2026-12-25，公共语义对齐后）

环境：项目 10 重装 workspace Provider 后全量 reindex（snapshot `c2c67df0…`，2400 discovered / 2357 indexed / 22,198 symbols / 103,535 edges，114s，partial 仅 `binary-skipped`）；CodeGraph 1.6.7 同仓索引。

精度（WAI MCP vs CodeGraph CLI `query/callers/callees --json`）：
- `find_symbol("loadRuleFacts")`：两边首项均为函数 `loadRuleFacts@facts.ts:51`，接口第二；WAI text 2,581B vs CodeGraph 5,922B。
- `deriveSessionStatus`：WAI callers 5 条聚合项，非测试为 `status@session-scope.tsx:114`、`statuses@session-status-store.tsx:703`、`statusOf@pet/aggregate.ts:78`，测试合并为两条带 `lines` 数组且排后；60 个调用行与 CodeGraph 完全一致（CodeGraph 另混入 6 条 import 行）。
- `clampScale`：callers `clampView:55`、`zoomAt:79`，callees `MIN_SCALE/MAX_SCALE`，与 CodeGraph 完全一致。
- `useChartZoomPan`：callers 2 条与 CodeGraph 一致；补上 shorthand reference 后 callees 与 CodeGraph 共同 12 项（CodeGraph 多 `clampView` 是把它归到外层，WAI 更精确归到内层 `apply`）。
- `skipped_result`（Rust 语法 Provider）：caller `analyze_request@main.rs:180/184/188` 与 CodeGraph 完全一致；不再把 `Vec::new()` 误连到同文件 `LineIndex::new`。
- `outgoingOf`：caller `buildExplore@explore.ts:542`（references）与 callee `loadEdgesFor/EdgeRow` 与 CodeGraph 一致。

体量与耗时（WAI find+explore 默认 budget 12000 vs CodeGraph query+callers+callees JSON）：
- `loadRuleFacts`：WAI 13.96KB vs CG 22.75KB；`deriveSessionStatus`：12.56KB vs 49.7KB；`clampScale`：3.99KB vs 6.8KB；`useChartZoomPan`：15.6KB vs 28.98KB；`skipped_result`：5.3KB vs 7.9KB；`outgoingOf`：7.06KB vs 7.0KB。
- WAI 单次 find 0.20–0.76s、explore 0.43–0.55s；CodeGraph 单次 CLI 0.5–0.75s 且通常需 2–3 次调用。
- `ChartLoadingMask` 任务：WAI find 910B/337ms + explore 4,850B/435ms ≈5.76KB（~1.6k tokens），源码切片精确覆盖函数体（208–235）、callers=`CompositionView`/`ArchitectureMapView`、callees=`t`/`cn`；CodeGraph explore 文本 12.3KB（~3.5k tokens），覆盖更宽（含 `onRendered`/`scheduleRendered` 动态链）。

本轮重评发现并修复的两处根因：
1. TS Provider `isDeclarationNameNode` 把 shorthand property 的 `name` 当声明名且 `resolvedTargetAt` 未取 shorthand value symbol，导致 `const zoomBy = ...; return { zoomBy }` 这类引用漏边；`zoomBy` callers 从 0 恢复为 `useChartZoomPan` references@203，`useChartZoomPan` callees 补回 `zoomBy`。
2. tree-sitter core/native 的 calls 只存裁掉接收者的裸方法名，唯一名解析可能把 `Vec::new()` 误连到同文件 `LineIndex::new`；现在 qualified/member call 标 `metadata.qualifiedCallee=true`，`syntax-call-resolver` 跳过，裸调用仍按同文件优先/全快照唯一解析。

剩余差距（如实）：
- Rust 语法 Provider 的 std 方法调用（`Some`/`to_string`/`new`）为 unresolved（无文件目标）；struct literal `FileResult {}` 不产 `instantiates`（CodeGraph 给出 `FileResult` instantiates/references），属语法级模型边界。
- WAI 将调用归属到内层函数（`apply`/`readSource`/`status`），比 CodeGraph 归到外层函数更精确但名字不如外层可读；外层符号的 callees 不再重复展示内层引用（CodeGraph 会在外层带出）。
- CodeGraph callers 混入 import 行，WAI callers 只保留调用/引用边；两边口径不同，按调用行比对 WAI 命中 100%。

**补充闭环（同轮，按用户「存在差距的地方 provider 可以根治闭环吗」）**：tree-sitter 通用 Provider 增加声明式 `nodes.instantiate`（JS core + Rust native 双实现），Rust spec 映射 `struct_expression`；call/instantiates 边对 qualified/member 调用保留完整 callee 文本并标 `qualifiedCallee`，`syntax-call-resolver` 同时解析 `calls`（function/method）与 `instantiates`（class/enum）。重装 Rust Provider 后全量 reindex（22,202 symbols / 103,652 edges），live `explore skipped_result` callees：`FileResult` instantiates → `extract.rs` 已解析，`file.to_string`/`reason.to_string`/`Vec::new` 以完整限定名 unresolved 呈现（不再显示裸 `new`）；剩余 `Some(...)`（Rust prelude 裸构造器，无接收者）保持 unresolved，语义 std 解析归 `weave-provider-rust-analyzer` LSP Provider。
