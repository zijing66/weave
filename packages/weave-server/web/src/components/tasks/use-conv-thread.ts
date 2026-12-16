import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import type { HarnessLifecycle } from '@weavecode/core/harness';
import {
  api,
  type CommandExecutionRow,
  type HookEventRow,
  type SessionMessageRow,
  type SessionPlan,
  type SessionWidgets,
} from '@/lib/api';
import { summarizeEvent, taskNotificationOf } from '@/lib/hook-payload';
import { usePullLoad } from '@/lib/pull-load';
import { anchorScrollTop, supportsNativeScrollAnchoring } from '@/lib/conv-scroll';
import { subscribeHook, subscribePush, subscribeSseConnection, sseConnected, type HookFrame } from '@/lib/sse';
import { HARNESS_COMPACTION, isCompactionEnd } from './lifecycle';
import type { SessionStatus } from './session-status';
import {
  attachDeliveries,
  conversationOf,
  filterThread,
  isGenerating,
  isNarrating,
  failedTail,
  insertNarrationSegs,
  mergeNewestPage,
  promoteNarration,
  reconcileNarrationSegs,
  removableOf,
  withCommands,
  withLocalOptimistic,
  withPlan,
  withPreQuestion,
  withAnswers,
  withRewinds,
  withWidgets,
  readConvCache,
  writeConvCache,
  stampArrived,
  type ConvEntry,
  type ConvFilter,
  type NarrationSeg,
} from './conv-model';
/** 一页对话条目（默认首屏窗口 = 最新这一页；向上翻页同宽）。 */
const CONV_PAGE = 10;
/** 首屏窗口按**渲染单元**计（连续过程输出整叠算 1 条，用户裁决）：页尾若落在
 *  叠层中间，最多再补拉这么多页凑单元数（防超长叠层把首屏拉爆）。 */
const CONV_UNIT_TOPUP = 4;

/** 生成中那一行的素材窗口：取最近多少条事件（展示只挑最新那条有内容的）。 */
const LIVE_FETCH = 40;

/**
 * 对话数据域：翻页加载（最新一页 + 向上取更早）、SSE 增量（三路共用一次防抖）、
 * 投递行认领（thread/outbox）、生成中滚动带、贴底跟随与拉动加载。
 * 数据形状与刷新节奏都在这里定，SessionMessages 只消费。
 */
