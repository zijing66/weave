# WAI 实施计划（WAI-Implementation-Plan）

> **版本**：v1.0（整合版）｜**日期**：2026-12-21  
> **范围**：把 `WAI-Architecture-Design.md`（原始设计，2026-12-21）结合评审结论（`WAI-Architecture-Design-Review.md`）与已确认用户裁决，改写为可执行的架构、实施、验收与发布计划。  
> **权威关系**：本文是 WAI 的实施基线；与原设计冲突处以本文为准（冲突清单见附录 A）。`docs/ARCHITECTURE*.md`、`docs/DECISIONS.md`、`CLAUDE.md ## Architecture` 仍是仓库人手写权威，WAI 生成的 `.weave/architecture/*.yaml` 只做带 `docRef` 的机器可读索引。  
> **执行原则**：Static-first、Provider-first、Workspace-isolated、Evidence-driven、Governance-aware、No implicit execution、Rebuildable projection、Human approval、Cross-platform。**WAI 是 Weave Daemon 内的 Architecture Domain，不新建独立 Daemon、不新建 Project 身份、不新建 MCP Registry、不新建文件 watcher、不新建 EventSource。**

---

## 0. 执行摘要与最终决策

### 0.1 首个落地目标与「落地效果」

WAI 的第一个可合并交付是 **M0：只读 Architecture Baseline Scanner CLI**；随后按 M1（静态代码图谱 + 基础设施）→ M1.5（可选 LSP/SCIP）→ M2（治理 + 首版 UI）→ M3（Agent 智能：MCP/影响/AI 提案）→ M4（Worktree 智能）→ M5（可视化与多语言）推进。每个里程碑必须能独立合并、独立关闭、独立验收，不允许「先铺大而全再收口」。

**最终落地效果定义**：用户无需读源码即可通过 CLI / REST / MCP / Dashboard 得到带来源、适用范围与确定性的架构结论：

- **M0 完成**：任意本地项目（含 weave 自身、非 git 项目）执行 `weave arch baseline` 得到带 `path:line` 证据的包图、tsconfig 别名、文档清单、候选模块与环境探测报告；`--write` 只写 `.weave/architecture/proposals/` 草稿且不覆盖已有文件；全程不启 daemon、不建库、不联网、不改源码。
- **M1 完成**：项目内可重建缓存库 `.weave/architecture/cache/architecture.sqlite` 可用（CLI 或 daemon REST 建/重建），产出文件/包/import 基础图；安装 `@weavecode/weave-provider-typescript` 后获得 TypeScript 语义增强（无 Provider 时基础扫描照常可用并如实标 degraded）；改一个文件只增量处理该文件；快照原子发布、失败保留旧 ready；重启/损坏/归档清理可恢复；`init/uninstall` 后 Git 状态干净且用户架构知识不被删除。
- **M2 完成**：Dashboard 出现第 6 张 `Architecture` 分类卡；`/p/:id/architecture` 提供 Overview、Composition（Treemap/Sunburst/Dependency Matrix）、Knowledge Review 三视图；只有 `approved + mandatory` 的确定性规则产生 violation，证据不足返回 `insufficient-evidence`；项目 Bearer 只能建 `proposed` 提案，审批只收 dashboard/本机令牌；审批结果写入可审阅的 YAML。
- **M3 完成**：`/mcp/architecture`（universal，roleRepo=false）提供 5 个只读工具；`architecture_change_context` 按字符预算裁剪并标知识状态/证据；静态 Impact 区分直接/传递/推断；AI 语义审查未配置返回 `semantic-review-unavailable`，配置后只生成 `status:'inferred'`、`review.decision:'pending'` 的待审提案（对外文案「待审提案」，不写成 approved；验收断言 `status==='inferred'`）。
- **M4 完成**：多会话 Worktree 可并行索引与 A/B 比较；Merge Preview 检出合并后结构风险；Worktree 移除/手动删除后清理不产生孤儿行/子进程、不误删共享缓存与 approved 知识。
- **M5 完成**：Architecture Map（React Flow）与 Composition 联动、可解释 Health、完整 Knowledge Review、`weave arch check` CLI/Git Hook/CI、多语言 Provider 扩展包、GitNexus ADR 落档。
- **验收三问**：每条架构结论/违规/提案必须能回答：**它从哪里来（evidence/docRef/来源与版本）？适用于哪个 Project / Workspace / Snapshot？它有多确定（knowledgeStatus / confidence / resolutionStatus / insufficient-evidence）？** 回答不了即视为未完成。

### 0.2 已确认的架构裁决（用户确认，不再讨论）

| # | 裁决 | 理由 | 取代原设计 |
|---|---|---|---|
| 1 | 索引库放项目内 `.weave/architecture/cache/architecture.sqlite`（+ `artifacts/`）；可提交知识放 `.weave/architecture/{config.yaml,modules/,contracts/,rules/,decisions/,proposals/,exceptions/}`；单项目单库以 `workspace_id` 区分 baseline 与 Worktree overlay | 索引随项目生命周期，天然隔离、不污染全局 cache；知识随 Git；缓存可弃可重建 | §24.1 `$WEAVE_DATA/architecture/<project-id>/`、独立 `projects` 表 |
| 2 | 修改 `weave init` 排除策略：`git-exclude.ts` 从整目录 `.weave/` 改为细粒度运行态项，保留 `.weave/architecture/` 可提交；跟踪 `.weave/architecture/.gitignore`（忽略 `cache/`、`*.sqlite*`）；`uninstall` 保留架构知识只删运行态与 cache；WAI 扫描显式跳过 `.weave/` | Git 规则下整目录被 ignore 后内部 `!` 反例不可靠，必须收窄 exclude 本身；知识是用户资产不可被卸载误删 | §9「`.weave/architecture/` 可进入 Git」的未落地前置 |
| 3 | Provider 采用**独立 npm 扩展包**（`@weavecode/weave-provider-*`），**独立 semver**；不做伞包内置、不做运行期在线下载；已有 npm 包直接依赖/调用（`typescript`、`typescript-language-server`、`pyright`、`web-tree-sitter`、`scip-typescript` 等），不重复发布；无 npm 包的系统工具只探测适配、不分发二进制；首批只发 `@weavecode/weave-provider-typescript` | npm 原生解决镜像/校验/依赖/版本；伞包保持轻量；显式安装符合 No implicit execution | §13–18 的 Provider 平台分发、ADR-007、§5.3 运行期下载方案 |
| 4 | Provider 安装以专用 npm prefix `<data>/architecture/providers/` 为主（data 档，与 `<data>/plugins` 同语义；CLI `weave arch providers install|remove|list` 显式调用 `npm install --prefix <dir>`）；兼容全局 `npm install -g` 的 best-effort 发现（weave 安装位置同级 `node_modules` → `npm root -g` 懒探测缓存）；不扫描任意大目录；项目 `node_modules` 不作主路径 | 确定性路径、免 sudo、与 weave 安装方式无关、`WEAVE_DATA_DIR` 测试隔离天然生效 | §6/§33 中未定的安装与发现方式 |
| 5 | 项目/Workspace 身份：使用现有整数 `projects.id`；Workspace 映射现有会话 worktree（DB 内部 `workspace_id`：`baseline` 或 `wt:<git admin name>`，`session_id` 在 pending 认领后改绑；API 接受 `baseline` 或 sessionId）；不存 `project_id TEXT`、不建重复 `projects` 表 | 仓库 `projects.id` 是 INTEGER PRIMARY KEY；现有 worktree 登记以 sessionId 为键且无 WorktreeManager/事件 | §10/§25 的 TEXT id、独立 Workspace 身份 |
| 6 | 变更发现：不新增源码 watcher；按需懒索引 + `.git/index` 指纹 + 30s TTL + 内容 hash 复核 + 显式 reindex；Hook 事件只标脏不触发重建 | 仓库既有裁决：chokidar 逐实体句柄成本高；`project-file-service` 既有「gitStamp + TTL」先例 | §47 的 watcher 触发假设 |
| 7 | 治理权威：`docs/ARCHITECTURE*.md`、`docs/DECISIONS.md`、`CLAUDE.md ## Architecture` 保持人手写权威；`.weave/architecture/*.yaml` 只是带 `docRef` 的机器可读索引；不新建并行 ADR Markdown 文档；WAI 默认只读，提案创建/编辑与 AI 审查完成只写 `proposals/<id>.yaml`（pending 提案），正式知识（`modules/contracts/rules/decisions/exceptions`）只有用户批准的 Knowledge Review 动作才写 YAML；不自动 `git commit`、不碰 `docs/`/`CLAUDE.md` | 避免形成第三套架构文档；审批是人的动作 | §9 的 `.weave/architecture/decisions/ADR-*.md` 竞争体系 |
| 8 | 审批权限：`approve/reject/exception grant/revoke` 只收 dashboard 会话或本机令牌，拒绝项目 Bearer；项目 Bearer/MCP 只能创建 `proposed`；记录 `actor`（认证类型 + 时间），无用户名体系 | 现有认证只有 dashboard/local token/project Bearer，无 RBAC；防止 Agent 自批 | §33.3/§58 未定的权限模型 |
| 9 | AI 语义审查：复用 `ai.*`（OpenAI 兼容），抽共享非流式 `chatCompletion`；`decision.*` 仅可选廉价预筛；源码外发默认关闭（`sendSourceSnippets=false`），预算/超时/脱敏/缓存；结果只入 `inferred/proposed`；未配置返回 `semantic-review-unavailable`；审计记录 model/promptVersion/snapshotId | 复用既有密钥/配置；隐私与成本可控；AI 不能自升 approved | §28/§44 的 AI 审查与 §82 的决策模型混用 |
| 10 | MCP：新增内置 `weave-architecture`，`path=/mcp/architecture`、`audience='universal'`、`roleRepo=false`；首批 5 个只读工具：`architecture_overview`、`architecture_get_module`、`architecture_find_symbol`、`architecture_change_context`、`architecture_index_status`；每个带 `inputSchema`+`outputSchema` 并只转发 daemon REST；M3 只交付首批 5 个只读工具；`architecture_compare_workspaces` 随 M4；其余工具（`architecture_check`、`architecture_propose_change`、`architecture_dependencies`、`architecture_evidence`、`architecture_analyze_impact`、`architecture_provider_status`）随 M5 第二批（对应 REST 已在 M2/M3 就绪）；Antigravity 无 MCP 面走 REST/Skill | 仓库 MCP 契约（`McpToolDef` 双 schema、路由对账测试）与对账要求；收敛首批范围 | §33 的 12 个首批工具 |
| 11 | UI：新增项目级第 6 张分类卡 `architecture`（`/p/:projectId/architecture`），首版 3 视图（Overview / Composition 三 tab / Knowledge Review）；视图态不进 URL；零新依赖（ECharts + 现有 React Flow，不引 d3/cytoscape/sigma/WebGL）；遵守 `useUiMode()`、共享 UI 基元、i18n、SSE 单通道 + `dataBus` 新 `architecture` key | 复用现有依赖与全站 Web 纪律；把 17 个叶子视图收敛 | §36–45 的 17 视图、ADR-005 d3 候选、`packages/weave-web` 路径 |
| 12 | 保留/GC：每 scope 保留最近 2 个 `ready|partial` 快照（active 例外最多 3 个）；`building/failed` 下次构建或 24h 清；`analysis_cache` LRU，默认 256MB/项目可配；项目归档保留知识、清 cache；删除项目随目录清理（fallback 开启时按 projectId 清） | 可重建缓存有界；知识不随缓存丢失 | §23/§65 未量化的保留策略 |
| 13 | 里程碑收敛：M0 只读 CLI baseline；M1 基础设施 + 基础扫描 + Provider 框架 + 首批 TS Provider 包 + 状态/查询 REST（不含治理/UI/MCP/LSP/多 Worktree）；M1.5 可选 LSP/SCIP；M2 治理 + 首版 UI；M3 MCP/影响/AI；M4 Worktree；M5 可视化/多语言/check | 每阶段可独立合并、验收、关闭 | §56–61 过大的 M1 与 UI 范围 |
| 14 | 证据与治理分层：KnowledgeStatus 五态 `observed/inferred/proposed/approved/deprecated`；`confidence` 不替代状态；只有 `approved + mandatory + deterministic` 规则产生强制 violation；证据等级不足返回 `insufficient-evidence`；Exception 必须有 scope/reason/审批/到期/撤销；Rule 有 `enforcement: mandatory|advisory` | 状态与证据语义清晰；防止误报与 AI 越权 | §8/§10/§27/§28 状态不一致、无强度/例外模型 |

### 0.3 经评估定案的工程决策

| 议题 | 定案 |
|---|---|
| 索引库 SQLite 配置 | `node:sqlite DatabaseSync`，`busy_timeout=5000` → `journal_mode=WAL` → `foreign_keys=ON` → `synchronous=NORMAL`；`PRAGMA user_version` 管理 WAI schema；单写队列、小事务分块、`setImmediate` 让出事件循环；损坏按 cache 语义改名隔离并重建 |
| 索引库损坏/重启 | 启动后台任务将残留 `building` 置 `failed(failure_reason='daemon-restart')`；`active_snapshots` 不动；保留最近 1 个 `.corrupt-*` 供排查；不尝试抢救 WAL |
| 网络盘/同步盘 | M1 默认仍放项目内；检测到 UNC/同步盘或锁异常在 status 返回 `warnings`（`wal-unreliable`/`cache-unwritable`）；新增显式设置 `architecture.cache.location: 'project' \| 'global'`（默认 `project`），选 `global` 时落 `<cache>/architecture/<projectId>/`（`dataRoots().cache`）；不自动探测切换 |
| 非 git 项目 | 允许注册与索引；`base_commit/head_commit/git_tree_oid=NULL`，以 `manifest_hash` 为快照身份 |
| Provider 协议 | Batch 用 stdio NDJSON JSON-RPC（`transport='wai-jsonrpc'`）；LSP 用 `Content-Length` 字节帧（`transport='lsp'`，M1 标 `incompatible:transport-not-enabled`）；`protocolVersion=1` 整数握手 + `engines.weave` 范围；子进程 `process.execPath` + 包内 JS 入口，`shell:false`、`windowsHide:true`、cwd=workspace root、env allowlist、超时/取消/空闲 60s 退出/孤儿回收 |
| Provider 依赖/发布 | Provider 包 `private:false`、自包含、不依赖私有 `@weavecode/*`、无 `workspace:` 运行时依赖；独立 semver；不纳入 `scripts/release.mjs`/`bump-version.mjs`/`version:check` 锁步；独立脚本 `scripts/release-provider.mjs`；伞包 `packages/weave/package.json` 不含 Provider 与 `typescript` |
| 基础扫描 | `builtin-basic`（in-process，无外部依赖）：文件清单/包/tsconfig/轻量 import/局部声明补丁；记录 import `typeOnly` 以便既有规则使用；无 Provider 时项目状态 `partial/degraded`（`provider-missing`），不失败 |
| 类型解析范围 | L2 语义层在 TS Provider 中：`ts.createProgram` + 只读 CompilerHost + tsconfig extends/references/paths；`maxProgramFiles=5000`、`maxProgramBytes=64MiB` 超限回退 L1；不执行 `tsc`、不 emit、不运行项目脚本、不 `npm install`；解析失败只影响该批/该文件并标 `partial/degraded` |
| Symbol identity (M1) | `identityQuality='syntax-location-v1'`；`key='ts1_'+sha256(['typescript','syntax-location-v1',relPath,kind,qualifiedName,line,column].join('\0')).slice(0,32)`；文件键 `ts1f_...`；跨快照重命名变化在 UI/证据标明；LSP/SCIP 稳定键留 M1.5+ |
| 规则首批（M2） | `arch.core-no-outbound`、`arch.web-type-only-core-harness`、`arch.server-no-harness-branches`、`arch.sse-single-channel`、`arch.mcp-registry-closure`（每条带 `docRef`，见 §4.3）；其余以 `proposed` 进 Knowledge Review |
| 设置段 | `settings.architecture` 单段 JSON：`{ enabled, cache:{location,analysisMaxBytes}, providers:{extraPaths,extraPackages,disabled}, semanticReview:{...}, hookContext:{enabled,maxChars} }`；默认 `enabled=true`、`cache.location='project'`、`semanticReview.enabled=false`、`sendSourceSnippets=false`、`hookContext.enabled=false`；密钥仍走 `local/ai.json` 等既有文件 |
| Kill switch | `architecture.enabled=false` 时新路由/索引/工具返回 `503 { error:'architecture-disabled' }`（状态页给禁用说明），既有功能不受影响 |
| 通知 | 复用 `session_watches` + `notify_channels` + `notifyPayloadFor`，不新建通知通道；M2/M3 不自动发高噪声违规通知 |
| 包/依赖 | M1 不把 `typescript` 加进 `weave-server` dependencies；不引入 d3/cytoscape/sigma/Kuzu/图数据库/新原生依赖；除唯一新增发布包 `packages/weave-provider-typescript` 外不新建 npm 包 |

### 0.4 仓库现状硬事实（设计必须绕开或复用）

1. **前端实际位置**：`packages/weave-server/web/`（无 `packages/weave-web`，无 `features/`）；新组件落 `web/src/components/architecture/`。现有依赖：`@tanstack/react-query`、`@tanstack/react-virtual`、`@xyflow/react`、`echarts`、`mermaid`；无 d3/cytoscape/sigma。
2. **项目身份**：主库 `projects.id INTEGER PRIMARY KEY AUTOINCREMENT`，`projects.path TEXT NOT NULL UNIQUE`（`db/schema.ts:11-13`）；REST/MCP 均数字 `projectId`；路由正则 `/projects/(\d+)`。
3. **数据目录三档**：唯一口径 `db/paths.ts:16-38` 的 `dataRoots()`（`data/` 迁移、`local/` 本机、`cache/` 可弃）；没有 `$WEAVE_DATA`，环境变量是 `WEAVE_DATA_DIR`。项目内 `.weave/architecture/cache` 不属三档，不进 backup/move。
4. **SQLite**：同步 `node:sqlite DatabaseSync`；主库 `busy_timeout=5000`、`WAL`、`foreign_keys=ON`；迁移 `PRAGMA user_version` + 迁移前 `VACUUM INTO` 备份；损坏隔离重建（`db/recovery.ts`）。WAI 独立库走自己的 `user_version` 与损坏重建，不复用主库表。
5. **Worktree**：无 `WorktreeManager`、无 `worktree.removing` 事件；只有会话级最小切片：`createSessionWorktree` / `cleanupSessionWorktree` / `sweepWorktreeMerges` / `claimPendingSessionWorktree`，路径 `.weave/worktrees/<sessionId>`、分支 `weave/session-<id8>`，登记 `<cache>/hooks/session-worktrees.json`，pending 占位键 `pending-<uuid>`，15s sweep 合并成功后清理，冲突保留；`pruneOrphanWorktrees` 已导出但无生产调用点。
6. **文件扫描**：`project-index-scan.ts` 的 `gitLsFiles` 故意保留 `.git/info/exclude` 的未跟踪文件语义，非 git 回落 `SKIP_DIRS` 不含 `.weave`；WAI 必须显式跳过 `.weave/` 与忽略目录。`project-git-meta.ts` 的 `gitStamp`（`.git/index` mtime/size）与 `project-file-service.ts` 的 30s TTL 懒校验是新鲜度先例。
7. **Hook**：`hookBus` 事件总线可订阅；注入能力白名单 `INJECTABLE_EVENTS`（claude 5 个、codex/antigravity 3 个；codex 无 PreToolUse，antigravity 工具事件实测未触发）；注入依赖 `weave init` 生成的 capture hook；mirror/outbox 机制；Hook 不是同步写入拦截器。
8. **MCP**：`MCP_SERVERS`（7 枚，`daemon/mcp/registry.ts:64` 起）与 `BUILTIN_MCP_SERVERS`（`install/builtin-mcp.ts:25` 起）双注册；工具必须带 `outputSchema`、只转发 daemon REST；`registry.test.ts` 硬编码路径集与逐工具路由对账；Antigravity 暂无 MCP 面。
9. **AI**：`ai-routes.ts` / `ai/chat.ts` 目前是流式直写 `ServerResponse`，内部已有 `completeOnce`；密钥 `local/ai.json`；`decision` 为 Jev 兼容二值打分，仅作预筛。
10. **构建/发布**：组件包全部 `private:true`，`scripts/release.mjs` 锁步 bump + 只发布伞包 tgz；`scripts/pack-weave.mjs` 的 `PACKAGES` 需保持不含 Provider；`bump-version.mjs` 的 `TARGETS`/`version:check` 只校验核心锁步包；根 `tsconfig.json` 的 references 可按包单独接入。
11. **Web 纪律**：唯一 SSE 客户端 `web/src/lib/sse.ts`（`registerInvalidator`）；TanStack Query + SSE 失效，新增 `useEffect` 内直接调 API 违规；弹层/确认走共享基元（`Dialog`/`Overlay`/`ConfirmDialog`/`AnchorPopover`/`tooltip`/`input`），禁原生 confirm/alert；`useUiMode()` 唯一布局/输入判断入口；源码（不含测试/i18n/生成物）≥800 行必须拆分；web 仅 `import type` 引用 core/harness。
12. **安全/纪律**：测试用临时 `WEAVE_DATA_DIR` 与 `mkdtemp` 隔离，不碰真实配置/令牌/超级代理仓；不代启 daemon；产物落 cwd；提交前 `scripts/privacy-scan.mjs`；`CLAUDE.local.md` 本机私有不作权威。

### 0.5 术语与权威约定

- **Project**：主库 `projects.id`（整数）+ `projects.path`（唯一，来自主库行）。
- **Workspace**：`baseline`（项目主工作区）或会话 worktree（内部 `workspace_id='wt:<adminName>'`；外部 API 可传 `baseline` 或 sessionId；`admin_name` 是 `.git/worktrees/<adminName>` 目录名）。路径只是属性。
- **Snapshot**：不可变、绑定 workspace 的索引快照；状态 `building|ready|partial|failed`；`stale` 为读取时派生态。
- **Reality / Intent / Evolution**：代码现实投影 / 架构意图 YAML / 演进记录（提案/例外 YAML + 检查结果缓存）。
- **KnowledgeStatus**：`observed | inferred | proposed | approved | deprecated`。
- **AnalysisLevel**：`syntax < static-semantic < build-aware < runtime-evidence`。
- **docRef**：`{ file, section, quote? }`，指向现有权威文档章节。
- **权威优先级**：人手写 `docs/*`/`CLAUDE.md` > `.weave/architecture/*.yaml`（仅索引，derived）> `cache/architecture.sqlite`（可弃投影）。`.weave/architecture/decisions/index.yaml` 只引 `docs/DECISIONS.md`。

### 0.6 文档使用与同步规则

- 每个里程碑结束：更新本文对应 WBS 完成状态；新增机制细节写 `docs/ARCHITECTURE-DETAIL.md`（新 §N）；带日期裁决追加 `docs/DECISIONS.md`；站立规则变化才改 `CLAUDE.md ## Architecture`。
- 不新建并行 ADR 目录；ADR 记录在 `docs/DECISIONS.md`（§10.2 列出待决/已决项；附录 B 为快速索引）。
- 任何新增/修改源码文件须 <800 行；如拆分按功能域，不机械搬迁。

---

## 1. 目标架构与模块边界

### 1.1 分层与职责

| 层 | 职责 | 不做的事 |
|---|---|---|
| **Weave Integration** | daemon 生命周期装配（`boot.ts`/`boot-background.ts`/stoppers）、项目路由挂钩（归档/删除）、Worktree 认领/清理回调、Hook 事件标脏、REST 路由（`daemon/routes/architecture/`）、SSE 失效帧、MCP 转发（M3） | 不实现索引算法、不自建认证、不自建进程/文件监控、不写 harness 名分支 |
| **Architecture Domain** | `ArchitectureService`、Baseline 扫描（M0）、索引 Pipeline、Snapshot Store、Analysis Cache、Query/Status、Retention/GC、Workspace Registry/Reconcile（M4）、Contract Engine（M2）、Knowledge Service（M2）、Change Impact/Semantic Review（M3）、Health（M5） | 不在请求线程做长任务、不读项目任意绝对路径、不执行项目脚本/构建/安装、不自动改项目文件 |
| **Provider Host** | `weave.provider` manifest 校验、discovery、能力/协议协商、子进程隔离与生命周期、NDJSON/LSP 帧、scheduler、normalizer、诊断、`builtin-basic` 内置基础扫描、安装 CLI 封装 | 不运行项目脚本、不隐式安装、不联网下载、不扫描项目 `node_modules` 代码、不跨 workspace 共享可变状态 |
| **Persistence** | 默认项目内 `.weave/architecture/cache/architecture.sqlite` + `artifacts/`（可弃投影）；设置 `architecture.cache.location='global'` 时改落 `<cache>/architecture/<projectId>/`；全局 `<data>/architecture/providers/`（npm 安装内容）、`<cache>/architecture/`（租约/全局缓存） | 不把索引写进主 `weave.db`；不把可提交知识放进 SQLite；不把索引纳入 weave backup/move |
| **Presentation** | `packages/weave-server/web/src/components/architecture/` 组件、`lib/api/architecture.ts`、i18n 字典、`registerInvalidator('architecture')` | 不新建 `packages/weave-web`、不新增 `features/` 顶层目录、不新建 EventSource、不新增图形依赖 |

### 1.2 目标模块目录（weave-server / weave-core / weave-cli）

```text
packages/weave-core/src/architecture/
  model.ts        # 纯类型：KnowledgeStatus/AnalysisLevel/EvidenceSource/ResolutionStatus/
                  # ArchitectureModule/Contract/Rule/Proposal/Exception/Evidence/Reword/Impact/...
  provider.ts     # 纯类型/常量：WAI_PROVIDER_PROTOCOL_VERSION=1、WeaveProviderManifest、
                  # ProviderSymbol/Edge/FileResult、PROVIDER_TRANSPORTS/STATUSES/ERROR_CODES
  constants.ts    # 枚举/词表只读表（as const + satisfies Record<...> 风格）
  index.ts        # barrel；在 weave-core/src/index.ts 再导出

packages/weave-server/src/daemon/architecture/
  service.ts            # ArchitectureService 门面：ensureBaseline/getStatus/requestReindex/
                        # onProjectArchived/onProjectDeleted/recoverOnBoot/close/markDirty
  paths.ts              # 项目根解析、<project>/.weave/architecture/cache/... 路径（唯一拼装点）
  limits.ts             # 所有上限/超时常量（复用 MAX_INDEX_FILES=300_000）
  dirty-tracker.ts      # 订阅 hookBus，只标 dirty，不解析
  baseline/             # M0：scan-files.ts package-graph.ts import-graph.ts doc-inventory.ts
                        #     module-candidates.ts env-probe.ts report.ts index.ts
  persistence/
    schema.ts           # M1 DDL + WAI_SCHEMA_VERSION=1 + 迁移数组
    database.ts         # DatabaseSync 打开/WAL/busy_timeout/foreign_keys/synchronous=NORMAL/
                        # user_version 检查/损坏隔离重建/close
    writer.ts           # 单写队列：分块小事务 + setImmediate 让出 + 取消检查
    snapshot-store.ts   # building/appendChunk/publish(active 指针切换)/activeSnapshotOf/查询读取
    query.ts            # symbols/edges/files/evidence 分页查询、keyset cursor、参数白名单
    analysis-cache.ts   # cache_key 计算、get/touch/put、LRU 容量淘汰
    retention.ts        # 每 scope 2 ready、failed/building 24h 清、orphan grace、artifacts 清
  index/
    discover.ts         # 复用 listViaGit/listViaWalk + 显式跳过 .weave/ 与忽略目录、symlink 防越界、
                        # 大文件/二进制/敏感文件、MAX_INDEX_FILES 截断
    pipeline.ts         # Discover → Classify → Parse(缓存) → Normalize → Persist(building) → Publish
    workspace-registry.ts  # baseline 确保；M4 会话 worktree 映射/pending 改绑/orphan 标记
    worktree-reconcile.ts  # M4 `git worktree list --porcelain` 对账（启动/按需）
  providers/
    manifest.ts semver-range.ts discovery.ts registry.ts provider-host.ts
    provider-scheduler.ts normalizer.ts batch-framing.ts lease-ledger.ts install.ts
    lsp-adapter.ts      # M1.5
    scip-adapter.ts     # M1.5 Spike / M2+ 可选（§3.8）
    builtin-basic/      # 仓库内零外部依赖基础扫描 Provider（复用 baseline 扫描逻辑）
  knowledge/            # M2
    yaml-store.ts doc-refs.ts knowledge-service.ts
  rules/                # M2
    engine.ts evidence-grade.ts exceptions.ts
    core-no-outbound.ts web-type-only.ts harness-branches.ts sse-single-channel.ts mcp-registry-closure.ts
  intelligence/         # M3
    change-context.ts impact.ts semantic-review.ts
  workspaces/           # M4
    workspace-service.ts overlay.ts compare.ts merge-preview.ts cleanup.ts gc.ts
  health/health-service.ts   # M5
packages/weave-server/src/daemon/routes/architecture/
  index.ts              # handleArchitectureRoutes 分发（返回 boolean，挂 server.ts）
  status.ts query.ts providers.ts composition.ts governance.ts intelligence.ts workspaces.ts health.ts (按里程碑)
packages/weave-server/src/daemon/mcp/architecture.ts   # M3：ARCHITECTURE_TOOLS + callTool（只转发 REST）

packages/weave-cli/src/commands/architecture/
  index.ts              # 父命令注册（hub）
  baseline.ts index-cmd.ts status.ts reindex.ts providers.ts check.ts hook.ts (按里程碑)
  install.ts            # providers install/remove 的 npm --prefix 封装（与 server 共用纯校验）
packages/weave-provider-typescript/   # 独立发布包，见 §3.4
scripts/release-provider.mjs          # 独立 semver 发布（不纳入 release.mjs 锁步）
```

所有文件按职责拆分保持 <800 行；`architecture/service.ts` 可控路由/装配只依赖它，不直接持有 HTTP 连接。`providers/` 与 harness 能力槽正交，不写 harness 名分支。

### 1.3 仓库真实装配点（实施时核对）

| 点 | 路径与行号（当前 HEAD） | 改法 |
|---|---|---|
| Daemon 装配 | `daemon/boot.ts:113-130,385-404,451-510,522-597,636-663` | 构造 `ArchitectureService`（依赖 `projects`、`hookBus`、`dataBus`、settings），注入 `buildServerDeps`；`stoppers` 追加 `() => architecture.close()`；构造不扫盘 |
| 后台启动 | `daemon/boot-background.ts:72-86,89-166` | 新增 `runBootTask('architecture-recovery', () => architecture.recoverOnBoot())`（残留 building→failed、24h GC、M4 reconcile）；失败记 `degraded` 不拦核心；`shutdownRequested` 时跳过 |
| 路由挂载 | `daemon/server.ts:272-308,602`（认证门/项目 token 作用域）、`:614-621` SPA 兜底 | 在 `handleRequest` 认证门之后、项目路由/SPA 之前调用 `handleArchitectureRoutes`；经 `/projects/(\d+)/...` 自动吃 token scope 与归档 409；不加入 `isPublicRequest` |
| SSE | `daemon/data-bus.ts:16-51`（DataKey/DataFrame）、`daemon/sse-hub.ts:118-123`、`web/src/lib/sse.ts:232-234,384-393` | `DataKey` 增 `'architecture'`；只发无 payload 的 invalidate 帧（带 `projectPath`）；前端 `registerInvalidator('architecture', ...)` |
| 项目生命周期 | `daemon/routes/projects/lifecycle-routes.ts:101-149,153-170,174-191,195-228` | archive/delete/delete-batch 调 `deps.architecture?.onProjectArchived/Deleted(row)`：清 `.weave/architecture/cache/`、关闭连接、发失效帧；保留知识；失败不阻断主流程 |
| Worktree 生命周期（M4） | `daemon/worktree/sweep.ts:71-121,162-179`、`routes/worktree-merge.ts:24-61`、`worktree/git-exec.ts:40-50,191-198,230-238`、`boot-engines.ts:333-350` | 只加可选回调 `onWorkspaceClaimed(pendingKey, sessionId)` / `onWorkspaceRemoved(entry)`（不改变合并顺序/语义）；`pruneOrphanWorktrees` 未接线，reconcile 以 `git worktree list --porcelain` + registry 为准 |
| 文件扫描 | `daemon/project-index-scan.ts:18-28,30-43,46-85,305-450`、`project-git-meta.ts:47-60`、`project-file-service.ts:9-10,124-189` | `listViaGit`/`listViaWalk` 加可选 `skipDir` 钩子或 WAI 后置过滤 `.weave/`（不改现有文件索引行为）；复用 `gitStamp` + 30s TTL 思路；不加 watcher |
| init/uninstall | `weave-cli/src/init/git-exclude.ts:26-66`、`executor.ts:145-193,239-243`、`git-commit.ts:83-103`、`uninstall.ts:223-225,471-476` | 见 §7 |
| Provider 安装目录 | `db/paths.ts:32-38,59-62` | 新增 `getArchitectureProvidersDir(dir?)` = `dataRoots(dir).data/architecture/providers`；新增 `getArchitectureCacheDir(dir?)` = `dataRoots(dir).cache/architecture`（租约/临时） |
| Hook 观察 | `hooks/ingest-handler.ts`（`IngestedHandlerDeps` 消费者链）、`daemon/hook-pipeline.ts`、`daemon/boot-engines.ts:355` | 加可选 `architecture?: { markDirty(...): void }`；try/catch 吞错，绝不阻塞 ingest；不改事件采集语义 |
| Settings | `daemon/settings/schema.ts`、`normalize.ts`、`store.ts` | 新增 `architecture` 设置段与规范化（数组去重限长）；secret 仍 `local/ai.json` |
| CLI 注册 | `weave-cli/src/cli.ts:76-87`、`parser.ts:24-36,60` | 注册 `architecture` 父命令及子命令（3 层内）；i18n dict 双语 |
| MCP（M3） | `daemon/mcp/registry.ts:64-115`、`mcp/index.ts`、`install/builtin-mcp.ts:25-82`、`mcp/__tests__/registry.test.ts:408-418,624-737`、`rpg/provisioning*.ts` | 新增 `mcp/architecture.ts`；注册两项；测试改为 8 枚并加工具清单/对账；`audience:'universal'`、`roleRepo:false`；工厂指纹自动随 `BUILTIN_MCP_SERVERS` 更新 |
| AI 共享 | `daemon/ai/chat.ts:116-139,142`、`daemon/ai-config.ts`、`daemon/settings/schema.ts:184-187` | 抽 `chatCompletion` 导出并让 `streamChat` 复用；行为不变 |
| Worktree 登记（M4） | `daemon/worktree/registry.ts:7-57`、`types.ts:20`、`session-start.ts:105-129` | pending 占位键改绑会话 id；workspace 身份 `wt:<adminName>` |

### 1.4 非目标总览

- 不新建独立 WAI daemon、不新建 Project 身份/表、不重复 MCP Registry/Hook Engine/Worktree Manager/认证/进程管理/文件 watcher；不做图数据库（M1–M5 关系表 + SQL 聚合，性能数据驱动再评估）。
- 不隐式安装依赖、不执行项目构建/测试/启动脚本、不联网下载 Provider、不自动改代码/文档/CLAUDE.md、不自动 approve/自动 git commit。
- 不承诺未索引语言的语义、不把推断当事实/批准、不把语法同名当语义引用、不把运行时观察当全量程序事实。
- M1 不做 LSP/SCIP/多 Worktree overlay/治理/UI/MCP/AI；M2 不做 Map/Impact UI/Workspaces；M3 不做跨 worktree 比较；M4 不做多语言；M5 不做自动修复/runtime 强制。

---

## 2. 存储、数据模型、快照与清理

### 2.1 项目内落点与分档

```text
<project>/.weave/architecture/
  config.yaml                   # 机器可读配置（可提交；M2 使用；默认只读由人/UI 写入）
  modules/ contracts/ rules/ decisions/index.yaml proposals/ exceptions/   # 可提交知识（M2+）
  .gitignore                    # 跟踪：cache/ 与 *.sqlite*（init 生成，不覆盖用户修改）
  cache/                        # 本机可弃、可重建、不进 weave backup/move
    architecture.sqlite (+ -wal/-shm)
    artifacts/                  # 未来 Provider 大产物（M1 可空）
    semantic-review-cache/      # M3 预留
```

- 每项目一个 DB；`workspace_id` 区分 baseline 与 Worktree overlay（M4）。
- Worktree 检出目录不携带 `.weave`（运行态不在 Git）；项目根一律以主库项目行 `projects.path` 取，不按 cwd/请求路径猜。
- 全局落点（`db/paths.ts` 新增 getter，唯一拼装）：`getArchitectureProvidersDir`（data 档，provider npm prefix）；`getArchitectureCacheDir`（cache 档，租约账 `provider-leases.json`/临时）；`getArchitectureProjectCacheDir(projectId)` = `<cache>/architecture/<projectId>/`。
- **缓存位置设置**：`architecture.cache.location: 'project' | 'global'`（默认 `project`）。`project` 落项目内 `.weave/architecture/cache/architecture.sqlite`；`global` 落 `<cache>/architecture/<projectId>/architecture.sqlite`。显式切换、不自动探测；切换不迁移旧库，旧库视为可弃（下次索引重建）。`/status` 回显 `cache.location` 与实际路径（脱敏相对/家目录替换策略同 Provider 诊断）；项目归档/删除同时清两处 cache。
- **备份/迁移**：项目内 cache 不进 `backup.ts`/`move.ts`/`backup-restore.ts`；知识随项目 Git；Provider 安装前缀在 `data/`，随数据迁移（与 `plugins` 同口径）；全局 cache 位于 `cache/` 不迁移。
- **网络盘风险**：WAL/SHM 依赖本地文件系统共享内存；UNC/同步盘可能锁异常、只读目录不可写。status 返回 `warnings`（`wal-unreliable`/`cache-unwritable`），不静默改路径，提示可用 `architecture.cache.location='global'`。

### 2.2 与主库 `projects.id` 的关联

- 每个项目 DB 内保存 `project_id INTEGER NOT NULL`；不 `ATTACH` 主库、不建外键；关联由应用层强制：
  1. 路由只从 `deps.projects.getById(projectId)` 取行，路径不来自请求；
  2. 打开 DB 校验 baseline 行 `project_id` 与当前项目一致，不一致（目录被复制成另一个项目）视为 cache 无效，隔离旧 DB 并重建；
  3. 项目移动（`projects.setPath`）后 DB 随目录移动，下次打开刷新 `workspaces.canonical_path`；
  4. 主库项目删除由路由钩子按旧路径清理 WAI cache。

### 2.3 M1 最终 SQL Schema（`persistence/schema.ts`，`PRAGMA user_version = 1`）

