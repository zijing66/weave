---
name: weave-harness-onboarding
description: "给 weave 接入一个新 coding-agent harness 的通用操作手册，同时是本仓 harness 抽象纪律的唯一约束（接入与存量改动都适用）：core 的 HARNESS_NAMES 是全仓唯一名单来源，11 张按 harness 分键的表（9 张 HARNESS_* + INJECTABLE_EVENTS + TITLE_EFFECTIVE_EVENTS；10 张 satisfies + HARNESS_SHELL_DISCARD_GRACE_MS 为 Record）编译期逐表催补；harness 包按 25 槽能力面实现（不支持也是面，逐槽判定与实现规则见 references/slots.md），server/cli/web 只装配、不写 harness 名分支/列表/静默回落 claude；API 同路径 + 显式上下文参数（sessionId/projectId/harness，字段统一 harness，禁止缺省）；前端复用共享基元与能力矩阵，不新增 harness 专属组件，镜像表是存量债。附完整走查清单（core → harness driver → init 模板 → 首装引导 → 验证纪律）与一个已落地的完整案例（antigravity CLI，含全部实测坑：hooks 形状、判活缺口、撞车点）。当任务涉及接入新 harness / 给 weave 加新 coding-agent 支持 / 评估某 CLI 工具能否接入 / 实现或补全某个能力槽（capture、logs、messaging、liveness、narration、config……）/ 存量改动或重构触及 harness 能力面、server 路由、web 组件或 API 调用（抽象纪律、上下文契约、组件复用、镜像同步、旧字段兼容清理自检）时使用。"
metadata:
  version: "0.5"
  author: weave
---

# weave 接入新 harness（通用手册）

把一个新的 coding-agent CLI（claude / codex / antigravity / 未来的任何工具）接入 weave。本 skill 是接入工作的通用操作手册：先读 §1 架构铁律（接什么都要守），再按 §3 走查清单执行，§4 是一个完整落地案例（antigravity，2026-12-05）。

**动手写任何槽之前，先读 [`references/slots.md`](references/slots.md) 里该槽的接入规则**（判定 / 实现要点 / 坑）——逐槽的「做不做、怎么做、参照谁、坑在哪」都在那里；接口字段权威 = `packages/weave-harness/src/driver.ts` 与按槽域拆分的 `driver/*.ts` 的 interface 原文（`driver.ts` 保留能力清单/驱动/注册表与 re-export）。全仓架构开发规范与提交前自检见 `weave-architecture-review` skill（不挂 git 钩子，人工按检查单执行）。

## 0. 本仓抽象纪律（接入与存量改动都适用）

> 评估定案与分阶段收敛计划见 `docs/plan/harness-abstraction-convergence.md`；站立规则见 `CLAUDE.md` ## Architecture 与 `docs/ARCHITECTURE-DETAIL.md` §26。

### 0.1 接入面边界

- **接入面只管属性声明与方法实现**：core 的 `HARNESS_*` / 按 harness 分键的表 = 属性声明，harness 包 = 槽方法实现，server/cli/web = 只装配、只传语义参数。
- **禁止**在 server/cli/web 写 `harness === 'claude'` / `!== 'claude'` 分支、`['claude','codex']` 列表、`?? 'claude'` 静默默认、按 harness 名开新路径；harness 专属格式/路径/键形不得写进 server/cli/web。
- 缺上下文时由 `sessionId` / `projectId` 查库派生；**缺省由项目已接入 harness 派生（如 `/new-session` 取首个可启动），不回落 `claude`**；派生不出 → 400 并说明，不猜（`/new-session` 无可用可启动 → 501）。错误语义沿用 `/new-session` 口径：非法值 400、未接入 409、已接入但起不了 501；无 `.weave/config.yaml` 的老项目由 `projectHarnesses` 回落注册表首个（当前 claude，带 `inferred`）属存量兼容。
- 字段名统一 `harness`；旧名 `agent` / `runtime` 已删除（P2 清理，无兼容读），新接口不得再起别名（`/assets`、`/widgets/fragment` 旧 `path`/`project` 参数同理）。
- 「不支持也是面」：messaging 面内不支持通道为 null 时由 `MessagingSurface.unsupportedReasons` 按 `MessagingChannel` 键给原因；其余槽的置灰原因归能力矩阵/对应面字段，不得摆空壳；前端按能力矩阵渲染，不按 harness 名判。
- **后端复用（细则见 §26）**：`daemon/start.ts` 与 `daemon/dev-entry.ts` 只调 `daemon/boot.ts` 的 `bootDaemon`（启动生命周期与公共装配已收口；`runStartupLifecycle` / `UPGRADE_TASKS` 在 `daemon/startup-lifecycle.ts`；tracker 装配在 `boot-trackers.ts`）；`hooks/message-deliverer.ts` 按通道/职责拆分并保持唯一裁决单点（`hooks/delivery/*`）；`driver.ts` 能力槽接口按槽域拆在 `driver/*.ts`（`driver.ts` 保留能力清单/驱动/注册表与 re-export）；`daemon/claude-liveness.ts` re-export 壳删除、统一走 surfaces/registry；`install/global-config.ts` 的 skill/plugin 聚合按槽枚举；CLI 按槽装配；后端超大文件按计划 §2.5 按功能域拆分（≥800 行必须拆，登记豁免须用户批准；当前已清零），拆分不改 API 路径与响应。

### 0.2 API 上下文契约

- **同一路径 + 显式上下文参数**区分后端逻辑：实体维度用路径参数（`/sessions/:id/*`、`/projects/:id/*`），harness 维度用 `?harness=` 或 body `harness`（与 `/harness-config/*?harness=` 一致）。
- 组件传实体 id（`projectId` / `sessionId`），服务端查库得路径；不让前端传原始路径（`/assets`、`/widgets/fragment` 只认 `projectId`；`/visualizations/fragment?path=` 是 fragment 绝对路径非项目路径）。
- 枚举从单源派生：MCP 工具 schema、zod/JSON Schema 校验、矩阵接口一律取 `HARNESS_NAMES` / `isHarness`。
- 新增接口先查既有路径能否参数化复用，不为单个 harness 开新路径。
- 每个 harness 相关入口（读写）都要有显式 `harness` 或实体上下文；缺上下文返回 400 并说明，响应字段统一 `harness`。

### 0.3 前端组件复用与镜像债

- 新控件先查 `components/ui/`（22 个基元，含 `table.tsx`；`ConfirmDialog` 在 `components/ConfirmDialog.tsx`，不在 `ui/`）；弹层/对话框走共享基元（`AnchorPopover` / `ConfirmDialog` / `Dialog` / `Overlay`），不各自 `fixed inset-0` + `createPortal`。
- 弹窗/分屏/拖拽复用已落地的 `components/popup/core/*` 与 `PopupWindowPage` / `PopupWindowChooser` / `PopupWindowsPanel` / `PaneLayoutGrid` / `usePaneDrag`（`pane-layout.ts` 唯一实现在 `popup/core`），不另起窗口记录、布局或拖拽模型。
- 不新增 harness 专属组件、硬编码 harness 列表或默认 claude；从会话/项目/能力矩阵取 harness。
- 服务端状态统一 TanStack Query + SSE 失效；`useState + useEffect` 只留 UI 态（新增 `useEffect` 内调 API 即违规）。
- 巨型组件按职责拆；picker / 文件浏览 / 预览脚手架合并为共享组件（计划 P1-2）；**超大文件口径（计划 §2.5）**：源码（不含测试/i18n 字典/生成物）≥500 行纳入盘点、≥800 行必须按功能域拆分（登记豁免须用户批准，当前已清零）；域模块持有自己的状态与职责，主文件只做组合与公开入口，禁止整段方法外移 + 同名 wrapper、`xxxIn` 别名等机械搬迁。
- web 数据镜像已退役（`harness-meta.tsx` / `lifecycle.ts` / `lifecycle-mirror.test.ts` 已删除）：元数据经 `/capabilities` 的 `harnesses` descriptor 下发（`lib/harness-catalog.ts` 统一消费），图标/动效/配色保留 web 展示资产（`lib/harness-visuals.tsx` 按 `styleToken` 索引，含 `HarnessIcon.tsx`、`index.css` 动效与 agy `runningIcon`）。statusline 类型直接 `import type` 自 `@weavecode/harness`，运行时词表随 `/capabilities` 的 `statuslineVocabulary` 下发。

