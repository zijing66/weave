# weave 25 槽逐槽接入规则

新 harness 接入时逐槽判定：这个槽**要不要实现、实现到什么深度、坑在哪**。
每槽给三样：**判定**（什么事实决定做不做）/ **实现要点**（照哪个参照、接口形状关键项）/ **坑**（实测踩过的）。
接口权威 = `packages/weave-harness/src/driver.ts` 与按槽域拆分的 `driver/*.ts`（`driver.ts` 保留 `HarnessCapability`/`HarnessDriver`/`HarnessRegistry` 与 re-export），本文只写「怎么判定与怎么避坑」，
不复制接口定义——**动手前先读 `driver.ts` / `driver/*.ts` 里该槽的 interface 原文**。

阶段归属（§3 走查清单）：第 1 阶段 = 八件套（★）+ init（cli InitTemplate）+ 首装引导面（`HARNESS_INSTALL` / authProbe / `config.gateway` / `ConfigSurface.modelSetting` / 可选 `ConfigPermissionsSurface`）；其余按槽编入第 2/3 阶段。

---

## 第 1 阶段：最小闭环八件套

### init（cli InitTemplate，不计入八件套）

- **判定**：宿主有没有可物化的项目骨架/指令文件（`InitTemplateClass` → `InitPipeline` 子类）。有 → 实现 `init` 槽；无 → 槽可缺席（cli 侧 `HARNESS_INIT_TEMPLATES` 仍按表装配）。
- **要点**：`ensureDirs` / `copySkills` 真执行，无对应面的步骤 `skipNoFace`；指令文件写入按 core `HARNESS_INSTRUCTION_FILES` / `HARNESS_LOCAL_INSTRUCTION_FILES` 表驱动，不在 cli 写 harness 名分支。
- **坑**：装配三处（`registry-wiring.ts` / `install.ts` / `init/generated.ts`）+ cli `init/wiring.ts` 各加一行；`writeInstructionFiles` 若仍是按名分支，接入时改为遍历表。

### resume ★

- **判定**：宿主有无「续着会话 id 再跑一回合」的 CLI 形。有 → `supported: true`；无 → 槽声明但 501 语义（`supported: false`）。
- **要点**：`args(sessionId, prompt)` + `promptStdin: true`（win32 下命令行不含用户内容，runner 才能安全经 shell 解析 npm shim——prompt 能走 stdin 就走 stdin）；`openArgs` 给交互打开；`launchArgs` 只加在交互侧；`minVersion` 实测过 resume 语义稳定的版本才设。resume 场景 spawn 时 id 已知——server 侧经 `spawnInstance` 的 `opts.harnessSessionId` 建行即绑（2026-12-09 统一收口），harness 面无绑定时机代码要写。**新会话卡片何时出现也要声明**（`cardAt`）：启动就发会话级 hook 或有 `precreate` 的不用声明（缺省 `launch`）；裸起一个 hook 都不发、首个回合才带会话 id 的（agy）声明 `first-turn`——weave 据此让新会话先以启动条目（未建档实例）的身份进列表并挂对话，首条消息从那里发出；不声明的话界面只有加载态，首条消息没有入口可发、卡片永远不出现。
- **坑**：bin 名不等于 npm 包名（WindowsApps shim / 独立安装包都可能让 PATH 上的名字与真身不符）——`bin` 填「PATH 上敲得到的名字」，spawn 兜底归 runner。

### detect ★

- **判定**：宿主在项目里留什么标记。目录 > 文件；**生态共用文件不认**（`AGENTS.md` 被 codex/agy 等多家认，当 marker 会假阳性）。
- **要点**：markers 选宿主**独有**的目录（如 `.agents/`）；`present()` 与 `detect()` 同一判据。
- **坑**：marker 撞名时优先独有目录；若宿主只有共用文件可认，detect 结果只作参考并记 DECISIONS.md。

### events ★（EventSource）