> 所有时间字段 UTC ISO 8601；所有 `file_path` 为项目根相对 POSIX 路径；`foreign_keys=ON`；所有 snapshot 关联表 `ON DELETE CASCADE`。

```sql
CREATE TABLE IF NOT EXISTS workspaces (
  workspace_id   TEXT PRIMARY KEY CHECK (length(workspace_id) > 0),
  project_id     INTEGER NOT NULL CHECK (project_id > 0),
  kind           TEXT NOT NULL CHECK (kind IN ('baseline', 'session-worktree')),
  admin_name     TEXT,                 -- .git/worktrees/<admin_name> 目录名；baseline 为 NULL
  session_id     TEXT,                 -- pending 占位期 NULL，认领后改绑
  canonical_path TEXT NOT NULL CHECK (length(canonical_path) > 0),
  branch         TEXT,
  base_commit    TEXT,
  head_commit    TEXT,
  state          TEXT NOT NULL DEFAULT 'active'
                   CHECK (state IN ('active', 'orphaned', 'deleting')),
  dirty          INTEGER NOT NULL DEFAULT 1 CHECK (dirty IN (0, 1)),
  last_git_stamp TEXT,
  last_checked_at TEXT,
  last_indexed_at TEXT,
  created_at     TEXT NOT NULL,
  last_seen_at   TEXT NOT NULL,
  deleted_at     TEXT,
  CHECK (
    (kind = 'baseline' AND admin_name IS NULL AND session_id IS NULL AND state = 'active')
    OR (kind = 'session-worktree' AND admin_name IS NOT NULL)
  )
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_workspaces_admin
  ON workspaces(project_id, admin_name) WHERE admin_name IS NOT NULL;
CREATE UNIQUE INDEX IF NOT EXISTS ux_workspaces_session
  ON workspaces(project_id, session_id) WHERE session_id IS NOT NULL;
CREATE INDEX IF NOT EXISTS idx_workspaces_state ON workspaces(state, deleted_at);

CREATE TABLE IF NOT EXISTS index_snapshots (
  snapshot_id            TEXT PRIMARY KEY CHECK (length(snapshot_id) > 0),
  workspace_id           TEXT NOT NULL REFERENCES workspaces(workspace_id)
                           ON UPDATE CASCADE ON DELETE CASCADE,
  project_id             INTEGER NOT NULL CHECK (project_id > 0),
  base_commit            TEXT,
  head_commit            TEXT,
  git_tree_oid           TEXT,
  dirty_tree             INTEGER NOT NULL DEFAULT 0 CHECK (dirty_tree IN (0, 1)),
  manifest_hash          TEXT NOT NULL CHECK (length(manifest_hash) = 64),
  provider_set_hash      TEXT NOT NULL CHECK (length(provider_set_hash) > 0),
  config_hash            TEXT NOT NULL CHECK (length(config_hash) > 0),
  index_version          INTEGER NOT NULL CHECK (index_version >= 1),
  status                 TEXT NOT NULL
                           CHECK (status IN ('building', 'ready', 'partial', 'failed')),
  failure_reason         TEXT,
  degraded_reasons_json  TEXT,
  stats_json             TEXT,
  created_at             TEXT NOT NULL,
  completed_at           TEXT,
  CHECK (status <> 'failed' OR failure_reason IS NOT NULL),
  CHECK (status NOT IN ('ready', 'partial') OR completed_at IS NOT NULL),
  CHECK (status <> 'partial' OR degraded_reasons_json IS NOT NULL)
);
CREATE UNIQUE INDEX IF NOT EXISTS ux_snapshots_one_building
  ON index_snapshots(workspace_id) WHERE status = 'building';
CREATE INDEX IF NOT EXISTS idx_snapshots_ws_created
  ON index_snapshots(workspace_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_snapshots_status_created
  ON index_snapshots(status, created_at);

CREATE TABLE IF NOT EXISTS active_snapshots (
  workspace_id TEXT PRIMARY KEY REFERENCES workspaces(workspace_id)
                 ON UPDATE CASCADE ON DELETE CASCADE,
  snapshot_id  TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                 ON UPDATE CASCADE ON DELETE CASCADE,
  updated_at   TEXT NOT NULL
);
CREATE TRIGGER IF NOT EXISTS trg_active_snapshot_insert
BEFORE INSERT ON active_snapshots BEGIN
  SELECT CASE
    WHEN (SELECT status FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         NOT IN ('ready', 'partial') THEN RAISE(ABORT, 'active snapshot must be ready or partial')
    WHEN (SELECT workspace_id FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         IS NOT NEW.workspace_id THEN RAISE(ABORT, 'active snapshot must belong to workspace')
  END;
END;
CREATE TRIGGER IF NOT EXISTS trg_active_snapshot_update
BEFORE UPDATE OF workspace_id, snapshot_id ON active_snapshots BEGIN
  SELECT CASE
    WHEN (SELECT status FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         NOT IN ('ready', 'partial') THEN RAISE(ABORT, 'active snapshot must be ready or partial')
    WHEN (SELECT workspace_id FROM index_snapshots WHERE snapshot_id = NEW.snapshot_id)
         IS NOT NEW.workspace_id THEN RAISE(ABORT, 'active snapshot must belong to workspace')
  END;
END;

CREATE TABLE IF NOT EXISTS snapshot_files (
  snapshot_id       TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  file_path         TEXT NOT NULL CHECK (
                      length(file_path) > 0 AND file_path NOT LIKE '/%' AND instr(file_path, char(92)) = 0
                    ),
  blob_hash         TEXT NOT NULL CHECK (length(blob_hash) = 64),
  language          TEXT,
  file_status       TEXT NOT NULL CHECK (file_status IN (
                      'present', 'deleted', 'unreadable', 'error',
                      'skipped-large', 'skipped-binary', 'skipped-sensitive'
                    )),
  size_bytes        INTEGER NOT NULL DEFAULT 0 CHECK (size_bytes >= 0),
  line_count        INTEGER CHECK (line_count IS NULL OR line_count >= 0),
  metrics_json      TEXT,
  PRIMARY KEY (snapshot_id, file_path)
);
CREATE INDEX IF NOT EXISTS idx_snapshot_files_hash ON snapshot_files(blob_hash);

CREATE TABLE IF NOT EXISTS symbols (
  snapshot_id        TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                       ON UPDATE CASCADE ON DELETE CASCADE,
  stable_symbol_key  TEXT NOT NULL CHECK (length(stable_symbol_key) > 0),
  provider_symbol_id TEXT,
  file_path          TEXT NOT NULL CHECK (length(file_path) > 0),
  name               TEXT NOT NULL,
  qualified_name     TEXT,
  kind               TEXT NOT NULL CHECK (kind IN (
                       'module', 'namespace', 'class', 'interface', 'type', 'enum',
                       'function', 'method', 'variable', 'property', 'unknown'
                     )),
  signature          TEXT,
  start_line         INTEGER NOT NULL CHECK (start_line >= 1),
  start_column       INTEGER NOT NULL CHECK (start_column >= 0),
  end_line           INTEGER NOT NULL CHECK (end_line >= 1),
  end_column         INTEGER NOT NULL CHECK (end_column >= 0),
  analysis_level     TEXT NOT NULL CHECK (analysis_level IN (
                       'syntax', 'static-semantic', 'build-aware', 'runtime-evidence'
                     )),
  resolution_status  TEXT NOT NULL CHECK (resolution_status IN (
                       'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                     )),
  identity_quality   TEXT NOT NULL DEFAULT 'syntax-location-v1' CHECK (identity_quality IN (
                       'syntax-location-v1', 'compiler-symbol', 'lsp-symbol', 'scip-symbol'
                    )),
  PRIMARY KEY (snapshot_id, stable_symbol_key)
);
CREATE INDEX IF NOT EXISTS idx_symbols_name ON symbols(snapshot_id, name);
CREATE INDEX IF NOT EXISTS idx_symbols_file ON symbols(snapshot_id, file_path, start_line);
CREATE INDEX IF NOT EXISTS idx_symbols_qualified ON symbols(snapshot_id, qualified_name);

CREATE TABLE IF NOT EXISTS edges (
  snapshot_id       TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  edge_key          TEXT NOT NULL CHECK (length(edge_key) > 0),
  from_symbol_key   TEXT NOT NULL,
  to_symbol_key     TEXT,
  to_ref            TEXT,
  relation          TEXT NOT NULL CHECK (relation IN (
                      'imports', 'exports', 'calls', 'references', 'extends', 'implements',
                      'injects', 'registers', 'reflects', 'loads-dynamically',
                      'subscribes', 'publishes', 'generates', 'tests'
                    )),
  origin            TEXT NOT NULL CHECK (origin IN (
                      'ast', 'lsp', 'scip', 'compiler', 'build',
                      'runtime', 'configuration', 'documentation', 'human', 'inferred'
                    )),
  confidence        REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  resolution_status TEXT NOT NULL CHECK (resolution_status IN (
                      'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                    )),
  type_only         INTEGER NOT NULL DEFAULT 0 CHECK (type_only IN (0, 1)),
  re_export         INTEGER NOT NULL DEFAULT 0 CHECK (re_export IN (0, 1)),
  evidence_id       TEXT,
  metadata_json     TEXT,
  PRIMARY KEY (snapshot_id, edge_key)
);
CREATE INDEX IF NOT EXISTS idx_edges_from ON edges(snapshot_id, from_symbol_key, relation);
CREATE INDEX IF NOT EXISTS idx_edges_to ON edges(snapshot_id, to_symbol_key, relation);
CREATE INDEX IF NOT EXISTS idx_edges_unresolved
  ON edges(snapshot_id, resolution_status) WHERE resolution_status <> 'resolved';

CREATE TABLE IF NOT EXISTS evidence (
  snapshot_id       TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                      ON UPDATE CASCADE ON DELETE CASCADE,
  evidence_id       TEXT NOT NULL CHECK (length(evidence_id) > 0),
  subject_ref       TEXT NOT NULL,
  predicate         TEXT NOT NULL,
  object_ref        TEXT,
  source            TEXT NOT NULL CHECK (source IN (
                      'ast', 'lsp', 'scip', 'compiler', 'build',
                      'runtime', 'configuration', 'documentation', 'human', 'inferred'
                    )),
  analysis_level    TEXT CHECK (analysis_level IS NULL OR analysis_level IN (
                      'syntax', 'static-semantic', 'build-aware', 'runtime-evidence'
                    )),
  provider_id       TEXT,
  provider_version  TEXT,
  confidence        REAL NOT NULL CHECK (confidence >= 0.0 AND confidence <= 1.0),
  resolution_status TEXT NOT NULL CHECK (resolution_status IN (
                      'resolved', 'partially-resolved', 'unresolved', 'ambiguous'
                    )),
  evidence_location TEXT,
  details_json      TEXT,
  created_at        TEXT NOT NULL,
  PRIMARY KEY (snapshot_id, evidence_id)
);
CREATE INDEX IF NOT EXISTS idx_evidence_snapshot_subject ON evidence(snapshot_id, subject_ref);
CREATE INDEX IF NOT EXISTS idx_evidence_snapshot_predicate ON evidence(snapshot_id, predicate);

CREATE TABLE IF NOT EXISTS analysis_cache (
  cache_key        TEXT PRIMARY KEY CHECK (length(cache_key) = 64),
  content_hash     TEXT NOT NULL CHECK (length(content_hash) = 64),
  provider_id      TEXT NOT NULL,
  provider_version TEXT NOT NULL,
  config_hash      TEXT NOT NULL,
  language         TEXT NOT NULL,
  payload_json     TEXT NOT NULL,
  payload_bytes    INTEGER NOT NULL CHECK (payload_bytes >= 0),
  created_at       TEXT NOT NULL,
  last_used_at     TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_analysis_cache_lru ON analysis_cache(last_used_at);
```

### 2.4 迁移、连接、单写、损坏恢复

- **迁移**：`WAI_SCHEMA_VERSION = 1` 与有序迁移脚本数组同置 `persistence/schema.ts`；`user_version===0` 建表；`0<v<current` 事务内逐版本迁移；`v>current` 或结构不匹配按 cache 语义隔离重建。M2 不建治理知识表（知识在 YAML；`check`/违规视图由 active snapshot + approved rules/exceptions 现算，仅进程内 TTL 缓存，不落库）；M3 `user_version=2` 追加 `semantic_review_jobs`；M4 `user_version=3` 追加 `workspace_changes`（DDL 如下）：

```sql
-- v2（M3）：AI 语义审查任务（cache 档，可弃；结果仍落 proposals YAML）
CREATE TABLE IF NOT EXISTS semantic_review_jobs (
  job_id         TEXT PRIMARY KEY CHECK (length(job_id) > 0),
  project_id     INTEGER NOT NULL CHECK (project_id > 0),
  workspace_id   TEXT,
  snapshot_id    TEXT,
  status         TEXT NOT NULL CHECK (status IN ('queued','running','succeeded','failed','cancelled')),
  targets_json   TEXT NOT NULL,
  cache_key      TEXT NOT NULL CHECK (length(cache_key) = 64),
  model          TEXT,
  prompt_version TEXT NOT NULL,
  actor_json     TEXT,
  input_chars    INTEGER NOT NULL DEFAULT 0,
  source_snippets_sent INTEGER NOT NULL DEFAULT 0 CHECK (source_snippets_sent IN (0, 1)),
  cache_hit      INTEGER NOT NULL DEFAULT 0 CHECK (cache_hit IN (0, 1)),
  prefilter_json TEXT,
  proposal_ids_json TEXT,
  usage_json     TEXT,
  error          TEXT,
  created_at     TEXT NOT NULL,
  started_at     TEXT,
  finished_at    TEXT
);
CREATE INDEX IF NOT EXISTS idx_semantic_jobs_project_created
  ON semantic_review_jobs(project_id, created_at DESC);
CREATE INDEX IF NOT EXISTS idx_semantic_jobs_status ON semantic_review_jobs(status);

-- v3（M4）：workspace 相对 baseline 变更（供 compare/UI；与 snapshot 级联清理）
CREATE TABLE IF NOT EXISTS workspace_changes (
  snapshot_id          TEXT NOT NULL REFERENCES index_snapshots(snapshot_id)
                          ON UPDATE CASCADE ON DELETE CASCADE,
  workspace_id         TEXT NOT NULL REFERENCES workspaces(workspace_id)
                          ON UPDATE CASCADE ON DELETE CASCADE,
  baseline_snapshot_id TEXT,
  file_path            TEXT NOT NULL CHECK (length(file_path) > 0),
  change_kind          TEXT NOT NULL CHECK (change_kind IN ('added','modified','deleted','renamed')),
  old_path             TEXT,
  old_blob_hash        TEXT,
  new_blob_hash        TEXT,
  PRIMARY KEY (snapshot_id, file_path)
);
CREATE INDEX IF NOT EXISTS idx_workspace_changes_ws
  ON workspace_changes(workspace_id, snapshot_id);
```

  保留/清理：`semantic_review_jobs` 随 retention 只保留最近 30 天或 200 条/项目（保留期可配，先按「每项目 30 天 + 最多 200 条」在 retention 任务清理；proposal 已落 YAML 不受影响）；`workspace_changes` 随 `index_snapshots` 级联删除。
- **打开**：`mkdir -p cache` → `new DatabaseSync` → `PRAGMA busy_timeout=5000` → `PRAGMA journal_mode=WAL` → `PRAGMA foreign_keys=ON` → `PRAGMA synchronous=NORMAL` → `user_version` 检查。
- **单写入口**：每项目一个 `ProjectArchitectureStore`（一个连接 + 一个写队列）；所有写（构建分块、发布、清理、缓存 touch）经 `persistence/writer.ts` 串行；读同步走同一连接但全部带 LIMIT/走索引；禁止 Provider/路由各自开写连接。
- **分块/让出**：每批（≤100 文件或约 50ms）提交短事务后 `await new Promise(r => setImmediate(r))`；每片边界检查 `AbortSignal`；发布事务只做状态指针切换（大表写入在 building 阶段完成）。
- **损坏**：匹配 `malformed database schema` / `database disk image is malformed` / `file is not a database` / `SQLITE_CORRUPT` 时关闭连接，将 `architecture.sqlite(-wal/-shm)` 改名 `.corrupt-<ts>`，新建空库重建；保留最近 1 个隔离文件（7 天后 GC 清）；不抢救 WAL。
- **重启**：`recoverOnBoot` 先将 `status='building'` 全部置 `failed(failure_reason='daemon-restart')`；`active_snapshots` 不动；执行 24h GC 与 M4 reconcile；`close()` 取消在飞构建、等当前短事务结束、关闭全部连接。
- **安全配置**：cache DB 不含密钥/token；`.weave/` 整棵不入索引。

### 2.5 Workspace / Baseline / Snapshot 状态机

- **Workspace**（M1 仅建表并确保 `baseline` 行；M4 启用会话 worktree）：
  - `baseline`：`workspace_id='baseline'`、`kind='baseline'`、`admin_name/session_id=NULL`、`canonical_path=project.path`（POSIX）；每个项目 DB 恰一行，`ensureBaseline` UPSERT 并刷新路径。
  - 会话 worktree（M4）：内部 `workspace_id='wt:'+adminName`（`.git/worktrees/<adminName>` 目录名，现实现即 `.weave/worktrees/<sessionId>` / `pending-<uuid>` 的 basename）；`session_id` 在 pending 认领时改绑；路径变化只更新 `canonical_path`；API 外部可传 sessionId，服务端解析到对应 workspace。
- **Baseline 定义**：主工作区某时刻不可变快照。git 项目记录 `head_commit`、`git_tree_oid`、`base_commit=head_commit`、`dirty_tree`；快照身份仍以实际工作区文件 `manifest_hash` 为准（未提交修改也索引）。非 git 项目 commit 字段 NULL，`manifest_hash` 为身份。`manifest_hash=sha256(按 file_path 排序的 file_path\0blob_hash\0file_status 拼接)`；`provider_set_hash=sha256(有序 enabled provider id/version/analysisLevel)`；`config_hash=sha256(解析相关配置 JSON)`。
- **Snapshots 状态机**：

```text
(create building) ──成功──> ready
                   ├─成功但有降级/失败文件/provider-missing──> partial（degraded_reasons_json 非空）
                   └─异常/取消/24h 残留/重启恢复──> failed（failure_reason 非空）

building ── daemon 重启恢复 ──> failed(failure_reason='daemon-restart')
ready / partial：不可变；发布时仅在单事务内切换 active_snapshots 指针
failed：下次同 workspace 构建开始时清，或 created_at < now-24h 清（级联删子表）
```

- 合法写转换仅 `building → ready|partial|failed`；由条件 UPDATE `WHERE status='building'` 保证。`partial` 的 `degraded_reasons_json` 至少包含：`semantic-provider-missing`、`file-limit`（300_000 上限）、`parse-timeout-file`、`config-unreadable`、`binary-skipped`、`semantic-program-failed`、`workspace-too-large-for-program` 等。
- `stale` 是读取时派生状态（不是行状态）：比较当前 `.git/index` 指纹 / manifest hash / `workspaces.last_git_stamp` 与 active snapshot；不一致在 API 响应标 `stale:true`，旧 active 仍可读。
- 同 workspace 最多一个 `building`（`ux_snapshots_one_building` + 内存 inflight 去重）。

### 2.6 原子发布流程（精确步骤）

1. 取得 workspace 构建权（内存 inflight Map；已有在飞则 `reindex` 返回同一 snapshotId + `deduped:true`）。
2. 清理该 workspace 上一轮 `failed` 行（building 已由启动恢复归 failed）。
3. 先 Discover 计算 manifest（不写子表）→ 插入 `index_snapshots(status='building', manifest_hash=最终值, ...)`。
4. 分块解析并写 `snapshot_files/symbols/edges/evidence`（每块短事务；失败/取消当前块 rollback；命中 `analysis_cache` 则复用并批更新 `last_used_at`）。
5. 全部完成后校验计数一致、无悬空引用；生成 `stats_json`（含 `filesDiscovered/filesIndexed/filesParsed/filesFailed/filesSkipped/filesReused/cacheHits/symbols/edges/evidence/durationMs/truncated/peakRssBytes`）与 `degraded_reasons_json`。
6. **发布单事务**：`UPDATE index_snapshots SET status=?, completed_at=?, stats_json=?, degraded_reasons_json=?, failure_reason=NULL WHERE snapshot_id=? AND status='building'`；`INSERT ... ON CONFLICT(workspace_id) DO UPDATE active_snapshots`；`UPDATE workspaces SET dirty=0, last_git_stamp=?, last_checked_at=?, last_indexed_at=?`；提交后跑 retention/cache GC 并 `dataBus.emit({ key:'architecture', projectPath: project.path })`。
7. 任一步异常/取消：回滚当前块；building 行更新 `failed`（failure_reason 安全截断、completed_at=now）；不动 `active_snapshots`；发失效帧。
8. 查询只读 `active_snapshots JOIN index_snapshots`；无 active 返回空态，不暴露半成品子表。

### 2.7 增量、缓存 Key 与新鲜度（无 watcher）

- **触发**：显式 `POST /projects/:id/architecture/reindex`；`GET status/查询` 无 active 或 stale 时按需后台懒建（同 workspace 单飞，先返回旧 active/`indexing`）；Hook 事件只标脏（`dirty-tracker.ts` 订阅 `hookBus`，按 projectId 置 `dirty`；不解析不读盘）；CLI `weave arch index/reindex`；项目归档/删除清理。
- **新鲜度**：每 workspace 记录 `last_git_stamp=gitStamp(projectRoot)`、`last_checked_at`；距上次 <30s 且 stamp 相同直接复用；stamp 变化立即 stale + 后台增量；stamp 相同但 TTL 过期（未跟踪新文件）→ 重新 Discover 并复核内容 hash；显式 reindex 强制 Discover 但复用未变缓存。
- **增量执行**：Discover 得文件列表 + 每文件 `blob_hash=sha256(bytes)`；`blob_hash`、provider_set_hash、config_hash、language 均未变 → 复用上一 published snapshot 的 symbols/edges/evidence 或 `analysis_cache`；变化/新增文件查缓存或调 Provider；删除文件不出现在新快照即视为删除（M4 overlay 才写 `workspace_changes` 显式行）。
- **缓存 key（唯一实现 `persistence/analysis-cache.ts`）**：

```ts
cache_key = sha256(JSON.stringify({
  v: 1,
  content_hash: blob_hash,
  provider_id, provider_version,
  protocol_version,           // Provider 协议版本
  config_hash,
  language,
  project_context_hash,       // M1: tsconfig/package 解析相关 hash
  workspace_context_hash,     // M1 baseline 固定；M4 按 workspace 上下文
}))
```

- `payload_json` 只存归一化文件级结果（符号、import 候选、指标），不存源码全文/绝对路径；使用前校验 file_path 并重映射。
- `analysis_cache` 无 `ref_count`；命中更新 `last_used_at`；GC 按 `last_used_at` 升序删除至 `sum(payload_bytes) <= cache.analysisMaxBytes`（默认 256MB/项目）。
- Provider 集合/配置变化使新快照缓存不匹配；旧 snapshot 保留 2 代可查询。**安装/卸载/更新 Provider 后**：CLI/daemon 的 `providers install|remove|update` 完成时发出 `architecture` invalidate 并将受影响项目标 `dirty`（不自动索引/不隐式重建）；`status` 计算 `stale=true` 当 active snapshot 的 `provider_set_hash`/`config_hash` 与当前发现的 enabled Provider 集合/配置不一致；下一次读取或显式 `reindex` 使用新 Provider 生成新快照。验收：安装 TS Provider 后旧快照 `stale:true`、`reindex` 后新快照 `provider_set_hash` 变化且 `stale:false`。

### 2.8 清理、GC、归档与 Worktree 生命周期

| 对象 | 规则 | 边界 |
|---|---|---|
| 每 workspace 快照 | 保留最近 2 个 published（`ready|partial`，按 `completed_at DESC, created_at DESC`）；active 永不删，若 active 不在最近 2 个则额外保留（最多 3 个） | 同一写事务排除 active id；级联删子表；不跨 workspace |
| failed / 残留 building | 启动恢复 building→failed；下次同 workspace 构建开始时删该 workspace 全部 failed；`recoverOnBoot`/每次构建 GC 删 `status IN ('failed','building') AND created_at < now-24h` | 不删 active；删除失败下次重试 |
| analysis_cache | LRU + 项目容量（默认 256MB，可配）；构建结束/启动 GC 执行 | 删缓存不影响 active 查询（已物化） |
| artifacts/ | 仅允许 `cache/artifacts/<snapshot_id>/`；随对应 snapshot 删除清理；启动 GC 清无对应 snapshot 的目录 | 不跟随 symlink，不越出 artifacts 根 |
| Worktree 移除（M4） | `sweepWorktreeMerges` 合并成功并 `cleanupSessionWorktree` 后触发 `onWorkspaceRemoved(entry)`：`workspace-registry` 标 `deleting` → 取消构建 → 删 `active_snapshots`/`index_snapshots`（级联）→ 删 workspace 行；共享 `analysis_cache` 交 LRU；不碰 baseline/知识 | 幂等；与构建用 workspace 锁串行；异常不传播回合并主流程 |
| Worktree 外删/孤儿（M4） | `reconcileWorktrees` 在启动与按需/低频后台拍执行 `git worktree list --porcelain`；登记存在但 git 消失或目录缺失 → `orphaned` + `deleted_at`，过 24h 在 GC 删；非 git/命令失败跳过不误删 | `pruneOrphanWorktrees` 未接线，最多作 git 元数据卫生；不作为 DB 删除唯一依据 |
| Pending 认领（M4） | 认领 pending key 时调 `onWorkspaceClaimed(pendingKey, sessionId)`：事务把 `session_id` 改绑，不改 `workspace_id`/`admin_name`；冲突记录并合并/删旧空行 | 不改快照行 |
| 项目归档 | 路由成功后调 `onProjectArchived(project.id)`：保留 `.weave/architecture/**` 非 cache 知识；关闭项目 store；删 `.weave/architecture/cache/`（DB+wal+shm+artifacts）及全局 `<cache>/architecture/<projectId>/`（无论设置当前指向哪处都清两处）；发失效帧 | cache 可弃，恢复后按需重建；知识/Git 不动 |
| 项目删除/批量删除 | 删除前调 `onProjectDeleted(row)`：同归档清两处 cache/artifacts + 关连接；不删项目目录知识文件；按 projectId 清 `<cache>/architecture/<projectId>/` | 清理失败只日志，不阻止删项目行 |
| `uninstall` | CLI 保留 `.weave/architecture/` 非 cache 知识及 `.gitignore`；删运行态项与 `cache/`；卸载提交不把保留知识加入暂存 | 不删用户手写 YAML |
| 关闭 | `ArchitectureService.close()` 取消在飞构建、等当前短事务、关闭所有连接（`stoppers`） | 不写半成品 active；下次启动 building→failed |

### 2.9 安全、路径、忽略与租户边界

- **只读索引、不隐式执行**：M1 只读项目文件与 git 元数据；绝不执行 `npm/yarn/pnpm install`、`tsc`、构建、测试、项目 scripts 或任意 shell；运行期外部命令仅限 git（`ls-files`/`worktree list`/`rev-parse` 等，`execFile` 数组参数、`windowsHide:true`、超时、无 shell）与用户显式触发的 CLI `providers install/remove`（npm）及 Provider 子进程。
- **路径**：API 只收 projectId + 相对路径/查询参数；项目根来自主库行；相对路径归一 POSIX `/`，拒绝空/绝对/盘符/`..`/NUL；`path.resolve(root, rel)` 后用 `isInsideDir`（`market/resolve.ts:27-31`）检查；读取前 `realpath` 必须在项目根真实路径内。
- **Symlink/junction/环**：Discover 用 `lstat`+`realpath`；目标越出项目根 → 跳过记诊断；根内允许但维护祖先 realpath 集合防环（复用 `project-index-scan.ts` 思路并补越界判断）；已跟踪 symlink 不跟随出界；不跟随 `.git` 内部。
- **忽略规则（WAI 显式执行）**：目录 `node_modules`、`dist`、`build`、`out`、`.next`、`target`、`coverage`、`.turbo`、`.git`、`.weave`（含 token/config/worktrees/plugins/backup/architecture cache）。尊重项目 `.gitignore`/全局 excludes（`listViaGit`），但 `listViaGit` 会带入 `info/exclude` 未跟踪文件，所以 `.weave/` 与上述目录必须在 WAI 过滤/`skipDir` 显式剔除；非 git 回落同一忽略集合。
- **敏感文件不入证据**：跳过内容读取/解析：`.env`、`.env.*`、`*.pem`、`*.key`、`*.p12`、`*.pfx`、`*.keystore`、`*.jks`、`id_rsa*`、`id_ed25519*`、`credentials*`、`secrets*`、`.npmrc`、`.netrc`；`snapshot_files` 记 `skipped-sensitive`；不写 `symbols/edges/evidence`；不存原文到 `details_json`/`analysis_cache`；`signature` 截断 512 字符，`evidence.details` ≤4KiB；`evidence_location` 只存相对 `path:line`；日志不打 env/令牌/源码。
- **大小/上限**：`MAX_INDEX_FILES=300_000`（复用 `project-index-types.ts:4`；达限停枚举并 `partial`+`file-limit`+`truncated`）；单文件 `MAX_INDEX_FILE_BYTES=1_048_576` 跳过记 `skipped-large`；前 8192 字节含 NUL 跳过记 `skipped-binary`；单文件符号 ≤20_000（截断记 stats）；M1 解析扩展名 `.ts/.tsx/.mts/.cts/.js/.jsx/.mjs/.cjs` + `package.json`/`tsconfig*.json`/`jsconfig*.json`，其余按状态记录不失败；`stats_json` 记录 `filesDiscovered/filesIndexed/filesParsed/filesFailed/filesSkipped/filesReused/cacheHits/symbols/edges/evidence/durationMs/truncated/peakRssBytes`（可观测断言：改 1 文件后 `filesParsed=1`（或仅变更+受影响文件）、`filesReused>0`/`cacheHits>0`；不把未变文件计入 parsed）；每项目同一时刻 1 个构建（全局并发默认 1，可配）。
- **租户/认证**：所有路由 `/projects/:id/architecture/...` 自动吃 `server.ts:295-298` 项目 Bearer scope（跨项目 403）与归档 409；路由内部再 `projectInScope`（`caller-scope.ts:43`）；WAI 不开 `isPublicRequest`；不自行解析 token；不跨项目连库；DB 不存 token/key。
- **`builtin-basic` 与外部 Provider 信任**：基础扫描 in-process 无外部代码；外部 Provider 仅从显式安装/声明位置加载（见 §3.5），manifest 校验 + 子进程隔离 + env allowlist；M1 discovery 只读扫描不自动 spawn。

### 2.10 M1 数据面 REST/SSE 最小契约

- 端点全集见 §5.1（统一表）；M1 提供 `status`、`overview`（基础字段）、`symbols`、`snapshots*`、`evidence`、`reindex`、`providers`（诊断/rescan）。响应不含绝对路径、SQLite 路径、令牌、环境变量。
- 分页：`limit` 默认 100、最大 500；`cursor` 为不透明 keyset 游标；未知/非法参数 400；项目不存在 404；归档项目 409；scope 外 403；`architecture.enabled=false` 503。
- 无 active 时查询返回 200 空集 + `snapshotId:null`（状态字段区分 `empty`）。
- SSE：`architecture` DataKey 只发 invalidate（无 payload），带 `projectPath`；发射点：reindex 受理/完成/失败、stale 变化、快照保留/GC、归档/删除清 cache、worktree workspace 清理、治理写动作、审查任务状态变化；同拍合并 emit。

### 2.11 M1 非目标与衔接

- M1 不做：多 Worktree overlay 索引/A-B 比较/Merge Preview（M4；M1 只建 `workspaces`/`workspace_id` 并接项目归档删除 cache 清理）；治理/YAML 写入（M2）；MCP（M3）；Web 架构页面（M2 首版，M5 完善）；LSP/SCIP 适配（M1.5/M2 可选）；AI 审查/Impact/change-context（M3）；build-aware/runtime Provider（M5）；网络盘自动探测切换（M1 用显式设置 `architecture.cache.location`，不自动探测）；源码 watcher；图数据库；backup/move 纳入。
- 衔接：M1.5 可选 LSP Adapter + 首个 LSP manifest 包 + SCIP Spike；M2 治理 + 首版 UI（+ 可选 SCIP/多语言）；M3 MCP 5 只读工具 + change-context + Impact + AI 审查（+ hook 注入可选后置）；M4 Overlay/compare/merge preview/reconcile/清理 GC 完整化；M5 Map/Health/完整 Review/CLI check/Hook/CI/多语言/Runtime Evidence 可选/GitNexus ADR/MCP 第二批（7 工具，共 12）。

---

## 3. Provider 平台与独立 npm 扩展包

### 3.1 总设计

- **核心不随包带语言引擎**：伞包 `@weavecode/weave` 不包含 `typescript` 等语言处理器；M1 内置 `builtin-basic`（零外部依赖：文件/package/tsconfig/轻量 import/局部声明提取，记录 `typeOnly` 以便规则使用）作为永远可用的语法基础层。
- **语言集成 = 独立 npm 包**：每种语言一个 `@weavecode/weave-provider-*` 或第三方包，独立 semver，通过 `package.json` 的 `weave.provider` manifest 声明能力；只实现胶水/协议，依赖已有 npm 包（`typescript`、`typescript-language-server`、`pyright`、`web-tree-sitter`、`scip-typescript` 等），不重复打包发布。无可靠 npm 包的系统工具（gopls/rust-analyzer/jdtls/clangd/Roslyn 等）由后续 Provider 包做 PATH/配置探测适配，不分发二进制。
- **两类 Provider**：
  1. **Batch/编译器胶水包**（`transport:'wai-jsonrpc'`）：包内 JS 入口实现 WAI Provider 协议（stdio NDJSON JSON-RPC）；首批 `@weavecode/weave-provider-typescript` 即此类，依赖已有 `typescript` Compiler API。
  2. **LSP manifest 包**（`transport:'lsp'`）：包本身几乎零代码，`dependencies` 依赖已有 npm LSP，manifest 声明 `lsp.package/bin/args/languageId`；weave-server 的通用 LSP Adapter（M1.5 起）负责生命周期、`Content-Length` 分帧、能力协商与 DTO 映射。M1 诊断中 LSP 包标 `incompatible:transport-not-enabled`，不 spawn。
- **不下载、不自动安装**：运行期 daemon 零网络；安装/卸载仅由用户显式执行 `weave arch providers install|remove`（内部 `npm install --prefix <providersDir>`）或用户自己 `npm install -g`；npm 负责镜像、proxy、完整性、依赖解析；离线可本地 `.tgz` 安装。
- **发现优先级**：`<data>/architecture/providers/node_modules`（主） > settings `architecture.providers.extraPaths/extraPackages` > 全局安装 best-effort（weave 安装位置同级 `node_modules` 的 `@weavecode/weave-provider-*` / `weave-provider-*`；`npm root -g` 懒探测缓存 5 分钟）> 无。不扫描项目 `node_modules`、不递归大目录；只读 `package.json` 与 manifest 校验，不随即 spawn。
- **安装前缀**：`getArchitectureProvidersDir(dir?) = path.join(dataRoots(dir).data, 'architecture', 'providers')`（data 档，与 `<data>/plugins` 同语义，随数据迁移；`WEAVE_DATA_DIR` 隔离自动生效）；运行期租约账/临时输出走 `getArchitectureCacheDir(dir?) = path.join(dataRoots(dir).cache, 'architecture')`（可弃）。新增 getter 均登记在 `db/paths.ts`。
- **进程隔离**：Batch/LSP 一律子进程（`process.execPath` + 包内 JS 入口/bin，`shell:false`、`windowsHide:true`、cwd=workspace root、固定 env allowlist、超时/取消/输出上限、空闲 60s 退出、daemon 停机 shutdown→exit→kill、启动租约账孤儿回收）。`worker_threads` 仅作为后续可选优化，M1 不依赖。
- **不跨 workspace 共享可变状态**：同一 project 不同 workspace 用不同子进程/租约；Batch 一进程只处理一个 workspace；LSP 每 workspace 一实例（M1.5）。
- **兼容握手**：manifest 预检 `protocolVersion===1` + `engines.weave`（与 `WEAVE_VERSION` 匹配，`server/version.ts:28`）+ `engines.node`；spawn 后 `initialize` 交换整数版本；不匹配标 `incompatible` 不加载/拒绝执行；能力取三方交集（manifest ∩ initialize ∩ host），能力不足走 `degraded` 而非失败。
- **不写 harness 名分支**：Provider 与 harness 能力槽正交；`weave-core` 仅纯类型/枚举表（风格同 `HARNESS_NAMES` 的 `as const` + `satisfies Record<...>`）；server 只装配与校验。

### 3.2 `weave.provider` manifest 契约

**类型（`weave-core/src/architecture/provider.ts`）**：

```ts
export const WAI_PROVIDER_PROTOCOL_VERSION = 1 as const;
export const WAI_PROVIDER_MANIFEST_SCHEMA_VERSION = 1 as const;
export const PROVIDER_TRANSPORTS = ['wai-jsonrpc', 'lsp'] as const;
export const PROVIDER_ANALYSIS_LEVELS = ['syntax','static-semantic','build-aware','runtime-evidence'] as const;
export const PROVIDER_FEATURE_NAMES = ['symbols','imports','exports','extends','implements','references','diagnostics'] as const;
export const PROVIDER_RELATION_NAMES = ['imports','exports','extends','implements'] as const;
export const PROVIDER_STATUSES = ['available','degraded','missing','incompatible','disabled','error'] as const;

export interface WeaveProviderManifest {
  schemaVersion: 1;
  id: string;                       // /^[a-z][a-z0-9._-]{0,63}$/
  protocolVersion: number;          // M1 只接受 1
  engines: { weave: string; node?: string }; // semver 范围（>= > <= < = ^ ~ * ||）
  languages: string[];              // 与 extensions 均非空、去重、小写
  extensions: string[];
  transport: 'wai-jsonrpc' | 'lsp';
  analysisLevel: 'syntax' | 'static-semantic' | 'build-aware' | 'runtime-evidence';
  capabilities: {
    features: ProviderFeature[];    // 至少 symbols
    incremental: boolean;
    workspaceIsolation: boolean;    // M1 必须 true
    workspaceIndex?: boolean;       // 整 workspace 语义上下文（TS Program = true）
  };
  entry?: string;                   // wai-jsonrpc 必填：./ 开头，包内相对 JS 入口（.js/.mjs/.cjs）
  lsp?: { package: string; bin: string; args?: string[]; languageId: string; initializationOptions?: Record<string, unknown> };
  requires?: { externalBins?: Array<{ bin: string; reason?: string; optional?: boolean }> };
  limits?: { maxFileBytes?: number; maxFilesPerRequest?: number; maxSymbolsPerFile?: number; maxEdgesPerFile?: number };
  license?: string;
  description?: string;
}
```