### 0.4 改动自检（提交前）

1. grep 本次改动：`=== 'claude'`、`!== 'claude'`、`?? 'claude'`、`|| 'claude'`、`harness: 'claude'`、`['claude','codex']`、`(asset|plugin|pluginState)Surface(For|Of)\('claude'\)`、`/.claude/`、`enum: ['claude','codex']`、`agent ??`、`runtime` 新字段（**存量 DB 迁移与测试夹具除外**）。
2. 每个 harness 相关入口（读写）：有显式 `harness` 或实体上下文吗？缺上下文会 400 吗？错误语义 400/409/501 对吗？
3. 组件：复用了既有基元/共享组件吗（`components/ui/` 含 `table.tsx`、`components/ConfirmDialog.tsx`、`components/popup/**` 共享弹窗模型）？有没有新起 harness 专属分支或硬编码列表？新增 `useEffect` 内是否调 API？是否出现 `fixed inset-0` + `createPortal` 或自建 Dialog/Overlay？改到的源码文件是否 ≥800 行且未按功能域拆（豁免须用户批准，计划 §2.5）？
4. 元数据：改到 core `HARNESS_*` 表了吗？服务端 descriptor 自动跟随；web 展示资产按 `styleToken` 查表，不镜像数据表。
5. 能力闸：新增/改动槽时 null 是否配齐原因（messaging 面内不支持通道 = `MessagingSurface.unsupportedReasons`，其余归能力矩阵/面字段）？前端是否只读能力矩阵？
6. 活体验证：只读探针，**daemon 由用户手动启动**（会话不代启；需停必须优雅停机，不硬杀）；测试隔离，不碰真实配置/令牌/超级代理仓。
7. 验证命令：根 `npx tsc -b`、各包 `npx tsc --noEmit`（core 先于 harness）、`cd packages/weave-server/web && npx tsc --noEmit`；相关 vitest `--maxWorkers=1` 并限定主工作区 `--dir`（PowerShell 通道）。

## 1. 架构铁律（接入任何 harness 都不变）

### 1.1 名单单源 + 编译器催补

- **`packages/weave-core/src/harness.ts` 的 `HARNESS_NAMES` 是全仓唯一名单来源**。加 harness = 这里加一项，`type Harness` 从它派生（不手写 union）。
- 读侧判据全仓统一用 `isHarness(value)`——**不得写 `x === 'claude' || x === 'codex'`**（加 harness 必漏改）。
- 同文件的 11 张按 harness 分键的表**编译期逐表催补**（9 张 `HARNESS_*` + `INJECTABLE_EVENTS` + `TITLE_EFFECTIVE_EVENTS`；其中 10 张 `satisfies Record<Harness, …>`，`HARNESS_SHELL_DISCARD_GRACE_MS` 为类型注解 `Record<Harness, number | null>`）：`HARNESS_EVENTS`（事件词表）/ `HARNESS_TOOL_EVENTS`（回合在跑信号）/ `INJECTABLE_EVENTS`（可注入事件）/ `TITLE_EFFECTIVE_EVENTS` / `HARNESS_DIRS`（项目目录）/ `HARNESS_INSTRUCTION_FILES` / `HARNESS_LOCAL_INSTRUCTION_FILES` / `HARNESS_LIFECYCLE`（open/turnStart/close/sessionMarkers/sessionExit/subagentStop）/ `HARNESS_SHELL_DISCARD_GRACE_MS`（空壳豁免窗，判不动给 null）/ `HARNESS_COMPACTION` / `HARNESS_SESSION_CONTROL`（mode/model/effort 词表）。漏加即编译失败，照着编译错误逐表填。
- 表取值原则：**实测过才写死，没实测就如实空**（`closeFailed: []`、`TITLE_EFFECTIVE_EVENTS: []`、grace `null`）——不冒充分类，缺行比错行好。

### 1.2 25 槽能力面（driver.ts 是槽清单唯一权威）

- `packages/weave-harness/src/driver.ts` 的 `HarnessCapability` 是槽清单唯一权威（init/events/assets/resume/detect/plugins/pluginState/messaging/questions/capture/statusline/logs/config/edits/images/promptOrigins/narration/commands/provision/liveness/rewind/activity/usage/widgets/recap）。
- **逐槽判定与实现规则见 [`references/slots.md`](references/slots.md)**——每槽三样：判定（什么事实决定做不做）/ 实现要点（接口关键项 + 参照谁）/ 坑（实测踩过的）。接口形状以 `driver.ts` 与 `driver/*.ts` 的 interface 原文为准（按槽域分文件），规则文件不复制定义。
- **「不支持也是面」**：messaging 槽必须注册，面内不支持通道置 null 并由 `MessagingSurface.unsupportedReasons` 按 `MessagingChannel` 键给原因（前端才答得出「为什么置灰」）；其余槽的置灰原因归能力矩阵/对应面字段，不许摆空壳。
- `HARNESS_DRIVERS satisfies Record<Harness, HarnessDriver>`（`registry-wiring.ts`）编译期催补——driver 不实现全部槽，capabilities 按实现清单声明。
- server/cli/web 只做装配编排、不写 harness 硬编码（禁止项与自检见 §0）：harness 专属格式/路径/键形不得写进 server/cli/web，落 `weave-harness/src/<harness>/`。`HARNESS_INSTALL`（install.ts）、`HARNESS_INIT_FILES`（init/generated.ts）、cli 的 `HARNESS_INIT_TEMPLATES`（weave-cli/src/init/wiring.ts）各加一行。
- 新建 `packages/weave-harness/src/<harness>/` 目录：home.ts（家目录解析，测试注入用）+ detect + resume + liveness + events + capture + logs + messaging 是第 1 阶段最小闭环的八件套。

### 1.3 验证纪律

- 改 core 导出后先 `npx tsc`（weave-core），harness 的 tsc 读 core dist——次序错了满屏假错误。
- **tsc 有多个**：core/harness/cli/server 各自包内跑；web 另跑（包根 tsc 不查 web/）。
- 测试高负载加 `--maxWorkers=1`，用 PowerShell 通道（bash 会挂死）；vitest 限定主工作区 `--dir`（避免跑到 `.claude/worktrees` 陈旧副本）。
- **每完成一部分立即路径限定提交**（`git commit -- <路径>`），不攒大提交。
- 实机验证优先 headless 单发：`<bin> -p "<prompt>" --output-format json`——hooks 触发集、payload 形状、落盘结构全从它取证。
- **daemon 由用户手动启动**：会话不代启 daemon；需要停止时必须优雅停机（不硬杀）。测试隔离：不碰真实配置/令牌/超级代理仓（用临时 home/隔离 root）。
- 具体命令：根 `npx tsc -b`；各包内 `npx tsc --noEmit`；web `cd packages/weave-server/web && npx tsc --noEmit`；相关 vitest `--maxWorkers=1 --dir <主工作区>`。

## 2. 六个必查的坑（新 harness 常见撞车点）

