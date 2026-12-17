/** 数据面：与任务面板同源的三个列表 + SSE 帧接线。 */

import { catalogOf, type HarnessCatalog } from '@/lib/harness-catalog-core';
import { subscribeHook, subscribePush } from '@/lib/sse';
import { type SessionRow as ApiSessionRow, type HookDispatch, type InstallCapabilities } from '@/lib/api';

export const API_BASE = '/api';

export type SessionRow = ApiSessionRow;

export interface PendingQuestionEntry {
  sessionId: string;
}

export interface DataSnapshot {
  sessions: SessionRow[];
  dispatches: HookDispatch[];
  questions: PendingQuestionEntry[];
  harnessCatalog: HarnessCatalog;
  pendingRunning: Set<string>;
}

export async function fetchJson<T>(path: string): Promise<T | null> {
  try {
    const res = await fetch(`${API_BASE}${path}`);
    if (res.status === 401) return null; // cookie 失效：宿主会重开窗补种
    if (!res.ok) return null;
    return (await res.json()) as T;
  } catch {
    return null;
  }
}

let sessions: SessionRow[] = [];
let dispatches: HookDispatch[] = [];
let questions: PendingQuestionEntry[] = [];
let harnessCatalog: HarnessCatalog = catalogOf(null, { settled: false });
/** dispatch.started 帧已见、API 还没确认的会话（乐观置位，与列表 overlay 同思路）：
 *  聚合判据并进「运行中」，refreshSessions 回来即清（落库 dispatch 已可查）。 */
const pendingRunning = new Set<string>();
/** 行级补丁缓冲（与 session-status-store 同思路）：push 帧的绝对值先记下，
 *  落到 sessions 快照上再重算——聚合输入始终是一份完整行集。 */
const rowPatch: {
  alive?: Record<string, boolean>;
  interrupted?: Record<string, number>;
} = {};

export function dataSnapshot(): DataSnapshot {
  return { sessions, dispatches, questions, harnessCatalog, pendingRunning };
}

function applyRowPatch(): void {
  for (const s of sessions) {
    const alive = rowPatch.alive?.[s.sessionId];
    if (alive !== undefined) s.pidAlive = alive;
    const at = rowPatch.interrupted?.[s.sessionId];
    if (at !== undefined) s.interruptedAt = at;
  }
}

async function refreshSessions(): Promise<void> {
  const s = await fetchJson<{ sessions: SessionRow[] }>('/sessions');
  if (s) sessions = s.sessions;
  applyRowPatch();
  // API 已确认：落库 dispatch 可查了，乐观名单使命完成
  pendingRunning.clear();
}

async function refreshDispatches(): Promise<void> {
  const d = await fetchJson<{ dispatches: HookDispatch[] }>('/hooks/dispatches?limit=200');
  if (d) dispatches = d.dispatches;
}

async function refreshQuestions(): Promise<void> {
  const q = await fetchJson<{ questions: PendingQuestionEntry[] }>('/messaging/questions');
  if (q) questions = q.questions;
}

async function refreshCapabilities(): Promise<void> {
  const c = await fetchJson<InstallCapabilities>('/capabilities');
  if (c) harnessCatalog = catalogOf(c, { settled: true });
}

export async function refreshAll(): Promise<void> {
  await Promise.all([refreshSessions(), refreshDispatches(), refreshQuestions(), refreshCapabilities()]);
}

/**
 * 帧接线（与 dashboard 消费同一份流）：push 帧直接写状态，hook 帧只拉受影响的
 * 那一份——状态同步从「两套对账节拍」收敛成「同一拍」。
 */
export function connectSse(recompute: () => void): void {
  const applySessions = (): void => {
    applyRowPatch();
    recompute();
  };
  subscribePush<{ alive?: Record<string, boolean> }>('sessionLiveness', (p) => {
    if (p.alive) {
      rowPatch.alive = { ...rowPatch.alive, ...p.alive };
      applySessions();
    }
  });
  subscribePush<{ interrupted?: Record<string, number> }>('sessionInterrupt', (p) => {
    if (p.interrupted) {
      rowPatch.interrupted = { ...rowPatch.interrupted, ...p.interrupted };
      applySessions();
    }
  });
  // dispatch.started 直通乐观置位：会话列表靠 overlay 即时亮运行中，pet 同拍进
  // 跑轮——不等防抖 + 接口来回（延迟真凶）。API 回来后照常对账。
  subscribeHook(
    (frame) => {
      if (frame.sessionId) {
        pendingRunning.add(frame.sessionId);
        recompute();
      }
    },
    ['dispatch.started'],
  );
  // hook 域帧只拉受影响的那份（500ms 防抖沿用：帧密时合并成一拉）
  let debounce: number | null = null;
  const pull = (fn: () => Promise<void>): void => {
    if (debounce !== null) return;
    debounce = window.setTimeout(() => {
      debounce = null;
      void fn().then(recompute);
    }, 500);
  };
  subscribeHook((_frame) => pull(refreshSessions), [
    'event.ingested',
    'session.renamed',
    'watch.fired',
    'question.pending',
    'message.',
  ]);
  subscribeHook((_frame) => pull(refreshDispatches), ['dispatch.']);
  // 待答面快照帧直写（tracker 变化即推）；老 daemon 无此帧时 question.pending 兜底重拉。
  subscribePush<PendingQuestionEntry[]>('sessionQuestions', (q) => {
    questions = q;
    recompute();
  });
  subscribeHook((_frame) => pull(refreshQuestions), ['question.pending']);
}
