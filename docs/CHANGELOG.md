# Changelog

weave 版本变更记录，新版本在顶。给 AI 助手注入时取文件头部（越靠前越新）。条目按「新功能 / 修复」分主题精炼，不逐笔罗列提交。

## 未发布

### 新功能

- **全站文件下载与「传输」面板**：所有文件预览（项目文件浏览器、文件选择器、输出产物、路径预览/压缩包条目、资产/技能文件、对话附件与图片大图、插件导出）新增下载入口，服务端统一 `dl=1` 原样流式下载（Range/HEAD、RFC 5987 文件名、512MB 上限、鉴权与路径闸沿用各预览端点）；页内下载改为 4MB 分块经 HTTP Range 写入 IndexedDB（`weave-downloads`），完成后自动触发浏览器保存；原独立下载悬浮块并入右下浮球「传输」面板（原「发送接收」改名，默认「下载」页签，另有「发送接收」页签按通路下拉切换、左右分栏，多通路同时可用），下载开始自动弹出面板并实时显示进度/取消/重试/清除已完成；浮球外圈复用同一下载/接收合账进度环；访客只读分享页不提供下载。
- **输入框胶囊鼠标拖动与上传位置记忆**：引用 / 命令 / 附件 / 会话 / 项目五类胶囊及上传中占位均可鼠标拖动到任意位置，拖动时以蓝色竖线显示待插入位置（胶囊按左右半判前后，文字/空白按光标落点），落点自动补齐胶囊前后空格并收拢原位置多余空白；选文件当下即插入「上传中」占位胶囊并记住插入位置，上传完成原地替换为正式附件胶囊，继续打字不再导致附件插错位置；占位不进序列化与草稿快照，上传失败/撤格/手动删除占位即移除占位并取消上传。
- **超级代理仓流水账按项目分 JSONL**：协调者的巡检、派单、验收、提交等逐笔流水按项目追加到 `projects/<项目>/ledger.jsonl`（每个项目一份，一行一条紧凑 JSON，按项目/会话/类型检索），会话纪要与方案报告仍以 Markdown 落在同一项目的其他文件中；`supervise`/`dispatch` 出厂 skill 与人设同步更新。
- **实时画面改为会话内提示与页签查看**：computer-use 类工具开跑不再自动弹出实时画面窗口，按会话进程树筛选属于该会话的可预览窗口/浏览器/web 服务（`GET /preview-targets?sessionId=`，优先 CDP，其次会话窗口/web，桌面兜底；无归属目标时不拿其他窗口凑数）；会话卡片显示脉动实时画面图标，点击进入会话并切到右栏「实时画面」页签内嵌查看，页签与选择器只显示本会话目标（不混入全局画面墙）；Bash 仅真正的 `playwright-cli` 命令触发提示，路径中的 `.playwright-cli` 不再误报。
- **会话输出产物**：自动识别会话中生成的文档资源（默认 `md/docx/pdf`，扩展名可在「功能设置」全局配置），右栏新增「输出产物」页签，按项目内/项目外分组，支持直接预览、打开文件夹与来源/历史详情；历史记录默认折叠懒加载，事件与历史按 `events.retentionDays` 过期清理，会话存在期间在架产物持续可看。
- **编排/进程注入内置卡片与 MCP 上下文瘦身**：`weave-orchestration` 新增 `get_orchestration` 触发卡（入口节点选择、起始正文覆盖）与 `get_run` 取消卡；`weave-process-inject` 新增 `process_inject_get` 规则编辑/恢复内置卡；内置 MCP 工具描述与 schema 说明精简（首轮 architecture/launch/notify/orchestration/events/process-inject 约省 8.7k 字符；后续再清 sessions/projects 等工具描述，工具描述总量 21.6k→13.5k 字符，全量工具定义 74.1k→66.1k 字符，不动 inputSchema/outputSchema），新增卡片运行时与工作流卡片模块。
- **领域内置 MCP 卡片（Phase 2）**：`weave-architecture` 新增提案审批卡（`architecture_proposal_get`）与运行时证据审批卡（`architecture_runtime_evidence_list`），`weave-launch` 新增 `launch_state` 启动控制卡（Run/Stop），`weave-notify` 新增 `notify_compose` 撰写卡（通道下拉、类型/标题/正文/链接/附件编辑后经 `notify_send` 发送）；所有领域卡只走标准 MCP Apps 桥，提交后以 `ui/message` 封口为只读快照并持久化时间/摘要。卡片公共运行时抽至 `builtin-card-runtime.ts`。
- **内置 MCP 交互卡片与按调用实例历史**：`weave-sessions` 支持 MCP resources capability 与两张内置 MCP App 卡片——`request_user_input`（下拉/单选/复选/文本/多行文本/数字/确认表单，`ui/message` 提交）与 `list_questions`（待答问题选择/输入，直接调用 `answer_question` 作答）。右栏改为每个卡片工具一个页签、页签内按时间戳历史下拉切换调用实例（默认最新）；每次工具调用保持独立 View instance，不再按 `(server, resourceUri)` 合并。旧实例与已提交实例标记只读：宿主桥拒绝副作用方法并以 `inert` 冻结 iframe，服务端 `/widgets/tool-call` 校验 callId 与 `widget_instances` 封口状态；`/sessions/:id/widgets/consume` 记录完成摘要。
- **子 agent 卡片展示所用模型徽标**：会话活动列表、活动详情头与对话中的子 agent 气泡新增模型 badge；Claude 从子转录 assistant 行读取实际模型（meta 兜底），Antigravity 从子转录 `PLANNER_RESPONSE` 读取；徽标限宽单行截断，悬停显示完整模型名，长模型名不会撑破卡片或挤掉描述/时间。
- **MCP Apps 宿主能力补全**：标准绑定改为 tools/list 工具定义 `_meta.ui.resourceUri`（结果证据仅兜底）；新增 `ui/message`（文本/图片/混排写回主对话并触发用户消息投递）与 `ui/update-model-context`（上下文经 outbox last-write-wins 顺延到下一轮注入，不产生气泡）；新增 `ui/download-file`（资源解析、体积/危险扩展名闸、用户确认后下载）与 `tools/list` 代理、`ping`；`hostCapabilities` 声明实际支持的能力与内容模态；补齐 `ui/open-link`、`ui/resource-teardown`、HTML 资源 MIME 校验与 SEP-1865 规范方法。
- **WAI 多语言语言解析 Provider 与平台加固**：新增 tree-sitter 公共核心包与 Python/Go/TypeScript试点/Java/C#/Rust/C/C++/Ruby/PHP/Kotlin/Swift/Dart/Objective-C/Bash 语法语言包（pinned wasm 随包、语法层只产 unresolved 调用候选）；Provider 单一枚举/语言注册表、写实 normalizer、schema v8 证据与符号来源表、per-workspace Provider 池/并发优先级调度/项目写队列、缓存键与指纹补全、跨文件目标符号存在性门禁与 LSP 引用目标升级；增量索引落 `unresolved_refs`/`definition_deltas` 并按目标符号/引用反查强制重解析受影响 consumer，LSP 适配器新增 implementation/typeDefinition/typeHierarchy/callHierarchy 语义边；`weave arch providers verify`、`install --offline <lock>`、`update` 固定版本与显式 `--latest`、release 包内容/许可/checksum 门禁；新增 grammar 健康/AST dump/conformance/bench diff 工具与 cleanup guard/CI；移除未接线 SCIP adapter 与空操作 lazyMaybe。
- **架构索引改为手动 + 后端事件驱动防抖**：进入页面/读取查询不再自动建索引（`lazyMaybe` 空操作、stale 不再按 30s 强判）；hook 写入/编辑事件按项目合并为文件变更批次，静默期（`architecture.autoIndex.delayMs` 默认 3000ms，可配 200–300000ms）到点只触发一次增量重建，连续编辑超时强制落一次，构建忙碌时保留批次重试；未建快照项目仍需手动 reindex，已有快照项目自动增量且只复用/重解析变更文件；设置页新增自动索引开关与延迟输入。
- **Runtime Evidence 提案审批与配套 skill**：架构缓存 schema v6 新增待审提案表；项目 token / Agent 只能提交待审 Runtime Evidence 提案（`POST /runtime-evidence/proposals` 与 MCP `architecture_runtime_evidence_propose`/`architecture_runtime_evidence_list`），本机审批后才写入 active snapshot（`POST .../proposals/:id/decide`，项目 token 403，直写入口对项目 token 关闭）；Overview 面板改为结构化表单（subjectRef 候选/预设 predicate/字段提示）与待审卡片逐条批准/拒绝；新增内置 `weave-architecture` skill（面试式确认架构方向与运行时事实，随 core-skills 分发，安装架构 MCP 时自动启用配套 skill），不自动批准；修正架构 SSE 失效 key 前缀使全部查询可刷新。
- **架构图实时修改高亮**：`PostToolUse` 写入/编辑文件经架构服务映射到 module/package 节点，通过 SSE `architectureActivity` push 即时通知（不落库、不触发重索引、无文件 watcher）；架构图 Sigma 节点脉冲闪烁、表格行同步高亮、范围摘要显示正在更新的文件与节点，3 秒自动消退；GraphPatch 应用后对变更节点触发同样脉冲并显示「已更新 N 个节点」。Runtime Evidence 采集体验（待审提案/审批、结构化表单、配套 skill/MCP）已纳入 WAI-M7 并落地。
- **架构图 PR-4 增量与工程护栏**：图布局迁入 Web Worker（带过期响应防护与同步回落），Sigma 相机 ratio 驱动语义缩放/LOD，bootstrap/expand 响应进入 IndexedDB/LRU 缓存（TTL/容量上限，SSE 与手动 reindex 清缓存）；新增 `scripts/wai-graph-bench.mjs` 五档压测矩阵脚本，优化依赖分组缓存与 glob 正则缓存（L 级 projection 构建 17.2s→0.6s，XL 19.2s→3.8s，XXL 203s→33.3s）；新增 `scripts/check-licenses.mjs` 许可证策略检查与 licenses CI/SBOM 报告；新增 `/architecture/graph/patch` GraphPatch 协议（投影间节点/边差量、节点删除级联边清理、幂等与 resetRequired 兜底）。
- **架构 Graph Projection 基础层**：架构缓存库 schema v5 新增按 project/workspace/snapshot 隔离的不可变图投影表（节点/边/邻接/文件指标），依赖与 Composition 查询命中投影后不再逐请求重扫全量边与符号；投影按需构建、模块知识变化自动失效重建、快照删除级联清理；缓存库 WAL 增加体积上限与索引后截断 checkpoint；新增 `/architecture/graph/bootstrap` 与 `/graph/expand` 分页/邻接查询 API（`/map` 兼容不变）；架构图迁移至 Sigma.js + Graphology（React Flow 保留工作流/编辑图），图区自适应容器并可全屏、复用共享画布底纹、顶部常驻当前展示范围摘要（视图/关系/节点边数/分页/快照）；索引时显示百分比进度与预计剩余时间（服务端 ≤1s 节流）；文件扫描遵循 git `--exclude-standard`，排除 `.gitignore`/`.git/info/exclude`/全局 excludes 下的非 git 管理文件。
- **架构数据加载与图形性能**：架构面板局部首拉改用共享骨架屏；查询取消旧请求、`keepPreviousData` 保留旧数据、SSE 失效帧 300ms 去抖合并、staleTime 60s；Composition/Review 搜索走 `useDeferredValue`；Map 开启 `onlyRenderVisibleElements`（表格视图保留为显式可访问视图）；Composition 文件指标改 SQL 预聚合消除逐文件相关子查询（weave 仓 live 探测 105.8s→0.73s）；指标数值改为精确千分位展示；HealthPanel 证据列可展开查看证据明细（证据 id 可按需加载详情），`module-coupling`/`architecture-drift` 补齐证据引用。
- **SCIP protobuf 导入**：`scip-adapter` 新增零依赖 `.scip` protobuf 解码（metadata/tool_info、symbols、occurrences、typed range），保留版本/tool 证据。
- **Provider 模板与 LSP 支持**：新增零依赖可复制模板 `packages/weave-provider-template`（只改 manifest 与 `analyzeFile` 即可接入）；启用 `transport:'lsp'` 通用适配（Content-Length 帧、能力协商、documentSymbol/references 映射、每 workspace 进程、超时/取消/崩溃重启与回收），新增首个 LSP 包 `@weavecode/weave-provider-pyright` 与 `weave arch providers update [name]` 显式更新并重校验。
- **架构 Map/Composition 联动与可访问性**：两视图共享选中节点并互相映射 id；Map 支持聚焦邻居/显示全图、节点与边证据展示；表格行支持键盘选择，Composition tab 支持方向键/Home/End，移动端展示选中详情。
- **架构审阅与运行时证据补全**：Knowledge Review 提案详情显示当前目标值与提案值并排对照及变更字段；Overview 新增 Runtime Evidence 面板（runtime 证据列表 + `authorized:true` 显式上报表单，来源/分析等级独立标记）；Map Inspector 显示边置信度。
- **Provider 开发热重载与调试**：Provider 入口指纹进入快照/分析缓存键，改代码不升版本也会失效旧缓存；架构设置新增 `providers.devWatch`（默认关），监听额外路径 Provider 产物并防抖触发全量重建；`WEAVE_PROVIDER_INSPECT` 透传 Node inspector；新增 `weave arch providers probe --project <path> --file <file>` 单文件调试；TypeScript Provider 增加 `dev` 编译 watch 脚本。
- **架构工作区与健康/MCP 扩展（M4/M5）**：支持会话 worktree workspace 独立索引与相对 baseline 变更记录、A/B 比较与 Merge Preview（不改 git）、Workspaces 视图；新增可解释健康指标 `/health` 与 Overview HealthPanel、React Flow Architecture Map（关系过滤/Inspector/表格回落）与 Composition 联动；`weave arch check`（strict/strict-evidence/changed）与幂等 `weave arch hook install|uninstall`；MCP `weave-architecture` 扩至 12 个工具（新增 check/propose_change/dependencies/evidence/analyze_impact/provider_status/compare_workspaces）；新增 LSP/SCIP 适配层与 Python Provider；Runtime Evidence 显式授权通道（默认关）；Hook 上下文注入与语义审查 decision 预筛；审计成效（schema v4 审计记录、`/audit-outcomes`、Overview 审计成效卡片与 `/health` 新指标：Hook 拦截次数与代码修正率；pre-commit hook 需重跑 `weave arch hook install` 以标记 hook 来源）。
- **daemon 启动日志树**：启动日志改为生命周期树（`--start: 开始` → `prepare` / `listen` / `background` 各阶段及子节点，节点带自身耗时与累计耗时），启动期普通日志统一收成 `[weave-log]:` 行，后台就绪/降级后收尾为 `--ready` / `--degraded`；dev 与生产入口共用同一实现，旧的 `[dev-timing]` 线性打点退役。
- **daemon 启动加速**：tracker seed 的 `recentBySessions` 改异步分片让出主线程，`SessionProbe.warm` 有界并发预热转录尾部；plugins 之后的独立后台任务（内置仓热更新、探针预热、架构恢复、旁白监视、清扫器注册）改并发执行，首轮会话/statusline 缓存清扫延后 10s；启动树补默认 skill 逐包、插件根分组与脚手架阶段子节点耗时。
- **架构智能（M3）**：新增修改上下文与静态影响分析 REST（字符预算裁剪、知识状态/证据等级标注、直接/传递/推断分离、规则风险与测试覆盖）；AI 语义审查异步任务（队列/取消/缓存/脱敏/预算，默认不外发源码，只产 `inferred` 待审提案，未配置返回 `semantic-review-unavailable`）；新增内置 MCP `weave-architecture`（5 个只读工具）；总览与知识审阅页提供语义审查触发入口。
- **会话 recap 顶部跑马灯**：新增 `recap` 能力槽；claude 自动读取转录最近一条 `away_summary` 并剥掉 `/config` 提示后缀，经 `GET /sessions/:id/recap` 与 `recap.updated` SSE 下发；气泡区顶部以浮层单行跑马灯展示最新一条（中文标签 `※ 回顾:`，不挤占气泡布局、无回顾不占位），点击展开完整多行、点外部收起。其他 harness 实现 `RecapSurface` 即可接入。
- **MCP Apps 实时卡片宿主**：对话里的 MCP App widget 支持标准 MCP Apps JSON-RPC 桥（`ui/initialize` / `tools/call` / `ui/notifications/*`，协议 `2026-01-26`），保留既有 `window.openai` 与 `widget-*` 兼容；解析 `_meta.ui.cardTools` 授权卡片工具调用、把资源 `_meta.ui.csp.connectDomains` 写入 iframe CSP；修复 Claude 转录下划线工具名与 MCP server 点号工具名的匹配。**实时卡片移入右侧固定面板**：顶部浏览器式一级 tab（会话活动 / 实时卡片，动态显示活动与卡片数量），实时卡片 tab 内再开多枚卡片页签（`server / tool` 标题，超宽时跑马灯滚动；可关闭、同一时刻只挂一枚 iframe）；气泡只保留「实时卡片」 cyan tag（点击可打开右栏卡片）与过滤栏活动按钮/右栏 tab 共用的会话活动、实时卡片数量 tag（活跃/非空着色，空闲置灰），旧的卡内展开/懒挂载逻辑移除。验证目标会话 `MCP服务验证-176`（`vxdock-176` 串口 realtime 卡片）：iframe 初始化、`serial.channels.list` 等工具调用与 CSP `ws://…:3912x` 放行均通过。
- **架构面板**：dashboard 新增「架构」分类卡（已批准模块计数/待审提案徽标）与三视图——总览（索引/指标/Provider/覆盖度/健康摘要）、结构与依赖（ECharts Treemap/Sunburst/依赖热力矩阵，移动端表格回落）、知识审阅（提案 Accept/Reject/Edit/Defer、例外授予/撤销）；全局设置新增架构分析段（启用开关、缓存位置、Provider 路径/禁用、语义审查开关）。
- **架构治理后端**：支持 Module/Contract/Rule/Proposal/Exception 知识 YAML（CAS 原子写、docRef 校验、提案审批/例外状态机）与 5 条确定性规则（core 零外向依赖、web type-only、harness 无硬编码分支、SSE 单通道、MCP 注册闭环）；weave 仓库内置 5 条规则以 `proposed` 状态提交，经审批后才生效；新增治理 REST（modules/contracts/rules/proposals/review/check/violations/exceptions/coverage）。
- **架构分析 CLI 与本地索引**：新增 `weave arch baseline/index/status/reindex/providers`（短命令 `weave arch`），只读基线、项目内可重建缓存索引、原子快照与只读 REST；Provider 独立 npm 包装在专用 prefix，`@weavecode/weave-provider-typescript` 提供 TypeScript/JavaScript 语义分析，未安装时回落内置语法扫描并如实标 partial。
- **内置 MCP 边界与项目作用域**：八枚内置服务区分 superagent 专用（`weave-orchestration`）与通用面（含 `weave-architecture`）；角色仓自动配置四枚（sessions/projects/events/notify）、超级代理仓全量八枚，普通项目默认不写配置、按需 `POST /projects/:id/mcp/builtin` 安装通用子集。普通项目配置只带项目 Bearer token（不落本机令牌），项目 token 调 `/mcp` 时服务端按项目作用域过滤；Codex 支持项目级 MCP 配置（`.codex/config.toml`）。
- **内置 MCP 工具面收敛**：`weave-orchestration` 移除与 `weave-sessions` 重复的 `list_sessions`；`weave-process-inject` 合并为 `process_inject_get` / `process_inject_save` / `process_inject_reset_builtins` 三工具（单条改动走读—改—存）；编排节点/边 schema 补齐 `trigger` / `memory` / `channelId` / `autoFire` / `onBlocked` / `condition` / `when`。

