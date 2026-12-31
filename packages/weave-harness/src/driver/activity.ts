/**
 * activity 面
 */

import type { NarrationText } from './widgets.js';

export interface ActivityAgentRow {
  agentId: string;
  agentType?: string;
  description?: string;
  /** 子 agent 实际使用的模型（转录/元数据可读时给出）。 */
  model?: string | null;
  status: 'running' | 'completed';
  /** 子 agent 独立转录绝对路径（详情端点的白名单锚点）；null = 不知道在哪。 */
  transcriptPath: string | null;
  startedAt: string | null;
  /** 转录最后写入时刻：事件账缺账时 server 用它判静默期（久未动 = 已结束）。 */
  updatedAt?: string | null;
}

export interface ActivityTaskRow {
  id: string;
  subject: string;
  activeForm?: string;
  status: string;
  blocks: string[];
  blockedBy: string[];
}

export interface ActivityShellRow {
  taskId: string;
  command?: string;
  description?: string;
  status: string;
  /** 输出文件绝对路径；null = 没找到（tmp 扫描与事件提取都落空）。 */
  outputPath: string | null;
}

/** Monitor 工具启动的监视任务（后台任务 type:'monitor'；与 shell 同形）。 */
export interface ActivityMonitorRow {
  taskId: string;
  command?: string;
  description?: string;
  status: string;
}

/** 会话内定时任务（hook `session_crons` 快照；宿主 2.1.319 schema 实测恒 4 键）。 */
export interface ActivityCronRow {
  id: string;
  /** cron 表达式原样（5 段）。 */
  schedule: string;
  recurring: boolean;
  /** 到点投给会话的正文（宿主已截到 1000 字符）。 */
  prompt: string;
  /** durable = 项目 `.claude/scheduled_tasks.json` 文件面；session = 会话内存（hook 快照）。 */
  source: 'session' | 'durable';
}

/** `claude --bg` 后台会话（`~/.claude/jobs/<8hex>/state.json`，宿主自维护全状态）。 */
export interface ActivityBackgroundSessionRow {
  jobId: string;
  name: string | null;
  /** 实测五态：working/idle/done/failed/stopped——原样透传不译。 */
  state: string;
  detail: string | null;
  tempo: string | null;
  /** inFlight 折叠。 */
  pending: { tasks: number; queued: number };
  /** claude 会话 UUID：与 weave 会话行同源，关联钩子。 */
  sessionId: string | null;
  /** 归属过滤键（cwd 前缀判项目）。 */
  cwd: string | null;
  startedAt: string | null;
  updatedAt: string | null;
}

/** Workflow 单个阶段（journal.jsonl 的 started/result 事件归组；phase 宿主权威）。 */
export interface ActivityWorkflowPhase {
  name: string;
  /** 该阶段的子 agent（label = journal started 的 label，截断；status 按 result 事件配对）。 */
  agents: Array<{
    agentId: string;
    label: string;
    status: 'running' | 'completed';
  }>;
}

/** Workflow 工具编排运行：磁盘面 = `<subagents>/workflows/<runId>/`（journal + agent metas，
 *  phase 结构宿主权威）；快照面 = background_tasks 的 type:'workflow' 条目（status 权威）。 */
export interface ActivityWorkflowRow {
  runId: string;
  name?: string;
  status: string;
  description?: string;
  /** 磁盘面解析出的阶段结构（快照-only 行没有——如实缺席）。 */
  phases?: ActivityWorkflowPhase[];
  /** 起止时刻（磁盘面：journal 目录首/末文件 mtime——journal 事件本身无时间戳）。 */
  startedAt?: string;
  updatedAt?: string;
}

/** 宿主原生 SendMessage 工具调用（跨会话消息流水；append-only）。 */
export interface ActivityMessageRow {
  direction: 'out' | 'in';
  /** out = 收件人；in = 发送方名字（cross-session-message 的 from-name）。 */
  peer: string;
  summary?: string;
  /** 正文首行预览（out 的 message 首行 / in 的包裹内正文首行）。 */
  preview?: string;
  /** 完整正文（popup 查看用；4k 上限裁尾）。 */
  body?: string;
  ok: boolean | null;
  at: string;
}

