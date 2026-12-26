import type { IncomingMessage, ServerResponse } from 'node:http';
import { projectInScope } from '../caller-scope.js';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import { parseSearchQuery, type ParsedQuery } from '../search-query.js';
import {
  DEFAULT_BUDGET_MS,
  DEFAULT_GROUP_LIMIT,
  CursorExpiredError,
  MAX_BUDGET_MS,
  MAX_GROUP_LIMIT,
  SEARCH_GROUPS,
  SearchAbortedError,
  searchSessionManagerFor,
  type GroupPage,
  type GroupRunner,
  type GroupSink,
  type PageMeta,
  type SearchGroup,
} from '../search-session.js';
import {
  GROUP_CONTENT_PER_PROJECT,
  GROUP_FILES_PER_PROJECT,
  LIMIT_CONTENT_PER_PROJECT,
  LIMIT_CONTENT_TOTAL,
  LIMIT_FILES_PER_PROJECT,
  LIMIT_FILES_TOTAL,
  LIMIT_MESSAGES,
  LIMIT_SESSIONS,
  runContentGroup,
  runFilesGroup,
  runMessagesGroup,
  runSessionsGroup,
  type SearchContentHit,
  type SearchContext,
  type SearchDeps,
  type SearchFileHit,
  type SearchMessageHit,
  type SearchSessionHit,
} from './search-scan.js';

export type {
  SearchContentHit,
  SearchFileHit,
  SearchMessageHit,
  SearchSessionHit,
} from './search-scan.js';

/**
 * 全局搜索（dashboard Ctrl+K）：四路（会话名 / 聊天记录 / 文件名 / 文件内容）。
 * 单路懒加载 = `GET /search?group=&cursor=&limit=&budgetMs=`（服务端有界会话缓冲 +
 * 游标分页）；无 `group` 的聚合形态保留给联邦 call `search` 与兼容调用方。
 * 查询语法解析归 search-query.ts 一处；全部只读旁路查询——不碰 ingest、不建索引、
 * 不加 SSE；文件名路只窥视就绪的索引（peekSearchIndex），冷项目跳过不阻塞。
 */

/** 预览上下文的锚点前后各取几条消息。 */
const CONTEXT_AROUND = 3;

export interface SearchGroupResponse<T = unknown> {
  q: string;
  group: SearchGroup;
  searchId: string | null;
  items: T[];
  page: PageMeta;
}

export interface SearchResponse {
  q: string;
  sessions: SearchSessionHit[];
  messages: SearchMessageHit[];
  files: SearchFileHit[];
  content: SearchContentHit[];
  truncated: { messages: boolean; files: boolean; content: boolean };
  pages: Record<SearchGroup, PageMeta>;
}

type SearchDepsFull = Pick<WeaveServerDeps, 'projects' | 'sessionProbe'> & {
  hookEvents: NonNullable<WeaveServerDeps['hookEvents']>;
  hookSessions: NonNullable<WeaveServerDeps['hookSessions']>;
};

function emptyPage(): PageMeta {
  return {
    hasMore: false,
    nextCursor: null,
    nextOffset: 0,
    total: 0,
    truncated: false,
    pending: false,
    skippedProjects: 0,
  };
}

function emptyResponse(q: string): SearchResponse {
  return {
    q,
    sessions: [],
    messages: [],
    files: [],
    content: [],
    truncated: { messages: false, files: false, content: false },
    pages: {
      sessions: emptyPage(),
      messages: emptyPage(),
      files: emptyPage(),
      content: emptyPage(),
    },
  };
}