**示例（首批 `@weavecode/weave-provider-typescript/package.json`）**：

```json
{
  "name": "@weavecode/weave-provider-typescript",
  "version": "0.1.0",
  "private": false,
  "type": "module",
  "main": "./dist/provider.js",
  "exports": { ".": "./dist/provider.js", "./package.json": "./package.json" },
  "files": ["dist", "README.md"],
  "sideEffects": false,
  "publishConfig": { "access": "public", "registry": "https://registry.npmjs.org/" },
  "scripts": {
    "build": "tsc && node ../../scripts/minify-dist.mjs dist",
    "test": "vitest run",
    "prepack": "pnpm build"
  },
  "dependencies": { "typescript": ">=5.6.0 <6.0.0" },
  "devDependencies": { "typescript": "^5.6.0", "vitest": "^3.0.0" },
  "engines": { "node": ">=22.5.0" },
  "weave": {
    "provider": {
      "schemaVersion": 1,
      "id": "typescript",
      "protocolVersion": 1,
      "engines": { "weave": ">=0.1.21 <0.2.0", "node": ">=22.5.0" },
      "languages": ["typescript", "javascript"],
      "extensions": [".ts", ".tsx", ".mts", ".cts", ".js", ".jsx", ".mjs", ".cjs"],
      "transport": "wai-jsonrpc",
      "analysisLevel": "static-semantic",
      "capabilities": {
        "features": ["symbols", "imports", "exports", "extends", "implements", "diagnostics"],
        "incremental": true,
        "workspaceIsolation": true,
        "workspaceIndex": true
      },
      "entry": "./dist/provider.js",
      "requires": { "externalBins": [] },
      "limits": { "maxFileBytes": 2097152, "maxFilesPerRequest": 200 },
      "license": "Apache-2.0"
    }
  }
}
```

**示例（后续 LSP manifest 包，如 python/pyright）**：`transport:"lsp"`、`lsp:{ package:"pyright", bin:"pyright-langserver", args:["--stdio"], languageId:"python" }`，`dependencies:{ "pyright":"^1.1.400" }`；bin 解析从 Provider 包目录 `createRequire` 解析 `lsp.package/package.json` 的 `bin` 得到真实 JS/原生入口，入口必须位于依赖真实目录内；JS 入口用 `process.execPath` 启动，不 spawn `.cmd`。

**校验规则（`providers/manifest.ts`，zod + 语义）**：包根 `package.json` 合法、`name/version` 合法 semver、包目录真实；`weave.provider` 普通对象、`schemaVersion===1`；`id` 重复时高优先级胜出、同级按路径字典序并记 `conflict`/`shadowed`；`protocolVersion===1`；`engines.weave/node` 用自带 `semver-range.ts` 解析与匹配（无新依赖）；`languages/extensions` 非空/去重/格式合法且至少关联一个语言；`transport` 合法（M1 的 lsp 标 `incompatible:transport-not-enabled`）；`capabilities.features ⊆ PROVIDER_FEATURE_NAMES` 且必含 `symbols`；`workspaceIsolation===true`；`entry` 以 `./` 开头、无 `..`/绝对/盘符/UNC、`realpath` 在包目录内、扩展名合法、入口文件 ≤1MiB；`lsp.package/bin` 可解析且 bin 在依赖目录内、args ≤16 项且每项 ≤1024 字符无 NUL/换行；`externalBins` ≤16 且只探测不执行；`limits` 只能收紧宿主上限（超限钳制并记 `manifest-warnings`）；`license` 缺省回退包根字段。所有失败产出 `ProviderDiagnostic { status:'incompatible', reasons[] }`，不 spawn。

### 3.3 Provider 协议 v1

- **分帧**：`wai-jsonrpc` 用 stdio **NDJSON**（每行一个 UTF-8 JSON-RPC 2.0 对象，`\n` 结尾，容许行尾 `\r`）；stdout 只允许协议行，stderr 只允许日志；非法行/混入日志记协议错误并失败当前请求，不崩 host。`lsp` 用标准 **Content-Length 字节帧**（`Content-Length: N\r\n\r\n` + N 字节 UTF-8 JSON；按 Buffer 字节切帧，非字符数、非 readline）。最大单行 8 MiB（`maxMessageBytes`）；超限丢弃该请求回 `-32005 RESOURCE_LIMIT`；累积超过 2× 上限 terminate 子进程。实现落 `batch-framing.ts`。
- **启动**：`spawn(process.execPath, ['--max-old-space-size=' + maxOldSpaceMb, entry], { cwd: workspaceRoot, env: buildProviderEnv(), shell: false, windowsHide: true, stdio: ['pipe','pipe','pipe'] })`；`entry` 来自校验后 manifest 绝对路径；不拼命令行字符串。
- **生命周期/方法**（M1 最小子集：`initialize`、`detect`、`analyze`、`$/cancelRequest`、`shutdown`、`exit`；`ping` 可选；`indexWorkspace` 仅定义协议 M1.5+）：

| 方法 | 方向 | 参数 → 响应 |
|---|---|---|
| `initialize` | host→provider | `{ protocolVersion:1, client:{name:'weave',version}, workspace:{root,workspaceId}, limits }` → `{ protocolVersion:1, provider:{id,version}, capabilities, limits }`；版本不等 → error `-32001` 并终止 |
| `detect` | host→provider | `{ workspace:{root,workspaceId} }` → `{ available:boolean, analysisLevel, capabilities, reasons:[{code,message}], environment? }`；无副作用只读 |
| `analyze` | host→provider | `{ workspaceId, root, mode:'syntax'\|'semantic', files:[{path,contentHash,language?,mode?:'syntax'\|'semantic'}], deleted?:string[], workspaceFiles?:Array<{path,contentHash,sizeBytes?}>, workspaceSetHash?:string, reset?:boolean, options?:{tsconfigPath?,includeDiagnostics?} }` → `{ workspaceId, files:ProviderFileResult[], deleted?, stats:{files,symbols,edges,elapsedMs}, truncated:boolean, degradedReasons? }` |
| `$/cancelRequest` | host→provider | notification `{ id }`；被取消请求回 JSON-RPC error `-32800` |
| `shutdown` / `exit` | host→provider | `shutdown` result null；随后 `exit` notification；2s 未退则 kill/树杀 |
| `ping` | host→provider | `{}` → `{ ok:true, uptimeMs }`（可选） |

- **L2 语义上下文与 Program 生命周期（确定性子集，M1 必须实现）**：host 在派发 `mode='semantic'` 前判定候选文件集：取当前 snapshot 文件清单中与该 Provider 扩展名匹配的 `present` 文件，最多 5000 个且源字节 ≤64MiB；超出时 host 直接按 `mode='syntax'` 派发并在快照 `degradedReasons` 记 `workspace-too-large-for-program`。否则 host 随每批 `analyze` 传 `workspaceFiles`（完整候选文件集 path+contentHash，不传内容）与 `workspaceSetHash=sha256(sorted(path\0contentHash))`，`files` 仍是本批需返回 DTO 的变更文件（≤200，默认 50），`deleted` 为本批删除列表。Provider 首次 semantic 请求或 `reset=true`/tsconfig hash 变化时基于 `root` + tsconfig + `workspaceFiles` 构建 Program；后续批次若 `workspaceSetHash` 不变则复用 Program，只对 `files` 生成 DTO（未变文件可复用进程内 SourceFile/AST 缓存）；`workspaceSetHash` 变化、`deleted` 非空或 `reset=true` 时重建 Program（取消检查在构建前后）。宿主只读项目文件，Provider 的 CompilerHost 只能读 `root` 内文件与自身依赖；任何读取失败/超时/Program 创建失败降级为 `failureReason/degradedReasons` 并逐文件 L1 返回，不产生半成品。Protocol 测试覆盖：首次全量、增量变更、删除、reset、workspaceSetHash 变化、超限回退。
- **DTO（core 类型，`ProviderFileResult` 等）**：`ProviderSymbol { key, kind, name, qualifiedName, container?, exported?, span, signature?, identityQuality }`；`ProviderEdge { relation:'imports'|'exports'|'extends'|'implements', from:{file,symbolKey?}, to:{file?,symbolKey?,ref?}, resolution:'resolved'|'external'|'unresolved'|'inferred', typeOnly?, reExport?, evidence:{file,line,column} }`；`ProviderFileResult { file, contentHash, language?, status:'ok'|'partial'|'skipped'|'error', reason?, symbols, edges, diagnostics?, truncated? }`。文件路径一律 workspace 相对 POSIX；host 校验 `contentHash` 回显一致，不一致丢弃该文件结果标 `error:content-hash-mismatch`。
- **DTO → DB 归一化映射（唯一实现 `providers/normalizer.ts`，与 §2.3 DDL 严格对齐）**：

| DTO 字段 | DB 列/值 | 说明 |
|---|---|---|
| `ProviderSymbol.identityQuality` | `symbols.identity_quality` | 原值写入（M1 恒 `syntax-location-v1`；不丢质量标记） |
| `ProviderEdge.relation` | `edges.relation` | 原值（`imports|exports|extends|implements`，DB CHECK 已含 `exports`） |
| `ProviderEdge.resolution='resolved'` | `resolution_status='resolved'` | confidence 1.0 |
| `ProviderEdge.resolution='inferred'` | `resolution_status='partially-resolved'` | `metadata_json.providerResolution='inferred'`，confidence ≤0.6 |
| `ProviderEdge.resolution='external'` | `resolution_status='unresolved'` | `to_ref` 保留包名；`metadata_json={providerResolution:'external',external:true}` |
| `ProviderEdge.resolution='unresolved'` | `resolution_status='unresolved'` | confidence 依 Provider |
| `ProviderEdge.typeOnly/reExport` | `edges.type_only/re_export` | 0/1 整数列 |
| `edges.origin` / `evidence.source` | TS L1：`origin='ast'`、`source='ast'`、`analysis_level='syntax'`；TS L2：`origin='compiler'`、`source='compiler'`、`analysis_level='static-semantic'` | 其他 Provider 按 §4.1 映射表 |
| `ProviderEdge.evidence` | `evidence` 行（`subject_ref='edge:<edge_key>'`，`evidence_id=sha256(snapshotId|edgeKey|source|providerId|predicate|subject|object|location)`，`evidence_location='file:line:col'`） | 每条边至少一条 Evidence；同快照内去重；不同快照重新生成 `evidence_id`，`evidence` 主键 `(snapshot_id, evidence_id)` 允许跨快照内容相同 |
| `ProviderFileResult.status` | `snapshot_files.file_status` | `ok→present`、`skipped→skipped-*`（按 reason）、`error→error`、`partial→present` + 文件级 degraded；未知 reason 归 `error` 并记诊断 |

  归一化时校验路径/枚举/confidence 范围，拒绝越界路径；`symbols.exported`/`container` 不单独建列（需要时入 `evidence.details_json` 或由 `exports` 边表达）。DDL 与 DTO round-trip 必须有单测（含 `exports`、`external`、`inferred`、`analysis_level=NULL` 的 api/governance 证据、跨快照同内容 evidence）。
- **超时/取消/背压**：`initializeTimeoutMs=10s`、`detectTimeoutMs=10s`、`analyzeTimeoutMs=60s/批`（可配上限 180s 并在诊断显示）、`cancelGraceMs=2s`、`shutdownGraceMs=2s`、`idleExitMs=60s`、`maxMessageBytes=8MiB`、`maxOldSpaceMb=1024`；每 project 1 个索引作业、同 workspace 1 个 Provider 进程、全局并发默认 1；串行发送 `analyze`，stdin 背压等待 `drain`；取消在文件/遍历检查点生效；崩溃（非零 exit/信号）标 `error:process-crashed`，当前作业失败、下次请求按需重启（最多 1 次，连续 2 次失败标 error/degraded 不无限重启）。
- **错误模型**：JSON-RPC 标准码（-32700/-32600/-32601/-32602/-32603）+ WAI 扩展：`-32001 UNSUPPORTED_PROTOCOL_VERSION`、`-32002 ENVIRONMENT_MISSING`、`-32003 WORKSPACE_DENIED`、`-32004 UNSUPPORTED_CAPABILITY`、`-32005 RESOURCE_LIMIT`、`-32800 REQUEST_CANCELLED`；`error.message` ≤256 字符稳定文案，不含绝对家目录/环境变量值/源码片段；`data.details` 仅结构化字段。stderr 截断尾部 8KiB、去 ANSI、脱敏后只入诊断 `stderrSummary`，普通响应只给归一 `reasons`。
- **能力/版本**：manifest 预检 → `initialize` 握手 → 三方能力交集；`detect.available=false` 或部分能力 → `degraded` 仍可用剩余能力；仅协议/引擎/入口/安全失败才 `incompatible` 不加载。
- **workspace 隔离/增量**：`workspaceId` 为宿主不透明稳定字符串（baseline=`baseline`；M4 worktree 用宿主解析后的 workspace 标识，host 传给 Provider 并在进程生命周期内不变）；host 只发变更文件（新 `contentHash=sha256`）与 `deleted` 列表；Provider 必须回显相同 hash；Provider 进程内缓存可选，持久化由 host `analysis_cache` 负责（key 含 provider/version/protocol/manifestHash/analysisLevel/contentHash/projectContextHash/workspaceContextHash）；删除文件后 host 删除其符号与出边，指向它的边在下一快照重解析前标 `unresolved`。
- **Batch vs LSP**：Batch 自建 Program/逐文件解析并直接返回 DTO；LSP 由 Adapter 发 `initialize`/`textDocument/didOpen|didChange|didClose`/`textDocument/documentSymbol|references|definition`/`workspace/symbol`，把 LSP 结果映射 DTO；LSP 无标准 extends/implements 时由 symbol/definition 组合推断标 `inferred`；不支持的 feature 标不可用。两者的超时/取消/崩溃隔离一致；Adapter 统一 Content-Length 分帧与 workspace 进程清理。
- **安全/资源**：`maxFileBytes=2MiB`（manifest 可收紧）、`maxFilesPerRequest=200`（host 默认批 50）、`maxSymbolsPerFile=5000`、`maxEdgesPerFile=10000`、诊断 ≤50/文件、总文件 `MAX_INDEX_FILES=300_000`、Program 上限 5000 文件/64MiB；env allowlist：Windows `PATH/PATHEXT/SystemRoot/SYSTEMROOT/windir/COMSPEC/USERPROFILE/APPDATA/LOCALAPPDATA/TEMP/TMP`，POSIX `PATH/HOME/TMPDIR/TMP/TEMP/LANG/LC_ALL/LC_CTYPE`，另**仅显式传** `WEAVE_PROVIDER=1`、`WEAVE_WORKSPACE_ID`；**不传** `NPM_TOKEN`/`AWS_*`/`OPENAI_*`/其余 `WEAVE_*` 令牌/`NODE_OPTIONS`（不挂 `process-inject` preload）。

### 3.4 首批 `@weavecode/weave-provider-typescript`

- **包结构与依赖**：`packages/weave-provider-typescript/`：`package.json`（`private:false`，`dependencies: { "typescript": ">=5.6.0 <6.0.0" }`，无 `@weavecode/*`/`workspace:*`）；`src/{provider,protocol,initialize,detect,analyze,program,tsconfig,syntax,symbols,edges,limits,cancel}.ts`；`__tests__/*.test.ts`；自带 tsconfig 与 build。不引入 `typescript-language-server`/`ts-morph`/`oxc`（LSP 变体后续另包或可选能力）。
- **分析层级**：

| 层 | 触发 | 能力 | 降级 |
|---|---|---|---|
| L1 语法 | 始终可做；`mode==='syntax'`、无 tsconfig、Program 超限/失败 | `ts.createSourceFile`：声明符号、静态字面量 import/export、extends/implements 源文本；本地相对/别名边可在目标已知时 `resolved`（语法层仅文本推断的统一标 `inferred`），外部包 `external`，否则 `unresolved`；语法错误文件仍产出符号并 `partial` | 单文件错误只影响该文件 |
| L2 语义 | `mode==='semantic'` 且（有 tsconfig 或文件数 ≤5000 且源字节 ≤64MiB）且 `ts.createProgram` 成功 | `ts.createProgram` + `typeChecker` 解析跨文件符号、import 目标、extends/implements 声明文件、tsconfig paths/baseUrl/references/extends | Program 失败/超限/超时 → 捕获后逐文件回退 L1，`degradedReasons:['semantic-program-failed'|'workspace-too-large-for-program']` |

  `detect` 在无 tsconfig/超大 workspace 时仍 `available:true`，`analysisLevel` 回报实际层（`syntax`）并带 reasons，让 host 标 `partial/degraded`，不假装已做类型解析。
- **符号身份（M1 写死默认）**：`identityQuality='syntax-location-v1'`；`key='ts1_'+sha256(['typescript','syntax-location-v1',relPath,kind,qualifiedName,line,column].join('\0')).slice(0,32)`；文件键 `ts1f_` 同形；`qualifiedName` 用 `Container.name` 容器路径，匿名默认导出 `default@line:col`，同名重载附 `#ordinal`，匿名导出变量 `var@line:col`；kind 映射（Class/Interface/Enum/Function/Method/Property/Variable/TypeAlias/Module→namespace/namespace/other）；只包含 workspace 内文件符号（`node_modules` 与 lib.d.ts 不入符号，仅作解析目标）；`.d.ts` 若在 workspace 内可作目标。
- **tsconfig 处理**：`ts.readConfigFile` + `ts.parseJsonConfigFileContent`（`noEmit:true, skipLibCheck:true, incremental:false, composite:false`）；自动处理 extends/include/exclude/paths/baseUrl；`projectReferences` 用 `resolveProjectReferencePath` 递归，子项目 realpath 必须在 workspaceRoot 内（否则 degraded 并跳过），最多 20 项目/深度 8，realpath Set 防环；以源码为准，不依赖已构建 `dist/*.d.ts`；paths 映射到 workspace 内真实文件才 `resolved`，到 `node_modules` 记 `external`，出 workspace 记 `unresolved` + `path-outside-workspace`；CompilerHost 只读文件、超 `maxFileBytes` 返回 undefined 并记 skipped、`writeFile` 不实现、`resolveModuleNames` 校验结果路径、读前 `isInsideDir`、取消检查在 `getSourceFile` 与遍历循环。
- **边生成**：
  - `imports`：`ImportDeclaration`/`ExportDeclaration.moduleSpecifier` 字面量、`ImportEqualsDeclaration`、字面量 `import('...')`；相对/tsconfig paths 映射到 workspace 内已存在文件 → `resolved`；`node_modules` → `external`（`to.ref` 为包名）；非字面量/缺失/越界 → `unresolved`（`to.ref` 源文本截断 ≤512）；`import type` 标 `typeOnly:true`。
  - `exports`：`ExportDeclaration`（含 `export * from`/`export {x} from`）、导出修饰符声明、`export default`；workspace 内目标 `resolved` + `to.symbolKey`；外部 `external`；否则 `unresolved`；转出标 `reExport:true`。
  - `extends`/`implements`：L2 用 `typeChecker.getSymbolAtLocation` 找到 workspace 内声明 → `resolved` + 目标 symbolKey；外部（如 `extends EventEmitter`）→ `external` + `ref`；无法解析 → `unresolved`。
  - 每条边带 `evidence {file,line,column}`；`from.file` 必填、符号内关系 `from.symbolKey` 必填；语法层文本推断目标用 `inferred`；M1 不产出 `calls`/`references`（LSP/SCIP 后扩展）；边按 `(from.file,from.symbolKey??'',relation,to.file??to.symbolKey??to.ref,typeOnly?,reExport?)` 去重；单文件边上限 10000（截断 `truncated:true`）。
- **异常输入**：无 `node_modules` 仍 L1；用 TypeScript 自带 lib.d.ts 建 Program，外部 import 标 `external`/`unresolved`；语法/类型错误只进 diagnostics（≤50/文件，仅 code/位置），不改变边 resolution 的诚实语义；超大文件 `skipped/file-too-large`；超大 workspace 回退 L1；非 UTF-8/二进制/不支持扩展由 host 拦截或 `skipped/not-text`；symlink 出界 `error/workspace-escaped`；tsconfig 损坏 `available:true` + `tsconfig-invalid`，走 L1；单文件异常只该文件 `error` + 稳定 reason；取消在文件循环/每 2000 AST 节点/`getSourceFile` 前检查，`-32800` 返回；不执行项目 scripts/不 emit/不写盘（除自身缓存由 host 管）。
- **IPC 示例**（遵循 §3.3）：host→provider `initialize {protocolVersion:1, workspace:{root:'/repo/example', workspaceId:'baseline'}, limits}`；provider→host `{protocolVersion:1, provider:{id:'typescript',version:'0.1.0'}, capabilities:{...}, limits}`；`detect` 返回 `{available:true, analysisLevel:'static-semantic', reasons:[], environment:{typescript:'5.6.2', tsconfig:'tsconfig.json', nodeModules:true}}`；`analyze` 示例同 §3.3 字段（`files:[{path:'src/a.ts', contentHash:'...'}]` → `ProviderFileResult[]`）；取消 `{"jsonrpc":"2.0","method":"$/cancelRequest","params":{"id":3}}` → error `-32800`。
- **性能/取消**：批默认 ≤50 文件/请求 ≤1MiB；进程内缓存 SourceFile（path+contentHash）与当前 Program，配置/内容变化或 host `reset` 才重建；取消检查点如上；M1 不做 worker_threads/跨进程持久化/预编译 native；记录 weave 仓库首次/增量耗时、文件/符号/边数、RSS 峰值，不设硬阈值。

### 3.5 安装、发现、更新、卸载与诊断

- **prefix 结构**：`<data>/architecture/providers/{package.json,package-lock.json,node_modules/@weavecode/weave-provider-typescript/...,node_modules/typescript/...}`；`install.ts` 仅在目录缺失时创建最小 `package.json`（`{"name":"weave-architecture-providers","private":true,"dependencies":{}}`），不覆盖已有 lock/依赖；npm 正常解析 Provider 包依赖（已有 npm 包由 npm 拉取，不由 weave 打包）。
- **CLI（用户显式触发，仅 CLI 执行 npm）**：
  - `weave arch providers install <pkg[@version] | ./local.tgz> [--registry <url>] [--save-exact] [--dry-run]`
  - `weave arch providers remove <packageName>`
  - `weave arch providers list [--json]`
  - `weave arch providers update [<packageName>]`（M1.5；M1 可用 `install <pkg>@latest`）
  - 行为：校验包 spec 形态（`(@scope/)?name(@version)?` 或存在的本地 `.tgz`；拒绝 `-` 开头/空白/换行/NUL/`--`；`--registry` 必须 http(s) 无空白）→ 确保 prefix 与 package.json → 调用 `npm install --prefix <dir> [--save-exact] [--no-audit --no-fund] [--registry <url>] <spec>`，透传 stdout/stderr 与退出码，失败不静默、不自动回滚 → 完成后立即 discovery + manifest 校验并打印 `available/incompatible/degraded` 与原因；「安装成功但不可用」退出码非零并提示 `remove` → 不自动索引项目、不后台下载。`remove`：`npm uninstall --prefix <dir> <packageName>` 并清该 Provider 运行期租约/缓存。`update`：`install pkg@latest` 或 `npm update --prefix <dir> pkg`，更新后重校验，不自动回退（提示可 `install pkg@<old>`）。
  - Windows npm 调用：优先定位 `process.execPath` 同级 `node_modules/npm/bin/npm-cli.js` 并 `process.execPath [npm-cli.js, ...args]`（免 `.cmd` 与 shell 注入）；找不到时才用严格校验参数的受控 `cmd.exe /d /s /c` 形态（`windowsHide:true`）；POSIX `npm` + 参数数组 `shell:false`。
  - 镜像/离线：继承 npm `.npmrc`/`npm_config_registry`/proxy 环境；`--registry` 覆盖；支持本地 tgz 与 npm 缓存离线；daemon 索引作业零网络。
- **发现（`providers/discovery.ts`，CLI 与 daemon 共用一份）**：按 §3.1 优先级；prefix 扫描仅 `node_modules` 直接包目录与 `@scope/*` 一层（条目上限 200，跳过非目录/越界 symlink）；settings `extraPaths`（绝对路径，可为单包目录或 `node_modules` 目录一层扫描）/`extraPackages`（从全局候选根解析）；全局同级只查 `node_modules/@weavecode/weave-provider-*` 与顶层 `weave-provider-*`；`npm root -g` 懒执行（超时 3s、`windowsHide`、缓存 5 分钟、失败静默）；同 id 按优先级取最高，其余记 `shadowed`；只读 manifest 与校验，不 spawn；结果缓存 30s；`POST /projects/:id/architecture/providers/rescan` 或 settings 保存/CLI list 强制刷新；不挂 watcher。
- **诊断状态模型**：`available`（存在、manifest 过、协议/引擎/Node 兼容、入口可解析、必需 externalBins 存在、detect 通过或未首次 spawn 标 `pending-detect`）、`degraded`（可用但部分能力不可用：可选外部工具缺失、`detect.available=false`、无 tsconfig 语义降级、`capability-mismatch`、`runtime-evidence` 不在范围、`workspace-too-large-for-program`）、`missing`（某语言无 Provider，基础扫描仍工作，reason `provider-missing` + installCommand）、`incompatible`（manifest/schema/entry/协议/引擎不匹配、M1 lsp 未启用、同级冲突）、`disabled`（settings `architecture.providers.disabled` 含 id）、`error`（握手失败、spawn 失败、连续崩溃 ≥2、超时；附归一 `lastError`）。
  `ProviderDiagnostic` 字段：`id, packageName, version, protocolVersion, manifestPath`（相对包目录）、`packageDisplayPath`（相对 `<data>`/`<cache>` 或家目录替换为 `~`，**REST 不返回绝对路径**）、`source:'prefix'|'settings-path'|'settings-package'|'global-sibling'|'npm-root-g'`, `status`, `reasons[{code,message,retryable?}]`, `languages`, `extensions`, `transport`, `analysisLevel`, `capabilities`, `license`, `checksum?`（Provider 包 tarball/入口校验摘要，来自 npm integrity 或 manifest）、`executable?`（LSP/CLI 入口逻辑路径）、`installCommand`, `shadowed[]`, `lastError?`, `errorCount`, `lastExitCode?`, `lastStartMs?`, `lastAnalyzeMs?`, `activeLeaseCount`, `resourceUsage? {rssBytes?}`（采自租约/进程统计，无则 null）、`stderrSummary?`（脱敏 ≤8KiB）、`detectedAt`。
  `GET /projects/:id/architecture/providers` 返回 `{ installDir, discovery:{scannedAt,durationMs,sources}, providers[], coverage[] }`（coverage 每语言/扩展状态 + 原因）；`POST .../providers/rescan` 重扫并返回同结构；项目 `status`/`overview` 内 `providerCoverage` 复用同一判定，不另起一套。
- **缓存/GC**：prefix 的 `node_modules`/lock 归 npm，weave GC 不删（只有 `providers remove`/npm 卸载移除）；运行期租约账 `<cache>/architecture/provider-leases.json` 可弃，启动清理死 pid 条目（pid + 启动标记匹配防误杀）；空闲 60s 退出；daemon 停机 shutdown→exit→kill；不保留多版本并存目录（升级覆盖，回退用 `install pkg@old`）。

### 3.6 Provider 安全与资源限制

| 风险 | 控制 |
|---|---|
| 加载非预期代码 | 仅显式安装/声明包且带合法 `weave.provider`；不扫描任意目录/项目 `node_modules`；不自动安装/更新 |
| 路径穿越/符号链接 | `entry` `./` 开头、无 `..`/绝对、realpath 在包目录内；LSP bin 在依赖真实目录内；workspace 读路径 realpath 在 workspaceRoot 内（node_modules 类型声明只读例外且不出符号） |
| 命令/参数注入 | 一律 `shell:false` + 参数数组；entry/bin 来自 manifest 非请求；不把项目文件内容当命令行；npm spec/参数严格校验 |
| Windows `.cmd` | Batch 用 `process.execPath`+JS entry；LSP 解析包内 JS bin；npm 走 `npm-cli.js` 或受控 shell；外部工具只探测 |
| env 泄漏 | allowlist（见 §3.3）；不传 secret/NODE_OPTIONS；测试断言 `SECRET_TOKEN` 为 undefined |
| stderr 泄漏 | stdout 协议 / stderr 日志；只保留尾部 8KiB 去 ANSI；普通 UI 不展示原文；日志脱敏 |
| 资源失控 | 单行 8MiB、单批 50/200 文件、符号 5000/边 10000、`--max-old-space-size`、初始化/探测/批超时、取消宽限、并发上限 |
| 子进程残留 | 跟踪 pid；shutdown→exit→kill；POSIX 进程组、Windows `taskkill /PID /T /F` 或等价树杀；租约账启动回收 |
| 崩溃连累 daemon | 异步通信/异常捕获/spawn error/exit 监听；单作业失败不影响 daemon；连续失败熔断 |
| 隐式执行项目脚本 | daemon 不调 npm/pnpm/tsc/项目 scripts；TS Provider 只用 Compiler API noEmit；测试项目 scripts 全 `exit 1` 仍可索引 |
| 非法输入污染归一 | normalizer 校验路径/key/relation/span、去重、上限、未知 relation 丢弃 + warning、contentHash 不一致丢弃 |

### 3.7 仓库/发布改动与独立 semver

- `packages/weave-provider-typescript/` 新增可发布包（`pnpm-workspace.yaml` 的 `packages/*` 自动纳入开发/测试）；根 `tsconfig.json` 可加入该包 release，仅验证编译；`build` 复用 `scripts/minify-dist.mjs` 形态。
- `scripts/pack-weave.mjs`：`PACKAGES` 保持不含 `weave-provider-*`；`packages/weave/package.json` dependencies/bundleDependencies 不含 Provider 与 `typescript`；增加打包断言（stage/umbrella deps 无 `weave-provider-*`/`typescript`；误加 Provider 到 PACKAGES 时 pack 前报错）。
- `scripts/release.mjs`：`COMPONENTS`/`ALL_PACKAGES`/`VERSION_FILES` 保持核心锁步集合，不纳入 Provider；末尾提示 Provider 独立发布。
- `scripts/bump-version.mjs`：核心 `TARGETS` 不变；`version:check` 只更新提示文案并可增加 Provider 自身合法性校验（semver、`private!==true`、`protocolVersion===1`、无 `@weavecode/*` 或 `workspace:` 运行时依赖），不比较 Provider 版本与 weave 版本。
- 新增 `scripts/release-provider.mjs`：用法 `node scripts/release-provider.mjs packages/weave-provider-typescript [--dry-run] [--proxy host:port]`；检查 `private:false`、包名 `@weavecode/weave-provider-*`、`scripts.build`/`scripts.test` 存在、`exports`/`publishConfig` 合法、manifest 合法、无私有运行时依赖、semver 合法、`engines.weave` 覆盖当前 weave；执行包 build/test → pack → `pnpm publish <tgz> --access public --registry=https://registry.npmjs.org/ --no-git-checks`；tag `provider-typescript-v<ver>`；复用 release.mjs 的 DNS 哨兵/代理思路（独立实现或提取共享纯函数）；dry-run 打印包内容清单（不含 src/tests/devDeps）。
- 伞包与 Provider 的验证：`node scripts/pack-weave.mjs --skip-build`（或等价单测）断言产物不含 Provider/`typescript`；Provider 包 `npm pack` 可独立 `npm install --prefix <temp>` 并通过 manifest 校验；根 `npx tsc -b` 与 Provider 包测试通过。

### 3.8 Provider 测试、验收与里程碑演进

- **单元/集成**：manifest 校验全字段（各 `incompatible` reason 不 spawn）；semver range；发现优先级/shadow/条目上限；NDJSON 半行/多行/超大行/坏 JSON/stdout 混日志/id 匹配/错误码/`$/cancelRequest`/`Content-Length` UTF-8 字节测试；TS Provider 符号/tsconfig extends-paths-references/无 node_modules/语法与类型错误/超大文件/非 UTF8/symlink 出界/key 稳定/contentHash 回显/取消/program 超限回退；normalizer 路径与越界/去重；CLI install/remove 参数和 npm 调用形态（mock npm，不联网）。
- **fake provider**：临时目录构造含 `weave.provider` 的极简 Provider（固定结果/协议不兼容/不响应/超时/`process.exit(1)`/超大输出/忽略 shutdown/读 env 与 argv），放临时 prefix 或 settings extraPaths；断言 daemon/调度器存活、状态正确、env allowlist/cwd=workspaceRoot/args 仅 `--max-old-space-size` + entry、输出截断、无子进程残留；断言项目 `node_modules` 里放带 manifest 的包默认不被发现。
- **真 TS Provider**：隔离 fixture 安装本地 pack 产物到临时 prefix：有 tsconfig paths/references 的跨文件边 `resolved`、extends/implements 目标正确；删除文件后仅受影响重解析、指向它的边变 unresolved；项目 scripts 失败/无 node_modules/语法错误仍产 L1 且不执行脚本不生成构建产物；取消后上一 ready 保持；不兼容 manifest 不 spawn（用 pid 文件验证）；无任何 Provider 时 `missing` + 基础扫描正常。
- **M1 验收**：无 Provider 可完成基础基线；安装 TS Provider 后语义增强且不执行项目脚本/构建；崩溃/超时/取消/大输出 daemon 不崩；不兼容不加载并给稳定 reason；发现优先级/shadow 测试过；安全测试全绿；`npx tsc -b`/各包 `tsc --noEmit`/相关 vitest（`--maxWorkers=1 --dir <主工作区>`）过；伞包不含 Provider/`typescript`；源码 <800 行；记录 weave 仓库首次/增量耗时、文件/符号/边数与 RSS（不设阈值）。
- **演进**：

| 阶段 | Provider 内容 | 退出条件 |
|---|---|---|
| M1 | builtin-basic + Batch 协议 v1 + prefix/settings/global 发现 + 诊断 REST/CLI + `@weavecode/weave-provider-typescript`（L1 始终、L2 条件）+ 子进程隔离与安全基线 | 上述 M1 验收全过 |
| M1.5（可选插入） | 通用 LSP Adapter（Content-Length 字节帧、能力映射、workspace 生命周期、文档同步、超时/取消/重启）；首个 LSP manifest 包（如 pyright 或 typescript-language-server）；`providers update`；SCIP Adapter Spike（只验证 indexer 发现与 `.scip` 导入 DTO） | LSP 包 available、按 workspace 隔离启动/退出、崩溃恢复；SCIP spike 报告与风险记录，不阻塞 M2 |
| M2（可选扩展） | SCIP Adapter 转正（复用已有 npm `scip-*`，解析 `.scip` → DTO/证据，记录 indexer 版本）；第二批语言 Provider（LSP manifest 包，如 Python/pyright）；系统工具 Provider 仅 `requires.externalBins` 探测 + LSP 启动 | 多语言可选安装；缺外部工具显示 degraded+原因；失败隔离 |
| M3 | Provider 覆盖度进入首批 5 个只读 MCP 工具（`architecture_index_status`/`architecture_change_context` 等，通过 `providerCoverage`/`coverage` 字段）；其余 7 个工具归 M5 第二批 | MCP 只读、带 schema、作用域正确、provider-missing 明示安装提示 |
| M4 | 多 workspace 下 Provider 进程/租约/lsp 租户隔离、孤儿清理、取消/超时压测；overlay 证据隔离 | 两 worktree 并行手不污染；workspace 删除无孤儿进程/租约；缓存不串 |
| M5 | 多语言扩展包；分析等级扩展评估（Build-aware 作为后续可选 Provider 方向，不默认调用项目构建/脚本；Runtime Evidence 见 M5-07）；GitNexus ADR 收口（不进入关键路径）；Provider 诊断/版本兼容提示增强（仍显式安装/更新） | 新语言不改 core/host 协议即可接入；独立启用/停/升级可用；Runtime Evidence 若交付则与静态分通道展示；Build-aware 未交付列为限制不伪装已支持 |

---

## 4. 知识、治理、规则与 AI 语义审查

### 4.1 三层知识模型与状态/来源映射

| 层 | 内容 | 来源 | 存储 | 可否作为强制依据 |
|---|---|---|---|---|
| **Reality** | 文件、Symbol、Edge、Package、Workspace、Snapshot、配置/运行时证据 | Provider 静态分析、Git、配置、运行时 | `<project>/.weave/architecture/cache/architecture.sqlite`（可弃可重建）+ artifacts | 仅当事实在当前 snapshot 内、等级 ≥ 规则 `minimumEvidenceLevel`、`resolutionStatus` 可接受时 |
| **Intent** | Module、Contract、Rule、Decision 索引、Exception、Reword | 人类审阅后的 YAML；`docRef` 指回权威文档；AI 只能提 inferred/proposed | `.weave/architecture/{modules,contracts,rules,decisions,proposals,exceptions}/*.yaml`（随 Git） | 仅 `approved` 的 Module/Rule/Exception 生效 |
| **Evolution** | Proposals、Approvals、Violations、Exceptions 生命周期、Semantic Review 任务、Knowledge Review 队列 | 治理动作与检查 | 提案/例外落 YAML；审查任务/检查结果缓存落 DB（可重建）；violation 不写 YAML | 审批记录是审计事实；未批提案不改变权威 |

**硬边界**：Reality 的 `observed` 不自动升格为 Intent 的 `approved`；YAML 不复制整张图；`docs/` 与 `CLAUDE.md` 不被 WAI 自动改写；`CLAUDE.local.md` 本机私有不作权威。

**统一枚举（`weave-core/src/architecture/model.ts`）**：

```ts
export const KNOWLEDGE_STATUSES = ['observed','inferred','proposed','approved','deprecated'] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];
export const ANALYSIS_LEVELS = ['syntax','static-semantic','build-aware','runtime-evidence'] as const;
export type AnalysisLevel = (typeof ANALYSIS_LEVELS)[number];
export const EVIDENCE_SOURCES = ['ast','lsp','scip','compiler','build','runtime','configuration','documentation','human','inferred'] as const;
export type EvidenceSource = (typeof EVIDENCE_SOURCES)[number];
export type ResolutionStatus = 'resolved' | 'partially-resolved' | 'unresolved' | 'ambiguous';
export type Confidence = number; // 0..1，仅证据强弱，不替代知识状态
```

**映射表**：

