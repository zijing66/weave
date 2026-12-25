# harness 抽象收敛与 API 上下文契约

> 状态：评估定案（2026-12-16），计划已落档，**收敛重构未实施**；基线已吸收历史重写后新增的 46 个提交（见 §1.0）；实施前复核完成（2026-12-17），待从 C0 契约冻结起步。
> 实施纪律（2026-12-17 用户裁决）：遇到问题**不允许打补丁或临时兜底**，必须定位根因并在唯一实现点修复；跨泳道根因回 C0 修改契约并同步全部实现与测试。
> 基线：历史重写前 `8c45c971` 存于 `backup/pre-squash-1216`；重写后 main 基线 = `ed5c4e46d`（`docs: harness 抽象收敛计划落档与复核对齐`），其后至 `be6fdfc22` 的 36 个提交已复核并吸收进本计划；`be6fdfc22` 之后 main 又落 `d864f4141`、`1645d3473`、`594f0365f`、`0e8d0da80`、`009ebe938`、`a91d6faba`、`8f3789e94`、`f56d26eb0`、`57bba35a7`、`461b83844` 十笔，已复核吸收，当前 main 基线 = `461b83844`；后续重构从当前 main 起步。
> 规则落点：`CLAUDE.md`（## Architecture）、`docs/ARCHITECTURE-DETAIL.md` §26、`docs/DECISIONS.md` 2026-12-16、2026-12-17。
> 操作手册：`.claude/skills/weave-harness-onboarding/`（已合并存量收敛纪律，不另建 skill）。

## 0. 目标模型

用户期望原话：

> 抽象面接入只管属性声明与方法实现，前后端代码最大程度对 harness 复用。包括 API 接口调用，均与卡片、会话的组件级上下文相关，即不同组件内部接口调用传不同服务参数区分后端逻辑，复用同一接口路径。

拆成三条可检查的契约：

1. **接入面 = 属性声明 + 方法实现**：core 的 `HARNESS_*` 表声明属性，harness 包实现槽方法；server/cli/web 只装配、只传语义参数，不写 harness 名分支、列表或默认值。
2. **API 同路径 + 显式上下文参数**：组件按自身上下文（`sessionId` / `projectId` / `harness`）传参区分后端逻辑，复用同一接口路径；不为单个 harness 开新路径。
3. **前端最大复用**：共享基元与状态派生单点；不新增 harness 专属组件或硬编码 harness 列表。

## 1. 现状评估摘要（证据）

### 1.0 基线复核（2026-12-16，2026-12-17 追加基线）

历史重写后 main 的基线是 `ed5c4e46d`（与重写前 `8c45c971` 基本等价：仅隐私脱敏 4 行文本与 sidecar 二进制差异；`8c45c971` 是备份分支 `backup/pre-squash-1216` 尖 `bc75f29d8` 往前 21 个提交的祖先）。`ed5c4e46d..be6fdfc22` 共 36 个提交、132 个文件改动，已按主题复核并吸收进本计划；`be6fdfc22..1645d3473` 另有 2 个提交（`d864f4141` 分享弹幕、`1645d3473` 全局设置统一草稿保存与进程注入配置化），`1645d3473..a91d6faba` 又有 4 个提交（`594f0365f` 通用接口限流与降级切面、`0e8d0da80` 请求切面链统一挂点、`009ebe938` 会话卡标题/图标单行省略、`a91d6faba` 恢复原生滚动锚定与懒渲染预取带），`a91d6faba..f56d26eb0` 又有 2 个提交（`8f3789e94` 全局设置拆成功能设置/系统设置两个独立页、`f56d26eb0` 抽离 HTML 导出自定义头分段组件），`f56d26eb0..461b83844` 又有 2 个提交（`57bba35a7` 实时画面入口角标与选择器共用事件驱动快照、`461b83844` 加载蒙版文字区/渐隐样式微调），基线推进到 `461b83844`：

| 主题 | 提交 | 对计划的影响 |
| --- | --- | --- |
| 启动生命周期与规则同步 | `e7ad49334`、`2733a13d6` | 新增 `daemon/startup-lifecycle.ts`（`runStartupLifecycle` / `UPGRADE_TASKS` / 默认用户级 skill），`start.ts` 与 `dev-entry.ts` 只调它；§1.8/§2.4/S3b1/验收改为「生命周期已收口、其余启动装配仍待合并」 |
| liveness 分账与可读位 | `8bc018d3d`、`cda2833c4`、`f729bfafb`、`823ecb078` | 新增 `weave-harness/src/shared/liveness.ts`（`LivenessMap`、`ABSENT_GRACE_MS`、`pidAliveOf`）；`combinedLivenessOf` 按 harness 并账 `readable` 并并入活 headless 实例；`claude-liveness.ts` 壳仍在；更新 §1.2/§2.4/S3b1/S3b2 |
| 弹窗统一模型与 pane/preview 修复 | `a8b311624`、`2a146f84b`、`0924a777d`、`42054ef5a`、`5a3fff15d`、`c6da1081a`、`81389798b`、`e98a66d8d` | 新增 `web/src/components/popup/**`（schema 3 记录、策略、布局、窗口、拖拽、chooser/panel/page），`pane-layout.ts` 迁入 `popup/core`、`pane-sync.ts` 删除；路由沿用 `/pane-frame` 与 `/preview-wall`；§1.7/§2.3/合并组改为复用 popup 共享模型 |
| 实时画面 / 桌面采集 | `92aaef23d`、`a7e1486d7`、`5c6f961e4`、`40cbefe4e`、`c9ffc6c30`、`523dab605`、`29a091993`、`21ab69879` | 新增 `ui/table.tsx`、`daemon/preview-targets-refresher.ts`、`runtime/screen/lifecycle.ts`，修改既有 `GlobalTasksOverview.tsx`、`daemon/routes/preview.ts`；sidecar 常驻可接管；Windows 直连 `windows-capture`；均无 harness 名分支，更新 §1.7/§1.8/S3b1 所有权 |
| 会话更新 / 未读 / 名称过滤 | `841fcbd9f`、`fd0100edc`、`28e51f8c8` | 改 `data-bus.ts`、`hooks-routes.ts`、`db.ts`、`repositories/sessions.ts` 与 web `App`/`ProjectList`/`SessionList`/`conv-model`/`session-status-store`/`session-status`/`use-conv-thread`/`api/sessions`；名称过滤在 `SessionList` + `TasksPanel`；更新 W/拆分组文件清单 |
| 市场 / 问题 / 分享 / 其他 | `9ac8896ff`、`28e178579`、`b5978d43b`、`f172cec7d`、`799128d5a`、`adac7e340`、`be6fdfc22` | 市场安装滑块返显、计划确认第 3 项改回车带反馈拒绝、弹幕本地偏移、分享访客面回归测试、僵尸 Host 清理、agy 运行态彩色图标（`HarnessIcon`/`index.css`/`harness-meta` 展示资产）；更新 §1.4/§2.3/M1b 展示资产说明 |
| 规则 / 人设 / 隐私 / init 托管块 | `111f7d4a4`、`748b363ac`、`ac891065e`、`76a5c3597` | 协调者人设两条、仓库本机信息清理、`CLAUDE.md` 托管块新增「产物落点」；规则与 skill 已同步，计划无新增泳道 |
| 基线后追加（`be6fdfc22..1645d3473`） | `d864f4141`、`1645d3473` | 分享弹幕面板/IndexedDB TTL；全局设置统一草稿保存 + 进程注入配置化（`daemon/process-inject.ts`、`daemon/mcp/process-inject.ts`、`res/process-inject/hook.cjs`、`web/ProcessInjectModal.tsx` 等）；触及 `start.ts`/`dev-entry.ts`/`startup-lifecycle.ts`/`server.ts`/`settings-statusline.ts`/`session-open.ts`/`settings.ts`/`db/paths.ts`/`App`/`ProjectList`/`SettingsModal`/`ShareView` 等，所有权不变（S3b1/S3a/S1/W/拆分组），新增文件无 harness 名分支 |
| 基线后追加（`1645d3473..a91d6faba`） | `594f0365f`、`0e8d0da80`、`009ebe938`、`a91d6faba` | 通用接口限流与降级切面（`daemon/rate-limit.ts`、`daemon/aspects.ts`；请求切面链 draining → apiLog → rateLimit → handleRequest，认证门仍在 handleRequest 内、WS upgrade 不在 HTTP 切面链；`danmaku-rate-limit.ts` 删除，弹幕发送两条路由登记限流表）；会话卡标题/状态图标单行省略、tooltip 跟随标题可选中；恢复原生滚动锚定与懒渲染预取带（`lib/conv-scroll.ts`、`SessionMessages`、`use-conv-thread`）；所有权不变（S1/S3b1/拆分组），新文件无 harness 名分支 |
| 基线后追加（`a91d6faba..f56d26eb0`） | `8f3789e94`、`f56d26eb0` | 全局设置拆成功能设置（`GlobalSettingsModal` 746 行，后抽离 `HtmlExportSection` 113 行）与系统设置（`SettingsModal` 1217 行）两个独立页，共用 `SettingsShared.tsx`（89 行）；`PUT /settings` 部分段合并；`App`/`ProjectList`/`api/settings.ts` 等同步；所有权：`SettingsModal`/`GlobalSettingsModal`/`SettingsShared`/`HtmlExportSection` 归拆分组，`api/settings.ts` 归 W，无 harness 分支 |
| 基线后追加（`f56d26eb0..461b83844`） | `57bba35a7`、`461b83844` | 实时画面入口角标与选择器共用事件驱动快照：`PreviewTargetsRefresher` 常驻 15s / 选择器打开 2s 快扫、新 SSE 客户端接入补上次快照；新增 `web/src/lib/preview-targets-store.ts`（79 行）同时喂角标与选择器；`AiAssistant`/`ProjectList` 角标、`LocalPreviewPicker`/`PreviewWall` 复用 store；`SessionMessages` 加载蒙版样式微调；所有权：`preview-targets-refresher.ts` 归 S3b1，`preview-targets-store.ts`/`LocalPreviewPicker`/`PreviewWall` 归合并组，`ProjectList`/`SessionMessages` 归拆分组，无 harness 分支 |

已核对的基线事实（`461b83844`）：`start.ts` 1291 行、`dev-entry.ts` 1264 行、`message-deliverer.ts` 3067 行、`claude-liveness.ts` 16 行、`startup-lifecycle.ts` 200 行、`daemon/server.ts` 1081 行、`daemon/settings.ts` 1171 行、`daemon/liveness.ts` 144 行、`weave-harness/src/shared/liveness.ts` 80 行；`components/ui/` 22 个基元（含新增 `table.tsx`）；非测试代码 `fixed inset-0` 48 文件/59 处、`createPortal` 50 文件/109 处、`@/lib/api` 130 文件（含子路径 131）、TanStack Query 23 文件；`ui/button` 仅 1 个文件引用、113 个文件裸写 `<button>`、`ui/card` 5 个文件。新增/修改的 `popup/**`、`GlobalTasksOverview.tsx`、`startup-lifecycle.ts`、`preview-targets-refresher.ts`、`routes/preview.ts`、`runtime/screen/lifecycle.ts`、`web/src/lib/preview-targets-store.ts` 均无 harness 名分支。

