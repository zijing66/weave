# WAI 设计文档评审与可落地实施方案

> 评审对象：`WAI-Architecture-Design.md`（整合版 v1.0，2026-12-21，约 2360 行）
> 评审方式：4 组只读子 agent 并行对照本仓库真实实现（daemon 装配、db/paths、worktree、MCP、Hook、Web、依赖与测试约定）
> 结论摘要：**方向正确（Static-first / Provider-first / 只读基线先行 / 不新建 Daemon 与 Registry / Evidence 与治理分离），但作为「实现规格」存在若干与仓库现状直接冲突的硬伤，且范围偏大。M0 合理但需补可执行入口；M1 需要收窄。**

---

## 一、必须先修正的硬伤（按严重程度）

### 1. 存储落点与数据目录三档规则冲突
- 设计 §24.1 建议 `$WEAVE_DATA/architecture/<project-id>/architecture.sqlite` + `artifacts/` + `cache/`。
- 仓库唯一路径口径是 `packages/weave-server/src/db/paths.ts:16-38` 的 `dataRoots()`：`data/`（迁移带走）/ `local/`（本机专属）/ `cache/`（可弃），且**不存在 `$WEAVE_DATA` 环境变量**（是 `WEAVE_DATA_DIR`）。落地盘一律先在这里登记。
- 设计把「可重建索引投影」和「approved Module/Rule/ADR 等不可重建治理知识」放在同一个 `architecture.sqlite`，档位语义冲突：
  - 可重建索引 → `cache/architecture/`
  - 不可重建治理知识 → 要么以项目 `.weave/architecture/*.yaml` 为唯一事实源（推荐，DB 仅投影），要么独立 `data/` 库并扩展备份/恢复。
- 现有 `backup.ts` 只打包主库白名单表、market、uploads；`move.ts`、`backup-restore.ts` 同样只认 `weave.db`。新库不会自动进入备份/迁移/恢复。
- 每 Project 一个 SQLite 与现有单 `weave.db` 的迁移（`db/migrations.ts` `VACUUM INTO` 备份）、损坏隔离重建（`db/recovery.ts`）、Windows 文件占用改名（`db/db.ts:50-56`）都不匹配；要么把它定位为 cache 档可丢弃、损坏重算，要么复用主库体系。**设计没有交代。**

### 2. Workspace / Worktree 假设与仓库现实不符
- 仓库**没有** `WorktreeManager`、**没有** `worktree.removing` 等生命周期事件。
- 现实：会话级 worktree 最小切片——路径固定 `.weave/worktrees/<sessionId>`、分支 `weave/session-<id8>`、登记在 `<cache>/hooks/session-worktrees.json`（`worktree/registry.ts`、`worktree/git-exec.ts:40-50`）、15s sweep 在会话退出合并成功后立刻清理（`worktree/sweep.ts:71-121`），冲突保留；`pruneOrphanWorktrees` 已定义但生产代码没有调用点。
- Workspace 身份（§23.3）再引入独立 `workspaceId` 会与 `SessionWorktreeEntry`（以 `sessionId` 为键、含 `pending-` 占位）双轨漂移。建议映射到 `sessionId`（pending 认领时改绑），路径只作属性。
- 项目归档/删除路由（`routes/projects/lifecycle-routes.ts`）目前没有 worktree/外部索引清理逻辑。

### 3. 项目身份与 Schema 不一致
- `projects.id` 是 `INTEGER PRIMARY KEY AUTOINCREMENT`（`db/schema.ts:12`），REST/路由/MCP 均为数字 `projectId`；设计 §10/§25 用 `project_id TEXT PRIMARY KEY`，并新建 `projects` 表（含 `repository_id`、`root_path`），与「不另建 Project 身份」自相矛盾。
- 修正：直接用整数 `projects.id`；删掉重复的 `projects` 表，项目路径/活跃基线从主库与 snapshots 派生。

### 4. `.weave/architecture/` 在现状下进不了 Git
- `weave init` 把 `.weave/` 写入 `.git/info/exclude`（`weave-cli/src/init/git-exclude.ts:26-28`），且 `.weave/.gitignore` 为 `*` 仅放行 `plugins/`（`init/executor.ts:239-243`，2026-11-13「init 完全无污染」裁决）。
- 若知识文件要入库，必须改 `git-exclude.ts`、嵌套 `.gitignore` 生成策略、`git-commit.ts` 的固定提交候选路径和 `uninstall.ts` 清理判据；否则应换落点或明确只留本机。

### 5. MCP 接入面遗漏与自相矛盾
- 新增内置 MCP 不止改两处：至少 `daemon/mcp/registry.ts`（`MCP_SERVERS`）、新建 `daemon/mcp/architecture.ts`、`daemon/mcp/index.ts`、`install/builtin-mcp.ts`（`BUILTIN_MCP_SERVERS`）、`daemon/mcp/__tests__/registry.test.ts`（硬编码 7 枚服务、工具清单、逐工具 REST 对账）；若 `roleRepo` 还要碰 `rpg/provisioning*.ts`。
- 每个工具必须带 `outputSchema`（`registry.ts:38-43`），且工具只转发 daemon REST；设计 §33.1 的 `architecture_change_context`、`architecture_evidence` 在 §34 没有对应 REST 路由，对账测试会挂。
- §33.1 把 `compare_workspaces` 放「首批工具」，但完整 Worktree Overlay 排在 M4——工具清单与路线图自相矛盾。
- 「提案写入和审批需要更严格权限」：现有认证只有本机令牌 / 项目 Bearer / superagent 标记，无用户、无 RBAC；必须明确审批只收本机令牌（或 dashboard 会话）。
- Antigravity 暂无 MCP 面（`CLAUDE.md`），`audience: universal` 意味着该 harness 只能走 REST/Skill。