| source | 允许 analysisLevel | 典型最高 confidence | 典型 resolutionStatus | 约束 |
|---|---|---|---|---|
| `ast` | `syntax` | 0.90 | resolved/partially/unresolved/ambiguous | 只证语法事实；跨文件语义需 compiler/lsp/scip 或轻量语义 |
| `lsp` | `static-semantic` | 0.95 | resolved/partially/ambiguous | 缺依赖/SDK 可降级 |
| `scip` | `static-semantic` | 0.95 | resolved/partially | 批量离线索引，indexer 版本进缓存键 |
| `compiler` | `static-semantic` 或 `build-aware` | 0.95 / 0.99 | resolved/partially | 需编译期信息；不要求项目默认构建成功才产 L1/L2（TS Compiler API L2 记 `static-semantic`） |
| `build` | `build-aware` | 0.95 | resolved/partially | 构建配置/生成物事实；不隐式执行构建 |
| `runtime` | `runtime-evidence` | 0.95 | resolved/partially | 观察到调用不等于全路径存在，独立证据通道 |
| `configuration` | `syntax` 或 `static-semantic` | 0.90 | resolved/partially | tsconfig/package/workspace 配置事实 |
| `documentation` | `null`（文档意图非代码等级） | 0.60 | resolved（文档确有） | 只作 Intent 证据，必须带 docRef |
| `human` | `null` | 0.90 | resolved | 人工审阅/批准；权威落 docs/ 或 YAML approved |
| `inferred` | 取所依赖证据最低等级或 `null` | 0.30–0.60 | ambiguous/unresolved | 只能 inferred/proposed，不能单独触发 violation |

**不变式**：

1. `confidence` 不替代 `KnowledgeStatus`；approved 规则遇到高 confidence 但 analysisLevel 不足 → `insufficient-evidence`。
2. 同一关系可多 Evidence；融合保留全部来源，冲突进 Knowledge Review，不静默覆盖。
3. 合并按 source/analysisLevel 分列，不按 confidence 加权覆盖；L2 `resolved` 可覆盖同关系 L1「未见引用」，但保留 L1 evidence id。
4. AI 产出 `status: inferred`、`review.decision:'pending'`，永不自动 approved。
5. `documentation/human/inferred` 的 `analysisLevel` 可为 null，代码关系证据必须非 null。

**修订接口（摘要；完整类型落 `weave-core/src/architecture/model.ts`）**：

```ts
export const ARCHITECTURE_SCHEMA_VERSION = 1 as const;
export interface DocRef { file: string; section: string; quote?: string }
export interface EvidenceRef { key: string; source: EvidenceSource; location?: { file: string; line?: number; column?: number } }
export type AuthType = 'dashboard-session' | 'local-token' | 'project-token' | 'system';
export interface ActorRef { authType: AuthType; projectId?: number | null; at: string }

export interface ArchitectureEvidence {
  id: string; projectId: number; workspaceId: string | null; snapshotId: string;
  source: EvidenceSource; analysisLevel: AnalysisLevel | null;
  providerId: string | null; providerVersion: string | null;
  confidence: Confidence; resolutionStatus: ResolutionStatus;
  subjectRef: string; predicate: string; objectRef: string | null;
  evidenceLocation: { file: string; line?: number; column?: number; endLine?: number } | null;
  details: Record<string, unknown> | null; docRef?: DocRef; createdAt: string;
}

export interface ArchitectureModule {
  schemaVersion: 1; id: string; name: string; description: string;
  responsibility: string[]; includedPaths: string[]; excludedPaths?: string[];
  publicSymbols?: string[]; allowedDependencies: string[]; forbiddenDependencies: string[];
  owner?: string; status: KnowledgeStatus; evidenceRefs: EvidenceRef[];
  docRefs: DocRef[]; decisionRefs: string[]; revision: number;
  createdAt: string; updatedAt: string;
}

export type ContractRuleSpec =
  | { kind: 'allowed-dependencies'; from: string; to: string[] }
  | { kind: 'forbidden-dependencies'; from: string; to: string[] }
  | { kind: 'public-api'; moduleId: string; symbols: string[] }
  | { kind: 'no-cycle'; modules: string[] };

export interface ArchitectureContract {
  schemaVersion: 1; id: string; name: string; description: string;
  spec: ContractRuleSpec; status: KnowledgeStatus; docRefs: DocRef[];
  evidenceRefs: EvidenceRef[]; revision: number; createdAt: string; updatedAt: string;
}

export type RuleEnforcement = 'mandatory' | 'advisory';
export type RuleSeverity = 'info' | 'warning' | 'error' | 'critical';
export type RuleMode = 'deterministic' | 'semantic-review';
export type DeterministicCondition =
  | { kind: 'import-boundary'; importers: string[]; forbiddenTargets: string[]; excludePathGlobs?: string[] }
  | { kind: 'import-type-only'; importers: string[]; packages: string[]; excludePathGlobs?: string[] }
  | { kind: 'string-literal-pattern'; pathGlobs: string[]; contexts: Array<'comparison'|'string-literal'|'import-specifier'>; patterns: string[]; excludePathGlobs?: string[] }
  | { kind: 'harness-branch'; pathGlobs: string[]; excludePathGlobs?: string[] } // harness 名集合运行时从 core HARNESS_NAMES 派生，不写死 YAML
  | { kind: 'file-metric'; pathGlobs: string[]; metric: 'lines'|'symbols'; op: '>='|'>'; value: number; excludePathGlobs?: string[] }
  | { kind: 'structure-check'; checker: 'mcp-registry-closure' };

export interface SemanticReviewCondition { kind: 'semantic-review'; promptVersion: string; question: string; targets: Array<'module'|'rule'|'changed-files'|'diff'> }

export interface ArchitectureRule {
  schemaVersion: 1; id: string; name: string; description: string;
  severity: RuleSeverity; enforcement: RuleEnforcement;
  minimumEvidenceLevel: AnalysisLevel; mode: RuleMode; status: KnowledgeStatus;
  scope: string[]; condition: DeterministicCondition | SemanticReviewCondition;
  docRefs: DocRef[]; owner?: string; revision: number; createdAt: string; updatedAt: string;
}

export interface ProposalReview { decision: 'pending'|'accepted'|'rejected'|'deferred'; actor: ActorRef | null; at: string | null; note?: string }
export type ProposalKind = 'module'|'contract'|'rule'|'decision-ref'|'exception'|'reword'|'doc-sync';
export interface ArchitectureProposal {
  schemaVersion: 1; id: string; projectId: number; kind: ProposalKind;
  status: KnowledgeStatus; title: string; summary: string; targetRef: string | null;
  proposedValue: Record<string, unknown>; rationale: string;
  evidenceRefs: EvidenceRef[]; docRefs: DocRef[];
  source: 'human'|'mcp'|'scan'|'ai-review'; model?: string; promptVersion?: string; snapshotId?: string;
  review: ProposalReview; supersededBy?: string | null; revision: number; createdAt: string; updatedAt: string;
}
export interface ExceptionScope { modules?: string[]; files?: string[]; symbols?: string[] }
export interface ArchitectureException {
  schemaVersion: 1; id: string; projectId: number; ruleId: string;
  scope: ExceptionScope; reason: string; status: KnowledgeStatus;
  approval: ActorRef | null;
  /** 创建时必须显式给出 ISO 字符串或 null；null=永久（UI/check 标注「永久」），缺省键 400 */
  expiresAt: string | null;
  revokedAt: string | null; revokedBy: ActorRef | null;
  revision: number; createdAt: string; updatedAt: string;
}
export interface ArchitectureReword {
  schemaVersion: 1; id: string; projectId: number; targetRef: string;
  language: string; text: string; status: KnowledgeStatus;
  source: 'ai-review'|'human'; model?: string; promptVersion?: string;
  approvedBy?: ActorRef | null; docRefs: DocRef[]; revision: number; createdAt: string; updatedAt: string;
}
```

**Proposal 审批结果映射**：创建（人/MCP）→ `status:'proposed', decision:'pending'`；AI → `inferred/pending`；accept → `approved/accepted`（必要时写目标 YAML）；reject → `deprecated/rejected`；defer → `proposed/deferred`；被替代 → `deprecated` + `supersededBy`。Exception：`proposed`（未生效）/`approved`（按 `isExceptionActive` 派生 active）/`deprecated`（撤销或过期归档）。

**校验不变式**：semantic-review 规则 `condition.kind` 必须匹配；`approved` deterministic 规则才强制；Module/Rule/Contract `docRefs.length >= 1`（approve 时缺则 400 `doc-ref-required`）；Exception scope 至少一维非空、reason 必填、approval 仅 approved 后非空；docRef file 在项目根内且 section 可定位（定位失败进 Knowledge Review `doc-ref-stale`，不算 violation）。

### 4.2 `.weave/architecture/` 布局、YAML 与写入规则

```text
<project>/.weave/architecture/
  .gitignore              # cache/  *.sqlite  *.sqlite-*
  config.yaml             # schemaVersion/index ignore/rules defaults/knowledge defaults（无密钥）
  modules/<id>.yaml       # modules: [...]
  contracts/<id>.yaml     # contracts: [...]
  rules/<file>.yaml       # rules: [...]
  decisions/index.yaml    # decisions: [{ id, title, docRef, status, relatedRuleIds, relatedModuleIds, revision, ... }]
  proposals/<id>.yaml     # 扁平单条 ArchitectureProposal
  exceptions/<id>.yaml    # 扁平单条 ArchitectureException
  cache/                  # 不提交、不进 backup/move
```

- **权威关系**：`CLAUDE.md ## Architecture`（站立规则）、`docs/ARCHITECTURE.md`（当前态总览）、`docs/ARCHITECTURE-DETAIL.md`（机制细则）、`docs/DECISIONS.md`（append-only 裁决）是人手写权威；YAML 每条记录至少 1 个 `docRef` 指向其 section（用可检索标题/§号，不用新锚点体系），不复制长文，不创建 ADR Markdown；`decisions/index.yaml` 只做索引与关联。`docs/DECISIONS.md` 增删后通过 docRef 校验发现失配 → 生成 `doc-sync` 提案，不自动改文件。
- **docRef 定位算法（`knowledge/doc-refs.ts` 唯一实现）**：依次支持① Markdown 标题路径匹配（按标题文本或 slug，如 `## 一、包结构与依赖`、`§26` 对应 `## 26.`/`§26`）；② `quote` 在该文件窗口内精确子串匹配（用于 `CLAUDE.md` 的 `## Architecture` 下粗体条目，如 `依赖硬约束`）；③ `file:line` 行锚点（可选）。匹配失败 → `doc-ref-stale` 进 Knowledge Review，不产生 violation；路径必须在项目根内且文件存在。首批规则不得使用不存在的二级标题（例如 `### 依赖硬约束`），统一用 `section + quote`。
- **示例（config.yaml）**：

```yaml
schemaVersion: 1
project:
  defaultWorkspace: baseline
index:
  ignore: ["node_modules/**", "dist/**", ".weave/**", "**/*.min.js"]
  maxFiles: 300000
rules:
  defaultEnforcement: advisory
  defaultMinimumEvidenceLevel: syntax
knowledge:
  docRefRequired: true
  aiWriteDefault: proposed
```

- **示例（rules/dependency-rules.yaml 一条规则）**：

```yaml
schemaVersion: 1
rules:
  - id: arch.core-no-outbound
    name: core 零外向依赖
    description: packages/weave-core/src 不得 import harness/server/cli。
    severity: error
    enforcement: mandatory
    minimumEvidenceLevel: syntax
    mode: deterministic
    status: approved
    scope: ["packages/weave-core/src/**"]
    condition:
      kind: import-boundary
      importers: ["packages/weave-core/src/**/*.ts"]
      forbiddenTargets: ["@weavecode/harness", "@weavecode/server", "@weavecode/cli"]
    docRefs:
      - file: CLAUDE.md
        section: "## Architecture"
        quote: "依赖硬约束"
      - file: docs/ARCHITECTURE.md
        section: "## 一、包结构与依赖"
    owner: weave
    revision: 1
    createdAt: "2026-12-21T00:00:00.000Z"
    updatedAt: "2026-12-21T00:00:00.000Z"
```

- **示例（proposals/<id>.yaml，AI 产出为 inferred）**：字段同 `ArchitectureProposal`（`schemaVersion, id, projectId, kind, status, title, summary, targetRef, proposedValue, rationale, evidenceRefs, docRefs, source, model?, promptVersion?, snapshotId?, review:{decision:pending,actor:null,at:null}, revision, createdAt, updatedAt`）；`source:'ai-review'` 时 `status:'inferred'`、`model/promptVersion/snapshotId` 必填；MCP/项目 Bearer 创建时 `status:'proposed'`、`source:'mcp'`。
- **示例（exceptions/<id>.yaml）**：`ruleId, scope:{modules?,files?,symbols?}, reason, status, approval:{authType,at}, expiresAt, revokedAt, revokedBy, revision,...`。
- **写入规则（唯一权威清单）**：写 YAML 的入口仅限：① `POST /projects/:id/architecture/proposals`（创建 `proposals/<id>.yaml`，status 强制 `proposed`/AI `inferred`，`review.decision:'pending'`）；② `PATCH /projects/:id/architecture/proposals/:id`（仅 pending/inferred 提案可编辑 title/summary/proposedValue/rationale/docRefs，CAS 校验，写回 `proposals/<id>.yaml`）；③ `POST /projects/:id/architecture/proposals/:id/decide`（accept：把目标知识写入 `modules/contracts/rules/exceptions` 对应 YAML 并更新/归档提案 YAML；reject/defer：只更新 `proposals/<id>.yaml` 的 `status/review`）；④ `POST .../exceptions`（grant，写 `exceptions/<id>.yaml`）；⑤ `POST .../exceptions/:id/revoke`（更新 `exceptions/<id>.yaml` 的 status/revokedAt/revokedBy）；⑥ CLI `weave arch baseline --write`（只写 `proposals/` 的 `BaselineProposalDraft` 草稿，不写正式知识）。后台索引/扫描不写 YAML；AI 审查任务完成时只允许写 `proposals/<id>.yaml`（由 KnowledgeService 统一调用，不允许直接写 modules/rules 等正式文件）。项目级 Promise 链互斥串行写；写前重读计算 sha256 与请求 `If-Match`/etag 比较，不匹配 409 `yaml-revision-conflict` 并返回当前 etag/diff 摘要；临时文件+同目录 rename 原子替换；不自动 merge/rebase/git commit；成功写入才 `revision+1`。项目 Bearer 只能创建/编辑 `proposed` 提案（即使 body 传 approved 也由服务端强制）；`source:'ai-review'` 强制 `inferred`。路径限定 `.weave/architecture/` 且校验无 `..`/symlink 逃逸；仅 allowlist 子路径。损坏 YAML 给校验错误不覆盖原文件。

### 4.3 Contract Engine 与首批规则

**评估流程**：加载 `rules/*.yaml` 中 `status=approved` 规则 → 对 `mode=deterministic` 规则解析 scope 内候选事实 → `gradeEvidence(evidence, minimumEvidenceLevel)`：等级不足 → `insufficient-evidence`（不产 violation）；命中 → 检查 active exception（ruleId 相等 + scope 任一维度命中文件/模块/符号、未过期未撤销）→ 命中记 `suppressed-by-exception`；否则 `enforcement=mandatory` → violation，`advisory` → observation；未命中 pass/not-applicable。`semantic-review` 规则只入异步审查任务产出 inferred 提案，不直接产 violation。

**实现落点**：`rules/engine.ts`（编排/分级/聚合）、`rules/evidence-grade.ts`（唯一判据）、`rules/exceptions.ts`（`isExceptionActive`/`exceptionMatches`）、`rules/<rule>.ts`（纯函数，不读盘只消费快照投影）、`knowledge/yaml-store.ts`（读写/CAS/校验）。`CheckResponse` 形状同 §5.1 的 `POST /check`；`insufficient-evidence` 样例：

```json
{
  "ruleId": "arch.web-type-only-core-harness",
  "status": "insufficient-evidence",
  "severity": "error",
  "enforcement": "mandatory",
  "mode": "deterministic",
  "minimumEvidenceLevel": "syntax",
  "haveEvidenceLevels": [],
  "candidates": [{ "subjectRef": "file:packages/weave-server/web/src/lib/api.ts", "why": "未回报 importType 标记", "evidenceKeys": [] }],
  "reason": "minimum evidence level not met for candidate facts"
}
```

**首批 5 条规则（M2 仅可启用这 5 条；以 YAML 写入并须经用户审阅确认 `status:approved` 后才产生强制 violation）**：

| id | severity / enforcement | minimumEvidenceLevel / mode | 判定概要 | docRef | 实现 |
|---|---|---|---|---|---|
| `arch.core-no-outbound` | error / mandatory | syntax / deterministic | `packages/weave-core/src/**` 的 import/export specifier ∈ `@weavecode/harness|@weavecode/server|@weavecode/cli` 或相对路径解析到 server/harness 源码 → violation | `{file:'CLAUDE.md', section:'## Architecture', quote:'依赖硬约束'}`；`{file:'docs/ARCHITECTURE.md', section:'## 一、包结构与依赖'}` | `rules/core-no-outbound.ts`，消费 M1 import 边 |
| `arch.web-type-only-core-harness` | error / mandatory | syntax / deterministic | web 内引用 `@weavecode/core`/`@weavecode/harness` 的非 `import type`/`export type` → violation；无 typeOnly 事实 → `insufficient-evidence`；**初始白名单**：现有运行期 import `web/src/lib/api/hooks.ts`、`web/src/lib/api/updates.ts` 列入 `excludePathGlobs`（或在 M2-03 改掉后移除豁免，二选一并在规则 YAML 注释说明） | `{file:'CLAUDE.md', section:'## Architecture', quote:'依赖硬约束'}`（web 仅 import type） | `rules/web-type-only.ts`；`builtin-basic`/TS Provider 必须产出 typeOnly 标记 |
| `arch.server-no-harness-branches` | warning / mandatory | syntax / deterministic | server/cli/web 中字符串字面量/比较上下文匹配 harness 名分支或数组中列多个 harness 名；harness 名集合运行时来自 `weave-core` 的 `HARNESS_NAMES`（`condition.kind='harness-branch'`）；`excludePathGlobs` 至少包含 tests/fixtures/i18n 与存量 `packages/weave-server/src/db/migrations.ts`（历史迁移字面量） | `{file:'CLAUDE.md', section:'## Architecture', quote:'harness 抽象纪律与 API 上下文契约'}`；`docs/ARCHITECTURE-DETAIL.md §26`；`.claude/skills/weave-architecture-review/SKILL.md §2.1` | `rules/harness-branches.ts` |
| `arch.sse-single-channel` | error / mandatory | syntax / deterministic | `new EventSource` 出现在 `web/src/lib/sse.ts` 之外（排除 tests）→ violation；**初始白名单**：现有只读分享页 `web/src/components/share/use-share-data.ts` 列入 `excludePathGlobs`（在规则 YAML 注明为既有分享通道，M5 前不强制改）；`CLAUDE.md` 的 SSE 单通道规则引用同条 | `{file:'CLAUDE.md', section:'## Architecture', quote:'SSE 单通道'}`；`docs/ARCHITECTURE-DETAIL.md §9` | `rules/sse-single-channel.ts` |
| `arch.mcp-registry-closure` | error / mandatory | syntax / deterministic | `MCP_SERVERS` 的 `{name,path}` 集合 == `BUILTIN_MCP_SERVERS` 对应集合；每个 `toolRequest` 的 method+path 命中 daemon 路由；缺一 violation，源码/结构提取失败 → `insufficient-evidence` | `{file:'CLAUDE.md', section:'## Architecture', quote:'内置 MCP 由 daemon 托管'}`；`packages/weave-server/src/daemon/mcp/registry.ts:63` 注释 | `rules/mcp-registry-closure.ts`：通过 host 侧只读 `StructureFactProvider`（读 active snapshot 文件清单 + 项目内根限定只读解析 `MCP_SERVERS`/`BUILTIN_MCP_SERVERS`/`toolRequest` 字面量，按 `snapshotId+blobHash` 缓存，产出带 `path:line` 的 Evidence；解析失败 → `insufficient-evidence`），与 `registry.test.ts:408-418,624-737` 双保险 |

**初始规则 YAML 交付与批准**：5 条规则以候选 YAML 模板形式随 M2 代码/文档提供（`rules-seed` 常量 + 文档示例），**不自动写入其他项目**；weave 仓库自身在 M2 实现并通过 schema/docRef 校验后以 `status: proposed` 提交到 `.weave/architecture/rules/*.yaml`（WAI-M2-13），不自动批准、不产生强制 violation；需要启用的项目（含 weave 自身）由用户通过 Knowledge Review 或 `POST .../decide` 逐条 accept 为 `status:approved`。自动化测试在临时项目 fixture 中创建显式 `status:approved` 的 YAML 验证强制/豁免语义；M2 验收不依赖仓库内规则已被批准。其他候选（≥800 行 file-metric、docs 同步、worktree 隔离、auth scope 等）以 `status:proposed` 进 Knowledge Review；`file-metric` 阈值需用户确认后启用。

**Exception 生效/到期/撤销**：创建接口必须显式带 `expiresAt` 键（ISO 字符串或 `null`=永久，缺键 400；永久例外在 UI/check 结果标「永久」）；`isExceptionActive = status==='approved' && revokedAt===null && (expiresAt===null || Date.parse(expiresAt)>now)`；三维度匹配（files glob / finding 所属 module id / subjectRef 或 stable symbol key 精确）；三维度全空非法；过期/撤销后下次 check 重新暴露 violation；例外不掩盖 `insufficient-evidence`；grant/revoke 仅 dashboard/local token 并记录 `ActorRef`，revoke 置 `deprecated` + `revokedAt/revokedBy`。

### 4.4 Change Impact（M3）

**能力分级（必须分开，不混报）**：

| 级别 | 定义 | 可作确定结论 | 证据要求 |
|---|---|---|---|
| `direct` | 输入文件/符号直接命中：定义位置、直接 import/依赖边、所属 Module、直接相关测试 | 是（在覆盖范围内） | resolved，等级 ≥ Provider 实际等级 |
| `transitive` | 沿 `resolved` 边按方向传递（默认深度 3，上限 6），返回 `via` 路径 | 是（受路径/深度限制） | 路径每条边 resolved |
| `inferred` | `partially-resolved/unresolved/ambiguous` 边候选、命名/路径启发式、动态导入/框架约定、无解析语义的同名猜测 | 否，标「推断需确认」 | 带原 resolutionStatus 与候选 Evidence，不与前两类混计 |

**接口**：

```ts
export type ImpactLevel = 'direct' | 'transitive' | 'inferred';
export interface ChangeImpactInput {
  projectId: number; workspaceId?: string | null; snapshotId?: string | null;
  files?: string[]; symbols?: string[]; baseCommit?: string | null; headCommit?: string | null;
  maxDepth?: number; includeTests?: boolean; budgetChars?: number;
}
export interface ImpactNode {
  ref: string; kind: 'file'|'symbol'|'module'|'test'; level: ImpactLevel;
  via?: string; resolutionStatus: ResolutionStatus; evidenceLevel: AnalysisLevel | null;
  evidenceKeys: string[]; moduleId?: string | null;
}
export interface ChangeImpactResult {
  projectId: number; workspaceId: string | null; snapshotId: string | null;
  status: 'ready'|'partial'|'index-not-ready';
  direct: ImpactNode[]; transitive: ImpactNode[]; inferred: ImpactNode[];
  affectedModules: Array<{ moduleId: string; name: string; status: KnowledgeStatus; directCount: number; transitiveCount: number }>;
  boundaryChanges: Array<{ moduleId: string; from: string; to: string; relation: string; level: ImpactLevel }>;
  tests: ImpactNode[];
  ruleRisks: Array<{ ruleId: string; state: 'violation'|'at-risk'|'insufficient-evidence'|'suppressed-by-exception'; severity?: RuleSeverity; evidenceKeys: string[]; message?: string }>;
  possibleCycles: Array<{ path: string[]; level: ImpactLevel }>;
  coverage: { snapshotFiles: number; affectedFiles: number; semanticCoverage: Partial<Record<AnalysisLevel, number>>; degradedReasons: string[] };
  warnings: string[]; recommendedVerification: string[];
}
```

**各阶段能回答什么**：

| 问题 | M1 | M2 | M3 |
|---|---|---|---|
| 改了文件 A，谁直接 import A | 能（resolved 本地边 direct；未解析进 inferred） | 同 M1 + 所属 module | 同 M2 |
| 传递影响 | 能（仅 resolved 边反向传播 + via + 深度上限） | 同 M1 + 模块边界变化 | 同 M2 |
| 改了 Symbol X 谁调用/引用 | 仅当 Provider 产出 call/reference 边，否则给定义/同名候选标 inferred | 同左 | 同左，change-context 显式列 coverage |
| 相关测试 | 路径约定（`*.test.ts`/`__tests__`）与已解析 import 关系；前者 inferred | 同 M1 | 同 M1 + 建议验证范围 |
| 涉及哪些 Module/违反哪些 approved 规则/有无 exception | 不承诺（M1 无治理） | 能（module membership 来自 YAML `includedPaths`；check 对 affected 集合） | 能 |
| 是否职责漂移/抽象不合理/重复建设 | 不能 | 仅 AI 已配置且触发 semantic review → inferred 提案 | 能（解释+evidence refs+inferred） |
| 跨 Worktree A/B、merge preview | 不能 | 不能 | 不能（M4） |
| 运行时调用/DI/反射实际绑定、构建期宏 | 不能 | 不能 | 不能（只读已有 runtime evidence，若有） |

### 4.5 AI 语义审查（M2 API 预留 / M3 执行）

- **配置复用**：`settings.ai`（`baseUrl`、`model`，现有默认空）+ `<dataRoot>/local/ai.json`（`getAiKeyPath`）；密钥不进 settings、不回显；不新增密钥文件。`settings.architecture.semanticReview` 段见 §0.3：`enabled` 默认 false、`sendSourceSnippets` 默认 false、`maxCharsPerFile=8000`、`maxFilesPerRun=20`、`maxCharsPerRun=60000`、`timeoutMs=60000`、`maxRunsPerHour=10`、`cacheTtlMs=86_400_000`（毫秒，24h）、`promptVersion='arch-review-v1'`。
- **非流式共享调用**：在 `daemon/ai/chat.ts` 抽出并导出：

```ts
export interface ChatCompletionArgs { baseUrl: string; apiKey: string; model: string; messages: Array<{role:string;content:string}>; signal?: AbortSignal; timeoutMs?: number }
export async function chatCompletion(args: ChatCompletionArgs):
  Promise<{ ok: true; content: string; usage?: Record<string, unknown> }
        | { ok: false; error: string; code: 'timeout'|'upstream'|'empty'|'network' }>;
```

  复用 `${baseUrl}/chat/completions`、Bearer 头、`stream:false`、超时/错误截断（≤300 字符）；`streamChat` 改调同一实现、行为不变；调用方负责发送前脱敏与字符预算。`decision.*` 仅作可选预筛：`createDecisionModelTier` 对候选批量问「是否触及模块边界/公开契约/职责漂移」，`P(yes) ≤ 0.3` 跳过昂贵审查记 `skipped-by-prefilter`，中间带/失败/未配置则按请求入队（不误拦）；结果只入 job 审计字段。
- **任务与状态**：`semantic_review_jobs` 表（cache 档，M3 迁移）：`queued → running → succeeded|failed|cancelled`；同项目串行/单飞，队列上限 8（超出 429 `semantic-review-budget-exceeded`）；daemon 重启 `running → failed(restart-interrupted)` 不自动重跑；取消 AbortController 终止上游 fetch。缓存 key = `sha256(snapshotId + workspaceId + promptVersion + model + targetSetHash + ruleId + sendSourceSnippets)`；命中且未过 TTL 复用并生成 `cacheHit:true` job；`forceRefresh` 跳过缓存；缓存只存结构化结果与 evidence refs，不存原 prompt/源码。
- **预算/脱敏/隐私**：入队前估算字符按 `maxCharsPerRun` 截断，超限在结果 `budget.truncated=true`；`sendSourceSnippets=false` 时不发源码原文，仅发模块摘要/规则描述/docRef 引文/变更文件路径/符号签名；为 true 时只发命中符号附近窗口且 `maxCharsPerFile` 限制；敏感文件（`.env*`、`*.pem`、`*.key`、`id_rsa*`、`auth.json`、`local/*`、含 token/secret/password 命名）不发原文；文本发送前替换 `Bearer ...`、`(api_key|token|secret|password) = ...`、长 hex/base64 随机串为 `«redacted»`，本机绝对路径转项目相对；上游错误只回传截断脱敏文本进 job.error。
- **产出与审计**：只创建 `ArchitectureProposal`（`status:'inferred'`, `source:'ai-review'`, `model`, `promptVersion`, `snapshotId`）与可选 `ArchitectureReword`（inferred）；`evidenceRefs` 发送前/展示时校验可在当前 snapshot 解析，解析不到降级标 `ambiguous` 并在 rationale 标明。job 审计字段：`jobId/projectId/workspaceId/snapshotId/actor{authType,at}/model/promptVersion/inputChars/fileCount/sourceSnippetsSent/cacheHit/prefilter/startedAt/finishedAt/status/proposalIds/error?/usage?`。
- **未配置/降级**：`semanticReview.enabled=false` 或 `ai.*` 未配置 → `POST /semantic-review` 返回 409 `{ error:'semantic-review-unavailable', code:'semantic-review-unavailable' }`；确定性 check 不受影响。
- **绝不自动执行**：不自动 approve/reject；不自动产 Violation；不自动改 YAML/docs/CLAUDE.md/源码/测试；不自动执行构建/安装/项目脚本；不自动 git add/commit；未开启时**不联网**；未显式开启 `sendSourceSnippets` 时不发送源码原文；不发送敏感文件；超预算/超时不静默继续。

### 4.6 Hook、SSE、通知与 Agent Enforcement 边界

- **Hook 观察（只标脏）**：`hooks/ingest-handler.ts` 的 `IngestedHandlerDeps` 增加可选 `architecture?: { markDirty(input: { projectId: number; workspaceId?: string | null; reason: 'tool-write'|'prompt'|'turn-stop'|'session-start'|'unknown'; files?: string[]; at: string }): void }`；`daemon/hook-pipeline.ts` 透传；`daemon/boot-engines.ts:355` 装配注入 `architecture.markDirty`；解析出 project 后对 `PostToolUse`（带文件路径）、`Stop`、`UserPromptSubmit`、`SessionStart` 调标脏；整体 try/catch 吞错不阻塞 ingest。`architecture/dirty-tracker.ts` 只记 dirty（内存 + DB 已打开则 `workspaces.dirty=1`），不解析；同项目 5s 合并。`PostToolUse` 在 codex 有、antigravity 实测未触发，因此不假设必有工具事件，且无事件最迟由 `.git/index` 指纹/TTL 兜底。
- **Hook 上下文注入（M3 后置，可选，默认关闭）**：唯一通道是 `hook_rules` 的 `inject` handler 与插件 `additionalContext`（校验 `hooks/registry.ts`；白名单 `weave-core/src/harness.ts` 的 `INJECTABLE_EVENTS`：claude 5 事件、codex/antigravity 3 事件）。交付经 `hooks/mirror.ts`（inject 规则投影 mirror 文件，hook 本地渲染）或 `hooks/dispatcher.ts` outcome → `hooks/ingest-handler.ts` `appendOutbox`；依赖 `weave init` 生成的 capture hook。M3 先交付 MCP `architecture_change_context`；自动注入启用时只注入受控摘要（≤`settings.architecture.hookContext.maxChars`，默认 2000；仅 approved 模块/规则 + 证据不足提示 + docRef，带 `[wai]` 标记，不改写用户提示词），不注入 inferred 为 approved、不注入大段源码；不支持的事件（如 codex PreToolUse）配置校验拒绝。不做同步文件写入拦截器；Hook 缺失不影响核心。
- **SSE**：见 §1.3/§2.10；`DataKey 'architecture'` 无 payload invalidate 帧；触发点=路由写动作/索引状态/快照发布/审查任务/治理写；同拍合并 emit；前端只 `registerInvalidator('architecture', ...)` 失效 architecture 查询键，不新增 EventSource/轮询。
- **通知**：复用 `notify_channels` + `hooks/notify-fanout.ts`（`NotifyFanout`/`resolveNotifyTarget`）+ `notifyPayloadFor`；发送闸复用 `daemon/routes/notify/send-routes.ts:57` 的 `sendViaGate`（现为私有函数，实施时导出为共享函数或经 notify 域薄封装，不复制闸逻辑）；会话关联提醒沿用 `session_watches` 既有形态；M2/M3 不自动发高噪声违规通知；遵守「不抛进 ingest、逐通道失败隔离、不自动禁用通道」。
- **Agent Enforcement**：唯一检查入口 = `weave arch check`（CLI，等价 `POST /check`，项目 Bearer 只读）；Git Hook/CI 只是外部调用方，WAI 不自动安装/改写 `.githooks`（weave 仓 `.githooks` 只跑 privacy-scan）；退出码默认仅 approved+mandatory+证据充分+未被 exception 抑制的 violation 非零，`insufficient-evidence` 默认警告失败除非 `--strict-evidence`，advisory 不失败；CI 输出同 `CheckResponse` JSON；Git Hook 模板由用户自行启用。

### 4.7 治理安全、测试与风险

- **安全/权限检查单**：ProjectId 仅由路由数字解析查库；Workspace 归属校验；审批仅 dashboard/local（项目 Bearer 403 `forbidden-approval`）；提案写强制 proposed；YAML 写路径限定+allowlist+无 `..`/symlink 逃逸+CAS+原子 rename；快照/索引路径根内 realpath；敏感文件不入 Evidence；日志/stderr 脱敏；MCP 工具只转发 REST、输出 schema、错误脱敏；测试用临时 `WEAVE_DATA_DIR`/`mkdtemp`/mock homedir/内存 DB/假 AI fetch，不碰真实配置/令牌/超级代理仓、不联网；`npx tsc -b` + 相关 vitest `--maxWorkers=1 --dir`；新增源码 <800 行；无 harness 名分支。
- **测试点**：模型/枚举/等级排序/docRef/不变量；规则引擎每条规则命中/不命中/证据不足/exception 匹配与过期撤销/advisory/proposed 只 observation；Evidence 多来源保留与冲突；YAML 解析/CAS 409/原子写/路径逃逸/审批合并写/revision；Change Impact direct/transitive/inferred 分离与深度/预算；AI 未配置/预算/缓存/脱敏/只建 inferred/取消/重启；Hook markDirty 不重建、ingest 异常隔离、inject 白名单；SSE 单通道与 invalidate；权限矩阵（项目 token 201 proposed、decide 403、dashboard 200 写 YAML、跨项目 403、跨 workspace 403/404）。
- **风险**：YAML 与 docs 漂移 → docRef 校验只进 Review；锚点文案变化 → section 用稳定标题/§号；多 Agent 并发写 → 互斥+CAS+原子写+409；语法证据误报 → minimumEvidenceLevel + insufficient-evidence + proposed 先审；AI 成本/隐私 → 默认关/不外发/预算/缓存/脱敏/异步可取消；审批绕过 → 单一 authz 判据+矩阵测试；MCP 漂移 → 对账测试+规则；SSE 风暴 → 合并 emit 无 payload；Hook 能力差异 → 多事件标脏+TTL 兜底+注入白名单；大文件/架构纪律 → 按功能域拆分 + 质量闸。

---

## 5. 接口面：REST、MCP、CLI、SSE

### 5.1 REST API（唯一定位口径）

**通用约定**：

- 路径前缀 `/projects/:id/architecture/...`（`id` 为整数 `projects.id`）；`/api` 前缀由 server 在外部剥除（`server.ts:124-129`）；MCP/前端经既有 API 路径调用。
- 认证标记：`D` = dashboard 会话或本机令牌（可审批/写 YAML）；`P` = 项目 Bearer（项目作用域；只读或仅创建 `proposed`）；`D|P` = 两者皆可但能力按身份收窄。所有路径自动吃 `server.ts:294-299` 的项目 token 作用域（跨项目 403）；归档项目 409；项目不存在 404；`projectInScope` 二次裁剪超代/联邦范围。
- `workspaceId` 参数：缺省/空/`baseline` = 主工作区基线；M1 仅接受该值；M4 接受该项目的 sessionId（服务端解析到 `wt:<adminName>`）或 `wt:<adminName>`；不存在/不属于该项目 404/403；绝不接受客户端绝对路径。
- 分页：`limit` 默认 100、最大 500；`cursor` 不透明 keyset 游标；响应带 `nextCursor: string|null`。
- 读端点无 active 快照：返回 200 + 空结构（`snapshotId:null`, `indexed:false`, `items:[]`），状态在 `/status` 的 `index.state='empty'` 体现；不 500、不暴露路径/DB 文件。
- 错误信封 `{ "error": "<message>", "code"?: "<code>" }`；主要 code（HTTP 状态固定）：`invalid-input`(400)、`project-not-found`(404)、`workspace-not-in-project`(404，不泄露存在性)、`index-not-ready`(409)、`index-busy`(409，项目级锁被占用)、`project-not-registered`(400，CLI/接口指定未注册项目路径)、`yaml-revision-conflict`(409)、`doc-ref-required`(400)、`forbidden-approval`(403)、`semantic-review-unavailable`(409)、`semantic-review-budget-exceeded`(429)、`unsupported-schema-version`(400)、`unsupported-path`(400，WSL/不可访问路径)、`cache-unwritable`(500/503，缓存目录不可写)、`architecture-disabled`(503)。`insufficient-evidence` 是 200 结果的一部分，不是 HTTP 错误。
- 实时刷新：写/状态变化后 `deps.dataBus.emit({ key:'architecture', projectPath: project.path })`，由 `sse-hub.ts:118-123` 转 `{type:'invalidate', key:'architecture', projectPath}`；前端 invalidate TanStack Query。

**路由总表（按里程碑；所有 MCP 工具引用的路径必须真实存在且非 404）**：