1. **hooks 形状**：各宿主 hooks 声明文件形状不同（claude 三层 `hooks.<Event>=[{matcher,hooks}]`；codex `{"hooks":{"<Event>":[…]}}` nested + trust 哈希；其它可能顶层事件名）。**先跑一次实测**再写 capture——形状错了宿主报 unmarshal 错。
2. **hooks 共享面**：宿主配置可能被 IDE/GUI 等多面共享——capture 写入必须幂等、只动自己的组（marker 判据 = 命令路径段）、清扫严格带标记删除。
3. **判活缺口**：没有 pid 注册表/锁文件的宿主，判据分层——weave spawn 自记 pid（kill 0）+ 查无登记当未知**绝不误判死**；`HARNESS_SHELL_DISCARD_GRACE_MS` 给 null 走保活期。**判活闭环铁律（2026-12-07 用户点名）**：liveness 槽不许交付「恒空图/恒未知」降级实现——交付前必须找到宿主自己的存活判据并实现它（agy = `presence/<id>.lock` 独占探针 + 90s 宽限三态 ce902582、codex = thread-writer-locks、claude = pid 注册表；**全都没有**才准「恒未知」，且要在能力矩阵/说明里写清找过什么）。自查问句：**liveness 面真的能输出 true/false 吗？恒空图 = 关 pane 按钮/虚线框/绿标全部失明，不是「如实」是「没做完」**。server 装配层再并上 headless 实例账（见 §4.1 判活段）。
3b. **未建档实例（懒建档宿主）全链核查（2026-12-07 用户点名；2026-12-08 随占位合成退役改口径）**：sessionId = instanceId（未建档实例被当发送/操作目标）会撞上所有「按库行查」的路径——keysTarget（关闭/中断/作答 404，2ea2958a）、消息域 send()、hooks 闸、思考强度档位词表（`effortLevelsOf` 按最新事件 source 判 harness，零事件 = 空词表 ⇒ `/effort` 恒 400，4e037042）。自查问句：**懒建档宿主首条消息前，启动条目可见、判活、关 pane、投递四条链都通吗？对话控制行（模式 / 思考强度）打得进去吗？**修一处（如 send 的 unboundInstanceOf）时其余同坑点要一起对账——键序注入域（keysTarget）的 404 落点与消息域是同一个未建档实例坑，两处都经实例账解析身份。
3c. **Stop 载荷必须带收尾正文（lam，4bea69d9）**：claude/codex 的 Stop hook 原生带 `last_assistant_message`，别的宿主未必（agy 载荷只有 termination_reason/last_user_input/model）——对话面板的收尾气泡靠它出，旁白面补采的最终回答段也靠它归位。自查问句：**归一后的 Stop 事件 `raw.last_assistant_message` 有正文吗？没有 = 对话面板每轮的回答气泡缺失，旁白段全部降级为「过程输出」灰泡——普通回答被当中间输出，用户读感就是「回复丢了」**。修法范式 = 归一时尾读转录补正文（narration 同一文法、有界尾读、worker 线程、读不到不猜），别去动 capture 订阅集或兜底让位规则。
3d. **回合开合必须有宿主自己发的信号（2026-12-15 用户点名）**：`HARNESS_LIFECYCLE.<harness>.open` 是事件链的分组头，回合开合不能只靠它——它若不由宿主 hook 发出、而是靠转录兜底轮询合成（agy 的 UserPromptSubmit），到账时刻就与宿主 hook 是竞态；而回合收尾判据含会话起落标记（`SessionStart` 算收尾），宿主的 `SessionStart` 若在首条 prompt 时才发，首个回合会整轮被判「已收尾」（卡片显示就绪、停止按钮不可用，agy 实例）。**必填项 `turnStart` 逐 harness 回答「宿主开始干活时发什么事件」**（没有就写空；agy = `PreInvocation`），编译器催补。自查问句：**新建会话后的首个回合期间，卡片是「运行中」吗？把实测到的事件顺序写进服务端回放测试（`hooks-server.test.ts`）了吗？订阅着的 hook 宿主真的会发吗（agy 的 PreToolUse / PostToolUse 订阅着但从不触发）？**
3e. **工具名形状与 computer-use 自动预览（2026-12-19）**：MCP 工具在 hook 载荷的 `tool_name` 是 `mcp__<server>__<tool>`，日志/转录兜底里的 MCP 调用项若以 `server` + `tool` 给出，归一时必须拼成同一形状——否则 web 按工具名识别的公共行为全部失灵。**computer-use 类工具（`computer` / `cua_repl` / `mcp__playwright__*` / Skill·Bash 里的 `playwright-cli`）开跑会自动开实时画面**（判据 `isPreviewTool` 在 `web/src/components/preview/preview-target.ts`，同会话 60s 冷却）；自动触发同时认 `PreToolUse` 与 `PostToolUse`（宿主可能只订阅 PostToolUse）。新 harness 若有 computer-use 类工具，工具名要落进该判据或同步扩判据。
4. **指令文件撞名**：`AGENTS.md` 这类生态共用文件会被多个 harness 认——detect 的 markers 不认撞名文件（防假阳性），instruction 链归属记 DECISIONS.md 裁决。
4b. **init 指令文件写入 = local-first（2026-12-12 评估定案）**：目标 = 工作区零污染 + 用户已有规则不丢 + weave 规则块可读，三者冲突时的取舍是 harness 知识，唯一实现 = `weave-cli/src/init/instruction-files.ts`（writeInstructionFiles）+ `git-exclude.ts`（免登记清单从 core `LOCAL_INSTRUCTION_FILES` 派生）。**claude 基准**：托管块恒写 `CLAUDE.local.md`（宿主 append 语义与 CLAUDE.md 叠加，共享文件零接触）。**codex 两难别好心改坏**：根目录已有 AGENTS.md 时块**并入共享文件**而非写 `AGENTS.override.md`——codex-rs agents_md.rs 的 candidate_filenames 命中即返回，override 一存在用户自己的 AGENTS.md 就不被宿主读取（「零污染」与「规则可读」二选一，现行选保规则）。**指令文件写入应按 core 表驱动**：`HARNESS_LOCAL_INSTRUCTION_FILES` / `HARNESS_INSTRUCTION_FILES` 已有 core 行，`writeInstructionFiles` 应遍历选中 harness 的表写入，不再按 harness 名拼分支（现 claude 一支 + codex/antigravity 共享 `AGENTS.md` 一支是存量实现，`executor.ts` 仍按名传参）。新 harness 只补 core 表行；若写入器仍是按名分支，接入时顺手改为表驱动，**不要再加一个 harness 名分支**。agy 读 AGENTS.md 与 codex 撞名共享、override 语义同构。**穿透例外**：存量 symlink（AGENTS.md→CLAUDE.md）穿透写入落 CLAUDE.md（executor.ts 维持现状裁决）——块原位替换、块外逐字节保留，「零污染」承诺以此为准。
5. **cwd 判据**：日志源（拉取式兜底）要按 cwd 白名单过滤，但转录/库文件未必带 cwd——先探宿主落盘里 cwd 藏在哪（executor metadata / log 文件 / 会话库 blob），实测到「跨库恒成立」的提取法再写。
6. **实例身份绑定断链（2026-12-08 codex 双卡定案）**：宿主会话 id ≠ 进程号 ≠ 终端实例 id——hook env 的 `WEAVE_INSTANCE_ID` 只在「hook 生在会话自己进程树内」时可信（实测判据，不照抄同类宿主结论——agy 曾照抄 codex 的「共享 daemon 失真」被推翻）；hook 由共享进程代跑的宿主要另走确定性身份通道（`ResumeCommandSpec.precreate` 预建；spawn 时 id 已知一律经 `spawnInstance` 的 `opts.harnessSessionId` 建行即绑、先绑再推快照——2026-12-09 统一收口，绑定晚一拍 = 占位卡），否则占位卡永不退场。自查问句：**新建会话发首条消息后，列表是单卡且终端按钮转绿吗？出现「真会话 + 永久占位」双卡 = 身份通道不成立**。详见 slots.md 横切规则 11。

## 3. 走查清单（按序执行）

### 第 0 阶段：装机与摸底

1. 装机（公司网络下载走 Clashmi 代理：node 起 TCP listener 顶替 GUI 握手拉起 clashmiService.exe）；headless 单发跑通最小回合。
2. **认证摸底**：官方支持哪些认证路（OAuth / API key / ADC / 企业网关）；免登录路径的配置文件键形与 env 名逐字实测（写错值仍走 OAuth 是常见坑）。
3. hooks 实测：写最小 hook 脚本（`.cjs`——仓根 `"type":"module"`）配进宿主，跑 headless 看触发集与 stdin payload 全字段；TUI 事件集另测。
4. 落盘结构：会话库 / 转录 / 锁文件 / 日志的路径与行形全记下；cwd 判据实测。
5. 命令面：resume / headless / 中断键（Esc/Ctrl+C/后台化键是哪个——**后台化键不是中断**）/ 模型与 effort 旗标。
6. 全部定案写进本 skill 的案例节（§4）或 DECISIONS.md。
7. **接入可行性评分（要不要接的判定关，给出结论再进第 1 阶段）**——先过四道阻断闸（决定能否接入），再按评分模板打逐槽总分。第 0 阶段摸底 1–6 步就是评分的取证过程，先跑通关键路径再打分。**评分模板见 [`references/scoring-template.md`](references/scoring-template.md)**（槽 × harness 矩阵 + 关键路径阻断性表，直接复制开评）。