### 6. Hook / Harness 能力面表述需改正
- 没有运行期 `Harness Capability Registry`；能力是 `weave-core` 编译期表（`HARNESS_EVENTS`、`INJECTABLE_EVENTS`、`HARNESS_LIFECYCLE`）+ `weave-harness/src/driver.ts` 24 能力槽。新增能力须走 harness 抽象纪律，server 不写 harness 名分支。
- 注入事件因 harness 而异：claude 5 个、codex/antigravity 3 个（codex 无 `PreToolUse`；antigravity 的 `PreToolUse`/`PostToolUse` 实测未触发）；注入依赖 `weave init` 生成的 capture hook 与 mirror/outbox 机制。
- 现有 `WatchService` 只盯 harness 资产目录，不盯源码；源码索引的现行做法是 `.git/index` 指纹 + TTL 拉取（`project-file-service.ts`），不是常驻 watcher。

### 7. 前端路径与规范现状
- `packages/weave-web` 不存在；实际在 `packages/weave-server/web/`，没有 `features/` 目录（应落 `web/src/components/architecture/`）。
- 已有依赖：`@tanstack/react-query`、`@xyflow/react`、`echarts`、`mermaid`；**没有** d3（仅 mermaid 传递依赖）、cytoscape、sigma。Treemap/Sunburst/Matrix 优先用现有 ECharts；Map 用现有 React Flow；ADR-005 先记录零新依赖方案。
- 设计未提仓库强制规范：`useUiMode()` 两轴响应式（组件不得裸写 matchMedia）、共享弹层基元、全站 i18n 字典、视图态不进 URL、SSE 单通道（新增 `dataBus` 的 `DataKey` + invalidate，不新开 EventSource）、源码 ≥800 行拆分。
- 指标数据源缺口：Test Coverage/Uncovered Lines、Bundle Size、Ownership、Agent Activity 当前没有数据源，不能默认作为面积/颜色指标。

### 8. 治理模型内部矛盾
- §8 定义 5 态 `observed/inferred/proposed/approved/deprecated`，但 `ArchitectureModule.status`（L338）与 `ArchitectureRule.status`（L1240）只有 3 态，无 `observed/inferred` 落点。
- §8 说 approved「按规则强度」但 `ArchitectureRule` 无 enforcement/强度字段（`severity` 是 finding 严重度）。
- Exception 只有表名，无 scope/理由/审批人/过期/撤销/匹配语义，却在 M2 验收要求「有范围和到期/撤销策略」。
- §34 REST 缺审批动作（approve/reject/defer）、Exception 管理、Module 编辑确认、Review 队列查询、Baseline 提升。
- §25.5 一次列了 14+ 张表（provider_instances/leases、snapshot_artifacts、workspace_baselines、cleanup_tombstones、index_jobs、全部 architecture_*），与 M1/M2 交付边界没有对应。
- `.weave/architecture/decisions/ADR-*.md` 与 `docs/DECISIONS.md`（append-only）、`docs/ARCHITECTURE.md`、`docs/ARCHITECTURE-DETAIL.md`、`CLAUDE.md ## Architecture` 的权威关系与同步方向没定义，容易形成第三套文档。
- AI 语义审查：现有 `ai/chat.ts` 是流式 SSE 直写 `ServerResponse`，`decision` 是 Jev 兼容 yes/no 打分，都不能直接做「返回证据的结构化审查」；需新增非流式内部调用或明确不复用。且未定义用哪套配置、隐私/成本上限、未配置时降级为 `semantic-review-unavailable`。

### 9. Provider / 并发 / Windows 现实限制
- 仓库无 tree-sitter / ts-morph / oxc / swc / LSP 客户端依赖；`typescript@5.6.2` 只在 devDependencies，且伞包约 +22MB；作运行时依赖必须移到 `packages/weave-server/package.json` 的 `dependencies`（`pack-weave.mjs` 只收 dependencies）。
- 仓库 SQLite 是同步 `node:sqlite` `DatabaseSync`（`db/db.ts:3`），大表写入会阻塞事件循环；只有「Writer Queue」不够，需要 worker/子进程或分块事务 + 让出事件循环（transcript-store 有分块提交先例），并明确 `synchronous` 档位。
- 仓库是多连接现实（主库、inbox worker、settings store 各自开连接），不是天然单连接。
- Windows：npm shim 是 `.cmd`（spawn 不带 shell 会失败）；Job Object 只在 Runtime Host 加载 koffi、且无进程数限制；sidecar 需走 `spawnOutsideJob`（WMI 不继承 env）、端点认领、空闲自退与孤儿清理（screen-capture 已有先例）。
- 非 git 项目可注册（`lifecycle-routes.ts`），Baseline/Snapshot 需允许无 commit，以 manifest hash 作为身份。
- GitNexus 链接 `github.com/nxpatterns/gitnexus` 离线无法核实（常见同名项目在个人账号下）；ADR-001 应先记录 commit SHA + license 再定性。

---

## 二、范围收敛建议（分期）

