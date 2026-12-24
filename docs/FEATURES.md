# Weave — 功能总览（当前态）

> weave 是多 harness 的 coding-agent 管理工具：`weave init` 往项目里注入 harness 能力，后台 daemon 采集事件，web dashboard 提供全局项目 × 会话的统一视图。支持 Claude Code 与 Codex 两个 harness（能力差异见 `docs/ARCHITECTURE.md` 的槽表；行为硬约束见仓库 `CLAUDE.md` 的 Architecture 节）。
> 本文只列**当前已实现**的功能。安装与命令速查另见内置技能 `weave-user-guide`。

## 一、CLI 命令面（8 个顶层命令）

| 命令 | 作用 | 常用参数 |
|---|---|---|
| `weave init` | 在当前项目初始化 harness：目录树（`.claude/`、`.weave/`）、settings 合并、helpers、`.mcp.json`、CLAUDE.md 生成块、skills/commands/agents 模板、插件模板注入 | `-p minimal/default/full`、`--force`、`--no-interactive`、`-d <dir>`、`--harness claude,codex`、`--hooks` |
| `weave uninstall` | 移除 init 生成物（init 提交恰为 HEAD 时回滚指针，否则生成卸载提交） | `-d <dir>` |
| `weave status` | 查看当前项目 harness 状态 | `-d <dir>` |
| `weave daemon start\|stop\|status` | 管理后台守护进程（start 不开浏览器） | — |
| `weave dashboard` | 在浏览器打开 web 控制台（必要时先起 daemon） | `--no-open` |
| `weave scan` | 扫描并注册 weave 已初始化的项目 | `-d <dir>` |
| `weave chpass <新密码>` | 修改 dashboard 登录密码（本机执行免旧密码；dashboard 端无改密入口） | — |
| `weave doctor` | 诊断本机与 weave server 的接线（检出是否注册、daemon 可达性）**+ 消息投递诊断**（采集脚本是否 weave 生成并上报凭据 / 逐会话三通道可用性与队列积压，中文修法提示） | `-d <dir>` |

init 的写文件纪律：`.weave/` 内 weave 自有文件可刷新、用户文件仅追加合并不覆盖；CLAUDE.md 只有 `weave:start/end` 块是生成的；根 `.gitignore` 与用户改过的嵌套 `.gitignore` 永不覆写；`.claude/`、`.weave/` 各带自忽略 `.gitignore`（想跟踪项目级插件源需窄例外，见第五节）。

## 二、daemon 与 dashboard 功能域

**项目列表**：前端活动序（lastSeenAt 倒序、新会话置顶、静默沉底，1 分钟周期统一落地 + FLIP 动画）；行内开终端 / 开资源管理器快捷（终端窗口数角标，后端隐藏刷新器探测）；全局管理卡片下方实时画面按钮带可预览目标数角标（与终端按钮同配色，SSE `previewTargets` 事件驱动；`选择画面` 选择器与角标共用同一份快照，打开即读；列表每行显示可预览 / 不可用状态与原因，角标只计可用目标）；「有更新待同步（n）— 点击立即同步」角标（对照已装资产与库源 + 项目自有 weave 源 `.weave/plugins` 的模板漂移；`push` 帧绝对值快照优先、hover 懒拉兜底，源变更 / 同步落地 / 新客户端接入即对账；点击 `sync-all` 覆盖物化模板）；autoSync 开关（开着则后台自动同步）；归档（清空历史会话与管道文件、可恢复）；拖拽排序；已接入 harness 标签（init 选择结果，每 harness 一枚 `harness-meta` 配色的 tag）。

