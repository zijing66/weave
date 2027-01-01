import os from 'node:os';
import path from 'node:path';
import { openDatabase } from '../db/db.js';
import { AgentInstanceRepository } from '../repositories/agent-instances.js';
import { SessionShareRepository } from '../repositories/session-shares.js';
import { RuntimeSupervisor } from '../runtime/supervisor.js';
import { TerminalGateway } from '../runtime/terminal/session-gateway.js';
import { shareAccessVerifierOf } from './server.js';
import { attachDaemonWebSockets } from './ws-router.js';
import { mergedTerminalChannel } from '../runtime/terminal-channel.js';
import { applyPendingRestore } from './backup.js';
import { ProjectRepository } from '../repositories/projects.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { LibraryRepository } from '../repositories/libraries.js';
import { HookRuleRepository } from '../repositories/hook-rules.js';
import { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import { PluginStateRepository } from '../repositories/plugin-states.js';
import { SessionRepository } from '../repositories/sessions.js';
import { createRuntimeRegistry, onInitProbePersisted, probeInit, seedInitProbe } from '@weavecode/harness';
import { isHarness } from '@weavecode/core';
import { narrationSurfaceFor, recapSurfaceFor } from '../surfaces.js';
import { createDaemonRefreshers } from './boot-refreshers.js';
import { createDaemonEngines } from './boot-engines.js';
import { createBackgroundBoot } from './boot-background.js';
import { warmHarnessVersions } from './project-harnesses.js';
import { HookRuleRegistry } from '../hooks/registry.js';
import { HookDispatcher } from '../hooks/dispatcher.js';
import { HookEventBus } from '../hooks/bus.js';
import { ResumeRunner } from '../hooks/resume-runner.js';
import { HeadlessRunner } from '../hooks/headless-runner.js';
import { MessageDeliverer } from '../hooks/message-deliverer.js';
import { readPeerToken } from './peer-tokens.js';
import { tokenFileOf } from '../repositories/peers.js';
import { startPromptFlusher } from '../hooks/prompt-flusher.js';
import { SessionWatchRepository } from '../repositories/session-watches.js';
import { PushSubscriptionRepository } from '../repositories/push-subscriptions.js';
import { UploadRepository } from '../repositories/uploads.js';
import { WidgetStateRepository } from '../repositories/widget-states.js';
import { PushNotifier } from '../hooks/push-notify.js';
import { NotifyFanout } from '../hooks/notify-fanout.js';
import { NotifyChannelRepository } from '../repositories/notify-channels.js';
import { OrchestrationRepository, OrchestrationRunRepository } from '../repositories/orchestrations.js';
import {
  RpgGrowthRepository,
  RpgHexagramRepository,
  RpgRoleRepository,
  RpgScoreRepository,
} from '../rpg/roles.js';
import { RpgAchievementRepository, RpgXpRepository } from '../rpg/progress-store.js';
import { RpgInvitationRepository } from '../rpg/invitations.js';
import { WatchEngine } from '../hooks/watch-engine.js';
import { type PluginHost, type PluginManager, type WeavePluginLoader } from '../hooks/plugin-loader.js';
import { ToolkitService } from '../hooks/toolkit.js';
import { WatchService } from '../watch/watch-service.js';
import { FingerprintCache } from '../install/fingerprint.js';
import { weaveRequestHandler } from './server.js';
import { createDaemonShutdown } from './boot-shutdown.js';
import { buildServerDeps } from './boot-server-deps.js';
import { createDaemonBackupEngines } from './boot-backup.js';
import { createDaemonTrackers } from './boot-trackers.js';
import { composeExtraCaBundle, createDaemonServer, ensureDaemonCert, installCertTrust } from './tls.js';
import { DataBus } from './data-bus.js';
import {
  SessionProbe,
  dbEffortModeResolver,
  dbModelFactResolver,
  dbTranscriptPathResolver,
} from './session-probe.js';
import { TranscriptStoreService } from './transcript-store.js';
import { SessionArtifactsService } from './session-artifacts.js';
import { NarrationWatcher } from './narration-watcher.js';
import { combinedLivenessOf, setLiveInstanceSource } from './liveness.js';
import { promptTerminalChannel } from './opener.js';
import { DEFAULT_BIND_HOST } from './port.js';
import { writeDaemonState, type DaemonState } from './state.js';
import { ensureDataLayout } from '../db/layout.js';
import { reapOrphanSidecars } from '../runtime/screen/desktop-capture.js';
import { pruneFileIndexes } from './project-files.js';
import { pruneInstallTmp } from '../hooks/plugin-installer.js';
import { readDaemonSettingsSync, setDaemonSettingsDb } from './settings.js';
import { syncProcessInjectConfig } from './process-inject.js';
import { AuthService } from './dashboard-auth.js';
import { startShutdownSentinel } from './shutdown-sentinel.js';
import { resolveStaticDir } from './static.js';
import { openPetWindow } from './pet-window.js';
import { seedBuiltinPets } from './pet-seed.js';
import { PeerRepository } from '../repositories/peers.js';
import { getPeerTokensDir, getCertsDir, getInitProbeLedgerPath, getFingerprintIndexPath, getDbPath, getFileFactsCachePath, getSystemLogsDir } from '../db/paths.js';
import { SystemLogStore } from './system-log.js';
import { dbReadWorkersEnabled, startDbReadWorker } from '../db/read-worker.js';
import { SessionProjectContextService } from './session-context.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';
import { startMdnsAdvertiser, type MdnsAdvertiser } from './mdns-advertiser.js';
import { certFingerprint } from './federation.js';
import { startFederationHeartbeat, type FederationHeartbeat } from './federation-heartbeat.js';
import { ArchitectureService } from './architecture/service.js';
import { FileFactsCache } from './file-facts-cache.js';
import { createBootTree } from './boot-tree.js';

/** 启动装配入口参数（生产 start.ts 与开发 dev-entry.ts 共用同一份装配）。 */
export interface BootDaemonOptions {
  /** 日志前缀：`weave`（生产）/ `dev`（开发）。 */
  logPrefix: string;
  /** 端口解析（生产读 daemon state；开发探测端口并写初始 state）。 */
  resolvePort: () => Promise<{ port: number; state: DaemonState }>;
  /** 是否启动自动同步调度器（生产跑，开发不跑）。 */
  syncScheduler?: boolean;
  /** 信号 → 是否一并收掉 Runtime Host（开发的热重载 SIGTERM 不杀）。 */
  killHostOnSignal?: (signal: 'SIGTERM' | 'SIGINT' | 'sentinel') => boolean;
  /** listen 成功后的入口钩子（生产开机自启对账；开发打日志）。 */
  onListening?: (ctx: { port: number; bindHost: string; auth: AuthService; staticDir: string | undefined }) => void;
}

/**
 * daemon 启动装配（start.ts 生产入口 / dev-entry.ts 开发入口共用）。端口由
 * 入口解析传入；监听前完成全部子系统装配，listen 成功后写 daemon state。
 */
export async function bootDaemon(opts: BootDaemonOptions): Promise<void> {
  const tag = opts.logPrefix;
  const tree = createBootTree(tag === 'dev' ? 'weave' : tag);
  const prepare = tree.scope('prepare', '启动前准备');
  // 三档目录搬迁（data/ local/ cache/）必须先于读状态与开库：库文件自己也在搬。
  const layoutMark = prepare.section('ensureDataLayout', '数据目录布局');
  ensureDataLayout();
  layoutMark.end();
  // 上一轮 daemon 硬死留下的采集 sidecar：补杀（stdin EOF 自退之外的兜底）。
  const orphanMark = prepare.section('reapOrphanSidecars', '清理遗留采集进程');
  reapOrphanSidecars();
  orphanMark.end();
  // 待还原单（设置页备份还原约下的）：开库前吞掉——换上包里的库再开。
  try {
    if (prepare.measure('applyPendingRestore', '应用待还原备份', () => applyPendingRestore())) {
      console.log(`[${tag}] backup restore applied`);
    }
  } catch (e) {
    console.error(`[${tag}] backup restore failed:`, e);
  }
  const { port, state } = await prepare.node('resolvePort', '解析监听端口', () => opts.resolvePort());
  const dbMark = prepare.section('openDatabase', '打开数据库');
  const db = openDatabase();
  dbMark.end();
  const settingsMark = prepare.section('settings', '加载设置与进程注入');
  setDaemonSettingsDb(db); // 配置统一落库：settings 表直连本库（测试可注入覆盖）
  syncProcessInjectConfig();
  const bindHost = readDaemonSettingsSync().server?.bindHost ?? DEFAULT_BIND_HOST;
  settingsMark.end();
  // 单端口 HTTPS（2026-11-23 裁决）：证书是监听的前提，缺失/过期/IP 变了会重签。
  const certMark = prepare.section('ensureDaemonCert', '校验证书');
  const { cert: ownCertPem, ca: ownCaPem } = await ensureDaemonCert();
  certMark.end();
  // 本机用户级受信任根（跨平台）：信任锚是 CA 证书，同证书只装一次（指纹标记），失败不拦启动。
  const caPath = path.join(getCertsDir(), 'ca.crt');
  void installCertTrust(caPath);
  // Node 系子进程（agent 的 MCP http 客户端）默认不读 OS 信任库：把它注进本进程 env，
  // 拉起的会话继承。用户可能已设 NODE_EXTRA_CA_CERTS（公司 CA 包）——不能覆盖，并成组合包。
  // codex（rustls）不走这条，见 §12 待办。
  process.env.NODE_EXTRA_CA_CERTS = composeExtraCaBundle(caPath, process.env.NODE_EXTRA_CA_CERTS);
  // dashboard 认证（监听放开的配套）：口令材料落 <dataDir>/auth.json。首启生成的
  // 初始密码已写入 initial-password 标记文件——本进程 detached/stdio:ignore 启动，
  // 打印必丢，领取通道是 CLI（`weave dashboard`/`weave chpass` 读标记并显示一次）。
  const authMark = prepare.section('auth', '初始化 dashboard 认证');
  const auth = new AuthService();
  authMark.end();
  if (auth.initialPassword) {
    console.log(`[${tag}] initial dashboard password: ${auth.initialPassword}`);
  }
  const projectsMark = prepare.section('projects', '项目仓储与缓存清理');
  const projects = new ProjectRepository(db);
  const sessionContexts = new SessionProjectContextService(db, { projects });
  try {
    const reconciled = sessionContexts.reconcile();
    if (reconciled.written > 0 || reconciled.removed > 0) {
      console.log(`[${tag}] session context reconciled: ${reconciled.written} written, ${reconciled.removed} removed`);
    }
  } catch (err) {
    console.error(`[${tag}] session context reconcile failed:`, err);
  }
  // 索引快照是 cache 档：已删项目的快照没人再读，启动清一次（大仓库一份按 MB 计）。
  pruneFileIndexes(projects.list().map((p) => p.id));
  // git 安装的临时目录同理：崩溃残留没人删，启动清一次。
  pruneInstallTmp();
  projectsMark.end();
  const foundationMark = prepare.section('hook-foundation', 'hook 存储与 harness 注册表');
  const hookEvents = new HookEventRepository(db);
  const libraries = new LibraryRepository(db);
  // 跨会话编排与 RPG 域仓储先建：启动生命周期（超级代理脚手架）要用。
  const orchestrations = new OrchestrationRepository(db);
  const rpgRoles = new RpgRoleRepository(db);
  // 图② 装配：registry 注册运行时驱动 → adapters 由 events 能力槽派生
  //（== 旧 [new ClaudeCodeAdapter()]），resume 规格同源注入。
  const harnesses = createRuntimeRegistry();
  warmHarnessVersions(harnesses);
  const transcriptStore = new TranscriptStoreService({ harnesses });
  const adapters = harnesses.byCapability('events').flatMap((d) => d.events ?? []);
  const hookRegistry = new HookRuleRegistry(new HookRuleRepository(db));
  const hookDispatches = new HookDispatchRepository(db);
  const hookSessions = new SessionRepository(db);
  const hookBus = new HookEventBus();
  const systemLogs = new SystemLogStore({ dir: getSystemLogsDir(), bus: hookBus });
  foundationMark.end();
  const pluginMark = prepare.section('plugin-host', '插件宿主与事件分发器');
  // 插件 SPI 加载是异步的，dispatcher 先持有一个 holder；加载完成后接管查询并开启热重载。
  const pluginHostHolder: PluginHost = {
    getHandler: () => undefined,
    getConfig: () => ({}),
  };
  let pluginLoaderRef: WeavePluginLoader | undefined;
  const pluginManager: PluginManager = {
    list: () => pluginLoaderRef?.list() ?? [],
    setPluginEnabled: (id, enabled) => pluginLoaderRef?.setPluginEnabled(id, enabled) ?? false,
    reloadAll: async () => {
      await pluginLoaderRef?.reloadAll();
    },
    // 手动重新扫描（dashboard 按钮）：重登记根 → 重扫 → watcher 重挂（见 rescanRoots）。
    rescan: async () => {
      await pluginLoaderRef?.rescanRoots(projects.list(), libraries);
    },
  };
  // 批 10 工具包服务（扫描/开关）；states 与 loader 同库同表。
  const toolkit = new ToolkitService({
    projects,
    states: new PluginStateRepository(db),
    plugins: pluginManager,
    libraries,
  });
  // classify handler 的无头判定器：edgeExtract 在引擎段才装配，用引用占位。
  const classifyRef: {
    run: ((input: { sessionId: string; prompt: string }) => Promise<string | null>) | null;
  } = { run: null };
  const hookDispatcher = new HookDispatcher({
    registry: hookRegistry,
    dispatches: hookDispatches,
    bus: hookBus,
    projects,
    sessions: hookSessions,
    plugins: pluginHostHolder,
    pluginStates: new PluginStateRepository(db),
    classify: (input) => (classifyRef.run ? classifyRef.run(input) : Promise.resolve(null)),
    sessionTitleOf: async (sessionId) => {
      const src = hookEvents.listBySession(sessionId, 1).at(-1)?.source;
      return isHarness(src) ? (harnesses.get(src)?.titles?.sessionTitleOf(sessionId) ?? null) : null;
    },
    titleSourceOf: async (sessionId) => {
      const src = hookEvents.listBySession(sessionId, 1).at(-1)?.source;
      return isHarness(src) ? (harnesses.get(src)?.titles?.titleSourceOf?.(sessionId) ?? null) : null;
    },
  });
  pluginMark.end();
  const runtimeMark = prepare.section('runtime-deliverer', 'Runtime 监督者与消息投递器');
  // session-orchestration 批 1：dispatch 域（ResumeRunner）与 message 域
  // （MessageDeliverer）共享同一无头执行核 = 同会话并发闸跨域生效。
  const headlessRunner = new HeadlessRunner();
  // Agent Runtime（B1）：supervisor 懒连——Host 起不来/不在不拦 daemon（层②
  // headless 通道只是缺席，外部终端通道照常）。对账 fire-and-forget（异步）。
  const agentInstances = new AgentInstanceRepository(db);
  setLiveInstanceSource(() =>
    agentInstances
      .listHeadless()
      .filter((i) => i.harnessSessionId && (i.status === 'running' || i.status === 'starting'))
      .map((i) => i.harnessSessionId!),
  );
  const sessionShares = new SessionShareRepository(db);
  const runtimeSup = new RuntimeSupervisor(agentInstances);
  // B3：终端流 Gateway——订阅 Host 事件流，/terminals/ws 的广播/重放/Lease 面。
  const terminalGateway = new TerminalGateway(runtimeSup);
  terminalGateway.start();
  const hookRunner = new ResumeRunner({
    dispatches: hookDispatches,
    sessions: hookSessions,
    projects,
    bus: hookBus,
    headless: headlessRunner,
  });
  // 消息域（消息域重塑）：纯递送管道——无 DB 依赖，pending 落 promptbox 文件、
  // 在途/终态在内存注册表；隐藏冲洗器周期试递（与 ingest 即时冲洗双触发）。
  // prompt 层② 终端兜底随 settings 取后端（preset 运行期可改，可用性由后端诚实声明）。
  // 联邦 peer 注册表（E3）：本批只做发现/注册表/pairing 数据面；call 转发是 F1 的门。
  const peers = new PeerRepository(db);
  const messageDeliverer = new MessageDeliverer({
    sessions: hookSessions,
    projects,
    hookEvents,
    bus: hookBus,
    headless: headlessRunner,
    // 层② 合并通道（B1）：headless 实例优先（stdin 直投），回落外部终端。
    terminal: mergedTerminalChannel(
      promptTerminalChannel(() => readDaemonSettingsSync().terminal),
      agentInstances,
      runtimeSup,
      terminalGateway,
    ),
    // 模态框在场时层② 不盲注（tracker 在下面构造，闭包惰性取）。
    blockedByQuestion: (sessionId) => questionTracker.get(sessionId) != null,
    // effort 确认框判据（缓存热窗 + 档位变化）：转录尾读，零子进程。
    lastAssistantOutput: (sessionId) => sessionProbe.lastAssistantOutput(sessionId),
    currentEffort: (sessionId) => sessionProbe.currentEffort(sessionId),
    // 判活图（claude 注册表 + codex 锁探针缓存）：判死落定/诊断全消费它。
    livenessOf: combinedLivenessOf,
    // 读屏通道的回答落库（codex = /side；repo 在下面构造，闭包惰性取）。
    sideAnswerStore: {
      answerById: (sessionId, question, answer) => {
        sideQuestions.answerById(sessionId, question, answer);
      },
    },
    // 回退点列表从转录生成（探针在下面构造，闭包惰性取）。
    transcriptPathOf: (sessionId) => sessionProbe.transcriptPathOf(sessionId),
    // 联邦跨机分流（F1，闭包惰性取——peers 在下面构造）：peer 目标 → 按名查
    // peer 表 + 本机签发侧 token（readPeerToken 读的是「对端签给我们」的文件，
    // 同一文件两用：对端打我们用 token 字段，我们打对端也用它——pairing 交换
    // 后两端各持同一份）。
    peerRoute: (peerName) => {
      const tokenDir = getPeerTokensDir();
      const row = peers.list().find((p) => p.name === peerName && p.enabled);
      if (!row || row.port <= 0) return null;
      const token = readPeerToken(tokenDir, row.id, tokenFileOf)?.token;
      if (!token) return null;
      return { peerId: row.id, host: row.host, port: row.port, fingerprint: row.fingerprint, token };
    },
    // 未建档实例（占位会话，sessionId = instanceId）：活 headless 实例即会话，
    // harness/projectId 从实例账取（消息域三道闸按库行查全会落空）。
    unboundInstanceOf: (sessionId) => {
      const inst = agentInstances.get(sessionId);
      if (!inst || inst.harnessSessionId) return null;
      if (inst.status !== 'running' && inst.status !== 'starting') return null;
      if (!isHarness(inst.harness)) return null;
      return { projectId: inst.projectId, harness: inst.harness };
    },
  });
  startPromptFlusher(messageDeliverer);
  runtimeMark.end();
  const sessionReposMark = prepare.section('session-repos', '会话/提醒/RPG 仓储');
  // session-orchestration 批 2：空闲订阅引擎（ingest 即时 fire + sweeper 补射）
  const sessionWatches = new SessionWatchRepository(db);
  const watchEngine = new WatchEngine({
    watches: sessionWatches,
    deliverer: messageDeliverer,
    sessions: hookSessions,
    bus: hookBus,
    livenessOf: combinedLivenessOf,
  });
  // Web Push 发送器（提醒第三条腿）：dashboard 订阅 fire 时向全部浏览器订阅
  // 推送——页面关着本地通知路径全死，只有厂商推送服务能唤起 SW。
  const pushSubscriptions = new PushSubscriptionRepository(db);
  const uploads = new UploadRepository(db);
  const widgetStates = new WidgetStateRepository(db);
  const pushNotifier = new PushNotifier({
    subscriptions: pushSubscriptions,
    sessions: hookSessions,
    bus: hookBus,
  });
  // 外发提醒通道（企微/飞书/钉钉/邮件/微信转发）：与 Web Push 同一份载荷，
  // 设置页登记的启用通道全收（逐通道失败隔离，绝不抛进 ingest）。
  const notifyChannels = new NotifyChannelRepository(db);
  new NotifyFanout({
    channels: notifyChannels,
    bus: hookBus,
    labelOf: (sessionId) => hookSessions.getBySessionId(sessionId)?.title ?? sessionId.slice(0, 8),
    sessions: hookSessions,
    projects,
  });
  // 跨会话编排：定义 + 运行日志（统一视图），引擎的权威态在内存、日志落行。
  const orchestrationRuns = new OrchestrationRunRepository(db);
  // RPG 域（RPG-1）：角色/成长两行挂上即「已装」——/rpg/* 通，缺省随 daemon 开。
  const rpgGrowth = new RpgGrowthRepository(db);
  const rpgScores = new RpgScoreRepository(db);
  const rpgHexagram = new RpgHexagramRepository(db);
  const rpgAchievements = new RpgAchievementRepository(db);
  const rpgXp = new RpgXpRepository(db);
  // 跨机角色邀请（F2）：对端 call rpg.invite 只落待确认记录（HITL），接受/拒绝手动。
  const rpgInvitations = new RpgInvitationRepository(db);
  sessionReposMark.end();
  const probeMark = prepare.section('session-probe', '会话探针与旁白监视器');
  // 会话转录探测（中断态）：hook 事件旁路带上转录路径 → 只留内存，按需读尾部。
  const effortModeOf = dbEffortModeResolver(hookEvents);
  const activityFactsCache = new FileFactsCache(getFileFactsCachePath());
  const sessionProbe = new SessionProbe(
    dbTranscriptPathResolver(hookEvents),
    // 换模型闩只在内存，重启即清零——回读库里这条会话最近一条落定事件补回来。
    dbModelFactResolver(hookEvents, (sessionId) => hookSessions.getBySessionId(sessionId)?.harness ?? null),
    // 档位/模式的事件账同样只在内存，重启后回读库里最近一条带值的事件补回（一次查询两值）。
    (sessionId) => effortModeOf(sessionId).effort,
    (sessionId) => effortModeOf(sessionId).mode,
    (sessionId) => hookSessions.livenessRowOf(sessionId)?.harness ?? null,
    activityFactsCache,
  );
  // 启动后台预热转录事实（分块让出事件循环）：首屏 GET /sessions 不用逐会话现读尾窗。
  // 旁白增量监视：hook 事件 = 「转录刚被写过」的信号，字节游标增量读、新段广播
  // narration.updated 帧（web 增量 append，不重拉不轮询）。harness 归属走
  // livenessRowOf（getBySessionId 的行没有 harness——那是计算字段，直接取恒 undefined）。
  const narrationWatcher = new NarrationWatcher(
    hookBus,
    (harness) => (isHarness(harness) ? narrationSurfaceFor(harness) : null),
    (sessionId) => sessionProbe.transcriptPathOf(sessionId),
    (sessionId) => hookSessions.livenessRowOf(sessionId)?.harness ?? null,
    (harness) => (isHarness(harness) ? recapSurfaceFor(harness) : null),
  );
  probeMark.end();
  const initProbeMark = prepare.section('init-probe', '内置 skill 探针账回灌');
  // claude 命令面的内置 skill 探针：落盘账回灌（重启后首拍免 9s 重探），空账
  // 后台探一次。探到新账经 persist 口落盘——cache 档账面，丢了回落快照清单。
  {
    const probeLedgerPath = getInitProbeLedgerPath();
    onInitProbePersisted((probe) => writeJsonLedger(probeLedgerPath, probe));
    const seeded = readJsonLedger<{ slashCommands?: unknown; terminalSlashCommands?: unknown }>(probeLedgerPath);
    const rows = seeded?.slashCommands;
    if (Array.isArray(rows) && rows.length > 0) {
      seedInitProbe({
        slashCommands: rows.filter((v): v is string => typeof v === 'string'),
        terminalSlashCommands: Array.isArray(seeded?.terminalSlashCommands)
          ? seeded!.terminalSlashCommands.filter((v): v is string => typeof v === 'string')
          : [],
      });
    } else {
      void probeInit();
    }
  }
  initProbeMark.end();
  const trackersMark = prepare.section('trackers', '问答/活动跟踪器装配');
  // 阻塞触发源（herdr agent-wait 参考）：编排引擎在下方才建，这里先留引用占位
  // （与 classifyRef 同手法），引擎就位后接管——会话挂起等人时触发 onBlocked 节点。
  const questionBlockedRef: {
    notify:
      | ((input: { sessionId: string; kind: 'question' | 'permission' | 'switch'; text: string }) => void)
      | null;
  } = { notify: null };
  // 数据变更帧总线：SSE 的载荷推送源（各隐藏刷新器共用一条）。必须先于
  // questionTracker——它的 onChange 回调在 seedFromDb 那一拍就会 emit（v0.1.14~16
  // 顺序倒置，重放窗里有待答面事件的机器 daemon 启动即崩：Cannot access before initialization）。
  const dataBus = new DataBus();
  const architecture = new ArchitectureService({
    projects,
    dataBus,
    hookBus,
    canAutoIndex: () => backgroundBoot?.isSettled() === true,
  });
  const dbReadWorker =
    dbReadWorkersEnabled() && getDbPath() !== ':memory:'
      ? (() => {
          try {
            return startDbReadWorker(getDbPath());
          } catch {
            return null;
          }
        })()
      : null;
  const {
    questionTracker,
    activityTracker,
    seedGate,
    sideQuestions,
    dashboardRate,
    dashboardPusher,
    sideQuestionDeps,
  } = createDaemonTrackers({
    db,
    hookSessions,
    hookEvents,
    hookBus,
    dataBus,
    projects,
    sessionProbe,
    messageDeliverer,
    questionBlockedRef,
    recentBySessions: (ids, limit) =>
      dbReadWorker ? dbReadWorker.recentBySessions(ids, limit) : hookEvents.recentBySessions(ids, limit),
  });
  trackersMark.end();
  const watchMark = prepare.section('watch', '项目监听与刷新器装配');
  const watch = new WatchService(projects);
  watch.start();
  // 更新检测的目录指纹：持久化 manifest（跨重启复用）+ 独立 worker（同步 fs，
  // 大技能树不占主线程/libuv 池）+ 短暂 fresh 窗（watcher 事件即时失效）。
  const fingerprintCache = new FingerprintCache({
    storePath: getFingerprintIndexPath(),
    worker: true,
    freshMs: 2000,
    onScan: (root, stats) => {
      if (stats.durationMs >= 1000 || stats.hashed >= 100) {
        console.log(
          `[${tag}] fingerprint scan ${root}: ${stats.files} files, ${stats.hashed} hashed, ${stats.reused} reused, ${stats.durationMs}ms`,
        );
      }
    },
  });
  const unsubscribeFingerprint = watch.subscribe((e) => fingerprintCache.invalidatePath(e.absPath));
  const {
    updatesRefresher,
    syncScheduler,
    terminalRefresher,
    previewRefresher,
    metricsSampler,
    livenessRefresher,
    webInstanceRefresher,
    agentInstancesSnapshotOf,
    launchLiveSnapshotOf,
    interruptRefresher,
    effortRefresher,
    inflightRefresher,
    launchLiveRefresher,
  } = createDaemonRefreshers({
    projects,
    libraries,
    fingerprintCache,
    dataBus,
    hookBus,
    agentInstances,
    runtimeSup,
    messageDeliverer,
    hookSessions,
    hookDispatches,
    dbReads: dbReadWorker ?? undefined,
    sessionProbe,
    questionTracker,
    activityTracker,
    pluginManager,
    syncSchedulerEnabled: opts.syncScheduler !== false,
  });
  watchMark.end();
  const sessionArtifacts = new SessionArtifactsService({
    db,
    events: hookEvents,
    projects,
    sessions: hookSessions,
    transcriptPathOf: (sessionId) => sessionProbe.transcriptPathOf(sessionId),
    onChanged: (sessionId) => dataBus.emit({ key: 'sessionArtifacts', payload: { sessionId } }),
  });
  const {
    conditionJudge,
    decisionModel,
    ensureOpen,
    orchestrationEngine,
    extensionBindings,
    extensionExecutions,
    rpgCastKernel,
    extensionEngine,
    periodics,
    worktreeMergeViaLadder,
    hookPipeline,
    startBackgroundSweepers,
  } = createDaemonEngines({
    db,
    dbReads: dbReadWorker ?? undefined,
    tree: prepare,
    projects,
    hookEvents,
    hookSessions,
    hookRegistry,
    hookDispatcher,
    hookDispatches,
    harnesses,
    hookBus,
    dataBus,
    headlessRunner,
    messageDeliverer,
    questionTracker,
    activityTracker,
    activityFactsCache,
    sessionArtifacts,
    sideQuestions,
    sideQuestionDeps,
    dashboardRate,
    systemLogs,
    sessionWatches,
    uploads,
    watchEngine,
    sessionProbe,
    transcriptStore,
    agentInstances,
    runtimeSup,
    terminalGateway,
    terminalRefresher,
    orchestrations,
    orchestrationRuns,
    rpgRoles,
    notifyChannels,
    classifyRef,
    questionBlockedRef,
    ingestGate: seedGate,
    architectureHookContext: (projectId) => architecture.workspaceOps.hookContextFor(projectId),
    architecture,
    sessionContexts,
  });
  const staticDir = resolveStaticDir();
  sessionContexts.onContextChanged((hostProjectId) => hookPipeline.mirror.syncProject(hostProjectId));
  // 启动后台任务：listen 只等硬前置，业务数据/扫描/预热在 listen 后按序跑，
  // 经 /health 的 boot 字段可查，完成时用 dataBus 失效帧通知前端。
  const backgroundBoot = createBackgroundBoot({
    db,
    tag,
    tree,
    projects,
    libraries,
    roles: rpgRoles,
    orchestrations,
    hookEvents,
    sessions: hookSessions,
    hookRegistry,
    hookBus,
    dataBus,
    pluginHostHolder,
    setPluginLoader: (loader) => {
      pluginLoaderRef = loader;
    },
    pluginManager,
    sessionProbe,
    narrationWatcher,
    architecture,
    startBackgroundSweepers,
  });

  const serverDepsMark = prepare.section('server-deps', '路由依赖装配');
  // 本机身份（pairing 要约 / TOFU 对齐）：证书就是主监听那份（<local>/certs）。
  const ownCert = ownCertPem;
  let mdnsAdvertiser: MdnsAdvertiser | null = null;
  let federationHeartbeat: FederationHeartbeat | null = null;
  const ownFingerprint = ownCert ? certFingerprint(ownCert) : null;
  // shutdown 定义在下方（要等各子系统都建好）：路由经这个容器拿到它
  const shutdownRef: { fn?: () => void } = {};

  const { backupEngine, moveEngine } = createDaemonBackupEngines({ db, projects, dataBus, watch });
  let beginDrain: (() => void) | null = null;
  const serverDeps = buildServerDeps({
    projects,
    port,
    watch,
    hookEvents,
    dbReads: dbReadWorker ?? undefined,
    adapters,
    harnesses,
    libraries,
    fingerprintCache,
    staticDir,
    hookRegistry,
    hookDispatches,
    hookSessions,
    hookBus,
    dataBus,
    terminalRefresher,
    previewRefresher,
    interruptRefresher,
    effortRefresher,
    livenessRefresher,
    sessionProbe,
    sessionArtifacts,
    transcriptStore,
    inflightRefresher,
    updatesRefresher,
    launchLiveSnapshotOf,
    agentInstancesSnapshotOf,
    hookDispatcher,
    hookRunner,
    messageDeliverer,
    ensureOpen,
    worktreeMergeViaLadder,
    agentInstances,
    runtimeSup,
    terminalGateway,
    uploads,
    questionTracker,
    activityTracker,
    activityFactsCache,
    sideQuestionDeps,
    sessionWatches,
    requestShutdown: () => shutdownRef.fn?.(),
    bootReadiness: backgroundBoot.bootReadiness,
    watchEngine,
    orchestrations,
    orchestrationRuns,
    orchestrationEngine,
    conditionJudge,
    decisionModel,
    extensionBindings,
    extensionExecutions,
    extensionEngine,
    peers,
    ownCert,
    ownCa: ownCaPem,
    ownFingerprint: ownFingerprint ?? undefined,
    pushSubscriptions,
    pushNotifier,
    widgetStates,
    notifyChannels,
    sessionShares,
    rpgRoles,
    rpgGrowth,
    rpgScores,
    rpgHexagram,
    rpgAchievements,
    rpgXp,
    rpgInvitations,
    rpgCastKernel,
    systemLogs,
    dashboardPusher,
    metricsSampler,
    pluginManager,
    hookPipeline,
    db,
    toolkit,
    sessionContexts,
    backupEngine,
    moveEngine,
    auth,
    architecture,
  });
  serverDepsMark.end();
  const httpsMark = prepare.section('https-server', '创建 HTTPS 服务');
  const requestHandler = weaveRequestHandler(serverDeps);
  beginDrain = requestHandler.beginDrain;
  // 唯一网络面 = 单端口 HTTPS（2026-11-23 裁决 HTTP 下线）。
  const server = await createDaemonServer(requestHandler);
  httpsMark.end();
  const wsMark = prepare.section('websockets', '挂载 WebSocket 路由');
  // WS upgrade 统一路由（终端流 + 画面流；不挂会把 WS upgrade 当普通请求回落 SPA）。
  attachDaemonWebSockets(
    server,
    serverDeps,
    terminalGateway && runtimeSup
      ? {
          auth,
          runtimeSupervisor: runtimeSup,
          agentInstances,
          shareAuth: shareAccessVerifierOf({ auth, sessionShares }),
          gateway: terminalGateway,
        }
      : undefined,
  );
  wsMark.end();
  const federationMark = prepare.section('federation', '联邦发现与心跳');
  // mTCP 发现（E3）：联邦/广播开关（settings federation）开着才播；只广播不
  // 接收执行，安全面不变（对端仍要令牌）。
  const fed = readDaemonSettingsSync().federation;
  if (fed?.discovery) {
    mdnsAdvertiser = startMdnsAdvertiser({
      httpsPort: port,
      certPem: ownCert,
      hostname: os.hostname(),
    });
  }
  // 心跳出站（F1）：联邦总闸开着才跑（关联邦 = 零网络活动，裁决红线）。
  if (fed?.enabled) {
    federationHeartbeat = startFederationHeartbeat({
      peers,
      tokenDir: getPeerTokensDir(),
    });
  }

  federationMark.end();
  const shutdownMark = prepare.section('shutdown', '停机与信号处理装配');
  const shutdown = createDaemonShutdown({
    db,
    server,
    beginDrain: () => beginDrain?.(),
    runtimeSup,
    stopPluginWatcher: () => pluginLoaderRef?.stopWatching(),
    stoppers: [
      () => terminalRefresher.stop(),
      () => previewRefresher.stop(),
      () => livenessRefresher.stop(),
      () => webInstanceRefresher.stop(),
      () => interruptRefresher.stop(),
      () => effortRefresher.stop(),
      () => launchLiveRefresher.stop(),
      () => syncScheduler?.stop(),
      () => watch.stop(),
      () => unsubscribeFingerprint(),
      () => fingerprintCache.close(),
      () => void dbReadWorker?.close(),
      () => activityFactsCache.flush(),
      () => architecture.close(),
    ],
    headlessRunner,
    periodics,
    narrationWatcher,
    dashboardPusher: { stop: () => dashboardPusher.stop() },
    metricsSampler,
    stopMdns: () => mdnsAdvertiser?.stop(),
    stopFederationHeartbeat: () => federationHeartbeat?.stop(),
    hookPipeline,
    builtinMarketWatch: backgroundBoot.builtinMarketWatch,
    transcriptStore,
  });
  const stop = (killHost: boolean): void => {
    backgroundBoot.requestShutdown();
    shutdown(killHost);
  };
  shutdownRef.fn = () => stop(true);
  const killHostOnSignal = opts.killHostOnSignal ?? (() => true);
  process.on('SIGTERM', () => stop(killHostOnSignal('SIGTERM')));
  process.on('SIGINT', () => stop(killHostOnSignal('SIGINT')));
  // 系统关机/注销：Windows 关机路径不给控制台进程送 SIGTERM——哨兵（仅消息
  // 窗口的 .NET 小进程）代收 WM_ENDSESSION，stdout 一行触发同一条 shutdown 链。
  startShutdownSentinel(() => stop(killHostOnSignal('sentinel')));

  shutdownMark.end();
  prepare.end();
  const listen = tree.scope('listen', '监听端口');
  const listening = new Promise<void>((resolveListen) => {
    server.listen(port, bindHost, () => {
      const listenMark = listen.section('listening', '接收连接');
      // Runtime Host 连接/对账放到 boot 同步装配之后：同步块会阻塞事件循环，
      // 之前 kick 的连接超时会先于 Host 应答触发，误判旧 Host 已死并把它杀掉。
      void runtimeSup
        .reconcile()
        .then((r) => {
          if (r.failed.length > 0) {
            console.log(`[${tag}] runtime reconcile: ${r.failed.length} instance(s) failed (host was down)`);
          }
        })
        .catch((err) => {
          // 首拍失败多是启动期瞬时争用（如 database is locked）——措辞别咬死 unavailable。
          console.error(`[${tag}] runtime reconcile first pass failed (${err instanceof Error ? err.message : err}) — retrying in 30s`);
          runtimeSup.scheduleRetry(); // 30s 周期自愈，连上即停
        });
      runtimeSup.scheduleReconcile(); // 60s 周期对账（事件泵只覆盖在线窗口）
      // 连接真值与转换态进 SSE（资源卡 loading 的唯一真源；刷新由 GET /runtime/host 兜）
      runtimeSup.onState((s) => hookBus.emit({ kind: 'runtime.host', ...s, at: new Date().toISOString() }));
      // Record the real pid + actual bind host now that we are listening.
      writeDaemonState({ ...state, pid: process.pid, port, host: bindHost });
      opts.onListening?.({ port, bindHost, auth, staticDir });
      // 桌面宠物窗：settings pet.enabled 开着才拉（本机回环地址，cookie 认证）。
      // 内置默认宠先播种（缺失才拷），窗与 /pets 列表才有货。
      void seedBuiltinPets().then(() => {
        openPetWindow({ baseUrl: `https://localhost:${port}`, auth });
      });
      listenMark.end();
      resolveListen();
    });
  });
  // 端口被占等 listen 失败：不挂这个就是 uncaughtException 静默死（stdio:ignore
  // 下连 stderr 都没有），CLI 那边只看到「已启动」却永远等不到 /health。
  server.on('error', (err) => {
    console.error(`[${tag}] daemon listen failed on ${bindHost}:${port}: ${err.message}`);
    throw err;
  });
  await listening;
  listen.end();
  setImmediate(() => {
    void backgroundBoot.start().then(
      () => {
        const readiness = backgroundBoot.bootReadiness().state;
        tree.finish(
          readiness === 'ready' ? 'ready' : readiness === 'degraded' ? 'degraded' : 'stopped',
          readiness === 'ready' ? '就绪' : readiness === 'degraded' ? '降级' : '已停止',
        );
      },
      (err) => {
        console.error(`[${tag}] background boot failed:`, err);
        tree.finish('degraded', '降级');
      },
    );
  });
}