设计自身的原则（§0.2/§69/§70）是对的，但各里程碑内部偏大。建议：

| 里程碑 | 设计原范围的问题 | 建议收敛 |
|---|---|---|
| M0 | 交付物含空壳「Provider Capability Matrix」；无执行入口 | 改成交付「环境与工具可用性探测报告」；以 `weave architecture baseline` CLI 子命令落地，不启 daemon、不建库、默认只输出报告，`--write` 才出 proposal 草稿 |
| M1 | 同时并列 SQLite + Overlay + Provider Registry + TS Provider + LSP Adapter + SCIP Spike + AST fallback + 增量 + 状态 API + 多 Worktree | 只做：cache 档可重建快照 + in-process TypeScript 语法/轻量语义 + 单 Provider + 增量 + 状态 API；LSP/SCIP/AST fallback 拆到 M1.5/M2 |
| M2 | 治理一次全落 | Module/Rule（先 4-5 条有文档锚点的静态规则）/Proposal/Exception 基本 API + Knowledge Review 单页 |
| M3 | 12 个 MCP 工具 | 首批 4-5 个只读工具（overview / get_module / find_symbol / change_context / check）；`compare_workspaces` 随 M4，`propose_change` 随 M2 API 完成后补 |
| M4 | — | Worktree Overlay 完整实现、A/B 比较、清理 reconciliation |
| M5 | 17 个 UI 页面 | 先 3 页（Overview、Composition：Treemap/Sunburst/Matrix 三 tab、Knowledge Review），其余合并/后置 |

其他收敛点：
- Provider 传输先只做 `in-process`（TS 编译器 API）+ 预留外部进程一种；状态机先 `queued/parsing/ready/partial/failed/stale`，其余后补。
- Index Pipeline M1 收敛为 Discover → Classify → Parse → Normalize → Persist(building) → Publish(ready) 六段。
- M1 最小表 7-8 张：`workspaces`、`index_snapshots`、`active_snapshots`、`snapshot_files`、`symbols`、`edges`、`evidence`、可选 `analysis_cache`（不要 `ref_count`，按 LRU/可达集 GC）。删/推迟 `projects`、`workspace_baselines`、`cleanup_tombstones`、`provider_*`、`snapshot_artifacts`、`index_jobs`、`workspace_changes`、`architecture_*`（M2 读 YAML）。
- Snapshot 符号/边表以 `snapshot_id` 为前缀意味着每 Workspace 整份物化，与 §19.2「不复制整份 Baseline 图谱」矛盾——文档需明确 M1 是先物化，delta/CoW 后置。
- 补上缺失的落地约束：单项目/单文件/单快照磁盘与行数上限（可借 `MAX_INDEX_FILES = 300_000`）、忽略规则（node_modules/dist/生成目录/`.weave/` 自身）、daemon 重启把残留 `building` 置 `failed`、WAL checkpoint 与小事务发布（发布事务只切指针）、快照/缓存保留代数。
- 规则不要与现有 `CLAUDE.md ## Architecture` 和 `.claude/skills/weave-repo-architecture-review` 重复，规则应带 `docRef` 指向现有文档锚点。

---

## 三、可落地的最小实施内容

### M0 — Architecture Baseline Scanner（只读、无 DB、无 Provider 框架）

落点（不新建 npm 包）：
- `packages/weave-core/src/architecture/model.ts`：纯类型与常量表（`BaselineReport`、`ModuleCandidate`、`Evidence`、`AnalysisLevel`、`ResolutionStatus` 等）。
- `packages/weave-server/src/daemon/architecture/baseline/`：`scan-files.ts`（复用 `project-index-scan.ts` 的 `listViaGit/listViaWalk` 与忽略规则）、`package-graph.ts`（package.json / pnpm-workspace / tsconfig paths+references）、`import-graph.ts`（先用轻量正则或 ripgrep，避免引入 typescript 运行时依赖）、`doc-inventory.ts`（列出现有架构文档与章节行号）、`module-candidates.ts`、`env-probe.ts`（替代「Provider Capability Matrix」）、`report.ts`（确定性 JSON + Markdown，结论均带 `path:line`）。
- `packages/weave-cli`：新增 `architecture baseline` 子命令（`--project`、`--out`、`--json`、`--write`），默认不改项目文件。
- 测试：`__tests__` 用 `mkdtempSync` fixture（workspace 子包、tsconfig paths、无 git、symlink 环、node_modules/.weave 忽略），设临时 `WEAVE_DATA_DIR`。

验收：
1. 对 weave 仓库产出包列表、包间依赖、tsconfig 别名/workspace 引用，关键结论带证据。
2. 无 git 走 walk 回落；symlink/junction 不越界；超限标 `truncated`。
3. 默认不写项目文件；`--write` 不覆盖已有用户文件。
4. `npx tsc -b`、相关 vitest（`--maxWorkers=1 --dir <主工作区>`）全绿；无新依赖；源码 <800 行。

### M1 — Static Code Intelligence v1（TS/JS、单项目、当前工作区）

