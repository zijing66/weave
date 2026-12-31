import { memo, useEffect, useRef, useState } from 'react';
import { CheckCheck, ChevronLeft, ChevronRight, ChevronsLeft, ChevronsRight, FileCode } from 'lucide-react';
import { hasPathLike } from '@/components/ui/path-links';
import { cn } from '@/lib/utils';
import { useT } from '@/i18n/I18nProvider';
import { formatStamp } from '@/lib/hook-payload';
import { AgentTag, CheckBox, Collapsible, ConvDiff, ModelBadge, RawTextButton, agentToneOf } from './conv-widgets';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { Tooltip } from '@/components/ui/tooltip';
import { hasVisualizeRef, visualizeSegments, type ConvEntry } from './conv-model';
import { VizSegments } from './VisualizationFrame';
import { ConvToolPreview } from './conv-tool-preview';
import { HighlightArea } from './conv-highlight';

/**
 * 过程输出叠层（扑克牌堆）：两条最终消息之间的连续 narration 段收纳成一叠。
 * 顶卡 = 当前段完整正文；下层卡边从**左侧**露出（横向牌堆，与翻页同轴），
 * 每 5 张隐藏卡露一层；左右滑动（触屏）/ hover 箭头（桌面）/ 聚焦后滚轮与
 * 左右方向键翻页；页码 `n/N` 跟动。
 *
 * **数据层不动**：thread 保持扁平，分组只发生在渲染前（`stackUnitsOf`）；
 * 多选态整叠摊平（SessionMessages 负责），翻页位置是组件内部状态、不进 URL。
 */

/** 一叠 = 连续 narration 段（时间序）。 */
export interface NarrationGroup {
  key: string;
  at: string;
  segs: ConvEntry[];
  agentId?: string;
  agentType?: string;
}

/**
 * 渲染前分组：连续 `narration === true` 的条目折成一组，任何其他条目断组。
 * 返回渲染单元序列，SessionMessages 的 map 直接消费。
 */
export type StackUnit =
  | { kind: 'group'; group: NarrationGroup }
  | { kind: 'entry'; entry: ConvEntry };

function stackKindOf(e: ConvEntry): string | null {
  if (e.role !== 'assistant' || e.narration !== true) return null;
  if (e.live !== true) return 'narration';
  if (e.toolCall === true) return e.agentId ? `agent:${e.agentId}` : 'tool';
  if (e.agentReply === true) return `agent-reply:${e.agentId ?? ''}`;
  return 'live';
}

function isAgentKind(kind: string): boolean {
  return kind.startsWith('agent:') || kind.startsWith('agent-reply:');
}

export function stackUnitsOf(entries: readonly ConvEntry[]): StackUnit[] {
  const units: StackUnit[] = [];
  let buckets: Array<{ kind: string; segs: ConvEntry[] }> = [];
  let byAgent = new Map<string, { kind: string; segs: ConvEntry[] }>();
  let main: { kind: string; segs: ConvEntry[] } | null = null;
  const flushRun = (): void => {
    for (const { segs } of buckets) {
      if (segs.length === 1) {
        // 单段不成叠（叠层 chrome 比一条普通气泡贵）。多选态不再摊平——牌堆保持
        // 收纳、顶卡带多选框 + 头部整叠全选（2026-11-28 用户裁决，摊平退役）。
        units.push({ kind: 'entry', entry: segs[0]! });
        continue;
      }
      const first = segs[0]!;
      const agentType = segs.find((e) => e.agentType)?.agentType;
      units.push({
        kind: 'group',
        group: {
          key: `stk:${first.key}`,
          at: segs[segs.length - 1]!.at,
          segs,
          ...(first.agentId ? { agentId: first.agentId } : {}),
          ...(agentType ? { agentType } : {}),
        },
      });
    }
    buckets = [];
    byAgent = new Map();
    main = null;
  };
  for (const e of entries) {
    const kind = stackKindOf(e);
    if (kind === null) {
      flushRun();
      units.push({ kind: 'entry', entry: e });
      continue;
    }
    if (isAgentKind(kind)) {
      // 并行子 agent 交替输出时各自仍往自己的叠层里追加，不同 agent 绝不混叠；
      // 子 agent 输出不打断主 agent 的叠层：没有穿插主 agent 自己的其他类型
      // 输出时，前后两段主 agent 工具调用继续并进同一叠。
      let bucket = byAgent.get(kind);
      if (!bucket) {
        bucket = { kind, segs: [] };
        byAgent.set(kind, bucket);
        buckets.push(bucket);
      }
      bucket.segs.push(e);
      continue;
    }
    // 主 agent 的过程输出/工具调用按实际顺序分段：类型一变或被其他条目穿插
    // 就另起新气泡，连续同类型才成叠。
    if (!main || main.kind !== kind) {
      main = { kind, segs: [] };
      buckets.push(main);
    }
    main.segs.push(e);
  }
  flushRun();
  return units;
}

