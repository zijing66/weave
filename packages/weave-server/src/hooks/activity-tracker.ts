import type { BackgroundTaskFact, SessionCronFact } from '@weavecode/harness';
import type { SeedEventRow } from '../repositories/hook-events.js';
import {
  SEED_WINDOW,
  type ActivityEventInput,
  type ActivityTrackerDeps,
  type MessagePeerState,
  type TrackedAgent,
  type TrackedCron,
  type TrackedMonitor,
  type TrackedShell,
  type TrackedWorkflow,
} from './activity-types.js';
import { MessageLedger } from './activity-messages.js';
import { WorkflowLedger } from './activity-workflows.js';

export type {
  ActivityEventInput,
  ActivityTrackerDeps,
  TrackedAgent,
  TrackedCron,
  TrackedMessage,
  TrackedMonitor,
  TrackedShell,
  TrackedWorkflow,
} from './activity-types.js';

/**
 * 会话活动跟踪器（内存态状态机）：从 ingest 事件流派生「子 agent / 后台 shell」的
 * 运行态账本，供对话头部活动行展示。文件面事实（subagents 目录、tasks 目录、shell
 * 输出文件）归 harness 的 activity 槽（surface），事件面归这里——两边在
 * `GET /sessions/:id/activity` 合账。
 *
 * 存量口径 = 「当前还在的」（用户裁决：已移除的不显示，不管运行状态）：
 * - 子 agent 的存量由文件面（subagents 目录里的转录）决定，账只管状态；
 * - 后台 shell / Monitor 没有「当前清单」文件面，账本只增不删：快照里没有的说明
 *   它结束了，翻 completed 交给前端收纳（已停止的仍要可查）；运行态另由
 *   task-notification / 输出文件退出标记收口（无 hook 事件时也能翻 completed）。
 *
 * 置位/翻转（状态机输入 = 归一化 payload）：
 * - PostToolUse(Agent) 带 isAsync+agentId → 子 agent 出生（running，后台 agent）；
 * - SubagentStart 的 agent_id → 子 agent 出生（running，前台 agent 唯一的结构化信号）；
 * - PostToolUse(Bash) 带 backgroundTaskId → 后台 shell 出生（running，command 取
 *   本次 toolInput.command——同帧就有，不必等 background_tasks 快照；outputPath 记
 *   backgroundOutputPath 供文件面判退出）；
 * - agent_id（子 agent 自身事件）→ 活性续期；
 * - UserPromptSubmit 的 task-notification（非 running）→ 对应 shell completed；
 * - Stop/SubagentStop 的 background_tasks 快照 → 整集对账（status 翻转 + 存量权威）；
 * - SubagentStop 的 agent_id → 该子 agent completed。
 *
 * daemon 重启由 seedFromDb 按最近事件窗口重放重建。
 */
function sessionCronsOf(raw: { session_crons?: unknown } | null | undefined): SessionCronFact[] | undefined {
  if (!Array.isArray(raw?.session_crons)) return undefined;
  return (raw.session_crons as SessionCronFact[]).filter(
    (x) => x && typeof x.id === 'string' && typeof x.schedule === 'string' && typeof x.prompt === 'string',
  );
}

export class ActivityTracker {
  /** sessionId → agentId → 账。 */
  private readonly agents = new Map<string, Map<string, TrackedAgent>>();
  /** sessionId → taskId → 账。 */
  private readonly shells = new Map<string, Map<string, TrackedShell>>();
  private readonly monitors = new Map<string, Map<string, TrackedMonitor>>();
  /** sessionId → crons 账（最后一条快照整体替换）。 */
  private readonly crons = new Map<string, TrackedCron[]>();
  private readonly messages: MessageLedger;
  private readonly workflows: WorkflowLedger;

  constructor(private readonly deps: ActivityTrackerDeps) {
    this.messages = new MessageLedger(deps);
    this.workflows = new WorkflowLedger(deps);
  }

