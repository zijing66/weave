/** 搜索域：全局 Ctrl+K 四路（会话名 / 聊天记录 / 文件名 / 文件内容）分组懒加载
 *  + 聚合兼容形态 + 聊天命中的上下文预览。查询语法解析在服务端（search-query.ts），
 *  web 只拼查询串、不解析语义。 */

import { apiFetch } from './client';

export type SearchGroup = 'sessions' | 'messages' | 'files' | 'content';

export interface SearchSessionHit {
  sessionId: string;
  projectId: number | null;
  title: string | null;
}

/** 一条聊天正文命中（服务端已截好命中窗口）。 */
export interface SearchMessageHit {
  hitId: string;
  eventId: number;
  sessionId: string | null;
  projectId: number;
  harness: string | null;
  eventType: string;
  at: string;
  text: string;
  /** 命中起点在 `text` 内的偏移。 */
  offset: number;
  /** 正文比窗口长。 */
  clipped: boolean;
}

/** 一条文件路径命中（`ranges` = 命中区间，对 `path` 而言）。 */
export interface SearchFileHit {
  projectId: number;
  path: string;
  kind: 'file' | 'dir';
  ranges: [number, number][];
  rank?: number;
}

/** 一条文件内容命中（rg 直扫项目目录；mirror of routes/search.ts）。 */
export interface SearchContentHit {
  hitId: string;
  projectId: number;
  /** 相对项目根、正斜杠。 */
  path: string;
  line: number;
  text: string;
  offset: number;
  clipped: boolean;
}

export interface SearchPageMeta {
  hasMore: boolean;
  nextCursor: string | null;
  nextOffset: number;
  total: number | null;
  truncated: boolean;
  pending: boolean;
  skippedProjects: number;
}

export interface SearchGroupResponse<T = unknown> {
  q: string;
  group: SearchGroup;
  searchId: string | null;
  items: T[];
  page: SearchPageMeta;
}

export interface SearchResult {
  q: string;
  sessions: SearchSessionHit[];
  messages: SearchMessageHit[];
  files: SearchFileHit[];
  content: SearchContentHit[];
  truncated: { messages: boolean; files: boolean; content: boolean };
  pages?: Record<SearchGroup, SearchPageMeta>;
}

/** 聊天命中的上下文预览（GET /search/context；mirror of routes/search.ts）。 */
export interface MessageContextResult {
  projectId: number;
  sessionId: string;
  q: string;
  /** false = 未在会话事件链中定位到该消息（前端降级只显示搜索窗口文本）。 */
  anchored: boolean;
  messages: Array<{ id: number; role: 'user' | 'assistant'; at: string; text: string; hit: boolean }>;
}

export const searchApi = {
  /** 四路聚合一次回（联邦/兼容调用方；dashboard 用 searchGroup 分组懒加载）。 */
  searchAll: (q: string, signal?: AbortSignal): Promise<SearchResult> =>
    apiFetch<SearchResult>(`/search?q=${encodeURIComponent(q)}`, signal ? { signal } : {}),
  /** 单路分页：cursor 来自上一页 page.nextCursor。 */
  searchGroup: <T = unknown>(
    group: SearchGroup,
    q: string,
    opts: { cursor?: string | null; limit?: number; budgetMs?: number } = {},
    signal?: AbortSignal,
  ): Promise<SearchGroupResponse<T>> => {
    const params = new URLSearchParams({ q, group });
    if (opts.cursor) params.set('cursor', opts.cursor);
    if (opts.limit) params.set('limit', String(opts.limit));
    if (opts.budgetMs) params.set('budgetMs', String(opts.budgetMs));
    return apiFetch<SearchGroupResponse<T>>(`/search?${params}`, signal ? { signal } : {});
  },
  /** 聊天命中的上下文预览（弹层行内展开用）。 */
  messageContext: (
    params: { projectId: number; sessionId: string; q: string },
    signal?: AbortSignal,
  ): Promise<MessageContextResult> => {
    const qs = new URLSearchParams({
      projectId: String(params.projectId),
      sessionId: params.sessionId,
      q: params.q,
    });
    return apiFetch<MessageContextResult>(`/search/context?${qs}`, signal ? { signal } : {});
  },
};
