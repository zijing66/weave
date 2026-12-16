/**
 * Foreground dev entry for `pnpm dev:server`.
 *
 * Unlike the production entry (spawned by `weave daemon start`, which reads
 * the daemon state file), this binds the default port and logs to stdout so
 * `tsx watch` can hot-reload during development. Binding host follows the same
 * `server.bindHost` setting (default 0.0.0.0) and the same dashboard auth as
 * production — 前台运行，首启的初始密码直接打在屏幕上。
 */
import { readdir } from 'node:fs/promises';
import os from 'node:os';
import { openDatabase } from '../db/db.js';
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
import { createRuntimeRegistry, onInitProbePersisted, probeInit, seedInitProbe } from '@weavecode/harness';
import { TERMINAL_LOCATOR_ENV_KEYS, isHarness } from '@weavecode/core';
import { memorySinkFor, messagingSurfaceFor, narrationSurfaceFor } from '../surfaces.js';
import { getInitProbeLedgerPath } from '../db/paths.js';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';
import { syntheticSessionIds } from '../hooks/synthetic-sessions.js';
import { createEdgeExtract } from '../hooks/edge-extract.js';
import { HookRuleRegistry } from '../hooks/registry.js';
import { HookDispatcher } from '../hooks/dispatcher.js';
import { HookEventBus } from '../hooks/bus.js';
import { ResumeRunner } from '../hooks/resume-runner.js';
import { HeadlessRunner } from '../hooks/headless-runner.js';
import { MessageDeliverer } from '../hooks/message-deliverer.js';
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
import { WatchEngine } from '../hooks/watch-engine.js';
import { OrchestrationEngine, createForkConditionJudge } from '../hooks/orchestration-engine.js';
import { createDecisionKernel } from '../hooks/decision-kernel.js';
import { ExtensionEngine } from '../hooks/extension-engine.js';
import {
  ExtensionBindingRepository,
  ExtensionExecutionRepository,
} from '../repositories/extension-bindings.js';
import { createDecisionConditionJudge, createDecisionModelTier } from '../hooks/decision-judge.js';
import { createMemoryExit } from '../hooks/memory-exit.js';
import { readDecisionKey } from './decision-config.js';
import { createEnsureOpen } from './session-open.js';
import { loadAllPlugins, type PluginManager } from '../hooks/plugin-loader.js';
import { registerPluginTransferMediums } from './clipboard-transfer.js';
import { ensureBuiltinMarket, builtinMarketDir, startBuiltinMarketWatch } from '../market/builtin.js';
import { ToolkitService } from '../hooks/toolkit.js';
import { startSessionSweeper } from '../hooks/session-sweeper.js';
import { startSessionReviver } from '../hooks/session-reviver.js';
import { startLaunchAutostart } from '../launch/autostart.js';
import { startStatuslineCacheSweeper } from '../statusline/cache-sweeper.js';
import { defaultWorktreeGitExec, startWorktreeMergeSweeper, type SessionWorktreeEntry } from './worktree.js';
import { join } from 'node:path';
import { hooksRoot } from '../hooks/mirror.js';
import { readStatuslineFacts } from '../statusline/manager.js';
import { projectHarnessIdsSync } from './project-harnesses.js';
import { WatchService } from '../watch/watch-service.js';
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
import { FingerprintCache } from '../install/fingerprint.js';
import { detectProjectUpdateCounts } from '../install/updates.js';
import { pidAliveOf } from './claude-liveness.js';
import { combinedInstancesWithHarness, combinedLivenessOf } from './liveness.js';
import { promptTerminalChannel, readTerminalWorld } from './opener.js';
import { AgentInstanceRepository } from '../repositories/agent-instances.js';
import { SessionShareRepository } from '../repositories/session-shares.js';
import { RuntimeSupervisor } from '../runtime/supervisor.js';
import { TerminalGateway } from '../runtime/terminal/session-gateway.js';
import { shareAccessVerifierOf, type WeaveServerDeps } from './server.js';
import { attachDaemonWebSockets } from './ws-router.js';
import { mergedTerminalChannel } from '../runtime/terminal-channel.js';
import { wireHookFilePipeline } from './hook-pipeline.js';
import { wireDaemonPeriodics } from './periodics.js';
import { DEFAULT_PORT, DAEMON_HOST, DEFAULT_BIND_HOST, isPortFree } from './port.js';
import { writeDaemonState } from './state.js';
import { ensureDataLayout } from '../db/layout.js';
import { reapOrphanSidecars } from '../runtime/screen/desktop-capture.js';
import { pruneFileIndexes } from './project-files.js';
import { pruneInstallTmp } from '../hooks/plugin-installer.js';
import { readDaemonSettingsSync, setDaemonSettingsDb } from './settings.js';
import { AuthService } from './dashboard-auth.js';
import {
  RpgRoleRepository,
  RpgGrowthRepository,
  RpgScoreRepository,
  RpgHexagramRepository,
} from '../rpg/roles.js';
import { scaffoldCoordinator, syncProjectDirs } from '../rpg/provisioning.js';
import { RpgAchievementRepository, RpgXpRepository } from '../rpg/progress-store.js';
import { RpgExpeditionRepository } from '../rpg/expedition-repo.js';
import { RpgGoalRepository } from '../rpg/goals.js';
import { RpgGoalEngine } from '../rpg/goal-engine.js';
import { RpgProfileRepository } from '../rpg/profile.js';
import { RpgRoutingDecisionRepository } from '../rpg/routing.js';
import { MergeLadderRepository } from '../rpg/merge-ladder.js';
import { mergeSessionWorktreeViaLadder, rebindExpeditionOnClaim } from '../rpg/expedition-session.js';
import { RpgInvitationRepository } from '../rpg/invitations.js';
import { PeerRepository } from '../repositories/peers.js';
import { getPeerTokensDir, getBackupsDir, getCertsDir } from '../db/paths.js';
import path from 'node:path';
import { startMdnsAdvertiser, type MdnsAdvertiser } from './mdns-advertiser.js';
import { certFingerprint } from './federation.js';
import { startFederationHeartbeat, type FederationHeartbeat } from './federation-heartbeat.js';
import { readPeerToken } from './peer-tokens.js';
import { tokenFileOf } from '../repositories/peers.js';
import { openPetWindow, shutdownPetWindow } from './pet-window.js';
import { startShutdownSentinel, stopShutdownSentinel } from './shutdown-sentinel.js';
import { seedBuiltinPets } from './pet-seed.js';
import { resolveStaticDir } from './static.js';