### 1.1 骨架已成型

- 24 槽能力面：`packages/weave-harness/src/driver.ts` 的 `HarnessCapability`（init / events / assets / resume / detect / plugins / pluginState / messaging / questions / capture / statusline / logs / config / edits / images / promptOrigins / narration / commands / provision / liveness / rewind / activity / usage / widgets）。
- 名单单源：`packages/weave-core/src/harness.ts` 的 `HARNESS_NAMES` + 11 张按 harness 分键的表（9 张 `HARNESS_*` + `INJECTABLE_EVENTS` + `TITLE_EFFECTIVE_EVENTS`；其中 10 张 `satisfies`，`HARNESS_SHELL_DISCARD_GRACE_MS` 为类型注解 `Record`）；`registry-wiring.ts` 的 `HARNESS_DRIVERS satisfies Record<Harness, HarnessDriver>`。
- 装配面：`packages/weave-server/src/surfaces.ts` 统一取面；`/capabilities`、`/messaging/capabilities`、`/extensions/capabilities`、`/harness-setup-steps` 等矩阵接口已派生。
- web 能力谓词单点：`web/src/lib/install-capabilities.ts`（但内含 claude/codex 键与回落，见 1.4）；会话状态单点：`web/src/components/tasks/session-status-store.tsx`。

### 1.2 差距 A：server/cli 仍有 harness 名分支与硬编码

| 位置 | 现状 | 目标归属 |
| --- | --- | --- |
| `daemon/narration-watcher.ts:104` | `harness === 'claude'` 选 `turnAwareParser()` | narration 槽（解析器选择归面） |
| `daemon/session-open.ts:116,117,124` | `isClaude` 注入 `CLAUDE_CODE_*` 三个 env；`ensureClaudeTuiFullscreen()` | resume / launch 面 |
| `daemon/session-open.ts:319,333-335` | `claudePidsOfSession`；`ensureClaudeTuiFullscreen()` 直接改写 `CLAUDE_ASSETS.userConfigFile` | liveness / config 面 |
| `daemon/session-probe.ts:2-18,145,188` | 顶部直接 import claude/codex/agy 专属解析函数；`interruptMarkerOf` 只跑 claude + codex；`source === 'antigravity'` 档位兜底 | harness 转录探测面（补齐 antigravity 中断标记） |
| `daemon/start.ts:345`、`dev-entry.ts:321` | `resumeSpec: harnesses.get('claude')?.resume` | registry 装配（按面枚举） |
| `daemon/start.ts:455`、`dev-entry.ts:458` | `narrationSurfaceFor(isHarness(harness) ? harness : 'claude')` | 缺省禁止（上下文派生或 400） |
| `daemon/start.ts:153,738` | `claudeJobsStamp()` 直接扫 `~/.claude/jobs` | activity 槽 / 文件面 |
| `hooks/resume-runner.ts:42,68,71` | `claudeBin`、默认 `CLAUDE_RESUME` | resume 槽 |
| `install/global-config.ts:76,83,154,159,280,308,496` | 硬编码 claude/codex 个人 skill/插件聚合；antigravity 未读；多处默认参数 | assets / plugin 面统一枚举 |
| `install/global-file-assets.ts:28-45,67-68` | `CLAUDE_DIRS/FILES`、`CODEX_DIRS/FILES` 常量 | core `HARNESS_DIRS` + 面 |
| `install/settings-mcp.ts:21,59` | `CLAUDE_ASSETS.mcpEnableRead/Write` | config / assets 面 |
| `install/mcp-rows.ts:53` | 内置标记只认 `row.harness === 'claude'` | 面派生 |
| `install/installer.ts:78,102,134,156,180,186,207` | 函数参数默认 `agent: InstallAgent = 'claude'`；`assetSurfaceFor('claude')` 硬编码写/删/读 MCP | 请求上下文 harness |
| `install/updates.ts:361,398-440` | `spec.dirs.claude?.project`；硬编码 `codexServers` 与 `agent: 'codex'` | 面派生 |
| `install/plugin-templates.ts:74`、`install/scanner.ts:13-14` | `assetSurfaceFor('claude')`、`pluginSurfaceFor('claude')` | 请求上下文 harness |
| `install/apply-update.ts:57` | `agent ?? 'claude'` | 显式上下文 |
| `install/codex-toml.ts` | 已是薄包装：从 `@weavecode/harness` re-export，仅保留 `codexConfigFile()` 默认路径与转调；引用点 `routes/market.ts:32`（`:114` 是 `CodexTomlCorruptError` catch 分支）、`src/index.ts:156-158`、`install/updates.ts:15`；测试 `install/__tests__/codex-toml.test.ts:25` | C0 预迁移引用点，S2 删除包装并同步测试 |
| `daemon/project-harnesses.ts:23,28,132` | 缺 `.weave/config.yaml` 时回落 `[HARNESS_KEYS[0]!]`（claude） | 老项目回落首个并带 `inferred`；其余显式派生或 400 |
| `runtime/screen/discover.ts:8,109` | 直接 import `claudeLiveInstances` 并在 `rootPids` 使用 | liveness `instances` 面 |
| `install/init-files.ts:174,231` | `runtime.harnesses` 为空回落 `[HARNESS_KEYS[0]!]` | 由项目已接入 harness 派生或 400 |
| `packages/weave-cli/src/commands/status.ts:120`、`i18n/dict/{en,zh}.ts` | `HARNESS_KEYS[0]` 当完整项目表面/默认文案 | 按检测/已接入 harness 派生 |
| `statusline/manager.ts:45-53` | `surfaceFor()` 回落注册序首个 statusline 面（现网 claude） | 显式 harness 上下文 |
| `watch/watch-service.ts:332` | `agent: ... ?? 'claude'` | 显式上下文 |
| `daemon/routes/market.ts:90,231,468,544,563,579,615,669,716,732,740,1163` | `agent ?? 'claude'`；`:231` legacy `harness === 'claude' && deps.pluginSurface`；`:468` `pluginSurfaceOf('claude')`；`:1163` 更新传 `agent: body.agent` | 显式 harness 上下文，禁止默认 |
| `daemon/routes/market.ts:1049` | `PUT /projects/:id/mcp/enable` 无 harness 参数，claude-only | 请求带 harness（或由项目上下文派生） |
| `daemon/routes/search.ts:277` | 按路径含 `/.claude/` 推断 source | 事件/会话上下文 |
| `daemon/routes/visualizations.ts:30-32` | 白名单根硬编码 `HARNESS_DIRS.codex/claude` | 枚举 `HARNESS_DIRS` |
| `daemon/routes/widgets.ts:36,40` | `/widgets/fragment?project=<projectPath>` 用原始路径参数 | 改 `projectId`（保留兼容期） |
| `daemon/share-routes.ts:300` | 缺省回落 `HARNESS_LIFECYCLE.claude`（`:335` 的 `narrationSurfaceFor(src)` 按已判 harness 取面，不属回落） | 缺省禁止 |
| `daemon/mcp/projects.ts:56,70,85,156,212` | MCP 工具 `inputSchema` 的 JSON Schema `enum: ['claude','codex']`（漏 antigravity）；`:212` 字段名 `agent` | 从 `HARNESS_NAMES` 派生、字段统一 `harness` |
| `hooks/toolkit.ts:128,188,203,464,476,555,571,649,678,713,747` | `detectClaudeVersion()` spawn `claude --version`；`pack.targets.includes('claude')` / `isCcPluginPack`；`pluginSurfaceFor('claude')` | plugin 面 / 能力位 |
| `hooks/toolkit-scan.ts:55,67` | `CC_MANIFEST_DIR = '.claude-plugin'`、`DEFAULT_TARGETS = ['claude']` | plugin 面 |
| `hooks/extension-engine.ts:366` | 外发事件 `source: 'claude'` | 显式来源 |
| `hooks/mirror.ts:98` | 缺省 `'claude'` | 缺省禁止 |
| `watch/classifier.ts:5-6,18-36,56` | `CLAUDE_DIR` / `CODEX_DIR` 路径规则；`.agents/skills/`（`:20`）与 `${CODEX_DIR}/prompts/`（`:27`）；缺省 `'claude'`（`:56`） | `HARNESS_DIRS` 表驱动 |
| `daemon/liveness.ts:77-95,102-129`、`daemon/claude-liveness.ts` | 合并图已返回带 `readable`/`unreadableHarnesses` 的 `LivenessMap` 并并入活 headless 实例；`claude-liveness.ts` 仍是 16 行 re-export 壳，11 个非测试 server 文件从它 import（另有 4 个测试文件；见 §3.2 S3b1/S3b2） | 统一走 surfaces / registry；`shared/liveness.ts` 已是 harness 无关共享实现 |
| `hooks/message-deliverer.ts:22,426,1230,1269,2563-2564` | 从 `claude-liveness` import `pidAliveOf`；`INTERRUPT_KEYS` 缺省 claude 口径且 `interruptKeysOf` 回落它；`CLAUDE_PID`、`claudePidsOfSession` | liveness / pane / 中断键面 |
| `rpg/provisioning.ts:204,631,811-816` | 直接拼 `HARNESS_DIRS.claude.projectDir`（角色目录与 skill 目录） | provision / asset 面或 core 表驱动 |
| `packages/weave-cli/src/init/provision.ts:103,128-131` | `if (h !== 'antigravity') return;`；`TRUST_PREWRITE` 硬编码 claude/codex | provision / 表驱动 |
| `packages/weave-cli/src/init/executor.ts:38,124-126` | `DEFAULT_HARNESSES = ['claude']`；instruction 映射硬编码 claude/codex/antigravity | core 表驱动 |
| `packages/weave-cli/src/commands/init.ts:69` | 默认回落 `['claude']` | 显式/派生 |

基线后新增的 `daemon/startup-lifecycle.ts`、`daemon/preview-targets-refresher.ts`、`daemon/routes/preview.ts`、`runtime/screen/lifecycle.ts`、`weave-harness/src/shared/liveness.ts`、`web/src/components/popup/**` 均无 harness 名分支（`shared/liveness.ts` 的 `ABSENT_GRACE_MS` 在 harness 包内按 `Harness` 分账，属合法实现）。

### 1.3 差距 B：知识分散在四处

- core：`HARNESS_*` 表（属性声明）。
- harness：24 槽实现 + 3 个非槽面（`titles` / `memorySink` / `authProbe`）。
- server：`surfaces.ts` 装配 + 上述残留硬编码。
- web 镜像：`web/src/lib/harness-meta.tsx`（`HARNESS_UI`、`HARNESS_ORDER`、`dotDir`，新增 agy `runningIcon` 彩色标记展示资产）、`web/src/components/tasks/lifecycle.ts`（镜像 `HARNESS_LIFECYCLE` / `HARNESS_COMPACTION` / `HARNESS_SESSION_CONTROL`，注释「改那边同步这里」）。现有 `lifecycle-mirror.test.ts` 只覆盖 lifecycle 三表与 `dotDir`，不覆盖 `HARNESS_UI` 图标/动效字段（`HarnessIcon.tsx` 读 `HARNESS_UI` 展示表，`index.css` 承载 `harness-run-*`/`harness-shutter` 动效）。
- `web/src/lib/api/statusline.ts` 是**服务端 statusline 配置类型镜像**（`statusline/config.ts`），不是 harness 元数据镜像，不随 M1b 删除。