- **判定**：宿主有 hook 引擎（声明文件 → 触发 stdin JSON 载荷）？有 → hook 为主源；没有 → 转录尾读独挑（logs 槽兼任主源）。
- **要点**：`normalize(report, projectId)` 双形态——`report.payload` 是 string = hook 上报（归一 hook 载荷），是 object = 日志源兜底（归一转录行）。产出恒为 `HARNESS_EVENTS.<harness>` 规范名。载荷与 claude **逐字同构**才可复用 claude 归一器（codex 先例），否则独立写（agy 先例）。
- **坑**：
  - 事件词表（core 表）只登记**实测真支持**的事件——TUI 口径与 headless 口径分别实测，headless 不发的照登记但注释如实写。`INJECTABLE_EVENTS` 同理：payload 同构 ≠ 宿主应用 `additionalContext`（codex 先例：同构但 Stop 不可注入）——未实测注入就给空表，冒充登记会被 `generateHookHandler` 烤进脚本真发。
  - 归一器复用的前提是**载荷类型分流**：logs 路径的 `report.payload` 是 object、hook 路径是 string——照 codex 先例按类型分流（`codex/event-source.ts`），别把 object 直塞假定 string 的归一器（JSON.parse 失败被吞成 `{}`，对话正文全丢且无报错）。
  - 转录行的信封包裹（agy 的 `<USER_REQUEST>`）要在归一器里剥，别把信封当正文入库。
  - **行型清单必须含错误行**：转录/rollout 里的 error 类行型（agy 的 `ERROR_MESSAGE`）要归一成独立事件入词表——漏了它，失败回合在对话与事件链里全隐形（弃回合连 Stop 都没有，错误行是唯一证据）。错误行不是回合开/关信号、不是工具事件，别挂进 `HARNESS_TOOL_EVENTS` 与 lifecycle。
  - **hook 触发集按宿主形态分账**：headless 与 TUI 的触发集分别实测，capture 订阅集取并集、归一层按形态容错。宿主把用户输入装进收尾载荷（agy Stop 的 `lastUserInput`）时，`HARNESS_LIFECYCLE.open` 在该形态下不发的坑会传导到 `last_ups` SQL 判据 ⇒ autoDelete/promptless/turnOpen 全体失真（见 SKILL.md §4.6）。
  - **回合开合认宿主自己的信号，不只认 `open`**（SKILL.md §2 第 3d 条）：`open` 只由兜底源合成时，必须在 `HARNESS_LIFECYCLE.<harness>.turnStart` 声明宿主开始干活时发出的事件（必填，没有就写空；agy = `PreInvocation`）。实测顺序（含「兜底合成的 `open` 先于 `SessionStart` 到账」）写进服务端回放测试。
  - 4KB 封顶裁剪（`capFields`）只用于 tool_input/toolResponse——对话正文载体（prompt / last_assistant_message）不裁，渲染块引用行挂在回复末尾会被截断。
  - **工具名归一必须与 hook 线名同形（2026-12-19）**：MCP 工具在 hook 载荷的 `tool_name` 是 `mcp__<server>__<tool>`；日志/转录兜底里的 MCP 调用项若以 `server` + `tool`（而非 `name`）给出，归一时必须拼成同一形状 `mcp__<server>__<tool>`——否则 web 按工具名识别的公共行为（如 computer-use 类工具自动开实时画面）全部失灵。

### capture ★（hook 声明安装）

- **判定**：宿主 hooks 声明文件在哪、什么形状。**形状必须实测**——claude 三层 `hooks.<Event>=[{matcher,hooks}]`、codex nested `{"hooks":{...}}`+trust 哈希、agy nested 三面共享、orbit（评测虚构）顶层数组。猜形状 = 宿主报 unmarshal 错。
- **要点**：幂等写、只动 weave 组（`groupIsWeave` 判据 = 命令含 marker 路径段）、清扫带标记删脚本。helper 脚本 = `generateHookHandler(version, harness)` 单源（`claude/capture.ts`），harness 只决定编码进去的表。
- **坑**：
  - 声明文件被多面共享（IDE/GUI）时，写入绝不能整文件重写用户组。
  - `stripProjectCapture` 没有项目档面就给空实现（agy 先例）——不许返回假成功，注释写明。
  - hook 命令里 `node` 用绝对路径（hook 经 cmd.exe 跑，PATH 不可靠）；脚本后缀 `.cjs`（仓根 `"type":"module"`）。

### logs ★（LogSource 拉取兜底）

- **判定**：宿主自己落转录/会话文件？有 → 转录尾读兜底；没有 → 槽可缺席（capability 清单不列）。
- **要点**：字节游标逐行推进（一次跳到文件尾 = 静默丢事件）；游标落 `stateDir`；`cwdWhitelist` 按原文等值匹配（win32 大小写不敏感键）；预算到顶即返回。**cwd 判据必须实测**——转录行未必带 cwd，真源可能在会话库 blob（agy = executor_metadata 的 `file:///` 段）或独立 log（`workspaceDirs=[...]`）。
- **坑**：
  - hooks 主供后兜底让位的口径按宿主定：codex 留 `session_meta`（懒触发窗口），agy 整面让位——**看宿主懒不懒触发 SessionStart**。
  - 巨型行（>512KB）跳过不重读同一处；半行竞态（首行未写完）登记 pending 下一拍重试。

### liveness ★

- **判定**：宿主有什么可判据。三层优先：pid 注册表/锁文件（claude `sessions/<pid>.json`、orbit（评测虚构）的 `sessions/<uuid>.json`、codex 独占锁）> weave spawn 自记 pid（kill 0）> 无判据（仅宿主真无判据时，需在能力矩阵/说明写清找过什么，不得默认恒空图）。
- **要点**：`alive(ids)` 只输出**判得动**的条目；查无登记 = 未知（不进 map），**绝不误判死**。`aliveSync` 只给零 spawn 面（kill 0 级），spawn 探针（PowerShell 锁探测）走异步由装配层缓存。**查无登记兜底判死按 harness 分账**（`shared/liveness.ts` 的 `ABSENT_GRACE_MS` 表 + `pidAliveOf` 三态合成）：只有「活着必有登记、进程退登记即消失」的 harness 才可查无判死（claude 注册表 90s / codex thread 锁 90s——宿主不发 SessionEnd 时这是唯一终态路径），锁退出后残留的（agy presence）记 null 不判。**探针失败/不可用回 `null`（`readable:false` 空图，整拍不判），绝不回空集**——空集会被读成「全部 FREE」而误判死。存活图带 `readable` 位，装配层按 harness 并账（某面读挂只降级该 harness 的兜底）。
- **生命周期状态机正确性（接入后必验，2026-12-08 定案）**：判活图是 web 状态机「已终止」判据的输入——图恒空 ≠ 保守正确，而是**状态机整体失效**：`pidAlive` 恒 null 时全部会话永远显示「打开（就绪）」，headless 跑完的会话不落「已终止」。接入后必须拿真会话验一次三态闭环：活进程 → `pidAlive:true`（状态「运行中/打开」）；headless 回合跑完进程退 → 过宽限窗 `false`（「已终止」）；正常退出且宿主发 sessionExit → 「已关闭」（**不依赖判活**，web 判据只认规范名 `'SessionEnd'`，见 LIFECYCLE 坑 2）。**宿主不发可靠退出事件的（agy SessionEnd 何时发未实测）⇒「已终止」是唯一终态路径，判活更不可缺**。**探针恒败 = 图恒空 = 三态闭环静默断一臂**，且无任何报错——要主动验，不能只验「不误判死」。
- **坑 1（spawn ENAMETOOLONG，2026-12-08 实测）**：锁目录会积残留（每会话/每回合一把，宿主不清），锁名拼一条 PowerShell 命令超 win32 32K argv 上限 → spawn 失败 → 探针回 null → `readable:false` 空图 → 判活恒未知（agy 148 把锁踩中）。探针机制收口在 `shared/lock-probe.ts`（分枪扫，每枪 ~40 把）——新 harness 的锁探针**直接用它**，不自拼 spawn 脚本。验证手法：直接跑 `agyLivenessById()`/`codexLivenessById()` 看 true+false 总数 ≠ 0。
- **坑 2**：`HARNESS_SHELL_DISCARD_GRACE_MS` 给 null 走保活期——判据不可信时宁可慢清扫，不许借「查无登记」提前判死。

