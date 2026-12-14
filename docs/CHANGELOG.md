# Changelog

weave 版本变更记录，新版本在顶。给 AI 助手注入时取文件头部（越靠前越新）。条目按「新功能 / 修复」分主题精炼，不逐笔罗列提交。

## v0.1.18（2026-12-12）

### 新功能

- **实时画面（只读预览）**：启动条目实例的窗口/页面实时嵌进 dashboard——实例行、项目卡火箭角标、对话头部三处入口；条目可填可选 `previewUrl`（http/https），填了走浏览器源（WebRTC 优先、失败自动 JPEG），否则由内置 Rust 采集 sidecar（scap：Windows WGC / macOS ScreenCaptureKit / Linux PipeWire）直出 JPEG；只读、断流保留最后一帧、JPEG 工具栏可临时改宽/质/帧率；设置页「实时预览」段配宽度/质量/帧率与浏览器源传输（缺省 WebRTC，失败自动回落 JPEG）；能力缺失逐条置灰说明；远程预览走联邦。桌面源带窗口选择器（多窗口可换、窗口消失可重选）；computer-use 类工具一开跑自动替该会话开预览；链路差自动降档并显示当前档位（手动档位优先）；页面导航后自动重捕获，WebRTC 上下文作废即切 JPEG。sidecar 二进制随伞包分发（按目标平台裁剪），协议版本握手校验，daemon 启动补杀残留。
- **项目启动条目（launch entries）**：项目卡「启动进程」弹层——条目（启动命令）可增删改查、一键运行/停止、并行多实例切换进终端；落 `.weave/launch.json`（本机档案），双门 API（dashboard 面 + 项目 token 的 `/launch/*` 面）共用执行核；可随 Runtime Host 自启（autostart）；内置 MCP 新增第五枚服务 `weave-launch`（superagent 专属）、内置 skill `weave-launch` 教各项目会话用自家 token 管理启动条目；sandbox 资源限制档（light=低优先级 / strict=内存+CPU 硬限数值可配——CPU 按全机总容量百分比、机器规格随能力面下发供 AI 会话评估；Windows Job Object / Linux systemd-run，资源限制非安全隔离，能力探测不可用档自动置灰）；弹层实例列表只留活实例。
- **报错可见性**：最新回合报错（尾气泡红框）→ 会话卡红框 + 项目卡红点，优先级压过一切状态色（2026-12-11 用户裁决）。
- **轮询收敛 SSE 化**：弹幕两处（dashboard 弹幕层 + 访客分享页）零轮询——只接失效帧拉增量；live 滚动带数据进帧（`event.ingested` 帧带裁剪 payload），免每条回查 GET。
- **跨会话消息**：行 hover 弹层查看完整正文（延迟收起 + 复制路径钮）；对端身份色——同对端跨模块串线可辨。
- **Host 卡**：启/停/重启本地三态状态机（乐观转换、超时兜底、失败撤回、转换期三钮全锁）；运行实例数徽标（Host 卡 + Agent 进程合计卡）。
- **share 分享页**：骨架屏替换「…」加载态 + 生成中停滞等待计时 + 复制动效补齐。
- **终端右上角关闭统一改最小化**：账与布局位保留、实例照跑，真正关闭只在终端卡片列表（2026-12-12 用户裁决）。
- 项目卡火箭按钮运行角标 + 失败变红；launch 弹层外点关闭 + 编辑关闭二次确认。

### 修复

- **模型档案保存并激活**：补齐 claude 子代理模型独立配置；切换模型 ID 时清掉旧显示名、仅切换 1M 上下文保留自定义名；默认/子代理槽不再提供无效的显示名输入；清空模型清单的预览与实际激活一致。
- **访客分享两案**：凭据滑动续期真落地（数据面拉取即换发 cookie，修「一会就要重新登录」）；访客 SSE 定时换发 cookie 抛 ERR_HTTP_HEADERS_SENT 打死 daemon。
- Linux CPUQuota 换算按核数放大——对齐 Windows CpuRate 的「占全机」语义；新增/编辑启动条目弹窗改 portal 到 body（左栏 zoom 容器劫持 fixed 定位）；内置仓物化时作废扫描缓存（包升级后资源市场仍列旧包清单）；补齐 launch 执行与热更新闭环。