### 1.4 差距 C：静默回落 `claude`

server 侧见 1.2 的 `agent ?? 'claude'` / 缺省 `'claude'` / 首 harness 回落；web 侧 `agent ?? 'claude'`、`row.harness ?? 'claude'`、默认 `harness: 'claude'` 散落于：

- `CategoryDetail.tsx:166,255,337,341,531,542,544,614,624,638`（含 `runtimeTab === 'claude'/'codex'` 分支）、`MarketModal.tsx:1664,1699,1954,2135`（含 `['claude','codex']` 列表）、`ToolkitSection.tsx:168,254`、`HooksPanel.tsx:322,1034`（另 `:231,237` 用 `CLAUDE_HOOK_EVENTS`）、`StatuslinePanel.tsx:384`、`InitHarnessDialog.tsx:36`、`TasksPanel.tsx:853,937`、`FileAssetTree.tsx:184`、`SkillGrid.tsx:151,561,741`、`McpGrid.tsx:77`；
- `LifecycleMindmap.tsx:163,1015`、`tasks/SessionChainPanel.tsx:68`、`config/HarnessConfigPanel.tsx:112`（`configHarnesses?.[0] ?? HARNESS_ORDER[0]` 首 harness 回落）、`tasks/SessionShuttlePicker.tsx:651`（`as 'claude' | 'codex' | null` 硬编码列表）；
- `lib/api/hooks.ts:36,190,194-204`（`CLAUDE_HOOK_EVENTS = HARNESS_EVENTS.claude`、`INJECTABLE_HOOK_EVENTS` 硬编码并作缺省回落）；
- `hooks/use-asset-mutations.ts:90,124,229`；
- `lib/install-capabilities.ts:48-58,70`（`UNSUPPORTED_REASON` 以 claude/codex 为键；未加载 capabilities 时按 `HARNESS_ORDER` 合成全放行面）；
- `config/ConfigSetupSteps.tsx:53,145`（`BIN_OF = { antigravity: 'agy' }` 硬编码 harness→bin）、`share/ShareView.tsx:1089`（`HARNESS_LIFECYCLE.claude!` 硬编码 claude 生命周期）。
- 基线后新增的 `tasks/GlobalTasksOverview.tsx`、`components/popup/**` 无 harness 名回落；`tasks/HarnessIcon.tsx` 只读 `HARNESS_UI` 展示表。

### 1.5 差距 D：槽覆盖不均

claude 21 槽、codex 20 槽、antigravity 13 槽（缺 questions / rewind / edits / images / promptOrigins / usage / widgets / plugins / pluginState / provision 等）。「不支持也是面」本身正确，但派生矩阵与原因字段必须如实，不能摆空壳（`unsupportedReasons` 目前仅 `MessagingSurface` 有；其余槽的置灰原因归能力矩阵/对应面字段）。

### 1.6 API 接口与组件级上下文

- **同一语义三个字段名**：`harness`（config / capture / new-session）、`agent`（install / uninstall / mcp / builtin）、`runtime`（plugins / state / uninstall）。
- **缺请求级 harness 上下文**：`PUT /projects/:id/mcp/enable`、`/statusline/global`、`/global-file-assets`、`/projects/:id/skills/global`；`/projects/:id/statusline` 已按 `projectHarnessIds(project.path)` 派生（`settings-statusline.ts:318,327,352`），缺口在 `/statusline/global` 与多 harness 项目下的歧义。
- **用原始路径替代实体 id**：`/assets?path=<projectPath>`（`web/src/lib/api/projects.ts:362`）、`/visualizations/fragment?path=`、`/widgets/fragment?project=` 属项目路径参数，应收敛到实体 id；`/global-file?path=`（home 下相对路径）与 `/fs/children?path=`（任意目录浏览）不是项目路径，保留路径或改传显式 root/harness 上下文，不承诺替换为实体 id。
- **静默默认**：`agent ?? 'claude'`、`runtime` 缺省、缺配置回落首 harness。
- **枚举漏项**：MCP 工具 schema `enum: ['claude','codex']`。
- **路径推断**：`/search` 按路径认 harness；`/visualizations` 白名单硬编码。
- **好的既有模式**：`/sessions/:id/*`、`/projects/:id/*` 路径参数 + 能力矩阵派生；`/harness-config/*?harness=`；`/harness-setup-steps?harness=`。

### 1.7 前端组件化与复用

- `web/src/components/ui/` 有 22 个组件文件（anchor-popover / assistant-markdown / badge / block-header / button / card / combobox / copy-button / diff-rows / enum-slider / enum-slider-core / field-hint / input / mermaid-block / number-stepper / path-links / path-rich-card / skeleton / status-pill / switch / table / tooltip）；`ConfirmDialog` 在 `web/src/components/ConfirmDialog.tsx`，不在 `ui/`。
- **缺共享弹层基元**：非测试代码 48 个文件 / 59 处 `fixed inset-0`、50 个文件 / 109 处 `createPortal`；已有 `AnchorPopover` / `ConfirmDialog` / `Table` 等共享基元，缺的是通用 `Dialog` / `Overlay`。
- **基元采用率低**：`ui/button` 仅 1 个文件引用，113 个文件裸写 `<button>`；`ui/card` 仅 5 个文件。
- **巨型组件**：≥800 行源码共 25 个（完整清单与拆分口径见 §2.5），其中 `SessionMessages` 3794 行、`MarketModal` 2189、`FileBrowserModal` 2175、`ConfigSetupSteps` 2142、`OrchestrationCanvas` 1992、`ProjectList` 1989、`App` 1921、`SettingsModal` 1217、`FilePicker` 1642、`StatuslinePanel` 1524、`TasksPanel` 1482、`LifecycleMindmap` 1477、`SessionList` 1413、`conv-model.ts` 1387、`ShareView` 1376、`activity-panel` 1333、`HooksPanel` 1232、`pet/main.ts` 1197、`lib/conv-image.ts` 1113、`use-conv-thread.ts` 1013、`DirectoryPickerModal` 943、`RpgView` 874、`HarnessConfigPanel` 856、`SideQuestionDialog` 807、`SkillGrid` 807（`OrchestrationCanvas`/`FilePicker`/`TasksPanel`/`activity-panel`/`SessionList`/`conv-model`/`use-conv-thread`/`SideQuestionDialog` 在 `components/tasks/`，`ConfigSetupSteps`/`HarnessConfigPanel` 在 `components/config/`，`ShareView` 在 `components/share/ShareView.tsx`）。新增/修改的相关组件 `PopupWindowPage` 439、`ScreenPane` 429、`PreviewWall` 380、`TerminalPanes` 371、`GlobalTasksOverview` 320（修改既有文件）、`ConversationPane` 239 不属巨型组件。
- **重复脚手架**：picker 七套（SessionShuttlePicker / OrchestrationSessionPicker / TerminalPicker / WatchPicker / FilePicker / RewindPicker / HarnessPicker）；文件浏览四套（FileBrowserModal / FileColumnsBrowser / DirectoryPickerModal / FilePicker）；预览四套（LocalPreviewPicker / RemotePreviewPicker / PreviewWall / ScreenPane），另有已落地的共享弹窗模型 `popup/core/*`、`PopupWindowChooser`、`PopupWindowPage`、`PopupWindowsPanel`、`PaneLayoutGrid`、`usePaneDrag`（`pane-layout.ts` 已从 `tasks/term-panes` 迁入 `popup/core`，`pane-sync.ts` 已删除）。
- **服务端状态获取不统一**：130 个文件 import `@/lib/api`（含子路径 131），23 个文件用 TanStack Query，其余大量 `useState + useEffect + api.*`（TasksPanel 23 个 effect、App 21、FileBrowserModal 20、SessionMessages 16、FilePicker 14、activity-panel/SessionList/ShareView/MarketModal 各 9、PopupWindowPage/AiAssistant 各 8）。

### 1.8 后端组件化与复用

- `daemon/start.ts`（1291 行）与 `daemon/dev-entry.ts`（1264 行）的启动生命周期已收口到 `daemon/startup-lifecycle.ts`（200 行，`runStartupLifecycle` / `UPGRADE_TASKS` / 默认用户级 skill）；其余启动装配仍两处重复（resumeSpec、narration、`setLiveInstanceSource`、`PreviewTargetsRefresher`、`wireDaemonPeriodics`、`startLaunchAutostart`、`wireHookFilePipeline` 等）。
- **后端超大文件**（≥500 行源码共 49 个，其中 ≥800 行 20 个；下表含 500–799 行拆分项，完整清单与拆分口径见 §2.5）：`message-deliverer.ts` 3067、`driver.ts` 2049、`daemon/routes/projects.ts` 1447、`rpg/routes.ts` 1431、`daemon/project-files.ts` 1305、`start.ts` 1291、`dev-entry.ts` 1264、`daemon/routes/market.ts` 1209、`hooks/orchestration-engine.ts` 1183、`db/db.ts` 1084、`daemon/routes/session-insights.ts` 1075、`daemon/server.ts` 1081、`daemon/config-routes.ts` 1063、`daemon/hooks-routes.ts` 1039、`daemon/settings.ts` 1171、`rpg/provisioning.ts` 959、`claude/statusline/generator.ts` 891、`daemon/opener/wezterm-mux.ts` 833、`hooks/inbox-worker.ts` 820、`hooks/toolkit.ts` 816、`hooks/notify-channels.ts` 790、`hooks/dispatcher.ts` 749、`hooks/plugin-loader.ts` 744。
- `hooks/message-deliverer.ts` 3067 行，投递裁决、键序、回执、重发、队列、CLAUDE_PID 等混在一类。
- `daemon/claude-liveness.ts` 只是 16 行 re-export 壳，11 个非测试 server 文件从它 import（另有 4 个测试文件；见 §3.2 S3b1/S3b2）；`weave-harness/src/shared/liveness.ts` 已收口 `LivenessMap`/`pidAliveOf` 三态合成与按 harness 分账的 `ABSENT_GRACE_MS`，`daemon/liveness.ts`（144 行）的 `combinedLivenessOf` 已按 harness 并账 `readable`/`unreadableHarnesses` 并并入活 headless 实例。
- `install/global-config.ts` 的 skill/plugin 聚合按 claude/codex 硬编码分支。
- `install/codex-toml.ts` 是 server 里的薄包装（实现已在 harness codex）；`market/install-link.ts` 同样是薄委托 re-export（原语已上迁 `weave-harness/src/shared/install-link.ts`），不属 harness 分支，S2 可顺手删包装并迁移引用点。
- `rpg/provisioning.ts:204,631,811-816` 直接拼 `HARNESS_DIRS.claude.projectDir` / 硬编码 `.claude` 出厂路径，未走 provision/asset 面。
- `surfaces.ts` 用模块级 registry，装配面已收口但尚未吸收 1.2 的残留。
- 基线后新增的 `daemon/startup-lifecycle.ts`（200 行）、`daemon/preview-targets-refresher.ts`（128 行）、`daemon/routes/preview.ts`（43 行，修改既有文件）、`runtime/screen/lifecycle.ts`（43 行）、`daemon/aspects.ts`（64 行）、`daemon/rate-limit.ts`（148 行）、`web/src/lib/preview-targets-store.ts`（79 行）均为 harness 无关共享实现，无 harness 名分支；请求切面链已统一为 draining → apiLog → rateLimit → handleRequest，认证门仍在 handleRequest 内、WS upgrade 不在 HTTP 切面链。
- 共享路径 `db/paths.ts:253` 的 `claude-init-probe.json` 是 claude 专属账面文件名，但属缓存文件名而非 harness 分支，本轮记入「其他/不改」，不在收敛范围。

