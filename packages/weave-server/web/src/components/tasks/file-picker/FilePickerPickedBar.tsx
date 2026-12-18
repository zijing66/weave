import { X } from 'lucide-react';
import type { ProjectFileEntry } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';

/** 已选条：逐枚胶囊列出（悬停浮现移除 X），整批落定或清空。 */
export function FilePickerPickedBar({
  picked,
  onRemove,
  onClear,
  onCommit,
}: {
  picked: readonly ProjectFileEntry[];
  onRemove: (path: string) => void;
  onClear: () => void;
  onCommit: () => void;
}) {
  const t = useT();
  return (
    <div className="flex shrink-0 flex-wrap items-center gap-1.5 border-t border-edge/[0.06] bg-blue-500/[0.06] px-3 py-1.5">
      {picked.map((p) => (
        <span
          key={p.path}
          className="group flex items-center gap-1 rounded-full border border-blue-400/40 bg-blue-500/15 py-0.5 pl-2 pr-1 text-10 text-blue-200"
        >
          <span className="max-w-56 truncate font-mono" title={p.path}>
            {p.path}
          </span>
          <button
            type="button"
            aria-label={t('tasks.fileClearPicked')}
            onClick={() => onRemove(p.path)}
            className="hover-reveal rounded-full text-blue-300/60 opacity-0 transition-opacity group-hover:opacity-100 hover:text-blue-100"
          >
            <X className="h-2.5 w-2.5" strokeWidth={3} />
          </button>
        </span>
      ))}
      <button
        type="button"
        onClick={onClear}
        className="shrink-0 rounded px-1.5 py-0.5 text-11 text-neutral-400 hover:text-neutral-100"
      >
        {t('tasks.fileClearPicked')}
      </button>
      <button
        type="button"
        onClick={onCommit}
        className="flex shrink-0 items-center gap-1 rounded bg-blue-500/25 px-2 py-1 text-11 text-blue-100 transition-colors hover:bg-blue-500/40"
      >
        {t('tasks.fileInsertPicked', { n: picked.length })}
      </button>
    </div>
  );
}