export interface ActivitySnapshot {
  agents: ActivityAgentRow[];
  /** 当前存在的任务清单（宿主清空目录后文件没了 ⇒ null，不再从事件账重建）。 */
  tasks: ActivityTaskRow[] | null;
  shells: ActivityShellRow[];
  monitors?: ActivityMonitorRow[] | null;
  /** 四类扩展全部可空：null = 该 harness 不报/本会话没有（不摆空壳）。 */
  crons?: ActivityCronRow[] | null;
  backgroundSessions?: ActivityBackgroundSessionRow[] | null;
  workflows?: ActivityWorkflowRow[] | null;
  messages?: ActivityMessageRow[] | null;
}

/** 会话活动的八个类（面板分组固定序）。 */
export type ActivityKind =
  | 'agents'
  | 'tasks'
  | 'shells'
  | 'monitors'
  | 'crons'
  | 'backgroundSessions'
  | 'workflows'
  | 'messages';

/** 文件面活动解析结果的持久缓存端口（server 提供 cache/ 下落盘实现；harness 只管 key 与解析）。 */
export interface ActivityFactsCache {
  get(key: string): unknown;
  set(key: string, value: unknown): void;
  delete?(key: string): void;
}

export interface ActivitySurface {
  /**
   * 本 harness 声明支持的活动类（面板分组与端点合账按它过滤——**不同 harness
   * 支持范围不一样，不与 claude 对齐**）：未声明的类 server 不合账不下发、web
   * 不摆分组。claude = 全八类；shells/monitors/messages 三类是 server 事件账
   * （frameFacts 协议扩展）喂的，声明它们的前提是事件面也建了。
   */
  kinds: readonly ActivityKind[];
  /** 文件面快照：subagents 目录 + tasks 目录（shell 归 server 账本合入）。 */
  sessionActivity(
    req: {
      sessionId: string;
      /** 主转录路径（server 的探针答，宿主不自己拼目录）；null = 不知道在哪。 */
      transcriptPath: string | null;
      /** 项目根（scheduled_tasks.json 等项目级文件的定位源；server 查库得出，绝不收前端路径）。 */
      projectPath?: string;
    },
    cache?: ActivityFactsCache,
  ): Promise<
    Pick<ActivitySnapshot, 'agents' | 'tasks' | 'crons' | 'backgroundSessions' | 'workflows'> | null
  >;
  /** 轻量定时任务面：只查本会话的 durable cron（供清扫器判保留，不拉全量活动快照）。读失败应抛出。 */
  sessionCrons?(
    req: { sessionId: string; projectPath?: string },
    cache?: ActivityFactsCache,
  ): Promise<ActivityCronRow[]>;
  /**
   * 子 agent 独立转录的 assistant 正文段（增量）：offset = 上次读到的字节位，
   * 返回 nextOffset 供续读。transcriptPath 必须是 subagents/ 下的文件（调用方
   * 先过 `subagentsDirOf` 白名单），null = 文件不在。
   */
  agentTranscript(req: {
    transcriptPath: string;
    offset?: number;
  }): Promise<{ segs: NarrationText[]; nextOffset: number | null } | null>;
  /**
   * 后台 shell 输出尾部。路径**只从盘上找**（`<tmp>/claude/<目录段>/<会话id>/tasks/<taskId>.output`
   * 扫描；目录段是宿主散列、resume 后会话 id 段也会换，实测 84ac7ff3 vs 6e3e6094
   * ——绝不由 cwd/会话 id 拼路径），白名单 = 命中文件必须落在 tmpdir/claude 下。
   */
  shellOutput(req: {
    taskId: string;
    cwd: string | null;
    sessionId: string;
    /** 事件回执里的 backgroundOutputPath（有则优先；仍需过白名单）。 */
    outputPath?: string | null;
    bytes?: number;
  }): Promise<{ text: string; truncated: boolean } | null>;
  /** 后台 shell 是否已退出（输出文件尾部有退出标记）；null = 文件缺失/判不动。 */
  shellExited?(req: {
    taskId: string;
    cwd: string | null;
    sessionId: string;
    outputPath?: string | null;
  }): Promise<boolean | null>;
  /** 子 agent 转录目录（详情端点白名单判据用）；null = 主转录路径未知。 */
  subagentsDirOf(transcriptPath: string | null): string | null;
  /**
   * 活动面轻指纹（后台会话等文件面状态变化不产生 hook 事件）：值变即触发
   * 前端重拉 /activity 合账。缺省 = 无文件面指纹。
   */
  stamp?(): string;
}
