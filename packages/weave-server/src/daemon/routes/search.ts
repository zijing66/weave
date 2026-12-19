import type { IncomingMessage, ServerResponse } from 'node:http';
import { isHarness } from '@weavecode/core';
import type { WeaveServerDeps } from '../server.js';
import { sendJson } from '../http.js';
import { matchPaths, peekCachedIndex } from '../project-files.js';
import { parseSearchQuery, type ParsedQuery } from '../search-query.js';
import {
  contentSearch,
  linePasses,
  LIMIT_CONTENT_TOTAL,
  LIMIT_MESSAGES,
  MESSAGE_CONTEXT_CHARS,
  transcriptSearch,
  type SearchContentHit,
  type SearchDeps,
  type SearchMessageHit,
} from './search-scan.js';

/**
 * 全局搜索（dashboard Ctrl+K）：会话名 + 聊天记录 + 项目文件名 + 文件内容四路
 * 聚合，一次请求全回（前端一次防抖一枪，不拆四个）。查询语法解析归
 * search-query.ts 一处（本路由与联邦 call `search` 共用；纯文本查询行为不变）。
 * 全部只读旁路查询——不碰 ingest、不建索引、不加 SSE；文件名路只窥视就绪的
 * 索引（peekCachedIndex），冷项目跳过不阻塞。
 */

/** 每路结果上限（前端各组各渲染几条足够；更多靠细化关键词）。 */
const LIMIT_SESSIONS = 8;
const LIMIT_FILES_PER_PROJECT = 6;
const LIMIT_FILES_TOTAL = 18;

/** 文件路认陈旧快照的窗：文件名索引陈一天照样能用（git 指纹仍核），10 分钟硬窗
 *  是「粘贴认引用」的保真口径——不放宽它，搜索时快照基本全过期、文件路恒空。 */
const FILE_INDEX_MAX_STALE_MS = 24 * 60 * 60_000;

/** 预览上下文的锚点前后各取几条消息。 */
const CONTEXT_AROUND = 3;

export interface SearchFileHit {
  projectId: number;
  path: string;
  kind: 'file' | 'dir';
  /** 命中区间（对 `path` 而言），复用 PathHit 的形状。 */
  ranges: [number, number][];
}

