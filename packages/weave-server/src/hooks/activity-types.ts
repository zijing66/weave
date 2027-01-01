import type { BackgroundTaskFact, SessionCronFact } from '@weavecode/harness';
import type { HookEventRepository } from '../repositories/hook-events.js';
import type { SessionRepository } from '../repositories/sessions.js';
import type { NormalizedHookPayload } from './types.js';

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
  /** 宿主写出的后台输出文件路径（文件面判退出用；不在 API 下发）。 */
  outputPath?: string;
  lastSeenAt: string;
}

export type TrackedMonitor = TrackedShell;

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
  peerSessionId?: string;
  peerProjectId?: number | null;
  summary?: string;
  preview?: string;
  /** 完整正文（popup 查看用；4k 上限裁尾，与 capFields 口径对齐）。 */
  body?: string;
  ok: boolean | null;
  at: string;
}

/** 跨会话消息轮次：同一对端的往返为一轮；lifecycle 由服务端判定。 */
export interface TrackedMessageThread {
  rows: TrackedMessage[];
  peer: string;
  peerSessionId?: string | null;
  peerProjectId?: number | null;
  state: 'replied' | 'sent' | 'failed' | 'received';
  startedAt: string;
  lastAt: string;
  /** 目标会话已停止运行满 5 分钟（或目标未知且轮次末已过 5 分钟）→ 收进历史。 */
  retired: boolean;
  /** 只发出且超过 5 分钟无回应。 */
  awaiting: boolean;
}

export interface MessagePeerState {
  busy: boolean;
  lastSeenAt?: string | null;
}

/** 目标会话停止运行满 5 分钟才归档消息轮次。 */
export const MESSAGE_THREAD_RETIRE_MS = 5 * 60_000;
/** 发出后无回应超过 5 分钟标「待回应」。 */
export const MESSAGE_THREAD_AWAIT_MS = 5 * 60_000;
/** 回合开着但静默超过此时长视为已停止（与前端 status 的回合兜底同窗）。 */
export const MESSAGE_TURN_STALE_MS = 5 * 60_000;

/** messages 流水封顶（滑窗，超出裁最旧）。 */
export const MESSAGES_CAP = 50;

/** 完整正文落账上限（对齐 capFields 4k：popup 里够看，账面不吞内存）。 */
export const MESSAGE_BODY_CAP = 4096;

/** 状态机输入（handleIngestedRecords 逐条喂给；seedFromDb 重放同形）。 */
export interface ActivityEventInput {
  sessionId: string;
  payload: NormalizedHookPayload | null;
  /** Stop/SubagentStop 的 background_tasks 元数据（frameFacts 已提取的形状）。 */
  backgroundTasks?: BackgroundTaskFact[];
  /** PostToolUse(Bash) 的后台 shell 出生信号。 */
  bgShell?: { taskId: string };
  /** PostToolUse(Monitor) 的监视任务出生信号。 */
  bgMonitor?: { taskId: string; description?: string; command?: string };
  /** Stop/SubagentStop 的 session_crons 快照（声明性全集，整账替换）。 */
  sessionCrons?: SessionCronFact[];
  /** 事件真实时刻（seed 重放传 created_at——重放用墙钟会把历史消息时间全刷成
   *  重启时刻；缺省 = ingest 当下）。 */
  at?: string;
}

export interface ActivityTrackerDeps {
  sessions: Pick<SessionRepository, 'allSessionIds' | 'getBySessionId' | 'getByTitle'>;
  hookEvents: Pick<HookEventRepository, 'listBySession' | 'recentBySessions' | 'latestStopSnapshot'>;
}

/** seed 重放窗口（每会话最近事件条数：spawn→stop 之间事件少，窗口管住的是
 *  「最近一条带 background_tasks 的快照」——50 够）。 */
export const SEED_WINDOW = 50;

/** 正文首行（preview 用；空串/纯空白 = undefined）。 */
export function firstLineOf(text: string): string | undefined {
  const line = text.split('\n', 1)[0]?.trim();
  return line ? line : undefined;
}