## 未发布

### 新功能

- **通知域升级**：外发通道收敛为企微 / 飞书 / 钉钉群机器人、飞书 / 钉钉应用机器人、邮件（Server酱 / PushPlus 退役，存量行保留并如实报不支持）；补官方申请指引与按类型测试发送；平台业务码探测（HTTP 200 + errcode≠0 不再假成功）；邮件通用化——`POST /notify/email` 支持附件（daemon 本机路径）、HTML 正文、CC/BCC、收件域白名单（`allowedToDomain` 防通知通道被拿去发任意邮件）；**通道选择四级级联**——全局启用池 → 项目 → 会话（会话卡通知弹层与项目卡右键菜单可配「跟随 / 不接收 / 指定」，三态继承），Hook 提醒与 Agent 发送同走解析集；应用通道只存认证、**目标群按项目/会话级指定**（项目必填、会话可覆盖）；**Agent 通用发送面** `POST /notify/send`（text/markdown/image/file/link/card，不带 channelId 广播、带则点名，越界 403）+ `GET /notify/available`（带解析后的目标群）/ `GET /notify/capabilities`；通道可按类型开闸（allowedTypes，image/file/card 默认关）——企微走 upload_media 两段式可发图片（≤2MB JPG/PNG）与文件（≤20MB），应用通道可发图片/文件，邮件发附件；**卡片消息**（标题 + 正文 + 键值行 + 跳转按钮）全平台原生渲染；内置 MCP 第六枚服务 `weave-notify` 扩展为八工具（发送组 + 仅 superagent 的通道/级联/目标群控制组）+ 内置 skill `weave-notify` 只教发送；权限三分（2026-12-13 裁决）：项目 token 可测试发送与走 channelId 发邮件（清单脱敏），通道增删改与内联 SMTP config 收口 dashboard / superagent 项目。
- **会话自动拉起**：daemon 重启后自动 resume「非正常结束」（回合开着 + 进程已死）或「带定时任务」的会话——仅浏览器内终端（Runtime Host）形态，外部终端会话不拉；主动中断（转录有中断标记）默认不拉，设置页可开关并勾选触发范围（非正常结束 / 带定时任务 / 含手动中断）。拉起即止，不重发被打断的任务。
- **移动端新建会话**：修复新会话卡死在 wvi-* 占位窗、必须手动关闭才能进对话的问题——绑定落地后自动跟移到真会话。
- **内置 skill 与 MCP 描述双语化**：19 个内置包（工作法/weave 域/session-mods/doc-hooks）与六枚内置 MCP 服务的描述统一「中文。English.」双语——市场 UI 原样展示，中英文用户都可读，AI 双语意图都能命中。

### 修复

- **Agent 进程合计**：同一会话的 headless 实例与外部终端进程不再双算（按 pid 去重挡不住两个 pid 不等的同会话进程，改按已绑会话跳过）。
- **全局系统图磁盘线**：原画的是空间占用百分比（与 CPU/内存同轴），改为整机磁盘读写吞吐（字节/秒）走独立右轴；空间占用仍由右侧分区进度条呈现。
- **init 生成块**：数据目录改写 `$WEAVE_DATA` 占位符，不再把含本机用户名的真实路径写进用户项目的 CLAUDE.md（privacy-scan BLOCK 类从源头消除）。
- **agy 接入**：init 指令文件写入补齐（AGENTS.md 并入或 AGENTS.override.md）；并入后内容不变不再写盘（mtime 不抖）。
- **协调者职责红线**：「只读排查」收窄为派单定位粒度——探索/评估/盘点类任务（要通读代码、产出报告的）一律派单，协调者不自己做体系化分析。

## v0.1.17（2026-12-10）

### 新功能

- **claude 回退点结构化直退通道**：`sessionRewindPoints` 带执行键（turnId = 链行消息 uuid），revert = `claude --bg --resume <id> --resume-session-at <uuid>` 原地回退保原 id（2.1.337 实测：转录 append-only 零裁剪、parentUuid 链回指 = TUI rewind 同构痕迹）；web 通道 direct 优先（先探 points 零读屏，缺档回落宿主面板 + 留面板入口）。

