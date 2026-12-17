import type { MutableRefObject } from 'react';
import { Loader2 } from 'lucide-react';
import { api, type ProjectFileEntry } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import type { EditorView } from '@codemirror/view';
import { CodePreview } from './code-preview';
import { HeadBadge, iconFor, ignoredRowClass, sizeText } from './entry-display';
import type { FilePreview } from './types';

/** 只读子项清单：目录/首屏根列表与预览第三栏共用。 */
export function FilePreviewChildren({
  entries,
  loading,
  showSize = true,
  tintIgnored = false,
  emptyText,
}: {
  entries: ProjectFileEntry[];
  loading: boolean;
  showSize?: boolean;
  tintIgnored?: boolean;
  emptyText?: string;
}) {
  const t = useT();
  return (
    <ul className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1">
      {loading ? (
        <li className="flex items-center gap-2 px-2.5 py-3 text-11 text-neutral-500">
          <Loader2 className="h-3 w-3 animate-spin" />
          {t('tasks.fileLoading')}
        </li>
      ) : entries.length === 0 ? (
        <li className="px-2.5 py-3 text-11 text-neutral-600">{emptyText ?? t('tasks.fileEmpty')}</li>
      ) : (
        entries.map((child) => (
          <li
            key={child.path}
            className={cn(
              'flex items-center gap-2 px-2.5 py-0.5 text-11',
              tintIgnored && child.ignored ? ignoredRowClass(child) : 'text-neutral-400',
            )}
          >
            {iconFor(child)}
            <span className="min-w-0 flex-1 truncate font-mono">
              {child.kind === 'dir' ? `${child.name}/` : child.name}
            </span>
            {child.head && <HeadBadge head={child.head} />}
            {showSize && child.size != null && (
              <span className="shrink-0 text-10 tabular-nums text-neutral-600">
                {sizeText(child.size)}
              </span>
            )}
          </li>
        ))
      )}
    </ul>
  );
}

export function FilePreviewImage({
  projectId,
  entry,
}: {
  projectId: number;
  entry: ProjectFileEntry;
}) {
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-3">
      <img
        src={api.projectFileUrl(projectId, entry.path)}
        alt={entry.name}
        className="max-h-full max-w-full object-contain"
      />
    </div>
  );
}

export function FilePreviewText({
  entry,
  preview,
  lines = null,
  wrap,
  viewRef,
  onGutterClick = () => {},
}: {
  entry: ProjectFileEntry | null | undefined;
  preview: FilePreview | null;
  lines?: { start: number; end: number } | null;
  wrap?: boolean;
  viewRef: MutableRefObject<EditorView | null>;
  onGutterClick?: (line: number) => void;
}) {
  const t = useT();
  if (!entry) return <div className="min-h-0 flex-1" />;
  if (preview?.path === entry.path && preview.text != null) {
    return (
      <CodePreview
        text={preview.text}
        lines={lines}
        viewRef={viewRef}
        onGutterClick={onGutterClick}
        wrap={wrap}
      />
    );
  }
  return (
    <div className="flex min-h-0 flex-1 items-center justify-center p-3 text-11 text-neutral-500">
      {preview?.path === entry.path ? t('tasks.fileNoPreview') : t('tasks.fileLoading')}
    </div>
  );
}