- 依赖：`typescript` 提到 `packages/weave-server/package.json` dependencies（或先只用 `ts.createSourceFile` 语法层，语义层标可选）。
- `packages/weave-core/src/architecture/`：Provider 能力静态枚举、EdgeRelation、EvidenceSource、SnapshotStatus 子集。
- `packages/weave-server/src/daemon/architecture/`：
  - `providers/registry.ts`（对齐 `HarnessRegistry` 的 `register()` 返回 disposer、`byCapability()` 风格）
  - `providers/typescript/`（`ts.createSourceFile` 语法级；`ts.createProgram` 只读 CompilerHost、tsconfig extends/references/paths、解析失败边标 `unresolved`）
  - `provider-host.ts`（M1 仅 in-process 并发上限/超时/取消）
  - `index-pipeline.ts`（复用 `project-index-scan` 的发现与 `gitStamp`；分块写、让出事件循环）
  - `snapshot-store.ts` + `schema.ts`：`db/paths.ts` 新增 `getArchitectureDir()`，落 `<cache>/architecture/`（先单库，按 `project_id INTEGER` 区分；ADR-006 待用户拍板）；`PRAGMA user_version` 迁移、WAL、损坏可删重建。
  - `routes/architecture.ts`：`GET /projects/:id/architecture/status`、`POST .../reindex`、`GET .../snapshots/:sid/symbols|edges`（分页）；挂 `server.ts` `handleRequest`，自动吃 `/projects/(\d+)` token 作用域。
- 装配：服务构造挂 `boot.ts`；后台预热挂 `boot-background.ts` 的 `runBootTask`；释放挂 `stoppers`。

M1 可测验收：
1. 无 `node_modules`、有类型错误的 fixture 仍产出语法符号与本地 import 边，状态 `partial`、reason 明确，不执行安装/构建/项目脚本。
2. 有 tsconfig paths 时跨包本地边 `resolved`；外部包边 `unresolved` 不报错。
3. 修改 1 个文件仅重解析该文件；未变文件复用内容 hash。
4. 快照原子发布：失败/中断时 `active_snapshots` 仍指向上一个 `ready`；半成品不可见；旧快照有保留上限。
5. 重启后残留 `building` 归 `failed`；损坏 DB 删除重建；项目归档/删除有清理钩子。
6. Windows：DB 路径统一 posix 相对；大小写/长路径/symlink 有测试。
7. 不新增原生依赖；记录 weave 仓库首次索引耗时/文件数/符号数/边数/内存峰值，不写死阈值。

---

## 四、需要你确认的决策（按阻塞程度）

1. **架构库形态与档位**：M1 索引库按 cache 档可重建（推荐：`<cache>/architecture/`，单库按 project_id 区分；每项目一库作为 ADR-006 后续评估）？还是坚持每项目一库并放 `data/`、接入备份/迁移？治理知识是否以项目 `.weave/architecture/*.yaml` 为唯一事实源、SQLite 只做投影？
2. **`.weave/architecture/` 是否进 Git**：若进 Git，是否接受修改 `weave init` 的 `.weave/` exclude / 嵌套 gitignore 策略（与 2026-11-13「init 完全无污染」裁决有张力）？还是换到 `docs/` 等已有会入库的位置？
3. **项目/Workspace 身份**：WAI 直接用整数 `projects.id`？Workspace 是否就等同会话 worktree、以 `sessionId` 为键（pending 占位认领后改绑）？是否需要索引非会话/手工 `git worktree`？是否允许给 `cleanupSessionWorktree`/`sweepWorktreeMerges` 加回调，还是只靠登记表 + git 状态 reconciliation？
4. **M0 交付形态**：是否同意 M0 做成 `weave architecture baseline` CLI 子命令、不启 daemon、不建库、默认只输出报告？是否只先跑 weave 自身？
5. **`typescript` 运行时依赖**：接受伞包 +约 22MB 并把 `typescript` 移到 `weave-server` dependencies 吗？还是 M1 只用轻量语法解析、typescript 仅检测用户本地存在时可选启用？
6. **M1 是否需要 LSP/SCIP 进验收**：是否同意 M1 只做 in-process TypeScript（语法 + 轻量语义），LSP Adapter/SCIP Spike 推迟到 M1.5/M2？外部 Provider 的“用户已安装才可用”边界是否接受？
7. **治理与审批权限**：Proposal/Exception 的审批是否只允许本机令牌 / dashboard 会话，拒绝项目 Bearer（视为 Agent）？是否需要操作者记录（现有认证无用户概念）？
8. **AI 语义审查通道**：复用 `ai.*`（OpenAI 兼容，需新增非流式内部调用）还是 `decision.*`？是否允许把源码片段发给外部 provider？未配置时降级为 `semantic-review-unavailable` 是否接受？
9. **文档权威源**：`docs/ARCHITECTURE.md` / `ARCHITECTURE-DETAIL.md` / `DECISIONS.md` / `CLAUDE.md` 是否继续作为人手写权威，`.weave/architecture/*.yaml` 只做机器可读索引并引用它们？WAI 是否允许写项目文件（当前原则是默认只读索引）？
10. **MCP 受众与工具面**：`weave-architecture` 是 universal 还是 superagent-only？`roleRepo` 是否为 true？是否接受 Antigravity 只能通过 REST/Skill 使用？MCP 首批是否收敛为 4-5 个只读工具（compare/propose 后置）？
11. **UI 与依赖**：架构视图是新增第 6 张 CategoryBar 卡片还是挂 `weave` 卡内？是否接受零新依赖方案（ECharts 做 Treemap/Sunburst/Matrix、现有 React Flow 做 Map），d3/WebGL 推迟到有性能基准之后？
12. **源码变更发现**：接受 `.git/index` 指纹 + TTL 拉取（与 `project-file-service` 一致），还是要在 daemon 新增源码 watcher（仓库既有裁决对 watcher 句柄成本有顾虑）？
13. **备份/迁移/归档**：architecture DB/artifacts 是否需要纳入 `backup.ts` 与 `move.ts`？项目归档/删除时 WAI 数据删除、保留还是仅清 snapshots？
14. **保留与 GC**：每个 workspace/项目保留几个 ready snapshot？`building`/`failed` 多久清？analysis_cache/artifacts 磁盘上限？默认只保留「最新 + 上一个 ready」两代是否足够？
15. **GitNexus**：`github.com/nxpatterns/gitnexus` 是否确实是目标仓库（离线无法核实）？目标 commit 与 license 要求是什么？是否允许作为参考/依赖？