## 2. 目标契约

### 2.1 接入面边界（铁律）

- **core**：只放纯类型与 `HARNESS_*` / 按 harness 分键的表（属性声明、词表、路径、生命周期、会话控制）。
- **harness**：只放槽接口实现与 harness 专属格式/路径/键形；harness 专属格式/路径/键形不得写进 server/cli/web，落 `weave-harness/src/<harness>/`。新 harness = `HARNESS_NAMES` 加一项 + 填 11 张按 harness 分键的表（9 张 `HARNESS_*` + `INJECTABLE_EVENTS` + `TITLE_EFFECTIVE_EVENTS`；10 张 `satisfies` + `HARNESS_SHELL_DISCARD_GRACE_MS` 为 `Record`）+ `HARNESS_DRIVERS` + `HARNESS_INSTALL` + `HARNESS_INIT_FILES` + CLI `HARNESS_INIT_TEMPLATES` + 实现 driver 槽。
- **server/cli/web**：只做装配编排与语义参数传递；**禁止** `harness === 'claude'` / `!== 'claude'` 分支、`['claude','codex']` 列表、`?? 'claude'` 默认、按 harness 名开新路径。
- 缺上下文时：由 `sessionId` / `projectId` 查库派生；派生不出 → 400 并说明，不猜（`/new-session` 无可用可启动 → 501）。**缺省由项目已接入 harness 派生（如 `/new-session` 取首个可启动），不回落 `claude`**；无 `.weave/config.yaml` 的老项目由 `projectHarnesses` 回落注册表首个（当前 claude，带 `inferred`）属存量兼容。
- 「不支持也是面」：messaging 槽必须注册，面内不支持通道置 null 并由 `MessagingSurface.unsupportedReasons` 按 `MessagingChannel` 键给原因（字段当前在 MessagingSurface，但被 `pathRefs` / `watch` / `prompt` / `inject` / `sideQuestion` 复用；迁移目标再拆到对应面）；其余槽的置灰原因归能力矩阵/对应面字段，不得摆空壳；前端按能力矩阵渲染，不按 harness 名判。

### 2.2 API 上下文契约

- **同一路径 + 显式上下文参数**：实体维度用路径参数（`/sessions/:id/*`、`/projects/:id/*`）；harness 维度用 `?harness=` 或 body 的 `harness` 字段（与既有 `/harness-config/*?harness=` 一致）。
- **字段名统一 `harness`**：存量 `agent` / `runtime` 保留兼容读（归一为 `harness`），新接口不得再新增别名；兼容期覆盖 P0/P1，**P2 清理 lane 删除旧名**。
- **harness 必填或可派生**：不可缺省，不做静默默认；错误语义沿用 `/new-session` 口径：非法值 400、未接入 409、已接入但起不了 501（无 `.weave/config.yaml` 的老项目回落注册表首个、带 `inferred` 属存量兼容）。
- **实体 id 优先**：组件传 `projectId` / `sessionId`，服务端查库得路径；项目路径参数（`/assets?path=`、`/visualizations/fragment?path=`、`/widgets/fragment?project=`）按此收敛，保留兼容期，P2 清理；`/global-file?path=`（home 下相对路径）与 `/fs/children?path=`（任意目录浏览）不是项目路径，保留路径或改传显式 root/harness 上下文。
- **枚举从单源派生**：MCP 工具 schema、zod/JSON Schema 校验、矩阵接口的 harness 枚举一律取 `HARNESS_NAMES`（或 `isHarness`）。
- **能力/原因随响应下发**：前端不靠 harness 名分叉，靠能力位与原因字段。

### 2.3 前端组件复用

- 新控件先查 `components/ui/`（22 个基元，含 `table.tsx`；`ConfirmDialog` 在 `components/ConfirmDialog.tsx`）；弹层/对话框统一基元（已有 `AnchorPopover` 管贴按钮弹层，P1 新增 `Dialog` / `Overlay` 管模态，当前存量弹层为待迁移债），不再各自 `fixed inset-0` + `createPortal`。
- 弹窗/分屏/拖拽复用已落地的共享模型 `components/popup/core/*` 与 `PopupWindowPage` / `PopupWindowChooser` / `PopupWindowsPanel` / `PaneLayoutGrid` / `usePaneDrag`，不另起窗口记录、布局或拖拽实现；`pane-layout.ts` 唯一实现在 `popup/core`。
- 不新增 harness 专属组件、硬编码 harness 列表或默认值。
- 镜像表（`harness-meta.tsx` / `lifecycle.ts`）是**存量债**：过渡期改 core 表必须同步并跑 `lifecycle-mirror.test.ts`（覆盖 lifecycle 三表 + `dotDir`）；收敛目标 = 服务端派生 descriptor（P1-1），图标/动效/配色保留为 web 展示资产（含 agy `runningIcon` 与 `index.css` 动效）。
- 服务端状态统一走 TanStack Query + SSE 失效；组件内 `useState + useEffect` 只留 UI 态。迁移按文件所有权：W 独占清单内文件归 W；其余组件在拆分组/合并组拆分时一并迁移，避免同文件双写；新增 `useEffect` 内调 API 为违规。
- 巨型组件按职责拆（口径与清单见 §2.5：≥800 行必须拆分或登记豁免）；picker / 文件浏览 / 预览脚手架合并为共享组件，合并时复用 `ui/table.tsx` 与 popup 共享模型。

### 2.4 后端复用

- daemon 启动生命周期已收口到 `daemon/startup-lifecycle.ts`（`runStartupLifecycle` / `UPGRADE_TASKS`）；剩余启动装配（resumeSpec、narration、`setLiveInstanceSource`、`PreviewTargetsRefresher`、periodics、autostart、hook pipeline 等）仍合并为一份，`start.ts` / `dev-entry.ts` 共用。
- `MessageDeliverer` 按通道/职责拆分，保持唯一裁决单点。
- harness 专属模块移回 `weave-harness/src/<harness>/`；server 只留装配；`rpg/provisioning.ts` 的 claude 目录拼法归 provision/asset 面。
- 全局 skill/plugin/文件资产聚合按槽枚举，不按 claude/codex 分支。
- 判活统一走 `shared/liveness.ts` + `combinedLivenessOf`（含 `readable` 并账与活 headless 实例），`claude-liveness.ts` 壳删除、import 点迁移。

### 2.5 超大文件拆分与组件化复用

**口径**：源码文件（不含测试、i18n 字典、生成物）≥500 行纳入盘点，≥800 行必须拆分或给出书面豁免；被本次收敛 lane 改到的 500–799 行文件在改动时顺手拆出纯逻辑/子组件，未改到的留后续，不阻塞本次收敛。拆分目标是职责边界与复用，不为行数而拆；只有真正重复的决策/格式/键序才抽共享实现，保持唯一裁决单点。

**豁免**：i18n 字典（如 `i18n/dict/tasks.ts` 1655、`app.ts` 801）、生成物（`claude/settings-catalog.generated.ts` 715）可登记豁免理由；其余 ≥800 行文件不得默认跳过。`driver.ts` 已按槽域拆到 `driver/*.ts`（`driver.ts` 保留能力清单/驱动/注册表与 re-export，2026-12-17）；`pet/main.ts` 已按功能域拆分（host/data/aggregate/bubbles/window/controls/menu/stage/transition + main 装配，2026-12-17）；`packages/weave-core/src/harness.ts`（603 行，未达 800 阈值）是 `HARNESS_*` 表唯一事实源，**C0 登记豁免**：按 harness 分键的表集中声明才能一眼校验 `satisfies` 完整性，不按表域拆文件。

**前端（≥800 行 25 个，首轮拆分组清单）**：

| 文件 | 行数 | 拆分方向 |
| --- | --- | --- |
| `tasks/SessionMessages.tsx` | 3794 | 气泡/消息项/输入区/附件/渲染块/滚动与状态钩子拆子组件与 `lib` 纯函数；服务端状态迁 TanStack Query |
| `MarketModal.tsx` | 2189 | 市场列表/详情/安装/筛选拆子组件；安装态与 API 调用抽 hook |
| `FileBrowserModal.tsx` | 2175 | 文件浏览脚手架并入合并组共享实现；列表/预览/操作栏拆子组件，20 个 effect 收敛 |
| `config/ConfigSetupSteps.tsx` | 2142 | 各步骤拆独立组件；`BIN_OF` 等硬编码归能力面/descriptor |
| `tasks/OrchestrationCanvas.tsx` | 1992 | 画布/节点/连线/表单/校验拆文件；draft 与纯函数抽 `lib` |
| `ProjectList.tsx` | 1989 | 项目卡/列表/菜单/弹窗拆子组件；复用统一卡片组件 |
| `App.tsx` | 1921 | 路由壳/布局/全局弹窗/初始化拆文件；只留装配 |
| `SettingsModal.tsx` | 1217 | 各设置分区拆子组件；草稿保存逻辑抽 hook |
| `tasks/FilePicker.tsx` | 1642 | 并入合并组共享 picker/文件浏览；选择器逻辑与视图分离 |
| `StatuslinePanel.tsx` | 1524 | 配置/预览/块列表拆子组件；去默认走 W |
| `tasks/TasksPanel.tsx` | 1482 | 任务列表/筛选/详情/操作拆子组件；23 个 effect 迁 TanStack Query |
| `LifecycleMindmap.tsx` | 1477 | 图布局/节点/边/交互拆文件；数据派生抽纯函数 |
| `tasks/SessionList.tsx` | 1413 | 会话行/分组/筛选/操作拆子组件；复用共享状态派生 |
| `tasks/conv-model.ts` | 1387 | 按消息模型/事件归并/展示派生拆模块，纯函数可单测 |
| `share/ShareView.tsx` | 1376 | 分享视图/弹幕/控制条拆子组件；生命周期走 descriptor |
| `tasks/activity-panel.tsx` | 1333 | 分组/行/详情/动画拆子组件；活动数据 hook 独立 |
| `HooksPanel.tsx` | 1232 | 规则列表/编辑/事件选择拆子组件；事件词表走能力面 |
| `pet/main.ts` | 1197 | 已按功能域拆分：host/data/aggregate/bubbles/window/controls/menu/stage/transition + main 装配 |
| `lib/conv-image.ts` | 1113 | 图片解析/布局/渲染拆模块，纯函数可单测 |
| `tasks/use-conv-thread.ts` | 1013 | 按查询/合并/滚动/订阅拆 hooks |
| `DirectoryPickerModal.tsx` | 943 | 并入合并组共享文件浏览，删除重复目录选择脚手架 |
| `rpg/RpgView.tsx` | 874 | 场景/面板/状态拆子组件；展示资产与逻辑分离 |
| `config/HarnessConfigPanel.tsx` | 856 | 配置表单/字段行/保存拆子组件；去首 harness 回落走 W |
| `tasks/SideQuestionDialog.tsx` | 807 | 对话框/消息流/输入拆子组件；弹层迁 U2 基元 |
| `SkillGrid.tsx` | 807 | 网格/卡片/筛选拆子组件；去默认走 W |