### messaging ★（显式不支持面）

- **判定**：恒注册。第 1 阶段全 null + `unsupportedReasons`；通道逐个实测后逐个点亮（第 3 阶段）。
- **要点**：`unsupportedReasons` 键受 `MessagingChannel` 联合约束（discovery/prompt/inject/headless/watch/sideQuestion/pathRefs——**没有 promptInbox/queuedPrompt 键**，那两个是 spec 字段不是原因键）；`headless` 引用 resume 的 spec 对象不复制；`idleSignals` 从 HARNESS_LIFECYCLE close 派生；`paneEnvSource` 按「谁跑 hook」判：hook 生在**会话自己的进程树**（独立 CLI，继承终端 env）→ 'hook'；hook 由共享 daemon 代跑（codex）或 env 冻结在 daemon 启动地 → 'launch'。**判定必须实测**（挂取证脚本看 hook 进程 env 有没有本实例的 `WEAVE_INSTANCE_ID`——agy 曾照抄 codex 的「共享 daemon 失真」结论被 2026-12-08 实测推翻）。
- **坑**：discovery 要「能枚举会话清单」才 true——有会话库可枚举（orbit（评测虚构））= true，无注册表（agy）= false。**'launch' 的 harness 连带失去 hook 实例绑定**：`WEAVE_INSTANCE_ID` 消费乘同一道信源闸（不采，含非空错值——共享进程冻结 env 会串绑别家实例）⇒ 新会话要确定性身份必须走 `ResumeCommandSpec.precreate`（spawn 前从宿主拿会话 id，codex 先例 = 短命 app-server `thread/start {cwd}` → `thread/read {includeTurns:true}` 物化 rollout → `thread/read` 验落盘）；凡 spawn 时 sessionId 已知（precreate 物化出的 id、claude resume 的旧 id）都经 `spawnInstance` 的 `opts.harnessSessionId` 建行即绑（2026-12-09 统一收口，6af218d4），否则占位卡永不退场（2026-12-07 codex 双卡根因）。

### home ★（约定文件，非槽）

- **判定**：`<harness>/home.ts` 必有——家目录解析单点（env 覆盖 > 显式参数 > 默认）；`home` 参数供测试注入（绕开本机真配置）。
- **要点**：参照 `codex/home.ts`：给了 `home` 就只认它（`path.join(home, '<dir>')`）。

### LIFECYCLE（core 表行的跨面语义）

- **判定**：生命周期表的每个字段都可能被**跨 harness 消费面**读走——`subagentStop` 参与 server `lastMainEventAtOf` 的全局 NOT IN 集合与 web 事件链等值分类，不是私有字段。
- **坑 1**：没有子代理事件的 harness，`subagentStop` 给 `''`（永不命中）——**不要拿 `Stop` 占位**：那会把 Stop 混进全局「排除子代理收尾」集合，连带降级 claude/codex 的「已中断」时间基准，且自家每条 Stop 在 web 被计成子代理。同理检查其余字段有没有全局消费点再填。
- **坑 2（sessionExit 的两条全局链，2026-12-08 审计定案）**：`sessionExit` 也不是私有字段——① server inbox-worker 拿它判退出收尾（`sessionExited` 落定压队行 + `killInstancesOfSession` 杀实例），而「换会话 vs 真退出」由 **claude 的 `sessionHandoffOf`（读 `raw.reason==='resume'` / `raw.source==='resume'`）全 harness 共用**：新 harness 归一层若产出同名 SessionEnd 但载荷键形对不上（agy 是 camelCase `terminationReason`），handoff 判据静默失效——TUI 内换会话会被当真退出、误杀接班实例；接入时**实测自家 SessionEnd 载荷的换会话痕迹键形**并给 adapter 配判据（无该概念才准空）。② web「已关闭」判据**硬编码规范名 `'SessionEnd'` 字面量、不读 lifecycle 镜像**（session-status.ts:102）——新 harness 退出事件归一不出这个规范名，会话永不落「已关闭」、永远「打开」。归一层必须把退出事件归一到 `'SessionEnd'`。

### 装配后测试催补（必做，不是可选）

