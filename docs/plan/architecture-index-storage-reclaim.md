# 架构索引库存储回收与写放大根治

状态：已收口（核心 df938dbf、可靠性/去重收尾 cec886ec；剩余暂缓项见文末归档，2026-12-29）

## 背景与实测

架构缓存库 `architecture.sqlite` 在活跃开发项目中持续膨胀：

- 文件 965MB：`page_size=4096`，`page_count=247,009`，`freelist_count=104,969`（约 430MB，42.5% 空闲页），`auto_vacuum=0`。
- `VACUUM INTO` 后 511MB / 130,610 页 / freelist=0（约 172s，证明 454MB 都是空洞/碎片）。
- `dbstat` 活跃数据分布：`analysis_cache` 261.1MB（占 51%）、`evidence` 31.0、`edges` 28.9、`edge_evidence` 25.1、`symbols_fts_data` 23.4、`symbols` 5.9，其余为索引/附属表。
- WAL 已由 `journal_size_limit=64MB` + 架构库 128MB `wal_checkpoint(TRUNCATE)` 控制；主库文件不受影响。
- `analysis_cache` 默认上限 `cache.analysisMaxBytes = 256MB`，当前 5,237 条目对应 2,457 个文件（历史版本累积），单条 payload 平均约 50KB。

## 根因

不是单一原因，是四层叠加：

1. **SQLite 默认 `auto_vacuum=0`**：DELETE 只把页放进 freelist 供后续复用，主文件永不缩小，也不自动还给 OS。
2. **`analysis_cache` 放在同一个主库里且体积占一半**：每次文件改动产生新 contentHash 条目、UPSERT 新 payload、`prune` 淘汰旧条目；这是高频删写 churn，却与架构快照数据混在同一文件里，把主库打成碎片并抬高水位。
3. **整份快照的删写**：全量重建/配置或 provider 指纹变化时新建 storage snapshot，旧 snapshot 由 `applyRetention(2)` 级联删除（20k symbols、90k edges/evidence、FTS 索引等），一次释放数百 MB 空页；且保留最近 2 份完整快照会让旧物理副本多存活一轮。
4. **增量发布的整行搬运**：`mergeSnapshotIntoStorage` 对本次重解析文件写入的新行执行 `UPDATE snapshot_id = base`，改复合主键成员并触发 `symbols_fts` 的 update trigger（删+插 FTS），放大了页 churn。
5. 上层还有冗余体积：`evidence` 与 `edge_evidence` 各 90k 行高度重复；FTS 再加一份符号文本——影响活跃体量而非空洞成因。

## 目标

- 架构库文件大小长期贴近「活跃数据 + 固定小比例余量」，不再随重建/编辑次数单调膨胀。
- 高频缓存 churn 不再污染快照数据文件；整份快照更替不再造成数百 MB 空洞长期占盘。
- 回收在运行时自动完成，不依赖人工停 daemon/VACUUM；代价是有界的后台写少量页，不阻塞索引入口与查询主路径。
- 一次迁移修复存量库（含已产生的 430MB 空洞）。

## 非目标

- 不改架构索引的外部 API/响应形状、不改变快照语义（查询仍读取一致快照）。
- 不做与存储无关的重构；不引入新数据库依赖。

## 评估结论（2026-12-29）

子 Agent 只读核对后的修正：

- **已存在 storage 指针机制**（schema v9 `storage_snapshot_id`、`withDataSnapshot`、merge 只搬本次新写入行），当前库只有 3 个逻辑 snapshot 指向同一份物理 storage；「retention 保留 2 份完整快照」不是当前 430MB 空洞的直接来源。
- **`analysis_cache` 仍是最大体积项**（约 261–274MB / 51%），且有 80 行 pinned 泄漏；分库必要，但迁移直接丢弃旧表即可（冷缓存），同时改 `pipeline.ts`、`service.ts`、`semantic-review.ts`（绕过封装直接 SQL）、`query-worker.ts` 死路径、`query-ops.ts` 大小上报、`removeArchitectureCaches`。
- **失败/取消构建的 staging 行是明确删源**：构建一开始就往新 snapshot id 写行，`fail()` 只改状态，下次 `createBuilding` 级联删整份；需在失败/取消/重启恢复时立即清数据行。
- **增量「发布不搬行」收益被高估**：单次增量只搬几百到几千行且当前实现已正确保证构建期查询一致性；最小根治先不重做，改 FTS trigger（纯 snapshot_id 更新不重建 FTS）。
- **`incremental_vacuum` 不能跑在只读 query worker**：需可写维护作业（独立连接、批量、`busy_timeout`、失败不追）；迁移 VACUUM 需后台维护作业 + 状态标记，不能阻塞 boot/主线程。
- 旧 storage 立即删除会改变旧逻辑 snapshot API 语义（现有 `architecture-m1` 测试与 compare/mergePreview 依赖），列为 P2 单独处理；`runQuery` 的只读连接不能做回收。

