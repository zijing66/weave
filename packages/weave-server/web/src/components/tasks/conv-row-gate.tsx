import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useId,
  useMemo,
  useRef,
  useState,
  type ReactNode,
  type RefObject,
} from 'react';
import { hasPathLike } from '@/components/ui/path-links';
import type { RewindUnit, StackUnit } from './conv-stack';

/** 预加载带：视口上下各扩这么远先渲染，滚到时已就绪（虚拟列表的 overscan /
 *  `IntersectionObserver.rootMargin` 预取的同一思路，市面通行的「渲染一带」）。 */
const PRELOAD_PX = 800;

/** 首屏预渲染预算（高度粗估，约一屏多一点）：从尾部往前累计到超过它为止，
 *  这些行 eager 首帧即渲染——进会话就停在底部，最新几条必须是 markdown 而非
 *  纯文本占位，避免「看得见渲染前状态」和二次渲染。 */
export const EAGER_BUDGET_PX = 1800;

/** 首屏预渲染用的高度粗估（只求量级）：正文按每行约 60 字折行。 */
export function approxUnitHeight(unit: StackUnit | RewindUnit): number {
  if (unit.kind === 'rewind') return 24;
  if (unit.kind === 'group') return 140;
  return Math.min(2400, Math.ceil(Math.max(1, unit.entry.text.length / 60)) * 18 + 56);
}

/** 首屏揭蒙版要等所有行门落定：视口内的行已激活渲染，视口外的行已确认不必等。 */
export interface ConvGateStore {
  register: (id: string) => void;
  settle: (id: string) => void;
  subscribe: (listener: () => void) => () => void;
  isReady: () => boolean;
}

export const ConvGateContext = createContext<ConvGateStore | null>(null);

export function createConvGateStore(): ConvGateStore {
  const pending = new Set<string>();
  const listeners = new Set<() => void>();
  let ready = true;
  const emit = (): void => {
    const next = pending.size === 0;
    if (next === ready) return;
    ready = next;
    for (const l of listeners) l();
  };
  return {
    register(id) {
      if (pending.has(id)) return;
      pending.add(id);
      emit();
    },
    settle(id) {
      if (!pending.delete(id)) return;
      emit();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
    isReady: () => ready,
  };
}

/**
 * 对话行的「进预取带再激活」门：独立小组件持有 useState（列表 map 里直接
 * 调 hooks 会在翻页增减条目时破坏 hooks 次序）。
 *
 * **为什么要门**：长会话首屏要解析上百条 markdown、扫上百条路径正则，是打开
 * 卡顿的主因。激活前只摆纯文本（可选中/可搜索，不重解析、不识别路径、不出
 * 预览图标）；激活后常驻，来回滚动不反复重算。
 *
 * **何时激活**：
 *  - `eager`（最新一屏的预算内）→ **首帧即 active**，第一帧就是渲染后的正文，
 *    用户看不到纯文本占位，也不会「先纯文本再 markdown」二次渲染；
 *  - 其余行进入 `PRELOAD_PX` 预取带（视口上下各扩一圈）→ **立即**激活，不再
 *    走空闲延迟判断。
 *
 * 还顺带持有气泡正文的形态状态机（`mode`）：md（markdown 渲染，缺省）/
 * raw（原样文本）/ rich（markdown + 路径 chip）三态互斥——文本与富预览都是
 * markdown 基础上的展示，不允许混合，同时只处一个状态；`richable` 只在激活后扫。
 */
export function ConvRowGate({
  bodyText,
  eager = false,
  rootRef,
  children,
}: {
  /** 用于富预览识别的正文；null = 本行不参与（如失败行）。 */
  bodyText: string | null;
  /** 首屏即渲染（最新一屏预加载）：跳过门，第一帧直接出正文。 */
  eager?: boolean;
  /** 滚动容器：IO 的 root 必须是它——默认 viewport 会被滚动容器的 overflow
   *  裁剪，rootMargin 预取带失效，行只在贴到视口顶那刻才激活。 */
  rootRef: RefObject<HTMLDivElement | null>;
  children: (api: {
    /** 挂到行根元素上（IntersectionObserver 观察它）。 */
    rowRef: (el: HTMLDivElement | null) => void;
    /** 进预取带或 eager 后为 true；此后做重活。 */
    active: boolean;
    /** active 且正文里有路径——决定出不出预览图标。 */
    richable: boolean;
    /** 正文形态（md / raw / rich）。 */
    mode: 'md' | 'raw' | 'rich';
    setMode: (m: 'md' | 'raw' | 'rich') => void;
  }) => ReactNode;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const store = useContext(ConvGateContext);
  const gateId = useId();
  const [active, setActive] = useState(eager);
  const [mode, setMode] = useState<'md' | 'raw' | 'rich'>('md');
  const rowRef = useCallback((el: HTMLDivElement | null) => {
    elRef.current = el;
  }, []);
  useEffect(() => {
    if (!store || active) return;
    store.register(gateId);
    return () => store.settle(gateId);
  }, [store, gateId, active]);
  useEffect(() => {
    if (active) return;
    const el = elRef.current;
    if (!el) {
      if (store) store.settle(gateId);
      return;
    }
    if (typeof IntersectionObserver === 'undefined') {
      if (store) store.settle(gateId);
      return;
    }
    const io = new IntersectionObserver(
      (entries) => {
        if (entries.some((e) => e.isIntersecting)) {
          setActive(true);
          io.disconnect();
        } else if (store) {
          store.settle(gateId);
        }
      },
      { root: rootRef.current, rootMargin: `${PRELOAD_PX}px 0px` },
    );
    io.observe(el);
    return () => io.disconnect();
  }, [active, rootRef, store, gateId]);
  // 只在激活后扫路径。
  const richable = useMemo(() => active && bodyText !== null && hasPathLike(bodyText), [active, bodyText]);
  return (
    <>
      {children({
        rowRef,
        active,
        richable,
        // rich 态只在真有 chip 时成立；切走（richable 翻 false）回落 md
        mode: mode === 'rich' && !richable ? 'md' : mode,
        setMode,
      })}
    </>
  );
}