### 修复

- **claude 回退在 ESC 中断后报「会话正在运行」失败**：claude 的回退必然有活实例（ESC 只中断回合、不结束 TUI 进程），改为面板优先（`RewindPicker` 先 `rewind/open` 走宿主面板），只有无面板的 harness 才回落直接回退点；`rewindRevert` 的实例存活前置闸保留，但报错区分「会话实例仍在线（已中断或空闲也一样）」并提示改用宿主面板回退。
- **Runtime Host 被整机卡顿误判重启与会话被内存回收误杀**：看门狗改用单调时钟并在 worker 自身节拍也迟到时按整机冻结/休眠处理（30s 阈值），WSL 全核编译等导致整机停顿时不再误杀 Host；内存压力回收补齐活跃保护——Web 终端客户端附着、对话页在场心跳、临杀前二次核验活跃态，活跃会话即使内存不足也不回收，停止路径只关会话实例不动 Host；关闭失败按指数退避并让位其他候选。
- **MCP 实时卡片多实例并发导致状态错乱**：同一 widget 资源只允许最新一次调用作为可交互实例（跨工具共享资源同样生效），旧实例只读；右侧栏改为只展示已归档（旧调用/已提交）实例的只读历史（tab 更名「卡片历史」），同一时刻只挂当前选中历史的一条只读 iframe，切页签/切走即卸载；当前活跃实例只留在气泡内联可交互，同一 call 在右侧栏与气泡内联之间互斥，内联让位占位，避免有状态卡片（串口/CANFD 等）并发初始化、双倍轮询与状态覆盖。
- **贴图进对话气泡不显示预览、纯图 prompt 退化成路径**：统一对话时间线接口补挂事件的随附图（`event_images` + 转录图补采），气泡恢复内联预览图；纯图消息的终端剪贴板粘贴在 alt+v 未出 `[Image #N]` 占位（宿主把路径贴成文本）时，先清输入框再回落 bracketed paste 图片路径行，提交后恢复图片引用块与 image block，不再把裸路径当 prompt。
- **会话卡「有新消息」点开不加载且提示不熄灭**：大会话（数万事件）对话时间线按 `created_at` 排序落入临时 B-TREE，单次 `/conversation` 实测 13–20s；新增 `(session_id, event_type, created_at, id)` 索引并让对话/作答回扫显式走索引范围扫（实测 40–300ms），对话路由的命令回显不再阻塞等待转录摄入；前端加载网络超时放宽到 20s 并重试一次，被切走或移动端抽屉收起的已挂载对话重新可见时自动重验最新页与队列，已读上报失败重试一次，加载成功即推进已读位熄灭提示。
- **工具调用气泡信息不完整**：工具调用解析下沉 harness 非槽面 `ToolPreviewSurface`（claude/codex/antigravity 各自实现），server 随事件行与 SSE 下发抽象 `toolPreview`；web 只按抽象模型渲染——Skill 展示 skill 名与参数，Bash/Read/Grep/Glob/WebFetch/WebSearch/Agent/AskUserQuestion 等展示各自关键参数与结果，Edit/Write 保留 diff，未知/MCP 工具降级标量字段；事件链/分享页同步适配，`isPreviewTool` 改认抽象 `opensPreview`。
- **后台 shell 状态长期挂运行中与会话状态误判**：右侧活动面板的后台 shell 按输出文件退出标记与任务完成通知收口，已结束的不再长期显示运行中；输出尾部按宿主散列目录定位（不再按 cwd slug 拼路径）。`/sessions` 下发 `hasRunningShell`，后台 shell 运行期间会话状态保持「运行中」，不再因回合静默超时或 Stop 误判为打开；活动刷新器同步对账并失效前端状态。
- **连续发送队列消息丢失/时间错位**：发送不再与上一发送共享 loading 锁（发送中按钮与回车均可用），前端按会话串行发出并保留每条乐观行，失败各自恢复草稿；后端同会话直投原子抢占（后来者入 promptbox 排队，回执后自动续发），发送时刻以用户点击/请求到达为准并随队列行落盘，不再被自动拉起会话的耗时或入队时刻推后。
- **已发出气泡压尾与长粘贴消息认领失效**：未认领投递行按发送时刻插入气泡顺序（连续行仍同框），不再一律当作最新压到系统输出之后；`pasted_content` 折叠标记与终端 ANSI 转义在气泡展示与投递认领/回执比对时统一剥除（正文保留），修复用户气泡露出 `</pasted_content>` 标记以及已发出行与用户气泡并排不退场。
- **气泡富预览未映射 markdown 文件链接与 wiki 链接**：`[xxx](path)` 与 `[[path]]` / `[[path|alias]]` 现在与裸路径同管线识别——支持相对/绝对路径、`file://`、`%20` 编码与 `#L行号`；md 态保持原文，打开富预览后渲染为文件 chip，外链、锚点与普通链接文字不受影响。
- **历史工具调用与子 agent 气泡不可见**：对话页只加载最新若干页对话事件，而转录旁白全量展示且没有事件 id，live 事件窗口按已加载对话范围对齐会漏掉更早旁白对应的工具调用/子 agent 事件；现在按最旧非 live 条目时刻往前分页补齐历史 live 事件，历史旁白旁的工具调用叠层、子 agent 回复与模型徽标一并恢复。
- **正常用户消息被误标成「定时任务」气泡**：会话运行中用户插队的补充消息会复用当前轮 promptId，父轮是定时任务时整条消息被染成定时任务；prompt 来源对齐改为 `promptId + 正文指纹` 双键，只标注真正的定时任务消息（旧转录派生缓存自动重建）。
- **全局任务总览移动端表格错位**：窄屏隐藏末尾余量空列、收窄状态列，把宽度让给会话列，「事件/时间」第二行可折行不溢出串列。
- **启动进程终端异常退出保留窗口**：从项目卡「启动进程」打开的 Web 终端，启动命令异常退出（非 0 退出码 / 实例失联）时保留退出现场供查看报错输出，不再自动关闭；仅退出码 0 正常退出时自动移除，pane 头 X 可手动关闭。
- **Runtime Evidence 字段下拉与架构图表高度**：运行时证据面板的 `subjectRef`/`predicate` 改用共享 `Combobox`（候选 + 可输入自定义），不再使用浏览器原生 datalist；Composition 的 Treemap/Sunburst/依赖热力矩阵及表格回落改为填满可用高度（`calc(100vh-200px)` 自适应容器、内部滚动），消除下方大片空白。
- **全局搜索文件名路跳过项目**：索引快照过龄或 git 指纹变化时不再整项目跳过，改为先返回旧账并在后台增量刷新；从没建过索引的项目现建；只有构建失败的项目才计入「未建索引，已跳过」。
- **会话弹窗气泡文字无法选定复制**：分屏容器 `PaneLayoutGrid` 不再常驻 `select-none`，只在拖动分隔条/拖拽 pane 时禁选，弹窗内对话气泡恢复正常划选与复制。
- **recap 在对话流里重复显示为「子代理返回」气泡**：claude 生成 away summary 时附带一条内部摘要子代理的 `SubagentStop`（`agent_type` 为空串），前端不再把它渲染成子代理返回气泡，只保留顶部回顾条。
- **进程注入 hook 破坏 `promisify(execFile)` 返回值**：注入 hook 包装 `child_process.execFile` 时丢失 `util.promisify.custom`，导致 Node 24 下 `promisify(execFile)` 解析为 stdout 字符串而非 `{stdout, stderr}`（worktree 并回/路由等调用方拿不到 stdout）；已保留自定义 promisify 并补回归测试。
- **架构总览健康摘要全 N/A**：Overview 摘要不再写死 null，改为与 `/health` 同源计算循环依赖、违规、严重违规、知识陈旧项；`knowledge-staleness` 改为校验已批准知识的 docRefs，不再显示无意义的 N/A；审计成效无检查记录时收敛为单条空态提示而非四个 0/N/A 指标块。
- **实时卡片 tabs 混入未触发渲染的卡片**：工具只声明了 MCP App UI 但该次调用未带出渲染结果（claude 结果行无 `mcpMeta._meta.ui.resourceUri` / codex 无 `mcpAppUi`）时，右栏 tabs 不再列出该卡片；chat 气泡实时卡片计数同步只算真正触发渲染的调用。
- **项目卡边框优先级（黄色压过蓝色）**：项目卡有多个子会话信号时先按「失败红 > 待答 amber > 在途 amber > 有更新青 > 草稿蓝」合并取最高档再显示唯一边框，黄色优先级高于青色/蓝色。
- **工具调用气泡摘要被截断在 90 字符**：工具结果摘要改为取首行完整展示（后续行忽略），不再在 90 字处硬裁导致句子断在半个单词上。
- **对话气泡偶发顺序错位**：合并缓存/实时条目时可能把无 eventId 的 live/旁白条目插到助手回复之后；渲染派生统一按时刻归位，缓存读回也改用一致的时刻排序，修复工具调用气泡出现在回复之后的问题。
- **后台会话幽灵项一直显示 working**：宿主异常退出会把 `~/.claude/jobs` 的 `state.json` 留在 `working`/`idle`，活动面板据此一直挂出活跃后台会话；现在活跃态超过 24 小时未更新按 `stopped` 兜底，移入「已停止」折叠组。
- **待更新列表同名 skill 重复显示**：同一 skill 跨 harness / 作用域的副本各自成行并带 harness 徽标，不再因 key 不含 harness 被去重成一条。