| 里程碑 | 方法 | 路径 | 用途 / 请求关键字段 / 响应关键字段 | 认证 |
|---|---|---|---|---|
| M1 | GET | `/projects/:id/architecture/status` | 索引+Provider 状态（`architecture_index_status` 工具，**MCP outputSchema 与本响应逐字段一致**）：query `workspaceId?`；响应 `{ projectId, workspaceId, schemaVersion:1, index:{ state:'empty'|'indexing'|'ready'|'partial'|'failed', stage:'discover'|'classify'|'parse'|'normalize'|'persist'|'publish'|'idle'|null, progress:{processed:number,total:number}|null, activeSnapshotId, buildingSnapshotId, status, stale, dirty, baseCommit, headCommit, gitTreeOid, dirtyTree, manifestHash, createdAt, completedAt, failureReason, degradedReasons[], stats:{filesDiscovered,filesIndexed,filesParsed,filesFailed,filesSkipped,filesReused,cacheHits,symbols,edges,evidence,durationMs,truncated,peakRssBytes} }, limits:{maxIndexFiles,maxIndexFileBytes}, cache:{dbBytes,analysisCacheBytes,analysisCacheMaxBytes}, providerCoverage[], warnings[] }`；`stale=true` 当 `.git/index` 指纹/内容 hash/provider_set_hash/config_hash 与 active 快照不一致；失败文件明细经 `/snapshots/:snapshotId/files?status=error` 查询 | D\|P |
| M1 | GET | `/projects/:id/architecture/overview` | 概览（`architecture_overview` 工具，**MCP outputSchema 与本响应一致**）：M1 给 `{ projectId, workspaceId, indexed, state, baseline?, counts:{files,packages,symbols,edges,unresolvedEdges,parseFailures,modules:number|null,rules:number|null,proposals:number|null}, coverage, languages[], providers[], warnings[] }`（M1 治理未启用时 `modules/rules/proposals` 为 `null`，不伪造成 0）；M2 增 `health:{cycleCount:number|null,violationCount:number|null,criticalViolations:number|null,pendingProposals,approvedModules,approvedRules,staleKnowledge}, rulesEvaluatedAt, lastError, sources[]`（无数据源返回 null/N/A） | D\|P |
| M1 | POST | `/projects/:id/architecture/reindex` | 显式触发重建：body `{ workspaceId?, mode?:'incremental'|'full' }`；202 `{ accepted:true, deduped:boolean, workspaceId, snapshotId, status:'building'|'failed'? }`；已有 in-flight 返回同 snapshotId + `deduped:true`；不隐式安装/执行脚本 | D\|P |
| M1 | GET | `/projects/:id/architecture/symbols` | 符号检索（`architecture_find_symbol` 工具，**MCP outputSchema 与本响应一致**）：query `q`(必填), `file?`, `kind?`, `snapshotId?`, `limit?`(默认20 上限50), `cursor?`, `workspaceId?`；响应 `{ projectId, snapshotId:string|null, stale, items:[{stableSymbolKey,providerSymbolId,filePath,name,qualifiedName,kind,signature,startLine,startColumn,endLine,endColumn,analysisLevel,resolutionStatus}], nextCursor:string|null }` | D\|P |
| M1 | GET | `/projects/:id/architecture/snapshots` | 快照列表（保留期内）：query `limit?`；响应 `{ snapshots:[{snapshotId,workspaceId,status,createdAt,completedAt,manifestHash,headCommit,dirtyTree,degradedReasons,stats}] }` | D\|P |
| M1 | GET | `/projects/:id/architecture/snapshots/:snapshotId` | 单快照详情+计数；不存在/非本项目 404 | D\|P |
| M1 | GET | `/projects/:id/architecture/snapshots/:snapshotId/files` | 快照文件页：query `status?`, `cursor?`, `limit?`；`{ items:[{filePath,blobHash,language,fileStatus,sizeBytes,lineCount,metrics}], nextCursor }` | D\|P |
| M1 | GET | `/projects/:id/architecture/snapshots/:snapshotId/symbols` | 快照符号页：query `file?`, `cursor?`, `limit?`；`{ items:[...], nextCursor }` | D\|P |
| M1 | GET | `/projects/:id/architecture/snapshots/:snapshotId/edges` | 快照边页：query `from?`, `to?`, `relation?`, `resolutionStatus?`, `cursor?`, `limit?`；`{ items:[{edgeKey,fromSymbolKey,toSymbolKey,toRef,relation,origin,confidence,resolutionStatus,evidenceId,metadata}], nextCursor }` | D\|P |
| M1 | GET | `/projects/:id/architecture/evidence` | 证据查询：query `subjectRef?`, `predicate?`, `source?`, `snapshotId?`, `ids?`, `limit?`, `cursor?`；`{ snapshotId, stale, items:[...ArchitectureEvidence...], nextCursor }` | D\|P |
| M1 | GET | `/projects/:id/architecture/providers` | Provider 诊断（`architecture_provider_status` 工具）：`{ installPrefix:'data/architecture/providers', discovery:{scannedAt,durationMs,sources}, providers:[ProviderDiagnostic], coverage:[{language,status,providerId?,reason?,installCommand?}] }`（只读；无 Provider 给 missing + installCommand；路径字段按 §5.1 说明脱敏） | D\|P |
| M1 | POST | `/projects/:id/architecture/providers/rescan` | 重新只读扫描 discovery 并返回同结构（不安装、不 spawn 长期进程） | D\|P |
| M2 | GET | `/projects/:id/architecture/composition` | Composition 数据：query `workspaceId?`, `area:'loc'|'files'|'symbols'|'dependencies'`, `color:'health'|'complexity'|'knowledge'|'none'`, `depth?`(默认5 最大 8), `limit?`；响应 `{ workspaceId, snapshotId, indexed, areaMetric, colorMetric, root:{id,name,path,kind,value,colorValue,colorLabel,children[]}, truncated, caps:{maxDepth,maxNodes,returnedNodes} }`；服务端 SQL 聚合+裁剪 | D\|P |
| M2 | GET | `/projects/:id/architecture/dependencies` | 依赖方向/矩阵（M3 `architecture_dependencies` 工具复用）：query `moduleId?`, `symbol?`, `groupBy:'module'|'package'`, `relation?`, `direction?'in'|'out'|'both'`, `depth?`, `workspaceId?`；响应 `{ workspaceId, snapshotId, groupBy, nodes:[{id,name,kind,package?,path?}], edges:[{from,to,relation,count,resolved,unresolved,confidence}], matrix:[{from,to,count,byRelation,bidirectional}], truncated }` | D\|P |
| M2 | GET | `/projects/:id/architecture/modules` | Module 列表：query `status?`；`{ modules: ArchitectureModule[] }` | D\|P |
| M2 | GET | `/projects/:id/architecture/modules/:moduleId` | Module 详情（`architecture_get_module` 工具）：path `moduleId`（含 `:` 需 URL 编码）；`{ module, contracts[], incoming[], outgoing[], decisionRefs[], evidenceRefs[], yamlEtag }` | D\|P |
| M2 | GET | `/projects/:id/architecture/contracts` | Contract 列表：query `status?`；`{ contracts: ArchitectureContract[] }` | D\|P |
| M2 | GET | `/projects/:id/architecture/proposals` | 提案列表：query `status?`, `kind?`, `decision?`, `limit?`, `cursor?`；`{ proposals: ArchitectureProposal[], nextCursor }` | D\|P |
| M2 | GET | `/projects/:id/architecture/proposals/:proposalId` | 提案详情：`{ proposal, etag }` | D\|P |
| M2 | POST | `/projects/:id/architecture/proposals` | 创建提案：body `{ kind, title, summary, targetRef?, proposedValue, rationale, docRefs?, evidenceRefs? }`；服务端强制 `status:'proposed'`（项目 Bearer/MCP `source:'mcp'`；`source:'ai-review'` 强制 inferred），响应 `{ proposal }` | D\|P |
| M2 | POST | `/projects/:id/architecture/proposals/:proposalId/decide` | 审批/拒绝/暂缓：body `{ decision:'accept'|'reject'|'defer', note?, etag? }`（或 `If-Match`）；accept 时写目标 YAML（CAS），reject/defer 只改提案 YAML；响应 `{ proposal, writtenFiles?: string[], etag? }`；冲突 409 `yaml-revision-conflict` | **D** |
| M2 | PATCH | `/projects/:id/architecture/proposals/:proposalId` | 编辑 pending/inferred 提案（Review 的 Edit）：body `{ title?, summary?, proposedValue?, rationale?, docRefs?, evidenceRefs?, etag? }`；只能改 `review.decision==='pending'` 的提案，写回 `proposals/<id>.yaml`，CAS 冲突 409；响应 `{ proposal, etag }` | D\|P（项目 Bearer 仅能编辑自己创建的 pending 提案） |
| M2 | GET | `/projects/:id/architecture/review` | Knowledge Review 队列（候选模块/规则/职责变更/违规确认/例外申请/低置信度/doc-sync）：query `limit?`, `cursor?`, `type?`, `status?`；`{ items:[{id,type,status,summary,source,docRefs,createdAt}], nextCursor }` | D\|P |
| M2 | GET | `/projects/:id/architecture/rules` | 规则列表：query `status?`, `mode?`；`{ rules: ArchitectureRule[] }` | D\|P |
| M2 | POST | `/projects/:id/architecture/check` | 确定性规则检查（M3 `architecture_check` 工具）：body `{ scope?:{files?,modules?}, workspaceId?, ruleIds?, includeObservations? }`；响应 `{ projectId, snapshotId, workspaceId, evaluatedRuleIds[], status:'completed'|'partial', violations:[{ruleId,severity,enforcement,subjectRef,objectRef?,location?,evidenceKeys[],message}], observations[], insufficientEvidence:[{ruleId,requiredLevel,candidates:[{subjectRef,why,evidenceKeys}]}], suppressedByException:[{ruleId,subjectRef,exceptionId}], notApplicableRuleIds[] }` | D\|P |
| M2 | GET | `/projects/:id/architecture/violations` | 当前 active snapshot 按 approved 规则与 exception 现算/缓存的违规视图：query `ruleId?`, `severity?`, `status?'open'|'suppressed'`；`{ snapshotId, items: CheckResponse['violations']+suppressedByException, computedAt }`（只读派生，不落 YAML） | D\|P |
| M2 | GET | `/projects/:id/architecture/decisions` | 决策索引列表（index.yaml 条目，docRef 指 docs/DECISIONS.md）：`{ decisions:[{id,title,docRef,status,relatedRuleIds,relatedModuleIds}] }` | D\|P |
| M2 | GET | `/projects/:id/architecture/exceptions` | 例外列表：query `ruleId?`, `status?`, `includeInactive?`；`{ exceptions:[{...ArchitectureException, active:boolean, expired:boolean}] }` | D\|P |
| M2 | POST | `/projects/:id/architecture/exceptions` | 授予例外：body `{ ruleId, scope, reason, expiresAt:string|null }`（键必填，null=永久）；201 `{ exception }`（approval 记录 D actor） | **D** |
| M2 | POST | `/projects/:id/architecture/exceptions/:exceptionId/revoke` | 撤销例外：body `{ reason? }`；`{ exception }`（status deprecated + revokedAt/By） | **D** |
| M2/M3 | POST | `/projects/:id/architecture/semantic-review` | 触发 AI 语义审查（M2 路由/未配置提示，M3 执行）：body `{ targets?:{files?,moduleIds?,ruleIds?,diff?}, forceRefresh? }`；202 `{ jobId, status:'queued' }`；未配置/关闭 409 `semantic-review-unavailable`；超额 429 | D\|P |
| M2/M3 | GET | `/projects/:id/architecture/semantic-review/jobs` | 任务列表：query `limit?`, `cursor?`；`{ jobs:[{id,status,targets,createdAt,finishedAt?,error?}], nextCursor }` | D\|P |
| M2/M3 | GET | `/projects/:id/architecture/semantic-review/jobs/:jobId` | 任务状态/结果：`{ job:{id,status,model,promptVersion,snapshotId,proposalIds[],usage?,prefilter?,error?} }` | D\|P |
| M2/M3 | POST | `/projects/:id/architecture/semantic-review/jobs/:jobId/cancel` | 取消 queued/running 任务：`{ job }` | D\|P |
| M2 | GET | `/projects/:id/architecture/coverage` | 语义/语法覆盖度：query `workspaceId?`；`{ byLevel, missingReasons[], providerVersions[], languages[] }`（overview 复用同源） | D\|P |
| M3 | POST | `/projects/:id/architecture/impact` | Change Impact（`architecture_analyze_impact` 工具）：body `ChangeImpactInput`；响应 `ChangeImpactResult`（见 §4.4） | D\|P |
| M3 | GET | `/projects/:id/architecture/change-context` | 修改上下文（`architecture_change_context` 工具，**MCP outputSchema 与本响应一致**）：query `files?`(逗号分隔路径), `symbols?`(逗号分隔 key), `task?`, `budgetChars?`(默认8000 最大24000), `workspaceId?`；响应 `{ moduleHints[], relatedSymbols[], contracts[], dependencies:{upstream,downstream}, forbiddenDependencies[], relatedTests[], currentWorkspaceDiff:{workspaceId:string|null,available:boolean,changedFiles?:string[]}|null, recentDecisions[], rules[], warnings[], coverage, budget:{usedChars,truncated}, evidenceRefs[] }`，每项带 `knowledgeStatus`/`evidenceLevel` | D\|P |
| M3 | GET | `/projects/:id/architecture/evidence/:evidenceId` | 单条证据详情：`{ evidence }` | D\|P |
| M4 | GET | `/projects/:id/architecture/workspaces` | 当前项目 workspace/overlay 列表：`{ workspaces:[{workspaceId, kind, sessionId?, path, branch?, state, baseSnapshotId?, activeSnapshotId?, updatedAt}] }` | D\|P |
| M4 | GET | `/projects/:id/architecture/workspaces/:workspaceId` | 单 workspace 详情/变更文件：`{ workspace:{workspaceId,kind,sessionId?,adminName?,path,branch,state,baseCommit?,headCommit?,activeSnapshotId?,updatedAt}, changedFiles:[{filePath,changeKind:'added'|'modified'|'deleted'|'renamed',oldPath?,oldBlobHash?,newBlobHash?}], overlayStats:{filesChanged,filesAdded,filesDeleted,symbols,edges}, truncated }` | D\|P |
| M4 | POST | `/projects/:id/architecture/workspaces/compare` | A/B 比较（`architecture_compare_workspaces` 工具，M4 输入仅支持已索引的 `workspaceId` 或 `snapshotId`，`commit?` 提交比较列为后续可选）：body `{ a:{workspaceId?:string,snapshotId?:string}, b:{workspaceId?:string,snapshotId?:string}, includeRules?, includeEvidence? }`；响应 `{ a:{workspaceId,snapshotId?,kind}, b:{...}, diff:{files:{added[],removed[],modified[],renamed[{from,to}]}, symbols:{added:[{key,file,name,kind,identityQuality}], removed:[...], changed:[{key,file,before:{qualifiedName?,signature?},after:{...},identityQuality}]}, edges:{added:[{fromKey,toKey?,toRef?,relation,resolutionStatus,typeOnly?,reExport?}], removed:[...], changed:[...]}, modules:{added[],removed[],changed[]}, publicApi:{changed[]}, rules:{newViolations[],resolvedViolations[]}, risks:{items:[{kind,severity,description,evidenceRefs[]}]}, coverage:{a,b}}, truncated, warnings[] }` | D\|P |
| M4 | POST | `/projects/:id/architecture/workspaces/merge-preview` | Merge Preview：body `{ target:{workspaceId?:string,snapshotId?:string}, source:{workspaceId?:string,snapshotId?:string} }`；响应 `{ target, source, mergedRisks:[{kind:'cycle'|'contract'|'module-conflict'|'api-break', severity:'warning'|'error'|'critical', description, evidenceRefs[], confidence}], truncated, warnings[] }`；不自动合并不改 git | D\|P |
| M4 | POST | `/projects/:id/architecture/workspaces/:workspaceId/reindex` | 触发某 workspace 构建（或复用 `POST /reindex` 带 `workspaceId`）；语义同 `/reindex` | D\|P |
| M5 | GET | `/projects/:id/architecture/health` | 可解释健康指标：`{ projectId, snapshotId:string|null, computedAt, metrics:[{ id:'forbidden-dependency'|'circular-dependency'|'contract-violation'|'module-coupling'|'api-instability'|'test-health'|'architecture-drift'|'knowledge-staleness', value:number|null, unit?:string, status:'ok'|'warning'|'error'|'na', formulaVersion:string, evidenceRefs:string[], reason?:string }] }`；每项有计算口径/证据，无源用 `status:'na'` + reason，不输出无解释总分 | D\|P |
| M5 | GET | `/projects/:id/architecture/map` | Architecture Map 数据：query `workspaceId?`, `relations?`, `limit?`(默认200上限500), `depth?`(默认2上限4)；响应 `{ workspaceId, snapshotId:string|null, nodes:[{id,kind:'module'|'package'|'external'|'entry',name,path?,status?,metrics?}], edges:[{from,to,relation,count,confidence,resolutionStatus}], caps:{maxNodes,maxDepth,returnedNodes}, truncated, warnings[] }` | D\|P |

**说明**：`GET /status` 是唯一状态口径（MCP `architecture_index_status` 转发到此）；`GET /overview` 为聚合视图（M1 精简、M2 完整）；`snapshots/:snapshotId/{files,symbols,edges}` 用于调试/旧快照读取，`/symbols` 用于在线检索；路由模块按功能域拆分 `daemon/routes/architecture/{index,status,query,providers,composition,governance,intelligence,workspaces,health}.ts`，均经 hub `handleArchitectureRoutes` 返回 boolean，挂 `server.ts` 认证门后、`handleProjectRoutes` 前。响应默认不含绝对路径；唯一例外是 `/providers` 的 `packageDisplayPath` 使用相对 `<data>`/`<cache>` 的逻辑路径或把家目录前缀替换为 `~`（测试断言不含 `C:\Users`/`/home/`）；`installDir` 输出逻辑常量 `data/architecture/providers` 而非绝对路径。

### 5.2 内置 MCP：`weave-architecture`（M3）

| 项 | 值 |
|---|---|
| `name` / `path` | `weave-architecture` / `/mcp/architecture` |
| `audience` / `roleRepo` | `universal` / `false` |
| 首批工具（5，只读） | `architecture_overview`、`architecture_get_module`、`architecture_find_symbol`、`architecture_change_context`、`architecture_index_status` |
| 后续工具 | `architecture_compare_workspaces`（M5 第二批，REST 依赖 M4-06）；`architecture_check`、`architecture_propose_change`、`architecture_dependencies`、`architecture_evidence`、`architecture_analyze_impact`、`architecture_provider_status`（M5 第二批；其 REST 路由已分别在 M2/M3 存在） |
| 权限 | 工具只转发 REST；项目 Bearer 只读/建 proposed；审批类不默认暴露 MCP 工具；Antigravity 无 MCP 面走 REST/Skill |
| 必改仓库文件 | `daemon/mcp/architecture.ts`（新，`ARCHITECTURE_TOOLS satisfies readonly McpToolDef[]` + `toolRequest` + `callTool` 调 `api()` 转发）、`daemon/mcp/registry.ts`（`MCP_SERVERS` 追加）、`daemon/mcp/index.ts`（导出）、`install/builtin-mcp.ts`（`BUILTIN_MCP_SERVERS` 追加 universal/roleRepo=false/中英描述）、`daemon/mcp/__tests__/registry.test.ts`（8 枚路径、5 工具清单、input/output schema、逐工具路由对账、项目 Bearer 行为）；MCP 分发 `server.ts:310-326` 自动命中；`rpg/provisioning-files.ts:164` 工厂指纹随 `BUILTIN_MCP_SERVERS` 变化自动更新、角色仓不吃（roleRepo:false）；`docs/FEATURES.md`/`docs/ARCHITECTURE.md` 内置目录七→八同步（`weave-ai-context` 约定） |

**首批 5 工具 schema/REST 映射**：

| 工具 | 转发 REST | inputSchema（required 标注） | outputSchema（**与所转发 REST 成功响应逐字段一致，不做字段改名**） |
|---|---|---|---|
| `architecture_overview` | `GET /projects/:id/architecture/overview` | `{ projectId:number*, workspaceId?:string }` | 同 §5.1 `/overview` 响应：`{ projectId, workspaceId, indexed, state, baseline?, counts:{files,packages,symbols,edges,unresolvedEdges,parseFailures,modules:number|null,rules:number|null,proposals:number|null}, coverage, languages[], providers[], warnings[], health?, rulesEvaluatedAt, lastError, sources[] }`；required `projectId,workspaceId,indexed,state,counts,coverage,languages,providers,warnings` |
| `architecture_get_module` | `GET /projects/:id/architecture/modules/:moduleId` | `{ projectId:number*, moduleId:string*, workspaceId?:string }`（`toolRequest` 对 moduleId encodeURIComponent） | 同 §5.1 `/modules/:moduleId` 响应：`{ module, contracts[], incoming[], outgoing[], decisionRefs[], evidenceRefs[], yamlEtag }`；required `module,contracts,incoming,outgoing,decisionRefs,evidenceRefs` |
| `architecture_find_symbol` | `GET /projects/:id/architecture/symbols` | `{ projectId:number*, query:string*(非空), kind?:string, file?:string, limit?:number(默认20上限50), cursor?:string, workspaceId?:string }`；`toolRequest` 把 `query→q` | 同 §5.1 `/symbols` 响应：`{ projectId, snapshotId:string|null, stale:boolean, items:[{stableSymbolKey,providerSymbolId,filePath,name,qualifiedName,kind,signature,startLine,startColumn,endLine,endColumn,analysisLevel,resolutionStatus}], nextCursor:string|null }`；required `projectId,snapshotId,stale,items,nextCursor` |
| `architecture_change_context` | `GET /projects/:id/architecture/change-context` | `{ projectId:number*, files?:string[], symbols?:string[], task?:string, budgetChars?:number(默认8000最大24000), workspaceId?:string }`；`toolRequest` 把 `files[]/symbols[]` 序列化为逗号分隔 query | 同 §5.1 `/change-context` 响应（含 `moduleHints[]`、`relatedSymbols[]`、`contracts[]`、`dependencies`、`forbiddenDependencies[]`、`relatedTests[]`、`currentWorkspaceDiff`、`recentDecisions[]`、`rules[]`、`warnings[]`、`coverage`、`budget{usedChars,truncated}`、`evidenceRefs[]`，每项带 `knowledgeStatus`/`evidenceLevel`）；required `moduleHints,relatedSymbols,contracts,dependencies,forbiddenDependencies,relatedTests,recentDecisions,rules,warnings,coverage,budget,evidenceRefs` |
| `architecture_index_status` | `GET /projects/:id/architecture/status` | `{ projectId:number*, workspaceId?:string }` | 同 §5.1 `/status` 响应（含 `projectId, workspaceId, schemaVersion, index{state,stage,progress,activeSnapshotId,buildingSnapshotId,status,stale,dirty,baseCommit,headCommit,gitTreeOid,dirtyTree,manifestHash,createdAt,completedAt,failureReason,degradedReasons,stats{filesDiscovered,filesIndexed,filesParsed,filesFailed,filesSkipped,filesReused,cacheHits,symbols,edges,evidence,durationMs,truncated,peakRssBytes}}, limits, cache, providerCoverage, warnings`）；required `projectId,workspaceId,schemaVersion,index,limits,cache,providerCoverage,warnings` |

- **MCP ↔ REST 契约规则**：MCP 工具是 REST 的薄投影——`toolRequest(name,args)` 只做①取 `projectId` 拼路径（不把 projectId 放进 body/query 绕过 `/projects/:id` 作用域）、②按上表把 MCP 参数名/数组序列化为 REST query/body（`query→q`、`files[]→files=a,b`、`symbols[]→symbols=a,b`、`moduleId` encodeURIComponent），`callTool` 直接把 REST JSON 作为 `structuredContent` 返回（不缓存、不写业务逻辑、不做字段改名）；因此 REST 响应字段与 `outputSchema` 必须逐字段对齐（§5.1 即契约源）。非 2xx 读取 `{error}` 抛错成为 `isError:true` + 脱敏文本；参数缺/类型错返回 `isError`（缺 projectId 显式报 invalid-input）；不吞错、不伪造空成功。
- **MCP 认证/作用域矩阵**：`/mcp/architecture` 本身不做项目归属假设，按调用方凭证转发 REST——dashboard 会话/本机令牌可访问任意已注册 `projectId`（仍经 `projectInScope` 校验）；项目 Bearer 只能访问自身项目（服务器对转发的 `/api/projects/:id/...` 执行既有 `/projects/(\d+)` 作用域闸，跨项目 403）；`projectId` 不存在 404；MCP 会话不绑定项目，由每次工具参数 `projectId` 决定；项目 Bearer 调用只读工具正常、项目 Bearer 调用审批类 REST（不在 MCP 工具表中）403。
- `toolRequest` 路径必须以 `/projects/${projectId}/architecture/` 开头且 method 与 §5.1 一致；对账测试除「非 404」外，必须把实际响应喂给 `outputSchema` 做结构断言（字段/类型/required；业务 404 用 seed 数据规避，参考 `registry.test.ts:624-737`）；同时断言 `ARCHITECTURE_TOOLS` 恰 5 个、`inputSchema.type==='object'`、`outputSchema.type` 非空；`/mcp/nope` 仍 null。
- 后续 7 个工具：`architecture_compare_workspaces`（POST `/workspaces/compare`，REST 依赖 M4-06）与 `architecture_check`（POST `/check`）、`architecture_propose_change`（POST `/proposals`，只能建 `proposed`）、`architecture_dependencies`（GET `/dependencies`）、`architecture_evidence`（GET `/evidence`）、`architecture_analyze_impact`（POST `/impact`）、`architecture_provider_status`（GET `/providers`）（M5 第二批，WAI-M5-10）均沿用同一规则：outputSchema = REST 响应，补齐工具表条目与对账/结构断言后再启用；M3 交付/验收只覆盖首批 5 个只读工具。

### 5.3 CLI 命令面

CLI 注册点 `packages/weave-cli/src/cli.ts` 的 `registerCommands()`；父命令 `architecture`，子命令实现放 `packages/weave-cli/src/commands/architecture/`；输出走 `logger` + CLI i18n dict（中英对齐），参数校验由 `CommandParser` 统一。默认**本地运行不依赖 daemon**（`--daemon` 可选走已运行 daemon，若 M1 成本高先只做本地；REST 仅供 UI/MCP，两者复用同一 service 层，不在 CLI 重写逻辑）。

| 阶段 | 命令 | 语法 / 行为 | 退出码/输出 |
|---|---|---|---|
| M0 | `weave arch baseline` | `[--project <path>] [--out <dir>] [--json] [--write]`；只读扫描（默认 cwd）；默认 Markdown 到 stdout，`--json` 确定性 JSON；`--out` 写 `baseline.json`+`baseline.md`（相对 cwd）；`--write` 只在 `<project>/.weave/architecture/proposals/` 写候选 module/rule 草稿 YAML（不覆盖已有不同内容文件，不写其他知识） | 0 成功；1 扫描失败/参数错误；报告含 `projectRoot/packages/packageEdges/keyFiles/docRefs/moduleCandidates/envProbe/truncated`，每条结论带 `path:line` |
| M1 | `weave arch index` | `[--project <path>] [--mode incremental\|full] [--json]`；打开/创建 `.weave/architecture/cache` 并索引（无 Provider 用 builtin-basic；已安装 TS Provider 自动加载增强） | 0 成功（含 partial）；1 失败；JSON `{snapshotId,status,counts,providerSet,durationMs}` |
| M1 | `weave arch status` | `[--project <path>] [--json]`；读缓存状态不触发索引，无缓存返回 `not-indexed` | 0；不建库不扫盘 |
| M1 | `weave arch reindex` | `[--project <path>] [--full] [--json]`；显式增量/全量，复用 service 层 | 0/1 |
| M1 | `weave arch providers list` | `[--json]`；扫描 prefix + settings + 全局兼容位置输出 Provider 诊断 | 0；只读不联网不执行 npm |
| M1 | `weave arch providers install <pkg>` | `<pkg[@version] | ./local.tgz>` `[--registry <url>] [--save-exact] [--dry-run]`；显式 `npm install --prefix <providersDir>`（见 §3.5），透传输出 | 0/1；不静默；`--dry-run` 只打印固定命令 |
| M1 | `weave arch providers remove <pkg>` | `npm uninstall --prefix <providersDir> <pkg>` 并清其租约/缓存 | 0/1 |
| M1.5 | `weave arch providers update [<pkg>]` | 更新并重校验 manifest，不自动回退 | 0/1 |
| M5 | `weave arch check` | `[--project <path>] [--base <ref>] [--changed] [--strict] [--strict-evidence] [--json]`；读 active snapshot + approved YAML 规则，执行确定性检查；不隐式全量索引（缺失提示先 index，`--changed` 用 git diff 限定） | 0 无阻断；1 有 violation（`--strict` 含 warning；`--strict-evidence` 含 insufficient-evidence）；2 用法/内部错误；JSON 同 CheckResponse |
| M5 | `weave arch hook install/uninstall` | `[--project <path>] [--hook pre-commit]`；在 `.git/hooks/<hook>` 写/删 `# weave:start/end` 块调用 `weave arch check --changed --base HEAD`；不覆盖块外、非 git 跳过 | 0/1；幂等 |

- M0 扫描实现放 `packages/weave-server/src/daemon/architecture/baseline/`，CLI 只做参数解析与调用，便于 web/daemon 复用；M0 不依赖 daemon DB/网络。
- `weave arch index/status/reindex` 直接操作项目缓存 DB（与 daemon 用同一 `ArchitectureService`/store 实现与文件锁语义）；如 daemon 正在写同一项目 DB 需走 `busy_timeout` 或 CLI 提示经 daemon 执行（实现时用项目级锁文件/进程内锁；测试覆盖并发）。

### 5.4 SSE 失效（唯一通道）

`daemon/data-bus.ts` 的 `DataKey` 增 `'architecture'`；只发 `{ key:'architecture', projectPath }`（无 payload）；`sse-hub.ts` 转 `{ type:'invalidate', key:'architecture', projectPath }`；前端 `registerInvalidator('architecture', () => queryClient.invalidateQueries({ queryKey: ['architecture', projectId] }))`；不新增 EventSource/轮询；断流补发/resync 沿用 `SseHub` 既有 `?since=`/环形缓冲；`/events/conversation` 窄流照发 invalidate。

---

## 6. Web UI 与可视化

### 6.1 导航与路由

- `CategoryBar.tsx`：`MainCategory` 扩为 `'files'|'personalization'|'tasks'|'orchestrate'|'weave'|'architecture'`；`MAIN_CATEGORIES` 追加 `{ key:'architecture', labelKey:'catbar.architecture', icon: Network }`（现有 lucide-react）；固定色阶（如 `text-sky-400`）；`CategoryBarData` 增 `architecture:number`（当前项目 approved Module 数，未知/未索引为 0，不伪造）与 `architecturePending:number`（待审 `proposed` 提案数，>0 用 `Badge variant="warning"`）；`countFor/badgeFor` 覆盖；全局模式 `/g/architecture` 计数 0。
- 路由：现有 `parseRoute` 从 `MAIN_CATEGORIES` 派生 `CATEGORY_KEYS`，新增后 `/p/:projectId/architecture` 自动识别为 `{kind:'project',category:'architecture'}`；全局 `/g/architecture` 显示「架构视图为项目级，请先选择项目」空态；视图态（Overview/Composition/Review tab、选中节点、指标、搜索、Inspector 开合、M4 Workspaces 本地视图、M5 Map/Health）均为组件 state，不进 URL。
- `CategoryDetail`/`dashboard.tsx` 在 `category==='architecture'` 渲染 `ArchitecturePanel`；项目切换以 `projectId` 为 query key 重拉；卸载清理图表实例；计数 `useDashboardCategory` 复用 `useQuery(['architecture','overview',projectId,'baseline'])` 与 ArchitecturePanel 同 key，不新增计数接口。

### 6.2 组件树与共享复用

```text
packages/weave-server/web/src/components/architecture/
  ArchitecturePanel.tsx           # 项目上下文、视图切换（本地 state）、空态、SSE invalidator 挂载
  use-architecture-queries.ts     # query key 工厂 + 查询 hooks + registerInvalidator('architecture')
  architecture-model.ts           # 纯函数：层级裁剪、指标、矩阵排序/双向、过滤、格式化（可单测）
  OverviewView.tsx
  composition/{CompositionView,CompositionToolbar,TreemapView,SunburstView,DependencyMatrixView,CompositionInspector}.tsx
  review/{KnowledgeReviewView,ReviewList,ReviewDetail,ReviewActions}.tsx
  workspaces/{WorkspacesView,workspace-model}.ts     # M4
  map/{ArchitectureMapView,map-model,MapInspector}.ts # M5
  health/HealthPanel.tsx                              # M5（或并入 Overview）
  states/ArchitectureStates.tsx
packages/weave-server/web/src/lib/api/architecture.ts  # apiFetch 封装 + barrel 导出
packages/weave-server/web/src/i18n/dict/architecture.ts # architectureZh/architectureEn + catbar.architecture
```

- 复用 `components/ui/{card,badge,button,input,table,skeleton,tooltip,dialog,overlay,combobox,field-hint,copy-button}`、`ConfirmDialog`、`Toast/useToast`、`FileViewer/onOpenFile`、`@tanstack/react-virtual`；禁原生 confirm/alert/prompt；新增源码 <800 行按功能域拆分；web 仅 `import type` 引用 core/harness；不新增 `fixed inset-0`+`createPortal` 自定义弹层。
- 数据经 TanStack Query；`useEffect` 内直接调 API 违规；所有写动作后 `invalidateQueries` 并可等 SSE 兜底。

### 6.3 三视图规格与数据来源

- **Overview**（M2 首版，M5 增加 Health 详情）：顶部上下文行（项目名、baseline/workspace、`lastIndexedAt`、快照状态、`重新索引`）；指标卡（文件/包/模块、符号、边、已批准规则与违规、覆盖度）；索引来源与 Provider 状态表（缺失给安装命令复制按钮）；健康摘要（循环/违规/待审/知识陈旧；无数据源显示 N/A）；最近成功/失败原因/truncated 提示。数据：`GET /overview` + `GET /status`。`重新索引` 调 `POST /reindex`（`mode:'incremental'|'full'`），按钮 pending 等 SSE 失效后重拉，不轮询。
- **Composition**（M2 首版三 tab）：工具栏（面积指标：LOC/File Count/Symbol Count/Dependency Count，无源指标 N/A；颜色指标：Health/Complexity/Knowledge Confidence，无源 N/A；搜索、重置、面包屑、图例）。Treemap（ECharts `TreemapChart`，层级 `Project→Package→Module→Directory→File`，无 Module 跳过该层；默认面积 LOC、默认颜色 Health/Knowledge，无健康数据不伪造；点击下钻/返回/选中同步 Inspector/搜索展开/点击文件走现有文件预览/点击模块开 Inspector；M5 与 Map 双向联动）。Sunburst（同层级，扇区下钻+面包屑，叶子上限裁剪标 `truncated`）。Dependency Matrix（行列 Module 或 Package；单元格依赖数量按 relation 过滤；排序/过滤/搜索/双向依赖高亮；ECharts Heatmap 坐标标签旋转/抽稀；矩阵维度 >120 或 mobile 回落虚拟化 `ui/table` 列表，不横向溢出）。数据：`GET /composition`、`GET /dependencies`；服务端聚合+上限（默认 maxDepth=5、maxNodes=2000；返回 `truncated`/`caps`）。
- **Knowledge Review**（M2 单页，M5 完整）：队列筛选 kind/status/severity/search；虚拟化列表（行显示标题、kind/status 徽标、severity、来源 human/inferred/ai/provider、更新时间、证据数、冲突标记）；详情显示 summary、evidence（source/analysisLevel/provider+version/confidence/resolutionStatus/location `path:line`）、docRef（点击打开现有文档/文件预览）、目标 module/rule/exception 的 diff/字段、冲突来源并列；动作 Accept/Reject/Edit/Defer（ConfirmDialog；`POST /proposals/:id/decide` 等）；Exception 表单（scope/ruleId/reason/expiresAt + 撤销）；未批 proposed 标「未生效」；项目 token 角色只读并说明 403 `forbidden-approval`；空态/错误/加载/语义审查未配置（`semantic-review-unavailable`）提示。
- **M4 Workspaces 视图**（本地视图，不进 URL）：workspace 列表（baseline/会话 worktree、状态、路径、branch/head、快照状态）、选择 A/B/baseline、差异分栏（文件/符号/边/模块边界/规则/风险/覆盖度/证据质量）、Merge Preview 结果、刷新/索引、空错载、移动端堆叠/列表化。
- **M5 Architecture Map**：React Flow（复用 `HooksFlowGraph`/`OrchestrationCanvas` 的 `@xyflow/react`+style+`CanvasBackground`）；节点 Module/Package，边按 relation 着色；聚焦/上下游展开/关系过滤/Inspector/跳 Treemap/evidence+confidence/大图节点上限+表格回落/移动端列表；不引新图库。
- **无数据源指标诚实呈现**：可用=LOC、File Count、Package/Directory 层级、Symbol Count（有 Provider 或基础声明提取才有，否则 N/A）、Dependency Count（基础 import + Provider 边）、Architecture Health（仅当有 approved 模块/规则或可算 cycle/violation，否则 N/A）、Knowledge Confidence（YAML 知识状态+证据统计，无知识 N/A）；无源/后置=Test Coverage/Uncovered Lines、Bundle Size、Ownership、Agent Activity（M5 Runtime Evidence 可选），指标选择器中置灰 + N/A 原因 tooltip（只说功能/原因，不写机制长句）。

### 6.4 图表与依赖复用

- ECharts 各视图按需动态导入并只注册自己用到的模块（`echarts/core` + `echarts/charts` 的 `TreemapChart`/`SunburstChart`/`HeatmapChart` + 所需 `TooltipComponent`/`LegendComponent`/`GridComponent`/`VisualMapComponent` + `CanvasRenderer`），不改 `DashboardOverview.tsx` 的注册集；`ResizeObserver` 触发 `resize()`，卸载 `dispose()`；主题色读 `getComputedStyle(el)`/CSS 变量；字号随根字号缩放；`devicePixelRatio` 上限 2；`animation:false` 降大图帧压力。
- React Flow 仅 M5 Map 使用；虚拟列表用现有 `@tanstack/react-virtual`；表格/矩阵回落用 `ui/table.tsx`；**零新依赖**（不加 d3/cytoscape/sigma/recharts/webgl）。

### 6.5 响应式、移动与触屏

- 唯一模式判断 `web/src/lib/ui-mode.ts` 的 `useUiMode()`；禁止裸写 `matchMedia`/`window.innerWidth`。
- 桌面：Overview 指标网格；Composition 左图右 Inspector（容器 <900px 上下堆叠）；Review 左列表右详情；平板：工具栏换行、Inspector 抽屉/底部详情；移动：单列，Treemap/Sunburst 默认较浅层 + 表格视图切换，Matrix 强制列表/表格，Review 行点击进全屏 `Overlay`/`Dialog` 基元，图表高度用百分比链（不新增 `dvh`）。
- 触屏：hover 按钮恒显（`hover-reveal`）；右键等价长按 ≥450ms；触控目标 ≥44px；触摸模式不自动聚焦弹软键盘；图表提供显式返回按钮/点击查看 Inspector 替代 hover tooltip；安全区沿用现有 overlay-safe；`useUiMode` 变化不卸载 ArchitecturePanel（局部重排，保留筛选/选中）。
- 可访问性：tab 用 `role="tablist"/"tab"/"aria-selected"` 支持方向键；行可聚焦 Enter 打开；Esc 关 Inspector/Dialog；每个图提供表格等价视图；颜色不作唯一信息载体（配文字/图标/图例）；图标按钮 `aria-label` i18n；焦点陷阱沿用 `Overlay/Dialog`。

### 6.6 i18n 与 SSE/Query 约定

