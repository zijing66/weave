import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type HarnessDescriptor,
  type HookEventRow,
  type NarrationPageResponse,
  type SessionMessageRow,
  type SessionWidgets,
} from '@/lib/api';
import { conversationOf, withLocalOptimistic, type ConvEntry } from './conv-model';
import { LIVE_EVENT_TYPES } from '@/lib/hook-payload';

/** 一页对话条目（默认首屏窗口 = 最新这一页；向上翻页同宽）。 */
export const CONV_PAGE = 10;
/** 缓存偏移量 → 打开时刻水位线的补齐页宽（server 上限 500）。 */
export const CATCHUP_PAGE = 500;
/** 加载态网络查询的落定上限：请求挂起时按失败放行揭幕，不把蒙版永久挡住。 */
export const CONV_NETWORK_TIMEOUT_MS = 10_000;
/** 转录派生面（旁白/命令回显/widget/回退）首次扫描大会话转录可能十几秒，
 *  揭幕闸给它们更宽的落定上限（仍兜底，不让蒙版永久挂着）。 */
export const CONV_HISTORY_TIMEOUT_MS = 30_000;
/** 旁白窗口页宽（首屏只取最近一窗；向上翻页按 seq 游标补更早）。 */
export const NARRATION_PAGE = 200;
/** catchup/newest 单次最多翻回的原始事件数（超出按缺口处理，用户向上翻页再补）。 */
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
/** 首屏窗口按**渲染单元**计（连续过程输出整叠算 1 条，用户裁决）：页尾若落在
 *  叠层中间，最多再补拉这么多页凑单元数（防超长叠层把首屏拉爆）。 */
export const CONV_UNIT_TOPUP = 4;
/** 生成中那一行的素材窗口：取最近多少条事件（展示只挑最新那条有内容的）。 */
export const LIVE_FETCH = 40;
/** live 事件历史窗口（挂载/重连对账）：取最近多少条 live 事件落进对话流。 */
export const LIVE_HISTORY_FETCH = 200;
/** 向上翻页时每批补拉的 live 事件数（与对话页同向推进）。 */
export const LIVE_PAGE = 100;

export const convKeys = {
  newest: (sessionId: string) => ['conv', sessionId, 'newest'] as const,
  watermark: (sessionId: string) => ['conv', sessionId, 'watermark'] as const,
  catchup: (sessionId: string) => ['conv', sessionId, 'catchup'] as const,
  executions: (sessionId: string) => ['conv', sessionId, 'executions'] as const,
  widgets: (sessionId: string) => ['conv', sessionId, 'widgets'] as const,
  messages: (sessionId: string) => ['conv', sessionId, 'messages'] as const,
  live: (sessionId: string) => ['conv', sessionId, 'live'] as const,
  plan: (sessionId: string) => ['conv', sessionId, 'plan'] as const,
  preQuestion: (sessionId: string) => ['conv', sessionId, 'pre-question'] as const,
  answers: (sessionId: string) => ['conv', sessionId, 'answers'] as const,
  narration: (sessionId: string) => ['conv', sessionId, 'narration'] as const,
  rewinds: (sessionId: string) => ['conv', sessionId, 'rewinds'] as const,
  recap: (sessionId: string) => ['conv', sessionId, 'recap'] as const,
};

/** 最新一页（可限定 beforeId 截止到水位线）：页尾落在叠层中间就往前补拉，
 *  直到凑满 CONV_PAGE 个渲染单元（或到头/补拉次数用尽）。 */
