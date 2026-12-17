import { Loader2 } from 'lucide-react';
import type { PendingQuestion } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';

export function AnswerFooter({
  submitStep,
  unansweredCount,
  busy,
  onAnswer,
}: {
  submitStep: PendingQuestion;
  unansweredCount: number;
  busy: boolean;
  onAnswer: (questionKey: string, options: number[], text?: string) => void;
}) {
  const t = useT();
  return (
    <div className="mt-2 flex flex-wrap items-center gap-2 border-t border-edge/[0.06] pt-2">
      {unansweredCount > 0 && (
        <span className="min-w-0 flex-1 text-10 leading-relaxed text-amber-300/80">
          {t('tasks.answerIncomplete', { n: unansweredCount })}
        </span>
      )}
      <div className="ml-auto flex shrink-0 items-center gap-2">
        {submitStep.options.map((opt, i) => (
          <button
            key={i}
            type="button"
            // 首行 = 「Submit answers」（未答完禁用）；其余 = 取消一类收尾动作。
            disabled={busy || (i === 0 && unansweredCount > 0)}
            onClick={() => onAnswer(submitStep.key, [i])}
            className={cn(
              'flex items-center gap-1 rounded px-2.5 py-1 text-11 font-medium transition-colors disabled:opacity-40',
              i === 0
                ? 'bg-blue-700/80 text-white hover:bg-blue-600'
                : 'border border-edge/[0.08] bg-edge/[0.02] text-neutral-300 hover:bg-edge/[0.08]',
            )}
          >
            {opt.label}
            {busy && i === 0 && <Loader2 className="h-3 w-3 animate-spin" />}
          </button>
        ))}
      </div>
    </div>
  );
}