## 实施方案（按评审修订）

### P1 回收与迁移（解决 430MB 空洞）

1. 新库 `openRaw` 建表前设 `PRAGMA auto_vacuum = INCREMENTAL`（并写 `architecture_meta` 标记）；存量库维护作业一次性 `VACUUM` 切换模式、清空历史空洞并写标记，失败可重试、不阻塞 boot。
2. 增加 `maintainArchitectureStorage(dbPath)` 可写维护作业（走 query worker heavy 槽，独立连接）：检查 `freelist_count / page_count`（阈值 10% 且空闲 ≥ 1024 页），限额批量 `PRAGMA incremental_vacuum(N)`，末尾 `wal_checkpoint(PASSIVE)`；构建进行中跳过，busy 失败不追，后续触发重试；触发点为 `openEntry` 后与构建完成后。
3. 修 `analysis_cache` pinned 泄漏：构建开始清 pinned，崩溃后不会永久锁住缓存。

### P2 失败构建清理与旧 storage 释放

1. `fail()` / `recoverOnBoot()` 立即删除 staging snapshot 的数据行（各快照数据表 + graph_projections / workspace_changes），不留到下次 `createBuilding`；维护作业兜底清历史 failed staging。
2. 全量重建切换 active 后，已转移 runtime evidence 后释放无引用的旧 storage；先保持旧逻辑 snapshot 元数据与保留策略语义，需同步 `architecture-m1` retention 测试与 compare/mergePreview 引用路径。

### P3 缓存分库与卫生

1. `analysis_cache` 独立为同目录 `analysis-cache.sqlite`（自有 schema/`architecture_meta`/bytes trigger，`auto_vacuum=INCREMENTAL`），旧主库表 schema v13 `DROP TABLE analysis_cache`，靠 P1 回收 261MB。
2. 更新构造点与绕过封装处（pipeline/build-worker 传 cache、service 持 cacheDb、semantic-review 读写 cacheDb、query-worker status-cache、query-ops 状态上报单独出 cache 文件大小）、cleanup 清理两文件；混入 `removeArchitectureCaches` 已覆盖目录。
3. 评估命中率后再定是否降默认上限（暂保留 256MB 常量，避免无测量改默认）。

### P4 写放大优化（本轮捎带低风险项）

- `symbols_fts` 触发器只对文本列更新重建 FTS；搜索过滤改为 `symbols.snapshot_id`；`snapshot_id` 单列变更不再触发 FTS delete+insert。
- `edge_evidence`/`evidence` 去重、增量发布避免搬行留待遥测证明仍是主要 churn 后再做。

## 验收（修订）

- `auto_vacuum=2` 新库断言；存量 `auto_vacuum=0` + freelist 库迁移后 freelist 归零且数据完整；中断/失败可重试；不阻塞读。
- `incremental_vacuum` 阈值/批量/构建中跳过/busy 不抛错；回收后 freelist 占比低于阈值，checkpoint 后文件大小下降。
- 失败/取消构建后 staging 行被清理、无孤儿；连续失败 10 次文件/空闲页有界。
- 缓存分库：旧库迁移后主库缩小；新缓存库读写/prune/bytes meta/semantic review 缓存正常；pinned 崩溃恢复；status 分别报两个文件大小。
- 回归：连续 10 轮增量/全量/失败后文件大小不超过活跃数据约 1.2 倍；架构查询/图投影/workspace overlay/自动索引现有测试全绿；server/web tsc。


## 二次评估与收尾（2026-12-29）

二次评估结论：核心根治成立（文件不再无界膨胀、未发现损坏现有数据的路径）；P2 旧 storage 即时释放属于优化（当前 retention 以 storage 代际保留，最多 2 代、有界，改动会改变旧逻辑 snapshot API 语义），P4 搬行重构收益低。真正需要收尾的是维护/构建并发互斥与回收覆盖度：