**锚定**：评分对象 = weave 的 harness 抽象面（`driver.ts` 槽清单 + core `HARNESS_*` 表）——每槽回答的都是「**weave 的这个面能不能接住这个宿主**」，不是泛评宿主优劣。**评分只有一份：逐槽打分**（未接入的 harness 也要全表评完，靠调研取证）；关键路径是从这份表里**抽取的子集**，不是另一套分。逐槽的判定与实现规则在 [`references/slots.md`](references/slots.md)。「不支持也是面」的槽（messaging 等，全 null 可接入）如实打低分但不拦——它们无阻断性，恰是抽象面的设计本意。

**第一层：阻断闸（不计分、一票拦截，决定能否接入）**——闸的判定压在关键路径槽上，逐条给「过 / 不过」+ 证据：

- **闸 1 装机/分发**：`HARNESS_INSTALL` 必须有可自动安装对象（公开发布的 CLI 包 / 可下载产物）。只有私有 npm、企业内网 CI 产物、桌面应用内嵌脚本等不可自动安装形态 → 暂缓/复议，等官方渠道可装机再评（zcode 实测踩中：npm private + GitLab CI SEA + 桌面内嵌 `zcode.cjs`）。
- **闸 2 运行时依赖**：宿主 `engines`/最低运行时高于 weave 伞包 floor（`packages/weave/package.json` 的 engines）且无法按版本门控 → 拦；可门控则放行，但须显式裁决（抬 weave floor / 按宿主版本门控）并写进落地条件（dsh 触及：0.2.2-rc.5 锁 node ≥24.9 vs floor 22.5）。
- **闸 3 关键路径完整**：`① 起会话 → ② 认证 → ③ 认会话 → ④ 续会话` 会话主干四环逐环确认对应槽 ≥1 分——任一环 0 分 = 主干断裂，接不了（起不了会话、认不了会话或续不了会话，其余槽全满分也无意义）；「装机」由闸 1 把守、不计分。
- **闸 4 事件回流**：表 B ⑤ 环（events 槽与落盘面 narration/logs）至少一条 ≥1——两条全 0 = weave 看不见会话（事件采不到、转录读不了），接不了。表 B ⑥–⑧（detect / init / 引导）是生态与装配检查，阻断时记入落地条件/复议条件，不属阻断闸。

**第二层：逐槽评分（唯一评分表）**——槽清单以 `driver.ts` 的 `HarnessCapability` 为唯一权威（**现 25 槽**；CLAUDE.md 已同步为二十五），逐槽打分，每槽 0/1/2（2=实测可用、1=有替代路径/未实测、0=缺失或不可达；非 2 分必附证据与分级），满分 50。**未接入的 harness 也全表评**：装上试跑过的槽记实测证据，装不上的槽按调研取证记【计】/【未】分。**调研取证优先级 = 官方文档 > 安装文件（二进制/包内 schema、changelog、README）> 网络搜索**——高优来源与低优来源冲突时以高优为准，冲突本身记进证据。评分示例（节选）：resume 槽判据 = `--resume` 类语义存在且续跑不重置模型/模式；messaging 槽判据 = 程序化输入通道存在（全 null = 1 分显式缺席，不是 0）。

**关键路径抽取（从上表抽子集、不加新分，重点 = 阻断性）**——关键路径无独立分：从逐槽总分里抽取关键槽位，逐格答「阻断 / 不阻断」，**重点强调的是阻断性事项（决定能否接入）**，不是再算一次分。抽法 = 会话主干四槽（resume 无头单发形态 / 会话标识 / 续跑 / provision 认证）+ 回流两槽（events / 落盘面）+ 生态两槽（detect / init 指令链），去重后 7 个槽；闸 3/4 押在主干四环（①–④）与回流环（⑤）上，生态两槽作落地条件检查、不属阻断闸。

**第三层：总分档位**（闸全过才看）：逐槽总分 ≥24 接入；18–23 建议接入（附条件写明）；12–17 记档待宿主补能力后复议；≤11 明确不接并写明理由。档位线 = 总分的 50%/38%/25% 三档（24/18/12 ≈ 48 的 50%/38%/25%——过半即可议接入，越线越严）。

**版本稳定性风险项**（不拦、写进复议条件）：宿主处于 rc/pre-release 且版本漂移快（数月内十余版、deps 增减），实探基线易过期——评分注明基线版本与漂移量，接入前重核。

- 评分结果以 `docs/HARNESS-ONBOARDING-SCORE.md` 的逐槽制（/48）为准；评分表随定案落 DECISIONS.md，复议条件写明（如「宿主发布 pid 注册表即重评」）。
- **评分不是走形式**：某项给 0 必须附实测证据（哪个命令、什么报错）——「可能可以」当 2 分是本关最常见失真；闸的判定同样要证据，不许「应该能装」当「过」。

**槽位成熟度（逐槽分数的接入后重测）**

抽象面共 **25 槽**（`driver.ts` 的 `HarnessCapability` 唯一清单）。接入前的逐槽评分（0/1/2）答「能不能接」；接进去之后同一张表逐槽重建成 0–4 深度段——规划下一阶段（哪些槽从 2 提到 3）与覆盖度汇报用它，**不作接入门**（未接入的 harness 无成熟度可言）：

| 分段 | 含义 |
|------|------|
| **0 未注册** | 违规态——接入了却没声明面，编译期 `satisfies` 催补兜住，正常不应出现 |
| **1 显式缺席** | **仅限宿主真不支持**——null / 不挂 capabilities + 能力矩阵/对应面字段说清「宿主侧无此概念」（messaging 面内不支持通道由 `MessagingSurface.unsupportedReasons` 给原因）；宿主支持却未建 = 违规待办（见上「接入后的槽位义务」），不是合法态 |
| **2 基础面** | 最小实现跑通，未过实测走查（接入口径 1 分的槽至多到此） |
| **3 实测面** | 第 0 阶段摸底取证过、坑已记 slots.md / DECISIONS（接入口径 2 分的槽应至少到此） |
| **4 深度面** | 可选接口项齐 + 生产校验 / 边缘覆盖（如 claude 的 rewind 双信号、questions 预览形态） |

满分 24×4 = **96**，合法下限 24（全缺席面）。**成熟度与接入前评分是同一张槽表的两次测量**：接入前靠调研打 0/1/2（档位线 /48），接入后逐槽重建成 0–4 深度段（/96）——换算关系：接入评 2 分的槽成熟度应 ≥3、1 分的槽 ≤2，对不上即「闸说能接、面还没建」或「评高了」，逐槽对账即是第 1 阶段开工依据。

**面清单变更时评分法联动维护（跟随代码自动升级）**：`HarnessCapability` 槽清单是唯一权威，增删/改面时同步三处——① 评分表分母（槽数 × 2，现 24 × 2 = 48）与成熟度分母（槽数 × 4，现 96），已接入各席两账重算；② 关键路径抽取清单（新面若属会话主干/回流/生态三组则纳入抽取）；③ `references/slots.md` 与评分模板（`references/scoring-template.md`）的逐槽行。**四道闸不随槽清单自动变**——只有新面改变了「能不能接住会话主干」的答案时才动（如新增某槽成为无头单发的硬前置）。评分文档（docs/HARNESS-ONBOARDING-SCORE.md）的评分总表随之刷新。

**「怎么评才算能接入」——判据一句话**：四道闸全过，且逐槽总分 ≥18（满分 50）。≥24 = 直接进第 1 阶段；18–23 = 也能接，但落地条件必须先落档（闸 2 裁决 / 实测补位承诺）；12–17 = 记档复议；≤11 或闸任一不过 = 不接（写明理由与复议条件）。**判据的锚永远是闸 3 的会话主干**：总分只是全表汇总，主干才是「能接」的本体——总分再高但主干环塌 0 的组合被闸 3 拦下；反过来主干全 2 分（四计分环共 8 分满，「装机」环由闸 1 把守不计分）而总分落在 12–17 是可能的（其余槽趋 0 → 落复议档，闸 4 只在 events+落盘双 0 时才拦）。

