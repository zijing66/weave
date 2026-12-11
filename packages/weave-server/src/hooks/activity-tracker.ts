import type { BackgroundTaskFact, SessionCronFact } from '@weavecode/harness';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { NormalizedHookPayload } from './types.js';

/**
 * 会话活动跟踪器（内存态状态机）：从 ingest 事件流派生「子 agent / 后台 shell」的
 * 运行态账本，供对话头部活动行展示。文件面事实（subagents 目录、tasks 目录、shell
 * 输出文件）归 harness 的 activity 槽（surface），事件面归这里——两边在
 * `GET /sessions/:id/activity` 合账。
 *
 * 存量口径 = 「当前还在的」（用户裁决：已移除的不显示，不管运行状态）：
 * - 子 agent 的存量由文件面（subagents 目录里的转录）决定，账只管状态；
 * - 后台 shell 没有文件面判据，账本只增不删：快照里没有的说明它结束了，
 *   翻 completed 交给前端收纳（已停止的仍要可查）。
 *
 * 置位/翻转（状态机输入 = 归一化 payload）：
 * - PostToolUse(Agent) 带 isAsync+agentId → 子 agent 出生（running，后台 agent）；
 * - SubagentStart 的 agent_id → 子 agent 出生（running，前台 agent 唯一的结构化信号）；
 * - PostToolUse(Bash) 带 backgroundTaskId → 后台 shell 出生（running，command 取
 *   本次 toolInput.command——同帧就有，不必等 background_tasks 快照）；
 * - agent_id（子 agent 自身事件）→ 活性续期；
 * - Stop/SubagentStop 的 background_tasks 快照 → 整集对账（status 翻转 + 存量权威）；
 * - SubagentStop 的 agent_id → 该子 agent completed。
 *
 * daemon 重启由 seedFromDb 按最近事件窗口重放重建。
 */

/** 一枚子 agent 的账（server 侧事件面；meta/description 由 surface 文件面补）。 */
export interface TrackedAgent {
  status: 'running' | 'completed';
  agentType?: string;
  description?: string;
  /** 最近一次相关事件时刻（ISO）。 */
  lastSeenAt: string;
}

export interface TrackedShell {
  taskId: string;
  status: string;
  command?: string;
  description?: string;
  lastSeenAt: string;
}

/** crons 账：声明性清单，最后一条快照即全集（与 background_tasks 的翻转语义不同）。 */
export interface TrackedCron {
  cron: SessionCronFact;
  observedAt: string;
}

export interface TrackedWorkflow {
  runId: string;
  name?: string;
  status: string;
  description?: string;
  lastSeenAt: string;
}

/** 跨会话消息流水（append-only，cap 滑窗；out = PostToolUse(SendMessage)，in = UserPromptSubmit 包裹）。 */
export interface TrackedMessage {
  direction: 'out' | 'in';
  peer: string;
  summary?: string;
  preview?: string;
  /** 完整正文（popup 查看用；4k 上限裁尾，与 capFields 口径对齐）。 */
  body?: string;
  ok: boolean | null;
  at: string;
}

/** messages 流水封顶（滑窗，超出裁最旧）。 */
const MESSAGES_CAP = 50;

/** 完整正文落账上限（对齐 capFields 4k：popup 里够看，账面不吞内存）。 */
const MESSAGE_BODY_CAP = 4096;

/** 状态机输入（handleIngestedRecords 逐条喂给；seedFromDb 重放同形）。 */
export interface ActivityEventInput {
  sessionId: string;
  payload: NormalizedHookPayload | null;
  /** Stop/SubagentStop 的 background_tasks 元数据（frameFacts 已提取的形状）。 */
  backgroundTasks?: BackgroundTaskFact[];
  /** PostToolUse(Bash) 的后台 shell 出生信号。 */
  bgShell?: { taskId: string };
  /** Stop/SubagentStop 的 session_crons 快照（声明性全集，整账替换）。 */
  sessionCrons?: SessionCronFact[];
  /** 事件真实时刻（seed 重放传 created_at——重放用墙钟会把历史消息时间全刷成
   *  重启时刻；缺省 = ingest 当下）。 */
  at?: string;
}

export interface ActivityTrackerDeps {
  sessions: Pick<SessionRepository, 'list' | 'getBySessionId'>;
  hookEvents: Pick<HookEventRepository, 'listBySession'>;
}

/** seed 重放窗口（每会话最近事件条数：spawn→stop 之间事件少，窗口管住的是
 *  「最近一条带 background_tasks 的快照」——50 够）。 */
const SEED_WINDOW = 50;