- **主对话过程输出与工具调用穿插顺序**：主 agent 的过程输出、非工具 live 事件与工具调用穿插写入时，按实际顺序在类型变化处另起气泡，不再跨穿插合并回同一叠层；连续同类型仍成叠。并行子 agent 的工具调用/回复仍按 agent 各自持续累加、不混叠，主 agent 被其穿插后另起新气泡。

## v0.1.21（2026-12-19）

### 新功能

- **全局搜索（Ctrl+K）语法与懒加载**：范围筛选 `:project:项目名` / `:session:会话名`（会话与项目级联、更精确的会话优先；冲突时标红项目并提示、不检索），内容范围 `:file` 文件名 / `:content` 文件内容 / `:chat-message` 会话内容；四路结果分组懒加载（每组末尾「加载更多」、最后一个非空组滚动触底自动续拉、页未满自动续拉、上方组追加时滚动锚定、失败可重试），不再一次只回固定条数；聊天记录与文件内容流式扫描、超时先回已有结果并标记未完成，文件名路跳过未建索引项目并提示数量；联邦 `search` 与内置 MCP `search` 同步支持分组游标分页。
- **全局搜索补全与限定词胶囊**：补全候选不显示内部 ID，重名时以灰字展示完整路径；查询里的冒号限定词渲染为胶囊，仅在完整时成形，退格/删除整体移除。
- **桌面端「打开方式」到 PWA**：Chrome / Edge 安装的桌面 weave PWA 支持在系统里用「打开方式」把图片、文本、PDF、Office 文档等文件交给 weave，落地页选择目标会话后文件自动挂到该会话输入框（Android Chrome 暂不支持 `file_handlers`，仍走系统分享）。
- **实时画面自动预览支持 codex `cua_repl`**：codex 的 computer-use 工具调用（`cua_repl`）与 claude 的 computer / Playwright MCP 一样自动打开该会话实时画面；实时画面提示文案对齐画面墙入口。

