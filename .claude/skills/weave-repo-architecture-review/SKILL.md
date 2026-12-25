---
name: weave-repo-architecture-review
description: "【仅 weave 仓自身】weave 仓库源码的架构开发规范与提交前核查/修复手册（不是业务项目的架构知识采集；项目运行时事实/待审提案走内置 skill weave-architecture；不挂 git 钩子）：对照 CLAUDE.md ## Architecture、docs/ARCHITECTURE-DETAIL.md、docs/DECISIONS.md 提炼可机械核对检查单，盘点 harness 抽象/API 上下文契约、前端组件复用与 TanStack Query、大文件按功能域拆分（≥800 行必须拆，豁免须用户批准）、后端装配与复用、数据目录三档、SSE/WS 单通道、弹窗统一模型、启动生命周期、安全隐私与测试隔离的实况偏差，产出 file:line findings、根因、影响面、修复顺序，并按「根因修复、禁止打补丁」纪律动手修。用于 weave 仓内说 架构核查 / 架构评审 / 架构体检 / 规则偏差盘点 / 提交前架构自检 / 开发规范 / 开发约束 / 架构约束 / 提交前检查 / 大文件拆分核查 / 功能域拆分 / 检查有没有违反架构纪律 / 重构后核查 / 新增大文件是否合规 / 改路由 / 改前端组件 等场景。接入新 harness 的逐槽规则用 weave-harness-onboarding；本 skill 覆盖全仓架构，二者互补。"
metadata:
  version: "0.1"
  author: weave
---

# weave 仓架构核查与修复

**适用范围**：只用于 weave 仓库自身的开发规范与提交前核查/修复；业务项目的运行时事实采集、Runtime Evidence 与架构知识提案用内置 skill `weave-architecture`（配 MCP `weave-architecture`），不要用本 skill。

本 skill 是 weave 全仓架构纪律的核查手册。**接入新 harness** 的逐槽规则在 `weave-harness-onboarding`（本 skill 不重复槽清单）；本 skill 负责「整个仓的代码 vs 站立规则」的偏差盘点与按根因修复。

**定位**：本 skill 作为**开发规范**提供（规则源仍是 `CLAUDE.md ## Architecture` 与 `docs/ARCHITECTURE-DETAIL.md`；skill 只提供可执行检查单与验证命令）。**不挂 git 钩子**——提交前的 grep 闸、tsc、vitest、隐私扫描由开发流程人工执行；架构约束自动化工具留待后续规划。

## 0.1 开发规范（日常开发时遵守）

- **动手前**：先对照 `CLAUDE.md ## Architecture` 与本文 §2 对应维度；改动触及 harness 能力面时另读 `weave-harness-onboarding`。
- **写代码时**：server/cli/web 不写 harness 名分支/硬编码列表/静默回落；前端先查共享基元与能力矩阵；大文件按功能域拆（域模块持有状态与职责，主文件只做组合）；不新增 `useEffect` 内调 API、不 `new EventSource`、不裸写原生控件/确认框；数据目录路径只在 `db/paths.ts` 分档。
- **改动规模触发**：新增/修改源码文件接近或达到 800 行、改路由/API 上下文、改前端弹层/弹窗/分屏/布局与交互模式、改数据目录/SSE/WS/启动装配时，按 §2 对应维度自查并在提交前跑 §3 验证命令。
- **提交前**：人工跑 §2 grep 闸与 §3 验证命令；`node scripts/privacy-scan.mjs --staged`；显式路径暂存、`git show --stat` 复核；发现问题按「根因修复、禁止打补丁」处理，不跳过测试、不写临时兜底。

## 0. 规则源与优先级