  /** ingest 主路径（也供 seed 重放）：一个事件推进状态机。 */
  onEvent(input: ActivityEventInput): void {
    const payload = input.payload;
    if (!payload) return;
    const sessionId = input.sessionId;
    const eventType = payload.eventType;
    const toolName = typeof payload.toolName === 'string' ? payload.toolName : null;
    const now = input.at ?? new Date().toISOString();

    // 子 agent 出生（Agent 工具异步返回）。
    if (eventType === 'PostToolUse' && toolName === 'Agent') {
      const resp = payload.toolResponse as { isAsync?: unknown; agentId?: unknown; description?: unknown } | null;
      if (resp?.isAsync && typeof resp.agentId === 'string') {
        this.agentMap(sessionId).set(resp.agentId, {
          status: 'running',
          ...(typeof resp.description === 'string' && resp.description
            ? { description: resp.description }
            : {}),
          lastSeenAt: now,
        });
      }
      return;
    }
    // workflow 启动回执：taskId（宿主后台任务 id）↔ runId（journal 目录）两套 id
    // 在此建别名——快照对账按 taskId 找账时落到 runId 真账上，不再另立新行。
    if (eventType === 'PostToolUse' && toolName === 'Workflow') {
      const resp = payload.toolResponse as { taskId?: unknown; runId?: unknown; workflowName?: unknown } | null;
      if (resp) this.workflows.recordReceipt(sessionId, resp);
      return;
    }
    // 后台 shell 出生（Bash 异步返回），command 取同帧 toolInput。
    if (eventType === 'PostToolUse' && toolName === 'Bash') {
      const resp = payload.toolResponse as { backgroundTaskId?: unknown; backgroundOutputPath?: unknown } | null;
      const taskId =
        input.bgShell?.taskId ??
        (typeof resp?.backgroundTaskId === 'string' && resp.backgroundTaskId ? resp.backgroundTaskId : null);
      if (taskId) {
        const cmd =
          payload.toolInput && typeof payload.toolInput === 'object'
            ? (payload.toolInput as { command?: unknown }).command
            : undefined;
        const desc =
          payload.toolInput && typeof payload.toolInput === 'object'
            ? (payload.toolInput as { description?: unknown }).description
            : undefined;
        const outputPath =
          typeof resp?.backgroundOutputPath === 'string' && resp.backgroundOutputPath
            ? resp.backgroundOutputPath
            : undefined;
        this.shellMap(sessionId).set(taskId, {
          taskId,
          status: 'running',
          ...(typeof cmd === 'string' && cmd ? { command: cmd } : {}),
          ...(typeof desc === 'string' && desc ? { description: desc } : {}),
          ...(outputPath ? { outputPath } : {}),
          lastSeenAt: now,
        });
      }
      return;
    }
    if (input.bgMonitor) {
      this.registerMonitor(sessionId, input.bgMonitor, now);
      return;
    }
    if (eventType === 'PostToolUse' && toolName === 'Monitor') {
      const resp = payload.toolResponse as { taskId?: unknown } | null;
      const taskId = typeof resp?.taskId === 'string' ? resp.taskId : null;
      if (taskId) {
        const ti = payload.toolInput && typeof payload.toolInput === 'object'
          ? (payload.toolInput as { description?: unknown; command?: unknown })
          : null;
        this.registerMonitor(
          sessionId,
          {
            taskId,
            ...(typeof ti?.description === 'string' && ti.description ? { description: ti.description } : {}),
            ...(typeof ti?.command === 'string' && ti.command ? { command: ti.command } : {}),
          },
          now,
        );
      }
      return;
    }
    // 跨会话消息发出（宿主原生 SendMessage 工具）：append-only 流水。
    if (eventType === 'PostToolUse' && toolName === 'SendMessage') {
      this.messages.recordOutgoing(sessionId, payload, now);
      return;
    }
    // 跨会话消息到达：宿主把它作为 user turn 注入，走 UserPromptSubmit 完整 hook 链
    // （实测 534 条 `<cross-session-message` 开头记录）——同一账本记收到向。
    if (eventType === 'UserPromptSubmit') {
      const rawPrompt =
        payload.raw && typeof payload.raw === 'object'
          ? (payload.raw as { prompt?: unknown }).prompt
          : undefined;
      if (typeof rawPrompt === 'string' && rawPrompt.startsWith('<cross-session-message')) {
        this.messages.recordIncoming(sessionId, rawPrompt, now);
        return;
      }
      // 后台任务完成通知以 task-notification 形态进 user turn：按 task-id 收口对应 shell。
      if (typeof rawPrompt === 'string' && rawPrompt.startsWith('<task-notification>')) {
        const taskId = /<task-id>([^<]+)<\/task-id>/.exec(rawPrompt)?.[1]?.trim();
        const status = /<status>([^<]+)<\/status>/.exec(rawPrompt)?.[1]?.trim();
        if (taskId && status && status !== 'running') {
          const hit = this.shells.get(sessionId)?.get(taskId) ?? this.monitors.get(sessionId)?.get(taskId);
          if (hit) {
            hit.status = 'completed';
            hit.lastSeenAt = now;
          }
          return;
        }
      }
    }
    // 子 agent 出生（SubagentStart）：前台的子 agent 没有 Agent 工具的 isAsync 回执，
    // 这条是唯一的结构化出生信号——不记就只能在收尾快照里第一次看见它。
    if (eventType === 'SubagentStart') {
      const raw = payload.raw as { agent_id?: unknown; agent_type?: unknown } | null;
      const agentId = raw && typeof raw === 'object' && typeof raw.agent_id === 'string' ? raw.agent_id : null;
      if (agentId) {
        const agentType = raw && typeof raw.agent_type === 'string' && raw.agent_type ? raw.agent_type : undefined;
        const hit = this.agents.get(sessionId)?.get(agentId);
        if (hit) {
          hit.status = 'running';
          hit.lastSeenAt = now;
          if (agentType && !hit.agentType) hit.agentType = agentType;
        } else {
          this.agentMap(sessionId).set(agentId, {
            status: 'running',
            ...(agentType ? { agentType } : {}),
            lastSeenAt: now,
          });
        }
      }
      return;
    }
    // 子 agent 自身事件：活性续期。
    if (eventType !== 'Stop' && eventType !== 'SubagentStop') {
      const raw = payload.raw as { agent_id?: unknown } | null;
      const agentId = raw && typeof raw === 'object' && typeof raw.agent_id === 'string' ? raw.agent_id : null;
      if (agentId) {
        const map = this.agents.get(sessionId);
        const hit = map?.get(agentId);
        if (hit) hit.lastSeenAt = now;
      }
      return;
    }
    // 收尾族：SubagentStop 的 agent_id 翻 completed；background_tasks 快照整集对账。
    if (eventType === 'SubagentStop') {
      const raw = payload.raw as { agent_id?: unknown } | null;
      const agentId = raw && typeof raw === 'object' && typeof raw.agent_id === 'string' ? raw.agent_id : null;
      if (agentId) {
        const hit = this.agents.get(sessionId)?.get(agentId);
        if (hit) {
          hit.status = 'completed';
          hit.lastSeenAt = now;
        } else {
          // 快照滞后一拍的兜底：账上没有也记 completed（spawn 帧丢了也认它活过）。
          const rawAll = payload.raw as { agent_type?: unknown; last_assistant_message?: unknown } | null;
          this.agentMap(sessionId).set(agentId, {
            status: 'completed',
            ...(rawAll && typeof rawAll.agent_type === 'string' ? { agentType: rawAll.agent_type } : {}),
            lastSeenAt: now,
          });
        }
      }
    }
    if (input.backgroundTasks) this.reconcile(sessionId, input.backgroundTasks, now);
    if (input.sessionCrons) {
      // 声明性快照：整账替换。字段缺席不动账（在调用侧已保证），坏条目在
      // frameFacts 侧已滤——这里照单全收。宁清空不留旧账：声明性清单留旧账 = 撒谎。
      this.crons.set(
        sessionId,
        input.sessionCrons.map((cron) => ({ cron, observedAt: now })),
      );
    }
  }