### 修复

- **项目卡边框高亮与会话卡错误态不一致**：项目卡原先叠加多档边框类，呼吸色是 CSS 变量，`hasUpdate` 的青色类定义在失败红之后，导致会话已失败但项目卡仍显示青色/蓝色边框，打开会话标已读后才变红；现在项目卡边框按「失败红 > 有更新青 > 待答 > 在途 > 草稿蓝」单档输出，且失败判据与会话卡状态机对齐（含最新派发失败与 SSE 覆盖）。同时修复新 SSE 客户端接入时在途/投递失败计数快照因指纹去重被跳过的问题，移动端首屏即拿到 `failedDeliveries`。
- **对话加载超时误报 `signal is aborted without reason`**：打开大会话时转录派生库冷启动摄入会阻塞 `/hooks` 的 prompt 来源读取，超过 10 秒加载上限后把浏览器默认的 abort 文案直接显示在输入框上方；现在 prompt 来源改为非阻塞读取（未就绪时先走增量扫描兜底，后台继续摄入），对话页的超时/取消不再显示错误条，由 SSE 重连与后续增量查询自愈。
- **系统分享取件在 StrictMode 双跑下不再丢文件**：开发态 React StrictMode 重复执行取件逻辑时不再消费掉待处理文件。
- **弹层搜索框焦点描边**：弹层内搜索框不再叠加焦点描边，避免与列表选中态形成双聚焦视觉。
- **移动端实时画面**：最小化预览目标优先移回主墙；主墙选择目标时统一移回主墙；画面墙头部隐藏透明度并放大窗口按钮；恢复最小化窗口并补 PrintWindow 采集兜底。
- **搜索补全同名项目残留幽灵行**：补全候选改用唯一 key，同名项目不再残留旧行。
- **同 harness 会话间投递规则统一**：一律走宿主原生 SendMessage；目标已停先恢复原会话并等就绪再发；名字对不上按 weave 标题 / 启动时间 / 最近活跃度对齐；`weave-sessions` 的 `send_message` 仅作跨 harness、跨机或宿主原生通道不可用时的兜底。
- **启动性能与就绪态**：daemon 启动只等硬前置（配置/路径、开库迁移、TLS、认证、路由/SSE、listen），业务数据/插件装载/内置仓热更新/转录预热/旁白监视/清扫器首轮移到 listen 后经 `boot-background.ts` 按序后台执行；`/health` 新增 `boot` 字段暴露 `warming | ready | degraded` 与逐任务状态；冷启动热路径改同步 fs 并修复扫描缓存作废竞态。