export class ActivityTracker {
  /** sessionId → agentId → 账。 */
  private readonly agents = new Map<string, Map<string, TrackedAgent>>();
  /** sessionId → taskId → 账。 */
  private readonly shells = new Map<string, Map<string, TrackedShell>>();
  /** sessionId → crons 账（最后一条快照整体替换）。 */
  private readonly crons = new Map<string, TrackedCron[]>();
  /** sessionId → workflow 账。 */
  private readonly workflows = new Map<string, Map<string, TrackedWorkflow>>();
  /** sessionId →（宿主 background task id → workflow runId）别名：同一 workflow
   *  两套 id 命名空间（快照面 = taskId 如 wxhelbqtd；磁盘 journal 面 = runId 如
   *  wf_xxx），唯一交汇点 = PostToolUse(Workflow) 回执同时带的两个 id。 */
  private readonly wfAliasByTaskId = new Map<string, Map<string, string>>();
  /** 已补采过别名的会话（进程内一次）。 */
  private readonly wfAliasSeeded = new Set<string>();
  /** sessionId → messages 流水（append-only）。 */
  private readonly messages = new Map<string, TrackedMessage[]>();

  constructor(private readonly deps: ActivityTrackerDeps) {}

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
      if (resp && typeof resp.taskId === 'string' && typeof resp.runId === 'string') {
        this.wfAliasMap(sessionId).set(resp.taskId, resp.runId);
        const name = typeof resp.workflowName === 'string' ? resp.workflowName : undefined;
        if (name) {
          const hit = this.workflowMap(sessionId).get(resp.runId);
          if (hit && !hit.name) hit.name = name;
        }
      }
      return;
    }
    // 后台 shell 出生（Bash 异步返回），command 取同帧 toolInput。
    if (eventType === 'PostToolUse' && toolName === 'Bash') {
      if (input.bgShell) {
        const cmd =
          payload.toolInput && typeof payload.toolInput === 'object'
            ? (payload.toolInput as { command?: unknown }).command
            : undefined;
        const desc =
          payload.toolInput && typeof payload.toolInput === 'object'
            ? (payload.toolInput as { description?: unknown }).description
            : undefined;
        this.shellMap(sessionId).set(input.bgShell.taskId, {
          taskId: input.bgShell.taskId,
          status: 'running',
          ...(typeof cmd === 'string' && cmd ? { command: cmd } : {}),
          ...(typeof desc === 'string' && desc ? { description: desc } : {}),
          lastSeenAt: now,
        });
      }
      return;
    }
    // 跨会话消息发出（宿主原生 SendMessage 工具）：append-only 流水。
    if (eventType === 'PostToolUse' && toolName === 'SendMessage') {
      this.recordOutgoingMessage(sessionId, payload, now);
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
        this.recordIncomingMessage(sessionId, rawPrompt, now);
        return;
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

  /** 发出向流水：preview 取 message 首行（message 可能是协议对象非 string，判型）。
   *  收件人显示优先会话名——模型传的是会话 id 时按库反查（与 push-notify 同一口径
   *  `title ?? slice(0,8)`）；已像名字的（非 hex8/uuid 形）原样保留。 */
  private recordOutgoingMessage(sessionId: string, payload: NormalizedHookPayload, now: string): void {
    const input =
      payload.toolInput && typeof payload.toolInput === 'object'
        ? (payload.toolInput as Record<string, unknown>)
        : null;
    const to = input && typeof input.to === 'string' ? input.to : null;
    if (!to || !input) return;
    const resp =
      payload.toolResponse && typeof payload.toolResponse === 'object'
        ? (payload.toolResponse as Record<string, unknown>)
        : null;
    const ok = resp && typeof resp.success === 'boolean' ? resp.success : null;
    const message = input.message;
    const preview = typeof message === 'string' ? firstLineOf(message) : undefined;
    const body = typeof message === 'string' && message.trim() ? message.slice(0, MESSAGE_BODY_CAP) : undefined;
    const summary = typeof input.summary === 'string' && input.summary ? input.summary : undefined;
    const peer = this.peerDisplayOf(to);
    this.appendMessage(sessionId, {
      direction: 'out',
      peer,
      ok,
      at: now,
      ...(summary ? { summary } : {}),
      ...(preview ? { preview } : {}),
      ...(body ? { body } : {}),
    });
  }

  /** 对端显示名：像会话 id（uuid / 8+ 位 hex 串）才反查库取名，其余（已是名字、
   *  uds|bridge、agent id 形）原样。 */
  private peerDisplayOf(raw: string): string {
    const looksId = /^[0-9a-f]{8}-[0-9a-f]{4}/i.test(raw) || /^[0-9a-f]{8,}$/i.test(raw);
    if (!looksId) return raw;
    const row = this.deps.sessions.getBySessionId(raw);
    return row?.title ?? raw.slice(0, 8);
  }

  /** 收到向流水：剥 `<cross-session-message from=... from-name="名字" ...>` 包裹取发送方与首行。 */
  private recordIncomingMessage(sessionId: string, rawPrompt: string, now: string): void {
    const m = /<cross-session-message\b[^>]*from-name="([^"]*)"/.exec(rawPrompt);
    const fromName = m?.[1] ?? null;
    const fallback = /<cross-session-message\b[^>]*from="([^"]*)"/.exec(rawPrompt);
    const peer = fromName ?? fallback?.[1] ?? 'unknown';
    const bodyStart = rawPrompt.indexOf('>', rawPrompt.indexOf('<cross-session-message'));
    const closing = rawPrompt.indexOf('</cross-session-message>');
    const body =
      bodyStart >= 0 && closing > bodyStart
        ? rawPrompt.slice(bodyStart + 1, closing)
        : rawPrompt;
    const preview = firstLineOf(body.replace(/\s+/g, ' ').trim());
    const trimmed = body.trim();
    const full = trimmed ? trimmed.slice(0, MESSAGE_BODY_CAP) : undefined;
    this.appendMessage(sessionId, {
      direction: 'in',
      peer,
      ok: null,
      at: now,
      ...(preview ? { preview } : {}),
      ...(full ? { body: full } : {}),
    });
  }

  private appendMessage(sessionId: string, row: TrackedMessage): void {
    const list = this.messages.get(sessionId) ?? [];
    list.push(row);
    if (list.length > MESSAGES_CAP) list.splice(0, list.length - MESSAGES_CAP);
    this.messages.set(sessionId, list);
  }

  /** background_tasks 快照整集对账：按 type 补/翻账。 */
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
      } else if (task.type === 'workflow') {
        // 与 shell 同属运行态：upsert + 不在快照翻 completed（照 shell 模式）。
        // 快照 id 可能是宿主 taskId——先解别名落到 runId 真账，避免同一 workflow
        // 在账上双行（taskId 行 + runId 行）。别名补采挪到首见 workflow 才做
        // （曾放 seedFromDb 逐会话 eager：2000 行/会话 × 全部会话 = 36 万行 360MB
        // payload parse，冷启动独占 6s——而全库 Workflow 回执只有 1 条）。
        this.ensureWorkflowAliases(sessionId);
        const map = this.workflowMap(sessionId);
        const id = this.wfAliasMap(sessionId).get(task.id) ?? task.id;
        const hit = map.get(id);
        if (hit) {
          hit.status = task.status;
          hit.lastSeenAt = now;
          if (task.description && !hit.description) hit.description = task.description;
          if (task.name && !hit.name) hit.name = task.name;
        } else {
          map.set(id, {
            runId: id,
            status: task.status,
            ...(task.name ? { name: task.name } : {}),
            ...(task.description ? { description: task.description } : {}),
            lastSeenAt: now,
          });
        }
      } else if (task.type === 'shell') {
        const hit = this.shells.get(sessionId)?.get(task.id);
        if (hit) {
          hit.status = task.status;
          hit.lastSeenAt = now;
          if (task.description && !hit.description) hit.description = task.description;
          if (task.command && !hit.command) hit.command = task.command;
        } else {
          this.shellMap(sessionId).set(task.id, {
            taskId: task.id,
            status: task.status,
            ...(task.command ? { command: task.command } : {}),
            ...(task.description ? { description: task.description } : {}),
            lastSeenAt: now,
          });
        }
      }
    }
    // 快照 = 宿主此刻的后台任务列表：不在里面的 shell 已经结束了，翻 completed
    // 留给前端收纳（**不删账**——已停止的仍要可查），避免永远挂着 running。
    const shellMap = this.shells.get(sessionId);
    if (shellMap) {
      const alive = new Set(tasks.filter((t) => t.type === 'shell').map((t) => t.id));
      for (const [id, hit] of shellMap) if (!alive.has(id)) hit.status = 'completed';
    }
    const workflowMap = this.workflows.get(sessionId);
    if (workflowMap) {
      // 快照 id 过别名再比对（快照恒发 taskId，账键恒 runId）。
      const alias = this.wfAliasMap(sessionId);
      const alive = new Set(
        tasks.filter((t) => t.type === 'workflow').map((t) => alias.get(t.id) ?? t.id),
      );
      for (const [, hit] of workflowMap) if (!alive.has(hit.runId)) hit.status = 'completed';
    }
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

  private workflowMap(sessionId: string): Map<string, TrackedWorkflow> {
    const map = this.workflows.get(sessionId) ?? new Map<string, TrackedWorkflow>();
    this.workflows.set(sessionId, map);
    return map;
  }

  /** 某会话的子 agent 账（端点合账用）。 */
  agentsOf(sessionId: string): Map<string, TrackedAgent> {
    return this.agents.get(sessionId) ?? new Map();
  }

  /** 某会话的后台 shell 账。 */
  shellsOf(sessionId: string): Map<string, TrackedShell> {
    return this.shells.get(sessionId) ?? new Map();
  }

  /** 某会话的 crons 账（快照替换语义，见 onEvent）。 */
  cronsOf(sessionId: string): TrackedCron[] {
    return this.crons.get(sessionId) ?? [];
  }

  /** 某会话的 workflow 账。 */
  workflowsOf(sessionId: string): Map<string, TrackedWorkflow> {
    return this.workflows.get(sessionId) ?? new Map();
  }

  private wfAliasMap(sessionId: string): Map<string, string> {
    const map = this.wfAliasByTaskId.get(sessionId) ?? new Map<string, string>();
    this.wfAliasByTaskId.set(sessionId, map);
    return map;
  }

  /** 别名补采：PostToolUse(Workflow) 回执滑出 seed 窗口（长会话几百条工具事件很
   *  常见）时，重启重建的别名映射会缺——定向查库补一遍（走 session+type 索引，
   *  每会话进程内一次；回执占比极小，扫不动账）。 */
  ensureWorkflowAliases(sessionId: string): void {
    if (this.wfAliasSeeded.has(sessionId)) return;
    this.wfAliasSeeded.add(sessionId);
    try {
      for (const row of this.deps.hookEvents.listBySession(sessionId, 2000, undefined, ['PostToolUse'])) {
        let payload: NormalizedHookPayload | null = null;
        try {
          payload = JSON.parse(row.payload) as NormalizedHookPayload;
        } catch {
          continue;
        }
        if (payload?.toolName !== 'Workflow') continue;
        const resp = payload.toolResponse as { taskId?: unknown; runId?: unknown; workflowName?: unknown } | null;
        if (resp && typeof resp.taskId === 'string' && typeof resp.runId === 'string') {
          this.wfAliasMap(sessionId).set(resp.taskId, resp.runId);
          const name = typeof resp.workflowName === 'string' ? resp.workflowName : undefined;
          if (name) {
            const hit = this.workflows.get(sessionId)?.get(resp.runId);
            if (hit && !hit.name) hit.name = name;
          }
        }
      }
    } catch {
      // 查库失败不拦合账：别名缺 = 可能双行，下次进程重启再补
    }
  }

  /** 某会话的跨会话消息流水（append-only）。 */
  messagesOf(sessionId: string): TrackedMessage[] {
    return this.messages.get(sessionId) ?? [];
  }

  /** daemon 重启重建：每会话重放最近事件窗口。 */
  seedFromDb(): void {
    for (const session of this.deps.sessions.list()) {
      for (const row of this.deps.hookEvents.listBySession(session.sessionId, SEED_WINDOW)) {
        let payload: NormalizedHookPayload | null = null;
        try {
          payload = JSON.parse(row.payload) as NormalizedHookPayload;
        } catch {
          payload = null;
        }
        const raw = payload?.raw as { background_tasks?: unknown; session_crons?: unknown; prompt?: unknown } | null;
        const backgroundTasks = Array.isArray(raw?.background_tasks)
          ? (raw!.background_tasks as BackgroundTaskFact[]).filter(
              (x) => x && typeof x.id === 'string' && typeof x.status === 'string',
            )
          : undefined;
        const sessionCrons = Array.isArray(raw?.session_crons)
          ? (raw!.session_crons as SessionCronFact[]).filter(
              (x) =>
                x &&
                typeof x === 'object' &&
                typeof x.id === 'string' &&
                typeof x.schedule === 'string' &&
                typeof x.prompt === 'string',
            )
          : undefined;
        this.onEvent({
          sessionId: session.sessionId,
          payload,
          backgroundTasks,
          sessionCrons,
          at: row.createdAt,
        });
      }
    }
  }

  /** 会话删除级联。 */
  forgetSession(sessionId: string): void {
    this.agents.delete(sessionId);
    this.shells.delete(sessionId);
    this.crons.delete(sessionId);
    this.workflows.delete(sessionId);
    this.wfAliasByTaskId.delete(sessionId);
    this.wfAliasSeeded.delete(sessionId);
    this.messages.delete(sessionId);
  }
}

/** 正文首行（preview 用；空串/纯空白 = undefined）。 */
function firstLineOf(text: string): string | undefined {
  const line = text.split('\n', 1)[0]?.trim();
  return line ? line : undefined;
}
