import { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState, type MutableRefObject, type RefObject } from 'react';
import { anchorScrollTop, supportsNativeScrollAnchoring } from '@/lib/conv-scroll';
import { usePullLoad } from '@/lib/pull-load';
import type { ConvEntry } from './conv-model';

/**
 * 对话滚动域：贴底跟随、向上翻页的视口锚（pageAnchor）、会话滚动位置记忆
 * （sessionStorage 按锚恢复）、显隐补回、内容撑高补拍与拉动加载。数据形状与
 * 刷新节奏归 use-conv-thread，这里只持滚动相关的 refs/state 与 DOM 观察。
 */
export function useConvScroll(deps: {
  sessionId: string;
  minimized: boolean;
  entries: ConvEntry[] | null;
  tailSig: string;
  thread: ConvEntry[];
  pullEnabled: boolean;
  onPullFire: () => void;
}) {
  const { sessionId, minimized, entries, tailSig, thread, pullEnabled, onPullFire } = deps;

  /** 向上翻页的视口锚（2026-11-19 用户裁决换掉 scrollHeight 差补偿）：翻页那拍记下
   *  视口顶那条气泡，插入历史后把它滚回原位。旧法按「插入前后 scrollHeight 差」
   *  一把补——补那一拍历史里的长旁白叠层/图片还没撑高，撑高发生在补拍之后就把
   *  视口顶走，中间的气泡被整段跳过（报障：22:57 前后 7 条提问「丢失」）；锚法
   *  在异步内容陆续撑高期间反复重放（撑高→锚又偏了→再滚回去），锚落位且不再
   *  撑高才收手，不设固定拍数。
   *  原生滚动锚定（Chrome/Edge/Firefox）自己会补偿上方高度变化：只手工绝对锚位
   *  兜底一次（顶边加载时原生锚定可能被抑制），不进入 rAF 重放；Safari 无原生
   *  锚定，保留重放循环。虚拟窗口下新页插入那一刻锚行可能还没挂上 DOM：先等它
   *  渲染出来（最多若干帧）再补偿，不能第一拍找不到就摘账（会将视口顶到新页头）。 */
  const nativeAnchor = useMemo(() => supportsNativeScrollAnchoring(), []);
  const pageAnchor = useRef<{ key: string; offset: number } | null>(null);
  const [pageAnchorKey, setPageAnchorKey] = useState<string | null>(null);
  /** 锚重放的计数与收手判定：连续两拍 scrollHeight 不变且锚已落位 = 稳定。 */
  const anchorTicks = useRef(0);
  const anchorMiss = useRef(0);
  const lastHeight = useRef(0);
  const anchorRaf = useRef<number | null>(null);
  /** 锚重放的驱动器：rAF 里递增触发上方 layout effect 重跑（entries 不变也要重放）。 */
  const [forceReflowTick, setForceReflowTick] = useState(0);
  const threadRef = useRef<HTMLDivElement | null>(null);
  const contentRef = useRef<HTMLDivElement | null>(null);
  const scrollOf = useCallback(
    (key: string): HTMLElement | null =>
      threadRef.current?.querySelector(`[data-conv-anchor="${CSS.escape(key)}"]`) ?? null,
    [],
  );
  /** 视口顶当前压着哪条气泡（first = 压线者；略过折叠分隔等无锚单元）。 */
  const anchorAtTop = useCallback((): { key: string; offset: number } | null => {
    const el = threadRef.current;
    if (!el || el.clientHeight === 0) return null;
    const nodes = el.querySelectorAll<HTMLElement>('[data-conv-anchor]');
    for (const n of nodes) {
      const d = n.getBoundingClientRect().top - el.getBoundingClientRect().top;
      if (d >= -4) return { key: n.getAttribute('data-conv-anchor') ?? '', offset: Math.max(0, d) };
    }
    return null;
  }, []);
  const clearPageAnchor = useCallback((): void => {
    pageAnchor.current = null;
    setPageAnchorKey(null);
    anchorTicks.current = 0;
    anchorMiss.current = 0;
    lastHeight.current = 0;
    if (anchorRaf.current !== null) {
      cancelAnimationFrame(anchorRaf.current);
      anchorRaf.current = null;
    }
  }, []);
  /** 翻页插入历史前抓拍视口锚与当前高度（插入后由 layout effect 重放恢复）。 */
  const capturePageAnchor = useCallback((): void => {
    const anchor = anchorAtTop();
    pageAnchor.current = anchor;
    setPageAnchorKey(anchor?.key ?? null);
    anchorTicks.current = 0;
    anchorMiss.current = 0;
    lastHeight.current = threadRef.current?.scrollHeight ?? 0;
  }, [anchorAtTop]);

  useLayoutEffect(() => {
    const el = threadRef.current;
    const a = pageAnchor.current;
    if (!el || !a) return;
    const node = scrollOf(a.key);
    if (!node) {
      anchorMiss.current += 1;
      if (anchorMiss.current <= 30) {
        anchorRaf.current = requestAnimationFrame(() => {
          anchorRaf.current = null;
          if (pageAnchor.current === a) setForceReflowTick((t) => t + 1);
        });
        return;
      }
      clearPageAnchor();
      return;
    }
    anchorMiss.current = 0;
    el.scrollTop = anchorScrollTop(
      node.getBoundingClientRect().top,
      el.getBoundingClientRect().top,
      el.scrollTop,
      a.offset,
    );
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
  }, [entries, forceReflowTick, nativeAnchor, clearPageAnchor, scrollOf]);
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
  /** 用户手势一出现就让手动锚恢复让位（不再抢 scrollTop）。 */
  const restoreCancelled = useRef(false);
  const [restoreAnchorKey, setRestoreAnchorKey] = useState<string | null>(null);
  const cancelManualRestore = useCallback((): void => {
    restoreCancelled.current = true;
    clearPageAnchor();
  }, [clearPageAnchor]);
  /** 把锚滚回原位；成功 = true（锚不存在/没有容器 = false）。 */
  const restoreAnchor = useCallback((): boolean => {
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
  }, [scrollOf]);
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
  const atBottom = useCallback((): boolean => {
    const el = threadRef.current;
    return !!el && el.scrollHeight - el.scrollTop - el.clientHeight <= 40;
  }, []);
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

  // 开窗恢复：entries 首次落位（null → 数组）后 layout 阶段滚到记忆锚；
  // 没有记忆 / 锚不在首屏窗口 = 维持贴底缺省（首屏本来就在最新一页）。
  const restoredRef = useRef(false);
  useEffect(() => {
    if (minimized || entries === null) return;
    if (restoredRef.current) return;
    restoredRef.current = true;
    try {
      const raw = sessionStorage.getItem(`weave:conv-anchor:${sessionId}`);
      if (raw) {
        const parsed = JSON.parse(raw) as { key: string; offset: number } | null;
        anchorRef.current = parsed;
        lastAnchor.current = parsed;
        if (parsed && !stick.current) setRestoreAnchorKey(parsed.key);
      }
    } catch {
      anchorRef.current = null;
    }
    // 贴底 effect 同拍先跑（tailSig 首拍会贴底），这里随后覆盖。
    // **stick 在场锚让位**（2026-11-24 用户实测：进长会话锚跳到会话最上方）：
    // 缓存首屏 + 过期锚会把视口按旧位置放走，压过「首次进入按最新气泡定位」
    // （2026-11-15 裁决）。用户没滚过（stick=true）恒贴底；锚只在恢复用户
    // 上翻阅读位（stick=false）时才有发言权。
    requestAnimationFrame(() => {
      if (anchorRef.current && !stick.current && !restoreCancelled.current) {
        if (restoreAnchor()) setRestoreAnchorKey(null);
      }
    });
  }, [entries, minimized, sessionId, restoreAnchor]);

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
  }, [thread, minimized, nativeAnchor, restoreAnchor]);
  // 切会话：恢复重放的计数与手势取消标记归零（同一组件实例复用时不串账）。
  useEffect(() => {
    restoredTick.current = 0;
    restoreCancelled.current = false;
  }, [sessionId]);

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

  /** 拉动加载（向上那头）：贴顶后继续滚/拖才取更早，且一拉只取一页。 */
  const pull = usePullLoad({
    axis: 'top',
    getEdge: () => (threadRef.current?.scrollTop ?? 1) <= 1,
    onFire: onPullFire,
    enabled: pullEnabled,
  });

  return {
    threadRef,
    contentRef,
    stick,
    userScrolled,
    touching,
    atBottom,
    lastScroll,
    lastAnchor,
    restoreAnchor,
    anchorAtTop,
    cancelScrollRestore: cancelManualRestore,
    capturePageAnchor,
    pull,
    restoreAnchorKey,
    pageAnchorKey,
  };
}

