import type { IncomingMessage, ServerResponse } from 'node:http';
import type { CommandExecution } from '@weavecode/harness';
import type { WeaveServerDeps } from '../../server.js';
import type {
  ConversationTimeBound,
  ToolEchoBound,
} from '../../../repositories/hook-events.js';
import { sendJson } from '../../http.js';
import { latestHarnessOf, projectOfSession } from './context.js';
import {
  attachConversationImages,
  collectAnswerEchoes,
  collectCommandExecutions,
  type ConversationEventRow,
} from './conversation-sources.js';

/**
 * 会话统一对话时间线：hook 开轮/闭轮/压缩收尾 + 转录命令回显 + 作答回显合并成
 * 一个按统一时间戳 `at` 排序、以统一 `offset` 游标分页的序列。客户端不再自己
 * 跨多个接口按时刻拼窗口（旧做法会让全历史辅助条目混进最新一页事件里）。
 */

export type ConversationTimelineItem =
  | { kind: 'hook'; at: string; offset: string; event: ConversationEventRow }
  | { kind: 'command'; at: string; offset: string; execution: CommandExecution }
  | {
      kind: 'answer';
      at: string;
      offset: string;
      key: string;
      question: string;
      answer: string;
    };

interface TimelineCursor {
  /** 统一时间戳（epoch ms）。 */
  t: number;
  /** 同刻稳定排序：hook(0) → answer(1) → command(2)。 */
  r: number;
  /** 同来源同刻次序键（定宽，可字典序比较）。 */
  k: string;
}

const RANK_HOOK = 0;
const RANK_ANSWER = 1;
const RANK_COMMAND = 2;
const DEFAULT_LIMIT = 50;
const MAX_LIMIT = 200;
const BOUNDARY_SLACK = 16;

const pad = (n: number, width: number): string => String(n).padStart(width, '0');

export function formatConversationOffset(c: TimelineCursor): string {
  return `${pad(Math.max(0, Math.trunc(c.t)), 16)}.${c.r}.${c.k}`;
}

export function parseConversationOffset(raw: string | null): TimelineCursor | null {
  if (!raw) return null;
  const m = /^(\d{16})\.(\d)\.(.+)$/.exec(raw.trim());
  if (!m) return null;
  const t = Number(m[1]);
  const r = Number(m[2]);
  if (!Number.isFinite(t) || !Number.isFinite(r)) return null;
  return { t, r, k: m[3]! };
}

export function compareConversationOffset(a: TimelineCursor, b: TimelineCursor): number {
  if (a.t !== b.t) return a.t - b.t;
  if (a.r !== b.r) return a.r - b.r;
  return a.k < b.k ? -1 : a.k > b.k ? 1 : 0;
}

function normalizeAt(raw: string | null | undefined): { at: string; ms: number } | null {
  if (!raw) return null;
  const ms = Date.parse(raw);
  if (!Number.isFinite(ms)) return null;
  return { at: new Date(ms).toISOString(), ms };
}

function timeBoundOf(c: TimelineCursor): ConversationTimeBound {
  const m = c.r === RANK_HOOK ? /^h(\d{16})$/.exec(c.k) : null;
  const hookId = m ? Number(m[1]) : Number.NaN;
  return {
    at: new Date(c.t).toISOString(),
    rank: c.r,
    hookId: Number.isFinite(hookId) ? hookId : null,
  };
}

function answerEchoBound(c: TimelineCursor, dir: 'before' | 'after'): ToolEchoBound {
  const at = new Date(c.t).toISOString();
  if (dir === 'before') {
    if (c.r < RANK_ANSWER) return { at, includeSameTime: false, idBound: null };
    if (c.r === RANK_ANSWER) {
      const m = /^a(\d{16}):\d{4}$/.exec(c.k);
      const id = m ? Number(m[1]) : Number.NaN;
      return {
        at,
        includeSameTime: true,
        idBound: Number.isFinite(id) ? { id, above: false } : null,
      };
    }
    return { at, includeSameTime: true, idBound: null };
  }
  if (c.r < RANK_ANSWER) return { at, includeSameTime: true, idBound: null };
  if (c.r === RANK_ANSWER) {
    const m = /^a(\d{16}):\d{4}$/.exec(c.k);
    const id = m ? Number(m[1]) : Number.NaN;
    return {
      at,
      includeSameTime: true,
      idBound: Number.isFinite(id) ? { id, above: true } : null,
    };
  }
  return { at, includeSameTime: false, idBound: null };
}

interface Candidate {
  cursor: TimelineCursor;
  at: string;
  item: ConversationTimelineItem;
}

function withOffset(item: ConversationTimelineItem, cursor: TimelineCursor): ConversationTimelineItem {
  return { ...item, offset: formatConversationOffset(cursor) };
}

/**
 * GET /sessions/:id/conversation?limit=&before=&after=
 * - 无游标 = 最新一页（items 升序返回，hasMore=更早还有）；
 * - before=<offset> = 该游标之前更早一页（向上翻页）；
 * - after=<offset> = 该游标之后更新条目（补拉新消息，hasMoreAfter=后面还有）。
 * 返回的每条 item 同时带统一时间戳 at 与统一 offset（客户端只透传游标，不比较时刻）。
 */