- **判定**：新 harness 行会让 registry 派生面多一行——至少两处测试断言会破：`daemon/__tests__/harness-wiring.test.ts`（adapters 派生列表）与 `src/__tests__/capture-server.test.ts`（capture 行数，若实现 capture 槽）。
- **坑**：跑全量 server 套件、把这两处期望催补掉，不许只挑规避性子集——评测实测：漏掉的是「验证完备度」最重的失分点。

---

## 第 2 阶段：对话深度

### narration

- **判定**：转录里有 assistant 正文行？有 → 实现。`sessionNarration` 全量读 + `lineParser` 增量监视同一文法。
- **坑**：没有 lineParser 的 harness 自动退回「轮边界补采」——**server `narration-watcher` 的 claude 特判是存量债**（`if (harness === 'claude') return turnAwareParser()`），新 harness 走 `NarrationSurface.lineParser`，不再依赖 server 特判。

### promptOrigins

- **判定**：转录 user 行有来源标记（如 claude 的 `turnOrigin`）且 hook 载荷有对齐键（`promptId`）→ 实现；无来源概念 → 槽缺席（如实置灰）。
- **要点**：`sessionPromptOrigins` 只读非 sidechain 的 user 行；缺省（`human`）不入表；对齐键必须与 hook 载荷同形同值，不猜。
- **坑**：转录读不了回 `null`（如实缺席，不猜）；来源标记只在转录、不在 hook 载荷。

### commands

- **判定**：宿主有 `/` 命令面（内建快照 + 自定义目录 + skill）？内建命令快照表要**从宿主二进制取证**（版本化，随升级复核）；自定义命令扫目录。
- **要点**：`inputModes` 答触发符（`/`、`!` bash 模式、`$` skill）——归 harness 知识，web 只渲染。

### config

- **判定**：宿主有机器可读配置文件（JSON/TOML）？有 → 词表 + 读写 + raw 三件。
- **要点**：v1 词表最小集即可（引导要写的键优先——agy 的 modelProvider/customModels/env 先例）；**未知键 write 原样保留**（§17）；`models()` 无匿名 HTTP 接口就回 `customModels`/本地 catalog 存在性（codex/agy 先例），诚实空优于猜。
- **坑**：`shape: 'map'`（键名用户起，如模型名）与 `fields`（值的子字段）是 web 逐项编辑器的判据——模型表必标。gateway 子面的 `current()` 是**反向识别**（从各档现值读出正在用的自定义网关供表单预填——各 harness 落点不同、键形归面，2026-12-07 用户裁决）；`configured()` 判据认「在用任意自定义网关」（含用户手写/cc-switch 写的——codex 的 model_provider 指向即认，不是「weave 写的那条」）。走网关要跳过宿主首开 onboarding 的也走 `apply.sideEffects`（claude 先例：`.claude.json` 顶层 `hasCompletedOnboarding: true`，global 档浅合并写）。
- **坑**（authProbe）：`ok` 态必须带 `viaGateway` 位——「自定义网关已配」与「官方登录」在 UI 上是两句话，probe 只报 ok 不分方向就会把网关认证冒充成官方登录（2026-12-07 用户抓的）。

### usage

- **判定**：转录/输出里有每轮 token 计量条目？headless JSON 带 usage（agy）或转录 message.usage（claude）→ 实现；无 → 缺席。

### recap

- **判定**：宿主是否自动产出会话回顾（如 claude 转录 `system/away_summary`）→ 实现 `RecapSurface`（只回最近一条）；无 → 缺席。
- **要点**：解析/清理本周宿主的格式归 harness；server 经 `GET /sessions/:id/recap` 读、`recap.updated` SSE 推增量；web 对话顶部单行 `※ recap:` 跑马灯，无内容不摆。回退若应淘汰旧回顾，由 projector 的退休操作处理（或 surface 自行按当前分支取）。

### statusline / edits / images / activity / rewind / widgets

- **判定**：各自问「宿主有没有这个概念的文件面」——statusline（渲染脚本+指针键）、edits（转录里可提取的文件改动）、images（转录里 image block / 粘图机制）、rewind（可观测的回退标记）、widgets（转录/rollout 有没有带 widget 声明的 MCP 工具调用载体，SEP-1865）。无概念 → 槽缺席（capability 不列），前端如实置灰。**activity 判定单列于下节**（两半架构，判定面不同）。

### activity（两半架构，缺一半就是半成品）

- **判定**：活动面 = **文件面 + 事件面两半，建了才算接入**——
  - **文件面** = `ActivitySurface`（`kinds` 声明支持的活动类 + `sessionActivity` 扫目录/文件出行；`agentTranscript` 子转录增量读；`shellOutput` 输出尾部；`subagentsDirOf` 白名单）。判定 = 宿主有没有子 agent / 后台任务的**落盘痕迹**（subagents 目录、任务清单文件、输出文件、step 输出）。**支持范围归 kinds 声明（2026-12-08 用户裁决：不同 harness 支持范围不一样，不要完全与 claude 对齐）**——七类枚举（agents/tasks/shells/crons/backgroundSessions/workflows/messages）里宿主真有概念的才声明，未声明的类 server 不合账不下发、web 不摆分组；**声明 shells/messages 的前提是事件面也建了**（这两类的账全靠 server frameFacts 喂，claude 专属通道）。增量读的 `nextOffset` 是**字节位**（readSync position / statSync size 同量纲）——中文行按 `Buffer.byteLength` 推进，别拿字符位当字节位（agy 实测踩中）。
  - **事件面** = server `ActivityTracker`（`hooks/activity-tracker.ts` 状态机）管 running/completed 翻转，输入 = ingest 事件流的 **frameFacts 协议扩展**——**每个 harness 的 event-source 必须提供自己的 `frameFacts` 等价物**（claude 的字段族：`agentId` 子 agent 活性续期 / `spawnAgentId` 后台出生 / `backgroundTasks` Stop 快照整集对账 / `bgShell` 后台 shell 出生 / `sessionCrons` 定时任务快照 / `taskTools` 任务清单补拉触发位）。**只建文件面不建 frameFacts = 状态永远 running、半成品**；转录里没有子 agent 结构化信号的 harness，事件面如实降级（server 合账时按 `updatedAt` 静默期兜底判 completed，claude 先例）。
  - server 合账点 = `routes/session-insights.ts` 的 `/sessions/:id/activity`（文件面 ∪ 事件账，**按 `surface.kinds` 过滤**；**存量只认「当前还在的」**——宿主清空的目录不再从事件账重建，用户裁决）。新 harness 接入后此处应零改动可用，破 here 即架构回归。