function intParam(raw: string | null, fallback: number, min: number, max: number): number {
  if (raw === null || raw === '') return fallback;
  const n = Number(raw);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function isSearchGroup(v: string): v is SearchGroup {
  return (SEARCH_GROUPS as readonly string[]).includes(v);
}

export async function handleSearchRoutes(
  req: IncomingMessage,
  res: ServerResponse,
  deps: WeaveServerDeps,
  pathname: string,
  url: URL,
): Promise<boolean> {
  const owned =
    (pathname === '/search' || pathname === '/search/context') && req.method === 'GET';
  if (!owned) return false;
  if (!deps.hookEvents || !deps.hookSessions) {
    sendJson(res, 503, { error: 'Hooks subsystem unavailable' });
    return true;
  }
  if (pathname === '/search' && req.method === 'GET') {
    const q = (url.searchParams.get('q') ?? '').trim();
    const groupParam = url.searchParams.get('group');
    if (groupParam) {
      if (!isSearchGroup(groupParam)) {
        sendJson(res, 400, { error: 'invalid group' });
        return true;
      }
      const cursor = url.searchParams.get('cursor');
      const limit = intParam(url.searchParams.get('limit'), DEFAULT_GROUP_LIMIT, 1, MAX_GROUP_LIMIT);
      const budgetMs = intParam(url.searchParams.get('budgetMs'), DEFAULT_BUDGET_MS, 1, MAX_BUDGET_MS);
      const abort = new AbortController();
      const resAny = res as unknown as {
        on?: (ev: string, fn: () => void) => void;
        removeListener?: (ev: string, fn: () => void) => void;
      };
      const onClose = (): void => {
        if (!res.writableEnded) abort.abort();
      };
      if (typeof resAny.on === 'function') resAny.on('close', onClose);
      try {
        const body = await searchGroup(
          deps as SearchDepsFull,
          q,
          groupParam,
          { cursor: cursor || null, limit, budgetMs, signal: abort.signal },
        );
        if (!abort.signal.aborted) sendJson(res, 200, body);
      } catch (err) {
        if (err instanceof SearchAbortedError) {
          // 客户端已断开，不再写响应
        } else if (err instanceof CursorExpiredError) {
          sendJson(res, 410, { error: 'search cursor expired', code: 'cursor_expired' });
        } else {
          sendJson(res, 500, { error: err instanceof Error ? err.message : String(err) });
        }
      } finally {
        if (typeof resAny.removeListener === 'function') resAny.removeListener('close', onClose);
      }
      return true;
    }
    sendJson(res, 200, await globalSearch(deps as SearchDepsFull, q));
    return true;
  }
  // 聊天命中的上下文预览（弹层行内展开；服务端按事件链现场找，web 不解事件语义）。
  if (pathname === '/search/context' && req.method === 'GET') {
    const projectId = Number(url.searchParams.get('projectId'));
    const sessionId = url.searchParams.get('sessionId') ?? '';
    const q = (url.searchParams.get('q') ?? '').trim();
    if (!Number.isInteger(projectId) || projectId <= 0 || !sessionId || !q) {
      sendJson(res, 400, { error: 'projectId, sessionId and q are required' });
      return true;
    }
    sendJson(res, 200, messageContext(deps as SearchDeps, projectId, sessionId, q));
    return true;
  }
  return false;
}

/** session: 过滤值 → sessionId 集（id 形精确一发；标题形搜候选取集）。
 *  null = 无会话过滤。标题形零候选返回空集（结果必空，不是不过滤）。 */
async function resolveSessionFilter(
  deps: SearchDeps,
  parsed: ParsedQuery,
): Promise<Set<string> | null> {
  if (parsed.sessionId) return new Set([parsed.sessionId]);
  if (!parsed.sessionTitle) return null;
  const rows = deps.hookSessions.searchByTitle(parsed.sessionTitle, 50);
  return new Set(rows.map((r) => r.sessionId));
}

/** project: 过滤值 → 允许的项目 id 集（id 精确 ∪ 名字/path 末段小写包含；
 *  多枚 :project: 是并集——用户裁决 2026-11-28 多选）。 */
function resolveProjectFilter(
  projects: Array<{ id: number; name: string; path: string }>,
  parsed: ParsedQuery,
): Set<number> | null {
  const out = new Set<number>(parsed.projectIds ?? []);
  const names = parsed.projectNames;
  if (names) {
    for (const p of projects) {
      const last = p.path.replaceAll('\\', '/').split('/').pop()?.toLowerCase();
      if (
        names.has(p.name.toLowerCase()) ||
        (last !== undefined && [...names].some((n) => last.includes(n)))
      ) {
        out.add(p.id);
      }
    }
  }
  if (out.size === 0 && (parsed.projectIds || parsed.projectNames)) return new Set();
  return out.size > 0 ? out : null;
}

/** 聊天命中上下文预览：按会话事件链现场找含 q 的对话条目，回其前后各
 *  CONTEXT_AROUND 条（role 由开/闭轮类型判）。找不到（转录内容 DB 没有）
 *  → anchored:false，前端降级显示搜索窗口文本。 */
function messageContext(deps: SearchDeps, projectId: number, sessionId: string, q: string) {
  const events = deps.hookEvents.listBySession(sessionId, 300);
  const needle = q.toLowerCase();
  const conv = events
    .map((e) => {
      let payload: { raw?: { prompt?: unknown; last_assistant_message?: unknown } };
      try {
        payload = JSON.parse(String(e.payload)) as typeof payload;
      } catch {
        return null;
      }
      const text = strOf(payload.raw?.prompt) ?? strOf(payload.raw?.last_assistant_message);
      if (text == null) return null;
      const isUser = text === strOf(payload.raw?.prompt);
      return { id: e.id, eventType: e.eventType, at: e.createdAt, text, role: isUser ? ('user' as const) : ('assistant' as const) };
    })
    .filter((x): x is NonNullable<typeof x> => x !== null);
  const hitAt = conv.findIndex((m) => m.text.toLowerCase().includes(needle));
  if (hitAt < 0) return { projectId, sessionId, q, anchored: false, messages: [] };
  const start = Math.max(0, hitAt - CONTEXT_AROUND);
  const end = Math.min(conv.length, hitAt + CONTEXT_AROUND + 1);
  return {
    projectId,
    sessionId,
    q,
    anchored: true,
    messages: conv.slice(start, end).map((m) => ({ ...m, hit: conv.indexOf(m) === hitAt })),
  };
}

function strOf(v: unknown): string | null {
  return typeof v === 'string' && v.length > 0 ? v : null;
}

async function buildSearchContext(deps: SearchDepsFull, parsed: ParsedQuery): Promise<SearchContext> {
  const projects = deps.projects.list().filter((p) => !p.archivedAt && projectInScope(p.id));
  const projectFilter = resolveProjectFilter(projects, parsed);
  const sessionFilter = await resolveSessionFilter(deps as SearchDeps, parsed);
  const allowed = projectFilter ? projects.filter((p) => projectFilter.has(p.id)) : projects;
  return {
    deps: deps as SearchDeps,
    parsed,
    projectFilter,
    sessionFilter,
    allowedProjects: allowed.map((p) => ({ id: p.id, name: p.name, path: p.path })),
  };
}

function aggregateLimit(group: SearchGroup): number {
  switch (group) {
    case 'sessions':
      return LIMIT_SESSIONS;
    case 'messages':
      return LIMIT_MESSAGES;
    case 'files':
      return LIMIT_FILES_TOTAL;
    case 'content':
      return LIMIT_CONTENT_TOTAL;
  }
}

function runnerFor(
  group: SearchGroup,
  ctx: SearchContext,
  profile: 'group' | 'aggregate',
): GroupRunner<SearchSessionHit | SearchMessageHit | SearchFileHit | SearchContentHit> {
  if (profile === 'aggregate') {
    switch (group) {
      case 'sessions':
        return (sink: GroupSink<SearchSessionHit>) => runSessionsGroup(ctx, sink, LIMIT_SESSIONS);
      case 'messages':
        return (sink: GroupSink<SearchMessageHit>) => runMessagesGroup(ctx, sink, LIMIT_MESSAGES);
      case 'files':
        return (sink: GroupSink<SearchFileHit>) =>
          runFilesGroup(ctx, sink, { limit: LIMIT_FILES_TOTAL, perProjectLimit: LIMIT_FILES_PER_PROJECT });
      case 'content':
        return (sink: GroupSink<SearchContentHit>) =>
          runContentGroup(ctx, sink, { limit: LIMIT_CONTENT_TOTAL, perProjectLimit: LIMIT_CONTENT_PER_PROJECT });
    }
  }
  switch (group) {
    case 'sessions':
      return (sink: GroupSink<SearchSessionHit>) => runSessionsGroup(ctx, sink, sink.cap);
    case 'messages':
      return (sink: GroupSink<SearchMessageHit>) => runMessagesGroup(ctx, sink, sink.cap);
    case 'files':
      return (sink: GroupSink<SearchFileHit>) =>
        runFilesGroup(ctx, sink, { limit: sink.cap, perProjectLimit: GROUP_FILES_PER_PROJECT });
    case 'content':
      return (sink: GroupSink<SearchContentHit>) =>
        runContentGroup(ctx, sink, { limit: sink.cap, perProjectLimit: GROUP_CONTENT_PER_PROJECT });
  }
}

/** 单路懒加载查询（dashboard 四路各一条 useInfiniteQuery）。 */
export async function searchGroup(
  deps: SearchDepsFull,
  q: string,
  group: SearchGroup,
  opts: { cursor: string | null; limit: number; budgetMs: number; signal?: AbortSignal },
): Promise<SearchGroupResponse> {
  const parsed = parseSearchQuery(q);
  if (!q || parsed.terms.length === 0 || !parsed.scopes[group]) {
    return { q, group, searchId: null, items: [], page: emptyPage() };
  }
  const ctx = await buildSearchContext(deps, parsed);
  if (ctx.projectFilter !== null && ctx.projectFilter.size === 0) {
    return { q, group, searchId: null, items: [], page: emptyPage() };
  }
  if (ctx.sessionFilter !== null && ctx.sessionFilter.size === 0) {
    return { q, group, searchId: null, items: [], page: emptyPage() };
  }
  const manager = searchSessionManagerFor(deps.hookEvents);
  const res = await manager.searchGroup({
    q,
    parsed,
    group,
    mode: 'group',
    cursor: opts.cursor,
    limit: opts.limit,
    budgetMs: opts.budgetMs,
    signal: opts.signal,
    runner: runnerFor(group, ctx, 'group'),
  });
  return { q, group, searchId: res.searchId, items: res.items, page: res.page };
}

/** 全局搜索聚合形态（联邦 call `search` 与旧调用方共用；caller 范围由 ALS 裁）。 */
export async function globalSearch(deps: SearchDepsFull, q: string): Promise<SearchResponse> {
  const parsed = parseSearchQuery(q);
  if (!q || parsed.terms.length === 0) return emptyResponse(q);
  const ctx = await buildSearchContext(deps, parsed);
  if (ctx.projectFilter !== null && ctx.projectFilter.size === 0) return emptyResponse(q);
  if (ctx.sessionFilter !== null && ctx.sessionFilter.size === 0) return emptyResponse(q);
  const manager = searchSessionManagerFor(deps.hookEvents);
  const run = async <T>(group: SearchGroup): Promise<GroupPage<T> | null> => {
    if (!parsed.scopes[group]) return null;
    return manager.searchGroup<T>({
      q,
      parsed,
      group,
      mode: 'aggregate',
      cursor: null,
      limit: aggregateLimit(group),
      budgetMs: 10_000,
      runner: runnerFor(group, ctx, 'aggregate') as GroupRunner<T>,
    });
  };
  const [sessions, messages, files, content] = await Promise.all([
    run<SearchSessionHit>('sessions'),
    run<SearchMessageHit>('messages'),
    run<SearchFileHit>('files'),
    run<SearchContentHit>('content'),
  ]);
  const pageOf = <T>(p: GroupPage<T> | null): PageMeta => p?.page ?? emptyPage();
  return {
    q,
    sessions: sessions?.items ?? [],
    messages: messages?.items ?? [],
    files: files?.items ?? [],
    content: content?.items ?? [],
    truncated: {
      messages: !!(messages && (messages.page.hasMore || messages.page.truncated)),
      files: !!(files && (files.page.hasMore || files.page.truncated)),
      content: !!(content && (content.page.hasMore || content.page.truncated)),
    },
    pages: {
      sessions: pageOf(sessions),
      messages: pageOf(messages),
      files: pageOf(files),
      content: pageOf(content),
    },
  };
}