- 新增 `web/src/i18n/dict/architecture.ts`（`architectureZh`/`architectureEn` 键集合一致）并在 `dict/index.ts` 合并；`catbar.architecture` 放该文件唯一一份；所有可见文案（视图、指标、状态、动作、错误/权限/空态、N/A 原因、tooltip）双语文案，不留硬编码；`dict.test.ts` 对齐断言。CLI i18n 同步新增 `cmd.architecture.*`/`flag.architecture.*`/`out.architecture.*`。YAML 内 `docRef` 保持原文不翻译。
- Query key 规范：`['architecture','overview',projectId,workspaceId??'baseline']`、`['architecture','status',projectId]`、`['architecture','composition',projectId,workspaceId,area,color,depth]`、`['architecture','dependencies',projectId,workspaceId,groupBy,relation]`、`['architecture','review',projectId,filters...]`、`['architecture','providers',projectId]`、M4/M5 同前缀；`staleTime` overview/status 短（如 5s），其余靠 SSE invalidate；搜索防抖复用现有 hook（若无则局部实现）；SSE 失效只 invalidate `['architecture', projectId]` 前缀。
- 空/错/权限/未配置态矩阵：见 §6.3 各视图与 §9 验收；全局模式空态；未索引空态（开始索引/复制 CLI 命令，首次 lazy 读取注意 UI 标「会自动建立只读缓存」）；indexing 显示上一个 ready 只读数据；failed/partial 显 warning + lastError + 失败文件 + 重试/provider-missing 安装提示；无知识空态；语义审查未配置提示；403 权限态（项目 token 审批禁用说明）；跨项目/404/5xx 错误态 retry；truncated 提示「仅显示前 N 个」并引导下钻/切表格。

### 6.7 性能与降级

- 基准只记录不设硬门槛；服务端 composition 用 SQL 聚合 + depth/node 上限；dependencies groupBy 聚合、关系过滤 SQL 端做；symbols/edges 分页 cursor 上限 200；读操作 scope 校验先于 DB。
- 前端：`returnedNodes > 1500` 或 mobile 默认/可切表格回落；ECharts canvas + animation false + DPR 上限 2；React Flow 节点上限 200 超限提示切表格；Review 虚拟列表；`useUiMode` 变化不销毁筛选态；图表实例卸载 dispose。

---

## 7. 初始化与卸载改动

### 7.1 精确改动

1. **共享运行态清单（唯一实现 `packages/weave-cli/src/init/weave-runtime-paths.ts`）**：导出 `WEAVE_RUNTIME_EXCLUDES` 与 `WEAVE_ARCHITECTURE_KNOWLEDGE_PREFIX = '.weave/architecture/'`，`git-exclude.ts` 与 `uninstall.ts` 共用同一份（禁止两处各写）。
   ```ts
   export const WEAVE_RUNTIME_EXCLUDES = [
     '.weave/token', '.weave/config.yaml', '.weave/config.json', '.weave/installed.json',
     '.weave/launch.json', '.weave/scaffold-version', '.weave/role.json', '.weave/kit-registry.json',
     '.weave/statusline.json', '.weave/preview.json', '.weave/dispatch-state.json',
     '.weave/previews/', '.weave/tmp/', '.weave/toolkit/', '.weave/backup/',
     '.weave/worktrees/', '.weave/plugins/', '.weave/.gitignore', '.weave/architecture/cache/',
   ] as const;
   ```
   覆盖仓库现有全部 `.weave` 运行态（`launch/store.ts` 的 launch.json、`hooks/toolkit-files.ts` 的 toolkit/、`install/install-ledger.ts` 的 installed.json、`install/init-files.ts` 的 scaffold-version、`rpg` 的 role/kit-registry、`statusline/manager.ts` 的 statusline.json、`runtime/screen/settings.ts` 的 preview.json、`previews/`、`tmp/`、旧 `.weave/.gitignore` 等）；`.weave/plugins/` 维持排除现状；`.weave/architecture/{config.yaml,modules,contracts,rules,decisions,proposals,exceptions}` 不在 exclude（可提交知识/草稿）；若新发现的运行态文件未在清单内，由 M1-13 测试扫描仓库引用补齐。
   `git-exclude.ts` 的 `excludeEntries()` 返回 `[...WEAVE_RUNTIME_EXCLUDES, ...LOCAL_INSTRUCTION_FILES]`；`ensureGitExcludes` 原地替换旧块（存量迁移自动）；块外不动、幂等；非 git 跳过。
2. **存量 `.weave/.gitignore` 迁移（`init/executor.ts` 调用 `migrateLegacyWeaveGitignore`）**：仓库当前存量有 `*` + `!.gitignore` + `!plugins/` 形式的 `.weave/.gitignore`（2026-11-13 前的出厂形及带 `plugins` 例外的变体）。`init` 检测：若内容是已知生成形（`# weave — generated` 头 + `*` + `!.gitignore`，可选 `!plugins/`/`!plugins/**`，无其他自定义行），改写为同一注释头 + `*`、`!.gitignore`、`!plugins/`、`!plugins/**`、`!architecture/`、`!architecture/**`（使 `.weave/architecture` 可被 Git 跟踪）；若内容含用户自定义行则原样保留并给 dim 警告「`.weave/.gitignore` 可能仍忽略 `architecture/`」。`.weave/.gitignore` 自身仍在 exclude 清单（运行态生成物）。新装 git 项目仍不写 `.weave/.gitignore`（沿用 2026-11-13 裁决），仅靠 exclude + `.weave/architecture/.gitignore` 双保险。
3. **`packages/weave-cli/src/init/architecture-gitignore.ts`（由 executor 调用）**：仅在 git 仓且 `.weave/architecture/.gitignore` 不存在时创建目录并写入：
   ```gitignore
   # weave arch generated; do not commit cache artifacts
   cache/
   *.sqlite
   *.sqlite-*
   ```
   已有文件不覆盖（不同只记 dim 提示）；不生成任何知识 YAML。
4. **`packages/weave-cli/src/init/uninstall.ts`**：替换 `:223-225` 整删 `.weave`，复用 `WEAVE_RUNTIME_EXCLUDES` 删除运行态与 `.weave/architecture/cache/`；保留 `.weave/architecture/` 非 cache 知识/草稿与用户改过的 `.gitignore`；`.weave/.gitignore` 若为已知生成形（含迁移后的生成形）删除，否则进 `keptUserFiles`；`.weave/architecture/.gitignore` 生成常量逐字节相等则删，用户改过保留；删除后空目录 prune；只剩 `architecture/` 知识时保留 `.weave/` 与 `architecture/`，结果字段记录保留目录并输出 i18n 提示。
   `WEAVE_MANAGED_PATHS` 从 `['.weave']` 收窄为 `WEAVE_RUNTIME_EXCLUDES` 中的运行态路径 + 生成物（不含 `architecture/` 非 cache 路径）：卸载 reset/touched 列表仅覆盖实际删除的运行态文件，**不把保留知识加入 `git add`/reset**；已有 `packages/weave-cli/src/__tests__/{executor,git-exclude,uninstall}.test.ts` 中 `.weave/` 整目录断言同步改为细粒度断言并新增「已提交 architecture 知识后卸载」回归。
5. **`packages/weave-cli/src/init/git-commit.ts`**：候选列表已含 `.weave`（`:91`）无需改逻辑；exclude 收窄后 `git add -- .weave` 只带 `.weave/architecture/**`（及用户未忽略文件）；测试断言初始化并写运行态文件后 `git status --porcelain` 不含任何 `WEAVE_RUNTIME_EXCLUDES` 项、`cache/*.sqlite*` 不出现、`.weave/architecture/modules/foo.yaml` 出现；不得 `git add -A`/`-f`。
6. **`packages/weave-server/src/daemon/project-index-scan.ts`**：给 `listViaGit`/`listViaWalk` 增加可选 `skipDir?: (relDir:string)=>boolean` 参数（缺省 `undefined` = 现有行为完全不变，不改全局 `SKIP_DIRS`）；WAI 扫描适配层传 `skipDir` 跳过 `.weave` 与 WAI 忽略目录（`listViaGit` 会带入 `info/exclude` 未跟踪文件，必须在返回结果或 `skipDir` 显式剔除 `.weave/`）。现有文件浏览器/搜索行为保持不变，补既有 `project-files` 回归测试。
7. **`packages/weave-server/src/db/paths.ts`**：新增 `getArchitectureProvidersDir(dir?)`（`dataRoots(dir).data/architecture/providers`）、`getArchitectureCacheDir(dir?)`（`dataRoots(dir).cache/architecture`），在 `server/src/index.ts` 导出；项目索引缓存路径由 `architecture/paths.ts` 的 `architectureCacheRoot(projectPath)=path.join(projectPath,'.weave','architecture','cache')` 派生，测试可注入项目根。同时在 `packages/weave-server/package.json` 增加 `"./architecture"` 子路径或从 `src/index.ts` 导出 `ArchitectureService`/`runBaseline`/`runArchitectureIndex`，供 CLI 从 `@weavecode/server` 调用（M0 已有此缺口）。
8. **CLI 注册与项目身份**：`weave-cli/src/cli.ts` 注册 `architectureCommand`；`i18n/dict/{zh,en}.ts`/`index.ts` 增词条；`command-contract.test.ts` 覆盖帮助/未知子命令。M0 `baseline` 不要求项目已注册（不建库/不依赖 projectId）；M1 `index/status/reindex` 需项目已在主库注册（按 `--project` 绝对路径匹配 `projects.path`），未注册返回退出码 1 + 错误 `project-not-registered`（提示先 `weave init`/注册项目，不自动写主库）；`architecture.enabled=false` 时 M1 CLI `index/reindex` 与 daemon/MCP 一致返回 `architecture-disabled`（M0 baseline 不受影响）；CLI 与 daemon 并发写同一项目 DB 走项目级锁文件 `<project>/.weave/architecture/cache/.lock`（`wx` 创建，内容 pid+ts，10 分钟或死 pid 视为陈旧可清理）+ SQLite `busy_timeout`，锁占用返回 `index-busy`（daemon 409 / CLI 退出 1）。`scripts/` 不改（Provider 独立发布见 §3.7）。

### 7.2 行为验收矩阵

| 场景 | 操作 | 期望 | 自动化 |
|---|---|---|---|
| 新装 git 项目 | `weave init --no-interactive` | `.git/info/exclude` 含完整 `WEAVE_RUNTIME_EXCLUDES` + local 指令文件（无整目录 `.weave/`）；`.weave/architecture/.gitignore` 生成；`git status --porcelain` 不出现任何运行态项与 cache sqlite；知识 YAML 可出现 | `git-exclude.test.ts`、`executor.test.ts` 新用例 |
| 存量项目重跑 init | 旧块含 `.weave/`、存量 `.weave/.gitignore` 为生成形，执行 init | exclude 旧块原地替换；旧 `.weave/.gitignore` 迁移加 `!architecture/` 例外（用户自定义不覆盖只警告）；块外逐字节不变；再跑幂等；已有知识不触碰 | `git-exclude.test.ts`、`executor.test.ts` 迁移用例 |
| 存量仓库带旧 `.weave/.gitignore` | 迁移后写 `.weave/architecture/modules/foo.yaml` 并执行 `git add -- .weave` | foo.yaml 被纳入（不被旧 `*` 忽略）；runtime/cache 不出现 | `executor.test.ts` / `git-commit.test.ts` 新用例 |
| 用户已有 `.weave/architecture/.gitignore` | init 重跑 | 不覆盖用户内容；exclude 仍保证 cache 不显示；dim 提示不报错 | `executor.test.ts`/gitignore 单测 |
| 非 git 项目 | init/uninstall | init 跳过 exclude/内层 gitignore 仅按 git 仓创建（保持非 git 无副作用）；uninstall 保留知识；WAI 扫描传 `skipDir` 跳过 `.weave/` | 非 git 用例 |
| 卸载（有知识） | 放置 knowledge YAML + cache + 运行态，执行 uninstall | 运行态与 cache 删除（含 launch.json/toolkit/installed.json/scaffold-version 等）；知识保留；生成 `.gitignore` 按指纹处理；`.weave` 保留；保留知识不进暂存/reset；server 注销照旧 | `uninstall.test.ts` 新用例 |
| 卸载（无知识） | 只 init + cache + 运行态 | `.weave` 整目录/空目录 prune；与既有测试一致（按新清单调整断言） | `uninstall.test.ts` |
| 架构缓存与 git | 索引生成 sqlite/wal/shm | `git status --porcelain` 不显示 cache（exclude + 内层 gitignore 双保险）；`git add -- .weave` 不纳入 DB | `executor.test.ts`/`git-commit.test.ts` |
| init 提交 | 交互式/测试提交 | 提交只含知识/architecture `.gitignore` 等非忽略文件；不含任何 runtime/cache/DB；用户暂存保护闸不变 | `git-commit.test.ts` |
| CLI 身份/锁 | 未注册目录执行 M1 `index`；两进程同时 index | 返回 `project-not-registered`；并发第二者 `index-busy` 或等待锁后成功，无半成品 | `architecture-cli.test.ts` |

---

## 8. 里程碑与任务拆分（M0–M5）

> 约定：任务 ID 稳定；`依赖` 指向前置任务或里程碑；每个任务可独立评审/提交（路径限定提交）。每个里程碑结束按 §10.3 交付检查单销项并更新 `docs/ARCHITECTURE-DETAIL.md`/`docs/DECISIONS.md`（站立规则变化才改 `CLAUDE.md`）。

### 8.1 M0 — 只读 Architecture Baseline Scanner

**目标**：`weave arch baseline` 只读 CLI；先跑 weave 自身形成可审阅基线；不启 daemon、不建 DB、不联网；默认只输出报告，`--write` 只写 `proposals/` 草稿。

**改动文件**：

| 路径 | 类型 | 说明 |
|---|---|---|
| `packages/weave-core/src/architecture/model.ts` | 新增 | `BaselineReport`、`ModuleCandidate`、`BaselineProposalDraft`（`projectId: number \| null`，无 daemon 时为 null/省略，审批后由 KnowledgeService 绑定项目）、`Evidence`、`AnalysisLevel`、`ResolutionStatus`、`EdgeRelation`、`KnowledgeStatus`、`DocRef` 等纯类型与常量；`weave-core/src/index.ts` 再导出 |
| `packages/weave-server/src/daemon/architecture/baseline/scan-files.ts` | 新增 | 复用 `project-index-scan.ts` 的 `listViaGit`/`listViaWalk` + WAI 过滤（跳过 `.weave/`、忽略目录、symlink 越界/环防、`MAX_INDEX_FILES`、`truncated`） |
| `.../baseline/package-graph.ts` | 新增 | 解析 `package.json`/`pnpm-workspace.yaml`/`tsconfig*.json`（paths/references/extends），产包列表、包间边、别名/引用与 `path:line` 证据 |
| `.../baseline/import-graph.ts` | 新增 | 无第三方依赖轻量 import/require 扫描（TS/JS），产本地相对/别名边与未解析边、`typeOnly`、置信度/证据；单文件失败不中断 |
| `.../baseline/doc-inventory.ts` | 新增 | 只读列出 `docs/ARCHITECTURE*.md`/`docs/DECISIONS.md`/`CLAUDE.md`/`CLAUDE.local.md` 及 skill 标题/锚点行号；不新建文档 |
| `.../baseline/module-candidates.ts` | 新增 | 包/目录聚类产出 `proposed` 候选模块与证据；不入 approved |
| `.../baseline/env-probe.ts` | 新增 | Node/git/npm/外部工具存在性探测报告（不联网不安装），替代空壳能力矩阵 |
| `.../baseline/report.ts`、`index.ts` | 新增 | 确定性 JSON/Markdown 渲染（固定排序、结论带 `path:line`、`truncated`/计数）与 `runBaseline(projectRoot, opts)`；`--write` 只写 `proposals/` 不覆盖 |
| `packages/weave-cli/src/commands/architecture/index.ts`、`baseline.ts` + `cli.ts` + `i18n/dict/{zh,en}.ts` | 新增/修改 | 注册 `architecture baseline` 与 flags/参数校验/输出/退出码/双语 |
| `.../baseline/__tests__/*.test.ts`、`packages/weave-cli/src/__tests__/architecture-baseline.test.ts` | 新增 | fixture：workspace 子包、tsconfig paths、无 git、symlink 环、`node_modules`/`.weave` 忽略、截断、`--write` 不覆盖、CLI 参数/退出码/输出落点（`WEAVE_DATA_DIR` 隔离） |

**WBS**：

| ID | 任务 | 依赖 | 交付判据 |
|---|---|---|---|
| WAI-M0-01 | core 模型/常量 + 导出 | 无 | `npx tsc -b` 过；类型覆盖 baseline/evidence/relation/status |
| WAI-M0-02 | 文件发现适配层（git+walk、WAI 过滤、symlink、截断） | M0-01 | fixture 全过；无 git 可扫；`.weave/`/node_modules 不入；symlink 环/越界安全 |
| WAI-M0-03 | package/tsconfig 图 + 轻量 import 图 | M0-02 | weave 自身产出 packages 与边；paths/references 识别；未知/外部 import 标 unresolved 不报错 |
| WAI-M0-04 | 文档清单 + 候选模块 + 环境探测 | M0-01/03 | 候选带 `path:line`；锚点可定位；env 只读无网络 |
| WAI-M0-05 | 报告确定性排序 + `--write` 保护 | M0-03/04 | 同输入除时间外 JSON 字节一致；`--write` 只写 proposals 不覆盖不同内容文件；草稿为 `BaselineProposalDraft` 形状（`projectId:null`/省略、`status:'proposed'`），不写正式知识、不依赖 daemon/DB |
| WAI-M0-06 | CLI 注册/参数/i18n/help/退出码 | M0-05 | 默认不改项目文件；不存在项目非零；`--out` 相对 cwd |
| WAI-M0-07 | 测试套件 + weave 自身基线报告（产物落 cwd/指定 out） | M0-06 | 测试全绿；对 weave 实跑报告含包列表/边/tsconfig/文档/候选/环境，结论带证据 |

**Non-goals**：无 DB/Provider 框架/TS 语义/LSP/SCIP/UI/daemon/MCP/治理写入；不自动安装工具/执行构建/测试/联网；不写正式知识；不改 docs/CLAUDE.md。

**验收**：对 weave 仓库 `--json` 输出包数量/包间边/tsconfig 别名/文档清单/环境探测，结论带证据、exit 0；fixture 无 git 回落、忽略、symlink、截断均正确；默认运行前后 `git status --porcelain` 无新增；`--write` 只建 proposals 且不覆盖；不启 daemon/不建 `weave.db`/不联网；`npx tsc -b` + 相关 vitest（`--maxWorkers=1 --dir`）过；新源码 <800 行；无新依赖；privacy-scan 过。

**交付物**：`weave arch baseline` CLI；weave 自身 Baseline 报告 + Module Candidates + Dependency Overview + 初始 ADR/Rule 建议 + 环境探测报告 + M0 Review Report；测试结果；`--write` 草稿（如执行）。

---

### 8.2 M1 — Static Code Intelligence v1（M1a 核心 + M1b Provider 平台）

**M1 拆分执行（两个可独立合并/关闭的子阶段，M1 完成 = M1a + M1b）**：
- **M1a — Static Index Core**：`WAI-M1-01/02/03/07/08/09/10/13/14`（cache DB/snapshot/retention、builtin-basic、懒索引、M1 REST/SSE、daemon 装配与归档清理、init/uninstall/paths、安全/跨平台测试）。M1a 可独立发布，靠 `builtin-basic` 闭环；未装 Provider 时如实标 `partial/provider-missing`。
- **M1b — Provider Platform**：`WAI-M1-04/05/06/11/12`（manifest/discovery/子进程协议/诊断/install CLI + `@weavecode/weave-provider-typescript` + `scripts/release-provider.mjs`）。若 M1b 延期，M1a 可先合并，TS 语义能力在 M1a 验收中标为未交付限制；M1 关闭要求两者完成。

**目标**：项目内可重建缓存 DB + 原子快照发布 + `builtin-basic` 零依赖基础扫描 + Provider 平台（manifest/发现/子进程协议/诊断/安装 CLI）+ 首批 `@weavecode/weave-provider-typescript`（独立 npm 包，可选安装后语义增强）+ 增量/懒索引 + M1 REST/SSE + init/uninstall/paths 改动。M1 不含 LSP/SCIP、多 Worktree overlay、治理、Web 架构页面、MCP、AI。

**改动文件**（除已在 §1.2 列出的模块树外，本里程碑落地范围）：

| 路径 | 类型 | 说明 |
|---|---|---|
| `packages/weave-core/src/architecture/{model,provider,constants,index}.ts` | 新增/扩展 | 模型 + Provider manifest/协议/状态/错误码纯类型常量 |
| `packages/weave-server/src/daemon/architecture/persistence/{schema,database,writer,snapshot-store,query,analysis-cache,retention}.ts` | 新增 | §2.3 DDL/`user_version`/WAL/损坏重建/单写分块/原子发布/查询/缓存 LRU/保留 GC |
| `.../architecture/{service,paths,limits,dirty-tracker}.ts` | 新增 | 门面、路径唯一拼装、上限常量、hook 标脏 |
| `.../architecture/index/{discover,pipeline,workspace-registry,worktree-reconcile}.ts` | 新增 | 发现/六段 pipeline/workspace 表与 baseline 行（worktree 完整使用 M4，M1 预留接口与表） |
| `.../architecture/providers/{manifest,semver-range,discovery,registry,provider-host,provider-scheduler,normalizer,batch-framing,lease-ledger,install}.ts` + `providers/builtin-basic/*` | 新增 | §3 平台与内置基础扫描（M1 不含 `lsp-adapter.ts` 实现，仅协议占位） |
| `packages/weave-server/src/daemon/routes/architecture/{index,status,query,providers}.ts` | 新增 | M1 路由（§5.1）与 `handleArchitectureRoutes` |
| `packages/weave-server/src/daemon/server.ts`、`boot.ts`、`boot-background.ts`、`server-deps.ts`、`boot-server-deps.ts`、`data-bus.ts` | 修改 | 装配/路由挂载/后台 recovery/stoppers/DataKey `'architecture'` |
| `packages/weave-server/src/daemon/routes/projects/lifecycle-routes.ts` | 修改 | 归档/删除/批量删除调 architecture 清 cache（保留知识） |
| `packages/weave-server/src/daemon/settings/{schema,normalize,store}.ts` | 修改 | `architecture` 设置段（§0.3）与规范化；默认值 |
| `packages/weave-server/src/hooks/ingest-handler.ts`、`daemon/hook-pipeline.ts`、`daemon/boot-engines.ts` | 修改 | 可选 `markDirty` 消费者透传与装配（只标脏） |
| `packages/weave-server/src/daemon/project-index-scan.ts`、`db/paths.ts`、`packages/weave-server/src/index.ts` | 修改/新增 | `skipDir` 或 WAI 过滤适配；`getArchitectureProvidersDir`/`getArchitectureCacheDir` 导出 |
| `packages/weave-cli/src/commands/architecture/{index.ts,index-cmd.ts,status.ts,reindex.ts,providers.ts,install.ts}` + `cli.ts` + i18n | 新增/修改 | `architecture index/status/reindex/providers list|install|remove`；显式 npm prefix 封装；`index.ts` 为父命令 hub |
| `packages/weave-cli/src/init/{git-exclude,executor,uninstall,architecture-gitignore}.ts`、`git-commit.ts`（测试） | 修改/新增 | §7 全部改动与迁移 |
| `packages/weave-provider-typescript/`（`package.json`、`tsconfig.json`、`src/*`、`__tests__/*`、`README.md`） | 新增 | 独立 semver 可发布包；`typescript` 依赖；Batch 协议 + L1/L2 |
| `scripts/release-provider.mjs`、`scripts/pack-weave.mjs`（断言）、`scripts/bump-version.mjs`（注释/校验）、根 `tsconfig.json`（references） | 新增/修改 | §3.7 发布与伞包边界 |
| `packages/weave-server/src/daemon/__tests__/architecture-*.test.ts`、`architecture/providers/__tests__/*`、`weave-cli` 相关测试、`packages/weave-provider-typescript/__tests__/*` | 新增/修改 | 覆盖 §8.2 验收与 §9 矩阵 |

**WBS**：

| ID | 任务 | 依赖 | 交付判据 |
|---|---|---|---|
| WAI-M1-01 | core 模型/Provider 类型；缓存 DB schema/迁移/连接/WAL/损坏重建；`architecture.cache.location` 路径解析（project/global） | M0-01 | 临时项目建库/开库/损坏重建/关闭/reopen 测试过；表含 workspace 字段；不触碰主 `weave.db`；project/global 路径解析与非法值规范化测试 |
| WAI-M1-02 | SnapshotStore/Writer/Retention：原子发布、分块让出、失败留旧 active、重启 building→failed、保留 2 ready、cache LRU 256MB | M1-01 | 注入中断测试 active 仍指旧 ready；GC/重建/保留规则测试过；半成品不可见 |
| WAI-M1-03 | `builtin-basic` 基础扫描 Provider（文件/包/tsconfig/轻量 import/局部声明+typeOnly；跳过 `.weave/`、忽略、symlink、上限） | M1-01、M0 | 无 node_modules/类型错误 fixture 仍产语法与 import 边、`partial` reason 明确；不执行安装/构建 |
| WAI-M1-04 | Provider manifest 校验/semver/discovery（prefix+settings+全局兼容）/settings 段/诊断状态 | M1-01 | 未安装报 missing 不报错；不兼容不加载给原因；优先级/shadow/上限测试过；`WEAVE_DATA_DIR` 隔离 |
| WAI-M1-05 | Provider Host 子进程（NDJSON 帧、握手、超时/取消/输出上限/env allowlist/cwd/崩溃隔离/租约回收）+ scheduler/normalizer | M1-04 | fake provider 正常/不兼容/超时/崩溃/超大输出/忽略 shutdown 测试过；daemon 不崩无残留 |
| WAI-M1-06 | `@weavecode/weave-provider-typescript` 包（L1/L2、tsconfig paths/references/extends、符号 key/边/降级/取消） | M1-05 | 真 Provider fixture：paths 跨包 resolved、外部 unresolved、extends/implements 正确；无 node_modules/语法错误仍产 L1；不执行脚本/构建；取消后上一 ready 保持 |
| WAI-M1-07 | 懒索引服务（gitStamp+30s TTL+内容 hash、无 watcher、hook 标脏、显式 reindex、单飞/并发、非 git 回退） | M1-02/03/05 | 改 1 文件仅重解析该文件；TTL 内复用；hook 标脏不重建；非 git 可索引；重启安全 |
| WAI-M1-08 | 六段 Index Pipeline/归一化/证据/失败隔离/truncated/安全跳过/上限 | M1-03/05/07 | 端到端 fixture 产出四类表；单文件坏不拖垮；超限 truncated；敏感文件内容未写 evidence |
| WAI-M1-09 | M1 REST 路由（status/overview/symbols/snapshots/evidence/reindex/providers）+ scope/错误语义 + `DataKey 'architecture'` + SSE emit | M1-02/07/08 | 路由/参数/403/404/409/503 矩阵过；项目 Bearer 只本项；reindex 后 invalidate 帧；分页上限 |
| WAI-M1-10 | daemon 装配（boot/boot-background/stoppers）、归档删除清两处 cache、`architecture.enabled` kill switch、`/status` 回显 `cache.location` 与 warnings（`wal-unreliable`/`cache-unwritable`） | M1-09 | `/health boot` 任务可见失败 degraded 不拦核心；归档清 cache 留知识；关闭无锁；禁用 503；status 在 global 落点/只读项目下返回正确位置与 warning |
| WAI-M1-11 | Provider 包独立发布/工作区接入（`release-provider.mjs`、pack-weave 断言、根 references） | M1-06 | 包 build/test 过；伞包 tgz 不含 Provider/`typescript`；独立 publish dry-run 过；无私有 `@weavecode/*` 依赖 |
| WAI-M1-12 | CLI `index/status/reindex/providers list|install|remove` + i18n + 参数校验 | M1-09 | 命令表逐项过；install/remove 用临时 prefix + fake npm（不联网）；前缀目录正确、透传错误 |
| WAI-M1-13 | init/uninstall/git-exclude/.gitignore 改动 + 迁移与 §7.2 矩阵 | 无（并行） | §7.2 全部用例过；存量重跑 init 幂等；uninstall 保留知识；git status 无 cache |
| WAI-M1-14 | 安全/跨平台测试（路径逃逸、symlink/junction、Windows 大小写/长路径/.cmd、非 git、WAL、坏 DB、大文件、超时/大 stdout、全局 cache 落点与清理） | M1-05/08/09 | §9.5/§9.6 M1 行全过；记录 weave 首次/增量耗时/文件符号边数/RSS（不设阈值）；global 落点归档/删除清理与孤儿回收测试 |

**Non-goals**：治理/YAML/规则、AI 语义审查、MCP、Web 架构页面、完整多 Worktree overlay/比较/清理钩子（M4）、LSP Adapter/SCIP（M1.5/M2 可选）、Build-aware/Runtime、GitNexus、后台常驻 watcher、把 `typescript` 加进伞包/主服务依赖、跨项目统一 DB、把索引库放进 weave `data/` 备份迁移。

**验收**：

1. 无 `node_modules`、含类型错误 TS fixture：`builtin-basic` 仍产出语法符号/本地 import 边，status `partial` + reason 明确；安装 TS Provider 后语义增强（paths 内跨包 `resolved`，外部 `unresolved` 不报错）；不安装时覆盖度显示 N/A/provider-missing 不伪造；全程不执行 npm install/build/test。
2. 修改 1 个文件后仅该文件重解析（以 `/status` 或 CLI JSON 的 `stats.filesParsed`、`filesReused`、`cacheHits` 断言，不靠主观观察）；未变文件按 blob_hash + cache key 复用；TTL 30s 内无变化不重扫；hook 只标脏。**不执行项目脚本**用会写 marker 文件且 `exit 1` 的 fixture script 验证：索引后 marker/dist 不存在；**不联网**用断网/拦截 fetch 的测试断言 M0/M1 索引与 baseline 不发网络请求（Provider 安装仅在显式 CLI 时走 npm）。
3. 原子发布：失败/中断保留旧 active、半成品不可见；保留 2 ready（active 例外）；building/failed 清理符合策略；重启 building→failed；损坏 DB 删建。
4. 安全：`.weave/` 不入索引；symlink 越界/环安全；DB 路径 POSIX 相对；Windows 大小写/长路径/文件锁测试过；项目 Bearer 跨项目 403；归档保留知识清 cache；无原生依赖；Provider env allowlist/cwd/shell:false 测试过。
5. 诊断：无 Provider `missing`；安装后 `available`；卸载回 `missing`；不兼容/超时/崩溃 `incompatible/error` 可读且不加载；发现优先级正确；安装/卸载 Provider 后已有快照 `stale:true`、重新 reindex 后 `stale:false`（Provider 版本变化不自动重建）；伞包不含 Provider/`typescript`。
6. 质量闸：根 `npx tsc -b`；`packages/weave-core`（先）/`weave-harness`/`weave-server`/`weave-server/web`/`weave-cli`/`weave-provider-typescript` 的 `npx tsc --noEmit`；相关 vitest `--maxWorkers=1 --dir <主工作区>` 全绿；新源码 <800 行；privacy-scan 过。
7. 性能记录（weave 仓库首次/增量耗时、文件/符号/边数、DB 大小、RSS 峰值）写入交付报告，不设硬阈值。

**测试命令（示例）**：

```powershell
# 在仓库根 <repo> 执行（PowerShell）
npx tsc -b
npx tsc --noEmit -p packages/weave-core/tsconfig.json
npx tsc --noEmit -p packages/weave-harness/tsconfig.json
npx tsc --noEmit -p packages/weave-server/tsconfig.json
npx tsc --noEmit -p packages/weave-server/web/tsconfig.json
npx tsc --noEmit -p packages/weave-cli/tsconfig.json
npx tsc --noEmit -p packages/weave-provider-typescript/tsconfig.json
npx vitest run --maxWorkers=1 --dir <repo> packages/weave-server/src/daemon/architecture packages/weave-server/src/daemon/__tests__/architecture-*.test.ts packages/weave-cli/src/__tests__/architecture-baseline.test.ts packages/weave-cli/src/__tests__/git-exclude.test.ts packages/weave-cli/src/__tests__/executor.test.ts packages/weave-cli/src/__tests__/uninstall.test.ts packages/weave-cli/src/__tests__/git-commit.test.ts
npx vitest run --maxWorkers=1 --dir <repo> packages/weave-provider-typescript/__tests__
node scripts/privacy-scan.mjs --staged
```

> 预期：全部退出码 0；`tsc --noEmit` 无错误；测试输出无 skip 的必测项（网络可选测试需显式标记并说明）。M1a 质量闸不含 `packages/weave-provider-typescript` 两行（M1b 加入）。

**交付物**：缓存 DB schema/迁移与删建说明；基础扫描 + TS Provider 包构建/发布清单与伞包边界验证；Provider 能力/诊断清单；REST/SSE 契约与 M1 路由；CLI 命令；init/uninstall 迁移；测试结果；性能基准记录；安全自检；未完成项/下一阶段建议。

---

### 8.3 M1.5（可选插入）— LSP Adapter 与 SCIP Spike

> 性质：**正式可选里程碑**，有固定任务 ID/退出条件/取消条件；不阻塞 M2。**取消条件**：若 M2 开工时未排期 M1.5，则 M5-06 必须包含 `providers/lsp-adapter.ts` 与首个 LSP manifest 包的实现任务（不能假定已存在）。

| ID | 任务 | 依赖 | 交付判据 |
|---|---|---|---|
| WAI-M15-01 | `providers/lsp-adapter.ts`：Content-Length 字节帧、LSP `initialize`/`documentSymbol`/`references`/`definition`/`workspace/symbol`/`textDocument/didOpen\|didChange\|didClose`、能力映射到 DTO、每 workspace 进程/租约、超时/取消/重启/回收；启用 `transport:'lsp'` manifest | M1-04/05 | mock LSP server：分帧（多字节 UTF-8）、能力协商、超时/取消/崩溃恢复/workspace 隔离/无残留进程测试全过；LSP 无标准 extends/implements 时推断标 `inferred` |
| WAI-M15-02 | 首个 LSP manifest 包（如 `packages/weave-provider-python` 依赖已有 npm `pyright`，或 `typescript-language-server` 变体）+ 独立发布配置；`weave arch providers update` | M15-01 | 包可独立安装/发现/诊断/卸载；`providers update` 重校验 manifest、不自动回退；LSP 包在诊断标 `available` 且可跑通 fixture |
| WAI-M15-03 | SCIP Adapter Spike（时间盒 ≤3 天）：验证 `scip-*` npm indexer 发现/执行/`.scip` → DTO 可行性；输出报告到 `docs`/里程碑记录（indexer 版本/许可证/Windows 可用性/风险），不进入关键路径 | M1-04 | 报告落档；给出「转正/放弃」建议；不新增默认依赖、不阻塞 M2 |

**验收**：M15-01/02 的 mock LSP + 真包 fixture 全过；`providers update` 测试；SCIP spike 报告存在并记录明确结论；新增源码 <800 行；质量闸全绿。**取消时**：M5-06 备注接管 LSP Adapter，SCIP 仍为可选。

---

### 8.4 M2 — Architecture Governance & 首版 UI

**目标**：Module/Contract/Rule/Proposal/Exception 模型与 YAML、5 条确定性规则（§4.3）+ `docRef` 校验、Knowledge Review API + 首版 Web UI（第 6 卡 + Overview + Composition 三 tab + Knowledge Review 单页）、审批权限、exception 到期/撤销；M2 可含可选 LSP/SCIP 非阻塞扩展（§8.3）。

**改动文件**：

| 路径 | 类型 | 说明 |
|---|---|---|
| `packages/weave-core/src/architecture/{model,constants}.ts` | 扩展 | Module/Contract/Rule/Proposal/Exception/Reword 类型、KnowledgeStatus、enforcement 等 |
| `packages/weave-server/src/daemon/architecture/knowledge/{yaml-store,doc-refs,knowledge-service}.ts` | 新增 | YAML 读/zod 校验/审计/互斥+CAS+原子写/docRef 校验/审批状态机/exception 到期撤销；写 YAML 仅 §4.2 六个入口（proposal 创建/编辑/decide/exception grant/revoke/baseline --write），非审批入口只写 `proposals/` |
| `.../architecture/rules/{engine,evidence-grade,exceptions,core-no-outbound,web-type-only,harness-branches,sse-single-channel,mcp-registry-closure}.ts` | 新增 | 5 条规则纯函数 + 引擎 + 证据等级 + 例外匹配 |
| `packages/weave-server/src/daemon/routes/architecture/{governance,composition}.ts`（或拆分 `knowledge.ts`） | 新增/修改 | §5.1 M2 路由（modules/contracts/proposals/decide/review/rules/check/violations/decisions/exceptions/semantic-review 占位/composition/dependencies/coverage）+ 审批权限闸 `isDashboardOrLocalAuth` |
| `.../daemon/architecture/{service.ts, routes/...}` | 修改 | overview 完整字段、composition 支持 approved module 层级（无则 Package/Directory）、SSE emit |
| `packages/weave-server/src/daemon/settings/{schema,normalize}.ts` | 修改 | `architecture.semanticReview` 等段（如 M2 未用，先保留 schema 默认） |
| `packages/weave-server/web/src/components/CategoryBar.tsx`、`CategoryDetail.tsx`/`dashboard.tsx` | 修改 | 第 6 卡 `architecture`、计数/徽标、项目模式渲染 `ArchitecturePanel`、全局空态 |
| `packages/weave-server/web/src/components/SettingsModal.tsx`/`GlobalSettingsModal.tsx`（按 §28 归属段） | 修改 | 新增 Architecture 设置段（enabled/semanticReview/providers），复用 `ui/input`/`ui/tooltip`，只提交本段草稿 |
| `packages/weave-server/web/src/components/architecture/*` | 新增 | 按 §6.2 组件树（首版落地 Overview/Composition/Review/states/architecture-model/use-architecture-queries） |
| `packages/weave-server/web/src/lib/api/architecture.ts` + `index.ts`；`web/src/i18n/dict/architecture.ts` + `dict/index.ts` | 新增/修改 | API client（overview/status/reindex/composition/dependencies/modules/review/proposals/decide/exceptions/check/coverage）；双语字典 + `catbar.architecture` |
| `packages/weave-server/web/src/components/__tests__/architecture-*.test.ts`、`web/src/lib/__tests__/architecture-model.test.ts` | 新增 | 纯函数（层级裁剪/矩阵排序/过滤/格式化）+ 结构锚（renderToString） |
| `packages/weave-server/src/daemon/architecture/__tests__/governance*.test.ts`、`rules-engine.test.ts`、`knowledge-yaml.test.ts` | 新增 | §4.7 测试清单 |
| `docs/ARCHITECTURE-DETAIL.md`/`docs/DECISIONS.md`/`docs/ARCHITECTURE.md` | 修改（收尾） | 机制/裁决/总览同步（不新建并行 ADR） |

**WBS**：