### 修复

- **rewind 读屏可判定纪律**：焦点核对误报不误杀（回车探针）、探针宽窗、dismiss 过渡帧防抖、焦点判死线拆除——读屏在 fullscreen 重绘帧上不可靠的三症状同根；活实例 revert 前置闸（判死才放行，防孤儿副本「多出会话」）+ 测试孤儿泄漏根治（注入缝替真 spawn）。
- **实例↔会话绑定两案**：resume/预建绑定挪进 spawn 统一通道（建行即绑、先绑再推快照，占位卡根治）；sessionHandoffOf 认 compact 续跑为接班（绑定漂移到已删会话后 compact SessionStart 纠不回，头部终端按钮失踪根因）。
- **新建会话启动条目全链重做**：「正在启动…」spinner 替代 wvi-* 假名、启动反馈从会话列表退场归新建按钮、绑定落地前右栏不挂 wvi-* 对话与事件链空态（列表只放真实会话，用户裁决）。
- **性能**：prompt 来源按转录 mtime 进程内缓存，hooks 端点 2.2s→0.23s（每请求全量流读转录是自己人打自己人）；workflow 别名补采从启动 eager 挪到首见惰性（178 会话 9 万行全量 parse 阻塞冷启动 6s），dev-entry 加 [dev-timing] 冷启动打点。
- **图标三笔**：应用图标右笔端点写反成「挂钩球」（换回近端配对）、PWA 四张位图从修复版 SVG 重导、codex 图标视觉尺寸对齐；rewind 弹窗列表滚到最新 + 确认屏可「重选消息」。
- 网关模型展示名链：claude `_MODEL_NAME` 键投影 + web 候选选入落 display_name；接管会话卡「已打开 m」副行；附件图片判据收窄四种支持图（svg 等落文件通道）；对话导出 HTML 收窄留白 + 列宽跟随视口。

## v0.1.16（2026-12-09）

### 新功能

- **AI 助手会话保持**：历史落 `<data>/ai-conversations/` JSONL（零 DB 表，跨设备接续），会话列表/新建/删除；超上下文 summary-buffer 压缩（超预算最旧轮同步压成持久化摘要，payload = 摘要前缀 + 近期轮，无内容丢失）。
- **antigravity（agy）harness 接入**：第 1~4 阶段全量——22 槽能力面、narration/commands/forkExtract/statusline/memorySink、认证探针与首装引导、网关凭据 config.json 通道、presence 锁判活闭环、专属图标动效、未建档实例占位卡。
- **配置页首装引导四步重写**：安装（命令+官网）/ 登录与网关合并 / 模型键位与现值 / 通用配置；步骤条横向 chips、scope 驱动档位切换；网关子面（ConfigSurface.gateway）+ 具名网关档案（多份一键切换、save 与激活解耦、写前预览 DiffDialog 确认、多模型清单三形态编辑器、跨 harness 网关一键代入）。
- **气泡划选引用**：常驻「引用」钮 + 空格快捷键，划选文字直接引用进输入框；引用/清空/换行操作钮统一移到输入框下方一行。
- **加载态「你知道吗」tips**：三面挂载（启动页/登录页/对话加载），54 条池、登录页 6s 轮播；新增 weave-tips / weave-ai-context 两个保鲜 skill。
- **跨 harness 通用网关表**：shared-gateways.json（0600），配置时采集、按名选用。
- **privacy-scan 强化**：正斜杠盘符家目录入网、真实用户名路径升级拦截、身份类发现只出长度。

### 修复

- 证书下载链多端修复：fetch→Blob 下载（移动端系统下载器卡死根治）、按 OS 的安装指引（Windows「自动选择」落中间机构档警示）、下载成功图标尺寸。
- @/# 引用选择器开着时敲触发符不再转进搜索框（0 命中导致 Enter 哑火）。
- 会话列表只放真实会话：占位合成退役，未建档实例 = 启动实例入口（agentInstances 快照帧）。
- agy 归一链三补：顶层 transcriptPath（旁白整链缺失根因）、Stop 尾读转录补收尾正文、cwd 头窗盲区整文件扫兜底。
- 对话加载蒙版内外双层渐变平滑过渡；composer 发送键圆角、键帽大写、Tooltip 补齐等 UI 细节批。
- 提交确认探针根治三连：CR 前回显自验、未回执到点不删行、重启僵尸行冻队兜底；回执认领剥宿主 `<pasted_content>` 标记。
- 对话帧即到即拉：开轮/闭轮/压缩收尾/回执帧与工具事件帧拆通道，在飞闸 + 脏标记尾随，气泡刷新延迟收敛到一次网络往返。
- daemon 启动 TDZ / 启动条目插队 / 网关表单移动端溢出 / harness 包根导出补 json-cap 等尾批四修。