**会话列表**：顺序 = 前端活动序（lastSeenAt 倒序、活跃上浮、静默沉底；1 分钟周期统一落地 + FLIP 滑动，既有行不随事件抖动）；数据随 SSE 事件流实时刷新；**按终端分块**（同一块可见屏幕上的会话聚成一块，块头标终端 + 会话数；块里只有一个会话也照样立块头——块头答的是「这块屏在哪」，反查不到所在屏幕的行不分组、原位留在块外）；表头「会话名称过滤」搜索框（前端按显示名大小写不敏感子串过滤列表与计数；窄容器换到第二行独占整行，宽容器在「新建会话」左侧）；「新建会话」——把 harness 裸 bin 打进本项目**已打开的终端**（复用其 pane 分屏；**一块可见屏幕最多 6 个 pane**，满了只能新开终端），起哪个 harness 由本项目 init 选择结果定（多个能起的弹窗选、一个直接起、一个都起不了置灰）；没有已开终端（终端数角标为 0）时置灰、服务端同时 409 把关；行内改名（`pending_title` 随下一拍 hook 回执生效）；行内开终端（按钮 loading 一直挂到该会话转绿为止——`pidAlive` 由 liveness push 补丁，30s 兜底放行，防在「已 spawn、绿还没到」的空窗里重复点出第二个 `claude --resume`；**三处「开终端」按钮同口径**：会话行等转绿、项目行等终端角标上涨、表头「新建会话」等新会话行落进列表，共用 `lib/await-gate.ts` 一把闸——数据一变 poke 一次、命中或超时才收圈，没有「POST 一返回就收圈」的按钮了）；在途消息角标（`push` 帧绝对值快照，事件驱动非轮询）+ 对话图标 amber 态；**新建会话的首个 hook 事件一落就进行列表**（仅一条 SessionStart 也算，不再等首条 prompt）；无 prompt 幽灵会话 10 分钟自动清理（行内倒计时 tag 就是剩余保留时间）；会话删除走级联清理。**会话状态七态**（运行中 / 压缩中 / 失败 / 打开 / 关闭 / 已终止 / **已中断**）由 `session-status.ts` 单点推导，行状态点、项目行计数、事件链组头、对话弹窗尾标全部同源；**已中断** = 用户按 ESC 打断这一轮——hook 域没有这个事件（实测 45 次里 41 次连 Stop 都不发），服务端读 claude **转录尾部**的中断标记判定（晚于最后一条事件才算，故自愈），展示口径同「打开」，且不再露停止按钮。

**全局任务总览**：跨项目聚合（项目下拉 + 时间段筛选，客户端过滤）；行序与会话列表同口径（同一份冻结活动序，跨项目混排不分组）；行点击跳进对应项目任务视图。

**全局搜索（Ctrl+K）**：四路（会话名 / 聊天记录 / 文件名 / 文件内容）分组懒加载。语法：裸词 AND、`"引号短语"`、`-排除`；范围筛选 `:project:项目名`（可多枚）、`:session:会话名`（与项目级联，会话更精确；冲突时标红项目 token 并提示、不检索）；内容范围 `:file` 文件名 / `:content` 文件内容 / `:chat-message` 会话内容；`:project:`/`:session:` 输入时给项目/会话名二级候选。每组末尾有「加载更多」行（加载中/失败重试/搜索中），只有最后一个非空组在用户滚动后触底自动续拉；服务端按 `budgetMs` 先回已有结果并后台续扫，游标过期（60s 滑动 TTL / 查询变化）回 410；文件内容逐项目限时只标未完成不拖全局，文件名路跳过未建索引项目并提示数量。会话/聊天行点击行内展开上下文预览，「打开会话」或 Shift+Enter 跳转；文件/内容行 Enter 直接打开文件浏览器定位。键盘 ↑↓/Enter/⇧Enter/Tab 补全/Esc 分层（补全→预览→关闭），输入法组合态不拦截，触屏行高 ≥44px。联邦 `search` 与内置 MCP `search` 同步支持 `group/cursor/limit/budgetMs` 分页。

**事件链（LifecycleMindmap）**：会话事件的树状生命周期图——转场节点、subagent 子树、指令挂点；pending 指令路径 amber 高光沿 event → group 回传。画布底纹与底色可调（网格 / 点阵 / 十字 / 无 + 默认 / 蓝 / 紫 / 绿 / 琥珀底色，画布右下角一枚小工具条），深浅色自动适配、选择存 localStorage，事件链 / 编排画布 / hooks 链路三处共用同一份偏好。

**指令池（hooks dispatches）**：规则触发的指令走 pending → injected → running → succeeded/failed/timeout 生命周期；`auto`（事件自动派发）/ `manual`（人工补派）两模式；指令链路与事件链联动高光。

**hooks 规则与插件面**：规则包（内置 `rules/` + 市场安装）可启停；插件按 builtin / user / project 三作用域加载，项目级启停覆写；插件热重载（文件变更防抖重扫）；插件包安装 / 卸载（走 harness 能力面）。

