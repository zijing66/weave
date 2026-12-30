import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api, type HarnessDescriptor, type HookEventRow } from '@/lib/api';
import { LIVE_EVENT_TYPES, summarizeEvent, taskNotificationOf } from '@/lib/hook-payload';
import { subscribeHook, subscribePush, subscribeSseConnection, sseConnected, type HookFrame } from '@/lib/sse';
import { isCompactionEnd } from '@/lib/harness-catalog-core';
import type { SessionStatus } from './session-status';
import {
  attachDeliveries,
  chronologicalEntries,
  clipEntriesToWindow,
  currentRecapOf,
  filterThread,
  inTimelineWindow,
  isGenerating,
  isNarrating,
  failedTail,
  insertLiveEntries,
  insertNarrationSegs,
  latestTimelineOffset,
  liveEntriesOf,
  mergeTimelineEntries,
  oldestConversationAt,
  oldestConversationEventId,
  oldestLiveEventId,
  oldestTimelineOffset,
  promoteNarration,
  reconcileNarrationSegs,
  removableOf,
  withPlan,
  withPreQuestion,
  withRewinds,
  withWidgets,
  readConvCache,
  writeConvCache,
  stampArrived,
  timelineWindowStart,
  type ConvEntry,
  type ConvFilter,
  type NarrationSeg,
} from './conv-model';
import {
  CONV_FILTER_MIN_VISIBLE,
  CONV_HISTORY_TIMEOUT_MS,
  CONV_MAX_BATCHES,
  CONV_NETWORK_TIMEOUT_MS,
  CONV_PAGE,
  NARRATION_PAGE,
  fetchConversationBackward,
  convKeys,
  LIVE_HISTORY_FETCH,
  LIVE_PAGE,
  useConvAuxQueries,
  useConvCatchupQuery,
  useConvLiveQuery,
  useConvMessagesQuery,
  useConvNarrationQuery,
  useConvRecapQuery,
  useConvNewestQuery,
  fetchEventsAfterWindow,
  fetchLiveBeforeWindow,
  withTimeout,
} from './conv-thread-queries';
import { useConvScroll } from './conv-thread-scroll';
import { useDebouncedValue } from '@/components/file-browser/useDebouncedQuery';
import { consumeConvTextFilter, usePendingConvTextFilter } from '@/lib/conv-text-filter-handoff';

/** 缓存读落定上限：IndexedDB 事务迟迟不回调时按无缓存落定，蒙版照常揭走。 */
const CACHE_SETTLE_TIMEOUT_MS = 3000;

/**
 * 对话数据域：翻页加载（最新一页 + 向上取更早）、SSE 增量（三路共用一次防抖）、
 * 投递行认领（thread/outbox）、生成中滚动带、贴底跟随与拉动加载。
 * 数据形状与刷新节奏都在这里定，SessionMessages 只消费：服务端各面走 TanStack
 * Query（SSE 帧失效），entries 是缓存 + 增量合并的本地流，滚动域拆在
 * `conv-thread-scroll.ts`。
 */
