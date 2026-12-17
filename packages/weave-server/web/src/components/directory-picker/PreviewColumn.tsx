import type { BrowseChild } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Folder, Loader2 } from 'lucide-react';

interface PreviewColumnProps {
  focused: string | null;
  subEntries: BrowseChild[] | null;
  subLoading: boolean;
}

/** 右栏：聚焦目录的子目录清单（只读预览——聚焦渲染，进入才是中栏换目录）。 */
export function PreviewColumn({ focused, subEntries, subLoading }: PreviewColumnProps) {
  const t = useT();
  if (!focused) {
    return (
      <div className="flex h-full items-center justify-center px-3 text-center text-11 text-neutral-600">
        {t('picker.columnHint')}
      </div>
    );
  }
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
      {subLoading && subEntries === null ? (
        <li className="flex items-center gap-2 px-2.5 py-3 text-11 text-neutral-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('common.loading')}
        </li>
      ) : subEntries !== null && subEntries.length > 0 ? (
        subEntries.map((c) => (
          <li
            key={c.path}
            className="flex items-center gap-2 px-2.5 py-0.5 text-11 text-neutral-400"
          >
            <Folder className="h-3 w-3 shrink-0 text-blue-400/70" />
            <span className="min-w-0 flex-1 truncate font-mono">{c.name}/</span>
          </li>
        ))
      ) : (
        <li className="px-2.5 py-3 text-11 text-neutral-600">{t('common.empty')}</li>
      )}
    </ul>
  );
}
