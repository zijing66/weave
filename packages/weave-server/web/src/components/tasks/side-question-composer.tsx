import type React from 'react';
import { CheckCheck, Image as ImageIcon, Loader2 } from 'lucide-react';
import { Input } from '../ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import type { ActionState } from '@/lib/action-feedback';

/** 旁路弹窗底栏：多选态换工具条（全选/分享/取消），常态是输入框 + 发送。 */
export function SideQuestionComposer({
  selecting,
  pickedCount,
  allPicked,
  threadLen,
  imgState,
  onToggleAll,
  onOpenShareMenu,
  onCancelSelect,
  draft,
  busy,
  onDraftChange,
  onSend,
}: {
  selecting: boolean;
  pickedCount: number;
  allPicked: boolean;
  threadLen: number | null;
  imgState: ActionState;
  onToggleAll: () => void;
  onOpenShareMenu: (e: React.MouseEvent<HTMLButtonElement>) => void;
  onCancelSelect: () => void;
  draft: string;
  busy: boolean;
  onDraftChange: (value: string) => void;
  onSend: () => void;
}) {
  const t = useT();
  if (selecting) {
    return (
      <div className="mt-2 flex shrink-0 flex-wrap items-center gap-x-1.5 gap-y-1">
        <span className="min-w-0 truncate text-11 text-neutral-400">
          {t('tasks.convSelected', { n: pickedCount })}
        </span>
        <div className="ml-auto flex shrink-0 items-center gap-1.5">
          <button
            type="button"
            disabled={threadLen === null || threadLen === 0}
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
          {/* 「复制文本」只在分享菜单里（与对话面板同款——工具条不重复摆） */}
          <Tooltip label={t('tasks.convShare')} side="top">
            <button
              type="button"
              disabled={pickedCount === 0}
              onClick={onOpenShareMenu}
              className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-200 transition-colors hover:border-edge/20 disabled:opacity-40"
            >
              <FeedbackIcon
                state={imgState}
                className="h-3 w-3"
                icon={<ImageIcon className="h-3 w-3" />}
              />
              {t('tasks.convShare')}
            </button>
          </Tooltip>
          <button
            type="button"
            onClick={onCancelSelect}
            className="inline-flex shrink-0 items-center gap-1 rounded border border-edge/[0.1] px-2 py-1 text-11 text-neutral-400 transition-colors hover:border-edge/20 hover:text-neutral-200"
          >
            {t('tasks.convCancel')}
          </button>
        </div>
      </div>
    );
  }
  return (
    <div className="mt-2 flex shrink-0 items-center gap-2">
      <Input
        value={draft}
        disabled={busy}
        placeholder={t('tasks.sidePlaceholder')}
        onChange={(e) => onDraftChange(e.target.value)}
        onKeyDown={(e) => {
          if (e.key !== 'Enter' || e.nativeEvent.isComposing || e.keyCode === 229) return;
          if (e.shiftKey) return;
          e.preventDefault();
          onSend();
        }}
        className="min-w-0 flex-1 rounded border border-edge/[0.08] bg-neutral-950 px-2 py-1 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-edge/20 focus:outline-none disabled:opacity-50"
      />
      <button
        type="button"
        disabled={busy || !draft.trim()}
        onClick={onSend}
        className="flex shrink-0 items-center gap-1 rounded bg-violet-700/80 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-violet-600 disabled:opacity-40"
      >
        {t('tasks.answerSend')}
        {busy && <Loader2 className="h-3 w-3 animate-spin" />}
      </button>
    </div>
  );
}