export function useConvThread(deps: {
  sessionId: string;
  projectId: number;
  lifecycle: HarnessLifecycle;
  harness: string;
  /** 本会话的派生状态（调用方从对应域取：嵌入态=状态总线，pane=会话域）——
   *  hook 不再依赖全局 store，数据源由调用方定。 */
  sessionStatus?: SessionStatus;
  /** 会话被阻塞问答挂起：尾部签名要带上它（那行也是「尾部进了新内容」）。 */
  answerPending: boolean;
  /** 挂起中不贴底（藏起来的扇子不抢滚动）。 */
  minimized: boolean;
}) {
  const { sessionId, projectId, lifecycle, harness, sessionStatus, answerPending, minimized } = deps;

  const fail = useCallback((e: unknown): void => {
    setError(e instanceof Error ? e.message : String(e));
  }, []);

  /** 对话事件类型（开轮 + 闭轮 + 压缩收尾笔）：闭轮表为空的 harness 没有对话面可取。 */
  const convTypes = useMemo(
    () =>
      [lifecycle.open, ...lifecycle.close, (HARNESS_COMPACTION as Record<string, { end: string | null }>)[harness]?.end ?? ''].filter(
        Boolean,
      ),
    [harness, lifecycle],
  );

  // 首屏先给缓存（有就即时出画），loadNewest 那一页回来按 eventId 对账。
  // 缓存走 IndexedDB 异步读：首拍 null（加载中），读到即并入（不盖掉 SSE 已到的）。
  // 旁白段住在这同一份列表里（narration: true 条目），缓存只有一份数据。
  const [entries, setEntries] = useState<ConvEntry[] | null>(null);
  // 蒙版揭走 = 首屏气泡源到齐并画完：缓存读完结案 + 旁白首次落位 + entries 首次
  // 落位（缓存读到或无缓存时网络页到）后连等两帧 rAF——第一帧 commit、第二帧
  // paint。旁白（过程输出气泡）的对账接口与缓存是两条路：缓存里没有（24h 窗外
  // /写盘前清过）时旁白比缓存晚到，不等它蒙版揭走后叠层才插进流中部（2026-12-04
  // 用户实测）。之后的实时增量（SSE/轮边界补采）不进揭幕判据，到货照常渲染。
  const [renderReady, setRenderReady] = useState(false);
  const [cacheSettled, setCacheSettled] = useState(false);
  const [narrationReady, setNarrationReady] = useState(false);
  useEffect(() => {
    let alive = true;
    setEntries(null);
    setRenderReady(false);
    setCacheSettled(false);
    setNarrationReady(false);
    void readConvCache(sessionId).then((cached) => {
      if (!alive) return;
      if (cached) {
        setEntries((prev) => {
          if (prev && prev.length > 0) {
            // 已有 SSE 落地（缓存读到时页面已跑了一拍）：按 key 并入，缓存只补旧
            const seen = new Set(prev.map((e) => e.key));
            return [...cached.filter((e) => !seen.has(e.key)), ...prev];
          }
          return cached;
        });
      }
      setCacheSettled(true);
    });
    return () => {
      alive = false;
    };
  }, [sessionId]);
  /** 更早的那头翻到底了（事件保留期的起点）。 */
  const [headDone, setHeadDone] = useState(false);
  const [loadingEarlier, setLoadingEarlier] = useState(false);
  const [messages, setMessages] = useState<SessionMessageRow[] | null>(null);
  /** 生成中滚动带的素材（会话最近几十条事件；展示时只认本轮，见 liveItems）。 */
  const [liveEvents, setLiveEvents] = useState<HookEventRow[]>([]);
  /** 计划模式最近交出的那份计划（没进计划模式 / 正文取不到 = null，不摆气泡）。 */
  const [plan, setPlan] = useState<SessionPlan | null>(null);
  /** 阻塞提问前模型写下的说明（转录里认的；没在提问 / 没写字 = null）。 */
  const [preQuestion, setPreQuestion] = useState<{ at: string; text: string } | null>(null);
  /** 作答回显（落定笔里解析的；没答过 / 无该面 = null，不摆）。 */
  const [answers, setAnswers] = useState<ReadonlyArray<{ at: string; question: string; answer: string }> | null>(null);
  /** 旁白：转录补采的中间 assistant 输出——并进 entries（narration 条目），
   *  这里只留全量对账的合并入口（SSE 增量与缓存同走 entries）。
   *  增量帧微节流：流式期间 daemon 每认出一段就推一帧，每帧全量重建 entries
   *  + 整条派生链 + 全量 re-render（事件帧有 500ms 防抖、旁白帧没有——手机
   *  流式掉帧的首要出处）。窗内 segs 累加，一拍并入。 */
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
  /** 回退锚点（宿主 rewind 在转录里留的；无该面 / 读不到 = null，不标）。 */
  const [rewinds, setRewinds] = useState<ReadonlyArray<{ at: string; boundaryAt: string | null }> | null>(null);
  /** 内建命令的执行回显（转录里认出来的；null = 这个 harness 不记）。 */
  const [executions, setExecutions] = useState<CommandExecutionRow[] | null>(null);
  /** MCP App widget：载体调用 + 绑定（supported=false / 绑定不出 = 不摆）。 */
  const [widgets, setWidgets] = useState<SessionWidgets | null>(null);
  const [error, setError] = useState<string | null>(null);
  /** 历史过滤：全部 / 我 / 宿主回复 / 其他会话投递（只改显示，不动翻页游标与勾选）。 */
  const [filter, setFilter] = useState<ConvFilter>('all');

  // 揭幕闸：缓存读完结案 + 旁白首次落位 + entries 首次落位，三闸齐才开始连等
  // 两帧 rAF 揭蒙版。
  useEffect(() => {
    if (entries === null || !cacheSettled || !narrationReady || renderReady) return;
    let id2 = 0;
    const id1 = requestAnimationFrame(() => {
      id2 = requestAnimationFrame(() => setRenderReady(true));
    });
    return () => {
      cancelAnimationFrame(id1);
      cancelAnimationFrame(id2);
    };
  }, [entries, cacheSettled, narrationReady, renderReady]);

  /** 最新一页：与手上这批重叠就续接（保留翻过的旧页），不重叠整批换成新页
   *  ——宁可重翻，也不留一段看不见的空档。首屏窗口按渲染单元计：页尾落在
   *  叠层中间就再往前补拉，直到凑满 CONV_PAGE 个单元（或到头/补拉次数用尽）。 */
  const loadNewest = useCallback(async (): Promise<void> => {
    try {
      if (convTypes.length === 0) {
        setEntries([]);
        setHeadDone(true);
        return;
      }
      const events = await api.listSessionHooks(
        projectId,
        sessionId,
        CONV_PAGE,
        undefined,
        convTypes,
      );
      let page = conversationOf(events, lifecycle, harness);
      let headDone = events.length < CONV_PAGE;
      // 页首是一记闭轮/压缩而页内没有它的配对开轮 = limit 在轮中间截断（那轮的
      // UPS 裁在页外）：往前补拉，直到页首是开轮、到头、或补拉次数用尽。
      // （旧判据看 stackUnitsOf 的 narration 标记——conversationOf 从不设它，恒假，
      // 补拉一次都不跑，首屏窗口恒为最新 10 个事件。）
      const headIsClose = (e: ConvEntry | undefined): boolean =>
        e?.role !== 'user';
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
        );
        if (older.length === 0) {
          headDone = true;
          break;
        }
        page = [...conversationOf(older, lifecycle, harness), ...page];
        headDone = older.length < CONV_PAGE;
      }
      setHeadDone(headDone);
      setEntries((prev) => mergeNewestPage(prev ?? [], page));
      setError(null);
    } catch (e) {
      fail(e);
    }
  }, [convTypes, fail, lifecycle, harness, projectId, sessionId]);

  /** 内建命令的执行回显（转录里认；没有该面的 harness 答 null = 不摆）。 */
  const loadExecutions = useCallback(async (): Promise<void> => {
    try {
      const r = await api.listCommandExecutions(sessionId);
      setExecutions(r.executions);
    } catch {
      setExecutions(null);
    }
  }, [sessionId]);

  /** MCP App widget 载体调用 + 绑定（supported=false / 请求失败 = 不摆）。 */
  const loadWidgets = useCallback(async (): Promise<void> => {
    try {
      setWidgets(await api.sessionWidgets(sessionId));
    } catch {
      setWidgets({ supported: false, calls: null });
    }
  }, [sessionId]);

  /** 在途投递面（消息域管道视图，送达即删的本地队列 + 内存态）。 */
  const refreshMessages = useCallback(async (): Promise<void> => {
    try {
      const rows = await api.listSessionMessages(sessionId);
      // 全量替换要给还没落定的本地乐观行让路（拉起会话最长 15s 服务端还没有它）
      setMessages((prev) => withLocalOptimistic(prev, rows, sessionId));
      setError(null);
    } catch (e) {
      fail(e);
    }
  }, [fail, sessionId]);

  /** 生成中滚动带的素材：最近几十条事件（不分类型，工具调用才是有内容的那批）。
   *  纯装饰面——取不到就退回「生成中…」，不报错也不挡发送。 */
  const loadLive = useCallback(async (): Promise<void> => {
    try {
      setLiveEvents(await api.listSessionHooks(projectId, sessionId, LIVE_FETCH));
    } catch {
      // 装饰面失败静默：下一帧事件还会再来一次
    }
  }, [projectId, sessionId]);

  /** 滚动带素材的帧直写（live band SSE 化）：event.ingested 帧自带裁过的入库
   *  payload，拼成素材行并进窗口——不用回查 GET。按 eventId 幂等（补发重放同帧
   *  不重复），窗口按 LIVE_FETCH 裁头（素材只从新往旧找第一条有内容的）。 */
  const absorbLive = useCallback(
    (eventId: number, eventType: string, payload: string): void => {
      setLiveEvents((prev) => {
        if (prev.some((e) => e.id === eventId)) return prev;
        const row: HookEventRow = {
          id: eventId,
          projectId,
          source: harness,
          eventType,
          sessionId,
          payload,
          createdAt: new Date().toISOString(),
        };
        const next = [...prev, row];
        return next.length > LIVE_FETCH ? next.slice(next.length - LIVE_FETCH) : next;
      });
    },
    [projectId, sessionId, harness],
  );

  /** 计划正文（只读展示面）：取不到就当没有，不挡对话也不报错——多半是这轮没进
   *  计划模式，`plan: null` 才是常态。 */
  const loadPlan = useCallback(async (): Promise<void> => {
    try {
      setPlan(await api.sessionPlan(sessionId));
    } catch {
      setPlan(null);
    }
  }, [sessionId]);

  /** 提问前说明（转录里认的）：取不到就当没有——多半没在提问 / 提问前没写字。 */
  const loadPreQuestion = useCallback(async (): Promise<void> => {
    try {
      setPreQuestion(await api.sessionPreQuestion(sessionId));
    } catch {
      setPreQuestion(null);
    }
  }, [sessionId]);

  /** 作答回显（落定笔里解析的）：取不到就当没有——没答过 / 无该面是常态。 */
  const loadAnswers = useCallback(async (): Promise<void> => {
    try {
      setAnswers(await api.sessionAnswers(sessionId));
    } catch {
      setAnswers(null);
    }
  }, [sessionId]);


  /** 旁白全量对账（转录里认的）：整份重并（摘旧段再插新段）——转录被压缩重写
   *  / 换文件后旧段随 daemon 全量重解析自然退场，append 永不删会留孤儿。读崩
   *  保留旧值。**失败单次重试**（治本）：旁白的触发面只有挂载与轮边界帧——
   *  刷新恰逢 daemon 热重启时首拉失败，此后会话若没有新 hook 事件就永远不再
   *  拉，气泡永久缺失（2026-12-03 用户实测）。本失败段 5s 后补一记（窗口数秒
   *  级；成功即复位，不指数、不无限），与事件侧的三条自愈路对齐。 */
  const narrationBusy = useRef(false);
  const narrationRetried = useRef(false);
  const narrationRetryTimer = useRef<number | null>(null);
  const loadNarration = useCallback(async (): Promise<void> => {
    if (narrationBusy.current) return;
    narrationBusy.current = true;
    try {
      const segs = await api.sessionNarration(sessionId);
      narrationRetried.current = false;
      if (segs) mergeNarration(segs, true);
      setNarrationReady(true); // 首次落位（成功也算）：揭幕闸等它，失败重试同拍置值
    } catch {
      setNarrationReady(true); // 失败也置：蒙版不能等重试（否则 5s 窗口蒙到底）
      if (!narrationRetried.current && narrationRetryTimer.current === null) {
        narrationRetried.current = true;
        narrationRetryTimer.current = window.setTimeout(() => {
          narrationRetryTimer.current = null;
          void loadNarration();
        }, 5_000);
      }
    } finally {
      narrationBusy.current = false;
    }
  }, [mergeNarration, sessionId]);
  useEffect(
    () => () => {
      if (narrationRetryTimer.current !== null) window.clearTimeout(narrationRetryTimer.current);
    },
    [],
  );

  /** 回退锚点（转录里认的）：取不到就当没有——没 rewind 过 / 无该面是常态。 */
  const loadRewinds = useCallback(async (): Promise<void> => {
    try {
      setRewinds(await api.sessionRewinds(sessionId));
    } catch {
      setRewinds(null);
    }
  }, [sessionId]);

  useEffect(() => {
    void loadNewest();
    void refreshMessages();
    void loadPlan();
    void loadPreQuestion();
    void loadAnswers();
    void loadNarration();
    void loadRewinds();
    void loadExecutions();
    void loadWidgets();
  }, [loadAnswers, loadExecutions, loadNewest, loadNarration, loadPlan, loadPreQuestion, loadRewinds, loadWidgets, refreshMessages]);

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
      void loadAnswers();
    }
  }, [answerPending, loadAnswers]);

  // 回前台补拍（2026-11-27 实测）：弹出窗后台时浏览器节流定时器/SSE 心跳判活，
  // 静默掐流后帧不到、防抖不跑，队列行停在旧状态（切回主窗正常——主窗流活着）。
  // visibilitychange 回前台时补一轮对话与消息行，与失活窗内落下的状态对齐。
  useEffect(() => {
    const onVisible = (): void => {
      if (document.visibilityState !== 'visible') return;
      void refreshMessages();
      void loadNewest();
      void loadNarration();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => document.removeEventListener('visibilitychange', onVisible);
  }, [refreshMessages, loadNewest, loadNarration]);

  // SSE 断→通补拍：daemon 热重启窗口（tsx watch 数秒）里 EventSource 自带重连，
  // 但 connected 未翻转时订阅者收不到「恢复」——sse.ts 在每次 onopen（含重连）
  // 都广播一次后，这里在恢复沿补拍旁白与对话（快速重启后旁白首拉失败的那条
  // 自愈路，与失败重试互补）。loadNarration 自带在途闸，抖动期不叠发。
  useEffect(
    () =>
      subscribeSseConnection(() => {
        if (!sseConnected()) return;
        void loadNarration();
        // 重连沿对账滚动带素材：断流期间的 event.ingested 帧可能漏（素材窗口现
        // 在靠帧直写增量维护），拉一页全量对齐——装饰面，一拍即回。
        void loadLive();
      }),
    [loadNarration, loadLive],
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
          await Promise.all([loadNewest(), loadExecutions(), loadWidgets(), loadRewinds()]);
          // 轮边界无条件补采（兜底压缩换文件等游标作废的场景）；轮中间的增量
          // 已由 narration.updated 帧推送（见下方订阅），不再节流重拉。
          void loadNarration();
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
        if (messages) void refreshMessages();
        if (live) void loadLive();
        if (planWanted) void loadPlan();
        if (preQWanted) void loadPreQuestion();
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
          absorbLive(f.eventId, f.eventType, f.livePayload);
        } else {
          // 无素材帧（帧早于服务端升级 / 未带 payload 的事件型）：按旧路回查。
          wantLive = true;
        }
        if (
          f.eventType === lifecycle.open ||
          lifecycle.close.includes(f.eventType ?? '') ||
          // 压缩收尾笔（claude = SessionStart[source=compact]）落成一条分隔气泡：
          // 它不是 open/close，不认它就要刷新页面才看得到压缩发生过。
          isCompactionEnd(harness, f.eventType ?? '', f.rawSource)
        ) {
          loadConvNow();
          // 轮边界开新账：旧轮素材清掉，等本轮事件帧重新喂（liveAnchor 也翻新了）。
          setLiveEvents([]);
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
  }, [absorbLive, lifecycle, loadExecutions, loadLive, loadNarration, loadNewest, loadPlan, loadPreQuestion, loadRewinds, loadWidgets, refreshMessages, sessionId, setMessages]);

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

  // 档位快照帧（`/effort` 在 hook 域零事件，SSE 开闭轮那两条路全不通）：本会话的
  // 档位变了 = 转录里落了新的命令执行行（命令回显读的就是转录）——补一拍
  // command-executions，让 /effort 行 + stdout 出现在对话流里。
  const lastEffort = useRef<string | null>(null);
  useEffect(() => {
    return subscribePush<{ efforts?: Record<string, string> }>('sessionEffort', (p) => {
      const effort = p.efforts?.[sessionId] ?? null;
      if (effort === lastEffort.current) return;
      lastEffort.current = effort;
      void loadExecutions();
    });
  }, [loadExecutions, sessionId]);

  /** 向上翻页：游标 = 手上最旧**有事件 id**那条（旁白/命令/作答回显这些转录补采
   *  条目没有事件、eventId undefined，且常被按时刻插到流的最前面——拿它当游标
   *  翻页就静默失效，历史加载不出来）。 */
  const loadEarlier = useCallback(async (): Promise<void> => {
    const oldest = entries?.find((e) => e.eventId !== undefined)?.eventId;
    if (oldest === undefined || loadingEarlier || headDone) return;
    setLoadingEarlier(true);
    try {
      const events = await api.listSessionHooks(projectId, sessionId, CONV_PAGE, oldest, convTypes);
      setHeadDone(events.length < CONV_PAGE);
      const older = conversationOf(events, lifecycle, harness);
      if (older.length > 0) {
        // 视口锚：翻页那拍视口顶压着的那条气泡（含它到容器顶的偏移）。插入历史后
        // 按锚恢复原位（见 pageAnchor 的 layout effect），异步撑高期间反复重放。
        pageAnchor.current = anchorAtTop();
        anchorTicks.current = 0;
        lastHeight.current = threadRef.current?.scrollHeight ?? 0;
        // 按 key 去重合并：翻页与 SSE 增量竞态时同一条目会两路各到一份，
        // 不去重就是「历史里冒出重复气泡、中间还夹着断档」的观感。
        setEntries((prev) => {
          const seen = new Set((prev ?? []).map((e) => e.key));
          const fresh = stampArrived(older).filter((e) => !seen.has(e.key));
          return fresh.length > 0 ? [...fresh, ...(prev ?? [])] : (prev ?? []);
        });
      }
    } catch (e) {
      fail(e);
    } finally {
      setLoadingEarlier(false);
    }
  }, [
    convTypes,
    entries,
    fail,
    headDone,
    lifecycle,
    harness,
    loadingEarlier,
    projectId,
    sessionId,
  ]);

  /** 向上翻页的视口锚（2026-11-19 用户裁决换掉 scrollHeight 差补偿）：翻页那拍记下
   *  视口顶那条气泡，插入历史后把它滚回原位。旧法按「插入前后 scrollHeight 差」
   *  一把补——补那一拍历史里的长旁白叠层/图片还没撑高，撑高发生在补拍之后就把
   *  视口顶走，中间的气泡被整段跳过（报障：22:57 前后 7 条提问「丢失」）；锚法
   *  在异步内容陆续撑高期间反复重放（撑高→锚又偏了→再滚回去），锚落位且不再
   *  撑高才收手，不设固定拍数。
   *  原生滚动锚定（Chrome/Edge/Firefox）自己会补偿上方高度变化：只做一次绝对
   *  锚位兜底（顶边加载时原生锚定可能被抑制），不进入 rAF 重放；Safari 无原生
   *  锚定，保留重放循环。 */
  const nativeAnchor = useMemo(() => supportsNativeScrollAnchoring(), []);
  const pageAnchor = useRef<{ key: string; offset: number } | null>(null);
  /** 锚重放的计数与收手判定：连续两拍 scrollHeight 不变且锚已落位 = 稳定。 */
  const anchorTicks = useRef(0);
  const lastHeight = useRef(0);
  const anchorRaf = useRef<number | null>(null);
  /** 锚重放的驱动器：rAF 里递增触发上方 layout effect 重跑（entries 不变也要重放）。 */
  const [forceReflowTick, setForceReflowTick] = useState(0);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const clearPageAnchor = useCallback((): void => {
    pageAnchor.current = null;
    anchorTicks.current = 0;
    lastHeight.current = 0;
    if (anchorRaf.current !== null) {
      cancelAnimationFrame(anchorRaf.current);
      anchorRaf.current = null;
    }
  }, []);

  useLayoutEffect(() => {
    const el = threadRef.current;
    const a = pageAnchor.current;
    if (!el || !a) return;
    const node = scrollOf(a.key);
    if (node) {
      el.scrollTop = anchorScrollTop(
        node.getBoundingClientRect().top,
        el.getBoundingClientRect().top,
        el.scrollTop,
        a.offset,
      );
    }
    if (nativeAnchor) {
      clearPageAnchor();
      return;
    }
    // 稳定收手：内容不再撑高（连续两拍同高）就摘账；还在撑（图片/叠层迟渲染）
    // 就下一帧再来——rAF 自排，直到稳定或锚随翻页/新页被覆盖。
    if (el.scrollHeight === lastHeight.current) {
      anchorTicks.current += 1;
    } else {
      anchorTicks.current = 0;
      lastHeight.current = el.scrollHeight;
    }
    if (anchorTicks.current < 2) {
      anchorRaf.current = requestAnimationFrame(() => {
        anchorRaf.current = null;
        if (pageAnchor.current === a) setForceReflowTick((t) => t + 1);
      });
      return;
    }
    clearPageAnchor();
  }, [entries, forceReflowTick, nativeAnchor, clearPageAnchor]);
  useEffect(
    () => () => {
      if (anchorRaf.current !== null) cancelAnimationFrame(anchorRaf.current);
    },
    [],
  );

  /**
   * 会话滚动位置记忆（用户裁决 2026-11-11）：关窗时记下**视口顶那条气泡**的键
   * 与它到容器顶的偏移（按锚恢复，迟渲染/异步内容撑高不破）；下次开窗先滚到
   * 记忆锚（锚在 = 原位，锚被翻页游标裁掉 = 回到贴底——历史还在，只是那一页
   * 没进首屏窗口）。过程输出迟加载把内容插到锚之上/之下都会把视口顶走，锚恢复
   * 在其渲染后重放一拍（见下）。会话级 sessionStorage，与对话缓存同寿。
   */
  const anchorRef = useRef<{ key: string; offset: number } | null>(null);
  /** 滚动时持续记账的锚（SessionMessages onScroll 同拍写）：关窗落盘的数据源。 */
  const lastAnchor = useRef<{ key: string; offset: number } | null>(null);
  const scrollOf = (key: string): HTMLElement | null =>
    threadRef.current?.querySelector(`[data-conv-anchor="${CSS.escape(key)}"]`) ?? null;
  /** 视口顶当前压着哪条气泡（first = 压线者；略过折叠分隔等无锚单元）。 */
  const anchorAtTop = (): { key: string; offset: number } | null => {
    const el = threadRef.current;
    if (!el || el.clientHeight === 0) return null;
    const nodes = el.querySelectorAll<HTMLElement>('[data-conv-anchor]');
    for (const n of nodes) {
      const d = n.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (d >= -4) return { key: n.getAttribute('data-conv-anchor') ?? '', offset: Math.max(0, d) };
    }
    return null;
  };
  /** 用户手势一出现就让手动锚恢复让位（不再抢 scrollTop）。 */
  const restoreCancelled = useRef(false);
  const cancelManualRestore = useCallback((): void => {
    restoreCancelled.current = true;
    clearPageAnchor();
  }, [clearPageAnchor]);
  /** 把锚滚回原位；成功 = true（锚不存在/没有容器 = false）。 */
  const restoreAnchor = (): boolean => {
    const el = threadRef.current;
    const a = anchorRef.current;
    if (!el || !a || el.clientHeight === 0) return false;
    const node = scrollOf(a.key);
    if (!node) return false;
    el.scrollTop = anchorScrollTop(
      node.getBoundingClientRect().top,
      el.getBoundingClientRect().top,
      el.scrollTop,
      a.offset,
    );
    return true;
  };
  // 关窗（卸载 / minimized 翻真）落盘：锚在滚动时持续记账（切走那刻布局盒已拆、
  // 事后 anchorAtTop 读不到），这里只把最后一份写 sessionStorage。
  useEffect(() => {
    if (minimized && lastAnchor.current)
      try {
        sessionStorage.setItem(
          `weave:conv-anchor:${sessionId}`,
          JSON.stringify(lastAnchor.current),
        );
      } catch {
        /* 配额满/隐私模式：内存里还有一份 */
      }
  }, [minimized, sessionId]);
  useEffect(
    () => () => {
      const a = lastAnchor.current;
      if (a)
        try {
          sessionStorage.setItem(`weave:conv-anchor:${sessionId}`, JSON.stringify(a));
        } catch {
          /* 同上 */
        }
    },
    [sessionId],
  );
  // 开窗恢复：entries 首次落位（null → 数组）后 layout 阶段滚到记忆锚；
  // 没有记忆 / 锚不在首屏窗口 = 维持贴底缺省（首屏本来就在最新一页）。
  const restoredRef = useRef(false);
  useEffect(() => {
    if (minimized || entries === null) return;
    if (restoredRef.current) return;
    restoredRef.current = true;
    try {
      const raw = sessionStorage.getItem(`weave:conv-anchor:${sessionId}`);
      if (raw) anchorRef.current = JSON.parse(raw) as { key: string; offset: number } | null;
    } catch {
      anchorRef.current = null;
    }
    // 贴底 effect 同拍先跑（tailSig 首拍会贴底），这里随后覆盖。
    // **stick 在场锚让位**（2026-11-24 用户实测：进长会话锚跳到会话最上方）：
    // 缓存首屏 + 过期锚会把视口按旧位置放走，压过「首次进入按最新气泡定位」
    // （2026-11-15 裁决）。用户没滚过（stick=true）恒贴底；锚只在恢复用户
    // 上翻阅读位（stick=false）时才有发言权。
    requestAnimationFrame(() => {
      if (anchorRef.current && !stick.current && !restoreCancelled.current) restoreAnchor();
    });
  }, [entries, minimized, sessionId]);

  /** 人工投递才进对话：编排域的注入/无头消息不是用户说的话。 */
  const manualDeliveries = useMemo(
    () => (messages ?? []).filter((m) => m.mode === 'prompt'),
    [messages],
  );
  const { thread, outbox } = useMemo(
    () =>
      attachDeliveries(
        withWidgets(
          withCommands(
            withRewinds(withPlan(promoteNarration(withPreQuestion(withAnswers(entries ?? [], answers), preQuestion)), plan), rewinds),
            executions,
          ),
          widgets,
        ),
        manualDeliveries,
      ),
    [answers, entries, executions, manualDeliveries, plan, preQuestion, rewinds, widgets],
  );
  // 过程输出迟加载 / 图片解码把内容撑高：恢复后头几拍里视口被顶走就重放锚原位
  // （限恢复后 3 拍，之后交给用户——不能终身抢滚动）。**stick 在场不重放**：
  // 没滚过就交给贴底跟随——否则缓存对账/旁白补采每一拍都把视口从底部顶回旧锚
  // （2026-11-24 用户实测：进长会话被锚重放拽到会话最上方，另一半成因）。
  const restoredTick = useRef(0);
  useEffect(() => {
    if (minimized || !restoredRef.current) return;
    if (stick.current || restoreCancelled.current) return;
    // 原生锚定自己会跟住恢复后的异步撑高，不需要 3 拍重放
    if (nativeAnchor) return;
    const id = requestAnimationFrame(() => {
      restoredTick.current += 1;
      if (restoredTick.current <= 3 && anchorRef.current && !stick.current && !restoreCancelled.current)
        restoreAnchor();
    });
    return () => cancelAnimationFrame(id);
  }, [thread, minimized, nativeAnchor]);
  // 切会话：恢复重放的计数与手势取消标记归零（同一组件实例复用时不串账）。
  useEffect(() => {
    restoredTick.current = 0;
    restoreCancelled.current = false;
  }, [sessionId]);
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
  const markedRef = useRef<{ sessionId: string; tail: number }>({ sessionId: '', tail: 0 });
  useEffect(() => {
    if (!entries || entries.length === 0) return;
    let tail = 0;
    for (const e of entries) if (e.eventId !== undefined && e.eventId > tail) tail = e.eventId;
    if (tail <= 0) return;
    const prev = markedRef.current;
    if (prev.sessionId === sessionId && prev.tail >= tail) return;
    markedRef.current = { sessionId, tail };
    void api.markSessionRead(sessionId, tail).catch(() => {});
  }, [entries, sessionId]);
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

  // 贴底意图只在滚动时记：新内容一进 DOM 容器就变高，渲染完再判「是否贴底」必然
  // 判成「用户在上翻」，长回复于是永不跟随。尾条变了 = 尾部真进了新内容 → 跟随；
  // 向上翻页是往头部插，尾条不动、视口不被抢。
  const stick = useRef(true);
  /** 用户是否亲手滚动过（2026-11-15 用户裁决：首次进入要按最后一个气泡定位）。
   *  首次进入后 narration 迟加载把过程段插进流中部——内容在视口之上大幅撑高、
   *  布局抖动顺带触发 scroll，把 stick 误记成非贴底，视口从此停在半空。用户
   *  滚动前的所有布局变化都维持贴底，不给误记机会。 */
  const userScrolled = useRef(false);
  /** 手指还在屏上（touch start → end）：滑动进行中贴底跟随不抢视口——滑经底部
   *  40px 内那几拍 stick=true，迟渲染一撑高就 scrollTop=scrollHeight，与手指
   *  滚动对抗 = 偶发闪动（2026-11-26 用户实测）。抬起后恢复跟随。 */
  const touching = useRef(false);
  const atBottom = (): boolean => {
    const el = threadRef.current;
    return !!el && el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
  };
  /** 藏起来那一刻读到哪：切走的对话只藏不卸（`display:none` 拆掉布局盒），滚动
   *  位置跟着丢、切回来恒在 0 = 会话顶部。显形时按这份记录补回——原来贴着尾巴
   *  就仍贴尾巴（日常进来要看见最新那条）。 */
  const lastScroll = useRef({ top: 0, atBottom: true });
  // 判「重新显形」按尺寸 0 → 正，不按 minimized：藏它的既可能是 minimized，也可能是
  // 外层的抽屉/整屏容器，而这两条路都会让布局盒消失（高度归零）。
  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    let shown = el.clientHeight > 0;
    const ro = new ResizeObserver(() => {
      const now = el.clientHeight > 0;
      if (now && !shown) {
        el.scrollTop = lastScroll.current.atBottom ? el.scrollHeight : lastScroll.current.top;
      }
      shown = now;
    });
    ro.observe(el);
    return () => ro.disconnect();
  }, []);
  const tailKey = thread[thread.length - 1]?.key;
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
    () => [...thread].reverse().find((e) => e.role === 'user')?.eventId ?? 0,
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
   *  消息先以队列气泡露面，那一行也是尾部。 */
  const queueSig = outbox.map((m) => `${m.id}:${m.status}${m.stalled === true ? '!' : ''}`).join(',');
  const tailSig = `${tailKey ?? ''}|${queueSig}|${generating ? 'g' : ''}${interrupted ? 'i' : ''}${
    answerPending ? 'a' : ''
  }`;
  const lastTail = useRef<string | undefined>(undefined);
  // 布局阶段就贴底（不是渲染完再补）：首屏那一页回来时先画在顶部再跳一下很难看
  useLayoutEffect(() => {
    if (minimized || touching.current || entries === null || tailSig === lastTail.current) return;
    lastTail.current = tailSig;
    if (!stick.current) return;
    const el = threadRef.current;
    if (el) el.scrollTop = el.scrollHeight;
  }, [entries, tailSig, minimized]);
  /** 内容包裹层：气泡里的异步内容（mermaid 图渲染完成、图片解码出尺寸）在贴底
   *  **之后**才撑高 scrollHeight——tail-follow 的依赖（entries/tailSig）不感知
   *  这种变化，尾部就留在视口外了。内容变高且仍贴着（stick）就补一记贴底；
   *  用户已上翻（stick=false）不抢视口。 */
  const contentRef = useRef<HTMLDivElement | null>(null);
  useEffect(() => {
    const inner = contentRef.current;
    if (!inner) return;
    const ro = new ResizeObserver(() => {
      if (minimized || touching.current || !stick.current) return;
      const el = threadRef.current;
      if (el) el.scrollTop = el.scrollHeight;
    });
    ro.observe(inner);
    return () => ro.disconnect();
  }, [minimized]);

  const visible = useMemo(() => filterThread(thread, filter), [thread, filter]);
  /** 拉动加载（向上那头）：贴顶后继续滚/拖才取更早，且一拉只取一页。 */
  const pull = usePullLoad({
    axis: 'top',
    getEdge: () => (threadRef.current?.scrollTop ?? 1) <= 1,
    onFire: () => void loadEarlier(),
    enabled: entries !== null && !headDone && !loadingEarlier,
  });

  return {
    status,
    filter, setFilter,
    entries, setEntries, cacheReady: renderReady, headDone, loadingEarlier, loadEarlier,
    thread, outbox, visible, newestAssistantKey, newestUserKey, newestQueuedId, now,
    error, setError,
    widgets,
    threadRef, contentRef,
    stick, atBottom, lastScroll, lastAnchor, restoreAnchor, anchorAtTop, userScrolled, touching,
    cancelScrollRestore: cancelManualRestore,
    compacting, interrupted, generating, failed, liveText, liveEvent,
    pull,
    refreshMessages,
    setMessages,
    /** 回退跑完后手动补拍：回退不改事件账，SSE 那一套不会自己触发重拉。 */
    reload: { conversation: loadNewest, rewinds: loadRewinds },
  };
}
