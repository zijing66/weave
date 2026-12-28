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
  /** Stop/SubagentStop 的 session_crons 快照（声明性全集，整账替换）。 */
  sessionCrons?: SessionCronFact[];
  /** 事件真实时刻（seed 重放传 created_at——重放用墙钟会把历史消息时间全刷成
   *  重启时刻；缺省 = ingest 当下）。 */
  at?: string;
}

export interface ActivityTrackerDeps {
  sessions: Pick<SessionRepository, 'allSessionIds' | 'getBySessionId'>;
  hookEvents: Pick<HookEventRepository, 'listBySession' | 'recentBySessions'>;
}

/** seed 重放窗口（每会话最近事件条数：spawn→stop 之间事件少，窗口管住的是
 *  「最近一条带 background_tasks 的快照」——50 够）。 */
export const SEED_WINDOW = 50;

/** 正文首行（preview 用；空串/纯空白 = undefined）。 */
export function firstLineOf(text: string): string | undefined {
  const line = text.split('\n', 1)[0]?.trim();
  return line ? line : undefined;
}