| 来源 | 角色 | 用法 |
| --- | --- | --- |
| `CLAUDE.md` 的 `## Architecture` | 站立规则（唯一权威） | 每条「能不能这么做」逐条转成检查单项 |
| `docs/ARCHITECTURE-DETAIL.md` §1–§28 | 机制细则 | 核对实现是否落在唯一实现点、是否绕开契约 |
| `docs/DECISIONS.md` | 裁决记录（append-only） | **不作提炼源**；只查「合法例外」与口径修正 |
| `docs/plan/harness-abstraction-convergence.md` | 收敛计划与验收历史 | 查历史验收项与已落地边界 |
| `.claude/skills/weave-harness-onboarding/` | harness 接入专用手册 | 接入/补槽时配合使用；其 §0.4 自检是本 skill 的子集 |

**纪律**：只报实况偏差（规则说了 X，代码在 file:line 做了 Y），不发明新规则、不做风格挑剔。发现规则本身过时或缺失，先改站立规则并同步实现与测试，再继续核查。

## 1. 核查流程

1. **定基线**：记录 `git rev-parse --short HEAD` 与改动范围（`git diff --name-only <base>..HEAD`、`git status --short`）；并行会话存在时只核查本次改动相关文件，不碰他人未提交改动。
2. **提炼检查单**：通读 `CLAUDE.md ## Architecture`，每条纪律转成「规则 → 核对法 → 通过判据」；细则去 `ARCHITECTURE-DETAIL.md` 找唯一实现点。
3. **盘点**：按维度并行只读检查（可用 Explore 子 agent）；每条 finding 必须带 `file:line`、违反的规则出处、根因、影响面。
4. **排序与修复**：按 severity 排序；修复必须**定位根因并在唯一实现点改**，禁止临时补丁、兜底、特判、静默回落、吞错、跳过测试、重复实现。跨泳道/触及契约时回契约单点修改并同步全部实现与测试。
5. **验证**：每项修复给出 tsc、定向 vitest、grep 闸、隐私扫描证据；提交按项目纪律（显式路径暂存、`node scripts/privacy-scan.mjs --staged`、`git show --stat` 复核）。

## 2. 检查维度与命令

### 2.1 harness 抽象与 API 上下文契约（§26）

- 接入面边界：core `HARNESS_NAMES` 与按 harness 分键的表 = 属性声明；`weave-harness/src/<harness>/` = 槽实现；server/cli/web 只装配、只传语义参数。
- 禁止项 grep（排除 `__tests__`、`*.test.*`、fixture、存量迁移）：

```bash
grep -rnE "=== '(claude|codex|antigravity)'|!== '(claude|codex|antigravity)'|\?\? '(claude|codex|antigravity)'|\|\| '(claude|codex|antigravity)'|harness: '(claude|codex|antigravity)'|\['claude'|'claude',\s*'codex'" \
  packages/weave-server/src packages/weave-server/web/src packages/weave-cli/src --include='*.ts' --include='*.tsx'
```

- 每个 harness 相关入口（读写）有显式 `harness` 或实体上下文（`sessionId`/`projectId` 查库派生）；缺上下文 400、未接入 409、起不了 501；字段统一 `harness`，旧名 `agent`/`runtime` 已删、不得起别名；组件传实体 id 不传原始路径。
- 枚举从 `HARNESS_NAMES`/`isHarness` 派生；能力矩阵如实，不支持也是面（messaging 不支持通道由 `MessagingSurface.unsupportedReasons` 给原因，其余归能力矩阵/面字段）；前端不按 harness 名判。
- 元数据走 `/capabilities` 的 `harnesses` descriptor；web 不恢复 `harness-meta.tsx`/`lifecycle.ts` 数据镜像（展示资产按 `styleToken` 索引可留）。
- 能力槽接口按槽域拆在 `packages/weave-harness/src/driver/*.ts`；`driver.ts` 保留 `HarnessCapability`、`HarnessDriver`、`HarnessRegistry`、`supports` 与 re-export，是槽清单唯一权威。

### 2.2 前端组件复用与状态（§9 §10 §11 §20 §26 §27）