**问答面**：阻塞式问题（AskUserQuestion / 计划确认 / 权限确认）的远程作答——会话行问答角标 + 弹窗按钮镜像终端模态框的键序作答。三种形态都由面自己决定：多问 / 多选面按宿主同款渲染成「逐问勾选 + 收尾屏」表单，一次性提交整份作答（未答完禁用提交）；单问单选的单问面点行即答；**预览形态**（宿主对「单选 + 任一选项带预览」换的左右分栏）渲染成「左选项 | 右预览原文 + `Notes:` 备注行」，选项行只挪高亮（提交另按发送键）、尾行「Chat about this」不编号、**没有** Other 行、不渲染选项描述。弹窗尺寸按形态给缺省（预览形态宽得多），桌面可拖右下角调整、按形态各记一份，`<lg` 整屏单列（不出现拖角、预览分栏塌成上下堆叠）。权限确认自动补最近工具上下文；daemon 重启后从事件重放重建待答面。

**消息域**：三个触发源 × 自动三层投递。手动发送（dashboard 弹窗，无模式选项——恒走 prompt 通道按优先级自动完成）、会话提醒订阅、**多份命名编排**（**多入口/出口有向图**：节点 = 会话或 webhook（入口带触发端点、出口填出站 URL），中间只能会话，入口 = 无入边、出口 = 无出边，可多起点多终点、任意扇入扇出；成环在保存时拒、单次运行投递预算 200 兜底；消息传递推进——**每到一条上游就执行一次**（不等其他前驱），目标每收一条被激活一次；目标判死自动拉起终端、拉起后等它的 inbox 凭据就绪再投（到达前启动 + socket 就绪）；**连线正文支持变量**：`{upstream}` 上游这一轮输出、`{summary}` 本边提取结果（**提取指令**让上游会话 fork 一个无头回合按需提炼，不动原会话、不留转录，宿主不支持就回落 `{upstream}`）、`{session}` 上游会话名；**入口会话的自然回合完成会自动启动下游**（编排投出来的回合不算），编排可一键停用；手动 / **webhook**（载荷随入口出边正文下发）/ **cron**（可视化表达式）三种触发；一次触发一行运行日志，全局统一列表可查、自动留 7 天 + 每编排 100 条并可手动清理；重启后在跑的 run 标 interrupted 不自动续跑）。prompt 通道：**①-a 会话 inbox socket 直投**（毫秒级、零进程，编排域排第一；手动面恒走终端以保证用户权威）→ ①原生中继（claude SendMessage，目标会话可见 `Message from @weave`）→ ②终端 send-text 兜底（经终端后端泛化，bracketed paste + CR 提交）→ ③promptbox 队列（daemon 写、hook 消费，双触发冲洗）。投递终态在途视图可查 `via` / 回执；prompt 送达未回执或投递失败会暂停该会话队列冲洗，回执命中或手动重发解闸。 **对话弹窗**（会话行图标）：用户投递的 prompt + 每轮 Stop 的最终总结（`raw.last_assistant_message`），不落库、只查既有事件流（开/闭轮两类事件 + `beforeId` 游标翻页）——默认最新 10 条、向上**拉动**加载更早（贴顶不取，继续滚/拖够一截才取一页）、已翻页留前端、逐条时刻戳；投递行的 `via`/回执/重发挂在被认领的气泡上，Held/失败/暂停闸成因排在尾部；两侧气泡都走 markdown 预览（同一渲染器，用户原文的段落保留软换行）——**发送（右）蓝底、回复（左）中性灰**，一眼分得开；**终端里粘的图也能回显**——hook 只有 `[Image #N]` 占位，打开对话时按需从会话转录把图补进图库并挂到那条开轮事件上，气泡照常出缩略图（第一次打开这段对话会多等一拍，之后就快了）；**发送键左侧**带**停止按钮**（判据 = 回合开着才露、已中断不露，与事件链组头同源）、**输入框上方控制行**（执行模式一键切、模型下拉、**思考强度拖动调整**——档位词表按 harness 声明，claude 五档、宿主按模型能力自动降档，下一轮事件回报自动跟上）、**历史过滤**（全部 / 我发的 / 回复）与**多选导出**（桌面右键菜单、触屏长按进入；**全选** = 已加载的全部条目，不随过滤变；勾选后**复制到剪贴板**（带本地 `YYYY-MM-DD HH:mm:ss` 时刻戳）或**分享图片**——canvas 卡片，正文按窗口那套 markdown 预览排（标题/列表/代码块/引用/表格都照着画），可复制到剪贴板或下载 PNG）；**改动汇总**（右键菜单第二项）：**默认只看右键那一轮**（上一次回复 → 这一次回复之间改过的文件），头部可切「全部对话」看整段；按文件折叠摆 diff——一条折叠条一个文件（路径 + 增删行数 + 改动处数），展开逐处看 `before → after`（行级 diff，未变区折叠）；数据走 harness 的改动提取面（claude 读会话转录里的 Edit / Write / MultiEdit 调用，与库里被裁过的 hook 事件无关），单处超长标「已截断」、读不到或该 harness 没有提取面就如实说明，不摆空壳；**MCP App widget**（SEP-1865）：只有实际触发 App 渲染的调用才计入实时卡片（claude 认结果行 `mcpMeta._meta.ui.resourceUri`、codex 认 rollout 的 `mcpAppUi`；仅声明 UI 但未渲染的工具调用不进 tabs）；widget 内可调宿主工具（经父页代理，只能调自己绑定过的工具）、读写会话级数据、请求全屏、跟随主题热翻；MCP server 掉线后历史 widget 降级为占位说明；窗口宽度默认跟屏幕走（宽屏优先，桌面可拖角改大小、拖标题栏挪位），窄屏铺满单列。 **会话 recap**：宿主自动生成的最近一条会话回顾（claude = `away_summary`）悬浮在对话气泡区顶部（不挤占气泡布局）以本地化标签（zh `※ 回顾:` / en `※ recap:`）的单行跑马灯展示，无内容不占位；点击展开完整多行、点其他区域收起；只显示最新一条，SSE 实时替换。**投递诊断**（只读）：`GET /messaging/diagnostics`（`?project=` / `?session=` 可选）汇总「采集脚本 × 会话 × 通道 × 队列」——脚本是否 weave 生成、生成版本、能否上报 inbox 凭据与 pane env；逐会话列出直投 / 中继 / 终端三通道各自 `ready / unavailable / unknown` 与原因、队列条数、暂停闸、存活三态、提示码；`weave doctor` 打一节人类可读版（中文修法）。**纯被动派生**（不连 socket、不枚举 pane、不起中继子进程），**凭据（socket 路径 / token）永不进响应**。