**前端 500–799 行盘点（不强制本次全拆，被改到时顺手拆）**：`GlobalSettingsModal` 746（拆分组）、`SessionShuttlePicker` 787（W 顺带）、`use-draft-editor` 756、`session-status-store` 746、`DashboardOverview` 734、`ConfigValueRow` 731、`CommandPalette` 705、`LaunchMenu` 671、`draft-editor` 670、`ExtensionBindingsPanel` 668、`CategoryDetail` 656（W 顺带）、`FederationSection` 646、`SkillDetailDrawer` 644、`SessionChainPanel` 611（W 顺带）、`QuestionAnswer` 571（U2 迁移弹层时顺手拆）、`AiAssistant` 575（U2 迁移弹层时顺手拆）、`orchestration-canvas-nodes` 553、`ToolkitSection` 546（W 顺带）、`api/sessions.ts` 545、`PixelScene` 544、`conv-widgets` 525、`FileAssetTree` 505（W 顺带）。

**后端（≥800 行 20 个；B1/B2 拆分清单含 500–799 行顺带项）**：

- **已在阶段 1 泳道内顺带拆**：`hooks/message-deliverer.ts`（3067，S3b2 按通道/职责拆，保持唯一裁决单点）、`driver.ts`（2049，已按槽域拆到 `driver/*.ts`，保留能力清单/驱动/注册表与 re-export）、`daemon/routes/market.ts`（1209，S1）、`hooks/orchestration-engine.ts`（1183，S3b1）、`daemon/server.ts`（1081，S3b1）、`daemon/hooks-routes.ts`（1039，S3b1）、`rpg/provisioning.ts`（959，S3b1）、`claude/statusline/generator.ts`（891，H-claude）、`hooks/toolkit.ts`（816，S2）、`daemon/start.ts`（1291，S3b1 启动装配合并时拆）、`daemon/dev-entry.ts`（1264，S3b1 启动装配合并时拆）。
- **B1 后端路由/基础设施拆分组（I1 后，与阶段 3 web lane 并行）**：`daemon/routes/projects.ts` 1447、`rpg/routes.ts` 1431、`daemon/project-files.ts` 1305、`daemon/routes/session-insights.ts` 1075、`daemon/config-routes.ts` 1063、`daemon/settings.ts` 1171、`daemon/opener/wezterm-mux.ts` 833、`daemon/backup.ts` 653、`daemon/clipboard-transfer.ts` 634、`daemon/metrics-sampler.ts` 632、`daemon/federation-routes.ts` 617、`daemon/routes/notify-channels.ts` 562、`daemon/opener/backend-wezterm.ts` 560、`launch/core.ts` 605、`daemon/ai-routes.ts` 539、`daemon/routes/orchestration.ts` 523、`daemon/worktree.ts` 511、`daemon/mcp/sessions.ts` 502、`runtime/supervisor.ts` 516、`runtime/screen/desktop-capture.ts` 543。按路由/服务/探测/存储职责拆文件，路由只留装配与参数校验。
- **B2 hooks/DB/仓储拆分组（I1 后，与 B1 并行）**：`db/db.ts` 1084（schema/migrations/恢复拆模块）、`repositories/sessions.ts` 696、`repositories/orchestrations.ts` 581、`hooks/inbox-worker.ts` 820、`hooks/notify-channels.ts` 790（按通道拆）、`hooks/dispatcher.ts` 749、`hooks/plugin-loader.ts` 744、`hooks/delivery/rewind.ts` 612、`hooks/decision-kernel.ts` 552、`hooks/activity-tracker.ts` 545。按职责拆，共享格式/键序/裁决保持单点。
- **500–799 行其余文件**：`install/global-config.ts` 683（S2 顺带）、`claude/capture.ts` 670（H-claude 顺带）、`hooks/extension-engine.ts` 662（S2 顺带）、`daemon/routes/search.ts` 560（S1 顺带）、`daemon/session-open.ts` 535（S3a 顺带）、`packages/weave-core/src/harness.ts` 603（C0 已登记豁免：表唯一事实源）、`hooks/delivery/keys.ts`（S3b2 独占，键序/中断键归面）、`packages/weave-harness/src/codex/toml.ts` 544（H-codex 顺带）、`packages/weave-cli/src/init/uninstall.ts` 540（S4 顺带）；未改到的留后续。

**复用方向**：
- 前端：picker / 文件浏览 / 预览三组脚手架合并为共享组件，复用 `popup/core/*`、`PopupWindowPage`/`PopupWindowChooser`/`PopupWindowsPanel`/`PaneLayoutGrid`/`usePaneDrag` 与 `ui/table.tsx`；弹层迁 U2 的 `Dialog`/`Overlay`；`HarnessIcon`、`session-status` 等共享派生单点只增不改。
- 后端：路由/服务/存储/协议解析按职责拆文件；重复的路径/键形/格式一律回 harness 槽或 core 表，不新造第二份实现；拆分不改变对外 API 路径与响应形状。

## 3. 工作分解与文件所有权（并行化基础）

### 3.1 为什么不能按 P0-1 / P0-2 / P0-3 并行

原三阶段按「优先级主题」切，文件大量重叠，直接并行必冲突：

- `daemon/routes/market.ts`：P0-1 去默认、P0-2 补 harness 上下文、P0-3 去 `pluginSurfaceOf('claude')` 三处同文件。
- `install/installer.ts`、`install/apply-update.ts`：P0-1 去默认 + P0-3 归面同文件。
- `daemon/start.ts` / `dev-entry.ts`：P0-1 去默认 + P0-3 registry 装配 + P1-3 启动装配合并同文件。
- `hooks/mirror.ts`、`watch/classifier.ts`：去默认 + 表驱动同文件。
- web 组件：P0-1 去默认与 P0-2 参数上下文同组件；P1-2 又要拆同一批巨型组件。

**优化原则**：按**文件所有权**切泳道，同一文件的所有收敛（P0+P1）合并到同一泳道一次做完，避免二次触碰；跨泳道只通过阶段 0 冻结的接口契约协作。

### 3.2 泳道与独占文件