- 新控件先查 `components/ui/`（含 `table.tsx`）；`ConfirmDialog` 在 `components/ConfirmDialog.tsx`。
- 弹层/对话框走共享基元（`AnchorPopover` / `ConfirmDialog` / `Dialog` / `Overlay`），不各自 `fixed inset-0` + `createPortal`；贴按钮弹层用 `AnchorPopover`；收起/最小化用「—」，X 只表示关闭。
- 弹窗/分屏/拖拽复用 `components/popup/core/*` 与 `PopupWindowPage` / `PopupWindowChooser` / `PopupWindowsPanel` / `PaneLayoutGrid` / `usePaneDrag`（schema 3 记录模型，不另起窗口记录/布局/拖拽）。
- 服务端状态统一 TanStack Query + SSE 失效；`useState + useEffect` 只留 UI 态，**新增 `useEffect` 内调 API 即违规**；不得 `new EventSource`（唯一客户端 `web/src/lib/sse.ts`）、不得写定时轮询（心跳判活/重连与已登记的条件轮询例外除外）。
- 不裸写原生控件：tooltip→`ui/tooltip`、文本输入→`ui/input`、确认→`ConfirmDialog`；原生 `confirm/alert/prompt` 禁用；仅截断文本悬停揭示与 disabled 按钮可留原生 title。
- 响应式布局与输入模式两轴正交：布局模式（`mobile | tablet | desktop`）只管结构、交互模式（`touch | pointer`）只管输入能力；**唯一判断入口 = `web/src/lib/ui-mode.ts` 的 `useUiMode()` / `uiMode()`**，组件不得裸写 `matchMedia` / `window.innerWidth` 判模式（`theme.ts` 的深浅色与 `reducedMotion` 等非模式查询除外）；移动布局 + 键鼠交互是一等组合，交互能力不绑定布局模式。改布局的十条硬约束（百分比高度链不写 `dvh`、hover 按钮常显 `hover-reveal`、拖拽双传感器、固定宽列同构收缩、`min-h-0`、右键等价手势非文本长按/气泡双击、拉动加载、安全区四边、弹层基元焦点陷阱、AI 浮球恒贴右下角）见 `ARCHITECTURE-DETAIL.md` §11——破一条即触屏不可用。

grep 闸（web）：

```bash
grep -rnE "new EventSource|window\.confirm|window\.alert|\bconfirm\(|\balert\(|fixed inset-0" packages/weave-server/web/src --include='*.ts' --include='*.tsx' | grep -v __tests__
```

### 2.3 大文件与功能域拆分（计划 §2.5）

- 源码（不含测试、i18n 字典、生成物、`.d.ts`）**≥800 行必须拆分；登记豁免须用户批准**（当前 ≥800 已清零；`core/harness.ts` 610 行未达阈值，保留其 C0 豁免说明）。
- 拆分必须**按功能域**：域模块持有自己的状态与职责，主文件只做组合与公开入口；**禁止机械搬迁**——整段方法外移到外部、主文件留同名 wrapper、`xxxIn` 别名一律不许。
- 被改动到的 500–799 行文件顺手拆出纯逻辑/子组件；拆分不改对外 API 路径与响应形状。
- 盘点命令：

```bash
find packages -path '*/node_modules' -prune -o -path '*/dist' -prune -o -type f \( -name '*.ts' -o -name '*.tsx' \) \
  -not -name '*.test.ts' -not -name '*.test.tsx' -not -path '*/__tests__/*' -not -path '*/i18n/*' -not -name '*.d.ts' -print \
  | xargs wc -l | sort -rn | awk '$1>=800 && $2!="total"'
```

### 2.4 后端装配与复用（§1 §2 §3 §4 §14 §16 §24 §25 §28）

