import { Check, Loader2 } from 'lucide-react';
import type { PendingQuestion } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Input } from '@/components/ui/input';
import { previewPickOf } from './core';

function previewOption(q: PendingQuestion, i: number) {
  const opt = q.options[i];
  return opt && !opt.input && !opt.chat ? opt : null;
}

export function PreviewQuestion({
  q,
  sel,
  draft,
  previewIdx,
  busy,
  hasSubmitStep,
  soloPreview,
  onToggle,
  onPreview,
  onText,
  onAnswer,
}: {
  q: PendingQuestion;
  sel: number[];
  draft: string;
  previewIdx: number;
  busy: boolean;
  hasSubmitStep: boolean;
  soloPreview: boolean;
  onToggle: (q: PendingQuestion, i: number) => void;
  onPreview: (q: PendingQuestion, i: number) => void;
  onText: (key: string, value: string) => void;
  onAnswer: (questionKey: string, options: number[], text?: string) => void;
}) {
  const t = useT();
  const notesIdx = q.options.findIndex((o) => o.input);
  const chatIdx = q.options.findIndex((o) => o.chat);
  const notesOpt = notesIdx >= 0 ? q.options[notesIdx] : undefined;
  const pick = previewPickOf(q.options, sel, draft);

  return (
    <>
      <div
        className={cn(
          'mt-2 flex flex-col gap-2 lg:flex-row',
          soloPreview && 'lg:min-h-0 lg:flex-1',
        )}
      >
        <ul className="flex flex-col gap-1 lg:w-2/5 lg:shrink-0">
          {q.options.map((opt, i) => {
            if (!previewOption(q, i)) return null;
            const active = previewIdx === i;
            const chosen = sel.includes(i);
            return (
              <li key={i}>
                <button
                  type="button"
                  disabled={busy}
                  onMouseEnter={() => onPreview(q, i)}
                  onFocus={() => onPreview(q, i)}
                  // 数字键在这一形态里只挪高亮，故点选项也只挪（提交另按）
                  onClick={() => onToggle(q, i)}
                  className={cn(
                    'flex w-full items-center gap-2 rounded-lg border px-2 py-1.5 text-left transition-colors disabled:opacity-50',
                    chosen
                      ? 'border-blue-400/50 bg-blue-500/10'
                      : active
                        ? 'border-edge/15 bg-edge/[0.04]'
                        : 'border-edge/[0.06] bg-edge/[0.02] hover:bg-edge/[0.04]',
                  )}
                >
                  <span className="w-2.5 shrink-0 text-neutral-500">
                    {active ? '›' : ''}
                  </span>
                  <span className="shrink-0 text-11 text-neutral-500">
                    {i + 1}.
                  </span>
                  <span
                    className={cn(
                      'min-w-0 flex-1 truncate text-xs',
                      chosen ? 'text-blue-200' : 'text-neutral-200',
                    )}
                  >
                    {opt.label}
                  </span>
                  {chosen && <Check className="h-3 w-3 shrink-0 text-blue-300" />}
                </button>
              </li>
            );
          })}
        </ul>
        <div className="flex min-w-0 flex-1 flex-col gap-1.5 lg:min-h-0">
          <pre
            className={cn(
              'overflow-y-auto whitespace-pre-wrap break-words rounded-lg border border-edge/[0.06] bg-neutral-950 px-2.5 py-2 font-mono text-11 leading-relaxed text-neutral-300',
              // 单独一问的预览形态：右栏吃掉余下高度（拖高才不白拖）
              soloPreview ? 'h-40 lg:min-h-0 lg:flex-1' : 'h-40 lg:h-60',
            )}
          >
            {q.options[previewIdx]?.preview ?? ''}
          </pre>
          {notesOpt && (
            <div className="flex items-center gap-1.5">
              {/* 宿主这一行不编号、文案原文「Notes:」，未聚焦时提示按 n */}
              <span className="shrink-0 text-11 text-neutral-400">
                {notesOpt.label}
              </span>
              <Input
                value={draft}
                disabled={busy}
                placeholder={notesOpt.description ?? notesOpt.label}
                onChange={(e) => onText(q.key, e.target.value)}
                onKeyDown={(e) => {
                  if (e.nativeEvent.isComposing || e.keyCode === 229) return;
                  if (e.key !== 'Enter' || busy) return;
                  e.preventDefault();
                  // 单击即答形态：备注框的回车就是宿主的提交（表单形态走收尾屏）
                  if (!hasSubmitStep && pick) onAnswer(q.key, pick, draft);
                }}
                className="min-w-0 flex-1 rounded border border-edge/[0.08] bg-neutral-950 px-1.5 py-0.5 text-xs text-neutral-200 placeholder:text-neutral-600 focus:border-edge/20 focus:outline-none disabled:opacity-50"
              />
            </div>
          )}
        </div>
      </div>
      {chatIdx >= 0 && (
        <button
          type="button"
          disabled={busy}
          onClick={() => onAnswer(q.key, [chatIdx])}
          className="mt-2 flex w-full items-center gap-2 rounded-lg px-2 py-1 text-left text-xs text-neutral-400 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200 disabled:opacity-50"
        >
          <span className="w-2.5 shrink-0">·</span>
          <span>{q.options[chatIdx]!.label}</span>
          {busy && <Loader2 className="h-3 w-3 animate-spin text-blue-300" />}
        </button>
      )}
      {/* 单击即答形态（整 call 只有这一问）没有收尾屏：提交靠这一键 */}
      {!hasSubmitStep && (
        <div className="mt-2 flex items-center justify-end gap-2 border-t border-edge/[0.06] pt-2">
          <button
            type="button"
            disabled={busy || pick === null}
            onClick={() => {
              if (pick) onAnswer(q.key, pick, draft);
            }}
            className="flex items-center gap-1 rounded bg-blue-700/80 px-2.5 py-1 text-11 font-medium text-white transition-colors hover:bg-blue-600 disabled:opacity-40"
          >
            {t('tasks.answerSend')}
            {busy && <Loader2 className="h-3 w-3 animate-spin" />}
          </button>
        </div>
      )}
    </>
  );
}
