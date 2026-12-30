import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type ConversationTimelineItem,
  type HarnessDescriptor,
  type HookEventRow,
  type NarrationPageResponse,
  type SessionMessageRow,
  type SessionWidgets,
} from '@/lib/api';
import {
  conversationOf,
  filterThread,
  withCommands,
  withLocalOptimistic,
  type ConvEntry,
  type ConvFilter,
} from './conv-model';
import { LIVE_EVENT_TYPES } from '@/lib/hook-payload';

/** 一页目标对话条目数（首屏最新页与向上翻页都按它凑页）。 */
export const CONV_PAGE = 30;
/** 每次向后取数的统一时间线 API 页大小。 */
export const CONV_FETCH_BATCH = 50;
/** 单次翻页最多连取几批（防极端稀疏过滤一次连拉几十页）。 */
export const CONV_MAX_BATCHES = 4;
/** 过滤态（我/回复/其他会话）一页至少凑够的匹配条目数。 */
export const CONV_FILTER_MIN_VISIBLE = 20;
/** 缓存偏移量 → 现状的补齐页宽（server 上限 500）。 */
export const CATCHUP_PAGE = 500;
/** 加载态网络查询的落定上限：大会话转录派生面/历史回补在负载高时会超过 10s，
 *  放宽到 20s（另配一次重试），不再把合法慢响应在 10s 截断丢弃、只留旧缓存。 */
export const CONV_NETWORK_TIMEOUT_MS = 20_000;
/** 转录派生面（旁白/命令回显/widget/回退）首次扫描大会话转录可能十几秒，
 *  揭幕闸给它们更宽的落定上限（仍兜底，不让蒙版永久挂着）。 */
export const CONV_HISTORY_TIMEOUT_MS = 30_000;
/** 旁白窗口页宽（首屏只取最近一窗；向上翻页按 seq 游标补更早）。 */
export const NARRATION_PAGE = 200;
/** 补齐/增量单次最多跨过多少条目（超出按缺口处理，重置为最新页）。 */
export const CONV_WINDOW_MAX_ROWS = 1_000;

export function withTimeout(
  signal: AbortSignal | undefined,
  ms: number,
): { signal: AbortSignal; dispose: () => void } {
  const ctrl = new AbortController();
  const onAbort = (): void => ctrl.abort(signal?.reason);
  if (signal) {
    if (signal.aborted) ctrl.abort(signal.reason);
    else signal.addEventListener('abort', onAbort, { once: true });
  }
  const timer = setTimeout(() => ctrl.abort(new DOMException('timeout', 'TimeoutError')), ms);
  return {
    signal: ctrl.signal,
    dispose: () => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
    },
  };
}

/** 取 afterId 之后（可选 beforeId 之前）的全部事件：服务端按 DESC LIMIT 返回最新一页，
 *  页满就继续往前翻，直到到达 afterId 或历史开头，保证中间不留空档。 */
export async function fetchEventsAfterWindow(
  projectId: number,
  sessionId: string,
  convTypes: string[],
  afterId: number,
  beforeId?: number,
  signal?: AbortSignal,
  maxRows?: number,
): Promise<{ events: HookEventRow[]; complete: boolean }> {
  let events: HookEventRow[] = [];
  let cursor = beforeId;
  let truncated = false;
  const pageSize = maxRows !== undefined ? Math.min(CATCHUP_PAGE, Math.max(1, maxRows)) : CATCHUP_PAGE;
  for (;;) {
    const rows = await api.listSessionHooks(
      projectId,
      sessionId,
      pageSize,
      cursor,
      convTypes,
      afterId,
      signal,
    );
    const fresh = rows.filter((e) => e.id > afterId);
    events = [...fresh, ...events];
    if (maxRows !== undefined && events.length >= maxRows) {
      if (events.length > maxRows) truncated = true;
      events = events.slice(events.length - maxRows);
      const head = rows[0]?.id;
      if (rows.length >= pageSize && head !== undefined && head > afterId) {
        const probe = await api.listSessionHooks(
          projectId,
          sessionId,
          1,
          head,
          convTypes,
          afterId,
          signal,
        );
        if (probe.some((e) => e.id > afterId)) truncated = true;
      }
      break;
    }
    if (rows.length < pageSize) break;
    const head = rows[0]?.id;
    if (head === undefined || head <= afterId) break;
    cursor = head;
  }
  return { events, complete: !truncated };
}