## v0.1.16-rc1（2026-12-04，tag 曾打未发布）

- 弹窗分栏与浏览体验批：选择器放大、比例记忆统一、文件浏览器聚焦。
- 终端与图片通道：移动端 resize 清屏防叠行、带图投递、拖出文件。
- 活动面板全链：七类活动槽扩展（crons/后台会话/workflow/跨会话消息）+ Inspector 重设计。
- 弹幕全链打磨：去重、残留、外观后端化、主题跟随。
- 对话气泡与时间线四修：双时钟乱序、缓存、箭头、蒙版。
- 跨会话消息分组折叠：三分模块 + 多层折叠条 + 轮次驻留。
- 访客分享页增强：口令记住、气泡图片、取数修正。

## v0.1.15（2026-12-03）

- **剪贴板传输「发送接收」页**（浮球第三枚）：@weavecode/transport 新包（SCP/USCP 引擎、FSK 声卡隔空摆渡调制解调层、Horizon guestinfo 介质）；真进度/速率、多通路注册表、ACK 回执与可靠性档位、自动重发。
- 文件拖出与复制：气泡 chip 与文件行 OS 级拖出（Explorer/聊天框收真文件）、本机复制直写系统剪贴板文件格式、异机回落浏览器剪贴板。
- **全局检索升级**：GitHub Search Syntax 四路分类、`:file/:session/:project:` 限定符改版、行内上下文预览。
- 气泡正文裸路径识别为可点击链接（remark 插件 + resolve-path 端点）；路径 chip 按类型上色、md/raw/rich 三形态。
- 大图预览缩放三件套：滚轮/捏合缩放、拖拽平移、双击复位。
- 会话只读分享主体、弹幕体系、IndexedDB 对话分块缓存、框架页 pane 系统定稿。
- 编排阻塞触发档（会话挂起等人时触发下游）+ `weave env` 命令。
- 文件浏览面单层枚举 + gitignore 忽略着色；资源监控 Host 启停管理（stop/start/restart）。
- 证书链移动端三连修（EKU 补 clientAuth、content-length、SW 豁免）；自签证书改 sha256 签名。
- 「已收纳」会话默认不查询、展开才懒加载（判据下沉服务端）。
- 插件生命周期审计与导出面；RPG 手法库跨重装存活（backup/restore/export/import）。

## v0.1.14（2026-11-23）

- **Agent Runtime 全链（B0–B6）**：Windows Runtime Host（Named Pipe 常驻 + ConPTY）、Web Terminal（Gateway WS 端点 + xterm 前端闭环 + 分屏）、tmux adapter（WSL2）、headless 读屏、`weave agent attach`、终端恢复向导。
- **daemon 单端口 HTTPS**：HTTP 下线，自签证书可装可下载，全局搜索改 ripgrep 直扫转录。
- **claude 回退标记误报双闸** + 防双开改 pid 时间序挤掉。
- 资源监控 v1（systeminformation 全局系统卡、每进程磁盘 IO、项目/会话卡芯片）。
- 对话气泡 token 读数（↑in ↓out）；对话窄流 + 项目级多 pane 框架页。
- 归档项目永久删除（单删/批量）；Web 终端 shell 可配置。
- 内置 8 个通用工作法 skill + 库装 skill 孤儿清扫。
- 备份保留天数进设置；首启引导三步；市场页整页化 + skill/插件 description 摘要链。
- 架构评审盲评修复批 + 全界面统一 Weave Mono 字体。

## v0.1.13（2026-11-20）