| 泳道 | 内容 | 独占文件（其他泳道不得改） | 依赖 |
| --- | --- | --- | --- |
| **C0 契约冻结** | 新增/扩展 core 表与能力面子接口、`surfaces.ts` 访问器、API 上下文契约表、文件所有权表；预抽 `/capabilities` 路由与响应构造到独立文件（`market.ts` 路由块 → `daemon/routes/capabilities.ts`，`install/capabilities.ts` → `install/harness-meta.ts`，`server.ts` 仅加注册行）；预迁移 `codex-toml` 引用点（仅 import/catch 行，合并后移交 S1/S2）；如 liveness 契约需扩展，`shared/liveness.ts` 归 C0 | `packages/weave-core/src/harness.ts`、`packages/weave-harness/src/driver.ts`、`packages/weave-harness/src/registry-wiring.ts`、`packages/weave-harness/src/shared/**`（`liveness.ts`/`lock-probe.ts`/`install-link.ts` 等共享原语，仅 C0 扩展契约）、`packages/weave-server/src/surfaces.ts`；新建 `daemon/routes/capabilities.ts`、`install/harness-meta.ts`（名字 C0 定）；预抽例外：`daemon/routes/market.ts`（仅 codex-toml import/catch 行与移除 `/capabilities` 路由块）、`install/capabilities.ts`（迁入 `install/harness-meta.ts` 后删除）、`install/__tests__/capabilities.test.ts`（仅 import 行）、`daemon/server.ts`（仅 capabilities 路由注册行）；预迁移例外：`packages/weave-server/src/index.ts`、`install/updates.ts`、`install/__tests__/codex-toml.test.ts`（仅 codex-toml 引用行） | 无（最先） |
| **S1 路由 / API 上下文** | P0-2 端点参数与兼容归一、P0-1 路由默认清理、P0-3 plugin 面/枚举/路径推断 | `daemon/routes/market.ts`（不含已抽出的 capabilities 路由）、`daemon/routes/settings-statusline.ts`、`daemon/routes/search.ts`、`daemon/routes/visualizations.ts`、`daemon/routes/widgets.ts`、`daemon/share-routes.ts`、`daemon/mcp/projects.ts`、`daemon/project-harnesses.ts`、`statusline/manager.ts` | C0 |
| **S2 安装 / 资源 / 全局资产** | P0-1 默认清理、P0-3 面化、删除 `codex-toml` 包装、全局 skill/plugin 聚合按槽枚举 | `install/**`（排除 `install/harness-meta.ts`；C0 已预抽并删除 `install/capabilities.ts`）、`market/install-link.ts`（薄委托包装，可删并迁移引用点）、`hooks/toolkit.ts`、`hooks/toolkit-scan.ts`、`hooks/extension-engine.ts`、`watch/classifier.ts`、`watch/watch-service.ts`、`daemon/routes/installations.ts`、`daemon/toolkit-routes.ts`、`daemon/widgets/binding.ts`、`packages/weave-server/src/index.ts` | C0 |
| **S3a 会话探测 / 启动参数** | P0-3 narration 解析器、resume/launch env、转录探测/中断标记/档位兜底 | `daemon/session-open.ts`、`daemon/session-probe.ts`、`daemon/narration-watcher.ts`、`hooks/resume-runner.ts` | C0 |
| **S3b1 投递 / 判活 / 装配** | P0-1 默认清理、P0-3 判活壳/装配、剩余启动装配合并（生命周期已收口到 `startup-lifecycle.ts`）、`claude-liveness.ts` 壳删除及除 `message-deliverer.ts` 外的 import 点迁移、`rpg/provisioning.ts` 目录归面 | `daemon/start.ts`、`daemon/dev-entry.ts`、`daemon/startup-lifecycle.ts`、`daemon/__tests__/startup-lifecycle.test.ts`、`daemon/__tests__/builtin-market-wiring.test.ts`、`daemon/preview-targets-refresher.ts`、`daemon/routes/preview.ts`、`daemon/server.ts`、`daemon/aspects.ts`、`daemon/rate-limit.ts`、`daemon/liveness.ts`、`daemon/claude-liveness.ts`、`runtime/screen/discover.ts`、`hooks/mirror.ts`、`daemon/hooks-routes.ts`、`daemon/opener/backend-wt.ts`、`hooks/delivery/queue.ts`、`hooks/orchestration-engine.ts`、`hooks/session-reviver.ts`、`hooks/session-sweeper.ts`、`hooks/watch-engine.ts`、`rpg/goal-engine.ts`、`rpg/provisioning.ts`、`repositories/sessions.ts` | C0 |
| **S3b2 投递器拆分** | P0-3 `CLAUDE_PID`/`claudePidsOfSession`/中断键缺省归面、P1-3 `MessageDeliverer` 按通道/职责拆分、迁移 `claude-liveness` import | `hooks/message-deliverer.ts`、`hooks/delivery/keys.ts` | C0 |
| **S4 CLI** | CLI 侧 harness 名分支/默认列表清理 | `packages/weave-cli/**`（`init/provision.ts`、`init/executor.ts`、`commands/init.ts`、`init/wiring.ts` 等） | C0 |
| **H-claude** | 实现 C0 新增的 claude 侧子面 | `packages/weave-harness/src/claude/**`、`packages/weave-harness/src/__tests__/questions.test.ts` | C0 |
| **H-codex** | 实现 C0 新增的 codex 侧子面 | `packages/weave-harness/src/codex/**` | C0 |
| **H-agy** | 实现 C0 新增的 antigravity 侧子面（含中断标记） | `packages/weave-harness/src/antigravity/**` | C0 |
| **W web API / 去默认** | P0-1 web 默认清理、P0-2 web 参数与上下文、P0 清单内文件的 TanStack Query 迁移（其余组件归拆分组/合并组在拆分时迁移） | `web/src/lib/api/**`、`web/src/lib/install-capabilities.ts`、`web/src/lib/hook-payload.ts`、`web/src/hooks/use-asset-mutations.ts`、P0 清单内 web 组件（CategoryDetail / MarketModal / ToolkitSection / HooksPanel / StatuslinePanel / InitHarnessDialog / TasksPanel / FileAssetTree / SkillGrid / McpGrid / LifecycleMindmap / tasks/SessionChainPanel / config/HarnessConfigPanel / tasks/SessionShuttlePicker / config/ConfigSetupSteps / share/ShareView） | C0（API 契约） |
| **U 共享弹层基元** | P1-2 新增 `Dialog` / `Overlay` 基元与测试（新文件）；`ui/table.tsx` 已落地，不改 | 新增 `web/src/components/ui/dialog.tsx`、`overlay.tsx`（及测试） | 无（可与所有并行） |
| **M1a 服务端元数据 descriptor** | P1-1 服务端派生 harness 元数据（label/order/lifecycle/compaction/sessionControl/dotDir/样式 token） | C0 新建的 `daemon/routes/capabilities.ts`、`install/harness-meta.ts` | C0 |
| **M1b web 消费 descriptor** | P1-1 删 web 数据镜像、迁移图标/动效/配色展示资产（`HarnessIcon.tsx`、`index.css` 的 `harness-run-*`/`harness-shutter`、agy `runningIcon` 保留为 web 展示资产）；**保留 `api/statusline.ts`**（statusline 配置类型镜像，归 P2 另行收敛） | `web/src/lib/harness-meta.tsx`、`web/src/components/tasks/lifecycle.ts`、`web/src/components/tasks/HarnessIcon.tsx`、`web/src/index.css`（动效/配色展示资产）、`lifecycle-mirror.test.ts` 及全部 import 点（在 W/U2/拆分组/合并组之后执行） | M1a + W + U2 + 拆分组 + 合并组 |
| **U2 弹层迁移** | P1-2 迁移 `fixed inset-0` / `createPortal` 到共享基元（`AnchorPopover` 管贴按钮弹层，`Dialog`/`Overlay` 管模态）；复用 `ui/table.tsx`；`QuestionAnswer`/`AiAssistant`（500–799 行）迁移时顺手拆子组件 | 各迁移组件（按组件再分小 lane，单文件单写者） | U + W 合并后 |
| **拆分组** | P1-2 巨型组件拆分（每组件一小 lane，≥800 行清单见 §2.5；拆分时一并迁移该文件内 `useEffect` API 调用） | 各自组件文件（SessionMessages / MarketModal / FileBrowserModal / ConfigSetupSteps / OrchestrationCanvas / ProjectList / App / SettingsModal / GlobalSettingsModal / SettingsShared / HtmlExportSection / FilePicker / StatuslinePanel / TasksPanel / LifecycleMindmap / SessionList / conv-model.ts / ShareView / activity-panel / HooksPanel / pet/main.ts / lib/conv-image.ts / use-conv-thread.ts / DirectoryPickerModal / RpgView / HarnessConfigPanel / SideQuestionDialog / SkillGrid） | U2 完成后（W 独占清单内文件需 W 合并后；FileBrowserModal/DirectoryPickerModal 拆完交合并组替换） |
| **合并组** | P1-2 picker / 文件浏览 / 预览脚手架合并；复用已落地的 `popup/core/*`、`PopupWindowChooser`、`PopupWindowPage`、`PopupWindowsPanel`、`PaneLayoutGrid`、`usePaneDrag`，不另起窗口/布局/拖拽模型；用共享实现替换拆分组拆出的 `FileBrowserModal`/`DirectoryPickerModal` 脚手架 | 共享 picker / 文件浏览 / 预览组件及其调用点（含 `popup/compose/*`、`popup/core/preview-target-index.ts`、`PreviewWall`、`ScreenPane`、`LocalPreviewPicker`、`web/src/lib/preview-targets-store.ts` 等） | 拆分组完成后单 lane |
| **B1 后端路由/基础设施拆分** | P1-3 后端超大文件拆分（§2.5 B1 清单）；路由只留装配与参数校验 | `daemon/routes/projects.ts`、`rpg/routes.ts`、`daemon/project-files.ts`、`daemon/routes/session-insights.ts`、`daemon/config-routes.ts`、`daemon/settings.ts`、`daemon/opener/wezterm-mux.ts`、`daemon/backup.ts`、`daemon/clipboard-transfer.ts`、`daemon/metrics-sampler.ts`、`daemon/federation-routes.ts`、`daemon/routes/notify-channels.ts`、`daemon/opener/backend-wezterm.ts`、`launch/core.ts`、`daemon/ai-routes.ts`、`daemon/routes/orchestration.ts`、`daemon/worktree.ts`、`daemon/mcp/sessions.ts`、`runtime/supervisor.ts`、`runtime/screen/desktop-capture.ts` | I1 后；与阶段 3 web lane 并行 |
| **B2 hooks/DB/仓储拆分** | P1-3 后端超大文件拆分（§2.5 B2 清单）；按职责拆，共享格式/键序/裁决保持单点；`repositories/sessions.ts` 在 I1 后由 S3b1 移交本 lane | `db/db.ts`、`repositories/sessions.ts`、`repositories/orchestrations.ts`、`hooks/inbox-worker.ts`、`hooks/notify-channels.ts`、`hooks/dispatcher.ts`、`hooks/plugin-loader.ts`、`hooks/delivery/rewind.ts`、`hooks/decision-kernel.ts`、`hooks/activity-tracker.ts` | I1 后；与 B1 并行 |
| **P2 清理** | 删 `agent`/`runtime`/`path` 兼容、按需补槽、文档同步 | 清理涉及文件 + `CLAUDE.md` / `docs/**` | 全部完成后单 lane |

**其他/不改（收敛不触碰，只登记归属）**：`daemon/data-bus.ts`、`db/db.ts`（B2 拆分前不改）、`daemon/settings.ts`（B1 拆分前不改）、`db/paths.ts`（含 `claude-init-probe.json` 文件名，非 harness 分支）、`runtime/screen/*`（除 `discover.ts`、`lifecycle.ts`、`desktop-capture.ts`）、`web/src/components/tasks/GlobalTasksOverview.tsx`、`web/src/components/tasks/session-status.ts`、`web/src/components/tasks/session-status-store.tsx`、`web/src/lib/use-metrics.ts`、`web/src/lib/tips.ts`、`web/src/components/tasks/HarnessIcon.tsx`（M1b 除外）、`web/src/lib/api/statusline.ts`（P2 另行收敛）。这些文件若被 lane 间接触及，按对应 lane 单写者处理，不另开所有权。

### 3.3 阶段 0（C0）契约冻结产出

C0 是唯一串行前置，产出六样并提交到 main 后才 fan-out（API 契约表与能力面子接口冻结文本见 `docs/plan/harness-abstraction-c0-contract.md`）：

1. **API 上下文契约表**：每个受影响端点 → 路径/查询/body 参数、兼容读归一（`agent`/`runtime` → `harness`）、缺上下文 400 的响应形状、响应字段统一 `harness`、错误语义 400/409/501。
2. **能力面子接口增量**（尽量 optional，缺席 = 不支持并给 reason）：narration 解析器选择、resume/launch env、转录探测（中断标记 / 档位兜底）、全局资产/skill/plugin 枚举、liveness pid 查询（现有 `shared/liveness.ts` 的 `LivenessMap`/`pidAliveOf` 契约可直接复用）、plugin pack 识别、MCP enable 读写面。
3. **`surfaces.ts` 访问器**与 `registry-wiring.ts` 装配；现有 driver 不强制实现 optional 面，保证阶段 1 各 lane 可独立编译。
4. **文件所有权表 + 共享测试夹具**：见 3.2；共享夹具/类型若需新增，由 C0 一次加好，后续 lane 不改共享测试文件。
5. **预抽 `/capabilities` 路由与响应构造**：`daemon/routes/market.ts` 的 `/capabilities` 路由块 → `daemon/routes/capabilities.ts` 并在 `daemon/server.ts` 加注册行；`install/capabilities.ts` → `install/harness-meta.ts` 并更新 `install/__tests__/capabilities.test.ts` import；两文件归 M1a 独占，避免 M1a 与 S1/S2 撞车。
6. **预迁移 `codex-toml` 引用点**：把 `market.ts:32`、`index.ts:156-158`、`updates.ts:15`、`install/__tests__/codex-toml.test.ts:25` 改为从 harness 直引（`surfaces.ts:28` 只是注释、`market.ts:114` 是 catch 分支，无需改）；`codexConfigFile` 在 `@weavecode/harness` 无同名导出，删除包装前由 C0 定落点（迁入 harness codex 或留在 server 装配层），S2 随后删除 server 包装。

C0 验收：core / harness / server 各自 tsc 通过；契约表冻结后任何改动必须回到 C0 单点，不允许 lane 私改接口。

## 4. 并行度分析

### 4.1 依赖 DAG

```
C0 契约冻结（串行，唯一前置）
 ├─ S1 路由/API 上下文 ──────────────┐
 ├─ S2 安装/资源/全局资产 ───────────┤
 ├─ S3a 会话探测/启动参数 ───────────┤
 ├─ S3b1 投递/判活/装配 ─────────────┤
 ├─ S3b2 投递器拆分 ─────────────────┤
 ├─ S4 CLI ──────────────────────────┤
 ├─ H-claude / H-codex / H-agy ──────┤（三条按目录并行）
 ├─ W web API/去默认 ────────────────┤
 ├─ U 共享弹层基元（新文件，无依赖）─┤
 └─ M1a 服务端元数据 descriptor ─────┘
                                      ↓
                               I1 集成门（串行）
                    ┌─────────────────┼─────────────────┐
                    ↓                 ↓                 ↓
        U2 弹层迁移（需 U + W）   B1 后端路由/基础设施   B2 hooks/DB/仓储
                    ↓                 │                 │
        拆分组（W 独占文件需 W 合并）  │                 │
                    ↓                 │                 │
        合并组（picker/文件浏览/预览） │                 │
                    ↓                 │                 │
        M1b web 消费元数据（需 M1a + W + U2 + 拆分组 + 合并组）
                    └─────────────────┴─────────────────┘
                                      ↓
                              P2 清理（串行收尾）
```

### 4.2 可并行泳道与并发建议

