import { type CSSProperties, type ReactNode, useEffect, useRef, useState } from 'react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { PickerDialog } from '@/components/picker/PickerDialog';

const MARQUEE_SPEED_PX_PER_S = 40;

function MarqueeLabel({ text }: { text: string }) {
  const containerRef = useRef<HTMLSpanElement | null>(null);
  const innerRef = useRef<HTMLSpanElement | null>(null);
  const [distance, setDistance] = useState(0);

  useEffect(() => {
    const container = containerRef.current;
    const inner = innerRef.current;
    if (!container || !inner) return;
    const measure = (): void => {
      setDistance(Math.max(0, Math.ceil(inner.scrollWidth - container.clientWidth)));
    };
    measure();
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    observer.observe(inner);
    return () => observer.disconnect();
  }, [text]);

  const scrolling = distance > 0;
  const duration = scrolling ? distance / MARQUEE_SPEED_PX_PER_S / 0.9 : 0;
  return (
    <span ref={containerRef} className="weave-marquee-wrap relative block min-w-0 flex-1 overflow-hidden">
      <span
        ref={innerRef}
        className={cn('inline-block whitespace-nowrap', scrolling && 'weave-marquee')}
        style={
          scrolling
            ? ({ animationDuration: `${duration}s`, '--marquee-distance': `-${distance}px` } as CSSProperties)
            : undefined
        }
      >
        {text}
      </span>
    </span>
  );
}

export interface PreviewPickerOption {
  key: string;
  icon?: ReactNode;
  label: string;
  tag?: string;
  meta?: ReactNode;
  status?: 'ok' | 'unavailable' | 'warn';
  statusText?: string;
  previewable?: boolean;
  opened?: boolean;
  time?: string;
  marquee?: boolean;
  disabled?: boolean;
  onClick: () => void;
}

/** 预览目标选择弹窗：标题栏（返回 / 图标 / 标题 / 关闭）+ 错误/加载/空态 + 目标行。 */
export function PreviewPickerDialog({
  open,
  onClose,
  title,
  icon,
  onBack,
  error,
  loading,
  emptyText,
  options,
  zIndex,
}: {
  open: boolean;
  onClose: () => void;
  title: string;
  icon: ReactNode;
  onBack?: () => void;
  error: string | null;
  loading: boolean;
  emptyText: string;
  options: PreviewPickerOption[];
  zIndex?: number;
}) {
  const t = useT();
  return (
    <PickerDialog
      open={open}
      onClose={onClose}
      title={title}
      icon={icon}
      onBack={onBack}
      closeTooltip={false}
      closeLabel={t('common.close')}
      zIndex={zIndex}
      panelClassName="max-w-sm border-edge/[0.1] p-4"
      headerClassName="mb-3 flex items-center gap-1.5"
      titleClassName="min-w-0 flex-1 truncate text-sm text-neutral-100"
    >
      {error && <p className="mb-2 text-11 text-red-300">{error}</p>}
      <div className="max-h-[50vh] overflow-y-auto">
        {!error && loading && <p className="py-3 text-11 text-neutral-500">{t('preview.loading')}</p>}
        {!error && !loading && options.length === 0 && (
          <p className="py-3 text-11 text-neutral-500">{emptyText}</p>
        )}
        <ul className="space-y-1">
          {options.map((opt) => (
            <li key={opt.key}>
              <button
                type="button"
                disabled={opt.disabled}
                onClick={opt.onClick}
                className={cn(
                  'flex w-full items-start gap-2 rounded-lg border border-edge/[0.08] px-2.5 py-2 text-left text-xs text-neutral-200 hover:bg-edge/[0.06]',
                  opt.disabled && 'cursor-not-allowed opacity-60',
                )}
              >
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="flex min-w-0 items-center gap-2">
                    {opt.icon}
                    {opt.marquee ? (
                      <MarqueeLabel text={opt.label} />
                    ) : (
                      <span className="min-w-0 flex-1 truncate">{opt.label}</span>
                    )}
                  </span>
                  {(opt.opened || opt.tag || opt.previewable || opt.statusText || opt.meta != null) && (
                    <span className={cn('flex min-w-0 flex-wrap items-center gap-1.5', opt.icon && 'pl-[22px]')}>
                      {opt.opened && (
                        <span className="shrink-0 rounded bg-edge/[0.08] px-1 text-10 text-neutral-400">
                          {t('preview.opened')}
                        </span>
                      )}
                      {opt.tag && (
                        <span className="shrink-0 rounded bg-amber-500/10 px-1 text-10 text-amber-300">{opt.tag}</span>
                      )}
                      {opt.previewable && (
                        <span className="shrink-0 rounded bg-emerald-500/10 px-1 text-10 text-emerald-300">
                          {t('preview.available')}
                        </span>
                      )}
                      {opt.statusText && (
                        <span
                          className={cn(
                            'max-w-[8rem] shrink-0 truncate text-10',
                            opt.status === 'unavailable'
                              ? 'text-red-300'
                              : opt.status === 'warn'
                                ? 'text-amber-300'
                                : 'text-emerald-400',
                          )}
                        >
                          {opt.statusText}
                        </span>
                      )}
                      {opt.meta != null && <span className="shrink-0 text-10 text-neutral-500">{opt.meta}</span>}
                    </span>
                  )}
                </span>
                {opt.time && (
                  <span className="shrink-0 self-start whitespace-nowrap pt-0.5 text-10 tabular-nums text-neutral-500">
                    {opt.time}
                  </span>
                )}
              </button>
            </li>
          ))}
        </ul>
      </div>
    </PickerDialog>
  );
}