export async function fetchEventsAfter(
  projectId: number,
  sessionId: string,
  convTypes: string[],
  afterId: number,
  beforeId?: number,
  signal?: AbortSignal,
  maxRows?: number,
): Promise<HookEventRow[]> {
  return (
    await fetchEventsAfterWindow(
      projectId,
      sessionId,
      convTypes,
      afterId,
      beforeId,
      signal,
      maxRows,
    )
  ).events;
}
/** 取 beforeId 之前、时刻不早于 minAtMs 的全部 live 事件（分页往前翻，按 id 升序）。
 *  转录旁白全量展示、横跨整个会话：live 事件只按对话页范围对齐会漏掉历史工具
 *  调用 / 子 agent 事件。 */
export async function fetchLiveBeforeWindow(
  projectId: number,
  sessionId: string,
  beforeId: number | undefined,
  minAtMs: number,
  signal?: AbortSignal,
  maxRows?: number,
): Promise<{ events: HookEventRow[]; complete: boolean }> {
  let events: HookEventRow[] = [];
  let cursor = beforeId;
  let truncated = false;
  const pageSize = maxRows !== undefined ? Math.min(CATCHUP_PAGE, Math.max(1, maxRows)) : CATCHUP_PAGE;
  for (;;) {
    const rows = await api.listSessionHooks(
      projectId,
      sessionId,
      pageSize,
      cursor,
      LIVE_EVENT_TYPES,
      undefined,
      signal,
    );
    const fresh = rows.filter((e) => {
      const ms = Date.parse(e.createdAt);
      return Number.isFinite(ms) && ms >= minAtMs;
    });
    events = [...fresh, ...events];
    if (maxRows !== undefined && events.length >= maxRows) {
      if (events.length > maxRows) truncated = true;
      events = events.slice(events.length - maxRows);
      const head = rows[0];
      const headMs = head ? Date.parse(head.createdAt) : Number.NaN;
      if (head && rows.length >= pageSize && (!Number.isFinite(headMs) || headMs > minAtMs)) {
        const probe = await api.listSessionHooks(
          projectId,
          sessionId,
          1,
          head.id,
          LIVE_EVENT_TYPES,
          undefined,
          signal,
        );
        if (
          probe.some((e) => {
            const ms = Date.parse(e.createdAt);
            return Number.isFinite(ms) && ms >= minAtMs;
          })
        ) {
          truncated = true;
        }
      }
      break;
    }
    if (rows.length < pageSize) break;
    const head = rows[0];
    if (!head) break;
    const headMs = Date.parse(head.createdAt);
    if (Number.isFinite(headMs) && headMs <= minAtMs) break;
    if (cursor !== undefined && head.id >= cursor) break;
    cursor = head.id;
  }
  return { events, complete: !truncated };
}

export async function fetchLiveBefore(
  projectId: number,
  sessionId: string,
  beforeId: number | undefined,
  minAtMs: number,
  signal?: AbortSignal,
  maxRows?: number,
): Promise<HookEventRow[]> {
  return (
    await fetchLiveBeforeWindow(projectId, sessionId, beforeId, minAtMs, signal, maxRows)
  ).events;
}
/** 生成中那一行的素材窗口：取最近多少条事件（展示只挑最新那条有内容的）。 */
export const LIVE_FETCH = 40;
/** live 事件历史窗口（挂载/重连对账）：取最近多少条 live 事件落进对话流。 */
export const LIVE_HISTORY_FETCH = 200;
/** 向上翻页时每批补拉的 live 事件数（与对话页同向推进）。 */
export const LIVE_PAGE = 100;