- **claude 实测坑**（建面前先读）：
  - 子 agent 目录挂在**去掉 .jsonl 的同名目录**下（`<projects>/<slug>/<会话id>/subagents/`），不在转录文件旁边；meta = `agent-<id>.meta.json`。
  - 后台 shell 输出路径**只从盘上扫**（`<tmp>/claude/<cwdSlug>/<raw会话id>/tasks/<taskId>.output`）——resume 换过会话 id 后目录段 ≠ 现会话 id（实测 84ac7ff3 vs 6e3e6094），由 id 拼路径必错；cwdSlug = 每个**非** `[A-Za-z0-9.-]` 字符各换一个 `-`。
  - 任务清单目录（`~/.claude/tasks/<id>/`）**宿主会清空**（收尾后整目录空，2026-11-04 实测）⇒ 文件面 null = 清单没了，**不从事件账重建**。
  - 后台会话（`~/.claude/jobs/<8hex>/state.json`）全局共享目录，归属按 sessionId 精确匹配优先、cwd 前缀兜底——不过滤会把别项目的 bg 会话摆进本会话面板。
  - durable cron（项目 `.claude/scheduled_tasks.json`）按 `createdBySessionId` 过滤（宿主自己都防串行）；hook 快照与 durable 行合账、同 id 快照让位。
  - workflow journal（`subagents/workflows/wf_*/journal.jsonl`）事件流无时间戳，起止时刻取目录内文件 mtime 的 min/max。