const VIRTUAL_GAP = 8;
const VIRTUAL_OVERSCAN_PX = 1200;
const VIRTUAL_FALLBACK_VIEWPORT = 800;

/** 由缓存/估算高度算视口窗口。贴底跟随只在确实靠近尾部或首屏未滚动时启用；
 *  一旦滚动位置离开尾部（含滚动条/键盘这类不走 wheel 的滚动），按 scrollTop 现算；
 *  已贴底的窗口离开尾部时容差放宽一倍（滞回），避免滚动位置在阈值附近来回切分支。 */
export function computeTimelineRange(args: {
  items: ReadonlyArray<{ key: string; estimate: number }>;
  heights: ReadonlyMap<string, number>;
  stick: boolean;
  scrolled: boolean;
  scrollTop: number;
  viewport: number;
  forceKey?: string | null;
  tailSticky?: boolean;
}): { start: number; end: number; tail: boolean } {
  const {
    items: list,
    heights: cache,
    stick,
    scrolled,
    scrollTop,
    viewport,
    forceKey,
    tailSticky = false,
  } = args;
  const n = list.length;
  if (n === 0) return { start: 0, end: -1, tail: false };
  const heights = list.map((item) => Math.max(1, cache.get(item.key) ?? item.estimate));
  const starts = new Array<number>(n);
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    starts[i] = acc;
    acc += heights[i]! + VIRTUAL_GAP;
  }
  const total = acc - VIRTUAL_GAP;
  let start = 0;
  let end = n - 1;
  const tailDistance = total - (scrollTop + viewport);
  const tailThreshold = tailSticky ? VIRTUAL_OVERSCAN_PX * 2 : VIRTUAL_OVERSCAN_PX;
  const useTail = stick && (!scrolled || tailDistance <= tailThreshold);
  if (useTail) {
    let remaining = viewport + VIRTUAL_OVERSCAN_PX;
    start = n - 1;
    while (start > 0) {
      remaining -= heights[start]! + VIRTUAL_GAP;
      if (remaining <= 0) break;
      start -= 1;
    }
  } else {
    const top = Math.max(0, scrollTop - VIRTUAL_OVERSCAN_PX);
    const bottom = scrollTop + viewport + VIRTUAL_OVERSCAN_PX;
    while (start < n - 1 && starts[start]! + heights[start]! < top) start += 1;
    end = start;
    while (end < n - 1 && starts[end + 1]! <= bottom) end += 1;
  }
  if (forceKey) {
    const idx = list.findIndex((item) => item.key === forceKey);
    if (idx >= 0 && (idx < start || idx > end)) {
      start = idx;
      end = idx;
      let remaining = viewport + VIRTUAL_OVERSCAN_PX;
      while (start > 0) {
        remaining -= heights[start]! + VIRTUAL_GAP;
        if (remaining <= 0) break;
        start -= 1;
      }
      remaining = viewport + VIRTUAL_OVERSCAN_PX;
      while (end < n - 1) {
        remaining -= heights[end]! + VIRTUAL_GAP;
        if (remaining <= 0) break;
        end += 1;
      }
    }
  }
  return { start, end, tail: useTail && end === n - 1 };
}

