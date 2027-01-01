import os from 'node:os';
import type { WeaveServerDeps } from './server.js';
import { PluginStateRepository } from '../repositories/plugin-states.js';
import { mergedTerminalChannel } from '../runtime/terminal-channel.js';
import { promptTerminalChannel } from './opener.js';
import { getPeerTokensDir } from '../db/paths.js';
import { readDaemonSettingsSync } from './settings.js';
import { SessionArtifactsService } from './session-artifacts.js';

/** 启动装配：把各子系统收拢成 server 依赖对象（boot.ts 拆出）。 */
export interface BootServerDepsInput {
  projects: WeaveServerDeps['projects'];
  port: number;
  watch: WeaveServerDeps['watch'];
  hookEvents: WeaveServerDeps['hookEvents'];
  dbReads?: WeaveServerDeps['dbReads'];
  adapters: WeaveServerDeps['adapters'];
  harnesses: WeaveServerDeps['harnesses'];
  libraries: WeaveServerDeps['libraries'];
  fingerprintCache: WeaveServerDeps['fingerprintCache'];
  staticDir: WeaveServerDeps['staticDir'];
  hookRegistry: WeaveServerDeps['hookRegistry'];
  hookDispatches: WeaveServerDeps['hookDispatches'];
  hookSessions: WeaveServerDeps['hookSessions'];
  hookBus: WeaveServerDeps['hookBus'];
  dataBus: WeaveServerDeps['dataBus'];
  terminalRefresher: WeaveServerDeps['terminalRefresher'];
  previewRefresher: WeaveServerDeps['previewRefresher'];
  interruptRefresher: WeaveServerDeps['interruptRefresher'];
  effortRefresher: WeaveServerDeps['effortRefresher'];
  livenessRefresher: WeaveServerDeps['livenessRefresher'];
  sessionProbe: WeaveServerDeps['sessionProbe'];
  sessionArtifacts?: WeaveServerDeps['sessionArtifacts'];
  transcriptStore: WeaveServerDeps['transcriptStore'];
  inflightRefresher: WeaveServerDeps['inflightRefresher'];
  updatesRefresher: WeaveServerDeps['updatesRefresher'];
  launchLiveSnapshotOf: WeaveServerDeps['launchLiveSnapshotOf'];
  agentInstancesSnapshotOf: WeaveServerDeps['agentInstancesSnapshotOf'];
  hookDispatcher: WeaveServerDeps['hookDispatcher'];
  hookRunner: WeaveServerDeps['hookRunner'];
  messageDeliverer: NonNullable<WeaveServerDeps['messageDeliverer']>;
  ensureOpen: WeaveServerDeps['ensureOpen'];
  worktreeMergeViaLadder: WeaveServerDeps['mergeViaLadder'];
  agentInstances: NonNullable<WeaveServerDeps['agentInstances']>;
  runtimeSup: WeaveServerDeps['runtimeSupervisor'];
  terminalGateway: WeaveServerDeps['terminalGateway'];
  uploads: WeaveServerDeps['uploads'];
  questionTracker: WeaveServerDeps['questionTracker'];
  activityTracker: WeaveServerDeps['activityTracker'];
  activityFactsCache?: WeaveServerDeps['activityFactsCache'];
  sideQuestionDeps: WeaveServerDeps['sideQuestions'];
  sessionWatches: WeaveServerDeps['sessionWatches'];
  requestShutdown: () => void;
  bootReadiness: NonNullable<WeaveServerDeps['bootReadiness']>;
  watchEngine: WeaveServerDeps['watchEngine'];
  orchestrations: WeaveServerDeps['orchestrations'];
  orchestrationRuns: WeaveServerDeps['orchestrationRuns'];
  orchestrationEngine: WeaveServerDeps['orchestrationEngine'];
  conditionJudge: WeaveServerDeps['conditionJudge'];
  decisionModel?: WeaveServerDeps['decisionModel'];
  extensionBindings: WeaveServerDeps['extensionBindings'];
  extensionExecutions: WeaveServerDeps['extensionExecutions'];
  extensionEngine: WeaveServerDeps['extensionEngine'];
  peers: WeaveServerDeps['peers'];
  ownCert: WeaveServerDeps['ownCertPem'];
  ownCa: WeaveServerDeps['ownCaPem'];
  ownFingerprint: WeaveServerDeps['ownFingerprint'];
  pushSubscriptions: WeaveServerDeps['pushSubscriptions'];
  pushNotifier: WeaveServerDeps['pushNotifier'];
  widgetStates: WeaveServerDeps['widgetStates'];
  notifyChannels: WeaveServerDeps['notifyChannels'];
  sessionShares: WeaveServerDeps['sessionShares'];
  rpgRoles: WeaveServerDeps['rpgRoles'];
  rpgGrowth: WeaveServerDeps['rpgGrowth'];
  rpgScores: WeaveServerDeps['rpgScores'];
  rpgHexagram: WeaveServerDeps['rpgHexagram'];
  rpgAchievements: WeaveServerDeps['rpgAchievements'];
  rpgXp: WeaveServerDeps['rpgXp'];
  rpgInvitations: WeaveServerDeps['rpgInvitations'];
  rpgCastKernel: WeaveServerDeps['rpgCastKernel'];
  systemLogs: WeaveServerDeps['systemLogs'];
  dashboardPusher: { attach(): void };
  metricsSampler: { attach(): void };
  pluginManager: WeaveServerDeps['hookPlugins'];
  hookPipeline: { mirror: WeaveServerDeps['hookMirror'] };
  db: ConstructorParameters<typeof PluginStateRepository>[0];
  toolkit: WeaveServerDeps['toolkit'];
  backupEngine: WeaveServerDeps['backupEngine'];
  moveEngine: WeaveServerDeps['moveEngine'];
  auth: WeaveServerDeps['auth'];
  architecture: WeaveServerDeps['architecture'];
  sessionContexts?: WeaveServerDeps['sessionContexts'];
}

export function buildServerDeps(input: BootServerDepsInput): WeaveServerDeps {
  const {
    projects,
    port,
    watch,
    hookEvents,
    dbReads,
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
    sessionArtifacts: sessionArtifactsIn,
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
    requestShutdown,
    bootReadiness,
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
    ownCa,
    ownFingerprint,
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
    backupEngine,
    moveEngine,
    auth,
    architecture,
    sessionContexts,
  } = input;
  const sessionArtifacts =
    sessionArtifactsIn ??
    (hookEvents && hookSessions
      ? new SessionArtifactsService({
          db,
          events: hookEvents,
          projects,
          sessions: hookSessions,
          transcriptPathOf: (sessionId) => sessionProbe?.transcriptPathOf(sessionId) ?? null,
          onChanged: (sessionId) => dataBus?.emit({ key: 'sessionArtifacts', payload: { sessionId } }),
        })
      : undefined);
  return {
    projects,
    port,
    watch,
    hookEvents,
    dbReads,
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
    transcriptStore,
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
    activityFactsCache,
    sessionArtifacts,
    runtimeSupervisor: runtimeSup,
    agentInstances,
    terminalGateway,
    sideQuestions: sideQuestionDeps,
    sessionWatches,
    requestShutdown,
    bootReadiness,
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
    peerTokensDir: getPeerTokensDir(),
    ownCertPem: ownCert,
    ownCaPem: ownCa,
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
    systemLogs,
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
    architecture,
    sessionContexts,
    // 未建档实例（占位会话）解析：读端点会话归属闸与投递器同一份（活实例即会话）。
    unboundInstanceOf: messageDeliverer.unboundInstanceOf,
  };
}