// daemon 若启于 Claude Code 会话内，环境携带的 CLAUDE_CODE_CHILD_SESSION 会
// 传染给一切派生物（「在终端中打开」的终端、resume 出的子会话——表现为
// 「Transcript saving is off」提示且 transcript 不落盘）。入口统一剥离，
// 下游 spawn 无需各自防御。
const hadChildMarker = 'CLAUDE_CODE_CHILD_SESSION' in process.env;
delete process.env.CLAUDE_CODE_CHILD_SESSION;

// 同理剥掉**继承来的终端 pane 定位键**：daemon 从某个会话的 pane 里起时，
// 这些键会随 env 传给 weave 开的新终端（wt 原样转交调用方 env），新会话遂把
// 自己报成活在**别人的 pane** 里——停止/作答的击键打进别人的会话。daemon 自己
// 从不在任何 pane 里（wezterm 后端新 pane 的 WEZTERM_* 由 wezterm 自己注入）。
for (const key of TERMINAL_LOCATOR_ENV_KEYS) delete process.env[key];

// 冷启动耗时打点（诊断用）：main() 各装配段之间的墙钟差，重启一次日志即出真凶。
const T0 = Date.now();
let lastStep = T0;
function step(label: string): void {
  const now = Date.now();
  console.log(`[dev-timing] +${now - lastStep}ms (累计 ${((now - T0) / 1000).toFixed(1)}s) ${label}`);
  lastStep = now;
}

/**
 * 端口语义（dev）：6420 被占不静默漂到 6421——漂走会与占着 6420 的 daemon
 * 开同一个 SQLite（双写者）。占用多半是 tsx watch 热重载窗口里旧进程还在收尾
 * （3s 兜底 + WS/SSE 排空），等它让出；超窗仍被占 = 真有另一个 daemon 在跑，
 * 明确报错退出，让用户裁决。
 */
async function acquirePort(): Promise<number> {
  if (await isPortFree(DEFAULT_PORT)) return DEFAULT_PORT;
  for (let waited = 0; waited < 20_000; waited += 500) {
    await new Promise((r) => setTimeout(r, 500));
    if (await isPortFree(DEFAULT_PORT)) {
      console.log('[dev] default port released after reload window — rebinding');
      return DEFAULT_PORT;
    }
  }
  console.error(
    `[dev] port ${DEFAULT_PORT} is held by another process (likely a running weave daemon). ` +
      'Refusing to start a second daemon on the same data directory — stop the other one first.',
  );
  process.exit(1);
}