**提醒订阅**：按会话订阅触发类型集（`idle` 空闲 / `turnEnd` 回合结束 / `messageFailed` 投递失败）+ 次数（NULL = 持久化）；命中经三通道通知——页面内 toast、浏览器系统通知（安全上下文 + SW）、Web Push（页面关掉仍可达，VAPID + aes128gcm，订阅撤销自愈）。触发即重新拉取目标会话状态。

**外发提醒通道**：企微 / 飞书 / 钉钉群机器人、飞书 / 钉钉应用机器人（OAuth 应用凭据）、邮件（SMTP）；设置页逐通道按类型测试发送。**通道选择三级级联**：全局启用只是可选池，项目 / 会话**默认不接收**、需手动接入——项目卡右键「通知通道」三态「全部启用 / 不接收 / 指定」，会话卡通知弹层三态「跟随项目 / 不接收 / 指定」；Hook 提醒只发解析集内的启用通道。应用通道的**目标群按项目/会话级指定**（通道本身只存认证，项目级必填、会话可覆盖），发送按「会话 → 项目」解析。**Agent 通用发送**：`POST /notify/send`（text / markdown / image / file / link / card；不带 channelId = 解析集广播、带 = 点名，越界 403）与 `GET /notify/available`（当前作用域可选通道与目标群）、`GET /notify/capabilities`（平台支持类型与大小上限）；通道可逐类型开闸（`allowedTypes`，图片/文件/卡片默认关）——企微可发图片（≤2MB JPG/PNG）与文件（≤20MB，upload_media 两段式），应用通道可发图片/文件（平台各自上限），邮件可带附件；卡片 = 标题 + 正文 + 键值行 + 跳转按钮，全平台原生渲染。内置 MCP `weave-notify` 暴露发送组，通道与级联/目标群配置的控制组仅 superagent 项目可用。