export const convKeys = {
  newest: (sessionId: string) => ['conv', sessionId, 'newest'] as const,
  catchup: (sessionId: string) => ['conv', sessionId, 'catchup'] as const,
  widgets: (sessionId: string) => ['conv', sessionId, 'widgets'] as const,
  messages: (sessionId: string) => ['conv', sessionId, 'messages'] as const,
  live: (sessionId: string) => ['conv', sessionId, 'live'] as const,
  plan: (sessionId: string) => ['conv', sessionId, 'plan'] as const,
  preQuestion: (sessionId: string) => ['conv', sessionId, 'pre-question'] as const,
  narration: (sessionId: string) => ['conv', sessionId, 'narration'] as const,
  rewinds: (sessionId: string) => ['conv', sessionId, 'rewinds'] as const,
  recap: (sessionId: string) => ['conv', sessionId, 'recap'] as const,
};

/** 服务端统一时间线条目 → 页面 ConvEntry（来源装饰解析仍走 conv-model 同一套）。 */
export function timelineItemsToEntries(
  items: readonly ConversationTimelineItem[],
  descriptor: HarnessDescriptor,
): ConvEntry[] {
  const out: ConvEntry[] = [];
  for (const item of items) {
    if (item.kind === 'hook') {
      const mapped = conversationOf(
        [item.event],
        descriptor.lifecycle,
        descriptor.compaction,
      );
      for (const e of mapped) {
        out.push({ ...e, at: item.at, offset: item.offset });
      }
    } else if (item.kind === 'command') {
      const mapped = withCommands([], [item.execution]);
      for (const e of mapped) {
        out.push({ ...e, at: item.at, offset: item.offset });
      }
    } else if (item.answer.trim()) {
      out.push({
        key: item.key,
        role: 'user',
        at: item.at,
        text: `${item.question}\n→ ${item.answer}`,
        answer: true,
        offset: item.offset,
      });
    }
  }
  return out;
}

/** 按对话条目向后取一页统一时间线：页首落在半轮时再往前补，过滤态按命中数凑页。 */
export async function fetchConversationBackward(opts: {
  sessionId: string;
  descriptor: HarnessDescriptor;
  before?: string;
  filter?: ConvFilter;
  text?: string;
  minEntries?: number;
  maxBatches?: number;
  signal?: AbortSignal;
}): Promise<{ entries: ConvEntry[]; headDone: boolean }> {
  const {
    sessionId,
    descriptor,
    before,
    filter = 'all',
    text = '',
    minEntries = CONV_PAGE,
    maxBatches = CONV_MAX_BATCHES,
    signal,
  } = opts;
  const target = Math.max(1, Math.floor(minEntries));
  const batchCap = Math.max(1, Math.floor(maxBatches));
  const countOf = (entries: readonly ConvEntry[]): number =>
    filter === 'all' && text.trim() === '' ? entries.length : filterThread(entries, filter, text).length;
  let entries: ConvEntry[] = [];
  let cursor = before;
  let headDone = false;
  let batches = 0;
  for (;;) {
    const countEnough = entries.length > 0 && countOf(entries) >= target;
    const needBoundary =
      countEnough &&
      entries[0]?.role !== 'user' &&
      entries.some((e) => e.role === 'user');
    const limit = needBoundary ? 5 : CONV_FETCH_BATCH;
    const res = await api.sessionConversation(
      sessionId,
      {
        limit,
        ...(cursor !== undefined ? { before: cursor } : {}),
      },
      signal,
    );
    batches += 1;
    const pageEntries = timelineItemsToEntries(res.items, descriptor);
    entries = [...pageEntries, ...entries];
    const oldest = res.items[0]?.offset;
    if (!res.hasMore || oldest === undefined) headDone = true;
    const firstRole = entries[0]?.role;
    const hasUser = entries.some((e) => e.role === 'user');
    const completeTop = firstRole === 'user' || !hasUser;
    if ((countOf(entries) >= target && completeTop) || headDone || batches >= batchCap) break;
    if (cursor !== undefined && oldest >= cursor) {
      headDone = true;
      break;
    }
    cursor = oldest;
  }
  return { entries, headDone };
}

