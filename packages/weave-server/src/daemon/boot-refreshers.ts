import { pidAliveOf } from '@weavecode/harness';
import type { AgentInstanceRepository } from '../repositories/agent-instances.js';
import { unboundRetentionOf, type SessionRepository } from '../repositories/sessions.js';
import { sessionIdleRetentionMs } from '../repositories/session-retention.js';
import type { SessionRow } from '../repositories/session-rows.js';
import type { DbReadWorker } from '../db/read-worker.js';
import type { ProjectRepository } from '../repositories/projects.js';
import type { LibraryRepository } from '../repositories/libraries.js';
import type { RuntimeSupervisor } from '../runtime/supervisor.js';
import type { MessageDeliverer } from '../hooks/message-deliverer.js';
import type { SessionProbe } from './session-probe.js';
import type { QuestionTracker } from '../hooks/question-tracker.js';
import type { ActivityTracker } from '../hooks/activity-tracker.js';
import type { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import { hasRunningActivityOf, sessionBusyForRetire } from '../hooks/activity-messages.js';
import type { PluginManager } from '../hooks/plugin-loader.js';
import type { HookEventBus } from '../hooks/bus.js';
import type { FingerprintCache } from '../install/fingerprint.js';
import type { DataBus } from './data-bus.js';
import { ProjectUpdatesRefresher } from './project-updates-refresher.js';
import { SyncScheduler } from '../watch/sync-scheduler.js';
import { TerminalTopologyRefresher } from './terminal-topology-refresher.js';
import { PreviewTargetsRefresher } from './preview-targets-refresher.js';
import { MetricsSampler } from './metrics-sampler.js';
import { SnapshotRefresher } from './snapshot-refresher.js';
import { InflightCountsRefresher } from './inflight-counts-refresher.js';
import { readTerminalWorld } from './opener.js';
import { discoverPreviewTargets } from '../runtime/screen/discover.js';
import { screenTargetHealthOf, subscribeScreenTargetHealth } from '../runtime/screen/lifecycle.js';
import { combinedInstancesWithHarness, combinedLivenessOf } from './liveness.js';
import { readStatuslineFacts } from '../statusline/manager.js';
import { projectHarnessIdsSync } from './project-harnesses.js';
import { detectProjectUpdateCounts } from '../install/updates.js';
import { activitySurfaceFor, activitySurfaces } from '../surfaces.js';

/** 各 harness 活动面指纹拼接（后台会话等文件面变化无 hook 事件 → 兜底失效）。 */
function activityStamp(): string {
  return activitySurfaces()
    .map(({ surface }) => surface.stamp?.() ?? '')
    .join('|');
}

/** 启动装配的隐藏刷新器/采样器族（boot.ts 拆出；只装配、不裁决）。 */
export interface DaemonRefreshersDeps {
  projects: ProjectRepository;
  libraries: LibraryRepository;
  fingerprintCache: FingerprintCache;
  dataBus: DataBus;
  hookBus: HookEventBus;
  agentInstances: AgentInstanceRepository;
  runtimeSup: RuntimeSupervisor;
  messageDeliverer: MessageDeliverer;
  hookSessions: SessionRepository;
  hookDispatches?: Pick<HookDispatchRepository, 'list'>;
  dbReads?: DbReadWorker;
  sessionProbe: SessionProbe;
  questionTracker: QuestionTracker;
  activityTracker: ActivityTracker;
  pluginManager: PluginManager;
  syncSchedulerEnabled: boolean;
}

export function createDaemonRefreshers(deps: DaemonRefreshersDeps) {
  const {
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
    dbReads,
    sessionProbe,
    questionTracker,
    activityTracker,
    pluginManager,
  } = deps;

  const sessionRowsForRefresh = async (): Promise<SessionRow[]> => {
    if (!dbReads) return hookSessions.listWithCounts();
    try {
      return await dbReads.listWithCounts(undefined, undefined, null, sessionIdleRetentionMs());
    } catch {
      return hookSessions.listWithCounts();
    }
  };

  // 项目行「有更新待同步」角标：项目插件源（`.weave/plugins` 的模板）变更 →
  // 重算全项目漂移、值变才推绝对值快照（含 0）。
  const updatesRefresher = new ProjectUpdatesRefresher(
    () => detectProjectUpdateCounts(projects.list(), libraries.list(), fingerprintCache),
    dataBus,
    hookBus,
    () => dataBus.hasSubscribers(),
  );
  const syncScheduler =
    !deps.syncSchedulerEnabled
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
    {
      shouldRun: () => dataBus.hasSubscribers(),
      healthOf: screenTargetHealthOf,
      subscribeHealth: subscribeScreenTargetHealth,
    },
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
    async () => {
      const liveness = combinedLivenessOf();
      const alive: Record<string, boolean> = {};
      for (const s of await sessionRowsForRefresh()) {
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
    async () => {
      const interrupted: Record<string, number> = {};
      const rows = await sessionRowsForRefresh();
      const openIds = rows.filter((s) => s.turnOpen === true).map((s) => s.sessionId);
      let lastMainById: Record<string, string> = {};
      if (openIds.length > 0) {
        if (dbReads) {
          try {
            lastMainById = await dbReads.lastMainEventAtMany(openIds);
          } catch {
            lastMainById = Object.fromEntries(
              openIds
                .map((id) => [id, hookSessions.lastMainEventAtOf(id)] as const)
                .filter((entry): entry is readonly [string, string] => entry[1] !== null),
            );
          }
        } else {
          lastMainById = Object.fromEntries(
            openIds
              .map((id) => [id, hookSessions.lastMainEventAtOf(id)] as const)
              .filter((entry): entry is readonly [string, string] => entry[1] !== null),
          );
        }
      }
      for (const s of rows) {
        if (s.turnOpen !== true) continue;
        const at = sessionProbe.interruptedAt(s.sessionId, lastMainById[s.sessionId] ?? s.lastSeenAt);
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
    async () => {
      const efforts: Record<string, string> = {};
      const rows = await sessionRowsForRefresh();
      let n = 0;
      for (const s of rows) {
        const effort = sessionProbe.currentEffort(s.sessionId);
        if (effort !== null) {
          efforts[s.sessionId] = effort;
          // 用户在终端自己按了 1（不经 weave 作答面）：档位落定即摘确认面
          questionTracker.clearEffortFace(s.sessionId, effort);
        }
        n++;
        if (n % 20 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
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
    async () => {
      const out: Record<string, string> = {};
      const jobsStamp = activityStamp();
      const now = Date.now();
      const rows = await sessionRowsForRefresh();
      const rowById = new Map(rows.map((r) => [r.sessionId, r]));
      const runningDispatchIds = new Set<string>();
      for (const d of hookDispatches?.list({ status: 'running', limit: 200 }) ?? []) {
        if (d.sessionId) runningDispatchIds.add(d.sessionId);
      }
      const peerStates = new Map<string, { busy: boolean; lastSeenAt: string } | null>();
      const peerStateOf = (peerId: string) => {
        if (peerStates.has(peerId)) return peerStates.get(peerId) ?? null;
        const row = rowById.get(peerId);
        const state = row
          ? {
              busy: sessionBusyForRetire(
                row,
                {
                  runningActivity: hasRunningActivityOf(activityTracker, peerId),
                  runningDispatch: runningDispatchIds.has(peerId),
                },
                now,
              ),
              lastSeenAt: row.lastSeenAt,
            }
          : null;
        peerStates.set(peerId, state);
        return state;
      };
      await Promise.all(
        rows.map(async (s) => {
          const map = activityTracker.shellsOf(s.sessionId);
          let running = false;
          for (const sh of map.values()) {
            if (sh.status === 'running') {
              running = true;
              break;
            }
          }
          if (!running || !s.harness) return;
          const surface = activitySurfaceFor(s.harness);
          if (!surface?.shellExited) return;
          const cwd = s.projectId === null ? null : (projects.getById(s.projectId)?.path ?? null);
          await activityTracker.reconcileShells(s.sessionId, surface, cwd);
        }),
      );
      for (const s of rows) {
        const shells = [...activityTracker.shellsOf(s.sessionId).values()];
        const runningShells = shells.filter((sh) => sh.status === 'running').length;
        const monitors = [...activityTracker.monitorsOf(s.sessionId).values()];
        const runningMonitors = monitors.filter((m) => m.status === 'running').length;
        const msgN = activityTracker.messagesOf(s.sessionId).length;
        if (s.turnOpen !== true && runningShells === 0 && runningMonitors === 0 && msgN === 0) continue;
        const agentIds = [...activityTracker.agentsOf(s.sessionId).keys()];
        const workflowIds = [...activityTracker.workflowsOf(s.sessionId).keys()];
        const cronN = activityTracker.cronsOf(s.sessionId).length;
        const msgLifecycle =
          msgN > 0
            ? activityTracker
                .messageThreadsOf(s.sessionId, peerStateOf, now)
                .map((th) => `${th.state}:${th.retired ? 1 : 0}${th.awaiting ? 1 : 0}`)
                .join('/')
            : '';
        if (
          agentIds.length === 0 &&
          shells.length === 0 &&
          monitors.length === 0 &&
          workflowIds.length === 0 &&
          cronN === 0 &&
          msgN === 0 &&
          jobsStamp === ''
        )
          continue;
        out[s.sessionId] = `${agentIds.length}:${shells.length}:${runningShells}:${monitors.length}:${runningMonitors}:${workflowIds.length}:${cronN}:${msgN}:${msgLifecycle}:${jobsStamp}`;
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
  return {
    updatesRefresher,
    syncScheduler,
    terminalRefresher,
    previewRefresher,
    metricsSampler,
    livenessRefresher,
    webInstanceRefresher,
    agentInstancesSnapshotOf,
    launchLiveSnapshotOf,
    launchLiveRefresher,
    interruptRefresher,
    effortRefresher,
    activityRefresher,
    statuslineRefresher,
    inflightRefresher,
  };
}
