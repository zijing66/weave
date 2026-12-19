# 转录派生面索引与存储重构计划

## 背景与实测

旧会话首次打开时，claude 的 5 个转录派生面各自从 offset 0 扫描到 EOF：

| 面 | 286.1MB / 68460 行转录首扫耗时 | 结果量 |
|---|---:|---:|
| narration | 2850ms | 1556 段 |
| rewinds | 1177ms | 0 条 |
| commands | 646ms | 22 条 |
| widgets | 2145ms | 75 条 |
| prompt-origins | 891ms | 20 条 |
| 合计 | ≈ 7.7s | |

单遍原始读取 + `toString` + 预筛：1373ms。候选行中 widget 30230 行、真实调用仅 75 条。

## 评审后的 MVP 计划（保留，未实施）

1. **低风险微优化**
   - widgets 预筛：`callOf` 先 `includes('mcp__')` 再 parse；`resultOf` 先取 `tool_use_id` 查 `calls` 再 parse；按 part 类型分流。
   - commands 从 `readNewLines` 整数组改逐行回调。
   - rewind 链记账去正则、改字节比较。
2. **Claude 进程内共享 `TranscriptIndex`**
   - 放 `weave-harness/src/shared/`，按 transcript path 缓存 cursor + 5 个 consumer 状态。
   - 显式、按 harness 作用域、按需激活注册，不靠模块加载副作用。
   - 单次扫描逐行分发；行用 `Buffer` + 惰性解码，ASCII 标记走 `Buffer.indexOf`。
   - 异步分块 + 时间片让出 + 同 path inFlight 合并。
   - 暂存状态 → 成功原子提交；reset 全 consumer 重建；consumer 错误隔离返回 `null`；瞬时读失败保留旧状态。
   - 返回不可变快照；LRU 路径数 16–24 + 字节预算。
   - 退役 `cachedPromptOrigins` 的 mtime 缓存，收口到索引。
3. **保持现有 REST 端点与 surface 接口不变**
   - 不加 `untilOffset`，不改 watermark 响应，不改前端 query key。
   - 加载蒙版继续等各历史面 ready，但共享一次扫描。
4. **后置项**
   - 持久化增量快照（先解决状态可序列化、server 注入 cacheDir、更强文件身份校验、写盘节流与隐私）。
   - 严格水位线 cutoff（仅 append-only 面可选）。
   - worker_threads。
   - 懒加载/范围化旁白与前端 `insertNarrationSegs` / `dedupeNarrationClose` 优化。
   - usage / edits / images / activity 纳入共享索引。

## 彻底重构候选（探索中）

参考 MySQL 索引与 MVCC：把转录派生数据单独存储为可重建的物化索引，使用事件序列 + 版本列（`born_seq` / `retired_seq`）+ 快照读，覆盖 rewind 分支与加载水位线一致性。详细设计见会话记录，待评审后补充。

## 原型验证（2026-12-19）

独立模块：`packages/transcript-store`（不依赖 weave 其他包，仅用 `node:sqlite`）。

- 通用模型：`transcript_sources`（摄入游标/文件身份）、`transcript_events`（追加事件）、`projection_facts`（`kind/key/seq/born_seq/retired_seq/at/payload_json` + 索引）。
- 通用操作：`commitIngest` 事务提交事件/事实/退休操作与游标；`readFacts` 按 `snapshot` 做版本可见性查询；`deleteScope` 重建。
- 原型投影器：`bench/claude-prototype.ts`（Buffer 级预筛 + 惰性解码，覆盖旁白/回退点/回退标记/命令/widget/prompt 来源）。
- 回退快照校验：`bench/rewind-check.ts` 通过（回退前快照仍见旧消息，回退后当前视图只剩新分支，旧行保留 `retired_seq`）。

### 本机 286.1MB / 68460 行实测

| 指标 | 结果 |
|---|---:|
| 单遍读取 + 解析 + 写入总耗时 | 1614ms（解析 1248ms + 提交 366ms） |
| 事件 / 事实 / 退休行 | 68460 / 2043 / 51 |
| 事件循环最大 timer lag | 27.5ms |
| DB 体积 | 6.99MB |
| 查询 narration（1514 行） | 13.5ms |
| 查询 rewind_point（259 行） | 9.0ms |
| 查询 command+output / widget / origin | <1ms |
| 重新打开 store 并查询 narration | 21ms |

对比当前 5 面首扫合计约 7.7s：冷摄入约 1.6s，后续查询毫秒级；且回退/快照语义由版本列直接支撑。

## 完整实施（2026-12-19）

模块通用名：`packages/transcript-store`（`@weavecode/transcript-store`，不依赖 weave 其他包，仅 `node:sqlite`）。

- **存储层**（`src/store.ts`）：schema v3；`transcript_sources` 记录 scope/source/harness/generation/fileIdentity/ingestedOffset/ingestedSeq/projectorState/checkpointHash；`transcript_events` append-only；`projection_facts` 以 `kind/key/seq/born_seq/retired_seq/at/payload_json` 存版本化事实，读视图按 `born_seq <= snapshot AND (retired_seq IS NULL OR retired_seq > snapshot)` 做 as-of 查询；`commitIngest` 单事务提交事件/事实/退休操作/游标，`reset` 重建 scope；`synchronous` 可选 `off`（可重建缓存省 fsync，默认 `normal`）。
- **摄入层**（`src/ingest.ts`）：异步分块读文件（默认 1MiB，`setImmediate` 让出事件循环）、只消费完整行、尾部半行留给下次；按 `fileIdentity` + `size >= offset` + 前/后 64KiB 校验和 + projector 状态恢复判定增量，否则 generation+1 全量重建；分块提交（默认 10k 行）降低事件循环延迟，中间批不写 projector 状态、最终批一次写入（中途崩溃下次因状态缺失自动重建）。
- **MCP 面**（`src/mcp.ts`）：`createTranscriptStoreMcp(store)` 暴露只读结构化工具 `transcript_snapshot` / `transcript_query_facts` / `transcript_list_sources` / `transcript_stats`，带 input/output JSON Schema 与 `structuredContent`；**当前未注册进 weave daemon，仅保留实现**。
- **harness 投影面**（`weave-harness/src/driver/transcript.ts`）：`TranscriptProjectorSurface` 非能力槽，harness 只负责解析与回退语义；claude 实现 `claude/transcript-projector.ts` 覆盖 narration / rewind_point / rewind_mark / command / command_output / widget_call / widget_result / prompt_origin，复用 `stepRewind` 与回退状态，Buffer 级预筛 + 惰性解码；`rewind.ts` 导出 `createRewindState` 与 Buffer 版链记账，链账批量裁剪避免 O(n²)。
- **server 接入**（`daemon/transcript-store.ts`）：`TranscriptStoreService` 按会话串行摄入，缓存库落 `<cache>/transcript-store.sqlite`（`synchronous=off`，可重建）；旁白、回退、回退点、命令执行、widget、prompt 来源路由优先读 store，失败/无投影面回落原有扫描路径；daemon 优雅停机关闭句柄。
- **本机 321MB / 138898 行完整实现实测**：分块摄入 3.8s（单批 3.9–4.1s），事件 138898 / 事实 4188 / 退休 4；查询 narration 46–69ms（2545 行）、rewind_point 9–13ms（730 行）、widget 11–15ms、prompt_origin 3–5ms、as-of narration 18–27ms；DB 12.7–14.6MB。