---

## 五、决策答复与最佳实践建议（2026-12-21）

### 5.1 索引库放项目 `.weave/` 下：可以，推荐

落点建议：
- 可弃索引：`<project>/.weave/architecture/cache/architecture.sqlite` + `artifacts/`
- 可提交知识：`<project>/.weave/architecture/{config.yaml,modules/,contracts/,rules/,decisions/,proposals/,exceptions/}`
- 单库承载 baseline + 各 Workspace Overlay（`workspace_id` 列区分）；worktree 不做独立库（worktree 检出目录不携带 `.weave/`，统一按项目行 `project.path` 解析项目根）。
- 属项目本机运行态、不进 weave 数据三档 → 不进 backup/move；可弃可重建；项目目录删除即随之清理；不污染 git 的前提是 `.weave/` 被排除。

必须同步的前置改动：
1. `packages/weave-cli/src/init/git-exclude.ts`：`excludeEntries()` 从整目录 `.weave/` 改为细粒度运行态项（`.weave/token`、`.weave/config.yaml`、`.weave/backup/`、`.weave/worktrees/`、`.weave/plugins/`、`.weave/architecture/cache/`），保留 `.weave/architecture/` 可提交。`ensureGitExcludes` 已支持旧块原地替换，存量项目重跑 `weave init` 自动迁移。注意 Git 规则：整目录被 ignore 后内部 `!` 取反无效，所以必须改 exclude 项本身，不能只加例外。
2. 跟踪一份 `.weave/architecture/.gitignore`（忽略 `cache/`、`*.sqlite*`），防止未跑 init/其他 clone 里出现未跟踪 DB。
3. `packages/weave-cli/src/init/uninstall.ts:224` 现在整删 `.weave`：改为保留 `.weave/architecture/` 的非 cache 知识文件，仅删运行态与 `cache/`。
4. WAI 文件扫描必须显式跳过 `.weave/`：`project-index-scan.ts` 的 `gitLsFiles` 特意把 info/exclude 的未跟踪文件也列出来（`--exclude-standard` 被换成显式 exclude-from），`.weave/token`、`config.yaml`、DB、worktree 都会被扫进来；非 git 回落的 `SKIP_DIRS` 也没有 `.weave`。
5. 风险说明：SQLite WAL + SHM 依赖本地文件系统语义，项目放在网络共享/部分同步盘时不可靠；默认按上面放项目内，后续可按设置 fallback 到 `<cache>/architecture/<projectId>/`。

### 5.2 init 排除策略修改（已接受）

按 5.1 第 1-3 条实施；另 `git-commit.ts:91` 已把 `.weave` 列为可提交候选，exclude 收窄后 `git add -- .weave` 自然只会带上 `.weave/architecture/**` 这些未排除文件，无需改候选列表；未跟踪的 DB 由 `.weave/architecture/.gitignore` 兜住。`CLAUDE.local.md` 仍是本机私有，不入库也不作架构意图的权威源。

### 5.3 运行期按需下载语言处理依赖：仓库目前没有，需要新建

现状核实：仓库**没有**现成的运行期依赖下载器。所有运行期依赖随伞包分发（`scripts/pack-weave.mjs` 只收集各包 `dependencies` 打进伞包），原生件（screen-capture 等）按平台打包；运行时外网只有 AI/decision 模型、federation HTTPS、auth OIDC、web 端 GitHub release 查询。要做「不随包分发、运行时按需下载」，需要新建一套 Provider 工件管理器。