## v0.1.20（2026-12-19）

### 新功能

- **转录派生面独立版本化存储**：旧会话的旁白、回退点/回退标记、命令回显、widget 调用与 prompt 来源改由独立的可重建事实库提供（`<cache>/transcript-store.sqlite`，基于 SQLite 的版本化事实表 + 快照读），回退分支以退休旧行、保留旧视图的方式覆盖；首次打开大转录只做一次增量摄入，之后按文件追加增量更新，各派生面查询降至毫秒级。独立模块 `@weavecode/transcript-store` 同时提供结构化 MCP 工具实现（当前未在 daemon 暴露）。会话删除/自动清理/项目归档/注销同步清理对应 scope，sweeper 回收孤儿 scope；删除上传件时同步清理 `event_images` 指针；派生事实保留期沿用全局 `events.retentionDays`（不新增配置），过期事实清理但保留转录游标。
- **系统分享文件到 PWA**：Android Chrome 安装的 weave PWA 支持从系统分享面板把文件（可带文本/链接）分享到 weave，落地页选择目标会话后文件自动挂到该会话输入框；支持多文件、文本与文件并存、缺失文件与超限提示，移动端选定后直接展开会话抽屉，已弹出的会话窗口也能收到文件。

### 修复

- **对话加载蒙版一直不消失**：进入会话时加载蒙版覆盖「本地缓存 → 打开对话框那一刻的水位线（该会话最新对话事件 id）」——缓存读超时按无缓存落定，随后从缓存偏移量补齐到水位线（无缓存则取到水位线为止的最新一页），补齐落定且气泡渲染完成（双 rAF + 行门）即揭走；空会话或网络失败不再永久挂着或揭成黑屏。揭幕后新消息才从水位线之后增量加载，不重取已加载内容。
- **旧会话蒙版揭走后历史气泡才陆续出现**：旁白、命令回显、widget、回退锚点、计划/作答回显与 live 历史是独立异步源，旧会话首次读取转录较慢（可达 10–20 秒）；现在加载蒙版等这些历史面首次落位（带 30 秒超时兜底）后再揭走，同时优化 claude 旁白/回退/prompt 来源的首扫（不再整份行数组、跳过 tool_result 行 JSON 解析）。
- **转录读取性能**：旁白、prompt 来源、widget 调用、agy 活动回执与 codex 回退痕迹等直读转录文件的读取改为按字节游标增量读取（首次整份、之后只读新增字节，分块 1 MiB 不整份进内存，文件截断自动重置），不再每次请求重扫整份转录；codex 回退按文件增量事实账重放分支。
- **子 agent 调用叠层与身份标识**：并行子 agent 的工具调用按 agent 分别持续累加，不再互相覆盖或截断；每个子 agent 用 360° 色相哈希分配固定配色避免撞色，气泡配色随深浅主题翻转保证可读；身份 tag 补上代理名称（`类型 · 名称 · 短 id`），名称超长省略且仅溢出时悬停/点按显示完整名称；加载蒙版盖住展开/收缩按钮。
- **实时画面浮窗与窗口采集**：移动端浮窗支持拖动与缩放；预览相关下拉选项文字不可见的问题修复并统一改用 Combobox 组件；窗口目标按 windowId 精确采集并补首帧超时状态，避免选错窗口或无限等待。
- **输入框胶囊空格与复制**：插入图片、文件、引用文件、命令与会话/项目引用胶囊时，前后按需保留空格（开头/换行后不补前空格，末尾补尾空格），避免胶囊粘连正文或彼此连串；在输入框内复制选中内容时，胶囊按正常文本（路径/引用表达式/命令/标注）写入纯文本剪贴板；对话导出附件占位优先使用落盘路径，无路径回退文件名。
- **多选态单选消息的分享/导出**：对话多选态下只选中一条消息时，分享与导出只输出该气泡正文（不带对话记录头与角色时刻行），与单条导出同口径。

## v0.1.19（2026-12-18）

### 新功能

