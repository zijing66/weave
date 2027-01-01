import { memo, useEffect, useRef, useState, type RefObject } from 'react';
import type { ModelAliasTarget } from '@weavecode/harness';
import {
  AlertTriangle,
  Bell,
  BellRing,
  Check,
  Copy,
  Eye,
  FileWarning,
  HelpCircle,
  MessageSquareText,
  MonitorPlay,
  Pencil,
  Power,
  Share2,
  SquareTerminal,
  Trash2,
} from 'lucide-react';
import type {
  MessagingCapability,
  PendingQuestionEntry,
  SessionRow,
  SessionWatchRow,
} from '@/lib/api';
import type { ActionState } from '@/lib/action-feedback';
import { cn } from '@/lib/utils';
import { getDispatchDrag } from '@/lib/dnd';
import { sessionLabel } from '@/lib/hook-payload';
import { useHarnessCatalog } from '@/lib/harness-catalog';
import { visualOf } from '@/lib/harness-visuals';
import { useT } from '@/i18n/I18nProvider';
import { Badge } from '@/components/ui/badge';
import { Input } from '../ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { Dialog } from '@/components/ui/dialog';
import { useSessionProjectContext } from '@/hooks/use-session-project-context';
import { SessionContextMeta } from './SessionContextMeta';
import { AgentBadge } from '@/components/AgentBadge';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import {
  STATUS_BADGE,
  STATUS_KEY,
  isClosedSessionStatus,
  type SessionStatus,
} from './session-status';
import { hasUpdateOf, prefetchConvCache, webTerminalAvailabilityOf } from './conv-model';
import { SessionStatusIcon } from './SessionStatusIcon';
import { messageSignalOf, messageSignalTooltip, modelDisplayOf } from './session-list-model';
import { SessionGitBadge, SessionResourceChip, ShareBadgeMenu, WorktreeBadge } from './session-row-extras';
import { requestPreviewTab, useSessionPreviewActive, useSessionPreviewTarget } from '@/components/preview/session-preview-store';

/** 行内动作按钮（常显示、20×20 正方形描边——与项目卡按钮同款视觉）。 */
const ACTION_BTN =
  'inline-flex h-5 w-5 shrink-0 items-center justify-center rounded border border-edge/[0.08] bg-edge/[0.02] text-neutral-500 transition-colors hover:border-edge/[0.16] hover:bg-edge/[0.08] hover:text-neutral-200';

/** 一行会话卡：分块内与散行共用同一份 JSX，位次容器由外层决定。
 *  `archived` = 已收纳区的行：整体灰色调（还在，但不常看）。 */