async function fetchNewestPage(
  projectId: number,
  sessionId: string,
  descriptor: HarnessDescriptor,
  convTypes: string[],
  beforeId?: number,
  signal?: AbortSignal,
): Promise<{ page: ConvEntry[]; headDone: boolean }> {
  const events = await api.listSessionHooks(
    projectId,
    sessionId,
    CONV_PAGE,
    beforeId,
    convTypes,
    undefined,
    signal,
  );
  let page = conversationOf(events, descriptor.lifecycle, descriptor.compaction);
  let headDone = events.length < CONV_PAGE;
  // 页首是一记闭轮/压缩而页内没有它的配对开轮 = limit 在轮中间截断（那轮的
  // UPS 裁在页外）：往前补拉，直到页首是开轮、到头、或补拉次数用尽。
  const headIsClose = (e: ConvEntry | undefined): boolean => e?.role !== 'user';
  for (
    let tops = 0;
    !headDone &&
    tops < CONV_UNIT_TOPUP &&
    headIsClose(page[0]) &&
    page.some((e) => e.role === 'user');
    tops++
  ) {
    const older = await api.listSessionHooks(
      projectId,
      sessionId,
      CONV_PAGE,
      page[0]?.eventId,
      convTypes,
      undefined,
      signal,
    );
    if (older.length === 0) {
      headDone = true;
      break;
    }
    page = [...conversationOf(older, descriptor.lifecycle, descriptor.compaction), ...page];
    headDone = older.length < CONV_PAGE;
  }
  return { page, headDone };
}

/** 打开对话框那一刻的水位线：该会话最新对话事件 id（无 = null）。挂载即取，
 *  不随后续失效重拉——它代表「打开那一刻」。 */
export function useConvWatermarkQuery(deps: {
  projectId: number;
  sessionId: string;
  convTypes: string[];
}) {
  const { projectId, sessionId, convTypes } = deps;
  const typesKey = convTypes.join(',');
  return useQuery({
    queryKey: [...convKeys.watermark(sessionId), projectId, typesKey],
    gcTime: 0,
    queryFn: async ({ signal }): Promise<{ watermark: number | null }> => {
      if (convTypes.length === 0) return { watermark: null };
      const t = withTimeout(signal, CONV_NETWORK_TIMEOUT_MS);
      try {
        return {
          watermark: await api.sessionConvWatermark(projectId, sessionId, convTypes, t.signal),
        };
      } finally {
        t.dispose();
      }
    },
  });
}

/** 加载态补齐：从缓存偏移量补到打开时刻水位线（无缓存 = 取到水位线为止的最新一页）。
 *  揭幕等它落定（成功或失败），揭幕后新消息才从水位线之后增量拉取。 */
export function useConvCatchupQuery(deps: {
  projectId: number;
  sessionId: string;
  descriptor: HarnessDescriptor;
  convTypes: string[];
  watermark: number | null;
  cacheOffset: number | undefined;
  enabled: boolean;
}) {
  const { projectId, sessionId, descriptor, convTypes, watermark, cacheOffset, enabled } = deps;
  const typesKey = convTypes.join(',');
  return useQuery({
    queryKey: [
      ...convKeys.catchup(sessionId),
      projectId,
      typesKey,
      watermark ?? 'none',
      cacheOffset ?? 'none',
    ],
    enabled,
    gcTime: 0,
    queryFn: async ({
      signal,
    }): Promise<{ page: ConvEntry[]; headDone?: boolean; resetWindow?: boolean }> => {
      if (convTypes.length === 0) return { page: [], headDone: true };
      if (watermark === null) return { page: [], headDone: cacheOffset === undefined };
      if (cacheOffset !== undefined && cacheOffset >= watermark) return { page: [] };
      const t = withTimeout(signal, CONV_NETWORK_TIMEOUT_MS);
      try {
        if (cacheOffset !== undefined) {
          const { events, complete } = await fetchEventsAfterWindow(
            projectId,
            sessionId,
            convTypes,
            cacheOffset,
            watermark + 1,
            t.signal,
            CONV_WINDOW_MAX_ROWS,
          );
          return {
            page: conversationOf(events, descriptor.lifecycle, descriptor.compaction),
            resetWindow: !complete,
          };
        }
        const { page, headDone } = await fetchNewestPage(
          projectId,
          sessionId,
          descriptor,
          convTypes,
          watermark + 1,
          t.signal,
        );
        return { page, headDone };
      } finally {
        t.dispose();
      }
    },
  });
}

