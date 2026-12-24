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
