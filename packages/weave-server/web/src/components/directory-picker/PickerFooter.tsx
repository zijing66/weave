import { useT } from '@/i18n/I18nProvider';
import { Folder, X } from 'lucide-react';
import { Tooltip } from '@/components/ui/tooltip';

interface PickerFooterProps {
  selected: string[];
  error: string | null;
  onRemove: (path: string) => void;
  onClose: () => void;
  onConfirm: () => void;
}

export function PickerFooter({
  selected,
  error,
  onRemove,
  onClose,
  onConfirm,
}: PickerFooterProps) {
  const t = useT();

  return (
    <footer className="shrink-0 border-t border-edge/[0.06] px-4 py-2.5 flex items-center gap-3 frosted max-lg:flex-wrap max-lg:gap-2 max-lg:px-3 max-lg:pb-[max(0.625rem,env(safe-area-inset-bottom))]">
      {/* <lg：已选标签独占一行，计数与两个按钮换到下一行 */}
      <div className="flex-1 min-w-0 flex flex-wrap gap-1 max-h-12 overflow-y-auto max-lg:basis-full max-lg:max-h-24">
        {selected.length === 0 && (
          <span className="text-11 text-neutral-500">{t('picker.noneSelected')}</span>
        )}
        {selected.map((p) => (
          <Tooltip key={p} label={t('picker.clickRemove')}>
            <button
              onClick={() => onRemove(p)}
              className="inline-flex items-center gap-1 rounded-full bg-blue-900/40 text-blue-200 pl-2 pr-1 py-0.5 text-11 hover:bg-blue-900/60 max-lg:py-1.5"
            >
              <Folder className="h-3 w-3" />
              <span className="max-w-[220px] truncate max-lg:max-w-[180px]">{p}</span>
              <X className="h-3 w-3" />
            </button>
          </Tooltip>
        ))}
      </div>
      {error && <span className="text-11 text-red-400 max-w-[200px] truncate">{error}</span>}
      <span className="text-11 text-neutral-500 shrink-0 max-lg:mr-auto">
        {t('picker.selectedCount', { count: selected.length })}
      </span>
      <button
        onClick={onClose}
        className="shrink-0 rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700 max-lg:flex-1 max-lg:py-2"
      >
        {t('common.cancel')}
      </button>
      <button
        onClick={onConfirm}
        disabled={selected.length === 0}
        className="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500 disabled:opacity-40 disabled:cursor-not-allowed max-lg:flex-1 max-lg:py-2"
      >
        {selected.length > 0
          ? t('picker.addCount', { count: selected.length })
          : t('picker.add')}
      </button>
    </footer>
  );
}