- **维护与构建互斥**：`scheduleStorageMaintenance` 维护任务期间 `startBuild` 等待维护完成后再派发构建，避免迁移 VACUUM/批量回收与构建争锁导致首个构建失败；`openRaw` busy_timeout 提到 15s。
- **回收覆盖度**：单轮达到批次上限或仍高于阈值时 2s 后强制续跑；阈值从 10% 收紧到 5%。
- **迁移可靠性**：迁移条件同时检查 `PRAGMA auto_vacuum` 模式（防 meta 标记与模式漂移）；`wal_checkpoint(TRUNCATE)` 检查 busy 结果并回退 PASSIVE。
- **缓存卫生**：`openArchitectureCacheDatabase` 只在 corruption 时删缓存文件；semantic-review cache 字节按 UTF-8 计算；缓存文件名收敛为 `ARCHITECTURE_CACHE_DB_FILENAME` 常量。
- **失败清理纵深防御**：`cleanupFailedSnapshotRows` 排除 ready/partial 引用的 storage id。
- **删除 `edge_evidence`**（schema v14）：全仓无 SELECT，数据与 `edges`/`evidence` 重复；删除写入/更新/复制/清理点后活跃数据再降约 30–40MB，每条边少一次插入与索引写。
- **FTS**：补增量 merge/失败清理后的 FTS 孤儿断言；`symbols_fts.snapshot_id` 为陈旧列，搜索过滤只认 `symbols.snapshot_id`（由 `query.ts` 测试固化）。

P2 旧 storage 释放暂不做（当前有界）；P4 搬行保持不变、FTS 外部内容化与 evidence 其他冗余暂缓。活库落地后：schema v14、`auto_vacuum=2`、`page_count=58560`（约 229MB）、`freelist_count=0`。

## 剩余暂缓项归档（2026-12-29）

核心根治已落地（`df938dbf` + `cec886ec`），以下经二次评估判定为「有界/优化项」，统一归档，待触发条件出现再单独评估实施：

| 项 | 评估结论 | 当前状态/上界 | 未来触发与落点 |
| --- | --- | --- | --- |
| P2 旧 storage 即时释放 | 非根治必需；retention 以 storage 代际保留最多 2 代，有界；立即删除会改变旧逻辑 snapshot API 语义（旧 snapshotId 查询/compare 返回） | 保持现状：磁盘上界约 `2× 活跃快照 + <5% freelist`；当前活库只有 1 个 storage 代际 | 若全量重建频繁导致峰值磁盘不可接受：按「代际保留」设计改 `snapshot-store.ts` retention/publish、`workspaces/ops.ts` snapshotRef、`queries/query-ops.ts`、`service.ts requireSnapshot`，旧 snapshotId 改 404；同步 `architecture-m1` retention、providers、m4 测试 |
| P4 增量发布不搬行 | 当前 `mergeSnapshotIntoStorage` 仅搬本次重解析文件的新行（几百到几千行），且与 publish/retention 同事务保证一致性；搬行收益低于构建期读隔离风险 | 保持现状；FTS 触发器已去掉 snapshot_id 变更重建 | 若遥测显示搬行仍占主要写放大：另设计构建期 staging/临时表隔离再改，不改现有原子性 |
| FTS 外部内容化 | `symbols_fts_content` 等约 12MB，改动面较大；`symbols_fts.snapshot_id` 已是陈旧列（搜索只认 `symbols.snapshot_id`） | 保持现状；需在 schema 注释/查询侧固化只按 symbols 过滤 | 若索引库继续偏大或 FTS 写成本突出：评估 fts5 external content 或去掉 content 存储 |
| `evidence` 与 `edges` 其余冗余字段 | `evidence` 有真实查询与规则依赖（`query.ts`、`rules/facts.ts`、`intelligence/common.ts`），仅 `edge_evidence` 可安全删除（已做） | `edge_evidence` 已删除；`evidence` 保留 | 需做证据去重或字段归一化时单独评估 facts/规则查询链 |
| `analysis_cache` 进一步压缩/上限下调 | 当前默认上限 256MB，实测两次增量为 cacheHits=0，收益待遥测 | 保持 256MB 常量与独立库；缓存库自身已开 incremental auto_vacuum | 补命中率遥测后再评估下调默认上限或压缩 payload；per-hit `touch+pin` 批量更新、semantic-review 缓存纳入 prune 也可同批做（`analysis-cache.ts`、`semantic-review.ts`） |
| `storage-maintenance` 长任务占 heavy 槽 | 维护与构建已互斥，2 worker 下仅 1 个 heavy 槽；1GB 级迁移期间 overview/explore 等 heavy 查询可能排队 | 当前接受：fast 查询可用另一 worker；迁移为低频一次性 | 若大库迁移体验成问题：拆独立 maintenance worker 或把维护降级为专用队列 |