- **codex 取证（2026-12-08，schema 定案）**：官方 `app-server generate-json-schema` 证得 `subAgentActivity` TurnItem（`kind` = started/interacted/interrupted/completed，带 `agentThreadId`/`agentPath`/`model`）+ `collabAgentToolCall` + `CollabAgentStatus` 六态（pendingInit/running/interrupted/completed/errored/shutdown/notFound）+ 来源枚举（review/compact/memory_consolidation/thread_spawn）——**宿主支持面存在 ⇒ 待建不是合法缺席**（槽位义务）；本机 rollout 存量零实例行（collab 模式未用过），建面前先真实跑一轮 collab 取证落盘形状。
- **agy 取证（2026-12-08，二进制串定案）**：`manage_subagents` 动作枚举 = **list / kill / kill_all**（另有 `list_peers`、`send_input` 走 send_message）；子 agent = **独立完整会话**（各有自己的 `conversations/<uuid>.db` + `brain/<uuid>/`，父会话以 `ConversationIds` 引用）。**面已建（kinds = ['agents']）**：出生回执 = 父转录 `GENERIC` 行「Created the following subagent:」后 JSON 块（`conversationId`/`logAbsoluteUri`(file:///，归一到 `brain/<子uuid>/`)）；子转录与主转录同文法（`agentTranscript` 增量读 `PLANNER_RESPONSE` 正文段）；回传/生命周期通知在父转录 `SYSTEM_MESSAGE` 行（事件面 frameFacts 待建——建后 agents 状态从静默期兜底升级为结构化翻转）；tasks/shell/crons/bgSessions/workflows/messages 六类如实不声明。
- **widgets 槽要点（组合式模板，不是抽象类）**：公共扫描管线 `shared/widget-scan.ts` 一份（`scanWidgetCalls`：行流 → 预筛 → 展开去重 → 结果配对，半路断了不交半份），各 harness 只填三张表 `WidgetScanShapes { lineProbe, callOf, resultOf? }`——capture 槽「一份生成器 + 各家几张表」同构。**差异只在键形、无流程骨架分歧时选组合式而非抽象类继承**。实现 = `claude/widgets.ts`（CLAUDE_WIDGETS，tool_use/tool_result 配对）+ `codex/widgets.ts`（CODEX_WIDGETS，rollout `item_completed` 的 McpToolCall）；antigravity 如实缺席（无 MCP 面）。
- **widgets 槽坑（2026-12-08 实测定案）**：
  - claude 转录结果行的顶层 `mcpMeta._meta.ui.resourceUri` 才是本次调用触发 App 渲染的证据（无 ui meta 的调用 `widget:null`）；解析与 server tools/list 共用 `shared/widget-meta.ts` 三形态解析：`_meta.ui.resourceUri` canonical / `ui/resourceUri` 旧扁平键 / `openai/ui.preferredModelDisplayMode` displayMode 伴随键——**displayMode 只在 canonical 形读**；resourceUri 必须 `ui://` 前缀 ≤4096 字符，visibility 非法值过滤、空数组回全量。server 只对 `widget` 非空的调用用 tools/list 补规范名/显示元，不再给工具声明兜底；View 的 `tools/call` 按规范凭每个工具自己的 `_meta.ui.visibility` 含 `app`（缺省 `model+app`，空/非法 fail closed）授权，不认任何非规范清单字段。`CLAUDE_CODE_MCP_APPS_HOST` 只闸宿主自身渲染，与外部宿主无关。
  - codex rollout **原样持久化 `mcpAppUi`**（serde camelCase：`mcpAppUi.resourceUri` / `preferredModelDisplayMode`，枚举值 `Inline/Fullscreen` **大写**——与 meta 键的小写不同源，两套键形不混写、widgets.ts（harness 载体）与 widget-meta.ts（server 绑定）各自归各面）；旧形 `mcpAppResourceUri` 兜底。legacy rollout 无 McpToolCall item，如实缺席。
  - 工具名切分对齐宿主 so()：**第一个 `__` 处切**，server 名不含 `__`（可含 `:`，如 `plugin:figma:figma`）。
  - server 侧测试夹具：`daemon/__tests__/fixtures/widget-mcp-server.cjs`（零依赖 stdio，tools/list 带声明 + resources/read 回 HTML + echo 工具），client.test.ts 拿它跑真子进程全链。

### interrupt（不经槽，`HARNESS_LIFECYCLE` + 键梯子）

- **判定**：实测宿主对 Esc/Ctrl+C/后台化键的语义——**后台化键不是中断**（agy Ctrl+B 先例）。Kitty 协议开着的宿主要发 `ESC[27u` 而非裸 ESC。
- **要点**：中断标记的转录格式归各 harness adapter（`interruptMarkerAt` 家族），无标记格式接受降级。**server `session-probe` 的 claude/codex 分支是存量债**（目前没有能力面，待转录探测/中断标记子面补齐）；接入时先登记/表驱动，不要求新 harness 实现不存在的子面。

---

## 第 3 阶段：投递与编排

### messaging 补全（queuedPrompt / inject / prompt / promptInbox / attach / pathRefs / forkExtract）

- **判定**：逐通道实测——宿主队列 CLI（codex `queue --thread`）？同步注入通道？peer 消息中继（claude SendMessage）？会话本地收件箱（claude 专属）？
- **要点**：`attach.composePrompt` 自带「原文已含路径不重复追加」自愈；`pathRefs.expression`/`recognize` 是同一文法的两侧；`forkExtract` 优先 app-server RPC（codex thread/fork），CLI 形退 `ResumeCommandSpec.extractArgs`。
- **坑**：`delivered ≠ 已读`（中继 exit 0 只说明已交给对方）；1 送 1 回执。

### provision / questions / titles / memorySink / pluginState / plugins / assets

- **判定**：provision（安装形态检查，桌面端/CLI 双面孔宿主才需要——codex 先例）；questions（阻塞式问答：有审批框/AskUserQuestion 对等物才做，键序过白名单——作答面不能变注入通道）；titles（宿主侧改名通道，**非槽面**）；memorySink（编排记忆出口的认领区块文法，**非槽面**）；pluginState/plugins（启用态与安装市场面）；assets（技能/命令落盘目录文法）。
- **坑**：questionTools 与 blockingTools 只登记实测的；codex 审批框只发**行集无关稳定键**（y/n/d/1）——行集可变的数字映射不可知。

---

## 横切规则（每槽都要过一遍）

1. **纯类型与词表进 core**（`HARNESS_NAMES` + 按 harness 分键的表），实现进 harness，server/cli/web 只装配——任何槽都不许在 server/cli/web 写 harness 名分支（`=== 'claude'` / `!== 'claude'` / `(asset|plugin|pluginState)Surface(For|Of)('claude')`）、`['claude','codex']` 列表、静默回落 `claude`（`?? 'claude'` / `|| 'claude'` / `harness: 'claude'`）或 harness 专属格式/路径/键形（`/.claude/`、`enum: [...]` 硬编码）；缺上下文由会话/项目派生，**缺省由项目已接入 harness 派生（如 `/new-session` 取首个可启动），不回落 claude**，派生不出 → 400（`/new-session` 无可用可启动 → 501）；错误语义 400/409/501；无 `.weave/config.yaml` 的老项目回落注册表首个（带 `inferred`）属存量兼容；兼容归一与测试除外。
2. **「不支持也是面」**：messaging 槽必须注册，面内不支持通道置 null 并由 `MessagingSurface.unsupportedReasons` 按 `MessagingChannel` 键给原因（web 要答「为什么」）；其余槽的置灰原因归能力矩阵/对应面字段，不许摆空壳。
3. **实测过才写死**：表取值、hooks 形状、cwd 判据、中断键——没实测就空着并注释，不冒充。
4. **测试注入**：每个面的 home/路径参数都要可注入（测试隔离本机真配置）；测试不碰真实令牌/超级代理仓。
5. **元数据消费（镜像已退役）**：core 表补行后，服务端 `/capabilities` 的 `harnesses` descriptor 自动跟随（`web/src/lib/harness-catalog.ts` 统一消费；`harness-meta.tsx` / `tasks/lifecycle.ts` / `lifecycle-mirror.test.ts` 已删除）；web 只留图标/动效/配色展示资产（`lib/harness-visuals.tsx` 按 `styleToken` 索引）。statusline 类型直接 `import type` 自 `@weavecode/harness`，运行时词表随 `/capabilities` 的 `statuslineVocabulary` 下发。
6. **bin 探测走 resolveBin 面**：一切「装没装 / 版本」探测取 bin 用 `spec.resolveBin?.() ?? spec.bin`——daemon 冻结 PATH，裸名探测误判未安装。
7. **「测一下」类按钮文案不谎报连通**：宿主无匿名模型接口时 models 是本地键存在性检查，UI 按 `credential` 区分文案（none = 「按本地配置列出，未测连通」）。
8. **网关配置键形归 config 面 gateway 子面**（2026-12-07 定案，同日批二扩：reset/projectFile/模型绑定）：自定义网关的「落哪个档、键形长什么样、线格式词表与默认值、双文件副产物（agy 补 `modelProvider=gemini`）」全是 harness 知识，实现为 `ConfigSurface.gateway` 可选子面（`file` / `projectFile?` / `wireFormats` / `defaultWireFormat` / `configured(view)` / `apply(input)` / `current(view)` / `reset(view)`）——server 加一条装配端点传语义参数，web 只渲染表单、**不写任何 harness 键形**。子面缺席 = 该 harness 无网关引导（web 不出表单/步骤），不摆空壳。线格式选择（genai/openai、responses 等）词表与 catalog 的 options 同源，不另起词表。批二新增三件（2026-12-07 用户裁决）：① **`reset(view)`** 答「切回官方默认怎么改」（纯函数：claude = 删 `env` 网关四键、codex = `model_provider` 指回 openai、agy = `gateway.enabled=false`——条目键留着不删，切回免重录）；② **`projectFile?`** 答「支不支持项目级独立激活」（claude = `'project'`——env 键官方词表 scope:"any"；codex 缺席——codex-rs `PROJECT_LOCAL_CONFIG_DENYLIST` 硬剥项目档的 model_provider/model_providers，官方安全裁决「仓库内容不许决定凭据去向」；agy 缺席——两份档均用户级）。**判据要读宿主源码/官方词表的 scope，不猜**；③ **网关与模型绑定**（推翻旧「切换时模型保持原状」）：档案带 `model?`，激活 = apply 带 `entry.model` 一起切；`upsertGateway` 只存档案不自动设 activeId（save 解耦激活）。
9. **配置页三步 + 可选默认权限步 = 服务端派生，web 零 harness 分支**（2026-12-07 定案；2026-12-08 步②③合并）：配置页 setup 步骤基础三步（**安装 → 登录与网关 → 通用配置**）+ 可选默认权限步，由 server 按能力面装配下发：安装步带 `HARNESS_INSTALL` 的命令与 `website` 官网；登录与网关步 = authProbe（`state/detail/reason/loginCommand`）与 `config.gateway` 子面合并（任一通即 ok，两面都缺 = unsupported），模型配置全在网关表单内（网关连接 → 模型清单 → 保存；键位归 `ConfigSurface.modelSetting`，缺席 = unsupported）；通用配置步 = 有 config 面即可管理（主页面只管档位/漂移/快照备份，编辑走右侧抽屉——`HarnessConfigPanel` 的 manage/full 两形态）。authGateway 与 general 之间另有**可选**「默认权限」步（`ConfigPermissionsSurface`，面缺席 = 步不出；今天三家均实现 permissions ⇒ 实际恒出四步，该步标 `optional: true`）。状态即时探测派生、**不持久化进度账**（重启/换机天然正确），每步可手动重检测、动作型步骤可重放（网关重放 = apply 幂等重写）。默认选中步 = 前三步全 ok 落通用配置、否则最后一个完成的里程碑（通用配置自身不算里程碑）。新 harness 接入 = 实现面，页面零改动。
10. **web 图标动效规格**（`web/src/lib/harness-visuals.tsx` 的 `HARNESS_VISUALS` 行必须齐，按 descriptor 的 `styleToken` 查表）：专属 SVG 标记（官方 favicon 主形，fill=currentColor）、`iconRunning`/`iconIdle` 官方主色两档、**专属 `runAnimation` 动效类**——不许复用别家的 `harness-run-*`；可选 `runningIcon` 承载运行态彩色标记（agy = TUI 彩色标记 + `harness-shutter` 卷闸门刷新，静默态仍用单色 `icon`）。动效纪律（index.css 既有注释）：只动 transform，filter 辉光常量化移出 keyframes；外层壳转（`harness-run-<harness>` + `@keyframes harness-run-<harness>`）+ 图标本体呼吸（`harness-breathe`）两层分离。运行态 = 官方彩色图标 + 专属动效；静默态 = 同形低透明度。**图标/动效/配色是展示资产，留在 web**（服务端 descriptor 只下发数据与语义 token，展示资产不搬）。
11. **会话身份三分离，绑定只走确定性通道（2026-12-08 用户裁决原话「抽象面只是定义这个会话的唯一标识，并没有说一定是具体的某一个进程号」）**：宿主会话 id（thread/conversation id）≠ 进程号 ≠ 终端实例 id（`wvi-*`）——绑定（实例 ↔ 会话）只认两路：**spawn 前已知**（统一入口 = `spawnInstance` 的 `opts.harnessSessionId`：建行即绑、**先绑再推快照**——绑定晚一拍就会在推帧后凭空多一张占位卡，2026-12-09 修复 6af218d4；能力面只需在 openArgs/precreate 里给 id，两个现成调用点 = open-terminal 的 claude resume 与 new-session 的 codex precreate，headless 走 `spawnHeadlessInstance` payload 的 `harnessSessionId` 缺省回落 sessionId；open-terminal 另留显式 bindSession 兜底、幂等）或**宿主进程树内回报**（hook env 旁路，且须过 `paneEnvSource` 信源闸）；cwd/时间近邻/同文 prompt 都不是身份证据。TUI 内 `/resume` 换会话仍由 inbox handoff 的 force 分支管（`sessionHandoffOf`），不经此参数。**接入必验绑定闭环**：新建（无消息 → 首条消息）、resume 已知 id、同项目并发两实例、daemon 重启、TUI 内换会话——任何一处出现「真会话 + 永久占位」双卡即身份通道不成立。前端接替只按实例锚（真行 `webInstanceId === instanceId` 精确相等），按项目/harness/时间猜 = 假绑定（TasksPanel 旧猜测 2026-12-08 已删）。
12. **API 上下文契约（2026-12-16 评估定案）**：同一接口路径 + 显式上下文参数区分后端逻辑——实体维度走路径参数（`/sessions/:id/*`、`/projects/:id/*`），harness 维度走 `?harness=` 或 body `harness`；字段名统一 `harness`（旧名 `agent` / `runtime` 已删除，新接口不得起别名）；harness 必填或由实体上下文派生，**缺省由项目已接入 harness 派生（如 `/new-session` 取首个可启动），不回落 claude**，派生不出 → 400（`/new-session` 无可用可启动 → 501）；错误语义沿用 `/new-session`：非法值 400、未接入 409、已接入但起不了 501；无 `.weave/config.yaml` 的老项目回落注册表首个（带 `inferred`）属存量兼容；组件传 `projectId` / `sessionId` 不传原始路径（`/assets`、`/widgets/fragment` 只认 `projectId`；`/visualizations/fragment?path=` 是 fragment 绝对路径非项目路径）；枚举从 `HARNESS_NAMES` 派生；不为单个 harness 开新路径；每个 harness 相关入口（读写）都要有显式上下文。
13. **前端组件复用（2026-12-16 评估定案）**：新控件先查 `components/ui/`（22 个基元，含 `table.tsx`；`ConfirmDialog` 在 `components/ConfirmDialog.tsx`）；弹层/对话框走共享基元（AnchorPopover / ConfirmDialog / Dialog / Overlay），不各自 `fixed inset-0` + `createPortal`；弹窗/分屏/拖拽复用 `components/popup/core/*` 与 `PopupWindowPage` / `PopupWindowChooser` / `PopupWindowsPanel` / `PaneLayoutGrid` / `usePaneDrag`（`pane-layout.ts` 唯一实现在 `popup/core`）；不新增 harness 专属组件、硬编码 harness 列表或默认 claude（从会话/项目/能力矩阵取）；服务端状态走 TanStack Query + SSE 失效（新增 `useEffect` 内调 API 即违规）；巨型组件按职责拆、picker / 文件浏览 / 预览脚手架合并为共享组件（计划 P1-2）；超大文件口径（计划 §2.5）：源码（不含测试/i18n 字典/生成物）≥500 行纳入盘点、≥800 行必须按功能域拆分（登记豁免须用户批准，当前已清零）；域模块持有自己的状态与职责，主文件只做组合与公开入口，禁止整段方法外移 + 同名 wrapper、`xxxIn` 别名等机械搬迁；拆分不改 API 路径与响应。
14. **改动自检（提交前）**：grep 本次改动有无 harness 名分支（`=== 'claude'` / `!== 'claude'` / `(asset|plugin|pluginState)Surface(For|Of)('claude')`）/ `?? 'claude'` / `|| 'claude'` / `harness: 'claude'` / `['claude','codex']` / `/.claude/` / `enum: [...]` / 新别名（存量 DB 迁移与测试夹具除外）；每个 harness 相关入口（读写）有显式上下文或派生、错误语义 400/409/501 正确；前端复用 `components/ui/`（含 `table.tsx`）、`components/ConfirmDialog.tsx` 与 `components/popup/**` 共享模型、无新增 `useEffect` 内调 API、无 `fixed inset-0` + `createPortal`、无自建 Dialog/Overlay；改到 core `HARNESS_*` 表时服务端 descriptor 自动跟随、web 展示资产按 `styleToken` 查表；改到 ≥800 行源码文件时已按功能域拆分（豁免须用户批准，计划 §2.5）；能力闸（messaging 面内不支持通道由 `MessagingSurface.unsupportedReasons` 给原因，其余归能力矩阵/面字段）；活体验证用只读探针、daemon 由用户手动启动（不代启、停要优雅）；测试隔离不碰真实配置/令牌/超级代理仓；跑根 `npx tsc -b` + 各包 `npx tsc --noEmit`（core 先于 harness）+ `cd packages/weave-server/web && npx tsc --noEmit` + 相关 vitest（`--maxWorkers=1 --dir <主工作区>`，PowerShell 通道）。细则见 `docs/plan/harness-abstraction-convergence.md` 与 `docs/ARCHITECTURE-DETAIL.md` §26；全仓架构核查见 `weave-architecture-review` skill。
15. **computer-use 工具与实时画面自动预览（公共面契约，2026-12-19）**：computer-use 类工具（`computer` / `cua_repl` / `mcp__playwright__*` / Skill·Bash 里的 `playwright-cli`）开跑会自动把首个可预览目标加进实时画面墙并打开（判据 `isPreviewTool` 在 `web/src/components/preview/preview-target.ts`，同会话 60s 冷却，只在主窗运行）；自动触发同时认 `PreToolUse` 与 `PostToolUse`（宿主可能只订阅 PostToolUse）。工具名归一必须与 hook 线名同形 `mcp__<server>__<tool>`（见 events 槽坑）；新 harness 若有 computer-use 类工具，工具名要落进该判据或同步扩判据。
