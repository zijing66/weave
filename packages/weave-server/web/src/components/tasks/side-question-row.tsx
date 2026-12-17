import type React from 'react';
import { AlertTriangle, Check, ChevronDown, ChevronRight, Copy, Loader2 } from 'lucide-react';
import type { SideQuestionRow } from '@/lib/api';
import { AssistantMarkdown } from '@/components/ui/assistant-markdown';
import { Tooltip } from '@/components/ui/tooltip';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { stamp } from './side-question-model';

/** 多选态折叠条旁的勾选框（点击面是整条，这里只显示状态）。 */
function CheckBox({ on }: { on: boolean }) {
  return (
    <span
      className={cn(
        'inline-flex h-3.5 w-3.5 shrink-0 items-center justify-center rounded border',
        on ? 'border-blue-400 bg-blue-500 text-white' : 'border-neutral-600 bg-neutral-900',
      )}
    >
      {on && <Check className="h-2.5 w-2.5" strokeWidth={3} />}
    </span>
  );
}

/** 一根旁路折叠条：头部一行（时刻 + 问句摘要 + 状态），点开才是完整问答。 */
export function SideQuestionRowItem({
  row,
  open,
  selecting,
  picked,
  onToggleOpen,
  onCopy,
  rowProps,
}: {
  row: SideQuestionRow;
  open: boolean;
  selecting: boolean;
  picked: boolean;
  onToggleOpen: () => void;
  onCopy: () => void;
  rowProps: React.HTMLAttributes<HTMLLIElement>;
}) {
  const t = useT();
  return (
    <li
      {...rowProps}
      className={cn(
        'rounded-lg border transition-colors',
        selecting && picked
          ? 'border-blue-500/40 bg-blue-500/[0.06]'
          : 'border-edge/[0.06] bg-edge/[0.02]',
        selecting && 'select-none',
      )}
    >
      <div className="flex items-center gap-1.5 px-2 py-1.5">
        {selecting ? (
          <>
            <CheckBox on={picked} />
            <span className="shrink-0 text-10 text-neutral-600">
              {stamp(row.askedAt)}
            </span>
            <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
              {row.question}
            </span>
          </>
        ) : (
          <>
            <button
              type="button"
              aria-expanded={open}
              onClick={onToggleOpen}
              className="flex min-w-0 flex-1 items-center gap-1.5 text-left"
            >
              {open ? (
                <ChevronDown className="h-3 w-3 shrink-0 text-neutral-500" />
              ) : (
                <ChevronRight className="h-3 w-3 shrink-0 text-neutral-500" />
              )}
              <span className="shrink-0 text-10 text-neutral-600">
                {stamp(row.askedAt)}
              </span>
              <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
                {row.question}
              </span>
            </button>
            <Tooltip label={t('tasks.convCopy')}>
              <button
                type="button"
                aria-label={t('tasks.convCopy')}
                onClick={onCopy}
                className="shrink-0 rounded p-0.5 text-neutral-600 transition-colors hover:text-neutral-200"
              >
                <Copy className="h-3 w-3" />
              </button>
            </Tooltip>
          </>
        )}
        {row.status === 'pending' && (
          <Tooltip label={t('tasks.sidePending')}>
            <span className="shrink-0">
              <Loader2 className="h-3 w-3 animate-spin text-neutral-500" />
            </span>
          </Tooltip>
        )}
        {row.status === 'timeout' && (
          <Tooltip label={t('tasks.sideTimeout')}>
            <span className="shrink-0">
              <AlertTriangle className="h-3 w-3 text-amber-400/80" />
            </span>
          </Tooltip>
        )}
      </div>
      {open && (
        <div className="flex flex-col gap-1 px-2 pb-2">
          {/* 问与答都走对话里那套 markdown 预览（同一个渲染器），
              `pre-wrap` 只下到 `<p>` 上保段落里的软换行——挂外层会把
              react-markdown 在块之间吐的 `\n` 文本节点也当换行，段距多一整空行 */}
          <div className="break-words rounded-lg bg-edge/[0.04] px-2 py-1 text-xs text-neutral-200 [&_p]:whitespace-pre-wrap">
            <AssistantMarkdown text={row.question} />
          </div>
          {row.status === 'answered' ? (
            <div className="break-words rounded-lg border border-violet-400/20 bg-violet-500/[0.06] px-2 py-1 text-xs leading-relaxed text-neutral-300 [&_p]:whitespace-pre-wrap">
              <AssistantMarkdown text={row.answer ?? ''} />
            </div>
          ) : (
            <p
              className={cn(
                'flex items-center gap-1 px-2 text-11',
                row.status === 'pending'
                  ? 'text-neutral-500'
                  : 'text-amber-300/80',
              )}
            >
              {row.status === 'pending' && (
                <Loader2 className="h-3 w-3 animate-spin" />
              )}
              {row.status === 'pending'
                ? t('tasks.sidePending')
                : t('tasks.sideTimeout')}
            </p>
          )}
        </div>
      )}
    </li>
  );
}
