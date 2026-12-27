import type React from 'react';
import { memo, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';
import type { Dispatch, MutableRefObject, ReactNode, RefObject, SetStateAction } from 'react';
import { ChevronDown, Loader2 } from 'lucide-react';
import type { HookEventRow, SessionMessageRow, UploadFile } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import { formatStamp } from '@/lib/hook-payload';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { CONV_SCROLLER_ATTR } from '@/lib/visualization';
import type { CmdInfo, CmdSigil } from './draft-editor';
import type { ConvEntry } from './conv-model';
import { convUnits, NarrationStack } from './conv-stack';
import type { usePullLoad } from '@/lib/pull-load';
import { approxUnitHeight, ConvGateContext, ConvRowGate, createConvGateStore } from './conv-row-gate';
import { ConvLoadingTip } from './conv-loading-tip';
import { ConvAssistantBubble } from './conv-assistant-bubble';
import { ConvUserBubble } from './conv-user-bubble';
import { ConvOutbox, interleaveOutbox } from './conv-outbox';
import { useConvTimelineWindow } from './conv-thread-scroll';
import { ConvStatusStrip } from './conv-status-strip';
import { MarqueeText } from './conv-widgets';

/** 距离顶部多少像素开始预取更早历史（滚动加载，不等贴顶/越界拉）。 */
const NEAR_TOP_LOAD_PX = 400;

/** 对话气泡区：加载蒙版、滚动容器（贴底/翻页锚/拉动加载手势）、渲染单元列表
 *  （回退点/过程输出叠层/压缩分隔/回复与发送气泡/发送队列）、回底按钮与状态条。 */
/** 会话回顾条：悬浮在气泡区顶部（同状态条：absolute 挂外层 relative 壳，
 *  不占布局、不随内容滚走）。收起 = 单行跑马灯，点击展开多行，点外部收起。 */
function ConvRecapStrip({
  sessionId,
  text,
  embedded,
}: {
  sessionId: string;
  text: string;
  embedded?: boolean;
}) {
  const t = useT();
  const [openFor, setOpenFor] = useState<string | null>(null);
  const open = openFor === sessionId;
  const ref = useRef<HTMLDivElement>(null);
  useEffect(() => {
    if (!open) return;
    const onPointerDown = (e: PointerEvent): void => {
      const host = ref.current;
      if (host && e.target instanceof Node && host.contains(e.target)) return;
      setOpenFor(null);
    };
    window.addEventListener('pointerdown', onPointerDown, true);
    return () => window.removeEventListener('pointerdown', onPointerDown, true);
  }, [open]);
  return (
    <div
      ref={ref}
      className={cn(
        'absolute inset-x-0 top-0 z-20 font-mono text-11 text-neutral-200',
        embedded ? 'px-1' : 'px-0.5',
        !open && 'bg-gradient-to-b from-neutral-950/90 via-neutral-950/50 to-transparent pb-3 pt-1.5',
      )}
    >
      {open ? (
        <div className="mt-1 max-h-[320px] overflow-y-auto rounded-lg border border-edge/[0.15] bg-neutral-900 px-2 py-1.5 shadow-mac">
          <div className="flex items-start gap-1.5">
            <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-10 font-medium text-amber-300">
              {t('tasks.convRecapTag')}
            </span>
            <div className="min-w-0 flex-1 whitespace-pre-wrap break-words leading-relaxed text-neutral-200">
              {text}
            </div>
          </div>
        </div>
      ) : (
        <button
          type="button"
          onClick={() => setOpenFor(sessionId)}
          className="flex w-full items-center gap-1.5 rounded-lg border border-edge/[0.12] bg-neutral-900/95 px-2 py-1 text-left text-neutral-200 shadow-sm"
          title={text}
        >
          <span className="shrink-0 rounded bg-amber-500/15 px-1 py-px text-10 font-medium text-amber-300">
            {t('tasks.convRecapTag')}
          </span>
          <MarqueeText text={text} className="min-w-0 flex-1" />
        </button>
      )}
    </div>
  );
}

const sameStringMap = (
  a: ReadonlyMap<string, string> | undefined,
  b: ReadonlyMap<string, string> | undefined,
): boolean => {
  if (a === b) return true;
  if (!a || !b || a.size !== b.size) return false;
  for (const [k, v] of a) if (b.get(k) !== v) return false;
  return true;
};

type ConvUnit = ReturnType<typeof convUnits>[number];

const sameUnit = (a: ConvUnit, b: ConvUnit): boolean => {
  if (a.kind !== b.kind) return false;
  if (a.kind === 'rewind') return b.kind === 'rewind' && a.key === b.key && a.count === b.count;
  if (a.kind === 'entry') return b.kind === 'entry' && a.entry === b.entry;
  if (b.kind !== 'group') return false;
  const ga = a.group;
  const gb = b.group;
  return (
    ga.key === gb.key &&
    ga.at === gb.at &&
    ga.agentId === gb.agentId &&
    ga.agentType === gb.agentType &&
    ga.segs.length === gb.segs.length &&
    ga.segs.every((seg, i) => seg === gb.segs[i])
  );
};

/** 单个渲染单元（含 ConvRowGate）：会话外状态（状态总线/面板）刷新整棵树时，
 *  未变单元在这里直接跳过，不再逐个重跑行门与气泡渲染。 */
const ConvUnitRow = memo(
  function ConvUnitRow({
    unit,
    eager,
    sessionId,
    projectId,
    harness,
    selecting,
    picked,
    coarse,
    isOpen,
    toggleOpen,
    rowProps,
    groupPickedCount,
    groupAllPicked,
    toggleGroup,
    togglePick,
    commandInfoOf,
    setLightbox,
    fb,
    refreshMessages,
    agentNames,
    agentModels,
    rootRef,
    onOpenWidget,
  }: {
    unit: ConvUnit;
    eager: boolean;
    sessionId: string;
    projectId: number;
    harness: string;
    selecting: boolean;
    picked: ReadonlySet<string>;
    coarse: boolean;
    isOpen: (key: string) => boolean;
    toggleOpen: (key: string) => void;
    rowProps: (key: string) => React.HTMLAttributes<HTMLDivElement>;
    groupPickedCount: (segs: readonly ConvEntry[]) => number;
    groupAllPicked: (segs: readonly ConvEntry[]) => boolean;
    toggleGroup: (segs: readonly ConvEntry[]) => void;
    togglePick: (key: string) => void;
    commandInfoOf: (sigil: CmdSigil, name: string) => CmdInfo | undefined;
    setLightbox: (file: UploadFile | null) => void;
    fb: ActionFeedback;
    refreshMessages: () => Promise<void>;
    agentNames?: ReadonlyMap<string, string>;
    agentModels?: ReadonlyMap<string, string>;
    rootRef: RefObject<HTMLDivElement | null>;
    onOpenWidget?: (key: string) => void;
  }) {
    const t = useT();
    if (unit.kind === 'rewind') {
      return (
        <div className="flex items-center gap-2 py-1 text-10 text-red-300/80">
          <span className="h-px flex-1 border-t border-dashed border-red-500/40" />
          <span className="shrink-0">{t('tasks.convRewindPoint', { n: unit.count })}</span>
          <span className="h-px flex-1 border-t border-dashed border-red-500/40" />
        </div>
      );
    }
    if (unit.kind === 'group') {
      const g = unit.group;
      return (
        <ConvRowGate key={g.key} bodyText={null} eager={eager} rootRef={rootRef}>
          {({ rowRef, active }) => (
            <div ref={rowRef} data-conv-anchor={g.key} className="weave-conv-row group/stack">
              <NarrationStack
                group={g}
                sessionId={sessionId}
                active={active}
                selecting={selecting}
                coarse={coarse}
                isOpen={isOpen}
                toggleOpen={toggleOpen}
                pickedCount={groupPickedCount(g.segs)}
                allPicked={groupAllPicked(g.segs)}
                segPickedKeys={picked}
                onToggleSeg={togglePick}
                onToggleGroup={() => toggleGroup(g.segs)}
                bubbleGestures={rowProps(g.segs[Math.max(0, g.segs.length - 1)]!.key)}
                agentNames={agentNames}
                agentModels={agentModels}
              />
            </div>
          )}
        </ConvRowGate>
      );
    }
    const m = unit.entry;
    if (m.role === 'compaction') {
      return (
        <div className="weave-conv-row flex items-center gap-2 py-1 text-10 text-neutral-600">
          <span className="h-px flex-1 bg-edge/[0.08]" />
          <span className="shrink-0">
            {t('hooks.mindmap.compactTag')} · {formatStamp(m.at)}
          </span>
          <span className="h-px flex-1 bg-edge/[0.08]" />
        </div>
      );
    }
    if (m.role === 'assistant') {
      return (
        <ConvAssistantBubble
          entry={m}
          sessionId={sessionId}
          eager={eager}
          rootRef={rootRef}
          selecting={selecting}
          picked={picked}
          isOpen={isOpen}
          toggleOpen={toggleOpen}
          rowProps={rowProps}
          agentName={m.agentId ? agentNames?.get(m.agentId) : undefined}
          agentModel={m.agentId ? agentModels?.get(m.agentId) : undefined}
          harness={harness}
          projectId={projectId}
          onOpenWidget={onOpenWidget}
        />
      );
    }
    return (
      <ConvUserBubble
        entry={m}
        sessionId={sessionId}
        eager={eager}
        rootRef={rootRef}
        selecting={selecting}
        picked={picked}
        isOpen={isOpen}
        toggleOpen={toggleOpen}
        rowProps={rowProps}
        commandInfoOf={commandInfoOf}
        setLightbox={setLightbox}
        fb={fb}
        refreshMessages={refreshMessages}
      />
    );
  },
  (a, b) => {
    if (!sameUnit(a.unit, b.unit)) return false;
    if (
      a.eager !== b.eager ||
      a.sessionId !== b.sessionId ||
      a.projectId !== b.projectId ||
      a.harness !== b.harness ||
      a.selecting !== b.selecting ||
      a.coarse !== b.coarse ||
      a.toggleOpen !== b.toggleOpen ||
      a.rowProps !== b.rowProps ||
      a.toggleGroup !== b.toggleGroup ||
      a.togglePick !== b.togglePick ||
      a.commandInfoOf !== b.commandInfoOf ||
      a.setLightbox !== b.setLightbox ||
      a.fb !== b.fb ||
      a.refreshMessages !== b.refreshMessages ||
      a.rootRef !== b.rootRef ||
      a.onOpenWidget !== b.onOpenWidget ||
      !sameStringMap(a.agentNames, b.agentNames) ||
      !sameStringMap(a.agentModels, b.agentModels) ||
      a.groupPickedCount !== b.groupPickedCount ||
      a.groupAllPicked !== b.groupAllPicked ||
      (a.selecting && a.picked !== b.picked)
    )
      return false;
    const key =
      a.unit.kind === 'entry'
        ? a.unit.entry.key
        : a.unit.kind === 'group'
          ? a.unit.group.key
          : a.unit.key;
    return a.isOpen(key) === b.isOpen(key);
  },
);

export function ConvThreadView({
  embedded,
  recap,
  cacheReady,
  entries,
  thread,
  outbox,
  windowAnchorKey,
  visible,
  convUnitsList,
  loadingEarlier,
  answerPending,
  generating,
  interrupted,
  failed,
  compacting,
  liveText,
  liveEvent,
  liveOpen,
  setLiveOpen,
  showJump,
  setShowJump,
  sessionId,
  coarse,
  selecting,
  picked,
  isOpen,
  toggleOpen,
  rowProps,
  groupPickedCount,
  groupAllPicked,
  toggleGroup,
  togglePick,
  cancelTap,
  commandInfoOf,
  setLightbox,
  fb,
  refreshMessages,
  queueActions,
  bashQueueIds,
  openQueued,
  setOpenQueued,
  now,
  threadRef,
  contentRef,
  stick,
  userScrolled,
  touching,
  atBottom,
  lastScroll,
  lastAnchor,
  anchorAtTop,
  cancelScrollRestore,
  pull,
  onOpenAnswer,
  agentNames,
  agentModels,
  harness,
  projectId,
  onOpenWidget,
  onNearTop,
}: {
  embedded?: boolean;
  /** 会话回顾正文（无 / 无该面 = null）：悬浮在气泡区顶部，不占布局。 */
  recap: string | null;
  /** 子 agent 名称（agentId → 会话活动里的 description）。 */
  agentNames?: ReadonlyMap<string, string>;
  /** 子 agent 模型（agentId → 会话活动里的 model）。 */
  agentModels?: ReadonlyMap<string, string>;
  harness: string;
  projectId: number;
  onOpenWidget?: (key: string) => void;
  onNearTop?: () => void;
  cacheReady: boolean;
  entries: ConvEntry[] | null;
  thread: ConvEntry[];
  outbox: SessionMessageRow[];
  windowAnchorKey?: string | null;
  visible: ConvEntry[];
  convUnitsList: ReturnType<typeof convUnits>;
  loadingEarlier: boolean;
  answerPending: boolean;
  generating: boolean;
  interrupted: boolean;
  failed: ConvEntry | null;
  compacting: boolean;
  liveText: string | null;
  liveEvent: HookEventRow | null;
  liveOpen: boolean;
  setLiveOpen: Dispatch<SetStateAction<boolean>>;
  showJump: boolean;
  setShowJump: Dispatch<SetStateAction<boolean>>;
  sessionId: string;
  coarse: boolean;
  selecting: boolean;
  picked: ReadonlySet<string>;
  isOpen: (key: string) => boolean;
  toggleOpen: (key: string) => void;
  rowProps: (key: string) => React.HTMLAttributes<HTMLDivElement>;
  groupPickedCount: (segs: readonly ConvEntry[]) => number;
  groupAllPicked: (segs: readonly ConvEntry[]) => boolean;
  toggleGroup: (segs: readonly ConvEntry[]) => void;
  togglePick: (key: string) => void;
  cancelTap: () => void;
  commandInfoOf: (sigil: CmdSigil, name: string) => CmdInfo | undefined;
  setLightbox: (file: UploadFile | null) => void;
  fb: ActionFeedback;
  refreshMessages: () => Promise<void>;
  queueActions: (m: SessionMessageRow) => ReactNode;
  bashQueueIds: ReadonlySet<string>;
  openQueued: string | null;
  setOpenQueued: Dispatch<SetStateAction<string | null>>;
  now: number;
  threadRef: RefObject<HTMLDivElement | null>;
  contentRef: RefObject<HTMLDivElement | null>;
  stick: MutableRefObject<boolean>;
  userScrolled: MutableRefObject<boolean>;
  touching: MutableRefObject<boolean>;
  atBottom: () => boolean;
  lastScroll: MutableRefObject<{ top: number; atBottom: boolean }>;
  lastAnchor: MutableRefObject<{ key: string; offset: number } | null>;
  anchorAtTop: () => { key: string; offset: number } | null;
  cancelScrollRestore: () => void;
  pull: ReturnType<typeof usePullLoad>;
  onOpenAnswer: () => void;
}) {
  const t = useT();
  const gateStoreRef = useRef<ReturnType<typeof createConvGateStore> | null>(null);
  if (!gateStoreRef.current) gateStoreRef.current = createConvGateStore();
  const gateStore = gateStoreRef.current;
  const gatesReady = useSyncExternalStore(gateStore.subscribe, gateStore.isReady, gateStore.isReady);
  const [gateWaitDone, setGateWaitDone] = useState(false);
  useEffect(() => {
    if (!cacheReady) {
      setGateWaitDone(false);
      return;
    }
    if (gatesReady) setGateWaitDone(true);
  }, [cacheReady, gatesReady]);
  const masked = !cacheReady || (!gateWaitDone && !gatesReady);
  const timeline = useMemo(
    () => interleaveOutbox(convUnitsList, outbox, selecting),
    [convUnitsList, outbox, selecting],
  );
  const firstOutboxKey = timeline.find((item) => item.kind === 'outbox')?.key;
  const timelineLayout = useMemo(
    () =>
      timeline.map((item) => ({
        key:
          item.kind === 'outbox'
            ? item.key
            : item.unit.kind === 'entry'
              ? item.unit.entry.key
              : item.unit.kind === 'group'
                ? item.unit.group.key
                : item.unit.key,
        estimate:
          item.kind === 'outbox'
            ? Math.max(72, 72 * item.rows.length)
            : item.unit.kind === 'entry'
              ? Math.min(approxUnitHeight(item.unit), 120)
              : approxUnitHeight(item.unit),
      })),
    [timeline],
  );
  const win = useConvTimelineWindow({
    sessionId,
    items: timelineLayout,
    threadRef,
    contentRef,
    stick,
    userScrolled,
    forceKey: windowAnchorKey ?? null,
  });
  return (
    <div
      className={cn(
        'relative min-h-0 flex-1',
        embedded && 'overflow-hidden rounded border border-edge/[0.1]',
      )}
    >
      {/* 加载态蒙版：半透明盖在气泡区上、拦下滚动与点击（下方气泡的渲染
          过程透出来可见，中央不透明文字区提示加载中 + tips）；加载态覆盖
          缓存到打开对话框那一刻的水位线，补齐落定且气泡画完（双 rAF）与
          行门落定（视口内已激活渲染）就揭走，新消息揭幕后从水位线之后拉。 */}
      {masked && (
        <div
          className="absolute inset-0 z-30 bg-neutral-950/40"
          style={{
            // 边缘平滑过渡：径向遮罩让四周渐隐（中心不透明、靠边淡出），
            // 拦截面仍是整块 inset-0——遮罩只管视觉，手势不受影响
            maskImage: 'radial-gradient(ellipse 80% 80% at center, black 55%, transparent 100%)',
            WebkitMaskImage:
              'radial-gradient(ellipse 80% 80% at center, black 55%, transparent 100%)',
          }}
          onWheel={(e) => e.preventDefault()}
          onTouchMove={(e) => e.preventDefault()}
          onClick={(e) => e.stopPropagation()}
          onMouseDown={(e) => e.stopPropagation()}
          onTouchStart={(e) => e.stopPropagation()}
        >
          <ConvLoadingTip />
        </div>
      )}
      <ConvGateContext.Provider value={gateStore}>
      <div
        ref={threadRef}
        onScroll={() => {
          const el = threadRef.current;
          // 藏起来那一下的 scroll 事件（布局盒已拆、clientHeight 为 0）不算数：
          // 它会把「读到一半」误记成贴底
          if (el && el.clientHeight > 0) {
            const bottom = atBottom();
            lastScroll.current = { top: el.scrollTop, atBottom: bottom };
            setShowJump(
              el.scrollHeight - el.scrollTop - el.clientHeight > 240,
            );
            // 布局性 scroll（迟加载内容撑高把视口顶走）不是用户意图：用户没
            // 滚过时 stick 维持 true，贴底补拍才能接住迟加载（hook userScrolled 注）
            if (!userScrolled.current) stick.current = true;
            else stick.current = bottom;
            // 锚抓拍与 lastScroll 同拍：切走那刻布局盒已拆、事后抓不到，只能滚动时记
            lastAnchor.current = anchorAtTop();
            if (userScrolled.current && el.scrollTop <= NEAR_TOP_LOAD_PX) onNearTop?.();
          }
          cancelTap(); // 手指在滑 = 这一击不算轻点
          pull.syncEdge();
        }}
        onWheel={(e) => {
          // 用户手势滚动（滚轮/触摸）才置位：布局性 scroll 不带手势（hook userScrolled 注）
          userScrolled.current = true;
          cancelScrollRestore();
          pull.wheel(e.deltaY, e.deltaMode);
        }}
        onTouchStart={(e) => {
          userScrolled.current = true;
          cancelScrollRestore();
          touching.current = true;
          pull.touchStart(e.touches[0]?.clientY ?? 0);
        }}
        onTouchMove={(e) => {
          userScrolled.current = true;
          cancelScrollRestore();
          pull.touchMove(e.touches[0]?.clientY ?? 0);
        }}
        onTouchEnd={() => {
          touching.current = false;
          pull.touchEnd();
        }}
        onTouchCancel={() => {
          touching.current = false;
          pull.touchEnd();
        }}
        onPointerDown={(e) => {
          cancelScrollRestore();
          // 点滚动条（目标是滚动容器本身）也算用户滚动：不置位会让 stick 一直
          // 保持 true，虚拟窗口只挂尾部而把视口拖进空白 spacer。
          if (e.target === e.currentTarget) userScrolled.current = true;
        }}
        onKeyDown={(e) => {
          cancelScrollRestore();
          if (
            e.key === 'PageUp' ||
            e.key === 'PageDown' ||
            e.key === 'Home' ||
            e.key === 'End' ||
            e.key === 'ArrowUp' ||
            e.key === 'ArrowDown' ||
            e.key === ' '
          )
            userScrolled.current = true;
        }}
        // 嵌入右栏时右栏本身没有卡片壳（见上面的面板类），气泡区就成了「白底上
        // 一片没有边的对话」——给滚动区自己描一圈（用户报「气泡显示区域没有边框」）。
        // 浮窗/全屏那份外层已经有一圈边框，这里不再叠。
        // 不再让出发送组那一列（`--conv-inset` 已退役）：发送组只占输入框行右下
        // 角，整条高度让位只会在对话区右侧留一条空竖条（2026-11-08 用户截图）；
        // 气泡区用满宽度，右边与控制行（模式/模型）对齐。
        className={cn(
          'isolate min-h-0 h-full overflow-y-auto overflow-x-hidden overscroll-contain',
          // 原生滚动锚定（Chrome/Edge/Firefox）负责视口上方高度变化补偿（懒激活/
          // markdown 重排/图片撑高）；Safari 不支持，由翻页锚 pageAnchor 手动兜底。
          embedded ? 'bg-neutral-950 p-2' : 'pr-1',
        )}
        // 渲染块的高度上限按这个容器算（见 lib/visualization 的 CONV_SCROLLER_ATTR）
        {...{ [CONV_SCROLLER_ATTR]: '' }}
      >
        {/* 拉动位移：正文整体往下让位（transform 不进布局，故不影响翻页时的滚动补偿），
            提示贴在这段空隙里跟着走 */}
        {pull.px > 0 && (
          <div
            aria-hidden
            className="pointer-events-none absolute left-0 right-0 top-1 flex justify-center [overflow-anchor:none]"
            style={{ transform: `translateY(${pull.px}px)` }}
          >
            <span className="text-10 text-neutral-600">{t('tasks.pullMore')}</span>
          </div>
        )}
        <div
          ref={contentRef}
          className="flex min-h-full flex-col space-y-2"
          style={{
            // 悬浮状态条/回顾条在场时内容首尾让位，不被浮层盖住。
            paddingTop: recap ? 30 : undefined,
            paddingBottom: answerPending || generating || interrupted ? 38 : undefined,
            ...(pull.px > 0 ? { transform: `translateY(${pull.px}px)` } : {}),
          }}
        >
        {/* 加载中不摆文字行：蒙版（半透明层 + 居中胶囊）已经提示了，这里再放
            一行只会落在顶部挤开气泡（用户裁决：只留蒙版） */}
        {entries === null ? null : thread.length === 0 && outbox.length === 0 ? (
          <p className="pt-6 text-center text-xs text-neutral-600">
            {t('tasks.messagesEmpty')}
          </p>
        ) : (
          <>
            {loadingEarlier && (
              <p className="flex items-center justify-center gap-1.5 pt-1 text-10 text-neutral-600 [overflow-anchor:none]">
                <Loader2 className="h-3 w-3 animate-spin" />
                {t('tasks.msgEarlier')}
              </p>
            )}
            {visible.length === 0 && (
              <p className="pt-6 text-center text-xs text-neutral-600">
                {t('tasks.convFilterEmpty')}
              </p>
            )}
            {win.topHeight > 0 && (
              <div
                aria-hidden
                className="shrink-0 [overflow-anchor:none]"
                style={{ height: win.topHeight }}
              />
            )}
            {timeline.slice(win.start, win.end + 1).map((item) => {
              if (item.kind === 'outbox') {
                return (
                  <div
                    key={item.key}
                    ref={(el) => win.bindRow(item.key, el)}
                  >
                    <ConvOutbox
                      outbox={item.rows}
                      answerPending={answerPending && item.key === firstOutboxKey}
                      bashQueueIds={bashQueueIds}
                      openQueued={openQueued}
                      setOpenQueued={setOpenQueued}
                      now={now}
                      queueActions={queueActions}
                    />
                  </div>
                );
              }
              const unit = item.unit;
              const key =
                unit.kind === 'entry'
                  ? unit.entry.key
                  : unit.kind === 'group'
                    ? unit.group.key
                    : unit.key;
              return (
                <div key={key} ref={(el) => win.bindRow(key, el)}>
                  <ConvUnitRow
                    unit={unit}
                    eager
                    sessionId={sessionId}
                    projectId={projectId}
                    harness={harness}
                    selecting={selecting}
                    picked={picked}
                    coarse={coarse}
                    isOpen={isOpen}
                    toggleOpen={toggleOpen}
                    rowProps={rowProps}
                    groupPickedCount={groupPickedCount}
                    groupAllPicked={groupAllPicked}
                    toggleGroup={toggleGroup}
                    togglePick={togglePick}
                    commandInfoOf={commandInfoOf}
                    setLightbox={setLightbox}
                    fb={fb}
                    refreshMessages={refreshMessages}
                    agentNames={agentNames}
                    agentModels={agentModels}
                    rootRef={threadRef}
                    onOpenWidget={onOpenWidget}
                  />
                </div>
              );
            })}
            {win.bottomHeight > 0 && (
              <div
                aria-hidden
                className="shrink-0 [overflow-anchor:none]"
                style={{ height: win.bottomHeight }}
              />
            )}
          </>
        )}
        </div>
      </div>
      </ConvGateContext.Provider>

      {/* 「滚到最下」：上翻超过 240px 才显（onScroll 置态）。absolute 挂 relative
          壳（与状态条同层）右下角——点击贴底，跟随逻辑接管。 */}
      {showJump && (
        <button
          type="button"
          aria-label={t('tasks.convJumpBottom')}
          onClick={() => {
            const el = threadRef.current;
            if (!el) return;
            stick.current = true;
            userScrolled.current = false;
            cancelScrollRestore();
            el.scrollTop = el.scrollHeight;
            setShowJump(false);
          }}
          className={cn(
            'absolute right-3 z-20 flex h-8 w-8 items-center justify-center rounded-full border border-edge/[0.12] bg-neutral-900/90 text-neutral-400 shadow-mac transition-colors hover:text-neutral-200',
            (answerPending || generating || interrupted) ? 'bottom-12' : 'bottom-2',
          )}
        >
          <ChevronDown className="h-4 w-4" />
        </button>
      )}

      {recap && <ConvRecapStrip sessionId={sessionId} text={recap} embedded={embedded} />}

      <ConvStatusStrip
        answerPending={answerPending}
        generating={generating}
        interrupted={interrupted}
        failed={failed}
        compacting={compacting}
        liveText={liveText}
        liveEvent={liveEvent}
        liveOpen={liveOpen}
        setLiveOpen={setLiveOpen}
        embedded={embedded}
        onOpenAnswer={onOpenAnswer}
      />
    </div>
  );
}