- **响应式布局与输入模式两轴**：布局（移动 / 平板 / 桌面）只决定结构，交互（触屏 / 键鼠）只决定输入能力，两者互不绑定——移动端接键鼠同样按桌面交互；自动按窗口尺寸分档（手机横屏仍为移动档，平板竖/横在平板与桌面档间切换），交互按最近一次输入自动切换（触摸切触屏、鼠标或物理键盘切键鼠）；系统设置 → 通用可手动覆盖布局与交互方式，按设备记忆、即时生效。平板档两栏与横排设置导航、弹窗容量随档位重算；旋转/分屏不卸载核心区域、不丢已开分屏。触屏补齐等价手势（非文本长按右键、对话气泡双击、拖拽双传感器、hover 按钮常显、触屏不自动弹软键盘）、弹层焦点陷阱与关闭恢复、安全区四边适配与终端零尺寸保护。
- **子 agent 工具调用独立成叠**：子 agent 的每次工具调用按 agent 分叠展示，身份 tag 带图标与固定配色（跨叠/刷新一致），补全 `SubagentStop` 回复气泡与失败调用标记；叠层气泡聚焦态支持滚轮与方向键翻页，展开态仍可触屏左右滑动。
- **备份列表表格化**：每日自动备份改用表格展示并带加载骨架，文件名完整换行显示，移动端点按文件名弹出完整路径 tooltip。
- **退出登录二次确认**：顶栏退出登录先弹确认框，避免误触。
- **实时画面入口角标与选择器共用快照**：全局管理卡片与悬浮球的实时画面按钮显示可预览目标数角标（与终端按钮同配色，事件驱动）；`PreviewTargetsRefresher` 在有 SSE 客户端时持续现扫、变化才推 `previewTargets` push 帧（新客户端接入补上次快照，选择器打开切快扫并立即补快照）；前端共享 store 同时喂角标与「选择画面」选择器，打开即读同一份快照，不再重新等待扫描。**目标健康标记**：选择器列表每行显示可预览 / 不可用状态与原因（窗口已最小化、无屏幕录制权限、调试端口无响应、进程已退出、采集失败等），不必打开后再等连接；发现阶段轻量探测 CDP 端口 / 窗口最小化 / HTTP，采集器状态事件（含 sidecar 2s 心跳判 stalled/failed）变化即经 SSE 重推快照、不额外轮询，角标只计可用目标。**全机窗口**：sidecar 枚举全机可见窗口，选择器在 weave 会话/实例进程树内的窗口之外，也列出其他应用窗口并标「非 weave 启动」（weave 窗口排前，外部窗口同样可预览；WGC 无法采集的窗口在列表里直接标不可用）。**整个桌面**：选择器新增「整个桌面」目标，可采集桌面全屏画面；多屏时分别列出各显示器（主显示器排前）。**画面墙浮窗**：主窗实时画面墙从全屏模态改为非模态悬浮窗（不铺遮罩、不影响其他操作），可拖动标题栏并贴边贴角、四角拖拽缩放、记住大小位置（关闭重开保持），右上角关闭左侧有最大化/向下还原，标题栏有透明度滑杆（按主题色同步窗口底色与内部子窗口标题栏，投屏画面保持不透明）；内部子窗口边框更细、标题栏更紧凑（移动端仍铺满）。**采集失败不再伪装成超时**：sidecar 选窗后立刻报错（如系统设置类窗口无法创建采集项）时，原先错误被启动状态覆盖、界面干等 30 秒报「画面加载超时」；现在直接把失败原因显示出来。
- **进程注入（全局配置化）**：全局管理卡片实时画面按钮右侧新增配置入口——打开独立的「功能设置」弹窗（进程注入段在首位）；全局规则按可执行文件名/参数/环境变量匹配，给 agent 会话启动的进程追加参数或写入环境变量（参数按同名 flag 幂等、env 覆盖）；内置规则 `builtin-cdp-chromium` 给带 `--remote-debugging-pipe` 且无 `--remote-debugging-port` 的 Chromium 补 `--remote-debugging-port=0`，让 Playwright 等工具启动的浏览器可被实时画面发现。daemon 启动/保存时写快照，Runtime Host 会话与 launch 条目在 spawn 前应用规则并挂 Node preload hook；覆盖 agent 进程及其 Node 后代进程（外部终端窗口不保证）。暴露 REST `GET/PUT /process-inject`、`POST /process-inject/reset-builtins`、内置 MCP `weave-process-inject`（六工具）与默认用户级 skill `weave-process-inject`，agent 可直接读写配置。
- **两个独立设置页 + 统一草稿保存**：全局管理卡片配置入口打开「功能设置」（进程注入/实时预览/会话策略/宠物/联邦/AI/导出），右上角齿轮打开「系统设置」（通用/服务/数据保留与清理/每日备份/通知/关于）；两页所有设置项改动不再实时生效，修改后分段与左栏导航显示「已修改」标记，保存各自只提交拥有的段、`PUT /settings` 部分段合并生效；每日备份设置并入统一保存（不再单独即时保存），字号缩放也改为保存时应用；后端 `PUT /settings` 统一归一化 `processInject` 并合并 `backup` 段，GET 随行下发内置注入规则供草稿态恢复。
- **init 托管块新增「产物落点」规则**：生成的产物默认落在当前工作目录（cwd）下，只有用户明确指定路径时才写到别处；weave uploads 目录是只读输入区、不得作为默认输出落点；临时中间文件可放系统临时目录，最终交付产物必须在 cwd 内并告知路径（存量项目重跑 `weave init` 生效）。
- **升级后启动一次性补齐默认用户级内置 skill**：daemon 启动生命周期收口到 `startup-lifecycle.ts`（内置仓落地 → 升级后一次性任务 → hash 回填 / 超级代理仓出厂内容按需更新）；升级或首次启动时把 `weave-relay` / `weave-launch` / `weave-notify` / `weave-user-guide` 按各包 targets 装进 claude / codex / antigravity 的全局 skill 根（版本戳记在 settings `lifecycle.appliedVersion`，同版本不重装、升级才补缺/刷新，失败下次启动重试）；`weave-notify` 补 `weave.json` 支持三家 harness。
- **通知域升级**：外发通道收敛为企微 / 飞书 / 钉钉群机器人、飞书 / 钉钉应用机器人、邮件（Server酱 / PushPlus 退役，存量行保留并如实报不支持）；补官方申请指引与按类型测试发送；平台业务码探测（HTTP 200 + errcode≠0 不再假成功）；邮件通用化——`POST /notify/email` 支持附件（daemon 本机路径）、HTML 正文、CC/BCC、收件域白名单（`allowedToDomain` 防通知通道被拿去发任意邮件）；**通道选择四级级联**——全局启用池 → 项目 → 会话（会话卡通知弹层与项目卡右键菜单可配「跟随 / 不接收 / 指定」，三态继承），Hook 提醒与 Agent 发送同走解析集；应用通道只存认证、**目标群按项目/会话级指定**（项目必填、会话可覆盖）；**Agent 通用发送面** `POST /notify/send`（text/markdown/image/file/link/card，不带 channelId 广播、带则点名，越界 403）+ `GET /notify/available`（带解析后的目标群）/ `GET /notify/capabilities`；通道可按类型开闸（allowedTypes，image/file/card 默认关）——企微走 upload_media 两段式可发图片（≤2MB JPG/PNG）与文件（≤20MB），应用通道可发图片/文件，邮件发附件；**卡片消息**（标题 + 正文 + 键值行 + 跳转按钮）全平台原生渲染；内置 MCP 第六枚服务 `weave-notify` 扩展为八工具（发送组 + 仅 superagent 的通道/级联/目标群控制组）+ 内置 skill `weave-notify` 只教发送；权限三分（2026-12-13 裁决）：项目 token 可测试发送与走 channelId 发邮件（清单脱敏），通道增删改与内联 SMTP config 收口 dashboard / superagent 项目。
- **会话自动拉起**：daemon 重启后自动 resume「非正常结束」（回合开着 + 进程已死）或「带定时任务」的会话——仅浏览器内终端（Runtime Host）形态，外部终端会话不拉；主动中断（转录有中断标记）默认不拉，设置页可开关并勾选触发范围（非正常结束 / 带定时任务 / 含手动中断）。拉起即止，不重发被打断的任务。
- **移动端新建会话**：修复新会话卡死在 wvi-* 占位窗、必须手动关闭才能进对话的问题——绑定落地后自动跟移到真会话。
- **内置 skill 与 MCP 描述双语化**：19 个内置包（工作法/weave 域/session-mods/doc-hooks）与六枚内置 MCP 服务的描述统一「中文。English.」双语——市场 UI 原样展示，中英文用户都可读，AI 双语意图都能命中。
- **超级代理仓的提交纪律**：超级代理仓此前只在首次生成和更新出厂内容时有提交，协调者自己的手法库与项目档案改了也不留版本记录。现在出厂规则里写明提交纪律（每个回合结束前提交自己这一轮的改动、一次提交只装一个范围、只按路径提交、出厂文件单独提交、凭据不入库、历史只增不改），协调者会话按规则自己提交。同时 `.weave/token` 等机器本地文件不再进版本库（已在版本库里的会在 daemon 下次启动时移出，盘上文件不动）；更新出厂内容时的提交只包含出厂文件，不再把仓里其他未提交的内容一并提交。
- **会话卡「有更新」标识**：上次打开该会话时看到的最新消息位置（记在服务端，跨浏览器/设备共享）早于该会话最新一条助手回复时，会话卡与项目卡亮起青色呼吸边框（优先级在报错红框之后、待答/待发送之前），会话提醒铃铛按钮带未读消息数角标（最多 99+，点击仍打开提醒订阅选择）；打开会话看到最新消息后自动熄灭，其他终端同步熄灭。正打开着的会话不提示；已关闭的会话（关闭/已终止/已丢弃）不提示；从未在任何终端打开过的会话不亮。用户刚发送的气泡消息自带投递状态（排队中/发送中/已发出），不计入「有更新」与未读数，避免青色提醒盖掉它应当显示的状态。