function SessionRowCardInner({
  row: s,
  status,
  selected,
  archived = false,
  highlight,
  dropping,
  editing,
  draft,
  copied,
  capability,
  watch,
  inflight,
  failedDeliveries,
  unread,
  openTermState,
  closePaneState,
  watchState,
  deleteState,
  question,
  draftUnsent,
  lastSeenText,
  remainingText,
  webMode,
  modelCatalog,
  inputRef,
  shareMenuOpen,
  onSelect,
  onRenameStart,
  onRenameDraftChange,
  onRenameCommit,
  onRenameCancel,
  onCopyId,
  onDropHover,
  onDropDispatch,
  onOpenTerminal,
  onClosePane,
  onAnswerOpen,
  onWatchOpen,
  onDelete,
  onShareMenuToggle,
  onShareManage,
  onShareCleared,
}: {
  row: SessionRow;
  status: SessionStatus;
  selected: boolean;
  archived?: boolean;
  highlight: boolean;
  dropping: boolean;
  editing: boolean;
  draft: string;
  copied: boolean;
  capability: MessagingCapability | undefined;
  watch: SessionWatchRow | undefined;
  inflight: number;
  failedDeliveries: number;
  unread: number;
  openTermState: ActionState;
  closePaneState: ActionState;
  watchState: ActionState;
  deleteState: ActionState;
  question: PendingQuestionEntry | undefined;
  draftUnsent: boolean;
  lastSeenText: string;
  remainingText: string | null;
  webMode: boolean;
  modelCatalog: Record<string, ModelAliasTarget[]>;
  inputRef: RefObject<HTMLInputElement | null>;
  shareMenuOpen: boolean;
  onSelect: () => void;
  onRenameStart: () => void;
  onRenameDraftChange: (value: string) => void;
  onRenameCommit: () => void;
  onRenameCancel: () => void;
  onCopyId: () => void;
  onDropHover: (active: boolean) => void;
  onDropDispatch: (dispatchId: number) => void;
  onOpenTerminal: () => void;
  onClosePane: () => void;
  onAnswerOpen: () => void;
  onWatchOpen: () => void;
  onDelete: () => void;
  onShareMenuToggle: () => void;
  onShareManage: () => void;
  onShareCleared: () => void;
}) {
  const t = useT();
  const harnessCatalog = useHarnessCatalog();
  const metaAvailable = s.placeholder !== true;
  const [metaOpen, setMetaOpen] = useState(false);
  const metaOpenRef = useRef(false);
  metaOpenRef.current = metaOpen;
  const metaPinnedRef = useRef(false);
  const metaHoverTimer = useRef<number | null>(null);
  const metaCloseTimer = useRef<number | null>(null);
  const longPressTimer = useRef<number | null>(null);
  const longPressStart = useRef<{ x: number; y: number } | null>(null);
  const suppressClickUntil = useRef(0);
  const metaQuery = useSessionProjectContext(s.sessionId, metaAvailable);
  const metaTitle = sessionLabel(s.title, s.sessionId);
  const metaStatusLabel = t(STATUS_KEY[status]);
  const metaCount = metaQuery.data?.derived ? 0 : (metaQuery.data?.projects.length ?? 0);
  const metaVisual = visualOf(s.harness ? harnessCatalog.get(s.harness)?.styleToken : null);
  const clearMetaHover = (): void => {
    if (metaHoverTimer.current != null) window.clearTimeout(metaHoverTimer.current);
    metaHoverTimer.current = null;
  };
  const clearMetaClose = (): void => {
    if (metaCloseTimer.current != null) window.clearTimeout(metaCloseTimer.current);
    metaCloseTimer.current = null;
  };
  const openMeta = (pinned: boolean): void => {
    clearMetaHover();
    clearMetaClose();
    metaPinnedRef.current = pinned;
    setMetaOpen(true);
  };
  const closeMeta = (): void => {
    clearMetaHover();
    clearMetaClose();
    metaPinnedRef.current = false;
    setMetaOpen(false);
  };
  const scheduleMetaClose = (): void => {
    if (metaPinnedRef.current || !metaOpenRef.current) return;
    clearMetaClose();
    metaCloseTimer.current = window.setTimeout(() => {
      metaCloseTimer.current = null;
      if (!metaPinnedRef.current) setMetaOpen(false);
    }, 450);
  };
  const scheduleMetaHover = (): void => {
    if (!metaAvailable || editing) return;
    clearMetaClose();
    if (metaOpenRef.current) return;
    clearMetaHover();
    metaHoverTimer.current = window.setTimeout(() => {
      metaHoverTimer.current = null;
      openMeta(false);
    }, 300);
  };
  const clearLongPress = (): void => {
    if (longPressTimer.current != null) window.clearTimeout(longPressTimer.current);
    longPressTimer.current = null;
    longPressStart.current = null;
  };
  useEffect(
    () => () => {
      clearMetaHover();
      clearMetaClose();
      clearLongPress();
    },
    [],
  );
  const previewActive = useSessionPreviewActive(s.sessionId);
  const previewTarget = useSessionPreviewTarget(s.sessionId);
  const modelLabel = modelDisplayOf(
    s,
    s.harness ? (modelCatalog[s.harness] ?? []) : [],
  );
  // 启动条目（未建档实例——卡片要等首条消息的 harness 新建后的卡片）不在状态总线的
  // 账上：恒为「启动中」，等首条消息。它还没有会话身份，改名/订阅/删会话不摆。
  const starting = s.placeholder === true;
  const signal = messageSignalOf({
    failedDeliveries,
    lastTurnFailed: s.lastTurnFailed === true,
    inflight,
    draftUnsent,
  });
  // 「有更新」：服务端已读位置早于最新助手回复；已关闭的会话（进程已不在）不提示
  // （聚焦的会话照常提示——移动端聚焦时对话未加载，不能靠读位置消掉）
  const hasUpdate =
    !isClosedSessionStatus(status) &&
    hasUpdateOf(s.lastReadEventId, s.lastMessageEventId);
  // 待答问题数不含收尾屏（那不是宿主的问题 tab，是整 call 的落定动作）
  const pendingCount = (question?.questions ?? []).filter((q) => !q.submit).length;
  // 转录没了 = `--resume` 接不回来（服务端判；行内提示 + 打开禁用）
  const noTranscript = s.transcriptPresent === false;
  // 确知离线（pidAlive === false；null = 查不到不猜）：虚线框，一眼挑出没在跑的
  const offline = s.pidAlive === false;
  // 卡片钉满行宽：Tooltip 包装是 inline-flex、按内容收缩——内容窄的卡（启动条目）
  // 会缩成内容宽，与其余卡片不齐（移动端全宽列表下明显）。
  return (
    <>
    <Tooltip
      className="w-full"
      label={dropping ? t('tasks.dropTip') : undefined}
    >
      <div
        role="button"
        tabIndex={0}
        // 按下即预取 IndexedDB 对话缓存：点击装配对话时缓存已在飞，冷启动少一拍
        onPointerDown={(e) => {
          void prefetchConvCache(s.sessionId);
          if (e.pointerType !== 'touch' || editing || !metaAvailable) return;
          clearLongPress();
          longPressStart.current = { x: e.clientX, y: e.clientY };
          longPressTimer.current = window.setTimeout(() => {
            longPressTimer.current = null;
            longPressStart.current = null;
            suppressClickUntil.current = Date.now() + 700;
            openMeta(true);
          }, 500);
        }}
        onPointerMove={(e) => {
          const start = longPressStart.current;
          if (!start || longPressTimer.current == null) return;
          if (Math.abs(e.clientX - start.x) > 10 || Math.abs(e.clientY - start.y) > 10) clearLongPress();
        }}
        onPointerUp={clearLongPress}
        onPointerCancel={clearLongPress}
        onPointerEnter={(e) => {
          if (e.pointerType !== 'touch') scheduleMetaHover();
        }}
        onPointerLeave={(e) => {
          if (e.pointerType === 'touch') return;
          clearMetaHover();
          scheduleMetaClose();
        }}
        onFocus={(e) => {
          if (e.target === e.currentTarget && e.currentTarget.matches(':focus-visible')) scheduleMetaHover();
        }}
        onBlur={(e) => {
          if (e.currentTarget.contains(e.relatedTarget as Node | null)) return;
          scheduleMetaClose();
        }}
        onClick={() => {
          if (Date.now() < suppressClickUntil.current) return;
          onSelect();
        }}
        onKeyDown={(e) => {
          if (e.key === 'Enter' || e.key === ' ') {
            e.preventDefault();
            onSelect();
          }
        }}
        onDoubleClick={(e) => {
          // tooltip 承诺「双击改名」——行上直接双击即进编辑（铅笔为 hover 备选）
          e.stopPropagation();
          if (!starting && !editing) onRenameStart();
        }}
        onDragOver={(e) => {
          e.preventDefault();
          onDropHover(true);
        }}
        onDragLeave={() => onDropHover(false)}
        onDrop={(e) => {
          e.preventDefault();
          onDropHover(false);
          const id = getDispatchDrag(e.dataTransfer);
          if (id !== null) onDropDispatch(id);
        }}
        className={cn(
          'group relative flex w-full min-w-0 flex-wrap cursor-pointer items-center gap-x-2 gap-y-1 overflow-hidden rounded-xl border p-2 transition-colors max-lg:select-none',
          // 最新回合报错（尾气泡红框）→ 行红框，优先级最高（2026-12-11 裁决）——
          // 盖过选中与离线虚线，一眼挑出要处理的会话；「有更新」次之（青色呼吸边框）。
          // 聚焦只换卡片底色，不上边框、不闪（与项目卡同口径）。
          status === 'failed'
            ? 'border-red-500/50 bg-red-500/[0.06] weave-question-breath weave-breath-red'
            : hasUpdate
              ? cn(
                  'border-cyan-400/40 hover:border-cyan-400/50 weave-question-breath weave-breath-cyan',
                  selected && 'bg-blue-500/10',
                )
              : selected
                ? 'border-edge/20 bg-blue-500/10'
                : archived
                  ? 'border-edge/[0.06] bg-neutral-950/70 opacity-60 transition-opacity hover:opacity-100'
                  : offline
                    ? 'border-dashed border-edge/30 bg-neutral-900/60 hover:border-edge/40 hover:bg-edge/[0.04]'
                    : 'border-edge/20 bg-neutral-900/50 hover:border-edge/30 hover:bg-edge/[0.04]',
          highlight && 'border-rose-400/70',
          dropping && 'border-dashed border-blue-400/70 bg-blue-500/10',
        )}
      >
        {metaAvailable && !editing && (
          <Tooltip
            label={
              metaCount > 0
                ? `${t('tasks.sessionContextButton')} · ${metaCount}`
                : t('tasks.sessionContextButton')
            }
            side="top"
            align="end"
            className="absolute right-0 top-0 z-10"
          >
            <button
              type="button"
              aria-label={t('tasks.sessionContextButton')}
              onFocus={(e) => {
                if (e.currentTarget.matches(':focus-visible')) scheduleMetaHover();
              }}
              onClick={(e) => {
                e.stopPropagation();
                openMeta(true);
              }}
              className="block h-[18px] w-[18px] overflow-hidden rounded-tr-[11px] focus:outline-none focus-visible:ring-1 focus-visible:ring-inset focus-visible:ring-blue-400"
            >
              <span
                aria-hidden
                className={cn('block h-full w-full opacity-95 transition-opacity group-hover:opacity-100', metaVisual.corner)}
                style={{ clipPath: 'polygon(100% 0, 100% 100%, 0 0)' }}
              />
            </button>
          </Tooltip>
        )}
        {editing ? (
          <>
            <SessionStatusIcon status={status} harness={s.harness} />
            <Input
              ref={inputRef}
              value={draft}
              onChange={(e) => onRenameDraftChange(e.target.value)}
              onBlur={onRenameCommit}
              onKeyDown={(e) => {
                if (e.key === 'Enter') onRenameCommit();
                if (e.key === 'Escape') onRenameCancel();
              }}
              onClick={(e) => e.stopPropagation()}
              placeholder={t('tasks.renamePlaceholder')}
              className="min-w-0 flex-1 rounded border border-blue-500/40 bg-neutral-950 px-1.5 py-0.5 text-xs text-neutral-100 focus:outline-none"
            />
          </>
        ) : (
          <>
            {/* 第 1 行：状态图标 + 名称（占满剩余宽度、过长省略号，tooltip 跟标题
                且可选中复制）+ 悬停操作（shrink-0 同行不折行；basis-full 徽标组强制
                换到第 2 行）。 */}
            <div className="flex w-full min-w-0 items-center gap-2">
              <div className="flex min-w-0 flex-1 items-center gap-2">
                {/* 状态图标：运行中 = harness 跑马灯动效（claude 星芒旋 /
                    codex 六边形脉动），打开/失败 = 同形静态（失败走红框+消息图标，
                    不换状态点），关闭/终止 = 状态点 */}
                <SessionStatusIcon status={status} harness={s.harness} />
                <Tooltip
                  label={metaTitle}
                  interactive
                  className="min-w-0 flex-1"
                >
                  <span className="min-w-0 truncate text-xs font-medium text-neutral-200">
                    {metaTitle}
                  </span>
                </Tooltip>
                {previewTarget && (
                  <Tooltip label={previewActive ? t('tasks.previewLive') : t('preview.open')}>
                    <button
                      type="button"
                      aria-label={t('preview.open')}
                      onClick={(e) => {
                        e.stopPropagation();
                        requestPreviewTab(s.sessionId);
                        onSelect();
                      }}
                      className="inline-flex h-5 shrink-0 items-center justify-center rounded border border-sky-400/40 bg-sky-500/10 px-1.5 text-sky-300 transition-colors hover:bg-sky-500/20"
                    >
                      <MonitorPlay className={cn('h-3 w-3', previewActive && 'animate-pulse')} />
                    </button>
                  </Tooltip>
                )}
              </div>
              <span className="ml-auto flex shrink-0 items-center gap-1 [&_svg]:pointer-events-none">
              {/* 双开告警：同一会话有多个活实例（Web 终端 PTY + 外部终端 resume），
                  两份进程写同一份转录——纯指示，处置走卡片/对话头部的「关闭」。 */}
              {(s.liveInstances ?? 0) > 1 && (
                <Tooltip label={t('tasks.duplicateInstances', { n: s.liveInstances ?? 0 })}>
                  <span className="inline-flex items-center gap-0.5 rounded border border-red-400/40 bg-red-500/10 px-1 py-0.5 text-10 font-semibold leading-none text-red-300">
                    <AlertTriangle className="h-3 w-3" />
                    {s.liveInstances}
                  </span>
                </Tooltip>
              )}
              {/* 只读分享：有分享亮链接徽标（数 = 分享数）；正被观看时旁观眼睛
                  替代——观看比「存在分享」更值得注意，一格一个信号。点击弹小
                  菜单：管理分享 / 全部取消（二次确认后清该会话所有分享）。 */}
              {(s.shareViewers ?? 0) > 0 ? (
                <Tooltip label={t('share.viewing', { n: s.shareViewers ?? 0 })}>
                  <button
                    type="button"
                    data-share-badge-anchor
                    aria-label={t('share.sharedBadge', { n: s.shareCount ?? 0 })}
                    onClick={(e) => {
                      e.stopPropagation();
                      onShareMenuToggle();
                    }}
                    className="inline-flex items-center gap-0.5 rounded border border-sky-400/40 bg-sky-500/10 px-1 py-0.5 text-10 font-semibold leading-none text-sky-300"
                  >
                    <Eye className="h-3 w-3" />
                    {s.shareViewers}
                  </button>
                </Tooltip>
              ) : (s.shareCount ?? 0) > 0 ? (
                <Tooltip label={t('share.sharedBadge', { n: s.shareCount ?? 0 })}>
                  <button
                    type="button"
                    data-share-badge-anchor
                    aria-label={t('share.sharedBadge', { n: s.shareCount ?? 0 })}
                    onClick={(e) => {
                      e.stopPropagation();
                      onShareMenuToggle();
                    }}
                    className="inline-flex items-center gap-0.5 rounded border border-edge/[0.12] bg-edge/[0.04] px-1 py-0.5 text-10 font-semibold leading-none text-neutral-400"
                  >
                    <Share2 className="h-3 w-3" />
                  </button>
                </Tooltip>
              ) : null}
              {/* 菜单挂按钮组尾：锚定查询按「父行内最近锚」找——每行自己的徽标 */}
              {shareMenuOpen && (
                <ShareBadgeMenu
                  sessionId={s.sessionId}
                  shareCount={s.shareCount ?? 0}
                  onManage={onShareManage}
                  onCleared={onShareCleared}
                />
              )}
              {/* 消息信号同一格（与动作按钮同行、贴在按钮组左侧）：同一枚消息图标
                  三态换色，一次只亮一个——失败红 > 在途 amber > 草稿 blue（状态机
                  从后往前：failed 是更靠后的态；草稿在 composer，最靠前）。
                  判据与项目卡共用 messageSignalOf（session-list-model）。
                  纯指示、不可点：对话入口就是行本身。 */}
              {signal && (
                <Tooltip label={messageSignalTooltip(t, signal)}>
                  <span
                    className={cn(
                      'inline-flex shrink-0 items-center gap-0.5 rounded border px-1 py-0.5 text-10 font-semibold leading-none',
                      signal.kind === 'failed'
                        ? 'border-red-400/40 bg-red-500/10 text-red-300'
                        : signal.kind === 'inflight'
                          ? 'border-amber-400/40 bg-amber-500/10 text-amber-300'
                          : 'border-blue-400/40 bg-blue-500/10 text-blue-300',
                    )}
                  >
                    <MessageSquareText className="h-3 w-3" />
                    {signal.kind === 'draft' ? '' : signal.n > 9 ? '9+' : signal.n}
                  </span>
                </Tooltip>
              )}
              {/* 能力位由服务端派生（canOpenTerminal = harness 的 resume 槽有
                  openArgs），这里只渲染它——不自带 harness 白名单；路由侧仍做
                  同样的 501 校验。该会话的宿主进程活着（pidAlive）→ 终端图标
                  转绿：与项目卡同款「有终端在跑」信号。绿即「已开」，按钮一并
                  禁用——再点只会又 spawn 一个宿主进程抢同一会话。loading 的挂法
                  见 TasksPanel（一直挂到转绿），期间同样禁用。 */}
              {s.canOpenTerminal && (() => {
                const avail = webMode ? webTerminalAvailabilityOf(s) : null;
                const webReady = avail === 'live' || avail === 'resume';
                const disabled = webMode
                  ? !webReady || openTermState === 'loading'
                  : noTranscript || !!s.pidAlive || openTermState === 'loading';
                const tip = webMode
                  ? avail === 'busy'
                    ? t('tasks.webTerminalBusy')
                    : avail === 'gone'
                      ? t('tasks.webTerminalGone')
                      : t('tasks.openWebTerminal')
                  : t('tasks.openSessionTerminal');
                return (
                <Tooltip label={tip}>
                <button
                  type="button"
                  disabled={disabled}
                  onClick={(e) => {
                    e.stopPropagation();
                    onOpenTerminal();
                  }}
                  className={cn(
                    ACTION_BTN,
                    // 已打开 / 开启中 / 转录已丢：不吃 hover 反馈（否则看着还能点）
                    disabled &&
                      'disabled:cursor-not-allowed hover:border-edge/[0.08] hover:bg-edge/[0.02] hover:text-neutral-500',
                  )}
                >
                  <FeedbackIcon
                    state={openTermState}
                    className="h-3 w-3"
                    icon={
                      <SquareTerminal
                        className={cn('h-3 w-3', (webMode ? avail === 'live' : s.pidAlive) && 'text-emerald-400')}
                      />
                    }
                  />
                </button>
                </Tooltip>
                );
              })()}
              {/* 关 pane / 退出会话：会话进程活着才出现（没得关就不占位）——
                  关掉 = 宿主随 pane 一起退出，会话行与它的对话照常保留，之后仍
                  可 --resume 接回。判活判不动的（codex / 新鲜会话 pidAlive=null）
                  一律不露，宁可少一个按钮也不给一条恒 409 的路。红色常显 +
                  二次确认（见 TasksPanel 的 closePaneTarget）：杀宿主的键。 */}
              {!!s.pidAlive && (
                <Tooltip label={t('tasks.closePaneTooltip')}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onClosePane();
                    }}
                    className={cn(ACTION_BTN, 'text-red-400 hover:border-red-500/30 hover:bg-red-500/10 hover:text-red-300')}
                  >
                    <FeedbackIcon
                      state={closePaneState}
                      className="h-3 w-3"
                      icon={<Power className="h-3 w-3" />}
                    />
                  </button>
                </Tooltip>
              )}
              {/* 阻塞问答入口：该会话被 AskUserQuestion / 计划 / 权限确认
                  挂起时才出现（无待答不占位）——amber + 问题数角标，点开
                  远程作答弹窗。 */}
              {question && (
                <Tooltip label={t('tasks.answerActiveTooltip', { n: pendingCount })}>
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onAnswerOpen();
                    }}
                    className={cn(
                      ACTION_BTN,
                      'relative',
                      'border-amber-400/40 bg-amber-500/10 text-amber-300 hover:border-amber-400/60 hover:text-amber-200',
                    )}
                  >
                    <HelpCircle className="h-3 w-3 text-amber-300" />
                    <span
                      aria-hidden
                      className="absolute -right-1 -top-1 flex h-3 min-w-3 items-center justify-center rounded-full bg-amber-500 px-0.5 text-8 font-semibold leading-none text-black"
                    >
                      {pendingCount}
                    </span>
                  </button>
                </Tooltip>
              )}
              {/* 对话入口不在这儿：点行本体就把它摆进右栏（`onSelect` 同一实现），
                  这枚按钮曾与行点击重复，已移除；只剩在途消息的角标（行首）。 */}
              {/* 会话提醒订阅：点开选触发类型 + 次数 → 订阅下一条命中的消息。
                  已有订阅 = 铃铛亮起（amber）+ 角标显示**剩余次数**（持久化显
                  ∞）——每 fire 一次刷新即减一，不是初始配置的次数；
                  次数用尽订阅消失、铃铛自然回空。 */}
              {capability?.watch && !starting && (
                <Tooltip
                  label={
                    hasUpdate
                      ? `${t('tasks.hasUpdate')} · ${
                          watch
                            ? t('tasks.watchActiveTooltip', {
                                n: watch.remaining === null ? '∞' : String(watch.remaining),
                              })
                            : t('tasks.watchTooltip')
                        }`
                      : watch
                        ? t('tasks.watchActiveTooltip', {
                            n: watch.remaining === null ? '∞' : String(watch.remaining),
                          })
                        : t('tasks.watchTooltip')
                  }
                >
                  <button
                    type="button"
                    onClick={(e) => {
                      e.stopPropagation();
                      onWatchOpen();
                    }}
                    className={cn(
                      ACTION_BTN,
                      'relative',
                      hasUpdate &&
                        'border-cyan-400/40 bg-cyan-500/10 text-cyan-300 weave-question-breath weave-breath-cyan hover:border-cyan-400/60 hover:bg-cyan-500/20 hover:text-cyan-200',
                    )}
                  >
                  <FeedbackIcon
                    state={watchState}
                    className="h-3 w-3"
                    icon={
                      watch ? (
                        <BellRing
                          className={cn('h-3 w-3', hasUpdate ? 'text-cyan-300' : 'text-amber-300')}
                        />
                      ) : (
                        <Bell className="h-3 w-3" />
                      )
                    }
                  />
                  {hasUpdate && unread > 0 ? (
                    <span
                      aria-hidden
                      className="absolute -right-1.5 -top-1 flex h-3 min-w-3 items-center justify-center rounded-full bg-cyan-500 px-0.5 text-8 font-semibold leading-none text-black"
                    >
                      {unread > 99 ? '99+' : unread}
                    </span>
                  ) : watch ? (
                    <span
                      aria-hidden
                      className="absolute -right-1.5 -top-1 flex h-3 min-w-3 items-center justify-center rounded-full bg-amber-500 px-0.5 text-8 font-semibold leading-none text-black"
                    >
                      {watch.remaining === null ? '∞' : watch.remaining}
                    </span>
                  ) : null}
                  </button>
                </Tooltip>
              )}
              {!starting && (
                <>
                  <Tooltip label={t('tasks.renameTip')}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onRenameStart();
                      }}
                      className={ACTION_BTN}
                    >
                      <Pencil className="h-3 w-3" />
                    </button>
                  </Tooltip>
                  <Tooltip label={copied ? t('tasks.copied') : t('tasks.copySessionId')}>
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        onCopyId();
                      }}
                      className={ACTION_BTN}
                    >
                      {copied ? (
                        <Check className="h-3 w-3 text-emerald-400" />
                      ) : (
                        <Copy className="h-3 w-3" />
                      )}
                    </button>
                  </Tooltip>
                  <Tooltip label={t('tasks.deleteTooltip')}>
                    <button
                      type="button"
                      aria-label={t('tasks.deleteSession')}
                      onClick={(e) => {
                        e.stopPropagation();
                        onDelete();
                      }}
                      className={cn(ACTION_BTN, 'hover:text-red-400')}
                    >
                      <FeedbackIcon
                        state={deleteState}
                        className="h-3 w-3"
                        icon={<Trash2 className="h-3 w-3" />}
                      />
                    </button>
                  </Tooltip>
                </>
              )}
              </span>
            </div>
            {/* 第 2 行：徽标组（basis-full 恒换行，状态 Badge 固定第 2 行） */}
            <div className="flex flex-wrap items-center gap-x-2 gap-y-1 basis-full">
              {s.pendingTitle && (
                <Tooltip label={t('tasks.renamePendingTip')}>
                  <Badge className="shrink-0 bg-amber-900/40 text-amber-300">
                    {t('tasks.pendingTitle')}
                  </Badge>
                </Tooltip>
              )}
              {/* 转录没了：会话行还在（采集出来的），但 `--resume` 接不回来——
                  说在行上，别让人点了才知道（悬停给「怎么补救」）。 */}
              {noTranscript && (
                <Tooltip label={t('tasks.transcriptMissingTip')}>
                  <Badge className="shrink-0 gap-1 bg-rose-900/40 text-rose-300">
                    <FileWarning className="h-3 w-3" />
                    {t('tasks.transcriptMissing')}
                  </Badge>
                </Tooltip>
              )}
              {s.harness && (
                <AgentBadge agent={s.harness} className="shrink-0 px-1 text-10" />
              )}
              <Badge className={cn('shrink-0', STATUS_BADGE[status])}>
                {t(STATUS_KEY[status])}
              </Badge>
              {s.worktree && <WorktreeBadge worktree={s.worktree} />}
              <SessionGitBadge sessionId={s.sessionId} git={s.git} />
              {modelLabel && (
                <Badge
                  title={modelLabel}
                  className="max-w-56 shrink-0 bg-purple-900/40 text-purple-300"
                >
                  <span className="min-w-0 truncate">{modelLabel}</span>
                </Badge>
              )}
              {/* 剩余存活倒计时：服务端 autoDeleteAt 派生（两档——无 prompt 的
                  新会话 1 小时、收到过 prompt 的 n 天），SessionSweeper 过期即清
                  ——按剩余量级走天/时/分三档，到点前给用户留个明白账。 */}
              {s.autoDeleteAt && (
                <Badge className="shrink-0 bg-neutral-800/80 text-neutral-400">
                  {remainingText}
                </Badge>
              )}
            </div>
            {/* 第 3 行：事件数 + 最后更新时刻（头）与资源 CPU·MEM·IO（尾）一头一尾；挤了换行不溢出 */}
            <div className="flex flex-wrap basis-full items-center justify-between gap-x-2 gap-y-1">
              <span className="flex min-w-0 items-center gap-2">
                <span className="truncate text-10 text-neutral-500">
                  {t('tasks.events', { n: s.eventCount ?? 0 })}
                </span>
                {/* 最后更新时刻（lastSeenAt = 最后一条 hook 事件），口径同全局总览会话行 */}
                <span className="truncate text-10 text-neutral-500">
                  {lastSeenText}
                </span>
              </span>
              <SessionResourceChip sessionId={s.sessionId} />
            </div>
          </>
        )}
      </div>
    </Tooltip>
    {metaOpen && metaAvailable && (
      <Dialog
        open
        onClose={closeMeta}
        title={t('tasks.sessionContextButton')}
        width={440}
        zIndex={70}
      >
        <div
          onPointerEnter={(e) => {
            if (e.pointerType !== 'touch') clearMetaClose();
          }}
          onPointerLeave={(e) => {
            if (e.pointerType !== 'touch') scheduleMetaClose();
          }}
          onFocusCapture={clearMetaClose}
        >
          <SessionContextMeta
            sessionId={s.sessionId}
            title={metaTitle}
            status={s.placeholder === true ? 'placeholder' : status}
            statusLabel={metaStatusLabel}
            harness={s.harness}
            view={metaQuery.data}
            loading={metaQuery.isLoading}
            error={metaQuery.isError ? (metaQuery.error instanceof Error ? metaQuery.error.message : String(metaQuery.error)) : null}
            copied={copied}
            onCopyId={onCopyId}
          />
        </div>
      </Dialog>
    )}
    </>
  );
}

