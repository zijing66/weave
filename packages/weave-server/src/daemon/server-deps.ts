import type { Harness } from '@weavecode/core';
import type { ActivityFactsCache, EventSource, HarnessRegistry, PluginSurface } from '@weavecode/harness';
import type { ProjectRepository } from '../repositories/projects.js';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { DbReadWorker } from '../db/read-worker.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import type { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { HookRuleRegistry } from '../hooks/registry.js';
import type { MirrorWriter } from '../hooks/mirror.js';
import type { HookDispatcher } from '../hooks/dispatcher.js';
import type { HookEventBus } from '../hooks/bus.js';
import type { DataBus } from './data-bus.js';
import type { SseHub } from './sse-hub.js';
import type { TerminalTopologyRefresher } from './terminal-topology-refresher.js';
import type { PreviewTargetsRefresher } from './preview-targets-refresher.js';
import type { InflightCountsRefresher } from './inflight-counts-refresher.js';
import type { SnapshotRefresher } from './snapshot-refresher.js';
import type { SessionProbe } from './session-probe.js';
import type { EnsureOpenResult } from './session-open.js';
import type { ProjectUpdatesRefresher } from './project-updates-refresher.js';
import type { ResumeRunner } from '../hooks/resume-runner.js';
import type { MessageDeliverer, PromptTerminal } from '../hooks/message-deliverer.js';
import type { QuestionTracker } from '../hooks/question-tracker.js';
import type { ActivityTracker } from '../hooks/activity-tracker.js';
import type { SideQuestionDeps } from '../hooks/side-questions.js';
import type { WatchEngine } from '../hooks/watch-engine.js';
import type { SessionWatchRepository } from '../repositories/session-watches.js';
import type { PushSubscriptionRepository } from '../repositories/push-subscriptions.js';
import type { PushNotifier } from '../hooks/push-notify.js';
import type { NotifyChannelRepository } from '../repositories/notify-channels.js';
import type { sendToChannel, sendEmailDirect, sendChannelContent } from '../hooks/notify-channels.js';
import type {
  OrchestrationRepository,
  OrchestrationRunRepository,
} from '../repositories/orchestrations.js';
import type { OrchestrationEngine } from '../hooks/orchestration-engine.js';
import type { PluginManager } from '../hooks/plugin-loader.js';
import type { PluginStateRepository } from '../repositories/plugin-states.js';
import type { UploadRepository } from '../repositories/uploads.js';
import type { UploadSessions } from './upload-sessions.js';
import type { WatchService } from '../watch/watch-service.js';
import type { FingerprintCache } from '../install/fingerprint.js';
import type { ApiLogger } from './api-log.js';
import type { ToolkitService } from '../hooks/toolkit.js';
import type { ProjectOpener } from './opener.js';
import type { WorktreeGitExec } from './worktree.js';
import type { AuthService } from './dashboard-auth.js';
import type { SystemLogStore } from './system-log.js';