  /** background_tasks 快照整集对账：agent/shell 按账翻转，workflow 交 workflow 账。 */
  private reconcile(sessionId: string, tasks: BackgroundTaskFact[], now: string): void {
    for (const task of tasks) {
      if (task.type === 'subagent') {
        const hit = this.agents.get(sessionId)?.get(task.id);
        if (hit) {
          // 快照说停 → 翻 completed；说 running → 已 completed 的不翻回去（快照滞后一拍）。
          if (task.status !== 'running') hit.status = 'completed';
          else if (hit.status !== 'completed') hit.status = 'running';
          hit.lastSeenAt = now;
          if (task.description && !hit.description) hit.description = task.description;
          if (task.agentType && !hit.agentType) hit.agentType = task.agentType;
        } else {
          this.agentMap(sessionId).set(task.id, {
            status: task.status === 'running' ? 'running' : 'completed',
            ...(task.agentType ? { agentType: task.agentType } : {}),
            ...(task.description ? { description: task.description } : {}),
            lastSeenAt: now,
          });
        }
      } else if (task.type === 'shell' || task.type === 'monitor') {
        const map = task.type === 'monitor' ? this.monitors.get(sessionId) : this.shells.get(sessionId);
        const hit = map?.get(task.id);
        if (hit) {
          hit.status = task.status;
          hit.lastSeenAt = now;
          if (task.description && !hit.description) hit.description = task.description;
          if (task.command && !hit.command) hit.command = task.command;
        } else {
          const target = task.type === 'monitor' ? this.monitorMap(sessionId) : this.shellMap(sessionId);
          target.set(task.id, {
            taskId: task.id,
            status: task.status,
            ...(task.command ? { command: task.command } : {}),
            ...(task.description ? { description: task.description } : {}),
            lastSeenAt: now,
          });
        }
      }
    }
    // 快照 = 宿主此刻的后台任务列表：不在里面的 shell/monitor 已经结束了，翻
    // completed 留给前端收纳（**不删账**——已停止的仍要可查），避免永远挂着 running。
    const shellMap = this.shells.get(sessionId);
    if (shellMap) {
      const alive = new Set(tasks.filter((t) => t.type === 'shell').map((t) => t.id));
      for (const [id, hit] of shellMap) if (!alive.has(id)) hit.status = 'completed';
    }
    const monitorMap = this.monitors.get(sessionId);
    if (monitorMap) {
      const alive = new Set(tasks.filter((t) => t.type === 'monitor').map((t) => t.id));
      for (const [id, hit] of monitorMap) if (!alive.has(id)) hit.status = 'completed';
    }
    this.workflows.reconcile(sessionId, tasks, now);
  }