/** 从游标之后补拉新条目（补齐/增量共用）；超过 maxItems 或还有后续返回 truncated。 */
export async function fetchConversationAfter(opts: {
  sessionId: string;
  descriptor: HarnessDescriptor;
  after: string;
  maxItems?: number;
  signal?: AbortSignal;
}): Promise<{ entries: ConvEntry[]; truncated: boolean }> {
  const { sessionId, descriptor, after, maxItems = CONV_WINDOW_MAX_ROWS, signal } = opts;
  const entries: ConvEntry[] = [];
  let cursor = after;
  for (;;) {
    if (entries.length >= maxItems) return { entries: entries.slice(0, maxItems), truncated: true };
    const res = await api.sessionConversation(
      sessionId,
      { limit: CATCHUP_PAGE, after: cursor },
      signal,
    );
    const pageEntries = timelineItemsToEntries(res.items, descriptor);
    entries.push(...pageEntries);
    const next = res.items[res.items.length - 1]?.offset;
    if (!res.hasMoreAfter || next === undefined || next === cursor) {
      return { entries, truncated: entries.length > maxItems };
    }
    cursor = next;
  }
}

/** 加载态补齐：有缓存游标 = 从游标之后补拉新条目；无缓存 = 取最新一页。
 *  揭幕等它落定（成功或失败），揭幕后新消息再从当前游标之后增量拉取。 */
export function useConvCatchupQuery(deps: {
  sessionId: string;
  descriptor: HarnessDescriptor;
  cacheOffset: string | undefined;
  enabled: boolean;
}) {
  const { sessionId, descriptor, cacheOffset, enabled } = deps;
  return useQuery({
    queryKey: [...convKeys.catchup(sessionId), cacheOffset ?? 'none'],
    enabled,
    gcTime: 0,
    retry: 1,
    retryDelay: 1000,
    queryFn: async ({
      signal,
    }): Promise<{ page: ConvEntry[]; headDone?: boolean; resetWindow?: boolean }> => {
      const t = withTimeout(signal, CONV_NETWORK_TIMEOUT_MS);
      try {
        if (cacheOffset !== undefined) {
          const res = await fetchConversationAfter({
            sessionId,
            descriptor,
            after: cacheOffset,
            maxItems: CONV_WINDOW_MAX_ROWS,
            signal: t.signal,
          });
          if (!res.truncated) return { page: res.entries };
          const latest = await fetchConversationBackward({
            sessionId,
            descriptor,
            minEntries: CONV_PAGE,
            signal: t.signal,
          });
          return { page: latest.entries, resetWindow: true, headDone: latest.headDone };
        }
        const latest = await fetchConversationBackward({
          sessionId,
          descriptor,
          minEntries: CONV_PAGE,
          signal: t.signal,
        });
        return { page: latest.entries, headDone: latest.headDone };
      } finally {
        t.dispose();
      }
    },
  });
}

/** 最新一页 / 当前游标之后的新内容：
 *  - `afterOffsetRef.current` 有值（手上有缓存或已有条目）= 增量拉取该游标之后
 *    的全部新条目；超过窗口上限则重置为最新一页；
 *  - 无游标（空会话/无缓存）= 最新一页。 */
export function useConvNewestQuery(deps: {
  sessionId: string;
  descriptor: HarnessDescriptor;
  /** 增量游标（当前手上最新统一 offset）；undefined = 没有已加载条目。 */
  afterOffsetRef: { current: string | undefined };
  enabled: boolean;
}) {
  const { sessionId, descriptor, afterOffsetRef, enabled } = deps;
  return useQuery({
    queryKey: [...convKeys.newest(sessionId), 'unified'],
    enabled,
    gcTime: 0,
    retry: 1,
    retryDelay: 1000,
    queryFn: async ({
      signal,
    }): Promise<{ page: ConvEntry[]; headDone?: boolean; resetWindow?: boolean }> => {
      const t = withTimeout(signal, CONV_NETWORK_TIMEOUT_MS);
      try {
        const after = afterOffsetRef.current;
        if (after === undefined) {
          const latest = await fetchConversationBackward({
            sessionId,
            descriptor,
            minEntries: CONV_PAGE,
            signal: t.signal,
          });
          return { page: latest.entries, headDone: latest.headDone };
        }
        const res = await fetchConversationAfter({
          sessionId,
          descriptor,
          after,
          maxItems: CONV_WINDOW_MAX_ROWS,
          signal: t.signal,
        });
        if (!res.truncated) return { page: res.entries };
        const latest = await fetchConversationBackward({
          sessionId,
          descriptor,
          minEntries: CONV_PAGE,
          signal: t.signal,
        });
        return { page: latest.entries, resetWindow: true, headDone: latest.headDone };
      } finally {
        t.dispose();
      }
    },
  });
}