**实时画面（只读预览）**：启动条目的实例行、项目卡火箭角标、对话头部三处入口，把实例的窗口/页面实时嵌进 dashboard，本机与跨机同一套协议。画面墙选择器现扫全机目标：CDP 浏览器、各显示器桌面（多屏分别列出）、本机网页服务、全机可见窗口（weave 会话/实例进程树内的排前，外部窗口标「非 weave 启动」）；每行显示可预览 / 不可用状态与原因，角标只计可用目标。主窗画面墙是非模态悬浮窗（不影响其他操作），可拖动标题栏并贴边贴角、四角拖拽缩放、记住大小位置（关闭重开保持），右上角关闭左侧有最大化/向下还原，标题栏有透明度滑杆（按主题色同步窗口底色与内部子窗口标题栏，投屏画面保持不透明）；内部子窗口边框更细、标题栏更紧凑（移动端铺满）。条目可填可选「预览地址」（`previewUrl`，http/https 绝对地址）：填了 = 浏览器源，默认 WebRTC 视频轨，失败或手动切换自动落 JPEG；不填 = 桌面源，由内置采集 sidecar 截取该实例进程的窗口、JPEG 直出（桌面源只有 JPEG）。只读、无键鼠注入；状态机全程有出口（启动 / 协商 / 等首帧 / 停帧 / 断流重连 / 失败），断流保留最后一帧；JPEG 工具栏可临时改宽度/质量/帧率。**桌面源带窗口选择器**：实例进程树有多个窗口时工具栏列出候选可随时换（自动挑面积最大的那个），窗口消失后失败态给「重选窗口」重连。**computer-use 类工具（claude 的 computer / codex 的 cua_repl / Playwright MCP / playwright-cli）一开跑就自动替该会话开预览（codex 只订阅 PostToolUse，PreToolUse/PostToolUse 都认）**，结束不自动关（保留最后帧），同会话 60s 冷却。**链路差自动降档**：观察端丢帧率持续偏高时服务端逐级降宽度/帧率（下限 640 宽 / 5fps），恢复后回升，工具栏标出当前自动档；手动改过档位即停自动、选回「默认」交还。能力缺失（没有浏览器、没有 sidecar 二进制、实例无进程、平台不支持）逐条置灰并说明原因（可用性由服务端派生，web 不自拼判据）。远程预览走联邦，对端实例经本机 daemon 拉流。

**AI 助手**（dashboard 右下角浮层，配置齐才显示）：服务端代理转发到 OpenAI 兼容端点（`POST {baseUrl}/chat/completions`），流式增量转自家 `{delta}/{done}/{error}` 帧；网关不支持流式时自动记 24 小时并降级非流式；api key 只写不回显。

**进程注入（全局配置化）**：全局管理卡片实时画面按钮右侧配置入口 → 打开独立的「功能设置」弹窗（进程注入段在首位）；规则按可执行文件名/参数/环境变量匹配，给 agent 会话启动的进程追加参数或写入环境变量——注入参数按同名 flag 幂等、env 覆盖；内置 `builtin-cdp-chromium` 给带 `--remote-debugging-pipe` 且无 `--remote-debugging-port` 的 Chromium 补 `--remote-debugging-port=0`，让 Playwright 等工具启动的浏览器可被实时画面发现。覆盖 Runtime Host 会话、launch 条目及其 Node 后代进程（外部终端窗口不保证）。**两个独立设置页**：功能设置（全局管理卡片入口）= 进程注入/实时预览/会话策略/宠物/联邦/AI/导出；系统设置（右上角齿轮）= 通用/服务/数据/每日备份/通知/关于。两页各自草稿态、修改后显示「已修改」标记、保存各自只提交拥有的段（`PUT /settings` 部分段合并生效）；通知通道 CRUD/测试、数据清理、备份运行/还原等动作类操作仍即时执行。配置经 `GET/PUT /process-inject`、`POST /process-inject/reset-builtins`（dashboard 凭据或项目 token）、内置 MCP `weave-process-inject` 三工具（读取/整份保存/恢复内置）、内置 skill `weave-process-inject` 暴露给 agent 直接读写。

