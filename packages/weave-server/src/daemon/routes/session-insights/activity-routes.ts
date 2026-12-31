import { join } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { WeaveServerDeps } from '../../server.js';
import { sendJson } from '../../http.js';
import { activitySurfaceFor } from '../../../surfaces.js';
import { hasRunningActivityOf, sessionBusyForRetire } from '../../../hooks/activity-messages.js';
import type { MessagePeerState } from '../../../hooks/activity-types.js';
import { latestHarnessOf, projectOfSession } from './context.js';

/** 子 agent 转录静默期（事件账缺账时的终态判据）：超过这么久没写 = 已结束。 */
const AGENT_STALE_MS = 120_000;

/**
 * 会话活动域路由：活动合账、子 agent 转录、后台 shell 输出。返回 true = 本路由认领。
 */
export async function handleSessionActivityRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  // ---- 会话活动（第 21 能力槽 activity）：子 agent / 任务清单 / 后台 shell。
  // 合账：meta 与路径归 surface 文件面，running/completed 状态归 server 事件账
  // （ActivityTracker）。**存量只认「当前还在的」**（用户裁决）：子 agent 看转录
  // 文件、任务清单看 tasks 目录、shell 看最近一次 background_tasks 快照——
  // 已移除的一律不显示，不管运行状态。----
  const activityMatch = pathname.match(/^\/sessions\/([^/]+)\/activity$/);
  if (activityMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(activityMatch[1]!);
    const project = projectOfSession(res, deps, sessionId);
    if (!project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const surface = src ? activitySurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 200, {
        supported: false,
        agents: null,
        tasks: null,
        shells: null,
        monitors: null,
        crons: null,
        backgroundSessions: null,
        workflows: null,
        messageThreads: null,
      });
      return true;
    }
    const fileFace = await surface.sessionActivity(
      {
        sessionId,
        transcriptPath: deps.sessionProbe?.transcriptPathOf(sessionId) ?? null,
        projectPath: project.path,
      },
      deps.activityFactsCache,
    );
    // 支持范围归面（`surface.kinds`）：不同 harness 报的活动类不一样，不与 claude
    // 对齐——未声明的类不合账不下发（web 据此不摆分组）；声明 shells/messages
    // 的前提是事件面也建了（这两类的账全靠 server frameFacts 喂）。
    const kinds = new Set(surface.kinds);
    const agents = kinds.has('agents') ? deps.activityTracker?.agentsOf(sessionId) : undefined;
    if (kinds.has('shells')) {
      await deps.activityTracker?.reconcileShells?.(sessionId, surface, project.path);
    }
    const shells = kinds.has('shells') ? deps.activityTracker?.shellsOf(sessionId) : undefined;
    const monitors = kinds.has('monitors') ? deps.activityTracker?.monitorsOf(sessionId) : undefined;
    // 账上没有的子 agent（daemon 重启后窗口外、或 spawn/stop 帧都没采到）：子 agent
    // 必在父会话某一轮内活着 ⇒ 父会话不忙时一律 completed；忙时再看转录静默期
    // （超过 AGENT_STALE_MS 没写 = 已结束，避免历史转录永远挂着 running）。
    const busy = deps.hookSessions?.getBySessionId(sessionId)?.turnOpen === true;
    const mergedAgents = (fileFace?.agents ?? []).map((a) => {
      const t = agents?.get(a.agentId);
      if (t) return { ...a, status: t.status };
      const idleMs = a.updatedAt ? Date.now() - Date.parse(a.updatedAt) : Number.POSITIVE_INFINITY;
      const status = !busy || idleMs > AGENT_STALE_MS ? ('completed' as const) : ('running' as const);
      return { ...a, status };
    });
    // 任务清单：只认文件面（宿主清空目录 = 清单没了，事件账不再重建）。
    const tasks = kinds.has('tasks') ? (fileFace?.tasks ?? null) : null;
    // crons 合账：事件账（hook 快照，整账替换语义）为主，文件面 durable 行兜底
    // ——同 id 快照让位（快照更新）。durable 行的 source 已在 surface 标好。
    const snapshotCrons = kinds.has('crons') ? (deps.activityTracker?.cronsOf(sessionId) ?? []) : [];
    const snapshotIds = new Set(snapshotCrons.map((c) => c.cron.id));
    const durableCrons = (fileFace?.crons ?? []).filter((c) => !snapshotIds.has(c.id));
    // workflows 合账：磁盘面（journal 解析出 phases）∪ 快照面（name/status 权威），
    // 同 runId 快照行补名与状态、磁盘行出阶段结构。合账前补采别名（回执滑出
    // seed 窗口的长会话——重启后taskId↔runId 映射靠这里补全，双行才合得拢）。
    if (kinds.has('workflows')) deps.activityTracker?.ensureWorkflowAliases(sessionId);
    const trackedWorkflows = kinds.has('workflows') ? deps.activityTracker?.workflowsOf(sessionId) : undefined;
    const diskWorkflows = fileFace?.workflows ?? [];
    const mergedWorkflows = [
      ...(trackedWorkflows ?? new Map()).values(),
      ...diskWorkflows.filter((w) => !trackedWorkflows?.has(w.runId)),
    ].map((w) => {
      const disk = diskWorkflows.find((d) => d.runId === w.runId);
      return {
        runId: w.runId,
        ...(w.name ? { name: w.name } : {}),
        ...(w.description ? { description: w.description } : {}),
        status: w.status,
        ...(disk?.phases?.length ? { phases: disk.phases } : {}),
        ...(disk?.startedAt ? { startedAt: disk.startedAt, updatedAt: disk.updatedAt } : {}),
      };
    });
    const now = Date.now();
    const messageThreads = kinds.has('messages')
      ? (() => {
          const tracker = deps.activityTracker;
          if (!tracker) return [];
          const peerStates = new Map<string, MessagePeerState | null>();
          const peerStateOf = (peerId: string): MessagePeerState | null => {
            if (peerStates.has(peerId)) return peerStates.get(peerId) ?? null;
            const sessions = deps.hookSessions;
            let state: MessagePeerState | null = null;
            if (sessions) {
              const row = sessions.getBySessionId(peerId);
              if (row) {
                state = {
                  busy: sessionBusyForRetire(
                    { lastSeenAt: row.lastSeenAt, turnOpen: sessions.turnOpenOf(peerId) },
                    {
                      runningActivity: hasRunningActivityOf(tracker, peerId),
                      runningDispatch:
                        (deps.hookDispatches?.list({ sessionId: peerId, status: 'running', limit: 1 }).length ?? 0) > 0,
                    },
                    now,
                  ),
                  lastSeenAt: row.lastSeenAt,
                };
              }
            }
            peerStates.set(peerId, state);
            return state;
          };
          return tracker.messageThreadsOf(sessionId, peerStateOf, now);
        })()
      : null;
    sendJson(res, 200, {
      supported: true,
      kinds: [...surface.kinds],
      agents: kinds.has('agents') ? mergedAgents : null,
      tasks,
      shells: kinds.has('shells')
        ? [...(shells?.values() ?? [])].map((s) => ({
            taskId: s.taskId,
            ...(s.command ? { command: s.command } : {}),
            ...(s.description ? { description: s.description } : {}),
            status: s.status,
            lastSeenAt: s.lastSeenAt,
          }))
        : null,
      monitors: kinds.has('monitors')
        ? [...(monitors?.values() ?? [])].map((m) => ({
            taskId: m.taskId,
            ...(m.command ? { command: m.command } : {}),
            ...(m.description ? { description: m.description } : {}),
            status: m.status,
            lastSeenAt: m.lastSeenAt,
          }))
        : null,
      crons: kinds.has('crons')
        ? [...snapshotCrons.map((c) => ({ ...c.cron, source: 'session' as const })), ...durableCrons]
        : null,
      backgroundSessions: kinds.has('backgroundSessions') ? (fileFace?.backgroundSessions ?? null) : null,
      workflows: kinds.has('workflows') && mergedWorkflows.length > 0 ? mergedWorkflows : null,
      messageThreads,
    });
    return true;
  }

  // ---- 子 agent 详情：读它自己的转录（增量 offset；白名单 = subagents 目录内）----
  const agentTranscriptMatch = pathname.match(/^\/sessions\/([^/]+)\/agents\/([^/]+)\/transcript$/);
  if (agentTranscriptMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(agentTranscriptMatch[1]!);
    const agentId = agentTranscriptMatch[2]!.replace(/[^A-Za-z0-9-]/g, '');
    if (!agentId || !projectOfSession(res, deps, sessionId)) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const surface = src ? activitySurfaceFor(src) : null;
    const dir = surface?.subagentsDirOf(deps.sessionProbe?.transcriptPathOf(sessionId) ?? null);
    if (!surface || !dir) {
      sendJson(res, 404, { error: 'Agent transcript not found' });
      return true;
    }
    const offsetRaw = url.searchParams.get('offset');
    const offset = offsetRaw !== null && Number.isFinite(Number(offsetRaw)) ? Number(offsetRaw) : undefined;
    const result = await surface.agentTranscript({ transcriptPath: join(dir, `agent-${agentId}.jsonl`), ...(offset !== undefined ? { offset } : {}) });
    if (!result) {
      sendJson(res, 404, { error: 'Agent transcript not found' });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  // ---- 后台 shell 输出：tail 现读（路径由 surface 从盘上扫，绝不由会话 id 拼）----
  const shellOutputMatch = pathname.match(/^\/sessions\/([^/]+)\/shells\/([^/]+)\/output$/);
  if (shellOutputMatch && req.method === 'GET') {
    const sessionId = decodeURIComponent(shellOutputMatch[1]!);
    const taskId = shellOutputMatch[2]!.replace(/[^A-Za-z0-9-]/g, '');
    const project = projectOfSession(res, deps, sessionId);
    if (!taskId || !project) return true;
    const src = await latestHarnessOf(deps, sessionId);
    const surface = src ? activitySurfaceFor(src) : null;
    if (!surface) {
      sendJson(res, 404, { error: 'Shell output not found' });
      return true;
    }
    // cwd = 项目路径（hook payload.raw.cwd 会漂，以项目为准）。
    const outputPath =
      deps.activityTracker?.shellsOf(sessionId)?.get(taskId)?.outputPath ??
      deps.activityTracker?.monitorsOf(sessionId)?.get(taskId)?.outputPath ??
      null;
    const result = await surface.shellOutput({ taskId, sessionId, cwd: project.path, outputPath });
    if (!result) {
      sendJson(res, 404, { error: 'Shell output not found' });
      return true;
    }
    sendJson(res, 200, result);
    return true;
  }

  return false;
}