/** 会话级只读派生面（计划/提问前说明/回退锚点/widget）：各是一次独立查询，
 *  SSE 帧驱动失效；取不到就当没有（null / 空面），不挡对话也不报错。
 *  hook 对话事件、命令回显、作答回显统一进 `/conversation` 时间线。 */
export function useConvAuxQueries(sessionId: string) {
  const timed = <T,>(fn: (signal: AbortSignal) => Promise<T>) => async ({
    signal,
  }: {
    signal: AbortSignal;
  }): Promise<T> => {
    const t = withTimeout(signal, CONV_HISTORY_TIMEOUT_MS);
    try {
      return await fn(t.signal);
    } finally {
      t.dispose();
    }
  };
  const widgetsQuery = useQuery({
    queryKey: convKeys.widgets(sessionId),
    queryFn: timed((signal) => api.sessionWidgets(sessionId, signal)),
  });
  const planQuery = useQuery({
    queryKey: convKeys.plan(sessionId),
    queryFn: timed((signal) => api.sessionPlan(sessionId, signal)),
  });
  const preQuestionQuery = useQuery({
    queryKey: convKeys.preQuestion(sessionId),
    queryFn: timed((signal) => api.sessionPreQuestion(sessionId, signal)),
  });
  const rewindsQuery = useQuery({
    queryKey: convKeys.rewinds(sessionId),
    queryFn: timed((signal) => api.sessionRewinds(sessionId, signal)),
  });
  const settledOf = (q: { isSuccess: boolean; isError: boolean; failureCount: number }): boolean =>
    q.isSuccess || q.isError || q.failureCount > 0;
  const settled =
    settledOf(planQuery) && settledOf(preQuestionQuery) && settledOf(rewindsQuery);
  const widgets: SessionWidgets | null =
    widgetsQuery.data ?? (widgetsQuery.isError ? { supported: false, calls: null } : null);
  return {
    plan: planQuery.data ?? null,
    preQuestion: preQuestionQuery.data ?? null,
    rewinds: rewindsQuery.data ?? null,
    widgets,
    settled,
  };
}

/** 在途投递面（消息域管道视图，送达即删的本地队列 + 内存态）：查询缓存是唯一
 *  落点——乐观行与回执补丁直接写缓存，全量刷新按 `withLocalOptimistic` 给未落定
 *  的本地行让路。 */
export function useConvMessagesQuery(sessionId: string) {
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: convKeys.messages(sessionId),
    queryFn: async (): Promise<SessionMessageRow[]> => {
      const rows = await api.listSessionMessages(sessionId);
      const prev = queryClient.getQueryData<SessionMessageRow[] | null>(convKeys.messages(sessionId));
      return withLocalOptimistic(prev ?? null, rows, sessionId);
    },
  });
  const setMessages = useCallback<Dispatch<SetStateAction<SessionMessageRow[] | null>>>(
    (updater) => {
      queryClient.setQueryData<SessionMessageRow[] | null>(convKeys.messages(sessionId), (prev) => {
        const cur = prev ?? null;
        return typeof updater === 'function' ? updater(cur) : updater;
      });
    },
    [queryClient, sessionId],
  );
  const refreshMessages = useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: convKeys.messages(sessionId), exact: true });
  }, [queryClient, sessionId]);
  return { messages: query.data ?? null, setMessages, refreshMessages, error: query.error };
}