推荐方案（Managed Provider Downloads）：
- 全局目录：`$WEAVE_DATA/cache/architecture/tools/<providerId>/<version>/<platform-arch>/`（`dataRoots().cache` 新增 getter；cache 档：可弃、可重下、不迁移、跨项目共享）。先探测用户系统 PATH 已装工具，命中即用（记录 `user-installed`），不重复下载。
- 工件形态：纯 JS/wasm（如 `typescript` compiler API、`web-tree-sitter`）→ 固定版本的 npm tarball（或自建静态包）；原生工具（LSP server、SCIP、rust-analyzer 等）→ 各平台预编译二进制 tarball。**运行期不跑 `npm install`、不解析依赖树、不执行 postinstall**；内建 manifest 显式声明 `{id, version, languages, platform, url, sha256/sha512, size, license, entry, transport}`，只下载 manifest 点名的工件。`typescript` 本身单包无运行时依赖，适合首个工件。
- 安装安全：下载到临时目录 → 校验摘要（必填）→ 解压（防路径穿越、大小上限、zip bomb）→ 原子 rename；并发用锁文件；记录来源 URL、校验和、license、安装时间。支持自定义 registry/镜像与离线本地包（本机 npm registry 有公司 DNS 劫持先例）。
- 授权与降级：遵循「No implicit install」——设置项 `architecture.providerDownload: 'prompt' | 'auto' | 'off'`（建议默认 `prompt`），CLI `weave architecture providers install <id>` / UI 按钮触发；未安装或无网时退化为仓库内轻量基础扫描（M0/M1 语法层仍可用），状态明确报 `provider-missing` + 修复入口，不假装语义已解析。
- 执行隔离：纯 JS 工件在 `worker_threads` 里从全局目录动态 `import()`（隔离 CPU/异常，可 terminate，消息带 requestId/超时/取消）；原生/CLI/LSP 走子进程 stdio JSON-RPC（LSP 用 `Content-Length` 字节帧非 JSONL；`windowsHide`、`shell:false`、Windows `.cmd` 用 `process.execPath` + JS 入口；长驻遵循 screen-capture sidecar 的协议版本/空闲退出/孤儿回收）。
- 生命周期：每个 provider 保留 1 个激活版本 + 1 个上一版，未使用 N 天后 GC；Provider 诊断页展示已装版本、校验和、license、来源、可卸载。
- 测试：本地 HTTP fixture 服务验证下载、校验失败、路径穿越、离线降级；无网环境可预置 cache 目录。

### 5.4 其余问题的最佳实践定案（建议直接按此推进）

| # | 问题 | 最佳实践定案 |
|---|---|---|
| 4 | M0 形态 | `weave architecture baseline [--project <path>] [--out <dir>] [--json] [--write]` CLI 子命令：不启 daemon、不建库、不联网；默认只出报告，`--write` 只写 `.weave/architecture/proposals/` 草稿；先只跑 weave 自身 |
| 6 | M1 是否含 LSP/SCIP | 不进 M1 验收。M1 = 仓库内轻量基础语法层 +（若已下载/安装）TypeScript compiler worker 的轻量语义；LSP Adapter/SCIP 作为 M1.5/M2 可选外部 Provider（走 5.3 管理器或用户已装工具） |
| 7 | 治理审批权限 | 审批类动作（approve/reject/exception grant）只收 dashboard 会话或本机令牌，拒绝项目 Bearer；项目 Bearer/MCP 只能创建 `proposed` 提案；记录 `actor`（auth 类型）+ 时间，无用户名体系 |
| 8 | AI 语义审查通道 | 复用 `ai.*`（OpenAI 兼容），在 server 抽共享非流式 `chatCompletion`（与流式共用传输/超时/脱敏）；`decision.*` 只作可选廉价预筛；源码片段发送加开关与字符预算、密钥/凭据文件脱敏；结果只入 `proposed`，未配置 → `semantic-review-unavailable`；记录 model/promptVersion/snapshotId |
| 9 | 文档权威源 | `docs/ARCHITECTURE*.md`、`docs/DECISIONS.md`、`CLAUDE.md` 维持人手写权威；`.weave/architecture/*.yaml` 是机器可读索引，每条带 `docRef` 指向现有锚点；不新建并行 ADR 文档（决策条目在 YAML 里引用 `docs/DECISIONS.md`）；WAI 默认只读，只有用户批准的 Knowledge Review 动作才写 YAML，不自动 git commit，不碰 docs/CLAUDE.md |
| 10 | MCP 受众与首批工具 | `audience: 'universal'`、`roleRepo: false`、path `/mcp/architecture`；首批 5 个只读工具：`architecture_overview`、`architecture_get_module`、`architecture_find_symbol`、`architecture_change_context`、`architecture_index_status`（每个带 input/output schema + 对应 REST 路由）；`check` 随 M2 规则、`propose_change` 随 M2 API、`compare_workspaces` 随 M4；Antigravity 走 REST/Skill 可接受 |
| 11 | UI 放置与依赖 | 新增第 6 张项目级分类卡 `architecture`（`/p/:projectId/architecture`，`CategoryBar.MAIN_CATEGORIES` + route 自动识别）；首版 3 个视图：Overview、Composition（Treemap/Sunburst/Matrix 三 tab）、Knowledge Review，视图态不进 URL；图复用现有 ECharts + React Flow，零新依赖（不引 d3/d3-hierarchy 除非有性能基准）；遵守 `useUiMode()`、共享基元、i18n 字典、SSE 通过 `dataBus` 增 `architecture` key 失效 |
| 12 | 源码变更发现 | 不新增 watcher。按需懒索引 + `.git/index` 指纹 + 30s TTL + 内容 hash 复核（复用 `project-git-meta` / `project-file-service` 思路），加显式 reindex 端点；hook 事件只标脏不触发重建 |
| 13 | 备份/迁移/归档 | 项目内 `.weave/architecture/cache` 不进 weave 备份/move；知识随项目 Git；项目归档保留知识、可选清 cache；删除项目随目录清理；仅当启用 fallback 全局目录时按 projectId 清 |
| 14 | 保留与 GC | 每个 scope 保留最近 2 个 ready snapshot（当前 + 上一版）；building/failed 下次构建或 24h 清；snapshot 关联行 ON DELETE CASCADE；analysis cache 按 LRU + 容量上限（默认 256MB/项目，可配）；tools 保留激活版 + 上一版，30 天未用 GC |
| 15 | GitNexus | 不进 M0/M1 关键路径；ADR-001 默认「算法/数据模型参考 + 可选外部只读 CLI Provider」；先人工核实目标仓库 URL 与 license 再建 spike，不依赖其内部 DB |

