import os from 'node:os';
import path from 'node:path';
import { readdir } from 'node:fs/promises';
import { openDatabase } from '../db/db.js';
import { AgentInstanceRepository } from '../repositories/agent-instances.js';
import { SessionShareRepository } from '../repositories/session-shares.js';
import { RuntimeSupervisor } from '../runtime/supervisor.js';
import { TerminalGateway } from '../runtime/terminal/session-gateway.js';
import { shareAccessVerifierOf, type WeaveServerDeps } from './server.js';
import { attachDaemonWebSockets } from './ws-router.js';
import { mergedTerminalChannel } from '../runtime/terminal-channel.js';
import { BackupEngine, applyPendingRestore } from './backup.js';
import { startBackupScheduler } from './backup-scheduler.js';
import { MoveEngine } from './move.js';
import { readInitRuntime } from '../install/init-files.js';
import { spawnInit } from './routes/project-init.js';
import { ProjectRepository } from '../repositories/projects.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { LibraryRepository } from '../repositories/libraries.js';
import { HookRuleRepository } from '../repositories/hook-rules.js';
import { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import { PluginStateRepository } from '../repositories/plugin-states.js';
import { SessionRepository, unboundRetentionOf } from '../repositories/sessions.js';
import { createRuntimeRegistry, onInitProbePersisted, pidAliveOf, probeInit, seedInitProbe } from '@weavecode/harness';
import { isHarness } from '@weavecode/core';
import { activitySurfaces, memorySinkFor, messagingSurfaceFor, narrationSurfaceFor } from '../surfaces.js';
import { syntheticSessionIds } from '../hooks/synthetic-sessions.js';
import { createEdgeExtract } from '../hooks/edge-extract.js';
import { startSessionSweeper } from '../hooks/session-sweeper.js';
import { startSessionReviver } from '../hooks/session-reviver.js';
import { startLaunchAutostart } from '../launch/autostart.js';
import { startStatuslineCacheSweeper } from '../statusline/cache-sweeper.js';
import { defaultWorktreeGitExec, startWorktreeMergeSweeper, type SessionWorktreeEntry } from './worktree.js';
import { readTerminalWorld } from './opener.js';
import { hooksRoot } from '../hooks/mirror.js';
import { readStatuslineFacts } from '../statusline/manager.js';
import { projectHarnessIdsSync } from './project-harnesses.js';
import { wireHookFilePipeline } from './hook-pipeline.js';
import { wireDaemonPeriodics } from './periodics.js';
import { startBuiltinMarketWatch } from '../market/builtin.js';
import { runStartupLifecycle } from './startup-lifecycle.js';
import { HookRuleRegistry } from '../hooks/registry.js';
import { HookDispatcher } from '../hooks/dispatcher.js';
import { HookEventBus } from '../hooks/bus.js';
import { ResumeRunner } from '../hooks/resume-runner.js';
import { HeadlessRunner } from '../hooks/headless-runner.js';
import { MessageDeliverer } from '../hooks/message-deliverer.js';
import { readPeerToken } from './peer-tokens.js';
import { tokenFileOf } from '../repositories/peers.js';
import { QuestionTracker } from '../hooks/question-tracker.js';
import { ActivityTracker } from '../hooks/activity-tracker.js';
import { SideQuestionRepository } from '../repositories/side-questions.js';
import { claimSideAnswer, rearmSideSettles, type SideQuestionDeps } from '../hooks/side-questions.js';
import { DashboardRateCache } from '../hooks/dashboard-rate.js';
import { startDashboardPusher } from './dashboard-pusher.js';
import { MetricsSampler } from './metrics-sampler.js';
import { startPromptFlusher } from '../hooks/prompt-flusher.js';
import { SessionWatchRepository } from '../repositories/session-watches.js';
import { PushSubscriptionRepository } from '../repositories/push-subscriptions.js';
import { UploadRepository } from '../repositories/uploads.js';
import { WidgetStateRepository } from '../repositories/widget-states.js';
import { defaultUploadSessions } from './upload-sessions.js';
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
import { RpgRoutingDecisionRepository } from '../rpg/routing.js';
import { RpgExpeditionRepository } from '../rpg/expedition-repo.js';
import { RpgGoalRepository } from '../rpg/goals.js';
import { RpgGoalEngine } from '../rpg/goal-engine.js';
import { RpgProfileRepository } from '../rpg/profile.js';
import { MergeLadderRepository } from '../rpg/merge-ladder.js';
import { mergeSessionWorktreeViaLadder, rebindExpeditionOnClaim } from '../rpg/expedition-session.js';
import { RpgInvitationRepository } from '../rpg/invitations.js';
import { WatchEngine } from '../hooks/watch-engine.js';
import { OrchestrationEngine, createForkConditionJudge } from '../hooks/orchestration-engine.js';
import { createDecisionKernel } from '../hooks/decision-kernel.js';
import { createMemoryExit } from '../hooks/memory-exit.js';
import { ExtensionEngine } from '../hooks/extension-engine.js';
import {
  ExtensionBindingRepository,
  ExtensionExecutionRepository,
} from '../repositories/extension-bindings.js';
import { createDecisionConditionJudge, createDecisionModelTier } from '../hooks/decision-judge.js';
import { readDecisionKey } from './decision-config.js';
import { createEnsureOpen } from './session-open.js';
import { loadAllPlugins, type PluginHost, type PluginManager, type WeavePluginLoader } from '../hooks/plugin-loader.js';
import { registerPluginTransferMediums } from './clipboard-transfer.js';
import { ToolkitService } from '../hooks/toolkit.js';
import { WatchService } from '../watch/watch-service.js';
import { SyncScheduler } from '../watch/sync-scheduler.js';
import { FingerprintCache } from '../install/fingerprint.js';
import { detectProjectUpdateCounts } from '../install/updates.js';
import { drainServerConnections, weaveRequestHandler } from './server.js';
import { createDaemonServer, ensureDaemonCert, installCertTrust } from './tls.js';
import { DataBus } from './data-bus.js';
import { TerminalTopologyRefresher } from './terminal-topology-refresher.js';
import { PreviewTargetsRefresher } from './preview-targets-refresher.js';
import { discoverPreviewTargets } from '../runtime/screen/discover.js';
import { SnapshotRefresher } from './snapshot-refresher.js';
import {
  SessionProbe,
  dbEffortResolver,
  dbModeResolver,
  dbModelFactResolver,
  dbTranscriptPathResolver,
} from './session-probe.js';
import { NarrationWatcher } from './narration-watcher.js';
import { InflightCountsRefresher } from './inflight-counts-refresher.js';
import { ProjectUpdatesRefresher } from './project-updates-refresher.js';
import { combinedInstancesWithHarness, combinedLivenessOf, setLiveInstanceSource } from './liveness.js';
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
import { startShutdownSentinel, stopShutdownSentinel } from './shutdown-sentinel.js';
import { resolveStaticDir } from './static.js';
import { openPetWindow, shutdownPetWindow } from './pet-window.js';
import { seedBuiltinPets } from './pet-seed.js';
import { PeerRepository } from '../repositories/peers.js';
import { getPeerTokensDir, getBackupsDir, getCertsDir, getInitProbeLedgerPath } from '../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';
import { startMdnsAdvertiser, type MdnsAdvertiser } from './mdns-advertiser.js';
import { certFingerprint } from './federation.js';
import { startFederationHeartbeat, type FederationHeartbeat } from './federation-heartbeat.js';

/** 启动装配入口参数（生产 start.ts 与开发 dev-entry.ts 共用同一份装配）。 */
export interface BootDaemonOptions {
  /** 日志前缀：`weave`（生产）/ `dev`（开发）。 */
  logPrefix: string;
  /** 端口解析（生产读 daemon state；开发探测端口并写初始 state）。 */
  resolvePort: () => Promise<{ port: number; state: DaemonState }>;
  /** 启动段耗时打点（开发入口用）。 */
  step?: (label: string) => void;
  /** 是否启动自动同步调度器（生产跑，开发不跑）。 */
  syncScheduler?: boolean;
  /** 信号 → 是否一并收掉 Runtime Host（开发的热重载 SIGTERM 不杀）。 */
  killHostOnSignal?: (signal: 'SIGTERM' | 'SIGINT' | 'sentinel') => boolean;
  /** listen 成功后的入口钩子（生产开机自启对账；开发打日志）。 */
  onListening?: (ctx: { port: number; bindHost: string; auth: AuthService; staticDir: string | undefined }) => void;
}

/** 各 harness 活动面指纹拼接（后台会话等文件面变化无 hook 事件 → 兜底失效）。 */
function activityStamp(): string {
  return activitySurfaces()
    .map(({ surface }) => surface.stamp?.() ?? '')
    .join('|');
}

/**
 * daemon 启动装配（start.ts 生产入口 / dev-entry.ts 开发入口共用）。端口由
 * 入口解析传入；监听前完成全部子系统装配，listen 成功后写 daemon state。
 */
export async function bootDaemon(opts: BootDaemonOptions): Promise<void> {
  const tag = opts.logPrefix;
  // 三档目录搬迁（data/ local/ cache/）必须先于读状态与开库：库文件自己也在搬。
  ensureDataLayout();
  opts.step?.('ensureDataLayout');
  // 上一轮 daemon 硬死留下的采集 sidecar：补杀（stdin EOF 自退之外的兜底）。
  reapOrphanSidecars();
  // 待还原单（设置页备份还原约下的）：开库前吞掉——换上包里的库再开。
  try {
    if (applyPendingRestore()) console.log(`[${tag}] backup restore applied`);
  } catch (e) {
    console.error(`[${tag}] backup restore failed:`, e);
  }
  const { port, state } = await opts.resolvePort();
  const db = openDatabase();
  opts.step?.('openDatabase');
  setDaemonSettingsDb(db); // 配置统一落库：settings 表直连本库（测试可注入覆盖）
  syncProcessInjectConfig();
  const bindHost = readDaemonSettingsSync().server?.bindHost ?? DEFAULT_BIND_HOST;
  // 单端口 HTTPS（2026-11-23 裁决）：证书是监听的前提，缺失/过期/IP 变了会重签。
  const { cert: ownCertPem } = await ensureDaemonCert();
  opts.step?.('ensureDaemonCert');
  // 本机用户级受信任根（跨平台）：同证书只装一次（指纹标记），失败不拦启动。
  const certPath = path.join(getCertsDir(), 'host.crt');
  void installCertTrust(certPath);
  // Node 系子进程（agent 的 MCP http 客户端）默认不读 OS 信任库：把它注进本进程 env，
  // 拉起的会话继承（用户自己设过就不覆盖）。codex（rustls）不走这条，见 §12 待办。
  process.env.NODE_EXTRA_CA_CERTS ??= certPath;
  // dashboard 认证（监听放开的配套）：口令材料落 <dataDir>/auth.json。首启生成的
  // 初始密码已写入 initial-password 标记文件——本进程 detached/stdio:ignore 启动，
  // 打印必丢，领取通道是 CLI（`weave dashboard`/`weave chpass` 读标记并显示一次）。
  const auth = new AuthService();
  if (auth.initialPassword) {
    console.log(`[${tag}] initial dashboard password: ${auth.initialPassword}`);
  }
  const projects = new ProjectRepository(db);
  // 索引快照是 cache 档：已删项目的快照没人再读，启动清一次（大仓库一份按 MB 计）。
  pruneFileIndexes(projects.list().map((p) => p.id));
  // git 安装的临时目录同理：崩溃残留没人删，启动清一次。
  pruneInstallTmp();
  const hookEvents = new HookEventRepository(db);
  const libraries = new LibraryRepository(db);
  // 跨会话编排与 RPG 域仓储先建：启动生命周期（超级代理脚手架）要用。
  const orchestrations = new OrchestrationRepository(db);
  const rpgRoles = new RpgRoleRepository(db);
  // 图② 装配：registry 注册运行时驱动 → adapters 由 events 能力槽派生
  //（== 旧 [new ClaudeCodeAdapter()]），resume 规格同源注入。
  const harnesses = createRuntimeRegistry();
  const adapters = harnesses.byCapability('events').flatMap((d) => d.events ?? []);
  const hookRegistry = new HookRuleRegistry(new HookRuleRepository(db));
  const hookDispatches = new HookDispatchRepository(db);
  const hookSessions = new SessionRepository(db);
  const hookBus = new HookEventBus();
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
  // 启动生命周期（内置仓落地 → 升级后一次性补齐 → 提示 hash 回填 → 超级代理脚手架）
  // 收口在 startup-lifecycle.ts；内置仓落地必须先于装载（内置规则包装载根与工具包
  // 扫描根都指向 <dataDir>/market/weave）。
  const builtinMarketReady = runStartupLifecycle({
    db,
    libraries,
    projects,
    roles: rpgRoles,
    orchestrations,
    hookEvents,
    log: (line) => console.log(`[${tag}] ${line}`),
  })
    .then(() =>
      loadAllPlugins(
        {
          rules: new HookRuleRepository(db),
          registry: hookRegistry,
          states: new PluginStateRepository(db),
          bus: hookBus,
          libraries,
        },
        projects.list(),
      ),
    )
    .then(({ loader }) => {
      pluginLoaderRef = loader;
      pluginHostHolder.getHandler = (id, type) => loader.getHandler(id, type);
      pluginHostHolder.getConfig = (id) => loader.getConfig(id);
      // 扩展点⑧：插件声明的传输介质挂进「发送接收」服务（装载完成后一次性装配）
      registerPluginTransferMediums(loader.listTransferMediums());
      loader.watchRoots();
      opts.step?.('loadAllPlugins');
    })
    .catch((err) => {
      // 插件装载失败不拦 daemon：规则/工具包少装，核心面照常服务。
      console.error(`[${tag}] plugin load failed:`, err instanceof Error ? err.message : err);
    });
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
  opts.step?.('supervisor kick');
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
  opts.step?.('deliverer wired');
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
  opts.step?.('repos');
  // 会话转录探测（中断态）：hook 事件旁路带上转录路径 → 只留内存，按需读尾部。
  const sessionProbe = new SessionProbe(
    dbTranscriptPathResolver(hookEvents),
    // 换模型闩只在内存，重启即清零——回读库里这条会话最近一条落定事件补回来。
    dbModelFactResolver(hookEvents, (sessionId) => hookSessions.getBySessionId(sessionId)?.harness ?? null),
    // 档位/模式的事件账同样只在内存，重启后回读库里最近一条带值的事件补回。
    dbEffortResolver(hookEvents),
    dbModeResolver(hookEvents),
    (sessionId) => hookSessions.livenessRowOf(sessionId)?.harness ?? null,
  );
  // 旁白增量监视：hook 事件 = 「转录刚被写过」的信号，字节游标增量读、新段广播
  // narration.updated 帧（web 增量 append，不重拉不轮询）。harness 归属走
  // livenessRowOf（getBySessionId 的行没有 harness——那是计算字段，直接取恒 undefined）。
  const narrationWatcher = new NarrationWatcher(
    hookBus,
    (harness) => (isHarness(harness) ? narrationSurfaceFor(harness) : null),
    (sessionId) => sessionProbe.transcriptPathOf(sessionId),
    (sessionId) => hookSessions.livenessRowOf(sessionId)?.harness ?? null,
  );
  narrationWatcher.start();
  opts.step?.('narration watcher');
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
  const builtinMarketWatch = builtinMarketReady.then(() => startBuiltinMarketWatch({
    libraries,
    onChange: async () => {
      dataBus.emit({ key: 'market' });
      dataBus.emit({ key: 'libraries' });
      await pluginManager.rescan();
      dataBus.emit({ key: 'toolkit' });
    },
    onError: (err) => console.error(`[${tag}] builtin market sync failed:`, err),
  })).catch((err) => {
    console.error(`[${tag}] builtin market watch failed:`, err);
    return null;
  });
  // 阻塞问答跟踪（AskUserQuestion / 计划与权限确认）：内存状态机挂 ingest
  // 事件流（inbox-worker 消费线程驱动），重启恢复走落盘账 + seedFromDb 重放。
  const questionTracker = new QuestionTracker(
    {
      sessions: hookSessions,
      hookEvents,
      // 新挂起待答 → 广播提醒帧（web 弹 toast/系统通知；作答入口仍是手动点图标）。
      onPending: (entry) => {
        hookBus.emit({
          kind: 'question.pending',
          sessionId: entry.sessionId,
          harness: entry.harness,
          count: entry.questions.length,
          at: entry.at,
        });
        questionBlockedRef.notify?.({
          sessionId: entry.sessionId,
          kind: entry.kind,
          text: entry.questions.map((q) => q.question).join('\n\n').trim(),
        });
      },
      // 待答面变化 → 绝对值快照直推 SSE（web 不再帧到后重拉 GET /messaging/questions）。
      onChange: () => {
        dataBus.emit({ key: 'sessionQuestions', payload: questionTracker.snapshot() });
      },
      // 手动了结掉那个对话框（ESC / 选掉）⇒ 问题面失据，读时顺手摘掉。
      interruptedAt: (sessionId) => {
        const session = hookSessions.getBySessionId(sessionId);
        if (!session) return null;
        return sessionProbe.interruptedAt(
          sessionId,
          hookSessions.lastMainEventAtOf(sessionId) ?? session.lastSeenAt,
        );
      },
    },
    path.join(hooksRoot(), 'question-pending.json'),
  );
  questionTracker.seedFromDb();
  opts.step?.('questionTracker seed');
  // 会话活动跟踪（子 agent/后台 shell/任务清单的事件账；文件面在 activity 槽）。
  const activityTracker = new ActivityTracker({ sessions: hookSessions, hookEvents });
  activityTracker.seedFromDb();
  opts.step?.('activityTracker seed');
  // 旁路会话历史（claude = /btw）：宿主两侧都不落盘，只有 weave 自己发过的问句
  // 才知道——回答由采集事件认领回来（判据归 harness 能力面）。
  const sideQuestions = new SideQuestionRepository(db);
  // 仪表盘速率快照：ingest 时累加、读侧 O(点数)；daemon 重启后首次读回填一次库。
  const dashboardRate = new DashboardRateCache();
  // 首页仪表盘：每 10s 推一帧 dashboard.rate（快照读内存桶，总量走索引轻查询）
  const dashboardPusher = startDashboardPusher({
    rate: dashboardRate,
    events: hookEvents,
    sessions: hookSessions,
    projects,
    bus: hookBus,
  });
  const sideQuestionDeps: SideQuestionDeps = {
    repo: sideQuestions,
    bus: hookBus,
    // 稳定窗落定才收起宿主的 btw 面板（一记 ESC）：面板是 local JSX UI，开着会
    // 一直吃键盘——后续投递会落进面板里白丢。ESC 正是它的关闭键。挪到落定点，
    // 稳定窗内的误认领被替换时就不再多打这一记。**只发这一记**：走 interrupt 的
    // 梯子会把后面的裸 ESC / Ctrl+B 打进主线程（Ctrl+B 转后台 = 收尾杀掉当前回合）。
    settle: (row) => void messageDeliverer.closeSidePanel(row.sessionId),
  };
  // 重启恢复稳定窗：内存计时器随进程走了，answered 未落定的行重挂收尾（btw 面板滞留的
  // 缺口之一；窗已闭的不补发——补一记 ESC 可能打断主回合）。
  rearmSideSettles(sideQuestionDeps);
  const watch = new WatchService(projects);
  watch.start();
  opts.step?.('watch.start');
  const fingerprintCache = new FingerprintCache();
  // 项目行「有更新待同步」角标：项目插件源（`.weave/plugins` 的模板）变更 →
  // 重算全项目漂移、值变才推绝对值快照（含 0）。
  const updatesRefresher = new ProjectUpdatesRefresher(
    () => detectProjectUpdateCounts(projects.list(), libraries.list(), fingerprintCache),
    dataBus,
    hookBus,
    () => dataBus.hasSubscribers(),
  );
  const syncScheduler =
    opts.syncScheduler === false
      ? null
      : new SyncScheduler(projects, libraries, {
          cache: fingerprintCache,
          plugins: pluginManager,
          onSynced: () => void updatesRefresher.refreshNow(true),
        });
  syncScheduler?.start();
  // 终端世界的隐藏刷新（项目卡角标 + 会话列表分块）：前端不再轮询，改由后端
  // 「有人看时每 30s 探一次、只在值变化时推」。探测本身要 spawn `wezterm cli`，
  // 所以绑 SSE 客户端数——没人开看板就一次都不探；会话所在屏幕复用同一份旁路
  // pane env（后端探活缓存也同源），不为分块多打一枪。
  const terminalRefresher = new TerminalTopologyRefresher(
    async () => {
      const world = await readTerminalWorld(projects.list());
      // 角标口径：Web 终端的会话也算一个终端（用户口径）——Runtime Host 里
      // 活 headless 实例按项目并入 counts，与外部终端窗口求和。判据单点在
      // 仓库（liveHeadlessCounts），GET /terminals/counts 兜底路径同一份。
      const counts = { ...world.counts };
      // Host 实报集做存活闸：Host 失联时 DB 的 running 行是旧账，不计数
      for (const [pid, n] of Object.entries(agentInstances.liveHeadlessCounts(await runtimeSup.liveInstanceIds()))) {
        counts[Number(pid)] = (counts[Number(pid)] ?? 0) + n;
      }
      return {
        counts,
        hidden: world.hidden,
        visibilities: Object.fromEntries(world.byTarget),
        terminals: await messageDeliverer.sessionTerminals(),
      };
    },
    dataBus,
    { shouldRun: () => dataBus.hasSubscribers(), graceMs: 10_000 },
  );
  terminalRefresher.start();
  const previewRefresher = new PreviewTargetsRefresher(
    () => discoverPreviewTargets({ projects, agentInstances, hookSessions }),
    dataBus,
    { shouldRun: () => dataBus.hasSubscribers() },
  );
  previewRefresher.start();
  runtimeSup.onStatusChange = () => {
    void terminalRefresher.refreshNow();
    void previewRefresher.refreshNow();
    // 实例起/停即时驱动会话域（启动实例的出现/退场不等 5s 周期帧）
    dataBus.emit({ key: 'sessions' });
    agentInstancesRefresher.tick();
    launchLiveRefresher.tick();
  };
  // 资源监控（§13.3）：daemon/Host 零开销常采（10s），Agent 进程 60s 一枪、
  // 只在有人看时才起 PowerShell（没人看不起子进程）；帧走 hookBus metrics.snapshot。
  const metricsSampler = new MetricsSampler({
    bus: hookBus,
    supervisor: runtimeSup,
    instances: agentInstances,
    shouldSampleAgents: () => dataBus.hasSubscribers(),
    // 外部终端会话（无 headless 实例行）：liveness instances 面的活 pid 并进采样，
    // 会话卡资源芯片对外部 TUI 会话同样有数（项目归属查 sessions 表）。
    externalSessions: () =>
      combinedInstancesWithHarness().map((e) => ({
        ...e,
        projectId: hookSessions.getBySessionId(e.sessionId)?.projectId ?? null,
      })),
  });
  metricsSampler.start();
  // 会话存活（终端按钮图标）同理：claude 进程被杀无 hook 事件，GET 的 pidAlive
  // 会卡旧值——判活零 spawn（注册表 + kill 0；codex 走锁探针缓存），15s 一拍、
  // 只推判得动的快照。
  const livenessRefresher = new SnapshotRefresher(
    () => {
      const liveness = combinedLivenessOf();
      const alive: Record<string, boolean> = {};
      for (const s of hookSessions.listWithCounts()) {
        const v = pidAliveOf(s, liveness);
        if (v !== null) alive[s.sessionId] = v;
      }
      return { alive };
    },
    dataBus,
    { key: 'sessionLiveness', shouldRun: () => dataBus.hasSubscribers() },
  );
  livenessRefresher.start();
  // Web 终端实例锚点快照（sessionId → 活 headless 实例 id）：实例退出/换绑没有
  // hook 事件，前端 pane 账里的旧实例 id 不清就常驻死黑——这条帧驱动前端及时清。
  const webInstanceRefresher = new SnapshotRefresher(
    () => {
      const bySession: Record<string, string> = {};
      for (const inst of agentInstances.listHeadless()) {
        if (inst.harnessSessionId && (inst.status === 'running' || inst.status === 'starting')) {
          bySession[inst.harnessSessionId] = inst.id;
        }
      }
      return { bySession };
    },
    dataBus,
    { key: 'webInstance', shouldRun: () => dataBus.hasSubscribers() },
  );
  webInstanceRefresher.start();
  // 活 headless 实例快照（未建档启动实例的可见性来源，2026-12-08 用户裁决：会话
  // 列表只放真实会话）：实例起/停、绑定落定都没有 hook 事件，完全安静的 daemon
  // 上前端只能靠这条帧看到启动实例出现/接替/退场。只带活实例的精简行，变化才推。
  // launch 域实例（harness='process'）不进这张帧——可见性归 /launch/state（B3）。
  // 新 SSE 客户端接入时 server 无条件补一帧（agentInstancesSnapshotOf）：刷新页面后
  // 启动条目不该等到下一次实例起停才回来。
  const agentInstancesSnapshotOf = () => ({
    instances: agentInstances
      .listHeadless()
      .filter((inst) => inst.status === 'running' || inst.status === 'starting')
      .filter((inst) => inst.harness !== 'process')
      .map((inst) => ({
        id: inst.id,
        projectId: inst.projectId,
        harness: inst.harness,
        status: inst.status,
        harnessSessionId: inst.harnessSessionId ?? null,
        createdAt: inst.createdAt,
        ...(inst.harnessSessionId
          ? { autoDeleteAt: null, autoDeleteExpired: false }
          : unboundRetentionOf(inst)),
      })),
  });
  const agentInstancesRefresher = new SnapshotRefresher(
    agentInstancesSnapshotOf,
    dataBus,
    { key: 'agentInstances', intervalMs: 5_000, shouldRun: () => dataBus.hasSubscribers() },
  );
  agentInstancesRefresher.start();
  const launchLiveSnapshotOf = () => ({ live: agentInstances.liveLaunchCountsByProject() });
  const launchLiveRefresher = new SnapshotRefresher(
    launchLiveSnapshotOf,
    dataBus,
    { key: 'launchLive', intervalMs: 5_000, shouldRun: () => dataBus.hasSubscribers() },
  );
  launchLiveRefresher.start();
  // 会话中断态同理，且更极端：按 ESC 打断后多数连 Stop 都不发（实测 45 次里 41 次），
  // 会话会永远停在「生成中」。只探「看着还在跑」的会话（turnOpen），周期比判活短
  // ——零子进程，就一次 statSync（文件没长过连读都省）。
  const interruptRefresher = new SnapshotRefresher(
    () => {
      const interrupted: Record<string, number> = {};
      for (const s of hookSessions.listWithCounts()) {
        if (s.turnOpen !== true) continue;
        const at = sessionProbe.interruptedAt(
          s.sessionId,
          hookSessions.lastMainEventAtOf(s.sessionId) ?? s.lastSeenAt,
        );
        if (at !== null) interrupted[s.sessionId] = at;
      }
      return { interrupted };
    },
    dataBus,
    { key: 'sessionInterrupt', intervalMs: 5_000, shouldRun: () => dataBus.hasSubscribers() },
  );
  interruptRefresher.start();
  // 推理档位（会话行 effort / 对话面板 slider 的「最后已知」）：`/effort` 是内建
  // 命令，hook 域零事件、也不跑回合——事件源那两条路（ingest、开闭轮帧）全不通，
  // 真相只在转录里（SessionProbe 尾读，statSync 守卫零子进程）。15s 一拍、值变才推。
  const effortRefresher = new SnapshotRefresher(
    () => {
      const efforts: Record<string, string> = {};
      for (const s of hookSessions.listWithCounts()) {
        const effort = sessionProbe.currentEffort(s.sessionId);
        if (effort === null) continue;
        efforts[s.sessionId] = effort;
        // 用户在终端自己按了 1（不经 weave 作答面）：档位落定即摘确认面
        questionTracker.clearEffortFace(s.sessionId, effort);
      }
      return { efforts };
    },
    dataBus,
    { key: 'sessionEffort', intervalMs: 5_000, shouldRun: () => dataBus.hasSubscribers() },
  );
  effortRefresher.start();
  // 会话活动（子 agent/shell/任务/crons/workflows/messages/后台会话）：事件账已在
  // ingest 时就地更新，这里只兜「SubagentStop 没到但文件面变了」的尾巴——失效帧让
  // 前端重拉 /activity 合账，不带快照。jobs 目录的 mtime 指纹并入：bg 会话状态变化
  // （working→done）不产生父会话事件，是唯一的失效兜底。
  const activityRefresher = new SnapshotRefresher(
    () => {
      const out: Record<string, string> = {};
      const jobsStamp = activityStamp();
      for (const s of hookSessions.listWithCounts()) {
        if (s.turnOpen !== true) continue;
        const agentIds = [...activityTracker.agentsOf(s.sessionId).keys()];
        const taskIds = [...activityTracker.shellsOf(s.sessionId).keys()];
        const workflowIds = [...activityTracker.workflowsOf(s.sessionId).keys()];
        const cronN = activityTracker.cronsOf(s.sessionId).length;
        const msgN = activityTracker.messagesOf(s.sessionId).length;
        if (
          agentIds.length === 0 &&
          taskIds.length === 0 &&
          workflowIds.length === 0 &&
          cronN === 0 &&
          msgN === 0 &&
          jobsStamp === ''
        )
          continue;
        out[s.sessionId] = `${agentIds.length}:${taskIds.length}:${workflowIds.length}:${cronN}:${msgN}:${jobsStamp}`;
      }
      return out;
    },
    dataBus,
    { key: 'sessionActivity', intervalMs: 15_000, shouldRun: () => dataBus.hasSubscribers(), invalidateOnly: true },
  );
  activityRefresher.start();
  // 对话页底条的 git 事实（分支 / 上游差异 / diff 行数）：由宿主的状态栏脚本算好
  // 落在缓存里，weave 自己不探 git。缓存每渲染一次就重写，但没人会通知 dashboard——
  // 底条只在挂载时读一次，两扇对话窗开窗时刻不同就停在不同的快照上（同一个仓库，
  // 一个显示 main (20↑)、另一个还是 main）。5s 一拍复读活跃项目的缓存，事实变了
  // 就发失效帧，底条既有的 invalidator 各自重拉。
  const statuslineRefresher = new SnapshotRefresher(
    () => {
      const facts: Record<number, unknown> = {};
      for (const p of projects.list()) {
        // 面归项目已接入 harness（agy 无 facts = null，底条 git 块不摆）。
        facts[p.id] = readStatuslineFacts(p.path, projectHarnessIdsSync(p.path));
      }
      return facts;
    },
    dataBus,
    {
      key: 'statusline',
      intervalMs: 5_000,
      shouldRun: () => dataBus.hasSubscribers(),
      invalidateOnly: true,
    },
  );
  statuslineRefresher.start();
  // 在途消息角标同理，但没有定时器：变化源全是 message.* 帧（事件驱动），
  // 帧到即重算、值变才推绝对值快照；新 SSE 客户端接入补一份首帧。
  const inflightRefresher = new InflightCountsRefresher(
    () => messageDeliverer.listInflightCounts(),
    () => messageDeliverer.listFailedCounts(),
    dataBus,
    hookBus,
  );
  // 编排边级提取（fork 无头回合）：合成名单经 hookPipeline 推给消费线程过滤；
  // pipeline 在引擎之后装配，用引用占位（提取跑起来时必然已赋值）。
  let hookPipelineRef: ReturnType<typeof wireHookFilePipeline> | null = null;
  const edgeExtract = createEdgeExtract({
    sessions: hookSessions,
    projects,
    harnessOf: (sessionId) => {
      const latest = hookEvents.listBySession(sessionId, 1);
      const src = latest[latest.length - 1]?.source;
      return isHarness(src) ? src : null;
    },
    surfaceFor: messagingSurfaceFor,
    headless: headlessRunner,
    onSyntheticChange: () => hookPipelineRef?.pushSyntheticSessions(syntheticSessionIds()),
  });
  classifyRef.run = (input) => edgeExtract.run(input);
  // 扩展域的 fork 池（独立实例，同样 4 槽）：满载回落 null（evaluate 内如实降级），
  // 与编排/classify 的既有三域互不挤占（设计稿 §1.4 落地评审定案）。
  const extensionEdgeExtract = createEdgeExtract({
    sessions: hookSessions,
    projects,
    harnessOf: (sessionId) => {
      const latest = hookEvents.listBySession(sessionId, 1);
      const src = latest[latest.length - 1]?.source;
      return isHarness(src) ? src : null;
    },
    surfaceFor: messagingSurfaceFor,
    headless: headlessRunner,
    onSyntheticChange: () => hookPipelineRef?.pushSyntheticSessions(syntheticSessionIds()),
  });
  // 条件边判断链：配了决策模型（settings decision 段 + key）先问它（Jev 兼容
  // noul，强 yes/no 出结论、判不准与失败回落），没配/回落都到 fork 子 Agent。
  // 配置每次判断现读——设置页改完即时生效，不用重启 daemon。单问语义（MCP
  // judge_condition / RPG 选角内核）经这条链；编排引擎的判提合一批量档走
  // 下面的裸通道（降级裁决收口在决策内核）。
  const readDecisionConfig = async () => {
    const decision = readDaemonSettingsSync().decision;
    if (!decision?.baseUrl || !decision.model) return null;
    const apiKey = readDecisionKey();
    return apiKey ? { baseUrl: decision.baseUrl, model: decision.model, apiKey } : null;
  };
  const conditionJudge = createDecisionConditionJudge({
    config: readDecisionConfig,
    fallback: createForkConditionJudge({
      supports: (sessionId) => edgeExtract.supports(sessionId),
      extract: (input) => edgeExtract.run(input),
    }),
  });
  const decisionModel = createDecisionModelTier({ config: readDecisionConfig });
  // 判死拉起 = 共享工厂（session-open.ts）：编排引擎的「目标会话没开就拉起来」
  // 用它（判据、预算、单飞只有一处；路由侧 openSessionTerminal 同源）。
  const ensureOpen = createEnsureOpen({
    hookSessions,
    hookEvents,
    projects,
    harnesses,
    sessionProbe,
    terminalRefresher,
    // 终端预设 = web 时会话宿主是 Runtime Host，判死拉起也必须能起实例。
    runtimeSupervisor: runtimeSup,
    livenessOf: combinedLivenessOf,
  });
  // 编排引擎：目标会话判死时拉起终端（与会话列表「打开会话」同一份实现）。
  // 新起的 resume 进程要先在 claude 注册表落名，投递器才不把它判成离线——
  // 等它出现（最多 8s）；等不到也放行，交给队列在 SessionStart 后冲洗。
  const orchestrationEngine = new OrchestrationEngine({
    orchestrations,
    runs: orchestrationRuns,
    deliverer: messageDeliverer,
    sessions: hookSessions,
    bus: hookBus,
    supportsExtract: (sessionId) => edgeExtract.supports(sessionId),
    extract: (input) => edgeExtract.run(input),
    decisionModel,
    // 记忆出口写盘面：判决落进编排项目自己的记忆文件（按 .weave/config.yaml
    // 的接入 harness 逐面分发：claude = CLAUDE.local.md、codex = AGENTS.md）。
    deliverVerdict: createMemoryExit({ projects, sinkFor: memorySinkFor }).deliverVerdict,
    // 人在场闸：目标闲着且用户刚在看 → 编排投递 defer（搭用户下一轮的车），
    // 防层② 击键突袭手输中的输入框（评审点名的中高概率/高后果风险）。
    deferWhenUserPresent: true,
    ensureOpen,
    channelById: (id) => notifyChannels.getById(id),
  });
  orchestrationEngine.rearm();
  // 阻塞触发源接线：会话挂起等人 → 引擎按 onBlocked 节点触发下游（问题原文作 {upstream}）。
  questionBlockedRef.notify = (input) => orchestrationEngine.onQuestionBlocked(input);
  // 会话扩展点引擎（L1 绑定域）：turn-end/idle 两点 × session/webhook 两端点。
  // fork 池独立实例（同样 4 槽）——与编排的 edgeExtract / classify 互不挤占。
  const extensionBindings = new ExtensionBindingRepository(db);
  const extensionExecutions = new ExtensionExecutionRepository(db);
  // 联邦 peer 注册表（E3）：本批只做发现/注册表/pairing 数据面；call 转发是 F1 的门。
  const peers = new PeerRepository(db);
  const extensionKernel = createDecisionKernel({
    fork: {
      supports: (sessionId) => extensionEdgeExtract.supports(sessionId),
      extract: (input) => extensionEdgeExtract.run(input),
    },
  });
  // 邀请选角内核（F2）：决策模型优先（conditionJudge 同链）+ fork 回落——A3 内核
  // evaluate 档零新机制消费。fork 面用编排的 edgeExtract 池（选角频次极低，不另开池）。
  const rpgCastKernel = createDecisionKernel({
    conditionJudge,
    fork: {
      supports: (sessionId) => edgeExtract.supports(sessionId),
      extract: (input) => edgeExtract.run(input),
    },
  });
  const extensionEngine = new ExtensionEngine({
    bindings: extensionBindings,
    executions: extensionExecutions,
    deliverer: messageDeliverer,
    sessions: hookSessions,
    hookEvents,
    bus: hookBus,
    kernel: extensionKernel,
    supportsExtract: (sessionId) => extensionEdgeExtract.supports(sessionId),
    staleMs: readDaemonSettingsSync().extensions?.staleMs,
  });
  // 周期任务（编排 cron / 反向挤掉 / goal 驱动）——装配归 wireDaemonPeriodics 单点
  const rpgGoalEngine = new RpgGoalEngine({
    goals: new RpgGoalRepository(db),
    roles: rpgRoles,
    expeditions: new RpgExpeditionRepository(db),
    routing: new RpgRoutingDecisionRepository(db),
    deliverer: messageDeliverer,
    projects,
    sessions: hookSessions,
    livenessOf: combinedLivenessOf,
    profile: new RpgProfileRepository(db),
  });
  opts.step?.('engines wired');
  const periodics = wireDaemonPeriodics({
    orchestrationEngine,
    goalEngine: rpgGoalEngine,
    displace: { agentInstances, runtimeSupervisor: runtimeSup, messageDeliverer },
  });
  // 空会话自动清理：只残留一条 SessionStart 的会话（开了就 /resume 走掉的那种）
  // 延迟清掉——真实场景里它们只是噪音，且父会话已经 /resume 到别处。
  startSessionSweeper({
    sessions: hookSessions,
    events: hookEvents,
    dispatches: hookDispatches,
    deliverer: messageDeliverer,
    watches: sessionWatches,
    orchestrations,
    watchEngine,
    orchestrationEngine,
    questions: questionTracker,
    activity: activityTracker,
    sideQuestions,
    extensionBindings,
    extensionExecutions,
    routingDecisions: rpgRoles && new RpgRoutingDecisionRepository(rpgRoles.db),
    probe: sessionProbe,
    uploads,
    uploadSessions: defaultUploadSessions,
    livenessOf: combinedLivenessOf,
    // 列表收纳的自动关 pane：超收纳天数还开着终端的会话收尾（会话行保留）
    archiveCloser: messageDeliverer,
    archiveDays: () => readDaemonSettingsSync().sessions?.archiveDays ?? 5,
    terminalRefresher,
  });
  // 会话自动拉起（与 dev 入口同一装配点）：非正常结束 / 带定时任务的 Runtime
  // Host 会话，daemon 重启后自动 resume（外部终端形态不拉、主动中断默认不拉）。
  startSessionReviver({
    sessions: hookSessions,
    cronsOf: (id) => activityTracker.cronsOf(id),
    interruptedAt: (id, at) => sessionProbe.interruptedAt(id, at),
    lastMainEventAtOf: (id) => hookSessions.lastMainEventAtOf(id),
    headlessBound: (id) => agentInstances.unsettledBySession(id),
    ensureOpen,
    livenessOf: combinedLivenessOf,
  });
  // statusline 渲染缓存（<dataDir>/statusline/）：由短命 helper 进程写，没有常驻
  // 进程知道它们何时作废 → 与空会话同处定期回收（含旧版散在系统临时目录的存量）。
  startStatuslineCacheSweeper();
  // launch 条目 Host 自启（与 dev 入口同一装配点，2026-12-10 计划 §7）。
  startLaunchAutostart({ projects, agentInstances, runtimeSupervisor: runtimeSup } as Parameters<typeof startLaunchAutostart>[0]);
  // B5 并回走合并梯（G6 前置小批；2026-11-10 裁决「并回同梯同规」）：临时
  // merge worktree 里跑梯 + 主干普通 merge。sweeper 与冲突重试路由共用同一实现。
  const worktreeMergeViaLadder = (projectPath: string, entry: SessionWorktreeEntry) =>
    mergeSessionWorktreeViaLadder(
      { exec: defaultWorktreeGitExec, ladder: new MergeLadderRepository(db) },
      projectPath,
      entry,
    );
  // 会话 worktree 并回扫描（B5 最小切片）：退出事件落库后 15s 内把分支并回主干；
  // 重启恢复同一条路（登记在 cache，第一拍接上）。状态变化发 sessions 失效帧。
  startWorktreeMergeSweeper({
    sessions: () => hookSessions.listWithCounts(),
    projectPathOf: (projectId) => projects.getById(projectId)?.path,
    recentEventsOf: (projectId) =>
      hookEvents
        .listByProject(projectId, 50)
        .map((e) => ({ sessionId: e.sessionId, payload: e.payload })),
    hooksDir: hooksRoot(),
    onChange: () => dataBus.emit({ key: 'sessions' }),
    // 出征账本同一拍改绑（G3）：占位键 → 真实会话 id（rpg_expeditions.session_key）。
    // 命名铁则（G6）：认领这一拍把出征的 [weave] 身份牌落到会话行（见
    // rebindExpeditionOnClaim——只写这一拍，手动改名在后、weave 不再覆盖）。
    onClaim: (pendingKey, sessionId) =>
      rebindExpeditionOnClaim(
        { expeditions: new RpgExpeditionRepository(db), sessions: hookSessions },
        pendingKey,
        sessionId,
      ),
    mergeViaLadder: worktreeMergeViaLadder,
  });
  opts.step?.('sweepers start');
  // hook 文件管道（mirror 镜像 + inbox 消费线程）：与 dev-entry 共用同一装配
  const hookPipeline = wireHookFilePipeline({
    projects,
    rules: hookRegistry,
    sessions: hookSessions,
    hookEvents,
    bus: hookBus,
    dispatcher: hookDispatcher,
    watchEngine,
    orchestrationEngine,
    messagePipe: messageDeliverer,
    questionTracker,
    activityTracker,
    sideQuestions: {
      onEvent: (input) => {
        claimSideAnswer(sideQuestionDeps, input);
      },
    },
    extensionEngine,
    goalEngine: rpgGoalEngine,
    sessionProbe,
    uploads,
    dashboardRate,
    terminalTopologyKick: () => void terminalRefresher.refreshNow(),
    agentInstances,
    killInstancesOfSession: (harnessSessionId) => {
      for (const inst of agentInstances.liveBySession(harnessSessionId)) {
        void runtimeSup.killInstance(inst.id).catch(() => {});
      }
    },
  });
  hookPipelineRef = hookPipeline;
  opts.step?.('hook pipeline wired');
  const staticDir = resolveStaticDir();

  // 本机身份（pairing 要约 / TOFU 对齐）：证书就是主监听那份（<local>/certs）。
  const ownCert = ownCertPem;
  let mdnsAdvertiser: MdnsAdvertiser | null = null;
  let federationHeartbeat: FederationHeartbeat | null = null;
  const ownFingerprint = ownCert ? certFingerprint(ownCert) : null;
  // shutdown 定义在下方（要等各子系统都建好）：路由经这个容器拿到它
  const shutdownRef: { fn?: () => void } = {};

  // 每日自动备份（配置面）：引擎 + 每分钟一看的调度（settings backup 段）。
  const backupEngine = new BackupEngine({
    db,
    onChange: () => dataBus.emit({ key: 'backupStatus', payload: { status: backupEngine.status } }),
  });
  // 项目迁移引擎（复制语义）：validate 同步段失败路由 400；复制后 DB 切 path
  // + 自动 `weave init`（codex trust 按新路径重建）。
  const moveEngine = new MoveEngine({
    projects,
    setPath: (id, newPath) => projects.setPath(id, newPath),
    reconcile: () => watch.reconcile(),
    emitProjects: () => dataBus.emit({ key: 'projects' }),
    onChange: () => dataBus.emit({ key: 'moveStatus', payload: { status: moveEngine.status } }),
    runInit: async (projectPath) => {
      const runtime = await readInitRuntime(projectPath);
      if (runtime.harnesses.length === 0) return; // 没 init 过的项目无从跑
      const flag =
        runtime.preset === 'minimal'
          ? '--preset=minimal'
          : runtime.preset === 'full'
            ? '--preset=full'
            : null;
      await spawnInit(projectPath, runtime.harnesses, flag);
    },
  });
  startBackupScheduler({
    engine: backupEngine,
    config: () => readDaemonSettingsSync().backup ?? { enabled: true, hour: 1, includeHistory: false },
    hasBackupToday: async () => {
      // 与引擎写盘同目录（getBackupsDir() 无参 = <cache>/backups）：带 dataRoot
      // 会再拼一层成 <data>/cache/backups——查的是个空目录，闸永假，热更新重启
      // 每轮都补跑一次备份（2026-11-19 实测）。
      const names = await readdir(getBackupsDir()).catch(() => [] as string[]);
      const today = new Date();
      const p = (n: number) => String(n).padStart(2, '0');
      const prefix = `weave-backup-${today.getFullYear()}-${p(today.getMonth() + 1)}-${p(today.getDate())}-`;
      return names.some((n) => n.startsWith(prefix));
    },
  });

  let beginDrain: (() => void) | null = null;
  const serverDeps: WeaveServerDeps = {
    projects,
    port: port,
    watch,
    hookEvents,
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
    inflightRefresher,
    updatesRefresher,
    launchLiveSnapshotOf,
    agentInstancesSnapshotOf,
    hookDispatcher,
    hookRunner,
    messageDeliverer,
    ensureOpen,
    mergeViaLadder: worktreeMergeViaLadder,
    terminal: mergedTerminalChannel(
      promptTerminalChannel(() => readDaemonSettingsSync().terminal),
      agentInstances,
      runtimeSup,
      terminalGateway,
    ),
    uploads,
    questionTracker,
    activityTracker,
    runtimeSupervisor: runtimeSup,
    agentInstances,
    terminalGateway,
    sideQuestions: sideQuestionDeps,
    sessionWatches,
    requestShutdown: () => shutdownRef.fn?.(),
    watchEngine,
    orchestrations,
    orchestrationRuns,
    orchestrationEngine,
    conditionJudge,
    extensionBindings,
    extensionExecutions,
    extensionEngine,
    peers,
    peerTokensDir: getPeerTokensDir(),
    ownCertPem: ownCert,
    ownHostname: os.hostname(),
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
    onAttach: () => {
      dashboardPusher.attach();
      metricsSampler.attach();
    },
    dashboardRefresh: () => {
      dashboardPusher.attach();
      metricsSampler.attach();
    },
    hookPlugins: pluginManager,
    hookMirror: hookPipeline.mirror,
    pluginStates: new PluginStateRepository(db),
    toolkit,
    backupEngine,
    moveEngine,
    auth,
    // 未建档实例（占位会话）解析：读端点会话归属闸与投递器同一份（活实例即会话）。
    unboundInstanceOf: messageDeliverer.unboundInstanceOf,
  };
  const requestHandler = weaveRequestHandler(serverDeps);
  beginDrain = requestHandler.beginDrain;
  // 唯一网络面 = 单端口 HTTPS（2026-11-23 裁决 HTTP 下线）。
  const server = await createDaemonServer(requestHandler);
  opts.step?.('https server created');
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

  const shutdown = (killHost: boolean): void => {
    pluginLoaderRef?.stopWatching(); // 取当前一代 watcher（「重新扫描」会换代，不能存启动时那个 stop）
    // Host 是 daemon 的守护进程：显式停机把它一并收掉（实例全杀）；开发热重载
    // 的 SIGTERM 不杀（杀 Host 终端会全断）。
    if (killHost) void runtimeSup.shutdownHost();
    runtimeSup.stop();
    terminalRefresher.stop();
    previewRefresher.stop();
    livenessRefresher.stop();
    webInstanceRefresher.stop();
    interruptRefresher.stop();
    effortRefresher.stop();
    launchLiveRefresher.stop();
    syncScheduler?.stop();
    watch.stop();
    shutdownPetWindow();
    stopShutdownSentinel();
    // 在飞子进程（中继 / headless 回合）随 daemon 一起收：不留孤儿占资源
    headlessRunner.killAll();
    periodics.stop();
    narrationWatcher.stop();
    dashboardPusher.stop();
    metricsSampler.stop();
    mdnsAdvertiser?.stop();
    federationHeartbeat?.stop();
    // MCP 客户端韧性：先立排空闸（新请求 503+Retry-After）再收连接——keep-alive
    // 空闲连接发 FIN 走干净关闭、在飞给 1s 宽限，客户端连接池不留死连接。
    beginDrain?.();
    server.close();
    drainServerConnections(server);
    // 等 inbox worker 真停（terminate 是异步的，worker 的 DB 连接/WAL 锁要
    // 干净释放）再退——立刻 exit 会把锁释放甩给 OS 慢慢收，紧跟的 start
    // 撞上垂死锁（boot log 实测过 database is locked）。兜底 3s：worker
    // 卡死也不能拖着 daemon 不退。
    // WAL 并回主库再退：下一个进程（升级后重启）打开时只剩一个完整文件，
    // 不必依赖它去回放一个孤儿 -wal——升级期最容易出岔子的正是这里。
    const closeDb = (): void => {
      try {
        db.exec('PRAGMA wal_checkpoint(TRUNCATE)');
        db.close();
      } catch {
        /* 已关/已坏：退出即可，句柄由 OS 收 */
      }
    };
    const forceExit = setTimeout(() => {
      closeDb();
      process.exit(0);
    }, 3_000);
    Promise.all([
      hookPipeline.stop().catch(() => {}),
      builtinMarketWatch.then((watcher) => watcher?.close()).catch(() => {}),
    ]).finally(() => {
        clearTimeout(forceExit);
        closeDb();
        process.exit(0);
      });
  };
  shutdownRef.fn = () => shutdown(true);
  const killHostOnSignal = opts.killHostOnSignal ?? (() => true);
  process.on('SIGTERM', () => shutdown(killHostOnSignal('SIGTERM')));
  process.on('SIGINT', () => shutdown(killHostOnSignal('SIGINT')));
  // 系统关机/注销：Windows 关机路径不给控制台进程送 SIGTERM——哨兵（仅消息
  // 窗口的 .NET 小进程）代收 WM_ENDSESSION，stdout 一行触发同一条 shutdown 链。
  startShutdownSentinel(() => shutdown(killHostOnSignal('sentinel')));

  server.listen(port, bindHost, () => {
    opts.step?.('listening');
    // Record the real pid + actual bind host now that we are listening.
    writeDaemonState({ ...state, pid: process.pid, port, host: bindHost });
    opts.onListening?.({ port, bindHost, auth, staticDir });
    // 桌面宠物窗：settings pet.enabled 开着才拉（本机回环地址，cookie 认证）。
    // 内置默认宠先播种（缺失才拷），窗与 /pets 列表才有货。
    void seedBuiltinPets().then(() => {
      openPetWindow({ baseUrl: `https://localhost:${port}`, auth });
    });
  });
  // 端口被占等 listen 失败：不挂这个就是 uncaughtException 静默死（stdio:ignore
  // 下连 stderr 都没有），CLI 那边只看到「已启动」却永远等不到 /health。
  server.on('error', (err) => {
    console.error(`[${tag}] daemon listen failed on ${bindHost}:${port}: ${err.message}`);
    throw err;
  });
}