export async function handleSessionConversationRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const match = pathname.match(/^\/sessions\/([^/]+)\/conversation$/);
  if (!match || req.method !== 'GET') return false;
  const sessionId = decodeURIComponent(match[1]!);
  const project = projectOfSession(res, deps, sessionId);
  if (!project) return true;
  const beforeRaw = url.searchParams.get('before');
  const afterRaw = url.searchParams.get('after');
  if (beforeRaw && afterRaw) {
    sendJson(res, 400, { error: 'Provide before or after, not both' });
    return true;
  }
  const before = beforeRaw ? parseConversationOffset(beforeRaw) : null;
  if (beforeRaw && !before) {
    sendJson(res, 400, { error: 'Invalid before cursor' });
    return true;
  }
  const after = afterRaw ? parseConversationOffset(afterRaw) : null;
  if (afterRaw && !after) {
    sendJson(res, 400, { error: 'Invalid after cursor' });
    return true;
  }
  const rawLimit = Number(url.searchParams.get('limit') ?? DEFAULT_LIMIT);
  const limit = Number.isFinite(rawLimit)
    ? Math.max(1, Math.min(MAX_LIMIT, Math.floor(rawLimit)))
    : DEFAULT_LIMIT;
  const ascending = after !== null;
  const mode: 'before' | 'after' | 'newest' = after ? 'after' : before ? 'before' : 'newest';

  const src = await latestHarnessOf(deps, sessionId);
  const fetchLimit = limit + BOUNDARY_SLACK;
  const hookOpts = {
    projectId: project.id,
    sessionId,
    ...(before ? { before: timeBoundOf(before) } : {}),
    ...(after ? { after: timeBoundOf(after) } : {}),
    limit: fetchLimit,
    order: (ascending ? 'asc' : 'desc') as 'asc' | 'desc',
  };
  const [hookRows, answerEchoes, commandResult] = await Promise.all([
    deps.dbReads
      ? deps.dbReads.listConversationByTime(hookOpts)
      : Promise.resolve(deps.hookEvents!.listConversationByTime(hookOpts)),
    collectAnswerEchoes(deps, sessionId, src, {
      ...(before ? { before: answerEchoBound(before, 'before') } : {}),
      ...(after ? { after: answerEchoBound(after, 'after') } : {}),
      limit: fetchLimit,
      order: hookOpts.order,
    }),
    collectCommandExecutions(deps, sessionId, src, { wait: false }),
  ]);

  const events = await attachConversationImages(deps, sessionId, project.id, src, hookRows);
  const candidates: Candidate[] = [];
  for (const event of events) {
    const norm = normalizeAt(event.createdAt);
    if (!norm) continue;
    const cursor: TimelineCursor = {
      t: norm.ms,
      r: RANK_HOOK,
      k: `h${pad(event.id, 16)}`,
    };
    candidates.push({
      cursor,
      at: norm.at,
      item: withOffset({ kind: 'hook', at: norm.at, offset: '', event }, cursor),
    });
  }
  for (const echo of answerEchoes) {
    const norm = normalizeAt(echo.at);
    if (!norm) continue;
    const cursor: TimelineCursor = {
      t: norm.ms,
      r: RANK_ANSWER,
      k: `a${pad(echo.eventId, 16)}:${pad(echo.index, 4)}`,
    };
    candidates.push({
      cursor,
      at: norm.at,
      item: withOffset(
        {
          kind: 'answer',
          at: norm.at,
          offset: '',
          key: `answer:${echo.eventId}:${echo.index}`,
          question: echo.question,
          answer: echo.answer,
        },
        cursor,
      ),
    });
  }
  const executions = commandResult.executions ?? [];
  executions.forEach((exec, index) => {
    if ((exec.sigil ?? '/') === '/' && exec.name === 'tui' && exec.args?.trim() === 'fullscreen') return;
    const norm = normalizeAt(exec.at);
    if (!norm) return;
    const cursor: TimelineCursor = {
      t: norm.ms,
      r: RANK_COMMAND,
      k: `c${pad(index, 16)}`,
    };
    candidates.push({
      cursor,
      at: norm.at,
      item: withOffset(
        { kind: 'command', at: norm.at, offset: '', execution: { ...exec, at: norm.at } },
        cursor,
      ),
    });
  });

  const filtered = candidates.filter((c) => {
    if (before && compareConversationOffset(c.cursor, before) >= 0) return false;
    if (after && compareConversationOffset(c.cursor, after) <= 0) return false;
    return true;
  });
  filtered.sort((a, b) =>
    ascending
      ? compareConversationOffset(a.cursor, b.cursor)
      : compareConversationOffset(b.cursor, a.cursor),
  );
  const hasMoreByCount = filtered.length > limit;
  const hasMoreAvailable =
    hasMoreByCount ||
    hookRows.length >= fetchLimit ||
    answerEchoes.length >= fetchLimit;
  const page = filtered.slice(0, limit);
  const ordered = ascending ? page : page.slice().reverse();

  sendJson(res, 200, {
    items: ordered.map((c) => c.item),
    hasMore: mode === 'after' ? false : hasMoreAvailable,
    hasMoreAfter: mode === 'after' ? hasMoreAvailable : false,
  });
  return true;
}
