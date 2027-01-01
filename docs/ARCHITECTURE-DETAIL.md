# weave 机制细节

> 本文是 `CLAUDE.md` Architecture 节的**细节展开**：那里只留站立规则（一句话判「能不能这么做」），
> 机制怎么做、键形长什么样、哪一处是唯一实现，全在这里。CLAUDE.md 里的指针写成「细节：§N」，N = 本文节号。
>
> 本文不是流水账——带日期的实测、被推翻的设想、事故复盘一律在 `docs/DECISIONS.md`；
> 当前态架构图与包分层在 `docs/ARCHITECTURE.md`；各改造批次的拍板与实施过程在 `docs/plan/`。

## §1 抽象类、终端后端与 wezterm mux

抽象类全仓**仅两处**、皆为模板方法：

- `InitPipeline`（`weave-harness/src/init/pipeline.ts`，经 `@weavecode/harness` 导出）固定 init 骨架。
- `TerminalBackend`（`packages/weave-server/src/daemon/opener.ts`）固定终端后端骨架「取候选 → 按序尝试 → 全失败抛真相」，子类只填候选与真正不同的流程。

`TerminalBackend` 的要点：

- wezterm 覆写 `open` / `run` 走 mux：有活实例就在实例里落子，`open` 一个活实例都没有才回落 legacy `start`——Windows 上 `start` 恒起新 GUI 进程、不并进已开实例。
- `settings → 后端` 的唯一入口 = `terminalBackendFor(terminal, platform)`。调用方不得散写 preset 白名单。
- 「这个 preset 能不能反查已开窗口」归后端的 `enumerable`；「击键/文本归谁」归 `ownsPaneId`；「能不能把已开窗口抬到前台」归 `focusTarget`。
- **`weztermCli` 恒带 `--no-auto-start`**：cli 缺省对失联 socket 会拉起永不退出的 `wezterm-mux-server`（复盘见 `docs/DECISIONS.md`）。

新增抽象类按需即可，但扩张前先与项目所有者确认。

## §2 能力槽与 statusline / logs 面

二十五能力槽（init / events / assets / resume / detect / plugins / pluginState / messaging / questions / capture / statusline / logs / config / edits / images / promptOrigins / narration / commands / provision / liveness / rewind / activity / usage / widgets / recap）+ `HarnessRegistry` 统一装配。`driver.ts` 的 `HarnessCapability` 是能力槽唯一权威，server/cli/web 不自造槽清单。harness 专属实现各自落 `weave-harness/src/<name>/`（claude/、codex/、antigravity/），server/cli 只做装配编排，不写 harness 硬编码。「不支持也是面」：messaging 面内不支持通道为 null 时由 `MessagingSurface.unsupportedReasons` 按 `MessagingChannel` 键给原因，其余槽的置灰原因归能力矩阵/对应面字段，让前端能渲染「为什么置灰」。

### recap 槽（会话自动回顾）

`RecapSurface`（`weave-harness/src/driver/recap.ts`）答「宿主最近一条自动生成的会话回顾」：`sessionRecap` 只回最近一条 `{ at, text, uuid? }`，可选 `lineParser` 供增量监视。claude 读转录 `system/away_summary`（`claude/recap.ts`）并摘掉末尾 `(turn off|disable recaps in /config)`，同时作为 `recap` 事实进 `transcript-store`（回退时随旧分支退休）；server `GET /sessions/:id/recap` 先读 store、缺席回落 surface，`NarrationWatcher` 对新增行广播 `recap.updated`；web 对话气泡区顶部悬浮展示最近一条带本地化标签（zh `※ 回顾:` / en `※ recap:`）的单行跑马灯（复用 `MarqueeText`，无则隐藏；absolute 浮层不占气泡布局），点击展开完整多行文本、点外部收起；仅展示仍是会话最新状态的 recap（`currentRecapOf`：recap 时间晚于已加载对话/过程活动的最新时间；其后已有新消息/活动即视为过时隐藏，无时间戳不展示——对齐 TUI「离开后回来」的一次性提示语义）。宿主内部摘要子代理（`agent_type` 为空串）的 `SubagentStop` 不进对话过程气泡，避免同一份回顾再以「子代理返回」重复展示。其他 harness 实现 `recap` 槽即可接入，server/web 不认宿主格式。

### capture 槽（hook 脚本的安装面）

`CaptureSurface` = `readUserCapture` / `installUserCapture` / `uninstallUserCapture` / `stripProjectCapture` / `scriptHealth`：答「这个 harness 的 hook 声明写在哪个文件、weave 那一组长什么样」。今天三实现——claude（`~/.claude/settings.json` 的 `hooks` 键 + `.claude/helpers/hook-handler.cjs`，另有项目档）、codex（`<CODEX_HOME>/hooks.json` + `<CODEX_HOME>/helpers/hook-handler.cjs`，**只装 user 档**）与 antigravity（nested 形三面共享声明）。

- **脚本正文只有一份生成器**：`claude/capture.ts` 的 `generateHookHandler(version, harness)`。harness 只决定编码进脚本的三张表（`OWN_HARNESS` / `INJECTABLE_EVENTS` / `TITLE_EFFECTIVE_EVENTS`）与注入文法；codex 的 `TITLE_EFFECTIVE_EVENTS` 为空 ⇒ 永不改会话名，`INJECTABLE_EVENTS` 非空（`UserPromptSubmit` / `SessionStart` / `PostToolUse`）⇒ 可回注 `additionalContext`。
- **投递路径与 harness 无关**：脚本按 `<projectDir>/.weave/token` 取令牌、把**原始载荷**append 进 `<cacheDir>/hooks/inbox`，daemon 的 inbox worker 按 `report.source` 挑 `EventSource`（见 §9 的单通道口径）。故接一个新 harness 只需「装声明 + 让脚本跑起来」，服务端一条 SQL 都不用改。
- **codex 侧四处与 claude 不同**：① 声明落点 `hooks.json`（`HooksFile` 形状 + `deny_unknown_fields`）；② 事件词表少几条、多一个 `Interrupt`（线名，weave 规范名是 `TurnAborted`）；③ **信任闸**（见下）；④ 项目档不装——写 `<repo>/.codex/hooks.json` 还额外要求该文件夹被 codex 标成 trusted，多一道用户自己解不了的坎。
- **信任闸**：非 builtin / 非 managed 的 handler 必须有 `[hooks.state.'<hooks.json 绝对路径>:<snake_event>:<group>:<handler>']` 的 `trusted_hash`（键形 = `codex-rs/hooks/src/lib.rs:120` 的 `hook_key`，事件段是 `pre_tool_use` 这类下划线名），否则**不执行**。哈希盖住 handler 的声明内容 ⇒ `command` 串必须**恒定**（不带版本号/时间戳），这样「Trust all and continue」点一次即跨 weave 升级长期有效；weave 不自己算这个哈希（那等于替用户签字，且算错的表现是静默不跑）。CLI 只有一次性 `--dangerously-bypass-hook-trust`，config.toml 无持久开关 ⇒ 这一下只能用户在 codex 启动那张 Review hooks 弹窗里点。
- **hook 的执行环境**：以 `current_dir = 会话 cwd` 跑；非 unix 先 `env_clear()` 再回放整份继承快照（只滤 `NON_INHERITABLE_ENV_VARS`）⇒ `WEZTERM_PANE` 还在，pane 定位（§4.10）不用为 codex 改。codex 不设 `CLAUDE_PROJECT_DIR`，脚本的项目目录回落到载荷里的 `cwd`。**codex 的 hook 由共享 app-server daemon 代跑**（TUI 默认连它，weave 起会话不加 `--no-daemon`、与手动 TUI 同一路径）⇒ hook env = daemon 启动时冻结的 env，`WEZTERM_PANE` 对 codex 系统性失真——pane 定位的 env 信源闸（§4.10 第 4 步）对 codex 忽略上报、改信 weave 起会话的 spawn 回执起点，层①-q `codex queue` 不依赖 pane env 不受伤。
- `hook_transcript_path()` 给的就是 rollout 文件路径（内部会 `ensure_rollout_materialized`）——codex 的 `edits` 槽从这里读。

### logs 槽（拉取式兜底）

`LogSource` = `poll(options) → LogRecord[]` + `health()`。`events` 槽答「一份上报怎么归一」，前提是有人把上报递进来（hook 脚本写 inbox）；没有 push 面的 harness 只能拉，这个槽就是那条面。今天实现 = codex（`weave-harness/src/codex/rollout.ts`）与 antigravity（`transcript.jsonl` 字节游标），且 codex **已降为部分兜底**：`capture` 装上（10s 记忆、按 `CODEX_HOME` 失效）后只采 `session_meta`，其余行型让位——hooks 的 SessionStart 是**懒触发**（首条消息才发，0.164 实测），「TUI 开着还没说话」的窗口 hooks 一条不发，rollout 若全让位这段窗口里会话列表就没有行；`session_meta` 是该窗口唯一漏掉的行型，采它与 hook 事件不重叠（hook 的 SessionStart 只在线程建立时发，rollout 的在 TUI 启动即写盘）。

- **尾读 rollout JSONL**：codex 把每个会话 durable 地写在 `$CODEX_HOME/sessions/YYYY/MM/DD/rollout-<ts>-<uuid>.jsonl`（归档的在 `archived_sessions/`）。会话身份 = 首行 `session_meta.session_id`（与文件名里的 uuid 同值）；实测 `codex resume` **接着写同一个文件**（`ordinal` 续号、不重发 `session_meta`），子线程 / 归档仍可能让一个 id 跨多个文件 ⇒ 游标按**文件字节偏移**记（`<dataDir>/logs/codex/cursors.json`），不假设一 id 一文件。
- **规范化事件名**：0.163 的行形状是 `TurnItem`（`AgentMessage` / `CommandExecution` / `FileChange` / `McpToolCall` / `UserMessage`），adapter 归一成 `SessionStart` / `UserPromptSubmit` / `Stop` / `TurnAborted` / `PostToolUse`，服务端的 `turnOpen` 判据、`hasRun`、事件链配色一条 SQL 都不改。**`"Text"`（AgentMessage）与 `"text"`（UserMessage）大小写不统一**，按 `type` 逐字比会漏正文。
- **卷控三道**：白名单（只认上述几类行）、单行 512KB 上限、单拍预算（400 条 / 4MB，游标**逐行**推进——一次跳到文件尾等于静默丢事件）。首次发现的文件只回填 256KB 尾窗（2 分钟内写过且 <1MB 的从头读），7 天以上的只登记不读。
- **`cwdWhitelist` 的契约**：源自己负责路径归一（大小写 / 分隔符 / 解析），命中即把**白名单原文**回填进 `report.cwd`，调用方按原样等值匹配到项目。
- **进程内锁**：`<stateDir>/.lock` 存 pid（`pidAlive` 判活接管、60s 节流心跳）——dev 与 start 两个 daemon 共用一个数据目录时不双写同一批事件。
- **没进采集面的**（诚实清单）：`reasoning` / `token_count` / `world_state` / `turn_context` / 图片附件 / `mcp_tool_call` 的入参与结果都不是事件，dashboard 不展示；阻塞式问答的对应表位留空。

### edits 槽（会话改动汇总）

`EditsSurface` = `sessionEdits({ sessionId, transcriptPath }) → FileEdit[] | null`：`FileEdit` 是一处改动 `{ path, hunk: { before, after }, at }`，时间序、不聚合（按文件摞是 server 的事）。今天两实现 = `weave-harness/src/claude/edits.ts`（`CLAUDE_EDITS`，读转录 `Edit/Write/MultiEdit`）与 `weave-harness/src/codex/edits.ts`（`CODEX_EDITS`，读 rollout 的 `event_msg/item_completed` → `FileChange`）。

- **源头是转录，不是库里的 `hook_events`**：入站时 `tool_input` 逐字段被 `capFields` 裁到 4000 字符（`weave-harness/src/shared/json-cap.ts`），大一点的 `Write.content` / `Edit.new_string` 只剩前半份——拿它拼 diff 是错的。转录一行不裁，`Old_string → new_string`、`Write.content` 原样在 `message.content[].tool_use` 里。
- **claude 只认三个工具**：`Edit` / `Write` / `MultiEdit`（`MultiEdit.edits[]` 摊平成多条）。`Write` 记 `before: ''`（新建也是一处改动，不能消失）；`NotebookEdit` 不算——它改的是 cell 源，没有可比对的整份文本。codex 读 rollout 的结构化 `FileChange` 条目。
- **工具调用 id 去重**：中断 / 重开后同一批 assistant 条目会被重放，`tool_use.id` 是它自己的身份。
- **转录路径归 server**：`SessionProbe.transcriptPathOf`（hook 事件旁路上报进来的那条，daemon 重启后从库里最近一条事件补回），claude adapter 不自己拼 `~/.claude/projects/<slug>/`。
- **读法**：流式逐行扫（`readline` + 先按 `"tool_use"` 子串预筛再 parse），不整份进内存——实测 90MB 转录 1.4s / 909 处改动，够一次点击用；半路读崩就回 `null`，不交半份。
- **汇总与限流在 server**（`summarizeEdits`）：`GET /sessions/:id/edits` → `{ files: [{ path, hunks: [{ before, after, at, clamped? }] }], hunks, truncated }`。展示路径相对项目根（posix 分隔），项目外的保留绝对路径；单处字段裁到 200k 字符（标 `clamped: true`）、总量 4MB（超了标 `truncated: true`）——都不许假装是全份。
- **按轮取数**（`?since=&until=`，语义 **(since, until]**）：默认视图是右键锚所在的那一轮——`until` = 锚及其后第一条回复的 hook 时刻、`since` = 锚之前最近一条回复的（`editsWindowOf`，web 侧唯一判据）。下界取严格大于是因为 since（上一条回复的 hook 时刻）比上一轮最后的转录条目**晚** ~0.4–1.3s（hook 记晚一步，实测样本：UPS +0.46s ×2、Stop +0.51/+0.75/+1.32s），放宽反而漏进上一轮尾巴；上界取闭包保证这一轮一条不漏。轮与轮之间隔着「人读 + 打字 + 模型首 token」≥2s，远大于钟差 ⇒ 不会串轮。`at` 缺失或解析不了的改动没法归轮，范围视图不摆（不带参 = 全部，照旧全给）；非法 ISO 按缺省处理。**已知局限**：窗口在已加载的条目里算，贴着历史头顶右键时真实的上一条回复可能还没翻出来 → since 退化成 null、窗口变宽（多摆不少摆错）。
- **null 也是答案**：没有该槽的 harness 回 `reason: 'unsupported'`，读不到转录回 `reason: 'unreadable'`，前端如实说明「为什么这里什么都没有」，不空转、不摆空壳。
- **diff 在 web 现算**：`web/src/lib/text-diff.ts` 的 `diffLines` + `collapseDiff`，行渲染是 `components/ui/diff-rows.tsx`（与配置对照弹窗 `DiffDialog` 共用）。入口 = 对话气泡右键「改动汇总」（`SessionEditsDialog`），默认这一轮、头部可切「全部对话」（会话里还没有回复条目时隐藏切换、恒为全部）。

### images 槽（入站图采集）

`ImagesSurface` = `sessionImages({ sessionId, transcriptPath }) → PromptImageSet[] | null`：一条 user 消息 = `{ text, at, images: [{ mediaType, bytes }] }`，时间序。两份实现 = `weave-harness/src/claude/images.ts`（`CLAUDE_IMAGES`，读转录 user 条目的 image block）与 `weave-harness/src/codex/images.ts`（`CODEX_IMAGES`，读 rollout）。

- **为什么读转录**：终端输入框里粘的图，hook 载荷只有一个 `[Image #N]` 占位记号，base64 根本没进 payload；图只存在于转录 user 条目的 `{type:'image', source:{type:'base64', media_type, data}}`。与 `edits` 槽同一个理由：把被裁过的事件当真会丢数据。
- **只认顶层 image 块**：工具结果（`toolUseResult` 非空的 user 条目、或包一层 `tool_result` 的内嵌图）与 assistant 条目都不算「人贴的图」，否则气泡会凭空多出图。媒体类型只认 uploads 支持的四种（png/jpeg/gif/webp），单张 ≤10MB，超了跳过不猜。
- **codex 的读法**：rollout 的 `event_msg` → `payload.type = "item_completed"` → `item.type = "UserMessage"`（TurnItem tag 无 rename，PascalCase）→ `content[]` 里 `{type:'image', image_url:'data:...;base64,...'}`（`UserInput::Image` + untagged `ImageReference::Inline` 的 serde 形状）。hook 载荷的 `prompt` 只有 `[Image #N]` 占位文本（composer 的占位元素就是 textarea 文本的一部分，提交时原样进 `UserInput::Text`，0.164 测试实锤 `"{large} [Image #1]"`），与 claude 同构 ⇒ 认领逻辑零改动。`function_call_output` 里的 `input_image`（view_image 等工具回执）不是人贴的图，不搬。
- **读法同 `edits`**：流式逐行，先按 `"type":"image"` 子串预筛再 parse；读崩回 `null`，不交半份。
- **补采在 server**（`daemon/prompt-images.ts`）：`pendingOf` 取该会话 `UserPromptSubmit` 里「带占位、还没挂 `event_images`」的事件；与转录条目**归一去占位记号后按正文全等**认领（取时间最近的一条），纯图消息两侧正文皆空、只能按时间窗口（120s）兜底——空正文没有可比的证据，超窗宁可不挂。认到就把图 `save` 进 uploads（内容寻址，重复即 no-op）并 `linkToEvent`，之后缩略图 / lightbox / 分享图全走既有路径。
- **触发恒被动**：`GET /projects/:id/hooks?sessionId=` 取事件时 `needsImageImport` 判一下，有缺口才 `importPromptImagesOnce`——**等它一拍再回响应**（历史会话不会再来事件帧，后台补完前端没有刷新时机，图会一直不出现直到重开对话）；同一会话进程内 `attempted` 只扫一次，失败静默（回 0）。**不在 ingest 里扫**：那时图可能还没落盘，且会拖慢事件管道。单次上限 64 张 / 64MB，超出的留到下次进程。代价 = 第一次打开这段对话多扫一遍转录（预筛只 parse 带 `"type":"image"` 的行）。
- **转录路径归 server**：先取库里该会话最新事件的 `transcriptPath`（daemon 重启后仍在），`SessionProbe.transcriptPathOf` 兜底；adapter 不自己拼目录——claude 是 `~/.claude/projects/<slug>/` 下的转录，codex 的 hook 载荷直接带 rollout 路径（`hook_transcript_path` = 当前 rollout 文件，实机库验证）。
- **web 零改动**：`HookEventRow.images` → `conversationOf` → `ConvEntry.images` 的渲染早已在（发出去的图走同一条）；补采只是把「事件上有图」这件事补成真。

### rewind 槽（对话回退标记）

`RewindSurface` = `sessionRewinds({ sessionId, transcriptPath }) → RewindMark[] | null`，`RewindMark` = `{ at, boundaryAt }`，语义是**被退掉的区间 `[boundaryAt, at)`**：`boundaryAt` = 第一条被退掉的 prompt（含）、`at` = 回退后第一条新 prompt（不含）。今天两实现 = `weave-harness/src/claude/rewind.ts`（`CLAUDE_REWIND`）与 `weave-harness/src/codex/rewind.ts`（`CODEX_REWIND`，执行键 rollout `turn_id`、痕迹 = 续写档 `history_base`，2026-12-06 落地）。

- **痕迹 = 宿主的轮次计数（旧版）/ 链指针（新版），不是行**（2026-11-04 定案 + 2026-11-22 增补）：claude 实测——**确认回退那一刻转录零写入**（对话框按 1 之后文件字节数不变），不写新链根、不写 `rewound`、不写 `logicalParentUuid`。判据两代（两信号互补，谁命中谁算）：
  - **旧版（≤2.1.296）= `turnPosition.promptIndex` 被重置**：下一次提交照常接在文件尾（`parentUuid` 指向最后一行），但计数被重置到退完后剩下的轮数。⇒ 严格下降（退回更早的轮）或相等但上一轮已收尾（退回的正是最后一轮）。同轮排队连发也相等，故用「这一轮已结束」（`turn_duration` / `[Request interrupted by user]`）排除；注入消息复用计数，按文本前缀剔除。全仓 55 份转录实测：严格下降 5 次、等值+已收尾 9 次。**防误报两闸（2026-11-23，1ffd7788）**：① 压缩续跑行（`This session is being continued…` / `isCompactSummary`）把 prevP 重置为 null——宿主借它把计数退回压前，紧随的人类 prompt 复用已用过的 p 不是回退（#8520c150 四次误报的根因）；② 「相等」判据带 turnIndex 伴生闸——真重发 = 重进同一轮（ti 不动），跨轮复用 p 而 ti 照升不是回退。
  - **新版（2.1.319+，2026-11-22 实测）= promptIndex 不再重置，链 fork**：rewind 后重发的消息计数照常递增，但其 `parentUuid` **回指被退到的那条链行**（而不是当时的链尾）。⇒ human prompt 的 parent 指回已知链行 ≠ 链尾 = rewind；被退段 = fork 点到旧链尾，`boundaryAt` = 段内第一条用户消息（段里没有用户消息 = 空段，`boundaryAt = at` 不灰任何气泡）。轮次表自此按链序维护（不再按 promptIndex 对位、不补空档）；链账（uuid → 两表计数，上限 2 万行）随游标累积，未 parse 的行以正则取 uuid 且**自洽闸**：行内 parentUuid 必须命中且等于当前链尾才入账（链回指/史前一律不入，宁漏勿假——正文粘贴的同形 uuid 不许制造假 fork）。
- **读法同 edits/narration**：按字节游标增量读，`"turnPosition"` 子串预筛再 parse；轮次表与已得 marks 跟着游标一起存（`.weave` 的 cursor 跨请求累积），文件截断/换掉即整份作废重来；读崩回 `null`，不交半份。
- **路由**：`GET /sessions/:id/rewinds` → `{ supported, rewinds }`，`latestHarnessOf` + `rewindSurfaceFor`，转录路径取 `SessionProbe.transcriptPathOf`；无面答 `supported:false`。
- **web 合成**：`withRewinds(entries, rewinds)` 判据 = 气泡时刻落在任一回退区间内（`boundaryAt === null` = 从会话开头退起；多次回退取并集）；被回退气泡红虚线边框 + 置灰 + 「已回退」tag，保留展示在历史中。SSE 的 conv 刷新拍顺带重拉（回退后重发消息即刷新标记）。
- **回退节点**（`convUnits`，`conv-stack.tsx`）：渲染前在「一段连续被回退的气泡」之后、新分支第一条气泡之前插一枚 `{kind:'rewind', count}`，画成红色虚线分隔 + 「回退点 · 以上 N 条已退掉，以下从新分支继续」。它是分隔不是气泡（不参与勾选、不占 `ConvEntry`）；挂点用**后续第一条正常条目的 key** 定位，故叠层分组不被拆开（回退段若折成 narration 叠，节点落在叠之后）；段尾没有新分支（回退后还没发话）就不摆。
- **已知盲区**：回退发生在同一轮内部（Turn 没有 `turn_duration` 也没被打断，例如刚发完立刻回退重发）时无从区分；注入消息若换了前缀同理会被误判。判据宁可漏报——错误的置灰比不置灰更糟。
- **驱动面**（`RewindSurface.picker`，`weave-harness/src/claude/rewind-ui.ts`）：宿主把回退做成**只能读屏 + 打键**的模态面板，`RewindPickerSpec` 只放文法——`openCommand`、`parseList(screen) → { items:{index,text,focused}, moreAbove, moreBelow }`、`parseConfirm(screen) → RewindPickerOption[]`、`confirmPrompt(screen)`、`pendingInputOf(screen)`（输入框里没发出去的内容）、`busyOf(screen)`（屏上有 `esc to interrupt` = 回合在跑）、`emptyOf(screen)`（面板开着但一条都不给退）、键字节（`up/down/accept/cancel/clearInput`）。**索引是列表绝对索引**：每条的索引从屏上 `↑ N more` / `↓ N more` 的两个计数推（`moreAbove + 屏内序号`）；**焦点行有行首 `❯` 指针**（2026-11-04 活体推翻「只有颜色」）⇒ `focused` 也读得出，回车前用它核对落点。列表 = 用户消息 + 末行 `(current)`（`text:null`，不可选）+ 可能有前会话行；每条消息后可能跟一行**元数据**（`foo.ts +3 -1` / `N files changed +25 -17` / `⚠ No code restore`），它不进条目——空态那条带图标前缀（2026-11-05 活体实测：漏了 `⚠` 就把「No code restore」数成了第 8 条消息，对账也跟着差一）。**面板身份三样齐全才认**：独立 `Rewind` 标题行 + 紧邻它的头行 + `(current)` 收尾（被滚出屏时以 `↓ N more` 代位）；确认屏则要求标题 + `you sent this message` + 描述行。头行里的 `point before` 与 `The conversation will be forked.` 在转录正文里也会出现，单凭它们会把普通屏幕当成面板（2026-11-05 实测把代码行/中断提示/压缩状态行采成了回退点）。`spec.listHeader` 同步收敛为**面板标题锚**——server 用它区分「面板开着但文法不认识」与「命令根本没生效」，后者不按 Esc（跑着的回合上 Esc 是中断）。
**列表内容与索引以转录为准，屏只当驱动器**：`RewindSurface.sessionRewindPoints` 从转录给出当前分支的**每条用户消息**序列（`index` / 全文 `text` / `at`）——宿主面板按消息列、不按轮列（同一轮连发各占一条；排队后被吸收的 `queued_command` 也占一条，2026-11-05 活体实测），故取 `state.messages` 而非 `turns`：回退时按轮边界 `turns[p-1].at` 的时间线裁掉消息表（回退后列表自动只剩当前分支），文本复用 `promptTextOf`；`turns` 有补位空档 = 轮次不可知 → 返回 null 让调用方回落读屏。屏上那份只贡献结构量：`moreAbove` / `moreBelow`、可见条目数、焦点 `❯`、`(current)` 与**前会话行**（`/resume … (previous session)`，走 `view.previousSession` 标记、不进转录对账）。两边对账（`moreAbove + 屏上消息条数 + moreBelow === points.length`）不过 → **回落屏上文本**：面板身份已由三样锚确认，对不上只说明有一类我们看不见的条目（`--resume` 带进来的前会话、面板自己吞掉的条目），此时降级而不拒答，索引与位置仍由宿主给。
- **确认屏的选项是宿主现算的，不是固定几档**（2026-11-05 宿主源码定案）：`claude.exe` 里 `Ho(canRestoreCode)` 构造——`Restore conversation` 恒有；`Restore code and conversation` / `Restore code` 只在**这一条消息真的有文件改动**时存在（调用处 `canRestoreCode = Xe && filesChanged.length > 0`）；两项 `Summarize …` 只在宿主这一轮支持总结时存在（`onSummarize = runsNoModelTurn ? undefined : handleSummarize`）；`Never mind` 恒有。⇒ 选项集有 2/4/6 三种形状，**默认焦点也随之变**（有 code 时 `both`，否则 `conversation`）。故 `parseConfirm` 只读屏上原样的 `N. 文案` 与 `❯`，weave 不写死档位；`RewindPickerOption = { label, selected, cancel }`，`cancel` 项（`Never mind`）前端不摆。
- **服务端驱动循环**（`packages/weave-server/src/hooks/delivery/rewind.ts` 的 `RewindPanels`）：`open` **每会话并发合并、面板已开着就直接答**（`sendText` = 粘贴 + 回车两步，多开一次就真多敲一条命令，两次粘贴会拼成 `/rewind/rewind` 被当普通 prompt 提交——前端 `StrictMode` 会把挂载 effect 跑两遍）；随后先读屏：屏上有 `esc to interrupt` → 409（命令会被当普通消息排队，**不用 `turnOpen` 判——被打断的回合永不发 Stop，会把回退永久锁死**）；输入框里有字 → 只有「正是上次回退后宿主回填的那条」（内存 `refilled` + TTL）才 Ctrl+U 清掉，其余一律 409（命令会接在后面整条被当 prompt 提交）→ `sendText('/rewind')` → 轮询读屏直到 `parseList` 出结果；超时后若屏上是**空面板**（`Nothing to rewind to yet`）→ Esc + 409「没有可回退的点」，面板开着但文法没认出（`listHeader` 命中）→ Esc，命令根本没生效 → 只清输入框（Esc 打在跑着的回合上是中断，比留在框里更重）；`prepare(index)` = **重读整屏比对**（含焦点，期间可能有消息打进面板，变了就 Esc + 409；**落点原文取转录全文** `panel.points[index].text`，没有转录才退回屏上那份——确认屏回显是截断的，`samePrompt` 按前缀比两处都对得上）→ **按读到的焦点算方向与步数**（`焦点索引 - 目标索引`，正数打 Up、负数打 Down；不假设焦点恒在 `(current)`——面板被 Esc 退回后焦点留在原处）→ **核对焦点指针已落在选中那条** → `\r` → 等确认屏（不出现 = 键没打进去，Esc + 409）→ **核对确认屏回显的原文**（前 24 字归一化比对）→ 读回宿主给的全部选项；`commit(option)` = 重读确认屏（没了 = 409）→ 核对原文 → **按文案定位目标项**（不在宿主给的列表里 → 400）→ 从当前 `❯` 走 `目标 - 焦点` 记 → **核对焦点落在目标项** → `\r` → 等面板消失 → 记下回填原文 → **清掉它**（`cleared`）：宿主把原文回填进 TUI 输入框，weave 用 **Ctrl+U**（`clearInput`）清，**绝不用 Ctrl+C**——后者在回合跑着时是中断、连按还可能退出会话；判据从严（屏上内容必须仍是那条原文、归一化后完全相同，且没有 `esc to interrupt`），用户已经改过/正在打新字就一个字都不打，如实回 `cleared:false`。**任何一步对不上都先 Esc 再报错**（fail-closed）；状态只活在这个进程里、每会话单例、TTL 120s。路由 = `POST /sessions/:id/rewind/{open,prepare,commit,cancel}`，返回列表/选项与错误由 web 展示。
- **Esc 是分层退的**（2026-11-05 活体）：确认屏上的一记 Esc 只退回**列表屏**，列表屏上才真关面板 ⇒ 所有收尾走同一个 `dismiss`（现场读屏判面板在不在，打到没有为止、最多两记），`cancel` 也不依赖内存里的状态（daemon 重启后状态没了照样能把屏上的面板收干净）。
- **web 入口**：输入框整条正文只有 `/rewind` 时不投递（`isRewindCommand`），改开 `RewindPicker` 弹窗：先读列表，**点一条 → `prepare` 进确认屏 ● 把宿主此刻真实给的选项摆成按钮**（默认选中宿主焦点那一项，`Never mind` 不摆）→ 确认即 `commit(文案)`；关窗即 `cancel`（已提交则不补 Esc）；**被回退那条的原文填回 web 输入框**（只在 `cleared:true` 时——TUI 里的回填已被清掉，原文只留在这一处；`cleared:false` 说明原文还在终端输入框或用户已改过，web 不重复摆一份），焦点给输入框、光标落末尾；随后补拉对话与回退锚点（回退不改事件账，SSE 不会自己触发重拉）。**回退标记不是实时的**：判据的观测点在下一条 prompt 落盘（`promptIndex` 重置要等那次写入才看得见），故 commit 成功后气泡当场不会变灰 ⇒ 成功 toast 之外补一条 info toast 说明「标记要等你发出下一条消息后才出现」；不做前端本地预测置灰（定位被退掉的第一条只能靠确认屏的相对时间 + 原文匹配，标错比不标更糟）。本期只列**当前一屏可见**的回退点，溢出条目提示去终端里选。
- **直退通道（`RewindSurface.revert`，面板优先）**：面板是读屏打键，但 claude 回退必然有活实例，`--bg --resume` 会另起副本丢原 id，故 web 通道选择改为 **面板优先**（`RewindPicker` 先 `POST …/rewind/open`，成功即走列表 → `prepare` → `commit`）；只有开不了面板的 harness（codex）或面板不可用的会话才回落 `GET /sessions/:id/rewind/points` + `POST …/rewind/revert`。direct 屏仍留「宿主面板回退（含代码档）」入口进面板路径。`rewindRevert` 判活前置闸仍拒活实例（`claude --bg` 的 copy 副作用发生在判失败之前），文案区分「实例仍在线」/「状态未知」并在报错里指向面板回退。两家实现：
  - **codex** = app-server `thread/revert` RPC（2026-12-06 落地 42aa89dd），执行键 = rollout `turn_id`，裁持久对话历史、不动本地文件，`sessionRewinds` 靠续写档 `history_base` 读痕。
  - **claude**（2026-12-10 落地 0634857d，2026-12-30 降为兜底）= `claude --bg --resume <id> --resume-session-at <消息uuid>`，2.1.337 实测定案：**原地回退保原 id**（session_id 不变）、转录 append-only **零裁剪**（回退态活在 bg 进程内存，下一条 prompt 的 `parentUuid` 链回指落 fork 痕 = 与 TUI rewind 同构，marks/回退点列表判据零适配）；执行键 = 链行消息 uuid，`sessionRewindPoints` 已带出。`--bg` 立即返回、会话变宿主后台 idle 实例（attach 可续）；**exit 恒 0** ⇒ 成功判据解析 stdout `backgrounded ·`，失败判据解析 **stderr** 的 `started a copy` 告示（会话已在跑——宿主另起副本 fork 新 id、且明文保证原会话不变 ⇒ 如实拒绝而非带偏执行）；无 code 档（文件回退仍走面板），故面板不退役、是活会话主入口。无执行键/旧转录缺 uuid 的点如实缺键（前端置灰）。

### narration 槽（旁白：一轮里的全部 assistant 输出）

`NarrationSurface` = `sessionNarration({ sessionId, transcriptPath }) → NarrationText[] | null`，`NarrationText` = `{ at: string | null, text }`，时间序。三份实现 = `weave-harness/src/claude/narration.ts`（`CLAUDE_NARRATION`，读转录主链 assistant 条目的 text 分区）、`weave-harness/src/codex/narration.ts`（`CODEX_NARRATION`，读 rollout 的 `event_msg`/`AgentMessage`）与 `weave-harness/src/antigravity/narration.ts`（读 transcript 的 `PLANNER_RESPONSE` 正文段）。

- **为什么存在**：hook 域只有 Stop 的 `last_assistant_message` 一个文本载体——一轮里模型多次输出（写工具后又补一段收尾、分段讲解）只有最后一句能进对话气泡，前面的没有任何事件照会，转录是唯一来源。与 `edits`/`images` 同一个理由：把被裁过的事件当真会丢数据。
- **claude 读法**：只认主链（`isSidechain !== true`）assistant 条目的 text 分区；thinking 是内部推理、tool_use 是调用，都不算正文。同一条 assistant 消息宿主拆成相邻多行（同 `message.id`），各段独立成条（拼接语义留给消费方）。流式逐行、`"type":"assistant"` 子串预筛再 parse；读崩回 `null`。
- **codex 读法**：rollout 的 `event_msg` → `payload.type = "AgentMessage"` → `payload.message`（与 images 面同一条目族，`UserMessage` 是用户侧）。TUI 内建命令不落 rollout，天然不重复。
- **路由**：`GET /sessions/:id/narration` → `{ supported, narration }`，`latestHarnessOf` + `narrationSurfaceFor`，不写 harness 白名单；转录路径取 `SessionProbe.transcriptPathOf`。
- **web 合成**：`withNarration(entries, narration)` 按时刻插进对话流（`n<at>:<序>` 键、`narration: true` 徽标「过程输出」）；**与 close 气泡同文案的跳过**（空白归一比对——Stop.lam 本来就在，补进来就是同一条显示两遍）；`at` 为 null 的段落不摆（插哪儿都是猜）。SSE 的 conv 刷新拍顺带重拉（收尾落定后中间段落才齐）。

### commands 槽（`/` 候选与命令返显）

`CommandsSurface` = `inputModes`（输入的命令形态表）+ `list({ projectPath, homedir? }) → HarnessCommand[]` + `executions(transcriptPath) → CommandExecution[] | null`。`HarnessCommand` = `{ name, description, argsHint?, source, sigil? }`，`source` 四档 `builtin | command | skill | plugin`（前端只渲染、不按名字猜来源），`sigil` 答「怎么敲」（缺省 `/`，codex 的 skill 是 `$name`）。claude = `claude/commands.ts`，codex = `codex/commands.ts`，antigravity = `antigravity/commands.ts`。

- **skill 只列「当前生效」的**（用户裁决：只有生效的才可选）：claude 走官方 `claude plugin list --json` 的 `enabled` + `installPath`——**停用插件里的 skill 不进候选**；用户/项目 skill 没有逐条停用通道，照目录扫。codex 走官方 app-server 的 `skills/list`（JSON-RPC：initialize → skills/list `{cwds:[project]}`，`enabled`/`scope`/`pluginId` 都是宿主算的，插件 skill 自带 `<plugin>:<skill>` 名）；这是 Codex 唯一给出「生效集」的通道，也顺带说明它的 skill 触发符是 `$`。两条官方通道都拿不到（老版本 / CLI 缺失 / 超时）才退回目录扫描，**不假装知道启用态**。
- **候选来源各归各的目录**：claude = 内建快照 + `<proj>/.claude/commands/**/*.md`（子目录成命名空间 `db/migrate.md` → `db:migrate`）+ 项目/用户 `skills/<name>/SKILL.md`；codex = 内建快照 + `$CODEX_HOME/prompts/*.md`（文件名即命令名），`CODEX_HOME` 优先于 `~/.codex`。**内建表是版本快照**（宿主没有可扫目录），升级宿主后按 `/help` 复核——不联网、也不去猜二进制里的字符串。
- **扫描跟随符号链接**（`Dirent` 只报链接本身，不报目标）：用户常把仓库里的 skill 链进 `~/.claude/skills`（本机 9 个 skill 里 8 个是链接），`isDirectory()` 一把筛就会漏掉；判据与资源管理的 skill 扫描同口径——`isDirectory()` 为假时再 `stat` 一次看真身。目录与 `.md` 两边都这样判，符号链接成环不追（只 stat 一层）。
- **成本**：官方通道每次 `list` 起一次进程（claude ~0.9s / codex app-server ~0.5s，冷启 ~5s；Windows 经 `cmd /d /s /c` 起 `.cmd` 壳还要 +4s），故整份候选按 `projectPath|homedir` 缓 60s（`LIST_TTL_MS`）——启停插件最多晚一分钟反映到候选里，换掉的是每次请求一次进程。
- **命令形态归 `inputModes`**：`CommandInputMode = { kind: 'slash' | 'bash', sigil, named }`，claude = `/`（`named`：`/name`）与 `!`（bash 模式，整行命令行）、codex = 只有 `/`。判据唯一实现 = `commandModeAt(text, modes)`（harness driver）。这类输入**由宿主自己执行、不当作一条 prompt 提交**（实测 claude 的 `!cmd` 转录只留 `<bash-input>`/`<bash-stdout>`，hook 域零事件）⇒ 投递侧走 `armCommandAck` 的 5s 短窗口（UPS 先到就正常核销 = skill/插件命令；窗口过期按「已执行」收，不布防未回执闸），`noteActivity` 的旁证翻牌与在途视图的「已执行常驻」同用这张表。
- **返显只能读转录**：内建命令在宿主里就地执行、**不发 UserPromptSubmit**（`/compact` 只有 PreCompact、`/model` 只有 Pre/PostModelSwitch、`/clear` 只有 `SessionStart(source:"clear")`）⇒ hook 域里根本没有这一轮。转录里它们是 `<command-name>/x</command-name>` + 紧随一条 `<local-command-stdout>`；**skill/插件命令没有 stdout**（展开成 prompt、走 UPS，对话里已有气泡）⇒ 只认带 stdout 的，天然不重复。ANSI 转义剥掉再入库。
- **codex 返显如实答 null**：rollout 只记模型看得到的东西，TUI 内建命令一个字节都不落盘 ⇒ `executions` 恒 `null`（`supported:false`），前端不摆空壳。
- **路由**：`GET /sessions/:id/commands` → `{ supported, commands, inputModes }`（`projectPath` 由 server 查库得出；`inputModes` 随候选一起下发，web 只按 `kind` 上色、不自带触发符知识）；`GET /sessions/:id/command-executions` → `{ supported, executions }`，转录路径取 `SessionProbe.transcriptPathOf`。两条都走 `latestHarnessOf` + `commandsSurfaceFor`，不写 harness 白名单。命令回显并入对话时由 `GET /sessions/:id/conversation` 统一按时间线游标合并（见 §4.20）。
- **web 侧**：空白后敲 `/` 或 `$` 触发候选面板（两种触发符各筛各的候选），键盘上下选中 + Enter/Tab 插入；插入的是**原子胶囊**（`data-cmd` + 来源/触发符，与文件引用同一套 draft 序列化），提交时还原成 `<sigil><name> args` 原文。气泡侧 `commandTokensOf` 认 token：**前后必须是空白**（与引用表达式同一条判据），官方命令只在句首、skill/插件可插句中；配色 skill/插件红、官方与自定义命令黄。返显由 `withCommands(entries, executions)` 按 `at` 插进对话流（键 `x<at>:<name>`），气泡同样渲染成胶囊 + 参数 + 可选输出块。**输入框按命令形态换色**：`commandModeOf(draft, inputModes)` 命中哪些形态就换哪身皮——bash 模式用 claude 的 `bashBorder` 品红（`#ff0087`，宿主 TUI 里 bash 模式就是把输入框边框换成品红），斜杠命令用与命令胶囊同色系的琥珀；普通 prompt 保持中性。

### titles 面（会话标题双向 rename）

`SessionTitleSurface` = `sessionTitleOf(sessionId) → Promise<string|null>` + `setSessionTitle(sessionId, name) → Promise<void>`（**写半边可选**：缺位 = 该 harness 的写另有通道）。答「宿主侧当前名」的读、用户改名写回宿主的写；codex = `codex/titles.ts`（读写全挂），claude = `claude/titles.ts`（**只挂读**——写走 hook `session_title` 双向管线，见下）。**不入 `HarnessCapability` 清单**——无 web 面（前端照常 PATCH rename，server 自己分派），消费点仅 server 两处。

- **codex 名字模型（0.164 源码核对）**：两层——`title` = 宿主自动名（首条消息派生，不进 session_index）、`name` = 用户自定义名。TUI rename 与外部客户端同走 app-server RPC **`thread/name/set`**（`{threadId, name}`，camelCase）：服务端 `update_thread_metadata(name)` 落两处——sqlite `threads.name` + `<CODEX_HOME>/session_index.jsonl` append（行形 `{"id","thread_name","updated_at"}`，**append-only 最新胜**，宿主读侧 `find_thread_name_by_id` 从尾扫；清名字 = append 空串）。改完向**发起连接**广播 `thread/name/updated` 通知（TUI agents overview 据此刷新行）——weave 的短连接收不到也不需要。
- **读方向（TUI → 前端）**：`sessionTitleOf` = 读 `session_index.jsonl` 从尾扫（与宿主同判据），mtime+size 指纹缓存（hook ingest 每条 codex 事件都查一次）。接线 = `HookDispatcher.onIngest`：`extractReportedTitle` 为 null 时查装配注入的 `sessionTitleOf`（装配侧按最新事件 source 挑 titles 面），得值走既有 `applyReportedTitle` diff 采纳 → `session.renamed` 帧。**快照不进 pending 的 confirm 条件**——「reported 非 null = 宿主上报过标题」是 hook 上报语义，宿主侧名字快照没有这层含义（进去了会把 pending 误清）。宿主自动名不采（session_index 无条目）。限制（如实）：TUI 改名后无后续 hook 事件的会话，反显延迟到下一次事件。
- **claude 名字模型（读侧，2026-11-04 补）**：`~/.claude/sessions/<pid>.json` 注册表带 `name` + `nameSource` 三态——`derived` = 宿主派生的默认名（`<cwd 目录名>-<两位后缀>`，如 `vxspace-a0`，会话一出生就有）、`user` = 用户在宿主里 `/rename`、`hook` = weave 经 hook 响应下发的 sessionTitle。`claude/titles.ts` 只读 `name`、**不区分来源**（derived 也认：没上报过 `session_title` 的会话，它是宿主编唯一可读的名字），同一 sessionId 多份登记取 mtime 最新；写半边缺位（注册表是宿主的盘，改它不改变宿主内存态）。`nameSource` 不进 DB——落库的是名字本身，后续变化由同一 diff 管线覆盖。限制（如实）：注册表随进程死清空，历史会话读不到派生名；会话名下一次变化同样延迟到下一次 hook 事件。**resume 后宿主注册表会短暂给出新的派生名**（每次 resume 换一份，如 `vxspace-08` → `vxspace-ce` → `vxspace-65`）：宿主恢复自定义标题之前，`/api/sessions` 行的 `effectiveTitle` 与宿主通讯录（`ListAgents`）显示派生名；weave 的 `title` 不被派生名覆盖（dispatcher 的 derived 守卫，2026-11-30 起）。
- **写方向（前端 → TUI）**：PATCH `/sessions/:id` rename 先查 `sessionTitleSurfaceFor` 的**写半边**（`titleSurface?.setSessionTitle`）——有写（codex）→ `setSessionTitle` 走 app-server JSON-RPC（spawn `codex app-server` 短连接，initialize → thread/name/set → 杀树，与 commands 槽 `skills/list` 同一范式，10s 超时；trim 空串拒绝），**成功才 `SessionRepository.setTitle` 落库**——不挂 pending（该通道无 hook 回执，挂了永不 confirm、amber 徽标常驻；`setTitle` 顺带清任何遗留 pending），失败 502 如实报错。无写半边（claude：面只挂读）→ 既有 `setPendingTitle` + mirror 下发管线不动。限制（如实）：TUI 正开着的标题不即时变（通知只发发起连接），TUI 重开会话/列表后可见。
- **server 装配**：`surfaces.ts` 的 `sessionTitleSurfaceFor(harness)`；dispatcher 的 `sessionTitleOf` 注入在 start.ts / dev-entry.ts 两处（照 classify 引用占位同款闭包）。

### liveness 槽（会话存活判定）

`LivenessSurface` = `alive(ids?) → Promise<Map<string, boolean>>`：批量探测会话进程还活着吗。判据是 harness 专属知识，server 不自拼；**只输出判得动的条目**——判不动的会话不进 map，上游把「查不到」当未知，绝不误判死。消费方（队列落定 / terminated 补射 / 诊断 / `pidAlive` 字段）全要同步 map，而 codex 探针是异步 spawn ⇒ 装配层缓存成同步图。

- **共享合成 = `shared/liveness.ts`**：`LivenessMap`（带 `readable` 位与 `unreadableHarnesses` 集——这一拍读挂/探针失败时该 harness 的兜底判死整拍降级未知）与 `pidAliveOf` 三态合成（map 命中优先 → 查无登记兜底 → 未知）。**查无登记兜底按 harness 分账**（`ABSENT_GRACE_MS` 表，只给「活着必有登记、进程退登记即消失」的 harness）：claude 90s（注册表随进程死清）、codex 90s（thread 锁正常关闭即删——Codex Desktop / TUI 关闭不发 SessionEnd，这是唯一终态路径，2026-12-16 定案）；antigravity = null（presence 锁退出后残留，查无锁不说明已死）。空壳行（仅一条 SessionStart）不判。
- **claude = `claude/liveness.ts`**：`~/.claude/sessions/<pid>.json` 注册表（会话活动期持续刷新，进程死即停）+ `kill(pid, 0)`，全同步零 spawn。目录 ENOENT = 可靠空图（兜底照常）；readdir 其他失败 = `readable:false`（整拍不判）。server 侧 `daemon/claude-liveness.ts` 只剩 re-export 壳（存量 import 点待迁移，见 §26）。
- **codex = `codex/liveness.ts`**：`<CODEX_HOME>/thread-writer-locks/<sessionId>.lock` 独占写锁（先于 rollout 创建、全程持有——实测跨回合与长空闲不释放、正常关闭即删、崩溃后句柄内核释放但文件残留）。HELD = 活；node 的 libuv 恒全共享打开探不到独占锁 ⇒ PowerShell 一枪批量探（`[IO.File]::Open` 以 None 共享开，IOException = HELD，~1s/轮）。非 UUID 命名（`.coordination.lock`）跳过。**锁文件消失（正常关闭）→ 不进图 → 走 `pidAliveOf` 查无锁兜底**（豁免窗同 90s）。探针失败/不可用（非 win32 未实现）→ `readable:false` 空图（整拍不判；空集会被读成「全部 FREE」而误判死）。
- **antigravity = `antigravity/liveness.ts`**：`presence/<uuid>.lock` 独占探针 + 90s 宽限三态（ce902582），探针收口在 `shared/lock-probe.ts`；探针失败/不可用 → `readable:false` 空图。
- **宽限窗**（`CODEX_LOCK_GRACE_MS` 90s）：失去 HELD（FREE）不当场判死——锁的释放瞬间（正在关闭、queue 命令触碰）不该让在途消息落定 offline。锚点 = 进程内 `lastHeldAt`；daemon 重启后用 FREE 锁的 mtime 兜底（0 字节文件 mtime ≈ 创建时刻 ≤ 死亡时刻，宽限只长不短）。与 claude 豁免窗同构。
- **装配 = `daemon/liveness.ts` 的 `combinedLivenessOf`**：claude 现算 + codex 15s 一拍后台缓存（探针失败保持旧值；首拍未预热按该 harness 不可读降级），合并成一张同步 map 注入全部消费点（MessageDeliverer / WatchEngine / OrchestrationEngine / SessionSweeper / livenessRefresher / hooks-routes / ensureOpen）。可读位**按 harness 并账**（`unreadableHarnesses`：某面读挂只降级该 harness 的兜底，不牵连其余）。**活 headless 实例账并入图**（`setLiveInstanceSource`，入口在 `agentInstances` 构造后登记）：supervisor 的 started/exited 是权威账，有活实例的会话恒判活——codex 锁探针缓存 15s 一拍，新 resume 的旧会话在锁进缓存前查无登记，不并账会被查无锁兜底误判。
- **同会话多实例（双开）= 槽的可选 `instances(ids?) → Map<string, number[]>`**：claude 注册表里同一 sessionId 可能有多行登记（Web 终端 PTY 与外部终端 `--resume` 各开一个，两个进程写同一份转录）。claude 实现 = `claudeLiveInstances`（只回活 pid，**按注册表 `startedAt` 升序 = 先来在前**，缺时间戳排最前）；`claudeLivenessById` 对同名多行取「任一活即活」。装配层 `combinedInstancesOf` 合并各面，`GET /sessions` 行带 `liveInstances` 计数。
  **裁决按 pid 时间序（后到者赢）**，唯二实现：
  - 开门向：`resolveResume` → `duplicateInstanceVerdict(pids, webInstanceIds)`——旧实例里有 web PTY（`agent_instances.liveBySession`，daemon 可经 supervisor 杀）就先 `killInstance` 挤掉再 spawn；旧实例全在外部终端（daemon 杀不了）才 409 并说明，绝不 kill 别人家进程。
  - 反向（外部抢进来）：15s 后台 sweep `sweepDisplacedWebInstances`（boot 装配，dev-entry/start 各一处）→ `displacedWebInstances(pids, webRows)`——活实例 ≥2、最新那个不在 web 实例 osPid 集合里（= 外部后到）⇒ 停该会话的 web PTY 实例；最新是 web 自己（外部更老、杀不了）不动手，留双开告警。web 实例 osPid 一个都认不出时一律不下手（spawn 回执即写 os_pid，正常路径不会空）。codex 未声明该探测 = 不判。
- **非 win32 的锁探针**：flock 语义不同，v1 不实现，回 `null`（`readable:false`，全不判）——只损失 true，绝不产生错误的「死」。

### plugins / pluginState 槽（插件安装与启用）

- **claude = 完整参考实现**（`claude/plugins.ts`）：两步 CLI（marketplace add + plugin install --scope user）、installed_plugins.json 读侧、三档 enabledPlugins 覆写（user/project/local）。
- **codex = `codex/plugins.ts`**（0.163 源码核对，DECISIONS 2026-10-21）：键形 `<name>@<marketplace>` 与 claude 同形（`PluginId::parse` = `rsplit_once('@')`），拼装/拆解规则各自实现、不跨 harness 引用。安装 = `codex plugin add <key>`（CLI 内部整目录复制进 `~/.codex/plugins/cache/<market>/<name>/<version>/` 并自动写 `[plugins."<key>"] enabled = true`）；卸载 = `plugin remove`（删缓存目录，**不级联**、不动市场注册）。市场清单认 `.claude-plugin/marketplace.json`——**与 claude 共用同一份文件**（codex 的 `MARKETPLACE_MANIFEST_RELATIVE_PATHS` 第三项就是它），weave 的 `ensureMarketManifest` 维护一次两边受益；市场名取自清单 `name` 字段而非目录名（weave 已把 name 写成市场 id，恰好对上）。市场注册 = `marketplace add <本地目录>`：本地源不复制，config.toml 记 `source_type="local"`，根 = 目录本身。
- **读侧不走 CLI**（`plugin list --json` 会拉远端目录、慢且可能联网）：已装 = 缓存目录存在（最新版本 = 字典序最大，与 server 的 `readCodexPluginSkills` 同口径）；启用态 = config.toml `[plugins]`（与 pluginState 槽同一份事实）。codex 无项目档启用面——project 读写都落全局、`pluginScopes()` 恒 `['user']`。
- **removeMarketplace 按 source 路径反查注册名**（config.toml `[marketplaces]` 里 `source == <市场目录>` 的那个键；目录名不作依据），查不到 = 未注册 → 幂等返回；级联卸载该市场插件是宿主 CLI 语义，破坏性在调用方确认。
- **无市场身份的包明确报错**：codex 的 `plugin add` 必须经市场（CLI 按名查已配置市场），weave 不发明「裸目录源」惯例。
- **pluginState 槽**（`codex/plugin-state.ts`）保留：只管 `[plugins."<key>"] enabled` 布尔，供无 plugins 槽的消费方（global-config 技能分组装饰）取用；两面对同一份 config.toml 事实，不双写。

### statusline 面

`StatuslineSurface` = `segments` / `tui` / `scriptRelPath` / `generate` / `wire`。渲染器与 claude 的块词表、脚本文法、`.claude/settings.json` 的 `statusLine` 键形落 `weave-harness/src/claude/statusline/`；agy 的块词表与 `statusLine` 裸键形在 `antigravity/statusline-segments.ts` / `antigravity/statusline.ts`，仅复用同一生成器。server 的 `statusline/` 只是持久化与默认值壳（`statuslineCacheDir` 与包版本归 server）。

- 「TUI 里能不能注入」由面自己的 `tui` 答；`GET /capabilities` 的 `statusline` 行是唯一派生面，web 不按 harness 名判。
- **对话页底条**（输入框下方、贴底边、各尺寸都摆）按同一份项目配置忠实渲染，但**只摆 weave 当下有数据的块**：project / session / model / time / thinking（hook 事件自带的 `effort.level`，`SessionProbe` 只放内存、最后已知）∪ context（`used` = 转录 usage 求和的最后已知 `contextTokens`，`total` 按模型真名的 `[1M]` 标注推窗口档位——200k/1M 两档、与 `bareModelName` 剥的是同一约定，`percent`/`bar` 由该百分比现算；2026-10-24 起，此前只活在宿主 stdin 里）∪ 宿主渲染脚本算好落在缓存里的 `StatuslineSurface.facts`——今天 = `git` / `git_user` / `changes` 三块，读按 cwd 分片的 `git-<cwd 摘要>.json`、过期条目不认、文件缺席即当没有；缓存文件名与键形归 harness，server 只递缓存目录与目录路径。
- **整条一起横向滚动**（行不各滚各的），块多了不许折行也不许被裁。
- tokens / cost / rate 只活在宿主 statusline stdin 里，dashboard 这一侧没有，就不摆（与生成脚本「解析成空即丢块」同口径，绝不摆图标/标签空壳）；一块都摆不出就整条不出现。
- 这条**只读**，配置入口恒在个性化配置里那个 `StatuslinePanel`（头部标 TUI 注入），对话页不开第二处。

## §3 消息投递：层①-a 直投、中继、诊断与接口日志

### 层①-a 会话本地收件箱直投

claude 专属机制（inbox socket）；其他 harness 的 `PromptInboxSpec` = null，server 完全不尝试。

- hook 进程（会话自己的 child，继承 claude 导出的 `CLAUDE_CODE_MESSAGING_SOCKET`/`_TOKEN`）把凭据**旁路**上报（不进 payload/DB/UI）→ 消息走它直投（实测 86ms、零进程零 LLM）→ 失败即回落终端/中继/队列（层序见 §4「层序随面变」）。
- **编排域走它**（第一顺位）、**手动面不走**（恒 `forceTerminal`——直投在宿主眼里是「另一个会话发的」，要用户权威只有终端击键）。冲刷路径同样先试直投。
- **凭据落盘**：`<dataDir>/hooks/inbox-targets.json`（0600，与 auth.json 同口径的非 UI 面；唯一落点 = `InboxSocketRegistry` 的 file 参数，装配侧只传路径）。它**只解 daemon 自己的重启**——凭据活在会话进程里（socket 由它托管、token 每进程一份），daemon 重启不动它们；**会话自己** resume/重启换了 socket（旧值即废）时连不上即回落、下一次 hook 事件覆盖写回（自愈 = 每次 hook 事件覆盖刷新，值没变不重写盘）。
- **正常退出即出盘**：`SessionEnd` 进采集面后（可裁剪开关 `hooks.sessionEnd`，存量项目须重跑 `weave init`；只覆盖正常退出，kill / 关窗口不发事件）到达即 `MessageDeliverer.sessionExited`：凭据出盘 + pane 定位清 + 压队的行按「会话未运行」落定；**会话行与它的对话照常保留**（那是历史，不走删会话的级联）。
- 协议/键名归 claude adapter（`weave-harness/src/claude/prompt-inbox.ts`），server 只做通用传输（`hooks/inbox-socket.ts`）。协议出处非逆向：官方 `cross-session-messaging#the-sessions-inbox-socket`（明说该节用途含「让脚本或 hook 投递进会话」）+ CLI 自带配方。

### 中继（SendMessage）为何保留

手动面不再走它（恒终端击键），但它有三个 socket 结构上做不到的作用：

1. **具名来源**：目标看到 `Message from @weave`。注意**两条路径都是跨会话消息**——socket 直投同样被包成「Another Claude session sent a message … not typed by your user」；宿主内置规则明说这类消息永不构成用户意图 ⇒ **socket ≠ 用户权威**，宿主眼里的用户输入只有层② 终端击键。
2. **回复面**：唯一可能承载「编排保双向」的路径；今天因中继进程瞬时退出而只是理论，要做需改常驻 stream-json 长会话。
3. **覆盖非 weave 会话 / 存量未升级 hook 的项目**。跨 harness 不是它的理由（codex 无 SendMessage，落层② 终端）。

### 投递语义以官方契约为准

出处 `code.claude.com/docs/en/cross-session-messaging`：

- 中继 exit 0 只说明「已交给对方 Claude Code」——接收侧三态 Delivered / **Held**（暂扣待批）/ **Refused**（静默丢），weave 从发送侧判不了。所以 `delivered` **不是「已读」**，UI 文案别写成已读。
- 本机消息序列化超 ~100 万字符在**发送侧**拒收（我们 API 限 20k 远低于它）、同一会话快速连发也会被**发送侧**拒收 → `flushSession` **严格 1 送 1 回执**：任何一层出手都登记 `awaitingAck`，一轮只送一条，下一拍由这条的 UPS 回执触发——队列是同一个队列，不分模式/通道。
- 可达性验证走 `/status` 的 `Peer address` 与 `/list-agents`。

### 中继启动开关

- `--strict-mcp-config --disable-slash-commands` 恒开——中继不用 MCP/skills，别为它拉一遍（仍能正确应答、工具白名单照旧）。
- **禁用 `--bare`**：它快得多，但当版本下 `--tools` 白名单失效（中继跑去调 WebSearch 不投递）+ 只认 API key（OAuth 认证失败）。查到但不可用，别再试（数据见 `docs/DECISIONS.md`）。

### 投递诊断（只读）

三层「为什么送不到」的唯一诊断面 = `GET /messaging/diagnostics`（`MessageDeliverer.diagnose` + `CaptureSurface.scriptHealth`，`?project=`/`?session=` 可选）＋ `weave doctor` 那一节。四块内容：

1. 采集脚本能力位：是否 weave 生成 / 生成版本 / 能不能上报 inbox 凭据与 pane env。
2. 逐会话三通道 `ready|unavailable|unknown` 与原因码。
3. 队列条数与暂停闸。
4. 存活三态。

原因码 → 中文修法只在 server 一处。**口径恒为被动**：不真连 socket、不枚举 pane、不起中继子进程；**凭据（socket 路径 / token）永不进响应**，只出「有没有」。

查「存量项目发消息排队」先看它：**采集脚本是 init 生成物、服务与前端升级不会跟着刷**，重写判据只是文件里含 `@version weave@` 子串（与版本号无关）⇒ 重跑 `weave init` 即修，重装包不修。

### 接口日志（请求级排障面）

- 每请求一行 JSON：`ts`/`method`/`path`（含查询串）/`status`/`durationMs`/`ip`/`ua`/`req`/`res`/`resBytes`；SSE 标 `stream` 不记正文、客户端中断标 `aborted` 并保留已写出口径。
- 写入恒异步串行链、失败静默——日志不许拖慢或打断请求路径。
- 出入参先截断脱敏再落盘、**行保持 JSON 可解析**：单侧捕获 8KB（超了整段换 `[truncated body N bytes]`）、超长字符串/超长数组/过深结构各换占位符、凭据类键（password/apiKey/token/secret/authorization/cookie/x-weave-local）一律 `[redacted]`。
- **请求头只记 user-agent**——cookie / authorization / 本机令牌的值绝不落盘。
- 按本地小时切文件 `<dataDir>/logs/api/api-YYYY-MM-DDTHH.jsonl`，只留最近 24 个（写完即清）。
- 查询 = `GET /api-logs?from&to&path&method&status&limit`（**走认证门**——日志是敏感面；倒序返回、limit 缺省 200 封顶 1000）。
- 写入侧唯一实现 = `daemon/api-log.ts`，挂点 = `weaveRequestHandler` 单点（http/https 两监听共享）。

**远程排障两面皆只读、可在目标机直接取**：请求有没有到 / 走了哪条 / 耗时多少问它；「消息为什么送不到」问上面的投递诊断。

## §4 消息/编排域

设计全文 `docs/plan/session-orchestration.md`。

### 4.1 消息域 = 纯递送管道，非记录系统

消息唯一归宿是目标会话自己的转录，weave 仅投递前短暂持有（本地文件队列），送达即删、**不落任何 DB 行**。记录例外共两例：`side_questions`（旁路会话，§6）与 `hook_dispatches.prompt`（hooks 规则域的派发审计账——正文列是排查「规则触发过什么、派发到哪」的唯一证据；规则域与消息管道正交，见「回合完成判定收敛进编排」节）。

- `MessagingSurface`（messaging 槽）声明通道能力（发现 / prompt / inject / headless / watch idleSignals / attach 附件对齐）与不支持原因。
- 投递裁决唯一单点 = server 的 `MessageDeliverer`（404/409 语义拒绝；auto 忙→inject、绝无头抢占忙会话）。
- `GET /messaging/capabilities` 纯派生矩阵、无第二事实源——web 按钮与模式选项全表驱动，不写死 harness 白名单。
- 所有触发源（manual / 提醒订阅 / 编排 / webhook / cron）统一收敛到 `MessageDeliverer.send`。

### 4.2 触发源 ⊥ 投递通道

- **manual**：dashboard 唯一人工面。
- **会话提醒订阅**（`session_watches`）：触发类型集 `on_events` = `idle` / `turnEnd`(`HARNESS_LIFECYCLE[<harness>].close`) / `messageFailed`；`remaining` = 剩余次数、NULL = 持久化、**已选类型共用一个计数**。dashboard 订阅按目标 upsert——`POST /watch` 对同目标已有 pending dashboard 行**改写原行**（类型集/次数，`updateById` 拒改已落定行）而非新插影子行；会话订阅方多行合法仍走 insert。命中走 `consumeHit` CAS、同一次转场的邻接事件 1s 内合并一次；`watch.fired` 帧带 `reason`。`idle` 的命中判据 = `MessagingSurface.idleSignals`（claude 与 codex 同构 = close + SessionEnd；codex 错误收尾不发 Stop，这类回合不触发 idle/turnEnd——claude 有 StopFailure 兜底、codex 无对应事件，盲区如实写进 `unsupportedReasons.watch`）。
- **编排**：见 4.12 起。
- **不预抽 `TriggerSource` 统一接口**（三种以上触发源形态收敛后再议）。

### 4.3 手动发送：无模式选项、无通道选项

发送键就是一枚（旧的那枚箭头下拉与它记的 localStorage 已删）：路由无 `mode` 入参、恒走 prompt 通道，且**手动面恒带 `forceTerminal: true`**——直投与中继不带发送方名字，宿主也不把它们当用户输入（socket 直投被包成「另一个会话发的」、对方会话可能答给一个随机同伴），人工对话要的是用户权威。**层①-q 宿主队列例外**：codex queue 的投递在宿主眼里就是用户输入（见 4.4a），故手动面也先走它、终端击键回落。

同会话发送串行：`DeliveryQueue.tryStartSend` / `endSend` 同步抢占直投权，并发或前一条还在等回执的后来者一律入 promptbox 排队（不存在两条直投同时打终端）；前端发送走每会话一条 Promise 串行链，发送中不再锁死发送按钮/回车，本地乐观行立即可见且不被同文案服务端行误吞（`withLocalOptimistic` 跳过已在 prev 里的服务端行）。发送时刻以请求到达时刻为准（`sentAt` 随请求带用户点击时刻，未来/坏值回落服务端当前时刻），路由在自动拉起会话之前就算好并随 `SendInput.at` 落到内存行与 promptbox 行（`appendPromptbox` 读侧优先用行内 `at`，不再被入队时刻覆盖）。

### 4.4 层序随面变

唯一实现 = `MessageDeliverer` 的队列先行 + 两处按 `forceTerminal` 定的层序；调用方不自排。

- **手动面**（`forceTerminal` 恒开）= 层①-q 宿主队列（面声明了才试；codex queue 在宿主眼里**就是用户输入**，比终端击键更接近「用户本人发送」）→ 层② 终端。
- **编排域** = 层①-q 宿主队列 → 层①-a 直投 → 层① 中继 → 层② 终端。
- **队列冲洗同序**，且先试队列/直投——冲洗正是被「刚上报凭据的那条 hook 事件」触发的，命中最优。

`SendInput.forceTerminal` 随 promptbox 行落盘、重发沿用。pane 找不到时照旧入队等下一次冲洗（不假装送达），也不回落另两层。

### 4.4a 层①-q 宿主自带队列

`MessagingSurface.queuedPrompt`（`QueuedPromptSpec`）：宿主自己的排队投递机制，**各 harness 各自实现适配**（codex = `codex queue --thread <UUID> --message <TEXT>`，经 app-server `thread/queue/add`；claude = null）。活会话 <1s 注入、没开的会话下次 resume 自动领走。

- **在宿主眼里就是用户输入**（无带外来源位，投递正文 = 普通 user 回合）——这是它与直投/中继的本质差别，也是手动面敢走它的原因。
- **exit 0 = 已交给宿主队列即 `delivered`**；真到达由 UPS 回执核销（投递正文与 UPS 原文逐字相同，回执比对天然成立）。
- **不收图**（codex CLI 硬拒 `--images`）：带图消息跳过这层，层② 终端 bracketed paste 优先。
- **正文只进 argv、不经 shell**：win32 的 `codex` 是 npm `.cmd` 垫片，harness 探 PATH 上 `@openai/codex` 包的 bin 入口改用 `node <pkg>/bin/codex.js` 直接 spawn（`WEAVE_CODEX_BIN` 可覆盖）；探不到按裸名 spawn、失败即回落下一层。
- 一次性子进程、带超时（30s）：队列是小操作，挂住即当失败回落。

### 4.5 层① 原生中继

claude SendMessage：`claude -p --no-session-persistence --tools SendMessage,ListAgents -n weave` + stdin；中性 cwd 防幽灵 hook、不入 peer 注册表。

- **中继 = 本轮次的一次性子进程**：`detached: false`（win32 shell 模式本就非 detached）、**不设超时**（等待发生在目标会话内）、daemon 退出经 `HeadlessRunner.killAll()` 回收在飞子进程（win32 taskkill /T /F、POSIX 进程组→单进程回退），三平台同一入口。
- peer 私有帧协议/命名管**不逆向不直连**。peer 注册表 `~/.claude/sessions/<pid>.json` 经 claude adapter 取 sessionId→name。
- 目标会话窗口可见 `Message from @weave: <原文>`、idle 立即唤醒、忙则下一 tool round 到达。
- **单向注入**——中继发完即退、无接收方会话。**手动面**投递载荷头部带「无需回复」注记：`oneWay` 由触发源定（手动路由 true、编排引擎缺省 false = 编排域双向对话保留），注记随 `oneWay` 落 promptbox 行；`PromptRelaySpec.instruction` 归 harness 规格，server 只传 peer 名 + 原文 + `oneWay`。注记是文本内引导非硬闸。

### 4.6 层② 终端

**无原生 peer 消息的 harness** 如 codex；**经 `TerminalBackend` 能力方法泛化**、不散写 wezterm。

- **wezterm**：`cli list` 枚举 + `cli send-text`。
- **Windows Terminal**：wt 没有 per-pane 写入面，走 conhost 的**输入记录通道**——`AttachConsole(会话进程)` + `WriteConsoleInputW`，不抢焦点、不依赖窗口在前台。会话进程取 hook 子进程自带的 `CLAUDE_PID`，`WT_PROFILE_ID` 认世界，pane id = `wt:<pid>`；经 `powershell -EncodedCommand` 把内联 C# 送进 P/Invoke，写的是 pane 自己的 console 输入缓冲区，故与窗口是否聚焦无关。**INPUT_RECORD 缓冲必须 `AllocHGlobal` 手写、stride 恒 20 字节**（x64 布局 = WORD EventType + 2 pad + KEY_EVENT_RECORD 16，union 对齐 4 **不对齐 8**——stride 写成 24 时第 0 条恰好落在真实槽 0、后续条全部错位，表现即「只有第一个字符能到、其余被 conhost 当垃圾丢掉」；24 与 20 只在字节 0 和 120 处重合，故偶有第二个字符幸存，错位公式可逐条对上实测）。
- **Konsole**（KDE）：`KONSOLE_DBUS_SERVICE` + `KONSOLE_DBUS_SESSION` 定位，会话自带的 D-Bus `sendText` / `sendKey`，pane id = `konsole:<服务>|<会话路径>`。
- **iTerm2**：`ITERM_SESSION_ID` 定位、AppleScript `write text`——**只有文本通道，中断/作答诚实不支持**。
- Terminal.app / ghostty / gnome 按通道现实实现、没有就诚实不支持（前三者的通道就是「没有」：无 raw key 注入、无文本写入，`keystroke` 要前台故不用）。

投递配方 = bracketed paste 打原文 + no-paste CR 提交。**超长由后端自己分段**（argv ~32k / env 块各是上限，按 UTF-8 字节在码点边界切；首段前补 paste 起标记、末段后补止标记 + CR）——同一 paste 会话内多枪续排，宿主看到的仍是一次粘贴。正文自带 paste 起止标记时退回整段单发（手工分段的标记会被正文提前闭合），装不下就让通道如实失败，不悄悄截断。

### 4.7 层③ promptbox 队列与判死

`<dataDir>/hooks/promptbox/<shard>.jsonl`，daemon 只写、与 handler 消费的 outbox 严格分离。

- **判死即不入队**：三层全无通路且目标已判死（`pidAliveOf === false`，与「已终止」态、两条 terminated 补射同一判据）时**不假装排队**，落 `failed` + `reason: 'offline'`（web 出中文说明、发送手势回音 toast；`send` 仍回 201——请求合法、只是这条没送出去）。冲洗时该会话队列整批落定清队（不再每轮白探 pane 枚举）。
- 判不动（null）照旧入队，**不置暂停闸**（队列已空，闸只会挡住重发这条有意的可逆出口）。
- 冲洗双触发 = weave 项目会话 ingest 事件即时 + 隐藏刷新器只在队列非空时探（扫 peer 注册表与 pane 枚举，幂等）。

### 4.8 门控、图片随附、上传与孤儿回收

- **prompt 门控** = 层① `MessagingSurface.prompt`（claude 有、codex null）**|| 层② 终端文本通道可用**，能力矩阵两者皆无才置灰。
- **附件随附**：`MessagingSurface.attach`（`AttachSpec { kinds, composePrompt }`）答两件事——`kinds` 收哪些类型（`image` / `file`），`composePrompt` 一个已落盘文件怎么被认出来。这是 harness 知识，server 只传语义参数（原文 + 路径/媒体类型/原名）。claude = `['image','file']`：裸绝对路径放原文后独立一行（与它自己的粘贴文法同源），图会被粘贴处理器转成 `[Image #N]` + 真 image block，**普通文件没有附件形态**、路径原样留在 prompt 里由模型自己 `Read`；codex = `['file','image']`：同为路径进正文，普通文件模型自己读，**图片靠默认开启的 `view_image` 工具**（features 表 Stable + default_enabled，0.164 实测本机 rollout 有真实调用）拿路径自己看图——终端里用户粘贴图片路径时宿主也会当场转图附件（`handle_paste_image_path`），但那是「粘贴事件」才认，weave 投递的路径就是一段正文，两种形态模型都接得住（queue 通道硬拒 `--images` 形参，路径文本不受影响）。**原文已含某附件路径（web 占位胶囊的原地展开）时该附件不再追加**——删掉胶囊路径即从原文消失，追加自动恢复。null = 不收附件，按钮按位置灰。`GET /messaging/capabilities` 下发 `attachKinds`，web 据此出按钮与 `accept`。
- **附件占位胶囊与上传位置记忆（web composer）**：选文件（选择器点按钮前记住的光标 / 粘贴选区 / 拖放落点）时立即插入「上传中」占位胶囊（`data-attach-pending` = 暂存格本地键），之后继续输入不会搬动它；上传落盘原地替换为正式胶囊。占位不进 `serializeDraft` / 草稿快照 / 发送；撤格、上传失败或用户手工删掉占位即移除占位并中止上传（真源对账 = `use-conv-actions.reconcilePlaced`）。文件胶囊序列化成落盘绝对路径（真·原地引用，回执比对原样含它）、图片胶囊序列化成独立成行的落盘路径（宿主粘贴处理器只认独立成行的图片路径，气泡按 `[Image #N]` 内联回图）。胶囊 = `contenteditable=false` 的 span（`data-attach` 五属性），草稿快照带 `{a,p,n,m}` 四元组；撤格同步摘胶囊（悬空胶囊会发幽灵路径）。上传 DTO 带 `path` 字段（前端不拼路径、只透传）。
- **胶囊拖动（web composer）**：引用 / 命令 / 附件 / 会话 / 项目五类胶囊与上传中占位共用鼠标指针拖动（`use-chip-drag.ts`，触屏暂不做）：拖动时蓝色竖线标出待插入位置；胶囊按左右半判前/后，文字与空白用 caret 位置取落点；落点按 `chipPad` 规则补齐前后空格（胶囊前后必须是空白），源位置由 `cleanupChipSeam` 收拢空白，避免留下双空格或悬空空格；拖动不触发点胶囊的打开选择器/预览点击。
- **草稿 DOM 模块边界**：芯片构造与空白规则归 `draft-chips.ts`，指针拖动与落点几何归 `use-chip-drag.ts`，`use-draft-editor.ts` 只保留草稿 DOM 手术、触发符与持久化装配。
- **投递文本在投递时经 `wireTextOf` 现合成**（唯一落点；`msg.text` 恒留用户原文——回执比对与气泡文案都靠它，队列只存附件引用、重启后按现 harness 面重合成）。
- **prompt 长度策略**（不分 harness——paste 通道归终端，四后端都有；常量在 core `harness.ts`）：≤ `PROMPT_PASTE_THRESHOLD_CHARS`（2,000 **码点**）走原层序；**超过一律层② 整块粘贴**（宿主折叠成 paste 块；socket 直投的宿主端 inbound 尺寸上限未知，不让长文去撞），pane 定位不到**回落原层序**、消息不丢；`PROMPT_MAX_CHARS`（200,000）之外 400 拒收。两值随 `GET /messaging/capabilities` 的 `promptLimits` 下发（web 不自带第二份）：web 在超硬顶时不发请求、草稿原样保留，超阈值时灰字提示「长文本将整块粘贴投递」。
- **只有图才逼层② 终端**（`hasImages` 按媒体类型判，不看有没有附件）：普通文件的路径走 socket / 中继 / codex queue 与走终端是同一个结果。
- **带图消息层② 优先**：只有 bracketed paste 能把路径转成 `[Image #N]` + 真 image block，socket/中继拿到的是裸文本路径；打不进照常回落层①-a / 层①（降级为路径文本）。
- **上传件内容寻址**：`<dataDir>/data/uploads/<净化原名>-<sha256 前 16 位><ext>`（图按媒体类型定扩展名，非图沿用原文件后缀）——原名进路径是为了让会话 TUI / 转录 / 模型上下文直接看得见用户传的是哪个文件（此前纯哈希名，会话里认不出附件）。净化 = 去扩展名、Windows 非法字符换 `-`、**空白折成 `-`**（claude 的粘贴处理器按空白切路径边界，带空格的路径会破坏图片识别）、截 48 码点。存量旧行保持 `<sha256><ext>`，`pathOf` 读时回落、**不迁移**；重复内容（同 id 不同名）只留首名那份文件。`GET /images/:id` 长缓存；**上传 ≠ 投递**。
- **分块上传（断点续传）**：`POST /uploads/begin`（name/mediaType/size，超限当场 413）→ `PUT /uploads/:id?offset=N`（裸字节，单块 ≤16MB）→ `POST /uploads/:id/finish`。半截件落 `cache/tmp/uploads/<id>.part` + 同名 `.json`（**可弃产物**，不进库），finish 才流式算 sha256 并 `rename` 进 `data/uploads`（同盘原子）。偏移对不上回 409 `{received}`、没收到最后一块 finish 回 409——**服务端不猜不补齐**。临时件 24h 被 `UploadSessions.sweep` 回收（与孤儿回收同轮）。web 侧唯一实现 = `web/src/lib/upload.ts`：4MB 一块、XHR 取 `upload.onprogress`（fetch 没有上传进度），续传点记 sessionStorage（键 = 名字+大小+修改时刻），进度画在附件格自己的图标上（小进度条 + 百分比）。
- **孤儿回收 = 引用计数式**（`UploadRepository.pruneUnreferenced`：删「没有任何 `event_images` 引用」的文件 + 行，1h 宽限——编辑器里选了图还没发的那份此刻也无引用；三处触发 = 删会话（`purgeSession` 内、**在 `events.deleteBySession` 之后**，指针靠级联先没）/ 项目归档 / `SessionSweeper` 每轮；**被引用即永不删**，历史气泡的图不会因清理破掉；否决按会话分目录——去重失效且上传时本就无归属）。
- 回执命中把 upload id 挂到那条 UserPromptSubmit 事件上（`event_images` 指针，消息本身仍不落库）供气泡缩略图跨刷新回显；带图回执比对放宽一档（claude 的粘贴处理器会吃掉多行原文的换行）、纯图发送认空 UPS。

### 4.9 路径引用与只读预览

表示法归 `MessagingSurface.pathRefs`（`PathRefSpec` 的 `kinds` / `lines` / `expression` / `recognize`）：答「这个 harness 怎么引用项目内文件」。

- 表达式（`@p`、`@p#L起-止`、目录尾斜杠；**带空格路径 = `@"p"` 双引号形状**，2026-10-26 实测宿主认、转义/单引号/裸空格都不认，见 DECISIONS）**只在服务端产出**（列表 `GET /sessions/:id/files` 带整文件形状、带行区间走 `GET /sessions/:id/ref` 现算）；web 只当不透明字符串贴进输入框、胶囊另存服务端给的 path/kind/lines 原文、从不反解表达式。
- **反向认引用 = `recognize`（`expression` 的逆运算）**：粘贴回填时把一段现成文本还原成胶囊，走 `POST /sessions/:id/refs/recognize`。文法归 harness、**存在性归项目索引**（`hasPath` 二分查排序好的 files/dirs，不为此做一份 Set），索引里没有 / `kinds` 不认的一律不认；`ref` 回的是服务端 `expression` 归一后的形状（`@p` 归一成 `@p/` 这种差别由服务端消化）。
- **引用前后必须是空白**（行首/行尾也算）：`看@a.ts`、`@a.ts，还有`、行内反引号里包着的都不算引用——前端那条 `@` 判据与服务端同一个规矩（输入框里粘着字敲 `@` 不弹选择器），否则邮箱、中文粘连全是误弹。胶囊不是空白：紧跟胶囊再敲 `@` 也不算。
- `lines` 答「选择器摆不摆行号选择」；codex = false（宿主不解析路径后缀，`#L` 只会是正文的一部分）。
- **codex 的文法 = 裸相对路径**（`weave-harness/src/codex/messaging.ts` 的 `CODEX_PATH_REF`）：输入框里按 `@` 唤起的文件补全，选中后 `@` 连同查询词被**整体替换**成补全给出的相对路径（0.164 composer 测试实锤：`"@src  $HOME"` 补全 `src/main.rs` 后文本 = `"src/main.rs  $HOME"`；带空格路径包双引号，同 `insert_selected_path`）。目录引用惯例带尾斜杠。`recognize` 只认「长得像路径」的词（含 `/` 或 `.`）、双引号形式须内含空白（宿主只对带空格路径加引号，普通引语不进候选）、前后必须都是空白——存在性照旧由 server 的索引判。
- 选择器手势（`FilePicker`）：**单击只挪光标**（第三栏跟着走）、**双击 / Enter 才落定**（目录行 = 进入），空格与左侧勾选框 = 加入/移出「已选」，`Ctrl/Cmd+单击` 与 `Shift+单击`（连选）是桌面加速键；触屏没有 hover 与修饰键 ⇒ 单击仍是「进入」，多选只靠**常显**的勾选框（藏起来的钮在触屏上等于没有，§11）。已选非空时底条出「插入 N 项」，一次落定一批胶囊（顺序 = 点选顺序）。落点恒为**唤出选择器时那枚 `@` 的位置**（`atRange` 交给 `insertNodes` 消费，不是末尾追加）；胶囊前后必须是空白（服务端认引用的判据）——紧贴字补一个空格、本来就空着的不重复补。`pathRefKinds` 不含 `dir` 时目录行不给「引用此文件夹」。
- **行选区 ⇄ 勾选联动**：行号点出区间（第一下起、第二下止，起点上再点一下 = 取消）即**自动勾上**该文件、取消即退勾；「只引用文件」没有区间可依，仍要手动勾或空格。勾掉带区间的那条同样退区间（两处手势一个口径）。落定时带区间的那条现算表达式（文法归服务端），其余用条目手里的 `ref`。
- **键盘优先**：导航键挂 **document 捕获阶段**（点过侧栏/面包屑/底条、焦点落到 `body` 之后照样能用），查找/跳行小输入框除外（方向键归光标）。**默认焦点在弹窗自己身上**（`tabIndex=-1`），不在搜索框——否则空格成了打字、退格还会删掉背后输入框里那个触发用的 `@`；可打印字符一律转进搜索框（打开就能直接敲）。搜索框空着时空格仍是「勾选」，打了字才归查询。方向键一走 `kbdNav` 立起，**悬停不再抢选中**，直到鼠标真动一下（`mousemove`）才把选中权交回指针。
- 第三栏答「这条选中是什么」：目录列直接子项（**只读**，下钻仍归第二栏，两栏都能进会打架）、文本给只读编辑器、图片给 `<img>`；换选中防抖 150ms + 目录/正文各一份 LRU（箭头连滑不重取）。
- 预览是**只读**编辑器（`editable.of(false)`）、**没有替换**——查找与跳行用自绘的一条小条，不用 CodeMirror 自带搜索面板（那面板恒带 Replace 一行）。
- **索引不常驻、不 watch，但重建结果落盘**（`daemon/project-files.ts`）：打开选择器第一拍带 `?fresh=1` **旧账先出、后台重建**（2026-10-28 裁决：无条件阻塞重建实测 1.7-3.2s，「每次打开都很慢」由此而来；现改为手里有旧账——内存或盘上快照，指纹变了也算——先端出去，同时在后台发起重建，跟进的 fresh 请求搭在飞的车拿新账；前端打开后静默补一发换新账，用户已操作就让位。只有手里真没有才同步重建）（`git ls-files`，非 git 回落枚举），之后每敲一下只走缓存。缓存不是纯 TTL：命中时先核 **git 指纹**（`.git/index` 的 mtime + size；worktree / 子模块按 `.git` 文件里那行 `gitdir:` 找过去），变了立刻重建、没变才复用（一次 lstat + 一次 stat，比一个请求本身还便宜）；**硬窗 30s**（`INDEX_TTL_MS`）兜底，因为新建的未跟踪文件不动 `.git/index`。
- **落盘 = 可弃档 `<cache>/index/<projectId>.json`**，只作 daemon 重启后的 L2（内存空着才接手，`INDEX_MAX_STALE_MS` = 10 分钟、版本/根/git 指纹全对得上才端出去；`fresh` 手里有盘上快照也先端它、后台重建换掉）；写是一次 `tmp + rename`、失败静默（可弃档丢一层就丢一层），启动时 `pruneFileIndexes` 删掉已不在库里的项目。内存 LRU 只留 `MAX_CACHED_PROJECTS` = 3 份。
- **重建的 spawn 账**：`listViaGit` 两枪并行——`--cached --stage --others --directory`（主枚举，`--stage` 一枪两用：160000 gitlink + 120000 符号链接）与 `--others --ignored --directory`（只找被忽略的嵌套仓）。Windows 每次 spawn 数百 ms，串行曾是重建大头（实测 550ms → ~220ms）。**第二枪用 `--exclude-standard`、不用主枪那套显式排除**：同样 `--directory` 下单独给 `--exclude-per-directory` 要 **2.1s**（bsw 实测），standard 174ms——两者只差「`info/exclude` 里那批算不算忽略」，而这一枪只用来找仓库边界，算不算都不影响索引（那批文件照旧走主枪的未跟踪路径进来）。
- **重建走增量**（`updateIndexFrom`）：主枚举的 `--directory` 把未跟踪目录折叠成一条（bsw 80k 未跟踪文件：2.7s → 0.17s），展开时先看**子树里每一个目录**的 mtime（`subtreeStateOf`，逐层并发——祖先 mtime 不因深处增删而变，只看折叠目录自己是错的；7.5k 目录 / 89k 条目 0.6s）：全部早于上一份账的 `at - 2s`（`REUSE_SLACK_MS`）就**整段复用旧账**（毫秒级），否则只定向重扫那一个目录（`git ls-files --others --exclude… -- :(literal)<dir>/`，与全量同一套 ignore 语义，不做本地 readdir 猜忽略规则）。不复用的四种：子树里有 `.git`（嵌套仓按用户裁决每次全扫）、有符号链接 / junction（git 会平铺目标内容而本遍走不到，mtime 判据会漏）、读不动、条目超上限；**空目录 readdir 一发就直接给空**（不起子进程）。嵌套仓递归并发（`NESTED_CONCURRENCY` = 4，note 十仓串行 ~2s → ~0.5s）。实测 bsw 3.7s → 1.25s、note 1.7s → 0.7s，结果逐项相同（`updateIndexFrom` 那组用例比对两路全等）。
- **别拿 `WatchService` 的 chokidar 去刷源文件**：它只挂资源面，源文件上每实体一个 `fs.watch` 的账已经量过（1.3 万文件 → 1.3 万个句柄、一次扫描 20s、24s CPU），而且事件会漏，漏了就永远陈旧；枚举一个项目比它便宜三四个数量级（本仓 650 文件 283ms，大头是两三次 git 进程）。
- **索引形状分两层（落盘只写快照那七个字段）**：`FileIndexSnapshot`（`v` / `root` / `at` / `stamp` / `files` / `dirs`）= 可序列化那一份；`FileIndex` 在它之上挂**派生态**（`lower` / `dirLower` 小写表、`children` 目录子项映射）。`enumerateIndex` 产快照、`hydrateIndex` 是「快照 → 可查索引」的唯一入口、`buildIndex = hydrate(enumerate)`；将来读盘只需 `hydrateIndex(JSON.parse(...))` 再核 `v` / `root` / `stamp`，形状不用再改。
- **匹配 = 有界 Top-N + 满档即停 + 分刀让出**：`startMatch` 只留 `limit` 条（新条目顶掉最差那条再冒泡）；最差那条已是最高档（名字前缀）时直接收工——此时 `total` 只是**下限**、同档内的先后由扫描序定，响应带 `capped` 让前端说「前 N 条命中（还有更多）」。`matchPaths` 每刀 ~8ms 让出事件循环（30 万条全扫一两百毫秒，一口气跑完这段时间里所有请求连 SSE 写帧都得等）。**匹配只认条目自己的名字**（名字前缀 > 名字包含 > 名字子序列三档，`rankOf`）——路径段命中不算（用户裁决：搜 `route` 不该因 `routes/` 目录命中而带出 `other.ts`）；命中区间恒落在名字段（`rangesOf`）。**范围 = `dir` 子树**（'' = 全项目）：排序数组里 `dir/` 前缀是连续段，二分进段、出段即停——搜索范围跟随选择器当前所在目录，不是全项目。
- **目录浏览 O(子项)**：`listDirOf` 直接取 `children`；排序**等第一次浏览这个目录**才做（30 万条上建索引时全排一遍要半分钟），且共用一具 `Intl.Collator`（`localeCompare(…, {numeric:true})` 每次现造排序器：30 万条 603ms vs 26ms）。
- **子模块里的文件也在索引里**：git 只给子模块一个 gitlink（mode 160000），得各自进去再列一遍（`--recurse-submodules` 给不了 `--others`，而子模块里刚建还没 add 的正是最想引用的），gitlink 自身只当目录、不当文件；没克隆的子模块不进去问 git（空目录里 `ls-files` 会往上层仓库上溯、把外层文件挂到它名下）。

### 4.10 pane 定位：locator 优先、标题+cwd 回落

**层② 的定位与击键按会话自己上报的 pane env 走、与开窗 preset 无关**：preset 答「weave 往哪个终端开窗」，pane env 答「这个会话此刻在哪个终端」，两者只在用户从不换 preset 时重合（换成 wt 不该让活在 wezterm pane 里的会话失去停止/作答）。

分派两处各归一个事实源：

- **定位按 env 反查 preset**（`locatorPresetOf`，遍历 core 的定位键表——preset 名不散写）。
- **击键/文本按 pane id 认领后端**（`TerminalBackend.ownsPaneId`，id 表示法归后端）。
- `locateScreens` 按世界分组各问各的后端（契约仍是每会话一行）；`available` = 定位键表里有没有能打字的后端。
- **配置的后端只管开窗与 `listPanes`**（标题+cwd 启发式回落的枚举面仍只在 preset 指向的终端世界里猜，不跨世界乱打键）。

定位链路：

1. hook 子进程与目标会话同 pane、天然继承 `WEZTERM_PANE`/`WEZTERM_UNIX_SOCKET` 或 `CLAUDE_PID`（键表唯一出处 = core 的 `TERMINAL_LOCATOR_ENV`，内联进生成的 hook 脚本、同 `TITLE_EFFECTIVE_EVENTS` 先例）。
2. **键表按「内到外」排，最内层的先命中**——`wt` 必须排在 `wezterm` 前：从 wezterm shell 里起的 wt pane 会同时带着外层 `WEZTERM_*`，只有 pid 指得住真正在跑的那个会话。键表增改后存量项目须重跑 `weave init` 才有新键，采集脚本是 init 生成物、不随包升级。
3. 随每次 hook 事件旁路上报（与 inbox 凭据同口径：**逐行**字段、只放内存、不落库——inbox shard 按**项目 token** 分片，同一 claim 里常混着同项目多个会话 ⇒ 会话级事实一律逐行取，按组聚合会把 A 的 socket 记到 B 头上、消息直投进别的会话）。
4. **信源闸（能力面 `MessagingSurface.paneEnvSource`）**：`'hook'`（claude，缺省）= 旁路上报可信，照采；`'launch'`（codex：hook 由共享 app-server daemon 代跑、env 冻结在 daemon 启动地，系统性失真）= **忽略上报**，改信 weave 起会话的 spawn 回执起点——`TerminalBackend.run/runAt` 返回 `LaunchOrigin`（env 形状同上报、键形归后端出 core 表；候选路径与 wt/osascript 无回执 = null 不产出）。sessionId 事后才知道（宿主自己生成）：new-session 走**起点候选队列**（`MessageDeliverer.notePendingOrigin` → `pending-origins.json`，FIFO + TTL 15min，ingest 侧 `claimPendingOrigin` 按 (harness, projectId) 认领）；open-terminal / 编排判死拉起（sessionId 已知）直接 `notePaneEnv`。手动开的会话没有起点，不分组（不猜）。**headless 实例绑定的 `WEAVE_INSTANCE_ID` 消费乘同一道闸**（2026-12-08）：'launch' 的 harness 不采 hook env 里的实例 id——非空也可能是共享进程冻结的别家旧值（2026-12-07 活体双卡根因）。
5. `MessageDeliverer.notePaneEnv` 存本会话的 env → `TerminalBackend.locatePane` 用「pane 号 + 同实例 socket」反查（`weztermPaneFromEnv` 纯函数，枚举到的活 mux 里比对；`WEZTERM_*` 键缺或实例对不上即 null；wt 走 `wtPanePidFromEnv` 纯函数，pid 须仍存活）→ 命中即用、**不做任何猜测**。
6. **web 会话（Runtime Host 里的 PTY）多一源**：env 之后、标题回落之前问 `PromptTerminal.paneOfSession(sessionId)`——合并通道按 `agent_instances.liveBySession` 找该会话绑定的活 headless 实例（多开取 startedAt 最晚者，与挤掉闸「后到者赢」同一裁决），pane id = instanceId 直接认领 headless 后端。没有 headless 宿主 / 没有绑定 = null，不猜。用途：daemon 刚重启（pane env 表空）或 env 被旧冲突清掉的会话，关闭/停止/作答仍可达。
7. 未上报或定位失效（pane 已关 / 换 mux / 换窗口）才回落标题剥 ✳ spinner 前缀 + cwd 匹配、歧义拒绝不打。

**实例 ↔ 会话绑定（`agent_instances.harness_session_id`）的三个确定性通道**（2026-12-08 定案；会话唯一标识 ≠ 进程号 ≠ 终端实例 id，绑定只认「spawn 前已知」或「宿主进程树内回报」，绝不按 cwd/时间近邻猜）：

- **hook env 旁路**（claude / agy）：spawn 注入的 `WEAVE_INSTANCE_ID` 随会话进程树遗传，首个 hook 事件即绑（inbox-worker 唯一消费点；agy 的 hook 同样生在自己进程树内——2026-12-08 实测纠偏了「同 codex 共享 daemon」的旧假设，`paneEnvSource` 已改 `'hook'`）。codex（'launch'）不走此通道。
- **resume 起手绑**（`openSessionTerminal` headless 臂）：sessionId 已知，spawn 成功即 `bindSession`（实例行在 `spawnInstance` 内先落库，UPDATE 必命中）——恢复场景不再等懒触发的首个 hook 事件。
- **预建**（`ResumeCommandSpec.precreate`，codex）：spawn 前短命 app-server 三拍——`thread/start {cwd}` 拿 thread id → 同进程 `thread/read {includeTurns:true}` 触发 `persist_thread` 物化 rollout（0.174 实测：turns 水化报 -32601 但物化先于报错完成）→ `thread/read` 取 `thread.path` + `existsSync` 验落盘。成功 ⇒ TUI 以 `openArgs(id)` 交互 resume 形起 + 起手绑定 + title 直挂已知 id；失败（null）回落裸起（可用性优先，绑定回旧态不更糟）。
- **启动实例入口（web，2026-12-08 用户裁决取代占位行合成）**：server /sessions **不再合成占位行**——旧判据锚在「过滤后响应集」上，`?ids=` 补丁与 `?archive=only` 两条过滤路径会让已建档实例被误判未建档重新合成（截图双卡根因）。未建档实例（懒建档宿主 spawn 成功、首条 hook 事件前）的可见性 = **前端从 `agentInstances` 快照帧派生启动条目**（`web/src/components/tasks/startup-entry.ts` 的 `startupEntriesOf`：`sessionId = instanceId`、`placeholder` 标记，仅喂渲染——不进状态总线会话账本、不进收纳/搜索；条目在状态总线派生一次，会话列表、列表计数与项目行徽标读同一份），同 instanceId 真行（`webInstanceId` 精确相等）已在账上即剔除（防绑定落定一拍双显）。发送链不依赖任何行：`unboundInstanceOf` 认 instanceId、对话/中断/关闭全通。退场跟移（TasksPanel `promotedId`）与新建选中都按**实例锚**：条目 `sessionId === instanceId`、真行 `webInstanceId === instanceId` 精确相等（TasksPanel 的按项目/harness/时间猜接替已删——猜会切到别人的会话）。实例起/停/绑定落定无 hook 事件 ⇒ server `onStatusChange` 发 `sessions` 失效帧 + 5s `agentInstances` 快照帧（值变才推），web 在 session-status-store 注册失效器。

因此**手动调整 pane 位置天然被跟上**（'hook' 信源）：会话下一次 hook 事件就带着新 pane 重报，旧值随 `forgetSession`/`forgetProject` 清；'launch' 信源（codex）的起点是 spawn 时刻快照、不随移动自愈——失效时 locator 存在性校验回 null，回落标题+cwd（宁可 409 也不误注入），resume 到新 pane 则由下一次 open-terminal 的起点覆盖。

**同一份 env 只归一个会话**（claude fork / TUI 内 `/resume` 都会让两条会话上报同一 pane）：裁决 = 先到先得，前持有者静默超 `PANE_CLAIM_HANDOVER_MS`（120s）才让位；后到者记「冲突」、击键/关 pane 如实 409，绝不打进别人的终端。**换会话不是退出**（`sessionHandoffOf`，2026-12-01）：同一 TUI 里 `/resume` 切走时旧会话发 `SessionEnd{reason:'resume'}`、接班会话发 `SessionStart{source:'resume'}`，进程没死——此时不关 pane、不杀 headless 实例（关/杀打死的正是刚 resume 出来的会话），实例改绑接班会话（`bindSession(force)`），被旧会话挡住的接班会话直接接管 env。**持有者真退出**（SessionEnd 非 resume）时指向它的冲突随之失效——冲突只在被挡会话下一次上报 env 时重判，空闲会话可能永远没有下一次，留着就是永久 409。

### 4.11 inject / headless / auto

三模式仍是 `MessageDeliverer` 的能力（会话提醒订阅用它），但**路由与编排都不开模式选项**：`/sessions/:id/messages` 恒 `mode: 'prompt'`，编排引擎也恒投 prompt。

- inject：忙排，下一拍 additionalContext。
- headless：`promptStdin=true`——stdin 传 prompt、命令行无用户内容，win32 `.cmd` shim 由此可经 shell 安全启动；shell 模式禁 detached（实测该组合丢管道输出）。headless 终态仅内存 + SSE、daemon 重启即丢。
- auto：忙→inject、闲→headless。

### 4.12 编排 = 多入口/出口图

`orchestrations` 表 = 名字 + 起始文本 + **节点/边** + `enabled` + `cron`，一份全局共享列表。节点是对象数组：**session 节点 id = sessionId**（运行态 pending 键、`RunEvent.from/to`、画布 flash 全按它流转），**webhook 节点 id = `w:<uuid>`**（入口带 `webhookToken`，出口带 `url`/`secret`），**trigger 节点 id = `t:<uuid>`**（手动触发纯入口虚节点：只出必连，没有会话在后面——手动触发选中它时正文经出边 `{upstream}` 下发，`start()` 分流成「session 入口投首消息 / webhook·trigger 入口 fire 载荷」）。`project_id` = 入口 session 节点所属项目（入口必须同项目；webhook-only 由创建方显式给），中间节点可跨项目。

图是**任意有向 DAG**（≤24 节点 / ≤64 边，无自环 / 无重边 / 无重复边 id / 无环）。**入口 = 无入边节点、出口 = 无出边节点；中间节点只能是 session 且必须有两端方向；webhook 节点只能站两端**（两端形状 XOR 判据 + 出口 URL http(s) 校验）；**trigger 节点不可有入边**。可达性不单查：入口 = 全部无入边节点，DAG 里入边链必然落回某入口，多源可达恒真（成环已被拒）；孤立 session 节点 = 自成入口的平凡编排，合法。校验唯一实现 = `hooks/orchestration-graph.ts` 的 `validateOrchestration`——服务端写入口直接拒，web 的 `validateDraft` 同判据只做即时提示。

### 4.13 推进 = 消息传递（每到一条执行一次）

- **扇入无 join/barrier**：某会话每收一条投递、下一轮完成（`MessagingSurface.idleSignals`，claude 与 codex 同构 = close + SessionEnd）就消费掉一条待处理、把它所有出边各投一次（`Promise.allSettled`）。
- 任务节点每收一条消息被激活一次（`state.pending[to]` 一条对一次 idle），无待处理且在飞清零即 done。
- 环被校验挡在保存时、`ORCH_MAX_DELIVERIES = 200` 兜底活环；`ORCH_MAX_FORKS = 50` 管 condition/extract 的 fork 次数（token 闸——fork 不在投递预算内，评审点名的成本失控洞；到顶 condition 拦下记原因、extract 回落 `{upstream}`，run 不因此失败）。
- **并发分组**（评审：Actions concurrency）：同编排已有在跑 run 时再触发不 409 丢弃——本次首步（session 入口投消息 / webhook·trigger 入口 fire 载荷）直接并进在跑 run 的 pending，runId 沿用；扇入语义本来就是「每到一条执行一次」，多一条 pending 只是多一轮消费。自然回合连拍不再白扔第二发。
- **边正文变量**（服务端 `renderTemplate` 渲染，web 只当文本）：`{upstream}` = 上游这一轮最终输出（`MessageDeliverer.lastTurnOutput` 读既有 `hook_events` 的 `raw.last_assistant_message`；webhook 入口 = 触发载荷）、`{summary}` = 本边提取结果、`{session}` = 上游会话名。缺值占位原样保留 → **渲染后判残留，残留即记失败**（不投半截模板）。**边正文与判断证据同账 32k**（2026-11-12 三本账统一裁决：旧 `CARRY_OUTPUT_MAX_CHARS` 4000 与 extract `MAX_OUTPUT_CHARS` 8000 的半截硬裁退役，统一到 `JUDGE_UPSTREAM_MAX_CHARS = 32000`——对齐 headless 流的 32KB 物理上限）：**32k 以内按实际内容零裁剪，触顶才头尾各半保留**（复用 `judgeUpstreamOf` 形状），截断量随投递事件落注记可诊断。
- **边级提取**（`edge.extract`）：对上游会话 **fork 一个无头回合**提炼信息，通道按能力面分流（`hooks/edge-extract.ts` 单点）：claude = `ResumeCommandSpec.extractArgs`（`--resume <sid> --fork-session --no-session-persistence --session-id <引擎自造 uuid>`，实测 2.1.296 fork 真继承上下文、转录不落盘）；codex = `MessagingSurface.forkExtract`（`weave-harness/src/codex/fork.ts`：一次性 app-server 子进程走 `thread/fork`（`ephemeral:true` + `excludeTurns:true`（0.167 实测硬性契约），不落盘、fork_cache_key 继承源会话 prompt cache routing ⇒ 提炼边际成本 ≈ 一回合增量 token）→ `turn/start`（Text 项）→ 通知流收 `item/completed` 的 agentMessage 文本至 `turn/completed`；weave 会话 id 与 app-server thread_id 同源——hook 载荷 `session_id: ThreadId`，**零映射**）。codex 的 fork id 宿主分配 ⇒ `onForkId` 在回合开跑**之前**回调（server 先登记合成会话名单再放行事件）。两类通道的 hook 事件都照发 ⇒ **合成会话名单**（`hooks/synthetic-sessions.ts`）：经 `HookPipeline.pushSyntheticSessions` 全量推给 inbox worker、**行即焚**（不落库不建会话行）。都不支持的 harness 回落 `{upstream}` 并如实记事件。`handoffPrompt` 自投总结回合与 `carryOutput` 已退役（那才是污染原会话的来源）。
- **边闸与判提合一（双形 fork，2026-11-12 批 2）**（顺序 = when → 判提合一 → 投递）：**`when` = 省钱闸非拦截器**（2026-11-12 降权裁决，四态语义）——① 配置了 when 且关键词命中（逗号/换行分隔、大小写不敏感子串，`whenFastPathOf`）= **证据已足、跳过判断直接放行**（省一次决策模型/fork）；② 命不中但有 condition = **没有拦截权**，条件边照常进判断链；③ 纯 when 边（无 condition）不命中 = **维持旧拦截**（配置 when 即明示过滤意图），记 `stage:'condition'` 事件拦下；④ 无 when 的边 = 走判断或直投，与 when 无关。**判提合一**：引擎把同节点一轮全部边的条件与提炼指令打包一次交给决策内核批量档（`decision-kernel.ts` 的 `evaluateBatch`——「第一次 fork 就把第二次要的东西整理好」的用户裁决），双形 = 模型已放行的 fork 只挂提炼节、模型缺席/判不准的组合 fork 一次出 `{answers, briefs}`。**判断三级链**（批内裁决）：① 决策模型裸通道（`DecisionModelTier`，`hooks/decision-judge.ts` 的 `createDecisionModelTier`——只取 P(yes) 不回落，降级裁决收口在内核；配置每次判断现读）P≥0.7 放行 / ≤0.3 **真拦截省 fork** / 中间带与失败降级；② 组合 fork 的 JSON `answers`（布尔或 yes/no 首词都认）；③ 文本匹配兜底 `matchWhen`——条件关键词命中判断证据（含扇入并置）= 放行；**前三档都不出答案才轮到文本兜底**，no 拦下并记 `stage:'condition'` 事件（带 source：谁判的 model/fork/text、detail：P(yes)/关键词），全部出边被拦下 run 落 done。组合 fork JSON 坏 → 回落逐边（单键组合 prompt，判提合一不退化为两次 fork）。fork 预算闸经 `forkGate` 挂进内核（每次实际烧 fork 前过闸）：到顶 condition 拦下记原因、extract 回落 `{upstream}`，**不走文本兜底**（预算闸是引擎硬规则，不是判断不出）。单问语义的判断链（MCP `judge_condition` 工具 / RPG 选角内核）仍走 `createDecisionConditionJudge`（决策模型 + fork 回落，自带降级），与引擎的批量档互不影响。when/condition 不可设在载荷型入口（webhook/trigger）的出边——没有会话可问（校验两侧同拒）。**不走「hook 向会话补发判断 prompt」**：那是已退役 handoffPrompt 的污染路，判断一律 daemon 侧 fork。
- **判断证据并置扇在途**：fan-in 目标节点出边的判断 state = 本跳上游输出**并置 deliverer 在途未消费投递正文**（`MessageDeliverer.pendingTextsOf(from)` 只读口——内存管道消息按 sessionId 过滤，不查库），多上游结论拼 `[weave: fan-in context — N other pending deliveries to this node]` 头成一段裁决文本再过 `judgeUpstreamOf`；webhook 载荷入口不并置（无会话可查）。并置让「多上游同时到」时判断能看到全貌，而不是只看最后一跳。
- **自然回合自动触发**（enabled 闸）：**入口 session 恒可 + `autoFire: true` 的中间 session 节点**（节点级 opt-in，画布检查器开关）idle 且**消费前任何 run 对该会话都无 pending**（会话级判据，跨编排安全——判据取消费前快照）→ 其出边直启（不走 `start()` 的首投，`{upstream}` 就是这一轮的输出）。护栏：节点有出边（孤立节点不空转）、同编排无在飞 run、同节点 5s 冷却（Stop/SessionEnd 连拍）、可触发节点索引 TTL 10s 缓存。残余风险如实记：投递走投递器队列还没入 pending 的窗口里到达的 idle 会被误判成自然回合（毫秒级窗口）。
- **webhook 出口在 `deliver` 分流**：不经判活/`ensureOpen`/pending（它不会回话），直接 `postJson`（`hooks/handlers/webhook.ts` 抽出的共用边界：http/https、5s 超时、HMAC 头）出站 POST，body = `{orchestrationName, runId, from, text, at}`；POST 计入 inflight 与投递预算。
- **记忆出口（`m:` 节点，2026-11-12 批 3）在 `deliverOnce` 分流**（webhook 出口同构的「纯出口虚节点」四条：只入必连、无出边、不能 autoFire、不判活不入 pending）：走 `deliverVerdictOnce` 而不是投递器——**MEMORY_WORTH 廉闸**（固定判词问「上游输出是否含耐久结论/决策/约束」；决策模型 P(yes)≤0.3 连 fork 都不烧、直接拦下）→ **判提合一**（`kernelOf().evaluateBatch` condition+summarize 单单，批 2 内核复用；有会话且模型缺席时组合 fork 一次出 `{answer, summary}`）→ `deliverVerdict` 写盘。模型与 fork 都缺席 = 不判正文、裁 `VERDICT_MAX_CHARS = 2000` 原样落盘（总比丢了好）。**拦下不是错误**：RunEvent 记 `stage:'memory'`（detail = 写入文件列表或错误），run 照常 done——记忆沉淀是机会主义行为，不是投递义务。payload 入口（webhook/trigger）直连 memory 无会话可 fork，只剩模型快裁。**Runtime 带 `projectId`**（start/fireFromEntry/rearm 三处构造都填）——写盘把 projectId 映射回项目根（`createMemoryExit` 持 projects 仓储）。
  - **写盘落点 = 编排挂靠项目自己的记忆文件**（2026-11-12 用户裁决）：`memory-exit.ts`（server 分发面）按项目 `.weave/config.yaml` 的 harnesses 接入清单逐面调 `MemorySinkSurface.appendVerdict({projectPath, text})`——清单空 = 项目没 init 过，如实不写不假成功；至少一面成功算 ok。**认领文件是 harness 抽象**（同日用户确认）：文件身份与区块文法归各 adapter（claude = `CLAUDE.local.md` / codex = `AGENTS.md`），共同机械抽 `weave-harness/src/shared/memory-sink.ts`——`<!-- weave:verdicts:start/end -->` 认领区块（header 声明行 + `- [本地时间] 正文` 条目、**滑动窗口 20 条裁旧**）、无区块/无文件的用户文件 append-only 追加到尾、多行正文折叠单行。`MemorySinkSurface` 走 `titles` 先例**不入 capabilities 清单**（无 web 面，消费点只有编排引擎）。
  - **出厂示例编排**：`ensureExampleOrchestration`（`rpg/provisioning.ts`）随超级代理仓脚手架物化「记忆出口示例」——trigger `t:memory-demo` → memory `m:project-verdicts` 两节点、边文「沉淀为站立判决：{upstream}」、**停用态**（用户看见、复制或启用才跑）；同名即用户资产永不覆盖（幂等键 = 编排行 projectId + name）。
- **投递可靠性三闸**（评审收敛项，2026-10-23）：
  1. **有界重试**：投递动作失败（send 拒绝/failed/抛错）一次退避重试（`DELIVERY_RETRY_DELAY_MS = 1.5s`，测试注入 0）——只重试投递动作，判死拉不起/正文空/defer 等确定性结局不重试。
  2. **pending 陈滞超时**：目标活着但最老一条 pending 超 `PENDING_STALE_MS = 2h`（挂 SessionSweeper 同 tick 扫）→ 该会话 pending 作废、run 落 failed——释放「同编排单 run」闸，编排不再因一个挂死会话静默失能（n8n Wait-for-Approval 的 deadline + 超时落定同型）。
  3. **人在场闸**（`deferWhenUserPresent`，默认关、两个 daemon 入口均开）：目标闲着（`turnOpenOf` false）且用户 90s 内有过事件（`USER_PRESENT_WINDOW_MS`）→ 投递 defer——挂一条占位 pending（`stage:'defer'` 事件），用户的下一次回合完成消费它时再真投（搭车）；回合开着不判在场（队列/直投不扰回合）；无人值守照常直投。defer 返回「已处理」：不进重试、不计 deliveries。防的是层② 击键突袭手输中的输入框（评审：中高概率/高后果）。

### 4.14 三枚触发

- **手动**：`POST :id/trigger` 可带首步消息与**入口子集**（缺省 = 全部 session 入口；选中 webhook/trigger 入口则从它们 fire 载荷而不是投首消息）。**enabled 闸只管自动路径（cron/自然回合）**——手动与 webhook 是显式行为，停用的编排仍可显式触发。
- **webhook**：`POST /webhooks/orchestrate/<节点token>`——token 归 webhook **入口节点**（仓储 insert 时补发 + 全库查重，`POST .../rotate-webhook` 按节点换发）；载荷随该入口的出边正文下发（正文里 `{upstream}` 引用载荷，模板没引用就拼在正文后，正文空 = 只转发载荷）；路由在认证豁免内，api-log 把 token 段脱敏成 `[redacted]`。
- **cron**：5 字段表达式，daemon 30s 一探、同分钟只 fire 一次、已有在跑 run 则跳过；只驱动 session 入口（webhook-only 无可定时的入口），`enabled = false` 不触发。

### 4.15 会话判死即拉起终端 + 等 socket 就绪

每一跳（含入口）都先复用 `openSessionTerminal`（与会话列表「打开会话」同一入口）等它上报存活，再经 `MessageDeliverer.awaitInboxReady` 等它随首个 hook 事件上报 inbox 凭据（`INBOX_READY_WAIT_MS`；等不到照旧回落中继/终端，不挡投递）——冷启动拉起的会话若不吃这一等，第一跳就得白起一个几十秒的中继子进程（直投实测 86ms）。拉不起来落一条失败投递、不假装推进。

### 4.16 运行日志 = `orchestration_runs`

一次触发一行：`trigger` = manual/webhook/cron、`status`、`deliveries`、整份 `state`（pending 与逐条投递记录）、`error`。

- `GET /messaging/orchestration-runs` 按 status/orchestrationId/projectId 过滤并向前翻页；`:id` 返回 **summary + state 合体**（列表行走 `toRunSummary`，web 展开行直接顶替渲染，缺 `pendingCounts` 会崩）；`POST :id/cancel`。
- 清理 = 自动 `prune`（7 天 + 每编排留 100 条，daemon 启动跑一次）＋ 手动 `DELETE /messaging/orchestration-runs?scope=finished|all`；删编排级联取消在跑 run；删会话连带清定义（`deleteMentioningSession` 按 session 节点判）。
- **daemon 重启最小续跑**（2026-10-23 改判，推翻「不续跑」）：`rearm` 从落库 state 重建 Runtime（pending 原样保留，重启后目标会话的下一次回合照常消费推进；fork 计数归零重计）；定义已删/校验不过的才落 `interrupted`。state 每拍都落库，重建即无损——agent 链以小时计，重启全丢太伤；不必 event sourcing（会话本身就是持久态，run 只是投影）。

### 4.17 实时刷新与画布

实时刷新走既有 hook 帧域的 kind 扩展：`message.*` / `watch.fired` / `question.pending` / `sideQuestion.answered` / `orchestration.run` / `orchestration.delivery`——后两条各带全量轻量态（`status`/`trigger`/`deliveries`/`pendingCounts`/`at`），画布就地更新（节点环 + 边动画 1.2s、`pendingCounts` 出待处理角标；webhook 节点的 flash 键 = 裸 `w:` id），不轮询也不扩 `DataKey`。

画布规则：

- **总览 + 编辑双形态**：默认**未选编排** = 总览——`mergeOrchestrations` 把范围内所有编排**合并成一张图**（节点按 id 去重：同一会话只摆一个节点，跨编排 n:n 扇入扇出；边按端点对合并，`pairs` 记全来源），布局复用单图分层、单向无环；只读，编排名/会话/项目筛选收窄显隐，**无任何画布跳转**；编辑入口 = 首节点卡片（点它列出以它为入口的编排 + 新建）。选中某份 = 编辑画布。
- **只摆编排内的节点**——session 节点挂 `s:` 前缀、webhook/trigger 节点用裸 id；全局按项目分组（webhook/trigger 归所属编排的项目框）、组默认收起、首个 session 节点所在项目初始展开，项目视图全展示。
- 会话节点从受管会话里挑且**排除 1h 快速过期的 `promptless` 新会话**（能力面 prompt 列过滤）；webhook / 手动触发节点画布左上各一枚钮即加。
- **连线 = 上游卡片右栏 hook → 下游卡片左栏 hook**：节点是三栏卡片（左右栏是外接连接点，每个不同上游/下游一枚编号 hook），连线两端挂具体端口（Handle id = `in:<上游>` / `out:<下游>`——**必须按编排节点 id 拼**，渲染键 `s:<id>` 拼上去 handle 找不到、ReactFlow 静默不画，error 008 踩过）；点连接点/线段 = 选中那条边去改正文；未保存连线琥珀虚线、无效连线红虚线（`invalidEdgeIds` 逐条判）；正文标签走 HTML 层限宽换行（列间距 − 卡片宽 − 留白），不被节点盖住。
- **项目视图的入口 session 只能是本项目的会话**（中间节点可跨项目，越界由底栏警示）。
- ReactFlow 的背景样式设置条（`CanvasBackground`，编排与事件链共用）**恒从收起开始**。

**图即编辑面**：

- 点节点 / 点边开**右侧贴屏检查器**（上下通高右栏 `w-80`，会话/连线/触发/webhook 各一节）就地改（session 节点 = 打开对话 / 移除 / **自然回合触发开关（autoFire）** / 列出边；trigger 节点 = 说明 + 移除；webhook 节点 = 入口复制/轮换端点、出口填 url/secret；边 = 改投递正文（变量提示）/ 提取指令 / **文本预筛 when** / **放行条件 condition** / 删），从节点 hook 端口拖到另一节点即连边。
- 图上每一种改法与工具条**共用同一份 draft 与同一组纯函数**（`addEdge` / `addWebhookNode` / `addTriggerNode` / `removeNode` / `removeEdge` + `findCycle` 先拒环）；**边 id 是短序号**（`e1`、`e2`…，会话 id 本身 36+ 字符，拼两端会顶爆服务端 64 上限），id 只当内部键、不进展示。
- **没有单独的表单卡片**——图外那几项（名称 / 起始消息 / cron / enabled 开关）就在画布上方的工具条里，手动触发的入口多选（入口 ≥ 2 时出 checkbox 面板）也在其上；新增节点在画布左上（空画布时在占位块里），节点数/连线数与校验错误在画布内就地显示；**画布可全屏**（标题行切换，fixed 贴满视口——贴屏表单才有地方摆）。
- **破坏性确认走应用内 `ConfirmDialog`**（原生 confirm/alert 禁用）。
- 节点正文点击 = 选中（不是开对话，对话是节点上那枚图标与检查器里的按钮）。

### 4.18 消息优先、事件驱动

- 会话行在途角标 = `push 'inflightCounts'` 绝对值快照：`InflightCountsRefresher` 无定时器——`message.*` 帧驱动重算、值变才推，新 SSE 客户端接入补首帧；**不在任何 GET 里带，web 不自算**。会话行首有在途消息即挂 amber「图标 + 条数」角标（**纯指示、不可点**——对话入口就是行本体，会话行上那枚对话按钮已移除，它与行点击重复）。
- 提醒订阅 fire 的提醒 = 页面内 toast **＋** 浏览器通知（`web/src/lib/browser-notify.ts`，权限申请只在订阅手势处发起，拒绝则 toast 告知不静默）**＋ Web Push 第三条腿**。
- 订阅弹窗（`web/src/components/tasks/WatchPicker.tsx`）选类型集 + 次数/持久化。

Web Push 细节：

- dashboard 页面关掉后仍能弹：`src/hooks/push-notify.ts` 的 `PushNotifier` 订阅 hookBus，可推帧仅两处、帧 → 载荷映射单点 = `payloadFor`：`watch.fired` 仅 dashboard 订阅（watcher null，与 toast 同口径）、`question.pending` 无订阅面恒推。
- 向 `push_subscriptions` 全体订阅行群发 VAPID 签名 + aes128gcm 加密载荷（`web-push`），404/410 = 推送服务判订阅已撤销 → 删行自愈、其他错误保留行下轮重试。
- VAPID 密钥落 `<dataDir>/push.json` 0600（与 auth.json 同口径不进 settings 表）；`GET /messaging/push/key` 分发公钥、subscribe/unsubscribe 落 `push_subscriptions`（endpoint 主键、同 endpoint 覆写）。
- 浏览器侧 `web/src/lib/push.ts`——订阅动作挂订阅提醒手势静默降级（`ensurePushSubscribed` 三态 ok/unavailable/failed），设置页另有独立开关（`pushChannelState` 四态：insecure = HTTP 访问无安全上下文、unsupported = 无 SW）、失败可见告知。
- VAPID 钥轮换检测 = 既有订阅的 applicationServerKey ≠ 服务端公钥 → 退订重订（旧订阅配新钥恒 403）。
- 与页面本地通知同 tag `weave-watch-<sessionId>` 互相替换去重——双通道同达只弹一条。

### 4.19 终态驻留、未回执闸与回执比对

- **终态驻留**：delivered/injected/succeeded 在 `settledAt`+60s 内留在在途视图展示 `via`/`acked`（failed/timeout/`stalled` 常驻；**delivered 未回执的例外**——那条还没落进对话，跨过窗口也留着，回执或未回执闸落定才退场，否则队列里它先消失、闸落定时又冒出来；web 不再另设本地窗口）。**「已执行命令常驻」的判据是「没有认领事件」（`ackedEventId` 空）**，不是「正文以触发符开头」：skill/插件命令的正文同样以 `/` 开头，但它的 UPS 就是气泡，常驻等于同一条消息在对话尾巴上多挂一个「已执行」（且对话页只加载最新一页条目，旧条目认领不到时它就永久留在尾巴上）。
- **未回执闸**：prompt 送达 `ackStallMs`（缺省 30s）未回执、或中继/终端投递失败 → 该会话**队列冲洗暂停**（`flushSession` 闸，防继续向 Held/Refused 灌），成因消息标 `stalled` + `message.stalled` 帧。
- **斜杠命令走「短窗口」而不是「免除回执」**：以 `/` 开头的投递（判据 = `isSlashCommand`，与宿主同一条「trim 后以 `/` 开头」）分两类——**宿主内建命令**（`/compact`、`/model`、`/effort`、`/clear`…）内部执行、**不发 UPS**（实测 `/compact` 前后 8 分钟零 UPS，只有 `PreCompact`/`PreModelSwitch` 这类专属事件）；**skill/插件命令**照发一条 UPS，正文就是用户敲的那行（实测 `/minimax-xlsx  /minimax-docx` 0.6s 后到达）。故四路（中继/直投/层①-q/层②）落 `delivered` 时都进 `awaitingAck`，再按文本分派：命令走 `armCommandAck`（等 `commandAckGraceMs` 缺省 5s，UPS 先到就正常核销，过期仍未回执才按已送达收 + 解闸续排），**不布防**未回执闸；非命令照旧 `armAckWatch`。多行正文把命令写在后面不算，按普通 prompt 走。
- **解除三条路**：成因消息回执命中（解闸 + 自续排空）／手动重发（`POST /sessions/:id/messages/:mid/resend`，仅 prompt 通道 failed（含判死的 offline 行，那是有意的可逆出口）/ delivered-未回执 开放，重走三层并重新布防）／闸到点自动清除（`ackStallReleaseMs` 缺省 90s：已发出却等不来回执的那条整个从队列清除——正文只在该行里、窗口期就是给人的，解闸/撤防/续排都在 `dismiss` 里；行头带 `releaseAt` 派生的 mm:ss 倒计时，投递失败的行不清）。
- **重发先查会话记录、不读屏**（`resend`，2026-12-15 裁决；推翻同日较早的「读屏分流」版）。「这条进没进会话」只认会话自己的记录，按三步找，命中即按回执到收（`AckGate.claim`）、一个键都不发：① **hash 快路径**——开轮事件（与回执闸认同一事件名）入库即记正文 hash（`hook_events.prompt_hash`，`HookEventRepository.insertOne`；索引 `(session_id, prompt_hash)`；存量行由 `backfillPromptHash` 在 daemon 启动后分批补算），输入 = **剔除宿主生成文本后的正文**（`canonicalPromptText`：剥会话间消息外壳 / 超长粘贴折叠标记 / 图片占位符，再去尽空白（折叠标记嵌在正文中间时，宿主在标记两侧塞的换行原处未必有空白，折叠成一个空格两侧就对不上）；发送侧对 `wireTextOfEntry` 过同一函数，两侧 hash 可直接比；算法唯一实现 = `promptHashOf`），`findPromptHashSince` 只认同一会话、发送时刻（行的 `at`）之后的行；② **回执比对规则**——hash 没命中时对该会话此后的开轮事件逐条比（`listPromptsSince` + `promptMatchesMessage`，与回执闸 `acknowledge` 同一实现；hash 只判相等，归一漏掉一类宿主改写时由它兜住）；③ **会话记录文件**——`RewindSurface.sessionRewindPoints` 里发送时刻之后的用户消息（只读口 `rewindPointsOf`，回退面板驱动与重发共用；hook 事件整组丢失时它仍在）。三步都没有才动终端，且**待答提问挂着时 409、不发任何键**（回车会替用户按下选项）。终端贴过的行（`delivered` 且 `via=terminal`）先补一记回车（`runTerminalSubmit`——正文多半还挂在输入框里，重贴会在框里叠一份，用户收到两遍正文与两遍图），等记录期间占住队头，等满 `resendAckWaitMs`（缺省 5s）：回执到 / 记录出现即收，仍没有（投递拍到一半被打断、压根没贴进去）或补键失败才整条重投。没有会话记录文件可读的宿主只查前两步。**回执落地唯一实现 = `AckGate.claim`**（UPS 命中 / 记录复核命中 / 命令收尾共用）：标 acked、摘掉暂停态与 `stale`，`delivering` / `failed` 的行一并落 `delivered`（`failed` + 已回执的行会一直顶着「可重发」）；清扫（`sweepSettled`）对已回执的普通消息行照常清，常驻的只有没有认领事件的命令行。**回执命中即清 `stale`**：迟到的回执同样证明已送达，否则认领它的气泡一直顶着「疑似未送达 · 可重发」。补回车只由**人手触发**（队列行 Enter 按钮 / 对话页 Enter 键帽 / 重发）——**唯一自动例外 = 提交确认探针**（2026-11-10 裁决，`confirmPromptSubmit`）：层② 粘贴带图/超长正文后 CR 被宿主消化吞掉（2026-11-09 实测：正文滞留输入框、气泡已「已发出」），探针等 2s 读屏，只认正面证据——**该消息自己刚注入的正文尾片段**（归一空白 40 字符，`promptTailOf`）仍贴在 `❯` 输入行（`❯` 行起至屏底拼接后认**结尾**，`screenTailMatches`：折行不漏判、屏上方对话流回显不误命中、无 `❯` 行即模态框开着时全不动作），才补一记 CR（等价人手那一下）；补后复读确认片段已消失，没消失不重试、交既有未回执闸。探针只布防在带图/`isLongPrompt` 且 `getPaneText` 可用的层② 正文投递，读不到/对不上/已被 UPS 认领一律不动作——误判方向只有漏补（= 现状人工），绝不误补；**不加标记字符方案被否**（删失败会把脏字符带进真 prompt，删键数取决于 TUI 折行/光标态，用一处不确定换另一处确认是负收益）。
- 2026-10-24「没有任何自动补打」裁决的成因（自动补的回车提交整个输入框、会带出用户手输的半句话）对探针仍成立，接受为 2s 窗口的概率性残余风险（用户已裁决接受）。
- **回执先到即已送达**：投递进程的失败落定可能晚于回执（中继 exit 状态只管进程、不管送达；终端的 `sendText` 也可能在文本已进框之后才抛），故 `settleRelay` 与 `runTerminal` 的失败分支先看**当前行** `acked`——是就按已送达收、不置闸（翻成 failed 会让一个已送达的会话队列无限期停住，用户还会照着 failed 重发一遍）；`runTerminal` 的成功收尾同样用当前行而非 `write` 之前的快照，否则 write 期间到的回执会被抹掉、30s 后又被当未回执置闸。
- 慢会话误伤暂停是接受过的代价——它处理到该 prompt 时 UPS 自解闸，真卡死人手重发。
- **回执比对前先剥运输装饰**（唯一实现 `normalizePromptText`，`delivery/ack-gate.ts`——剥 `<cross-session-message>` 壳；直投 `[weave] ` 前缀已退役，web 侧对应面 = `stripPromptDecor`）——装饰不是正文，不剥则观测到的 prompt 恒比本体多一截、短正文（如「代码提交」）永远认不出自己。
- 长文本按「包含」认（含**去尽空白再比一次**——宿主粘贴处理器会把多行 chunk 用空串拼接，归一把换行折成空格后带空白那一比会落空，不补这档的行永远等不到回执、落 failed 而气泡已经在了），**短文本（< 8 字符）认尾部相等**——层② 是往输入框追加，框里先在的内容只会垫在提交原文前面（实测「1」+「继续」→ 提交出来是「1继续」、两条队列行并一 →「继续继续」），整条相等在这些形态面前永不命中、「已发出」行只能一路挂到未回执闸；尾部相等仍比包含紧：宿主自己接的后文（「继续……不要」）不认，整条相等是它的特例。
- **一条 UPS 可核销多条在途**——宿主会把连着发的几次合成一次提交（终端里多行粘贴 / 队列合并），只认首条的话其余会一路挂到未回执闸、把该会话的队列误暂停，故遍历所有未回执行逐条核销（web 侧同口径：一条事件条目按 `ackedEventId` 认领多条投递行，谁也不再留在队列尾巴上）。

### 4.20 对话面板（`SessionMessages`）

任务视图右栏主区——点行本体就把它摆进右栏，挂过的切走只藏不卸、草稿与已选图片都还在；左栏与它之间的分栏桌面可拖，宽度存 localStorage `weave:tasks-list`、同 App 左右栏口径。

**内容**：

- 用户投递的 prompt ∪ 每轮 Stop 的最终总结（`raw.last_assistant_message`；中间 assistant 输出与工具活动不进——转录在会话自己那边）。
- **不落库、不复制存储**：对话面板走统一时间线 API `GET /sessions/:id/conversation?limit=&before=&after=`（2026-12-27 裁决，用户要求「修改 API，使用统一的时间戳或偏移量」），服务端合并 hook 对话事件（开轮/闭轮/压缩收尾，SQL `listConversationByTime` 走 `(project_id, created_at, id)` 分页）+ 转录命令回显 + 作答回显，每条 item 带统一 `at`（规范化 ISO UTC）与统一游标 `offset`（`<epochMs 16位>.<rank>.<tieKey>`，rank hook=0 / answer=1 / command=2，定宽可字典序比较）；`before=` 取更早一页、`after=` 取更新一页，默认最新 30 条（`CONV_PAGE=30`，上限 200）。游标边界精确到同刻来源：hook 按 `(created_at, id)`、answer 按 `(created_at, eventId, index)`（`listByToolsInTime` 按时间界取源，不再受最近 2000 条扫描窗口限制）、command 按转录顺序。前端缓存/翻页/增量全按 offset（`latestTimelineOffset` / `oldestTimelineOffset` / `mergeTimelineEntries`，IndexedDB 升 v2 清旧无 offset 缓存），不再各自拉 `/answers` `/command-executions` 再按时间硬插；旧两个端点保留兼容。向上翻页：滚动到距顶 400px 内自动预取（`onNearTop`，唯一实现 `NEAR_TOP_LOAD_PX` + `loadEarlier`）、原拉动续翻保留兜底；过滤态（我/回复/其他会话）可见不足 20 条自动按命中数补页（`CONV_FILTER_MIN_VISIBLE=20`，单次至多 4 批）。翻过的页留前端（`mergeTimelineEntries` 按 key 去重按时刻归位，新页与手上重叠才续接，不重叠整批换新——宁可重翻也不留看不见的空档）、逐条时刻戳（跨天补月日）。
- **加载态与游标**：首屏先读 IndexedDB 缓存（取最新统一 offset 为缓存游标）；加载蒙版覆盖「本地缓存 → 打开时刻现状」——有缓存游标 = `fetchConversationAfter` 从缓存 offset 之后补拉新条目（超 1000 条窗口上限重置为最新页），无缓存 = 取最新一页；补齐落定且气泡渲染完成（双 rAF + 行门）即揭走。揭幕后新消息从当前最新 offset 之后增量拉取（`useConvNewestQuery`，页满向后翻不留空档）；补齐页并入条目集按 key/offset 对账。
- **随附图与纯图投递（2026-12-29）**：`/conversation` 的 hook 事件经 `attachConversationImages` 挂 `images`（与 `/projects/:id/hooks` 同源：`uploads.imagesBySession` + 转录补采），前端气泡才有 `attachments` 可内联预览；纯图层② 投递 `HeadlessTerminal.pasteImages` 在 alt+v 未等到 `[Image #N]` 占位时先 Ctrl+U 清掉被贴成文本的路径，再回落 bracketed paste 图片路径行（2.1.337 起宿主会把粘贴中的独立图片路径行转成占位 + image block）并等占位落位后再发 CR。
- **live 事件窗口按已加载对话范围与旁白时刻对齐（2026-12-23 / 2026-12-26 / 2026-12-27）**：对话页按统一时间线分页，工具调用/子 agent 事件密度高得多，固定条数窗口（`LIVE_HISTORY_FETCH=200`）只够覆盖对话页尾部，会把页内子 agent 叠层漏掉；`use-conv-thread` 用 `oldestConversationEventId` 取已加载最旧对话事件 id，经 `fetchEventsAfter` 补齐其后的全部 `LIVE_EVENT_TYPES`（分页拉全），向上翻页使最旧 id 变小时只补新增区间（`liveCoverageRef`）；转录旁白/旧派生辅助条目按已加载统一时间线条目的最早时刻裁窗（`timelineWindowStart` / `clipEntriesToWindow`，旧旁白/旧计划/旧提问前说明不提前在历史中间露头），另按 `oldestConversationAt` 经 `fetchLiveBefore` 从已加载最旧 live 条目往前补齐到最旧非 live 条目时刻；`syncLive` 固定窗口保留作增量/重连对账。
- **过程输出叠层分组（2026-12-24）**：`stackUnitsOf` 中子 agent 条目（`agent:<id>` / `agent-reply:<id>`）只归自己的桶、**不重置主 agent 的 `main` 桶**——子 agent 与主 agent 交替输出时各自跨交替累加，主 agent 的工具调用若中间没有穿插主 agent 自己的其他类型输出，仍并进同一叠；主 agent 自己的 narration/live 等其他类型才断组另起气泡。
- **路径 chip 的引用形态**：`remarkPaths` 除裸路径 / 包成行内 code 的路径 / 纯路径围栏外，也认标准 markdown 链接 `[label](path)`（相对/绝对/`file://`/`%20` 编码/`#L行号`）与 wiki 链接 `[[path]]`、`[[path|alias]]`；md 态保原文，rich 态统一出 `PathChip`，外链、锚点、普通链接文字与无路径的 wiki 链接不误映射。
- **投递行时间线落位与 prompt 标记清理（2026-12-26）**：未认领投递行（已发出 / 在飞 / 失败 / 暂停）按 `at` 与渲染单元归并插入气泡顺序（连续投递行仍同框、多选态不摆，唯一实现 `interleaveOutbox`），不再一律挂尾巴；`stripPromptDecor` / `normalizePromptText` 剥宿主 `<pasted_content>` 折叠标记与终端 ANSI 转义再显示 / 比对（正文保留），避免用户气泡露出标记、长粘贴消息回执与认领失配。
- `types` 为空（无闭轮事件的 harness）即无对话面。

- **取源性能与加载韧性（2026-12-29）**：`hook_events` 增复合索引 `idx_hook_events_session_type_time(session_id, event_type, created_at, id)`；`listConversationByTime` / `listByToolsInTime` 显式 `INDEXED BY` 该索引并带冗余 `created_at >=/<=` 范围界（同刻游标仍按 `(created_at,id)` 精确分界），消除大会话排序的 TEMP B-TREE（实测 8996 条 PostToolUse 作答回扫 8–11s → ~20ms，UPS 2.5s → ~24ms）。对话路由命令回显走 `TranscriptStoreService.commands(..., { wait: false })`：已有缓存源立即返回旧账并在后台增量摄入，不阻塞请求等待 ingest；无缓存源才回落命令面（独立 `/command-executions` 端点仍等落定）。前端 `CONV_NETWORK_TIMEOUT_MS` = 20s，catchup/newest 失败重试一次（1s）；被切走或移动端抽屉收起（`paneHidden`）的已挂载对话重新可见时失效最新页与队列查询并重报已读；`markSessionRead` 失败重试一次，`reportRead` 只在 tail 推进时上报。

**气泡折叠（两侧同规）**：回复（左）与发送（右）的正文气泡都按「只展开最新那条、更早的收成三行并底部渐隐」收纳（两侧各认各的最新，`newestAssistantKey` / `newestUserKey`）；**收/展只有底部居中那枚箭头一个入口**——正文一概不接点击，拖选复制不会被顺手收掉气泡，箭头也不做上下浮动之类的常驻动效（慢机上白烧每帧合成）；唯一实现 `SessionMessages` 的 `Collapsible`——量过 `scrollHeight` **超过六行**才给渐隐与箭头（短回复不收，收起来只多一次点击），多选态里箭头不渲染、点击仍归勾选。发送气泡的带图分段与命令回显两支不收（前者收了把图藏进渐隐，后者的 `<pre>` 自己封顶）。

**装饰与认领**：

- prompt 原文先剥**运输装饰**（唯一实现 = `web/src/lib/hook-payload.ts` 的 `stripPromptDecor`：直投的来源标记 / CC 的 `<cross-session-message>` 壳 / 壳内 weave 单向注记）——装饰不是正文，留着既在气泡里露馅、也让该条目认领不到自己的投递行（同一条消息显示两遍）。
- 剥壳后 `from-name` 非 weave 的（别的会话自己用 CC SendMessage 发的）挂发送方名 tag 与手敲 prompt 区分。
- 投递行只取 `mode='prompt'`（人工面恒 prompt 通道；编排域 inject/headless 不进），且**未被事件条目认领**——**首选键 = 服务端回执时记下的 `ackedEventId`**（回执帧 `message.acknowledged` 也带同一个 `eventId`，前端收到就地改写那一行并补一拍对话尾部，让「队列行退场」与「气泡出现」落在同一拍）；同文案 + 相邻时刻只是它的兜底（重发只补的那记回车提交的是整个输入框，文案对不上也认得出）。认领到的状态/回执/重发挂在那个气泡上不另起一条；认领不到的（Held/Refused、失败、暂停闸成因、仍在途、**已送达但气泡还没来**）**当作最新那几条气泡排在对话尾巴上**（不横占一条面；虚线框 = 还没落定）：多条时收进**同一个容器气泡**、每行一句（超了截断、点开看全文；只有一条时仍是当前那份单气泡的样子），行内保留队列那套样式（状态徽标 + 通道 + 原文 + 操作）。
- **队列里的 `delivered` 叫「已发出」不叫「已送达」**（它还没落进对话，气泡随会话自己的 UPS 事件才来；「已送达」是对话气泡上的事），**认领即退场**——真气泡接手时位置不变，同一条消息不会两处都露。

**操作三枚纯图标常显居右**：

- 重发（失败 / 被闸住）。
- 取回编辑（队尾那条还没送出去的——`pending`/`failed`/`timeout`；**已送达的不取回**，它已经在会话那边了，放回输入框再发一遍就是重复发送）。
- 移除（**凡未送达的都能移除**：排队中 / 失败 / 超时 / 暂停闸成因——闸成因不清掉，闸就没有可操作的成因行）。
  - **已发出（`delivered`）不给**：会话那边已经收到了，只是 hook 还没到、气泡随后就来，删掉等于假装撤回一条已经进了对话的消息——它的出口是重发不是删（**唯一例外 = 它正是暂停闸成因**：闸没有可操作的成因行就永远开不了）。
  - **在飞**的 `delivering` 反而**可以强制移除**——投递卡住时它就是队头、压着后面每一条都发不出去，不给动手就永远解不开：删即解闸、撤防、**就地解除卡住那一拍的泵闸**（`flushing` 挂令牌，旧拍醒来不能顺手删掉新拍的闸），落定回调按「当前行」收尾、行没了即收手（`runTerminal` 不再用 `?? msg` 把行写回来）。
  - `running` 不给（编排域的一条真实子进程，删行只是把活着的进程藏起来）。

**面板另有**：

- **`#` 会话引用 = 会话标识**：输入框 `#`（行首或空白后，`\#` 转义）唤起 `SessionShuttlePicker`——层级两栏，左栏项目（行尾会话数）、右栏该项目下的会话（`SessionStatusIcon` + 状态文案，状态取全局 `statuses`，与会话列表同一份 `deriveSessionStatus`）；键盘是主路径：`←→` 换栏、`↑↓` 栏内、`Enter` 落定（项目行 = 下钻右栏）、`Esc` 先清搜索再关、可打印字符直接进搜索（搜索态跨全部项目平铺并标所属项目，清空即回层级）。打开即落在当前会话所属项目。**移动端一屏一列**（同 FilePicker）：项目列表 ⇄ 会话列表两屏下钻，头部返回箭头与系统返回手势都归「回项目列表」、退无可退才关弹窗，触屏单击会话行直接落定（窄屏层级态焦点栏恒跟屏走）。落定插一枚紫胶囊（`SESSION_ATTR` / `SESSION_NAME_ATTR`，**可多枚**——与引用/附件/命令胶囊同一套多枚语义），**序列化成 `#<会话 id>「<会话名>」` 进正文**——id 是标识，名字是宿主 SendMessage 唯一认的地址形态（解析器只认 `名字` / `名字 [ref]` / agent id / `uds:`/`bridge:`，session uuid 不是地址；2026-11-01 实机取证见 DECISIONS）。**名字会滞后于 weave 标题**（2026-12-16 实测，见 DECISIONS）：claude 的改名写 `pending_title`，随目标会话下一条 `SessionStart` / `UserPromptSubmit` 的 hook 响应才下发进宿主通讯录——闲置中的会话一直列在旧名下（没开工过的是宿主派生名 `<目录>-<后缀>`），对方开工后新名生效、旧名随即失效；宿主不认会话 id，weave 也无法把新名推给闲置的会话 ⇒ 发送方以 `ListAgents` 当下的列表为准（同一会话改名前后 `[ref]` 不变），认不出对应行时按 weave 标题 / 启动时间 / 最近活跃度把会话行与 `ListAgents` 行对齐（刚恢复的会话就是列表里刚出现的那一行）后再原生发；`weave-sessions` 的 `send_message` 仅限跨 harness、跨机或宿主原生通道确实不可用。发送仍是当前会话的一次普通 prompt，**没有跨会话投递链路、没有影子行、没有 `starting` 状态**——标注只是会话引用/上下文标识，仅当用户明确要求转达（「转达给 / 告诉 / 通知 / 发给 / 让 #… 做」）时才由模型调宿主 SendMessage 转发；仅提及会话作为定位对象时在当前会话处理、不投递。**唯一的服务端动作 = 发送前把判死的会话拉起来**（`POST /sessions/:id/messages` 先判**投递目标自己**、再按正文 `#<uuid>` 判被引用会话 → 与编排同一个 `createEnsureOpen`，判据 `pidAliveOf === false` 才拉、单飞 15s 预算；引用目标不存在 404、任一处拉不起来 502（目标是自己时回「会话未运行，自动打开失败：…」），失败即拒发——用户裁决「失败阻断发送」，不让模型在 TUI 里撞 unreachable，也不让用户先手动开终端再点重发）。拉起失败不会留下任何投递痕迹：判定发生在 `messageDeliverer.send` 之前。**拉起期间有可见态**：判定出死目标后先广播 `message.opening` 帧（`sessionId` = 发送方、`targets` = 被判死的目标），发送方那条本地乐观行据此改显 **`opening`**（「拉起会话中」，紫标）——帧只在真判死时发，目标活着不会误报；`opening` **不可删**（还没进服务端队列，删会打到不存在的 id），POST 返回后由真实行覆盖。**写法也随 `weave init` 进托管块**（`claudemd.sessionRef`，中英两版、所有模板恒带）：说明标注是会话引用而非自动投递指令——仅当用户明确要求转达时才转发，仅作上下文/定位对象时不投递；地址只认名字（`名字` / `名字 [ref]`）、id 只是标识；**转发通道先原生后兜底**（2026-12-07 用户裁决）：claude 原生 `SendMessage` / codex 原生 `send_message_to_thread`（`codex_tui` 动态工具，1000 字节上限、审批闸 prompt，源码定案见 DECISIONS），跨 harness（如 codex ↔ claude）、宿主无原生通道（agy 二进制取证 ACP 面无会话间投递）或目标不在跑时走 **`weave-relay` 内置 skill** 的 daemon HTTP 投递（`POST /api/sessions/:id/messages`，令牌读 `weave env` 新增回显的 `authPath`）——接收侧的知识不能只活在 weave 的 web 端。
- **输入框草稿刷新不丢**：按会话分键存 `sessionStorage`（`weave:draft:<sessionId>`），停手 250ms 写一次、发送清空即删键，重新打开面板/刷新页面原地还回来（含已落盘待发的图）。**存结构化快照、不存 HTML**——正文按「文本 + 换行」、引用胶囊按 `data-ref*` 四项还原，还原时用 `document.createElement` 重建节点（不吃不可信标记，也不怕类名/结构改版）；两个方向唯一实现 = `draftSnapshotOf` / `applyDraftSnapshot`。
- **窄对话列与叠层聚焦（2026-12-23）**：对话列 `.conv-main-col` 为容器查询容器，窄于 640px 隐藏工具栏按钮文字（`conv-toolbar-label`）、图标按钮收方形（`conv-icon-btn`）、过滤行横向滚动，过滤 chip 与计数不换行；`NarrationStack` 聚焦边界 = 顶卡外层稳定包裹层（根容器与同行空白不可聚焦，焦点与滚轮监听跨翻页保持）；聚焦时文档级 `pointerdown` capture 监听点击包裹层外任意位置（含同行空白）即 `blur()` 取消聚焦；工具调用气泡取 `summarizeEvent(e,{fullResult:true})` 展示完整结果文本（状态条/事件链仍用默认首行摘要）。
- **停止按钮**贴在发送键**左侧**（生成中的会话，停它就该在发话的地方；判据见 §7）。
- **历史过滤**（全部 / 我 / 宿主名（`claude`/`codex`）/ 其他会话，纯函数 `filterThread`：别的会话经中继投进来的 prompt 归「其他会话」、weave 直投仍算「我」——判据唯一实现 `isRemotePrompt`；「生成中…/压缩会话中…/已中断」尾标是会话级状态、各档下照显，过滤后为空给专门提示别用「还没有对话」）。**文字内容筛选**（`ConvFilterBar` 搜索框）叠加在角色过滤之上、对同一份 `thread` 生效：大小写不敏感匹配正文 / 命令输出 / 附件名，不排除可折叠旁白与长回复（命中时自动展开）；工具调用/失败过程卡（`toolCall`/`toolFailed`）不算聊天正文、不参与匹配（与全局搜索聊天内容口径一致）。过滤态自动补页按 `filterThread` 命中数凑页，文字筛选会持续向上补历史直到凑够一屏或到头。筛选词在气泡正文/命令回显/附件名中的命中处用 CSS Custom Highlight API 黄底高亮（`conv-highlight.tsx` 的 `ConvSearchHighlightProvider` + `HighlightArea`，不改 DOM；MutationObserver 跟随 markdown 重排/虚拟行激活重算 Range）。全局搜索聊天命中跳转会话时经 `conv-text-filter-handoff` 把首个检索词带进文字筛选，移动端同时经 open intent 直接展开会话抽屉。
- **输出产物树**（`outputs-panel.tsx`，树模型 `outputs-tree.ts`、详情 `output-detail.tsx`、导出 `outputs-export.ts`）：文件名列固定 180px 超出省略，整树支持横向滚动，树内容 `w-max min-w-full`；扩展名/大小/日期分别以 badge 展示并按格式配色（大小与目录数量紫、日期琥珀），右侧列加操作按钮 `sticky right-0` 不随树横向滚动；目录行名称自适应（最大 180px）且数量/日期 badge 紧贴名称；缩进每级 12px 配垂直引导线（`IndentGuides`），父子列以 chevron 中心对齐；默认只展开到第一层直接含文件的目录（其下子树折叠），目录状态按会话存 `sessionStorage`（`weave:outputs-tree:v1:<sessionId>`，窗口生命周期，切换会话/刷新不丢）；表头时间列点击按默认（名称）/正序/倒序循环排序（目录按子树最新时间、文件按 mtime）；打开预览前记录横向/纵向滚动位置，返回后恢复并聚焦该文件按钮；文件与目录行/预览共用一个按需渲染的 portal 右键菜单（未打开时无额外 DOM）：文件/目录均可复制文件名、绝对路径、项目相对路径（`relativePathOf`），md 文件额外提供导出单页 HTML（复用 `conversationHtml`、自定义头与 mermaid 内联，单条导出为正文）。
- **多选导出**：桌面右键菜单、触屏双击开同一份菜单（菜单里那一项进多选），点气泡即勾选、底栏换成「已选 n 条 · 复制 · 分享图片 · 取消」，多选态里重发/删除不渲染以免抢点击。
  - **全选**范围 = **已加载的全部条目**，不随过滤变——过滤只管显示，勾选面不跟着收。
  - 复制走 `lib/clipboard.ts` 的 `copyText`、失败也 toast——HTTP 局域网无安全上下文正是它的用武之地。
  - 导出格式唯一实现 = `exportConversationText`，本地 `YYYY-MM-DD HH:mm:ss` 时刻行 + 角色行、条目间空行。
  - **分享图片** = 一枚按钮 + 小菜单「复制到剪贴板 / 下载 PNG」，渲染唯一实现 = `lib/conv-image.ts`（zero-dep canvas 卡片，正文按窗口那套 markdown 预览排——解析归 `lib/conv-markdown.ts`（纯函数、零依赖，只覆盖窗口真会渲染的那套块与行内记号；解析不出的记号原样留在文本里）；DPR 2 起、超 canvas 像素上限自动降 1，剪贴板走 `copyImage`、下载撤 URL 延 1s 兼容 Safari）。
  - **导出 HTML**（同一枚「分享」按钮的第三项）：唯一实现 = `lib/conv-html.ts` 的 `conversationHtml`（纯函数）。**单页自包含是硬约束**——样式进 `<style>`、随附图读成 `data:` URL 内联、mermaid 围栏预渲染成内联 SVG、字体用系统栈，**不引用任何外部资源**（无 `<link>`、无 `<script src>`、无 CDN）。正文来自模型输出 ⇒ 文本与属性值一律转义，链接只放行 http(s)/mailto/相对路径（`javascript:` 降成纯文本）。**自定义头**（用户配置的一段 style/script/片段）原样插在 `</head>` 前，**只在导出文件里生效、绝不在 dashboard 里渲染或执行**；多份配置存 daemon `settings` 表（`htmlExport` 一行 JSON），设置页标一份「当前使用」，导出直接用它、不在导出时弹窗选。

**事件链收进弹窗**：面板头部右上角那枚「事件链」按钮开（右栏没有对话面时事件链仍在原位），弹窗 z-50 压在 `<lg` 全屏右栏 z-40 之上、作答弹窗 z-60 又在它之上。

**两种形态共用面板本体**（`embedded` 嵌入右栏 / 编排画布仍是浮窗）：

- **嵌入形态头部只有那枚「事件链」，没有挂起与关闭**（右栏就是这扇对话，关掉等于空出一块；挂起/关闭只在浮窗）。
- 嵌入形态也**不套卡片壳**（没有圆角与边框——右栏本身就是这扇对话，再描一圈只是多一道多余的线；卡片壳是浮窗才要的）。
- 浮窗那套尺寸才是原尺寸行为：宽度跟屏幕走（视口 62%、1100px 封顶，`<lg` 仍铺满）、桌面可拖角改大小（localStorage 记住）与拖标题栏挪位。

### 4.21 会话列表顺序与闲置移除

- **顺序 = 前端活动序**（`SessionList` 的 `byActivity`：lastSeenAt 倒序、createdAt 决胜——活跃上浮/新会话置顶/静默沉底）。行数据随事件流实时刷新，顺序只由 1 分钟周期统一落地 + FLIP 滑动动画（成员增删只做增行/删行、新行即时置顶，既有行不随会话更新重排），不随事件实时抖动。服务端列表恒 created_at 倒序，活动序是前端层的事。
- **全局总览同口径**——`GlobalTasksOverview` 同一份冻结活动序逐行渲染（**跨项目混排、不按项目分组**），共用同一套门控（`useActivityOrder`）与 FLIP（`useFlipRows`），过滤条件换批则立即采用新序、不做增量合并。
- **会话行随首个事件即建**——含仅一条 SessionStart 的新会话，建档侧不按事件类型挑拣（「新建会话马上出现在列表」靠它）。
- **保留策略两档**：没等到用户 prompt 的新会话 1 小时快速过期（`PROMPTLESS_GRACE_MS`）；收到过 prompt 的会话 = 无操作 n 天后自动移除（n = settings `sessions.idleDays`，缺省 90，设置页可调并标出两条策略）——判据与期限唯一实现 = `listWithCounts` 的 `autoDeleteAt`（= lastSeenAt + 该档窗），`SessionSweeper` 过期即 purge（复用手动删会话级联）、web 行内剩余存活倒计时 tag（天/时/分三档）。**超级代理项目会话不自动回收**：`listWithCounts` 沿 `projects.superagent` 带出 `projectSuperagent`，这类会话 `autoDeleteAt` 为 null、不过期不清、不进「已收纳」、不自动关 pane、也不被内存压力淘汰（行与对话只由手动删除）。
- **「已收纳」区 = 服务端分区、默认不查询**（2026-11-30 用户裁决「已收纳会话应当默认收起，不要查询。只有点击展开时，才查询，懒加载」）：判据唯一实现 = `weave-server/src/hooks/session-sweeper.ts` 的 `isArchivedSession`（超 settings `sessions.archiveDays` 天 **且** 回合没开、进程不在、无待答、无未收尾派发）——`GET /sessions?archive=omit`（默认列表，不含收纳区，宿主标题反查/转录模型探测这些重字段只对发出的一批算）/ `?archive=only`（展开时才拉）/ 缺省 = 全部（兼容旧调用方与联邦口径），响应恒带 `archivedByProject`（projectId → 条数，'' = 无项目）。web 侧 `SessionStatusProvider` 默认查询用 `omit`，折叠头点开才 `loadArchived()`（`only`）并把那批行并进账本（选中/行补丁照走）；`sessions-archived-open` 记忆为展开态时挂载即拉一拍。收纳区收起时行连数据一起不在。
- **宿主丢弃的空壳提前清**（不等上面那 1 小时）：claude 开出来一句没说就退出时会把 session id 连转录一起删——**不发 SessionEnd、写 0 条转录、注册表自清**；codex 桌面应用 / 外部终端起的会话关掉后 thread 锁也一起没——weave 这边只剩一条 SessionStart，用户看到的就是「宿主里没了，会话列表还在、会话计数也还算它」。判据唯一实现 = `weave-harness/src/shell.ts` 的 `shellDiscardedByHost`（**查表不认 harness 名**）：`HARNESS_SHELL_DISCARD_GRACE_MS[row.harness]` 给出豁免窗（null = 该 harness 没有可信存活登记面 ⇒ 不提前清）‖ 仅一条 SessionStart ‖ 存活图 `liveness.get(id) !== true` ‖ 已过该窗，由 `SessionSweeper` 同 tick 清走；**`pidAliveOf` 的「空壳不判」不动**（那是状态/投递面不猜），存活图里为 `true` 的一律照旧走保活期。
  窗长 = 各自存活判据的竞态窗（只防「刚起就被清」）：claude 90s（注册表落盘晚于事件）；**codex 5 分钟**——它的存活面是 15s 一拍的异步探针缓存、探针失败回空图，窗太短会把「这拍没探到」读成「宿主已丢弃」。存活图由 `startSessionSweeper` 这个共用装配点注入（`livenessOf`，缺省 `combinedLivenessOf`），入口不自接线。`/continue`、compact 留下的幽灵行（注册表里也没有）同样会被清——照 2026-11-05 前的裁决接受（它们是同一 pid 下的废行，事件跟在新 id 后面流）。

## §5 阻塞式问答

规格归 `questions` 槽（`BlockingPromptSpec`，claude 落 `weave-harness/src/claude/questions.ts`、codex 落 `weave-harness/src/codex/questions.ts`）：

- 阻塞工具清单。
- 权限 Notification 类型。
- 静默权限模式名单：该模式下宿主结构上不弹对话框，其 permission_prompt 恒为噪声；名单是「宿主是否可能问人」的事实，只放结构上不可能弹框的模式（claude = 只剩 `dontAsk`——`bypassPermissions` 会弹危险命令确认，见 DECISIONS 2026-11-10，permission_prompt 真到达即摆 2 行 Yes/No 面）；模式名是 harness 知识，不得散写进 server。
- 事件弹框判据（`eventQuestion`）：不是工具、也非权限提醒的对话框（claude 的「Switch model?」、codex 的审批框）——事件到达且**对话框确实要弹**才给问题面；弹不弹是 harness 知识，猜错即幽灵问题。claude 的采集面 = 可裁剪开关 `hooks.preModelSwitch`（Pre 置位 / Post 落定成对登记，存量项目须重跑 `weave init`）；载荷 = 归一化视图（`toolName`/`toolInput` 已提升顶层——raw 里的同名键被 `compactRaw` 折叠成 `<$.…>` 引用，读工具面必须走顶层）。
- 问题面解析：AskUserQuestion 的 toolInput 全量解析；ExitPlanMode toolInput 恒空 → 按会话默认权限模式合成（default = 两选项：`1` 批准并切会话默认模式、`2` 拒绝；非 default = 三选项：`1`/`2` 批准、`3` 反馈输入行，键序 = 数字 + 文本 + 回车 = 带反馈拒绝，与 TUI 一致；文案取宿主模态框原文）；解析不出 → OPAQUE 兜底「看得见阻塞、无远程作答面」。
- **预览形态** = 单选 && 任一选项带 preview（多选即使带预览也落旧形态）——每选项归一化出 `preview` 文案（超 2000 字符或含不可见/双向字符 → withhold 文案、无可见内容 → 「No preview available」、缺省 → null 且不计入判据）+ `previewMode`。

### codex 面（PermissionRequest hook，2026-10-26）

codex 的审批对话框本身是 transient EventMsg——不落 rollout、不是 hook 事件，采集链路看不见；但宿主在对话框弹出**前**发 `PermissionRequest` hook（`request_approval` 的第一优先级，载荷带 `tool_name`/`tool_input`/`permission_mode`），问题面由它合成。weave 只采集不裁决（handler 不回 JSON decision，宿主照常弹框）。**作答键位的安全设计**：exec 对话框行集随 available_decisions 变（2-4 行，hook 载荷不带该字段 ⇒ 数字映射不可知），只发**行集无关的稳定键**——exec/patch/write_stdin 发 `y`/`n`（keymap 硬编码默认：approve 恒第一行、decline 恒末行），request_permissions 发 `y`/`d`（permissions overlay 恒 4 行），MCP 工具发 `1`（RequestUserInputOverlay 恒 Accept 开头）；中间增强选项（a/p/r）语义随行集变，绝不进面。`bypassPermissions`（Never 档）不摆面——宿主不弹框，摆了就是幽灵问题。codex 无阻塞工具（`request_user_input` 的事件 transient 且不落 rollout，hook 采集链路不可达——Plan 模式结构化问答暂缓），`blockingTools` 恒空。信任闸：event_name 参与信任哈希 ⇒ 存量项目重跑 `weave init` 后须在 codex TUI 再点一次 Trust all（weave 绝不代签）。

### 选项键序

**原子序列**：宿主 TUI 把一次写入的连续字符当粘贴——两个数字一起到 = 什么都没选，故 `keys: readonly string[]` 每元素独立成键、deliverer 逐个写并留间隔。

- 单选数字 = 选中即推进、多选数字 = 只勾选不推进、Tab = 下一问（空作答也合法）。
- **预览形态的键 ≠ 旧形态**：数字只挪高亮、提交另需一记回车（`commit`），且备注只挂在挪动过高亮的选项上 → 选项行 `keys` 恒两键「先挪到目标、再落该问的 1..n」，单词问退化成一键。
- **整 call 一次提交**：宿主模态框 = 逐问 tab + 收尾屏，`n≥2 || 任一问多选` 时面尾追加合成收尾屏 `submit: true`（Submit answers / Cancel，不是宿主的问题 tab）——键序 = 逐问选项原子 + 未答/多选补 Tab + 收尾屏 `\t`+数字；多选**不许**逐项提交，那会把会话卡在勾选态。
- **宿主自有尾行**：`n+1` = Other 自定义输入（多选还要走位键（↓×选项数）与收尾键（Tab→内联 Submit），单选只要收尾 CR）；`n+2` = Chat about this（按下即结束整个提问）。旧形态两行都有，随选项面下发，server/web 不自造。
- **预览形态没有 Other 行**，自定义文本走宿主 `n` 那行（未聚焦时提示按 n）——备注只随高亮选项一起发，「只填备注、没挪高亮」在宿主里答成字面量 `(notes only)`，而空备注 + 没挪高亮在宿主里是死局（什么都不发生、会话继续挂着）→ 单词问**不出备注行**（宿主结构上没有挂载点），「选了输入行必须有文本」那条服务端闸反手挡住空备注。

### 状态机 `QuestionTracker`

内存态，挂 `handleIngestedRecords`——hookBus 帧不带 toolName，挂点必须在解析后的 payload 上。

- 置位：PreToolUse(阻塞工具) / Notification(permission_prompt) / 事件弹框（`spec.eventQuestion` 认出来的，kind = `switch`）。
- 清除：PostToolUse(同名) / UserPromptSubmit / Stop（question 态）；任意非 Notification 事件（permission 态；switch 态分两档 = `sticky`：claude 的切模型确认只阻塞输入框、回合照跑，只认 PostModelSwitch（答 Yes 落定）与 UPS（输入框解锁），工具/Stop 事件不清——2026-11-10 实测提前摘面后改；codex 审批框等阻塞回合的照旧任意事件清。答「No, go back」宿主不发事件、留待下文清）。
- **已中断也是一条清除**：用户手动了结掉那个对话框之后，ESC 打断多半连 Stop 都不发、没有事件可等 ⇒ 摘除在**读路惰性**做，`snapshot` / `get` 顺手删掉，不另起定时器。
- 权限确认不带工具面，由 tracker 补**进行中**（PreToolUse 已到、PostToolUse/PostToolUseFailure/Stop/UPS/SessionEnd 未到）的最近工具上下文；没有进行中工具调用时的 permission_prompt 是宿主自身弹框（装插件、改全局配置等），不摆权限面。
- **置位前的噪声闸**：静默权限模式下的 permission_prompt、以及阻塞工具自己 PreToolUse 后 ~6s 补发的那条（claude 对 AskUserQuestion/ExitPlanMode 恒发，归属 = 进行中工具）一律丢；真对话框归属待批的非阻塞工具、照常置位。
- 重启 `seedFromDb` 每会话重放最近 12 事件重建。

### 作答路由

`GET /messaging/questions` + `POST /sessions/:id/answer`：整份 `answers[]`（questionKey + options 下标 + 可选 text）→ 拼装唯一实现 `hooks/answer-keys.ts` 的 `composeAnswerAtoms` → **服务端白名单**（按原子：首原子必须是键原子、其余可为键原子或无控制字符文本——文本里夹 CR/ESC 就是任意键序注入，作答面不能变成注入通道）→ `MessageDeliverer.answer` 逐个经层② 终端 `sendKeys`（`TerminalBackend.sendKeys`，wezterm = `cli send-text --no-paste` 裸字节、CR 即回车）打进 pane——模态框只吃键盘，inbox/中继投递答不了。

pane 定位复用层② 的 locator 优先 + 标题/cwd 回落（同一条 `terminalPaneFor`；剥离正则字符集含 `◐` 输入等待态）。作答成功即 `markAnswered` 乐观摘问（防键序漏进已关模态框的输入框），PostToolUse 到达照常整条清除。

### 作答面（web）

- 不占新 SSE/DataKey：待答面并进会话状态总线的帧驱动 500ms 防抖重拉（失败静默降级）。
- 入口：会话行问答图标（amber + 问题数角标）→ `QuestionAnswer` 弹窗。形态由面自己定：
  - 带收尾屏 = 逐问单选/多选勾选 + 输入行随文本一起发、底部按钮按收尾屏选项下发（宿主原文 Submit answers / Cancel）、未答完禁用提交。
  - 不带收尾屏 = 单问点行即答。
  - **预览形态** = 左选项（`›` 高亮 / `N.` / `✓` 选中、**不渲染描述**）| 右预览原文 + `Notes:` 行 + 不编号的「Chat about this」，点行只挪高亮、提交走收尾屏或底部发送键；`chat` 行任一形态按下即结束整 call。
  - 问题/选项文案保留会话原文、只有 UI chrome 走 i18n。
- **弹窗尺寸按形态各记一份**（缺省 plain 448 宽/高随内容、preview 880×560；桌面右下角拖角调整存 localStorage、上限同 `max-h` 的 dvh 口径），`<lg` 整屏单列——拖角只桌面有，预览左右分栏在窄屏塌成上下堆叠。
- **组头「问答 ×n」计数**与 `BlockingPromptSpec.blockingTools` 共用 `HARNESS_LIFECYCLE[<harness>].questionTools`（谁是问答工具只说一处；web 经 `/capabilities` 的 `harnesses` descriptor 的 `lifecycle.questionTools` 消费）。
- **新挂起待答只提醒、不自动弹框**：QuestionTracker 在「无 → 有」转场广播 `question.pending` 帧（`seedFromDb` 重放不算新发生、不播），web 收到默认开三腿提醒（页面 toast + 浏览器通知 + Web Push，同 watch.fired 口径、tag `weave-question-<sid>`，但无订阅概念——阻塞提醒该是默认的，不进 watch 触发类型集）。
- **刻意不自动弹作答框**——作答入口恒为手动点：会话行提问图标 / 组头「待答」tag / 事件链画布根节点 tag / **对话窗尾部那枚「回答」**（`SessionMessages` 尾部与「生成中…」同行，门控 = 待答面在场；开的是同一个待答弹窗，关掉不丢入口、答完待答面没了按钮随之消失）——几个入口共用 TasksPanel 的 `answerFor` 一份状态（它在待答面消失时一并归位，否则残留目标会让该会话下次挂起「无点击自动弹脸」）。
- `QuestionAnswer` 弹层因此抬到 z-60——同为 `fixed` 门户在 z-50 按挂载先后分胜负，先开作答再开对话窗就会把弹窗压在底下。
- 会话删除级联 = `purgeSession` 的 `questions`（空会话清扫器同口径）。

### 计划正文当对话气泡

`BlockingPromptSpec.plan`，claude 落 `weave-harness/src/claude/plan.ts`；`GET /sessions/:id/plan` 只读取最近一次 ExitPlanMode 交出的那一份，按提交事件的位置插进对话流。

- 正文来源随宿主版本变——老模型塞 `tool_input.plan`，2.1.296 起 `tool_input` **恒空**、正文只在前一步写计划文件那次 Write/Edit 的 content 里（计划文件默认 `~/.claude/plans/<slug>.md`，可被 `plansDirectory` 挪走，故只按「某个 `plans` 目录下的 `.md`」认形状；Post 的 `tool_response.filePath` 指同一份文件，但那是批准之后才到、多半已被宿主删），事件里都没有才现读文件。
- **正文在事件里整份保真**：采集面的 4KB 叶子裁剪不裁计划形状的 `tool_input`——裁了气泡就只剩前 4000 字符、尾巴挂个「…」。
- 批阅入口**不新开一处**，仍是那枚「回答」。

### 提问前说明当对话气泡

阻塞提问（AskUserQuestion / ExitPlanMode）**不发 Stop**，提问前模型写给用户看的那段说明没有任何事件照会——`BlockingPromptSpec.preQuestion?`（可选，无此面的 harness 缺席即静默）从转录尾部最后一条阻塞工具所在消息收齐 text 分区（claude 把一条 assistant 消息拆成相邻多行、同 `message.id`，正文与工具调用常在同一消息里；提取落 `claude/transcript.ts` 的 `preQuestionTextAt`）。`GET /sessions/:id/pre-question` 只读下发 `{at, text}`，web 按**时刻**插进对话流（没有自己的事件 id，与命令回显同一条时间线），气泡带 sky 徽标「提问前说明」；取数与 `question.pending` 帧同拍（与 loadPlan 并列）。

## §6 旁路会话

claude = `/btw`，入口 = 对话面板头部**事件链左侧**那枚按钮 → `SideQuestionDialog`；能力面 false 即不渲染。

宿主侧问查询开着 `skipTranscript`——**问题与回答都不落任何文件**（宿主面板的 btw 历史只在它自己的内存里），`claude -p` 也不支持 `/btw` ⇒ **只有 TUI 通道**（层② 终端击键，与 `/model` 同一条 `MessageDeliverer.askSideQuestion`）。

因此这是消息域里**唯一的记录系统**：

- 问句由 weave 自己记（`side_questions` 表 / `repositories/side-questions.ts`）。
- 回答由之后那条采集事件认领——判据归 harness 能力面 `MessagingSurface.sideQuestion`（`SideQuestionSpec.command/validate/answerOf`；claude 的 `answerOf` = `SubagentStop` 且宿主**没给这个 agent 留转录**（普通 / skill 子 agent 都有 `subagents/agent-*.jsonl`，skipTranscript 的 fork 才没有）+ 压缩摘要形态排除 + **后台任务进度播报排除**（单行 ≤80 字符、无 CJK、进行体动词开头——这类 narration fork 与侧问回答事件形状逐字节相同，不加门会先到抢答、真回答被静默丢弃），server/web 不认识宿主事件名）。
- 认领 = 该会话**最早一条 pending 且提问在 10 分钟窗口内**的行（条件更新、幂等；窗口外落 `timeout`，读列表前惰性跑一次、不另起定时器）；人工在宿主面板里发的侧问没有 pending 行、天然不认领。认领后行在 **30s 稳定窗**内仍可被**严格更高分**候选替换（`answerScore`：语种一致 +2、长度 ≥120 +1、与问句 bigram Dice ≥0.15 +1，纯机械；平分保持现任 = 先到者赢），替换重发 `sideQuestion.answered` 帧；窗闭落定才发收尾 ESC——误认领被替换就不再多打一记。

**宿主的 btw 面板是 local JSX UI、开着就一直吃键盘**（字母与方向键都是它自己的快捷键）⇒ 不收起来，weave 后续打到这个 pane 的层② 投递会落进面板里白丢一条：故**认领到回答的那一刻补一记 ESC**，走 `MessageDeliverer.closeSidePanel`——**恰发一记 `ESC_KITTY`，不读屏、不走 `interrupt` 的键梯子**（面板被这一记消费关掉后屏上没有 `Interrupted`/`· done` 证据，梯子会继续打裸 ESC 与 Ctrl+B，Ctrl+B 把跑着的工具转后台 = 收尾把当前回合摁掉；2026-11-05 实测回归）。ESC 就是面板的关闭键；主回合在跑时这一记由面板消费、回合不受影响——代价是用户若已自己关掉面板而回合在跑，这记会打断那一轮，故只打这一次、不延时也不重试。

界面：

- 问与答都走对话那套 markdown 预览（同一个 `AssistantMarkdown`）。
- 每条旁路是一根**折叠条**（头部 = 时刻 + 问句摘要 + 状态，点开才是完整问答；**最新那条缺省展开**，新到的也自动展开、翻更早的旧条不重弹）。
- 复制与「选中分享」照对话面板同口径（右键/触屏双击开菜单进多选、底栏换工具条，出图复用 `renderConversationImage`）。
- 实时刷新 = 既有 hook 帧域的 kind 扩展 `sideQuestion.answered`（web 收到即重拉一页，不做增量协议）。
- 删会话级联 = `purgeSession` 的 `sideQuestions`（空会话清扫器同口径）。
- 命令文法与形态校验归 harness（`/btw <原文>`、单行、≤2000 字符），server 只传用户原文。

### codex = `/side` 读屏通道（2026-10-27 点亮）

codex 0.164 的 `/side` 侧边会话是**父线程 fork**（继承历史仅作参考、子 agent 禁用、非变异探索为主），且 **ephemeral**：零落盘、零 hook 事件、关面板即丢 ⇒ 事件认领路径（`answerOf`）对 codex 恒判不出，**读屏是唯一信源**。`SideQuestionSpec` 扩两个可选字段：

- `prerequisite`：发起前置说明（codex = 主线程至少发过一条消息，否则 `/side` 开不成、问句落主线程成回合）；server 闸 = `sessions.hasRunOf`（认 UPS/Stop/StopFailure/SessionEnd 四事件），不满足 409 文案直用。
- `screen`（`SideQuestionScreenSpec`）：屏幕文法全归 harness 判据——`openKeys`（`/side`）、`submitKey`（`\r`）、`closeKey`（`\x03`）、`panelOpen`（底条指纹 `Side from main thread`）、`extractAnswer(question, before, now)`（锚定 before 里没有的问句行 `› <问句>`，取它到收尾行 `Worked for …` 之间的 `•` 块，跳过 `└ Tip:` 附加行；`• Working (…)` = 未落定继续轮询；判不出 = `done:true, answer:null` 如实落 timeout，不猜——屏幕文法随宿主版本变）。

server 执行体 = `MessageDeliverer.pollScreenAnswer`（fire-and-forget：POST 先回、行先落 pending，回答到了经 `sideQuestion.answered` 帧推前端 + `side_questions.answerById` 按 (session, question) 直更最早 pending 行、幂等、无 eventId）。时序全部实测钉死（2026-10-27）：

1. before 快照 → 发 `openKeys` → 300ms → `submitKey` → 1.5s 稳定窗 → 验屏；**开面板的 CR 常被吃**，没开成补一发再验，仍开不成放弃（不发问句，防落主线程）。
2. `sendText` 问句 → 300ms → `submitKey` → 每 1s 轮询读屏（预算 120s，超窗行落 timeout）。
3. **收尾前必须验屏确认面板还开着**才发 `closeKey`——用户中途 ctrl+c 关掉后，再打的 ctrl+c 落主线程语境（忙 = 中断确认菜单、闲 = **退出 TUI**），盲打比不收尾糟得多，面板不在就什么都不发。

pane 读屏 = `TerminalBackend.getPaneText`（wezterm = `cli get-text --pane-id`，只取可视屏；其余后端 null 不谎报；`PromptTerminal.getPaneText?` 可缺省，无读屏能力的装配侧问入口对读屏 harness 置灰）。风险矩阵五场景实测见 DECISIONS 同日。

## §7 会话中断与 `SessionProbe`

`POST /sessions/:id/interrupt` → `MessageDeliverer.interrupt`：经层② 终端 `TerminalBackend.sendKeys` 向 pane 打键（与开窗 preset 无关，层② 门控见 §4）。pane 定位同 `terminalPaneFor`（locator 优先 + 标题/cwd 回落）。

**键梯子 `ESC_KITTY → 裸 ESC → Ctrl+B`**（2026-10-30 活体实测定案，推翻同日早些时候「宿主在工具执行窗口里对 ESC/Ctrl+C 一律忽略」的结论，也推翻 10-29 的「补 Ctrl+C」与 10-28 的「送出即必然中断」）：真因是 **Kitty 键盘协议**——claude 的 TUI 通过 `CSI > u` 向终端申请该协议，此后**真实按键** Esc 编码成 `ESC[27u`、Ctrl+C 编码成 `ESC[99;5u`；注入裸 `0x1b` / `0x03` 会被宿主当作**未完成的转义序列**丢掉。这就是「TUI 手按有效、weave 注入无效」的全部分歧（与 pane 聚焦无关：`activate-pane` 后注裸 ESC 照样被吞）。同一个正在跑的工具上逐键 A/B（2026-10-30 17:0x）：裸 ESC 观察 8 秒纹丝不动、裸 Ctrl+C 12 秒纹丝不动、`ESC[27u` **1 秒内**落 `⎿ Interrupted`、`ESC[99;5u` 同样 1 秒内、Ctrl+B `0x02` 也立刻中断。故 `interrupt` = 依序打 `INTERRUPT_KEYS`，每记后等 `interruptVerifyMs`（缺省 1.2s；兜底档 600ms）读屏，屏上出现正面证据（`Interrupted` 或状态行 `· done`）即停；读屏拿不到（后端无该能力）就停在第一记。第三档 **Ctrl+B 是纯控制字节**——不属于任何转义序列，宿主开着 Kitty 协议也照收（该窗口屏上提示的正是 `(ctrl+b to run in background)`），用来兜底没有该协议的宿主/终端。不发第二记 ESC（claude 里是历史回退菜单）。**协议本身与 OS 无关**：它是宿主进程与终端仿真器之间的协商，wezterm / Windows Terminal / iTerm2 / kitty / ghostty 都支持；weave 只往 PTY 写字，编码对跨平台、跨主机一致。**转录标记仍不作为确认判据**（落盘要等工具收尾 10–29s），「已中断」的呈现照旧交给 `interruptRefresher` 在标记落地后推 `sessionInterrupt` 帧（路由补 1.5s / 12s 两拍探针加速首翻）。

**`confirmed` 只认正面证据**（2026-10-30 加，同日第二次现场证据：Bash 工具执行窗口里连按四次停止，注入的裸 ESC×4 + 裸 Ctrl+C×3 全被丢弃——现在知道是 Kitty 编码问题——工具跑满自己的 `timeout` 才收，转录里连中断标记都没有）：每一记后读一眼屏，**屏上写着 `Interrupted`、或状态行落到 `· done`** 才答 `confirmed:true`；否则继续下一档，梯子打完仍无证据才答 `confirmed:false`，web 就地提示「键已送出但宿主还在跑」。光凭「没挂 `esc to interrupt`」判停是漏判——工具间隙那一拍屏上本来就没有它（同日实测 c2271f5b：答了 true，工具又继续跑了 90 秒）；输入框（❯）也当不了判据（跑着的时候它也常驻，可以边跑边排队输入）。读不到屏（后端无读屏能力）就往好处答，不凭猜报没停。键层没有更强的招——再发的 ESC 会撞历史回退菜单，杀宿主进程属于「关会话」不是「停这一轮」，故 v1 到此为止。

**locator 覆盖度 = 那条通道的覆盖度**：项目侧 `.claude/helpers/hook-handler.cjs` 若是加 locator 之前生成的（脚本里没有 `terminal` 字段）就永不落 `paneEnvs`，只剩标题等值回落，而 `--resume` 起的会话 TUI 标题回 claude 默认、无题会话（`title` null）直接判无 → 这类会话一律 409「Session pane not found」。跨项目一次性覆盖靠 user 档采集（`PUT /capture`），或对该项目重跑 `weave init`。

### web 入口与判据

两个入口：事件链最新组头**折叠条的停止按钮** + **对话面板发送键左侧同款一枚**（共用 `interrupt:<id>` fb 键，同转同灭），两处**共用判据** `session-status.ts` 的 `canInterrupt`。

- **对话面板那枚是一枚 ESC 键帽**：位置与尺寸恒在恒方（`h-6 w-6`，窄屏 `h-8 w-8`，与发送键、换行键同高同排），只是回合开着才可按。
- **旁边还有两枚手动键帽**（`POST /sessions/:id/enter` → `pressEnter`、`POST /sessions/:id/ctrl-c` → `pressCtrlC`，键序同样固定死在服务端）：Enter = 一记 `\r`，提交宿主输入框里**现成的内容**——盲打回车提交的是整个输入框，框里若有别的东西会一起出去（tooltip 如实说明）；Ctrl+C = 一记 `\x03`（wt 侧编成 VK_C + LEFT_CTRL_PRESSED，裸 `\x03` 不是击键），宿主 TUI 的硬中断，**不落转录标记、「停没停」判不了**，只报送出。Ctrl+C 与 ESC 同款 3s 冷却（连发没有意义）；队列里「已发出（层② 终端）未回执」的行另有补 Enter 按钮（同一 `/enter` 路由）——文本多半已贴进输入框、只欠那记被吞掉的回车。
- 事件链组头那枚仍是**回合开着才露**（含卡在报错重试时的长静默：hook 事件静默超窗口、状态回落 `open`，那正是最需要这一记的时候）。
- **回合已关（收到 Stop，正常收尾）/ 失败落定 / 关闭 / 终止 / 已中断一律不露**（正常收尾后不再残留按钮）。
- `turnOpen` 未知（旧 daemon、以及无回合开合信号的 harness——`hasTurnSignal` 认生命周期表，codex 的 `open` 还是空占位）才按状态兜底（`isSessionBusy`）。

### 「已中断」态

hook 域**没有**中断事件（45 次 ESC 实测里 41 次连 Stop 都不发），故打断之后 `turnOpen` 一直开着、会话永远卡「生成中」——真相只在转录里（claude 补一条 user 消息 `[Request interrupted by user]`，工具调用进行中被中断是 `… for tool use`）。

- 解析按 harness 各归各的 adapter（server 只读不解析格式）：claude = `weave-harness/src/claude/transcript.ts` 的 `interruptMarkerAt`（转录 user 条目 `[Request interrupted by user`）；codex = `weave-harness/src/codex/transcript.ts` 的 `codexInterruptMarkerAt`（rollout 的 `event_msg`/`turn_aborted` 行，实测 0.163）。两套标记**互不相交**（对方的标记串不会出现在自己的转录里），`SessionProbe.factsOf` 两个都跑取更新者——probe 不必知道会话是哪个 harness（调用方也没传）。
- `transcriptPath` 由 hook 事件旁路带来、存 `daemon/session-probe.ts` 的 `SessionProbe`（**只放内存**，与 paneEnv / inbox 凭据同口径：不落库、daemon 重启即清零、靠下一次 hook 事件补回；尾读 64KB 并按文件大小缓存；删会话随 `purgeSession` 的 `probe` 清）。
- 判据（`SessionProbe.interruptedAt`）两条，命中一条即算：① 标记就是转录的**最后一条对话条目**——其后既无模型输出、也无新的用户输入（claude adapter 的 `interruptMarkerEndsTail`；尾窗是文件的后缀，标记在窗内就看全了它之后的一切），直接算，不再比事件时刻——标记之后还会落一串不属于新回合的事件（切模型、被打断工具的收尾、后台子代理、通知），只按时刻比会把这个终态读成「回合还开着」；② 否则标记**晚于**最后一条主回合事件（`lastMainEventAtOf`，排除 SubagentStop）才算——之后新一轮的任何事件都盖过它，故是自愈的。①只有 claude 有：ESC 之后多数连 Stop 都不发，回合是否停下只能问转录；codex 按 ESC 会发 `Interrupt` 钩子（归一成 `TurnAborted`，在 close 表里）直接收尾回合，rollout 的 `turn_aborted` 行只走 ②。
- `GET /sessions` 只对 `turnOpen === true` 的行带 `interruptedAt`，另有 5s 的 `interruptRefresher`（同 `SnapshotRefresher`，key `sessionInterrupt`）把新标记推给 web。服务端的消费方（会话自动拉起、待答面的失据判据）直接认这个值；web 状态机仍自己再比一次时刻（见下），故标记之后还落过事件的会话在界面上不显示「已中断」。

### 会话自动拉起的判据

`hooks/session-reviver.ts`：启动 60s 后首轮、之后每 5 分钟一拍，把「非正常结束」（回合开着 + 进程已死）或「带活跃定时任务」的浏览器内终端会话 resume 回 Runtime Host——拉起即止，不重发被打断的回合。另订阅 Runtime Host 的 `instance.exited` / `instance.error` 帧在退出时立即补拍（合并防抖）、Host 重连后补拍，并按 cron 退避时刻用 `nextWakeAt` 提前唤醒（短周期任务不用等 5 分钟 tick）；扫描单飞、同一会话 `ensureOpen` 在途去重。判据分三条：

- **headless 形态**：`AgentInstanceRepository.headlessBindingOf` 三态——`none` = 外部终端形态不拉；`unsettled`（活/失联/对账 `failed`，含重启留下的 `failed` 旧行）形态内；`exited`（Host 见过退出）对普通会话按「用户关的终端」不拉，崩溃与正常关闭分不清；**带活跃 cron 的会话即使最近一行 `exited` 仍救**（`exited` 是 Host 亲见的退出证据，liveness 豁免窗内判 `null` 也按死处理；外部真在跑时 liveness 给 `true` 或 `openSessionTerminal` 重复闸拦）。
- **用户在 TUI 里停掉了回合**：`interruptedAt` 命中即不拉（设置里勾了「含手动中断」才拉）；codex 的手动中断有 `TurnAborted` 收尾事件、agy 的 `Stop` 载荷带 `terminationReason: USER_CANCELED`，回合已关，走不到这一分支。
- **进程确实死了**：存活图判死（`pidAliveOf` 三态，判不了不拉）且最后一次活动已静默 5 分钟；普通会话拉过之后 10 分钟冷却。

进程自己崩在终端里的（实例行 `exited`、退出码非 0）不在普通拉起范围。**带活跃定时任务的会话（`crons`）是独立优先分支**：cron 账 = activity 槽 `cronsOf` 快照 + 文件面 durable cron 兜底（`sessionHasScheduledTasks`，与 sweeper / 内存压力同一份）；命中时不等 5 分钟收尾静默窗、也不被回合开着或中断标记挡住，进程一死立即续命——短周期任务（如每分钟）不会因静默窗与 5 分钟 tick 漏触发。防拉起风暴：cron 走独立退避账（`lastAttemptAt`/`strikes`/`lastSuccessAt`）：失败或拉起后 60s 内再死按 30s → 60s → 120s → … → 10 分钟指数退避；拉起成功且健康活过 60s 后 strikes 重置，下次死亡立即拉；旧版 `{revivedAt}` 账本读时自动迁移。
- web 状态机第 7 态 `interrupted`（`deriveSessionStatus`，**压在压缩/回合逻辑之前**，进程内再比一次 `interruptedAt > freshest`——推帧可能落在本地新事件之后），展示口径同「打开」（`countSessionsByHarness` 计进「打开」、状态点取中性石板色），且**不再露停止按钮**（`canInterrupt` 排除它——这一轮已经停下来了，`turnOpen` 还挂着是它没发 Stop，不是还有活）。

### `SessionProbe` 记的其余事实

- **换模型**：`PostModelSwitch` 的 `to_model` 进闩锁、取更晚的那个——换模型不在转录里留条目，标签靠它才跟得上；事件名与键形归 claude adapter 的 `switchedModelOf`，server 不自拼。
- **闩扛不过重启 ⇒ 回读库**：闩在内存，daemon 一重启就没了，而转录只在本轮 assistant 条目上照会模型 ⇒「换完就放着」的会话重启后一直停在切换前那个模型（实测窗口：切换 17:35:23 → dev daemon 重启 17:37:18 → 转录 17:40:39 才照会，见 DECISIONS 同日）。兜底 = `session-probe.ts` 的 `dbModelFactResolver`：取库里这条会话最近一条 `HARNESS_SESSION_CONTROL[<harness>].modelFactEvents` 事件（claude = `PostModelSwitch` + `SessionStart`），**是换模型**才拿 `from_model` 跟转录此刻照会的值比（`bareModelName` 剥网关前缀），相同即宿主还没跑过新一轮 → 用 `to_model` 锁进闩；**最新一条是 `SessionStart`** 就什么都不补（`--resume` 把模型交还宿主重定，旧答案作废）。每个会话 daemon 生命周期内只问一次（`probed`；`sessionStarted` / `forget` 清掉）。
- **开/恢复会话**：`SessionStart` 的 `startedModelOf`——带真名（startup / compact）就以它为准；`--resume` 的 raw 里**不带** `model`（实测，40 条抽样恒 null），但重开 = 宿主把模型落回默认，**默认值就写在全局配置里**：`defaultModelOf` 读同一份 settings.json（env 块 `ANTHROPIC_MODEL` → 顶层 `model` 键、别名经 `ANTHROPIC_DEFAULT_<别名>_MODEL` 换真名 → 内建 `sonnet` 档）直接答上并经 `noteModel` 闩死——不答的话转录里上一轮的照会会顶着旧模型直到第一轮新条目落地（8c85b9c7 实测：上一轮 deepseek-flash、重开实际落 ftm）。**默认闩只认宿主启动源**（`HOST_START_SOURCES` = startup/resume/compact/clear）：codex rollout 兜底产的 SessionStart 标 `raw.source='rollout'`（「文件出现了」，不是「宿主重定了模型」），不触发默认闩——否则 claude 的全局默认模型会错标到 codex 会话上。转录新照会 / `PostModelSwitch` 照旧接管；重启回读那拍仍按上条「重开不补」（回读侧没有可比对的 `from_model`）。清闩重读只剩不带值的 harness 降级路径（否则新照会恰好等于切换闩的 stale 时，标签永远停在关会话之前那个模型）。
- **执行模式同归它、默认事件优先**——每条 hook 事件都带 `raw.permission_mode`、答的是「此刻」，转录里最后一条 `permissionMode` 只到上一次写条目为止（宿主切模式既不落转录、也没有专门事件），故 `noteMode` 逐条覆盖、`currentMode` 事件优先转录兜底，键形归 adapter 的 `permissionModeOf`。harness 可经 `TranscriptProbeSurface.resolveMode` 改写两路优先级：Codex 的 `permission_mode` 只按 approval_policy 发 `default`/`bypassPermissions`（带不出沙箱档位），故由转录 `turn_context` / `thread_settings_applied` 的 `approval_policy` + `permission_profile` + `approvals_reviewer` 解析真实档位（`yolo` 仅 approval_policy=never 且全权限/无沙箱；否则 `read-only` / `workspace` / `ask-for-approval` / `approve-for-me` / `full-access` / `custom`），两路都没有时才回退 `no-approval`。
- web 的模式 chip 在切出去之后、新模式被事件回报之前显示「切换中…」（60s 没事件就回落最后已知——下一个模式由宿主自己算、还会被 settings 过滤，猜就是撒谎）。
- **思考强度（effort）两路事实按时刻比新旧**：事件路（工具/回合类事件带的 `raw.effort.level`，`noteEffort` 逐条覆盖、带事件时刻）∪ 转录路（`currentEffortAt`：assistant 顶层 `effort` 照会 ∪ `/effort` 内建命令的 stdout `Set effort level to <档位>`——后者**切换那一拍就落**，是唯一立即可见的事实）。`currentEffort` 取时刻新的那路——不比时刻的话，`/effort` 切完要一直被上一轮的旧事件值压着直到下一轮；时刻缺了按旧口径事件优先（转录兜底本就为 daemon 重启那一拍）。stdout 有两种落点（user 行 `message.content` / system+local_command 行顶层 `content`），`api-request-blob` 的复述行跳过。状态栏 `thinking` 块、对话控制行 slider 与 `sessionEffort` 快照帧都吃这一个事实。
- **`/effort` 的反显链（`sessionEffort` 快照帧）**：内建命令在 hook 域零事件（无 UPS / 无 Stop、也不跑回合），SSE 开闭轮与 ingest 两条刷新路全不通 ⇒ 切完在对话窗口什么都看不到是既有盲区。解法 = `SnapshotRefresher` 键 `sessionEffort`（15s 一拍、值变才推绝对值快照 `{efforts}`；有人看才探），`/effort` 路由切完补 1.5s/10s 两拍。web 两处消费：会话行级补丁第四路（`RowPushPatch.effort`，slider 的「最后已知」就地换）+ 对话面板在本会话档位变化那一拍重拉统一 `/conversation` 时间线（`convKeys.newest`，`/effort` 命令行 + stdout 的气泡随即出现，不刷新页面）。
- **上下文占用（`contextTokens`）同归它**：`currentContextTokensAt`（claude adapter）尾读转录、取最后一条带 `usage` 的 assistant 条目按四项求和（input + output + cache_read + cache_creation，与宿主 statusline `current_usage` 同源同算法），语义 =「**上一轮完成时**的占用」——正在跑的那轮要等它写出 assistant 记录才更新，与模型/模式同为「最后已知」。web 两处消费：对话控制行的读数 + 迷你进度条、底条 `context` 块的 `used`；`total`（窗口大小）只活在宿主渲染脚本 stdin 里，web 按模型真名的 `[1M]` 标注推档（200k/1M 两档，`contextWindowOf`）。
- **思考强度的调整入口**（对话控制行）：词表归 core 表 `HARNESS_SESSION_CONTROL[<harness>].effortLevels`（claude = `low/medium/high/xhigh/max`，codex = `none/minimal/low/medium/high/xhigh/max/ultra/persistent`——ReasoningEffort 全枚举，切换走 `/model --reasoning=<档位>`；agy = 五档 + 模型家族子集）；命令形态归 `MessageDeliverer.setEffort`（`/effort <档位>` 经层② sendText，与 `/model` 同一通道、同一「整行粘贴」理由），档位**过词表白名单**（封闭枚举，表外 400 不打键）。词表按会话最新事件的 source 判 harness，零事件的未建档实例（卡片要等首条消息的 harness，首条消息之前）回落实例账的 harness——否则词表恒空、每次提交都 400。**模型能力差异不写死进 core 表**：静态前缀表（`modelEffortLevels`，agy 用）只兜没有目录的 harness；有会话模型目录面的 harness（codex）由目录给出每个模型的 `effortLevels` / `defaultEffort`，滑条按当前模型取子集（`effortLevelsForModelOf`，未知模型回落全梯子，宿主目录与全梯子无交集时也回落，不把滑条变空壳），切模型时宿主自己落到该模型的默认档并在下一轮 `turn_context` / `thread_settings_applied` 回报——web 只做置灰提示，服务端白名单仍按 core 全梯子（宿主对不属于该模型的档位直接拒绝，如 `Reasoning level 'low' is unavailable for ftm-flagship. Available: high.`）。claude 等无目录的 harness 照旧：宿主自己降档并提示，下一轮事件的 `effort.level` 纠正显示。web 控件 = `EnumSlider`（拖动中只本地预览、松手/方向键才提交，裁决归 `enum-slider-core.commitOf`），不做 pending 态（事件几秒内就到，不同于「可能永远不来事件」的 Shift+Tab）。
- **会话模型目录面（`SessionModelsSurface`，非能力槽）**：静态别名表（core `modelNames`）答不了动态目录的 harness 挂本面，`GET /sessions` 的 `modelCatalog[<harness>]` 在 `modelNames` 留空时改问它（`sessionModelsSurfaceFor(h)?.list({ homedir })`，返回 `ModelAliasTarget[]`：`alias` = `/model` 收的模型 ID、`actual` = 宿主展示名，可带 `effortLevels` / `defaultEffort`；null/缺席 = 空表，web 回落自填输入框）。**codex 实现**（`codex/models.ts`）读宿主自己的目录文件、不起子进程不联网：`model_catalog_json` 配了 → 那份文件（路径解析复用 `resolveCodexCatalogPath`，对齐 codex-rs 相对 CODEX_HOME / `~` 展开）；否则 `model_provider` 为自定义 provider → null（宿主不读官方缓存，`/model` 什么都认不了——0.174 实测）；否则官方登录读 `$CODEX_HOME/models_cache.json`。两份同为 codex-rs ModelsResponse（`models[].slug / display_name / default_reasoning_level / supported_reasoning_levels[].effort / visibility`，`visibility:"hide"` 不列），按两份文件指纹缓存：TUI 刷新缓存或用户改配置后的下一次会话列表即跟新。宿主侧语义（0.174 实测）：`/model <模型>` 只认目录里的模型（目录外回 `Model '<x>' is unavailable`，连 `--reasoning` 一并拒）；`/model` 无参进选择器；切模型把思考强度重置为该模型的默认档（`Model changed to <id> <defaultEffort> for this session only`）；会话启动完成前切模型会被拒（`Session is still starting`）；整行粘贴后不等回显就发 CR 会被宿主吞掉、命令留在输入框（web 会话的 `sendText` 有回显自验，外部终端通道无）。

### 语义边界

层② 只负责把那一记键送进 pane，宿主怎么收尾不归它管——宿主 abort 杀的是它自己起的 shell，**孙进程可能被孤儿化**（Windows 不级联杀），停止后仍见到残留进程是宿主行为不是键没到。

ESC 只救**在途**（内部重试 / 长工具卡住）的静默窗口；报错已落定（转录里 `isApiErrorMessage` 记录 + `turn_duration`）时 turn 已结束，该做的是**重发**不是 ESC——证据见 `docs/DECISIONS.md`。CLI 不提供停止命令（用户裁决「cli 不需要」）。

## §8 项目 harness 接入与压缩态

### 「已接入 harness」= init 选择结果

存在 `.weave/config.yaml` 的 `harnesses`；server 唯一读点 = `daemon/project-harnesses.ts` 的 `projectHarnesses`。

- **不用 marker 探测**：init 恒建 `AGENTS.md → CLAUDE.md` 链接，codex 探测器对任何 weave 项目都假阳性（探测答「目录结构像不像」，这里问「用户 init 时装了什么」）；老项目 / 未 weave 化无该字段回落注册表首个。
- `GET /projects`（含 `/archived`）逐行带 `harnesses: {id, canStartSession, version?, minVersion?}[]`，项目卡标签与「新建会话」的 harness 选项同源取数。`canStartSession` = resume 槽有裸 bin **且探到的宿主版本过 `resume.minVersion`**；`version`/`minVersion` 只为让 UI 说明为什么置灰。
- **版本闸是 resume 槽的字段**（`ResumeCommandSpec.minVersion`，宿主版本要求是 harness 知识、不散写 server）：claude = `2.1.287`（与 `MIN_MOD_HOST_VERSION` 同一档——hook 面 / 问答键序 / 计划正文都按这版起写）。探测 = `<bin> --version` 取首个 semver（win32 上 npm shim 是 `.cmd`，须走 shell），**10 分钟缓存、并发共用一次 spawn**（缓存的正是在飞的那个 promise，`GET /projects` 逐项目取版本不会起一串子进程），**失败不缓存**；**探不到不拦**——与 mod 版本闸同口径（拿不到 ≠ 不兼容，低误报优先）。
- `POST /projects/:id/new-session` 收 `harness`：非法 400、未接入 409、已接入但起不了（无裸 bin 或版本不够）501，缺省取已接入里第一个能起的。
- `GET /harness-install-status`：对每个 harness 用 `probeBinVersion(resume.bin)` 探测本机安装态，回 `[{harness, installed, version}]`；进程内 15s TTL 缓存（引导卡刷新可见，不受 `GET /projects` 行内 600s promise 缓存影响）。
- **codex 的 resume 槽有裸 bin**（`codex` 起新会话，`codex exec resume <id> -` 是无头形、prompt 走 stdin）与 `openArgs`（`codex resume <id>`，id = rollout 的 `session_meta.session_id`，rollout 尾读采集可得）；**无 `launchArgs`**——weave 起会话与手动 TUI 同一路径（共享 app-server daemon 代跑 hook，2026-10-26 裁决，见 DECISIONS）。
- **web 侧只要项目选中了 harness 就恒弹 `HarnessPicker`**（一枚也展开，不再「1 个直接起」——用户要看见有哪几个、为什么起不了）：起不了的置灰并在行内说明原因（版本偏低带出实际版本与下限，其余为「暂不支持新建交互会话」），行与按钮都挂原生 `title`；只有「一个 harness 都没接入」才把按钮置灰。
- 不落会话行的 harness（`HARNESS_LIFECYCLE[<harness>].sessionMarkers` 为空；今天 claude / codex / antigravity 均非空，无实例）**不等新行**：新建会话的 loading 挂到「新会话行进列表」为止，但这类 harness 永远不会有行到来，等就是白转满 `OPEN_TERMINAL_ALIVE_MS`（30s）⇒ POST 回即收圈。
- **新会话卡片何时出现归 resume 槽**（`ResumeCommandSpec.cardAt`，2026-12-15 裁决）：`launch`（缺省）= 起手即有身份——启动就发会话级 hook（claude）或 `precreate` 预建（codex），真卡片随即进列表；`first-turn` = 首个回合的 hook 才带身份（agy：裸起是空闲态，一个 hook 都不发），**卡片要等首条消息**。类别随项目 harness 行下发（`ProjectHarness.cardAt`，只有声明了的 harness 才带这个键），web 只按它分叉、不认 harness 名。新建按钮的 loading 两类都挂到「这个实例的卡片进列表」为止，等的卡不同：
  - **launch**：POST 回先选中实例，等真行（`webInstanceId` 锚）进列表；绑定落地前右栏是加载态——不摆启动条目、不挂 wvi-* 对话（2026-12-10 裁决，范围仅限这一类）。
  - **first-turn**：**以启动条目为卡片**（未建档实例，`agentInstances` 快照帧经 `startupEntriesOf` 派生，显示名统一「新会话」）。等条目进列表再选中并挂对话，**不自动开终端**——首条消息从它的对话发出（服务端经 `unboundInstanceOf` 认实例 id）。首条消息发出后真行落地（实测约 1s），既有跟移把选中切到真行、条目名下的对话随之卸载；实例在首条消息前退出则条目退场、对话卸载、选中回落默认。**保留期与没发过消息的会话同一档**：实例快照行带 `autoDeleteAt` / `autoDeleteExpired`（实例建档时刻 + 同一档 1 小时窗，`unboundRetentionOf`——与其余会话行同一口径：期限从卡片显示的时刻起算，条目行的 `lastSeenAt` 就是实例建档时刻；到期由服务端判定、随帧翻转，前端不自己计时），到期即不再出条目，卡片上的剩余时间与其余会话读同一个 `autoDeleteAt`；实例本身不动。
  - 条目行只有「进终端」「关闭」两个动作，状态恒「待首条消息」（未建档实例早已起好、只是在等第一条消息——不叫「启动中」，那会让人以为卡住；不摆改名 / 订阅 / 复制 id / 删除）；不进收纳。存活判定与收纳补拉按未筛选的全量条目算，不受 harness 筛选影响。
  - **条目只在状态总线派生一次**（`startupEntries`，`TasksPanel` 不再自己派生）：会话列表、列表计数与项目行徽标读同一份——列表里摆了的卡，项目卡的 harness 计数才数得到（2026-12-15 用户实测：项目卡不显示 agy 数量）。
  - **会话行钉满行宽**：行外层的 Tooltip 包装按内容收缩，内容宽的卡撑满行宽看不出，内容窄的卡（启动条目）会缩成内容宽（2026-12-15 移动端实测）；包装与卡片都钉 `w-full`。
  - **新 SSE 客户端接入时补一帧实例快照**（`agentInstancesSnapshotOf`，与 `launchLive` 同款）：周期刷新器只在值变时推，不补的话刷新页面后条目要等到下一次实例起停才回来。
- **不要求本项目已开终端**——没有就自己开一个（落点由终端后端自决：复用同项目 tab，没有就在活实例里新窗口）。

### 回合开合基线（`turnOpen`）

服务端基线 = `SessionRepository`（`listWithCounts` 计算字段与 `turnOpenOf` 同一判据 `isTurnOpen`）：开轮信号晚于最后一条回合收尾（`turnCloseSql`：close ∪ 起落标记，排除压缩收尾笔）。开轮信号两路——① `UserPromptSubmit`（`HARNESS_LIFECYCLE.open`，事件链的分组头）；② **「回合在跑」的正面信号**（`turnActivitySql` = core `HARNESS_TOOL_EVENTS` ∪ 各 harness 的 `HARNESS_LIFECYCLE.turnStart`）。

- **排队回合补充臂**（工具事件）：claude 宿主对「回合运行中发来的消息」UPS 在**入队时刻**就发、上一回合收尾发 Stop，出队开跑的新回合**不再发第二条 UPS**（2026-10-27 实测 bcdb8017：UPS 02:28:13 → Stop 02:28:27 → 出队回合跑到 02:37:11，九分钟全靠工具事件）⇒ 只认 UPS 会把这九分钟误判「已关」。Notification（idle 提示）/ SubagentStop（away 总结）在收尾后也会来，不算。
- **`turnStart` = 宿主开始干活时自己发出的信号**（2026-12-15 裁决）：`open` 是分组头，未必由宿主即时发出——agy 的 `UserPromptSubmit` 由转录兜底每秒轮询合成，常常早于「首条 prompt 时才发」的 `SessionStart` 到账，而 `SessionStart` 算收尾 ⇒ 只认 `open` 时 agy 每个会话的首个回合整轮被判「已收尾」（卡片显示就绪、停止按钮不可用）。agy 声明 `PreInvocation`（每次 LLM 调用开始都发）；事件链分组仍按 `open`，一个回合里的多次调用不切组。**字段必填**（没有就写空），由编译器逐 harness 催补；开轮信号不得同时是收尾信号（core 表测试把关）。

### 压缩态

信号归 core `HARNESS_COMPACTION`，web 经 `/capabilities` descriptor 的 `compaction` 消费——谁是压缩事件是 harness 知识，server/web 不自拼。

- 表两项：`start` = 压缩开始事件（claude = `PreCompact`，**唯一实时信号**：最新事件是它即压缩中）；`end` + `endSource` = 收尾笔（claude = `SessionStart` 且 `raw.source='compact'`，事件链标记认它）；全 null = 该 harness 无压缩概念（codex 待调研）。
- **只登记 `PreCompact`**，不采 PostCompact 的 bulk 摘要（`compact_summary`）——实时态不需要它。
- 实时态 = web `deriveSessionStatus` 的 `compacting`，**压在回合逻辑之前**（压缩期间宿主一个 hook 事件都不发，走 turnOpen/静默窗会判成 `open`；自带更宽的 10min 超窗兜底，防会话被杀在压缩中永久卡「压缩中」）。
- 会话行状态、对话面板尾标（`生成中…` → `压缩会话中…`）与组头转圈同源；「会话忙」判据单点 = `isSessionBusy`（running ‖ compacting），`countSessionsByHarness` 按它把压缩中计成运行中（项目行不掉成「打开」）。
- 采集面：`PreCompact` 是**可裁剪采集开关**（`hooks.preCompact`，随 weave init 写进项目 settings）→ **存量项目须重跑 `weave init` 才有实时态**；收尾笔 `SessionStart` 早就在采集面里，故事件链那一笔的「压缩会话」tag 对存量会话即时可见。

## §9 SSE 单通道与数据层

dashboard ↔ 服务端只有一条事件流 = `GET /events`（`packages/weave-server/src/daemon/server.ts` 的 `handleSse`），帧形 `data: {type: ...}`——`asset`/`project`/`hook` 是既有域；`push`（后端已算好载荷，前端直写状态）与 `invalidate`（只给 `key`，前端按 key 调既有 fetcher 重拉）是数据域，键表见 `daemon/data-bus.ts` 的 `DataKey`。前端唯一客户端 = `web/src/lib/sse.ts`。

**心跳与判死是一对**：服务端每 25s 写一帧 `{type:'ping'}`（`SSE_HEARTBEAT_MS`），客户端 65s 没见任何帧即关掉重建（`STREAM_SILENT_MS`）。中间的代理 / 移动网络会**静默**掐断空闲流（EventSource 既不报错也不重连），dashboard 会停在旧帧上直到刷新页面。这个判活定时器是「不写定时轮询」的唯一例外，只判活、不取数。

**断流补发归中枢一处**（`daemon/sse-hub.ts` 的 `SseHub`，`weaveRequestHandler` 建一份、两监听共享）：

- 三个源只订阅一次 → 每帧编号 `id: <纪元>-<序号>`（纪元 = 进程随机，认得出「这是重启前的序号」）→ 环形缓冲 1000 帧 → 各连接各写一份。
- 客户端记住最后收到的帧 id，重建连接带 `?since=` 回去补齐（`lib/sse.ts` 的 `lastEventId`——**我们重建的是新 EventSource 对象，浏览器不会替它带 `Last-Event-ID`**；同一个对象上的原生重连才带，服务端两处都认且 **header 优先**——查询串是旧的，认它会把收过的帧重放一遍）。
- 心跳**不带 id**，不挪 offset。
- **补不齐就整页重来**：纪元不同 / 缓冲已滚过去 / 断开期间没人听（最后一个连接走后 60s 摘源，那段帧是真丢了）→ 服务端只发 `{type:'resync'}`、不给半截帧，前端 `location.reload()`（`sessionStorage` 记时刻，10s 内不连刷）——宁可重来一遍，也不留一个悄悄缺帧的界面。
- **中枢不得常驻订阅源**：隐藏刷新器靠 `DataBus.hasSubscribers()` 判有没有人在看，宽限期（`UNWIRE_GRACE_MS`）只为让刷新页面/网络抖动落在同一条流里，一过必须摘。
- 订阅按帧域拆面——`subscribeFrame` 按帧类型、`subscribePush` 按载荷 key、`subscribeHook` 按 kind（支持 `message.` 尾点前缀）、`registerInvalidator` 失效域（一 key 多注册者）——组件不收裸流、不走 window 事件转发（例外 = 页面专属独立流：AI 助手的 fetch-reader 流式是**第二条 SSE 面**（§13），与 B3 终端 WS（§9 末）并列为「单通道」仅有的两个口子）。

**对话窄流（`GET /events/conversation`，独立框架页 /pane-frame 专用）**：同一个 `SseHub`、同一套编号 / 环形缓冲 / `?since=` 补发 / `resync` 文法，只差两点——帧按 `type` 过滤成对话三域（`hook` / `push` / `invalidate`；asset/project 域与 dashboard 快照回调都不给，`skipOnAttach` 跳过 `onAttach` 的分块历史），且不触发三个 refresher 的入连补拍（在途 / 终端 / 更新角标是主窗列表的账）。窗口判定在前端：`lib/sse.ts` 按 `location.pathname` 匹配 `/pane-frame`（route.ts 的固定路由，惰性求值——模块顶层摸 location 会炸 node 测试环境）选窄流 URL（`api.conversationEventsUrl`）——同一窗口生命期内模式不变，两条流共用同一套分发表，不存在双连接。pane 窗口里 `SessionStatusProvider` 的会话清单窄化（`paneSessionId()` 从 window.name 指向的 schema 2 localStorage 记录取 `seedSessionId`，行补丁 `?ids=` 单发；问题清单由对话面板就地拉）——dashboard 全量快照订阅不进弹出窗。

**数据层走 TanStack Query**：`['projects']` 域先行（SSE 帧经 `registerInvalidator`/`subscribeFrame` 桥到 `invalidateQueries`），其余域按同一范式逐个并入、不抢跑；全局缺省 `staleTime: Infinity` + `refetchOnWindowFocus: false` + `retry: false`——刷新只走 SSE 信号，个别查询按需覆写。

**无事件源的数据**（项目终端数（单位 = 可见屏幕，wezterm = tab——与「选哪个终端」弹窗同口径）+ 会话所在可见屏幕、会话存活）由后端隐藏刷新器（形状同 `daemon/terminal-topology-refresher.ts`）只在值变化时推、且只在有 SSE 客户端时才探。

**贴着触发按钮摆的弹层一律用 `components/ui/anchor-popover.tsx` 的 `AnchorPopover`**（项目行的终端弹层与启动进程弹层共用，2026-12-15 用户裁决「不要再各自实现」）：portal 到 body（侧栏的 backdrop-filter 会裁剪 fixed 后代）；落点 = `lib/font-scale.ts` 的 `anchorPos`——左对齐按钮、摆在它下方，下方放不下翻到按钮上方，两头都放不下才夹回视口；尺寸取**挂载后的实测值**（`ResizeObserver` 跟着内容长高变矮重摆）。按估好的常量夹取会把短弹层顶离按钮：启动进程弹层原按 320px 估、实际 149px，靠下的项目行上整个弹层飞到按钮上方 67px（1280×720 实测）。收起手势也在组件里——点外面 / 滚动 / Esc；点在触发按钮上不收（开合切换归按钮自己的 onClick），`paused` 时暂停（弹层里的编辑器 / 确认框自己结算）。

## §10 位置即 URL

唯一实现 = `web/src/lib/route.ts`。

- 三级位置 = `/p/<项目 id>/<卡片>[/<会话 id>]`，全局面 = `/g/<卡片>`，根 `/` 只在启动时被 replace 到当下该在的那一处。
- **URL 是唯一真源**：手势只调 `navigate()`（push，后退/前进走 `popstate`），状态由 App 的一条 effect 从 `parseRoute` 落下，反方向不再回写，卡片内部的视图态（tab/弹窗/滚动）不进 URL。
- 卡片键白名单派生自 `MAIN_CATEGORIES`，未知键回落 `tasks`；项目已不存在（归档/删除的旧链接）replace 到全局。
- 深链刷新不需要服务端改路由：daemon 的 `serveStatic` 已把未知路径回落 `index.html`，且 HTML 导航在认证门豁免内。
- 任务视图的三级选中经 `onSelectSession` 往上报，面板自己点出来的选中会经 URL 回写成同值 prop——按 `appliedSel` 那份账认回声，不重设也不闪高亮。

## §11 web 响应式布局与输入模式

两轴正交：**布局模式**（`mobile | tablet | desktop`）只决定结构（栏数、抽屉/inline、弹窗形态、容量），**交互模式**（`touch | pointer`）只决定输入能力（hover、右键/长按、拖拽、快捷键、tooltip、发送键序、虚拟键帽）。唯一判断入口 = `web/src/lib/ui-mode.ts` 的 `useUiMode()` / `uiMode()`；阈值与常量只在该模块定义，组件不得裸写 `matchMedia` / `window.innerWidth` 判模式。偏好按设备存 `localStorage`（`weave:ui-layout` / `weave:ui-input`），系统设置 → 通用可手动覆盖（自动 / 移动 / 平板 / 桌面；自动 / 触屏 / 键鼠），即时生效、不写服务端 `settings`。

- **自动布局**：窗口尺寸类（Material 3 / Apple size classes 口径）——`width < 600` 或 `height < 480` → mobile；`600 ≤ width < 1024 && height ≥ 480` → tablet；`width ≥ 1024 && height ≥ 480` → desktop。手机横屏因高度 compact 仍 mobile；iPad 竖/横可在 tablet/desktop 间切换。
- **自动交互**：last-input-wins，不设短超时——`pointerdown` 的 `pointerType` 与物理键盘事件（修饰键/导航键/功能键/可辨 `code`，排除 `Unidentified`/`keyCode 229`/组字）切 `pointer`，触摸切 `touch`；无最近输入时按 `any-pointer: fine` / `any-hover: hover` 兜底。移动布局 + 键鼠交互是一等组合，任何交互能力不得绑定布局模式。
- **旋转/分屏**：监听 `resize`、`orientationchange`、`visualViewport.resize`、根元素 `ResizeObserver`，rAF 去抖；布局按窗口尺寸类与容器宽度，不按 orientation 分支（RPG 场景样式除外）。档位变化不卸载核心区域；关闭 transient 弹层、归一化抽屉/活动面板覆盖态、重算弹窗容量（已有 pane 不静默丢弃）、保留草稿/滚动/焦点。

改/新增 web 布局的硬约束：

1. 根 zoom 下继续走百分比高度链（`html/body/#root` 100%），不新写 `dvh`；窄屏需要视口比例时按既有容器高度派生。
2. hover 才可见的操作按钮在无 hover 能力时恒显（`hover-reveal` 媒体类或 `max-lg:opacity-100`）。
3. 拖拽同时注册 `PointerSensor`（位移 5px）与 `TouchSensor`（长按 200ms 容差 8px），按 `pointerType` 分流，不二选一。
4. 固定宽列（列头/数据行）必须同构收缩（同一组 width 工具类），放不下的列折进行内第二行（`basis-full`）或按布局模式隐藏，不做横向滚动。
5. 纵向 flex 堆叠的下区要 `min-h-0` 才能收缩，否则被外层 `overflow-hidden` 裁掉。
6. **右键面触屏给等价手势**：非文本表面统一长按（450ms、位移 >8px 取消，长按生效后抬手补的 click 要吞掉）；**对话面板气泡例外走双击**（同一条气泡、两击间 ≤300ms、位移 >8px 取消），长按留给浏览器原生文本选择。长按只在 `input === 'touch'` 下挂，键鼠模式仍走 `onContextMenu`。
7. **滚动加载**：事件链往底仍一律拉动触发（唯一实现 = `web/src/lib/pull-load.ts`）：贴边本身不加载、贴边后**继续**滚/拖够 120px 才取一页，一拉一页、离开边沿才重新上膛；位移用 `transform: translateY` 让位——**不进布局**，提示条是绝对定位叠层；`overscroll-contain` 管住滚轮/触屏串动。**对话面板往顶** = 滚到距顶 400px 内自动预取更早统一时间线页（`onNearTop`；视口锚恢复不跳动），拉动续翻保留作兜底。
8. **安全区四边**：`env(safe-area-inset-*)` 铺到应用外框（`.app-frame` / `.app-frame-mobile`）、抽屉、弹层（`.overlay-safe`）与浮球；横屏刘海会移到左右。
9. **弹层基元**：`Overlay` / `Dialog` 统一焦点陷阱、初始焦点、关闭恢复、`aria-modal` 与 back-pop；触屏打开搜索/命令面板不自动聚焦输入框（不弹软键盘）。
10. **AI 助手浮球恒贴右下角**（fixed，无让位计算；2026-12-02 裁决），`lib/conv-screen.ts` 的整屏对话标记仅保留置位口。

## §12 dashboard 认证与单端口 HTTPS

### 认证

`daemon/dashboard-auth.ts` 的 `AuthService`——口令材料（scrypt hash / 会话签名密钥 / 本机令牌）落 `<dataDir>/auth.json`（0600），**不进 settings 表**（那是 UI 可读配置面，`GET /settings` 直出）。

凭据三种：

- 密码。
- 无状态签名会话 cookie（`weave_session`，30 天，改密轮换密钥即全失效）。
- 本机令牌 `x-weave-local`（CLI 与 hooks 免密——同机同用户可读 auth.json = 本机即管理员）。

要点：

- 门在 `server.ts` 的 `handleRequest`（`deps.auth` 可注入，**缺省不装 = 开放**，存量测试口径），豁免 `/health`、`/auth/*` 与「HTML 导航 + 真实静态文件」（登录页必须未认证可载）。
- **改密只认本机令牌**（`PUT /auth/password` ← CLI `weave chpass <新密码>`），dashboard 不提供改密操作。
- web 侧 401 一律打回登录页、未登录干脆不建 SSE 连接（唯一认证态 store = `web/src/lib/auth.ts`）。
- 首启随机初始密码写 `<dataDir>/initial-password`，由 CLI 领取一次即刻删除（daemon detached 启动，打印必丢）。
- 监听绑定 = settings `server.bindHost`（默认 `0.0.0.0`，可改回 `127.0.0.1`）；**`DAEMON_HOST`（客户端连哪）与 bindHost（服务端听哪）是两个概念**，不得混用。

### 单端口 HTTPS（HTTP 已下线，2026-11-23 裁决）

daemon 只有**一个网络面**：`server.bindHost` × 单一端口（默认 6420）上的 HTTPS，XMLHttpRequest/SSE/WS 全走它。旧的双监听（HTTP 6420 + 可选 HTTPS `server.tlsPort` 6443）与 `server.tlsPort` 设置项一并退役。

- daemon 证书 = **CA + 叶子两件**（`<dataDir>/local/certs/ca.{key,crt}` + `host.{key,crt}`，selfsigned 纯 JS 无 openssl 依赖）：CA 是长期信任锚（`basicConstraints CA:true` + `keyUsage keyCertSign/cRLSign` + `EKU serverAuth/clientAuth`，10 年）；叶子由 CA 签发（`CA:false` + `EKU serverAuth/clientAuth`，825 天；SAN = 127.0.0.1 + 全部非 internal IPv4 + localhost + hostname），换 IP/临期 7 天内只重签叶子、CA 不变。**分开而不是单件自签**：Claude Code 的 MCP 客户端在默认 CA store（`bundled,system`）下会丢掉「自签即服务器证书」的 `NODE_EXTRA_CA_CERTS` 条目（2026-12-17 实测：单件自签 → `DEPTH_ZERO_SELF_SIGNED_CERT`；CA 签叶子 → 通过）。`ensureDaemonCert` 是唯一签发/复用点（返回 `{ key, cert, ca }`，`cert` = 叶子、`ca` = 信任锚），`createDaemonServer` 是唯一建监听点（两个 daemon 入口接线别各建一份）。
  - **存量单件自签证书启动时自动重签**：CA 件缺失/无效就生成新 CA，叶子无效/换 IP/临期就重签叶子；CA 变了本机指纹标记失效，`installCertTrust` 自动重装一次。
  - **`GET /cert` 免认证下载**：只出 `deps.ownCaPem`（CA 证书本体，公开件；老装配缺省回退 `ownCertPem`），`content-type: application/x-x509-ca-cert` + attachment 文件名 `weave-daemon.crt`、`no-store`；没配证书（老装配）404。私钥 `ca.key` / `host.key` 绝不在这条路上。两处入口 = 登录页链接（`auth.certDownload`）与 `weave dashboard` 打印的局域网 `/cert` 地址（`out.dash.certHint`）。
- **CLI → daemon 也走 HTTPS**：唯一实现 = `weave-cli/src/commands/daemon-fetch.ts`（`node:https`，把上述 `ca.crt` 当 CA 钉住——等价于本机身份校验；旧版单件自签时退回 `host.crt`；daemon 重签后 CLI 自动跟随）；`attach` 的 WS 手写握手改用 `tls.connect`（同一份 CA）。`dashboardUrl` 恒 `https://`。
- **dev:web 也只在 9527 出 HTTPS**：vite 只读复用同一份证书（`host.key` + 叶子 `host.crt`；缺失直接报错并提示先起 `dev:server`，绝不自己签发/建目录；`vite build` 不受影响），`/api` 与 `/terminals/ws` 代理到 `https://127.0.0.1:6420` 且 `secure:false`。
- 证书信任（用户级、无提权，系统授权框只在**首次**出现）：daemon 启动时 `installCertTrust` 装的是 **CA 证书**（`ca.crt`）——先看指纹标记，再按平台探测（win32 `certutil -user -verifystore Root <sha1>` / darwin `security verify-cert -p ssl` / linux `certutil -L -n weave-daemon`），**探测命中就直接跳过安装命令**（安装命令每跑一次都会弹一次系统授权框，「只提示首次」全靠这一步）；未命中才安装（win32 `certutil -user -addstore Root` / darwin `security add-trusted-cert -r trustRoot -p ssl -k login.keychain-db`（用户域，不带 `-d`）/ linux NSS 用户库），成功写指纹标记；失败仅警告不拦启动。平台差异只收在本文件的两张命令表里（`trustProbeFor` / `trustInstallFor`），runner 可注入（测试绝不真跑命令）。**不引跨平台库**：现成库（@stacksjs/tlsx / devcert）都走管理员/root 域（LocalMachine/enterprise Root、系统钥匙串），后台 daemon 每次启动弹 UAC/sudo，且无法导入外部已有证书（2026-11-23 用户裁决走用户级自适配）。pet 窗（WebView2）另有 `ServerCertificateErrorDetected → AlwaysAllow` 兜底。
- **MCP 自调用也是 HTTPS**：内置 MCP 工具把请求转回 daemon 自己的 REST API，唯一出口 = `daemon/mcp/api.ts`，用本机 CA PEM（`deps.ownCaPem` → `McpHttpContext.ca`）当信任锚；装进用户文件的内置 MCP 配置 URL 也恒 `https://127.0.0.1:<port>/…`（`routes/market.ts`、`rpg/provisioning.ts`）。**Node 系宿主不读 OS 信任库** ⇒ daemon 启动时经 `composeExtraCaBundle` 把本机 CA 证书注入 `NODE_EXTRA_CA_CERTS`（用户已设过公司 CA 包时不覆盖、并成 `<certs>/ca-bundle.pem` 组合包再指过去），weave 拉起的会话继承；codex（rustls）不走这条，属已知盲区。
- 访问地址枚举唯一实现 = `daemon/tls.ts` 的 `accessUrls(port)`（恒定 https：localhost + 各局域网 IP；`weave daemon status` / `weave dashboard` 与 `GET /settings` 的 `urls` 同源派生，CLI/web 不自拼）。
- 手机浏览器要系统通知就必须走 https origin——浏览器只在安全上下文（HTTPS/localhost）开放 Notifications API；Android Chromium 还只认 SW 的 `registration.showNotification()`（`web/src/lib/browser-notify.ts` SW 优先、构造器兜底）。
- 全站**唯一** Service Worker = `web/public/sw.js`，三件事：push 弹通知、通知点击聚焦、**预载壳**。预载壳只缓存构建产物（`/assets/` 内容哈希、`/fonts/`、logo）与 shell HTML 一条；`/api/` 与非 GET 一律不拦。HTML 走「网络优先 + 1.8s 超时回落缓存」，dev（`/@vite/client`）与无 `/assets/` 引用的页面不入缓存，故本地开发零影响。旧产物条目不清（升级瞬间老页面还会懒加载老 hash），整档淘汰靠 `SHELL` 常量改名。

## §13 AI 助手

dashboard 右下角浮层，配置齐才显示。走**服务端代理**——web 只发会话历史，`daemon/ai-routes.ts` 按 OpenAI 兼容协议（`POST {baseUrl}/chat/completions`）带 key 转发并把增量转成自家 `{delta}/{done}/{error}` 帧。

- **api key 落 `<dataDir>/ai.json`（0600）**，与 auth.json 同口径——不进 UI 可读的 settings 表，只写不回显（`PUT /settings` 的 `ai.apiKey` 是只写字段，GET/PUT 只回派生布尔 `apiKeySet`）；地址/模型在 settings 表 `ai.baseUrl`/`ai.model`。
- 系统上下文由 `daemon/ai-context.ts` 装配三源（`docs/ARCHITECTURE.md` + `docs/FEATURES.md` + `<dataDir>/market/weave` 下 `SKILL.md`，经 `builtinMarketDir` 定位不硬编码路径）；**docs 找不到即降级只注入技能**（`/ai/status` 的 `docsFound` 供 UI 提示），刻意不做进程内缓存（文件读取毫秒级，不缓存让改文档即时生效）。
- 流式解析全站唯一落点 = `web/src/lib/ai.ts`（`EventSource` 只支持 GET，故用 fetch-reader 手工解帧），别处不得再造一套。
- **流式能力短期记忆**：网关/模型对 `stream:true` 能不能用，试一次就记（键 = 地址#模型，进程内不落库，`STREAM_MEMO_TTL_MS` 24 小时）——记「不行」期间直接走非流式，省掉每次白试的失败往返（LiteLLM 这类网关对 `stream:true` 恒定 500）；**TTL 到期自动忘掉再试一次 = 周期性试探**，试通即转回流式；「流式被拒」与「回 200 但非 SSE（网关无视 stream）」都算「不行」。
- **三源保鲜归 `ai-prompt-auditor` 子 agent**（本仓库**项目级插件** `.weave/plugins/ai-prompt-auditor/`——开发自用，不进内置市场、不对用户分发；该根 daemon 按项目加载、init 把 `manifest.templates` 物化进 `.claude/`，插件模板不受核心组件开关门控；`.weave/.gitignore` 的窄例外 `!plugins/` 让源入库，`ensureNestedGitignore` 只在文件缺席时写、绝不覆写用户改过的 `.gitignore`；`/audit-ai-prompt` 触发）：按事实源逐条对锚代码、产出差异清单并直接改源文件，改完跑 `builtin-market.test.ts` 回归。
- `docs/FEATURES.md` 是 `findDocsDir` 的判据文件（存在性 marker）**不可删**。

## §14 资源管理三层模型

1. **市场副本层**（`<dataDir>/market/<id>/` 导入/移除，LibraryPanel 资源市场侧栏）——移除 = 删副本 + 注销宿主市场（`PluginSurface.removeMarketplace` 按落点反查注册名，best-effort；宿主级联卸载该市场的插件含数据，UI 有破坏性确认），非插件装面副本不级联。
2. **安装/卸载层**（数据目录 → 装到目标位与卸回）——项目 skills/files/MCP、toolkit 包、全局个人 skills 软链、CC 插件包经 `POST /projects/:id/plugins/uninstall`→`PluginSurface.uninstall`，harness 注册表级、与市场源存亡无关。
3. **启用/停用层**——包开关/Switch/settings 落盘。

各层操作互不越级：删市场副本 ≠ 卸载，停用 ≠ 卸载。

- **「请重跑 init」提醒的两个口径**（`GET /projects/:id/updates` 报告同源下发，`install/updates.ts`）：
  1. `needsInit`——会进 git 的 init 生成物（CLAUDE.md、`--hooks` 声明等）内容漂移：git 归类 `manual` 的 outdated 条目存在即 true，同步域不代写。
  2. `initVersionBehind`（2026-11-12 加）——`.weave/config.yaml` 的 `initVersion` 数值落后于当前 weave 版本（`detectInitVersionLag`，无版本戳的极旧 init 也算；没跑过 init 不算）。与内容漂移互补：托管块这类「进 git 且内容只在升级后变」的文件，旧块与新版期望内容相同时漂移检测看不见（版本标记又被 drift 比对刻意剥掉），只有版本号能如实说「这份 init 是老版本写的」。报告同时带 `initVersion` / `weaveVersion`（行文案 `旧 → 新`）。
  两个口径都只提醒不代写：更新列表（顶栏「N 个更新」展开面）各加一行 + 项目卡「立即同步」图标的双色角标（待同步 = 橙脉动、init 落后 = 琥珀常亮，富 tooltip 红字分类计数 + 琥珀警示 + k:v）与「重跑 init」扳手按钮（`initVersionBehind ‖ needsInit` 时才出）；`available === 0` 但版本滞后时主区顶栏胶囊仍出（`app.updateInitLagOnly`），点开就是提醒行。行推送摘要（`ProjectUpdateSummary`，`updates` 帧）带 `initVersionBehind`。**dashboard 触发重跑 init**（2026-11-12 用户裁决路径 B）：`POST /projects/:id/init`（唯一实现 = `daemon/routes/project-init.ts`）spawn 子进程跑 `@weavecode/cli` 的 `bin/cli.js`——**不进程内 import**（CLI 失败路径走 `process.exit(1)`，进程内调用会杀 daemon）；参数从落档回读（`harnesses` / `preset`），没跑过 init 的项目 409（无从读清单），同项目并发闸 409；bin 解析主路径 `import.meta.resolve` + dev 仓布局回落（monorepo workspace 包不进 node_modules）。跑完不 commit，前端刷新 updates 拿真账。
- **skill 更新 = 破坏性整目录覆盖（2026-11-23 实测 + 用户裁决不改）**：`applyUpdate`（scope 含 user）对目标 skill 先 `rm -rf` 再从库源整目录 `cp`——**副本里库源之外的手工文件会被抹掉**（实例：`~/.claude/skills/zj-code-ui-arch-model/engine/` 是从 archify 手工拷的增量，两次被 sync-all 覆盖删除；修复 = 提交进库源 zj-skills 仓，同步即照抄回来）。`custom` 判据只按「`findSkillSource` 找不到该 skill 名」，**不按内容差异放宽**——有源但哈希不同一律判可更新（这是刻意的：手工改过 SKILL.md 的副本仍可被库源拉回）。产品行为维持现状（用户 2026-11-23 裁决选「文档说明」），不弹 diff、不判本地增量 custom；文档口径 = 「同步覆盖会抹库源之外的手工文件，要它活着就提交进库源」。自动清理域（daemon 启动清扫、扫描缓存、上传孤儿回收、`pruneInstallTmp`）都不碰 `~/.claude/skills/`——排查「目录被删」先查接口日志 `sync-all`/`update` 记录（`cache/logs/api`，`origin`+UA 可辨触发方）。
- **更新检测的目录指纹 = 持久化增量清单 + 隔离扫描（2026-12-22 根治）**：`FingerprintCache`（`install/fingerprint.ts`）按 root 归属分库：项目根（传 `projectRoot`）落项目 `.weave/cache/fingerprint-index.sqlite`（`.weave` 缺席/UNC/不可写时回落 `<cache>/fingerprint-projects/<hash>.sqlite`），用户级 skill / 市场库等非项目根落 `<cache>/fingerprint-index.sqlite`（`getFingerprintIndexPath`，cache 档可弃；`PRAGMA user_version` = 树哈希算法版本 `TREE_HASH_VERSION`，不符整库重建），`roots(root, tree_hash, scanned_at)` + `files(root, rel, size, mtime_ns, hash)` 存逐文件 sha256 与 stamp；**树哈希 = sha256(version | 按 rel 排序的 (rel, 文件 sha256))**，`hashSkillDir`/`FingerprintCache.get` 同算法。重新校验只 `readdir` + `stat`，stamp（size + mtime_ns）没变的文件复用旧 hash、不读内容；变化的才重读，删掉消失路径；树哈希从清单重算。`realpath` 规范化做键（junction/软链指向同源目录只算一次）、同 root 并发 get single-flight；daemon 侧 `worker: true` 用独立 worker 线程（self-URL 自举，与 inbox-worker 同模）串行执行扫描，目录遍历同步、文件 stat/read 有界并发 8（不占主线程、不把 13k 任务灌进 libuv 池），`freshMs: 2000` 短窗 + `WatchService` 变更事件 `invalidatePath` 即时失效 + 自身写入路径（`/update`、`/sync-all`、市场导入覆盖、`SyncScheduler`）显式失效。`detectProjectUpdateCounts` 拆出 `detectUserSkillUpdates`（user 级 skill 与项目无关，整轮算一次跨项目复用；`detectSkillUpdates` 仍按 project→user 全量返回）；`ProjectUpdatesRefresher` 运行中被触发改为结束后合并补跑一次（不再直接丢）。`maxMtimeDir`/`hashSkillDir` 的 fs fan-out 也改为有界并发。扫描统计经 `onScan` 回调（boot 只记 ≥1s 或 ≥100 文件重哈希）。实测 `~/.claude/skills/ppt-master`（13,035 文件 / 78.7MB）：冷索引 2.4s（原 28.8s 串行），重启后/暖校验 0.8s（全部 reused，无文件读取）。项目文件索引快照同口径：默认 `.weave/cache/file-index.json`（回落 `<cache>/index/<projectId>.json`），`.weave/cache/` 已纳入 runtime excludes / WatchService 忽略 / 文件索引跳过，归档时随 `.weave/cache` 一并清理。

### 启动生命周期（升级后一次性补齐）

daemon 启动时要做的事（含「升级后启动」的一次性补齐）收口在 `daemon/startup-lifecycle.ts` 的 `runStartupLifecycle`——两个入口（`start.ts` / `dev-entry.ts`）都只调它，后续新增生命周期逻辑加在 `UPGRADE_TASKS`（升级后跑一次）或 `runStartupLifecycle`（每次启动都跑），不再往两个入口各抄一份。

**启动分层（2026-12-19）**：`bootDaemon` 的 `listen` 只等硬前置（配置/路径、开库迁移、TLS、认证、路由/SSE、listen）；业务数据装载/插件在 listen 后经 `daemon/boot-background.ts` 的 `createBackgroundBoot` 先串行跑完（`setImmediate` 让出），其余互不依赖的后台任务（内置仓热更新 / 转录预热 / 架构恢复 / 旁白监视 / 清扫器注册）并发执行、各自起手 yield；首轮会话清扫与 statusline 缓存清扫延后 10s 启动（不在 listen/就绪路径上空转）。就绪态经 `/health` 的 `boot` 字段暴露（`warming|ready|degraded` + 逐任务 `state/ms/error`），任务完成/失败用既有 `dataBus` 失效帧通知前端，不新增轮询；后台任务失败记 `degraded` 不拦核心面；`startBackgroundSweepers` 由后台任务调用。`boot.ts` 只做组合。

**启动期耗时治理（2026-12-23）**：tracker seed 的 `recentBySessions` 改由独立读线程执行（`db/read-worker.ts`，懒启动、自带 `DatabaseSync` 连接，WAL 下并发读，主线程只收解析好的行）；`SessionProbe.warm` 有界并发（4 路）读转录尾部；启动树细化子节点（默认 skill 解析逐包、插件根分组、脚手架分阶段）用于定位异常墙钟；并发后台任务下各任务起手 yield。 **读线程池（2026-12-27）**：`db/read-worker.ts` 扩成懒起只读连接池（`WEAVE_DB_READ_WORKERS`，默认 2、`0` 关；每线程 `readOnly` + `query_only`），服务 tracker seed（`recentBySessions`）、`GET /sessions/:id/hooks`（列表/水位线）与计划/作答回扫（`listBySession`/`latestMetaBySession`/`listByTools`），`:memory:` 与测试直接回落主线程。 **第四轮根因治理（2026-12-27）**：转录派生库 schema v4 增 `source_mtime_ms`；`ensureIngested` 同会话 single-flight + 新鲜度跳过（size+mtime+identity），`ingestTranscriptFile` 传 `SourceExpectation` 做写锁内 CAS 与 generation 冲突重试，`readFacts` 包只读事务并校验 generation；`TranscriptStoreService` 新增单写 `transcript-ingest-worker.ts`（ingest/deleteScope/pruneBefore/pruneOrphans FIFO，projector 经 harness `transcriptProjectorOf` 静态取，主线程读连接只读查询，`:memory:`/`WEAVE_TRANSCRIPT_INGEST_WORKERS=0` 走等价 inline），删除/清理走同一写队列；读池新增 `listWithCountsScoped`（显式 scopeProjects + idleRetentionMs + 只读事务）、`unreadCountsForScoped`、`lastMainEventAtMany`，接入 `/sessions`（批量 lastMain 消 N+1）、未读计数、消息发送判活、联邦 sessions.list、liveness/interrupt/effort/activity 刷新器与 session sweeper/reviver（可选异步行源；`WEAVE_DB_READ_WORKERS=0` 回落）。 **读池收尾（2026-12-27）**：新增 `sessionSignal` job，剩余同步会话读（session-insights 上下文/计划、worktree merge sweeper、消息诊断、分享 turnOpen、`session-open.hasRun`）统一走读池异步，未注入时回落同步；对话时间线在 DOM 层按视口 ±1200px 窗口挂载（`useConvTimelineWindow`，上下 spacer、高度缓存、锚点行强制保留），旁白倒扫 `dedupeNarrationClose` 改线性索引。

**启动日志树（2026-12-22）**：`daemon/boot-tree.ts` 的 `createBootTree` 打印 `--start: 开始` 根，按 `prepare` → `listen` → `background` 生命周期分层缩进，每个子节点带自身耗时与相对启动的累计耗时；启动期间 `console` 输出统一收成 `[weave-log]:` 行，后台任务完结打印 `--ready` / `--degraded` 后恢复 `console`。dev / prod 入口同一实现。

- **每次启动**：`ensureBuiltinMarket`（内置仓落地，先于插件装载与升级任务）→ `hookEvents.backfillPromptHash()`（升级前入库的开轮事件补算正文 hash，fire-and-forget）→ `scaffoldCoordinator` + `syncProjectDirs`（超级代理仓出厂内容按 `factoryStamp` 按需更新，fire-and-forget）。
- **升级后一次性任务（`UPGRADE_TASKS`）**：版本戳记在 settings 表 `lifecycle.appliedVersion` = `<WEAVE_VERSION>|<指纹>`（指纹 = 任务 id 清单 + 默认 skill 清单的 name/targets 的 sha256 前 16 位——开发模式版本号不动时，任务或清单变了也会重跑一次）。首次启动或戳不同才跑；全部成功才前移戳，失败不前移、下次启动重试；内置仓落地失败时跳过升级任务。
- **默认用户级内置 skill**（`DEFAULT_USER_SKILLS`）：`weave-relay` / `weave-launch` / `weave-notify` / `weave-user-guide` 按各自包 `weave.json` 的 `targets` 装进各 harness 的全局 skill 根（claude `~/.claude/skills/`、codex `~/.agents/skills/`、antigravity `~/.gemini/antigravity-cli/skills/`，经 `AssetSurface.globalSkillsRoots` 取）。源 = `<dataDir>/market/weave/plugins/core-skills/<包>/skills/<skill>`（内置仓落地后的落点）。幂等：指向源的活链接不动；副本或悬空链接重铺；缺席才装。其余 weave-*（`weave-orchestration` / `weave-plugin-creator` / `weave-pet-hatcher`）与工作法包仍按需在资源管理启用，不默认装。
- **内置 MCP**：按 E4 收口到内建仓库项目档（`scaffoldCoordinator` / `provisionRole` → `ensureBuiltinMcp`，每次启动补缺键；按 `AssetSurface` 逐 harness 写项目档，用户级 MCP 安装入口不恢复）。七枚服务按受众分面（`audience: superagent | universal`、`roleRepo: boolean`）：超级代理仓拿全量七枚；角色仓拿 `builtinMcpForRole()` 四枚（`weave-sessions` / `weave-projects` / `weave-events` / `weave-notify`）；普通项目默认不写，按需 `POST /projects/:id/mcp/builtin` 安装通用子集（项目档只带 `authorization: Bearer <项目token>`，不落本机令牌，superagent-only 服务拒绝）。**项目档服务器需宿主批准**：Claude Code 对 `.mcp.json` 服务器默认「Pending approval」、未批准完全不连接——`ensureBuiltinMcp` 同时经 `assetSurfaceFor(harness).mcpEnableWrite` 把内置服务写进项目 `.claude/settings.json` 的 `enabledMcpjsonServers`（用户已 enabled/disabled 的不覆盖）；Codex 项目档落 `<project>/.codex/config.toml`（`CODEX_ASSETS.mcpScopes = ['project','user']`）。

### §14a 超级代理项目（上帝 = coordinator 仓升格）

- **唯一实体**：superagent 不是新项目——就是 scaffoldCoordinator 物化的 coordinator 仓，落点 `<data>/superagent/weave/`（`getSuperagentRoot`，2026-11-11 裁决不挂 rpg 域：weave 出厂项目、不是游戏资产）。`projects` 表加 `superagent INTEGER NOT NULL DEFAULT 0`；register 的 `ON CONFLICT(path)` 取 `MAX(superagent, excluded.superagent)` 保位（重跑 init/升格不倒退）。**目录布局（2026-11-13 裁决）**：仓根 teams / playbooks / state + **`agents/`（游戏资产：`agents/roles/` 角色仓根 = `getRpgRolesRoot`、`agents/handbook/` 手法库 = `getRpgHandbookRoot`，存量启动 rename 迁入）+ `projects/`（主项目管理，`syncProjectDirs` 启动对齐：每活跃普通项目一子目录、名字 slug 化、`.project-id` marker 防误搬、改名 rename 同步；**会话产物层 `projects/<项目>/<会话>/` 收各项目历史会话的全局产物**，与编排零冲突——编排记忆出口写各项目自己的记忆文件；档案内容归 superagent 会话维护——COORDINATOR_PERSONA 载明）**。
- **排序与保护**：`list()` = `ORDER BY superagent DESC, sort_order IS NULL, sort_order ASC, registered_at DESC`——超级代理恒第一，手动序块整体让位；`setOrder` 全清与写入都带 `AND superagent = 0`（夹带它的 payload 落空）；`setArchived(id, true)` 先读行、superagent 即 throw（`superagent project cannot be archived`，daemon 路由转 409、web 右键菜单不渲染归档项改提示文案）。**超级代理仓自己的会话只允许前台手动创建**：`/projects/:id/new-session` 对 superagent 项目拒 MCP/联邦（`viaMcp`）与项目 token 调用（409），前台 dashboard 手动新建照常；`new_session` MCP 说明与协调者人设同步。**任务归属解析（唯一实现 = `daemon/task-project.ts` 的 `resolveTaskProject`）**：superagent 仓 `projects/<项目>/**` 下的记录/测试/脚本/产物归 `<项目>` 对应项目（按 `.project-id` marker 或目录名/slug 对回注册项目，不归 superagent 数据仓；对不上报 `record-project-unmatched` 要求确认），超级代理仓其余路径（teams/playbooks/agents/state/仓根文件）归 superagent 自身维护，其余路径按已注册项目根最长前缀归属；出口 = `GET /projects/resolve-task-project?path=` 与 MCP `weave-projects` 的 `resolve_task_project { path }`，`new_session` 可带 `taskPath`（不符即 409 拒建）；dispatch skill 与协调者人设要求派单前先调 `resolve_task_project` 定 targetProjectId。
- **出厂内容按需自动更新（2026-12-15 裁决，推翻 11-13 的「更新不覆盖」）**：落地记录记在**库**里——超级代理项目行 `projects.meta.factoryStamp = { version, fingerprint, appliedAt }`（weave 版本 + 出厂内容指纹 + 落地时刻；不新增表，`setMeta` 浅合并，行上其余 meta 键不动）；仓里的 `.weave/scaffold-version`（`initVersion:`，与 `weave init` 的 `.weave/config.yaml` 同字段）只作仓侧对证。daemon 启动挂钩 `void scaffoldCoordinator(...)`（失败 console.error 不拦）每次都跑，但**出厂文件只在 `needsFactoryApply` 为真时重写**：带 force、库里没有记录（首装）、记录的版本 ≠ 当前 `WEAVE_VERSION`（升级）、记录的指纹 ≠ 当前指纹（出厂内容变了）、仓里的版本戳 ≠ 记录的版本（仓被回退 / 手工删除 / 库是从备份恢复的）。判据唯一实现就是这一个函数，`GET /rpg/coordinator/factory-status`（`factoryStatusOf`，仓根缺省解析与脚手架同一处）与脚手架共用。**指纹**（`computeFactoryFingerprint`，模块加载算一次）= `WEAVE_VERSION`、人设、出厂 skill、七型模板、README、hook-handler 与 settings 生成结果（固定平台投影）、内置 MCP 清单、机器本地忽略表的 sha256——正式包同一版本恒定；开发模式（`tsx watch`）下版本号不动而源码在改，改到任一出厂源指纹就变，重启即落进活仓，不需要额外的强制开关（测试经 `ProvisionDeps.factoryFingerprint` 注入）。**更新范围** = 七型模板（`agents/roles/`，带 `.weave` 标记的用户角色仓整条让位）、MPU 三 skill（`.claude/skills/`）、采集件（hook-handler / statusline / `.claude/settings.json`）、CLAUDE.md、README。**每次启动照跑但不写盘的**：项目注册与升格、`.weave/token`（缺才写）、`.gitignore`（缺行才补）、`.mcp.json`（内容不同才写）、出厂示例编排、手法库备份、`.weave/token` 移出跟踪的检查。用户自建文件永不碰。**失败不留半截**：出厂文件一律原子写（`writeFileAtomic`——同目录临时文件 + rename，rename 失败隔 150ms 重试一拍；仓里的会话不会读到写一半的 settings.json 或采集脚本），逐个兜住失败——任一处写不成，版本戳与库里的记录都不前移，停在待更新，下一次启动接着写；此时返回值带 `factoryOutdated:true`，项目卡出「更新出厂内容」扳手按钮 → `POST /rpg/coordinator/refresh-factory`（`{force:true}` 无条件重写）供手动重试。**并发**：同一仓同时只跑一趟——进程内按仓根单飞（`inflight`），后到的非 force 调用方共用进行中的那一趟的结果，force 排在它后面再跑；版本戳与记录在出厂文件全部写成之后才落。`factory-status` 遇到进行中的更新会等它结束再答，不会先答一拍「待更新」又被推翻。**git 化**（`ensureGitRepo`，win32 无 shell 直 spawn、`windowsHide`）：无 `.git` 时 `git init` + 全量首提交；更新出厂文件后补一笔**只含出厂文件**的提交（路径白名单 `factoryPaths()`，不整树 add）；存量仓若还跟踪着 `.weave/token`，脚手架把它移出版本库并单独落一笔（`git rm --cached` 之后暂存区恰好只有这一条删除才提交，否则还原索引；盘上文件不动）；其余提交归 superagent 会话按 `COORDINATOR_PERSONA` 的「仓库提交纪律」自己做（2026-12-15 裁决），weave 不碰。托管 `.gitignore`（`LOCAL_ONLY_IGNORES`）把机器本地文件挡在版本库外——`.mcp.json`、`.codex/config.toml`、`.weave/token`、`scheduled_tasks.lock`、`__pycache__/`、`*.pyc`、`.playwright-cli/`，只追加缺的行、不覆写用户内容（`ensureGitignore`，首装与 `provisionRole` 共用）。旧库升格路径：存量 hidden:1 行由 `markSuperagent` 翻正（`superagent=1, hidden=0`，幂等）。
- **消费面**：web 项目列表与 `GET /projects`、MCP `list_projects` 回包都带 `superagent`；项目行名称右侧渲染 `superagent` pill（`Badge variant="superagent"`）；RPG 世界排他（`RpgView` 的 `activeProjects` 滤掉 superagent——上帝不占项目房，用户项目房槽位序号不变）。
- **启动挂钩收口在启动生命周期**：`daemon/startup-lifecycle.ts` 的 `runStartupLifecycle`（`start.ts` 与 `dev-entry.ts` 都调它）里挂 `scaffoldCoordinator`——dev 入口不经 `startDaemon`，漏挂即 dev 下永不物化（2026-11-11 实测：16:38 重启的 daemon 无 coordinator 行即此因）；出厂内容更新判据见上。
- **游戏（RPG）域同根**（2026-11-11 第二轮裁决）：角色仓 `getRpgRolesRoot` = `<data>/superagent/weave/roles/`、手法库 `getRpgHandbookRoot` = `<data>/superagent/weave/handbook/`，`<data>/rpg/` 整档退役。出厂七型模板与用户角色仓同层：同名让位由 provisionRole 的 stat 409 挡（新建侧），scaffoldCoordinator 侧见 `.weave` 角色仓标记即整条跳过（不 rm 不写 manifest）。zj 存量角色仓目录 + DB 行 path 随迁移。
- **归档项目永久删除（2026-11-22 裁决，细则见 DECISIONS）**：`DELETE /projects/:id` 仅归档态可删（活跃 409、superagent 恒保护）；`POST /projects/delete-batch` 批量同判据（一票未归档 409 整体拒绝，不删一半）。删除 = 连库行、`.weave/token`、上传件与对话事件一起清（走既有 purge 链）。

## §15 终端落点、可见屏幕与唤出终端

### 可见屏幕 = 落点单位

会话落进已开终端的单位、上限与分块**同为一个「可见屏幕」**（wezterm = 一个 tab；这个单位的定义归各后端——不支持分屏的后端没有「挤在同一块屏里」这回事，不设限、每会话一个窗口/tab）。

上限唯一常量 = `daemon/opener.ts` 的 `MAX_PANES_PER_SCREEN`，三处执行点：

- 几何规则 `planWeztermGrid`（网格长满即 null）。
- 复用挑选 `pickWeztermTab`（满的 tab 跳过 → 全满自然落到新窗口）。
- 定点附加 `runInWeztermAt`（选了满的目标**明确拒绝**，不擅自换地方）。

`AttachTarget.full` 是同一事实下发给前端（选择器照列但置灰，「只有一个直接开」的自动判定只数放得下的）。

### 会话 → 所在屏幕

归后端能力面 `TerminalBackend.locateScreens`（与 `locatePane` 同一份旁路 pane env，纯函数 `sessionScreensFromEnvs`；无枚举能力的后端空表 = 不分组）——`SessionTerminal`（id + 窗口/Tab 号 + 同窗口 tab 数）**id 格式归后端、server/web 不自拼**。

数据面吃既有隐藏刷新（`daemon/terminal-topology-refresher.ts` 快照 = `{counts, terminals}`，帧键 `terminalTopology`）：`GET /sessions` 回上次快照、增量经 push 帧补丁行（web 不自算、不新开探测）；`locateScreens` 走 10s 探活缓存（展示滞后无感），而**投递路径的定位必须实时枚举**（缓存会把消息落进刚关的 pane）。

**Web 终端（headless）会话并入分块**：合并通道 `runtime/terminal-channel.ts` 的 `mergedTerminalChannel.locateScreens` 在外部后端之外并一份合成组——`agent_instances.liveGroupedSessions()`（活 headless 且已首绑会话 → projectId，判据只看 `execution_mode`、harness 无关）按项目合成 `web:<projectId>` 行。合并序是关键：外部账**原样保留**（真定位的分块与显式 null 摘除都是事实——null 是「显式移出分组」的契约值，丢了会让失效会话残留旧分块）；web 组只补**外部 null 或缺席**两处（headless 会话也上报过 pane env、外部屏上定位不到回 null，不能拿它抹掉 web 组），外部真分块永远优先。`views.sessionTerminals` 不因 paneEnvs 空表早退——纯 Web 终端场景也要让 locateScreens 跑到，否则 web 组永远进不了快照。

web 分块唯一实现 = `SessionList` 的 `groupByTerminal`（同屏会话聚成一块，块位 = 首成员位置、块内保持活动序；**块里只有一个会话也照样立块头**——块头答的是「这块屏在哪」，与会话数无关；反查不到的行不分组、原位留在块外）。

### 三处「开终端类」按钮的 loading 同口径

一律挂到「已进入」才收圈（会话行等该会话转绿 / 项目行等该项目终端角标上涨 / 表头「新建会话」等新会话行落进列表），闸唯一实现 = `web/src/lib/await-gate.ts`（数据一变 `poke` 一次、命中或超时放行，**不轮询、不订阅**；`fb.run` 的 loading 在途吞连点靠它撑住），超时兜底不可撤（判据探不到时宁可提前收圈）。不要再写「POST 一返回就收圈」的按钮。

### 项目行「唤出终端」= 卡片弹层

`POST /projects/:id/focus-terminal`。项目行的终端钮不再直接开窗——弹层列本项目已开的终端（`GET /projects/:id/terminals` 的卡片，点一张 = 切到前台）＋末尾常驻一枚「+」照旧开新终端，没有终端时只剩「+」；列表空而角标非零 = 该 preset 不能枚举已开窗口，如实说一句，不装作没有。

- 唤出能力归后端（`TerminalBackend.focusTarget(dir, targetId)`，id 取自同一份卡片数据），无通道的 preset 走基类明确拒绝（409），调用方不判 preset、web 不认终端名。
- **Windows 上抬窗口的唯一抓手 = HWND**，而终端 CLI 都不给窗口号（`wezterm cli activate-pane` 只切 mux 内部焦点、既不抬窗口也不解最小化；`set-tab-title`/`set-window-title` 不落 OS 标题；wt 只有 stdin 通道）⇒ 按「**OS 窗口标题 = 该窗口某个 pane 的标题**」认窗：
  1. 先按进程收窄（wezterm = GUI pid，一个进程多个窗口；wt = pane pid 往上的祖先里找 `WindowsTerminal.exe`，一窗一进程）。
  2. 再按标题消歧——**比较前先归一**（剥 spinner 字与 `[活动 tab/总数]` 前缀），**唯一命中才抬，歧义如实报错不猜**。
  3. 抬 = `ShowWindow(SW_RESTORE)` + 接前台线程与目标线程的输入队列后 `SetForegroundWindow`（Windows 前台锁会吞掉裸调用）。
- 这层抬窗只有 Windows 有；其他平台的 wezterm 到 `activate-pane` 为止（那边未实机验证），其余后端诚实不支持。

### B3 终端流（`/terminals/ws`）

`runtime/terminal/ws-endpoint.ts` 独立 upgrade 监听（不进 HTTP 门，自带 token 判）：`/terminals/ws?instance=…&token=…` 双向字节流——上行 `input`/`resize` 注入、下行 `output`/`attached` 帧经 Gateway ring（重连带 `lastSequence` 补放）。前端客户端唯一实现 = `web/src/lib/terminal.ts`；它是「SSE 单通道」唯一的 WS 例外（§9）。

### Runtime Host 的 Windows PTY 与自愈面

- **PTY 后端**：Windows 一律用 node-pty 包内的 `conpty.dll`（`useConptyDll: true`）——系统 ConPTY 的 `ClosePseudoConsole` 在主线程同步等待客户端退出/输出排空，有输出回压时永久死锁（`ClosePseudoConsole` 等排空、JS 事件循环却被它自己阻塞、`_outSocket` 无人消费）。包内版关闭不阻塞、直接终止 shell 树，也不 fork `conpty_console_list_agent`。POSIX 走原有路径。
- **Primary DA 兜底**：包内 ConPTY 初始化会向终端发 `ESC[c` 问能力并等答复（无终端应答会白等 ~3.5s 才起子进程）。`InstanceManager` 见 DA 查询后留 150ms 窗口，期间无客户端输入 DA 答复就由宿主代答 `ESC[?1;2c`（与 xterm.js 同款）；客户端已答则清定时器不重复。
- **kill 语义**：`InstanceManager.kill/killAll` 对带 Job 的实例也执行 `pty.kill()`（Job 只杀进程树、伪控制台句柄仍要关）；退出时清掉该实例的 DA 定时器。
- **自愈**：Host 主线程由 worker 线程看门狗心跳守护（单调时钟 `performance.now()`；30s 无 ping 写 `runtime-host.log` 后 `SIGKILL` 自退，daemon 由断线重连/下次操作重拉）；worker 自身 tick 间隔 >5s 视为整机冻结/休眠（如 WSL 全核编译、换页）——重置心跳不误杀，只有 worker 节拍正常而主线程持续无响应才算死锁。**内存压力回收**（`hooks/session-memory-pressure.ts`）：低水位下按 `lastSeenAt` LRU 只关闲置会话实例（`killInstance` / 外部窗 `closePane`，绝不停止或重启 Runtime Host）；活跃保护 = 超级代理项目会话（`projectSuperagent`）、回合开着、运行中活动、待答问题、运行中派发、cron/durable 任务、Web 终端有客户端附着（`TerminalGateway.hasClients`）、对话页在场心跳（`/sessions/:id/active`，5 分钟 TTL）、`minIdleMs` 空闲窗；临杀前再核一次活跃态，关闭失败按 5m→10m→20m→30m 退避且退避期让位给下一个候选。daemon 侧 `stopHost/shutdownHost` 在 graceful 请求后无条件走 `killStaleHostProcess`（扫命令行 `host-entry`+dataDir→请求 graceful→给 3s 退场→仍在才清），`ensureHost` 在 pipe 在位但 connect 连续超时（重试耗尽）时清僵尸重拉一次。
- **沙箱数值注意**：sandbox 的 Job 只做资源限制，不是这条 PTY 生命周期的一部分。

## §16 数据目录三档与搬迁

`<dataDir>`（Windows = `%APPDATA%\weave`）下按**能不能迁移**分三档，路径全部只从 `db/paths.ts` 取（`dataRoots()` 是唯一分档口径，下面每个 getter 都落定在一档里）：

| 档 | 内容 | 迁移 |
| --- | --- | --- |
| `data/` | `weave.db`（含 `-wal`/`-shm`/`weave.db.bak-*`）、`market/`（资源市场副本）、`uploads/`（对话图片）、`plugins/`（已装插件内容）、`runtime-host.json`（Host IPC 端点与进程账，§15） | 带走 |
| `local/` | `auth.json`（dashboard 口令）、`ai.json`（AI key）、`push.json`（VAPID）、`certs/`、`initial-password`、`weave-autostart.vbs` | 不迁移：换机器 = 重设口令、重填 key、重签证书、重开自启 |
| `cache/` | `index/`、`logs/`（含 `logs/api`）、`statusline/`、`hooks/`、`tmp/`、`daemon.json`、`backups/`、`metrics-history.json`（仪表盘速率快照，§18） | 不迁移；另 `~/.weave/statusline.json`（statusline 用户开关，家目录、不入三档） |

`libraries.path` 的相对基就是 `data/`（`market/<id>` 这类 posix 相对路径），所以市场副本从 `<dataDir>/market` 搬到 `<dataDir>/data/market` **不需要改任何一行库记录**。

### 一次性搬迁（`db/layout.ts`）

旧版顶层散放 → 三档，`ensureDataLayout()` 在 daemon 启动（`startDaemon` 第一句）与 `weave doctor` 开头各跑一次：

- **只 rename、从不删除**：目标已存在就记 `kept` 跳过（旧文件留着供人核对）；rename 失败（被活进程开着 / 权限）同样跳过，下次启动再来一遍。幂等，搬完源就不在。
- **活 daemon 占着数据目录时整个不动**（`liveDaemonPid` 看 `<cache>/daemon.json` 与 `<root>/daemon.json` 的 pid，`process.kill(pid,0)` 探活）：搬走库与流水文件会把运行中的 daemon 拆散。
- **`hooks/` 与 `statusline/` 搬完要在旧位置留目录链接**（win32 junction、其余 symlink）：往这两个目录写的是 `weave init` 生成到项目里的脚本（hook 采集脚本、statusline helper），落点写死在生成那一刻——包里改了路径，存量脚本仍往老位置写，事件就进了没人读的目录。留链接后老脚本照旧写进 `cache/`；下次 `weave init` 换成新脚本后链接只是个空壳。**故改布局后存量项目须重跑 `weave init`**（重装包不修）。
- 两个位置都有同名目录（搬完脚本又写了一次）→ 先**合并**（同名文件不覆盖）再补链接，别干看着丢事。

### 搬迁后自带绝对路径的两类存量

`data/` 整档走 rename，但**里面存着绝对路径的缓存与外部注册不会自己跟着改**：

- **旁挂扫描缓存** `<data>/market/.weave-scans/<库名>/scans.json`：`skills[].dirPath` / `files[].filePath` / `mcp[].sourcePath` 都是扫描当时的绝对路径。搬迁后库路径变了而缓存还在，命中就拿到旧路径，同步时 `cp` 源不存在 → `400 ENOENT ... lstat '<旧路径>'`。故 `scans.json` 记一个 `root`，读侧 `root !== libPath` 整份作废重扫（`install/scan-cache.ts`）——缓存里的绝对路径只有在根没动过时才可信。
- **宿主侧市场注册**（`~/.claude/plugins/known_marketplaces.json`、`~/.claude/settings.json` 的 `extraKnownMarketplaces`）：装市场包时由 `claude plugin marketplace add <数据目录内市场目录>` 写入，路径是写死的绝对路径。搬迁后这些注册指向已不存在的旧位置（宿主启动时报市场加载失败），**须重新 `marketplace add` 或把路径改到 `<dataDir>/data/market/<id>`**；weave 不再自动改写宿主的配置文件。

## §17 配置面（资源管理 · 接管 harness 配置文件）

第 13 个能力槽 `config`：`HarnessDriver.config?: ConfigSurface`。词表（文件落点 / 键形 / 托管键 / 模型接口文法）全归 harness，两个实现 = `weave-harness/src/claude/config.ts`（`CLAUDE_CONFIG`，JSON）与 `weave-harness/src/codex/config.ts`（`CODEX_CONFIG`，TOML）；server 只做「取档 → 读改写 → 快照与漂移」的装配，web 只渲染。无此槽的 harness → `GET /harness-config/catalog` 回 `supported:false`，前端渲染占位、不写 harness 名白名单（能力清单由 `GET /capabilities` 的 `config` 行给）。

**活文件的表示格式归 harness**：`ConfigSurface.rawFormat`（`'json' | 'toml'`）+ `parseRaw` / `serializeRaw`——原始视图的编辑语言、快照与漂移 diff 的两侧文本、catalog 响应都按它走；server 不写 `JSON.parse` 硬编码。

### claude 的四档文件（`ConfigSurface.files(ctx)`）

| id | 落点 | 文档 Scope | 快照 |
| --- | --- | --- | --- |
| `user` | `~/.claude/settings.json` | `user` | 有 |
| `project` | `<project>/.claude/settings.json` | `project` | 无 |
| `projectLocal` | `<project>/.claude/settings.local.json` | `local` | 无 |
| `global` | `~/.claude.json` | `global` | 有 |

项目路径由 server 按 `projectId` 查库得出，**绝不接受前端传路径**。`project*` 两份不含快照（`files[].profiles:false`）：它们是项目级、随项目走，快照只对「本机全局语境」有意义。

### codex 的两档文件与 TOML 语义

| id | 落点 | 快照 |
| --- | --- | --- |
| `user` | `~/.codex/config.toml`（`CODEX_HOME` 缺省 `~/.codex`） | 有 |
| `project` | `<project>/.codex/config.toml` | 无 |

- **分层合并是 codex 自己的事**（PackagedDefaults < MDM < System < EnterpriseManaged < User < Project < SessionFlags，递归表合并、标量/数组整体替换）——weave 只编辑单档文件，不模拟合并；但 **project 档的词表剥掉 codex loader 的 `PROJECT_LOCAL_CONFIG_DENYLIST` 12 键**（`model_providers` / `profiles` / `notify` / `otel` 等，project 层写了也被无视，生成器标 `scope:'user'`）。
- **信任闸**：project `.codex/config.toml` 只在目录被 codex 信任（`[projects."<path>"] trust_level`）时生效——weave 如实展示文件内容，信任与否是用户在 codex 里点的事。
- **TOML 写入保格式**（`codex/toml.ts`）：行级增量编辑（注释/键序/无关节原样），`setTomlValueInText` / `removeTomlValueInText` 走点号路径；inline 父表（`tui = {…}`）深层写入时提升为 section 挪到 EOF（原位插头会吞父节余键）；损坏 TOML 拒读写（`CodexTomlCorruptError`）。`serializeRaw`（整份重建）只用于 raw 视图整写与快照回放。
- **托管判据 v1 从宽**：weave 的 MCP 安装（`[mcp_servers.weave]`）与插件启停（`[plugins."<key>"] enabled`）和用户在 codex 里手编同一张表是**两扇门写同一个值**，不上锁（`managedEntries` 恒空）；只把 `mcp_servers.weave` 标出来提示来源。
- **models()**：codex 无可匿名调的 HTTP 模型接口；`model_catalog_json` 指向的本地 JSON（codex-rs `ModelsResponse`，取 `slug` / `display_name`）是自定义 provider 唯一可靠词表源，没配就诚实回空。

### 词表 = 官方文档/schema 的生成物

- claude：`settings-reference.md`（设置键）+ `env-vars.md`（环境变量）→ `scripts/gen-claude-catalog.mjs` → `settings-catalog.generated.ts`（307 键 / 17 组 / 391 env）。重生成 `pnpm gen:catalog`（`--from <目录>` 走已下载的 md）。
- codex：codex-rs 同仓提交的 `core/config.schema.json` → `scripts/gen-codex-catalog.mjs` → `config-catalog.generated.ts`（426 键 / 17 组）。重生成 `pnpm gen:codex-catalog`（`--from <codex-rs 目录>`）。枚举/说明/默认值是 schema 英文原文；`tui.keymap`（171 叶键位表）与 `notice`（宿主状态记账）整键折叠；固定属性与 map 并存的键（`agents` / `apps` / `plugins`）两面都出（父键标 map + 固定属性照常递归）。

运行期**不联网**；说明文案是官方英文原文（截断、剥链接），不翻译——翻错了比英文原文更难核。

- 键 = **点号路径**（`sandbox.filesystem.allowWrite`），嵌套结构天然在路径里；`README` 表格里的 `Fields for <key>` 解析成子键。
- 档位可见性：`global` 档只给 `scope === 'global'` 的键、且不给 env 表；其余档 = `any` + 本档专属。**`read()` 同口径投影**——档外的键既不展示也不写回。
- 类型不是猜的：`Boolean` / 枚举（文档 `one of` 或列举的引号值 → `options`）各自的控件由 `options` 有无决定；类型串太长的按分号截断并标 `…`。

### 值形状：`shape` / `fields` / `valueType`

标量之外的值要能**逐字段/逐项**编辑，靠 `ConfigKeySpec` 上这四个字段答「值长什么样」（都从文档的 Type 从句派生，不是手写）：

| 字段 | 答什么 |
| --- | --- |
| `shape: 'map'` | 键名由用户起（模型名、插件 ID）→ 拼不成点号路径的子键，web 用「一行一键」编辑器 |
| `shape: 'array'` | 有序列表，**一律标出**（连标量数组也是：weave 的托管条目锁在行上，整段文本域做不到按行只读） |
| `fields[]` | 值（map）/ 元素（array）是对象时有哪些字段，各带自己的 `type` / `options` |
| `valueType` + `valueOptions` | 没有 `fields` 时值（map）/ 元素（array）是标量：类型与枚举 |

解析上的两个坑（都踩过）：

- **`options` 不再是万金油**。Type 从句里的项目符号两种都长一样（`* \`x\`: …`），带引号的是**取值**、不带引号的是**字段名**；全塞进 `options` 会让 `modelSettings` 这类对象键出成一个下拉框。现在分开：字段进 `fields`，取值进该字段的 `options` 或 `valueOptions`。
- **map 的「to」之前说的是键**（`object mapping <model name> to an object with …`），只解析「to」之后的从句，否则键名（`plugin-name@marketplace-name`）会被当成字段。

文档只在从句里写「with `a`, `b`, and `c` arrays of prose rules」的对象键（`autoMode`、`spinnerVerbs`），生成器补出子键、类型取共用那句。散文化的数组元素（`modelPicker.options` 等 8 个键）与 `modelPricing.overrides` 落**覆盖表** `weave-harness/src/claude/config-shapes.ts`（按点号路径索引，harness 知识、不进生成物）；`config.test.ts` 兜住「文档改名后覆盖表静默失效」与「数组类键缺 `fields`」。

### 托管判据：weave 真写进去的那一部分

两个面，粒度不同：

- `managedKeys(values)` 答**整个键**是 weave 的：`['$comment','hooks','env.WEAVE_ENABLED']` + `statusLine`（仅当命令指向 weave，判据 = `statusLineIsWeave`）。web 渲染成 `<Lock/>` + 「weave 托管」并指向对应面板。
- `managedEntries(values)` 答**行级**托管，只报值里真在的：`permissions.allow` / `permissions.deny` 里 `weave init` 加的那 6 条（常量 = `settings-gen.ts` 的 `WEAVE_PERMISSIONS_ALLOW` / `_DENY`，与 init/uninit 同一来源）；`enabledPlugins` 里以 `@weave` 结尾的键（weave 只写自己市场的插件，`figma@claude-plugins-official` 这类用户装的不是 weave 的）。web 把这几行标只读，同一容器里用户自己的行照常增删。

**`permissions` / `enabledPlugins` 不整键托管**：以前按「顶层键存在」判（`MANAGED_PATHS` 含它们），结果一条 weave 规则都没有的文件也被整块锁死，连 `defaultMode`（`bypassPermissions` 就是它的取值）都改不了、用户从官方市场装的插件也动不了。判据必须是内容而不是键在不在。

**为什么托管**：这些是 `weave init` / 状态栏 / 插件面写进去的，表单删了会被下一次 init 合并加回来，用户看到「改了又变回来」。逃生口是原始文件视图，那里照写不误。

### 写盘语义

`write(file, ctx, values)`：读**原文** → 只替换「该档词表可见的顶层键」→ tmp+rename 原子写、2 空格 + 尾换行。未知键与没动过的键**保持原位**（就着原对象改、新键追加在末尾）——改成「先收集未知键再拼回去」会让整份文件的键序翻个面，`settings.json` 进版本库的项目每次写都多一大片假 diff。`deletes` 靠 `applyUpdates` 的 `remove:true`（深路径删），危险段（`__proto__` / `constructor` / `prototype` / 空段）一律拒。`global` 档因此只碰文档列出的键，`projects` / `oauthAccount` 等宿主自己的键原样留着。读上限 2MB；文件不存在 = `{}`；非法 JSON 直接抛（**不覆盖**）。

- 原始视图（`PUT /harness-config/raw`）先 `surface.parseRaw`（格式归 harness）再走同一个 `write`，所以「原始文件里删掉一个键」只在词表内键上生效，未知键不会被顺手清掉。
- 每次写前 `pushBackup`（`backups/<file>-<ts>.json`，留最近 20 份），`restoreBackup` 反向写回；`acceptDrift` 覆盖存档前也把**原基线** pushBackup 一份（误点后能从备份找回）。

### 草稿中心制（web 交互模型）

**一份草稿，一个写盘口**：树编辑与原始编辑改的都是同一份表单草稿（`draft`，临时、不落盘），顶部「保存」是唯一写文件的动作（`PUT /harness-config/values` 收**整份** values，不再收稀疏 updates）。raw 视图进入时从草稿序列化、切回树时落回草稿、保存 = 落草稿 + 写盘——两个视图是同一份内容的两种投影。`dirty` = 草稿 ≠ `view.values`（文本级比对），保存/还原按钮与「有未保存的改动」徽标都按它解锁。

**配置库区（`ConfigVault`）在编辑区上方**：手动配置 + 自动备份两个 tab、一块区域。每一项都能「对比」——**恒为「当前表单 vs 目标」**（`compare` 动作回目标原文：profile=快照 / backup=备份 / live=磁盘），对比弹窗里「应用到表单」= 目标 → 草稿（之后点保存才写盘）；配置条目另有「存入」（`create`/`save` 收表单值，只写快照不碰文件）。**覆盖与恢复都落在对比页、都只改草稿**——写盘永远只有「保存」一个口。

### 快照 / 漂移 / 切换

落点 `<local>/harness-config/<harness>/`（`getHarnessConfigDir()`）：`profiles.json`（`{ file: { activeId, profiles[] } }`）+ `<file>-<id>.json`（整份快照）+ `backups/`。放 `local/` 是因为**快照里可能带 API key**：本机专属、不进 settings 表、不随迁移带走。存储键 = `profileKeyOf(file, projectId)`：user/global 全机共享原样，project/projectLocal 带 `@p<projectId>` 后缀按项目隔离（`project@p3-_lastseen.json`）——否则所有项目共享同一份基线与备份命名空间，A 项目的基线会被 B 项目的 restoreBaseline 写进 B 的文件。旧的无后缀 `project-*.json` 是隔离前的混合数据，休眠不迁移（各项目首次打开重建自己的基线）。

- **漂移基线**：活跃快照优先；没有活跃快照的档位（project/projectLocal、还没建快照的 user/global）落 `_lastseen` 自动基线——首次查看立基线、写入口恒同步（`syncBaseline`），否则这些档位的外部改动永远判不出漂移。漂移判据 = 基线 vs 活文件。
- **漂移只来自外部改文件**：本面板的写入口（values / raw / 切换 / 恢复）每次都把结果同步进基线，故 `liveText !== activeText` 必然意味着有人在外面改了文件。打开面板即比，横幅给**双向出口**：「看差异」（accept = `acceptDrift`，采纳外部改动进存档）与「用库覆盖文件」（`restoreBaseline` 两拍，把基线写回文件恢复到差异之前）——两个方向都先弹 diff。
- **覆盖类动作都是两拍**：`activate` / `restoreBackup` / `restoreBaseline` 不带 `confirm` → 只回 `{ requiresConfirm, liveText, …Text }`，web 弹 `DiffDialog` 交用户确认；带 `confirm:true` 才备份 + 覆盖（+ `setActive`）。**不先弹 diff 就覆盖等于偷偷改宿主配置**。
- diff 是自写的行级 LCS（`web/src/lib/text-diff.ts`，`MAX_LINES` 超限退化成整段替换），不引依赖；比对文本 = `surface.serializeRaw(values)`（格式归 harness），两侧同口径才不会满屏假差异。

### 拉模型列表

`POST /harness-config/models`：**自定义网关**走 `ConfigSurface.models`（harness 面），传 `baseUrl`/`modelsUrl`/`wireFormat`/凭据；通用协议拉取收口在 `weave-harness/src/shared/model-fetch.ts`（对齐 cc-switch `fetch_models`）：按 harness 声明的 `ConfigGatewayWireFormat.apiFormat` 选鉴权头（`anthropic-messages` = `x-api-key` + `anthropic-version`、`google-generative-ai` = `x-goog-api-key`、缺省 OpenAI = `Authorization: Bearer`）；URL 候选 = `modelsUrl` 精确覆写优先，否则按 baseUrl 尾版本段拼 `/models`、否则 `/v1/models`，命中已知兼容后缀（`/anthropic`、`/api/anthropic`、`/apps/anthropic`、`/coding`、`/claude` 等）再剥后缀补 `/v1/models` 与 `/models`；404/405 继续下一候选，其余非 2xx 立即报错（响应体截断 512 并脱敏 key）；解析 `data[]`（兼容 `supported_endpoint_types` 过滤图片/视频/向量/重排模型）与 `models[]`（`slug`/`id`/`name` 去 `models/` 前缀，`modelsUrl` 之外的 Google 用 `/v1beta/models?pageSize=1000`）；claude 额外保留 `limit`（`test`=1 / `list`=1000）并支持 `ANTHROPIC_API_KEY`（x-api-key）与 `ANTHROPIC_AUTH_TOKEN`（Bearer）整组取用继承规则。**官方登录**走可选抽象面 `OfficialModelsSurface`（`ConfigSurface.officialModels.list`）：claude 用本机 OAuth token / `CLAUDE_CODE_OAUTH_TOKEN` 请求 Anthropic `/v1/models`；codex 用 `~/.codex/auth.json` OAuth token 请求 `chatgpt.com/backend-api/codex/models?client_version=...`（支持 data/models/items/array/map 响应，失败或无登录回落 `models_cache.json`，过滤 `visibility:hide`；API key 形态走 OpenAI `/v1/models`）；agy 无 key 时执行 `agy models`（返回显示名作 id，对齐 cc-switch）。setup-steps 的 auth 段下发 `canFetchOfficialModels` 能力位，web 只按能力位渲染官方模型拉取按钮，不认 harness 名。响应只回 `{ models, baseUrl, credential }`——**key 永不回显**；`credential` 答「凭据验没验过」：`ok` = 网关真应答了 / 官方面成功、`set` = 有凭据但没验（清单按本地配置列出）、`none` = 无凭据。拉到的候选发布到 web 共享缓存（按 harness localStorage + TanStack Query），配置树 `model` 键下拉同时合并当前激活网关档案的模型清单（`useConfigModelCandidates`），不新增 API。

### 网关档案多模型清单（2026-12-08）

具名网关档案（`gateways.json`，§17 快照同目录）从「单绑定模型」升级为「**多模型清单**」（对齐 cc-switch 供应商档案的整组切换）：

- **中立形状归面**（`driver.ts` 的 `ConfigGatewayModel {id, name?, tier?}`）：`GatewayEntry.models` 只存清单，键形投影归各 harness 的 gateway 子面——`ConfigGatewaySurface.apply` 新收 `models?` 与 `sideViews?`（side 档现值，面按 `sideFiles` 静态声明、server 预读，保持 apply 纯函数）。`model` 字段降级为派生缓存（models 里 `tier:'default'` 那条），`gateways.ts` 的 `readStore` 归一化兜住存量旧格式（只有 model → 派生单条 default 清单）。
- **三形态词表随步②下发**（web 逐面渲染、零 harness 名）：槽位制 `modelSlots`（claude 五档 `ANTHROPIC_MODEL` + 四个 `ANTHROPIC_DEFAULT_*_MODEL` 别名键——**整组替换**，未填槽 = 删键，残留的旧档位键会指向别家网关；claude `reset` 同步补删五个别名键——存量缺口）、逐项制 `modelFields`、单值制 `singleModelField`（codex 无多模型键组，清单只作候选，激活写一个 `model` 键）。单值制之外，模型/网关写盘键形对齐 cc-switch（2026-12-31）：codex 用 `[model_providers.custom]`（旧 `weave-gateway` 迁移删除）+ `model_provider = "custom"`、官方则删 `model_provider` 并清顶层 provider 键（`model_catalog_json`/`model_reasoning_effort` 等）、行级 TOML 编辑保注释与用户表（`mcp_servers`/`projects`/`plugins`）；agy 写 `config.json` 的 `gateway.{enabled,url,apiKey,wireProtocol,customHeaders}` + `models.{defaultModelId,list}`，官方整块清掉，不再写 settings `customModels`、只撤旧 `modelProvider`；`agyGatewayModelOf` 取 `models.defaultModelId` 优先（legacy `gateway.defaultModel`/`customModels` 兜底），headless 路径同带 `launchEnv` 与 `--model`。`[1m]` 上下文组后缀是 web 侧值变换（`splitModelValue`/`joinModelValue`），server/harness 不感知。
- **写前预览**：`POST /harness-config/gateway action=preview`（档案 id 或表单草稿二选一）→ `computeApply` dry-run（apply 纯计算不落盘不走备份链）→ `{sections: [{file, before, after}]}`（serializeRaw 同口径、before===after 的段剔除）；web `DiffDialog` 加 `sections` 多档逐段（单段形态与原 before/after 一致，既有调用零改动）。「保存并激活」与档案行激活两段式（preview → 确认才落盘）；「仅保存」不预览。
- **档案编辑器按「有没有改动」启停**（2026-12-15 用户裁决）：草稿相对档案存值有改动（`gatewayDraftDirty`——地址 / Key / 线格式 / 模型清单逐项比，展示名与档位的空值等同缺省）时「保存档案」「保存并激活」才可点，并多出一枚「重置」回到档案存值（测试结果随之作废、候选按存值重拉）；没改动时两枚保存置灰、不摆重置。新建档案没有存值可比，不套用。「测试连通」的结果只报连通与否；「拉取模型列表」的结果带拉到的模型数（清单进候选下拉）。
- **步②③合并（2026-12-08 用户裁决「步②已含步③内容，直接移除第三步」）**：setup-steps 改三步（install / authGateway / general），独立 models 步整段退役——模型配置全在步②网关表单内（三分区按流程排序：① 网关连接 → ② 模型清单 → ③ 保存；测连通即拉候选，候选进三形态编辑器的 Combobox 下拉，creatable 候选外值手输两用）。步③原「档案清单优先」派生（`gatewayId`/`gatewayModels`/`source`）与 web `ModelActions` 随之退役；`action=selectModel` 保留（改默认位的通道仍在）。每步底部带上一步/下一步按钮。authGateway 与 general 之间另有可选「默认权限」步（`permissions` 标 `optional: true`）；今天三家均实现 `permissions`，实际恒出四步。

### 默认权限子面（2026-12-08）

配置页向导在 authGateway 与 general 之间派生**可选**「默认权限」步（`ConfigPermissionsSurface`，面缺席 = 步不出——可选增强，不是 unsupported）：

- **键形归面**（照 gateway 子面模式）：`{file, modes, recommended, current, apply, reset}`——档位 = 键值组合，`apply` 是纯函数投影（现值 + mode → 整档新值），server/web 零键形。三家：claude = `permissions.defaultMode`（bypassPermissions 档附带 `skipDangerousModePermissionPrompt: true`，其他档不动该键）；codex = `approval_policy` × `sandbox_mode` 键值对档位（PERMISSION_PAIRS 表，对齐 Codex 自带 preset：fullAccess = never + danger-full-access、sandboxedAuto = on-request + workspace-write、readOnly = on-request + read-only，`current` 双键联合判）；agy = `toolPermission` 单键（`--settings` 实测枚举 always-proceed/request-review/strict/proceed-in-sandbox，收进 USER_KEYS 词表防 write 过滤丢失；CLI 旗标 `--dangerously-skip-permissions` 是会话级，持久化键只有这一个）。
- **写入** = `POST /harness-config/permissions`（mode 过 modes 词表白名单、action:reset 清本面写过的键）——两拍确认（confirm !== true 只回 before/after 文本，web 弹 DiffDialog），落盘走 `pushBackup → surface.write → syncBaseline` 既有备份基线链，恒用户级档。
- **web** = PermissionForm：档位单选卡（推荐档默认选中带「推荐」徽标、已配置档标「当前」）、可选步不挡 next。

### web 侧

`资源管理` 页第三枚视图 tab「配置」→ `HarnessConfigPanel`（harness 页签即 `GET /capabilities` 的 `config` 列表）：档位选择、**配置库区（双 tab：手动配置/自动备份）**、搜索/过滤、**配置树**、模型卡、原始文件视图（编辑语言随 `rawFormat`：claude=JSON / codex=TOML，即时校验同语言）、漂移横幅。**档位按视图分工**：项目页只摆 `project`（+ claude 的 `projectLocal`），全局页只摆 `user`（+ claude 的 `global`）——在项目语境里顺手改到全机配置是最容易出事的一类误操作。裁的是「怎么摆」不是「能不能读」。

树怎么拼（`buildConfigTree`，纯函数在 `web/src/lib/config-form.ts`）：

- **顺序先按文件**：文件里出现过的键按 JSON 原文顺序立节点，词表有、文件没有的键再接在后面——看第一眼就是自己那份文件的形状。
- **同层父节点合并**：文件里的 `sandbox.enabled` 与词表的 `sandbox` 落到同一个 `sandbox` 节点，节点自带 spec 只在「没有子节点」时才出控件（`hooks` 这种整体就是一张 JSON 的键不拆开、出 JSON 框；`sandbox` 出的是子键）。
- **词表没收的键照实列出来**（`extra`，只读 + 标「词表未收录」）：文件里真有而文档没写的键，隐瞒它就等于让人以为文件是干净的；改这类键只能走原始文件视图。
- **`env` 也是树上的一支**（claude；codex 词表无 env 块）：孩子 = 已设置的变量（`env.*` 由面板按 `catalog.envVars` 现拼 spec，**值的控件按变量 `kind` 出**：Boolean→开关、枚举→下拉、number、list），搜索时再补文档里命中的（上限 50）；节点底部一行输入框，候选就是文档里那 391 个变量名（统一 Combobox：虚拟滚动 + 可搜 + 自由输入，说明文字在变量名下一行小字），选中即落一条 `env.<NAME>` 待保存。不再单独开一块 env 区。
- **默认展开只到「里面有已配置值」的对象**：一屏先看到自己配了什么，没配的嵌套结构折着；搜索或过滤生效时强制全开（否则命中项藏在折起来的分支里）。「全部展开/收起」把这些选择落成显式状态。
- **过滤默认档 = 「已配置」**：文件里没有 key 的键默认不出现（用户原话「隐藏指的就是没有 key 的场景」），「全部」才把词表里未配置的亮出来，「只看未配置」反向。搜索时三档都放行命中项。
- 叶子行 = 键名 + 按类型出的控件（Boolean→开关、枚举→下拉、数字→输入、对象→JSON 框），未设置的给「写入」（写文档 Default），info 钮展开说明+文档分组+默认值。
- **整棵树是内联树，不是两列表单**：每一行 = `箭头 + 名称 + "=" + 控件`（顶层键同样），**没有对齐的固定名称列**。`shape` 的逐项编辑器（`ConfigValueRow` 内的 `MapField` / `ListField`，外面套 `ShapedField` 折叠壳——折起来只露条数，≤3 项默认展开）用同一形态：条目 = `EntryNode`（map 可改键名 / 数组只显示 `#n`，行尾 ↻ 清空、🗑 删除），对象值**递归成缩进子树**（`ValueNode`）：词表字段按序、其余实际键接在后面，自由键的键名可直接改，对象数组同级递归，标量数组仍是多行框。深层对象（`mcp_servers.<name>.oauth` / `env`）不再是 JSON 框——实际键一行一个，`+` 加一行、`🗑` 删一行、`↻` 清空该节点。**草稿留在节点本地**（`committed` 记最近一次提交的 JSON，只有外部值真变了才回灌）——否则键名还没敲完就整份回写、行会当场消失；全空的行（空串/空对象）不写进文件。
- **折叠**：只有搜索强制全开（命中项不能藏在折起来的分支里）；过滤档不影响折叠——默认档「已配置」下曾因 `filter !== 'all'` 恒真，点箭头毫无反应。
- **待保存条**：顶栏「N 处待保存」悬停即列清单（每条 `路径 → 新值/删除`，值压成一行、超 80 字截断）；env 的 key 一经选定就落成待保存行（值下一步填），不再要一次「写入」。
- **托管锁到行**：`view.managedEntries` 里属于这个数组路径的那几条渲染成只读文本 + 锁标，同一数组里用户自己的行照常增删（判据与 `managedKeys` 互补：整键锁 vs 行锁）。

纯函数落 `web/src/lib/config-form.ts`（`buildConfigTree` / `pruneTree` / `treeHasValue` / type→控件 / 点号路径→值 / 文本→值 / `shapeOf` + map 条目与元素字段的读写 `mapEntriesOf`·`mapOfEntries`·`fieldValueOf`·`withFieldValue`·`emptyItemOf`）与 `text-diff.ts`。

## §18 首页仪表盘（全局总览）

全局模式的默认（任务）页顶部 = `DashboardOverview`：四张总量卡（接管会话 / 事件总数 / 项目 / 近 1 分钟事件）+ 一张事件速率图（1 小时 × 360 格，每格 10 秒）。只在 `globalMode && mainCategory === 'tasks'` 摆，切到别的分类不跟。

**数据全部走 SSE 推送，没有一次性拉取的 HTTP 面**（仍是 §9 的单通道：不加第二条 EventSource，只在既有 `/events` 上多了 `dashboard.*` 帧型）：

- **连接即流式补历史**：`SseHub` 的 `onAttach`（首个订阅者 / 宽限期后重挂）→ `startDashboardPusher` 先推一帧 `dashboard.totals`，再把这一小时按 10 分钟分块推 `dashboard.series`（6 帧）——前端每收到一块就落一段图，不等整段查完。SSE 连接早于仪表盘组件挂载（App 启动就建），首连那份会被错过 ⇒ 组件挂载时打一枪 **`POST /dashboard/refresh`（空载荷）** 让服务端重推一次；数据本身仍只走 SSE。
- **此后事件驱动**：pusher 订阅 `event.ingested`，1 秒内的入库事件合并成一帧 `dashboard.delta`（最近 12 格 + 总量）；**没有事件就不发帧**，不设空转节拍。
- **速率读进程内快照**：`DashboardRateCache`（`hooks/dashboard-rate.ts`）——每条 ingest 往当前 **10 秒桶** +1（主线程 `handleIngestedRecords`，O(1)），总量/今日同拍累加；保留 24h（清理节流到每分钟）。只有 daemon 起来后**首次 attach** 才从库回填一次（`HookEventRepository.seriesBySecond`，按项目循环走 `(project_id, created_at)` 索引——裸 `WHERE created_at >=` 是整表扫），回填与已计入帧取 **max**，不翻倍。项目/会话数最多一分钟重取一次；事件/今日零查询。
- **浏览器侧缓存**（`localStorage` 键 `weave.dashboard.v1`，5 秒节流写）：存最近一小时的桶 + 总量，**24h 过期**、每次落图顺手裁掉窗口外的桶（过期/损坏/超配额一律当没有）；刷新页面先拿缓存直接开画，服务端块到了就地覆盖、增量到了就地更新——服务端不必为「刚打开」多算一遍。**不落盘**：服务端只有进程内桶（24h 上限 8,640 个，节流清理），仪表盘不新增任何表或文件，磁盘不会因此增长。
- **偏移量**：传输层沿用 §9 的帧编号 + `?since=` 补发，断线重连能续上；仪表盘帧与其它 hook 帧同一套序号，不另造协议。

**系统关键日志（`daemon/system-log.ts` 的 `SystemLogStore`）**：与事件速率同卡呈现的「系统事件」数据源。仅保留 24h：内存里按小时聚合各级别计数（`buckets`）+ 最近 500 条明细，同 `code` + 对象（sessionId / projectId）60s 内合并成一条带 `count`（×N）；异步按小时写 `<cache>/logs/system/system-YYYY-MM-DDTHH.jsonl`（UTC 小时名），启动载入近 24h 并清过期文件。查询端点 `GET /system-logs?window=1h|6h|24h`（默认 1h，每小时分桶、明细最多 200 条、每请求只读内存，不扫库）；新事件 / 合并更新经 hookBus 的 `system.log` 帧走既有 `/events` 单通道推送，前端 `SystemEventsCard` 首次/切窗 `GET` 一次，此后 SSE 帧就地并入 `applySystemLogFrame`（不轮询、不新增 EventSource）。当前埋点：内存压力（`memory.low` / `memory.recovered` / `session.evicted` / `session.evict_failed`，`hooks/session-memory-pressure.ts` 的 `onSystemEvent`）、Runtime Host 连接/断连与会话实例退出/出错（`daemon/boot-engines.ts` 的 `startSystemLogFeed`）。

web 侧 ECharts 走**动态 import + 按需模块**（`echarts/core` + `LineChart` + `GridComponent` + `TooltipComponent` + `CanvasRenderer`），独立 chunk、只在仪表盘挂载时加载；`animation:false`，每次帧只 `setOption({xAxis:{data}, series:[{data}]})`；容器尺寸变化用 `ResizeObserver`；轴标签按容器宽度抽稀（窄屏每 10 分钟、桌面每 5 分钟）。

## §19 回合完成判定（classify handler · 已退役 2026-10-23）

> **已退役**：与编排的「自然回合（autoFire）+ when 预筛 + condition 判断」是同一件事的两套实现，裁决收敛进编排画布（触发/过滤/判断的唯一配置入口；见 §4.13 边闸两道与本节存档）。`HandlerConfigSchema` 与 `dispatcher.runClassifyAsync` **保留兼容读**——存量 classify 规则仍会执行，但 UI 不再露出、不可创建/编辑，删一条少一条。

退役前的机制（存档）：规则来源 = `Stop`（`raw.last_assistant_message` 即本轮最终输出）。预筛（`prefilter` 任一关键词命中才继续，零成本）→ fork 无头子 agent 判定（复用 `edgeExtract.run`，模型只回一行 JSON `{label, reason?}`）→ `label` 命中 `routes[].label` 才 `postJson` 出站（可带 `secret` HMAC）→ `cooldownMs`（默认 10 分钟）防下游回投的回环。fork 不支持的 harness 判定拿不到结果，按 `no label` 结束（不报错）。

## §20 渲染块（对话内嵌可视化 fragment）

模型把 HTML fragment 写盘、在 assistant 最终回复里写一行**引用行**，web 气泡把它渲染成 sandbox iframe。协议锚点 = core `VISUALIZATION_PROTOCOL`（文法常量唯一权威）：`\u{E200}visualize\u{E202}{"path":"<abs>","mode":"wide"?,"title"?}\u{E201}`（suffix 可缺席；与 codex Desktop visualize 引用行兼容，见 DECISIONS 2026-10-29）。**跨 harness 通用**——引用行就是回复里的一行文本，识别唯一实现 = web `conv-model.visualizeSegments`（按行扫、trim 后以前缀开头才认）。两处呈现口径（2026-11-05 对齐 codex）：① **带协议标记（PUA / LANGUAGE TAG）的坏行**（JSON 认不出 / 缺 path / path 非字符串）切出 `vizUnavailable` 段、渲染成「不可用」占位——协议标记本身就说明这是一条引用行，静默回落会让用户只看到一串不可见字符，分不清「没认出」与「认出了但用不了」；裸 `visualize` 形没有标记、正文里提到语法的情形太多，仍是必须 JSON 合法才算成立，否则当普通文本。② **markdown 代码围栏内的行一律按字面保留**（含围栏行本身，开围栏认 ``` / ~~~，闭合须同字符且长度不短于开围栏）——示例、文档、贴代码里的引用行不该被渲染成块（否则还会把围栏从中间截断）。`hasVisualizeRef` 与 `stripVisualizeRefs` 走同一套围栏掩码与「带标记」判据（导出时坏行也剥——私有区字符在 HTML / 图片里同样是乱码）。

- **server 只读端点** `GET /visualizations/fragment?path=<abs>`（`routes/visualizations.ts`，挂 hooks-routes 的 `isOwnedPath` 表）：白名单根 = `~/.codex/visualizations` ∪ `~/.claude` ∪ `~/.codex/plugins`（从 `HARNESS_DIRS[*].userDir` 派生）∪ `<os.tmpdir()>/weave` ∪ 已注册项目根（临时目录只放这个专属子目录——整个 `%TEMP%` 不放行）；`isInsideDir`（market/resolve.ts）判界（跨盘符安全）；只回 `.html`、≤ `maxFragmentBytes`（2MB，2026-11-05 对齐 codex 口径；其余消费方——续投的 `activeVisualRefOf`、hook-handler 的 `VIZ_MAX_BYTES`——同取这一个常量）；403/404/413/400 各有明确文案。fragment 是模型产物，绝不能变成任意文件读取口。
- **web 渲染** `VisualizationFrame`：fetch（cookie 认证）→ `materialize`（lib/visualization.ts）→ `<iframe sandbox="allow-scripts" srcDoc>`。**srcdoc 而非 src 直连**：src 导航会被认证门的 GET+Accept:text/html 豁免绕过（server.ts `isPublicRequest`），srcdoc 走 fetch = 认证完整生效。opaque origin 读不到父页 cookie/storage；文档内 CSP 对齐 fragment 契约的 CDN 白名单。**`mode:"wide"`（2026-11-05 对齐 codex；2026-12-10 用户裁决改屏自适应）**：气泡内照常渲染，块右上角多一枚「展开」→ portal 全屏遮罩面板（`z-[65]`、`h-full w-full` 铺满遮罩内区、遮罩 `p-3` 只露边角，iframe 撑满；点击遮罩或 Esc 关闭）。wide **不改变气泡内的宽度**——对话区本来就可能窄于 1024px，把块强行撑破气泡只是横向滚动；展开那一步才给它足够画布。
- **主题注入**：weave 只有 `--w-<family>-<shade>` 令牌（RGB triple），fragment 契约用 shadcn 风格语义变量——`THEME_ALIAS_TOKENS` 按主题选令牌名，`themeVarsOf` 取根元素**计算样式**的实际值（令牌名取自样式表声明，值不读声明——深浅两套规则都在表里、浅色在后，读声明恒得浅色那套；2026-12-14 实测深色主题下渲染块被灌进浅色色板：浅灰卡片配白字），materialize 时**解析成 `rgb(...)` 色值**写进 iframe `:root`（srcdoc 是独立文档树，`var(--w-*)` 引用过去解析不到）；浅色下 neutral 令牌不镜像（100–600 是深色文字、700–950 是浅色底），底色类别名取 700–950 档、状态色取 700 档才有白底文字对比度；同时落 `color-scheme: dark|light`——iframe 里的原生滚动条、表单控件、`<hr>` 默认跟随**系统**而不是 weave 主题，不写这一行就会在深色卡片里出现浅色滚动条。主题翻转 → srcDoc 重算 → iframe 重载。**通用能力到此为止**：fragment 用硬编码色值、或把 `--muted`（面/底）当文字色用（文字该用 `--muted-foreground` / `--foreground`），深浅色下必然糊——那是 skill 侧的事，weave 不猜也不改它的颜色。
- **高度桥**：materialize 注入测量脚本，`postMessage({type:'viz-resize',height})` → 父页按 `visualizationHeightCap(气泡区高)` = `min(1200, max(320, 气泡区 × 0.7))` 收口调 iframe 高（超出部分内部滚动）。**基准是对话滚动容器（气泡区）、不是视口**——右栏 / 手机抽屉里对话区远小于视口，按视口算出来的块一屏都放不下；容器尺寸变（转屏 / 拉窗口 / 抽屉展开）由 `ResizeObserver` 重算。**基准容器靠属性认不靠「最近的滚动祖先」猜**：气泡自带 `overflow-x-auto`，按 CSS 规则另一轴会算成 `auto`，猜出来就是气泡自己、高度变成自锁环——故 `CONV_SCROLLER_ATTR` 由 `SessionMessages` 的滚动容器显式标记，取不到（离屏导出）回落 `documentElement`。**下限 320 硬保**：气泡区小到装不下时宁可整区滚，也不把块压没（否则窄屏上块缩成一条线、等于打不开）。sandbox 无 same-origin 时父页读不到 contentDocument，postMessage 是唯一通道。
- **openai shim**：`window.openai.setWidgetState/sendFollowUpMessage` best-effort no-op——codex skill 生成的 fragment 调它们不报错；真实回传通道 weave 没有，如实降级。
- **导出/分享 = 快照内联**（引用行文本不进载体——私有区字符在图片 / HTML 里是乱码）。分享图片（conv-image）：渲染块光栅化成位图、mermaid 围栏渲染成位图，都画成「卡片壳 + 蓝色渐变标题栏」的嵌入块（与面板里 `ui/block-header` 同款，标题 = fragment 路径 / `mermaid`）；**光栅化必须随主题注入语义变量**（`themeAliasCss` + `themeVarsOf`，与 iframe 同一份解析——fragment 契约只认语义变量，不注入时卡片底透明、字色回落到默认色）。HTML 导出（conv-html）：调用方（`use-conv-share` 的 `exportHtml`）把每个渲染块经 `renderFragmentPng` 出成 PNG data URL 交给 `fragments` 表，导出页按段摆成带标题栏的 `<figure class="diagram">`（mermaid 同款，内联 SVG）；表里缺的、或不是自家产出的 PNG data URL，退回占位文字；没给表（其他调用方）照旧 `stripVisualizeRefs` 剥行保文。**复制与纯文本/Markdown 导出保留原文**。
- **新鲜度（热更新 v1）**：挂载 fetch 一次（回 `{html, mtimeMs}`）+ **4s 轻量轮询**——轮询带 `?mtime=<手上那份>`，服务端比对文件 mtime，**没变只回 `{unchanged:true, mtimeMs}`、不搬正文**，变了才回新 html；`document.hidden` 时跳过、卸载即停表。mtime 走 `stat.mtimeMs`（skill 侧原子写 temp+rename ⇒ mtime 必变）。轮询失败静默（手上那份还能看，不把错误盖上去）；换 html 会让 iframe 重载，跨文档留不住滚动位置——v1 认下的代价。手动刷新按钮保留（强制全量重取）。同一 path 多轮引用 = 时间线上自然形成演进快照序列。
- **气泡头部的标记**：带引用行的气泡在时间戳旁挂一枚紫色 `渲染块` 标签（多块时 `渲染块 ×N`，N = 切出来的 viz 段数），过程输出叠层卡的顶卡同口径——一眼分得清这条消息里有没有内嵌可视化，不用滚到块本身。
- **识别侧接受同义与降级标记**：canonical 形仍是 `\u{E200}visualize\u{E202}…\u{E201}`，识别侧另认两级——① **LANGUAGE TAG 同义组**（`U+E200→U+E0000`、`U+E202→U+E0001`、`U+E201→U+E0002`；模型实测整组这么写）；② **降级形**（裸 `visualize` + JSON，压缩摘要那层会把不可见字符整个吃掉，模型据摘要复述时只写得出裸行）。`VISUALIZATION_PROTOCOL.referencePrefixAliases` / `referenceSuffixAliases` 声明同义串，web `visualizeRefOf` 按「任一前缀 + 任一尾缀」解析。**裸形靠 JSON 校验把关**：只有一整行恰好是 `visualize` + 合法 JSON 且带 `path` 才成立，正文里带前缀文字或反引号的提及不命中（`hasVisualizeRef` 对裸形只认「行首 + 紧跟 `{`」）。认不出就等于整块静默退化成普通文本，而私有区字符肉眼无从核对，故识别侧必须宽容、生成侧仍以 canonical 形教。
- **引用行续投（weave 内建，skill 与用户无感）**：模型下一轮忘写引用行，面板就凭空消失。weave 不靠提示词治，改为每轮把「这个会话最近展示过的块」原样再塞进 `UserPromptSubmit` 的 `additionalContext`。链路四段：① 源 = `hooks/visualizations.lastStopTextOf`，**回溯式**（从最新 `Stop` 往前翻，取第一条带引用行的 `last_assistant_message`）——若只看最近一条，本轮没写引用行就把上一轮学到的冲掉，而 mirror 只要因别的由头重写（规则变更 / 改名 / daemon 重启）就会走这条重算；② `activeVisualRefOf` 取该文本**最后一条**引用行，`statSync` 判存在、是文件、≤ `maxFragmentBytes`（文件被删 = 不再展示 = 不再续投）；③ `MirrorWriter.syncProject` 写 `visualizations[sessionId] = {line, path, at}`；④ hook-handler 在 `UserPromptSubmit` 把 `line` **逐字节** `parts.push` 进去（不重新生成、不规范化、不 trim——PUA 首字符差一个区就退化成普通文本）。触发重投影的时机 = `Stop` 到达且本轮正文里确有引用行（`inbox-worker` 的 `onVisualization` → `mirror.syncProject`）；没带引用行的轮次不重写，粘性自然保留。**注入能力按 `INJECTABLE_EVENTS[harness]` 分表**：claude 五事件；codex 只有 `UserPromptSubmit` / `SessionStart` / `PostToolUse`——0.164 二进制内嵌的 `*.command.output` schema 里 `hookSpecificOutput.additionalContext` 只在这三处出现，`stop` / `subagent-stop` 没有（见 DECISIONS 2026-11-05）。
- **落点规则写给模型**：「fragment 写项目内（如 `.weave/previews/`）或 `<data>/visualizations`」随 `weave init` 落进项目指令块（`claudemd.visualize`，见 `weave-cli/src/init/claudemd-gen.ts`，数据目录绝对路径在生成时插值进去）——白名单是产品内部机制，skill 作者不该靠口口相传去猜；403 只出现在 web 上，模型自己看不到。`<tmp>/weave` 仍在白名单里（过渡期兼容旧指令块），但不再是建议落点。
- **清理面（设置页存储面板）**：`GET /visualizations/stats` 答「weave 自己的落点里有多少 fragment」，`POST /visualizations/cleanup` 清掉**无对话引用且过 24h 宽限期**的那些——引用判据扫对话事件正文（`HookEventRepository.conversationTextsContaining('visualize')` + 引用行解析，与 web `visualizeRefOf` 同判据；web 只 import type、常量镜像，故解析各一份）。有引用的永不删（历史气泡不破图），刚写出来的不删（事件可能还没入库）。codex 官方 skill 的 `~/.codex/visualizations` 不归 weave 管、不进这块账目。

## §21 会话活动面（第 22 能力槽 `activity`）

七类运行态，证据各归其位：**文件面归 harness `ActivitySurface`，事件面归 server `ActivityTracker`，端点合账**。基础三类 = 子 agent / 任务清单 / 后台 shell；四类扩展（2026-12-03 批）= 定时任务 crons / 后台会话 backgroundSessions / workflow 编排 / 跨会话消息 messages。

- **存量口径 = 当前还在的**（2026-11-04 用户裁决）：已移除的一律不显示，**不管运行状态**（完成的照常显示完成态）。文件面解析结果可经 server 注入的可选 `ActivityFactsCache` 端口落 `<cache>/file-facts.json`（cache 档可弃；键含文件身份 + 大小 + mtimeNs，失败不写负缓存；成员关系仍每次 `readdir` 现读，缓存只省重复读取/解析，不改变「只认当前还在的」）；轻量 `sessionCrons` 只查本会话 durable cron，读失败抛出由清扫器保留会话（fail-safe）。判据各归其源：子 agent = subagents 目录里的转录文件；任务清单 = tasks 目录里的文件（宿主清空目录 ⇒ 不显示）；后台 shell = 账本只增不删，不在最近一次 `background_tasks` 快照里的翻 completed（宿主已经不管它了 = 已停止），交给前端收纳。前端不做二次过滤，state 由 server 定。**已停止的 agent / shell 收纳进「已停止 n」折叠组**（默认收起），运行中的恒在面上；任务清单不收。列表配色：运行中 = 蓝色脉动点、已结束 = 灰点（绿色只留给任务清单的 completed）。**子 agent / shell 行按时间倒序**（子 agent = 转录最近写入、shell = 最近事件，缺省退回出生时刻）**并在行尾按全局格式显示时刻**（`formatStamp`：当天只给时分秒、跨天补月日）；任务清单没有时间，秩由宿主管、不参与排序。
- **子 agent**：宿主在 spawn 时落 `<转录目录>/subagents/agent-<id>.jsonl` + `agent-<id>.meta.json`（`{agentType, description, toolUseId}`），`SubagentStop` 的 `raw.agent_transcript_path` 也给绝对路径。文件在 = 曾活过；`running`/`completed` 的分野**不看文件**，看事件账。出生信号两条：`SubagentStart` 的 `raw.agent_id`（**前台**子 agent 唯一的结构化出生信号——它没有 Agent 工具的 `isAsync` 回执）与 `PostToolUse(Agent, isAsync)` 的 `tool_response.agentId`（后台子 agent）；收尾 = `SubagentStop` 的 `raw.agent_id`，`background_tasks` 快照整集对账。surface 一律报 `running`，端点用 tracker 的状态覆盖；账上缺时按「父会话 busy + 转录静默期 `AGENT_STALE_MS`」兜底。子 agent 使用的模型随行下发并用于徽标：claude 读取子转录首条 assistant 的 `message.model`（按文件身份+大小+mtime 持久化的行级游标增量扫描，事实齐/到 EOF 即停，截断或替换重置），缺省回落 meta 的 `model` / `pickedEffortModel`；antigravity 读取子转录最后一条 `PLANNER_RESPONSE.model`；活动行、活动详情头与对话子 agent 气泡均展示模型徽标（`ModelBadge` 使用 `max-w` + `truncate` + 原生 `title`，长模型名不撑破卡片）。
- **子 agent 转录文法**：子 agent 转录里 `isSidechain` **恒真**——主链旁白 `narration.ts` 的过滤（丢 sidechain）在这里会把整份文件丢光。故 `assistantTextOf(entry)` 抽成共享纯函数，activity 侧不过滤。增量读复用 `transcript-cursor.ts` 的 `readNewLines`（字节 offset 游标，`nextOffset:null` = 已到文件尾）。
- **任务清单**：`~/.claude/tasks/<会话id>/<N>.json`（`id/subject/activeForm/status/blocks/blockedBy`），**单源**：目录里的文件就是「当前存在」（2026-11-04 用户裁决）。宿主收尾清目录（实测 4994bf90 整目录空）⇒ `tasks:null`，**不再从 `TaskCreate/TaskUpdate` 事件流水重建**（重建过已清空的清单与「已移除的不显示」相悖）。
- **后台 shell**：出生信号 = `PostToolUse(Bash)` 的 `tool_response.backgroundTaskId`（`frameFacts` 报 `bgShell`），command/description 取同帧 `toolInput`；`background_tasks` 快照（`type:'shell'`）同时管 status 与「还在不在」——快照里没了的 shell 翻 `completed`（**不删账**，前端收进「已停止」折叠组），仍在快照里的照快照给的 status 显示。输出文件 `<tmp>/claude/<cwdSlug>/<raw 会话id>/tasks/<taskId>.output`。
- **输出路径只从盘上扫**：目录段的会话 id 在 `--resume` 后会换（实测 84ac7ff3 的输出落在 6e3e6094 目录下——宿主用转录里的 raw id），**由 weave 会话 id 拼路径必错**。`cwdSlug` 规则 = **逐字符**把 `[^A-Za-z0-9.-]` 换成 `-`（`D:\GitRepo\AIRepo\weave` → `D--GitRepo-AIRepo-weave`，盘符后的 `:\` 是两个横线；写成 `+` 一次吃掉整段会拼出 `D-GitRepo-...`，实测踩过），cwd 取项目路径；拼到会话级目录后枚举 `tasks/`，命中才算数——扫描目录本身就是白名单。读 tail（缺省 32KB），`truncated = size > cap`。
- **`background_tasks` 对账**：`Stop`/`SubagentStop` 的 `raw.background_tasks[]` = `{id, type:'subagent'|'shell'|'workflow'|'monitor', status, description, agent_type?, command?, name?}`，整集按 `type` 分流对账。**快照滞后一拍的两种情形**：① 快照把自己列成 `running` 而事件账已 `completed` → 不翻回去；② 快照说停 → 一律翻 `completed`。agent 的存量不归快照（归 subagents 目录），故只对 shell 与 workflow 做「不在快照里即翻 completed」。workflow 型（宿主 2.1.319 schema 实测，`name` 字段仅 workflow 条目携带）照 shell 模式走 reconcile 第三支。
- **定时任务 crons（2026-12-03 批）**：数据源两份——① hook 快照：`Stop`/`SubagentStop` 的 `raw.session_crons[]`（宿主 2.1.319 schema，条目恒 4 键 `{id, schedule, recurring, prompt≤1000}`，prompt 宿主自截）——**声明性全集，整账替换**（最后一条快照即新账；字段缺席不动账，坏账宁清空不留旧），与 background_tasks 的逐条翻转语义**不同**，不吃 reconcile；② 文件面 durable：项目 `.claude/scheduled_tasks.json`（`tasks[]{id, cron, prompt, recurring, createdBySessionId…}`），**必须按 `createdBySessionId` 过滤**（宿主自己都防跨 checkout 拷贝串行），归 `CLAUDE_ACTIVITY` 现读。端点合账时同 id 快照让位（快照更新）。**固有延迟**：快照只在收尾族到达，回合进行中 CronDelete 面板滞后一拍，UI 不写「实时」。
- **后台会话 backgroundSessions（2026-12-03 批）**：`claude --bg` 会话的状态面在 `~/.claude/jobs/<8hex>/state.json`（宿主自维护，无 hook 事件），归 `CLAUDE_ACTIVITY` 纯文件面直给、server 不记账。state.json 是**未文档化内部格式**（`state: working/idle/done/failed/stopped`、`tempo`、`inFlight{tasks,queued}`、`name`、`sessionId`、`cwd`…字段随版本演进），只取用到的键、其余防御性忽略。目录白名单 `/^[0-9a-f]{8}$/`；**目录在但 state.json 缺 = 出生竞态，跳过**（实测 f85d6e3b）。归属 = `sessionId` 精确匹配优先、退 `cwd` 前缀判项目（jobs 目录全局共享，不过滤会把别项目的 bg 会话摆进本会话面板）；产品裁决 = **按项目归属**（与「git 事实分片键恒为项目根」同口径）。停态判据 = `done/failed/stopped` 三态，`idle`（活着等你喂下一条）算活跃；活跃态（`working`/`idle`）的 `updatedAt` 与 `state.json` mtime 超过 24 小时未更新按 `stopped` 兜底（宿主异常退出留下的幽灵状态）。**失效兜底**：bg 会话状态变化不产生父会话事件，activityRefresher 指纹并入 jobs 目录 mtime（15s 一拍 readdir，hasSubscribers 门内）。
- **跨会话消息 messages（2026-12-03 批）**：宿主原生 SendMessage 工具的流水（**与 weave 消息域投递行是两套账**——那是 MessageDeliverer 域，UI 文案「跨会话消息」区分）。**两向都有 hook 通道**（实测库内 4133 条发出、534 条收到）：发出 = `PostToolUse(SendMessage)`（toolInput 三种键形变体 `{to, summary?, message}` / `+notify_when_idle`，message 可能是协议对象非 string，preview 判型取首行；toolResponse.success 落 ok）；收到 = `UserPromptSubmit` 且 `raw.prompt` 以 `<cross-session-message` 开头（宿主把它作为 user turn 注入走完整 hook 链，from-name 属性 = 发送方名字）。**append-only 流水 cap 50 滑窗**，无 reconcile、无翻转。子 agent 拿到 SendMessage 时事件挂父会话账下，v1 不区分主/子来源、如实都记。帧域 birthmark = `sentMessage`（`ClaudeFrameFacts` / `HookBusMessage` 对称），前端据此补拉。
- **渲染（2026-12-03 批改造，推翻旧 popover 形态）**：输入框工具栏按钮只做**开关 + 分色计数**（数据单点 `useSessionActivity`——按钮徽标与面板共用一份 hook，防双订阅双请求）；面板 = `activity-panel.tsx` **collapse 分组侧栏**：桌面 lg+ = 对话区右侧**同屏 flex 列**（w-80 shrink-0，压缩气泡区——挂 SessionMessages 中段壳外包的 flex 行，头部/StatuslineBar 通栏不动；Web 终端覆盖层 open 时活动列自动收起防宽度打架），<lg = 全屏 modal（portal + 蒙层 + `useBackPop` 栈式、`max-h` 百分比不用 dvh）。运行中 >0 的组默认展开、**空组不渲染**（不摆空壳）、已停止组内二级收纳。**跨会话消息行带入场动画**：发出 = 左→右滑入、收到 = 右→左滑入 + 一次淡蓝闪烁（keyframe 进 index.css 集中地；新行判据 = `useArrivalTracker` 按业务键 diff 已见集，首拍灌满不播、已见集只增不减防 SSE 全量替换重挂；`prefers-reduced-motion` 照 :622 先例 gate）。旧 popover 的定位几何（`popoverBox`/`cssRect` 那套）随形态整体退役。
- **端点**（`routes/session-insights.ts`）：`GET /sessions/:id/activity`（合账 + `supported:false`）、`GET /sessions/:id/agents/:agentId/transcript?offset=N`（`subagentsDirOf` 判界，agentId 过 `[^A-Za-z0-9-]` 消毒）、`GET /sessions/:id/shells/:taskId/output`（null → 404）。三端点都要先过 `projectOfSession`（会话必须归属项目）。
- **实时性**：事件账在 ingest 时就地更新（`inbox-worker` → `ActivityTracker`），`sessionActivity` 失效帧（`SnapshotRefresher` invalidateOnly 15s，只对 `turnOpen` 会话、六账全空且 jobs 指纹为空不发）兜「SubagentStop 没到但文件面变了」；前端另订阅 `event.ingested` 的 `agentId`/`spawnAgentId`/`bgShell`/`backgroundTasks`/`sentMessage` 帧即时补拉一次（**节流 1.5s**——子 agent 的工具事件很密；只认收尾帧的话，运行中的子 agent 要等它停了才出现在面板上，且出生帧到达时转录文件可能还没建，故靠后续工具事件在节流窗后补上）。
- **daemon 重启**：`ActivityTracker.seedFromDb()` 每会话重放最近 50 条事件（`listBySession` 正序）——最后一条带 `background_tasks` 的快照即 shell/workflow 存量与状态、最后一条带 `session_crons` 的即 crons 账；窗口里没有 Stop/SubagentStop 时（长回合工具事件撑满 50 条）单独查 `HookEventRepository.latestStopSnapshot` 取该会话最新一条快照补 crons 账（声明性全集，不能从窗外旧快照挤出来）；messages 流水从窗口内 SendMessage/UserPromptSubmit 事件重建（长对话可能空一拍，下个收尾族自愈——agents 当年同款取舍）。shell 的 outputPath 不落账（端点现扫）。
- **入口按钮**：输入框工具栏那枚按钮上摆**正在活动的分色计数**（子 agent 蓝 / 任务琥珀 / shell 紫；判据 = `running` / `in_progress` / `running`，唯一实现 `runningCountsOf`），全为 0 时退回中性总数——用户一眼能分出「哪种在跑」，不必展开。无活动 disabled（不摆空壳）。

## §22 外发提醒通道（notify channels）

提醒的第四腿起：**浏览器三腿之外，把同一份提醒外发到办公工具**。触发信号不变（bus 上 `watch.fired` / `question.pending`），载荷唯一真理源 = `hooks/push-notify.ts` 的 `notifyPayloadFor(message, labelOf)`——Web Push 与 `NotifyFanout` 都调它，措辞/tag 不会漂移。

- **存储**：`notify_channels(id, kind, name, config JSON, enabled, created_at)`。`config` 含平台凭据，**GET 回显完整配置**（与编排 webhook 节点 `secret` 同口径：dashboard 在认证门后，管理面要能复制重验）；写入口 zod 按 kind 验必填（wecom/feishu/dingtalk 要 url、email 要 host+to、feishu-app 要 appId+appSecret、dingtalk-app 另要 robotCode）。**应用通道的目标群不在通道里**：`projects/sessions.notify_targets`（JSON 对象 channelId→群 id），级联「会话覆盖 → 项目」，项目级选中应用通道必填；唯一解析 = `resolveNotifyTarget`。退役 kind（serverchan/pushplus）的存量行原值保留，发送如实报「不支持」。
- **适配器**（`hooks/notify-channels.ts`，单模块）：`sendToChannel(channel, payload, fetchImpl?, target?) → WebhookResult`；通用内容面 `sendChannelContent(channel, content, fetchImpl?, target?)`（type 闸 = config.allowedTypes → 平台支持表 → 形状映射）。
  - HTTP 类全走 `postJson`/`postMultipart` 唯一边界（协议白名单/5s 超时/响应截断；额外头参数承载 Bearer / access-token）；
  - **飞书**签名进 body：`timestamp`/`sign`，`sign = base64(HMAC-SHA256(key="${ts}\n${secret}", msg=""))`；
  - **钉钉**签名进 URL：`&timestamp=…&sign=<urlencode(base64(HMAC-SHA256(key=secret, msg="${ts}\n${secret}")))>`；
  - 企微 = `{msgtype:'text',text:{content}}`；
  - **应用通道**：feishu-app = tenant_access_token → `im/v1/messages?receive_id_type=chat_id`（上传走 `im/v1/images` / `im/v1/files`）；dingtalk-app = accessToken → `robot/groupMessages/send`（上传走 `media/upload`）；媒体大小闸在读文件前按 `CHANNEL_TYPE_LIMITS` 拒；
  - **卡片** `type:'card'`：企微 `template_card`（text_notice）/ 飞书 `interactive` / 钉钉 `actionCard` / 邮件 HTML，字段 = title/content/fields/buttons；
  - **邮件是唯一不经 HTTP 边界的路径**：nodemailer **动态导入**（v6 是 CJS，`(await import('nodemailer')).default`），daemon 启动不硬载、测试可 mock；缺 host/to 直接 `failed` 不抛。
  - 两个签名函数导出为纯函数，固定向量测试钉死（两者同为 HMAC-SHA256 base64 但 key 构造相反，最容易写混）。
- **扇出**（`hooks/notify-fanout.ts`）：镜像 `PushNotifier`——订阅 bus，`watch.fired` 的 watcher 非 null 不外发（那是会话对会话），`question.pending` 恒外发；每次事件读一次 `listEnabled()`，空列表零开销；**逐通道 try/catch**，失败只 `console.warn`，绝不抛回 emit；**不自动禁用**（禁用是管理决策，诊断交设置页「测试发送」）。
- **编排出口**：webhook 出口节点增可选 `channelId`（与裸 `url` 二选一）。`validateOrchestration` 放宽为 `channelId || 合法 http(s) url`（服务端与 web 同判据）；**通道存在性归运行时**——`deliverOnce` 查 `channelById`，查无/已停用记 `notify channel not found or disabled` 并走既有「失败重试一次」，成功/失败都照常落 RunEvent。载荷 = `{title: "weave · <编排名>", body: <边正文>}`。
- **设置面**：设置页「通知」区新增「外发通道」子块（`NotifyChannelsSection.tsx`）：通道列表（类型徽章 / 启用开关 / 测试发送 / 编辑 / 删除）、内联表单按 kind 出字段、删除走 `ConfirmDialog`。编排画布 webhook 出口检查器加「出口目标」下拉（自定义 URL + 通道列表），选通道时隐藏 url/secret 输入。
- **端点**：`GET/POST /notify/channels`、`PUT/DELETE /notify/channels/:id`、`POST /notify/channels/:id/test`（可选 type/target）、通用发送 `POST /notify/send`（闸单点 `sendViaGate`）、`GET /notify/available`、`GET /notify/capabilities`、项目/会话选择 `GET/PUT /projects/:id|/sessions/:id/notify-channels`（`routes/notify-channels.ts`，token 面三分认证）；`/notify/*` 在 isPublicRequest 豁免段内、门由路由自把。

## §23 联邦 caller 级项目范围切面（ALS）

联邦（跨机配对）是唯一半信任暴露面：对端机器凭 per-peer token 经 `POST /federation/call`（服务白名单，默认拒绝）访问本机。peer 行的 `scopeProjects`（number[] | null；null=全量，[]=不共享）按「哪台机器来的」裁**全部项目/会话相关读面**。机制（2026-11-14 裁决）：

- **切面** = `daemon/caller-scope.ts` 的 AsyncLocalStorage：`federation-routes.ts` 在 token 门内（`peerByToken` 命中后）用 `runWithCallerScope(row, …)` 包住心跳段与 caps/call 段的后续处理（pair 段不包）；仓储/数据层经 `scopedProjectIds()` / `scopeProjectsFilter(column)` / `projectInScope()` 随取随裁。`/federation/*` 在 `isPublicRequest` 豁免段内、主链认证门拿不到 peer 行，故 ALS 只能在 federation-routes 自己消解 token 处建立——server.ts 主链不改。
- **边界裁决：ALS 空 = 全量，是安全默认**——内部作业（inbox-worker、dashboard-pusher、refresher）无请求上下文，必须拿全量；新增裁剪点必须走 caller-scope 的助手函数，不许自己猜默认值。红线：不允许 ALS 上下文内 setTimeout 后依赖 scope。
- **混合策略**：多项目返回面（清单/搜索，入参无 projectId）→ 仓储层 SQL/内存裁（`ProjectRepository.list/listArchived` 内存 filter；`SessionRepository.list/listWithCounts/searchByTitle`、`HookEventRepository.searchConversationTexts/conversationTextsContaining` SQL 追加 scope 片段，空集产 `AND 0`——IN () 非法）；带 projectId 的单项目操作 → 显式 403 `project outside the sharing scope of this peer`（`routes/project-files.ts` 三闸：files 浏览/refresh-dir/file 预览；federation-call 的 sessions.events/inject）。`listBySession` 不裁（sessionId 寻址的跨项目语义面，`server.ts /projects/:id/hooks` 注释「projectId 仅作鉴权锚点」），闸留给消费面。uploads 无 project_id 列，v1 不裁（近似记 DECISIONS.md）。
- **语义**：本机 caller（localToken/dashboard/内部）零感知恒全量；对端照原样调、服务端裁——**同一 API 不同 caller 不同返回**，对端看不到「被裁」的痕迹（清单缺行，不是标不可见）。
- **服务表扩面（2026-11-14 裁决）**：`FEDERATION_SERVICES` 在四行基础上加三只读行 `projects.list` / `search`（复用 `routes/search.ts` 的 `globalSearch` 查询核）/ `projects.files`（复用 project-files 的索引浏览/搜索核）——对端可读清单、全局搜索与项目文件索引，全部天然过范围闸。**写面同日第二批**：加 `sessions.create`（复用 `startSessionInProject` 执行核）与 `orchestration.trigger`（复用 `triggerOrchestration` 执行核，闸按编排挂靠项目）两行 delivering——范围闸先于执行，联邦起的会话强制隐藏（viaMcp 同 MCP 口径）；`/projects/:id/hooks` 也补 403 闸。403 先于 404（范围外不暴露存在性）。
- `listWithCounts` 的事件计数子查询不过滤项目（与跨项目事件语义一致的近似）；`countSince`/`seriesBySecond` 入参来自 `projects.list()`，裁上游即覆盖。

## §24 项目启动条目（launch entries）

项目卡「启动进程」弹层的完整机制（2026-12-11 五批落地，计划 `docs/plan/launch-entries.md`）：

- **数据面**：`.weave/launch.json` 本机档案（不入 git——2026-11-13 exclude 裁决内自洽，statusline.json 先例）；temp+rename 原子写、坏档=空账、spawn 前重读档（AI 直改文件与 API 写 last-writer-wins）。`agent_instances.launch_entry_id` 可空列回指；harness 落 `'process'` 字面量（**不进 HARNESS_NAMES**，同 `'shell'` 裸 shell 先例）。
- **双门共用执行核**（`launch/core.ts`）：token 面 `/launch/*`（Bearer 头恒时比对，projectId 只从 token 派生，isPublicRequest 豁免段）与 dashboard 面 `/projects/:id/launch/*` 都调它；归属闸 404 不泄露存在性、归档项目 409、删除有活实例 409（created 也算活）。
- **两态执行**：`target=web` 走 `spawnHeadlessInstance`（Runtime Host PTY 全链复用）；`target=external` 走 `runInTerminal` 拉外部终端，状态恒 `'launched'`（`AGENT_INSTANCE_STATUSES` 成员，isTerminalStatus 不认它防对账误清）——不追踪退出、stop 不可用（daemon 无句柄）。三处共享 headless 查询面（startupEntriesOf / liveHeadlessCounts / liveGroupedSessions）都加 `harness != 'process'` 过滤。
- **autostart**：`launch/autostart.ts` 封装（SessionSweeper 防入口漂移先例），挂 `supervisor.onHostReady` 回调组（**不挂 onStatus**——单槽 setter 后挂覆盖先挂）；仅 `target=web`，per-entry 查活幂等 + 模块级 single-flight；dev-entry/start 两入口同装。
- **sandbox（资源限制非安全隔离）**：协议链 = `InstanceSpawnPayload.sandbox?`（tier/memoryBytes/cpuRate）→ supervisor opts → Host `instance.spawn` → `InstanceManager` 拿 `pty.pid` 当场 attach（race 毫秒级，assign 失败如实无限制运行）。Windows = koffi Job Object（`runtime/adapters/windows-job.ts`：内存 PROCESS_MEMORY 硬限 + CPU 独立 info class 15 的 HARD_CAP（**LimitFlags 0x4 实测是 PROCESS_TIME 不是 CPU**——恒 err；koffi 8 字节小结构值编组恒 false 走指针形；类型名注册进程级持久先查再注册）+ KILL_ON_JOB_CLOSE 整树收口，kill/killAll 带 Job 走 TerminateJobObject——pty.kill 实测只关 stdin）；Linux = Host 侧 `systemd-run --user --scope` 包装（MemoryMax/CPUQuota/Nice，探测可用才给选，别走裸 cgroupfs）；macOS 如实缺席。light = 优先级降级；strict 数值归条目 `sandboxLimits`（cpuRate = 占**全机总容量**万分比、收敛 [100,10000]；memoryBytes 字节；缺省 1 GiB / 25% 全机——只给一维另一维走缺省）。能力探测收 server 单点（`sandboxCapabilities()`，`GET /launch/sandbox-capabilities` 双门共用，带机器规格 totalMemoryBytes/logicalCores 供 agent 与 UI 评估数值），web 只渲染不自判。
- **MCP 与 skill**：内置 MCP 第五枚服务 `weave-launch`（`/mcp/launch`，六工具转发 `/projects/:id/launch/*`）：通用面，项目 token 走项目作用域、superagent 走 dashboard 门；内置 skill `weave-launch`（core-skills，claude+codex）教项目会话用自家 `.weave/token` 调 `/launch/*`——两套认证语义（跨项目/仅本项目）skill 文档不混写。
- **前端**：弹层 = `AnchorPopover`（§9，与终端弹层同一组件：贴火箭按钮定位、外点 / 滚动 / Esc 收起）；实例二级视图进退模式；optimistic 账挂 hook 层（弹层重挂不丢）+ TTL 兜底转 failed；SSE 无 instance.exited 帧域 → `registerInvalidator('sessions')` 失效帧拉 state 兜；进终端走 overlay 面（launch 实例无 sessionId 不进 panel 面），pane 去重判据 = instanceId。**overlay 面只隐藏、不结束进程（2026-12-15）**：Web 终端的 X 只表示结束进程，只隐藏终端视图 / 窗口而进程照跑的按钮一律「—」。全屏终端层（启动窗口）里没有原位占位：pane 头「—」经 `minimizePane` 直接把 pane 移出这一层（对 overlay 面即 `closePane`，进程照跑——再看它走启动菜单 / 终端卡片列表，停进程也在那里），层右上角「—」收起整层；X 只出现在实例已退出的 pane 头（没有进程可结束，X = 移除这块视图）。实例正常退出（退出码 0）后 pane 自动移除；异常退出（非 0 / 未知）保留退出现场（记 `exited`，pane 头 X 关闭），「查看退出现场」打开的 pane 同样保留（见下）。「—」原位收起（账与布局位保留，2026-12-12 裁决）只属于 panel 面（会话终端盖在对话上），panel 面按会话分账（面键 `panel:<sessionId>`，切会话保留各会话的终端与收起态、不自动展开），panel 面的 pane 在实例退出后 X = 关闭。launch 实例刻意不进 `agentInstances` 帧，overlay 面的 pane（启动条目 / 项目 shell，不绑会话）没有实例快照替它清账，存活只认终端流——`TerminalView` 收到 `instance.exited`（带退出码）或致命 `error` 即经 `onExited` 走 `paneStreamEnded`：overlay 面的 pane 只有正常退出（exitCode === 0）才 `closePane`；异常退出（非 0 / 未知，含启动命令报错）与带 `viewExit` 的 pane（启动菜单「查看退出现场」打开，实例本来就已退出）以及 panel 面的 pane 一样只记 `exited`（保留退出现场供查看输出）；弹层右上角「—」收起时 `closeExitedPanes('overlay')` 一并移除已退出的 pane。pane 改指到新实例（会话 resume 换实例）时 `exited` 清掉。**弹出占位对账（2026-12-16 弹窗统一改造）**：`reconcilePoppedPanes`（`term-pane-store.ts`）在 `TerminalPanes` 挂载时先跑一遍、之后随 `weave:popup-changed`/storage 跑——按 `instanceId` 扫描全部非 closing 终端弹窗记录，命中则保留占位并更新 `poppedWinId`，记录没了才 `setPanePopped(paneId, null)` 恢复本地显示（终端流随即报终态：overlay 面移除、panel 面记 `exited`）；弹窗里点关闭（X，`closeTerminalPopupPane`）→ 摘视图并留 `weave:popup-closed:<instanceId>` 标记，主窗消费（`takeClosedFrameView`）即 `closePane`，不挂回主窗。框架页终端窄头在实例已退出（`TerminalView` `onExited`）时于「—」右侧多摆一枚 X（`tasks.webTerminalDismiss`）= 关闭。弹窗模型见 §27。

## §25 实时画面预览（只读，浏览器 / 桌面双源）

把主机上的窗口或页面实时嵌进 dashboard（2026-12-14 落地，计划 `docs/plan/browser-preview.md`；2026-12-15 改为统一画面墙）。**只读**，不做键鼠注入。

- **统一入口（2026-12-15 裁决；2026-12-16 补回悬浮球入口）**：预览面向主机上的 CDP 浏览器与 computer-use 类可视化操作，不绑项目/会话。入口 = 左栏「全局管理」卡片（同项目卡片边框样式）下方的实时画面图标按钮（同项目卡片快捷操作行）+ 右下角悬浮球展开菜单里的实时画面按钮（移动端方便调出）→ 全屏画面墙（`PreviewWall`，`preview-wall-store.ts`）；目标在墙里现选（`LocalPreviewPicker`，`GET /preview-targets` 全机发现：CDP 浏览器全机扫，整个桌面（sidecar `select pid:0` 走 `Target::Display` / Windows `Monitor`；多屏时 sidecar 枚举全部显示器（含 `primary`）分别作为 `desktop:<displayId>` 目标，`select` 带 `displayId` 选对应显示器，老 sidecar 回落单 `desktop`），窗口全机列（sidecar `windows` 带 `all:true` 枚举全机可见窗口；weave 进程树内的排前，外部窗口 `origin:'external'` 在选择器标「非 weave 启动」；sidecar 预检 `capturable` 把 WGC 无法建项的窗口标不可用），本机网页服务仍限会话与实例进程树；入口按钮带可预览目标数角标（与终端按钮同配色）；`PreviewTargetsRefresher` 在有 SSE 客户端时持续现扫（常驻 15s、选择器打开经 `POST /preview-targets/watch` 切 2s 快扫）、目标集合变化才经 SSE `previewTargets` push 帧推绝对值快照，新客户端接入补上次快照再后台对账，选择器打开也立即补上次快照，前端不轮询；前端共享 store（`lib/preview-targets-store.ts`）同一份快照同时喂角标与 `选择画面` 选择器（打开即读，不再重新等扫描；无快照才回落 `GET /preview-targets`）；DevTools 窗口与 `devtools://` 页不入候选）。画面墙可弹出新窗口：独立路由 `/preview-wall`（`PreviewWallPage`），窗口名 `weave-popup:preview:<windowId>`，每次弹出都新开独立窗口；弹出走 handoff 原子移动（主墙写 `opening` 记录 → 开窗 → 目标 ready 但暂不渲染 → 主墙清空并关浮层 → commit → 目标转 active 渲染），被拦/超时回滚保留主墙、commit 后失败记录保留可重开，不双流；主墙满后第 7 个目标自动新开预览弹窗，异步自动添加不 `window.open` 而进 pending 队列并提示；预览弹窗内添加满则继续新开；全局 target 唯一索引跨主墙 + 预览弹窗（含 minimized）；主墙与弹窗共用 `PaneLayoutGrid` + `ScreenPane`，preview pane 支持跨窗拖拽；浏览器关窗默认最小化可重开，应用内 X 显式关闭丢弃该窗 panes；`/preview-wall` 无 `window.name` 书签直开回落主墙，已关闭弹窗自关。详见 §27。目标发现（`GET /preview-targets`）、SSE 自动触发、WS 画面连接均由画面墙/选择器/`ScreenPane` 组件自身绑定，不依赖 dashboard 父组件传参。**目标健康态（2026-12-17）**：`PreviewCandidate` 带 `status`/`reason`，发现阶段轻量探测（CDP `/json/list` 不可达仍列为不可用、sidecar 窗口枚举带 `minimized` 标记最小化窗口、HTTP 探测）给出基础状态；采集器状态事件（`registry` 的 `onStatus` / `attachViewer` 失败、sidecar 2s `tick` 心跳判 stalled/failed）写入 `runtime/screen/lifecycle.ts` 的 `ScreenTargetHealth`，`PreviewTargetsRefresher` 订阅变化即用上次发现结果重算并推 `previewTargets` 快照（不重扫），`GET /preview-targets` 同样叠加健康态；`LocalPreviewPicker` 每行显示状态（可用绿色「可预览」，不可用红字原因：窗口最小化 / 权限 / 调试端口 / 进程 / 采集失败），角标只计可用目标。**采集启动失败竞态（2026-12-18）**：sidecar 先发 `selected` 再发 `error`（如 WGC `Failed to convert item to GraphicsCaptureItem`）时，`DesktopCapture` 记住无等待者的致命错误并在 `start()` 抛出，registry 把失败详情交给观察端，不再被 `starting` 覆盖成 30s 超时。主窗画面墙是 `FloatingWindow`（`components/ui/floating-window.tsx`：Overlay `modal=false` 非模态浮层，不铺遮罩不抢焦点不影响其他操作；标题栏拖动带贴边贴角吸附、四角拖拽缩放固定对角、关闭左侧最大化/向下还原、透明度滑杆用主题色变量（`--w-neutral-950` / `--w-neutral-900`）同步窗口底色与内部子窗口 `ScreenPane` 标题栏（投屏画面区域保持不透明）、几何（大小+位置+透明度）记 localStorage 关闭重开保持；移动端铺满；独立路由仍全屏）。分屏复用共享布局引擎（`popup/core/pane-layout.ts`：网格补位 / 拖分隔条 / 动态容量硬上限 6 格），记录持久化；computer-use 类工具（`computer` / `cua_repl` / Playwright MCP / `playwright-cli`）开跑不自动弹窗；`session-preview-store.ts` 按会话记录活跃提示（120s 活跃窗），会话卡片显示脉动实时画面图标，点击卡片图标选中会话并切到右栏「实时画面」页签；目标选择按**会话进程树**过滤（`GET /preview-targets?sessionId=` → `discoverPreviewTargets` 的 `sessionRootPids`：`combinedInstancesOf` 的会话 pid + `agentInstances.liveBySession` 的 osPid + `paneEnvOf` 的 `WEAVE_INSTANCE_ID` 对应 Runtime Host 实例；只返回树内/认领的 CDP / 窗口 / web 服务，不做桌面兜底；无根进程时返回空，绝不拿别的窗口凑数），PostToolUse 后自动选中可用目标（优先 CDP，其次会话窗口/web，无目标不选）；页签内只显示并保存本会话目标（`SessionPreviewPane`，不读写全局画面墙 panes），选择器也只列本会话目标。`cua_repl` 为 codex 的 CUA MCP 工具，codex 只订阅 PostToolUse；Bash 命令只认真正的 `playwright-cli` 命令，路径片段 `.playwright-cli` 不触发。启动实例预览与远程预览也改为加进这面墙；会话头/右栏内嵌/启动菜单/项目选择器的分散入口已移除。`projectId = 0` 表示主机域目标（不查项目、不读项目覆盖设置）。**脱离进程树的 CDP 认领**：`playwright-cli` 的浏览器由 detached daemon / 脚本进程起步（父进程早已退出、不在任何会话进程树里），只靠树过滤会漏掉它；故会话维度另带 `since`（前端记该会话预览类工具首个 PreToolUse 的时刻，`GET /preview-targets?sessionId=&since=`；刷新后前端参数丢失时服务端从最近 200 条 Pre/PostToolUse 事件推导同一段 10 分钟窗口并优先采用；工具结果文本里出现 `playwright-cli` 或 `--remote-debugging-port=` 也认作预览类工具调用），且对每个脱离进程树的带调试端口浏览器按启动时刻 `startedAt` 查该会话附近（前 2 分钟～后 1 分钟）有无预览类工具调用，有则认领为本会话目标（`listToolEventsBetween` 走会话时间索引）；`startedAt` 落在 `since` 后 10 分钟内的也认领（进程表取 `startedAt`：win32 = CIM `CreationDate`，POSIX = `ps lstart`）。会话维度之外不启用，全局画面墙仍全机枚举。多个可用 CDP 候选取 `startedAt` 最新者（旧浏览器不顶掉新画面）；PostToolUse 自动刷新非手动选择的目标，手动通过「更换画面」选的保留。`ScreenPane` 以 `targetKeyOf` 为 key，换目标即重挂清帧。**会话预览采集隔离**：会话目标带 `scope=session:<sessionId>`，WS/联邦透传 `scope`，`scopedTargetKeyOf` 生成独立采集账与 sidecar；会话预览与全局画面墙同一目标互不影响档位、选窗与采集状态，会话侧采集状态不写全局目标健康。**首帧超时根治**：`BrowserCapture.resume` 先停再重开 screencast——CDP screencast 只在画面变化时出帧，静止页新观察端接上不重开就永远等不到首帧；`isHttpPort` 拒收 4xx/5xx 避免错误页被当成可预览网页。
- **源与采集账**：源按目标类型派生——浏览器源（自起 headless 浏览器 + CDP，或附着已有 CDP 端口）/ 桌面源（该进程的窗口）。一个目标一份采集账（`runtime/screen/registry.ts`，键 `${projectId}:${targetKey}`），观察端按 WS 连接计；无观察者 5s 停流、60s 杀进程，实例停止/删除立即断流。全局上限 `MAX_CAPTURES`、每采集观察端上限 `MAX_VIEWERS_PER_CAPTURE`。**已停止目标快速失败（2026-12-16）**：`ensureEntry` 先做预检——实例桌面源查 `pidAlive(row.osPid)`、`pid` 目标查 `pidAlive(spec.pid)`（`process.kill(pid, 0)`，`EPERM` 算活着），`cdp` 目标 600ms 内探 `127.0.0.1:<port>` 可连；任一不过直接 409（`Instance process is not running` / `Target process is not running` / `Debug port is not reachable`），不 spawn sidecar、不重试。`screen-ws` 的失败路径用 `socket.end()` 而非立即 `destroy()`，确保 failed 状态帧能刷到前端。
- **传输**：浏览器源默认 WebRTC（页面内 `getDisplayMedia({preferCurrentTab})` 出 offer，daemon 用 node-datachannel 应答，媒体直连；ICE 只用 host candidate，捕获浏览器关 mDNS 隐藏、daemon 把残余 mDNS 候选改写成对端可达地址）。**dev 9527 的 Vite 代理必须逐条转发 WS**：`/terminals/ws`、`/screen/ws`、`/screen/signal`、`/federation/screen`（`ws: true, secure: false`）——漏掉时浏览器 WS 握手挂在 Vite 上、30s 后报「画面加载超时」（2026-12-16 实测）。WebRTC 起不来（首帧超时 / ICE 失败 / 对端不支持）**自动切 JPEG 并提示**。桌面源只有 JPEG（sidecar 直出，不提供切换）。JPEG 走 `/screen/ws` 二进制帧 + 观察端 ack 背压（`writableLength` 超 4MB 或上一帧未 ack 即只留最新一帧）。**链路自适应**：5s 一拍统计丢帧率，>30% 降档（宽 ×0.75 下限 640、帧率 −5 下限 5）、<5% 回升，档位经 `{type:'tier'}` 下发显示；手动改档即停自动，`{type:'config',auto:true}` 交还。
- **浏览器源**：headless 浏览器 + 页面级 CDP `Page.startScreencast`，`--use-fake-ui-for-media-stream` 让 picker 自动接受；`Emulation.setFocusEmulationEnabled` + `Page.setWebLifecycleState('active')` 防后台节流。每实例一个进程、每会话一个 page。**主框架导航**（`Page.frameNavigated`）后重设焦点/生命周期并重开 screencast；页面上下文重置让 WebRTC 会话作废，如实报失败由观看端切 JPEG（track `ended` 同路）。
- **桌面源**：内置 Rust sidecar（`packages/screen-capture/`，vendored `scap`：Windows WGC / macOS ScreenCaptureKit / Linux PipeWire·X11），三平台同一份代码，weave 侧零平台 API。**Windows 采集直连 `windows-capture`**（`WinHandler` 整帧 `frame.buffer()` 读回、按 fps 节流），不走 scap 的 `buffer_crop`——后者在部分显示驱动（实测 VMware SVGA/Horizon）上首帧即报 `DXGI_ERROR_DEVICE_REMOVED`（GPU 设备实例已暂停）并在 WinRT 回调线程 panic，进程以 `0xC0000409` 退出、原始 panic 文案漏进 UI；直连后失败作为普通 `capture-failed` 错误返回，不再崩进程。macOS / Linux 仍走 scap。**传输（2026-12-16 改为常驻 TCP）**：sidecar 以 `--data-dir <dataDir> --id <instanceId>` 启动为独立常驻进程，监听 `127.0.0.1:0`，把 `{pid, port, instanceId, protocol, startedAt}` 写 `cache/screen/<fileSafe(instanceId)>.json`；控制走 loopback TCP NDJSON（首行 `hello{token, protocol}`，token = `local/auth.json` 的 `localToken`，之后 `select` / `windows`（`all:true` 列全机可见窗口，否则按 `pids` 进程树过滤） / `config` / `pause` / `resume` / `shutdown`），帧走 `[u32 LE 长度][u8 类型(0=JSON,1=JPEG)][载荷]`。`ready` 带 `state {rootPid, selected, candidates}` 供接管时恢复。旧 stdio 模式保留用于 `discover.ts` 窗口枚举。窗口在 sidecar 内定位（会话进程树 pid 匹配 + 面积取最大；平台 pid 反查 Windows `GetWindowThreadProcessId` / macOS `CGWindowListCopyWindowInfo`），**Linux 例外**：scap 的 Linux 目标是 xdg-desktop-portal ScreenCast，窗口由系统选择框挑、`get_all_targets()` 返回空。
- **sidecar 生命周期**（对齐 RuntimeSupervisor，2026-12-16 改为可跨 daemon 热重载接管）：`DesktopCapture.start()` 先读端点档尝试连接 + `hello` 握手，成功即 `adopt`（同一 sidecar 继续出帧，按 `state.rootPid` 与 `selected` 决定是否复用采集）；失败/无端点才经 `spawnOutsideJob`（Windows WMI `Win32_Process.Create` 断出 Job，POSIX detached 回落）spawn，等端点 8s、握手、发 `config` + `resume` + `select`。**重连**：socket 断开（非窗口消失）发 `disconnected`，按 5 次退避（500ms·2^(n-1)）重读端点重连握手，成功发 `reconnected` 并按 `state` 恢复或重选；耗尽落 `failed` + `exit`。首行 `ready{protocol}` 2s 内不到或版本不符即失败；`select` 超时 20s；2s 一拍 `tick`，3 拍缺 `stalled`、5 拍判死；`shutdown` → 1s 不退 kill；无客户端 60s 自退（`SIDECAR_IDLE_EXIT_MS`），退出前删端点档；daemon 启动 `reapOrphanSidecars()` 保留活着的 pid+port 档（热重载后可接管）、清死进程档与旧版 pid-only 孤儿。窗口消失报 `window-gone` 后退出，不自动换目标。**窗口重选**：`windows` 请求回该进程树的窗口清单，`select` 可带 `windowId` 定点（缺席/已消失回落面积最大者）；自动定位命中多个时 `selected.candidates` 带其余候选，前端工具栏据此出选择器。**生命周期事件总线**：`runtime/screen/lifecycle.ts` 暴露 `subscribeScreenLifecycle(listener)` / `emitScreenLifecycle(event)`，事件 `spawn` / `adopt` / `ready` / `selected` / `window-gone` / `disconnected` / `reconnecting` / `reconnected` / `stalled` / `failed` / `exit` / `destroyed`，供后续逻辑订阅。
- **失败面**：不设采集降级链（不写 gdigrab / PrintWindow / DWM 缩略图）。`permission-denied`（macOS TCC）、`capture-unavailable`（窗口内容尺寸 0×0）与 `window-minimized`（Windows `IsIconic`，最小化窗口 WGC 不出帧，选中后立即报错，前端提示恢复窗口后重试）走独立错误码；scap 内部的 unwrap 由 sidecar 整段 catch_unwind 兜成结构化 `capture-failed`。
- **分发**：二进制是构建产物，物理打进伞包 tgz（不做 optionalDependencies、不做 postinstall 下载——`npm -g <tgz>` 不解析 dependencies）。落 `packages/weave-server/bin/screen-capture/<platform>-<arch>/weave-screen[.exe]`，`pnpm build:screen` 构建并拷贝，pack 按目标平台裁剪且缺产物即失败；开发态回落 `packages/screen-capture/target/release/`。协议版本独立于 weave 版本并握手校验。
- **前端**：`ScreenPane` 是画面墙里的一格（只读，`onClose` 移除该格），状态机 `starting → negotiating → awaiting-first-frame → streaming → stalled → reconnecting(≤3) → failed|closed`，每步有超时与出口，失败可重试、断流保留最后一帧；`<video>` 为主渲染器、JPEG 用 canvas。传输自动选路（浏览器源优先 WebRTC、失败静默切 JPEG），**前端不暴露 WebRTC/JPEG 术语与传输/宽高/帧率选项**；设置页按源（浏览器/窗口）只给清晰度三档（流畅/标准/高清）。**单格显示控制（2026-12-16）**：头部可切换「适应窗口 / 原始大小」——原始大小按帧固有宽高（canvas 帧尺寸 / video.videoWidth/Height）1:1 渲染，容器可滚动；分辨率下拉（流畅/标准/高清，同设置页三档）经 JPEG WS `{type:'config', maxWidth, quality, fps}` 即时下发（WebRTC 会话约束在起流时固定，改档即切 JPEG 通道并带配置）；画面墙每格外框加粗（`border-2 border-neutral-500/80`）与背景区分。**关闭语义与可读性（2026-12-16）**：关一格只移除那一格（`onClose` 只动该 pane，不关墙/独立窗）；`ScreenPane` 头部控件区 `overflow-hidden` 收缩、关闭按钮常显且 `shrink-0`（窄屏/移动端也点得到），头部与状态/等待文字/图标提高对比度（`bg-neutral-900/70`、`text-neutral-100/200/300`）；墙头关闭按钮只关墙或独立窗（tooltip/aria 区分 `closeWall` / `closeWindow`），与格关闭（`closePane`）分开。可用性由 `launchState.preview` 派生（不可用给 `no-browser` / `no-window-capture` / `no-process` 原因）。

## §26 harness 抽象纪律与 API 上下文契约（2026-12-16 评估定案）

> 评估证据与分阶段收敛计划见 `docs/plan/harness-abstraction-convergence.md`（基线已对齐 main `1645d3473`，吸收 `ed5c4e46d..be6fdfc22` 的 36 个提交与 `be6fdfc22..1645d3473` 的 2 个提交）；操作手册 = `.claude/skills/weave-harness-onboarding/`（SKILL.md §0 + references/slots.md 横切规则 12–14）；全仓架构开发规范与提交前自检 = `.claude/skills/weave-repo-architecture-review/`（作为开发规范提供，不挂 git 钩子；架构约束自动化工具留待后续规划）。

- **接入面边界**：core 的 `HARNESS_NAMES` 与 11 张按 harness 分键的表（9 张 `HARNESS_*` + `INJECTABLE_EVENTS` + `TITLE_EFFECTIVE_EVENTS`；其中 10 张 `satisfies Record<Harness,…>`，`HARNESS_SHELL_DISCARD_GRACE_MS` 为类型注解 `Record<Harness, number | null>`）是属性声明（名单、词表、目录、生命周期、会话控制）；`weave-harness/src/<harness>/` 是槽方法实现（25 槽 + `titles` / `memorySink` / `authProbe` 三个非槽面）；server/cli/web 只装配、只传语义参数。新 harness = `HARNESS_NAMES` 加一项 + 填表 + 实现 driver 槽，server/cli/web 零改动（只补装配行）。
- **server/cli/web 禁止项**：`harness === 'claude'` / `!== 'claude'` 分支；`['claude','codex']` 列表；`agent ?? 'claude'` / `?? 'claude'` / `|| 'claude'` / `harness: 'claude'` 静默默认；按 harness 名开新路径；把 harness 专属格式/路径/键形写进 server/cli/web（如 `install/codex-toml.ts` 是薄包装、实现已在 harness codex，按计划 C0 预迁移引用点、S2 删除 server 包装）。缺上下文时由 `sessionId` / `projectId` 查库派生，**缺省由项目已接入 harness 派生（如 `/new-session` 取首个可启动），不回落 `claude`**；派生不出 → 400 并说明，不猜（`/new-session` 无可用可启动 → 501）。错误语义沿用 `/new-session`：非法值 400、未接入 409、已接入但起不了 501；无 `.weave/config.yaml` 的老项目由 `projectHarnesses` 回落注册表首个（当前 claude，带 `inferred`）是存量兼容。
- **API 上下文契约**：同一接口路径 + 显式上下文参数区分后端逻辑——实体维度走路径参数（`/sessions/:id/*`、`/projects/:id/*`），harness 维度走 `?harness=` 或 body `harness`（与 `/harness-config/*?harness=` 一致）。字段名统一 `harness`；旧名 `agent` / `runtime` 已删除（P2 清理，无兼容读），新接口不得再起别名。harness 必填或由实体上下文派生，禁止缺省。组件传实体 id（`projectId` / `sessionId`），服务端查库得路径；`/assets`、`/widgets/fragment` 只认 `projectId`（旧 `path` / `project` 参数已删）；`/visualizations/fragment?path=` 是 fragment 绝对路径（白名单根判界），不是项目路径。枚举从 `HARNESS_NAMES` / `isHarness` 派生（MCP 工具 schema、zod/JSON Schema 校验、矩阵接口）。每个 harness 相关入口（读写）都要有显式上下文；能力与原因随响应下发（messaging 面内不支持通道为 null 时由 `MessagingSurface.unsupportedReasons` 按 `MessagingChannel` 键给原因，其余槽归能力矩阵/对应面字段），前端不按 harness 名判。
- **前端组件复用**：新控件先查 `components/ui/`（22 个基元：AnchorPopover / Tooltip / Input / Button / Card / Table 等；`ConfirmDialog` 在 `components/ConfirmDialog.tsx`）；弹层/对话框走共享基元，不各自 `fixed inset-0` + `createPortal`（P1 新增 Dialog / Overlay 并迁移）；弹窗/分屏/拖拽复用已落地的 `components/popup/core/*` 与 `PopupWindowPage` / `PopupWindowChooser` / `PopupWindowsPanel` / `PaneLayoutGrid` / `usePaneDrag`（`pane-layout.ts` 唯一实现在 `popup/core`）；不新增 harness 专属组件、硬编码 harness 列表或默认 claude；服务端状态统一 TanStack Query + SSE 失效，`useState + useEffect` 只留 UI 态（新增 `useEffect` 内调 API 即违规）；巨型组件按职责拆，picker / 文件浏览 / 预览脚手架合并为共享组件。**超大文件口径（计划 §2.5）**：源码（不含测试/i18n 字典/生成物）≥500 行纳入盘点、≥800 行必须按功能域拆分（登记豁免须用户批准，当前已清零）；域模块持有自己的状态与职责，主文件只做组合与公开入口，禁止整段方法外移 + 同名 wrapper、`xxxIn` 别名等机械搬迁；拆分不改变对外 API 路径与响应形状。
- **web 镜像债（已退役）**：`harness-meta.tsx`（`HARNESS_UI` / `HARNESS_ORDER` / `dotDir`）、`tasks/lifecycle.ts`（`HARNESS_LIFECYCLE` / `HARNESS_COMPACTION` / `HARNESS_SESSION_CONTROL`）与 `lifecycle-mirror.test.ts` 已删除（P1-1 M1b）。元数据经 `/capabilities` 的 `harnesses` descriptor 下发（`web/src/lib/harness-catalog.ts` 统一消费；`harness-catalog-core.ts` 为无 React 依赖纯函数面，供 pet 等独立入口复用）；图标/动效/配色展示资产留 web（`lib/harness-visuals.tsx` 按 `styleToken` 索引，`HarnessIcon.tsx`、`index.css` 动效保留）。statusline 类型直接 `import type` 自 `@weavecode/harness`，运行时词表（颜色/块 token/默认格式/版本）随 `/capabilities` 的 `statuslineVocabulary` 下发，`api/statusline.ts` 不再手抄第二份。访客分享页无 dashboard 凭据，`lifecycle`/`compaction` 由 `/share/:id/session` 的会话摘要随行下发。
- **工具调用展示面（非能力槽）**：`weave-harness/src/driver/tool-preview.ts` 定义 `ToolPreviewSurface`（claude/codex/antigravity 各自 `tool-preview.ts` 实现），把工具事件解析为抽象 `ToolPreview`（`summary/primary/secondary/body/fields/result/diff/opensPreview`）；server `daemon/tool-previews.ts` 在 `/projects/:id/hooks`、分享事件/实时事件与 SSE `event.ingested` 挂 `toolPreview`；web 只按抽象模型渲染（`ConvToolPreview` 气泡、`summarizeEvent` 只读 `summary/result`、`isPreviewTool` 只看 `opensPreview`），不认工具名/输入键形。
- **后端复用**：`daemon/start.ts` 与 `daemon/dev-entry.ts` 只调 `daemon/boot.ts` 的 `bootDaemon`（启动生命周期与公共装配已收口；`runStartupLifecycle` / `UPGRADE_TASKS` 在 `daemon/startup-lifecycle.ts`；tracker 装配在 `daemon/boot-trackers.ts`）；`hooks/message-deliverer.ts` 按通道/职责拆分并保持唯一裁决单点（`hooks/delivery/*`）；`weave-harness/src/driver.ts` 的能力槽接口按槽域拆在 `driver/*.ts`（`driver.ts` 保留 `HarnessCapability`/`HarnessDriver`/`HarnessRegistry` 与 re-export）；`web/src/pet/main.ts` 按功能域拆为 `pet/{host,data,aggregate,bubbles,window,controls,menu,stage,transition}.ts`；`daemon/claude-liveness.ts` re-export 壳删除、判活统一走 `weave-harness/src/shared/liveness.ts` 与 `combinedLivenessOf`（含 `readable` 并账与活 headless 实例）；`install/global-config.ts` 的 skill/plugin 聚合按槽枚举，不按 claude/codex 分支；`rpg/provisioning.ts` 的 claude 目录拼法归 provision/asset 面；CLI 侧同样按槽装配（`packages/weave-cli/**`）；后端超大文件按计划 §2.5 按功能域拆分，共享格式/键序/裁决保持单点。
- **验收自检**：grep 本次改动无 harness 名分支（`=== 'claude'` / `!== 'claude'` / `(asset|plugin|pluginState)Surface(For|Of)('claude')`）/ `?? 'claude'` / `|| 'claude'` / `harness: 'claude'` / `['claude','codex']` / `/.claude/` / `enum: [...]` / 新别名（存量 DB 迁移与测试夹具除外）；每个 harness 相关入口（读写）有显式 `harness` 或实体上下文，缺上下文 400、错误语义 400/409/501 正确；前端复用 `components/ui/`（含 `table.tsx`）与 `components/ConfirmDialog.tsx`、弹窗/分屏复用 `components/popup/**` 共享模型、无新增 `useEffect` 内调 API、无 `fixed inset-0` + `createPortal`、无自建 Dialog/Overlay；能力闸（messaging 面内不支持通道由 `MessagingSurface.unsupportedReasons` 给原因，其余归能力矩阵/面字段）；根 `npx tsc -b` + 各包 `npx tsc --noEmit`（core 先于 harness）+ web `npx tsc --noEmit` + 相关 vitest（`--maxWorkers=1 --dir <主工作区>`，PowerShell 通道）全绿；活体验证只读探针，daemon 由用户手动启动（不代启、停要优雅），测试隔离不碰真实配置/令牌/超级代理仓。

## §27 弹窗窗口统一模型（会话 / 终端 / 实时画面）

2026-12-16 落地。三类弹窗严格分离，不混用窗口/记录；只支持 schema 3，不读旧 schema 2 / 旧窗口名 / 旧 channel。

- **记录模型**（`web/src/components/popup/core/types.ts`）：`PopupWindowRecord` schema 3，`kind: 'conversation' | 'terminal' | 'preview'`，`groupKey`（conversation = `project:<projectId>`；terminal / preview = null），`state: 'opening' | 'active' | 'minimized' | 'closing'`，`panes` 以稳定 `paneId` 为键（conversation 含 `sessionId` / `internalTerminal?`；terminal 含 `instanceId`、`sessionId?`；preview 含 `target` / `targetKey`），`layout`、`capacity`、`gridShape`、`ownerToken`、`revision`、`handoff?`。localStorage 键 `weave:popup:<windowId>`，变更事件 `weave:popup-changed`；窗口名 `weave-popup:<kind>:<windowId>`，路由沿用 `/pane-frame`（会话/终端）与 `/preview-wall`（实时画面），页面按记录 kind 选渲染器。每窗只放本类型 pane。
- **唯一记录写入者**（`popup/core/records.ts`）：CRUD、attach/detach/move/reclaim/adjust/finish、孤儿与空窗清理、minimized/closing 状态、ownerToken claim 校验、变更派发。最后一扇 pane 被摘即删记录并通知主窗，不留空 active 记录。
- **策略纯函数**（`popup/core/policy.ts`）：`gridShapeFor(kind, viewport)` / `capacityFor(kind, viewport)` 按视口与各 kind 最小 pane 尺寸动态计算网格与容量（移动端 `{cols:1, rows:2}` = 2，桌面标准 6，硬上限 6）；`groupKeyOf`、`paneKeyOf`、`findWindowContaining`、`activeFillCandidates`、`pickWindowFeatures`、`windowNameOf` / `parseWindowName`、`projectLabelsOf`。resize 缩容不驱逐已有 pane，只拦新增；容量变大不自动回迁。
- **窗口生命周期**（`popup/core/window.ts`）：`openPopupWindow` / `openPopupWindowWithPanes` 创建 `opening` 记录并 `window.open`，被拦回滚删记录；`claimPopupForPage` 置 `active` + ownerToken（sessionStorage），重复 claim 拒绝；`pagehide` 默认转 `minimized` 保留 panes/layout，`pageshow.persisted` 重新 claim；应用内 X 显式关闭置 `closing` 后删记录，`pagehide` 不复活。BroadcastChannel `weave:popup-lifecycle` 承载 ready/focus/close 等事件，ready 按 `windowId` 定向，移除 `popup.closed` 轮询与全局 ready 键。
- **打开与聚合**（`popup/core/open.ts`）：`openPopupPane(kind, pane, opts)` 先全局幂等扫描同 kind 非 closing 窗口（含 minimized，跨 groupKey）→ 命中则聚焦/重开；否则在 active 同 kind 候选（conversation 同 `groupKey`）中找空位，单候选自动、多候选经 `PopupWindowChooser`（含「新开窗口」），满/无候选自动新开同类型窗口；被拦 toast 且源 pane 不动。自动分组只用于会话弹窗；终端/预览是全局池，不按项目分窗；窗口标题项目 tag 从 panes 派生。
- **跨窗同步与拖拽**（`popup/core/sync.ts`、`popup/usePaneDrag.ts`）：BroadcastChannel `weave:popup-sync`，多订阅者 presence/drag/offer/ack/commit/commit-ack/abort/flash；弹窗之间只校验 `pane.kind === 目标窗口 kind`，不按项目过滤；拖到已满窗口拒绝并 toast，不 fallback popout；拖出空白桌面在 `pointerup` 同步 `window.open` 新开；两阶段 offer→ack→commit→detach，目标关闭/超时源保留 pane；主窗 panel 仍按项目，跨项目拖入拒绝。presence 并集由 `popup/core/presence.ts` 合并多订阅者。
- **共享布局与壳**：`popup/core/pane-layout.ts`（布局树、网格补位、孤儿清理、几何/命中）只此一份；`popup/PaneLayoutGrid.tsx` 按几何绝对定位 pane 槽位、分隔条、拖拽落点预览，pane 以稳定 `key=paneId` 渲染不 remount；`popup/compose/PopupWindowPage.tsx` 是通用弹窗壳（claim、订阅、容量 resize 回写、webInstance 对账、presence、drop offer、渲染）；`PopupPaneView` 映射到 `ConversationPane` / `TerminalView` / `ScreenPane`。核心层不 import `tasks/`、`PreviewWall`、`ScreenPane`；`ScreenTarget` 抽到 `popup/core/screen-target.ts`。
- **终端弹窗**：纯终端 pane，无 conversation seed；`sessionId` 可选（独立/overlay 终端不造假 id）；terminal 视图 key 统一 `terminal:<instanceId>`；`webInstance` 跳过无 sessionId 终端，换绑 rekey 保留 paneId/布局；`reclaim` 按 `{kind:'terminal', instanceId}` 逐扇摘；`flashPane`/`frameHasTerminalView` 按 instanceId；框架页一律窄流，零会话视图 `eventsUrl` 带空 `sessionId=` 哨兵；`session-status-store` 用 `isPopupWindowRoute()` 判据。主窗 `term-pane-store` 按 instanceId 扫描全部 active+minimized 终端记录维护占位，`takeClosedFrameView` 消费显式关闭标记。
- **会话弹窗**：`TasksPanel.poppedConvs` 全局扫描所有非 closing conversation 弹窗建立 `sessionId → {windowId, paneId}` 映射；`reclaimConversation` 从记录 `internalTerminal` 写/清 carry 并写 reclaim 标记，主窗只在 reclaim 标记下消费 carry 接回；关闭 pane/窗口不自动接回。会话内 web terminal TUI 依附对话页面，布局冻结不动，不计入容量/pane 模型；`ConversationPane` 将 `termInstance` 持久化到 pane `internalTerminal`，presence 合并上报；`SessionList.poppedSessionIds` 读新记录并过滤可选 `sessionId`。`showWebTerminal` 主窗入口：已有同实例终端弹窗→聚焦/重开；已有会话内终端覆盖视图→聚焦会话弹窗；否则主窗 panel 打开。
- **实时画面弹窗**：主墙仍是主窗 overlay host 状态（`preview-wall-store.ts`），预览弹窗是独立 `kind='preview'` 记录；全局 target 唯一索引跨主墙 + 弹窗（含 minimized）；主墙满后第 7 个目标手势内自动新开弹窗，异步自动添加进 pending 队列并 toast；主墙「弹出新窗口」走 handoff 原子移动（opening → 目标 ready 不渲染 → 主墙清空关浮层 → commit → 目标 active 渲染），被拦/超时回滚；预览弹窗内添加满则继续新开；浏览器关窗默认最小化，应用内 X 丢弃该窗 panes；`/preview-wall` 无 `window.name` 书签直开回落主墙，已关闭弹窗自关；standalone 不建全量 SSE、不拉全量会话、不自动添加。
- **多窗口闭环**：`PopupWindowsPanel` 是全局管理卡片快捷行里实时画面按钮右侧的图标按钮（与实时画面按钮同形，带窗口数角标），点开贴按钮弹层列出 active + minimized 窗口（kind、项目 tag、pane 数、状态），支持聚焦/重开/显式关闭；`PopupWindowChooser` 承载多候选选择；`PopupWindowPage` 处理 focus/flash/close 事件。自动填充候选把刚 `opening`（无 handoff）的窗口也算在内——第一扇弹窗页面尚未 claim 时连续弹出同项目会话仍贴进同一扇，不再各开一窗。事件驱动，不设后台周期轮询。
- **SSE / 会话状态**：`lib/sse.ts` 的 `paneSessionIds()` 解析新窗口名与新 key schema 3，conversation 弹窗返回会话 id 集，terminal 弹窗空窄流，preview standalone 走空哨兵窄流（仅 push/invalidate，不建全量流）；`paneNarrowSessionIds()` 用 `['']` 空哨兵区分「零会话」与主窗全量，实际 ids 与空哨兵分开比较避免重连循环；`session-status-store.tsx` 拆 `isPopupWindowRoute()` / `isStandalonePreviewRoute()`，pane 模式不拉全量 sessions，`patchRows([])` 直接跳过，standalone preview 早退。

## §28 进程注入（全局可配置规则）

2026-12-16 落地（用户要求：全局管理增加动态配置的进程注入口，通用配置化并暴露 skill 与 MCP 配置口，内置 CDP 与其他注入；覆盖范围确认「只要由 agent 启动的进程都能走覆盖即可」）。

- **配置模型**（`daemon/settings.ts`）：`settings.processInject = { enabled, rules[] }`，规则 `{ id, name, description?, enabled, builtin?, match: { command?, argsAll?, argsNone?, env? }, inject: { args?, env? } }`。`command` 对可执行文件 basename 做大小写不敏感正则；`argsAll` 每条正则须命中至少一个参数；`argsNone` 任一命中即不匹配；`env` 精确匹配当前环境变量。`inject.args` 追加参数（幂等：`--flag=value` 已存在 `--flag` 或 `--flag=任意值` 时跳过，裸 flag 已存在也跳过），`inject.env` 覆盖写入。`normalizeProcessInject` 白名单化：非法正则/重复 id/缺匹配条件/缺注入动作的规则丢弃；匹配条件至少需 `command`/`argsAll`/`env` 之一（`argsNone` 单独不算）。内置规则 `builtin-cdp-chromium` 匹配 `(chrome|msedge|chromium|chrome-headless-shell)` + `argsAll: ['--remote-debugging-pipe']` + `argsNone: ['--remote-debugging-port']`，注入 `--remote-debugging-port=0`。
- **快照与生效**：daemon 启动（`start.ts`/`dev-entry.ts` 在 `setDaemonSettingsDb` 后调 `syncProcessInjectConfig`）与保存设置/规则时写 `<data>/cache/process-inject.json`（`daemon/process-inject.ts`，原子 tmp+rename）；hook 与 server 都读这一份，按 mtime/size 缓存。`spawnHeadlessInstance`（Runtime Host 会话与 launch 条目共用执行核）在 spawn 前：`withProcessInjectEnv` 把 `NODE_OPTIONS` 追加 `--require "<hook.cjs 正斜杠路径>"`（Windows 反斜杠会被 Node 解析器当转义，必须转正斜杠并加双引号）并设 `WEAVE_PROCESS_INJECT_CONFIG` / `WEAVE_PROCESS_INJECT_ACTIVE=1`；`applyProcessInject` 直接对本次 spawn 的 command/args/env 应用规则（覆盖 weave 直接启动的非 Node 进程）。总开关关闭或快照不存在时不挂 hook、不应用规则。
- **Node preload hook**（`packages/weave-server/res/process-inject/hook.cjs`，随包 `res` 分发）：仅当 `WEAVE_PROCESS_INJECT_ACTIVE=1` 自动 patch `child_process.spawn/spawnSync/execFile/execFileSync`，按 command basename + args + env 匹配规则并合并注入；`execFile` 的回调签名（`args` 为数组 + `options` 为回调）保持透传。覆盖 agent 进程（Node 系）及其 Node 后代进程（如 Playwright CLI 启动 Chromium）；非 Node 子进程链（shell 内直接起进程）只能继承 env 注入，无法拦截 args；外部终端窗口手动启动的进程不在覆盖范围。
- **配置入口**：web 有两个独立设置页（不是同一页两个入口）：① **功能设置** `GlobalSettingsModal`（全局管理卡片实时画面按钮右侧配置按钮打开）= 进程注入（首位）/实时预览/会话策略/宠物/联邦/AI/导出；② **系统设置** `SettingsModal`（右上角齿轮打开）= 通用（语言/缩放）/服务（终端/焦点/hooks/开机自启/访问地址）/数据保留与清理/每日备份/通知/关于。两页共用 `SettingsShared.tsx` 的 `SettingsSection`/`FieldLabel`/`SecretKeyInput` 与同一套草稿语义：改动只进本地 state，分段标题与左栏导航显示「已修改」标记，页脚提示未保存修改；保存各自只提交拥有的段，后端 `PUT /settings` 部分段合并生效（`backup` 字段级合并、`processInject` 归一化、缺席段继承现值）。进程注入段为受控草稿组件 `ProcessInjectSection`（总开关、规则列表启用/编辑/删除、新增规则、恢复内置规则；表单校验正则/KEY=VALUE/匹配与注入完整性；恢复内置规则用 GET /settings 随行下发的 `processInjectBuiltins` 在草稿态合并）。`BackupSection` 为受控草稿（不再即时 `PUT /backup/settings`），字号缩放保存时应用；通知通道 CRUD/测试、数据清理、备份运行/还原、联邦 peer 操作等动作类入口仍即时执行。REST：`GET /process-inject`、`PUT /process-inject`、`POST /process-inject/reset-builtins`（`routes/settings-statusline.ts`）；`/process-inject*` 在 `isPublicRequest` 豁免段内，路由自把认证闸：dashboard 凭据（cookie/x-weave-local）或项目 Bearer token（`deps.projects.getByToken`）放行，否则 401。`PUT /settings` 保存后写规则快照并推 `settings` invalidate。MCP：内置服务 `weave-process-inject`（`/mcp/process-inject`，`daemon/mcp/process-inject.ts`）三工具 `process_inject_get/save/reset_builtins`（单条增删改由调用方读—改—存），工具面转发 REST；`BUILTIN_MCP_SERVERS` 第七枚（通用面，项目 token 可调；超级代理仓项目档自动配置）。Skill：内置包 `weave-process-inject`（`core-skills`，claude+codex，默认用户级安装 `DEFAULT_USER_SKILLS`），文档写清规则形状、幂等、覆盖范围与 REST/MCP 用法。

## §29 转录派生事实库（通用版本化存储）

2026-12-19 落地。旧会话的转录派生面（旁白、回退点/回退标记、命令回显、widget、prompt 来源）不再各自每次从 offset 0 扫描整份转录，改为由独立模块 `@weavecode/transcript-store` 维护可重建的版本化事实库。

- **模块边界**：`packages/transcript-store` 只依赖 `node:sqlite`，不依赖 weave 其他包；`store.ts` 管表/事务/快照查询，`ingest.ts` 管文件分块摄入与增量/重建判定，`mcp.ts` 提供结构化只读 MCP 工具实现（`transcript_snapshot` / `transcript_query_facts` / `transcript_list_sources` / `transcript_stats`，带 input/output JSON Schema 与 `structuredContent`；**当前不注册进 daemon**）。缓存库路径 `<cache>/transcript-store.sqlite`（`getTranscriptStorePath`），`synchronous=off`（可重建缓存）。
- **数据模型**：`transcript_sources`（scope/sourceKey/harness/generation/fileIdentity/ingestedOffset/ingestedSeq/projectorState/checkpointHash）；`transcript_events`（append-only 行事件）；`projection_facts`（`kind/key/seq/born_seq/retired_seq/at/payload_json` + 快照/键/时间/seq 索引）。读视图可见性 = `born_seq <= snapshot AND (retired_seq IS NULL OR retired_seq > snapshot)`；回退通过 `retire` 把旧事实标 `retired_seq` 并插入新分支事实，旧快照仍可见旧分支。`commitIngest` 单事务提交事件/事实/退休/游标，`reset` 重建 scope。
- **摄入**：`ingestTranscriptFile` 异步分块读完整行（尾部半行留待下次），按 `fileIdentity` + `size >= offset` + offset 前/后 64KiB 校验和 + projector 状态恢复判定增量，否则 generation+1 全量重建；默认 10k 行分块提交并让出事件循环，中间批不写 projector 状态、最终批一次写入（中途崩溃下次因状态缺失自动重建）。
- **harness 投影面**：`weave-harness/src/driver/transcript.ts` 定义 `TranscriptProjectorSurface`（非能力槽，harness 只负责解析与回退语义）；claude 实现 `claude/transcript-projector.ts`，Buffer 级预筛 + 惰性解码，产出 `narration` / `rewind_point` / `rewind_mark` / `command` / `command_output` / `widget_call` / `widget_result` / `prompt_origin`，复用 `rewind.ts` 的 `stepRewind` 与回退状态；`rewind.ts` 导出 `createRewindState` 与 Buffer 版链记账，链账批量裁剪避免 O(n²)。`prompt_origin` 带正文指纹 `promptDigest`（跨会话消息剥外围说明头尾后取原文 sha256）：运行中插队的补充消息会复用当前轮 promptId，server 必须按 `promptId + promptDigest` 双键对齐，防止定时任务回合里用户插的话被染成「定时任务」；投影器状态版本 3 触发旧缓存重建。
- **server 接入**：`daemon/transcript-store.ts` 的 `TranscriptStoreService` 按会话串行摄入；旁白、回退、回退点、命令执行、widget、prompt 来源路由优先读 store，store 不可用/无投影面时回落原有扫描路径；daemon 优雅停机关闭句柄。实测 321MB / 138898 行：分块摄入 3.8s，查询毫秒级（narration 46–69ms、rewind_point 9–13ms、widget 11–15ms、prompt_origin 3–5ms）。
- **清理对齐**：会话删除（手动 DELETE、自动清理、宿主丢弃空壳会话）与项目归档经 `TranscriptStoreService.deleteScope` 清对应 scope；`SessionSweeper` 每轮按 `allSessionIds()` 回收孤儿 scope；项目注销（`unregisterProject`）在删会话行前收集 sessionId 并删 scope；`UploadRepository.removeMany` 删上传件时同步清 `event_images` 指针（`event_id` 外键随 `hook_events` 级联删）。**保留期沿用全局 `events.retentionDays`**（不新增配置）：`TranscriptStore.pruneBefore` 删除 `at < cutoff` 的派生事实及对应行事件，保留 source 游标避免重扫旧转录；`SessionSweeper` 每轮调用 `TranscriptStoreService.pruneExpired`（每天至多一次），设置保存时 `resetPrune` 立即生效，重建（rebuilt）后也按当前 cutoff 裁剪。缓存库属 `cache/` 可弃档，整库删除后按需重建；设置页「存储清理」目前只统计 uploads 与 visualizations，不含 transcript-store 缓存。

## §30 全局搜索（四路分组懒加载）

2026-12-19 落地。全局搜索（Ctrl+K）由「一次聚合固定上限」改为「四路各自游标分页 + 有界会话缓冲」，查询语法解析仍归 `daemon/search-query.ts` 一处。

- **查询语法**：`terms`（裸词 AND / `"引号短语"` / `-排除`）+ 范围筛选 `:project:<名|id>`（可多枚并集）、`:session:<名|id>`（与项目级联，会话更精确；冲突时前端标红项目 token 且不检索）+ 内容范围 `:file` 文件名 / `:content` 文件内容 / `:chat-message` 会话内容；无内容范围限定 = 四路全搜。
- **API**：`GET /search?q=&group=sessions|messages|files|content&cursor=&limit=&budgetMs=` 返回 `{ q, group, searchId, items, page: { hasMore, nextCursor, nextOffset, total, truncated, pending, skippedProjects } }`；`limit` 默认 20 上限 100、`budgetMs` 默认 1500 上限 5000；游标过期/不匹配回 410 `cursor_expired`。无 `group` 的聚合形态保留给联邦 `search` 与旧调用方（旧字段 + `pages` 元数据），`limit+1` 判 `hasMore` 不再用 `>= limit` 误判截断。
- **会话缓冲**：`daemon/search-session.ts` 的 `SearchSessionManager`（按 `hookEvents` 实例 WeakMap 隔离）以 `mode + ALS scopeKey + 归一化查询` 为键缓存；滑动 TTL 60s、LRU 32、单组上限 300 条、总字节 16MB；四组各自独立 runner 并行，首个请求按 `budgetMs` 返回已有结果 + `pending`，后台继续扫描；同一键单飞；无等待者且未交付过结果 2s 后中止扫描；游标编码 `{v,sid,g,o,qf}`，查询或范围变化即 410。
- **四路实现**：会话名 = 全量已生效标题会话（ALS 下推 SQL）+ 匹配质量/活跃排序；聊天记录 = 转录 rg 流式 JSONL（`rgLines` 文本输出 + `rg -P` PCRE 预筛：对话行过滤器归 harness `TranscriptProbeSurface.conversationLineFilter`，`conversationTextOfLine` 只收 user/assistant 文本分区，工具调用/结果/thinking/系统行不解析不输出；命中即推、提前停枪、全局 rg 并发闸 6、单枪超时 8s），转录清单按会话/项目/ALS 过滤，rg 不可用回落 SQL 兜底（terms/excludes/项目/会话过滤下推 SQL，先过滤再 LIMIT），命中带稳定 `hitId`（`transcript:<normPath>:<line>` / `event:<eventId>`）；文件名 = 独立 LRU 16 的搜索索引（`searchIndexFor`：有快照先端旧账、指纹或年纪不符后台增量刷新（限并发 2），从没建过才现建；构建失败的项目计入 `skippedProjects`）+ 跨项目按 `(rank desc, len asc, path asc, projectId asc)` 合并；文件内容 = 有界项目池并发 4、逐项目 rg 超时 3s 只标 `truncated` 不拖全局、单项目上限 40。
- **前端**：`CommandPalette` 按功能域拆为 `components/command-palette/{types,query,rows,use-palette-search,ResultGroups,RowPreview,RowBits}.tsx`；四组各一条 `useInfiniteQuery`（`queryKey: ['search', group, debouncedQ]`，`staleTime/gcTime: 0`、`retry: false`，游标来自 `page.nextCursor`），防抖复用 `useDebouncedQuery`，不再手写 setTimeout/seq/AbortController；`RowPreview` 用 `useQuery` 拉上下文；每组末尾有「加载更多 / 加载中 / 失败重试 / 搜索中」行，只有最后一个非空组在用户滚动后（armed 闸 + IntersectionObserver root = 列表容器 + rootMargin 200px）自动续拉；页未满且 `pending` 时自动续拉；上方组追加结果时按首个可见行做滚动锚定；键盘导航用 `activeKey`（含 footer 行，末行可触发加载更多）、输入法组合态不拦截、Esc 分层（补全 → 预览 → 关闭）且阻止冒泡避免 Overlay 双重关闭；触屏行高 ≥44px；只有筛选条件、没有实际检索词时（`hasSearchTerms` 判据，限定词/排除词不算）不发任何搜索请求、不显示结果区。聊天命中在触屏/移动布局下直接跳会话（跳过行内预览），把查询首词经 `conv-text-filter-handoff` 预填到会话页文字筛选，并在移动端自动展开会话抽屉；桌面端仍点击展开预览，「打开会话」/ Shift+Enter 同样带词跳转。
- **联邦/MCP**：联邦 `search` 服务参数扩 `group/cursor/limit/budgetMs`（复用 `searchGroup`），MCP `search` 工具同步可选参数；聚合形态仍返回 `{ q, sessions, messages, files, content, truncated, pages }`。
- **不做**：本轮不建持久 FTS 索引（后续阶段在 `transcript-store` 内做 trigram FTS5 落 `cache/`，触发条件：聊天搜索 p95 > 1.5s 或 rg 超时率 > 5%、转录总量 > 1–2GB、活跃会话 > 50–100）；不新增 SSE/WS 搜索流、不做虚拟列表/全局无限滚动、不追求精确总数。

## §31 架构分析（WAI）M0/M1：基线、缓存索引与 Provider 平台

2026-12-22 落地（`WAI-Implementation-Plan.md` M0/M1a/M1b；用户裁决：CLI 用短名 `weave arch`、缓存落点显式 `architecture.cache.location: project|global` 默认 project 不自动探测、5 条规则先在 M2 校验后再以 `proposed` 提交）。全部入口只读代码与 git 元数据，不执行项目 scripts/构建/测试，不隐式联网或安装。

- **CLI**（`weave-cli/src/commands/architecture/`）：`weave arch baseline`（M0 只读基线，stdout 默认 Markdown、`--json` 确定性 JSON、`--out` 写 `baseline.json/md`、`--write` 只落 `proposed` 提案草稿）；`index/status/reindex`（写/读项目缓存库，要求项目已注册；`status --lazy=false` 只读不触发索引；锁冲突 `index-busy`）；`providers list|install|remove`（显式 npm `--prefix <data>/architecture/providers`，Windows 优先 `node_modules/npm/bin/npm-cli.js`，`--dry-run` 只打印固定命令；安装后立即 discovery/校验，不可用退出码非零并提示 remove）。
- **缓存与快照**：项目缓存库 `.weave/architecture/cache/architecture.sqlite`（或设置 `architecture.cache.location=global` 落 `<cache>/architecture/<projectId>/`；UNC 标 `wal-unreliable`、不可写标 `cache-unwritable`）。`persistence/schema.ts` v1 表：`workspaces/index_snapshots/active_snapshots/snapshot_files/symbols/edges/evidence/analysis_cache`；`synchronous=NORMAL`、`busy_timeout`、损坏隔离重建；`snapshot-store.ts` 原子发布（building→ready/partial + active 指针切换、失败保留旧 active、boot 恢复 building→failed、每 workspace 保留 2 代发布快照）、`analysis-cache.ts` LRU 预算；归档/删除清 project+global 两处 cache、保留 `.weave/architecture/` 知识文件；init 生成 `.weave/architecture/.gitignore` 只忽略 cache、托管 git exclude 与 `.weave/.gitignore` 迁移允许提交知识。
- **索引管线**：`architecture/index/{discover,pipeline}.ts` 安全扫描（跳过 `.weave/` 等、敏感/二进制/超限跳过、symlink 边界、非 git 回退）、内容 hash/workspace/provider/config 键复用与缓存；Provider 产物写入时带 `provider_id/provider_version/analysis_level/source`（语义 Provider = `static-semantic/compiler`）；**无可用语言 Provider 时拒绝索引**（`provider-required`，不保留 builtin-basic 正则兜底），缺少有安装映射的语言标记 `semantic-provider-missing`，Provider 失败按文件标未解析并加 `provider-failed:<id>`；文档（Markdown）继续由内置 `builtin-document` 解析。
- **Provider 平台与一键安装（2026-12-24）**：`core/architecture/provider.ts` 是 manifest/协议/状态纯类型权威；`providers/manifest.ts` 校验 `weave.provider`（schema/protocol=2、semver engines、languages/extensions、transport=wai-jsonrpc/lsp、entry `./` 包内 realpath ≤1MiB、capabilities 必含 symbols/workspaceIsolation、limits、requires.externalBins 必需缺失 incompatible/可选缺失 degraded）；`discovery.ts` 按 prefix > settings `extraPaths`/`extraPackages` > 全局 sibling > `npm root -g`（仅 `weave-provider-*`/`@weavecode/weave-provider-*`，懒探测缓存 5 分钟）取最高优先级，同 id 记录 `shadowed`，结果缓存 30s，`rescan` 强制刷新；不扫项目 `node_modules`。`provider-host.ts` 以 `process.execPath --max-old-space-size` spawn 子进程，NDJSON JSON-RPC（`initialize/detect/analyze/shutdown`、`$/cancelRequest`），env allowlist（不传 secret/NODE_OPTIONS）、cwd=Provider 入口目录（不占用项目/worktree 目录，便于 Windows 清理）、`shell:false`、超时/取消/崩溃隔离、stderr 尾 8KiB；`validateProviderFileResult` 校验 file/contentHash 与符号/边枚举/span；运行时租约账 `<cache>/architecture/provider-leases.json`，boot 清理死 pid。**一键安装**：`providers/installer.ts` 按检测到的项目语言映射推荐包（`recommended` 随 `/providers` 下发，源自 core `RECOMMENDED_PROVIDER_PACKAGE`）；开发模式（检测到 weave 仓 `packages/weave-provider-*` 或 `WEAVE_ARCH_WORKSPACE_ROOT`）把本地包及 `@weavecode/weave-provider-*` 闭包改写 `workspace:` 依赖、按当前平台裁剪可选 native 包、清空 scripts 后 `npm pack` 成临时 tgz 再 `npm install --prefix <providers>/`，安装完把 prefix 依赖写回版本号；发布模式直接 `npm install --prefix` 推荐包。`POST /projects/:id/architecture/providers/install` 仅限本机 dashboard 凭据，单飞防并发（`provider-install-busy`），完成后强制重新 discovery；无快照时通过 `scanProjectFiles` 按扩展名检测项目语言供安装选项与 `coverage` 使用。
- **TypeScript Provider**：独立 npm 包 `@weavecode/weave-provider-typescript`（独立 semver，不参与全仓锁步/伞包；`pnpm-lock` 记 workspace importer；发布脚本 `scripts/release-provider.mjs` 校验自包含后 build/test/pack/publish；伞包 `pack-weave` 断言不含 Provider 与 `typescript`）。`src/analyze.ts` 用 TypeScript Compiler API：有 tsconfig 且规模允许走 `static-semantic` Program（自动解析 extends/include/exclude/paths/baseUrl；noEmit），否则/语法错误仍走 L1 并报 diagnostics；符号 key `ts1_`/文件 `ts1f_`（syntax-location-v1），边覆盖 imports/exports/extends/implements/loads-dynamically，带 typeOnly/reExport/evidence；`provider.ts` 实现 stdio JSON-RPC 与 cancel/exit。
- **REST**：`/projects/:id/architecture/{status,overview,reindex,symbols,evidence,providers,providers/rescan,providers/install,snapshots[/:sid/{files,symbols,edges}]}`，沿用项目 Bearer 作用域与错误 envelope（`providers/install` 拒绝项目令牌）；`DataKey 'architecture'` 失效帧；`settings.architecture` 段（enabled/cache/providers/semanticReview/hookContext）经 `PUT /settings` 合并；`architecture.enabled=false` 返回 503。M1 不含 LSP/SCIP、多 Worktree overlay、治理 YAML、MCP、Web 页面、AI 语义审查。
- **Graph Projection（2026-12-23，schema v5）**：`persistence/graph-projection.ts` 维护不可变快照的查询加速层，不是第二事实源。`graph_projections` 主键 `projection_id = sha256(projectId|workspaceId|snapshotId|projectionType|configHash)`，外键绑定 workspace/snapshot（删除/保留级联清理，`pruneGraphProjections` 兜底）；`projection_type` 为 `module-deps|package-deps|file-metrics`。依赖投影由 `ensureDependencyProjection` 从 `edges JOIN symbols` 聚合出节点、边、邻接（`graph_projection_adjacency`，供后续 bootstrap/expand 方向查询），configHash 含 approved modules 的 id/name/includedPaths/excludedPaths 指纹，模块知识变化自动生成新投影并删除同快照旧 config 投影；文件指标投影由 `ensureFileMetricsProjection` 用一次 SQL 预聚合写入 `graph_projection_metrics`。投影构建在事务内原子落盘、失败回滚保留旧快照，`buildDependencies`/`buildComposition` 命中投影后不再逐请求扫全量边/符号；无快照登记行的历史夹具保留原始查询路径。缓存库 `journal_size_limit=64MB`，批量索引结束 `wal_checkpoint(TRUNCATE)`。
- **图查询 API（2026-12-24）**：`graph-query.ts` 暴露 `GET /projects/:id/architecture/graph/bootstrap` 与 `/graph/expand`。bootstrap 默认从 module-deps 投影按 `count DESC, from, to, relation, edge_id` 分页返回边及其端点节点，支持 `relations` 逗号过滤、`limit`（默认 200/上限 500）、`cursor`（base64url `{o}`，坏游标 400）；传入 `depth`（1–10）切换为**绝对层级模式**：注入项目根节点 `project:root`（kind `project`，level 0），source 模块/包为 level 1，按依赖边 BFS 逐层编号并只返回 `level <= depth` 的节点/边（root→顶层 source 的 `contains` 边始终保留），无 `nextCursor`/`hasMore`，节点/边上限 1500/4000（truncated 标记），响应带 `depth` 与节点 `level`；expand 以 `nodeId` 查 `graph_projection_adjacency` 并按 `direction(in|out|both)`/`relations` 过滤，返回 center 与邻居节点、边，缺失节点 404 `graph-node-not-found`。两端点响应带 `projectionId/nextCursor/hasMore/caps/warnings` 与节点/边的 evidenceRefs；`/map` 保持既有形状并由 buildDependencies 命中投影。
- **内置文档 Provider（2026-12-24）**：`builtin-document`（Markdown/MDX 标题/链接/行内代码引用解析）以 `source:'builtin'` 出现在 discovery diagnostics 与 coverage（markdown available），可在 `providers.disabled` 停用（停用后 pipeline 跳过文档解析）；它不计入「至少一个外部语言 Provider」索引门槛。Web Provider 面板展示内置来源，覆盖统计含 markdown。
- **GraphPatch（2026-12-23）**：`GET /projects/:id/architecture/graph/patch?baseProjectionId=` 对比 base 投影与当前 module-deps 投影，返回 `{baseProjectionId,targetProjectionId,baseSnapshotId,targetSnapshotId,baseSequence,sequence,resetRequired,reason?,truncated,operations:{upsertNodes,removeNodeIds,upsertEdges,removeEdgeIds}}`；`sequence` 取投影 `created_at` epoch ms；base 缺失/跨 project/workspace/非 module-deps 或操作数 >5000 返回 `resetRequired:true`（`base-projection-not-found`/`too-many-operations`）要求重新 bootstrap；同投影幂等返回空操作；删除节点同时显式把 base 关联边加入 `removeEdgeIds`。
- **架构索引触发策略（2026-12-23）**：读取路径不再自动索引——`ArchitectureService.lazyMaybe` 保留调用形状但为空操作，进入页面/查询/状态不再隐式建快照；`isStale` 只在 git stamp/provider/config 真不一致时报 stale（移除每 30s 强制 stale 分支）。自动更新改由后端事件驱动：hook `PostToolUse` 写入/编辑的 `editedFile` 触发 `ArchitectureAutoIndexScheduler`（按项目分批，`architecture.autoIndex.enabled` 默认开、`delayMs` 默认 3000ms、范围 200–300000ms），静默期合并一批路径后只调用一次增量构建，连续编辑达 max(5×delay, 10s) 强制落一次，构建在飞时保留批次稍后重试；**批大小不设固定路径上限**：`flush` 时按 active baseline 快照 `stats_json.filesDiscovered` 的已索引文件量算 `max(1, ceil(20%))` 阈值（`FULL_RESCAN_FILE_RATIO`），pending 唯一文件数超过阈值则升级为 `fullRescan`（全量发现 + 未变文件复用），不再截断丢事件；仅对已有 active snapshot（或已存在缓存库）的项目自动增量，未建索引项目仍需手动 reindex；活动高亮与自动索引共用同一 editedFile 事件。快照查询（list/get/files/symbols/edges）移入 `QueryOps`，`service.ts` 保持 <800 行。设置页新增 autoIndex 开关与延迟（毫秒）输入。
- **架构图实时修改高亮（2026-12-23）**：hook `PostToolUse` 的写入/编辑工具经 `editedFilePathOf` 提取 `editedFile` 随 `event.ingested` 上总线；`ArchitectureService` 对已打开 entry 校验文件属于 active snapshot 后，按 approved module glob / `packageGroup` 映射为 Graph node id（`module:*` / `unmapped:*`），限流 250ms 并仅在有 SSE 订阅者时经 DataBus 发临时 `architectureActivity` push 帧（不落库、不触发重索引、无全仓 watcher，失败静默）。Web `ArchitectureMapView` 订阅该 push（按 projectId 过滤），Sigma 渲染器 `setFlash` 以 ~260ms 节拍脉冲高亮节点（亮/暗色放大并强制标签），表格行同步 `animate-pulse`，范围摘要显示最近文件名与映射节点，TTL 3s 清理、重复事件合并计时；GraphPatch 应用后也按变更节点（upsertNodes + upsertEdges 端点）发出同样脉冲并显示「已更新 N 个节点」（M7-08）。测试：server activity 单测 + hook editedFile 提取单测；web tsc/vitest。
- **架构图渲染与交互（2026-12-24）**：Web 架构图改用 Sigma.js 4 + Graphology（依赖 `sigma`/`graphology` 加在 server devDependencies；React Flow 保留给编排/事件链等工作流编辑图），渲染器抽象在 `web/src/components/architecture/map/graph/`（`graph-renderer.ts` 接口、`sigma-renderer.ts`、`graph-model.ts` 合并/布局）。每次数据变化构造新 Graph 后 `sigma.setGraph` 替换（不原地 clear 正在渲染的图），reducer 对不存在的 selected/edge 做 hasNode/hasEdge 防护，`ResizeObserver` 触发 refresh 自适应容器。图区按 `/graph/bootstrap?depth=N` 绝对层级加载（默认 3，层级选择器可调；聚焦节点后提高层级继续加载；移除分页加载更多与逐点展开），根节点 `project` 居中枢轴、高对比大尺寸并常显标签；搜索输入防抖后直接过滤图中渲染节点/边（经 `/symbols` 同源映射 + 节点名/路径匹配，不展示结果列表）。架构关系图不再提供手动表格切换（图交互已覆盖搜索/层级/关系/聚焦/详情），仅在 Sigma/WebGL 初始化失败时自动切表兜底并展示原因；组合视图保留显式表格兜底；移动端也默认渲染图（不再自动退表）；卡片填满视口可用高度且内部滚动（画布自适应，Inspector/表格内部滚动），支持全屏（Esc 退出）、画布底纹与底色复用 `CanvasBackground` 的共享偏好（CSS 渐变绘制 grid/dots/cross），顶部常驻当前展示范围摘要（图/表、关系过滤、层级、节点边数、聚焦节点、快照短 id、截断）。组合图（treemap/sunburst）同样把 project 根节点纳入图表并默认层级 3。**PR-4 增量（2026-12-23）**：布局计算移到 Web Worker（`layout.worker.ts`，Vite 产物独立 worker，requestId 防过期响应，Worker 不可用/出错回落同步布局），Sigma 相机 ratio 驱动语义缩放/LOD（近看全标签、中看 module 标签、远看隐藏非选中标签）；bootstrap 响应写入 IndexedDB LRU 缓存（`graph-cache.ts`，DB 版本 1、TTL 60s、最多 32 条/5MB 总量/单条 1MB 上限、best-effort），架构 SSE 失效与手动 reindex 先清缓存再 invalidate；新增 `scripts/wai-graph-bench.mjs`（S/M/L/XL/XXL fixture，记录 projection 构建/bootstrap/expand/RSS）并优化分组映射缓存（L 级 17.2s→2.0s）；新增 `scripts/check-licenses.mjs` + `.github/workflows/licenses.yml` 许可证白名单/SBOM 报告（当前 559 包绿，khroma 走已审例外）。
- **索引进度与 git 文件范围（2026-12-24）**：Pipeline 维护单调整体完成文件计数（复用/缓存/跳过即计入，待解析在完成后计入），ProviderRuntime 按批回报 `onProgress` 使大 Provider 阶段也持续推进（不再停在批次前百分比导致 ETA 虚高），`QueryOps` 的 `progressView` 输出 `{stage,processed,total,percent,etaSeconds}`（parse 阶段 elapsed≥1.5s 才估 ETA，publish=100%），`service.startBuild` 进度 SSE 失效按阶段变化/publish/≥1s 节流；status/overview 均下发 progress，Web 在空态、总览条与索引徽标显示百分比与 ETA。`scanProjectFiles` 对 git 仓库传 `['--exclude-standard']` 给 `listViaGit`（尊重 `.gitignore`、`.git/info/exclude`、全局 excludes；未跟踪未忽略源码仍可见），非 git 回落走既有 skip segments。
- **健康指标证据明细（2026-12-23）**：`healthMetrics` 为 `module-coupling` 补齐跨模块边证据（`from -> to`，按顶层模块/上限 50）、为 `architecture-drift` 补齐未解析边证据（`from -> to (relation)`，上限 50），reason 标出耦合最高模块；HealthPanel 证据列由纯数字改为可展开按钮（`aria-expanded`），展开行显示证据列表，64 位 hex 证据 id 可点击按需调用 `GET /architecture/evidence/:id` 查看 subjectRef/predicate/objectRef/confidence/location 等明细；非 id 引用直接展示可读路径文本。

## §32 架构治理（M2 后端）：知识 YAML、台账状态机、确定性规则引擎与治理 REST

2026-12-22 落地（`WAI-Implementation-Plan.md` M2-01/02/03/04/05 后端与 M2-13；规则先以 `status: proposed` 提交、不自动批准）。

- **知识 YAML**（`.weave/architecture/{modules,contracts,rules,proposals,exceptions,decisions}/`）：`knowledge/yaml-store.ts` 负责 allowlist 子路径、id 文件名编码（`:` 等百分号编码）、`realpath` 越界检查、临时文件+rename 原子写、原文 SHA-256 `etag` 与 CAS（不匹配 409 `yaml-revision-conflict`）；`knowledge/schemas.ts` 用 zod 校验 Module/Contract/Rule/Proposal/Exception/Decision 与语义不变式（semantic-review/deterministic condition 对应、ai-review 必须 inferred 且带 model/promptVersion/snapshotId）；损坏 YAML 报错且不覆盖原文件。
- **docRef 校验**（`knowledge/doc-refs.ts`）：路径必须项目根内且存在；支持 Markdown 标题匹配、`§N`/`N.` 标题、section 窗口内 `quote` 精确子串与可选 `file:line`；校验失败进 Knowledge Review 的 `doc-ref-stale` 语义，不产生 violation。`decisions/index.yaml` 仅索引，不替代 `docs/DECISIONS.md`。
- **KnowledgeService 状态机**（`knowledge/knowledge-service.ts`）：项目级 Promise 互斥串行；仅允许 6 个写入入口；提案创建强制 `proposed`（`source:'ai-review'` 强制 `inferred/pending`；MCP/项目 Bearer 为 `mcp`），PATCH 仅 `review.decision==='pending'` 提案可改 title/summary/proposedValue/rationale/docRefs/evidenceRefs，项目 Bearer 只能改自己创建的 `mcp` 提案；decide `accept` 要求 `docRefs`（缺失 400 `doc-ref-required`）并把目标知识写入 modules/contracts/rules/decisions/exceptions YAML（重复审批 409），`reject` → deprecated/rejected，`defer` → proposed/deferred；项目 Bearer 不能 decide/grant/revoke（403 `forbidden-approval`），`CallerScope` 追加 ALS `authType` 供 ActorRef 记录。Exception grant 必须显式带 `expiresAt`（ISO 或 null=永久），scope 至少一维非空；revoke 置 deprecated + revokedAt/By。
- **确定性规则引擎**（`rules/{facts,evidence-grade,exceptions,engine,rules}.ts`）：只评估 `status=approved && mode=deterministic` 规则；证据等级 `syntax < static-semantic < build-aware < runtime-evidence`，低于规则 `minimumEvidenceLevel` 记 `insufficient-evidence`（不产 violation）；命中先查 active exception（`status=approved && revokedAt=null && (expiresAt=null || 未过期)`，files glob / module id / subjectRef 或 symbol 精确匹配任一），命中记 `suppressedByException`，否则 mandatory → violations、advisory → observations；`includeObservations` 默认 true。首批规则：`arch.core-no-outbound`、`arch.web-type-only-core-harness`、`arch.server-no-harness-branches`（harness 名集合运行时取 `HARNESS_NAMES`）、`arch.sse-single-channel`（`new EventSource` 正则，排除 `sse.ts`/测试/只读分享白名单）、`arch.mcp-registry-closure`（解析 `MCP_SERVERS`/`BUILTIN_MCP_SERVERS`/`toolRequest` 与 daemon 路由字面量，提取失败记 insufficient-evidence）；5 条 seed 在 `rules-seed.ts` 与仓库 `.weave/architecture/rules/*.yaml` 均 `status: proposed`。
- **治理 REST**（`routes/architecture/governance.ts`，经既有 `/projects/:id/architecture/*` hub 与项目 Bearer 范围闸）：`GET modules[/:id]`、`GET contracts`、`GET rules`、`GET decisions`、`GET/POST proposals`（分页 cursor）、`GET/PATCH proposals/:id`、`POST proposals/:id/decide`、`GET review`、`POST check`、`GET violations`、`GET/POST exceptions`、`POST exceptions/:id/revoke`、`GET coverage`，以及 `semantic-review` 占位（POST 返回 409 `semantic-review-unavailable`、jobs 空列表）；`overview` 补充 counts/health 的 modules/rules/proposals 计数。M2 前端（第 6 卡 / Overview / Composition / Knowledge Review）尚未落地。

### §32.1 M2 前端与 Composition 视图

- **后端补充**：`GET /composition`（project→package→module→directory→file 层级、area/color/depth/limit 上限与 truncated）与 `GET /dependencies`（module/package 分组、relation/direction/moduleId 过滤、节点/边/矩阵聚合）；`overview` counts/health 已填治理计数。
- **Web**：`CategoryBar` 第 6 卡 `architecture`（approved module 计数 + 待审提案 warning badge，数据复用 `useArchitectureOverview` 与 ArchitecturePanel 同 query key）；`CategoryDetail` 渲染 `ArchitecturePanel`（本地 tab：Overview / Composition / Knowledge Review，全部走 TanStack Query + `registerInvalidator('architecture')` SSE 失效）。`OverviewView` 展示索引/指标/健康/Provider/覆盖度与重索引入口；`CompositionView` 用动态加载 ECharts（Treemap/Sunburst/Heatmap 矩阵，按需注册、animation false、DPR≤2、ResizeObserver + dispose）与共享 `ChartCanvas`（统一绘图区内边距、尺寸测量、右上工具栏与 Esc/0/+/- 快捷键）；Treemap/Sunburst 支持自由滚轮/双指缩放、拖拽平移、双击下钻与面包屑返回（视图随 scope 重置）；依赖矩阵移动端与桌面端均默认图形（`dataZoom` 双向缩放 + 工具栏重置），超过阈值（移动 40 / 桌面 96 节点）按度数取 Top N 其余聚合为「其他」，`ui/table` 仅显式切换；架构图（Sigma）工具栏支持缩放与相机重置；Inspector 显示节点与相关依赖；`KnowledgeReviewView` 提供队列筛选、提案详情/编辑/ConfirmDialog 审批（Accept/Reject/Defer）、规则列表与 Exception 授予/撤销（403 forbidden-approval 文案提示）。`GlobalSettingsModal` 新增架构设置段（enabled、cache.location、providers extraPaths/extraPackages/disabled、semanticReview.enabled），随统一草稿 `PUT /settings` 保存。全局 `/g/architecture` 显示项目级空态。
- **未交付**：Workspaces（M4）、Map/Health 详情（M5）、完整虚拟化 Review 列表/语义审查任务 UI。

## §33 MCP Apps 宿主（widget 实时卡片）

2026-12-22 落地。weave dashboard 是 MCP Apps widget 的宿主，渲染与桥接与 harness 无关；harness 的 `WidgetsSurface` 只负责扫出工具调用。

- **标准桥（规范内兼容，非规范全删）**：`web/src/components/tasks/WidgetFrame.tsx` 只处理 MCP Apps 标准 JSON-RPC 2.0 桥：`ui/initialize`（响应 `protocolVersion: 2026-01-26`、`hostInfo`、`hostCapabilities: { serverTools: {}, openLinks: {}, downloadFile: {}, message: { text, image, resource }, updateModelContext: { text, resource, structuredContent } }`、`hostContext` 的 theme/locale/displayMode/availableDisplayModes，另保留平铺字段兼容旧规范示例）、`ui/notifications/initialized` 后一次性发送 `ui/notifications/tool-input` / `tool-result`（CallToolResult 原形）、`tools/call` 转发 `/sessions/:id/widgets/tool-call` 并将错误映射为带 `code/httpStatus/retryAfterSeconds` 的 JSON-RPC error、`tools/list` 转发 `/sessions/:id/widgets/tools`（只返回 `visibility` 含 `app` 的工具）、`ping` 恒回 `{}`、`ui/message`（接受 ContentBlock[] 或单块；text/image 混排，图片经 `/uploads` 落成附件后走既有 `/sessions/:id/messages` 投递且 `forceTerminal: true`，成功 `{}` / 失败 `{isError:true}`）、`ui/update-model-context`（text/resource 文本 + structuredContent JSON 经 `/sessions/:id/widgets/model-context` 写入 outbox，按 `sessionId+key` last-write-wins 顺延到下一次可注入 hook 事件作为 `additionalContext`；空内容清空）、`ui/download-file`（EmbeddedResource 文本/blob 与 ResourceLink 经 daemon `resources/read` 解析，单批 ≤8 件 / ≤16MiB、拦截危险扩展名，web 用 ConfirmDialog 确认后 Blob 下载）、`ui/notifications/size-changed`（内联卡片按 View 上报 `{height}` 或旧规范 `{size:{height}}` 钳位：默认 320px、范围 180–min(640px,70vh)）、`ui/notifications/host-context-changed`（params 为部分 hostContext 平铺，`{theme}`）、`ui/open-link`（仅 http/https，非法回 -32000 Invalid URL，成功回 `{}`）、`ui/request-display-mode`（宿主不运行时切换布局，如实返回当前实际模式 inline/pip）、`ui/resource-teardown`（刷新/卸载前向 View 发请求）。非规范旧桥全部删除（`window.openai` / `window.weaveWidget` / `widget-*` 消息 / 旧 `widget-resize` / state 旧通道 / `ui/notifications/open-links` / `ui/notifications/dispose`）。未声明未接入的可选能力：serverResources/resources 代理、logging、sampling、viewState、tool-input-partial、tool-cancelled、request-teardown、draft app tools（能力协商下不广播即合规）。`materializeWidget` 只加 CSP（资源 `_meta.ui.csp.connectDomains` 并入唯一 `connect-src`）与主题变量；`shared/widget-meta.ts` 解析 canonical `_meta.ui.resourceUri` / `_meta.ui.preferredDisplayMode` / `_meta.ui.availableDisplayModes`（含 pip），并保留旧规范 deprecated 的 `_meta["ui/resourceUri"]` 与 `_meta["openai/ui"].preferredModelDisplayMode` 兜底（canonical 优先），资源级 display 元随 `/widgets/fragment` 下发；`readMcpResourceWithMeta` 只接受 HTML 类 MIME（`text/html;profile=mcp-app`、旧规范 `text/html+mcp` / `text/html`）。
- **服务端绑定与授权**：标准绑定点 = tools/list 工具定义 `_meta.ui.resourceUri`（SEP-1865）；`daemon/widgets/binding.ts` 的 `resolveBindings` 先按 `(harness, server, project, 配置指纹)` 缓存查 tools/list（失败 15s 短缓存 + in-flight 合并；工具名精确优先、归一后唯一命中如 Claude `serial_status_read` ↔ server `serial.status.read`），工具声明缺失时才回落宿主结果证据（claude = 转录 `tool_result` 顶层 `mcpMeta._meta.ui.resourceUri`；codex = rollout `mcpAppUi`）。`resolveBindings` 返回 canonical 工具名、widget 声明与 `input/status/output`。`/sessions/:id/widgets/tool-call` 按 SEP-1865 授权：`resourceUri` 必须绑定到同一 server 的会话 widget（防跨 server），且目标工具在该 server tools/list 的 `_meta.ui.visibility` 含 `app`（缺省 `model+app`，空数组/非法形 fail closed；`toolVisibilityOf` 唯一解析），调用 server 用 canonical 名，保留 64KB/深度闸，响应保留原始 MCP `CallToolResult` 不裁 ticket。`/sessions/:id/widgets/model-context` 校验同一绑定后写 outbox（`appendOutbox` 支持同会话同 key 替换，`removeOutboxKey` 清空）。`readMcpResourceWithMeta` 保留 content `_meta`，HTML 与 meta sidecar 按 project/harness/server scope 缓存到 `cache/widgets/`；`/widgets/fragment` 返回 `connectDomains`、按字节判 2MB 上限、校验 project Bearer scope；`hooks-routes` 认领 `/widgets/` 前缀。Codex `CODEX_WIDGETS` 从 `item.result/status` 补输出与状态；Claude 转录投影器在 `widget_result` 事实里带上结果行 ui meta，旧缓存投影器版本升到 2 自动重建。
- **对话展示（活跃内联可交互，右栏只读归档历史）**：`withWidgets` 按调用逐条附着（每次 tool call 一个 widget 实例，不再按 `(server,resourceUri)` 折叠），在所属轮 assistant 气泡内由 `ConvInlineWidget` 内联渲染（`displayMode='inline'`，进预取带即挂载、历史行懒挂载）；**当前活跃实例（每资源最新、未提交）只在气泡内联可交互**，历史只读实例头部带「在右侧面板查看」入口。右列固定面板（`ConvActivityPane`）一级 tab「会话活动 / 输出产物 / 卡片历史 / 实时画面」（动态显示活动运行/总数、卡片数），右侧「—」收起整个右列。**卡片历史 tab 只展示已归档实例**（旧调用或已提交 consumed；`sessionWidgetToolTabsOf` 过滤并分组、全部标 `readOnly`）：按 `(server, tool)` 聚合出页签（可关闭，新调用后重现）并保留调用历史下拉，**同一时刻只挂当前选中历史的一条只读 iframe**（切页签/切走一级 tab 即卸载，刷新才重挂并先发 dispose；首次进入卡片历史 tab 才挂载）。**单活实例纪律**：同一 widget 资源（`server + resourceUri`）只有最新一次调用可交互，其余历史只读；右栏当前展示的 `callId` 经 `PinnedWidgetCallProvider` 告知气泡内联卡，内联卡让位显示占位，同一 call 不会同时挂两个 iframe——有状态实时卡片（串口/CANFD 等）不会因重复实例互相抢状态或双倍轮询。过滤栏活动按钮与右栏一级 tab 共用同一组数量 tag：会话活动蓝（无运行中灰）、卡片历史青、输出绿、实时画面天蓝（无卡片灰），点击活动按钮开关右栏，移动布局走全屏模态。右列宽度各 tab 共用同一份可拖比例（百分比基准 = 分栏容器内容盒），卡片历史 tab 不另设最小宽，Web 终端打开时照旧让位。
- **内置 MCP 卡片与 per-call 实例生命周期（2026-12-26）**：`weave-sessions` 声明 MCP resources capability，提供两张静态 HTML 资源（`ui://weave/forms/request-user-input` / `ui://weave/forms/answer-questions`）；工具 `request_user_input` 与 `list_questions` 以 `_meta.ui.resourceUri` 绑定卡片（`McpToolDef._meta` + `McpServerDef.resources` 通用支持）。`request_user_input` 卡片支持 select/radio/checkbox/multi-select/text/textarea/number/confirm + allowOther，提交经 `ui/message` 写回普通用户消息；`list_questions` 卡片展示待答问题并直接调 `answer_question`，再经 `ui/message` 通知当前会话。右栏按 `(server, tool)` 分页签（不再按资源 URI 合并），页签内下拉切换该工具全部调用历史（时间戳本地格式化、默认最新、新调用到来时停在最新则自动跟随）；每次 tool call 是独立 View instance（key = callId）。旧实例及已提交实例只读：`WidgetFrame` 的 `readOnly` 门拒绝 `tools/call`/`ui/message`/`ui/update-model-context`、剥离资源 connectDomains 并以 `inert` 禁用 iframe；同一 widget 资源仅最新调用可交互（`latestByResource`；`withWidgets` 与右栏历史统一）；提交成功后前端调用 `/sessions/:id/widgets/consume`，`widget_instances` 表按 `(session_id, call_id)` 记完成状态（有 summary），`/sessions/:id/widgets` 随绑定下发 consumed/consumedAt/consumedSummary；`/widgets/tool-call` 与 `/widgets/model-context` 校验 callId 且已封口实例 409。
- **领域内置卡片（2026-12-26 续）**：`weave-architecture` 的 `architecture_proposal_get` / `architecture_runtime_evidence_list` 绑定审批卡（接受/拒绝/暂缓或批准/拒绝 + 备注/原因，调 `architecture_proposal_decide` / `architecture_runtime_evidence_decide`）；`weave-launch` 的 `launch_state` 绑定启动条目控制卡（Run/Stop 调 `launch_run` / `launch_stop`）；`weave-notify` 新增纯卡片工具 `notify_compose`（直接返回 `awaitingUser`，不转发 REST），卡片经 `notify_channels` 加载通道、编辑类型/通道/内容/链接/附件，提交 `notify_send`。所有领域卡提交成功后走 `ui/message` 封口并转只读快照；公共 CSS/桥接/结果解析抽到 `builtin-card-runtime.ts`，各卡脚本与资源分模块保持 <800 行。
- **编排/进程注入卡片与 MCP 上下文收敛（2026-12-26 续）**：`weave-orchestration` 的 `get_orchestration` 绑定触发卡（入口节点选择 + text 覆盖，调 `trigger_orchestration`），`get_run` 绑定运行卡（running 时提供 `cancel_run`）；`weave-process-inject` 的 `process_inject_get` 绑定规则编辑卡（master enabled + JSON rules + `process_inject_save`/`process_inject_reset_builtins`）。内置 MCP 工具上下文体量收敛：压缩 architecture/launch/notify/orchestration/events/process-inject 的描述与 schema 说明（约 -8.7k 字符；sessions/projects 因另一会话在途改动未动）；卡片公共运行时与领域/工作流卡片分文件保持 <800 行。
- **验证边界**：目标会话 `weave-mcp-verify` / `b773c597…` 已实测绑定、fragment/CSP、只读 `serial.channels.list` 与浏览器渲染；HTTPS 下卡片内 `ws://` 实时连接待设备会话启动后复测。


## §34 架构智能（M3）：change-context、静态 Impact、AI 语义审查与 MCP

2026-12-22 落地（`WAI-Implementation-Plan.md` M3-01～06；M3-07 Hook 注入与 decision 预筛见 §35）。

- **共享非流式调用**：`daemon/ai/chat.ts` 导出 `chatCompletion({ baseUrl, apiKey, model, messages, signal?, timeoutMs? })`，走 `${baseUrl}/chat/completions`、`stream:false`、Bearer、AbortController 超时/取消、错误 ≤300 字符并归类 `timeout|upstream|empty|network`；`streamChat`/摘要压缩复用它，流式行为与记忆不变。
- **Change Context**（`GET /projects/:id/architecture/change-context`，`intelligence/change-context.ts`）：输入 `files`/`symbols`（逗号分隔）、`task`、`budgetChars`（默认 8000 最大 24000）、`workspaceId`；返回匹配的 approved moduleHints、相关符号、approved contracts/forbiddenDependencies/rules、上下行依赖边（含 resolutionStatus/evidenceLevel/evidenceKeys）、相关测试（resolved import vs path-convention）、recentDecisions、coverage、evidenceRefs；所有条目带 `knowledgeStatus` 与 `evidenceLevel`，inferred 不标 approved；按固定顺序从低价值列表尾裁剪并标 `budget.truncated`；无 active snapshot 返回空数组结构；不返回整图。
- **静态 Impact**（`POST /projects/:id/architecture/impact`，`intelligence/impact.ts`）：不调用 AI；`direct` 含输入文件/符号与直接 resolved 依赖边，`transitive` 沿 resolved 入边反向 BFS（默认深度 3、上限 6，带 `via` 路径），`inferred` 收 unresolved/partially-resolved/ambiguous 边与同名/路径启发式候选（保留原 resolutionStatus）；`tests` 区分 resolved import 与路径约定 inferred；`affectedModules` 仅读 approved modules，`boundaryChanges` 标模块跨越，`ruleRisks` 复用确定性 check（violation/at-risk/insufficient-evidence/suppressed-by-exception），`possibleCycles` 限深；`coverage` 含 snapshotFiles/affectedFiles/semanticCoverage/degradedReasons；字符预算超限尾裁剪并写 warnings，无 active 返回 `status:'index-not-ready'`。
- **AI 语义审查**（`intelligence/semantic-review.ts`）：`persistence/schema.ts` `user_version=2` 追加 `semantic_review_jobs`（含 file_count/budget_json/force_refresh 审计列）；状态 `queued→running→succeeded|failed|cancelled`，同项目串行、队列上限 8、小时预算 `maxRunsPerHour`（超出 429 `semantic-review-budget-exceeded`）；未启用/缺 `ai.*` 或 key 返回 409 `semantic-review-unavailable`；daemon 重启 `running→failed(restart-interrupted)`；取消 abort 上游 fetch；缓存 key = sha256(snapshotId|workspaceId|promptVersion|model|targetSetHash|ruleIds|sendSourceSnippets)，未过期复用标 `cacheHit:true`，`forceRefresh` 跳过，缓存仅存结构化 proposalIds；`sendSourceSnippets` 默认 false，开启时仅发命中文件截断窗口、跳过敏感文件、文本（context 全部字符串 + snippets + 错误）经 `redactSemanticText` 脱敏（Bearer/key=value/长 hex/base64、项目根转相对）后发送；模型返回 JSON 解析失败/超时只使 job failed 不崩进程；只经 `KnowledgeService.createProposal` 写 `status:'inferred'`、`source:'ai-review'`、`review.decision:'pending'` 提案，记录 model/promptVersion/snapshotId，evidenceRefs 不在当前 snapshot 的剔除并在 rationale 记 `unresolved-evidence`；状态变化发 architecture SSE 失效帧。
- **单条证据**：`GET /projects/:id/architecture/evidence/:evidenceId` 返回 `{ evidence }`，不存在 404 `evidence-not-found`。
- **MCP `weave-architecture`**（`daemon/mcp/architecture.ts`，`/mcp/architecture`，universal、roleRepo=false）：5 个只读工具 `architecture_overview` / `architecture_get_module` / `architecture_find_symbol` / `architecture_change_context` / `architecture_index_status`，每个带 inputSchema+outputSchema，`toolRequest` 仅拼 `/projects/:id/architecture/*` 路径与参数序列化，`callTool` 经 `api()` 转发 REST；项目 Bearer 跨项目由既有 REST 作用域闸 403。
- **Web**：`SemanticReviewTrigger` 组件复用在 Overview 与 Knowledge Review 头部，触发后展示 queued/running/succeeded/failed 状态；未配置文案走 `arch.semantic.unavailable`；AI 结果仅在 Knowledge Review 队列以 `inferred`/`pending` 呈现，批准仍走既有 ConfirmDialog 与 `decide` 权限闸；SSE `architecture` 失效驱动队列刷新。
- **限制**：Hook 上下文注入（M3-07）与 `decision.*` 廉价预筛默认关（`hookContext.enabled` 默认 false），详见 §35；Workspaces/Compare/Merge Preview 归 M4，Map/Health/完整虚拟化 Review 归 M5。


## §35 Worktree 智能（M4）、守护与可视化（M5）与 M3-07

2026-12-22 落地。

- **M3-07**：`ingest-handler` 新增可选 `hookContext` 回调，按 core `INJECTABLE_EVENTS[harness]` 白名单触发（server 不写 harness 名分支），只注入 `hookContextFor` 产出的 approved modules/rules/docRefs 摘要（`[wai]` 前缀，≤`hookContext.maxChars`），经 outbox 顺延；异常吞掉不阻塞 ingest。`SemanticReviewManager` 可注入 `decisionModel`，对目标批量问边界/职责漂移，`P(yes)≤0.3` 记 `prefilter_json={decision:'skipped-by-prefilter',p}` 并跳过昂贵 AI 调用，其余/失败/未配置按原路入队。
- **M4 Workspaces**：`workspaces/registry.ts` 从 worktree 登记表对账 `wt:<adminName>` workspace（`workspaces.session_id` 随 pending 认领改绑，路径移动只更新 `canonical_path`；目录消失且登记移除时删除 workspace 行并级联清 snapshots/changes；目录还在但无登记标 `orphaned`）。`schema user_version=3` 追加 `workspace_changes`。`index/pipeline.ts` 接受 workspaceId/root，workspace snapshot 独立发布（不共享 baseline 行），命中共享 `analysis_cache` 复用未变文件，并在发布事务写相对 baseline 的 added/modified/deleted/renamed 行；每 workspace 独立锁文件与 inflight。`WorkspaceOps` 提供 list/detail/compare/merge-preview/health/map/runtime-evidence/hook-context 域逻辑；`WorkspaceOps` + `QueryOps` 从 `ArchitectureService` 拆出（主文件 <800 行）。`routes/architecture/workspaces.ts`：`GET /workspaces[/:id]`、`POST /workspaces/compare`、`POST /workspaces/merge-preview`、`POST /workspaces/:id/reindex`（`/reindex` 也接受 workspaceId）；worktree sweeper onClaim/onChange 与 merge-retry 触发 reconcile；SSE architecture 失效帧。Web 新增 Workspaces tab（列表、A/B 比较、Merge Preview、按 workspace 索引、移动堆叠、只读）。
- **M5 守护与可视化**：`health/map.ts` + `WorkspaceOps.map` 提供模块/包/外部节点与关系边（relations/limit/depth 上限/truncated）；`routes/architecture/intelligence.ts` 挂 `/health`、`/map`、`/runtime-evidence`。Web 新增 Map tab（复用 `@xyflow/react`，关系过滤、节点 Inspector（节点/边 evidenceRefs、边 resolutionStatus 与 confidence）、聚焦邻居/显示全图、移动/超限表格回落、表格行键盘选择、移动端详情卡、跳 Composition；Composition 也可跳 Map；Composition 与 Map 共用选中节点并互相映射 id（`mod:`/`module:`、`pkg:`/`unmapped:`），Composition tab 支持方向键/Home/End 切换、表格行键盘选择与移动端详情）与 Overview 的 HealthPanel（每条指标展示 value/status/formulaVersion/reason/evidence 数）。Knowledge Review 详情补充 model/promptVersion/snapshotId 审计信息与当前值/提案值并排对照（`GET /proposals/:id` 返回 `currentValue`，变更字段提示）。Runtime Evidence 设置默认关；`POST /runtime-evidence` 需 `authorized:true` 且显式 entries，写 `source:'runtime'`、`analysis_level:'runtime-evidence'` 证据行（独立来源，不混静态）；Overview 增 RuntimeEvidencePanel 展示 runtime 生效证据、待审提案与结构化录入表单（提案审批口径见 M7 行）。
- **CLI / Provider**：`weave arch check`（`--json/--strict/--strict-evidence/--changed/--base/--require-fresh/--reindex/--rule`，默认仅 mandatory violation 退出 1；`--require-fresh` 要求 freshness 为 fresh，`--reindex` 先增量重建，`--base` 取 `base...HEAD` 变更；`checkRules` 做全量新鲜度对账，请求 scope 下推到 facts 过滤）；`weave arch hook install|uninstall` 在 git `pre-commit` 中维护标记块（`--changed --require-fresh --reindex`）、幂等且保留用户内容。`providers/lsp-adapter.ts`（Content-Length JSON-RPC、超时/取消/关闭/崩溃隔离、env allowlist）与 `providers/scip-adapter.ts`（仅接受受支持版本、带 version/tool 证据、`scip-symbol` identityQuality）；独立 npm 包 `@weavecode/weave-provider-python`（`python-basic`，`.py` 语法级 class/def/import，独立 semver/发布，`discover.ts` 增 `.py` 语言映射）。
- **MCP 第二批（共 18）**：`architecture_check`、`architecture_propose_change`、`architecture_dependencies`、`architecture_evidence`、`architecture_analyze_impact`、`architecture_provider_status`、`architecture_compare_workspaces`、`architecture_proposal_list`/`architecture_proposal_get`/`architecture_proposal_decide`、`architecture_runtime_evidence_propose`/`architecture_runtime_evidence_list`/`architecture_runtime_evidence_decide`；双 schema + REST 转发，propose 强制 `status:'proposed'`/pending、项目 Bearer source=mcp，项目作用域内可审批闭环。
- **M6-03 统一探索面与 Provider 细粒度边（2026-12-23）**：新增 `POST /projects/:id/architecture/explore` 与 MCP `architecture_explore`（共 19 工具）：按 files/symbols/query 匹配 snapshot symbols，返回只读安全源码切片（workspace 边界校验 + snapshot present 白名单 + 行数/字符预算）、callers/callees、callPaths、blastRadius（直/传递文件与 affectedModules）、unresolvedEdges、evidenceRefs、coverage/warnings 与显式 budget 裁剪；不执行项目脚本、不访问网络。TS Provider 增加 `calls`/`references`/`instantiates`（type-checker 解析到 workspace 声明，带行号/列证据，resolver 仅发 workspace resolved 边，限制 MAX_EDGES）；schema v7 为 `edges.relation` 增加 `instantiates`（旧库迁移重建表并复制数据）；`PROVIDER_FEATURE_NAMES`/`PROVIDER_RELATION_NAMES` 与 provider-host 白名单同步。pipeline 按 Provider manifest 的单语言扩展名映射注入 discovery `languageByExtension`；Provider coverage 语言集合由 manifest languages 派生（保留 TS/JS 基线顺序）。TS Provider 对 solution-style tsconfig 合并默认编译选项（ES2022/ESNext/Bundler/allowJs/ReactJSX）避免空 options；LSP manifest 支持 `lsp.command` 外部命令（gopls/rust-analyzer/csharp-ls/jdtls/clangd 等 manifest-only provider 包复用通用 LSP adapter，不手写语法解析）。M6-04 已补 stat 指纹复用（`snapshot_files.metrics_json.mtimeMs`）；2026-12-27 补 CLI `weave arch explore|impact|change-context`、符号输入定向查询与 impact 轻量边加载，M6-01..06/08 完成、M6-07 切换完成（2026-12-27 已清理 weave `.codegraph` 与 MCP 配置；对比/回退/清理清单见 `docs/plan/wai-codegraph-replacement.md` §7）。
- **架构索引一致性与消费闭环（2026-12-23）**：通用架构路由的 `workspaceId` 由 service `resolveWorkspace` 校验（不再限 baseline）；`workspaceGitStamp` = git index stamp + dirty status 与脏文件 stat 指纹（未 `git add` 编辑可判 stale）；autoIndex changedFiles 批次复用上一快照未改文件元数据；builtin-basic 声明支持语言/扩展，pipeline 按 provider 声明路由；`relevantRuntimeEvidence` 加载 active snapshot 的 `source:'runtime'` 证据并进入 change-context（`runtimeEvidence` 字段 + evidenceRefs）与 static impact（`runtimeEvidence` 字段，预算可裁）；Runtime Evidence 提案待审上限 500；架构 SSE invalidator 挂在 dashboard 常驻订阅（`useDashboardSse`）并刷新 `['architecture']` 全前缀与清 graph cache。
- **Runtime Evidence 提案/审批与配套 skill（M7-01..04，2026-12-23）**：schema v6 新增 `runtime_evidence_proposals`（pending/approved/rejected、审批人/时间/原因、approved_evidence_id）；`POST/GET /runtime-evidence/proposals` 提交/查询（项目 token 可提议，通道关闭 409、索引未就绪 409），`POST /runtime-evidence/proposals/:id/decide` 批准/拒绝（项目 token 与本地令牌均可，同项目跨会话可信；批准时写入 active snapshot 的 runtime 证据（SnapshotStore `publish()` 会把旧 active 的 `source:'runtime'` 证据 INSERT OR IGNORE 带到新 snapshot，重索引不丢已批准证据）、拒绝不写入，SSE 失效）；原 `POST /runtime-evidence` 直写对项目 token 403（须走审批）；MCP 新增 `architecture_runtime_evidence_propose`/`architecture_runtime_evidence_list`/`architecture_runtime_evidence_decide` 与知识 `architecture_proposal_list`/`get`/`decide`（共 18 工具，项目 token 可闭环审批）；Overview Runtime Evidence 面板改为结构化表单（subjectRef 候选模块 + predicate 预设 + rationale/location/confidence 提示）与待审卡片逐条批准/拒绝；新增内置核心 skill `weave-architecture`（随 core-skills 分发，`POST /projects/:id/mcp/builtin` 安装 `weave-architecture` 时 best-effort 启用配套 skill；skill 内含 projectId 获取、MCP 未装时的安装/REST 路径说明），面试式确认后只提交待审提案，不自动批准。`architectureKeys.all` 修正为 `['architecture']` 前缀，SSE 失效帧才能真正刷新全部架构查询。
- **审计成效（2026-12-22 追加）**：`schema user_version=4` 追加 `audit_checks` / `audit_check_violations`（每项目保留最近 500 次检查，级联删违规键）；每次 `weave arch check`、`POST /check`（含 MCP，body.trigger='mcp'）与 Git pre-commit hook（hook 块注入 `WEAVE_ARCH_HOOK=1`，旧 hook 需重跑 `weave arch hook install` 才计入 hook 来源）落一条审计记录：trigger（hook/cli/api/mcp/other）、scope_kind（full/changed/rules/scoped）、blocked、违规/观察/证据不足/例外数及强制违规指纹。`GET /projects/:id/architecture/audit-outcomes` 返回 hook 检查/拦截数与拦截率、最近两次完整范围检查算出的代码修正率 `resolved / (resolved + stillOpen)`（含新增数；不足两检查/上次无违规时为 N/A 带原因）、提案采纳率与最近检查明细；`/health` 增两项可解释指标 `audit-hook-interceptions`、`audit-code-fix-rate`（formulaVersion `wai-audit-v1`、证据引用审计 checkId）。Web Overview 增「审计成效」卡片（指标卡 + 最近检查表，日期走 `formatStamp`；无检查记录时收敛为单条空态提示），HealthPanel 同步展示两项指标。`knowledge-staleness` 改为校验 approved modules/rules 的 docRefs（无 docRefs 时 0/ok），Overview 健康摘要的循环/违规/严重违规/知识陈旧与 `/health` 同源（违规 = 规则 check 违规 + module forbidden/contract 计数）。
- **限制**：Runtime Evidence 为显式上报而非自动埋点；多语言 Provider 首批为 Python 语法级（`python-basic`）与 pyright LSP；SCIP 为 JSON index 导入适配（版本/tool 证据，内置 indexer 不在关键路径）；任意 commit 对比、手工非会话 worktree 不索引；GitNexus 已核实为 PolyForm Noncommercial 1.0.0（上游 `abhigyanpatwari/GitNexus` v1.6.12），仅作算法参考，不作依赖（见 DECISIONS）。
- **Provider 开发热重载与调试（2026-12-22 追加）**：Provider manifest 校验时计算入口目录指纹（入口所在目录递归 `.js/.mjs/.cjs/.json`，忽略 `node_modules`/隐藏目录，≤200 文件/2MB），进入 `provider_set_hash` 与 `analysis_cache` key（key v2），改 Provider 代码不升版本也会使旧快照/缓存失效；`settings.architecture.providers.devWatch` 默认关，开启后 `ProviderDevWatcher` 只监听 `extraPaths` 中合法 Provider 的入口目录与 package.json（防抖 350ms），改动后 `resetDiscoveryCache` 并对已打开项目自动触发 `full` 重建（构建中置 pending，结束后补跑一次；`service.close()` 关闭 watcher）；`ProviderHost` 支持 `WEAVE_PROVIDER_INSPECT`（`1` → `127.0.0.1:9229`，或显式 `host:port`）透传 `--inspect`；`weave arch providers probe --project <path> --file <a.ts,b.ts>` 走当前 Provider 单文件分析输出结果/错误（开发调试）；`@weavecode/weave-provider-typescript` 增 `dev` 脚本（`tsc --watch --preserveWatchOutput`）。`packages/weave-provider-template` 是零依赖可复制模板（私有包，仅改 manifest 与 `analyzeFile`，协议壳/workspace 边界/大小上限已给）；`transport:'lsp'` 已启用：manifest 校验 `lsp.{package,bin,args,languageId,initializationOptions}` 并从 Provider 包依赖解析 bin 真实路径（JS bin 用 `process.execPath`，拒绝 `.cmd`），`LspProviderHost` 提供 `TextDocument/didOpen|didChange|didClose`、`documentSymbol`、`references`、`definition`、`workspace/symbol`（`lsp-symbol` identity）能力协商/超时/取消/崩溃重启/回收，首包 `@weavecode/weave-provider-pyright`；`weave arch providers update [name]` 显式更新已装包到 latest 并重校验（失败不回滚）；`scripts/release-provider.mjs` 支持 lsp manifest 校验。**SCIP 导入**：`scip-adapter.ts` 同时支持 JSON 对象（`parseScipIndex`）与 protobuf `.scip` 字节（`parseScipBuffer`/`decodeScipIndex`，零依赖解码 metadata/tool_info/documents/symbols/occurrences/typed range），保留版本/tool 证据与 `scip-symbol` identity。**Web 数据加载与图形性能（2026-12-23）**：架构查询统一经 SSE `architecture` 失效帧触发、客户端把突发失效帧合并为 300ms 尾随防抖；查询带 `AbortSignal`（切换筛选取消旧请求）、`placeholderData: keepPreviousData` 保持旧数据不闪、staleTime 60s 避免 tab 往返无谓重拉；Composition/Review 搜索走 `useDeferredValue`；Map `onlyRenderVisibleElements`、表格视图保留为显式可访问视图（不自动降级）；Composition 文件指标改 SQL 预聚合（消除逐文件相关子查询，weave 仓 live 探测 105.8s→0.73s）；架构面板局部首拉使用共享骨架屏原语，指标数值精确千分位展示不再缩写为 k/M。

## §36 WAI 多语言语言解析 Provider（LP-0..LP-4 落地）

2026-12-24 落地，按 `docs/plan/wai-language-provider-plan.md` 执行；本文件只记机制与唯一实现。

- **模型权威**：`weave-core/src/architecture/{model,provider,languages}.ts` 是 relation/feature/analysisLevel/origin/identityQuality/language registry 的唯一枚举源；`PROVIDER_RELATION_NAMES` 派生自 `EDGE_RELATIONS`，schema CHECK 与清理守卫测试对齐；`LANGUAGE_EXTENSIONS`/`languageForExtension`/`mergeLanguageExtensions` 是扩展名→语言分类唯一实现（`discover.ts` 不再有 `LANGUAGE_BY_EXT`，pipeline 聚合 validated manifest 的 `extensionsByLanguage`/`extensions` 叠加默认表）。
- **DTO/归一化**：`ProviderSymbol`/`ProviderEdge`/`ProviderFileResult` 支持 `origin`/`analysisLevel`/`resolutionStatus`/`confidence`/`candidates`/`metadata`/`parentSymbolKey`/`exported`/`grammar`/`degradedReasons`；`normalizer.ts` 是唯一校验归一实现：非法符号/边产生诊断并降 `partial`、syntax Provider 跨文件 `calls/references/extends/implements/instantiates` 的 `resolved` 强制降 `unresolved`+metadata `providerResolution:'syntax-cross-file-downgraded'`、`edgeResolutionDefaults` 统一 resolution→resolutionStatus/confidence 映射（snapshot-store 不写硬编码置信度）。
- **schema v10 / 存储快照别名（2026-12-24 第二轮）**：v8 增加 `symbols.parent_symbol_key/exported/metadata_json`、`analysis_cache.cache_kind/payload_version/pinned`、`symbol_sources`/`edge_evidence`/`unresolved_refs`/`definition_deltas`；v9 增 `index_snapshots.storage_snapshot_id`（公开快照 ID 可别名到同一份存储快照）；v10 增 `symbols_fts`（FTS5 trigram）与 `symbols` 的 AFTER INSERT/DELETE/UPDATE 同步触发器。`ArchitectureSnapshotStore.mergeSnapshotIntoStorage` 在增量发布会话中只删除/迁移变更、删除及元数据重写文件的行到既有 storage snapshot，复用文件行原地保留（不再 UPDATE 6 万级 edges/evidence 的 snapshot_id 索引）；`withDataSnapshot` 把公开快照元数据映射到 storage snapshot ID，API 对外仍返回公开 ID，`applyRetention` 同时保留被引用的 storage root。`resolveTargetRanges`、`pruneStaleResolvedEdges(snapshotId, candidateTargetKeys?)` 在 storage snapshot 上执行，增量 prune 只检查被替换文件的符号键；`copyFilesFromSnapshot` 保留供显式复制场景。edges 主结果按 `edgePrimaryScore` 合并，多 Provider 证据写 `edge_evidence` 多行不覆盖；写文件时每条非 resolved 边同步落 `unresolved_refs`；增量快照写 `definition_deltas`。
- **Provider 协议 v2（2026-12-24 第三阶段）**：`WAI_PROVIDER_PROTOCOL_VERSION=2`，单一新协议，不兼容旧 Provider；`workspace/open` 每次会话发送一次完整 workspace manifest（files/workspaceSetHash/reset）并建立 Provider 状态，`analyze` 仅发送批次文件/模式/删除清单，批次按 manifest `maxFilesPerRequest`/`maxBytesPerRequest` 自适应切分；`ProviderHost` 按 manifest `limits.maxResponseBytes` 配置帧上限、按 `runtime.nodeArgs` 应用堆上限并在退出后重启重建会话；Provider 对协议不兼容 fail-closed。`weave-provider-typescript` 使用单一 workspace Program、增量 `oldProgram`、TypeChecker/目标符号 WeakMap 缓存、按内容哈希复用的 `SourceFile` 缓存（跨 Program 重建零重解析未变文件）、冷进程 scoped Program（非 reset 增量以请求文件 + tsconfig `.d.ts` 为初始 roots，后续批次按缺失文件扩展 roots 并复用旧 Program；已有全量 Program 时走原全量复用）、并发读文件、诊断按需开启，manifest 设置 2GB 堆与 32MB 响应上限；`runtime.analyze` 在响应超限/崩溃/超时时对批次二分重试，单文件失败不阻断其余批次。发现阶段按文件并发读取/哈希；Provider 解析结果按组事务批量写入并复用预编译语句；SQLite 开启 64MB cache、memory temp store 与 mmap。
- **查询并发 / FTS（P3-05，2026-12-24）**：`ArchitectureQueryPool`（`queries/query-worker.ts`，2 个 worker_threads，`WEAVE_ARCH_QUERY_WORKERS=0` 可关）以只读 SQLite 连接（`openArchitectureReadDatabase`：`readOnly` + `query_only` + `busy_timeout`）执行 overview/explore/impact/graph/bootstrap/expand/patch/composition/dependencies；每 job 开闭连接避免锁缓存文件，worker 失败或无 worker 时透明回落主线程同步路径；graph/composition/dependencies 传 `readOnly` 时只读既有 projection（不写 last_accessed），缺 projection 时抛错回落主线程创建后后续 worker 读取。`searchSymbols` 对长度 ≥3 且 `[A-Za-z0-9_$.]` 的查询走 `symbols_fts MATCH`（trigram 子串、列过滤 `{name qualified_name}`），其余回落原 LIKE；发布末尾 WAL checkpoint 用 `PASSIVE`，读连接不阻塞写侧 checkpoint。 **调度与多并发（2026-12-27）**：`ArchitectureQueryPool` 可配 1–4 worker（`WEAVE_ARCH_QUERY_WORKERS`，默认 2），fast/heavy 双队列调度，heavy 最多占 `size-1` 槽给快查询留通道，idle 槽轮转；overview 结果在 worker 内按输入指纹缓存（16 条）；status 只读 `architecture_meta.analysis_cache_bytes`（schema v11 触发器维护），读路径不再全表 SUM 或写锁。 **查询计划索引（schema v12，2026-12-27）**：`listSnapshotEdges`/`queryEvidence`/`listSnapshotSymbols` 的过滤列复合索引把排序键放到索引尾部（`idx_edges_from/to` 带 `edge_key`，evidence 的 `subject/predicate/source` 三索引带 `evidence_id`，`idx_symbols_file` 带 `stable_symbol_key`），避免 SQLite 为满足 `ORDER BY` 改走主键全表扫描；迁移 `ARCHITECTURE_SCHEMA_SQL_V12` 幂等重建，cleanup-guard 测试固定各查询的 EXPLAIN QUERY PLAN 走索引且无 TEMP B-TREE。
- **架构构建/查询线程化与启动收口（2026-12-25）**：`ArchitectureService.startBuild` 改走 `ArchitectureBuildPool`（`index/build-worker.ts`，独立 worker_threads 打开写连接、每 job 启用/释放 provider runtime；progress 回传、AbortSignal 取消、`close()` 等待 shutdown-done/超时 terminate；归档先等在建任务收尾再删缓存；provider devWatch 变更带 `resetDiscovery` 让 worker 重扫）；`canAutoIndex` 改由 `BackgroundBoot.isSettled()` 驱动，后台启动未收口前自动增量不抢主线程；`ArchitectureQueryPool` 补齐 dev/vitest 的 tsx loader、worker 失效后按槽重建，新增 status-cache/snapshot-files/snapshot-symbols/snapshot-edges/snapshot-counts/symbol-search/evidence-query/coverage 读路径；`SessionProbe` 的 harness 回读 `livenessRowOf` 改走 `hook_event_stats` + 单次最新事件子查询（不再 COUNT 全事件），启动预热秒级完成；`recoverOnBoot` 把逐项目只读探测交给 query worker 并行执行（不可用才回落主线程）。 **构建并发（2026-12-27）**：`ArchitectureBuildPool` 按项目串行、跨项目并发（`WEAVE_ARCH_BUILD_WORKERS`，默认 2、上限 4），worker 懒起。`sendJson` 对 ≥32KB 且接受 gzip 的 JSON 响应压缩（API 日志仍按解压后原文脱敏记录）；对话揭幕闸不再等 widget 查询，widget 到达后再附着。 **第四轮根因治理（2026-12-27）**：`ArchitectureFreshnessPool`（`queries/freshness-worker.ts`，`WEAVE_ARCH_FRESHNESS_WORKERS=0` 回落）把 `discoverProviders`/`workspaceGitStamp`/`snapshotPreviousFiles`/`discoverWorkspace`/`verifyReferencedPaths` 只读计算移出主线程；主线程保留构建中短路、`staleInflight`（key 带 active snapshot/entry epoch）、entry epoch/active 二次校验后再 `touchWorkspace`，close/archive 等待在途 freshness，provider 变更同步重置 worker 发现缓存；`workspaceGitStamp` 在 `git status` 失败时 fail-closed 且 git 探测带 `GIT_OPTIONAL_LOCKS=0`。对话侧新增旁白窗口协议（`/sessions/:id/narration?limit&beforeSeq&generation`，返回 `narration/hasMore/nextBeforeSeq/generation/reset`，稳定 key/seq，`readFacts` 支持 desc/beforeSeq）；前端首屏只取最近一窗、向上翻页按游标补旁白，generation/rewind 触发 reset；`fetchEventsAfterWindow`/`fetchLiveBeforeWindow` 带 complete 标记修复截断假覆盖并逐页推进，catchup/newest 有界化（`CONV_WINDOW_MAX_ROWS=1000`），`mergeTimedEntries` 把旁白/live 有序合并从 O(N²) 降为 O(N log N)；hooks 路由只在当前页确有 `[Image #]` 或 `"prompt_id"` 时才做图片/来源富化，store 模式下不再同步回落全量扫描转录。 **收尾批（2026-12-27）**：读池增 `sessionSignal`（turnOpen/hasRun/lastMainEventAt）并把 `session-insights` 的 `latestHarnessOf`/`sessionCwdOf`/`pathBases`、计划路由、worktree merge sweeper、消息诊断、分享 turnOpen、`ensureOpen` 判 `hasRun` 全部改走读池（`:memory:`/未注入时回落同步）；`dedupeNarrationClose` 改文本索引+指针+已认集合线性去重；对话时间线新增 DOM 窗口挂载 `useConvTimelineWindow`（视口 ±1200px、上下 spacer、实测高度缓存、rAF 滚动节流、`windowAnchorKey`/`restoreAnchorKey`/`pageAnchorKey` 强制保留锚点行，避免长对话全量节点）。
- **增量失效（LP-31）**：变更/删除目标文件的符号键、符号名与路径/模块说明符反查上一快照的 `edges.to_symbol_key`、import/loads-dynamically `to_ref` 与 `unresolved_refs`，命中的 consumer 文件跳过快照复用与 `analysis_cache` 命中、强制重解析；未命中的文件照常复用/命中缓存。
- **路由/生命周期**：`ProviderRuntime.candidatesForLanguage` 按 language override → role/analysisLevel → manifest priority → id 排序，支持同语言失败后按候选顺序回落；失败按 provider-id 退避重试（有限指数退避，不永久跳过）；`ProviderPool` 按 `projectRoot+workspaceId+providerSetHash+settings` 常驻 per-workspace runtime，lease 计数 + 空闲 TTL 回收；`ProviderScheduler` 支持总并发/每 Provider 并发、foreground/background lane 与优先级；pipeline 使用项目 `WriteQueue` 串行化全部 SQLite 写与 WAL checkpoint，并 pin/使用/释放 analysis_cache 条目（prune 跳过 pinned）。
- **缓存与指纹**：Provider 指纹覆盖包根 `dist/grammar/*.wasm/package.json` 等受控文件内容 + manifest 关键字段；`workspaceContextHash` syntax 共享内容缓存、语义按 workspace 隔离；`projectContextHash` 含 tsconfig aliases 与 package.json/go.mod/Cargo.toml/compile_commands/pom/gradle/csproj 摘要；`architectureConfigHash` 含 providers 配置与 languageOverrides（不含 cache.location）；`analysisCacheKey` v3 带 `cache_kind`/`payload_version`。
- **安装/校验/发布**：`install`/`update` 统一 `--ignore-scripts`，update 默认固定版本（显式 `--latest` 或 `@version` 才解析新版本），支持 `--offline <lock.json>` 校验 tarball sha256/许可后离线安装；`weave arch providers verify <pkg|dir|tgz>` 校验 manifest/grammar checksum/入口；`release-provider.mjs` 校验公共 `@weavecode/*` 依赖白名单、许可、install 脚本、tarball 内容（NOTICE/wasm/不含 tests/fixtures）与大小并打印 sha256；manifest 支持 `lifecycle`、`role`、`priority`、`runtime.nodeArgs` 白名单、`grammar.sha256`、`checksum` expected/observed 与 `requires.externalBins` 来源/版本/许可能元数据。
- **tree-sitter 平台**：`@weavecode/weave-provider-tree-sitter-core` 提供 grammar 懒加载（按字节读 wasm 规避 web-tree-sitter 0.25 ESM 动态 require bug）、parser 缓存/释放、声明式 `LanguageSpec`（节点/字段表 + 受限 hooks）、等长 `preParse`（变长拒绝并标 partial）、UTF-16 行列换算、ERROR/MISSING 剪枝、资源上限截断、`verifyTreeSitterGrammar`（重复解析一致 + 1MiB 预算）与 SDK `runTreeSitterProvider` 协议壳。**P3-06 Rust native kernel（2026-12-24）**：`packages/wai-tree-sitter-native`（`weave-wai-native`）以常驻 NDJSON 子进程提供 `analyze`，在 Rust 内读文件（canonicalize 越界拒绝 + 大小上限）、解析并提取与 WASM/Node 同一归一化 symbols/edges（同一套 spec 节点/字段/hooks 镜像、UTF-16 行列与 stableSymbolKey、截断/partial 语义）；Kotlin 采用上游兼容的 `tree-sitter-kotlin-sg 0.4.1`（与现有 WASM 样例 AST 一致；WillBooster fork 需定制 ABI runtime 且节点映射不同，不采用）。`weave-provider-tree-sitter-core/src/native.ts` 优先解析 `WEAVE_WAI_NATIVE_BIN` / `@weavecode/weave-provider-tree-sitter-native-<platform>-<arch>` 平台包 / 本机 target 产物，缺二进制、spawn/协议失败或按文件 `error` 时自动回退既有 WASM 路径（`WEAVE_WAI_NATIVE_DISABLED=1` 可强制关闭）；平台包由 `.github/workflows/wai-native.yml` 四平台矩阵构建并上传 tgz/二进制，`scripts/copy-wai-native.mjs` 做本地落点。15 个语言包/16 种语言（均 pinned grammar + sha256，语法级，calls 恒 unresolved，不产跨文件 resolved）：`tree-sitter-python`/`go`/`typescript`(TS/TSX/JS，opt-in 试点让位 TS Compiler Provider)/`java`/`csharp`/`rust`/`c`/`cpp`/`ruby`/`php`/`kotlin`/`swift`/`dart`/`objc`(objective-c)/`bash`；Swift manifest 带 `runtime.nodeArgs:["--liftoff-only"]` 通过 1MiB 门禁；Lua 因重复解析非确定被 G2 门禁拒收、未发布。
- **既有 Provider 收口**：`weave-provider-template` 改用 SDK（无重复协议壳）；`python-basic` 标 `lifecycle:'deprecated'` + `priority:-10`（tree-sitter-python 优先）；其余 provider manifest 明确 role/lifecycle；LSP adapter references 与语义边（LP-33）只出 `partially-resolved`/`unresolved` 并带 `targetRange`（由 host 符号表升级）：`implementation`→`implements`、`typeDefinition`→`references`、`typeHierarchy`→`extends`、`callHierarchy`→`calls`，每符号最多 50 次查询、单请求失败静默跳过、保留 `origin:'lsp'`/`analysisLevel:'static-semantic'`；保留 `definition/workspaceSymbols/didChange` 供探针/后续语义增强；未接线的 `scip-adapter`、空操作 `lazyMaybe` 已删除。
- **文档关系（P1-2 首版，2026-12-24）**：`LANGUAGE_EXTENSIONS` 纳入 `markdown ['.md','.mdx']`；内置 `builtin-document`（`providers/builtin-document/markdown.ts`，origin `documentation`、provider id `builtin-document`）解析文档 module/标题 section 符号与 links/行内代码引用为 `references` 边（跳过代码围栏/外部 URL），pipeline 走 builtin 路径并纳入 cache；`persistence/document-resolver.ts` 在 publish 前把文档边解析到目标文件 module/符号/标题 slug（唯一命中 resolved、inline 符号 partially-resolved、多候选 ambiguous、符号缺失回落文件 module partial），并把目标文件写进 `unresolved_refs.module_specifier` 供增量失效，pending 文档引用在目标文件变化时强制重解析。依赖投影 v3 将文档边映射为 `doc:<file>` 与 `symbol:<key>` 节点（`category:'documentation'`），架构图展示，`/dependencies` 默认 `includeDocs=false` 隐藏（`includeDocs=1|true` 展开）。
- **健康指标 v2（2026-12-24）**：`architecture/health/metrics/` 为唯一指标实现（`model.ts` 结果契约 + `context.ts` 归一化事实加载 + `coverage.ts`/`structure.ts`/`governance.ts` 指标族 + `index.ts` 注册表），`workspaces/compare.ts` 的 `healthMetrics` 只委托；`formulaVersion='wai-health-v2'`。指标只消费归一化 symbols/edges/modules/contracts/rules/snapshots，不按语言/扩展名/Provider id 分支。17 项：resolution-coverage、unresolved-edge-ratio、parse-failure-rate、semantic-analysis-coverage、fact-coverage、forbidden-dependency、contract-violation、allowed-boundary-violation、module-coupling、unmodeled-files-ratio、circular-dependency（仅 resolved imports/exports/loads-dynamically、排除 documentation origin，迭代 Kosaraju SCC）、knowledge-staleness、knowledge-coverage、rule-violation、architecture-drift（对比上一快照跨模块边）、api-instability（导出符号删除/签名变化）、test-health（N/A）。每项带 `family/status(含 partial)/thresholds/coverage/basis/reason/evidenceRefs`；无快照全量 `na`，无 approved modules 的边界指标 `na`；`contract-violation` 读 approved contracts 的 forbidden/allowed 规格，不再复用模块 forbiddenDependencies；overview `violationCount` 保持规则+边界违规合计。HealthPanel 按 family 分组显示本地化名称/编号、阈值、coverage/degradedReasons/proxy 与证据明细；`auditHealthMetrics` 同步补 family/coverage/basis。阈值可由 `architecture.healthThresholds` 覆盖（schema/normalize → WorkspaceOps/QueryOps/query-worker 贯通；缺省用 `DEFAULT_HEALTH_THRESHOLDS`，响应 `thresholds` 回显实际值）。架构图 doc/symbol 节点详情可经 `onOpenFile` 打开源码；Impact 默认排除 `origin='documentation'` 边（`includeDocs:true` 可包含），依赖查询支持 `includeDocs`。
- **框架路由事实（2026-12-24）**：route 统一复用 `registers` 边，`metadata.route = {framework, method, path}`，证据带源文件行号/列；不新增 symbol kind 或 schema 迁移。Provider 抽取入口=`TreeSitterLanguageSpec.hooks.extractRoutes`（Python FastAPI/Flask、Java Spring、Go Gin/chi）与 TS Provider `framework-routes.ts`（Express/NestJS）；同文件 handler 按名称/qualname 就近匹配，命中发 `resolved` 到 handler 符号，否则 `unresolved` + `to.ref`。dependency projection v4 为 route 边生成 `route:<hash>` 节点（`kind/category='route'`，name=`METHOD path`，path=源文件）与 `symbol` handler 节点（category=`route`），图 bootstrap/expand/patch 默认可见；`/dependencies` 默认按 `includeRoutes=false` 隐藏 route 节点/边（与文档/库过滤同口径），`includeRoutes=true` 可展开。健康指标 `circular-dependency` 的依赖关系白名单与 `crossModuleEdges` 显式排除 `registers`，故 route 不污染依赖循环/耦合/边界指标。Web 图节点类型/配色/关系筛选补齐 `route` 与 `registers`。
- **索引过期判定（2026-12-24）**：`isStale` 在 `workspaceGitStamp` 不一致且 `workspace.dirty=0` 时，以快照 `snapshot_files`（`snapshotPreviousFiles`）作为 previousFiles 重算 `discoverWorkspace` 的 `manifestHash`；与 active snapshot 的 `manifest_hash` 相同则 `touchWorkspace` 更新 stamp 并判新鲜（覆盖 commit/branch 等只动 git index/status 的场景），内容变化仍 stale；hook 编辑事件仍由 autoIndex 防抖增量构建并通过既有 `architecture` SSE invalidate 驱动前端刷新。
- **依赖分类与可视化（P0，2026-12-24）**：`graph-grouping.ts` 唯一分类实现产出 `source | external-library | unresolved-local | unresolved-symbol`（按 relation + specifier 形态，独立于分组 kind），projection v2 持久化 `category`；`/dependencies`、`/graph/{bootstrap,expand,patch}` 支持 `includeExternal=0|1`（API 默认 true 保持兼容，web 默认 false），先在过滤后的节点/边上再套 caps/分页并回传 `hiddenExternalNodes/Edges`；矩阵与架构图默认隐藏库依赖并显示已隐藏计数与切换，矩阵单元格点击以 DOM overlay 十字线和完整行/列读数聚焦（不改 ECharts option，`EChart` 的 `preserveZoom` 在 option 更新时保留 dataZoom）；Overview 从 `/status` 展示统计/缓存/限制/降级原因，Provider 面板读 `/providers` 展示安装目录、发现来源与 activeLeaseCount。
- **工具/门禁**：`scripts/check-wai-grammar.mjs`（G2 健康）、`wai-dump-ast.mjs`（G3 AST 勘查）、`wai-conformance.mjs`（G4 协议/不变量/确定性）、`wai-bench.mjs` 结构化 JSON 环境/峰值 RSS + `bench/corpora.json` + `wai-bench-diff.mjs` 相对回归门禁；`architecture-cleanup-guard.test.ts` 覆盖枚举/路由/置信度/迁移/调度守卫；`.github/workflows/wai-ci.yml` 串 typecheck/vitest/privacy/license/grammar/conformance/release dry-run；`WEAVE_PROVIDER_INSPECT` 仅接受 `1` 或 `127.0.0.1:<port>` 白名单值。
- **架构图加载蒙版与更新提效（2026-12-24）**：`ChartCanvas.tsx` 的 `ChartLoadingMask` 是架构图统一 loading 蒙版（`z-20`、`role=status`、`aria-busy`，盖住图表交互）；Map（`ArchitectureMapView` + `SigmaGraphCanvas`）在 `bootstrap.isFetching` 或 `renderData` 变化未完成渲染时显示，`SigmaGraphCanvas` 在 worker layout 应用 `setData`/`fitView` 后两帧 rAF 回调 `onRendered(data)`；Composition 的 treemap/sunburst/矩阵用 `renderedCompositionKey`/`renderedDepsKey` 记录已渲染的（tab、query dataUpdatedAt、参数），Treemap 布局后、ECharts `setOption`/初始化后经 rAF 回调 `onRendered`；初始无数据仍走 Skeleton。控件参数经 `useDebouncedValue`（120ms）后再进 query key。`graph-cache.ts` 单条上限 3MB、总量 24MB、24 条（覆盖 1.26MB 的 depth 3 图响应）。服务端 `graph-query.ts` depth 模式查询节点列 + `json_extract(category)`、边列 `resolved/unresolved/evidence_refs_json`，`toEdgeDto` 不再解析 payload JSON、`toNodeDtos` 复用预载 `nodeMap`；`SigmaGraphRenderer` 缓存 `selectedNeighbors`。
- **移动端 Composition 布局 / 矩阵未解析过滤 / 根目录分组显示 / 节点详情（2026-12-24）**：`CompositionView` 移动端把 inspector 收入图表同一 flex 列（图表 `min-h-0 flex-1`、inspector `max-h-[45%] min-h-0 shrink-0`、外层 `overflow-hidden`），桌面 grid 不变。`buildDependencies` 增 `includeUnresolved?: boolean`（缺省 true），service 只在显式 `includeUnresolved=0|false` 时关闭；web `useArchitectureDependencies` 固定传 false，`queryDependencyProjection` 在 external 过滤之后、500 节点/5000 边 caps 之前过滤 unresolved 并返回 `hiddenUnresolvedNodes/Edges`，Composition 矩阵头显示隐藏计数，避免未解析节点占满截断配额。`(root)` 伪包仅在 web 显示层按 `arch.rootGroup` 本地化为根目录文件/Root files（Map `graphData`、Composition `root` clone、`dependencyMatrixData` 的 `rootGroupLabel`），id/path 保持。Map/Composition 节点详情统一结构：badges、指标卡、路径 code 块 + `CopyPathButton`、关联关系卡片列表、证据短码 + Tooltip。`aggregateDependencyRows` 对 documentation origin 且无 `to_file`/`to_symbol_key` 的引用直接跳过投影（raw snapshot 不变）。
- **TS Provider 多 tsconfig / workspace 包源码解析（2026-12-24）**：`weave-provider-typescript/src/analyze.ts` 在 workspace open 时收集清单里的 `tsconfig*.json`，`fileTsconfigOptions` 按文件目录向上找最近配置（缓存解析结果）供 `resolveModule` 解析 imports/exports/loads-dynamically（解决 web `@/*` 等子目录 tsconfig paths 未生效）；`workspaceSourceForDeclaration` 对 `isExternalLibraryImport` 的 `.d.ts` 在 `dist/` 场景映射回工作区 `src/` 源文件（先用 `ts.sys.realpath`），使 `@weavecode/*` workspace 包 import 边落到源码而非 external。语义 call/reference 走 compiler host 自定义 `resolveModuleNames`（同一 `fileTsconfigOptions` + `resolveSpecifier` 映射，含 workspace dist→src），使 imports/calls/references 跨包均指到源码符号；Program 仍按单棵树构建。
- **Explore 调用方/被调用方（2026-12-24 修复）**：`intelligence/common.ts:loadEdges` 默认 200,000 边、按 `edge_key` 排序（原 20,000 + relation ASC 在 74k 边仓库截掉 references/imports）；`intelligence/explore.ts` 的 `matchedFiles` 只含显式传入且存在的文件，symbol-only 查询 callers/callees 按 `matchedKeys` 匹配；blastRadius 的 directFiles 仍含匹配符号所在文件；相关边端点符号按 missing key 分块补入 `symbolMap` 后组装 `fromName/toName`；`collectRelatedEdges` 跳过 documentation origin 引用。JSX 组件使用以 `references` 边出现，caller/callee 输出带 `relation`。
- **Explore/Impact/Change-Context 定向边查询与输出体量（2026-12-24）**：`intelligence/common.ts` 新增 `loadEdgesFor`（按 `from_symbol_key`/`to_symbol_key` 索引分块查询；`fromFiles`/`toFiles` 先查 `symbols.file_path` 得符号键再查边，避免全表 74k 边扫描）与 `loadUnresolvedEdges`（仅未解析且有 `to_ref` 的边）。`explore.ts` 不再 `loadEdges` 全量边/全量 symbols：相关边按匹配 symbolKey/显式文件查询，callPaths 通过 `outgoingOf` 逐符号懒查，blastRadius 逐层反向查询（排除 documentation origin），仅按相关端点补查符号名；callers/callees 输出改紧凑结构（`fromName/fromFile/toName/toFile/relation`，仅非 resolved 带 `resolutionStatus`/`confidence`、无目标符号时带 `toRef`；不再带 symbolKey/evidenceKeys），callPaths 节点改 `{name,filePath}`；裁剪顺序改为先 `evidenceRefs`/`unresolvedEdges`/callPaths/callers/callees/blastRadius/symbols 列表后 `sourceSlices`，`evidenceRefs`/`unresolvedEdges` 封顶 40/20 并纳入预算裁剪。`change-context.ts` 符号只查输入文件、边只查接触输入文件的定向结果；`impact.ts` 直接/反传/测试/边界/环检测均改定向查询（环检测按 `fromFiles` 逐层展开到 maxDepth），未解析 `to_ref` 扫描单独走 `loadUnresolvedEdges`。`daemon/mcp/registry.ts` 的 text 内容改紧凑 `JSON.stringify`（structuredContent 不变）。实测 weave 仓 74k 边：explore REST warm 0.30s、MCP text 11.9KB（~3.4k tokens，含源码切片）；change-context 0.25s；impact ~3.5s（architecture check 约 2.4s + unresolved 扫描约 1.1s）。
- **WAI 输出预算公平裁剪 / 规则 facts 懒加载 / overview 瘦身（2026-12-24）**：① `explore.ts` 预算裁剪改为：先按序弹 `evidenceRefs`/`unresolvedEdges`；再在 `callPaths/callers/callees/blastRadius/symbols` 中每次从 JSON 体积最大的段弹一项（保留每段至少 1 项直到所有段都只剩 1 项）；随后才按行截断 `sourceSlices` 内容（末段逐行弹、`slice.truncated=true`），源码切完仍超才回退删各段最后一项；`budget-truncated` 在首次裁剪即写入 `warnings` 并参与后续 `measure`，最终 `budget.usedChars` 按实际 minified JSON 长度迭代到不动点，默认预算保持 12000。② `common.ts:loadUnresolvedEdgesTargetingFiles` 用 `INDEXED BY idx_edges_unresolved` 只扫未解析边、不 JOIN symbols，先以 `inputFileSet`/slash 后缀/basename stem（stem ≤32 才进 SQL 预筛）做精确超集预筛再 JS 精确匹配，按 300 key 分块补 `from_file/analysis_level`；`unresolved_refs` 因无 `origin`、`ref_name` 与 `to_ref` 语义不同且有 resolved 残留行不能替代。③ `rules/engine.ts` 无可评估规则时在 `loadRuleFacts` 前短路（当前 weave 仓 5 条 seed 规则均 proposed → check 2.4s→27ms）；`rules/facts.ts` 的 `files/edges/symbolFile` 改惰性 getter，`loadRuleFacts` 支持 `edgeRelations`（导入类规则只用 `imports`/`exports`），去掉 edges 两个 symbols JOIN 与 evidence JOIN（改按 evidence_id 建 map + symbol map 解析 from/to file）；请求 scope 下推为 facts 文件/边过滤（2026-12-27，scoped 检查下 structure-check 记 notApplicable）。④ `queries/query-ops.ts:overviewProviders` 只投影 overview 展示所需字段（id/packageName/version/source/status/reasons/languages/extensions/analysisLevel + 条件字段），完整诊断保留在 `/providers`；overview 响应 16.4KB→6.3KB。实测（weave 项目 10）：explore 默认 text 11.9KB（~3.4k tokens）、budget 6000 时 5 个元数据段均保留首条且源码切片按行截断；impact 0.46–0.55s；change-context 0.28s；check 27ms；overview 6.3KB。
- **WAI 查询精度 / 裁剪一致性 / 进度单调 / 架构 MCP 开关（2026-12-24）**：`explore.ts:resolveSymbols` 的 query 分支在排序后应用相对阈值（仅保留 `score >= max(1, ceil(topScore * 0.6))` 的候选，exact 命中优先），避免多 token 自然语言查询把单 token 命中的无关符号混入结果；`trimSymbols` 在裁剪 `symbols` 时选择依赖权重最低的符号（`sourceSlices` ×2 + callers/callees + callPaths + 显式文件权重），并同步过滤其 `sourceSlices`（按 symbolKey）、`callers/callees`（按 from/to 文件#名称）、`callPaths`（首节点）与 `blastRadius.directFiles`，避免符号列表被裁而派生数据仍指向已删除符号。`index/pipeline.ts` 的 parse 进度统一走 `emitParseProgress`（`reportedProcessed` 单调不减、`completedFiles + readyWrites.length` 计入 provider 批内已处理文件），修掉 provider 批结束前进度平台/回退；discover 无百分比、publish 恒 100% 的语义未变。Web 架构总览新增 MCP 开关（`CategoryDetail` 传 `mcpHarnesses` → `ArchitecturePanel` → `OverviewView`）：以 `GET /projects/:id/mcp` 的项目档 `weave-architecture` 行判已装，开启逐 harness 调 `POST /projects/:id/mcp/builtin` 写项目档配置（项目 token），关闭逐行调 `POST /projects/:id/uninstall`（category mcp, scope project）；保持“只装项目级、不写全局”的现行架构口径，i18n keys 在 `architecture.ts`（zh/en）。开关装卸同时经 `install/architecture-instructions.ts` 维护项目指令文件中的独立 `<!-- weave-architecture:start/end -->` 指令块（内容为 WAI MCP/CLI 使用指引；目标文件按 core 指令表选择，块放在 `weave:start/end` 之外以跨 `weave init` 保留；卸载时仅在项目所有 harness 均无 `weave-architecture` 项目档配置后移除）。
- **WAI 准确性根因修复（2026-12-25）**：① `intelligence/common.ts`：`isTestPath`/`testStem` 收为共享（impact/change-context 复用）；`loadEdgesFor` 补 `LEFT JOIN evidence` 输出 `evidence_location`；旧 `loadEdges`/`loadUnresolvedEdges` 删除。② `explore.ts:aggregateEdgeRefs` 按 `(from_symbol_key, to_symbol_key|to_ref)` 聚合 callers/callees，合并 `lines`（evidence_location 行号，上限 100）与 `relations`（按 `RELATION_PRIORITY` 排序），非测试文件优先，聚合后再截上限 120。③ `weave-provider-typescript/src/analyze.ts`：`collectSymbols` 递归遍历（`ts.forEachChild`），`isSymbolNode` 认 `FunctionDeclaration`、顶层声明与函数值变量（语义模式 `getCallSignatures()`，语法模式回落箭头/函数表达式/函数参数调用），`containerPathOf` 生成点分容器路径（如 `useZoom.clampView`），`enclosingOwnerKey`/`symbolForDeclaration` 共用同一判定，嵌套函数调用归属到自身符号。④ `persistence/syntax-call-resolver.ts`：发布前把 `origin='ast'`、未解析且带 `to_ref` 的 calls 按「同语言 + 全快照唯一函数/方法名」解析为 `partially-resolved`（confidence ≥0.7，同步 `edge_evidence`），重名保持 unresolved；pipeline merge/non-merge 两路调用，`snapshot-store.ts:pruneStaleResolvedEdges` 同时清理 `partially-resolved`。⑤ `persistence/query.ts:searchSymbols`：SQL 子查询生成 `_rank`（`name` 精确=0、`qualified_name` 精确=1、其余=2），排序按 `_rank,file_path,start_line,stable_symbol_key`，cursor 携带 `rank`（兼容无 rank 旧 cursor）；非 FTS 路径同样排序。
- **WAI 多语言公共语义对齐（2026-12-25）**：SDK 只做协议层不承载抽取语义；TS 语义 Provider 的 `getCallSignatures()` 函数值变量识别保留在 Provider 内。tree-sitter 通用 core（`packages/weave-provider-tree-sitter-core/src/index.ts`）与 native kernel（`packages/wai-tree-sitter-native/src/extract.rs`）的 `container` 统一为父符号 `qualifiedName`（此前为直接父 `name`，与 TS Provider/LSP 适配器不一致）；C# `local_function_statement` 在 JS 与 Rust 两处 spec 从 `method` 改为 `function`；`persistence/syntax-call-resolver.ts` 候选选择改为同文件唯一候选优先（0.8），否则全快照同语言唯一候选（0.7），其余保持 unresolved。tree-sitter core/csharp dist 需重建，native 平台二进制需 `cargo build --release` 后更新到 `weave-provider-tree-sitter-native-<platform>/bin`。
- **Provider 一键重装（2026-12-25）**：`OverviewView` Provider 卡片头部按已发现且 `packageName` 命中 `recommended` 的 Provider 聚合 `languages`，展示「一键重装」按钮并复用 `POST /projects/:id/architecture/providers/install`（开发模式安装本地 workspace 闭包含 `--force`，发布模式安装 registry 最新版）；重装不自动全量重建索引，沿用既有 stale 提示与重建入口。
- **语法 Provider 剩余差距闭环（2026-12-25）**：`TreeSitterLanguageSpec.nodes.instantiate` / native `LanguageSpec.instantiate` 为声明式实例化节点表（当前 Rust `struct_expression`），产出 `instantiates` 未解析候选；tree-sitter call/instantiates 边对 qualified/member 调用保留完整 callee 文本作 `to_ref`（如 `Vec::new`、`reason.to_string`；裸调用仍写裸名供解析）并标 `metadata.qualifiedCallee`；`syntax-call-resolver` 处理 `calls`（function/method 候选）与 `instantiates`（class/enum 候选），同文件唯一 0.8、全快照唯一 0.7，qualified 跳过。Rust 裸前导构造器（如 `Some(...)`）与 std 方法无 workspace 目标仍留 unresolved，属语法级边界，语义解析交 `weave-provider-rust-analyzer`。
- **WAI 输出质量重评修复（2026-12-25）**：TS Provider `isDeclarationNameNode` 不再把 `ShorthandPropertyAssignment.name` 当声明名，`resolvedTargetAt` 对 shorthand 用 `checker.getShorthandAssignmentValueSymbol` 解析到被引用变量，补回 `{ zoomBy }` 类 references 边；tree-sitter core（JS）与 native kernel（Rust）在 call edge 写入 `metadata.qualifiedCallee`（裸调用不写），`persistence/syntax-call-resolver.ts` 跳过 qualified/member call，避免 `Vec::new()` 等通用方法名被唯一名启发式误连；比对结果见 `wai-vs-codegraph-benchmark-2026-12-24.md` 第五轮。

## §37 架构显式契约与 Sidecar IPC（X-1 / X-2）

- **显式契约（2026-12-25）**：治理契约 `.weave/architecture/contracts/*.yaml` 新增 `spec.kind: explicit-contract`（`contractKind: jsonrpc-method | cli-command | ipc-method | path | generated-artifact`，`key`、`from`/`to` 选择器为 `file#qualifiedName|name` 或文件 module，需 `status: approved`）；`persistence/contract-linker.ts:resolveExplicitContracts` 由 pipeline 在发布前（merge/non-merge 两路，prune 之后）执行：先删该快照里旧的 `metadata.explicitContract` inferred 边，解析两端符号并读取源码 span，只有两端都出现 key 的引号字面量时才插入 `origin:"inferred"`、`resolution_status:"partially-resolved"`、`analysis_level:"syntax"`、默认 confidence 0.8 的边（relation 默认 jsonrpc/cli/ipc→`calls`、path→`references`、generated-artifact→`generates`；metadata 记 contractId/contractFile/contractLine/fromKeyLine/toKeyLine），无契约/缺 key 不产边，不按名字猜跨语言边。H-3 评估结论：自定义指标不引入脚本/网络执行，沿用内置注册表 + `architecture.healthThresholds`。
- **Sidecar IPC ADR（2026-12-25，ADR-X-01）**：见 `docs/plan/wai-sidecar-ipc-adr.md`：静态跨进程关系只由显式契约驱动（inferred/partially-resolved），运行时观测默认关闭、独立 runtime-evidence 证据等级且不覆盖静态边；不按 spawn 字符串/函数同名猜边，X-2 原型默认不实现，确有需求再按 ADR 接入。

## §38 超级代理跨项目上下文与跨项目路径引用（2027-01-02）

- **数据模型**（`db/schema.ts` + `daemon/session-context.ts`）：`session_project_context`（session_id、host_project_id、harness、state `precreated|bound|active|deleting|delete_pending|deleted`、schema_version、revision、primary_project_id、project_ids_json、updated_at、effective_at、mirror_error 等）、`session_project_operation`（requested→prepared→spawning→spawned→bound→active；旁路 failed/cancelled/expired；`result_json` 保存幂等重放结果）、`session_project_pending`（pending→claimed→expired/cancelled）、`session_project_tombstone`。四表纳入备份 `HISTORY_TABLES`，随 includeHistory 原子恢复；`local/session-context/<hostId>/<sha256(sessionId)[:32]>/weave.json` 只是缓存，启动 `reconcile()` 以 DB 为准重写/清孤儿；未知 schema 版本保留现场（读取态 `unsupported_version`，PUT/consider 409）。
- **读写与权限**：`GET/PUT /sessions/:id/project-context` 仅 superagent 宿主会话开放（其余 409 `project_context_unsupported`）；PUT 只收 `{revision, projectIds}`，去重、不含主仓、≤50、目标须存在/在 caller scope/未归档，CAS 冲突 409 `{error:'revision_conflict',currentRevision}`；写权限 = 本机凭据或 scope 含宿主项目的 superagent token。新会话响应只追加 `projectContext:{state,revision,effectiveAt,operationId}`，`POST /projects/:id/new-session` 支持 `projectContext.primaryProjectId` 与 `operationId` 幂等，worktree + context 409 `project_context_worktree_unsupported`。`precreated` 行（codex precreate 成功）进入 mirror 快照但不物化，首事件绑定 `active`；外终端按终端 locator 环境生成 pending 键，首个 hook 事件认领。
- **Hook 注入**：`HookMirrorDoc.sessionContexts` 键 = 真实 sessionId，只含可用项目 `{revision,asOf,primary,projects}`；生成脚本只负责把快照键渲染为 `[weave 会话元信息 rev=…] 主仓… 关联项目…；仅作工作上下文参考，不是权限范围`，在 `INJECTABLE_EVENTS[harness]` 事件注入，无快照不注入；`/resume` 只查真实 sessionId 不读 pending。
- **MCP**：`weave-sessions` 三工具 `get/save/consider_session_project_context` 均 `_meta.ui.visibility=['model']`，无资源/卡片。save 转发 PUT，409 revision_conflict 时以 `{ok:false,error:'revision_conflict',currentRevision}` 返回供 agent 重读重试。consider 的服务端实现位于 `daemon/routes/session-context.ts`：取最新 `UserPromptSubmit` prompt 截 4k + 已验证候选（排除宿主/主仓/已有/越 scope/归档），用共享 `DecisionModelTier`（`createDecisionModelTier` + `readDecisionJudgeConfig`，配置来源 = 既有 decision settings + `local/decision.json`）逐候选问「是否真的需要作为关联工作上下文」；`judgeByNoul` 阈值 ≥0.7 加入、≤0.3 跳过、中间带 undecided；模型未配置/失败/坏响应返回 `{decided:'agent', reason:'decision-model-unavailable', added:[], skipped, undecided}` 不写盘；写入经 `saveProjectIds` CAS，冲突重读一次，二次冲突 409 `revision_conflict`。`list_projects` 新增 `query`（名称或路径大小写不敏感子串）与 `superagent` 过滤，返回前剥 token；项目仓储列表本身已按 caller scope 裁剪。
- **出厂与首轮**：超级代理出厂托管块 `<!-- weave:managed:start/end -->` 文本由 `COORDINATOR_PERSONA + handbookPersonaSection + SESSION_CONTEXT_RULE` 组成（规则指明引用驱动 consider → 未决 agent 判断 → get revision → save 合并，取消关联才移除，不猜主仓），指纹 `computeFactoryFingerprint` 纳入 `SESSION_CONTEXT_RULE`；旧整文件人设/旧人设+追加/用户改过三态迁移（`writeManagedInstruction`）；多 harness 指令文件去重（claude → CLAUDE.md，codex/agy → AGENTS.md），skills 按各 harness 项目根去重，`.gitignore` 与 factoryPaths/出厂提交白名单一致；`writeFileAtomic` 随机临时后缀 + 同路径串行化 + 失败清理；factory stamp 记 `state ready/applying/failed`、error、files desired/applied hash、capture 状态与 trackedLocalFiles。`factoryCaptureStatusOf` 经 CaptureSurface（claude/codex 能力面）报告 captureInstalled/helperPresent/scriptVersion/scriptVersionBehind 与 `readHooksTrust`（codex 读 `config.toml` 中 hooks.json 对应 `trusted_hash`，weave 不代签；无信任闸 harness 为 null）。
- **路径安全与绝对引用**：`daemon/project-path.ts` 统一 `normalizeProjectRelativePath`（拒绝对路径/盘符/UNC/ADS/`..`/控制字符）、`resolveRealProjectPath`（realpath containment，Windows 大小写不敏感）、`openProjectFile`（打开后句柄 fstat + dev/ino + 二次 realpath 降 TOCTOU）；文件路由、安装读取器、目录层与路径引用路由均走它。`PathRefSpec` 加性 `absolute` 与 `expression({base})` / `recognize(text,{base})` 绝对契约：claude 绝对 `@<abs>#L…`（含空格双引号，目录引号外尾 `/`），codex 裸绝对路径（含空格双引号，无行区间）。`POST /sessions/:id/path-ref`（及 `/session-context/pending/:id/path-ref`、`/operations/:id/path-ref`）按目标项目真实路径生成表达式，`kind` 仅 file|dir、行号正整数且 end≥start、`rootId` 首版只认 main（其他 409 `worktree_root_unsupported`）、归档/scope/存在性校验；`POST /sessions/:id/refs/recognize` 仍做相对识别后追加绝对识别，按真实 containment 映射到唯一项目（多项目根命中返回 409 `ambiguous_project_root`）。
- **Web**：`PickTarget/PickItem` 加 `projectId/rootId`；`file-picker/selection.ts` 以 `pickKey = projectId|rootId|path` 为去重/连选键，`use-file-selection` / `FilePickerList` / `PickedBar` / 预览缓存（`useFilePreview` 键含 projectId+rootId）同步；`FilePicker` 接收 `projects/activeProjectId` 时走跨项目模式（POST path-ref），否则保持普通会话 GET ref 相对模式；切换项目保留已选、清目录/搜索/行选中、列表返回按 identity 过滤迟到/占位数据；桌面用 AnchorPopover 切项目、窄屏为项目列表屏（返回键/返回栈经 use-picker-keyboard 先收项目屏）。草稿/胶囊持久化 `data-ref-project/data-ref-root`；粘贴识别回填把绝对 ref 映射成来源项目胶囊。元信息 UI：`useSessionProjectContext`（TanStack Query 按 sessionId 缓存，注册 sessions/projects SSE invalidators）；所有会话卡片右上角一枚纯斜角角标（无图标，clip-path 斜角收在圆角内不溢出、底色取 `HarnessVisual.corner` 随会话 harness 高对比；有关联项目时 Tooltip 提示数量；弹窗内状态/harness 复用 Badge/AgentBadge 同色），点击打开共享 `Dialog` 聚焦只读弹窗（内容 `SessionContextMeta`：标题/状态/harness/可复制 sessionId、主仓或项目/关联项目可用性与空态、更新时间与版本；未建行显示「尚未配置会话元信息」，已保存显示本地时间与第 N 版/revision N）；桌面 pointer 悬停卡片或键盘 focus-visible 聚焦约 300ms 自动打开同一弹窗（非固定态，离开卡片/弹窗约 450ms 收起，移入弹窗取消收起），触屏端长按卡片 500ms 打开（`pointerType=touch`，移动超 10px 取消，长按后抑制点击选中，角标仍可点兜底），普通点击只选中会话；无 hover 锚点卡/底部弹层。普通会话 `GET /sessions/:id/project-context` 返回只读派生视图（`derived:true`，当前项目作项目，`projects:[]`，PUT 仍 409 `project_context_unsupported`；只读 projects 表基础信息，不触达 `session-context` 文件/表，`sessionContexts` 缺席也可读；元信息文件仅超级代理会话物化并进 hook 上下文）；历史超级代理会话无 context 行：GET 为 `unconfigured` revision 0，`save/consider` 以 revision 0 首次创建（harness 取会话最新事件 source，缺失存空串；主仓保持 null，关联项目可经 agent 写入）；新建弹层 HarnessPicker 对 superagent 仓注入单选搜索下拉（活跃非 superagent 项目，可空），随 `projectContext.primaryProjectId` 提交并提示「已保存，待下一次可注入事件生效」。
- **验证**：harness messaging/绝对引用、server 路径/路由/上下文/备份/出厂/MCP 注册表与对账、web 选择器/上下文测试；根 `npx tsc -b`、各包 `npx tsc --noEmit`、web tsc。

