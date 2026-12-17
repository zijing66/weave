import { CheckCheck, ChevronDown, ChevronUp, Image as ImageIcon } from 'lucide-react';
import type { ActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { FeedbackIcon } from '@/components/FeedbackIcon';

/** 多选态：composer 换成工具条（投递与挑选是两件事，不并排摆）。窄屏放不下
 *  就整组折到第二行——按钮不等宽也不做横向滚动。 */
export function ConvSelectToolbar({
  sessionId,
  fb,
  pickedCount,
  threadLength,
  allPicked,
  shareMenuUp,
  onToggleAll,
  onOpenShareMenu,
  onCancel,
}: {
  sessionId: string;
  fb: ActionFeedback;
  pickedCount: number;
  threadLength: number;
  allPicked: boolean;
  shareMenuUp: boolean;
  onToggleAll: () => void;
  onOpenShareMenu: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <div className="mt-1 flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1">
      <span className="min-w-0 truncate text-11 text-neutral-400">
        {t('tasks.convSelected', { n: pickedCount })}
      </span>
      <div className="ml-auto flex shrink-0 items-center gap-1.5">
        <button
          type="button"
          disabled={threadLength === 0}
          onClick={onToggleAll}
          className={cn(
            'inline-flex shrink-0 items-center gap-1 rounded border px-2 py-1 text-11 transition-colors disabled:opacity-40',
            allPicked
              ? 'border-blue-500/40 bg-blue-500/10 text-blue-300'
              : 'border-edge/[0.1] text-neutral-200 hover:border-edge/20',
          )}
        >
          <CheckCheck className="h-3 w-3" />
          {t(allPicked ? 'tasks.convDeselectAll' : 'tasks.convSelectAll')}
        </button>
        <button
          type="button"
          disabled={pickedCount === 0}
          onClick={onOpenShareMenu}
          className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-200 transition-colors hover:border-edge/20 disabled:opacity-40"
        >
          <FeedbackIcon
            state={fb.stateOf(`convImg:${sessionId}`)}
            className="h-3 w-3"
            icon={<ImageIcon className="h-3 w-3" />}
          />
          {t('tasks.convShare')}
          {/* 箭头指向菜单实际弹出方向：向下弹（select 常态）朝下、向上弹朝上 */}
          {shareMenuUp ? (
            <ChevronUp className="h-3 w-3 shrink-0 text-neutral-500" />
          ) : (
            <ChevronDown className="h-3 w-3 shrink-0 text-neutral-500" />
          )}
        </button>
        <button
          type="button"
          onClick={onCancel}
          className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200"
        >
          {t('tasks.convCancel')}
        </button>
      </div>
    </div>
  );
}