**架构工作区与守护（M4/M5）**：Worktree workspace overlay 独立索引（`wt:<adminName>`、pending 认领改绑、相对 baseline 的 `workspace_changes`、共享 analysis_cache 复用、孤立清理）、A/B 比较（文件/符号/边/模块边界/公共 API/规则/覆盖度/identityQuality 与确定性排序）、Merge Preview（双侧文件/签名冲突、合并后环、契约/规则风险，不改 git）；Workspaces 视图（列表/比较/预览/索引）。健康指标 `/health`（每项 formulaVersion/evidence/N/A，不输出无解释总分）与 Overview HealthPanel；审计成效 `/audit-outcomes` 与 Overview 审计成效卡片（Hook 检查/拦截数、代码修正率、提案采纳率与最近审计检查，`audit-hook-interceptions`/`audit-code-fix-rate` 同步进健康指标）；Architecture Map `/map` 与 `/graph/bootstrap`/`/graph/expand`（Sigma.js + Graphology 主图，关系过滤/聚焦邻居/展开邻居/加载更多/Inspector/全屏/填满容器/共享画布底纹偏好/顶部当前展示范围摘要/表格视图显式并列/与 Composition 共享选中并映射 id）；索引进度百分比与 ETA（服务端 ≤1s 节流）；文件扫描按 git `--exclude-standard` 排除非 git 管理/忽略文件（`.gitignore`、`.git/info/exclude`、全局 excludes）；Knowledge Review 审计信息；`weave arch check`（strict/strict-evidence/changed 退出码）与 `weave arch hook install|uninstall`；统一探索面 `POST /architecture/explore` + MCP `architecture_explore`（源码切片/callers/callees/callPaths/blastRadius/预算裁剪）；MCP 第二批 7 工具 + `architecture_explore` + 知识提案读取/审批 3 工具 + Runtime Evidence 提案/查询/审批 3 工具（共 19）；LSP 通用适配（Content-Length 帧、能力协商、documentSymbol/references 与 implementation/typeDefinition/typeHierarchy/callHierarchy 语义边、每 workspace 进程、取消/崩溃重启）、首个 LSP 包 `@weavecode/weave-provider-pyright`、（早期未接线的 SCIP 适配已按 LP-C04 删除）与 Python Provider `@weavecode/weave-provider-python`（已 deprecated，由 tree-sitter Python 优先）；WAI 多语言 tree-sitter 语法包 15 个/16 语言（Python/Go/TypeScript试点/Java/C#/Rust/C/C++/Ruby/PHP/Kotlin/Swift/Dart/Objective-C/Bash）与 schema v8 `unresolved_refs`/`definition_deltas` 增量失效；可复制零依赖 Provider 模板 `packages/weave-provider-template`；`weave arch providers update [name]`；Runtime Evidence 显式授权通道（默认关，独立 source/等级与静态分开）；Hook 上下文注入与语义审查决策预筛默认开关注释见设置；Provider 开发热重载（`providers.devWatch` 默认关，入口指纹进缓存键）、`weave arch providers probe` 单文件调试与 `WEAVE_PROVIDER_INSPECT` 调试透传；Knowledge Review 当前值/提案值并排对照；Overview Runtime Evidence 结构化表单 + 待审提案逐条批准/拒绝与生效证据列表；架构面板局部首拉骨架屏、查询旧数据保留与 300ms SSE 失效合并、Map 仅渲染可见元素（表格视图保留为显式可访问视图）、Composition SQL 预聚合、指标数值精确千分位展示。

**架构智能（M3）**：`GET /projects/:id/architecture/change-context` 返回按字符预算（默认 8000/上限 24000）裁剪的修改上下文，条目带 `knowledgeStatus`/`evidenceLevel`、不返回整图；`POST /projects/:id/architecture/impact` 静态影响分析，直接/传递/推断分离、未解析边不冒充 resolved、附规则风险/测试/覆盖度；AI 语义审查（`POST /semantic-review`、jobs 列表/查询/取消）复用 `settings.ai` 与 `local/ai.json`，未启用或未配置返回 409 `semantic-review-unavailable`，任务队列上限 8、小时预算、串行执行、可取消、只写 `status:'inferred'`/`review.decision:'pending'` 提案并记录 model/promptVersion/snapshotId，默认不发源码（`sendSourceSnippets=true` 时才发脱敏片段且跳过敏感文件）；总览/审阅页提供「AI 语义审查」触发入口。

**内置 MCP（daemon 托管）**：`POST/GET /mcp[/<server>]` 为 Streamable HTTP 无状态端点，不设 CLI 子命令。八枚服务按受众分面：`weave-orchestration`（`/mcp`，编排，仅 superagent）与七枚通用面（`weave-sessions` / `weave-projects` / `weave-events` / `weave-launch` / `weave-notify` / `weave-process-inject` / `weave-architecture`）。`weave-architecture` 共 19 个工具（首批 5 个只读 + 第二批 check/propose_change/dependencies/evidence/analyze_impact/provider_status/compare_workspaces + explore + proposal_list/proposal_get/proposal_decide + runtime_evidence_propose/runtime_evidence_list/runtime_evidence_decide），只转发架构 REST；项目 token 作用域内可完成提案与审批闭环（同一项目跨会话可信）。内建仓库项目档自动物化（角色仓四枚：sessions/projects/events/notify；超级代理仓全量八枚；本机令牌），普通项目默认不写、按需 `POST /projects/:id/mcp/builtin` 安装通用子集（项目档只带项目 Bearer token，不落本机令牌；superagent-only 服务拒绝）。普通项目 token 调 `/mcp` 时由服务端套项目作用域（`/projects/:id`、`/sessions/:id` 归属闸）；Codex 支持项目/用户 MCP 档（项目 `.codex/config.toml`），Antigravity 暂无 MCP 面。