/** 回退节点：一段被回退的气泡跑完、新分支第一条气泡之前的那枚分隔。 */
export type RewindUnit = { kind: 'rewind'; key: string; count: number };

/**
 * 渲染单元（含回退节点）：在 `stackUnitsOf` 的分组之上，给每一段被回退的
 * 气泡尾部挂一枚分隔——它就是「回退点」，此后是新分支。挂点 = 紧跟其后的
 * 第一条正常气泡（`rewound` 由 `withRewinds` 的区间判定给出）。
 */
export function convUnits(entries: readonly ConvEntry[]): Array<StackUnit | RewindUnit> {
  const dividers = new Map<string, number>();
  let run = 0;
  for (const e of entries) {
    if (e.rewound === true) run++;
    else if (run > 0) {
      dividers.set(e.key, run);
      run = 0;
    }
  }
  const out: Array<StackUnit | RewindUnit> = [];
  for (const unit of stackUnitsOf(entries)) {
    const head = unit.kind === 'group' ? unit.group.segs[0]! : unit.entry;
    const count = dividers.get(head.key);
    if (count !== undefined) out.push({ kind: 'rewind', key: `rw:${head.key}`, count });
    out.push(unit);
  }
  return out;
}

/** 每 FOLD_STEP 张隐藏卡露一层卡边（用户裁决：剩 5 张 1 层、10 张以上 2 层，
 *  以此类推）。 */
const FOLD_STEP = 5;
/** 每层露出的横向位移（px）——卡边以**顶卡盒子**为基准向左伸，最深层
 *  4×8=32px < 容器预留的 34px，绝不溢出屏幕。 */
const EDGE_X = 8;
/** 每层露出的纵向位移（px，轻微下坠让牌堆有厚度）。 */
const EDGE_Y = 2;
/** 层数上限：上百段的超长叠层不该把牌堆横着铺满屏。 */
const EDGE_LAYERS = 4;
/** 触屏翻页的滑动门槛（px；低于它算轻点/滚动）。 */
const SWIPE_X = 48;
/** 聚焦态滚轮翻页：累计位移门槛与单次翻页冷却（防触控板连续事件连跳）。 */
const WHEEL_PAGE_PX = 24;
const WHEEL_COOLDOWN_MS = 220;

/** 隐藏卡数 → 露边层数（不足一批也给 1 层：叠层得有「底下还有」的示意）。 */
function edgeLayersOf(n: number): number {
  return Math.min(EDGE_LAYERS, Math.max(1, Math.floor((n - 1) / FOLD_STEP)));
}

/** 翻页位置按组记忆（模块级）：组件随面板开关卸载重挂，idx 只活在 useState
 *  里的话切走再回就跳回最新段——用户读到的位置丢了。组 key 稳定（首段 key），
 *  段数变化时读出值在 effect 里夹回合法区间。满了整体清空（防泄漏即可）。 */
const pageMemo = new Map<string, number>();
const PAGE_MEMO_MAX = 100;
function rememberPage(key: string, idx: number, atLatest: boolean): void {
  if (!atLatest) {
    if (pageMemo.size >= PAGE_MEMO_MAX) pageMemo.clear();
    pageMemo.set(key, idx);
  } else {
    pageMemo.delete(key);
  }
}