/** 最新一页 / 水位线之后的新内容：
 *  - `afterIdRef.current` 有值（手上有缓存或已有条目）= 增量模式：取该 id 之后的
 *    全部新事件（页满就往前翻到游标，不留空档），不重取已加载的内容；
 *  - 无游标（无缓存且水位线无事件）= 最新一页：与手上这批重叠就续接（保留翻过的
 *    旧页），不重叠整批换成新页——宁可重翻，也不留一段看不见的空档。首屏窗口按
 *    渲染单元计：页尾落在叠层中间就再往前补拉，直到凑满 CONV_PAGE 个单元（或到头/
 *    补拉次数用尽）。 */
export function useConvNewestQuery(deps: {
  projectId: number;
  sessionId: string;
  descriptor: HarnessDescriptor;
  convTypes: string[];
  /** 增量游标（当前手上最新事件 id）；undefined = 首屏最新一页。 */
  afterIdRef: { current: number | undefined };
  enabled: boolean;
}) {
  const { projectId, sessionId, descriptor, convTypes, afterIdRef, enabled } = deps;
  const typesKey = convTypes.join(',');
  return useQuery({
    queryKey: [...convKeys.newest(sessionId), projectId, typesKey],
    enabled,
    // 缓存读/揭幕完成前不取数；会话切走后立即丢弃旧查询，重进时按当时游标重取。
    gcTime: 0,
    queryFn: async ({
      signal,
    }): Promise<{ page: ConvEntry[]; headDone?: boolean; resetWindow?: boolean }> => {
      const afterId = afterIdRef.current;
      if (convTypes.length === 0) {
        return afterId === undefined ? { page: [], headDone: true } : { page: [] };
      }
      if (afterId !== undefined) {
        const { events, complete } = await fetchEventsAfterWindow(
          projectId,
          sessionId,
          convTypes,
          afterId,
          undefined,
          signal,
          CONV_WINDOW_MAX_ROWS,
        );
        return {
          page: conversationOf(events, descriptor.lifecycle, descriptor.compaction),
          resetWindow: !complete,
        };
      }
      return fetchNewestPage(projectId, sessionId, descriptor, convTypes, undefined, signal);
    },
  });
}

/** 会话级只读派生面（计划/提问前说明/作答回显/回退锚点/命令回显/widget）：各是一次
 *  独立查询，SSE 帧驱动失效；取不到就当没有（null / 空面），不挡对话也不报错。
 *  `settled` = 关键五个派生面首拉全部落定（成功或失败）；widget 卡片不进揭幕闸，
 *  到达后再附着，避免大卡片把整段对话的蒙版拖住。 */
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
  const executionsQuery = useQuery({
    queryKey: convKeys.executions(sessionId),
    queryFn: timed(async (signal) => (await api.listCommandExecutions(sessionId, signal)).executions),
  });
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
  const answersQuery = useQuery({
    queryKey: convKeys.answers(sessionId),
    queryFn: timed((signal) => api.sessionAnswers(sessionId, signal)),
  });
  const rewindsQuery = useQuery({
    queryKey: convKeys.rewinds(sessionId),
    queryFn: timed((signal) => api.sessionRewinds(sessionId, signal)),
  });
  const settledOf = (q: { isSuccess: boolean; isError: boolean; failureCount: number }): boolean =>
    q.isSuccess || q.isError || q.failureCount > 0;
  const settled =
    settledOf(executionsQuery) &&
    settledOf(planQuery) &&
    settledOf(preQuestionQuery) &&
    settledOf(answersQuery) &&
    settledOf(rewindsQuery);
  const widgets: SessionWidgets | null =
    widgetsQuery.data ?? (widgetsQuery.isError ? { supported: false, calls: null } : null);
  return {
    plan: planQuery.data ?? null,
    preQuestion: preQuestionQuery.data ?? null,
    answers: answersQuery.data ?? null,
    rewinds: rewindsQuery.data ?? null,
    executions: executionsQuery.data ?? null,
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
    (eventId: number, eventType: string, payload: string, at?: string): HookEventRow => {
      const row: HookEventRow = {
        id: eventId,
        projectId,
        source: harness,
        eventType,
        sessionId,
        payload,
        createdAt: at ?? new Date().toISOString(),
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