- **备份还原面**：设置页包清单「还原」，文字确认 + 覆写前自动安全备份，「先约后办」跨停机还原。
- **会话列表收纳**：archiveDays 归档 + 「已收纳」分隔区；MCP 配置视图（跨 harness 安装 tab）。
- 终端世界重构：三视图合一 readTerminalWorld、探针与世界映射分家、mux 迟滞防误报、可见性链路 HWND 配对消歧。
- 联邦跨机批：peer 行 scopeProjects 共享范围、# 会话引用跨机、写面过范围闸。
- 排队慢三处收敛（活动解闸 / ensureOpen 即冲 / stallReleased 帧）；账面文件全链落盘（json-ledger 唯一口，daemon 重启不丢闸与视图）。
- 架构评审四维修复批（core 回归纯类型与表、渲染块解析下沉 core、能力槽 21→22）。
- 桌宠资产自声明与行为批；备份包名时刻戳规范化。

## v0.1.12（2026-11-15）

- **超级代理项目三连改**：agents/ 布局迁移、projects/ 主项目管理、MCP new_session 强制隐藏 + 按任务重命名。
- # 选择器引用项目（项目目标胶囊 + Space 多选）。
- **系统关机优雅停机哨兵** + 损坏库自动 .recover。
- init 完全无污染：生成目录免登记改走 .git/info/exclude。
- 终端显隐统一面（系统级显隐/恢复、hideWindow 开关）；分块隐藏网格视觉定稿。

## v0.1.11（2026-11-12）

- **编排决策链三批**：when 降权省钱闸、判提合一双形 fork（决策内核批量档 + codex thread/fork 面）、记忆出口节点判提合一写盘、证据同账 32k、扇入并置。
- **RPG 世界 G1–G6 大批**：红白机骨架、房子域、行走核心、修炼域、满屏世界、像素角色四朝向、成长派生（XP/等级/境界）、联邦选角、世界地图与 HUD。
- 联邦跨机投递闭环（pairing TOFU pin、caps/call 门、心跳）；内置 MCP 收口内建仓库项目档（user 档退役）。
- MCP 工具面补全（sessions 18 / projects 15 / events 6 / orchestration 12）+ 决策模型单独暴露。
- 终端域全批（系统级显隐、跨项目分屏落点、新窗最大化）；层② 超长 prompt 分段粘贴。
- 会话 token 用量弹窗（usage 能力槽）；文件浏览器三栏状态机与移动端全批。
- 问答与对话域：阻塞问答压噪、作答回显、旁路问答。

## v0.1.10（2026-11-06）

- 会话控制与消息域修复批（/effort 即时反显、消息执行确认、wt 新窗最大化）。
- 稳定性修复批（SQLITE_BUSY / 进程崩 / 判活误杀 / 复制反馈）。
- 全局浏览器与文件浏览器移动端状态机定稿批（三栏同屏窄排、跑马灯、预览快捷键）。

## v0.1.9（2026-11-04）

- DNS 劫持哨兵固化（registry.npmjs.org 被公司 DNS 劫持的发布实测定案）。

## v0.1.8（2026-11-02）

- Web 终端与对话 UI 批（WebGL renderer、移动端触摸/软键盘、浮球让位）。

## v0.1.7（2026-10-31）

- 中断定案与层② 键梯子（Kitty 键盘协议取证）；对话缓存与多选态叠层。

## v0.1.6（2026-10-30）

- 回退（rewind）面板文法定案与提交确认探针（CR 被吞自动补一记）。

## v0.1.5（2026-10-28）

- 编排域 MVP（DAG 图、webhook/trigger 入口、消息推进）。

## v0.1.4（2026-10-28）

- 消息投递三闸与回执比对、提醒订阅（toast + 浏览器通知）。

## v0.1.3（2026-10-25）

- 移动端返回弹层判据修正；阻塞式问答（QuestionTracker）。

## v0.1.2（2026-10-20）

- 投递可靠性（ackStallMs 闸、层② 终端击键通道）、pane 定位 locator 链。

## v0.1.0（2026-10-16）— 首个公开发布

- dashboard 全量：项目/会话管理、对话面板、终端集成、hook 事件域、SSE 单通道、插件市场、认证（本机令牌 + HTTPS）。