/** 生成中滚动带的素材：最近几十条事件（不分类型，工具调用才是有内容的那批）。
 *  纯装饰面——取不到就退回「生成中…」，不报错也不挡发送。帧直写按 eventId 幂等
 *  并进窗口，窗口按 LIVE_FETCH 裁头。 */
export function useConvLiveQuery(deps: { projectId: number; sessionId: string; harness: string }) {
  const { projectId, sessionId, harness } = deps;
  const queryClient = useQueryClient();
  const query = useQuery({
    queryKey: [...convKeys.live(sessionId), projectId],
    queryFn: () => api.listSessionHooks(projectId, sessionId, LIVE_FETCH),
    enabled: false,
  });
  const absorbLive = useCallback(
    (
      eventId: number,
      eventType: string,
      payload: string,
      at?: string,
      toolPreview?: HookEventRow['toolPreview'],
    ): HookEventRow => {
      const row: HookEventRow = {
        id: eventId,
        projectId,
        source: harness,
        eventType,
        sessionId,
        payload,
        createdAt: at ?? new Date().toISOString(),
        ...(toolPreview ? { toolPreview } : {}),
      };
      queryClient.setQueryData<HookEventRow[]>([...convKeys.live(sessionId), projectId], (prev) => {
        const list = prev ?? [];
        if (list.some((e) => e.id === eventId)) return list;
        const next = [...list, row];
        return next.length > LIVE_FETCH ? next.slice(next.length - LIVE_FETCH) : next;
      });
      return row;
    },
    [queryClient, projectId, sessionId, harness],
  );
  const resetLive = useCallback((): void => {
    queryClient.setQueryData<HookEventRow[]>([...convKeys.live(sessionId), projectId], []);
  }, [queryClient, projectId, sessionId]);
  const refreshLive = useCallback(async (): Promise<void> => {
    await queryClient.fetchQuery({
      queryKey: [...convKeys.live(sessionId), projectId],
      queryFn: () => api.listSessionHooks(projectId, sessionId, LIVE_FETCH),
      staleTime: 0,
    });
  }, [queryClient, projectId, sessionId]);
  return { liveEvents: query.data ?? [], absorbLive, resetLive, refreshLive };
}

/** 旁白全量对账（转录里认的）：整份重并（摘旧段再插新段）——转录被压缩重写
 *  / 换文件后旧段随 daemon 全量重解析自然退场，append 永不删会留孤儿。读崩
 *  保留旧值。**失败单次重试**（治本）：旁白的触发面只有挂载与轮边界帧——
 *  刷新恰逢 daemon 热重启时首拉失败，此后会话若没有新 hook 事件就永远不再
 *  拉，气泡永久缺失（2026-12-03 用户实测）。本失败段 5s 后补一记（窗口数秒
 *  级；成功即复位，不指数、不无限），与事件侧的三条自愈路对齐。 */
export function useConvRecapQuery(sessionId: string) {
  return useQuery({
    queryKey: convKeys.recap(sessionId),
    queryFn: async ({ signal }) => {
      const t = withTimeout(signal, CONV_HISTORY_TIMEOUT_MS);
      try {
        return await api.sessionRecap(sessionId, t.signal);
      } finally {
        t.dispose();
      }
    },
    retry: 1,
    retryDelay: 5000,
  });
}

export function useConvNarrationQuery(sessionId: string) {
  const query = useQuery({
    queryKey: convKeys.narration(sessionId),
    queryFn: async ({ signal }): Promise<NarrationPageResponse> => {
      const t = withTimeout(signal, CONV_HISTORY_TIMEOUT_MS);
      try {
        return await api.sessionNarrationPage(sessionId, { limit: NARRATION_PAGE }, t.signal);
      } finally {
        t.dispose();
      }
    },
    retry: 1,
    retryDelay: 5000,
  });
  const ready = query.isSuccess || query.isError || query.failureCount > 0;
  return { segs: query.data?.narration ?? null, data: query.data ?? null, query, ready };
}
