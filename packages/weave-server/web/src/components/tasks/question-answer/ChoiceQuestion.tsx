import { Check, Loader2 } from 'lucide-react';
import type { PendingQuestion } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';

export function ChoiceQuestion({
  q,
  sel,
  draft,
  busy,
  hasSubmitStep,
  onToggle,
  onSelect,
  onText,
  onAnswer,
}: {
  q: PendingQuestion;
  sel: number[];
  draft: string;
  busy: boolean;
  hasSubmitStep: boolean;
  onToggle: (q: PendingQuestion, i: number) => void;
  onSelect: (q: PendingQuestion, i: number) => void;
  onText: (key: string, value: string) => void;
  onAnswer: (questionKey: string, options: number[], text?: string) => void;
}) {
  const t = useT();
  return (
    <ul className="mt-2 space-y-1">
      {q.options.map((opt, i) => {
        const chosen = sel.includes(i);
        const index = (
          <span
            className={cn(
              'mt-0.5 flex h-4 w-4 shrink-0 items-center justify-center rounded border text-10 font-semibold leading-none',
              chosen
                ? 'border-blue-400/40 bg-blue-500/15 text-blue-200'
                : 'border-edge/15 bg-neutral-950 text-neutral-300',
            )}
          >
            {i + 1}
          </span>
        );
        // 自定义输入行（宿主「Other」）：文本框；表单形态下选中该行才随文本一起发。
        if (opt.input) {
          return (
            <li key={i}>
              <div
                onClick={() => onSelect(q, i)}
                className={cn(
                  'flex items-center gap-2 rounded-lg border px-2.5 py-1.5',
                  chosen
                    ? 'border-blue-400/50 bg-blue-500/10'
                    : 'border-edge/[0.06] bg-edge/[0.02]',
                )}
              >
                {hasSubmitStep ? (
                  <button
                    type="button"
                    disabled={busy}
                    onClick={(e) => {
                      e.stopPropagation();
                      onToggle(q, i);
                    }}
                    aria-label={opt.label}
                    className="shrink-0 disabled:opacity-50"
                  >
                    {index}
                  </button>
                ) : (
                  index
                )}
                {/* label 与 placeholder 不同时（如 plan 反馈行：label 是
                    动作名、placeholder 是输入提示）把 label 摆出来 */}
                {opt.description && (
                  <span className="shrink-0 text-11 text-neutral-400">
                    {opt.label}
                  </span>
                )}
                <Input
                  value={draft}
                  disabled={busy}
                  aria-label={opt.label}
                  placeholder={opt.description ?? opt.label}
                  onChange={(e) => {
                    onText(q.key, e.target.value);
                    if (hasSubmitStep) onSelect(q, i);
                  }}
                  onKeyDown={(e) => {
                    if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                    if (e.key !== 'Enter' || busy) return;
                    e.preventDefault();
                    // 单击即答形态：输入行自带发送键（规格给收尾键）
                    if (!hasSubmitStep && draft.trim()) onAnswer(q.key, [i], draft);
                  }}
                  className="min-w-0 flex-1 rounded border border-edge/[0.08] bg-neutral-950 px-1.5 py-0.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-edge/20 focus:outline-none disabled:opacity-50"
                />
                {!hasSubmitStep && (
                  <button
                    type="button"
                    disabled={busy || !draft.trim()}
                    onClick={() => onAnswer(q.key, [i], draft)}
                    className="shrink-0 rounded bg-blue-700/80 px-2 py-0.5 text-10 font-medium text-white transition-colors hover:bg-blue-600 disabled:opacity-40"
                  >
                    {t('tasks.answerSend')}
                  </button>
                )}
                {busy && (
                  <Loader2 className="h-3 w-3 shrink-0 animate-spin text-blue-300" />
                )}
              </div>
            </li>
          );
        }
        return (
          <li key={i}>
            <button
              type="button"
              disabled={busy}
              // 单击即答形态整行即提交；表单形态只有 chat 行走位
              // （按下即结束整 call，服务端拼到该键即断），其余是勾选。
              onClick={() => (hasSubmitStep && !opt.chat ? onToggle(q, i) : onAnswer(q.key, [i]))}
              className={cn(
                'flex w-full items-start gap-2 rounded-lg border px-2.5 py-1.5 text-left transition-colors disabled:opacity-50',
                chosen
                  ? 'border-blue-400/50 bg-blue-500/10'
                  : 'border-edge/[0.06] bg-edge/[0.02] hover:border-blue-400/40 hover:bg-blue-500/10',
              )}
            >
              {index}
              <span className="min-w-0 flex-1">
                <span className="block text-xs text-neutral-200">{opt.label}</span>
                {opt.description && (
                  <span className="mt-0.5 block text-10 leading-relaxed text-neutral-500">
                    {opt.description}
                  </span>
                )}
              </span>
              {(chosen || busy) && (
                <span className="mt-0.5 flex shrink-0 items-center gap-1">
                  {chosen && !opt.chat && (
                    <Check className="h-3 w-3 text-blue-300" />
                  )}
                  {busy && (
                    <Loader2 className="h-3 w-3 animate-spin text-blue-300" />
                  )}
                </span>
              )}
            </button>
          </li>
        );
      })}
    </ul>
  );
}
