import type { PointerEvent as ReactPointerEvent } from 'react';
import type { Harness } from '@weavecode/core/harness';
import { ExternalLink, Maximize, Minimize, Share2, Undo2, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { SessionStatusIcon } from './SessionStatusIcon';
import type { SessionStatus } from './session-status';

export interface ConvWorktree {
  path: string;
  branch: string;
  status: 'active' | 'merged' | 'conflict' | 'error';
  message?: string;
}

/** 对话面板头部：状态图标 + 标题/项目名（worktree 徽标）+ 右侧分享/全屏/弹出
 *  （pane 形态换成切回/关闭窗控）；浮窗形态整条是拖动把手。 */
export function ConvPanelHeader({
  status,
  harness,
  label,
  projectLabel,
  worktree,
  pane,
  embedded,
  fullscreen,
  onToggleFullscreen,
  onShareOpen,
  onPopout,
  onHandoffDraft,
  onFrameReclaim,
  onFrameClose,
  headerCursor,
  dragEnabled,
  onDragDown,
  onDragMove,
  onDragUp,
}: {
  status: SessionStatus | undefined;
  harness: Harness;
  label: string;
  projectLabel: string;
  worktree: ConvWorktree | null | undefined;
  pane?: boolean;
  embedded?: boolean;
  fullscreen: boolean;
  onToggleFullscreen: () => void;
  onShareOpen: () => void;
  onPopout?: () => void;
  onHandoffDraft: () => void;
  onFrameReclaim?: () => void;
  onFrameClose?: () => void;
  headerCursor?: 'grab' | 'grabbing';
  dragEnabled: boolean;
  onDragDown: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onDragMove: (e: ReactPointerEvent<HTMLDivElement>) => void;
  onDragUp: () => void;
}) {
  const t = useT();
  return (
    <div className="grid shrink-0 grid-cols-[minmax(0,1fr)_auto_auto] items-center gap-x-2 gap-y-2 pb-2 max-lg:gap-x-1 max-lg:gap-y-1 max-lg:pb-1">
    <div
      {...(dragEnabled
        ? {
            onPointerDown: onDragDown,
            onPointerMove: onDragMove,
            onPointerUp: onDragUp,
            onPointerCancel: onDragUp,
          }
        : {})}
      className={cn(
        'contents',
      )}
    >
      <div
        className={cn(
          'col-start-1 row-start-1 flex min-w-0 items-center gap-1.5',
          headerCursor === 'grabbing' && 'cursor-grabbing select-none',
          headerCursor === 'grab' && 'cursor-grab',
        )}
      >
        {/* 与会话列表同一枚状态图标（SessionStatusIcon 唯一渲染点）：跑马灯/静态
            形/状态点三种形态都跟列表一致，不再自画 */}
        <SessionStatusIcon status={status ?? 'open'} harness={harness} />
        <div className="min-w-0">
          <p className="truncate text-xs font-medium text-neutral-200">
            {t('tasks.messagesTitle')} · {label}
          </p>
          <p className="truncate text-10 text-neutral-500">
            {projectLabel}
            {worktree && (
              <Tooltip
                label={
                  worktree.status === 'conflict' || worktree.status === 'error'
                    ? worktree.message ??
                      t(`tasks.worktreeStatus.${worktree.status}` as Parameters<typeof t>[0])
                    : worktree.branch
                }
                className="ml-1.5"
              >
                <span
                  className={cn(
                    'inline-block rounded px-1 align-[1px] text-10 leading-tight',
                    worktree.status === 'active' && 'bg-sky-500/15 text-sky-300',
                    worktree.status === 'merged' && 'bg-emerald-500/15 text-emerald-300',
                    worktree.status === 'conflict' && 'bg-amber-500/15 text-amber-300',
                    worktree.status === 'error' && 'bg-red-500/15 text-red-300',
                  )}
                >
                  {t(
                    `tasks.worktreeStatus.${worktree.status}` as Parameters<typeof t>[0],
                  )}
                </span>
              </Tooltip>
            )}
          </p>
        </div>
      </div>
      {/* 弹出：右上角独立格（与功能按钮排同列右对齐、跨行同右缘）。
          只读分享贴在它左侧——分享是「对外」动作，不混进功能按钮排。
          pane 形态不渲染此格：窗控组占同一格，分享按钮并入那边（见下）。 */}
      {!pane && (onPopout || embedded) && (
        <div className="col-start-3 row-start-1 flex shrink-0 items-center gap-0.5 justify-self-end">
          <button
            type="button"
            aria-label={t('share.dialogTitle')}
            onClick={onShareOpen}
            className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            <Share2 className="h-3.5 w-3.5" />
          </button>
          {/* 全屏：两种形态都能用（嵌入右栏被挤窄时尤其有用）；ESC 也能退。
              与分享同行（用户裁决：右上角、分享右侧），图标四角括线（放大 = 往外、缩小 = 往里）。 */}
          <button
            type="button"
            aria-label={fullscreen ? t('tasks.convExitFullscreen') : t('tasks.convFullscreen')}
            onClick={onToggleFullscreen}
            className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            {fullscreen ? <Minimize className="h-3.5 w-3.5" /> : <Maximize className="h-3.5 w-3.5" />}
          </button>
          {/* 全屏态不摆弹出：整块已是视口铺满，再弹独立窗没有意义 */}
          {onPopout && !fullscreen && (
            <button
              type="button"
              aria-label={t('tasks.panePopout')}
              onClick={() => {
                onHandoffDraft();
                onPopout();
              }}
              className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
            >
              <ExternalLink className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
      {/* 框架页窗控（pane 形态）：头部右上角独立格——切回（留主窗占位）在
          关闭（释放 pane）左侧，分享贴最左（对外动作，不混功能按钮排），
          样式与「弹出」同款镜像（图标反向、桌面带文字、移动端纯图标），
          语义不同不并进功能按钮排。pane 与 embedded 同真时只此一格渲染
          （弹出独立格已让位，防两格同位重叠）。 */}
      {pane && (onFrameReclaim || onFrameClose) && (
        <div className="col-start-3 row-start-1 flex shrink-0 items-center gap-1 justify-self-end">
          {embedded && (
            <button
              type="button"
              aria-label={t('share.dialogTitle')}
              onClick={onShareOpen}
              className="inline-flex shrink-0 items-center rounded p-1 text-neutral-500 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
            >
              <Share2 className="h-3.5 w-3.5" />
            </button>
          )}
          {onFrameReclaim && (
            <Tooltip label={t('tasks.paneReclaim')} className="shrink-0">
              <button
                type="button"
                aria-label={t('tasks.paneReclaim')}
                onClick={() => {
                  onHandoffDraft();
                  onFrameReclaim();
                }}
                className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
              >
                <Undo2 className="h-3 w-3 text-sky-400" />
                <span className="max-lg:hidden">{t('tasks.paneReclaimShort')}</span>
              </button>
            </Tooltip>
          )}
          {onFrameClose && (
            <button
              type="button"
              aria-label={t('tasks.paneClose')}
              onClick={onFrameClose}
              className="inline-flex shrink-0 items-center rounded p-1 text-neutral-400 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
        </div>
      )}
    </div>
    </div>
  );
}