**接入后的槽位义务（用户裁决：支持就应当接入）**——「显式缺席」只许给**宿主真不支持**的槽，不给「还没来得及建」的槽。判定：宿主侧有数据/有命令/有事件 = 支持（如 codex 的 rollout 里有文件改动、/rewind 类语义、subagents 落盘）→ 该槽**必须建**，缺席 = 违规待办，不是合法态；宿主侧无此概念（如 codex 无 statusline、dsh 无计量字段）→ 显式缺席合法。**接入不是终点而是义务起点**：第 1–3 阶段走完只算「接上」，逐槽义务以「宿主支持面」为界——评分表每席的 1 分格就是待建清单，建完一格总分涨一格。

**成熟度 = 逐槽分数的接入后重测**：同一张槽表，未接入时靠调研打（0/1/2），接入后逐槽重建成 0–4 深度段（§下「槽位成熟度」）——不是两套账，是同一份表的两个时刻。

### 第 1 阶段：最小闭环

1. core：`HARNESS_NAMES` 加名 → 11 张表按编译错误逐表催补（§1.1）。
2. harness：新建 `<harness>/` 八件套（§1.2）——messaging 必须注册（不支持的通道置 null 并在 `unsupportedReasons` 给原因）。
3. 装配三处加行：`registry-wiring.ts` / `install.ts`（HARNESS_INSTALL）/ `init/generated.ts`；cli 的 `init/wiring.ts` 加 InitTemplate（照最简 harness：ensureDirs + copySkills 真执行，其余 skipNoFace）；指令文件写入按 core 表驱动（若 `instruction-files.ts` 仍是按名分支，接入时改为遍历表，不加 harness 名分支）。
4. **首装引导对齐**（产品要求，接入即带）：实现 `HARNESS_INSTALL`（装命令/官网）、`AuthProbeSurface`（认证态探测，可选非槽面）、`config.gateway` 子面、`ConfigSurface.modelSetting`、可选 `ConfigPermissionsSurface`（面缺席 = 步不出；三家均实现 ⇒ 实际四步）；配置页由服务端按能力面派生，**页面零改动、不加 web harness 分支**（`OnboardingCard` 已退役，现为 `ConfigSetupSteps`）。`canStartSession=false` 带原因下发。
5. 编译与测试全绿后分部分提交：core / harness / cli 各一笔（路径限定）。
6. server 侧装配应零改动（registry 派生）——复核消费点：session-probe 中断标记、narration-watcher 解析器选择。**narration 接入走 `NarrationSurface.lineParser`，存量债是 `narration-watcher` 的 claude 特判**；**session-probe 中断标记目前没有能力面**（server 仍直接调 claude/codex 专属函数），属存量分支债、待转录探测/中断标记子面补齐，接入时先登记/表驱动，不要求新 harness 实现不存在的子面。

### 第 2 阶段：对话深度

narration（转录行文法 + lineParser）/ commands（内建命令快照表 + 目录扫描）/ config（配置词表）/ usage / 模型与 effort 的层② 通道（`HARNESS_SESSION_CONTROL` 词表驱动）/ interrupt 键梯子（按实测的中断键组）。

### 第 3 阶段：投递与编排

messaging 补全（attach kinds / pathRefs / queuedPrompt 实测）/ forkExtract / statusline / 编排域接入。

### 第 4 阶段（可选）

宿主的一等程序化通道（如 ACP / stream-json 双向协议）——走通则 questions 槽可升级成程序化作答。

## 4. 案例：antigravity CLI（agy，2026-12-05 落地）

### 4.1 实测事实（1.5.24）

**免登录网关配置**（`~/.gemini/antigravity-cli/settings.json`）：

```json
{
  "modelProvider": "gemini",          // 只认 "gemini"；写别的值仍走 OAuth
  "customModels": {
    "<模型名>": {                      // key 就是模型名本身，不是任意别名
      "modelName": "gemini-4-carbon",
      "url": "gemini-api://<host>/models/<name>",
      "thinkingLevel": "high",        // low|medium|high|xhigh|max
      "modelFeatures": { "supportsThinking": true, "supportsToolCalls": true, "supportsImages": true }
    }
  }
}
env（spawn 进程级注入，launchEnv；2026-12-07 定案改走 config.json gateway 键，见下）:
  GEMINI_API_KEY=<key>                // 只认这个名字；不认 GOOGLE_API_KEY、不读 .env
  GOOGLE_GEMINI_BASE_URL=<网关地址>    // 不带 /v1beta，路径客户端自己拼
```

**env 持久化三落点实测**（agy 1.5.24，2026-12-07 活体推翻重写）：① settings.json 嵌套 `env` 块 = **不认**（`--settings '{"env":...}'` 报 `unknown setting "env"`，settings 合法键只有 modelProvider/customModels/statusLine 等——写入是死数据，结论保留）；② `~/.gemini/.env` = **不读**（那是 gemini-cli 的落点）；③ ~~Windows setx = 唯一持久化路~~（已退役）⇒ **唯一持久化落点 = `~/.gemini/config/config.json` 顶层 `gateway` 键**（cc-switch 同一落点，serde 字段族 enabled/url/apiKey/wireProtocol/customHeaders/models/modelOptions/defaultModel/caCertPath，`wireProtocol ∈ {genai, openai}`）。**认证层 https 闸**：远程 http url 被明拒（日志 `Ignoring admin settings: gateway URL ... uses plain http to a non-loopback host; use https`），例外 = 环回（localhost/127.0.0.0/8/::1 允许 http）——cc-switch 写的 http config.json 实际被 agy 忽略回落官方直连，它只对了一半。**生成路由不受该闸管**：`GOOGLE_GEMINI_BASE_URL` env（spawn 进程级注入，见 gateway-env.ts）指 http 内网网关直接 SUCCESS（终验 7.5s 出活、网关 TCP 10.x.x.x:80 实测）——这是 weave 的选路：零系统 env、零常驻转发器。**`GEMINI_API_KEY` env 硬闸仍在**：modelProvider=gemini 缺它 exit 1 秒退（launchEnv spawn 时从 `HKCU\Environment` 补读）。`AGY_LLM_GATEWAY_*` env 族（enterprise model gateway，要求 https）不采用——旧 env 残留会把 agy 引去 https 死路由，spawn 注入时须显式清零（见 §4.7 spawn env 注入纪律）。

**默认模型无可改键**（2026-12-07 实测）：agy 内置默认 `gemini-3.1-pro-preview`，实测 settings 顶层 `model` / `lastSelectedCascadeModel` / `lastSelectedCascadeModelOrAlias`（alias/model/串三形）/ `gateway.defaultModel` / `AGY_LLM_GATEWAY_TIER_*` env **全不顶**——网关模型必须 `--model` 显式传入。且 cc-switch apply 整档重写 config.json 会抹掉非它管的键（defaultModel 被抹实测 14:43）⇒ 模型来源要兜底 settings customModels 首键。网关认哪些模型名要真发一发才知道（LiteLLM 网关拒 gemini-3.1-pro-preview/gemini-3.1-pro、认 gemini-4-carbon/ftm-flash）。

**hooks（实测定案）**：形状 `{"hooks": {"<Event>": [{"type": "command", "command": "...", "timeout": 15}]}}`——**顶层必须有 `hooks` 键**（claude 式顶层事件名报 `cannot unmarshal array into ... JSONHookSpec`）；落点 `~/.gemini/config/hooks.json`（全局，与 IDE/GUI 三面共享）。**触发集按宿主形态分账**（同一宿主两套账，capture 订阅集取并集、归一层按形态容错）：headless `-p` = SessionStart / PreInvocation / PostInvocation / Stop；**TUI = SessionStart / PreInvocation / Stop——没有 UserPromptSubmit**（2026-12-07 实测：用户输入只在 Stop 载荷的 `lastUserInput` 里），工具事件待测。**TUI 无 UPS 是生命周期级坑**：`HARNESS_LIFECYCLE.open` 各表都是 'UserPromptSubmit'，`listWithCounts` 的 `last_ups` 判据查不到 ⇒ agy 会话恒 promptless、落 1h 快过期档被自动清除（详见 §4.6 生命周期档位）。Stop payload（camelCase）：`conversationId` / `cwd` / `transcriptPath` / `terminationReason` / `fullyIdle` / `lastUserInput` / `modelName` / `artifactDirectoryPath` / `continuationActive` / `error`。

