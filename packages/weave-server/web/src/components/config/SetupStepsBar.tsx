import type { SetupStep } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Skeleton } from '@/components/ui/skeleton';
import { useT } from '@/i18n/I18nProvider';
import { STEP_LABEL, stateColor, stateIcon, stateLabel } from './config-setup-model';

/** 步骤条：恒单行等分（步骤条只许一行）；chip 内图标+标签、状态文字在其下。 */
export function SetupStepsBar({
  steps,
  busy,
  effectiveSelected,
  onSelect,
}: {
  steps: SetupStep[] | null;
  busy: Record<string, boolean>;
  effectiveSelected: SetupStep['id'] | null;
  onSelect: (id: SetupStep['id']) => void;
}) {
  const t = useT();
  return (
    <div className="flex w-full items-stretch gap-1 pt-2">
      {!steps &&
        [0, 1, 2, 3].map((i) => (
          <div key={i} className="flex min-w-0 flex-1 items-center gap-1">
            {i > 0 && <span className="h-px w-3 shrink-0 bg-edge/[0.14]" aria-hidden />}
            <div className="flex min-w-0 flex-1 flex-col items-center justify-center gap-1 rounded-lg px-1.5 py-2 sm:flex-row sm:gap-1.5">
              <Skeleton className="h-3.5 w-3.5 shrink-0 rounded" />
              <Skeleton className="h-3 w-14" />
            </div>
          </div>
        ))}
      {(steps ?? []).map((step, i) => {
        const Icon = stateIcon(step.state, busy[step.id] === true);
        const active = effectiveSelected === step.id;
        return (
          <div key={step.id} className="flex min-w-0 flex-1 items-center gap-1">
            {i > 0 && <span className="h-px w-3 shrink-0 bg-edge/[0.14]" aria-hidden />}
            <button
              onClick={() => onSelect(step.id)}
              className={cn(
                'flex min-w-0 flex-1 flex-col items-center justify-center gap-0.5 rounded-lg px-1.5 py-1.5 text-center text-xs transition-colors sm:flex-row sm:gap-1.5',
                active
                  ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                  : 'text-neutral-500 hover:bg-neutral-900/60 hover:text-neutral-300',
              )}
            >
              <span className="flex min-w-0 items-center gap-1.5">
                <Icon className={cn('size-3.5 shrink-0', stateColor(step.state, busy[step.id] === true))} />
                <span className="font-medium leading-tight">{t(STEP_LABEL[step.id])}</span>
              </span>
              <span
                className={cn(
                  'text-10',
                  step.state === 'ok' ? 'text-emerald-400/80' : active ? 'text-neutral-400' : 'text-neutral-600',
                )}
              >
                {t(stateLabel(step.state))}
              </span>
            </button>
          </div>
        );
      })}
    </div>
  );
}