- `start.ts` / `dev-entry.ts` 只调 `daemon/boot.ts` 的 `bootDaemon`；启动生命周期与升级任务收口在 `daemon/startup-lifecycle.ts`（`runStartupLifecycle` / `UPGRADE_TASKS`），不在两个入口各抄一份；tracker 装配在 `daemon/boot-trackers.ts`。
- **启动分层（2026-12-19）**：`listen` 只等硬前置（配置/路径、开库迁移、TLS、认证、路由/SSE、listen）；业务数据/插件装载/内置仓热更新/转录预热/旁白监视/清扫器首轮一律 listen 后经 `daemon/boot-background.ts` 按序后台跑（`setImmediate` 让出、任务间 yield），不得在 listen 前同步扫大目录或做同步重活；就绪态经 `/health` 的 `boot` 字段暴露（`warming|ready|degraded` + 逐任务状态），完成/失败用既有 `dataBus` 失效帧通知前端，不新增轮询；后台任务失败记 `degraded` 不拦核心面；`startBackgroundSweepers` 由后台任务调用，不在 `boot-engines.ts` 同步首扫。`boot.ts` 只做组合，后台编排归 `boot-background.ts`。
- `MessageDeliverer` 是投递裁决唯一单点（`hooks/message-deliverer.ts` + `hooks/delivery/*` 功能域模块）；手动面队列优先/终端兜底；消息域纯递送管道不落 DB 行。
- 判活统一走 `shared/liveness.ts` + `combinedLivenessOf`；harness 专属判据归 liveness 槽；`claude-liveness.ts` 壳不得复活。
- 配置面键形/词表/托管判据归 `config` 槽；statusline 渲染器/词表归 harness 包；commands/capture/logs 面各自归口；server 不写 harness 专属格式/路径/键形。
- 数据目录三档唯一分档口径 = `packages/weave-server/src/db/paths.ts` 的 `dataRoots`（`data/` 迁移带走、`local/` 本机专属、`cache/` 可弃）；不在别处拼路径。
- SSE 单通道 `GET /events`（唯一客户端 `web/src/lib/sse.ts`）；唯一 WS 例外 = `/terminals/ws`（端点 `runtime/terminal/ws-endpoint.ts`）；`/screen/ws`、`/screen/signal` 是实时画面专用 WS 例外。
- 弹窗统一模型：`popup/core/*` schema 3，三类窗口（会话/终端/实时画面）各自记录、每窗只放本类型 pane。
- 启动条目/进程注入/实时画面/联邦/备份/通知通道等按 CLAUDE.md 对应条目核对唯一实现点。
- 时间戳两分层：DB/广播 UTC ISO，显示层走 `formatTime`/`formatStamp` 本地渲染，不裸切 ISO 字符串。

### 2.5 安全、认证与隐私（§12）

- daemon 唯一网络面 = 单端口 HTTPS（自签证书 `<dataDir>/local/certs`，CA:true 信任锚）；`/cert` 只出公钥件；认证口令材料 `<dataDir>/local/auth.json`（0600）不进 settings 表；web 无改密入口、401 回登录页。
- 测试隔离：不碰真实配置/令牌/超级代理仓；`superagentRoot` 等隔离；不 `weave chpass` 改真密码。
- 提交前 `node scripts/privacy-scan.mjs --staged`；凭据不落盘/不入库；`.weave/token` 不进版本历史。
- 活体验证只读探针；daemon 由用户手动启动，会话不代启；需停必须优雅停机（不硬杀）。

### 2.6 依赖与分层硬约束

- `@weavecode/harness → @weavecode/core` 是唯一 harness 外向依赖；core 只放纯类型与表（`HARNESS_*` 注册表），不得引 harness/server/cli。
- web 仅 `import type` 引用 core/harness（tsconfig paths + vite alias 源码直引），不得值导入。
- 插件键形唯一拼装点 = `PluginSurface.pluginKey`；市场身份唯一实现 = `market/identity.ts` 的 `marketIdOf`；web 只渲染不解析键形。
- 抽象类全仓仅两处（`InitPipeline`、`TerminalBackend`）；扩张抽象类前须与项目所有者确认。

```bash
grep -rnE "from '@weavecode/(core|harness)'" packages/weave-server/web/src --include='*.ts' --include='*.tsx' | grep -v 'import type' | grep -v __tests__
grep -rnE "from '@weavecode/(harness|server|cli)'" packages/weave-core/src --include='*.ts' --include='*.tsx'
```

### 2.7 领域唯一实现点速查（CLAUDE.md 其余条目）