| ID | 任务 | 依赖 | 交付判据 |
|---|---|---|---|
| WAI-M2-01 | 治理模型类型 + YAML schema 校验 + CAS 原子写 + 损坏保护 + docRef 校验 | M1 模型 | 合法/非法 YAML、原子写、409 冲突、损坏不覆盖、docRef 锚点测试过；不自动 git |
| WAI-M2-02 | KnowledgeService：Module/Rule/Proposal/Exception 状态机、accept/reject/defer/edit、exception 到期撤销、actor 记录 | M2-01 | 状态迁移测试；未批不生效；approved+active exception 豁免；actor=认证类型+时间；重复审批防护 |
| WAI-M2-03 | 5 条确定性规则 + engine（insufficient-evidence/exception/证据定位）；前置处置既有例外：`hooks.ts`/`updates.ts` 的 web 运行期 import 改 `type` 或入 `excludePathGlobs`（规则 YAML 注明）、`migrations.ts` 与 `share/use-share-data.ts` 入各自 `excludePathGlobs`；`mcp-registry-closure` 用 host 侧只读 `StructureFactProvider`；harness 名集合运行时取 `HARNESS_NAMES` | M2-02、M1 snapshot | 每条规则命中/不命中/证据不足 fixture 过；weave 仓库自身跑 5 条规则无非预期 violation（既有例外按 YAML 豁免有注释）；docRef 指向现有文档锚点校验存在；finding 可追溯 file/symbol/evidenceKeys；`insufficient-evidence` 不报 violation |
| WAI-M2-04 | 治理 REST API（含 `POST /proposals` 创建、`PATCH /proposals/:id` 编辑 pending/inferred 提案、`POST /proposals/:id/decide`、exceptions grant/revoke、`/review`、`/rules`、`/check`、`/violations`、`/decisions`）+ 审批权限闸 + 错误码 + SSE invalidate | M2-02/03、M1 路由 | 权限矩阵：dashboard/local 可 decide/grant/revoke；project Bearer 403 `forbidden-approval` 只能建/编辑 proposed；PATCH 非 pending 409、CAS 冲突 409；跨项目 403/404/400 正确 |
| WAI-M2-05 | Overview/Composition/dependencies/coverage 完整数据端点（health/pendingProposals/approved modules/层级聚合/truncated/caps） | M1 查询、M2-02/03 | 响应与 §5.1/§6.3 一致；无数据源 null/N/A；SQL 索引/上限/分页测试；UI 所需 invalidate 触发 |
| WAI-M2-06 | Web 分类卡 + ArchitecturePanel + API client + query/invalidator + i18n + 全局空态 | M2-05 | 卡片出现/选中/徽标；`/p/:id/architecture` 直达；无新 EventSource；invalidator 挂载卸载安全；dict.test 过 |
| WAI-M2-07 | Overview 视图（健康摘要/索引状态/来源与覆盖度/无源 N/A/重索引/错误与权限态） | M2-06 | 结构锚/纯函数测试；未索引/partial/failed/provider-missing/403 渲染正确；N/A 不伪造；写入后 SSE 刷新 |
| WAI-M2-08 | Composition 三 tab（ECharts 动态注册、层级/指标/搜索/面包屑/Inspector、大图/移动表格回落、truncated） | M2-06 | `architecture-model` 单测（裁剪/排序/双向/过滤）+ 组件结构测试；桌面/移动只读探针验收无横向溢出、键盘可达 |
| WAI-M2-09 | Knowledge Review 单页（虚拟列表、详情证据/docRef、Accept/Reject/Edit/Defer、exception 表单/撤销、ConfirmDialog、权限/空/错/未配置态） | M2-04/06 | 审批走 `POST /proposals/:id/decide` 后 SSE/query 刷新；project token 禁用动作并说明；大 fixture 提案虚拟列表可用 |
| WAI-M2-10 | 可选 LSP/SCIP 扩展（§8.3，非阻塞） | M1-04/05 | 若实现按 §8.3 验收；未实现列为限制不阻塞 M2 |
| WAI-M2-11 | 测试/性能/安全收口与文档同步 | M2-01..M2-10、M2-12/13 | M2 验收全过；性能只记录；privacy-scan；docs 与代码一致 |
| WAI-M2-12 | 设置入口（`architecture.enabled`、`cache.location`、`semanticReview.*`、`providers.disabled/extraPaths/extraPackages` 读写，`/settings` 既有部分段合并；功能设置/系统设置弹窗按归属加段，无原生控件）+ `settings.test.ts`/`settings-routes.test.ts` 默认值/规范化用例 + CLI 配置校验提示 | M2-06（web）/M1-04（schema） | 读写/默认值/非法值规范化测试过；关闭 `enabled` 后路由 503 与 UI 禁用态可见；`cache.location` 切换与只读项目提示正确；`settings.test.ts`/`settings-routes.test.ts` 全绿；不新增密钥字段 |
| WAI-M2-13 | weave 仓库自身提交 5 条规则 YAML 为 `status: proposed`（schema/docRef 校验通过，不自动批准） | M2-03 | 仓库 `.weave/architecture/rules/*.yaml` 存在且 git 跟踪；校验器通过；`check` 默认不产生强制 violation；accept 后可逐条生效 |

**Non-goals**：Architecture Map/Impact UI/Workspaces/Diagnostics/Timeline 独立页（M3–M5）；MCP；AI 语义审查调用（M3；M2 只有路由/未配置占位）；自动批准/自动改代码/自动提交；复制 docs 成第二权威；LSP/SCIP 阻塞验收。

**验收**：YAML 仅 approved 规则强制；非法 YAML 不覆盖；docRef 校验；5 条规则 fixture 全过且 `insufficient-evidence` 不报 violation；weave 仓库自身 5 条规则以 `status: proposed` 提交且校验通过、未批准前不产生强制 violation；exception 生效/过期/撤销正确且 UI 可见；权限矩阵过；UI 首版 `/p/:id/architecture` 三视图可用、无新 EventSource/无 useEffect 直接 API、移动布局无横向溢出、空/错/权限/未配置态按 §6 呈现；质量闸全绿（web/各包 tsc、相关 vitest、源码 <800 行、i18n 对齐、privacy-scan）。

---

### 8.5 M3 — Agent Intelligence（MCP / Change Context / Impact / AI）

**目标**：`weave-architecture` MCP（`/mcp/architecture`、universal、roleRepo=false、首批 5 只读工具）+ schema/路由对账；`change_context`（预算裁剪）；静态 Impact；AI 语义审查异步提案（仅 inferred/proposed）；Hook 注入可选后置（默认关）。

**改动文件**：`weave-core/src/architecture/model.ts`（ChangeContext/Impact/SemanticReview 类型）；`daemon/architecture/intelligence/{change-context,impact,semantic-review}.ts`；`daemon/ai/chat.ts`（抽 `chatCompletion` 并让 `streamChat` 复用）；`persistence/schema.ts`（`semantic_review_jobs`，`user_version+1`）；`daemon/routes/architecture/intelligence.ts`（`/impact`、`/change-context`、`/evidence/:id`、`/semantic-review*`；`/symbols` 已 M1）；`daemon/mcp/architecture.ts`（新，5 工具双 schema + `toolRequest` + `callTool`）；`daemon/mcp/registry.ts`/`index.ts`/`install/builtin-mcp.ts`/`mcp/__tests__/registry.test.ts`；`rpg` 相关测试确认 roleRepo=false；`web` Overview/Review 加语义审查触发入口；可选 `hooks/ingest-handler.ts`/`hook-pipeline.ts` Hook 注入（或列限制）；`docs/FEATURES.md`/`docs/ARCHITECTURE.md` 内置目录同步。

**WBS**：

| ID | 任务 | 依赖 | 交付判据 |
|---|---|---|---|
| WAI-M3-01 | `chatCompletion` 共享非流式调用 + 测试（复用 ai.*/key/超时，流式回归不变） | 无 | 现有 ai 测试全绿；新增成功/超时/坏响应/401；key 不落日志 |
| WAI-M3-02 | change-context 服务 + REST（相关性排序、字符预算、知识状态/证据、workspace/scope、truncated） | M2-04/05、M1 store | 小预算确定性裁剪且 `truncated:true`；不返回整图；inferred 不标 approved；跨项目 403；无 active 返回空态 |
| WAI-M3-03 | 静态 Impact 服务 + REST（direct/transitive/inferred 分离、规则风险、测试、证据/覆盖、上限） | M2-03、M1 store | fixture 直接与传递分开；未解析不冒充 resolved；输出截断；不调用 AI |
| WAI-M3-04 | AI 语义审查异步提案（脱敏/预算/缓存/ai.* 调用/仅 inferred/未配置/状态/取消/审计/SSE） | M3-01、M2-02/04 | 未配置 409 `semantic-review-unavailable`；mock 成功只建 inferred；超时/坏 JSON 不崩；敏感文件/token 不入请求（mock 断言）；记录 model/promptVersion/snapshotId |
| WAI-M3-05 | MCP `weave-architecture` 5 只读工具 + 注册 + outputSchema + 路由对账 + universal 安装行为 | M3-02/03、M2 契约 | `mcp/registry.test.ts` 全绿（8 枚路径、5 工具、双 schema、toolRequest 非 404、跨项目 403、roleRepo=false 不装角色仓、POST `/projects/:id/mcp/builtin` 可按需安装） |
| WAI-M3-06 | Web 语义审查入口（Overview/Review 触发、loading/未配置/失败/结果 props 刷新） | M3-04、M2-09 | 未配置文案；触发后 pending；完成后经 SSE/query 只见 `status:'inferred'` 的待审提案（`review.decision:'pending'`）；project token 不可审批 |
| WAI-M3-07 | （可选后置）Hook 上下文注入（`INJECTABLE_EVENTS` 白名单、预算、失败隔离、默认关闭、配置校验） | M3-02、M2-04 | 若实现：支持事件按 core 表派生（server 不写 harness 分支）、注入失败不影响 hook 主链；未实现列入 M3 限制不阻塞验收 |

**Non-goals**：Worktree A/B/merge-preview（M4）；`compare_workspaces`/`propose_change` MCP 首批不入；Hook 同步写入拦截/强制阻断；自动批准/自动改代码；AI 自升 approved/自动写正式 YAML；多语言 Provider（M5）；Architecture Map（M5）。

**验收**：MCP e2e 5 工具带 schema、structuredContent（响应喂 outputSchema 断言通过）、路由对账非 404（含响应形状断言）、universal 按需安装、project Bearer 作用域正确；`change_context` 预算裁剪/知识状态/证据/跨项目 403；Impact 三类分离/可追溯/无 AI；语义审查未配置 409、配置后只生成 `status:'inferred'`/`review.decision:'pending'` 待审提案（不写正式 YAML）、脱敏/预算/审计/取消/重启；质量闸（含无 harness 名分支、源码 <800 行、privacy-scan）全绿。

---

### 8.6 M4 — Worktree Intelligence

**目标**：多会话 Worktree 并行索引与 A/B 比较、Merge Preview、清理钩子/孤儿 reconciliation、Snapshot GC 完善、Workspaces 视图（并入 ArchitecturePanel 本地视图）。

**口径统一**：M1 的快照以 `snapshot_id` 全量物化各表；M4 的 workspace snapshot 沿用同一存储模型（每 workspace 独立 snapshot 行，不共享 baseline 行），通过 **analysis_cache 复用 + 未变文件跳过重解析** 节省时间/空间；`workspace_changes` 记录相对 baseline 的变更供 compare；不引入 CoW 查询层（后续性能数据驱动）。这与 §2.3 Schema 一致。

**改动文件**：`weave-core/src/architecture/model.ts`（WorkspaceCompare/MergePreview 类型）；`persistence/schema.ts`（`workspace_changes` 等，`user_version+1` + 索引）；`architecture/workspaces/{workspace-service,overlay,compare,merge-preview,cleanup,gc}.ts`；`architecture/index/{workspace-registry,worktree-reconcile}.ts` 完整化；`daemon/routes/architecture/workspaces.ts`；`daemon/worktree/sweep.ts`/`routes/worktree-merge.ts`/`boot-engines.ts` 可选回调；`boot.ts`/`boot-background.ts` reconciliation/关闭；`web/src/components/architecture/workspaces/*` + `use-architecture-queries.ts`/API/i18n 接入；相关 tests。

**WBS**：

| ID | 任务 | 依赖 | 交付判据 |
|---|---|---|---|
| WAI-M4-01 | Workspace 模型/身份映射（baseline + `wt:<adminName>`、sessionId/pending 认领改绑、路径属性；API workspaceId 解析） | M1-01/02、M2 模型 | pending 认领改绑测试；路径移动不改 workspace 身份；baseline/workspace 查询路径显式区分 |
| WAI-M4-02 | Workspace Overlay 构建：git diff（已提交/staged/unstaged/untracked/rename/delete）+ 内容 hash + analysis_cache 复用 + 并发限制 + 原子发布 + 写 `workspace_changes`（相对 baseline） | M4-01、M1-06 | A/B/C 同时索引互不污染；未变文件缓存复用；内容 hash 正确；overlay 发布原子；`workspace_changes` 行与快照一致并随快照级联清理；非 git/无 commit 行为明确（manifest hash）；commit 任意对比不在 M4 范围（待办） |
| WAI-M4-03 | A/B 与 baseline 比较（symbol/edge/API/边界/违规/证据变化，response 含 `identityQuality`） | M4-02、M2-03 | fixture 检出新增/删除符号、签名/边/边界/违规/风险变化；响应含 `identityQuality`；identity 不确定标注；JSON 可复现排序 |
| WAI-M4-04 | Merge Preview（目标+来源合并后环/契约/职责冲突检查） | M4-03 | 跨分支改接口/调用方 fixture 检出合并后新风险；响应符合 §5.1 `mergedRisks` schema；不自动合并不改 git；结果带证据/置信度 |
| WAI-M4-05 | Worktree 清理钩子（复用/扩展现有 `onClaim`，统一 pending 认领单点）+ 孤儿 reconcile + tombstone/幂等 + 重启续清 + GC/LRU（项目归档/删除 cache 清理归 M1-10，不重复） | M4-02、M1-02、现有 sweep | 移除/手动删除 worktree 后无孤儿行/子进程；清理可重试/重启续；其他 workspace 引用缓存不误删；每 scope 2 ready；`worktree-merge` 重试路径同样触发清理；归档清 cache 留知识由 M1-10 覆盖 |
| WAI-M4-06 | REST workspaces 路由（list/detail/compare/merge-preview/reindex）+ scope/归属 + SSE invalidate | M4-03/04/05 | 跨项目 403、workspace 不属于项目 404/403、参数 400；完成/清理 emit |
| WAI-M4-07 | Workspaces UI（列表/选 A/B/差异分栏/Merge Preview/刷新/空错载/移动堆叠/键盘可达）+ API/i18n | M4-06、M2-06 | 只读视图；无新 URL；移动无横向溢出；权限/空/错态；差异纯函数测试 |
| WAI-M4-08 | 并发/崩溃/恢复测试矩阵（Provider 崩溃、daemon 重启、清理竞态、移动工作区、手动删除） | 全部 | §9.4 相关用例全过；无残留进程/锁/孤儿行 |

**Non-goals**：不实现 WorktreeManager（复用现有会话 worktree 登记/sweep/清理，仅复用已有 `onClaim` 或加可选回调）；不索引非会话手工 `git worktree`（孤儿按登记+git 状态对账标记，不主动创建）；不做任意 `commit` 对比（`compare/merge-preview` 输入仅已索引 workspace/snapshot；commit 对比、`promoteBaseline` 显式 API 列入后续扩展——Baseline 由主工作区下一次快照隐式更新）；不做独立 Change Impact UI 新页/Map/Diff Treemap 页（Diff 在 Workspaces 比较页）；不做独立 workspace DB。

**验收**：A/B/C 同时索引隔离、比较检出差异、Merge Preview 检出风险；清理无孤儿/可重试/不误删缓存与知识；GC 规则 2 ready/24h/LRU；Workspaces UI 桌面/移动可用；质量闸全绿。

---

### 8.7 M5 — Architecture Guardian & Visualization

**目标**：Architecture Map、Composition 完善与联动、可解释 Health、Knowledge Review 完整交互、CLI `check`/Git Hook/CI、多语言 Provider 扩展包、Runtime Evidence 可选、GitNexus ADR。

**改动文件**：`web/src/components/architecture/map/*`、`health/HealthPanel.tsx`、Overview/Composition/Review 完善；`daemon/architecture/health/health-service.ts`、`routes/architecture/health.ts`（+ `map` 端点）；`daemon/architecture/providers/{lsp-adapter,scip-adapter}.ts` 完善 + 多语言 Provider 包（`packages/weave-provider-*`，独立 semver/发布，依赖已有 npm LSP 或探测系统工具，不分发二进制）；`weave-cli/src/commands/architecture/{check,hook}.ts` + i18n；`docs/DECISIONS.md`/`ARCHITECTURE-DETAIL.md`/必要时 `ARCHITECTURE.md`（GitNexus ADR 等）；`scripts/wai-bench.mjs`（可选）+ tests。

**WBS**：

| ID | 任务 | 依赖 | 交付判据 |
|---|---|---|---|
| WAI-M5-01 | Architecture Map（React Flow、关系过滤、聚焦/展开、Inspector、跳 Treemap、证据/置信度、大图表回落、移动列表） | M2-08、M4-06 | 复用现有 @xyflow/react 无新依赖；节点上限/truncated；键盘/移动可达；与 Composition 联动本地回调无 URL 变化 |
| WAI-M5-02 | Health 可解释指标服务 + UI（口径/证据/N/A/Drift/Staleness，不输出无解释总分） | M2-03、M4 知识/证据 | 每项指标有口径与 evidence；无源（Test Coverage/API Instability 等）N/A 不伪造；Overview 摘要同源 |
| WAI-M5-03 | Composition 完善与联动（Map↔Treemap、模块/文件选中、指标切换、性能/大图/移动降级、可访问性） | M5-01、M2-08 | 桌面/移动只读探针验收；大图/矩阵表格回落；tab 键盘、表格等价视图、无横向溢出、截断提示准确 |
| WAI-M5-04 | Knowledge Review 完整交互（冲突并列、diff/编辑、例外到期撤销管理、审计、文档锚点、批量筛选） | M2-09、M5-02 | 动作经权限闸与 ConfirmDialog；SSE/query 刷新无轮询；写后回读与 YAML 一致；空/错/权限完备 |
| WAI-M5-05 | CLI `check` + Git Hook + CI 示例（退出码/JSON/strict/strict-evidence/changed；hook 幂等） | M2-03、M1-02/09 | 违规 fixture 1、通过 0、strict 对 warning 1、insufficient-evidence 区分；hook install/uninstall 不破坏用户 hook；不自动提交/改代码 |
| WAI-M5-06 | 多语言 Provider 包 + LSP/SCIP 通用适配（§3.8 演进；若 M1.5 未实施则本任务含 `lsp-adapter.ts` 实现） | M1-04/05；M15-01/02（若并行） | 至少一个多语言 LSP manifest 包走同一发现/安装/诊断/卸载；Content-Length/超时/取消/崩溃隔离/回收测试；SCIP 导入带版本证据；系统工具缺失 missing/degraded；不加载项目 node_modules 代码 |
| WAI-M5-07 | Runtime Evidence 可选通道（独立来源/等级、显式授权、默认关、与静态分开展示） | M5-02/06 | 默认关闭不影响静态；开启后标 runtime/runtime-evidence 不混淆；失败隔离；未交付则如实列限制不阻塞 |
| WAI-M5-08 | GitNexus ADR/评估（核实 URL/commit/license；仅算法参考或可选外部只读 CLI Provider，不依赖其内部 DB） | 无 | `docs/DECISIONS.md` 记录核实证据与结论；离线未能核实处标待办不猜测；不加默认依赖 |
| WAI-M5-09 | 性能/安全/跨平台收口与文档同步（只读探针、移动降级、privacy-scan） | 全部 | §9 全部矩阵通过或如实记录限制；性能基线记录；文档一致；无新增原生依赖；无敏感串 |
| WAI-M5-10 | MCP 第二批工具（`architecture_check`、`architecture_propose_change`、`architecture_dependencies`、`architecture_evidence`、`architecture_analyze_impact`、`architecture_provider_status`、`architecture_compare_workspaces`；outputSchema = REST 响应、路由对账与结构断言、项目 Bearer 写仅 proposed） | M4-06、M5-02/05、M3-05 | 工具表条目/双 schema/路由对账/响应结构断言全过；工具数 5→12 与文档/对账测试一致；跨项目 403、审批仍不在 MCP；`propose_change` 只能建 `proposed` |

**Non-goals**：不建独立 Timeline 页（并入 Overview/Health 摘要）；不做自动构建/修复/生成；不做无数据源假数据；不引入 d3/cytoscape/sigma/WebGL；不做 Provider 运行期下载/伞包内置；不替代 git worktree 管理；不新建独立 daemon/Project 身份；不自动批准知识或 git commit。

**验收**：Map 小/中/大 fixture 过滤/聚焦/Inspector/跳转/表格回落/移动可用；Health 每指标有口径/证据/N/A；CLI check/退出码/hook 幂等/CI 示例可在无 daemon 环境执行（读缓存库，缺失明确提示先 index）；多语言 Provider 独立安装/发现/诊断/卸载闭环 + LSP/SCIP 测试过；Runtime Evidence 若交付按约束验收否则列限制；GitNexus ADR 记录 URL/commit/license 核实；MCP 第二批 7 工具（共 12）路由对账/结构断言通过；质量闸全绿。

---

## 9. 端到端验收、测试与验证方案

### 9.1 验收原则

- 每个里程碑按 §0.1「落地效果」+ §8 对应验收清单逐项验收；证据必须可复跑（命令输出/测试报告/记录文件/只读探针响应摘要），不贴敏感原文。
- **三问判据**：结论必须回答来源、适用范围（Project/Workspace/Snapshot）、确定性（knowledgeStatus/confidence/resolutionStatus/insufficient-evidence）；UI/API/CLI 缺任一即不通过。
- **诚实呈现**：无 Provider/无索引/无数据源/未配置/被截断/不兼容 → 明确状态/N/A/原因/安装提示，不伪装成功/0/空成功。
- **不伪造**：不把 inferred 写成 approved、不把语法同名当语义引用、不把旧数据标 ready、不把 stubbed 结果标 available。
- 每次合并前跑**回归质量闸**（§9.3）；新增代码遵守仓库纪律（源码 <800 行、core 仅类型/表、web 仅 import type、无 harness 名分支、无原生 confirm、无第二 EventSource、无 `useEffect` 直接 API、产物落 cwd、不改 uploads、privacy-scan）。测试与活体验证纪律：**临时 `WEAVE_DATA_DIR` + `mkdtemp` 隔离；不碰真实配置/令牌/超级代理仓；daemon 由用户手动启动，不代启、不停、不改密码；只读探针**。

### 9.2 里程碑可操作验收单

| 里程碑 | 用户操作 | 可观察结果 | 证据方式 |
|---|---|---|---|
| M0 | 在 weave 仓库执行 `weave arch baseline --json`；fixture 跑无 git/symlink/`--out`/`--write` | 包图/包间边/tsconfig 别名/候选模块/env probe，结论带 `path:line`；默认不改项目；`--write` 只写 proposals 不覆盖；无 daemon/DB/网络 | CLI 子进程测试 + 实跑报告 + fixture 测试 |
| M1 | `weave arch index --project <fixture>`（无 node_modules/类型错误）→ 改 1 文件再 index → 安装 TS Provider 重跑；自启 daemon 后只读 `GET /projects/:id/architecture/status`、`providers`；归档项目 | 基础符号/import 边产出、`partial` reason 明确、不执行安装构建；增量只重解析改动文件；TS Provider 跨包 `resolved`、外部 `unresolved`；快照原子发布失败留旧 ready；SSE `architecture` invalidate 可见；归档保留知识清 cache；无 Provider 时 missing + 基础扫描可用 | server/CLI/Provider vitest；只读 curl 探针；性能记录 |
| M2 | 打开 `/p/:id/architecture` 切三视图；触发 reindex；Review 中 Accept/Reject/Defer；项目 token 调 decide/exception；创建/到期/撤销 exception | 第 6 卡出现可切换；Overview 状态/覆盖度/N/A/健康摘要；Composition 三 tab 下钻/表格回落；Review 证据/docRef/Accept 写 YAML 并刷新；project token decide 403 `forbidden-approval`；exception 生效/过期/撤销正确；`insufficient-evidence` 如实显示 | web 纯函数/结构测试；server 治理/权限/YAML/规则测试；只读浏览器探针 |
| M3 | MCP 客户端连 `/mcp/architecture` 列工具并调用 5 工具；小 budget `change_context`；触发语义审查（未配置 / mock 已配置） | tools/list 5 个带 schema；工具返回 structuredContent 且路由对账非 404；change_context 裁剪并标 truncated/知识状态；未配置 409 `semantic-review-unavailable`；成功只新增 inferred 提案并记录 model/promptVersion/snapshotId | MCP e2e（真 daemon 夹具）；mock AI；权限/脱敏测试 |
| M4 | 创建两个会话 worktree（A 改接口、B 改调用方）并索引；Workspaces 比较与 Merge Preview；移除/手动删除 worktree；归档项目 | A/B 隔离、比较检出符号/边/边界/规则/证据变化；Merge Preview 检出合入风险；清理后无孤儿行/lease/进程，baseline 与 approved 知识保留；GC 2 ready/LRU 生效 | 并发/崩溃/清理幂等测试；UI 结构/纯函数测试；只读探针 |
| M5 | 打开 Architecture Map（过滤/聚焦/跳 Treemap）；查看 Health 口径/证据；`weave arch check` 与 hook install；安装多语言 Provider；MCP 客户端列出第二批 7 工具（共 12） | Map 联动大图回落；Health 每项口径/证据/N/A；check 退出码符合违规/strict/insufficient-evidence；hook 幂等不破坏用户 hook；多语言 Provider 发现/诊断/加载/卸载闭环；MCP 12 工具对账/结构断言通过；GitNexus ADR 记录 | 全部 vitest/CLI 测试；只读浏览器探针；Provider mock LSP/SCIP 测试；privacy-scan |

### 9.3 回归矩阵（每次合并必跑）

| 回归面 | 关注点 | 命令/用例 |
|---|---|---|
| 编译/类型 | core → harness → server/cli/web 依赖顺序不被打破 | `npx tsc -b`；各包 `npx tsc --noEmit`（core 先 harness）；`npx tsc --noEmit -p packages/weave-server/web/tsconfig.json`；Provider 包 `tsc --noEmit`（M1+） |
| 既有 CLI/init | init 幂等、exclude 迁移、uninstall 保留知识、git 暂存闸 | `packages/weave-cli/src/__tests__/{git-exclude,executor,uninstall,git-commit,command-contract}.test.ts` + 新增用例 |
| 既有 daemon 路由/鉴权 | 新路由不截胡 `/projects/:id/*`、`/search`、`/visualizations`；scope 切面不回归 | `packages/weave-server/src/daemon/__tests__/{project-files-routes,visualizations-routes,caller-scope,project-register-routes,project-init-route}.test.ts` + 新路由测试 |
| MCP 注册/对账 | 8 枚路径、5 工具清单/双 schema、逐工具路由对账、universal 按需安装、roleRepo=false | `packages/weave-server/src/daemon/mcp/__tests__/registry.test.ts`、`daemon/__tests__/coordinator-mcp-e2e.test.ts`、`market-install` 相关测试 |
| Web 全站 | 分类卡布局/路由、i18n 对齐、SSE 单通道、无新 EventSource、无 `useEffect` 直接 API、无原生 confirm/alert、源码 <800 行 | `web/src/i18n/__tests__/dict.test.ts`；architecture 纯函数/结构测试；grep 自检（`new EventSource`、`fixed inset-0`、`createPortal`、`window.confirm`、`useEffect` + API） |
| 测试隔离 | `WEAVE_DATA_DIR` 临时目录、mock homedir、不写活库/超代仓 | fixture 统一 `mkdtempSync` + 临时 `WEAVE_DATA_DIR`；测试后清理断言；无真实 `%APPDATA%\\weave`/`~/.claude` 旁路 |
| 打包/发布 | Provider 不进伞包；核心锁步不被破坏；Provider 独立 semver publish dry-run | `node scripts/pack-weave.mjs --skip-build`（单独阶段验证产物，产物落临时/cwd）；`node scripts/bump-version.mjs --check`；Provider 包 build/test + `release-provider.mjs --dry-run` |
| 文档/提示面 | 用户可见面变化时更新 `docs/FEATURES.md`/`ARCHITECTURE.md` 内置 MCP 目录/CHANGELOG（发版时）；`weave-ai-context`/`weave-tips` 按需 | 相应文档同步检查；不新增并行权威目录 |

#### 9.3.1 各里程碑测试命令（示例，仓库根 `<repo>` 执行，PowerShell）

```powershell
# 公共质量闸（每个里程碑）
npx tsc -b
npx tsc --noEmit -p packages/weave-core/tsconfig.json
npx tsc --noEmit -p packages/weave-harness/tsconfig.json
npx tsc --noEmit -p packages/weave-server/tsconfig.json
npx tsc --noEmit -p packages/weave-server/web/tsconfig.json
npx tsc --noEmit -p packages/weave-cli/tsconfig.json
node scripts/privacy-scan.mjs --staged

# M2（治理 + 首版 UI + 设置 + init/CLI 回归）
npx vitest run --maxWorkers=1 --dir <repo> packages/weave-server/src/daemon/architecture/__tests__ packages/weave-server/src/daemon/__tests__/architecture-*.test.ts packages/weave-server/src/daemon/__tests__/settings.test.ts packages/weave-server/src/daemon/__tests__/settings-routes.test.ts packages/weave-server/web/src/components/__tests__/architecture-*.test.ts packages/weave-server/web/src/lib/__tests__/architecture-model.test.ts packages/weave-server/web/src/i18n/__tests__/dict.test.ts packages/weave-cli/src/__tests__/architecture-baseline.test.ts packages/weave-cli/src/__tests__/git-exclude.test.ts packages/weave-cli/src/__tests__/executor.test.ts packages/weave-cli/src/__tests__/uninstall.test.ts

# M3（MCP + 智能面；含既有 MCP 注册对账与 AI 回归）
npx vitest run --maxWorkers=1 --dir <repo> packages/weave-server/src/daemon/__tests__/architecture-*.test.ts packages/weave-server/src/daemon/architecture/__tests__/intelligence-*.test.ts packages/weave-server/src/daemon/mcp/__tests__/registry.test.ts packages/weave-server/src/daemon/__tests__/coordinator-mcp-e2e.test.ts packages/weave-server/src/daemon/ai/__tests__

# M4（Worktree/Workspaces；含既有 worktree 回归）
npx vitest run --maxWorkers=1 --dir <repo> packages/weave-server/src/daemon/architecture/__tests__/workspace*.test.ts packages/weave-server/src/daemon/architecture/__tests__/architecture-recovery.test.ts packages/weave-server/src/daemon/worktree/__tests__ packages/weave-server/src/daemon/__tests__/architecture-workspaces-routes.test.ts packages/weave-server/web/src/lib/__tests__/architecture-model.test.ts

# M5（Map/Health/check/多语言 Provider/MCP 第二批）
npx vitest run --maxWorkers=1 --dir <repo> packages/weave-server/src/daemon/architecture/__tests__ packages/weave-server/src/daemon/__tests__/architecture-*.test.ts packages/weave-server/src/daemon/mcp/__tests__/registry.test.ts packages/weave-server/web/src/components/__tests__/architecture-*.test.ts packages/weave-cli/src/__tests__/architecture-*.test.ts packages/weave-server/src/daemon/architecture/providers/__tests__
```

> 测试文件名以实现为准，但每个里程碑必须覆盖上表对应范围；新增/改名的测试文件同步更新本节与验收记录。UI 探针规格：使用既有 Playwright（`playwright-cli`/测试夹具，`ignoreHTTPSErrors`、临时数据目录+临时项目）在 1280、768、390 三档视口打开 `/p/<id>/architecture`，断言：无横向溢出（`document.documentElement.scrollWidth <= innerWidth`）、键盘可达（Tab 顺序覆盖三视图 tab/列表/操作按钮、Esc 关闭弹层）、SSE invalidate 后 query 重拉且不新建 EventSource、无原生 confirm/alert（dialog 事件数 0）、权限/空/错/未配置占位态按 §6 出现；活 daemon/只读校验与临时项目写测试分开记录，不点真实知识文件。

### 9.4 并发、崩溃与恢复测试

| 场景 | 构造 | 期望 | 里程碑 |
|---|---|---|---|
| 快照构建中崩溃/异常 | SnapshotStore 某批后抛错/关连接；进程重启残留 building | 旧 active 可读；半成品不暴露；重启 building→failed；下次构建清；DB 可删建 | M1 |
| 损坏 SQLite | 截断/坏文件头 | 检测→隔离/重建空库；daemon 不崩；路由空态/重建建议 | M1 |
| 项目归档/删除竞态 | 归档同时 reindex；删项目时索引在飞 | 取消 job/拒绝新 job；清 cache 不删知识；后续请求 409/404；Windows 句柄关闭无锁残留 | M1/M4 |
| Provider 超时/崩溃/大输出 | fake provider sleep/exit 非零/超大 stdout/忽略取消/忽略 shutdown | 超时/上限终止失败隔离；daemon 不崩；无残留进程；下一请求可恢复；连续失败不无限重启 | M1/M4 |
| 多 Worktree 并发 | baseline+A/B/C 同时索引（B untracked、C 删文件）；Provider 中途崩；构建中重启 | 结果隔离；缓存 key 含上下文；旧 ready 保留；清理可重试；重启可续/重建 | M4 |
| Worktree 清理竞态 | 移除时删除/重建/比较并发；手动删目录 | 幂等；不误删共享缓存/baseline/approved 知识；孤儿 grace 后清 | M4 |
| 治理并发写 | 两审批同时 approve 同提案；审查写与审批竞争；读写并发 | 项目圈互斥 + 状态检查 + CAS；409/可辨识错误；无半截 YAML；原子 rename | M2/M3 |
| SSE 断流重连 | 索引/审查完成时断连，带 `?since=`/Last-Event-ID | `SseHub` 补发或 resync；页面重拉状态；不新开 EventSource | M1/M2 |
| daemon Kill/重启 | 索引/审查/清理中优雅停机与硬杀（测试进程） | 优雅取消/关连接；硬杀重启恢复规则（building→failed、清理续、无锁窗口） | M1/M4 |

### 9.5 跨平台矩阵

| 平台 | 必验 | 要求 |
|---|---|---|
| Windows（重点） | 路径分隔符/大小写/长路径/junction 环、SQLite 文件锁与关闭后删建、子进程无窗口、`.cmd` npm 调用、Git Bash/PowerShell 环境 | DB 路径统一 POSIX 相对；realpath+resolve 边界；测试大小写/长路径/junction/锁释放；Provider `windowsHide:true`/`shell:false`/`process.execPath`；npm 调 `npm-cli.js` 优先；删除前关闭句柄 |
| WSL | `/mnt/c/...`、`\\wsl$\...` 互操作、工具定位、权限/换行 | 项目根基准解析不跨 root 假设；不可访问返回明确 `unsupported-path`；测试路径归一/越界；不假设 Unix shell |
| macOS | 大小写不敏感卷、symlink、进程回收、权限 | 共用大小写/symlink/realpath 测试；子进程回收；不依赖额外 shell 工具 |
| Linux | symlink/权限、/tmp、进程组/kill、无 sudo/npm | 越界/权限跳过记录；只读文件系统/不可写缓存给 `cache-unwritable` 不静默改落点；npm 检测失败降级 |

### 9.6 安全测试矩阵

| 类别 | 场景 | 期望 | 里程碑 |
|---|---|---|---|
| 路径逃逸 | `../`、绝对路径、盘符/大小写差异、UNC、项目外读取；composition/query 注入 | 项目根 realpath 包含判定；DB 只存相对 POSIX；越界跳过/报错不读外部；projectId 仅来自路径参数+库 | M0/M1/M2 |
| symlink/junction | 仓外目录/环/失效链接/文件链接 | 祖先 realpath 集合防环；越界不进入扫描；文件链接不泄露目标内容 | M0/M1 |
| 命令注入 | Provider manifest entry/args、包名 spec、git/npm 调用 | 固定 executable+args 无 shell；包名校验；git/npm 数组参数/超时/输出上限；不执行项目 scripts/构建 | M1/M5 |
| 环境/凭据泄漏 | Provider 子进程 env、日志、evidence、AI 请求 | env allowlist；日志/stderr 脱敏；敏感文件不入 evidence 原文；AI 默认不发源码、永不发秘密文件；mock 断言 | M1/M3 |
| Provider 资源/崩溃 | 超时、超大 stdout/stderr、无限输出、崩溃、忽略取消、残留 | 超时/上限/取消/树杀+reap；daemon 不崩；下次恢复；诊断可读 | M1/M5 |
| 作用域/越权 | project Bearer 跨项目、MCP 错 projectId、workspace 跨项目、审批被项目 token 调 | `/projects/(\d+)` 403；workspace 归属 403/404；审批 403 `forbidden-approval`；MCP 透传认证/scope | M1–M4 |
| 坏输入 | 非法/超深 YAML、超大 JSON body、坏 SQLite、超长文件、二进制/损坏编码、非法枚举 | 校验限深/限大；坏文件跳过记录；坏 DB 重建；body 上限 400/413；不 500 崩 | M1/M2 |
| GC 误删 | 多 workspace 引用缓存、清理并发、baseline/approved 知识 | 可达集/引用判定测试；只删无引用可重建缓存；YAML 不因 GC/归档删除 | M4 |
| 离线 | Provider 安装仅显式 npm；运行时无隐式联网；AI 未配置/超时 | 扫描/索引/查询断网仍过；npm 仅 CLI 用户触发；AI 未配置 409 | M0–M3 |
| UI XSS/渲染 | 路径/名称/描述含 HTML/脚本、长文本、异常 UTF-8 | React 转义；Markdown/代码预览沿用现有安全渲染；不 `dangerouslySetInnerHTML` 未净化内容；长文本换行不溢出 | M2/M5 |
| 隐私体检 | 新增行无高置信度凭据/家目录/邮箱 IP | `node scripts/privacy-scan.mjs --staged`；fixture 用占位值 | 全部 |

### 9.7 性能基准框架（只记录，不设硬门槛）