export const SessionRowCard = memo(
  SessionRowCardInner,
  (a, b) =>
    a.row === b.row &&
    a.status === b.status &&
    a.selected === b.selected &&
    a.archived === b.archived &&
    a.highlight === b.highlight &&
    a.dropping === b.dropping &&
    a.editing === b.editing &&
    a.draft === b.draft &&
    a.copied === b.copied &&
    a.capability === b.capability &&
    a.watch === b.watch &&
    a.inflight === b.inflight &&
    a.failedDeliveries === b.failedDeliveries &&
    a.unread === b.unread &&
    a.openTermState === b.openTermState &&
    a.closePaneState === b.closePaneState &&
    a.watchState === b.watchState &&
    a.deleteState === b.deleteState &&
    a.question === b.question &&
    a.draftUnsent === b.draftUnsent &&
    a.lastSeenText === b.lastSeenText &&
    a.remainingText === b.remainingText &&
    a.webMode === b.webMode &&
    a.inputRef === b.inputRef &&
    a.shareMenuOpen === b.shareMenuOpen &&
    modelDisplayOf(a.row, a.row.harness ? (a.modelCatalog[a.row.harness] ?? []) : []) ===
      modelDisplayOf(b.row, b.row.harness ? (b.modelCatalog[b.row.harness] ?? []) : []),
);