| 领域 | 唯一实现点 / 契约 | 禁止项 |
| --- | --- | --- |
| 终端后端与会话入口 | `terminalBackendFor`；`openSessionTerminal` / `POST /sessions/:id/open-terminal`；`hostsSessions`；`resolveResume`；`duplicateInstanceVerdict` / `displacedWebInstances` | 路由/前端按 preset 分叉；另起开会话入口；调用方散写 preset 白名单 |
| 终端落点/唤出 | `MAX_PANES_PER_SCREEN`、`locateScreens`、`mergedTerminalChannel.locateScreens`、`await-gate.ts`、`focusTarget` | 缓存枚举 pane；web 认终端名/preset；POST 返回即收 loading |
| 消息域与投递 | `MessageDeliverer`（`hooks/message-deliverer.ts` + `hooks/delivery/*`）、`GET /messaging/capabilities`、`GET /messaging/diagnostics`、`promptHashOf` | 消息落 DB 行；web 写死 harness 白名单；重发读屏代替会话记录 |
| 编排 | `validateOrchestration`、`ORCH_MAX_DELIVERIES` / `ORCH_MAX_FORKS`、`evaluateBatch`、`MemorySinkSurface`、`postJson` | 另起图校验/投递裁决；webhook 出站绕过 `postJson`；记忆写 coordinator 仓 |
| 附件/路径引用 | `attach` / `pathRefs` / `images` 槽 | server/web 自拼宿主表达式；web 反解表达式；ingest 里扫图 |
| 项目文件索引 | 打开选择器 `?fresh=1` 旧账先出 + 后台增量重建；`.git/index` 指纹重验 | 用 chokidar watch 源文件；常驻索引 |
| pane 定位 | `TERMINAL_LOCATOR_ENV`、`paneEnvSource`、`PromptTerminal.paneOfSession`、标题+cwd 回落 | 定位不到猜 pane；web 按项目/时间猜绑定 |
| 对话面板 | `SessionMessages` 查 `hook_events`；`ackedEventId` 认领；`delivered` 不可删 | 对话内容落库/复制存储；按文案优先认领 |
| 渲染块 | `VISUALIZATION_PROTOCOL`、`visualizeSegments`、`/visualizations/fragment` 白名单、sandbox iframe、`maxFragmentBytes` | 任意文件读取口；非 sandbox iframe；面板靠模型记性 |
| 改动汇总 | `edits` 槽 + `?since=&until=` | 从 `hook_events` 读 `tool_input`；超限假装全份 |
| 会话列表 | `byActivity`（前端）、`listWithCounts` 的 `autoDeleteAt`、`isArchivedSession`、`shellDiscardedByHost` | 服务端按活动序排；默认查询归档区 |
| 提醒/外发 | `idleSignals`、`notifyPayloadFor`、`NotifyFanout`、`resolveNotifyTarget`、`postJson`/`postMultipart`、`sendViaGate` | 失败抛进 ingest；自动禁用通道；另写通知文案 |
| 阻塞问答 | `QuestionTracker`、`questions` 槽、层② `sendKeys` 白名单 | 作答绕过键序白名单；待答时输入面可用 |
| 会话活动 | `ActivitySurface`、`ActivityTracker`、`useSessionActivity` | 从事件账重建已移除清单；codex 摆空壳 |
| 旁路会话 | `side_questions`、`sideQuestion.answerOf`、读屏验屏收尾 | 盲打 ctrl+c；关面板后继续投递 |
| 中断 | `interruptMarkerAt`、`canInterrupt`、键梯子 `ESC_KITTY → 裸 ESC → Ctrl+B` | 用转录标记作确认判据；把裸 ESC 当唯一手段 |
| 模型/思考强度 | `dbModelFactResolver`、`HARNESS_SESSION_CONTROL[<harness>].effortLevels`、`MessageDeliverer.setEffort`、`sessionEffort` 帧 | 表外档位打键；读运行时 cap 进表 |
| 项目 harness / 新会话 | `projectHarnesses`、`ResumeCommandSpec.minVersion`/`cardAt`、`canStartSession`、`HarnessPicker` | marker 探测代替 init 选择；web 认 harness 名分叉 |
| 压缩态 | `HARNESS_COMPACTION`、`deriveSessionStatus` 的 `compacting`、`isSessionBusy` | 另拼「会话忙」判据 |
| 启动条目/进程注入 | `launch/core.ts`、`startLaunchAutostart`、`process-inject` hook、`GET /launch/sandbox-capabilities` | 双门各写执行核；web 自判 sandbox 能力；`harness='process'` 进 `HARNESS_NAMES` |
| 实时画面 | `runtime/screen/registry.ts`、`subscribeScreenLifecycle`、Rust sidecar、`/screen/ws` `/screen/signal`、`FloatingWindow` | 采集降级链；另起 WS；web 自拼入口可用性 |
| 首页仪表盘 | `/events` 的 `dashboard.*` 帧、`DashboardRateCache` | 第二条 EventSource；按请求扫 `hook_events` 时间窗 |
| 内置 MCP | `BUILTIN_MCP_SERVERS`（audience/roleRepo 分面）、`POST/GET /mcp[/<server>]`、`POST /projects/:id/mcp/builtin` | 设 CLI 子命令；user 档安装入口复活；普通项目默认自动写配置 |
| 超级代理仓 | `needsFactoryApply`、`meta.factoryStamp`、`refresh-factory` | 升级时无条件重写；碰用户自建文件；weave 代提交 |
| 资源管理 | 市场副本/安装卸载/启停三层；`needsInit` / `initVersionBehind` | 越级删除；同步域代写 init |
| 接口日志 | `daemon/api-log.ts` 挂 `weaveRequestHandler` 单点 | 同步写日志拖慢请求；凭据/请求头落盘 |
| 位置即 URL / AI 助手 | `lib/route.ts`；`lib/ai.ts`、`local/ai.json` | 视图态进 URL；另写流式解析 |
| tooltip 文案 | 只说功能一句话 | 括号补注实现原理 |
| 时间戳 | `formatTime` / `formatStamp` | 裸切 ISO 字符串 |