async function main(): Promise<void> {
  // 三档目录搬迁（data/ local/ cache/）必须先于写状态与开库：库文件自己也在搬。
  ensureDataLayout();
  step('ensureDataLayout');
  reapOrphanSidecars();
  // 待还原单（设置页备份还原约下的）：开库前吞掉——换上包里的库再开。
  try {
    if (applyPendingRestore()) console.log('[dev] backup restore applied');
  } catch (e) {
    console.error('[dev] backup restore failed:', e);
  }
  const port = await acquirePort();
  writeDaemonState({
    pid: process.pid,
    port,
    startedAt: new Date().toISOString(),
  });

  const db = openDatabase();
  step('openDatabase');
  setDaemonSettingsDb(db); // 配置统一落库：settings 表直连本库（测试可注入覆盖）
  const bindHost = readDaemonSettingsSync().server?.bindHost ?? DEFAULT_BIND_HOST;
  // 单端口 HTTPS（2026-11-23 裁决）：证书是监听的前提，缺失/过期/IP 变了会重签。
  const { cert: ownCertPem } = await ensureDaemonCert();
  step('ensureDaemonCert');
  // 本机用户级受信任根（跨平台）：同证书只装一次（指纹标记），失败不拦启动。
  const certPath = path.join(getCertsDir(), 'host.crt');
  void installCertTrust(certPath);
  // Node 系子进程（agent 的 MCP http 客户端）默认不读 OS 信任库：注进本进程 env。
  process.env.NODE_EXTRA_CA_CERTS ??= certPath;
  const auth = new AuthService();
  if (auth.initialPassword) {
    console.log(`[dev] initial dashboard password: ${auth.initialPassword}`);
  }
  const projects = new ProjectRepository(db);
  // 索引快照是 cache 档：已删项目的快照没人再读，启动清一次（大仓库一份按 MB 计）。
  pruneFileIndexes(projects.list().map((p) => p.id));
  // git 安装的临时目录同理：崩溃残留没人删，启动清一次。
  pruneInstallTmp();
  const hookEvents = new HookEventRepository(db);
  // 升级前入库的开轮事件补算正文 hash：分批让出事件循环，失败不影响启动、下次启动续跑。
  void hookEvents.backfillPromptHash().catch(() => {});
  const libraries = new LibraryRepository(db);
  // 图② 装配：registry 注册运行时驱动 → adapters 由 events 能力槽派生
  //（== 旧 [new ClaudeCodeAdapter()]），resume 规格同源注入。
  const harnesses = createRuntimeRegistry();
  const adapters = harnesses.byCapability('events').flatMap((d) => d.events ?? []);
  const hookRegistry = new HookRuleRegistry(new HookRuleRepository(db));
  const hookDispatches = new HookDispatchRepository(db);
  const hookSessions = new SessionRepository(db);
  const hookBus = new HookEventBus();
  // 内置仓落地必须先于装载：内置规则包装载根与工具包扫描根都指向它。
  {
    const r = await ensureBuiltinMarket({ libraries });
    if (r.error) console.error(`[dev] builtin market unavailable: ${r.error}`);
    else if (r.changed) {
      console.log(
        `[dev] builtin market ${r.form === 'link' ? 'linked' : 'copied'} -> ${builtinMarketDir(libraries.dataRoot)}`,
      );
    }
  }
  const { loader: hookPlugins } = await loadAllPlugins(
    {
      rules: new HookRuleRepository(db),
      registry: hookRegistry,
      states: new PluginStateRepository(db),
      bus: hookBus,
      libraries,
    },
    projects.list(),
  );
  step('loadAllPlugins');
  {
    const rejected = hookPlugins.list().filter((p) => p.status === 'rejected');
    console.log(`[dev] plugins loaded: ${hookPlugins.list().length} (rejected: ${rejected.length})`);
    for (const r of rejected) console.log(`[dev]   rejected ${r.id}: ${r.error}`);
    // 扩展点⑧：插件声明的传输介质挂进「发送接收」服务
    registerPluginTransferMediums(hookPlugins.listTransferMediums());
  }
  hookPlugins.watchRoots(); // 热重载（dev 下改插件文件即时生效）
  // 「重新扫描」与 start.ts 同口径（dev 下也要能纳管运行期新建的根）
  const pluginManager: PluginManager = {
    list: () => hookPlugins.list(),
    setPluginEnabled: (id, enabled) => hookPlugins.setPluginEnabled(id, enabled),
    reloadAll: () => hookPlugins.reloadAll(),
    rescan: () => hookPlugins.rescanRoots(projects.list(), libraries),
  };
  // 批 10 工具包服务（loader 已就绪，直接挂载）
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
    plugins: hookPlugins,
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
  // session-orchestration 批 1（与 start.ts 同装配）：两域共享无头执行核。
  const headlessRunner = new HeadlessRunner();
  const hookRunner = new ResumeRunner({
    dispatches: hookDispatches,
    sessions: hookSessions,
    projects,
    bus: hookBus,
    // 批 4b：resume 规格来自 registry（缺省回落 CLAUDE_RESUME，行为不变）。
    resumeSpec: harnesses.get('claude')?.resume,
    headless: headlessRunner,
  });
  // 消息域（消息域重塑，与 start.ts 同装配）：纯递送管道 + 隐藏冲洗器 +
  // prompt 层② 终端兜底（随 settings 取后端）。
  // Agent Runtime（B1，与 start.ts 同装配）：supervisor 懒连 + 对账异步。
  const agentInstances = new AgentInstanceRepository(db);
  const sessionShares = new SessionShareRepository(db);
  const runtimeSup = new RuntimeSupervisor(agentInstances);
  // B3（与 start.ts 同装配）：终端流 Gateway。
  const terminalGateway = new TerminalGateway(runtimeSup);
  terminalGateway.start();
  void runtimeSup
    .reconcile()
    .then((r) => {
      if (r.failed.length > 0) {
        console.log(`[weave] runtime reconcile: ${r.failed.length} instance(s) failed (host was down)`);
      }
    })
    .catch((err) => {
      // 首拍失败多是启动期瞬时争用（如 database is locked）——措辞别咬死 unavailable。
      console.error(`[weave] runtime reconcile first pass failed (${err instanceof Error ? err.message : err}) — retrying in 30s`);
      runtimeSup.scheduleRetry(); // 30s 周期自愈，连上即停
    });
  runtimeSup.scheduleReconcile(); // 60s 周期对账（事件泵只覆盖在线窗口）
  // 连接真值与转换态进 SSE（资源卡 loading 的唯一真源；刷新由 GET /runtime/host 兜）
  runtimeSup.onState((s) => hookBus.emit({ kind: 'runtime.host', ...s, at: new Date().toISOString() }));
  step('supervisor kick');
  const messageDeliverer = new MessageDeliverer({
    sessions: hookSessions,
    projects,
    hookEvents,
    bus: hookBus,
    headless: headlessRunner,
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
    // 联邦跨机分流（F1，与 start.ts 同装配；peers 在下面构造，闭包惰性取）。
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
  step('deliverer wired');
  // session-orchestration 批 2（与 start.ts 同装配）：空闲订阅引擎。
  const sessionWatches = new SessionWatchRepository(db);
  const watchEngine = new WatchEngine({
    watches: sessionWatches,
    deliverer: messageDeliverer,
    sessions: hookSessions,
    bus: hookBus,
    livenessOf: combinedLivenessOf,
  });
  // Web Push 发送器（与生产入口同一装配）：fire 时向浏览器推送订阅投递。
  const pushSubscriptions = new PushSubscriptionRepository(db);
  const uploads = new UploadRepository(db);
  const widgetStates = new WidgetStateRepository(db);
  const pushNotifier = new PushNotifier({
    subscriptions: pushSubscriptions,
    sessions: hookSessions,
    bus: hookBus,
  });
  // 外发提醒通道（与 start.ts 同装配）。
  const notifyChannels = new NotifyChannelRepository(db);
  new NotifyFanout({
    channels: notifyChannels,
    bus: hookBus,
    labelOf: (sessionId) => hookSessions.getBySessionId(sessionId)?.title ?? sessionId.slice(0, 8),
    sessions: hookSessions,
    projects,
  });
  // 跨会话编排（与 start.ts 同装配）：定义 + 运行日志 + 引擎。
  const orchestrations = new OrchestrationRepository(db);
  const orchestrationRuns = new OrchestrationRunRepository(db);
  // RPG 域（RPG-1：与 start.ts 同装配）：角色/成长两行挂上即「已装」——dev 入口
  // 此前漏挂 → /rpg/* 在 dev 下恒 503（游戏视图停在「…」）。
  const rpgRoles = new RpgRoleRepository(db);
  // 超级代理项目物化（与 start.ts 同装配）：daemon 启动即建/刷新，失败不拦。
  void scaffoldCoordinator({ projects, roles: rpgRoles, orchestrations })
    .catch((err) => {
      console.error('[weave] superagent scaffold failed:', err instanceof Error ? err.message : err);
    })
    .then(() => syncProjectDirs(projects).catch(() => {}));
  const rpgGrowth = new RpgGrowthRepository(db);
  const rpgScores = new RpgScoreRepository(db);
  const rpgHexagram = new RpgHexagramRepository(db);
  const rpgAchievements = new RpgAchievementRepository(db);
  const rpgXp = new RpgXpRepository(db);
  // 跨机角色邀请（F2，与 start.ts 同装配）：对端 call rpg.invite 只落待确认记录。
  const rpgInvitations = new RpgInvitationRepository(db);
  // 联邦 peer 注册表（E3）：与 start.ts 同装配；call 转发是 F1 的门。
  const peers = new PeerRepository(db);
  step('repos + scaffold kick');
  // 会话转录探测（中断态）：与生产入口同一装配——见 start.ts 的说明。
  const sessionProbe = new SessionProbe(
    dbTranscriptPathResolver(hookEvents),
    // 换模型闩只在内存，重启即清零——回读库里这条会话最近一条落定事件补回来。
    dbModelFactResolver(hookEvents, (sessionId) => hookSessions.getBySessionId(sessionId)?.harness ?? null),
    // 档位/模式的事件账同样只在内存，重启后回读库里最近一条带值的事件补回。
    dbEffortResolver(hookEvents),
    dbModeResolver(hookEvents),
  );
  // 旁白增量监视（与生产入口同一装配）：hook 事件 = 「转录刚被写过」的信号，
  // 字节游标增量读、新段广播 narration.updated 帧（web 增量 append，不重拉不轮询）。
  // harness 归属走 livenessRowOf（getBySessionId 的行没有 harness——那是
  // listWithCounts/livenessRowOf 的计算字段，直接取恒 undefined、pump 恒早退）。
  const narrationWatcher = new NarrationWatcher(
    hookBus,
    (harness) => narrationSurfaceFor(isHarness(harness) ? harness : 'claude'),
    (sessionId) => sessionProbe.transcriptPathOf(sessionId),
    (sessionId) => hookSessions.livenessRowOf(sessionId)?.harness ?? null,
  );
  narrationWatcher.start();
  step('narration watcher');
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
  // 数据变更帧总线 + 终端世界隐藏刷新（角标 + 会话分块）：前端不再轮询，改由
  // 后端「有人看时每 30s 探一次、只在值变化时推」。探测要 spawn `wezterm cli`，
  // 绑 SSE 客户端数。
  // （提前建：questionTracker 的 onChange 回调在 seedFromDb 那一拍就会 emit。）
  const dataBus = new DataBus();
  const builtinMarketWatch = startBuiltinMarketWatch({
    libraries,
    onChange: async () => {
      dataBus.emit({ key: 'market' });
      dataBus.emit({ key: 'libraries' });
      await pluginManager.rescan();
      dataBus.emit({ key: 'toolkit' });
    },
    onError: (err) => console.error('[dev] builtin market sync failed:', err),
  }).catch((err) => {
    console.error('[dev] builtin market watch failed:', err);
    return null;
  });
  // 阻塞触发源（与生产入口同一装配）：编排引擎在下方才建，先留引用占位。
  const questionBlockedRef: {
    notify:
      | ((input: { sessionId: string; kind: 'question' | 'permission' | 'switch'; text: string }) => void)
      | null;
  } = { notify: null };
  // 阻塞问答跟踪（与生产入口同一装配）：内存状态机 + 重启恢复（落盘账 + seedFromDb）。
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
    join(hooksRoot(), 'question-pending.json'),
  );
  questionTracker.seedFromDb();
  step('questionTracker seed');
  // 会话活动跟踪（子 agent/后台 shell/任务清单的事件账；文件面在 activity 槽）。
  const activityTracker = new ActivityTracker({ sessions: hookSessions, hookEvents });
  activityTracker.seedFromDb();
  step('activityTracker seed');
  // 旁路会话历史（claude = /btw）：与生产入口同一装配——见 start.ts 的说明。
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
  // 重启恢复稳定窗（同 start.ts 口径）：answered 未落定的行重挂收尾计时。
  rearmSideSettles(sideQuestionDeps);
  const watch = new WatchService(projects);
  watch.start();
  step('watch.start');
  const terminalRefresher = new TerminalTopologyRefresher(
    async () => {
      const world = await readTerminalWorld(projects.list());
      // 角标口径：Web 终端的会话也算一个终端——headless 实例按项目并入（同 start.ts），
      // 判据单点 = 仓库 liveHeadlessCounts。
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
  runtimeSup.onStatusChange = () => {
    void terminalRefresher.refreshNow();
    // 实例起/停即时驱动会话域（与 start.ts 同装配）
    dataBus.emit({ key: 'sessions' });
    agentInstancesRefresher.tick();
    launchLiveRefresher.tick();
  };
  // 资源监控（§13.3）：与生产入口同一装配（见 start.ts 的说明）。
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
  // 会话存活（终端按钮图标）：与生产入口同一装配——被杀进程无 hook 事件，
  // GET 的 pidAlive 卡旧值；15s 一拍、值变才推判得动的绝对值快照。
  const livenessRefresher = new SnapshotRefresher(
    () => {
      const liveness = combinedLivenessOf();
      // headless 实例账并进判活（同 hooks-routes 的行级合成）：agy 无宿主注册表，
      // web PTY 实例的 running 态是 supervisor 事件账的权威——不并则 agy 会话的
      // 终端绿标与关 pane 按钮永不亮。
      const liveInstances = new Set(
        agentInstances
          .listHeadless()
          .filter((i) => i.harnessSessionId && (i.status === 'running' || i.status === 'starting'))
          .map((i) => i.harnessSessionId!),
      );
      const alive: Record<string, boolean> = {};
      for (const s of hookSessions.listWithCounts()) {
        const v = pidAliveOf(s, liveness) ?? (liveInstances.has(s.sessionId) ? true : null);
        if (v !== null) alive[s.sessionId] = v;
      }
      return { alive };
    },
    dataBus,
    { key: 'sessionLiveness', shouldRun: () => dataBus.hasSubscribers() },
  );
  livenessRefresher.start();
  // Web 终端实例锚点快照（与生产入口同一装配）：驱动前端 pane 账清陈旧实例 id。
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
  // 活 headless 实例快照（与生产入口同一装配）：未建档启动实例的可见性来源。
  // launch 域实例（harness='process'）不进这张帧——它们的可见性归 /launch/state
  //（进帧会冒充会话占位卡，2026-12-10 计划 B3）。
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
  // launch 实例的项目级活数角标：agentInstances 帧刻意排除 launch 实例
  //（会冒充会话占位卡），项目卡火箭按钮的角标走这条专用帧。
  // 快照查询是内存 SQLite 毫秒级；新 SSE 客户端接入时 server 会无条件补一帧
  //（launchLiveSnapshotOf），周期刷新器只管值变传播。
  const launchLiveSnapshotOf = () => ({
    live: agentInstances.liveLaunchCountsByProject(),
  });
  const launchLiveRefresher = new SnapshotRefresher(
    launchLiveSnapshotOf,
    dataBus,
    { key: 'launchLive', intervalMs: 5_000, shouldRun: () => dataBus.hasSubscribers() },
  );
  launchLiveRefresher.start();
  // 会话中断态（同上）：ESC 打断后多数连 Stop 都不发，只探看着还在跑的会话。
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
  // 推理档位（同生产入口）：`/effort` 在 hook 域零事件，只剩转录尾读一条事实源。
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
  // 会话活动（子 agent/shell/任务）：事件账已在 ingest 时就地更新，这里只兜「SubagentStop
  // 没到但文件面变了」的尾巴——失效帧让前端重拉 /activity 合账，不带快照。
  const activityRefresher = new SnapshotRefresher(
    () => {
      const out: Record<string, string> = {};
      for (const s of hookSessions.listWithCounts()) {
        if (s.turnOpen !== true) continue;
        const agentIds = [...activityTracker.agentsOf(s.sessionId).keys()];
        const taskIds = [...activityTracker.shellsOf(s.sessionId).keys()];
        if (agentIds.length === 0 && taskIds.length === 0) continue;
        out[s.sessionId] = `${agentIds.length}:${taskIds.length}`;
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
  // 在途消息角标（会话行）：无定时器——message.* 帧驱动重算、值变才推快照。
  const inflightRefresher = new InflightCountsRefresher(
    () => messageDeliverer.listInflightCounts(),
    () => messageDeliverer.listFailedCounts(),
    dataBus,
    hookBus,
  );
  // 本机身份（pairing 要约 / TOFU 对齐）：与 start.ts 同装配，证书就是主监听那份。
  const ownCert = ownCertPem;
  let mdnsAdvertiser: MdnsAdvertiser | null = null;
  let federationHeartbeat: FederationHeartbeat | null = null;
  const ownFingerprint = ownCert ? certFingerprint(ownCert) : null;
  // 编排边级提取（fork 无头回合）：与 start.ts 同装配，pipeline 引用占位后赋值。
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
  // 扩展域 fork 池（独立实例，与 start.ts 同装配）。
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
  // 条件边判断链（与 start.ts 同装配）：决策模型优先、fork 回落。编排引擎的
  // 判提合一批量档走裸通道（降级裁决收口在决策内核）。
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
  // 邀请选角内核（F2，与 start.ts 同装配）：决策模型优先 + fork 回落。
  const rpgCastKernel = createDecisionKernel({
    conditionJudge,
    fork: {
      supports: (sessionId) => edgeExtract.supports(sessionId),
      extract: (input) => edgeExtract.run(input),
    },
  });
  // 判死拉起 = 共享工厂（session-open.ts，与 start.ts 同一份）：编排引擎的
  // 「目标会话没开就拉起来」用它（判据、预算、单飞只有一处）。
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
  // 编排引擎（与 start.ts 同装配）：判死拉起终端 + 30s cron 一拍。
  const orchestrationEngine = new OrchestrationEngine({
    orchestrations,
    runs: orchestrationRuns,
    deliverer: messageDeliverer,
    sessions: hookSessions,
    bus: hookBus,
    supportsExtract: (sessionId) => edgeExtract.supports(sessionId),
    extract: (input) => edgeExtract.run(input),
    decisionModel,
    // 记忆出口写盘面（与 start.ts 同装配）：判决落进编排项目自己的记忆文件。
    deliverVerdict: createMemoryExit({ projects, sinkFor: memorySinkFor }).deliverVerdict,
    // 人在场闸（与 start.ts 同口径）：目标闲着且用户刚在看 → defer 搭车。
    deferWhenUserPresent: true,
    ensureOpen,
    channelById: (id) => notifyChannels.getById(id),
  });
  orchestrationEngine.rearm();
  // 阻塞触发源接线：会话挂起等人 → 引擎按 onBlocked 节点触发下游（问题原文作 {upstream}）。
  questionBlockedRef.notify = (input) => orchestrationEngine.onQuestionBlocked(input);
  // goal 驱动循环（G6 批4b，与 start.ts 同装配）：回合账归 ingest 落库，节拍 30s。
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
  // 周期任务（编排 cron / 反向挤掉 / goal 驱动）——装配归 wireDaemonPeriodics 单点
  wireDaemonPeriodics({
    orchestrationEngine,
    goalEngine: rpgGoalEngine,
    displace: { agentInstances, runtimeSupervisor: runtimeSup, messageDeliverer },
  });
  // 会话扩展点引擎（与 start.ts 同装配）：turn-end/idle 两点 × session/webhook 两端点。
  const extensionBindings = new ExtensionBindingRepository(db);
  const extensionExecutions = new ExtensionExecutionRepository(db);
  const extensionEngine = new ExtensionEngine({
    bindings: extensionBindings,
    executions: extensionExecutions,
    deliverer: messageDeliverer,
    sessions: hookSessions,
    hookEvents,
    bus: hookBus,
    kernel: createDecisionKernel({
      fork: {
        supports: (sessionId) => extensionEdgeExtract.supports(sessionId),
        extract: (input) => extensionEdgeExtract.run(input),
      },
    }),
    supportsExtract: (sessionId) => extensionEdgeExtract.supports(sessionId),
    staleMs: readDaemonSettingsSync().extensions?.staleMs,
  });
  step('engines wired');
  // 项目行「有更新待同步」角标：项目插件根变更（plugin.reloaded）重算、值变才推。
  // dev 入口没有 SyncScheduler（自动同步不在此跑），故只有事件与新客户端两个触发源。
  const updatesFingerprints = new FingerprintCache();
  const updatesRefresher = new ProjectUpdatesRefresher(
    () => detectProjectUpdateCounts(projects.list(), libraries.list(), updatesFingerprints),
    dataBus,
    hookBus,
    () => dataBus.hasSubscribers(),
  );
  // 空会话自动清理（与生产入口同一装配点）：dev 入口此前漏挂 → 只残留一条
  // SessionStart 的会话在 dev 下永不消失，一直挂在会话列表里显示「就绪」。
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
    probe: sessionProbe,
    uploads,
    uploadSessions: defaultUploadSessions,
    livenessOf: combinedLivenessOf,
  });
  // 会话自动拉起（与生产入口同一装配点）：非正常结束 / 带定时任务的 Runtime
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
  // statusline 渲染缓存（与生产入口同一装配点）：helper 是短命进程，缓存没人管
  // 就会只增不减（旧版散在系统临时目录，实测两天 1151 个文件）。
  startStatuslineCacheSweeper();
  // launch 条目 Host 自启（与生产入口同一装配点，2026-12-10 计划 §7）：封装存在
  // 的理由是入口漂移（SessionSweeper 同款）——挂 autostart 只许经 startLaunchAutostart。
  startLaunchAutostart({ projects, agentInstances, runtimeSupervisor: runtimeSup } as Parameters<typeof startLaunchAutostart>[0]);
  // B5 并回走合并梯（G6 前置小批，与生产入口同一装配）：临时 merge worktree 里
  // 跑梯 + 主干普通 merge。sweeper 与冲突重试路由共用同一实现。
  const worktreeMergeViaLadder = (projectPath: string, entry: SessionWorktreeEntry) =>
    mergeSessionWorktreeViaLadder(
      { exec: defaultWorktreeGitExec, ladder: new MergeLadderRepository(db) },
      projectPath,
      entry,
    );
  // 会话 worktree 并回扫描（B5 最小切片，与生产入口同一装配）：退出事件落库后
  // 15s 内把分支并回主干；重启恢复同一条路（登记在 cache，第一拍接上）。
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
  step('sweepers start');
  // hook 文件管道（mirror 镜像 + inbox 消费线程）：与 start.ts 共用同一装配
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
  step('hook pipeline wired');
  const staticDir = resolveStaticDir();
  // shutdown 定义在下方（要等各子系统都建好）：路由经这个容器拿到它
  const shutdownRef: { fn?: () => void } = {};

  // 每日自动备份（配置面）：引擎 + 每分钟一看的调度（settings backup 段）。
  const backupEngine = new BackupEngine({
    db,
    onChange: () => dataBus.emit({ key: 'backupStatus', payload: { status: backupEngine.status } }),
  });
  // 项目迁移引擎（复制语义）：与 start.ts 同一份装配。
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

  // handler 单独建一次（唯一 HTTPS 监听）。
  let beginDrain: (() => void) | null = null;
  const serverDeps: WeaveServerDeps = {
    projects,
    port,
    watch,
    hookEvents,
    adapters,
    harnesses,
    libraries,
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
    dashboardRate,
    toolkit,
    backupEngine,
    moveEngine,
    auth,
    requestShutdown: () => shutdownRef.fn?.(),
    // 未建档实例（占位会话）解析：读端点会话归属闸与投递器同一份（活实例即会话）。
    unboundInstanceOf: messageDeliverer.unboundInstanceOf,
  };
  const requestHandler = weaveRequestHandler(serverDeps);
  beginDrain = requestHandler.beginDrain;
  // 唯一网络面 = 单端口 HTTPS（2026-11-23 裁决 HTTP 下线）。
  const server = await createDaemonServer(requestHandler);
  step('https server created');
  // WS upgrade 统一路由（与 start.ts 同装配）：终端流 + 画面流。
  attachDaemonWebSockets(server, serverDeps, {
    auth,
    runtimeSupervisor: runtimeSup,
    agentInstances,
    shareAuth: shareAccessVerifierOf({ auth, sessionShares }),
    gateway: terminalGateway,
  });

  // mTCP 发现（E3，与 start.ts 同装配）：联邦/广播开关开着才播；只广播不接收
  // 执行，安全面不变。
  const fed = readDaemonSettingsSync().federation;
  if (fed?.discovery) {
    mdnsAdvertiser = startMdnsAdvertiser({
      httpsPort: port,
      certPem: ownCert,
      hostname: os.hostname(),
    });
  }
  // 心跳出站（F1，与 start.ts 同装配）：联邦总闸开着才跑（关联邦 = 零网络活动）。
  if (fed?.enabled) {
    federationHeartbeat = startFederationHeartbeat({
      peers,
      tokenDir: getPeerTokensDir(),
    });
  }

  const shutdown = (killHost?: boolean): void => {
    // 只收「用户显式停机」（POST /daemon/shutdown，stop 传 killHost=true）：
    // tsx watch 热重载走 SIGTERM 也进这里，杀了 Host 终端会全断——不杀，残留
    // Host 由空闲自退兜底（有活实例时一直活着，代码也是旧的——用户停机才换血）。
    if (killHost) void runtimeSup.shutdownHost();
    runtimeSup.stop();
    terminalRefresher.stop();
    previewRefresher.stop();
    livenessRefresher.stop();
    webInstanceRefresher.stop();
    interruptRefresher.stop();
    effortRefresher.stop();
    launchLiveRefresher.stop();
    shutdownPetWindow();
    stopShutdownSentinel();
    // 在飞子进程（中继 / headless 回合）随 daemon 一起收：不留孤儿占资源
    headlessRunner.killAll();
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
    // WAL 并回主库再退（与生产入口同口径）：升级/重启后不必回放孤儿 -wal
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
  // SIGTERM = tsx watch 改码重启（热重载，终端要续——不杀 Host）；
  // SIGINT = 用户 Ctrl+C（`pnpm dev:server` 的收工手势，= 显式停机，杀）。
  process.on('SIGTERM', () => shutdown());
  process.on('SIGINT', () => shutdown(true));
  startShutdownSentinel(shutdown);

  server.listen(port, bindHost, () => {
    step('listening');
    writeDaemonState({ pid: process.pid, port, startedAt: new Date().toISOString(), host: bindHost });
    console.log(`[dev] weave daemon listening on https://${bindHost}:${port}`);
    console.log(`[dev] cli/dashboard local url: https://${DAEMON_HOST}:${port}`);
    console.log(`[dev] child-session marker stripped: ${hadChildMarker}`);
    if (staticDir) console.log(`[dev] static: ${staticDir}`);
    else console.log('[dev] static: (web/dist not built — run pnpm build:web)');
    // 桌面宠物：播种内置默认宠后按 settings 拉窗（与 start.ts 同口径）。
    void seedBuiltinPets().then(() => {
      openPetWindow({ baseUrl: `https://localhost:${port}`, auth });
    });
  });
}

main();