/**
 * 一叠过程输出。翻页位置是内部状态：新段到达时若正看着最新段就自动跟进
 * （与对话面板贴底跟随同构），翻到历史段则留在原地、只让 ×N 跳动。
 */
function NarrationStackInner({
  group,
  sessionId,
  active,
  selecting,
  coarse,
  isOpen,
  toggleOpen,
  pickedCount,
  allPicked,
  segPickedKeys,
  onToggleSeg,
  onToggleGroup,
  bubbleGestures,
  previewable = true,
  agentNames,
  agentModels,
}: {
  group: NarrationGroup;
  /** 子 agent 名称（agentId → 会话活动里的 description）。 */
  agentNames?: ReadonlyMap<string, string>;
  /** 子 agent 模型（agentId → 会话活动里的 model）。 */
  agentModels?: ReadonlyMap<string, string>;
  /** 会话 id（富预览字节面 `/sessions/:id/file` 的定基与证据闸按它走）。 */
  sessionId: string;
  /** 视口稳定后才 true：此前只摆纯文本、不解析 markdown、不识别路径。 */
  active: boolean;
  selecting: boolean;
  /** 指针类型分流（用户裁决）：移动端 = 滑动卡片翻页，桌面 = 只认箭头
   *  （鼠标拖拽不翻页——拖选复制不该有副作用）。 */
  coarse: boolean;
  isOpen: (key: string) => boolean;
  toggleOpen: (key: string) => void;
  /** 多选态（牌堆不摊平后的勾选面）：本叠已选数 / 全选态 / 顶卡勾选 / 整叠全选。
   *  只有多选入口（SessionMessages）传；只读分享（ShareView）不传。 */
  pickedCount?: number;
  allPicked?: boolean;
  /** 本叠内已勾选段的 key 集（顶卡框态用它，翻页跟着换）。 */
  segPickedKeys?: ReadonlySet<string>;
  onToggleSeg?: (key: string) => void;
  onToggleGroup?: () => void;
  /** 普通气泡同款手势面（桌面右键 / 触屏双击开菜单，菜单里进多选并勾上顶卡）。
   *  顶卡翻页换段，手势跟着顶卡 key 走。 */
  bubbleGestures?: React.HTMLAttributes<HTMLDivElement>;
  /** 路径识别与富预览（`/sessions/:id/file` 通道）开不开：只读分享页没有该
   *  认证通道，传 false——不出富预览按钮、路径按纯文本渲染（2026-12-04）。 */
  previewable?: boolean;
}) {
  const t = useT();
  /** 只读面（ShareView）不传勾选面 props——勾选 UI 只在多选态出现。 */
  const pickable = selecting && onToggleSeg !== undefined && onToggleGroup !== undefined;
  const n = group.segs.length;
  /** 看到第几张（0 基，0 = 最旧）。缺省盯最新段——实时流式时新卡滑入即顶卡；
   *  面板重开时从 pageMemo 恢复上次读到的位置（atLatest 语义 = 恢复值是否为
   *  最新段，不是最新段就不自动跟流）。 */
  const [idx, setIdx] = useState(() => Math.min(pageMemo.get(group.key) ?? n - 1, n - 1));
  const [focused, setFocused] = useState(false);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const bubbleRef = useRef<HTMLDivElement | null>(null);
  const wheelAccum = useRef(0);
  const wheelLock = useRef(0);
  /** 流式跟进：新段到达且此前正贴着最新段 → 跟到新最新段；翻在历史段不动。 */
  const atLatest = useRef((pageMemo.get(group.key) ?? n - 1) >= n - 1);
  useEffect(() => {
    if (atLatest.current) setIdx(n - 1);
  }, [n]);
  // 翻页落定即记忆（atLatest = true 的位置不记——那本就是缺省行为）
  useEffect(() => {
    rememberPage(group.key, idx, atLatest.current);
  }, [group.key, idx]);
  const go = (delta: number): void => {
    setIdx((prev) => {
      const next = Math.min(Math.max(prev + delta, 0), n - 1);
      atLatest.current = next === n - 1;
      return next;
    });
  };
  /** 直接跳到某张（首/尾按钮用）：跳到最新一张即恢复流式跟进。 */
  const jump = (target: number): void => {
    setIdx(() => {
      const next = Math.min(Math.max(target, 0), n - 1);
      atLatest.current = next === n - 1;
      return next;
    });
  };
  // 组内段数变化（新段并入）时夹回合法区间
  useEffect(() => {
    setIdx((prev) => Math.min(prev, n - 1));
  }, [n]);

  const onFocus = (): void => setFocused(true);
  const clearFocus = (): void => {
    setFocused(false);
    wheelAccum.current = 0;
    wheelLock.current = 0;
  };
  const onBlur = (e: React.FocusEvent<HTMLDivElement>): void => {
    if (!e.currentTarget.contains(e.relatedTarget as Node | null)) clearFocus();
  };
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>): void => {
    if (!focused || e.altKey || e.ctrlKey || e.metaKey) return;
    if (e.key === 'ArrowLeft') {
      e.preventDefault();
      go(-1);
    } else if (e.key === 'ArrowRight') {
      e.preventDefault();
      go(1);
    }
  };
  // React 的 onWheel 在根上是 passive，preventDefault 拦不住滚动；聚焦时挂原生非 passive 监听。
  useEffect(() => {
    if (!focused) return;
    const el = bubbleRef.current ?? rootRef.current;
    if (!el) return;
    const onWheel = (e: WheelEvent): void => {
      const delta = Math.abs(e.deltaX) > Math.abs(e.deltaY) ? e.deltaX : e.deltaY;
      if (delta === 0) return;
      e.preventDefault();
      e.stopPropagation();
      const now = Date.now();
      if (now < wheelLock.current) return;
      const scale = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
      wheelAccum.current += delta * scale;
      if (Math.abs(wheelAccum.current) < WHEEL_PAGE_PX) return;
      go(wheelAccum.current > 0 ? 1 : -1);
      wheelAccum.current = 0;
      wheelLock.current = now + WHEEL_COOLDOWN_MS;
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    return () => el.removeEventListener('wheel', onWheel);
  }, [focused, n]);

  // 点击气泡（顶卡）外任意位置（含同一行空白）即取消聚焦：根容器撑满整行，
  // 判界必须以顶卡为界，不能以根为界；焦点被 DOM 重排/新增叠层挤掉时 activeElement
  // 可能已在根外，仍要清掉 focused 状态，否则高亮会卡死在气泡上。
  useEffect(() => {
    if (!focused) return;
    const onOutside = (e: PointerEvent): void => {
      const bubble = bubbleRef.current;
      if (!bubble) return;
      if (e.target instanceof Node && bubble.contains(e.target)) return;
      const active = document.activeElement;
      if (active instanceof HTMLElement && rootRef.current?.contains(active)) active.blur();
      else clearFocus();
    };
    const onFocusIn = (e: FocusEvent): void => {
      const root = rootRef.current;
      if (root && !(e.target instanceof Node && root.contains(e.target))) clearFocus();
    };
    document.addEventListener('pointerdown', onOutside, true);
    document.addEventListener('focusin', onFocusIn, true);
    return () => {
      document.removeEventListener('pointerdown', onOutside, true);
      document.removeEventListener('focusin', onFocusIn, true);
    };
  }, [focused]);

  /** 触屏滑动（仅 coarse 指针）：容器 touch-action: pan-y——横向手势归我们
   *  （浏览器不再把它当滚动接管、也就不会中途 pointercancel），纵向滚动照常
   *  还给页面。桌面（fine）不挂手势：翻页只认箭头，拖选复制没有副作用。
   *  展开态同样可滑；横向占优且未在拖选文本时才翻页，避免和文本选择打架。 */
  const startX = useRef<number | null>(null);
  const startY = useRef<number | null>(null);
  const pointerId = useRef<number | null>(null);
  const swiping = coarse;
  const onPointerDown = (e: React.PointerEvent): void => {
    if (!swiping || pointerId.current !== null) return; // 多指只认第一根
    pointerId.current = e.pointerId;
    startX.current = e.clientX;
    startY.current = e.clientY;
  };
  const onPointerMove = (e: React.PointerEvent): void => {
    // 起手后浏览器若接管了滚动（纵向为主）会发 pointercancel——清账即可，
    // 真正的翻页判定在 up/cancel 里按位移做。
    if (pointerId.current !== e.pointerId) {
      startX.current = null;
      startY.current = null;
    }
  };
  const settle = (e: React.PointerEvent): void => {
    if (pointerId.current !== e.pointerId) return;
    pointerId.current = null;
    const x0 = startX.current;
    const y0 = startY.current;
    startX.current = null;
    startY.current = null;
    if (x0 === null || !swiping) return;
    const dx = e.clientX - x0;
    const dy = e.clientY - (y0 ?? e.clientY);
    if (Math.abs(dx) < SWIPE_X || Math.abs(dx) <= Math.abs(dy)) return;
    const sel = typeof window !== 'undefined' ? window.getSelection() : null;
    if (sel && !sel.isCollapsed) return;
    if (dx <= -SWIPE_X) go(1);
    else go(-1);
  };

  const seg = group.segs[Math.min(idx, n - 1)]!;
  const agentId = seg.agentId ?? group.agentId;
  const agentType = seg.agentType ?? group.agentType;
  const agentTone = agentId ? agentToneOf(agentId) : null;
  // 只在激活后切引用行/识别路径（滚动期不做）
  const vizSegs = !active ? null : hasVisualizeRef(seg.text) ? visualizeSegments(seg.text) : null;
  const vizCount = vizSegs?.filter((s) => s.kind === 'viz').length ?? 0;
  // 正文形态只管**当前顶卡**这一段（翻页换段即回落 md；不全局切整叠）。
  // 三态互斥与普通气泡同口径：md（markdown，缺省）/ raw（原样文本）/ rich（chip）。
  const [segMode, setSegMode] = useState<'md' | 'raw' | 'rich'>('md');
  const segRichable = active && previewable && hasPathLike(seg.text);
  const segModeOf = segMode === 'rich' && !segRichable ? 'md' : segMode;
  /** 顶卡（当前看到这段）的勾选态：翻到哪张框跟到哪张。 */
  const segOn = segPickedKeys?.has(seg.key) ?? false;
  return (
    <div
      ref={rootRef}
      // 只挂 touch-pan-y：横向手势归 JS（浏览器不当滚动接管、不发 pointercancel），
      // 纵向滚动照常还给页面。不能再叠 touch-manipulation——产物 CSS 里它排在
      // pan-y 之后，touch-action: manipulation 会把 pan-y 整个覆盖掉（滑动失效根因）。
      className={cn('flex touch-pan-y justify-start outline-none', selecting && 'select-none')}
      onFocus={onFocus}
      onBlur={onBlur}
      onKeyDown={onKeyDown}
      onPointerDown={onPointerDown}
      onPointerMove={onPointerMove}
      onPointerUp={settle}
      onPointerCancel={settle}
    >
      <div
        ref={bubbleRef}
        tabIndex={0}
        className="relative min-w-0 max-w-[92%] outline-none"
        // 缩进 = 层数 × 每层位移：最深层卡边（left: -层数×8）恰好贴回容器左缘，
        // 与普通气泡左缘对齐（用户裁决）；层数少时顶卡缩进也随之变小。
        style={{ paddingLeft: edgeLayersOf(n) * EDGE_X }}
      >
        {/* 牌堆定位基准 = 顶卡盒子（不是带 padding 的外层——旧版卡边把 30px
            padding 也算进 left，伸出 54px 才是溢出根源）。下层卡边从**左侧**
            露出：每 FOLD_STEP 张隐藏卡一层，越深越淡、微微下坠。 */}
        <div className="relative">
          {Array.from({ length: edgeLayersOf(n) }, (_, i) => (
            <div
              key={i}
              aria-hidden
              className={cn(
                'absolute rounded-lg border',
                !agentTone &&
                  (seg.toolCall === true
                    ? 'border-teal-500/25 bg-teal-800/40'
                    : 'border-edge/[0.14] bg-neutral-800/40'),
                // 深层更淡：牌堆的远近感
                i === 0 ? 'opacity-70' : i === 1 ? 'opacity-45' : i === 2 ? 'opacity-25' : 'opacity-15',
              )}
              style={{
                ...(agentTone ? agentTone.edge : {}),
                left: (i + 1) * -EDGE_X,
                right: 0,
                top: 8 + (i + 1) * EDGE_Y,
                bottom: 8 + (i + 1) * EDGE_Y,
              }}
            />
          ))}
          {/* 顶卡：当前段完整正文（复用普通气泡的壳与 Collapsible）。多选态牌堆
              不摊平：顶卡右上角多选框跟着卡片走——翻到哪张勾哪张，不展开也能勾
              （2026-11-28 用户裁决）；点框只勾选，不触发翻页/展开。 */}
          <div
            key={seg.key}
            {...bubbleGestures}
            className={cn(
              'relative rounded-lg border px-2 py-1.5 weave-card-in',
              !agentTone &&
                (seg.toolCall === true
                  ? 'border-teal-500/30 bg-teal-950'
                  : 'border-edge/[0.1] bg-neutral-900'),
              seg.rewound === true && 'border-dashed border-red-500/70',
              selecting && segOn && 'ring-1 ring-blue-500/40',
              focused && 'border-sky-400/70 ring-2 ring-sky-500/40',
            )}
            style={
              agentTone
                ? {
                    backgroundColor: agentTone.card.backgroundColor,
                    ...(seg.rewound === true || focused
                      ? {}
                      : { borderColor: agentTone.card.borderColor }),
                  }
                : undefined
            }
          >
            {pickable && (
              <span
                role="checkbox"
                aria-checked={segOn}
                aria-label={t('tasks.convPickSeg')}
                onClick={(e) => {
                  e.stopPropagation();
                  onToggleSeg(seg.key);
                }}
                className="absolute right-1.5 top-1.5 z-10 cursor-pointer"
              >
                <CheckBox on={segOn} />
              </span>
            )}
            {agentId && (
              <div className="mb-0.5 flex min-w-0 items-center gap-1.5">
                <AgentTag agentId={agentId} agentType={agentType} name={agentNames?.get(agentId)} />
                <ModelBadge model={agentModels?.get(agentId)} />
              </div>
            )}
            <span className="mb-0.5 flex items-center gap-1.5 text-10 text-neutral-600">
              {formatStamp(seg.at)}
              <span
                className={cn(
                  'shrink-0 rounded px-1 py-px text-10 font-medium',
                  seg.toolFailed === true
                    ? 'bg-red-500/15 text-red-300'
                    : agentTone && (seg.toolCall === true || seg.agentReply === true)
                      ? undefined
                      : seg.toolCall === true
                        ? 'bg-teal-500/15 text-teal-300'
                        : 'bg-neutral-500/15 text-neutral-400',
                )}
                style={
                  seg.toolFailed !== true && agentTone && (seg.toolCall === true || seg.agentReply === true)
                    ? agentTone.tag
                    : undefined
                }
              >
                {t(
                  seg.agentReply === true
                    ? 'tasks.subagentReply'
                    : seg.toolCall === true
                      ? seg.toolFailed === true
                        ? 'tasks.tool_call_failed'
                        : 'tasks.tool_call'
                      : 'tasks.convNarration',
                )}
              </span>
              {vizSegs && (
                <span className="shrink-0 rounded bg-violet-500/15 px-1 py-px text-10 font-medium text-violet-300">
                  {t('tasks.convVisual')}
                  {vizCount > 1 ? ` ×${vizCount}` : ''}
                </span>
              )}
              {/* 多选态：本叠已选统计 + 整叠全选/取消（只管自己这一叠）。
                  勾了的部分用蓝点数，全选态按钮翻成「取消」 */}
              {pickable && (
                <>
                  {(pickedCount ?? 0) > 0 && (
                    <span className="shrink-0 rounded bg-blue-500/15 px-1 py-px text-10 font-medium text-blue-300">
                      {pickedCount}/{n}
                    </span>
                  )}
                  <button
                    type="button"
                    aria-label={allPicked ? t('tasks.convDeselectAll') : t('tasks.convSelectAll')}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggleGroup();
                    }}
                    className={cn(
                      'inline-flex shrink-0 items-center gap-0.5 rounded px-1 py-px transition-colors',
                      allPicked
                        ? 'bg-blue-500/15 text-blue-300'
                        : 'text-neutral-500 hover:bg-edge/[0.08] hover:text-neutral-200',
                    )}
                  >
                    <CheckCheck className="h-3 w-3" />
                    {allPicked ? t('tasks.convDeselectAll') : t('tasks.convSelectAll')}
                  </button>
                </>
              )}
              {n > 1 && (
                <span className="flex shrink-0 items-center gap-0.5">
                  {/* 翻页器收进头部行（用户裁决）：位置恒定不随气泡尺寸变化，
                      箭头围页码是标准 pager 形态；桌面 hover 浮现、触屏常显。
                      双箭头 = 跳到最前/最后（长叠层一格格翻太慢）。
                      置灰只在「看得见」的态生效——disabled:opacity-30 特异性
                      压过 opacity-0，非 hover 态的到头按钮会漏出来（实测）。 */}
                  {([
                    { icon: ChevronsLeft, label: 'tasks.convStackFirst', at: 0, act: () => jump(0) },
                    { icon: ChevronLeft, label: 'tasks.convStackPrev', at: 0, act: () => go(-1) },
                  ] as const).map(({ icon: Icon, label, at, act }) => (
                    <button
                      key={label}
                      type="button"
                      aria-label={t(label)}
                      onClick={act}
                      disabled={idx === at}
                      className={cn(
                        'rounded p-px text-neutral-500 transition-colors hover:text-neutral-200',
                        'disabled:pointer-events-none',
                        // 置灰挂 hover/focus 态（触屏常显则直接挂基础态），
                        // 不与「非 hover 全隐」的 opacity-0 打架
                        coarse
                          ? 'disabled:opacity-30'
                          : 'opacity-0 group-hover/stack:opacity-100 focus-visible:opacity-100 group-hover/stack:disabled:opacity-30',
                      )}
                    >
                      <Icon className="h-3 w-3" />
                    </button>
                  ))}
                  {/* 页码夹在 ◀ ▶ 之间（标准 pager 形态；b57f3b6a 表渲染重构时被挤掉过） */}
                  <span className="tabular-nums text-neutral-500">
                    {idx + 1}/{n}
                  </span>
                  {([
                    { icon: ChevronRight, label: 'tasks.convStackNext', at: n - 1, act: () => go(1) },
                    { icon: ChevronsRight, label: 'tasks.convStackLast', at: n - 1, act: () => jump(n - 1) },
                  ] as const).map(({ icon: Icon, label, at, act }) => (
                    <button
                      key={label}
                      type="button"
                      aria-label={t(label)}
                      onClick={act}
                      disabled={idx === at}
                      className={cn(
                        'rounded p-px text-neutral-500 transition-colors hover:text-neutral-200',
                        'disabled:pointer-events-none',
                        coarse
                          ? 'disabled:opacity-30'
                          : 'opacity-0 group-hover/stack:opacity-100 focus-visible:opacity-100 group-hover/stack:disabled:opacity-30',
                      )}
                    >
                      <Icon className="h-3 w-3" />
                    </button>
                  ))}
                </span>
              )}
              {/* raw 在富预览左侧：与普通气泡同一组形态按钮（三态互斥）；工具调用
                  有结构化预览时不走三态按钮 */}
              {active && !seg.tool && (
                <RawTextButton
                  active={segModeOf === 'raw'}
                  onToggle={() => setSegMode(segModeOf === 'raw' ? 'md' : 'raw')}
                  mlAuto
                />
              )}
              {segRichable && !seg.tool && (
                <Tooltip label={t('tasks.convPathRich')} className="shrink-0">
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      setSegMode(segModeOf === 'rich' ? 'md' : 'rich');
                    }}
                    className={cn(
                      'inline-flex shrink-0 items-center rounded p-px transition-colors',
                      segModeOf === 'rich' ? 'text-sky-400' : 'text-neutral-600 hover:text-neutral-400',
                    )}
                  >
                    <FileCode className="h-3 w-3" />
                  </button>
                </Tooltip>
              )}
            </span>
            <HighlightArea>
            {active ? (
            // 展开态归整叠：翻页后保持同一展开/收起态
            <Collapsible
              text={seg.text}
              open={isOpen(group.key)}
              onToggle={() => toggleOpen(group.key)}
              disabled={selecting}
              centerShift={-(edgeLayersOf(n) * EDGE_X) / 2}
            >
              {/* raw = 原样文本（引用行/记号按原文，不切段不排 md）；
                  md/rich 才按渲染块切段，rich 时路径出 chip——与 assistant 气泡同口径 */}
              {seg.tool ? (
                <ConvToolPreview tool={seg.tool} failed={seg.toolFailed === true} />
              ) : segModeOf === 'raw' ? (
                <p className="whitespace-pre-wrap break-words font-mono text-11 leading-4 text-neutral-300">{seg.text}</p>
              ) : vizSegs ? (
                <VizSegments
                  segments={vizSegs}
                  markdown={(text) => (
                    <AssistantMarkdown text={text} pathSessionId={previewable ? sessionId : undefined} richPaths={segModeOf === 'rich'} compact={seg.toolCall === true} />
                  )}
                />
              ) : (
                <div className="[&_p]:whitespace-pre-wrap">
                  <AssistantMarkdown text={seg.text} pathSessionId={previewable ? sessionId : undefined} richPaths={segModeOf === 'rich'} compact={seg.toolCall === true} />
                </div>
              )}
              {seg.diff && <ConvDiff diff={seg.diff} />}
            </Collapsible>
            ) : (
              <>
                {seg.tool ? (
                  <ConvToolPreview tool={seg.tool} failed={seg.toolFailed === true} />
                ) : (
                  <p
                    className={cn(
                      'whitespace-pre-wrap break-words text-neutral-200',
                      seg.toolCall === true ? 'text-11 leading-4' : 'text-xs leading-relaxed',
                    )}
                  >
                    {seg.text}
                  </p>
                )}
                {seg.diff && <ConvDiff diff={seg.diff} />}
              </>
            )}
            </HighlightArea>
          </div>
        </div>
      </div>
    </div>
  );
}

const sameMap = (
  a: ReadonlyMap<string, string> | undefined,
  b: ReadonlyMap<string, string> | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
};

export const NarrationStack = memo(
  NarrationStackInner,
  (a, b) =>
    a.group.key === b.group.key &&
    a.group.at === b.group.at &&
    a.group.agentId === b.group.agentId &&
    a.group.agentType === b.group.agentType &&
    a.group.segs.length === b.group.segs.length &&
    a.group.segs.every((s, i) => s === b.group.segs[i]) &&
    a.sessionId === b.sessionId &&
    a.active === b.active &&
    a.selecting === b.selecting &&
    a.coarse === b.coarse &&
    a.pickedCount === b.pickedCount &&
    a.allPicked === b.allPicked &&
    a.segPickedKeys === b.segPickedKeys &&
    a.onToggleSeg === b.onToggleSeg &&
    a.previewable === b.previewable &&
    sameMap(a.agentNames, b.agentNames) &&
    sameMap(a.agentModels, b.agentModels) &&
    a.isOpen(a.group.key) === b.isOpen(b.group.key),
);