export interface WeaveServerDeps {
  projects: ProjectRepository;
  port: number;
  /** File watch service; optional so tests can run without chokidar. */
  watch?: WatchService;
  /** Hook event repository; optional so non-ingestion tests can omit it. */
  hookEvents?: HookEventRepository;
  /** 主库热读只读 worker 池；缺省（测试/禁用）= 路由走同步读回落。 */
  dbReads?: DbReadWorker;
  /** 渲染块 fragment 落点根；缺省 `<data>/visualizations`（测试注入临时目录）。 */
  visualizationsDir?: string;
  /** 本机停机入口（`POST /daemon/shutdown`）：走 start.ts 的 shutdown 链，先并 WAL 再退。 */
  requestShutdown?: () => void;
  /** 启动后台任务就绪态（/health 的 boot 字段）。 */
  bootReadiness?: () => {
    state: string;
    tasks: Record<string, { state: string; ms?: number; error?: string }>;
  };
  /**
   * 事件接入源（批 4b：类型由 HookAdapter 放宽为结构兼容的 EventSource，
   * `HookAdapter[]` 仍可赋值）；`harnesses` 存在时 POST /hooks 由其派生。
   */
  adapters?: EventSource[];
  /** 批 4b：harness 驱动注册表（图② 装配）——events/resume 等能力槽的运行时来源。 */
  harnesses?: HarnessRegistry;
  /** Library registry (asset sources) for the install panel; optional. */
  libraries?: LibraryRepository;
  /** Content-fingerprint cache for update detection; created if absent. */
  fingerprintCache?: FingerprintCache;
  /** 接口日志（出入参 + 耗时按小时 JSONL；GET /api-logs 查询）；缺省 `<cache>/logs/api`。 */
  apiLog?: ApiLogger;
  /** 系统关键日志（24h 内存 + 小时 JSONL 缓存）；GET /system-logs 查询。 */
  systemLogs?: SystemLogStore;
  /** Directory of the built SPA to statically host; optional. */
  staticDir?: string;
  /** Directory-opening backend for the project context menu; spied in tests. */
  opener?: ProjectOpener;
  /** Agent Runtime 监督者（B3）：/terminals/ws 的 stdin/resize 落点；缺省端点 503。 */
  runtimeSupervisor?: import('../runtime/supervisor.js').RuntimeSupervisor;
  /** Terminal Gateway（B3）：实例终端流的广播/重放/Lease；缺省 /terminals/ws 503。 */
  terminalGateway?: import('../runtime/terminal/session-gateway.js').TerminalGateway;
  /** agent_instances 仓储（B4）：headless 实例清单端点；缺省恒空表。 */
  agentInstances?: import('../repositories/agent-instances.js').AgentInstanceRepository;
  /** 开机自启注册器；默认落系统自启动项（PUT /settings 即时生效），测试注入 spy。 */
  autoStart?: (enabled: boolean) => void;
  // ---- D3 hooks subsystem (all optional so existing tests can omit them) ----
  /** In-memory rule index (match candidates + CRUD facade). */
  hookRegistry?: HookRuleRegistry;
  /** Dispatch (运行态) store. */
  hookDispatches?: HookDispatchRepository;
  /** Session titles (rename 双向). */
  hookSessions?: SessionRepository;
  /** Hook event bus — SSE subscribes alongside the watch service. */
  hookBus?: HookEventBus;
  /** 数据变更帧总线（SSE 第三订阅源：载荷推送 / 失效键）。 */
  dataBus?: DataBus;
  /** 事件流中枢（编号 + 环形缓冲 + 扇出）：weaveRequestHandler 建一份，两监听共享。 */
  sseHub?: SseHub;
  /** SSE 首连回调（仪表盘在连接时流式补发历史）。 */
  onAttach?: () => void;
  /** POST /dashboard/refresh：仪表盘挂载时让服务端重推一次快照（数据仍走 SSE）。 */
  dashboardRefresh?: () => void;
  /** 终端世界（角标计数 + 会话所在屏幕）的后端隐藏刷新器；缺省则该角标只能靠前端自拉（兼容旧装配）。 */
  terminalRefresher?: TerminalTopologyRefresher;
  /** 预览选择器的目标监听器：选择器打开期间现扫、变化才推 `previewTargets` 帧。 */
  previewRefresher?: PreviewTargetsRefresher;
  /** 会话中断态快照刷新器（ESC 打断后多数连 Stop 都不发）：中断成功后即时补一拍。 */
  interruptRefresher?: SnapshotRefresher;
  /** 推理档位快照刷新器（`/effort` 在 hook 域零事件、真相只在转录）：切完即时补一拍。 */
  effortRefresher?: SnapshotRefresher;
  /** 会话判活快照刷新器（关 pane 后进程死掉同样无 hook 事件）：关完即时补一拍。 */
  livenessRefresher?: SnapshotRefresher;
  /** 会话转录探测（中断态判据）：GET /sessions 逐行现算；缺省不带该字段。 */
  sessionProbe?: SessionProbe;
  /** 转录派生事实库（版本化投影索引）；缺省 = 各面走旧扫描路径。 */
  transcriptStore?: import('./transcript-store.js').TranscriptStoreService;
  /** 在途消息角标（会话行）的推送器：新 SSE 客户端接入时补一份首帧快照。 */
  inflightRefresher?: InflightCountsRefresher;
  /** 项目行「有更新待同步」角标（含项目插件模板漂移）：源变更/同步落地后对账。 */
  updatesRefresher?: ProjectUpdatesRefresher;
  /** 项目卡 launch 活实例角标：新 SSE 客户端接入时无条件补一帧。 */
  launchLiveSnapshotOf?: () => unknown;
  /** 未建档 headless 实例快照（启动条目的数据源）：新 SSE 客户端接入时无条件补一帧。 */
  agentInstancesSnapshotOf?: () => unknown;
  /** Event dispatcher; hook 文件化后由 inbox 消费线程（inbox-worker）驱动。 */
  hookDispatcher?: HookDispatcher;
  /** 指令池 resume 执行器；POST /hooks/dispatches/:id/run 依赖它。 */
  hookRunner?: ResumeRunner;
  /** 消息域投递器（消息域重塑：纯管道裁决 + prompt 三层）；/sessions/:id/messages 依赖它。 */
  messageDeliverer?: MessageDeliverer;
  /** 判死拉起（共享工厂 session-open.ts，与编排引擎同一实例）：带 `#` 引用标注的
   *  发送在投递前把未启动的目标会话拉起来；`opts.cwd` 覆盖落点（B5 冲突修补在
   *  worktree 原地重开——转录按 cwd 落 slug，换目录 resume 认不到）。缺省 = 无此
   *  能力（报 503）。 */
  ensureOpen?: (sessionId: string, opts?: { cwd?: string }) => Promise<EnsureOpenResult>;
  /** B5 worktree 并回走合并梯（G6 前置小批；与 sweeper 同一实现，实现体 =
   *  rpg/expedition-session.ts 的 mergeSessionWorktreeViaLadder）；缺省不挂 =
   *  并回冲突卡的重试路由 503（sweeper 缺它时回落旧一刀 merge）。 */
  mergeViaLadder?: (
    projectPath: string,
    entry: import('./worktree.js').SessionWorktreeEntry,
  ) => Promise<import('./worktree.js').MergeOutcome>;
  /**
   * 层② 终端通道（promptTerminalChannel 的产物，与 messageDeliverer 的 terminal
   * 同一实例）：new-session 的引导注入（`resume.bootstrapText`）借它定位 pane env
   * → pane id 并打文本。缺省 = 无引导注入（会话行等宿主自己的建档节奏）。
   */
  terminal?: PromptTerminal;
  /** 会话上传件（内容寻址落盘 + event_images 指针）；/uploads 与 /images/:id 依赖它。 */
  uploads?: UploadRepository;
  /** 分块上传的半截件（cache/tmp）；/uploads/begin 等依赖它（缺省用进程内默认落点）。 */
  uploadSessions?: UploadSessions;
  /** 阻塞问答跟踪器（AskUserQuestion / 计划与权限确认）；/messaging/questions 与 /sessions/:id/answer 依赖它。 */
  questionTracker?: QuestionTracker;
  /** 会话输出产物索引（转录派生文档产物列表/详情/预览）；/sessions/:id/artifacts 依赖它。 */
  sessionArtifacts?: import('./session-artifacts.js').SessionArtifactsService;
  /** 文件面活动/会话探测事实缓存（cache/ 可弃档）。 */
  activityFactsCache?: ActivityFactsCache;
  /** 会话活动账（子 agent/后台 shell/任务清单/crons/workflows/messages 的事件面）；/sessions/:id/activity 合账依赖它。 */
  activityTracker?: Pick<
    ActivityTracker,
    'agentsOf' | 'shellsOf' | 'monitorsOf' | 'cronsOf' | 'workflowsOf' | 'messagesOf' | 'messageThreadsOf' | 'ensureWorkflowAliases' | 'reconcileShells'
  >;
  /** 旁路会话历史（claude = /btw）：问句只有 weave 自己发过才知道，故得自己记；
   *  `/sessions/:id/side-question(s)` 与删会话级联依赖它。 */
  sideQuestions?: SideQuestionDeps;
  /** 空闲订阅存储（批 2）；POST/DELETE /sessions/:id/watch 与 GET /messaging/watches 依赖它。 */
  sessionWatches?: SessionWatchRepository;
  /** Web Push 订阅存储；POST /messaging/push/(un)subscribe 依赖它。 */
  pushSubscriptions?: PushSubscriptionRepository;
  /** widget 会话级数据存储（SEP-1865 state 读写）；/sessions/:id/widgets/state 依赖它。 */
  widgetStates?: import('../repositories/widget-states.js').WidgetStateRepository;
  /** Web Push 发送器（提醒第三条腿）；GET /messaging/push/key 依赖它。 */
  pushNotifier?: Pick<PushNotifier, 'publicKey'>;
  /** 外发提醒通道（企微/飞书/钉钉群机器人、飞书/钉钉应用、邮件）；/notify/* 依赖它。 */
  notifyChannels?: NotifyChannelRepository;
  /** 会话只读分享存储；/shares 与 /share/:id/* 依赖它。 */
  sessionShares?: import('../repositories/session-shares.js').SessionShareRepository;
  /** 弹幕/观看数变更时推 dashboard 刷新（SSE invalidate）。 */
  invalidate?: (key: string) => void;
  /** 通道测试发送（测试注入）；缺省 hooks/notify-channels 的 sendToChannel。 */
  notifySend?: typeof sendToChannel;
  /** 通用发送执行端（测试注入）；缺省 sendChannelContent。 */
  notifySendContent?: typeof sendChannelContent;
  /** 通用邮件发送（测试注入）；缺省 hooks/notify-channels 的 sendEmailDirect。 */
  notifyEmailSend?: typeof sendEmailDirect;
  /** 空闲订阅引擎（批 2）；创建即空闲段的 fire 依赖它。 */
  watchEngine?: Pick<WatchEngine, 'created'>;
  /** 跨会话编排定义存储；/messaging/orchestrations 依赖它。 */
  orchestrations?: OrchestrationRepository;
  /** 编排运行日志（统一视图 + 保留清理）；/messaging/orchestration-runs 依赖它。 */
  orchestrationRuns?: OrchestrationRunRepository;
  /** 编排引擎；触发 / 取消 / webhook 入口依赖它。 */
  orchestrationEngine?: Pick<OrchestrationEngine, 'start' | 'cancel'>;
  /** 条件边判断链（决策模型优先 + fork 回落）；/decision/status 与 /decision/judge 依赖它。 */
  conditionJudge?: import('../hooks/decision-kernel.js').ConditionJudge;
  decisionModel?: import('../hooks/decision-kernel.js').DecisionModelTier;
  /** 会话扩展点绑定存储；/extensions/bindings 与删会话/归档级联依赖它。 */
  extensionBindings?: import('../repositories/extension-bindings.js').ExtensionBindingRepository;
  /** 联邦 peer 注册表（E3）；/federation/* 依赖它，缺省 503。 */
  peers?: import('../repositories/peers.js').PeerRepository;
  /** per-peer token 落盘目录（<local>/peer-tokens）；缺省 = 不落 token 文件。 */
  peerTokensDir?: string;
  /** 本机服务器叶子证书 PEM（pairing 要约带指纹 / TOFU 对齐用）；缺省 = pairing 503。 */
  ownCertPem?: string;
  /** 本机信任锚 CA 证书 PEM（`/cert` 下载、MCP 回环客户端校验用）。 */
  ownCaPem?: string;
  /** 本机可读机器名（pairing 交换回对端）。 */
  ownHostname?: string;
  /** 本机证书指纹（SHA-256 hex；pairing 要约回给 web 展示）。 */
  ownFingerprint?: string;
  /** 会话扩展点执行日志；/extensions/executions 与级联清理依赖它。 */
  extensionExecutions?: import('../repositories/extension-bindings.js').ExtensionExecutionRepository;
  /** 会话扩展点引擎；绑定 CRUD 后 reload 依赖它（缺省 = 绑定变更要重启才生效）。 */
  extensionEngine?: Pick<
    import('../hooks/extension-engine.js').ExtensionEngine,
    'reload' | 'dryRun' | 'fireFromWebhook'
  >;
  /** 插件管理面；GET /hooks/plugins 与 toggle 依赖它（loader 异步就绪前返回空表）。 */
  hookPlugins?: PluginManager;
  /** D3 插件全局开关行；GET /hooks/plugins?projectId= 的 effective 回落源。 */
  pluginStates?: PluginStateRepository;
  /** hook 注入计划镜像（规则/标题变更后重写 mirror 文件，缺省不同步 = 无注入）。 */
  hookMirror?: Pick<MirrorWriter, 'syncProject' | 'syncAll'>;
  /** hook 文件管道根（归档路由焚毁 inbox/mirror/outbox 用；缺省 hooksRoot()，测试注入临时根）。 */
  hooksDir?: string;
  /** 会话 worktree 的 git 调用缝（测试注入）；缺省 defaultWorktreeGitExec（真 git）。 */
  worktreeGitExec?: WorktreeGitExec;
  /** 批 10 工具包服务；/projects/:id/toolkit 依赖它。 */
  toolkit?: ToolkitService;
  /** 插件面解析器（market 路由全域的 surface 取用缝）；缺省经 registry 按名取，测试注入 fake 面。 */
  pluginSurfaceOf?: (harness: Harness) => PluginSurface;
  /** 插件安装面（plugins/uninstall 依赖它）；缺省经 registry 取 Claude 面，测试注入 fake exec。 */
  pluginSurface?: PluginSurface;
  /** dashboard 平面认证（见 auth.ts）。缺省不装 = 开放（存量测试口径），生产由 start/dev-entry 装配。 */
  auth?: AuthService;
  /** Architecture analysis service; optional so unrelated tests can omit it. */
  architecture?: import('./architecture/service.js').ArchitectureService;
  /** AI key 文件路径（测试注入）；缺省 `<local>/ai.json`（见 daemon/ai-config.ts）。 */
  aiKeyPath?: string;
  /** Decision-model key file override (tests); default `<local>/decision.json`. */
  decisionKeyPath?: string;
  // ---- RPG 域（RPG-1，整体可启停：不挂 = /rpg/* 恒 503，缺省不装零开销）----
  /** 角色域仓储（rpg_roles 表）；缺省不挂 = RPG 关。 */
  rpgRoles?: import('../rpg/roles.js').RpgRoleRepository;
  /** 成长记录仓储（rpg_growth 表）；缺省由路由自建（同库连接）。 */
  rpgGrowth?: import('../rpg/roles.js').RpgGrowthRepository;
  /** 技巧评分仓储（rpg_scores 表）；缺省由路由自建（同库连接）。 */
  rpgScores?: import('../rpg/roles.js').RpgScoreRepository;
  /** 六维快照仓储（rpg_hexagram 表）；缺省由路由自建（同库连接）。 */
  rpgHexagram?: import('../rpg/roles.js').RpgHexagramRepository;
  /** 成就解锁事实（rpg_achievements 表，RPG-3）；缺省由路由自建（同库连接）。 */
  rpgAchievements?: import('../rpg/progress-store.js').RpgAchievementRepository;
  /** XP 曲线快照（rpg_xp 表，RPG-3）；缺省由路由自建（同库连接）。 */
  rpgXp?: import('../rpg/progress-store.js').RpgXpRepository;
  /** 角色仓库根覆盖（settings rpg.rolesRoot 的注入缝；缺省 `<data>/rpg/roles/`）。 */
  rpgRolesRoot?: string;
  /** 超级代理仓根覆盖（测试注入；缺省 `<data>/superagent/weave/`——不随 rpgRolesRoot 漂）。 */
  superagentRoot?: string;
  /** 全局手法库根覆盖（测试注入；缺省 `<data>/rpg/handbook/`）。 */
  rpgHandbookRoot?: string;
  /** 晋升第②档（内建仓库）的根覆盖（测试注入；缺省 `<data>/market/weave/`）。 */
  rpgBuiltinRoot?: string;
  /** 跨机邀请存储（rpg_invitations 表，F2）；缺省不挂 = /federation/invitations 503。 */
  rpgInvitations?: import('../rpg/invitations.js').RpgInvitationRepository;
  /** 邀请选角的决策内核（A3 内核 evaluate 档；缺省不挂 = 选角 503，前端回落手选）。 */
  rpgCastKernel?: import('../hooks/decision-kernel.js').DecisionKernel;
  /** 仪表盘速率快照（GET /dashboard 一次性读；ingest 侧累加，缺省 = 503）。 */
  dashboardRate?: { record(): void } & {
    readonly isSeeded: boolean;
    readonly totals: { events: number; today: number };
    recentBuckets(steps: number, now?: number): Array<{ at: string; n: number }>;
    seed(series: readonly { at: string; n: number }[]): void;
    seedTotals(events: number, today: number): void;
  };
  /** 每日自动备份引擎（GET/POST /backup/*）；缺省不挂 = 503（CLI/旧装配）。 */
  backupEngine?: import('./backup.js').BackupEngine;
  /** 项目迁移引擎（POST /projects/:id/move 等）；缺省不挂 = 503。 */
  moveEngine?: import('./move.js').MoveEngine;
  /** 未建档实例解析（懒建档宿主占位会话，sessionId = instanceId）：读端点的
   *  会话归属闸与投递器 send() 共用同一工厂——生产由 start/dev-entry 装配
   *  （活实例即会话，projectId/harness 从实例账取）；缺省 = 无占位会话。 */
  unboundInstanceOf?: (sessionId: string) => { projectId: number; harness: Harness } | null;
  /** 每会话跨项目元信息（超级代理宿主会话）；缺省 = 相关接口 503。 */
  sessionContexts?: import('./session-context.js').SessionProjectContextService;
}