export function useConvThread(deps: {
  sessionId: string;
  projectId: number;
  descriptor: HarnessDescriptor;
  /** 本会话的派生状态（调用方从对应域取：嵌入态=状态总线，pane=会话域）——
   *  hook 不再依赖全局 store，数据源由调用方定。 */
  sessionStatus?: SessionStatus;
  /** 会话被阻塞问答挂起：尾部签名要带上它（那行也是「尾部进了新内容」）。 */
  answerPending: boolean;
  /** 挂起中不贴底（藏起来的扇子不抢滚动）。 */
  minimized: boolean;
}) {
  const { sessionId, projectId, descriptor, sessionStatus, answerPending, minimized } = deps;
  const { harness, lifecycle, compaction } = descriptor;
  const queryClient = useQueryClient();

  const [error, setError] = useState<string | null>(null);
  const fail = useCallback((e: unknown): void => {
    const name = (e as { name?: unknown } | null)?.name;
    if (name === 'TimeoutError' || name === 'AbortError') return;
    setError(e instanceof Error ? e.message : String(e));
  }, []);

  // 首屏先给缓存（有就即时出画），统一时间线那一页回来按 offset 对账。
  // 缓存走 IndexedDB 异步读：首拍 null（加载中），读到即并入（不盖掉 SSE 已到的）。
  // 旁白段住在这同一份列表里（narration: true 条目），缓存只有一份数据。
  const [entries, setEntries] = useState<ConvEntry[] | null>(null);
  // 蒙版揭走：缓存读完结案 + 补齐都落定后，连等两帧 rAF（第一帧 commit、第二帧
  // paint），再由 ConvThreadView 等行门落定即揭走。加载态覆盖「缓存 → 打开时刻
  // 现状」，新消息等揭幕后从当前游标之后增量拉取。缓存读挂起（IDB 事务不回调等）
  // 也按超时落定：缓存是加速不是功能。
  const [revealedFor, setRevealedFor] = useState<string | null>(null);
  const [cacheSettledFor, setCacheSettledFor] = useState<string | null>(null);
  /** 缓存快照的统一游标（缓存里最新条目 offset）：补齐从它之后拉新条目。 */
  const [cacheOffsetFor, setCacheOffsetFor] = useState<{ sessionId: string; offset: string } | null>(null);
  /** 更早的那头翻到底了（事件保留期的起点）。 */
  const [headDone, setHeadDone] = useState(false);
  /** live 事件那一路还有更早的可翻（对话页到头也要放开向上翻页）。 */
  const liveMoreRef = useRef(false);
  /** live 事件已覆盖到的最旧对话事件 id 与最旧非 live 条目时刻（按已加载对话
   *  范围与旁白覆盖范围对齐 live 窗口）。 */
  const liveCoverageRef = useRef<{ sessionId: string; from: number | null; atMs: number | null }>({
    sessionId: '',
    from: null,
    atMs: null,
  });
  const narrationCursorRef = useRef<{
    sessionId: string;
    generation: number | null;
    beforeSeq: number | null;
  }>({ sessionId: '', generation: null, beforeSeq: null });
  const narrationResetRef = useRef(false);
  const rewindsSigRef = useRef<{ sessionId: string; sig: string }>({ sessionId: '', sig: '' });
  /** live 历史首次对账落定（成功或失败）。 */
  const [liveSettledFor, setLiveSettledFor] = useState<string | null>(null);
  const sessionKeyRef = useRef(sessionId);
  if (sessionKeyRef.current !== sessionId) {
    sessionKeyRef.current = sessionId;
    setEntries(null);
    setRevealedFor(null);
    setCacheSettledFor(null);
    setCacheOffsetFor(null);
    setHeadDone(false);
    setLiveSettledFor(null);
    liveMoreRef.current = false;
    liveCoverageRef.current = { sessionId, from: null, atMs: null };
    narrationCursorRef.current = { sessionId, generation: null, beforeSeq: null };
    narrationResetRef.current = false;
    rewindsSigRef.current = { sessionId, sig: '' };
  }
  const cacheSettled = cacheSettledFor === sessionId;
  const renderReady = revealedFor === sessionId;
  const liveSettled = liveSettledFor === sessionId;
  const cacheOffset = cacheOffsetFor?.sessionId === sessionId ? cacheOffsetFor.offset : undefined;
  const sessionRef = useRef(sessionId);
  sessionRef.current = sessionId;
  useEffect(() => {
    let alive = true;
    const timer = window.setTimeout(() => {
      if (alive) setCacheSettledFor(sessionId);
    }, CACHE_SETTLE_TIMEOUT_MS);
    void readConvCache(sessionId)
      .catch(() => null)
      .then((cached) => {
        if (!alive) return;
        window.clearTimeout(timer);
        if (cached) {
          setEntries((prev) => {
            if (prev && prev.length > 0) {
              // 已有 SSE 落地（缓存读到时页面已跑了一拍）：按 key 并入，缓存只补旧
              const seen = new Set(prev.map((e) => e.key));
              const missing = cached.filter((e) => !seen.has(e.key));
              return missing.length > 0 ? chronologicalEntries([...missing, ...prev]) : prev;
            }
            return cached;
          });
          const offset = latestTimelineOffset(cached);
          if (offset !== undefined) setCacheOffsetFor({ sessionId, offset });
        }
        setCacheSettledFor(sessionId);
      });
    return () => {
      alive = false;
      window.clearTimeout(timer);
    };
  }, [sessionId]);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  /** 历史过滤：全部 / 我 / 宿主回复 / 其他会话投递（只改显示，不动翻页游标与勾选）。 */
  const [filter, setFilter] = useState<ConvFilter>('all');
  const filterRef = useRef(filter);
  filterRef.current = filter;
  const [textFilter, setTextFilter] = useState('');
  const textFilterRef = useRef(textFilter);
  textFilterRef.current = textFilter;
  const debouncedTextFilter = useDebouncedValue(textFilter, 120);
  const pendingTextFilter = usePendingConvTextFilter(sessionId);
  const filterBackfillRef = useRef('');
  useEffect(() => {
    filterBackfillRef.current = '';
    setTextFilter('');
  }, [sessionId]);
  useEffect(() => {
    if (pendingTextFilter === null) return;
    setTextFilter(pendingTextFilter);
    consumeConvTextFilter(sessionId);
  }, [pendingTextFilter, sessionId]);
  const loadingEarlierRef = useRef(false);
  const catchupQuery = useConvCatchupQuery({
    sessionId,
    descriptor,
    cacheOffset,
    enabled: cacheSettled,
  });
  const catchupSettled = catchupQuery.isSuccess || catchupQuery.isError;
  useEffect(() => {
    const data = catchupQuery.data;
    if (!data) return;
    setError(null);
    if (data.headDone !== undefined) setHeadDone(data.headDone && !liveMoreRef.current);
    setEntries((prev) => {
      const base = data.resetWindow
        ? (prev ?? []).filter((e) => e.offset === undefined)
        : (prev ?? []);
      if (data.page.length === 0) return data.resetWindow ? base : (prev ?? []);
      return mergeTimelineEntries(base, data.page);
    });
  }, [catchupQuery.data]);
  useEffect(() => {
    if (!catchupQuery.error) return;
    fail(catchupQuery.error);
    setEntries((prev) => prev ?? []);
  }, [catchupQuery.error, fail]);
  /** live 事件历史对账：拉最近一窗 live 事件并进 entries（缓存与实时同一条链路）。 */
  const syncLive = useCallback(async (): Promise<void> => {
    const t = withTimeout(undefined, CONV_NETWORK_TIMEOUT_MS);
    try {
      const rows = await api.listSessionHooks(
        projectId,
        sessionId,
        LIVE_HISTORY_FETCH,
        undefined,
        LIVE_EVENT_TYPES,
        undefined,
        t.signal,
      );
      if (sessionRef.current !== sessionId) return;
      const live = liveEntriesOf(rows);
      if (live.length > 0) setEntries((prev) => insertLiveEntries(prev ?? [], live));
      // 窗口拉满 = 还有更早的 live 事件可翻：对话页已到头也放开向上翻页。
      liveMoreRef.current = rows.length >= LIVE_HISTORY_FETCH;
      if (liveMoreRef.current) setHeadDone(false);
    } catch {
      // 取不到不报错：装饰面，不挡对话
    } finally {
      t.dispose();
      if (sessionRef.current === sessionId) setLiveSettledFor(sessionId);
    }
  }, [projectId, sessionId]);
  useEffect(() => {
    void syncLive();
  }, [syncLive]);

  /** live 事件按已加载对话范围对齐：最近 N 条 live 事件（条数固定）覆盖不到对话
   *  页里的工具调用/子 agent 事件（live 事件比开闭轮密得多），按最旧对话事件 id
   *  补齐缺口；向上翻页加载更早对话页时只补新增的那段区间。 */
  const oldestConvId = useMemo(() => oldestConversationEventId(entries ?? []), [entries]);
  const oldestLiveId = useMemo(() => oldestLiveEventId(entries ?? []), [entries]);
  useEffect(() => {
    if (oldestConvId === undefined) return;
    if (liveCoverageRef.current.sessionId !== sessionId) {
      liveCoverageRef.current = { sessionId, from: null, atMs: null };
    }
    const coveredFrom = liveCoverageRef.current.from;
    if (coveredFrom !== null && oldestConvId >= coveredFrom) return;
    const beforeId = coveredFrom ?? oldestLiveId;
    const t = withTimeout(undefined, CONV_NETWORK_TIMEOUT_MS);
    let cancelled = false;
    void (async () => {
      try {
        const { events: rows, complete } = await fetchEventsAfterWindow(
          projectId,
          sessionId,
          [...LIVE_EVENT_TYPES],
          oldestConvId,
          beforeId,
          t.signal,
          LIVE_PAGE,
        );
        if (cancelled || sessionRef.current !== sessionId) return;
        const live = liveEntriesOf(rows);
        if (live.length > 0) setEntries((prev) => insertLiveEntries(prev ?? [], live));
        if (complete) {
          const prev = liveCoverageRef.current;
          liveCoverageRef.current = {
            sessionId,
            from: oldestConvId,
            atMs: prev.sessionId === sessionId ? prev.atMs : null,
          };
        }
      } catch {
        // 装饰面，不挡对话；下次翻页/重连再补
      } finally {
        t.dispose();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [oldestConvId, projectId, sessionId]);

  /** live 事件按已展示旁白的时刻范围对齐：旁白是转录全量，横跨整个会话而对话
   *  事件只加载一页；只按对话页对齐会让历史旁白在而配套工具调用 / 子 agent
   *  事件缺席。从已加载最旧 live 条目往前翻到最旧非 live 条目时刻。 */
  const oldestAt = useMemo(() => oldestConversationAt(entries ?? []), [entries]);
  useEffect(() => {
    if (oldestAt === undefined) return;
    const minAtMs = Date.parse(oldestAt);
    if (!Number.isFinite(minAtMs)) return;
    if (liveCoverageRef.current.sessionId !== sessionId) {
      liveCoverageRef.current = { sessionId, from: null, atMs: null };
    }
    const coveredAt = liveCoverageRef.current.atMs;
    if (coveredAt !== null && coveredAt <= minAtMs) return;
    const beforeId = oldestLiveId;
    const t = withTimeout(undefined, CONV_HISTORY_TIMEOUT_MS);
    let cancelled = false;
    void (async () => {
      try {
        const { events: rows, complete } = await fetchLiveBeforeWindow(
          projectId,
          sessionId,
          beforeId,
          minAtMs,
          t.signal,
          LIVE_PAGE,
        );
        if (cancelled || sessionRef.current !== sessionId) return;
        const live = liveEntriesOf(rows);
        if (live.length > 0) setEntries((prev) => insertLiveEntries(prev ?? [], live));
        if (complete) {
          liveCoverageRef.current = {
            sessionId,
            from: liveCoverageRef.current.from,
            atMs: minAtMs,
          };
        }
      } catch {
        // 装饰面，不挡对话；下次翻页/重连再补
      } finally {
        t.dispose();
      }
    })();
    return () => {
      cancelled = true;
    };
  }, [oldestAt, projectId, sessionId]);

  // 旁白：转录补采的中间 assistant 输出——并进 entries（narration 条目），
  // 这里只留全量对账的合并入口（SSE 增量与缓存同走 entries）。
  // 增量帧微节流：流式期间 daemon 每认出一段就推一帧，每帧全量重建 entries
  //  + 整条派生链 + 全量 re-render（事件帧有 500ms 防抖、旁白帧没有——手机
  //  流式掉帧的首要出处）。窗内 segs 累加，一拍并入。
  const narrationThrottle = useRef<{ segs: NarrationSeg[]; timer: number | null }>({ segs: [], timer: null });
  const mergeNarration = useCallback(
    (segs: readonly NarrationSeg[], reconcile: boolean): void => {
      if (segs.length === 0) return;
      if (reconcile) {
        // 全量对账不经节流（失败重试/轮边界拍是稀疏事件），且要盖掉窗内在途段
        const t = narrationThrottle.current;
        if (t.timer !== null) {
          window.clearTimeout(t.timer);
          t.timer = null;
          t.segs = [];
        }
        setEntries((prev) => reconcileNarrationSegs(prev ?? [], segs));
        return;
      }
      const t = narrationThrottle.current;
      t.segs.push(...segs);
      if (t.timer !== null) return;
      t.timer = window.setTimeout(() => {
        t.timer = null;
        const pending = t.segs;
        t.segs = [];
        setEntries((prev) => insertNarrationSegs(prev ?? [], pending));
      }, 250);
    },
    [],
  );
  useEffect(
    () => () => {
      if (narrationThrottle.current.timer !== null) window.clearTimeout(narrationThrottle.current.timer);
    },
    [],
  );

  // 增量游标 = 手上最新统一 offset（来自服务端统一时间线）；无游标（空会话/无缓存）
  // = 最新一页。
  const afterOffsetRef = useRef<string | undefined>(undefined);
  afterOffsetRef.current = latestTimelineOffset(entries ?? []);
  const newestEnabled = renderReady;
  const newestQuery = useConvNewestQuery({
    sessionId,
    descriptor,
    afterOffsetRef,
    enabled: newestEnabled,
  });
  const aux = useConvAuxQueries(sessionId);
  const tailEventRef = useRef(0);
  const markedRef = useRef<{ sessionId: string; tail: number }>({ sessionId: '', tail: 0 });
  const reportRead = useCallback(
    (tail: number): void => {
      if (tail <= 0) return;
      const prev = markedRef.current;
      if (prev.sessionId === sessionId && prev.tail >= tail) return;
      markedRef.current = { sessionId, tail };
      const send = (attempt: number): void => {
        void api.markSessionRead(sessionId, tail).catch(() => {
          if (attempt >= 1) {
            if (markedRef.current.sessionId === sessionId && markedRef.current.tail === tail) {
              markedRef.current = { sessionId: '', tail: 0 };
            }
            return;
          }
          window.setTimeout(() => {
            if (sessionRef.current === sessionId) send(attempt + 1);
          }, 1000);
        });
      };
      send(0);
    },
    [sessionId],
  );
  useEffect(() => {
    const ping = (): void => {
      void api.touchSessionActive(sessionId).catch(() => {});
    };
    ping();
    const timer = window.setInterval(ping, 60_000);
    const onVisible = (): void => {
      if (document.visibilityState === 'visible') ping();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      window.clearInterval(timer);
      document.removeEventListener('visibilitychange', onVisible);
    };
  }, [sessionId]);
  const hiddenWhileMounted = useRef(minimized);
  useEffect(() => {
    if (minimized) {
      hiddenWhileMounted.current = true;
      return;
    }
    if (!hiddenWhileMounted.current) return;
    hiddenWhileMounted.current = false;
    void queryClient.invalidateQueries({ queryKey: convKeys.messages(sessionId), exact: true });
    void queryClient.invalidateQueries({ queryKey: convKeys.newest(sessionId) });
    reportRead(tailEventRef.current);
    void syncLive();
  }, [minimized, queryClient, reportRead, sessionId, syncLive]);
  const { messages, setMessages, refreshMessages, error: messagesError } = useConvMessagesQuery(sessionId);
  const { liveEvents, absorbLive, resetLive, refreshLive } = useConvLiveQuery({ projectId, sessionId, harness });
  const narrationQuery = useConvNarrationQuery(sessionId);
  const recapQuery = useConvRecapQuery(sessionId);

  useEffect(() => {
    const data = newestQuery.data;
    if (!data) return;
    if (data.headDone !== undefined) setHeadDone(data.headDone && !liveMoreRef.current);
    setEntries((prev) => {
      const base = data.resetWindow
        ? (prev ?? []).filter((e) => e.offset === undefined)
        : (prev ?? []);
      // 增量返回空 = 游标之后没有新内容：原样保留现有条目
      if (data.page.length === 0) return data.resetWindow ? base : (prev ?? []);
      return mergeTimelineEntries(base, data.page);
    });
    setError(null);
  }, [newestQuery.data]);
  useEffect(() => {
    if (!newestQuery.error) return;
    fail(newestQuery.error);
    setEntries((prev) => prev ?? []);
  }, [newestQuery.error, fail]);
  useEffect(() => {
    if (messagesError) fail(messagesError);
  }, [messagesError, fail]);
  useEffect(() => {
    if (messages) setError(null);
  }, [messages]);
  useEffect(() => {
    const data = narrationQuery.data;
    const segs = data?.narration;
    if (!data || !segs) return;
    const cur = narrationCursorRef.current;
    const first = cur.sessionId !== sessionId;
    const generationChanged =
      !first && cur.generation !== null && data.generation !== null && cur.generation !== data.generation;
    const reset = data.reset || first || generationChanged || narrationResetRef.current;
    narrationResetRef.current = false;
    if (reset) {
      mergeNarration(segs, true);
      narrationCursorRef.current = {
        sessionId,
        generation: data.generation,
        beforeSeq: data.hasMore ? data.nextBeforeSeq : null,
      };
    } else {
      mergeNarration(segs, false);
    }
  }, [narrationQuery.data, mergeNarration, sessionId]);

  useEffect(() => {
    const sig = JSON.stringify(aux.rewinds ?? []);
    const prev = rewindsSigRef.current;
    if (prev.sessionId !== sessionId) {
      rewindsSigRef.current = { sessionId, sig };
      return;
    }
    if (sig === prev.sig) return;
    rewindsSigRef.current = { sessionId, sig };
    narrationResetRef.current = true;
    void queryClient.invalidateQueries({ queryKey: convKeys.narration(sessionId), exact: true });
  }, [aux.rewinds, queryClient, sessionId]);
  // 揭幕闸：缓存读完结案 + 补齐落定（成功或失败）+ 派生面（旁白/回退/计划/提问
  // 前说明；widget 晚到不挡揭幕）与 live 历史首次落位后连等两帧 rAF；实际揭蒙版
  // 还要等 ConvThreadView 的行门落定（气泡已激活渲染）。
  // 只依赖布尔闸：流式期间 entries 持续变化，若把 entries 放进依赖，每次增量都会
  // 取消并重排双 rAF，高频率事件下蒙版永远等不到连续两帧。revealedFor 按会话记账：
  // 切会话后旧会话的 rAF 落定不会顶掉新会话。
  const revealGate =
    cacheSettled &&
    catchupSettled &&
    liveSettled &&
    narrationQuery.ready &&
    aux.settled;
  useEffect(() => {
    if (!revealGate || renderReady) return;
    let id2 = 0;
    const id1 = requestAnimationFrame(() => {
      id2 = requestAnimationFrame(() => setRevealedFor(sessionId));
    });
    return () => {
      cancelAnimationFrame(id1);
      cancelAnimationFrame(id2);
    };
  }, [revealGate, renderReady, sessionId]);

  // 作答落定即回显：作答不发 UPS、PostToolUse 也没有自己的对话帧（Stop 要等
  // 整轮跑完）——待答面从有到无（作答送达或被摘）就补一拍，用户答完立刻能看到
  // 自己答了什么（对齐 TUI 的「User answered …」回显）。
  const wasAnswerPending = useRef(false);
  useEffect(() => {
    if (answerPending) {
      wasAnswerPending.current = true;
      return;
    }
    if (wasAnswerPending.current) {
      wasAnswerPending.current = false;
      void queryClient.invalidateQueries({ queryKey: convKeys.newest(sessionId) });
    }
  }, [answerPending, queryClient, sessionId]);

  // 回前台补拍（2026-11-27 实测）：弹出窗后台时浏览器节流定时器/SSE 心跳判活，
  // 静默掐流后帧不到、防抖不跑，队列行停在旧状态（切回主窗正常——主窗流活着）。
  // visibilitychange 回前台时补一轮对话与消息行，与失活窗内落下的状态对齐。
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      void queryClient.invalidateQueries({ queryKey: convKeys.messages(sessionId), exact: true });
      void queryClient.invalidateQueries({ queryKey: convKeys.newest(sessionId) });
      void queryClient.invalidateQueries({ queryKey: convKeys.narration(sessionId), exact: true });
      void queryClient.invalidateQueries({ queryKey: convKeys.recap(sessionId), exact: true });
      reportRead(tailEventRef.current);
      void syncLive();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [queryClient, reportRead, sessionId, syncLive]);

  // SSE 断→通补拍：daemon 热重启窗口（tsx watch 数秒）里 EventSource 自带重连，
  // 但 connected 未翻转时订阅者收不到「恢复」——sse.ts 在每次 onopen（含重连）
  // 都广播一次后，这里在恢复沿补拍旁白与对话（快速重启后旁白首拉失败的那条
  // 自愈路，与失败重试互补）。查询自带在途去重，抖动期不叠发。
  useEffect(
    () =>
      subscribeSseConnection(() => {
        if (!sseConnected()) return;
        void queryClient.invalidateQueries({ queryKey: convKeys.narration(sessionId), exact: true });
        void queryClient.invalidateQueries({ queryKey: convKeys.recap(sessionId), exact: true });
        // 首屏页首拉若撞上 daemon 重启窗口失败（retry:false），重连沿补拉自愈——
        // 否则空闲会话没有新帧触发重拉，entries 恒空、蒙版一直不揭。
        void queryClient.invalidateQueries({ queryKey: convKeys.newest(sessionId) });
        // 重连沿对账滚动带素材：断流期间的 event.ingested 帧可能漏（素材窗口现
        // 在靠帧直写增量维护），拉一页全量对齐——装饰面，一拍即回。
        void refreshLive();
        void syncLive();
      }),
    [queryClient, refreshLive, sessionId, syncLive],
  );

  // SSE：对话帧（开/闭轮、压缩收尾、回执）**即到即拉**——回合中每条工具事件帧
  // 都走 event.ingested，若与对话路共用一把被它们重置的防抖计时器，气泡的刷新要
  // 等到整轮跑完的安静窗（「已执行的用户气泡等下一条系统气泡才转正常」的根因）。
  // 对话帧本身稀疏（每轮几条），不需要防抖；在飞闸 + 脏标记尾随合并同拍连到的
  // 两帧（UPS 的 event.ingested 与紧随的 message.acknowledged）。工具事件帧只喂
  // 生成中滚动带（装饰面，延迟无谓）；message.*/question.pending 仍走防抖合并突发。
  useEffect(() => {
    let timer: number | null = null;
    let convBusy = false;
    let convDirty = false;
    let wantMessages = false;
    let wantLive = false;
    let wantPlan = false;
    let wantPreQ = false;
    // 对话五路（气泡页/命令回显/widgets/rewind/旁白）一拍拉齐：在飞时不重置任何
    // 东西、只记脏——飞完那一拍再补一拍（尾随），同拍连帧不丢也不叠发。busy 落
    // 位后再查一次脏：脏标记与 busy 翻转之间落进来的帧只记了脏，不补这一查就丢拍。
    const loadConvNow = (): void => {
      if (convBusy) {
        convDirty = true;
        return;
      }
      convBusy = true;
      void (async () => {
        for (;;) {
          convDirty = false;
          await Promise.all([
            queryClient.invalidateQueries({ queryKey: convKeys.newest(sessionId) }),
            queryClient.invalidateQueries({ queryKey: convKeys.widgets(sessionId), exact: true }),
            queryClient.invalidateQueries({ queryKey: convKeys.rewinds(sessionId), exact: true }),
          ]);
          // 轮边界无条件补采（兜底压缩换文件等游标作废的场景）；轮中间的增量
          // 已由 narration.updated 帧推送（见下方订阅），不再节流重拉。
          void queryClient.invalidateQueries({ queryKey: convKeys.narration(sessionId), exact: true });
          void queryClient.invalidateQueries({ queryKey: convKeys.recap(sessionId), exact: true });
          if (!convDirty) break;
        }
        convBusy = false;
        if (convDirty) loadConvNow();
      })();
    };
    const schedule = (): void => {
      if (timer !== null) window.clearTimeout(timer);
      // 防抖窗内的事件只累加、不互相覆盖（want* 各自累积，尾沿一拍全发）。
      timer = window.setTimeout(() => {
        timer = null;
        const messages = wantMessages;
        const live = wantLive;
        const planWanted = wantPlan;
        const preQWanted = wantPreQ;
        wantMessages = wantLive = wantPlan = wantPreQ = false;
        if (messages) void queryClient.invalidateQueries({ queryKey: convKeys.messages(sessionId), exact: true });
        if (live) {
          void refreshLive();
          void syncLive();
        }
        if (planWanted) void queryClient.invalidateQueries({ queryKey: convKeys.plan(sessionId), exact: true });
        if (preQWanted) void queryClient.invalidateQueries({ queryKey: convKeys.preQuestion(sessionId), exact: true });
      }, 500);
    };
    const onHook = (f: HookFrame): void => {
      if (f.sessionId !== sessionId) return;
      const ingested = f.kind === 'event.ingested';
      if (!ingested && !f.kind?.startsWith('message.') && f.kind !== 'question.pending') return;
      if (ingested) {
        if (f.eventId !== undefined && f.eventType && f.livePayload) {
          // 滚动带数据进帧：当场并进素材窗（capFields 裁过的入库原文，直接出摘要），
          // 免回查 GET——回查降为轮边界与重连沿的对账。
          const row = absorbLive(f.eventId, f.eventType, f.livePayload, f.at, f.toolPreview);
          const live = liveEntriesOf([row]);
          if (live.length > 0) setEntries((prev) => insertLiveEntries(prev ?? [], live));
        } else {
          // 无素材帧（帧早于服务端升级 / 未带 payload 的事件型）：按旧路回查。
          wantLive = true;
        }
        if (
          f.eventType === lifecycle.open ||
          lifecycle.close.includes(f.eventType ?? '') ||
          // 压缩收尾笔（claude = SessionStart[source=compact]）落成一条分隔气泡：
          // 它不是 open/close，不认它就要刷新页面才看得到压缩发生过。
          isCompactionEnd(compaction, f.eventType ?? '', f.rawSource)
        ) {
          loadConvNow();
          // 轮边界开新账：旧轮素材清掉，等本轮事件帧重新喂（liveAnchor 也翻新了）。
          resetLive();
        }
        schedule();
      } else if (f.kind === 'question.pending') {
        // 计划待批阅也走问答那条路（问句/选项归 harness，这边不认工具名）
        wantPlan = true;
        wantPreQ = true;
        schedule();
      } else {
        // 回执帧带上了它命中的开轮事件：先把这一行就地标成已被该事件认领
        // （attachDeliveries 立刻按 ackedEventId 精确归位），对话页即拉——
        // 「队列行退场」与「气泡出现」成为同一拍的两半，中间不空窗。
        if (f.kind === 'message.acknowledged' && f.eventId !== undefined && f.messageId) {
          const { messageId, eventId } = f;
          // 回执 = 已送达，「已暂停 / 疑似未送达」的标记随之作废（重拉回来之前
          // 也别让气泡顶着它们）。
          setMessages((prev) =>
            (prev ?? []).map((m) =>
              m.id === messageId ? { ...m, acked: true, ackedEventId: eventId, stalled: false, stale: false } : m,
            ),
          );
          loadConvNow();
        }
        wantMessages = true;
        schedule();
      }
    };
    const off = subscribeHook(onHook);
    return () => {
      off();
      if (timer !== null) window.clearTimeout(timer);
    };
  }, [absorbLive, compaction, harness, lifecycle, queryClient, refreshLive, resetLive, sessionId, setEntries, setMessages, syncLive]);

  // 旁白增量帧：daemon 的监视器从转录新字节里认出新段即推过来，按稳定键并进
  // entries（亚秒进场，不重拉不轮询；同键覆盖 = 同一段，帧先到、全量拉后到
  // 也不会摆出重复段）。
  useEffect(() => {
    const off = subscribeHook((f) => {
      if (f.kind !== 'narration.updated' || f.sessionId !== sessionId) return;
      const segs = f.segs;
      if (!segs?.length) return;
      mergeNarration(segs, false);
    }, ['narration.updated']);
    return off;
  }, [mergeNarration, sessionId]);

  useEffect(() => {
    const off = subscribeHook((f) => {
      if (f.kind !== 'recap.updated' || f.sessionId !== sessionId || !f.recap) return;
      queryClient.setQueryData(convKeys.recap(sessionId), f.recap);
    }, ['recap.updated']);
    return off;
  }, [queryClient, sessionId]);

  // 档位快照帧（`/effort` 在 hook 域零事件，SSE 开闭轮那两条路全不通）：本会话的
  // 档位变了 = 转录里落了新的命令执行行——补一拍统一时间线，让 /effort 行 + stdout 出现。
  const lastEffort = useRef<string | null>(null);
  useEffect(() => {
    return subscribePush<{ efforts?: Record<string, string> }>('sessionEffort', (p) => {
      const effort = p.efforts?.[sessionId] ?? null;
      if (effort === lastEffort.current) return;
      lastEffort.current = effort;
      void queryClient.invalidateQueries({ queryKey: convKeys.newest(sessionId) });
    });
  }, [queryClient, sessionId]);

  /** 人工投递才进对话：编排域的注入/无头消息不是用户说的话。 */
  const manualDeliveries = useMemo(
    () => (messages ?? []).filter((m) => m.mode === 'prompt'),
    [messages],
  );
  /** 统一时间窗口下界：已加载时间线条目的最早时刻；窗口外的旁白/live/计划/
   *  提问前说明先不露头，随上翻扩窗自然出现，避免历史中间留孤岛。 */
  const windowFromMs = useMemo(() => timelineWindowStart(entries ?? []), [entries]);
  const orderedEntries = useMemo(
    () => clipEntriesToWindow(chronologicalEntries(entries ?? []), windowFromMs),
    [entries, windowFromMs],
  );
  const windowedPlan = useMemo(
    () => (aux.plan && inTimelineWindow(aux.plan.at, windowFromMs) ? aux.plan : null),
    [aux.plan, windowFromMs],
  );
  const windowedPreQuestion = useMemo(
    () => (aux.preQuestion && inTimelineWindow(aux.preQuestion.at, windowFromMs) ? aux.preQuestion : null),
    [aux.preQuestion, windowFromMs],
  );
  const { thread, outbox } = useMemo(
    () =>
      attachDeliveries(
        withWidgets(
          withRewinds(
            withPlan(
              promoteNarration(withPreQuestion(orderedEntries, windowedPreQuestion)),
              windowedPlan,
            ),
            aux.rewinds,
          ),
          aux.widgets,
        ),
        manualDeliveries,
      ),
    [
      aux.rewinds,
      aux.widgets,
      windowedPlan,
      windowedPreQuestion,
      orderedEntries,
      manualDeliveries,
    ],
  );
  /** 最新那条回复（计划也算一条）：缺省只展开它，更早的回复在气泡里收成三行。 */
  const newestAssistantKey = useMemo(() => {
    for (let i = thread.length - 1; i >= 0; i--) {
      const e = thread[i]!;
      // 过程输出不算「最新回复」：它缺省收纳在叠层里（展开态禁滑动，自动展开
      // 会把牌堆卡死），「缺省展开最新那条」只认真正的收尾总结。
      if (e.role === 'assistant' && e.narration !== true) return e.key;
    }
    return null;
  }, [thread]);
  /** 最新那条发送气泡：与回复同规——缺省只展开它，更早的收成三行。 */
  const newestUserKey = useMemo(() => {
    for (let i = thread.length - 1; i >= 0; i--) {
      const e = thread[i]!;
      if (e.role === 'user') return e.key;
    }
    return null;
  }, [thread]);
  /** 队尾那条**还没送出去的**（排队中 / 失败 / 超时）——只有它能出队回输入框改。
   *  已发出的不取回：它已经在会话那边了，放回输入框再发一遍就是重复发送
   *  （暂停闸成因行同理——那条能删能重发，但不给「改完再发」）。 */
  const newestQueuedId = [...outbox]
    .reverse()
    .find((m) => m.status !== 'delivered' && m.status !== 'delivering' && removableOf(m))?.id;
  /** 暂停闸成因行的清除倒计时走针：有带时刻的行才起 1s（纯展示，不拉数据）。 */
  const [now, setNow] = useState(() => Date.now());
  const clearDeadline = outbox.some((m) => m.stalled === true && m.releaseAt != null);
  useEffect(() => {
    if (!clearDeadline) return;
    setNow(Date.now());
    const timer = window.setInterval(() => setNow(Date.now()), 1_000);
    return () => window.clearInterval(timer);
  }, [clearDeadline]);

  const status = sessionStatus;
  /** 尾上的在途提示：压缩中（状态总线同一判据；压缩与尾条是谁无关，照挂）显
   *  「压缩会话中…」，否则会话正在跑这一轮（含 5min 静默兜底）而尾条仍是用户
   *  那条 → 回复还在路上，显「生成中…」；中断态压在这两者之上（ESC 打断后宿主
   *  多不发 Stop，回合口子还开着，不先判它就会一直卡在「生成中…」）。
   *  压缩收尾那枚分隔也算「还没回话」：自动压缩常发生在一轮中间，收尾笔一落
   *  尾条就从 user 变成 compaction，不认它这一轮会一直不显「生成中…」。 */
  const compacting = status === 'compacting';
  const interrupted = status === 'interrupted';
  // 尾条是过程输出（narration）≠ 已回话：那是一轮中间的旁白，收尾总结还没来，
  // 「生成中…」必须照挂（否则流式期间状态条消失，用户以为卡住了）。
  const tail = thread[thread.length - 1];
  const generating =
    isGenerating(status, tail?.role) ||
    (status === 'running' && isNarrating(tail));
  /** 这一轮是失败收尾（API 报错）→ 尾上显那条错，压过「生成中…」与压缩态。 */
  const failed = interrupted ? null : failedTail(thread, outbox.length > 0);
  /** 滚动带只认**本轮**的事（晚到事件里混着上一轮的尾巴，同一份素材还要跨轮）：
   *  锚 = 最后一条用户条目的那个开轮事件，只取它之后；从新往旧找第一条有正文的
   *  （SessionStart 这类没有正文，不能让它把上一句顶成空白）。UserPromptSubmit
   *  不进滚动带——prompt 全文已是气泡内容，状态条再滚一遍是重复（task-notification
   *  例外：它是子代理返回通知，不是用户说的话）。 */
  const liveAnchor = useMemo(
    () =>
      [...thread]
        .reverse()
        .find((e) => e.role === 'user' && e.eventId !== undefined)?.eventId ?? 0,
    [thread],
  );
  /** 滚动带当前那条事件（状态条展开的明细对象），liveText 即它的摘要。 */
  const liveEvent = useMemo(() => {
    for (let i = liveEvents.length - 1; i >= 0; i--) {
      const e = liveEvents[i]!;
      if (e.id <= liveAnchor) break;
      if (e.eventType === 'UserPromptSubmit' && !taskNotificationOf(e)) continue;
      if (summarizeEvent(e).trim()) return e;
    }
    return null;
  }, [liveEvents, liveAnchor]);
  const liveText = liveEvent ? summarizeEvent(liveEvent).trim() : null;
  /** 尾部签名 = 尾条 + 队列尾行 + 在途尾行：「生成中…」那行一出现也是尾部进了新内容，
   *  只认尾条键会让刚发送时气泡滚到了底、提示行却留在视口外（下次打开才对）；刚发出的
   *  消息先以队列气泡露面，那一行也是尾部。live 事件条目也在 thread 里，tail 随它走。 */
  const queueSig = outbox.map((m) => `${m.id}:${m.status}${m.stalled === true ? '!' : ''}`).join(',');
  const tailSig = `${tail?.key ?? ''}|${queueSig}|${generating ? 'g' : ''}${interrupted ? 'i' : ''}${
    answerPending ? 'a' : ''
  }`;

  const loadEarlierRef = useRef<() => Promise<void>>(async () => {});
  const scroll = useConvScroll({
    sessionId,
    minimized,
    entries,
    tailSig,
    thread,
    pullEnabled: entries !== null && !headDone && !loadingEarlier,
    onPullFire: () => void loadEarlierRef.current(),
  });
  const { capturePageAnchor } = scroll;

  /** 向上翻页：游标 = 手上最旧统一 offset（由服务端 `/conversation` 分配，客户端只原样
   *  透传）；分页按真实对话条目凑页，过滤态按命中数凑页。 */
  const loadEarlier = useCallback(async (): Promise<void> => {
    const oldestOffset = oldestTimelineOffset(entries ?? []);
    if (oldestOffset === undefined || loadingEarlierRef.current || headDone) return;
    loadingEarlierRef.current = true;
    setLoadingEarlier(true);
    const activeFilter = filterRef.current;
    const activeText = textFilterRef.current;
    try {
      const liveCursor = oldestLiveEventId(entries ?? []) ?? oldestConversationEventId(entries ?? []);
      const narCursor = narrationCursorRef.current;
      const narrationPromise =
        narCursor.sessionId === sessionId && narCursor.beforeSeq !== null
          ? api.sessionNarrationPage(
              sessionId,
              {
                limit: NARRATION_PAGE,
                beforeSeq: narCursor.beforeSeq,
                ...(narCursor.generation !== null ? { generation: narCursor.generation } : {}),
              },
            )
          : Promise.resolve(null);
      const [page, liveRows, narrationPage] = await Promise.all([
        fetchConversationBackward({
          sessionId,
          descriptor,
          before: oldestOffset,
          filter: activeFilter,
          text: activeText,
          minEntries: activeFilter === 'all' && activeText.trim() === '' ? CONV_PAGE : CONV_FILTER_MIN_VISIBLE,
          maxBatches: CONV_MAX_BATCHES,
        }),
        liveCursor !== undefined
          ? api.listSessionHooks(projectId, sessionId, LIVE_PAGE, liveCursor, LIVE_EVENT_TYPES)
          : Promise.resolve([] as HookEventRow[]),
        narrationPromise,
      ]);
      liveMoreRef.current = liveRows.length >= LIVE_PAGE;
      setHeadDone(page.headDone && !liveMoreRef.current);
      const older = page.entries;
      const olderLive = liveEntriesOf(liveRows);
      const olderNarration = narrationPage?.narration ?? null;
      if (older.length > 0 || olderLive.length > 0 || (olderNarration && olderNarration.length > 0)) {
        // 视口锚：翻页那拍视口顶压着的那条气泡（含它到容器顶的偏移）。插入历史后
        // 按锚恢复原位（见 pageAnchor 的 layout effect），异步撑高期间反复重放。
        capturePageAnchor();
        // 按 key 去重并按统一时刻归位：翻页与 SSE 增量竞态时同一条目会两路各到一份。
        setEntries((prev) => {
          let base = prev ?? [];
          const seen = new Set(base.map((e) => e.key));
          const fresh = stampArrived(older).filter((e) => !seen.has(e.key));
          if (fresh.length > 0) base = mergeTimelineEntries(fresh, base);
          if (olderNarration && olderNarration.length > 0) {
            base = narrationPage?.reset
              ? reconcileNarrationSegs(base, olderNarration)
              : insertNarrationSegs(base, olderNarration);
          }
          return olderLive.length > 0 ? insertLiveEntries(base, olderLive) : base;
        });
      }
      if (narrationPage) {
        narrationCursorRef.current = {
          sessionId,
          generation: narrationPage.generation,
          beforeSeq: narrationPage.hasMore ? narrationPage.nextBeforeSeq : null,
        };
      }
    } catch (e) {
      fail(e);
    } finally {
      loadingEarlierRef.current = false;
      setLoadingEarlier(false);
    }
  }, [
    capturePageAnchor,
    descriptor,
    entries,
    fail,
    headDone,
    projectId,
    sessionId,
  ]);
  loadEarlierRef.current = loadEarlier;

  // 缓存写盘：entries 每拍立即落盘（写侧脏块签名只重写变化的块，单拍成本
  // 压在尾部一块；无节流也无卸载补写——每拍已在盘上，刷新/崩溃不依赖浏览器
  // 善举）。写数据层 entries 本体——旁白条目（narration: true）与事件条目
  // 同列表同窗落盘，读回来直接出画（缓存只有这一份数据——2026-12-03 用户
  // 裁决；pipe/升格本来就不在数据层，拼装派生不进缓存）。
  useEffect(() => {
    if (!entries || entries.length === 0) return;
    writeConvCache(sessionId, entries);
  }, [entries, sessionId]);
  // 标记已读：对话 entries 尾部最大 eventId 推进时上报服务端（跨终端共享的已读位置）
  useEffect(() => {
    if (!entries || entries.length === 0) {
      tailEventRef.current = 0;
      return;
    }
    let tail = 0;
    for (const e of entries) if (e.eventId !== undefined && e.eventId > tail) tail = e.eventId;
    tailEventRef.current = tail;
    reportRead(tail);
  }, [entries, reportRead]);

  const visible = useMemo(
    () => filterThread(thread, filter, textFilter),
    [thread, filter, textFilter],
  );
  /** 过滤态首屏自动补页：角色过滤每种只自动补一次；文字筛选（可能命中旧历史）持续
   *  补到凑够一屏或翻到头，避免自动填充后当前页完全看不到匹配。 */
  useEffect(() => {
    if (!renderReady || headDone || loadingEarlier || error) return;
    if (visible.length >= CONV_FILTER_MIN_VISIBLE) return;
    const textActive = debouncedTextFilter.trim() !== '';
    if (textActive) {
      void loadEarlierRef.current();
      return;
    }
    if (filter === 'all') return;
    const key = `${sessionId}:${filter}`;
    if (filterBackfillRef.current === key) return;
    filterBackfillRef.current = key;
    void loadEarlierRef.current();
  }, [renderReady, filter, headDone, loadingEarlier, error, visible.length, sessionId, debouncedTextFilter]);
  const currentRecap = useMemo(
    () => (entries === null ? null : currentRecapOf(recapQuery.data ?? null, entries)),
    [entries, recapQuery.data],
  );
  const reloadConversation = useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: convKeys.newest(sessionId) });
  }, [queryClient, sessionId]);
  const reloadRewinds = useCallback(async (): Promise<void> => {
    await queryClient.invalidateQueries({ queryKey: convKeys.rewinds(sessionId), exact: true });
    await queryClient.invalidateQueries({ queryKey: convKeys.recap(sessionId), exact: true });
  }, [queryClient, sessionId]);

  return {
    status,
    filter, setFilter,
    textFilter, setTextFilter,
    entries, setEntries, cacheReady: renderReady, headDone, loadingEarlier, loadEarlier,
    thread, outbox, visible, newestAssistantKey, newestUserKey, newestQueuedId, now,
    error, setError,
    widgets: aux.widgets,
    recap: currentRecap,
    threadRef: scroll.threadRef, contentRef: scroll.contentRef,
    stick: scroll.stick, atBottom: scroll.atBottom, lastScroll: scroll.lastScroll,
    lastAnchor: scroll.lastAnchor, restoreAnchor: scroll.restoreAnchor, anchorAtTop: scroll.anchorAtTop,
    windowAnchorKey: scroll.restoreAnchorKey ?? scroll.pageAnchorKey,
    userScrolled: scroll.userScrolled, touching: scroll.touching,
    cancelScrollRestore: scroll.cancelScrollRestore,
    compacting, interrupted, generating, failed, liveText, liveEvent,
    pull: scroll.pull,
    refreshMessages,
    setMessages,
    /** 回退跑完后手动补拍：回退不改事件账，SSE 那一套不会自己触发重拉。 */
    reload: { conversation: reloadConversation, rewinds: reloadRewinds },
  };
}
