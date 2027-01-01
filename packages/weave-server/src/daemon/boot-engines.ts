import type { DatabaseSync } from 'node:sqlite';
import { isHarness } from '@weavecode/core';
import type { HarnessRegistry } from '@weavecode/harness';
import type { ProjectRepository } from '../repositories/projects.js';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { SessionRow } from '../repositories/session-rows.js';
import type { OrchestrationRepository, OrchestrationRunRepository } from '../repositories/orchestrations.js';
import type { RpgRoleRepository } from '../rpg/roles.js';
import type { NotifyChannelRepository } from '../repositories/notify-channels.js';
import type { AgentInstanceRepository } from '../repositories/agent-instances.js';
import type { RuntimeSupervisor } from '../runtime/supervisor.js';
import type { HookEventBus } from '../hooks/bus.js';
import type { HookRuleRegistry } from '../hooks/registry.js';
import type { HookDispatcher } from '../hooks/dispatcher.js';
import type { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import type { HeadlessRunner } from '../hooks/headless-runner.js';
import type { MessageDeliverer } from '../hooks/message-deliverer.js';
import type { QuestionTracker } from '../hooks/question-tracker.js';
import type { ActivityTracker } from '../hooks/activity-tracker.js';
import type { SideQuestionRepository } from '../repositories/side-questions.js';
import type { SideQuestionDeps } from '../hooks/side-questions.js';
import type { DashboardRateCache } from '../hooks/dashboard-rate.js';
import type { SessionWatchRepository } from '../repositories/session-watches.js';
import type { UploadRepository } from '../repositories/uploads.js';
import type { WatchEngine } from '../hooks/watch-engine.js';
import type { SessionProbe } from './session-probe.js';
import type { TranscriptStoreService } from './transcript-store.js';
import type { DataBus } from './data-bus.js';
import type { TerminalTopologyRefresher } from './terminal-topology-refresher.js';
import { claimSideAnswer } from '../hooks/side-questions.js';
import { syntheticSessionIds } from '../hooks/synthetic-sessions.js';
import type { ActivityFactsCache } from '@weavecode/harness';
import { activitySurfaceFor, memorySinkFor, messagingSurfaceFor } from '../surfaces.js';
import { createEdgeExtract } from '../hooks/edge-extract.js';
import { createMemoryExit } from '../hooks/memory-exit.js';
import { createEnsureOpen } from './session-open.js';
import { readDecisionJudgeConfig } from './decision-config.js';
import { DEFAULT_MEMORY_PRESSURE_SETTINGS, readDaemonSettingsSync } from './settings.js';
import { combinedLivenessOf } from './liveness.js';
import { hooksRoot } from '../hooks/mirror.js';
import { defaultUploadSessions } from './upload-sessions.js';
import { createDecisionKernel, createForkConditionJudge } from '../hooks/decision-kernel.js';
import { createDecisionConditionJudge, createDecisionModelTier } from '../hooks/decision-judge.js';
import { OrchestrationEngine } from '../hooks/orchestration-engine.js';
import { ExtensionEngine } from '../hooks/extension-engine.js';
import { RpgGoalEngine } from '../rpg/goal-engine.js';
import { RpgGoalRepository } from '../rpg/goals.js';
import { RpgExpeditionRepository } from '../rpg/expedition-repo.js';
import { RpgRoutingDecisionRepository } from '../rpg/routing.js';
import { RpgProfileRepository } from '../rpg/profile.js';
import { MergeLadderRepository } from '../rpg/merge-ladder.js';
import { mergeSessionWorktreeViaLadder, rebindExpeditionOnClaim } from '../rpg/expedition-session.js';
import {
  ExtensionBindingRepository,
  ExtensionExecutionRepository,
} from '../repositories/extension-bindings.js';
import { wireDaemonPeriodics } from './periodics.js';
import { startSessionSweeper } from '../hooks/session-sweeper.js';
import { startSessionReviver } from '../hooks/session-reviver.js';
import { startSessionMemoryPressureEvictor } from '../hooks/session-memory-pressure.js';
import { isSessionActivelyViewed } from '../hooks/session-presence.js';
import type { TerminalGateway } from '../runtime/terminal/session-gateway.js';
import { sessionIdleRetentionMs } from '../repositories/session-retention.js';
import type { DbReadWorker } from '../db/read-worker.js';
import { startStatuslineCacheSweeper } from '../statusline/cache-sweeper.js';
import { startLaunchAutostart } from '../launch/autostart.js';
import {
  defaultWorktreeGitExec,
  startWorktreeMergeSweeper,
  type SessionWorktreeEntry,
} from './worktree.js';
import { wireHookFilePipeline } from './hook-pipeline.js';
import { deleteSessionArtifacts, type SessionArtifactsService } from './session-artifacts.js';
import type { BootScope } from './boot-tree.js';
import type { SystemLogStore } from './system-log.js';
import type { SessionProjectContextService } from './session-context.js';

/** 系统关键日志的事件源接线：实例退出/出错 + Runtime Host 连接变化。 */
export function startSystemLogFeed(deps: {
  systemLogs: SystemLogStore;
  runtimeSup: Pick<RuntimeSupervisor, 'onEvent' | 'onState'>;
  agentInstances: Pick<AgentInstanceRepository, 'get'>;
  sessions: Pick<SessionRepository, 'getBySessionId'>;
}): void {
  const { systemLogs, runtimeSup, agentInstances, sessions } = deps;
  runtimeSup.onEvent((frame) => {
    const instanceId = String(frame.instanceId ?? '');
    if (instanceId && frame.type === 'instance.exited') {
      const inst = agentInstances.get(instanceId);
      const sess = inst?.harnessSessionId ? sessions.getBySessionId(inst.harnessSessionId) : undefined;
      const exitCode = Number(frame.exitCode ?? 0);
      systemLogs.emit({
        level: exitCode === 0 ? 'info' : 'warn',
        category: 'session',
        code: 'session.instance_exited',
        title: exitCode === 0 ? `会话实例已退出 ${sessionLabelOf(sess, inst, instanceId)}` : `会话实例异常退出 ${sessionLabelOf(sess, inst, instanceId)}（exit ${exitCode}）`,
        ...(sess?.projectId != null ? { projectId: sess.projectId } : {}),
        ...(sess ? { sessionId: sess.sessionId } : {}),
        ...(sess?.title ? { sessionTitle: sess.title } : {}),
        meta: { instanceId, exitCode },
      });
    } else if (instanceId && frame.type === 'instance.error') {
      const inst = agentInstances.get(instanceId);
      const sess = inst?.harnessSessionId ? sessions.getBySessionId(inst.harnessSessionId) : undefined;
      systemLogs.emit({
        level: 'error',
        category: 'session',
        code: 'session.instance_error',
        title: `会话实例出错 ${sessionLabelOf(sess, inst, instanceId)}`,
        detail: String(frame.error ?? 'instance error'),
        ...(sess?.projectId != null ? { projectId: sess.projectId } : {}),
        ...(sess ? { sessionId: sess.sessionId } : {}),
        ...(sess?.title ? { sessionTitle: sess.title } : {}),
        meta: { instanceId },
      });
    }
  });
  let prevConnected: boolean | null = null;
  runtimeSup.onState((s) => {
    if (prevConnected === s.connected) return;
    // 首拍只记基线：启动时的初连不算事件
    if (prevConnected !== null) {
      systemLogs.emit({
        level: s.connected ? 'info' : 'warn',
        category: 'host',
        code: s.connected ? 'host.connected' : 'host.disconnected',
        title: s.connected ? 'Runtime Host 已连接' : 'Runtime Host 连接断开',
        meta: { phase: s.phase },
      });
    }
    prevConnected = s.connected;
  });
}

function sessionLabelOf(
  sess: { sessionId: string; title: string | null } | undefined,
  inst: { harnessSessionId?: string } | null,
  instanceId: string,
): string {
  if (sess?.title) return `「${sess.title}」`;
  return sess?.sessionId ?? inst?.harnessSessionId ?? instanceId;
}

/** 启动装配的引擎/管线族（boot.ts 拆出；编排/扩展/RPG 引擎、清扫器与 hook 管道）。 */
export interface DaemonEnginesDeps {
  db: DatabaseSync;
  tree?: BootScope;
  projects: ProjectRepository;
  hookEvents: HookEventRepository;
  hookSessions: SessionRepository;
  dbReads?: DbReadWorker;
  hookRegistry: HookRuleRegistry;
  hookDispatcher: HookDispatcher;
  hookDispatches: HookDispatchRepository;
  harnesses: HarnessRegistry;
  hookBus: HookEventBus;
  dataBus: DataBus;
  headlessRunner: HeadlessRunner;
  messageDeliverer: MessageDeliverer;
  questionTracker: QuestionTracker;
  activityTracker: ActivityTracker;
  activityFactsCache?: ActivityFactsCache;
  sessionArtifacts?: SessionArtifactsService;
  sideQuestions: SideQuestionRepository;
  sideQuestionDeps: SideQuestionDeps;
  dashboardRate: DashboardRateCache;
  systemLogs?: SystemLogStore;
  sessionWatches: SessionWatchRepository;
  uploads: UploadRepository;
  watchEngine: WatchEngine;
  sessionProbe: SessionProbe;
  transcriptStore?: TranscriptStoreService;
  agentInstances: AgentInstanceRepository;
  runtimeSup: RuntimeSupervisor;
  terminalGateway?: Pick<TerminalGateway, 'hasClients'>;
  terminalRefresher: TerminalTopologyRefresher;
  orchestrations: OrchestrationRepository;
  orchestrationRuns: OrchestrationRunRepository;
  rpgRoles: RpgRoleRepository;
  notifyChannels: NotifyChannelRepository;
  classifyRef: { run: ((input: { sessionId: string; prompt: string }) => Promise<string | null>) | null };
  questionBlockedRef: {
    notify:
      | ((input: { sessionId: string; kind: 'question' | 'permission' | 'switch'; text: string }) => void)
      | null;
  };
  /** tracker seed 完成闸：hook ingest 等它跑完再处理（不重放/新事件交错）。 */
  ingestGate?: Promise<void>;
  architectureHookContext?: (projectId: number) => Promise<string | null>;
  architecture?: { setDecisionModel(model: unknown): void; reconcileAllWorkspaces(): Promise<void>; };
  sessionContexts?: SessionProjectContextService;
  }

export function createDaemonEngines(deps: DaemonEnginesDeps) {
  const {
    db,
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
    sessionArtifacts,
    sideQuestions,
    sideQuestionDeps,
    dashboardRate,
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
  } = deps;

  // 编排边级提取（fork 无头回合）：合成名单经 hookPipeline 推给消费线程过滤；
  // pipeline 在引擎之后装配，用引用占位（提取跑起来时必然已赋值）。
  const enginesMark = deps.tree?.section('engines', '编排/扩展/RPG 引擎装配');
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
  const readDecisionConfig = async () => readDecisionJudgeConfig();
  const conditionJudge = createDecisionConditionJudge({
    config: readDecisionConfig,
    fallback: createForkConditionJudge({
      supports: (sessionId) => edgeExtract.supports(sessionId),
      extract: (input) => edgeExtract.run(input),
    }),
  });
  const decisionModel = createDecisionModelTier({ config: readDecisionConfig });
  deps.architecture?.setDecisionModel(decisionModel);
  // 判死拉起 = 共享工厂（session-open.ts）：编排引擎的「目标会话没开就拉起来」
  // 用它（判据、预算、单飞只有一处；路由侧 openSessionTerminal 同源）。
  const ensureOpen = createEnsureOpen({
    hookSessions,
    hookEvents,
    dbReads: deps.dbReads,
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
  enginesMark?.end();
  const periodics = wireDaemonPeriodics({
    orchestrationEngine,
    goalEngine: rpgGoalEngine,
    displace: { agentInstances, runtimeSupervisor: runtimeSup, messageDeliverer },
  });
  const backgroundWiringMark = deps.tree?.section('background-wiring', '清扫器与自动拉起装配');
  // 带定时任务（快照 + durable 文件面兜底）：清扫器 / 内存压力 / 自动拉起共用一份。
  const sessionHasScheduledTasks = async (row: {
    sessionId: string;
    harness?: SessionRow['harness'];
    projectId?: number | null;
  }): Promise<boolean> => {
    if (activityTracker.cronsOf(row.sessionId).length > 0) return true;
    if (!row.harness || !isHarness(row.harness)) return false;
    const surface = activitySurfaceFor(row.harness);
    if (!surface?.kinds.includes('crons')) return false;
    const projectPath = row.projectId == null ? undefined : projects.getById(row.projectId)?.path;
    try {
      if (surface.sessionCrons) {
        return (
          (await surface.sessionCrons({ sessionId: row.sessionId, projectPath }, deps.activityFactsCache))
            .length > 0
        );
      }
      const face = await surface.sessionActivity(
        {
          sessionId: row.sessionId,
          transcriptPath: sessionProbe.transcriptPathOf(row.sessionId),
          projectPath,
        },
        deps.activityFactsCache,
      );
      return (face?.crons?.length ?? 0) > 0;
    } catch {
      return true;
    }
  };
  // 空会话自动清理 + statusline 缓存回收：首轮 sweep 是同步重活，listen 后由
  // boot 的后台任务调用（不拦首屏）。
  const startBackgroundSweepers = (): void => {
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
      transcriptStore,
      artifacts: sessionArtifacts ?? { deleteBySession: (sessionId) => deleteSessionArtifacts(db, sessionId) },
      sessionContexts: deps.sessionContexts,
      uploads,
      uploadSessions: defaultUploadSessions,
      livenessOf: combinedLivenessOf,
      // 列表收纳的自动关 pane：超收纳天数还开着终端的会话收尾（会话行保留）
      archiveCloser: messageDeliverer,
      archiveDays: () => readDaemonSettingsSync().sessions?.archiveDays ?? 5,
      isScheduled: (sessionId) => activityTracker.cronsOf(sessionId).length > 0,
      isScheduledAsync: sessionHasScheduledTasks,
      terminalRefresher,
      onPurged: () => dataBus.emit({ key: 'sessions' }),
      ...(deps.dbReads
        ? {
            listSessionsAsync: () =>
              deps
                .dbReads!.listWithCounts(undefined, undefined, null, sessionIdleRetentionMs())
                .catch(() => hookSessions.listWithCounts()),
          }
        : {}),
    });
    startStatuslineCacheSweeper();
    startSessionMemoryPressureEvictor({
      settings: () =>
        readDaemonSettingsSync().sessions?.memoryPressure ?? DEFAULT_MEMORY_PRESSURE_SETTINGS,
      listSessions: deps.dbReads
        ? () =>
            deps
              .dbReads!.listWithCounts(undefined, undefined, null, sessionIdleRetentionMs())
              .catch(() => hookSessions.listWithCounts())
        : () => hookSessions.listWithCounts(),
      livenessOf: combinedLivenessOf,
      hasRunningActivity: (sessionId) => {
        for (const a of activityTracker.agentsOf(sessionId).values()) {
          if (a.status === 'running') return true;
        }
        for (const s of activityTracker.shellsOf(sessionId).values()) {
          if (s.status === 'running') return true;
        }
        for (const m of activityTracker.monitorsOf(sessionId).values()) {
          if (m.status === 'running') return true;
        }
        for (const w of activityTracker.workflowsOf(sessionId).values()) {
          if (w.status === 'running') return true;
        }
        return false;
      },
      pendingIds: () =>
        new Set((questionTracker.snapshot() ?? []).map((entry) => entry.sessionId)),
      runningDispatchIds: () =>
        new Set(
          (hookDispatches.list({ status: 'running', limit: 200 }) ?? [])
            .map((d) => d.sessionId)
            .filter((id): id is string => typeof id === 'string' && id !== ''),
        ),
      cronCountOf: (sessionId) => activityTracker.cronsOf(sessionId).length,
      hasAttachedTerminal: (sessionId) =>
        agentInstances
          .liveBySession(sessionId)
          .some((inst) => terminalGateway?.hasClients(inst.id) === true),
      isActivelyViewed: (sessionId) => isSessionActivelyViewed(sessionId),
      turnOpenOf: (sessionId) => hookSessions.turnOpenOf(sessionId),
      hasScheduledTasks: sessionHasScheduledTasks,
      stopSession: async (sessionId) => {
        const live = agentInstances.liveBySession(sessionId);
        if (live.length > 0) {
          let killedInstances = 0;
          for (const inst of live) {
            try {
              await runtimeSup.killInstance(inst.id);
              killedInstances++;
            } catch {
              /* Host 侧实例已退出/失联：继续收其余实例 */
            }
          }
          if (killedInstances > 0) return { ok: true };
        }
        return messageDeliverer.closePane(sessionId);
      },
      log: (message) => console.log(`[weave] memory-pressure: ${message}`),
      onSystemEvent: (event) => deps.systemLogs?.emit(event),
      onChange: () => {
        dataBus.emit({ key: 'sessions' });
        void terminalRefresher?.refreshNow();
      },
    });
  };
  // 会话自动拉起（与 dev 入口同一装配点）：非正常结束 / 带定时任务的 Runtime
  // Host 会话，daemon 重启后自动 resume（外部终端形态不拉、主动中断默认不拉）。
  const reviverHandle = startSessionReviver({
    sessions: hookSessions,
    cronsOf: (id) => activityTracker.cronsOf(id),
    hasScheduledTasks: sessionHasScheduledTasks,
    interruptedAt: (id, at) => sessionProbe.interruptedAt(id, at),
    lastMainEventAtOf: (id) => hookSessions.lastMainEventAtOf(id),
    headlessBindingOf: (id) => agentInstances.headlessBindingOf(id),
    ensureOpen,
    onOpening: (sessionId) =>
      hookBus.emit({
        kind: 'message.opening',
        sessionId,
        targets: [sessionId],
        at: new Date().toISOString(),
      }),
    livenessOf: combinedLivenessOf,
    ...(deps.dbReads
      ? {
          listSessionsAsync: () =>
            deps
              .dbReads!.listWithCounts(undefined, undefined, null, sessionIdleRetentionMs())
              .catch(() => hookSessions.listWithCounts()),
          lastMainEventAtManyAsync: (ids) => deps.dbReads!.lastMainEventAtMany(ids),
        }
      : {}),
  });
  // 实例退出/失联即补一拍（短周期 cron 不等 5 分钟周期 tick）；Host 重连后对账完补一拍。
  runtimeSup.onEvent((frame) => {
    if (frame.type === 'instance.exited' || frame.type === 'instance.error') reviverHandle.kick();
  });
  if (deps.systemLogs) {
    startSystemLogFeed({
      systemLogs: deps.systemLogs,
      runtimeSup,
      agentInstances,
      sessions: hookSessions,
    });
  }
  runtimeSup.onHostReady(() => reviverHandle.kick(1_000));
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
    sessions: deps.dbReads
      ? () =>
          deps
            .dbReads!.listWithCounts(undefined, undefined, null, sessionIdleRetentionMs())
            .catch(() => hookSessions.listWithCounts())
      : () => hookSessions.listWithCounts(),
    projectPathOf: (projectId) => projects.getById(projectId)?.path,
    recentEventsOf: (projectId) =>
      hookEvents
        .listByProject(projectId, 50)
        .map((e) => ({ sessionId: e.sessionId, payload: e.payload })),
    hooksDir: hooksRoot(),
    onChange: () => {
      dataBus.emit({ key: 'sessions' });
      void deps.architecture?.reconcileAllWorkspaces();
    },
    // 出征账本同一拍改绑（G3）：占位键 → 真实会话 id（rpg_expeditions.session_key）。
    // 命名铁则（G6）：认领这一拍把出征的 [weave] 身份牌落到会话行（见
    // rebindExpeditionOnClaim——只写这一拍，手动改名在后、weave 不再覆盖）。
    onClaim: (pendingKey, sessionId) => {
      rebindExpeditionOnClaim(
        { expeditions: new RpgExpeditionRepository(db), sessions: hookSessions },
        pendingKey,
        sessionId,
      );
      void deps.architecture?.reconcileAllWorkspaces();
    },
    mergeViaLadder: worktreeMergeViaLadder,
  });
  backgroundWiringMark?.end();
  // hook 文件管道（mirror 镜像 + inbox 消费线程）：与 dev-entry 共用同一装配
  const hookPipelineMark = deps.tree?.section('hook-pipeline', 'hook 文件管道装配');
  const hookPipeline = wireHookFilePipeline({
    projects,
    rules: hookRegistry,
    sessions: hookSessions,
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
    ingestGate: deps.ingestGate,
    hookContext: deps.architectureHookContext
      ? ({ projectId }) => deps.architectureHookContext!(projectId)
      : undefined,
    sessionContexts: deps.sessionContexts,
  });
  hookPipelineRef = hookPipeline;
  hookPipelineMark?.end();
  return {
    conditionJudge,
    decisionModel,
    ensureOpen,
    orchestrationEngine,
    extensionBindings,
    extensionExecutions,
    rpgCastKernel,
    extensionEngine,
    rpgGoalEngine,
    periodics,
    worktreeMergeViaLadder,
    hookPipeline,
    startBackgroundSweepers,
  };
}