### 5.5 仍需你确认的少数点

1. **Provider 下载默认授权策略**：默认 `prompt`（首次/升级需用户确认，推荐）还是 `auto`（后台静默下载）？
2. **M1 基础层是否接受“无外部依赖的轻量扫描 + 下载 TS provider 作语义增强”两层**：即 M1 不下载也能过语法验收，下载后语义验收增强；还是要求 M1 语义验收必须依赖已下载 TS provider？
3. **项目位于网络盘/同步盘时**是否需要在 M1 就做索引库 fallback 到全局 cache，还是先只支持本地盘并在诊断里提示？
4. **GitNexus 目标仓库**：`github.com/nxpatterns/gitnexus` 是否正确、是否接受作为参考/可选外部 Provider？

---

## 六、修订：语言 Provider 改为「独立 npm 扩展包」方案评估（2026-12-21，取代 5.3 运行期下载）

用户裁决：**不做 Provider 伞包/运行期下载**；Provider 集成以额外的独立 npm 发布包提供；已有 npm 包的语言工具直接依赖/调用，不重复打包发布。

### 6.1 结论

可行，且比自建下载器更符合 npm 生态与仓库现状。关键点：
- WAI 核心（`@weavecode/weave` 伞包）只带 Provider 框架 + 通用 Host（LSP/子进程/Batch 适配）+ 不依赖外部包的轻量基础扫描；不随包带 `typescript` 等语言引擎。
- 每种语言的集成 = 一个独立发布的 npm 包（如 `@weavecode/weave-provider-typescript`）。该包只放**胶水/协议实现**，依赖项直接写已有 npm 包（`typescript`、`typescript-language-server`、`pyright`、`web-tree-sitter`、`scip-typescript` 等），npm 正常安装其依赖；不重新打包/发布这些工具本身。
- 安装完全走 npm，显式由用户执行；daemon 运行期不联网、不自动安装。确实没有 npm 包的（gopls/rust-analyzer/jdtls/clangd/Roslyn 等系统工具），Provider 包只做探测与调用（发现 PATH / 配置路径），不自行分发二进制。

### 6.2 Provider 包契约（关键设计）

Provider 包是**自包含**的普通 npm 包，不依赖尚未发布的私有 `@weavecode/*` 包（那些 `private: true` 且只随伞包分发），只依赖 Node 内置模块 + 公共 npm 包：
- `package.json` 增加 `"weave": { "provider": { ... } }` 清单：`id`、`protocolVersion`（整数，握手用）、`engines.weave`（兼容的 weave 版本范围）、`languages/extensions`、`capabilities`（analysisLevel、是否支持增量/多 workspace）、`transport`、`entry`/`bin`、`requires`（外部工具/Node 版本）、`license`。
- 两类 Provider：
  1. **LSP manifest 包**：包本身几乎零代码，`dependencies` 指向已有 npm LSP（如 `typescript-language-server`、`pyright`），manifest 声明 bin 与语言映射；core 的通用 LSP Adapter 负责启动、`Content-Length` 分帧、能力协商、符号/引用/诊断映射、超时/取消/回收。
  2. **Batch / 编译器胶水包**：包内提供可执行入口或 JS 模块，实现 WAI Provider 协议（JSON-RPC over stdio）；如 TypeScript Provider 依赖 `typescript` 编译器 API 做批量符号/边索引，SCIP 类包依赖 `scip-typescript` 等现成 indexer。只有这一层是「我们自己的发布包」，且只含胶水。
- 进程隔离：daemon 用子进程（`process.execPath` + 包内 JS 入口/bin，`shell:false`、`windowsHide`、cwd 限定项目、env allowlist）或 `worker_threads`（仅官方纯 JS 可选）加载执行；崩溃/超时/取消隔离，长驻实例空闲退出 + 孤儿回收（沿用 screen-capture sidecar 约定）。Provider 可自行再起 LSP 子进程。
- 兼容与拒绝：daemon 校验 `protocolVersion` 与 `engines.weave`，不兼容时在诊断面标 `incompatible` + 原因，不加载。

### 6.3 发现与安装路径

建议支持两级解析，避免依赖 `npm root -g` 的脆弱性：
1. **推荐安装点（确定性）**：weave 专用 npm prefix `<data>/architecture/providers/`（`dataRoots().data` 新增 getter；属「已安装内容」，随数据目录迁移，类似 `<data>/plugins`）。安装命令由用户执行：`npm install --prefix <data>/architecture/providers @weavecode/weave-provider-typescript`；可提供 `weave architecture providers install <pkg>` 显式封装同一条 npm 命令（仅用户调用时执行，不做后台自动下载）。daemon 扫描该 prefix 的 `node_modules`。
2. **兼容全局安装**：`npm install -g @weavecode/weave-provider-typescript`（或 pnpm global）时，Provider 包与 `@weavecode/weave` 同在全局 `node_modules`，daemon 从自身安装位置向上找同级 `node_modules` 发现 `@weavecode/weave-provider-*`（及设置里显式声明的第三方包名）。不扫描任意大 `node_modules`。
- 诊断面（Provider Status）显示：已发现包路径/版本/协议版本/引擎范围/可用性（available / missing / incompatible / degraded）/安装命令提示；UI 给复制命令按钮（不自动执行）。