### 修复

- **实时画面浮窗**：主窗实时画面墙改为非模态悬浮窗（可拖动、贴边贴角、缩放并记住位置大小），透明度滑杆按主题色同步窗口与子窗口标题栏；选择器列出全机窗口并标记非 weave 启动，新增整个桌面与多显示器目标；采集失败原因直接显示，采集与画面传输资源及时释放。
- **加载蒙版揭走时机**：对话加载蒙版等首屏行门落定、live 历史落位后再揭走，避免闪现空态。
- **移动端发送按钮**：对话发送按钮改圆角并加宽，桌面端保持原样。
- **展开气泡收起按钮**：底部收起按钮出视口时在顶部补一枚，统一紧凑样式并贴气泡底边叠加，避免气泡跳动。
- **子 agent 漏采补全**：`PostToolUseFailure` 与 `SubagentStop` 的回复/失败信息进入 live 气泡，增量事件缺 `agent_type` 时从同 agent 已有条目回填。
- **同项目会话弹窗连开两扇**：第一扇弹窗刚打开、页面还没认领（`opening`）时再弹出同项目另一个会话，自动填充看不到这扇窗，于是又新开了一扇；现在 `opening` 窗口也参与同项目聚合，连续弹出仍贴进同一扇。
- **弹窗窗口管理收成图标按钮**：原先挂在全局管理卡片下方的窗口列表改为实时画面按钮右侧的图标按钮（与实时画面按钮同形，带窗口数角标），点开弹层统一聚焦/重开/关闭各弹窗。
- **终端弹出窗与主窗占位**：弹出窗关闭后主窗全屏终端层不再卡在「终端已在独立窗口打开」占位（重开这一层时对账框架记录，终端已停的占位直接移除、视图被摘的恢复本地显示）；弹出窗里实例已退出（如启动直接失败）的终端，窄头「—」右侧多一枚关闭 X，点了不再把已停的终端挂回主窗。
- **资源市场安装后滑块不返显**：插件包按项目安装后对应项目的滑块仍停在「未装」（安装位置聚合只认全局安装记录，且插件包没有全局档却显示全局行、点了静默成功）；现在插件包按项目启用态返显、隐藏不适用的全局行，项目档 skill/文件资产在文件监听落账后也会即时点亮滑块。
- **新建 antigravity 会话没有卡片**：新建后界面一直停在「加载中」，会话卡片始终不出现——这类 harness 要到第一条消息发出后才有会话身份，而界面上没有发第一条消息的入口。现在新建后会话列表里立刻出现一张「新会话」卡片并带对话框，发出第一条消息后转为正式会话；claude / codex 的新建流程不变。这张卡片与其余会话卡同宽，并计入会话计数和项目卡的分 harness 数量；发出第一条消息前，卡片状态显示为「待首条消息」。超过 1 小时没发消息，这张卡片会像其他新会话一样自动移除。
- **「新会话」上调整思考强度报错**：在还没发出第一条消息的「新会话」卡片里拖动思考强度，会提示「思考强度档位不合法（可选：无）」；现在可以正常设置，发出第一条消息后控制行显示新的档位。
- **antigravity 会话首轮运行时显示「就绪」**：antigravity 会话发出第一条消息后，模型正在处理时卡片仍显示「就绪」、停止按钮不可用，直到这一轮结束；现在首轮运行期间与其他会话一样显示「运行中」。
- **重启电脑后会话自动拉起不生效**：daemon 一连上 Runtime Host 就把重启前还在跑的实例行对账成 failed，而拉起判定只认仍在运行的实例，于是回合没结束就被重启打断的会话一个都没拉起；现在随 Runtime Host 一起丢失的实例行也算浏览器内终端形态，会按设置自动恢复（用户自己关掉的终端仍不拉）。
- **自动拉起不再拉回手动终止的会话**：两种手动终止此前都可能被当成「非正常结束」拉回。一是回合没结束就关掉终端的会话：只要它此前经历过一次重启（留有被对账成 failed 的旧实例记录），关掉后仍会被自动拉起；现在只看该会话最近一次终端实例是否已被关闭。二是在终端里按 ESC 停掉回合后又有迟到的非回合事件（切了模型、被打断的工具收尾、后台子代理）的会话：重启后会被拉起；现在中断标记是转录最后一条对话时，不再被这些事件盖过。
- **网关档案编辑器**：表单未改动时「保存档案」「保存并激活」置灰，改动后多出一枚「重置」改回档案存值；测试连通的结果不再显示拉到多少个模型。claude 网关测试成功此前被误标成「按本地配置列出 0 个模型（未测连通）」，现在如实显示「连通成功」。
- **两处问号提示点不开**：首页「资源监控」标题旁与登录页密码框旁的问号只有鼠标悬停才显示说明，点击没反应、键盘够不着、手机上点不出来；改为与其余说明问号同一组件，点击 / 点按可开关、键盘聚焦可见。
- **投递被打断后的重发**：消息发送途中 daemon 重启（如开发时 `tsx watch` 重启）时，这条消息停在「疑似未送达」，点重发只补一记回车、没有任何反应；现在重发先查会话记录（消息发出时记下的正文指纹，再查会话记录文件），确认没进会话才重新投递；其实已经送达、只是回执没对上的，直接标为已送达，不再重发一遍。会话里有待回答的提问时，重发会提示先作答，不会往会话里打键。
- **迟到的回执不再留着「疑似未送达」**：回执认领一条「疑似未送达」的消息后标记没有清掉，已经发出并得到回复的气泡一直显示成未送达，上面的重发按钮也点不动；已修。
- **移动端新建会话不再提前弹窗**：启动期只选中、停在列表，真会话落地才滑出对话层（原一点就弹空对话）；占位标题收敛为「启动中」。
- **渲染块深浅主题配色**：深色主题下对话里的渲染块被灌进浅色色板（浅灰卡片配白字、次要文字落到深色页面上看不清）——主题色改为按当前生效主题取值；浅色主题的次要底色 / 描边 / 次要按钮原被解析成近黑色、状态色在白底上太浅，一并修正。
- **对话内嵌块的标题栏**：渲染块、mermaid 图、小组件的标题栏改为蓝色调，标题文字与展开 / 刷新 / 下载等按钮同色系，深浅主题各自取色，在气泡里一眼可辨；卡片壳、标题栏、按钮带渐变、顶部高光与投影，叠出层次。
- **分享图片 / 导出 HTML 跟上同一套外观**：渲染块与 mermaid 图在导出里也画成带蓝色标题栏的卡片（标题 = 文件路径 / mermaid）。分享图片里的渲染块此前没有注入主题色（卡片底透明、浅色主题下文字看不清），已修；导出 HTML 此前不含渲染块，现以快照内联，取不到的退回占位文字。
- **弹出窗自动分屏**：同项目的第二个会话弹出后不再挤掉原有那一扇，两扇并排显示；手动排过版的弹出窗也能照常贴入。
- **测试不再能换掉超级代理仓的令牌**：`coordinator-mcp-e2e` 测试没隔离仓根，脚手架写进了真实的超级代理仓并换掉了 `.weave/token`，该项目所有会话的事件因此不再入库（会话在运行，对话里却看不到用户气泡）。测试改用隔离根；脚手架在测试进程里不带仓根调用会直接报错。
- **停止的会话不再被另起新会话接手**：协调者发现要派单的会话已经停止时，出厂规则里没有说明该怎么做，容易新建会话从头开始；现在规则写明先恢复原会话（带着原有上下文与未提交的改动）继续，只有原会话确实找不回时才新建。
- **给刚改名的会话发消息报「找不到」**：协调者按 weave 里的会话名给刚改过名的会话发消息，会报 `No agent named … is reachable`——新名字要等那个会话下一次开工才进入宿主的通讯录，在那之前它仍以旧名字（没开工过的是宿主起的默认名）被列出；对方开工后反过来旧名字失效。出厂规则现在写明：收件人名字以 `ListAgents` 当前的列表为准，不以 weave 里的会话标题为准；认不出对应哪一行时按会话 id 投递；报这个错只说明名字对不上，重新核对名字再发，不另起新会话。
- **环境重启后协调者找不到已停的项目会话**：环境重启后会话进程全停，协调者只看了 `ListAgents`（只列活着的会话）就以为会话没了、回头问用户；其实 weave 的会话列表里已停的会话照样在（`pidAlive:false`、`canOpenTerminal:true`），按会话 id 或 weave 标题查得到、能原样恢复。出厂规则现在写明：找停掉的会话看 weave 的会话列表（`list_sessions` / `get_session` 或 REST `GET /api/sessions`），不看 `ListAgents`；台账与纪要里记会话 id 和 weave 标题，不记宿主显示名（宿主派生名每次 resume 都换，如 `vxspace-08` → `vxspace-ce` → `vxspace-65`）。
- **超级代理仓出厂内容在 weave 升级后自动更新**：出厂内容（人设、内置角色模板、出厂 skill、采集脚本）此前只在首次生成时写入，weave 升级后要等用户在项目卡上点「更新出厂内容」，而这枚按钮一次也没出现过，协调者用的出厂 skill 与角色模板一直停在旧版。现在 daemon 启动时自己判断：首次生成、weave 升级，或仓里的文件与记录对不上（被回退、手工删除、从备份恢复）时自动更新一遍，其余启动不写任何出厂文件。更新中途失败（文件被占用等）时保持待更新，下次启动接着更新；这时项目卡上才出现「更新出厂内容」按钮供手动重试，重试仍不成功会如实提示。
- **Web 终端回滚缓冲**：视口尺寸变化（窗口缩放、手机地址栏/软键盘、面板分屏）不再清空已滚出的历史；PTY 被别的客户端改成另一套几何时，持有写权的一端自动把自己的几何压回去（内容缩在左上角、状态条叠行的根因）。
- **启动条目的终端关不掉**：从项目卡「启动进程」打开的 Web 终端在进程退出后一直留在全屏终端层里，右上角的 X 只把它收成「终端已最小化」占位，没有任何入口能移除；现在实例一退出，它的终端就从这一层里移除，下次打开不再出现已退出的终端（从启动进程弹层「查看退出现场」打开的终端会留着供查看输出，它右上角的 X 用来移除这块已退出的视图）。全屏终端层（启动窗口）只隐藏、不结束进程，按钮一律是「—」：终端右上角的「—」把这块终端收起（移出这一层，进程继续运行，可从启动进程弹层或项目卡终端列表重新进入），窗口右上角的「—」收起整个窗口。要停进程请用启动进程弹层里的停止，或项目卡终端列表里的关闭按钮。对话框上方盖着的 Web 终端同样用「—」收起回到对话；Web 终端上的 X 只表示结束进程。
- **弹出窗里会话被清理后关不掉**：弹出的分屏窗口里，若某个对话的会话已被清理（空会话超期或已删除），那一格只显示「会话已被清理…此对话不再可用」而没有头部和关闭按钮，窗口关不掉。现在空态保留头部与关闭按钮，关掉最后一格窗口即收尾。
- **项目卡「启动进程」弹层错位**：弹层离按钮很远，会盖住按钮本身或整体飞到按钮上方；现在弹层按实际大小贴着启动按钮摆放，下方放不下时摆到按钮上方。它和项目卡终端按钮的弹层改为共用同一套定位与收起，终端按钮的弹层在窗口底部也不再盖住按钮。
- **Agent 进程合计**：同一会话的 headless 实例与外部终端进程不再双算（按 pid 去重挡不住两个 pid 不等的同会话进程，改按已绑会话跳过）。
- **全局系统图磁盘线**：原画的是空间占用百分比（与 CPU/内存同轴），改为整机磁盘读写吞吐（字节/秒）走独立右轴；空间占用仍由右侧分区进度条呈现。
- **全局系统图时间窗口**：切 6h / 12h / 24h 仍只显示最近 1 小时——daemon 的增量帧只带近 1 小时数据，前端每次整份覆盖把首连拿到的 24 小时历史丢了；现在前端按时间点合并累计保留 24 小时，各档窗口都能切。
- **全局任务总览表格**：表头与行各自 flex 排布，列宽随内容漂移导致错位；改用表格基元（`ui/table`），列宽由表头统一固定，会话列封顶不摊满整行。
- **init 生成块**：数据目录改写 `$WEAVE_DATA` 占位符，不再把含本机用户名的真实路径写进用户项目的 CLAUDE.md（privacy-scan BLOCK 类从源头消除）。
- **agy 接入**：init 指令文件写入补齐（AGENTS.md 并入或 AGENTS.override.md）；并入后内容不变不再写盘（mtime 不抖）。
- **协调者职责红线**：「只读排查」收窄为派单定位粒度——探索/评估/盘点类任务（要通读代码、产出报告的）一律派单，协调者不自己做体系化分析。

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

## v0.1.17（2026-12-10）

### 新功能

- **claude 回退点结构化直退通道**：`sessionRewindPoints` 带执行键（turnId = 链行消息 uuid），revert = `claude --bg --resume <id> --resume-session-at <uuid>` 原地回退保原 id（2.1.337 实测：转录 append-only 零裁剪、parentUuid 链回指 = TUI rewind 同构痕迹）；web 通道 direct 优先（先探 points 零读屏，缺档回落宿主面板 + 留面板入口）。

### 修复

- **网关模型编辑三案**：逐项制 harness（agy）空清单时补「添加模型」行，不再无格可填；「测试连通」与「拉取模型列表」拆成两个按钮——前者只验连通（agy 按 wireProtocol 真发一发），后者拉清单且探测失败不丢清单；agy 拉清单改为先问网关自己的接口（`/v1/models`、再 `/v1beta/models`），拿不到才回落本地清单（原只列本地配置，网关有清单也拉不到）。
- **通知通道默认不挂**：全局启用只进可选池，项目/会话默认不接收外发提醒，需在项目右键「通知通道」或会话铃铛里手动接入（原为全局启用即全项目自动接收）。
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