  private agentMap(sessionId: string): Map<string, TrackedAgent> {
    const map = this.agents.get(sessionId) ?? new Map<string, TrackedAgent>();
    this.agents.set(sessionId, map);
    return map;
  }

  private shellMap(sessionId: string): Map<string, TrackedShell> {
    const map = this.shells.get(sessionId) ?? new Map<string, TrackedShell>();
    this.shells.set(sessionId, map);
    return map;
  }

  private monitorMap(sessionId: string): Map<string, TrackedMonitor> {
    const map = this.monitors.get(sessionId) ?? new Map<string, TrackedMonitor>();
    this.monitors.set(sessionId, map);
    return map;
  }

  private registerMonitor(
    sessionId: string,
    fact: { taskId: string; description?: string; command?: string },
    now: string,
  ): void {
    this.monitorMap(sessionId).set(fact.taskId, {
      taskId: fact.taskId,
      status: 'running',
      ...(fact.command ? { command: fact.command } : {}),
      ...(fact.description ? { description: fact.description } : {}),
      lastSeenAt: now,
    });
  }

  /** 某会话的子 agent 账（端点合账用）。 */
  agentsOf(sessionId: string): Map<string, TrackedAgent> {
    return this.agents.get(sessionId) ?? new Map();
  }

  /** 某会话的后台 shell 账。 */
  shellsOf(sessionId: string): Map<string, TrackedShell> {
    return this.shells.get(sessionId) ?? new Map();
  }

  /** 某会话的 Monitor 监视任务账。 */
  monitorsOf(sessionId: string): Map<string, TrackedMonitor> {
    return this.monitors.get(sessionId) ?? new Map();
  }