**设置面**：`server.bindHost`（默认 `0.0.0.0`，可改回 `127.0.0.1`；daemon 恒单端口 HTTPS，HTTP 已下线）、`ai.baseUrl` / `ai.model` / `ai.apiKey`（只写，GET 只回 `apiKeySet`）、`preview.browser` / `preview.desktop`（宽度上限 320–1920 / 质量 10–100 / 帧率 1–60，浏览器源另有传输 `webrtc|jpeg`；缺省浏览器 1280/60/30/webrtc、桌面 1280/60/15；项目可用 `.weave/preview.json` 覆盖、会话工具栏再临时覆盖）、终端后端预设。

**资源管理三层**（互不越级）：①市场副本层——资源市场侧栏导入 / 移除（`market/<id>/` 副本，移除插件装面副本有破坏性确认；本地目录导入走跨平台目录树选择器，顶部一行完整绝对路径——树里勾选即在其中显示，也可直接粘贴路径加入选择）；②安装/卸载层——装到项目 skills / 文件资产 / MCP / 工具箱包 / 全局个人 skills / harness 插件注册表；③启用/停用层——包开关 / settings 落盘。**工具箱**五形态包：`skill` / `rule` / `mod`（hooks 规则 + 处理器）/ `hook` / `surface`（裸 agents/commands 解包进项目 `.claude/`）。**全局文件资产**：`~/.claude`、`~/.codex` 下受控白名单文件树管理。市场更新检查（`check-updates`）与刷新（`refresh`）。**默认用户级内置 skill**：升级或首次启动时自动把 `weave-relay` / `weave-launch` / `weave-notify` / `weave-user-guide` 按 targets 装进 claude / codex / antigravity 的全局 skill 根（同版本不重装，升级才补缺/刷新；其余内置包仍按需启用）。

**harness 配置面**（资源管理第三枚视图 tab「配置」）：按官方文档词表接管 claude 的配置文件——`~/.claude/settings.json`（用户）、`<项目>/.claude/settings.json`（项目）、`.claude/settings.local.json`（项目本地）、`~/.claude.json`（全局键）四档，**档位按视图分工**：项目页只摆项目 / 项目本地两档，全局面板只摆用户 / 全局两档。词表是文档生成物（307 键 / 17 分组 / 391 环境变量，含 experimental 项），**所有键都可见**，并按配置文件自己的 JSON 结构摆成**树**（文件里有的键按原文顺序在前、词表独有键补在后；对象可展开、叶子右边直接出控件；文件里有而词表没收录的键只读列出并标注）。未配置的给「写入」（按文档 Default 落值），Boolean 出开关、枚举出下拉、对象出 JSON 框；**有形状的值逐项编辑**：map（模型名、插件 ID 这类键名自己起的）一行一个键、值按字段出控件，数组一行一个元素（元素是对象时行内摆各字段，标量时行内一个控件），尾行「添加一项」；env 底下有可搜的变量名候选（391 个，也可自由输入），值的控件按变量类型出；默认只展开「里面有已配置值」的分支，配了搜索/过滤则强制全开，另有全部展开/收起；也可切原始 JSON 视图整份编辑。weave 托管的部分表单只读并标注指向哪块面板：整键是 hooks / WEAVE_ENABLED / weave 的状态栏 / `$comment`；按行是 `permissions` 里 weave 加的那 6 条规则（`defaultMode` 等照常可改）与 `enabledPlugins` 里 `@weave` 市场的键（官方市场装的照常开关）。默认只列**已配置**的键（文件里没有 key 的不出现，「全部」才展开词表全量）；map / 数组编辑器可折叠（折起只露条数）。写盘只替换该档词表内的顶层键、未知键（`~/.claude.json` 里的 `projects` 等）原样保留，每次写前留备份（20 份可回滚）。**多份本地配置**（仅用户/全局两档）：新建 / 复制 / 改名 / 删除，切换前弹 **diff modal** 确认再整体覆盖；打开面板读的是文件最新内容，与激活快照不一致时顶部横幅提示「看差异」/「用文件覆盖库」。**模型**：填网关地址 + key（缺省取配置里的 `ANTHROPIC_BASE_URL` / `ANTHROPIC_API_KEY` / `ANTHROPIC_AUTH_TOKEN`）拉模型列表，一键写进 `model`；key 只写不回显。**初始化向导**（每个 harness 页签内）：安装 → 登录与网关配置（官方认证态探测 + 具名网关档案：多模型清单整组切换、写前 diff 预览、跨 harness 通用网关代入；claude 可分别配置默认模型、子代理模型与 Opus/Sonnet/Haiku/Fable 四档别名及显示名，换模型不沿用旧显示名）→ 默认权限（可选：把会话默认工具权限档写进用户级配置，推荐档 = 全部权限，三 harness 键形各异但 UI 通用）→ 通用配置，每步带上一步/下一步；步骤与状态由服务端按 harness 能力派生，不支持的步标「不支持」。