| 泳道 | 可与谁并行 | 不可与谁并行（同文件/依赖） | 相对体量/风险 |
| --- | --- | --- | --- |
| S1 | S2/S3a/S3b1/S3b2/S4/H-*/W/U/M1a | C0 之前不行；与 S2 通过 C0 冻结的 installer 签名协作 | 中 |
| S2 | S1/S3a/S3b1/S3b2/S4/H-*/W/U/M1a | 与 S1 不得互改 `install/**` 与 `routes/market.ts` | 中 |
| S3a | S1/S2/S3b1/S3b2/S4/H-*/W/U/M1a | 运行时行为依赖 H-* 的新子面实现，接口在 C0 已冻结 | 中 |
| S3b1 | S1/S2/S3a/S3b2/S4/H-*/W/U/M1a | `start.ts`/`dev-entry.ts`/`startup-lifecycle.ts`/`preview-targets-refresher.ts`/`routes/preview.ts`/`server.ts` 及 claude-liveness import 点只有本 lane 改（`message-deliverer.ts` 归 S3b2）；`rpg/provisioning.ts` 归本 lane | 中高 |
| S3b2 | S1/S2/S3a/S3b1/S4/H-*/W/U/M1a | `message-deliverer.ts` 独占；3067 行拆分风险最高，批 2 内单独配评审位/独立合并窗口 | 高 |
| S4 | S1/S2/S3a/S3b1/S3b2/H-*/W/U/M1a | `packages/weave-cli/**` 独占 | 低中 |
| H-claude | 所有阶段 1 泳道 | 只改 `claude/**` | 中 |
| H-codex | 所有阶段 1 泳道 | 只改 `codex/**` | 中 |
| H-agy | 所有阶段 1 泳道 | 只改 `antigravity/**`；改动量小 | 低 |
| W | S1/S2/S3a/S3b1/S3b2/S4/H-*/U/M1a | `web/src/lib/api/**` 独占；与 S1 按 C0 契约表对齐请求/响应 | 中 |
| U | 所有泳道 | 只新增 `ui/dialog.tsx` / `overlay.tsx`，不碰既有组件 | 低 |
| M1a | 所有阶段 1 泳道 | 独占 C0 新建的 capabilities 路由/响应构造文件，不碰 web | 低中 |
| B1 | I1 后的 U2/拆分组/合并组/B2 | 独占 §2.5 B1 清单；不碰阶段 1 文件 | 中高 |
| B2 | I1 后的 U2/拆分组/合并组/B1 | 独占 §2.5 B2 清单；不碰阶段 1 文件 | 中高 |

**并发上限建议**：理论上阶段 1 可同时开 12 条，但受评审/合并容量、测试时长与契约联调成本约束，建议同时 4–6 条。推荐两批：

- 批 1：`S1`、`S2`、`W`、`H-claude`（+ `U` 任意时刻插入）。
- 批 2：`S3a`、`S3b1`、`S3b2`、`S4`、`H-codex`、`H-agy`、`M1a`（`S3a` 运行时依赖 H-agy/H-codex 新子面，故与它们同批；`S3b2` 风险高，单独配一个评审位）。

### 4.3 共享文件 / 串行点（热点清单）

这些是唯一可能产生写冲突的地方，必须单写者或串行：

- `packages/weave-core/src/harness.ts`、`packages/weave-harness/src/driver.ts`、`registry-wiring.ts`、`packages/weave-harness/src/shared/**`、`packages/weave-server/src/surfaces.ts` → **仅 C0**（P2 清理 `types.ts` legacy 归一除外）；H-* 只调用 shared 原语，不改其契约。
- `daemon/routes/market.ts` → **仅 S1**（C0 先移除 `/capabilities` 路由块并预迁移 codex-toml import/catch 行；S2 只提供被调用的 installer 函数）。
- `install/**`、`market/install-link.ts` → **仅 S2**（排除 C0 新建的 `install/harness-meta.ts`；C0 已把 `install/capabilities.ts` 迁入 `install/harness-meta.ts` 并删除旧文件、更新 `install/__tests__/capabilities.test.ts` import；C0 先预迁移 codex-toml 引用点；`market/install-link.ts` 是薄委托包装，S2 可删并迁移引用点）。
- `daemon/start.ts` / `daemon/dev-entry.ts` / `daemon/startup-lifecycle.ts` 及其测试 / `daemon/preview-targets-refresher.ts` / `daemon/routes/preview.ts` / `daemon/server.ts` / `daemon/aspects.ts` / `daemon/rate-limit.ts` / `daemon/hooks-routes.ts` / `runtime/screen/discover.ts` / `repositories/sessions.ts` / `rpg/provisioning.ts` / claude-liveness import 点 → **仅 S3b1**（`message-deliverer.ts` 归 S3b2；S2 不得改 `startup-lifecycle.ts`）。其中 `server.ts` 是路由注册装配点，S1/S2 只改各自路由文件，不改注册行；C0 仅加 capabilities 路由注册行。
- `hooks/message-deliverer.ts`、`hooks/delivery/keys.ts` → **仅 S3b2**。
- `daemon/session-open.ts` / `session-probe.ts` / `narration-watcher.ts` / `hooks/resume-runner.ts` → **仅 S3a**。
- `daemon/share-routes.ts` → **仅 S1**（只改路由处理器；限流路由表 `daemon/rate-limit.ts` 归 S3b1，S1 不改）；`daemon/routes/installations.ts` / `daemon/toolkit-routes.ts` → **仅 S2**。
- `packages/weave-harness/src/__tests__/questions.test.ts` → **仅 H-claude**。
- `packages/weave-cli/**` → **仅 S4**。
- `web/src/lib/api/**` → **W 合并前仅 W**（M1b 在 W 合并后迁移 import 点除外）；M1b 不碰 `api/statusline.ts`（statusline 配置类型镜像另行收敛）。
- `web/src/components/ui/**` → **U 只新增 `Dialog`/`Overlay`（新文件）**；`ui/table.tsx` 已落地，后续复用不重写；U2 只迁移调用点到 `Dialog`/`Overlay`，不重写 `table.tsx`。
- `web/src/components/popup/**` → 共享弹窗模型已落地，阶段 1 不改；合并组只做复用/必要扩展，单写者。
- `web/src/components/tasks/HarnessIcon.tsx`、`web/src/index.css` → **仅 M1b**（展示资产迁移）。
- `web/src/components/tasks/session-status.ts` / `session-status-store.tsx` / `GlobalTasksOverview.tsx`、`web/src/lib/use-metrics.ts` / `tips.ts` → **其他/不改**，W/M1b 只读引用。
- `daemon/data-bus.ts`、`db/db.ts`、`daemon/settings.ts`、`db/paths.ts`、`runtime/screen/*`（除 `discover.ts`/`lifecycle.ts`/`desktop-capture.ts`）→ **其他/不改**；B1/B2 拆分时再各自接管。
- §2.5 B1/B2 清单文件 → **I1 后仅 B1/B2**，阶段 1 lane 不得提前改。
- `lifecycle-mirror.test.ts` → **仅 M1b**（退役时删）。
- `CLAUDE.md` / `docs/**` → 实施期不动，**P2 清理 lane 统一同步**（C0 契约冻结/规则变更由 C0 单点同步；本计划文档除外）。
- 共享测试夹具/类型 → **仅 C0** 新增；各 lane 只加自己文件的测试。

### 4.4 跨泳道接口契约（C0 必须冻结）

1. **API 契约表**：S1/S2 服务端实现与 W web 调用共用同一份（参数名、兼容读、400 形状、响应字段）。
2. **installer/asset 函数签名**：全部显式收 `harness`（无默认）；S1 路由按请求上下文传入，S2 实现；调用点 `installations.ts`、`widgets/binding.ts` 归 S2。
3. **新能力面子接口签名**：S3a/S3b1/S3b2/S1/S2 调用、H-claude/codex/agy 实现；缺席时返回 null + reason。
4. **harness 元数据 descriptor 形状**：M1a 产出、M1b 消费（含 `dotDir` 与样式 token；图标/动效保留 web 展示资产），形状在 C0 冻结。
5. **错误语义**：非法值 400、未接入 409、已接入但起不了 501（沿用 `/new-session` 口径；无 `.weave/config.yaml` 的老项目回落注册表首个、带 `inferred` 属存量兼容）；缺省由项目已接入 harness 派生，不回落 `claude`。
6. **测试夹具**：共享 fixture 由 C0 落好，避免多条 lane 同时改同一测试 helper。

### 4.5 关键路径

`C0 → S3b2（MessageDeliverer 拆分，风险最高）→ I1 集成门 → U2（弹层迁移）→ 拆分组 → 合并组 → M1b（web 元数据消费）→ P2 清理`；B1/B2 在 I1 后与 U2/拆分组/合并组并行，不占关键路径。

- S3b1 启动生命周期已收口到 `startup-lifecycle.ts`，剩余重复装配（resumeSpec/narration/preview refresher/periodics/autostart/hook pipeline）与 `rpg/provisioning.ts` 目录归面仍需本 lane 完成。
- S3b2 若拖长，可把「`CLAUDE_PID` 归面」与「类拆分」拆成两笔提交，但仍在同一 lane 内完成，避免共享文件二次触碰。
- M1a（服务端 descriptor）是 M1b 的前置，需在阶段 1 内尽早完成；只要不晚于 I1，不额外拉长关键路径。
- 拆分组统一在 U2 合并后开始，避免 U2 弹层迁移与拆分双写；W 独占清单内文件（`MarketModal`、`ConfigSetupSteps`、`StatuslinePanel`、`TasksPanel`、`LifecycleMindmap`、`ShareView`、`HooksPanel`、`HarnessConfigPanel`、`CategoryDetail`、`SkillGrid`、`SessionChainPanel`、`SessionShuttlePicker` 等）需等 W 合并后再拆。

### 4.6 合并顺序与集成门

- **工作区**：并行 lane 一律在独立 worktree 开发，避免共用工作区 git index 竞态；每 lane 只做路径限定提交。
- **合并顺序**：C0 先落 main；阶段 1 各 lane 按 4.3 单写者划分（C0 预迁移/预抽文件在 C0 合并后移交 S1/S2/M1a；S2 的 `install/**` 不含 `install/harness-meta.ts`；若发现共享文件先回 C0 拆出或串行合并），合并顺序建议按风险从低到高：U → H-agy → H-claude → H-codex → S4 → S3a → S1 → S2 → S3b1 → S3b2 → W → M1a；每 lane 合并前自检：本 lane 文件 tsc + 定向测试 + grep 闸。
- **I1 集成门**（阶段 1 全部合并后，串行）：根 tsc + web tsc + 相关 vitest（`--maxWorkers=1`，限定主工作区 `--dir`）+ grep 闸 + API 回归（缺 harness 400、`agent`/`runtime` 兼容读）+ 能力矩阵快照。
- **阶段 2 之后**：U2、拆分组、合并组、M1b 按 4.1 DAG 推进；B1/B2 在 I1 后可并行合并；P2 最后；同文件仍单写者。

## 5. 分阶段执行计划（与 P0/P1/P2 映射）

### 阶段 0：C0 契约冻结（串行）