## 3. 验证命令（每项修复后）

```bash
npx tsc -b
(cd packages/weave-core && npx tsc --noEmit)
(cd packages/weave-harness && npx tsc --noEmit)
(cd packages/weave-server && npx tsc --noEmit)
(cd packages/weave-server/web && npx tsc --noEmit)
npx vitest run --maxWorkers=1 --dir packages/weave-server <相关测试路径>
# 必要时：npx vitest run --maxWorkers=1 --dir packages/weave-harness
node scripts/privacy-scan.mjs --staged
```

- 根 `npx tsc -b` 与各包 `npx tsc --noEmit` 都要过（core 先于 harness）；web 有独立 tsc，改 web 必须另跑。
- 测试必须限定主工作区 `--dir`（避免 `.claude/worktrees` 陈旧副本）；高负载下 `--maxWorkers=1`。
- 提交：显式路径暂存（不 `git add` 整个目录以免带入并行会话改动）、`git show --stat` 复核；提交直接落 main（2026-12-11 裁决）。

## 4. 报告形态

```
## 架构核查报告（基线 <sha>）
- 范围：<改动文件/目录>
- 通过项：<维度：结论>
- Findings（按 severity）：
  | # | severity | 规则出处 | file:line | 实况偏差 | 根因 | 影响面 | 修复顺序 |
- 修复记录：<每项：根因、改动、验证证据>
```

## 5. 与其他 skill 分工

- 接入新 harness / 补槽 / 改 harness 能力面 → `weave-harness-onboarding`（本 skill 只做全仓架构核查与修复）。
- 业务项目运行时事实 / Runtime Evidence / 架构知识提案 → 内置 skill `weave-architecture`（MCP `/mcp/architecture`）。
- AI 助手提示词 / 内置 MCP 面保鲜 → `weave-ai-context`。
- dashboard tips 增删改 → `weave-tips`。
- 本机个人架构评审 skill（`zj-code-arch-review-repair`）不入库；项目级架构核查以本 skill 为准。