### 6.4 仓库与发布影响

- 现有五个组件包全为 `private: true`，`scripts/release.mjs` 锁定版本并只发布伞包 tgz。Provider 包需属于**可发布**包：
  - 建议放在 `packages/weave-provider-<lang>/`，`private: false`，无 `workspace:^` 运行时依赖（只依赖公共 npm 或自己内部文件），由 release 脚本在同一版本号下逐个 `pnpm publish`（或独立版本+协议版本协商）。需同步 `bump-version.mjs` / `version:check` 清单，或明确 Provider 独立版本策略。
  - 伞包 `packages/weave/package.json` **不**把 Provider 包列入 `dependencies`（否则会被 bundle 进伞包）；`pack-weave.mjs` 的 `PACKAGES` 也不含它们。
- 首批发布建议：仅 `@weavecode/weave-provider-typescript`（依赖已有 `typescript`，可选后续加依赖 `typescript-language-server` 的 LSP 变体）；其它语言按需再发。现有 npm 可直接复用的候选：`typescript` / `typescript-language-server`、`pyright`（npm LSP）、`scip-typescript`、`web-tree-sitter` + 语法包；gopls / rust-analyzer / jdtls / clangd / Roslyn 没有可靠 npm 包 → 后续 Provider 包只做 PATH/配置探测适配，不分发二进制。
- 开发与测试：workspace 内 Provider 包可作为 dev 依赖给单元测试；集成测试在临时目录构造 fake provider 包（含 `weave.provider` manifest）测发现/协议握手/不兼容拒绝/子进程崩溃隔离。

### 6.5 与既有方案对比（为何优于自建下载器）

| 维度 | 自建运行期下载器（5.3） | 独立 npm 扩展包（本节） |
|---|---|---|
| 网络与镜像 | 需自实现 registry 协议、校验、镜像/离线 | npm 原生支持（镜像/proxy/离线缓存/公司源） |
| 供应链与校验 | 全自研校验与解压安全 | npm integrity + 锁文件语义 |
| 版本与依赖 | 需自己解析依赖树 | npm 解析依赖；`typescript` 等直接复用 |
| 仓库改动 | 大（下载器、工件存储、GC、权限） | 小（Provider 契约 + host + 发布脚本加包） |
| 约束 | 运行期隐式下载需额外授权 UX | 用户显式 npm 安装，天然符合 No implicit execution |

需要注意的代价：Provider 包为用户安装的第三方代码，需明确信任边界（仅加载显式安装/声明的包、子进程隔离 + env allowlist、诊断面展示路径与版本）；跨 Node/平台 ABI 的 native 包需用户匹配环境（优先纯 JS/WASM）。

### 6.6 已确认（2026-12-21）

1. **版本策略：独立 semver。** Provider 包各自独立版本号；兼容性只靠 `protocolVersion`（整数握手）+ `engines.weave`（或 `peerDependencies: @weavecode/weave` 范围）协商，不随 weave 版本锁步。`release.mjs` 的 lockstep bump/version:check 不纳入 Provider 包；Provider 包走独立发布步骤（独立 tag/脚本，`pnpm publish` from package dir）。Provider 包不得依赖尚未发布的私有 `@weavecode/*` 包。
2. **首批只发 `@weavecode/weave-provider-typescript`**（依赖已有 npm `typescript`），其它语言后置。

### 6.7 安装入口最佳实践定案

采用「专用 prefix 为主 + 全局 npm 兼容发现」双轨：

- **主路径（推荐、确定性）**：weave 专用 npm prefix `<data>/architecture/providers/`（`dataRoots().data` 新增 getter；属「已安装内容」，与 `<data>/plugins` 同语义、随数据迁移；用户可写免 sudo；与 weave 的安装方式无关（nvm/pnpm/全局 npm 都行）；`WEAVE_DATA_DIR` 测试隔离天然生效；离线/内网可对这一 prefix 指定 `npm_config_registry` 或本地 tgz）。
  - CLI：`weave architecture providers install <pkg>` / `remove <pkg>` / `list`，实现即显式调用 `npm install --prefix <dir>`（透传 npm 输出，失败不静默），并维护该目录 `package.json` + lock 记录来源/完整性；不做后台自动下载。
  - 诊断页显示已发现 Provider、版本、协议/引擎兼容性、状态（available/missing/incompatible/degraded）与等价命令/复制按钮；M1 可先只显示命令不提供按钮执行。
  - 发现只扫该 prefix 的 `node_modules`（含 scope 目录）中带 `weave.provider` 清单的包 + settings 显式声明的额外包/目录。
- **兼容路径**：`npm install -g @weavecode/weave-provider-typescript` 之后，daemon best-effort 发现：从 weave 自身安装位置旁的同级 `node_modules` 找 `@weavecode/weave-provider-*`；再以 `npm root -g`（懒执行、超时、缓存）兜底；不扫描任意大目录。
- 不选「只走全局 npm」：sudo 权限（Linux/macOS 系统 Node）、nvm/volta/pnpm 多套 Node 前缀不一致、daemon 非终端启动时 PATH 缺 npm、测试隔离差。
- 不选「项目内 node_modules」为主路径：daemon 加载项目可控目录代码的信任边界与版本漂移问题。
- 发现优先级：专用 prefix > settings 显式路径/包名 > 全局安装（同级/`npm root -g`）。同一 `id` 多处安装时按优先级取，并在诊断页标出来源路径。