- 脚本 `scripts/wai-bench.mjs`（可选但建议）：隔离 fixture/只读项目运行 CLI/服务 API，输出 JSON（`--out` 默认可落 cwd 内 `wai-bench-<ts>.json`，临时 fixture 放系统临时目录）。
- 记录字段：规模（文件/目录/包/LOC/符号/边/DB 大小/analysis cache 大小）、耗时（首次全量、增量单文件/10 文件、快照发布、查询 overview/composition/dependencies/symbols/edges/change-context/impact、compare/merge preview、Web 首屏/图表渲染）、资源（主进程/Provider RSS 峰值、Provider 空闲/回收时间、WAL 增长）。
- 数据集：微型 fixture（<50 文件，单测）；中型 fixture（~1000 文件，多包 + tsconfig paths）；weave 自身（只读）；大 fixture（~10000 文件，上限/截断/回落/取消，CI 可选慢测）。
- 报告模板：规模 / 首次 / 增量 / 查询 / DB 大小 / 内存峰值 / 备注；未测项如实注明；性能回归以数据趋势判断，不写死通过阈值。

### 9.8 活体只读验证步骤

1. 探测 daemon（用户手动启动；不代启）：按本机 `daemon.json`/环境确认端口；`GET https://127.0.0.1:<port>/health` 200 且 `boot.state=ready`（warming 等既有后台完成，不催不篡改）。
2. 认证只用既有方式（不新建/不改 `auth.json`、不 `weave chpass`、不打印 token）。
3. 只读端点：`GET /projects`；`GET /projects/<id>/architecture/status`、`/overview`、`/composition?area=loc&color=health`、`/dependencies?groupBy=package`、`/providers`；M5 `/health`；MCP `POST /mcp/architecture` `tools/list` 与只读工具调用（不写提案）。
4. 观察字段/错误码与契约一致；无真实绝对路径/令牌外泄到日志；SSE 可用既有 `GET /events` 只读连接观察 `invalidate`（不在活库上造完整 e2e；完整链路用临时数据目录 fixture）。
5. UI：仅在用户已有 dashboard 会话时用既有浏览器/探针访问 `/p/<id>/architecture`；检查六卡、三视图、空/错/权限/移动布局；不点写 YAML 动作（除非用户明确要求；写测试用临时项目）。
6. 记录脱敏探针摘要到交付报告；失败记录响应码/错误码与下一步。

### 9.9 测试 fixture 与隔离规范

- 临时项目根 `mkdtempSync(path.join(tmpdir(), 'wai-...'))`；结束 `rmSync(..., {recursive:true, force:true})`（Windows 先关闭 DB/子进程再删，必要时重试）。
- 数据目录：`WEAVE_DATA_DIR` 指向临时根；涉及 `homedir` 的读取 mock（参照现有 `mcp/__tests__/registry.test.ts`）；临时 `ai.json`/`decision.json` 不碰真实 `%APPDATA%`。
- git fixture 用 `GIT_AUTHOR_*`/`GIT_COMMITTER_*`，不依赖本机 git 配置；无 git 工具时跳过 git 专属断言。
- 覆盖 fixture：workspace 多包 + tsconfig paths/references；缺 `node_modules`；类型错误；忽略目录（`node_modules/dist/.weave`）；symlink 越界/环；junction（Windows）；无 git；超大文件/超 `MAX_INDEX_FILES` 合成；非 UTF8/二进制；敏感文件名（`.env`/`token`/`*.pem`）；fake provider 正常/不兼容/超时/崩溃/大输出/坏 JSON；fake AI 本地 HTTP/inject transport（成功/非 JSON/超时/401/长内容）。
- 严禁读写真实 `weave.db`/`auth.json`/`ai.json`/超级代理仓；每个测试后断言无残留进程、Windows DB 可删除、临时目录清空。

### 9.10 发布、回滚与关闭

- 里程碑可独立合并；每任务路径限定提交（遵守并行会话 git 纪律：提交前复核暂存列、路径限定、落库后 `git show --stat` 校验）。
- Kill switch：`settings.architecture.enabled` 默认 true；关闭时索引/路由/工具返回 `503 architecture-disabled`，UI 显示禁用空态，既有功能不受影响。
- 可逆数据：索引缓存可整体删除自动重建；YAML 知识仅在审批后写、回滚用 Git revert/手工恢复（WAI 不自动改 docs/CLAUDE.md、不自动 commit）；init exclude 块原地替换可逆；uninstall 不丢知识；MCP 注册回滚移除 `MCP_SERVERS`/`BUILTIN_MCP_SERVERS` 两项，项目档安装用现有 MCP 卸载链路。
- 故障关闭顺序：`architecture.enabled=false` → 保留 YAML → 必要时删项目 cache → 回滚对应里程碑提交 → 回归既有 tasks/files/orchestration。
- 发布门：每次合并前全量 tsc、相关 vitest（`--maxWorkers=1 --dir <主工作区>`）、privacy-scan、安全矩阵相关行、性能记录（每里程碑）、文档同步、harness 抽象自检。Provider 独立发布不进入 weave lockstep；伞包发布仍走既有 `scripts/release.mjs`。

---

## 10. 风险、ADR/待办与交付清单

### 10.1 风险登记与缓解

| 风险 | 影响 | 缓解 | 里程碑 |
|---|---|---|---|
| 同步 `node:sqlite` 阻塞 daemon 事件循环 | 大项目索引/查询拖慢核心请求 | 分块事务 + `setImmediate` 让出 + 单写队列/有界并发 + 索引查询 + 上限/取消；性能基线观察 | M1 |
| 项目位于网络盘/同步盘时 WAL 不可靠 | 锁/损坏/性能异常 | status 诊断 `wal-unreliable`/`cache-unwritable`；`architecture.cache.location='global'` 显式切到全局 cache；损坏删除重建（ADR-006 已定：显式设置、不自动探测） | M1/M2 |
| 大仓库扫描/大图渲染导致内存/卡顿 | OOM/UI 卡死 | `MAX_INDEX_FILES`、depth/maxNodes、truncated 提示、Canvas+animation false、表格回落、虚拟列表、可取消 job | M1/M2/M5 |
| Provider 第三方代码信任与崩溃 | daemon 崩/安全风险 | 显式安装/声明包、manifest 校验、子进程隔离/超时/输出上限/env allowlist/cwd/协议握手/诊断展示路径版本 license | M1/M5 |
| 独立 semver 漂移 | 不兼容或行为变化 | `protocolVersion` 整数握手 + `engines.weave` 预检；不兼容不加载；cache key 含 provider 版本/协议；TS 锁 `<6.0.0` | M1+ |
| 伞包误把 Provider/`typescript` 打进去 | 体积/边界失效 | pack-weave 断言 + PACKAGES 不变 + 发布脚本检查 + 独立发布 dry-run | M1 |
| npm 不可达/公司 DNS 劫持/离线 | 用户装不上 Provider | 继承 npm 配置/`--registry`/本地 tgz/npm 离线缓存；无 Provider 基础扫描仍工作并给安装提示 | M1 |
| AI 成本/隐私/误判 | 费用、源码外发、错误规则 | 默认关闭、默认不源码外发、预算/速率/缓存/脱敏/敏感文件跳过/异步可取消/仅 inferred/默认不发高噪声通知 | M3 |
| 规则误报/证据不足误判 | 信任下降/错误拦截 | 五态 + enforcement + minimumEvidenceLevel + insufficient-evidence + exception + docRef；默认 proposed | M2 |
| YAML 与 docs 漂移/锚点变化 | 规则过时/噪声 | docRef 强制校验；漂移只进 Review（`doc-sync`/`doc-ref-stale`）；不自动改 docs | M2 |
| 多 Agent 并发写 YAML | 覆盖他人知识 | 项目圈互斥 + `If-Match`/CAS + 409 + tmp/rename；不自动 merge | M2 |
| 审批被 Agent 绕过 | 自批 | 单一 authz 判据 + 403 测试；MCP 不暴露审批；actor 审计 | M2 |
| MCP 注册漂移/死路由 | 404/宿主 schema 失败 | 对账测试 + `arch.mcp-registry-closure` 规则 + 8 枚路径断言 + 双 schema | M3 |
| SSE 失效风暴 | 前端重拉过多 | 同拍合并 emit、无 payload、invalidator 只刷 architecture 键、无轮询 | M1+ |
| Hook 能力不一致 | 漏收集/注入失败 | 多事件标脏 + TTL 兜底；注入白名单+默认关；缺 Hook 不拦核心 | M1/M3 |
| Overlay/Workspace 污染 | 影响分析错误/跨分支串 | `workspace_id` 全表隔离 + context cache key + 查询显式区分 + 并发隔离测试 | M4 |
| Worktree sweep 回归 | 合并/删除异常 | 只加可选回调不改合并语义；既有 worktree 测试 + 新清理测试 | M4 |
| init exclude/uninstall 误伤 | 知识进不了 Git 或被卸载删 | 细粒度 exclude + 内层 .gitignore 双保险；存量重跑测试；uninstall 保留知识；§7.2 矩阵 | M1 |
| 测试污染活库/超代仓 | 事件丢失/库污染 | 临时 `WEAVE_DATA_DIR` + mkdtemp + mock homedir；不代启/不停活 daemon；清理断言 | 全部 |
| 范围膨胀 | 交付延期/质量下降 | 首版严格 3 视图 + M4 Workspaces + M5 Map/Health；其余合并/后置；按 WBS 销项 | 全部 |

### 10.2 决策记录与待办/ADR

| 编号 | 议题 | 定案 | 待办/验证 | 落点 |
|---|---|---|---|---|
| ADR-001 | GitNexus 集成 | 不进关键路径；默认算法/数据模型参考 + 可选外部只读 CLI Provider，不依赖其内部 DB | 人工核实目标仓库 URL（`github.com/nxpatterns/gitnexus` 待确认）、commit SHA、license、Windows/WSL；做只读 Spike；结论写 `docs/DECISIONS.md` | M5 / `docs/DECISIONS.md` |
| ADR-002 | Graph Storage | SQLite 关系表 + SQL 聚合/内存聚合；不引入 Kuzu/图数据库 | 性能基线驱动后续评估 | M1/M2 基准 |
| ADR-003 | Provider Protocol | 独立 npm 包 + `protocolVersion` 整数握手 + `engines.weave`；Batch NDJSON / LSP Content-Length；子进程隔离 | 固化协议文档/测试；新语言 Provider 复用同一握手 | §3 / M1 |
| ADR-004 | Symbol Identity | M1 `syntax-location-v1`；后续优先 Provider 稳定键；低 quality 不作确定结论 | 多语言 Provider 评估稳定键；比较/impact 标 identity quality | M1/M4/M5 |
| ADR-005 | Treemap/Sunburst/Matrix 渲染 | 零新依赖：现有 ECharts（canvas）+ 表格回落；Map 用现有 React Flow | 记录性能基线后再评估更重渲染器 | M2/M5 |
| ADR-006 | 存储布局 | 项目内 `.weave/architecture/cache/architecture.sqlite` 单库 + `workspace_id` 列；worktree 不独立库；`architecture.cache.location` 默认 `project`，显式选 `global` 落 `<cache>/architecture/<projectId>/`（不自动探测切换） | 实现设置读写、状态回显、两处归档删除清理与测试 | M1/M4 || ADR-007 | Provider 分发 | 独立 npm 包、独立 semver、专用 prefix 为主 + 全局兼容发现、CLI 显式安装、无运行期下载/伞包 | 独立发布脚本/CI 与公司 registry 镜像路径验证；本地 tgz 验证 | M1/M5 |
| ADR-008 | Baseline 选择 | Baseline = 项目主工作区当前快照（manifestHash/commit 身份）；M4 支持 workspaceId 选 worktree | 多 Baseline Profile/指定分支 commit 作为后续扩展 | M1/M4 |
| ADR-009 | AI 语义审查 | 复用 `ai.*` 非流式内部调用；仅 inferred/proposed；未配置 `semantic-review-unavailable`；`decision.*` 仅预筛 | 脱敏规则/预算/超时/并发/模型版本记录固化；是否需供应商开关 | M3 |
| ADR-010 | Hook 上下文注入 | 可选后置，`INJECTABLE_EVENTS` 白名单、默认关闭、预算裁剪、失败隔离 | 按 harness 实际事件 spike（claude 5 / codex·agy 3）；不阻塞 M3 | M3 可选 |
| 已定 | 网络盘 fallback | `architecture.cache.location: 'project' \| 'global'`（默认 `project`），显式设置、不自动探测；诊断 `wal-unreliable`/`cache-unwritable` 并提示切换 | 随 M1 实现设置/路径/清理与测试 | §2.1 |
| 待办 | Provider 发布/版本同步 | 独立 semver、不进 lockstep；`release-provider.mjs` | 建立独立 tag/CI；验证 npm 安装与全局发现；诊断版本矩阵 | §3.7 |
| 待办 | 文档权威同步 | docs/CLAUDE 人手写；YAML 只 docRef | 每里程碑收尾同步 ARCHITECTURE-DETAIL/DECISIONS；docRef 锚点测试 | M2/M5 |
| 待办 | 非 git 项目展示 | 允许注册，manifest hash 为身份 | UI/报告不误导 commit 身份；fixture 覆盖 | M0/M1/M4 |
| 待办 | 命令/配置命名终审 | 本文定案：路由 `/status`、`/overview`、`/check`、`/review`、`/proposals/:id/decide`、`/providers`（项目级）、设置段 `architecture.*`、Provider 发布脚本 `release-provider.mjs` | 实施前如团队有不同约定，先改本文再写代码 | 全部 |

### 10.3 最终交付检查单（每里程碑与最终交付）

逐项勾选并附证据路径（命令输出/测试报告/记录文件；不贴敏感原文）：

- [ ] 当前仓库实现与设计差异说明（含冲突裁决：项目内索引库、init exclude、workspace 身份、无运行期下载、独立 npm Provider、里程碑收敛）。
- [ ] 新增/修改模块列表（真实路径，新建/修改；无新顶层目录、无越界修改）。
- [ ] 数据库迁移与回滚说明（WAI `PRAGMA user_version`、删建步骤、WAL/锁注意事项、无主库迁移）。
- [ ] Provider 版本/能力清单（TS Provider 版本/protocolVersion/engines；多语言如交付；未安装/不兼容状态呈现；伞包不含 Provider 断言）。
- [ ] 规则与知识模型清单（规则 ID/severity/enforcement/minimumEvidenceLevel/docRef；YAML schema；审批/例外语义）。
- [ ] API / MCP 工具清单（REST 路径/方法/权限/错误码；MCP 服务/路径/5 工具/双 schema/路由对账）。
- [ ] 测试结果（tsc 全命令、各包/web/Provider/CLI vitest 输出；失败项及解释）。
- [ ] 性能基准（规模/耗时/内存/DB 大小/缓存命中/前端首屏；只记录不写死阈值）。
- [ ] 安全检查（§9.6 结果；路径/symlink/命令注入/作用域/脱敏/privacy-scan）。
- [ ] 活体验证记录（只读探针步骤与响应摘要；daemon 由用户手动启动；未碰真实凭据/超代仓）。
- [ ] 未完成项与已知限制（可选 Hook 注入、Runtime Evidence、GitNexus 待核实、Build-aware/Tree-sitter 范围、子模块/嵌套仓、Antigravity 无 MCP 走 REST 等）。
- [ ] 下一阶段建议（基于风险/基准，不擅自扩范围）。
- [ ] 文档同步（ARCHITECTURE-DETAIL/DECISIONS/ARCHITECTURE/CLAUDE.md 按仓库归属；`docs/FEATURES.md` 保留；不新建并行权威文档）。
- [ ] 仓库纪律自检（无 harness 名分支/`?? 'claude'`/`['claude','codex']`；web 复用共享基元、无裸 matchMedia、无新 EventSource、无原生 confirm/alert、无 `fixed inset-0`+createPortal、新增 useEffect 不直接调 API；源码 <800 行；无新顶层目录；不改 uploads；产物落 cwd；privacy-scan 通过）。

### 10.4 已知限制与明确取舍（交付时如实列示）

| 项 | 当前裁决 | 影响/后续 |
|---|---|---|
| Build-aware（构建/类型检查级）分析 | M1–M5 仅到 `static-semantic`；Provider manifest 预留 `build-aware` 等级，不调用项目 `tsc`/构建脚本，不隐式生成 `dist`；后续独立 Provider/显式模式评估 | 依赖构建产物才能解析的项目会标 `unresolved`/`insufficient-evidence`，不伪造 resolved |
| Runtime Evidence | M5-07 可选；默认关闭；开启后必须独立来源/等级、显式授权并与静态证据分开展示；未交付时在 UI/API 标 N/A | 不把运行时观测混入静态结论；不阻塞 M5 验收 |
| Tree-sitter / 通用 AST 回退 | 不引入 tree-sitter 作为 core/host 依赖；`builtin-basic` 只做轻量词法/正则级扫描；需要 AST 的语言由独立 Provider 包自带依赖（如 `web-tree-sitter`） | 非 TS 语言无 Provider 时仅基础扫描/`provider-missing`，不承诺语义边 |
| Change Impact UI | M3 交付 `POST /impact` 与 `architecture_analyze_impact` MCP/REST；不单独建 Impact 页面，结果在 Overview/Review/Agent 调用中呈现；独立页面不设独立 URL | 用户无专门 Impact 视图；后续数据/反馈驱动再评估 |
| Diff Treemap / 独立 Diff 页 | Workspaces 比较页提供差异分栏；不单独做 Diff Treemap 页；Composition 现有 Treemap/Sunburst/Matrix 不做 diff 着色 | 视觉化 diff 后续扩展 |
| Module Explorer | 合并进 Composition Inspector + Knowledge Review 模块详情，不单独建页 | 模块浏览经现有三视图完成 |
| Agent Skill | 不单独交付 WAI 内置 skill；Agent 访问统一走 `weave-architecture` MCP（Antigravity 等无 MCP 面走 REST） | 不增加默认用户级 skill 安装面 |
| Baseline 提升/任意 commit 对比 | Baseline 随主工作区下一次快照隐式更新；`promoteBaseline` 与任意 commit 对比列为后续扩展；M4 仅比较已索引 workspace/snapshot | 不能对未索引历史 commit 直接比较 |
| SCIP / 多语言 / 工具 fixture 范围 | LSP/SCIP 适配以 mock server + 至少一个真 Provider 包 fixture 验收；SCIP 以 `.scip` 导入与版本证据验收，不承诺全语言覆盖；生态无 npm 包的系统工具只探测 `externalBins`/启动，不分发 | 未覆盖语言显示 degraded/missing 与原因，不伪装 available |
| 子模块 / 嵌套仓库 | 基础扫描按父仓文件清单（不自动递归 git submodule 内部）；子模块目录作为包/目录边界；嵌套独立仓不重复索引，Provider 可按需报告 | 子模块内部符号不进入父项目基线；后续可加显式嵌套仓策略 |
| Provider checksum / 签名 | 记录 manifest/包 integrity（npm integrity 或 tarball 摘要）与诊断展示；不做独立签名体系/证书校验 | 供应链信任依赖 npm registry + 用户显式安装；不宣称已签名验证 |
| 网络盘 WAL fallback | M1 诊断 `wal-unreliable`/`cache-unwritable`；缓存位置由 `architecture.cache.location`（默认 `project`，可选 `global` 落 `<cache>/architecture/<projectId>/`）显式控制，不自动探测/切换 | 网络盘上仍可能性能/锁异常，用户需自行切 `global`；只读项目切 global 后知识审批仍不可写 |

---

## 11. 后续里程碑 M6：代码探索与 codegraph 替代（待前序收尾后启动）

**用户裁决（2026-12-23）**：将「参考 codegraph、调研分析并最终替换现有 codegraph」列入计划，但排在当前前序内容收尾之后；目标是最终用 WAI 原生能力替代 codegraph，而不是长期保留两套索引。

**启动门槛（前序全部收尾后）**：

- WAI M0–M5 核心实现与回归稳定；
- Graph Projection（PR-1/PR-2）、Sigma 架构图（PR-3）已落地；
- PR-4（GraphPatch、IndexedDB/LRU、Worker 布局、低配/WebGL 基准、许可证/SBOM CI）完成；
- M5-09 桌面/移动真实浏览器验收、M3-07 TUI hook 注入验收完成；
- 未跟踪基线产物（`WAI-M0-Baseline.json` / `WAI-M0-Baseline.md` / `wai-bench-2026-12-22.json`）决定提交/归档/忽略。

**调研范围（只读审计先行，不直接抄 codegraph 代码）**：

1. 核实当前 codegraph 的版本、许可证、依赖与索引格式（许可证/合规先于实现，参考算法与数据模型不复制源码）。
2. 能力清单对照：多语言覆盖（当前 30+ AST）、符号/调用边、`codegraph_explore` 一次性返回源码 + callers/callees + 调用路径 + blast radius、文件 watcher/增量刷新、缓存与资源占用、MCP 工具形态与调用体验、性能边界。
3. 与 WAI 现状差距：语言 Provider 覆盖、调用图查询、源码片段读取能力、调用路径遍历、实时/增量刷新、单机/daemon 运行形态、权限与作用域、性能/低配表现。
4. 选型结论：优先扩展 WAI 原生 Provider + 图查询 + MCP 工具；对外部工具仅在有合规许可与明确收益时评估适配器，不作为最终依赖。输出调研报告到 `docs/plan/wai-codegraph-replacement.md`（或用户指定落点）。
5. Provider 架构偏差一并收敛（用户裁决 2026-12-23）：服务器内 TS/JS 硬编码分支（`pipeline.supportedByBuiltin` 等）逐步收敛为 Provider 能力声明/优先级路由，`builtin-basic` 保留为声明式 syntax 兜底；不得借此把更多语言解析塞回 server。

**WBS 草案**：

| 编号 | 工作项 | 依赖 | 验收 |
|---|---|---|---|
| WAI-M6-01 | codegraph 能力/性能/许可证只读审计与调研报告 | 启动门槛全部完成 | 记录版本/许可证/依赖/能力矩阵/已知限制/实测数据；不修改产品行为 |
| WAI-M6-02 | WAI 差距分析与替代架构方案评审（数据模型、调用图、源码检索、增量策略、MCP 契约） | M6-01 | 方案经用户确认；不新增第二事实源；不引入不合规依赖 |
| WAI-M6-03 | 调用图与代码探索查询能力（symbol source slice、callers/callees、call path、blast radius、evidence 关联） | M6-02 | 真实仓验证：输入符号/文件可返回源码 + 调用关系 + 路径 + 影响；未解析/不确定结果如实标注 |
| WAI-M6-04 | 探索面增量刷新与缓存策略（复用 GraphPatch/PR-4 机制，按需/事件驱动，不破坏现有懒索引模型） | M6-03 | 变更后查询结果及时更新；缓存可重建；不成为第二事实源；性能基准记录 |
| WAI-M6-05 | 语言 Provider 覆盖扩展与优先级评估（至少覆盖当前 codegraph 在目标仓库使用的语言；其余按需/显式安装） | M6-02 | 未覆盖语言显示 degraded/missing 与原因；Provider 可独立安装/升级/禁用 |
| WAI-M6-06 | MCP/CLI 探索工具对齐与性能验收（`architecture_explore` 类工具、REST、分页/限额、只读安全） | M6-03/04/05 | 工具契约与测试；对照 codegraph 常用场景不降级；低配机器记录基准 |
| WAI-M6-07 | 并行运行对照与切换收尾（WAI 与 codegraph 双跑对照、差异清单、回退开关、下线清单） | M6-06 | 用户确认通过后移除对 codegraph 的工作流依赖（本地 `.codegraph` 索引与 MCP 配置由用户确认清理）；文档与默认配置同步更新 |
| WAI-M6-08 | Provider 架构偏差收敛（移除 server 内语言硬编码，manifest 驱动语言/扩展名/优先级路由，builtin-basic 保持声明式 syntax 兜底） | M6-02、M6-05 | server/pipeline 不再写 TS/JS 判断；Provider 不可用/越界状态如实标 degraded；既有 TS/JS 行为与证据等级不倒退 |

**非目标（本阶段暂不做）**：不在前序未收尾时提前启动 M6；不复制 codegraph 源码；不引入与许可证不相容的依赖；不因此破坏 WAI 现有 Graph Projection/治理/架构图边界。

**最终验收目标**：在目标真实仓库上，WAI 能提供 codegraph 的核心代码探索能力（源码上下文、符号/调用关系、调用路径、影响面与证据查询），并具备可接受的增量刷新与低配性能；经用户确认后下线 codegraph 工作流依赖。

---

## 12. 后续里程碑 M7：Runtime Evidence 采集体验与架构图实时修改高亮（用户补充，2026-12-23）

### 12.1 评估：Runtime Evidence 怎么填、谁写、谁批

**现状问题**：`RuntimeEvidencePanel` 直接暴露 `subjectRef/predicate/objectRef/location/confidence` 五个原始字段，用户不知道填什么；`POST /projects/:id/runtime-evidence` 只校验 `authorized === true`（客户端自报）即写入 active snapshot 的 `evidence` 表；没有待审区、没有配套 skill，`weave-architecture` MCP 也没有写入入口；项目 token 与人工审批权限没有区分。

**最佳实践结论**：

1. **显式 opt-in 仍是硬闸**：`architecture.runtimeEvidence.enabled` 默认关闭，关闭时写入/提案都返回 `409 runtime-evidence-disabled`；证据必须标 `source:'runtime'`、`analysis_level:'runtime-evidence'`，不得混入静态结论，也不因写入而自动改 knowledge YAML。
2. **Agent 只提案、用户审批**：MCP/CLI/skill 只能把候选证据写成「待审提案」，不直接进 `evidence`；用户必须在 dashboard 内逐条（或勾选批量）批准才写入 active snapshot，拒绝则丢弃。审批动作只认本机令牌（项目 Bearer token 只可提议/查询，不可批准）；批准/拒绝记录提案人、会话、时间、理由，便于追溯。
3. **字段结构化，不让用户猜**：面板与提案工具都提供字段说明、候选项和示例——`subjectRef` 从当前模块/符号/文件/包候选选择（或手输），`predicate` 给出常用预设（`runtime-observed`、`runtime-entrypoint`、`runtime-calls`、`runtime-config`、`runtime-boundary` 等）并允许自定义，`objectRef` 可空，`location` 提示为 `命令/环境/日志/URL`，`confidence` 展示 0–1 含义，提交前预览 JSON。原始表单保留给高级用户但不作为默认入口。
4. **Skill 随架构工具分发**：新增内置核心 skill `weave-architecture`（放 `core-skills`，与 `weave-user-guide` 同机制，`weave.json` 声明 `targets`），并让 `POST /projects/:id/mcp/builtin` 安装 `weave-architecture` 时同步提示/提供项目级 skill 集成（或由 toolkit 按项目启用）；skill 说明完整工作流：先读 `architecture_overview`/`architecture_change_context`/`architecture_evidence`，再逐条向用户提问确认架构方向、边界、约定、运行时行为，整理成候选证据/规则提案，经用户确认后提交待审，不自动批准、不把猜测写进规则。支持 Claude/Codex/Antigravity 目标（按 `weave.json` 配置）。
5. **MCP 交互方式**：以「skill 提问 + dashboard 待审卡片」为主——skill 提问在所有 harness 可用；MCP 工具保持无状态、可测试、可审计；若宿主支持 MCP elicitation 可作为可选加速层，但不得作为唯一路径。MCP 返回 `proposalId` 与 dashboard 链接/提示，前端经 SSE `invalidate` 实时出现待审卡片。
6. **可选规则确认**：与架构方向/细节规则相关的回答，可经同一待审流程生成 `status:'proposed'` 的 knowledge 提案（规则/模块/契约），用户批准后才生效，保持「未批准提案不是生效规则」口径。

### 12.2 评估：架构图实时修改状态高亮

**现状**：架构图只有快照级 Graph Projection 与 SSE invalidate；没有文件级修改活动流，Sigma 渲染器只有选中高亮，没有脉冲动画；daemon 不 watch 源文件（CLAUDE 明确禁止用 chokidar 刷源文件）。

**最佳实践结论**：

1. **事件驱动，不加全仓文件 watcher**：复用现有 hook 事件流（`PostToolUse` 的写入/编辑工具、`file_path`/`notebook_path`）作为「正在被更新的代码」信号；由 ArchitectureService 把相对文件路径映射到 approved module（`module:<id>`）或 package 分组（`unmapped:<package>`），经既有 DataBus 发临时 `architectureActivity` push 帧（不落库、不写快照、不触发重索引）。单条事件只做 TTL 高亮，不阻塞 hook 主链，失败隔离。
2. **前端脉冲高亮**：Sigma 渲染器新增脉冲节点集合（`GraphRenderer.setFlash`），约 2.5–3s 内闪烁强调（放大、亮色、强制标签），同节点重复事件合并计时；表格视图对应行同步高亮；顶部范围条显示最近更新时间/文件名。事件里带 `projectId/filePath/nodeId/at`，前端按项目过滤；节点尚未加载时仅更新提示，切到该节点或刷新后可见。
3. **外部编辑器/磁盘改动**：不默认全局 watch；后续可选「手动刷新/tab 聚焦时读 git dirty 或增量索引 diff，把变更模块高亮」或按需开启的轻量 watcher（仅 SSE 有人看时、防抖、可关闭），作为 opt-in 能力，不破坏低配与无常驻 watcher 约束。
4. **与 GraphPatch 协同**：快照重建后应用 GraphPatch 的节点变更也可触发一次短暂闪烁（区分「写入中」与「已更新」两种状态色/动效），但不得伪造实时性；无事件时不高亮。

### 12.3 WBS

| 编号 | 工作项 | 依赖 | 验收 |
|---|---|---|---|
| WAI-M7-01 | Runtime Evidence 待审提案模型与审批 API（schema 迁移、create/list/approve/reject、仅本机令牌审批、项目 token 仅提议） | 无 | 迁移/回滚测试；未启用 409、未授权 403、项目 token 批准 403；批准后写入 active snapshot 且证据带 runtime 等级；拒绝不写入；SSE 失效 |
| WAI-M7-02 | Runtime Evidence 面板结构化表单与待审卡片（候选 subject/predicate/location 预设、字段说明、预览、逐条/批量批准拒绝、实时刷新） | M7-01 | 组件结构测试；桌面/移动无横向溢出；键盘可达；空/禁用/错误态；无 useEffect 直接 API |
| WAI-M7-03 | `weave-architecture` MCP 待审/采集工具（propose/list/schema 说明，只提案不可批准，预算/限额/脱敏；路由对账与 outputSchema 测试） | M7-01 | MCP e2e/结构断言；项目 token 作用域；未启用/索引未就绪状态如实返回；不自动批准 |
| WAI-M7-04 | 内置 `weave-architecture` skill（放 core-skills，架构工具安装/项目 toolkit 可集成；面试式提问、字段模板、提案流程与确认闸） | M7-03 | 内置树/市场清单/冒烟断言；skill 可安装到项目；内容覆盖采集与审批流程，不教自动批准 |
| WAI-M7-05 | M7 验收与文档同步（只读探针、权限/审计/隐私检查、DECISIONS/CHANGELOG/ARCHITECTURE-DETAIL/CLAUDE 同步） | M7-01..04 | 全闸绿；记录未覆盖限制 |
| WAI-M7-06 | 后端架构修改活动流（hook 事件提取 edited file → module/package 映射 → DataBus `architectureActivity` 临时 push，限流/TTL/失败隔离，不落库） | 无 | 单测覆盖路径映射/非法路径/非写事件忽略/无入口安全；不阻塞 ingest；既有 hook 测试回归 |
| WAI-M7-07 | 架构图脉冲高亮（Sigma `setFlash` + GraphRenderer 接口、表格行高亮、范围条最近更新提示、TTL 清理、项目过滤） | M7-06 | 单测/组件锚点；桌面/移动活体探针无 pageerror；无 WebGL 回落表格仍高亮；重复事件合并 |
| WAI-M7-08 | 可选外部改动高亮与 GraphPatch 更新闪烁（git dirty/增量 diff 手动刷新高亮、GraphPatch 变更节点短暂闪烁） | M7-07 | 手动刷新/重建后可见；无 watch 常驻；可关闭、无性能回退 |

**非目标**：不做全仓常驻源文件 watcher；不让 agent 自动批准/自动改写生效规则；不把 Runtime Evidence 混入静态证据等级；不要求所有 harness 支持 MCP elicitation。

---

## 附录 A：与原设计的主要差异/取代清单

| 原设计章节 | 原设计说法 | 本文裁决/取代 |
|---|---|---|
| §6/§19–23 | 复用 Worktree Manager 生命周期事件 `worktree.removing`；独立 `workspaceId` | 仓库无 WorktreeManager/事件；映射会话 worktree（`wt:<adminName>` + `session_id` pending 认领后改绑），清理用 sweep/cleanup 回调 + `git worktree list --porcelain` reconciliation（M4） |
| §9 | `.weave/architecture/` 可进入 Git；含 `decisions/ADR-*.md` | 接受可入 Git 但需改 init exclude/uninstall/扫描跳过（§7）；不新建并行 ADR Markdown，决策由 `decisions/index.yaml` 引 `docs/DECISIONS.md` |
| §10/§25.1 | `ArchitectureModule.projectId: string`、独立 `projects` 表、`project_id TEXT` | 用主库整数 `projects.id`；不建重复 `projects` 表；`workspace_id` 用 baseline/`wt:<adminName>` |
| §13–18/ADR-007 | Provider 运行时/平台模型、可能的自建下载/分发 | 独立 npm 扩展包 + 独立 semver + 专用 prefix 安装 + 全局兼容发现；不内置伞包、不运行期下载；首批仅 TS Provider；已有 npm 工具直接依赖/调用 |
| §24.1 | `$WEAVE_DATA/architecture/<project-id>/architecture.sqlite` + artifacts/cache | 项目内 `.weave/architecture/cache/architecture.sqlite`；知识 `.weave/architecture/*.yaml`；全局仅 Provider prefix（data）与租约 cache；不进 backup/move |
| §28/§44 | AI 语义审查与 decision 混用；AI 可进审查队列 | 复用 `ai.*` 非流式；decision 仅预筛；默认不发源码、预算/脱敏/缓存；只产 `status:'inferred'` + `review.decision:'pending'` 提案（只写 proposals YAML）；未配置 `semantic-review-unavailable` |
| §33.1 | 首批 12 个 MCP 工具（含 compare） | M3 首批 5 个只读工具；其余 7 个（含 compare）随 M5 第二批 WAI-M5-10（compare 的 REST 依赖 M4）；双 schema + 路由对账；universal/roleRepo=false |
| §34 | REST 列表缺审批/例外/review/change-context/evidence 路由 | 补齐 §5.1 统一表；`/status`、`/overview`、`/check`、`/review`、`/proposals/:id/decide`、`/providers`（项目级）等为唯一定案；审批只 D |
| §36–45/ADR-005 | 17 叶子视图；d3/Canvas/WebGL 候选；`packages/weave-web/src/features` | 6 卡 + 首版 3 视图（M2），Map/Health/Workspaces 后置（M4/M5）；零新依赖 ECharts + React Flow；实际路径 `packages/weave-server/web/src/components/architecture/` |
| §46–48/§53 | 13 阶段流水线、watcher 触发、资源硬限 | M1 六段流水线；无 watcher（gitStamp+30s TTL+内容 hash）；资源硬限 M1 只做超时/并发/输出上限/上限常量，Windows Job 硬限后续可选 |
| §56–61 | M1 同时 LSP/SCIP/AST/多 Worktree；M5 才 UI | M1 基础设施+基础扫描+TS Provider 包；M1.5 可选 LSP/SCIP；M2 治理+首版 UI；M3 MCP/影响/AI；M4 Worktree；M5 Map/Health/check/多语言 |
| §67 | GitNexus 链接视为事实 | 离线未核实 URL/license；不进关键路径；ADR-001 先核实（外部只读 CLI Provider 或参考算法） |
| 附录 C | 通用交付清单 | 本文 §10.3 更细化，含测试隔离/活体探针/无假数据/纪律自检 |

## 附录 B：快速索引

- **最终裁决**：§0.2（14 条）、§0.3（工程定案）、附录 A（取代清单）。
- **Schema/DDL**：§2.3（M1 全量）；后续表：§2.4（M3 `semantic_review_jobs`、M4 `workspace_changes` 完整 DDL 与保留策略；M2 无新表）。
- **Provider**：§3.2 manifest、§3.3 协议、§3.4 TS Provider、§3.5 安装/发现/诊断、§3.7 发布、§3.8 验收/演进。
- **治理**：§4.1 状态/映射/接口、§4.2 YAML、§4.3 规则/check/exception、§4.4 Impact、§4.5 AI、§4.6 Hook/SSE/Enforcement。
- **接口**：§5.1 REST 总表、§5.2 MCP 工具、§5.3 CLI、§5.4 SSE。
- **UI**：§6.1–6.7（组件/视图/复用/响应式/i18n/性能/状态）。
- **init**：§7.1/7.2。
- **WBS/验收**：§8.1–8.7、§9.1–9.10、§10.1–10.4。
- **关键常量**：`WAI_PROVIDER_PROTOCOL_VERSION=1`、`KNOWLEDGE_STATUSES` 5 态、`ANALYSIS_LEVELS` 4 级、`PROVIDER_STATUSES` 6 态；`MAX_INDEX_FILES=300_000`、`MAX_INDEX_FILE_BYTES=1_048_576`（基础）/Provider `2_097_152`、`maxMessageBytes=8MiB`、`maxFilesPerRequest=200`（批默认 50）、`maxSymbolsPerFile=5000`、`maxEdgesPerFile=10000`、`maxProgramFiles=5000`、`maxProgramBytes=64MiB`、`analysisCacheMaxBytes=256MiB`、`TTL=30s`、`idleExit=60s`、`retainReadyPerScope=2`（active 例外 ≤3）、`failed/building 24h`。
- **设置键**：`architecture.enabled`、`architecture.cache.location`、`architecture.cache.analysisMaxBytes`、`architecture.providers.{extraPaths,extraPackages,disabled}`、`architecture.semanticReview.{enabled,sendSourceSnippets,maxCharsPerFile,maxFilesPerRun,maxCharsPerRun,timeoutMs,maxRunsPerHour,cacheTtlMs,promptVersion}`、`architecture.hookContext.{enabled,maxChars}`。
- **文件落点**：项目缓存 `<project>/.weave/architecture/cache/architecture.sqlite`（默认）；设置 `architecture.cache.location='global'` 时 `<cache>/architecture/<projectId>/architecture.sqlite`；项目知识 `<project>/.weave/architecture/*.yaml`；Provider 安装 `<data>/architecture/providers/`；Provider 运行租约 `<cache>/architecture/provider-leases.json`。
- **质量命令**：`npx tsc -b`；各包/web/Provider `npx tsc --noEmit`；相关 vitest `--maxWorkers=1 --dir <主工作区>`；`node scripts/privacy-scan.mjs --staged`；`node scripts/bump-version.mjs --check`；`node scripts/pack-weave.mjs --skip-build`；`node scripts/release-provider.mjs <pkg> --dry-run`。

---

**文档状态**：整合完成（2026-12-21）。后续变更：里程碑收尾同步 §8 状态；新增机制细节写 `docs/ARCHITECTURE-DETAIL.md`；裁决追加 `docs/DECISIONS.md`；本文与代码冲突时以代码+验收结果为准并回改本文。