**statusline**：默认 / 全局两档状态栏配置预览与编辑（块的增删、拖拽排序、模板与配色、电源线合并）。配置同时驱动 claude 的 TUI 状态栏（生成 `.claude/helpers/statusline.cjs` 并接到 `settings.json`），**对话页底部也有一条**：按同一份配置忠实渲染，但只摆 weave 当下有数据的块（项目 / 会话 / 模型 / 时刻），宿主 stdin 才有的字段（context / tokens / cost / rate）不摆，一块都摆不出就整条不出现；git 三块（分支 / 身份 / 改动行数）取宿主渲染脚本落在缓存里的那份（同 TTL 口径，过期不认，不自己跑 git）；`thinking` 取 hook 事件自带的 `effort.level`；整条**横向滚动**（块多了不折行、不被裁，行不各滚各的）；这条**只读**，配置的唯一入口是个性化配置里那个面板（面板头部标「TUI 注入」），「哪些 harness 会注入 TUI」由能力表答（今天只有 claude）。对话页输入框**顶边可拖高**（2~20 行，记住），会话浮窗的**尺寸与位置**也都记住（localStorage）。

**fs 浏览**：服务端受控的文件树浏览（`/fs/roots`、`/fs/children`），供资产选择器等消费。

## 三、认证与网络

- 口令材料落 `<dataDir>/auth.json`（0600）：密码（scrypt hash）、30 天无状态签名会话 cookie、本机令牌 `x-weave-local`（CLI 与 hooks 免密——同机同用户即管理员）。
- 改密只走 CLI（`weave chpass`）；web 侧 401 一律打回登录页、未登录不建 SSE 连接；`/health`、`/auth/*` 与静态资源豁免。
- 监听：**单端口 HTTPS**（HTTP 已下线，2026-11-23 裁决），按 `server.bindHost` 绑定；自签证书落 `<dataDir>/local/certs`（自动重签、启动时尝试装进当前用户级信任库）；dev:web 同样只在 9527 出 HTTPS。访问地址枚举由 `weave daemon status` 与 `GET /settings` 的 `urls` 同源给出。手机浏览器要系统通知必须走 https origin。

## 四、采集与数据

- Claude Code 的 hook 事件经采集管线入 daemon → sqlite 镜像 + SSE 帧推送（`asset` / `project` / `hook` 是既有帧域，`push` / `invalidate` 是数据域）。
- inject 通道回程走 outbox（随目标会话下一拍 hook 送达，非抢占）；promptbox 队列与 outbox 严格分离。
- 数据目录 = `<configDir>/weave/`：`daemon.json`、`auth.json`、`ai.json`、`push.json`、`market/`、`hooks/`、`certs/`、`weave.db`。
- 事件有全局保留期；收到过 prompt 的长会话只按保留期清理，绝不走自动删。

## 五、项目级插件根（`<project>/.weave/plugins/`）

放在约定位置即被识别（项目作用域，不全局化）：

- `weave-plugin.json` 声明 `rules` / `handlers` / `mcpServers` / `templates`；daemon 按项目加载（scope = project）并热重载；`weave init` 把 `templates`（skills / commands / agents）物化进项目 `.claude/`，插件模板不受核心组件开关门控（插件被识别即 opt-in）。
- 想让源进版本库：`.weave/.gitignore` 加窄例外（`!plugins/` + `!plugins/**`）——init 不会覆写用户改过的嵌套 `.gitignore`。
- weave 仓库自用示例：`ai-prompt-auditor`（`/audit-ai-prompt`）。

## 六、AI 助手上下文与保鲜

- 系统上下文由 `daemon/ai-context.ts` 现场装配、无缓存：固定前言 + `docs/ARCHITECTURE.md` + `docs/FEATURES.md`（本文）+ 内置市场全部 `SKILL.md`（上限 40 文件 / 60k 字符）。`docs/FEATURES.md` 是 docs 命中判据文件（存在性 marker），**不可删**；安装态找不到 docs 则降级只注入技能（`/ai/status` 的 `docsFound` 可查）。
- 三源新鲜度由项目级插件 `ai-prompt-auditor` 子 agent 专职审计（抽取主张 → 对照代码权威 → 差异清单 → 直接修复 → 回归测试）。