**落盘**：会话库 `~/.gemini/antigravity-cli/conversations/<uuid>.db`（SQLite）；转录 `brain/<uuid>/.system_generated/logs/transcript.jsonl`（行型 USER_INPUT/PLANNER_RESPONSE/**ERROR_MESSAGE**，USER_INPUT 被 `<USER_REQUEST>` 信封包裹要剥；ERROR_MESSAGE = `{"source":"SYSTEM","type":"ERROR_MESSAGE","status":"DONE","error":"API error (attempt N)…","created_at"}`，重试逐条落行、无 PLANNER_RESPONSE 的弃回合里它是唯一证据——**行型清单必须含错误行**，漏了错误回合在对话与事件链里全隐形）；**cwd 判据 = 会话库 `executor_metadata` idx=0 blob 的 `file:///<cwd>` 段**；判活锁 `presence/<uuid>.lock`（只答存在不答身份）。headless `--output-format json` 自带 `conversation_id` / `usage` / `finished_reason`。

**命令面**：交互 `agy`（Bubble Tea + Kitty 键盘协议）；resume `-r <id>`；headless `-p`（**`-p` 会吞掉紧随其后的参数**——其余 flag 全放它前面、`-p` 带值置尾，空串 `-p=''` = 读 stdin）；`--model --effort --mode`；中断语义 Esc=取消 turn、Ctrl+C=停工具、**Ctrl+B=后台化（不是中断）**。语言服务的 `ListSlashCommands` RPC（`/exa.language_server_pb.LanguageServerService/*`）被 CSRF 闸锁（token 走 stdin 由父进程喂，第三方拿不到）——命令枚举只能静态取证 + 目录扫描。

**判活（2026-12-05 初版 → 2026-12-07 升级）**：初版曾「恒回空图」（历史记录，已被 §2 第 3 条推翻）；现行 = `presence/<uuid>.lock` 独占探针 + 90s 宽限三态（ce902582），`HARNESS_SHELL_DISCARD_GRACE_MS.antigravity` 按实测填。**并账教训（2026-12-07）**：liveness 面恒回空图时，server 装配层要并上 headless 实例账（supervisor 的 started/exited 事件 = server 持有的权威存活账，`pidAliveOf ?? 有活 headless 实例`）——否则「关 pane 按钮/终端绿标」永不渲染（pidAlive=null → 前端「有活进程才出现」判据不成立）；占位行已随 2026-12-08 占位合成退役取消。新 harness 无注册表时照此并账，**别只写「恒未知」**。

### 4.2 落地实现（第 1/2/3 阶段，d0001df0..ceda671c）

- core：11 张表补行（事件词表 8 事件；TUI 口径登记 headless 不发的；closeFailed 恒空）。
- 第 1 阶段七槽：resume（`-r <id> --output-format=json -p=''`，prompt 走 stdin，minVersion 1.5.20）/ detect（markers 只认 `.agents/`，不认撞名的 AGENTS.md）/ events（camelCase payload 独立归一 + transcript 兜底 USER_INPUT→UPS、PLANNER_RESPONSE→Stop）/ capture（nested 形幂等写，marker = `antigravity-cli/helpers/hook-handler.cjs`）/ logs（尾读 transcript.jsonl 字节游标，cwd 从 executor_metadata 提取，capture 装上整面让位）/ liveness（初版恒回空图，后升级为 `presence/<uuid>.lock` 独占探针 + 宽限三态，ce902582）/ messaging（显式不支持面 + headless 通道）。
- 第 2 阶段两槽 + 非槽面 interrupt 梯子：narration（PLANNER_RESPONSE 行 + lineParser）/ commands（内建快照 changelog 取证 + skill 目录三源扫描；executions 恒 null）/ interrupt 梯子归面（`MessagingSurface.interruptKeys`，agy 两档无 Ctrl+B）。**usage 缺席**（转录行无计量字段，headless JSON 只对无头回合存在）。
- 第 3 阶段：forkExtract（ACP 四步 `initialize → session/load → session/fork → session/prompt`，收 `agent_message_chunk`；**load 是 fork 硬前置**——不 load 直接 fork，prompt 永久静默；protocolVersion 必须 int；chunk 按 `params.sessionId === forkId` 过滤；`MessagingSurface.forkExtract` 可选字段非独立槽，同 codex）。messaging 层① 通道全缺席定案（CLI 无 queue 子命令、ACP `session/prompt` 是唯一程序化输入，二进制字符串全扫取证）。**statusline 面存在**（意外收获：`/statusline <command>` 配自定义命令，settings.json `statusLine` 键 = `{command, enabled}` 裸形；stdin JSON 与 claude **同构**——node-pty 探针实测 `context_window.used_percentage` / `model.display_name` / `version` 全同名，特有 `agent_state`/`vcs.type`/`terminal_width`，effort 在 `model.effort`）⇒ 渲染器直接复用 claude 生成脚本（generator 加 `model.effort` 与 `terminal_width` 两处兜底），wire 写家目录 settings.json；**lessons：别急着判「tui: none」——二进制里 statusline_runner/`/statusline` 帮助文本先查一遍，宿主有自定义命令通道就活体探一次 stdin 契约**。`facts` 缺席（无 claude 式 git 缓存）——底条 git 块不摆。server 管理面按项目 harnesses 分流（init 漂移检测逐 harness 产条目）。**编排域零改动可用**（2026-12-05 核对）：autoFire/idle 消费（idleSignals 表驱动）、edge-extract 走 forkExtract、能力矩阵派生、层② 终端投递全按能力面分流，无需 server 改动；唯一补的面 = **memorySink**（AGENTS.md 认领区块，与 codex 同文法——HARNESS_INSTRUCTION_FILES 同名，双 harness 项目 instruction-link 同实体写一次两边都见；e3fb5884）。判活走 presence 锁探针 + 宽限窗（aliveOf 只对 `=== false` 拉起）。
- cli：AntigravityInitTemplate（ensureDirs + copySkills + writeHelpers 真执行——statusline.cjs 落 `.agents/helpers/`，其余 skipNoFace）。
- 落地备注：`unsupportedReasons` 键受 `MessagingChannel` 联合约束；`stripProjectCapture` 空实现（hooks 只有全局一面）。
- **home 助手参数语义（dbe3cbcd 教训）**：`<harness>Home()` 类助手的参数语义要与消费方约定对齐——server/cli 各槽 ctx 恒传 `os.homedir()`，助手若把参数当「配置根父目录」用就会整体少一段（实测 agyHome 曾把 homedir 当 `.gemini` 父，配置面/认证探针/skills 扫描全部读成 `~\antigravity-cli\`）。对齐 claude 面约定：**参数 = 家目录替身，版本段（`.gemini` 等）在函数内拼死**；测试隔离 env 同语义。

### 4.5 25 槽对账（2026-12-06 逐槽实测后）

**已接 13**（detect/resume/events/capture/logs/messaging/liveness/config/narration/commands/statusline/assets/activity）+ init（cli 侧模板）+ memorySink/authProbe（槽外字段）。**本轮逐槽实测补判**：

| 槽 | 判定 | 证据要点 |
|---|---|---|
| edits | **2 可接** | 转录 `PLANNER_RESPONSE.tool_calls[] = {name,args}`，write_file 的 `args.Path/Content/Overwrite` 全（GENERIC 行只有「Created file.」无路径）；坑：args 值是字符串化 JSON 字面量须剥层、模型会幻觉路径（`/Users/ckp/...`）须按项目根过滤 |
| assets | **2 已接**（2026-12-07 补建） | skills 落点与 commands 槽三源同款：项目 `.agents/skills` + 用户 `~/.gemini/antigravity-cli/skills`（`builtin/skills` 是出厂只读根不入安装目标）；单文件资产无此概念恒抛错、MCP 未探明恒空面。**教训：有 skill 落点就必须建 assets 槽**——此前面缺席使 toolkit 清单对 targets 含 antigravity 的包整面 400（`buildFilePlan` 按 targets 逐 harness 取面） |
| plugins | **2 可接** | `agy plugin list --json` = `[{name,enabled,version,source,path}]`；全子命令 list/import/install/uninstall/enable/disable/validate/link；`plugin import` 支持 **claude/gemini 格式导入**（生态迁移加分）；免认证可跑 |
| pluginState | **2 可接** | 启用态 = `~/.gemini/config/config.json` 顶层 `plugins:{<name>:{enabled:bool}}`——**与 Enterprise Gateway 的 gateway/models 键同文件**，写入须幂等只动自己的键 |
| rewind | **1** | 面板文法双重复现（`Rewind Conversation` 标题 + 每用户消息一行带回复摘要/相对时间 + `> (current)` + `↑/↓ Navigate enter Select esc Cancel`——claude 面板三样同构）；**执行后转录标记未取到**（node-pty 注入 `\x1b[B` 疑被 Kitty 协议吞）——「确认只可信面板状态机」是待验证假设不是定案 |
| questions | **1** | headless 权限拒绝 = 回执 `denied_actions:[{action,display_name}]`（事后回执非阻塞问答）；TUI 审批框键序与 rewind 同一 node-pty 瓶颈未取到 |
| activity | **1** | `manage_subagents` 工具（list/kill/send_input，运行时账）；`brain/<cid>/.system_generated/steps/<N>/output.txt` = step 级工具输出落盘；子转录目录无证据 |
| images | **1** | TUI alt+v 粘图（`PASTED_IMAGE`）+ `view_image` 工具名；headless 读图走 `read_file` 普通路径，**转录无 image block 无图本体**——投图 = 路径进正文（codex 同形），无 claude 式转录补采 |
| usage | **0 缺席** | 转录三行型零计量字段（已定案） |
| provision | **显式缺席** | CLI 单形态、无双面安装需求 |
| promptOrigins | **倾向可接（待实测）** | 二进制有 `queued_message`/`queued_steps` 键族，排队机制存在 |

**1.5.25 TUI onboarding 坑**（weave 起 TUI 自动化的前置）：首启必弹（选色 → 多页条款 → 演示卡）。破法：选色 Enter → 条款页 **Tab×2 到 [Done]**（Tab 一次只到 [Previous]，Enter 会按成回退一页 → 死循环）→ Confirm 页直 Enter；onboarding 状态持久、走完一次不再弹 ⇒ **weave 首装引导让用户手动跑一次 `agy` 比自动化硬敲可靠**。`jetski_state.pbtxt` 的 `post_onboarding` 注入无效（桌面版 state，TUI 不读）。

**起会话三闸（2026-12-07 排「新增会话不出卡片」实测定案）**——症状链：spawn 200 但实例 exit 1 秒退 → 无 SessionStart → 无会话行。逐闸：

1. **env 闸**：`modelProvider=gemini` 时 agy **硬性要求 `GEMINI_API_KEY`**（缺它 exit 1 秒退，stderr 才有话，PTY 输出可取证）。setx 写的用户级 env 对已运行进程链不可见（daemon 冻结 env）⇒ `ResumeCommandSpec.launchEnv()` spawn 时从 `HKCU\Environment` 补读（`agyLaunchEnv`，仅 win32、仅缺时）。
2. **bin 闸**：裸 bin 名靠**进程 PATH** 解析，PTY 的 CreateProcess 不走 shell、env.PATH 补丁无效——后装宿主的目录（`%LOCALAPPDATA%\agy\bin`）不在 daemon 冻结 PATH 里时裸名 spawn 秒退 ⇒ `ResumeCommandSpec.resolveBin()` 返回绝对路径（`agyBinPath` 现查 fs）。
3. **建档闸**：TUI 裸起是**空闲态、无 conversation**，SessionStart「run only when a conversation starts」（二进制文档原话）——**用户发首条消息前会话行不落**。引导注入 `/rename <名>` 在空闲态即可建档（实测 `Conversation renamed to:`），但**仍不发 SessionStart**（rename 建的档不算 start）；hook 事件（UPS/Stop 等）要等真实回合。trust 屏可用 `settings.json` 的 `trustedWorkspaces` 预置项目路径跳过。

**agy hook stdin 载荷键形**（官方文档嵌在二进制里，`Lifecycle Hooks (hooks.json)` 段）：全 **camelCase**（protojson）——`hookEventName` / `conversationId` / `cwd` / `transcriptPath` / `lastUserInput`。共享 handler 的 eventType/sessionId 解析要带 camelCase 候选（claude/codex 无此键不受影响）。hooks.json 官方形 = **命名 hook 顶层键**（`{"<name>": {"<Event>": [{matcher?, hooks:[{type,command,timeout}]}]}}`）；weave 的 `{"hooks": {...}}` 形 agy 也认（算一个叫 "hooks" 的命名 hook），flat 条目（无 matcher 包装）对非工具事件合法。**hook 工作目录 = hooks.json 所在目录**、win32 经 `cmd /c` 跑。事件触发前置：**UPS hook 有 workspace infos 依赖**、Stop 只在回合正常走完时发——probe 回合死在模型网络（默认模型直连官方超时）时 hook 全体哑火，别误判成 hook 配置错。

**取证手法**：探宿主二进制用 python 全量读内存 + 正则（`grep -a` 对 130MB+ 的 Go 二进制会超时）；TUI 读屏用 node-pty（server 包内）+ ANSI 清洗；**面板键序注入被 Kitty 协议吞是通病**——真键序取证要 Kitty 编码方向键或真人手敲。

**hook env 信源纠偏（2026-12-08 实测推翻录入假设）**：agy 的 `paneEnvSource` 初录为 `'launch'`（照抄 codex 的「hook 由共享 daemon 代跑 env 失真」）——本机运行时取证（挂在 Stop 上的 dump 脚本）证明 agy hook 进程 env 里 `WEAVE_INSTANCE_ID` 逐条在场（多实例各报各的 id、与 conversationId 一一对应）：**hook 生在 weave spawn 的 agy 进程树内，env 不失真**，已纠偏为 `'hook'`（连带修复 headless title 认领链）。教训：**「谁跑 hook」必须实测，不能照抄同类宿主的结论**——codex 的失真根因是它自己的共享 app-server 架构，不迁移。

### 4.3 待办

- 撞车裁决：`.agents/` 与 codex 生态根的 classify 顺序、AGENTS.md instruction 链合一序——记 DECISIONS.md。
- agy TUI 内换会话的 handoff：`sessionHandoffOf` 不映射 `raw.reason`/`raw.source`，force 改绑大概率不生效（SessionEnd 时点未实测，DECISIONS 2026-12-08 登记）。

### 4.6 生命周期档位与懒建档配套面（2026-12-07 定案）

**接入时必须核对新 harness 的 open 事件名在其每一宿主形态下真实会发**——`HARNESS_LIFECYCLE.open` 参与 `listWithCounts` 的 `last_ups` SQL 判据，派生面全体挂它：`autoDeleteAt` 两档保留窗（无 ups = 1h 快过期）、`promptless`、`hasRun`、`turnOpen`。TUI 无 UPS 的宿主（agy）会话恒 promptless ⇒ **有真实对话也会被 1 小时自动清除**。修法按槽纪律分层（agy 定案）：

1. **兜底源让位给生命周期事件开例外**：logs 面被 capture 让位是「同一事件不入库两份」的口径，但 UPS 是生命周期关键事件——兜底源的 UPS 行**不让位**（capture 不发 UPS 就没有重复问题），其余行型照旧让位。
2. **hook 归一层补开轮信号**：宿主把用户输入装进收尾载荷时（agy Stop 的 `lastUserInput`），归一层可将其落进 `raw`，开轮信号仍以兜底源 UPS 为准——不冒充第二个 open 事件（同 prompt 两行 UPS 会破坏分组与 turnOpen 判据）。

**懒建档宿主（首条用户消息才落会话行）必须配启动实例入口（2026-12-08 用户裁决：会话列表只放真实会话，占位行合成已退役）**：server /sessions **不合成** placeholder 行；未建档实例的可见性 = 前端从 `agentInstances` 快照帧派生启动条目（`web/src/components/tasks/startup-entry.ts` 的 `startupEntriesOf`，由状态总线派生一次、会话列表与项目行计数共用；仅渲染——不进会话账本、不进收纳），退场跟移按**实例锚**（真行 `webInstanceId === instanceId` 精确相等）。新接入的懒建档宿主无须在 server 侧做任何行合成，只要：① 发送/关闭/中断链经 `unboundInstanceOf` 认 instanceId（见 3b）；② `agentInstances` 快照帧自动带上它（server 通用，零改动）。agy 先例：bd1151a1 的占位合成已由 98f1ddb3 + 7c5bb07b 取代。**启动条目进不进列表归 resume 槽的 `cardAt`**（2026-12-15）：`first-turn` 类进列表并挂对话（新建后立刻有卡片，首条消息从对话发出，不自动开终端）；`launch` 类不进（绑定落地前右栏只摆加载态）。**web 呈现**：启动条目的状态图标 = harness 静态形（条目自带 harness——spawn 时已知），不摆状态点（指示灯颜色与 harness 无关，2026-12-07 用户裁决）；状态文案「待首条消息」（实例早已起好、只是在等第一条消息——叫「启动中」会让人以为卡住，2026-12-15 用户实测），跑动效逻辑与 open 态同路（`SessionStatusIcon`）。

### 4.4 第 1 阶段第 4 步：首装引导对齐（cf1cade0 / c9b0c098 / bb85a6fd）

- **安装通道**：接新 harness 先验 `HARNESS_INSTALL` 命令真装的是不是它——npm 上的 `antigravity-cli@0.0.1` 是占位假包（bin 叫 kirox）。官方独立分发找平台安装脚本（`<官网>/cli/install.ps1` → manifest 端点给 version/url/sha512）；`HARNESS_INSTALL` 的 `shell` 位答「装不依赖 npm」（false 跳过 provision 的 npm 前置闸）。
- **认证态探针**：`AuthProbeSurface` 可选槽（driver 字段、不入 capabilities）——判据归 harness（落盘键/env/OS 凭据库三层轻判据），**探测必须零宿主进程**（引导卡每次挂载都问，ACP 活体探针 8s 付不起）；探不到 = unknown 不猜（同 liveness 纪律）。server `/harness-install-status` 合并下发、web 引导卡按行显隐。**活体定案先做**：agy 认证是 session/new 硬前置（未认证 -32000），key 认证不落盘、OAuth 才进凭据库——判据分层靠这个。
- **init 认证引导**：provision 已装分支挂专属 warn（判 none 才提示四选一），探测失败静默。
- **bin 探测必须走 resolveBin 面**（2026-12-07 定案）：`/harness-install-status` 等一切「装没装」探测取 bin 一律 `spec.resolveBin?.() ?? spec.bin`，与起会话同一闸——daemon 冻结 PATH，后装宿主裸名 spawn 探不到会误判「还未安装」（agy 实测踩中）。别散写第二份路径解析。
- **「测一下」文案不谎报连通**：宿主无可匿名调的模型 HTTP 接口时（agy = 网关私有），config 面的 models 是读本地键存在性（设计如此），但 UI 文案按 `credential` 区分——none 时说「按本地配置列出 N 个模型（未测连通）」，绝不写「连接成功/连通」（用户没配 key 也显示连通是假测）。文案只说功能不说原理（2026-12-01 裁决）。
- **首装引导 = 三步 + 可选默认权限步 + 抽屉，全走抽象面**（2026-12-07 用户裁决；2026-12-08 步②③合并）：配置页顶部由 server 按能力面派生——**安装**（`HARNESS_INSTALL` 的命令 + `website` 官网，web 零 harness 分支）/ **登录与网关**（authProbe 的 `loginCommand` + `config.gateway` 子面合并，任一通即 ok；模型配置全在网关表单内：网关连接 → 模型清单 → 保存）/ **通用配置**（主页面只管档位/漂移/快照备份，配置树与 raw 编辑走右锚定抽屉，未保存关闭二次确认）；authGateway 与 general 之间另有**可选**「默认权限」步（`ConfigPermissionsSurface`，面缺席 = 步不出；今天三家均实现 permissions ⇒ 实际恒出四步，该步标 `optional: true`）。即时探测不落进度账，每步可手动重检测/重放；默认选中 = 前三步全 ok 落通用配置、否则最后一个完成的里程碑（通用配置是管理落点不算里程碑）。新 harness 只实现面（`HARNESS_INSTALL` / authProbe / config.gateway / modelSetting / 可选 permissions），页面零改动（slots.md 横切规则 8/9）。

### 4.7 spawn env 注入纪律（2026-12-07 通用教训）

daemon 是长驻主进程、env 冻结在启动时刻——**「进程 env 已有的不覆盖」策略在 daemon 长驻场景是错的**：冻结的旧值会压配置文件真值（实测 `AGY_LLM_GATEWAY_*` 旧残留把 agy 引去 https 死路由；cc-switch 的 apply 则整档重写、把被取代的旧 env 族显式清零）。harness 的 `launchEnv()` 注入两条路任选：**异值覆盖**（url/key 变了就写新值进 spawn env）或**显式清零**（被新通道取代的旧 env 族 delete 掉，`AGY_LLM_GATEWAY_*` 先例）。验证手法：注册表值/临时目录构造干净 env 跑，别信当前 shell 的 env 链（同 §4.1 老坑）。

## 5. 验证纪律（案例专用）

- agy 二进制在 `%LOCALAPPDATA%\agy\bin\agy.exe`（官方安装器落点，用户级 PATH 已注册；本机 1.5.25）。
- 实机验证：`agy.exe -p "<prompt>" --model <名> --output-format json`。
- 改 core 后次序：core tsc → harness tsc（读 core dist）→ cli/server tsc → web tsc。
- hook 脚本放 weave 仓内必须 `.cjs`；hook 命令里 `node` 用绝对路径。

## 6. 外部参考

- **[cc-switch](https://github.com/farion1231/cc-switch)**（API/供应商切换器，Tauri）：**仅**提供 harness **全局 API 配置**的参考——各宿主「供应商配置写在哪个文件、键形长什么样（endpoint/key/model）、env 与 OAuth 凭据文件名」。**仅此一域**：hooks、转录/落盘、判活、命令面、事件域等其余部分在它那里零参考价值（它是配置切换器，不碰这些）。用途收窄到两处：① 第 0 阶段认证摸底（§3 第 0 阶段第 2 步）——它覆盖的宿主即有免交互 API 配置路；② provision/config 槽的全局配置键形交叉核对。**新版已支持 antigravity**（`src-tauri/src/services/provider/agy_direct.rs` + `agy_config.rs`）：企业网关走 `~/.gemini/config/config.json` 顶层 `gateway{enabled,url,apiKey,wireProtocol}` + 每卡私有目录（symlink 链回共享面）+ 启动时清 `AGY_LLM_GATEWAY_*`/`GEMINI_API_KEY` env——**config.json gateway 键被 agy 认证层认（2026-12-07 活体勘误，推翻「headless 不直认」旧结论），但远程 http url 被认证层 https 闸拒：认证层与生成路由是两条管**（生成路由不受闸管，靠 spawn env 指路，见 §4.1）。weave 的免登录配置走 config.json gateway 键 + spawn 进程级 env 注入（launchEnv），零系统 env。其内嵌的 agy 知识（`agy_config.rs`：配置目录解析、0600 纪律、`key_profile_patch` 只撤 `modelProvider` 不碰其余键）可当 agy 配置面的旁证字典。本机既有事实：cc-switch 整文件替换 `config.toml` 会抹 codex hooks trust（见 memory codex-cli-auth-cc-switch）、apply 整档重写 config.json 会抹非它管的键——参考其键形知识，**不照搬其整文件替换的写盘方式**（weave capture 写入纪律是幂等只动自己的组）。
