export interface OrchestrationEdge {
  id: string;
  from: string;
  to: string;
  /**
   * 边上的消息正文，支持变量：`{upstream}` 上游这一轮最终输出、`{summary}`
   * 本边提取结果（回落 `{upstream}`）、`{session}` 上游会话名。缺值占位原样
   * 保留 → 引擎渲染后判残留，残留即记失败（不投半截模板）。
   */
  text: string;
  /** 本边的提取指令（空 = 不提取）：对上游会话 fork 无头回合产出 `{summary}`。 */
  extract?: string;
  /**
   * 本边的放行条件（空 = 无条件）：对上游会话跑一次「衔接上下文的子 Agent」
   * （能力面，claude = fork），只认 yes/no 回答——yes 才投递；no / 判不出
   * （含 harness 无此能力面）都拦下并记 `stage:'condition'` 事件。
   */
  condition?: string;
  /**
   * 本边的文本预筛（空 = 不过筛）：`{upstream}`（宿主文末总结）里命中任一
   * 关键词（逗号/换行分隔，大小写不敏感子串）才继续（才烧 condition 的
   * fork）；不命中直接拦下——费 token 的判断不做，避免每回合都被触发。
   */
  when?: string;
}

export type OrchestrationNodeKind = 'session' | 'webhook' | 'trigger' | 'memory';

export interface OrchestrationNode {
  /**
   * session 节点 id = sessionId（运行态 pending 键、RunEvent.from/to、画布 flash
   * 全按它流转）；webhook 节点 = `w:<uuid>`；手动触发节点 = `t:<uuid>`；记忆
   * 出口节点 = `m:<uuid>`——四者互不碰撞。
   */
  id: string;
  kind: OrchestrationNodeKind;
  /** webhook 入口：入站触发 token（`POST /webhooks/orchestrate/<token>`）。 */
  webhookToken?: string;
  /** webhook 出口：出站 POST 目标与可选 HMAC 签名密钥。 */
  url?: string;
  secret?: string;
  /** webhook 出口：改用已登记的提醒通道（设置页维护；设了就不要求 url）。 */
  channelId?: string;
  /**
   * session 节点：中间节点也参与「自然回合触发下游」（入口恒可）。
   * 编排投出来的回合不算自然回合（消费前 pending 快照判），enabled 闸全局管。
   */
  autoFire?: boolean;
  /**
   * session 节点：本会话**挂起等人**（问答/权限确认）时也触发下游（herdr agent-wait
   * 参考）。显式勾选才生效（入口 session 同样要领这个标记）；`{upstream}` = 待答问题
   * 原文。switch（模型切换）态不算「等人干活」，不触发。
   */
  onBlocked?: boolean;
}

/** nodes JSON 的解析（只认新形；坏项丢弃——写入口已 zod 拦，这里只兜磁盘）。 */
export function parseNodes(raw: unknown): OrchestrationNode[] {
  let list: unknown;
  try {
    list = JSON.parse(String(raw));
  } catch {
    return [];
  }
  if (!Array.isArray(list)) return [];
  const out: OrchestrationNode[] = [];
  for (const n of list) {
    if (typeof n !== 'object' || n === null) continue;
    const o = n as Record<string, unknown>;
    if (typeof o.id !== 'string' || !o.id) continue;
    const node: OrchestrationNode = {
      id: o.id,
      kind:
        o.kind === 'webhook'
          ? 'webhook'
          : o.kind === 'trigger'
            ? 'trigger'
            : o.kind === 'memory'
              ? 'memory'
              : 'session',
    };
    if (typeof o.webhookToken === 'string' && o.webhookToken) node.webhookToken = o.webhookToken;
    if (typeof o.url === 'string' && o.url) node.url = o.url;
    if (typeof o.secret === 'string' && o.secret) node.secret = o.secret;
    if (typeof o.channelId === 'string' && o.channelId) node.channelId = o.channelId;
    if (o.autoFire === true) node.autoFire = true;
    if (o.onBlocked === true) node.onBlocked = true;
    out.push(node);
  }
  return out;
}

/** 入口 = 无入边节点；出口 = 无出边节点（校验/引擎/触发共用这一份图语义）。 */
export function graphDirections(
  nodes: readonly OrchestrationNode[],
  edges: readonly OrchestrationEdge[],
): { entries: OrchestrationNode[]; exits: OrchestrationNode[] } {
  const hasIn = new Set(edges.map((e) => e.to));
  const hasOut = new Set(edges.map((e) => e.from));
  return {
    entries: nodes.filter((n) => !hasIn.has(n.id)),
    exits: nodes.filter((n) => !hasOut.has(n.id)),
  };
}