export interface SearchResponse {
  q: string;
  sessions: Array<{ sessionId: string; projectId: number | null; title: string | null }>;
  messages: SearchMessageHit[];
  files: SearchFileHit[];
  content: SearchContentHit[];
  truncated: { messages: boolean; files: boolean; content: boolean };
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
    sendJson(res, 200, await globalSearch(deps as Parameters<typeof globalSearch>[0], q));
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

/** 全局搜索查询核（HTTP 路由与联邦 call `search` 服务共用；caller 范围由 ALS 裁）。 */
export async function globalSearch(
  deps: Pick<WeaveServerDeps, 'projects' | 'sessionProbe'> & {
    hookEvents: NonNullable<WeaveServerDeps['hookEvents']>;
    hookSessions: NonNullable<WeaveServerDeps['hookSessions']>;
  },
  q: string,
): Promise<SearchResponse> {
  const empty: SearchResponse = {
    q,
    sessions: [],
    messages: [],
    files: [],
    content: [],
    truncated: { messages: false, files: false, content: false },
  };
  const parsed = parseSearchQuery(q);
  // 无词（空 q 或只有过滤词）：过滤词没有可搜的主体，直接空（首版不定义列举语义）。
  if (!q || parsed.terms.length === 0) return empty;

  const projects = deps.projects.list().filter((p) => !p.archivedAt);
  const projectFilter = resolveProjectFilter(projects, parsed);
  const sessionFilter = await resolveSessionFilter(deps as SearchDeps, parsed);
  const allowedProjects = projectFilter
    ? projects.filter((p) => projectFilter.has(p.id))
    : projects;
  if (projectFilter !== null && projectFilter.size === 0) return empty;
  if (sessionFilter !== null && sessionFilter.size === 0) return empty;

  const main = parsed.text;
  // 会话名 + 聊天记录 + 文件内容：聊天路先走 rg 扫转录（完整原文、比 SQL LIKE
  // 快一个量级），rg 不可用（二进制缺失/被杀软拦/超时）回落 SQL LIKE（残文）。
  const sessions = parsed.scopes.sessions
    ? deps.hookSessions
        .searchByTitle(main, LIMIT_SESSIONS)
        .filter(
          (s) =>
            (projectFilter === null || (s.projectId != null && projectFilter.has(s.projectId))) &&
            (sessionFilter === null || sessionFilter.has(s.sessionId)),
        )
    : [];
  const [textHits, content] = await Promise.all([
    parsed.scopes.messages
      ? transcriptSearch(deps as SearchDeps, parsed, sessionFilter, projectFilter).then(
          (hits) =>
            hits ??
            deps.hookEvents
              .searchConversationTexts(main, LIMIT_MESSAGES)
              .filter(
                (h) =>
                  (projectFilter === null || projectFilter.has(h.projectId)) &&
                  (sessionFilter === null || (h.sessionId != null && sessionFilter.has(h.sessionId))) &&
                  linePasses(h.text, parsed.terms, parsed.excludes),
              )
              .map((h) => windowOf(h, parsed.terms)),
        )
      : Promise.resolve([]),
    parsed.scopes.content ? contentSearch(allowedProjects, parsed.terms, parsed.excludes) : Promise.resolve([]),
  ]);

  // 项目文件：逐项目窥视就绪索引（不触发重建），并行匹配；冷项目跳过。
  const perProject = parsed.scopes.files
    ? await Promise.all(
        allowedProjects.map(async (p) => {
          const index = await peekCachedIndex(p.id, p.path, { maxStaleMs: FILE_INDEX_MAX_STALE_MS });
          if (!index) return [];
          const { hits } = await matchPaths(index, main, LIMIT_FILES_PER_PROJECT, '');
          return hits
            .filter((h) => linePasses(h.path, parsed.terms, parsed.excludes))
            .map(
              (h): SearchFileHit => ({ projectId: p.id, path: h.path, kind: h.kind, ranges: h.ranges }),
            );
        }),
      )
    : [];
  const files = perProject.flat().slice(0, LIMIT_FILES_TOTAL);

  return {
    q,
    sessions: sessions.map((s) => ({ sessionId: s.sessionId, projectId: s.projectId, title: s.title })),
    messages: textHits,
    files,
    content,
    truncated: {
      messages: textHits.length >= LIMIT_MESSAGES,
      files: files.length >= LIMIT_FILES_TOTAL,
      content: content.length >= LIMIT_CONTENT_TOTAL,
    },
  };
}

/** SQL 路命中的窗口截取：terms 全词 AND 已由 linePasses 复核过，这里按首个
 *  命中词定位窗口（命中点前后各留 MESSAGE_CONTEXT_CHARS 字符）。 */
function windowOf(
  hit: import('../../repositories/hook-events.js').ConversationTextHit,
  terms: readonly string[],
): SearchMessageHit {
  const lower = hit.text.toLowerCase();
  let at = -1;
  let len = 0;
  for (const t of terms) {
    const i = lower.indexOf(t.toLowerCase());
    if (i >= 0 && (at < 0 || i < at)) {
      at = i;
      len = t.length;
    }
  }
  if (at < 0 || hit.text.length <= MESSAGE_CONTEXT_CHARS * 2) {
    return {
      eventId: hit.eventId,
      sessionId: hit.sessionId,
      projectId: hit.projectId,
      harness: isHarness(hit.source) ? hit.source : null,
      eventType: hit.eventType,
      at: hit.at,
      text: hit.text,
      offset: Math.max(at, 0),
      clipped: false,
    };
  }
  const start = Math.max(0, at - MESSAGE_CONTEXT_CHARS);
  const end = Math.min(hit.text.length, at + len + MESSAGE_CONTEXT_CHARS);
  return {
    eventId: hit.eventId,
    sessionId: hit.sessionId,
    projectId: hit.projectId,
    harness: isHarness(hit.source) ? hit.source : null,
    eventType: hit.eventType,
    at: hit.at,
    text: hit.text.slice(start, end),
    offset: at - start,
    clipped: start > 0 || end < hit.text.length,
  };
}