/** 对话时间线的 DOM 窗口：只挂视口附近条目，上下用 spacer 撑出总高；
 *  已测高度按 key 缓存（行内折叠/图片/异步渲染改变高度也经 ResizeObserver 跟踪），
 *  滚动/尺寸变化 rAF 节流更新窗口。 */
export function useConvTimelineWindow(deps: {
  sessionId: string;
  items: ReadonlyArray<{ key: string; estimate: number }>;
  threadRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  stick: MutableRefObject<boolean>;
  userScrolled: MutableRefObject<boolean>;
  forceKey?: string | null;
}) {
  const { sessionId, items, threadRef, contentRef, stick, userScrolled, forceKey } = deps;
  const heightsRef = useRef<{ sessionId: string; map: Map<string, number> }>({
    sessionId: '',
    map: new Map(),
  });
  if (heightsRef.current.sessionId !== sessionId) {
    heightsRef.current = { sessionId, map: new Map() };
  }
  const nodesRef = useRef(new Map<string, HTMLElement>());
  const keyByNodeRef = useRef(new WeakMap<HTMLElement, string>());
  const rowObserverRef = useRef<ResizeObserver | null>(null);
  const itemsRef = useRef(items);
  itemsRef.current = items;
  const forceKeyRef = useRef(forceKey ?? null);
  forceKeyRef.current = forceKey ?? null;
  const tailStickyRef = useRef(true);
  const flushRafRef = useRef<number | null>(null);
  const heightsDirtyRef = useRef(false);
  const [measureTick, setMeasureTick] = useState(0);
  const [range, setRange] = useState(() => ({
    start: Math.max(0, items.length - 1),
    end: items.length - 1,
  }));
  const rangeRef = useRef(range);
  rangeRef.current = range;

  const flushRange = useCallback(() => {
    flushRafRef.current = null;
    const dirtyHeights = heightsDirtyRef.current;
    heightsDirtyRef.current = false;
    const el = threadRef.current;
    const scrollTop = el?.scrollTop ?? 0;
    const next = computeTimelineRange({
      items: itemsRef.current,
      heights: heightsRef.current.map,
      stick: stick.current,
      scrolled: userScrolled.current,
      scrollTop,
      viewport: el?.clientHeight || VIRTUAL_FALLBACK_VIEWPORT,
      forceKey: forceKeyRef.current,
      tailSticky: tailStickyRef.current,
    });
    tailStickyRef.current = next.tail;
    const prev = rangeRef.current;
    if (prev.start !== next.start || prev.end !== next.end) {
      const nextRange = { start: next.start, end: next.end };
      rangeRef.current = nextRange;
      setRange(nextRange);
    }
    if (dirtyHeights) setMeasureTick((t) => t + 1);
  }, [stick, threadRef, userScrolled]);

  const scheduleFlush = useCallback(() => {
    if (flushRafRef.current !== null) return;
    flushRafRef.current = requestAnimationFrame(() => {
      flushRange();
    });
  }, [flushRange]);

  useEffect(
    () => () => {
      if (flushRafRef.current !== null) {
        cancelAnimationFrame(flushRafRef.current);
        flushRafRef.current = null;
      }
    },
    [],
  );

  const bindRow = useCallback((key: string, el: HTMLElement | null) => {
    if (el) {
      nodesRef.current.set(key, el);
      keyByNodeRef.current.set(el, key);
      rowObserverRef.current?.observe(el);
    } else {
      for (const [k, node] of nodesRef.current) {
        if (k !== key) continue;
        nodesRef.current.delete(k);
        rowObserverRef.current?.unobserve(node);
        break;
      }
    }
  }, []);

  useLayoutEffect(() => {
    const ro =
      typeof ResizeObserver === 'undefined'
        ? null
        : new ResizeObserver((entries) => {
            let changed = false;
            const cache = heightsRef.current.map;
            for (const entry of entries) {
              const node = entry.target as HTMLElement;
              const key = keyByNodeRef.current.get(node);
              if (!key) continue;
              const height = node.offsetHeight;
              if (height <= 0) continue;
              const prev = cache.get(key);
              if (prev === undefined || Math.abs(prev - height) > 0.5) {
                cache.set(key, height);
                changed = true;
              }
            }
            if (!changed) return;
            heightsDirtyRef.current = true;
            scheduleFlush();
          });
    rowObserverRef.current = ro;
    if (ro) for (const node of nodesRef.current.values()) ro.observe(node);
    return () => {
      ro?.disconnect();
      rowObserverRef.current = null;
    };
  }, [scheduleFlush]);

  useLayoutEffect(() => {
    let changed = false;
    const cache = heightsRef.current.map;
    for (const [key, node] of nodesRef.current) {
      const height = node.offsetHeight;
      if (height <= 0) continue;
      const prev = cache.get(key);
      if (prev === undefined || Math.abs(prev - height) > 0.5) {
        cache.set(key, height);
        changed = true;
      }
    }
    if (changed) heightsDirtyRef.current = true;
    // 同步 layout effect 只量高度写 cache；range/tick 的状态更新统一推迟到 rAF，
    // 避免 layout 内连续 setState 把虚拟窗口的自持振荡放大成 React 无限更新错误。
    scheduleFlush();
  }, [items, forceKey, measureTick, range.start, range.end, scheduleFlush]);

  useEffect(() => {
    const el = threadRef.current;
    if (!el) return;
    el.addEventListener('scroll', scheduleFlush, { passive: true });
    const observer = new ResizeObserver(scheduleFlush);
    observer.observe(el);
    if (contentRef.current) observer.observe(contentRef.current);
    return () => {
      el.removeEventListener('scroll', scheduleFlush);
      observer.disconnect();
    };
  }, [contentRef, threadRef, scheduleFlush]);

  const n = items.length;
  const cache = heightsRef.current.map;
  const heights = items.map((item) => Math.max(1, cache.get(item.key) ?? item.estimate));
  const starts = new Array<number>(n);
  let acc = 0;
  for (let i = 0; i < n; i += 1) {
    starts[i] = acc;
    acc += heights[i]! + VIRTUAL_GAP;
  }
  const total = n > 0 ? acc - VIRTUAL_GAP : 0;
  const safeStart = n === 0 ? 0 : Math.max(0, Math.min(n - 1, range.start));
  const safeEnd = n === 0 ? -1 : Math.max(safeStart, Math.min(n - 1, range.end));
  const topHeight = safeStart > 0 ? Math.max(0, starts[safeStart]! - VIRTUAL_GAP) : 0;
  const bottomHeight =
    safeEnd >= 0 && safeEnd < n - 1
      ? Math.max(0, total - (starts[safeEnd]! + heights[safeEnd]!) - VIRTUAL_GAP)
      : 0;
  return { start: safeStart, end: safeEnd, topHeight, bottomHeight, bindRow };
}