见 3.3。产出契约表、optional 子接口、`surfaces.ts` 访问器、所有权表与共享夹具、预抽 capabilities 路由/响应构造、预迁移 codex-toml 引用点。

### 阶段 1：并行泳道（C0 后）

按 3.2 / 4.2 开 S1、S2、S3a、S3b1、S3b2、S4、H-claude、H-codex、H-agy、W、U、M1a。每条 lane 一次做完其独占文件上的 P0+P1 收敛：

- S1：P0-2 端点上下文 + P0-1 路由默认清理 + P0-3 plugin 面 / 枚举 / 路径推断。
- S2：P0-1 默认清理 + P0-3 面化 + 删除 `codex-toml` 包装、全局聚合按槽枚举（含 `daemon/toolkit-routes.ts`）。
- S3a：P0-3 narration / resume env / 转录探测（含 antigravity 中断标记接入）。
- S3b1：P0-1 默认清理 + P0-3 判活壳/装配 + 剩余启动装配合并（生命周期已收口到 `startup-lifecycle.ts`）、`rpg/provisioning.ts` 目录归面、`claude-liveness.ts` 壳删除及 import 迁移。
- S3b2：P0-3 `CLAUDE_PID`/pid/中断键归面 + P1-3 `MessageDeliverer` 拆分。
- S4：CLI harness 分支/默认清理。
- H-*：实现 C0 新增子面。
- W：P0-1 web 去默认 + P0-2 web 参数/上下文 + P0 清单内文件 TanStack Query 迁移（其余组件归拆分组/合并组）。
- U：`Dialog` / `Overlay` 基元（新文件；`ui/table.tsx` 已落地不改）。
- M1a：服务端 harness 元数据 descriptor。

### 阶段 2：I1 集成门（串行）

见 4.6。通过后才进入结构收敛。

### 阶段 3：前端结构收敛与元数据消费

- U2：弹层迁移（依赖 U + W），复用 `ui/table.tsx`。
- 拆分组：巨型组件拆分（每组件一 lane，≥800 行清单见 §2.5；拆分时一并迁移该文件内 `useEffect` API 调用）。
- 合并组：picker / 文件浏览 / 预览脚手架合并（依赖拆分组，单 lane），复用 `popup/core/*` 与 `PopupWindowPage`/`PopupWindowChooser`/`PopupWindowsPanel`/`PaneLayoutGrid`/`usePaneDrag`。
- B1/B2：后端超大文件拆分（I1 后与上述 web lane 并行，清单见 §2.5）。
- M1b：web 消费 descriptor、删 `harness-meta.tsx` / `lifecycle.ts` 数据镜像与 `lifecycle-mirror.test.ts`，迁移图标/动效/配色展示资产（含 `HarnessIcon.tsx`、`index.css` 动效与 agy `runningIcon`；依赖 M1a + W + 拆分组 + 合并组；保留 `api/statusline.ts`）。

### 阶段 4：P2 清理（串行收尾）

- 兼容期结束：删 `agent` / `runtime` 旧字段名与 `path` 旧参数（含 `packages/weave-core/src/types.ts` legacy 归一）。
- 按真实需求补槽（以能力矩阵为准：antigravity 的 questions / rewind / edits / images / promptOrigins / usage / widgets / plugins / pluginState / provision；codex 的 promptOrigins / statusline / activity 等），不为了齐而齐；缺席如实给原因。
- 同步实施期产生的 `CLAUDE.md` / `ARCHITECTURE-DETAIL.md` 变更（槽数量已修正为二十四）。
- 基线后新增的启动生命周期、liveness 分账、弹窗统一模型、实时画面/桌面采集、会话更新/未读/名称过滤、市场/问题/分享/agy 图标、限流切面链、设置页拆分、实时画面共享快照等 46 个提交已复核吸收；实施从当前 main 起步，不再回退到 `ed5c4e46d`。

### 优先级映射

| 优先级 | 落点 |
| --- | --- |
| P0-1 清静默回落与硬编码默认 | S1、S2、S3a、S3b1、S3b2、S4、W |
| P0-2 API 上下文契约统一 | C0（契约）+ S1、S2（服务端）+ W（web） |
| P0-3 server harness 分支收敛 | S1、S2、S3a、S3b1、S3b2、S4 + H-* |
| P1-1 服务端派生 harness 元数据 | M1a + M1b |
| P1-2 前端组件复用 | U + U2 + 拆分组 + 合并组 |
| P1-3 后端复用 | S2（codex-toml/global-config）、S3b1（启动合并/liveness 壳）、S3b2（MessageDeliverer 拆分） |
| P2 补齐与清理 | P2 清理 lane |

## 6. 验收标准（总）

1. grep 闸（与 skill 规则 14 对齐）：server/cli/web 无 harness 名分支（`=== 'claude'` / `!== 'claude'` / `pluginSurfaceOf('claude')`）、无 `['claude','codex']` 列表、无 `?? 'claude'` / `|| 'claude'` / `harness: 'claude'` 默认、无 `/.claude/` / `enum: [...]` 硬编码、无新别名（兼容归一与测试除外）。
2. API 闸：每个 harness 相关入口（读写）都有显式 `harness` 或实体上下文；缺上下文返回 400 并说明（`/new-session` 无可用可启动 501）；字段名统一 `harness`。
3. 能力闸：每个 harness 的能力矩阵如实；messaging 面内不支持通道由 `MessagingSurface.unsupportedReasons` 给原因，其余槽置灰原因归能力矩阵/对应面字段；前端不按 harness 名判。
4. 编译/测试：根 `npx tsc -b` + web `npx tsc --noEmit` 全绿；相关 vitest 全绿（`--maxWorkers=1`，路径限定主工作区）。
5. 活体验证：只读探针（dashboard 只读、不代启 daemon；需要 daemon 时由用户手动启动，不硬杀）；测试隔离不碰真实配置/令牌/超级代理仓。
6. P1 验收：descriptor 由服务端派生、web 数据镜像与 `lifecycle-mirror.test.ts` 退役（保留展示资产与 `api/statusline.ts`）；通用 `Dialog`/`Overlay` 落地且迁移组件无独立 `fixed inset-0` + `createPortal`；巨型组件拆分与 picker/文件浏览/预览合并完成（复用 `popup/core/*` 与 `ui/table.tsx`）；**§2.5 中 ≥800 行文件全部拆完或登记豁免（含前端 25 个清单、后端 B1/B2 清单与阶段 1 lane 内顺带拆的文件），500–799 行被改到的文件已顺手拆出纯逻辑/子组件**；`start.ts`/`dev-entry.ts` 启动生命周期已收口到 `startup-lifecycle.ts`，剩余重复装配合并完成；`MessageDeliverer` 拆分完成；liveness 统一走 `shared/liveness.ts` + `combinedLivenessOf`，`claude-liveness.ts` 壳删除；新增 `useEffect` 内调 API 为 0；B1/B2 拆分不改变对外 API 路径与响应形状。
7. P2 验收：`agent`/`runtime` 旧字段名与项目路径旧 `path` 参数清理完毕；`api/statusline.ts` 另行收敛；补槽清单与能力矩阵一致。
8. 修复纪律：过程中发现的问题均按根因修复，无临时补丁、兜底、特判或绕过测试；跨泳道根因已回 C0 契约并同步全部实现与测试。

## 7. 规则与 skill 落点（已落档，后续同步点）

- `CLAUDE.md`（## Architecture）：已落「harness 抽象纪律与 API 上下文契约」站立规则，已将槽口径同步为二十四；启动生命周期、liveness 分账、弹窗统一模型、实时画面等基线后规则已由后续提交同步。
- `docs/ARCHITECTURE-DETAIL.md` §26：机制细则（接入面边界、禁止项、API 上下文契约、组件复用、镜像债、验收 grep）；§14 启动生命周期、§27 弹窗统一模型已落档。
- `docs/DECISIONS.md` 2026-12-16：评估结论与定案、skill 合并决定；同日及 2026-12-17 后续条目已记录启动生命周期、liveness 分账、弹窗统一、实时画面、问题确认、限流切面链、设置页拆分、实时画面共享快照等落地。
- `.claude/skills/weave-harness-onboarding/`：harness 接入专用手册——SKILL.md 含「§0 本仓抽象纪律（接入与存量改动都适用）」，`references/slots.md` 横切规则 1/2/5/9/10/12–14 已同步（12 API 上下文、13 前端组件复用、14 改动自检）。实施期规则变更按 C0 单点同步；本次补齐 `ui/table.tsx`、popup 共享模型、启动生命周期已收口口径与 §2.5 超大文件拆分口径。
- `.claude/skills/weave-repo-architecture-review/`：全仓架构开发规范与提交前自检 skill（2026-12-18 新增）——覆盖 harness 抽象/API 上下文、前端复用与 TanStack Query、大文件按功能域拆分（≥800 行必须拆，豁免须用户批准）、后端装配与复用、数据目录三档、SSE/WS 单通道、弹窗统一模型、启动生命周期、安全隐私与测试隔离；规则源仍以 `CLAUDE.md ## Architecture` 与 `docs/ARCHITECTURE-DETAIL.md` 为准，skill 只提供检查单与验证命令，不另立第二套规则。**作为开发规范提供，不挂 git 钩子、不做架构约束扫描工具（自动化工具留待后续规划）**；提交前检查由开发流程人工执行。

## 8. 决策点与风险

- **D1 兼容期**：`agent` / `runtime` / `path` 旧参数保留读兼容，响应统一新名；**P2 清理 lane 删除**，清理前不新增别名。
- **D2 web 镜像表**：M1b 前是存量债，改 core 表必须同步并跑 mirror 测试；M1b 后删除数据镜像，保留展示资产与 `api/statusline.ts`（后者归 P2 另行收敛，从服务端类型派生或生成）。
- **D3 巨型组件拆分顺序**：按改动频率与风险排序，先拆会被本次收敛改到的组件，不为拆而拆；拆分组统一在 U2 后开始，B1/B2 在 I1 后与阶段 3 并行，均不得改 API 契约。
- **D4 槽补齐**：只按真实需求补，不追求三家槽位数量对齐。
- **D5 基线**：历史重写后 main 基线 = `ed5c4e46d`（重写前 `8c45c971` 在 `backup/pre-squash-1216`）；`ed5c4e46d..be6fdfc22` 的 36 个提交及 `be6fdfc22..461b83844` 的 10 个后续提交均已复核吸收，当前 main 基线 = `461b83844`（当前 HEAD 为计划文档提交 `f57a7d0fe`）；后续重构以当前 main 为准，不回退历史。
- **D6 实施纪律（2026-12-17 用户裁决）**：遇到问题**不允许打补丁或临时兜底**，必须定位根因并在唯一实现点修复。禁止以 harness 特判、静默回落、吞错、跳过测试、重复实现等方式绕过；根因跨泳道或触及 C0 契约时，回 C0 单点修改契约并同步全部实现与测试；每项修复须说明根因、影响面与验证证据（tsc、定向测试、grep 闸）。
- **风险**：并行 lane 必须独立 worktree，避免共用工作区 git index 竞态；提交前复核暂存列、路径限定提交、落库后 `show --stat` 验证；测试隔离（不碰真实配置/令牌/超级代理仓）；daemon 由用户手动启动，会话不代启、不硬杀。