  /** 用文件面退出判据把仍标 running 的后台 shell 翻 completed。 */
  async reconcileShells(
    sessionId: string,
    surface: { shellExited?: (req: { taskId: string; sessionId: string; cwd: string | null; outputPath?: string | null }) => Promise<boolean | null> } | null,
    cwd: string | null,
  ): Promise<boolean> {
    const map = this.shells.get(sessionId);
    if (!map || !surface?.shellExited) return false;
    let changed = false;
    await Promise.all(
      [...map.values()].map(async (shell) => {
        if (shell.status !== 'running') return;
        try {
          const exited = await surface.shellExited!({
            taskId: shell.taskId,
            sessionId,
            cwd,
            outputPath: shell.outputPath ?? null,
          });
          if (exited === true) {
            shell.status = 'completed';
            changed = true;
          }
        } catch {
          /* 文件面判不动：保持原状态，下拍再试 */
        }
      }),
    );
    return changed;
  }

  /** 某会话的 crons 账（快照替换语义，见 onEvent）。 */
  cronsOf(sessionId: string): TrackedCron[] {
    return this.crons.get(sessionId) ?? [];
  }

  /** 某会话的 workflow 账。 */
  workflowsOf(sessionId: string): Map<string, TrackedWorkflow> {
    return this.workflows.workflowsOf(sessionId);
  }

  /** 别名补采（见 WorkflowLedger.ensureAliases）。 */
  ensureWorkflowAliases(sessionId: string): void {
    this.workflows.ensureAliases(sessionId);
  }

  /** 某会话的跨会话消息流水（append-only）。 */
  messagesOf(sessionId: string) {
    return this.messages.messagesOf(sessionId);
  }

  /** 某会话的消息轮次（服务端判定归档与待回应）。 */
  messageThreadsOf(
    sessionId: string,
    peerStateOf: (peerSessionId: string) => MessagePeerState | null,
    now = Date.now(),
  ) {
    return this.messages.threadsOf(sessionId, peerStateOf, now);
  }

  /** daemon 重启重建：每会话重放最近事件窗口（分块让出事件循环）。 */
  async seedFromDb(
    rowsBySession?: ReadonlyMap<string, SeedEventRow[]>,
    chunkSize = 25,
  ): Promise<void> {
    const rows =
      rowsBySession ??
      (await this.deps.hookEvents.recentBySessions(this.deps.sessions.allSessionIds(), SEED_WINDOW));
    let n = 0;
    for (const [sessionId, list] of rows) {
      let sawStop = false;
      for (const row of list) {
        const payload = row.payload;
        if (payload?.eventType === 'Stop' || payload?.eventType === 'SubagentStop') sawStop = true;
        const raw = payload?.raw as { background_tasks?: unknown; session_crons?: unknown; prompt?: unknown } | null;
        const backgroundTasks = Array.isArray(raw?.background_tasks)
          ? (raw!.background_tasks as BackgroundTaskFact[]).filter(
              (x) => x && typeof x.id === 'string' && typeof x.status === 'string',
            )
          : undefined;
        const sessionCrons = sessionCronsOf(raw);
        this.onEvent({
          sessionId,
          payload,
          backgroundTasks,
          sessionCrons,
          at: row.createdAt,
        });
      }
      // 长回合把最近 50 条撑满时窗口里没有 Stop：单独取最新一条快照补 crons 账
      //（声明性全集只认最新那条，不能从窗外旧快照挤出来）。
      if (!sawStop) {
        const snapshot = this.deps.hookEvents.latestStopSnapshot(sessionId);
        const crons = sessionCronsOf(
          snapshot?.payload?.raw as { session_crons?: unknown } | null | undefined,
        );
        if (snapshot && crons) {
          this.crons.set(
            sessionId,
            crons.map((cron) => ({ cron, observedAt: snapshot.createdAt })),
          );
        }
      }
      n++;
      if (n % chunkSize === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
  }

  /** 会话删除级联。 */
  forgetSession(sessionId: string): void {
    this.agents.delete(sessionId);
    this.shells.delete(sessionId);
    this.monitors.delete(sessionId);
    this.crons.delete(sessionId);
    this.workflows.forget(sessionId);
    this.messages.forget(sessionId);
  }
}
