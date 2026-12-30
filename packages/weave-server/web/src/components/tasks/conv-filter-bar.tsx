import {
  Activity,
  GitMerge,
  MessageCircleQuestion,
  Minus,
  RotateCcw,
  Search,
  SquareTerminal,
  Workflow,
  X,
} from 'lucide-react';
import type { MessagingCapability, SessionActivity } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { Input } from '@/components/ui/input';
import { CONV_FILTERS, type ConvFilter } from './conv-model';
import { ActivityButton } from './activity-strip';
import type { ConvWorktree } from './conv-panel-header';

/** 历史过滤行 + 功能按钮排（旁路/Web 终端/事件链/扩展日志/worktree 通道/活动
 *  开关/挂起与关闭）。整行归「Web 终端要盖住的区域」。 */
export function ConvFilterBar({
  filter,
  setFilter,
  textFilter,
  setTextFilter,
  harness,
  unitCount,
  embedded,
  pane,
  capability,
  webTerminal,
  onOpenSide,
  onOpenChain,
  onOpenPaneChain,
  onOpenExtExec,
  worktree,
  fb,
  onRetryWorktree,
  onRepairWorktree,
  sessionId,
  activityShown,
  onToggleActivity,
  widgetCount,
  sessionActivity,
  onMinimize,
  onRequestClose,
}: {
  filter: ConvFilter;
  setFilter: (filter: ConvFilter) => void;
  textFilter: string;
  setTextFilter: (text: string) => void;
  harness: string;
  unitCount: number;
  embedded?: boolean;
  pane?: boolean;
  capability: MessagingCapability;
  webTerminal?: { available: boolean; onOpen: () => void } | null;
  onOpenSide: () => void;
  onOpenChain?: () => void;
  onOpenPaneChain: () => void;
  onOpenExtExec: () => void;
  worktree: ConvWorktree | null | undefined;
  fb: ActionFeedback;
  onRetryWorktree: () => void;
  onRepairWorktree: () => void;
  sessionId: string;
  activityShown: boolean;
  onToggleActivity: () => void;
  widgetCount: number;
  sessionActivity: SessionActivity | null;
  onMinimize?: () => void;
  onRequestClose: () => void;
}) {
  const t = useT();
  return (
    <div className="mt-1 mb-2 flex shrink-0 flex-col gap-1">
      <div className="conv-filter-bar flex items-center gap-1 max-lg:overflow-x-auto">
      {CONV_FILTERS.map((f) => (
        <button
          key={f}
          type="button"
          onClick={() => setFilter(f)}
          className={cn(
            'shrink-0 whitespace-nowrap rounded border px-1.5 py-0.5 text-10 transition-colors',
            filter === f
              ? 'border-blue-500/40 bg-blue-500/10 text-blue-300'
              : 'border-edge/[0.08] text-neutral-500 hover:text-neutral-300',
          )}
        >
          {f === 'all'
            ? t('tasks.convFilterAll')
            : f === 'user'
              ? t('tasks.convFilterSent')
              : f === 'remote'
                ? t('tasks.convFilterRemote')
                : harness}
        </button>
      ))}
      <span className="ml-auto shrink-0 whitespace-nowrap text-10 text-neutral-600">
        {t('tasks.convCount', { n: unitCount })}
      </span>
      <div className="flex shrink-0 items-center gap-1">
        {/* 嵌入形态：事件链不再占右栏，从这枚按钮开成弹窗 */}
        {embedded && (
          <>
            {/* 旁路会话（claude 的 /btw）：能力面没有这种机制就不渲染 */}
            {capability.sideQuestion && (
              <button
                type="button"
                aria-label={t('tasks.sideTitle')}
                onClick={onOpenSide}
                className="conv-icon-btn inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
              >
                <MessageCircleQuestion className="h-3 w-3 text-violet-400" />
                <span className="conv-toolbar-label max-lg:hidden">{t('tasks.sideTitle')}</span>
              </button>
            )}
            {webTerminal && (
              <button
                type="button"
                aria-label={t('tasks.openWebTerminal')}
                disabled={!webTerminal.available}
                onClick={webTerminal.onOpen}
                className="conv-icon-btn inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 disabled:cursor-not-allowed disabled:hover:border-edge/[0.08] disabled:hover:text-neutral-400 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
              >
                <SquareTerminal className="h-3 w-3 text-emerald-400" />
                <span className="conv-toolbar-label max-lg:hidden">{t('tasks.webTerminalShort')}</span>
              </button>
            )}
            <button
              type="button"
              aria-label={t('tasks.chainTitle')}
              onClick={pane ? onOpenPaneChain : onOpenChain}
              className="conv-icon-btn inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
            >
              <Activity className="h-3 w-3 text-rose-400" />
              <span className="conv-toolbar-label max-lg:hidden">{t('tasks.chainTitle')}</span>
            </button>
            {/* 扩展执行日志（该会话生效的绑定 + 逐拍记录；SSE 帧驱动） */}
            <button
              type="button"
              aria-label={t('ext.execTitle')}
              onClick={onOpenExtExec}
              className="conv-icon-btn inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.08] px-1.5 py-0.5 text-10 text-neutral-400 transition-colors hover:border-edge/[0.16] hover:text-neutral-200 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
            >
              <Workflow className="h-3 w-3 text-cyan-400" />
              <span className="conv-toolbar-label max-lg:hidden">{t('ext.execTitle')}</span>
            </button>
          </>
        )}
        {/* B5 并回冲突/失败卡的两枚 AI 通道（冲突闭环恒走 AI）：重试恒在，
            修补只在冲突态摆（error 多为环境问题，改派修补不解决问题）。 */}
        {worktree &&
          (worktree.status === 'conflict' || worktree.status === 'error') && (
            <>
              <button
                type="button"
                aria-label={t('tasks.worktreeRetry')}
                disabled={fb.stateOf('wt-retry') === 'loading'}
                onClick={onRetryWorktree}
                className="conv-icon-btn inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/30 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:border-amber-500/50 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
              >
                <FeedbackIcon
                  state={fb.stateOf('wt-retry')}
                  className="h-3 w-3"
                  icon={<RotateCcw className="h-3 w-3" />}
                />
                <span className="conv-toolbar-label max-lg:hidden">{t('tasks.worktreeRetry')}</span>
              </button>
              {worktree.status === 'conflict' && (
                <button
                  type="button"
                  aria-label={t('tasks.worktreeRepair')}
                  disabled={fb.stateOf('wt-repair') === 'loading'}
                  onClick={onRepairWorktree}
                  className="conv-icon-btn inline-flex shrink-0 items-center gap-1 rounded border border-amber-500/30 px-1.5 py-0.5 text-10 text-amber-300 transition-colors hover:border-amber-500/50 disabled:opacity-40 max-lg:h-6 max-lg:w-6 max-lg:justify-center max-lg:px-0"
                >
                  <FeedbackIcon
                    state={fb.stateOf('wt-repair')}
                    className="h-3 w-3"
                    icon={<GitMerge className="h-3 w-3" />}
                  />
                  <span className="conv-toolbar-label max-lg:hidden">{t('tasks.worktreeRepair')}</span>
                </button>
              )}
            </>
          )}
        {/* 会话活动开关（各形态都要——桌面列默认开后得有关得上的入口）：
            紧跟 worktree 通道之后、窗控之前。 */}
        <ActivityButton
          sessionId={sessionId}
          open={activityShown}
          onToggle={onToggleActivity}
          activity={sessionActivity}
          widgetCount={widgetCount}
        />
        {/* 嵌入形态没有挂起/关闭：右栏就是这扇对话，关掉等于把这块地方空出来 */}
        {!embedded && (
          <>
            <button
              type="button"
              aria-label={t('tasks.messagesMinimize')}
              onClick={onMinimize}
              className="rounded p-0.5 text-neutral-500 hover:text-neutral-200"
            >
              <Minus className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              aria-label={t('tasks.messagesClose')}
              onClick={onRequestClose}
              className="rounded p-0.5 text-neutral-500 hover:text-neutral-200"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          </>
        )}
      </div>
      </div>
      <div className="relative flex items-center">
        <Search className="pointer-events-none absolute left-2 h-3 w-3 text-neutral-600" />
        <Input
          value={textFilter}
          onChange={(e) => setTextFilter(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape' || !textFilter) return;
            e.preventDefault();
            e.stopPropagation();
            setTextFilter('');
          }}
          placeholder={t('tasks.convFilterTextPlaceholder')}
          aria-label={t('tasks.convFilterTextPlaceholder')}
          className="h-7 w-full pl-7 pr-7 text-11"
        />
        {textFilter && (
          <button
            type="button"
            aria-label={t('tasks.convFilterTextClear')}
            onClick={() => setTextFilter('')}
            className="absolute right-1.5 flex h-5 w-5 items-center justify-center rounded text-neutral-500 transition-colors hover:text-neutral-200"
          >
            <X className="h-3 w-3" />
          </button>
        )}
      </div>
    </div>
  );
}