export interface OrchestrationRow {
  id: number;
  name: string;
  /** 入口 session 节点所属项目（「项目编排」即按它过滤）；webhook-only 由创建方显式给。 */
  projectId: number;
  /** session 入口的首条消息（手动/定时触发投给入口会话；webhook 入口不用它）。 */
  startText: string;
  nodes: OrchestrationNode[];
  edges: OrchestrationEdge[];
  /** false = 停用：cron 不触发、入口会话的自然回合不自动启动。 */
  enabled: boolean;
  cron: string | null;
  lastCronAt: string | null;
  createdAt: string;
  updatedAt: string;
}

export type OrchestrationTrigger = 'manual' | 'webhook' | 'cron' | 'blocked';
export type OrchestrationRunStatus = 'running' | 'done' | 'failed' | 'cancelled' | 'interrupted';

export interface RunPending {
  messageId: string;
  at: string;
}

export interface RunEvent {
  at: string;
  from: string;
  to: string;
  edgeId: string;
  ok: boolean;
  error?: string;
  /**
   * 事件种类：缺省 = 一次投递；`ensure` = 目标判死后拉起会话的一次尝试；
   * `condition` = 条件边判定（放行与拦下都落一条——谁判的、依据什么在 source/detail）；
   * `defer` = 人在场闸挂起（占位 pending 已入队，用户下一轮消费时真投）；
   * `memory` = 记忆出口落一条（含「判为不值得留、跳过」的那类，原因在 detail）。
   */
  stage?: 'ensure' | 'condition' | 'defer' | 'memory';
  /** 耗时（ms）：ensure 用；投递事件不带。 */
  ms?: number;
  /** condition 事件专用：谁做的判断（decision-model / fork）。 */
  source?: string;
  /** condition 事件专用：判断依据（如 `P(yes)=0.85`）。 */
  detail?: string;
}

export interface OrchestrationRunState {
  /** 每会话未消化的投递（该会话下一次回合完成时消耗一条）。 */
  pending: Record<string, RunPending[]>;
  events: RunEvent[];
}

export interface OrchestrationRunRow {
  id: number;
  orchestrationId: number;
  orchestrationName: string;
  projectId: number;
  trigger: OrchestrationTrigger;
  status: OrchestrationRunStatus;
  deliveries: number;
  state: OrchestrationRunState;
  error: string | null;
  createdAt: string;
  finishedAt: string | null;
  updatedAt: string;
}

/** 列表/帧用的轻量形态：丢 events、pending 落成计数。 */
export type OrchestrationRunSummary = Omit<OrchestrationRunRow, 'state'> & {
  pendingCounts: Record<string, number>;
};

export function pendingCountsOf(state: OrchestrationRunState): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const [sessionId, list] of Object.entries(state.pending)) {
    if (list.length > 0) counts[sessionId] = list.length;
  }
  return counts;
}

export function toRunSummary(row: OrchestrationRunRow): OrchestrationRunSummary {
  const { state, ...rest } = row;
  return { ...rest, pendingCounts: pendingCountsOf(state) };
}

export function emptyState(): OrchestrationRunState {
  return { pending: {}, events: [] };
}

export function toOrchestration(row: Record<string, unknown>): OrchestrationRow {
  return {
    id: Number(row.id),
    name: String(row.name),
    projectId: Number(row.project_id),
    startText: String(row.start_text ?? ''),
    nodes: parseNodes(row.nodes),
    edges: parseJson<OrchestrationEdge[]>(row.edges, []),
    enabled: Number(row.enabled ?? 1) !== 0,
    cron: row.cron == null ? null : String(row.cron),
    lastCronAt: row.last_cron_at == null ? null : String(row.last_cron_at),
    createdAt: String(row.created_at),
    updatedAt: String(row.updated_at),
  };
}

export function toRun(row: Record<string, unknown>): OrchestrationRunRow {
  const state = parseJson<OrchestrationRunState>(row.state, emptyState());
  return {
    id: Number(row.id),
    orchestrationId: Number(row.orchestration_id),
    orchestrationName: String(row.orchestration_name),
    projectId: Number(row.project_id),
    trigger: String(row.trigger) as OrchestrationTrigger,
    status: String(row.status) as OrchestrationRunStatus,
    deliveries: Number(row.deliveries),
    state: { pending: state.pending ?? {}, events: state.events ?? [] },
    error: row.error == null ? null : String(row.error),
    createdAt: String(row.created_at),
    finishedAt: row.finished_at == null ? null : String(row.finished_at),
    updatedAt: String(row.updated_at),
  };
}

export function parseJson<T>(raw: unknown, fallback: T): T {
  try {
    return JSON.parse(String(raw)) as T;
  } catch {
    return fallback;
  }
}
