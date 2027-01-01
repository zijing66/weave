import type { MouseEvent, RefObject } from 'react';
import { CheckSquare, Square } from 'lucide-react';
import type { ProjectFileEntry } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { ignoredRowClass } from '@/components/file-browser/entry-display';
import { FileEntryRowContent } from '@/components/file-browser/FileEntryRowContent';
import { pickKey } from './selection';

export interface FilePickerListProps {
  entries: ProjectFileEntry[];
  loading: boolean;
  error: string | null;
  selected: number;
  picked: readonly { path: string; projectId?: number; rootId?: string }[];
  projectId: number;
  rootId: string;
  searching: boolean;
  dir: string;
  dirSupported: boolean;
  listRef: RefObject<HTMLUListElement | null>;
  onMouseMove: () => void;
  onRowHover: (index: number) => void;
  onRowClick: (e: MouseEvent<HTMLButtonElement>, entry: ProjectFileEntry, index: number) => void;
  onRowDoubleClick: (entry: ProjectFileEntry) => void;
  onTogglePick: (entry: ProjectFileEntry) => void;
}

/** 中栏列表：行渲染、高亮片段、搜索范围标注与勾选框。 */
export function FilePickerList({
  entries,
  loading,
  error,
  selected,
  picked,
  projectId,
  rootId,
  searching,
  dir,
  dirSupported,
  listRef,
  onMouseMove,
  onRowHover,
  onRowClick,
  onRowDoubleClick,
  onTogglePick,
}: FilePickerListProps) {
  const t = useT();
  return (
    <ul
      ref={listRef}
      role="listbox"
      // 鼠标真的动了才把选中权交回悬停（键盘优先：停着不动的指针不许抢）
      onMouseMove={onMouseMove}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1"
    >
      {!loading && entries.length === 0 && (
        <li className="px-3 py-6 text-11 text-neutral-500">
          {error ? t('tasks.fileLoadFailed', { error }) : t('tasks.fileEmpty')}
        </li>
      )}
      {entries.map((entry, i) => {
        const checked = picked.some((p) => pickKey(p) === pickKey({ ...entry, projectId, rootId }));
        const pickable = entry.kind === 'file' || dirSupported;
        return (
          <li key={entry.path}>
            <button
              type="button"
              role="option"
              aria-selected={i === selected}
              onMouseEnter={() => onRowHover(i)}
              onClick={(e) => onRowClick(e, entry, i)}
              onDoubleClick={() => onRowDoubleClick(entry)}
              className={cn(
                'flex w-full items-center gap-2 px-2.5 py-1 text-left text-xs transition-colors',
                i === selected
                  ? 'bg-blue-500/15 text-neutral-100'
                  : cn('hover:bg-edge/[0.04]', ignoredRowClass(entry)),
              )}
            >
              {/* 勾选框常显（触屏没有 hover，藏起来的钮等于没有）：点它只改「已选」，不改变光标 */}
              <span
                role="checkbox"
                aria-checked={checked}
                aria-label={t('tasks.filePickToggle')}
                tabIndex={-1}
                onClick={(e) => {
                  if (!pickable) return;
                  e.stopPropagation();
                  onTogglePick(entry);
                }}
                className={cn(
                  'shrink-0 rounded',
                  pickable ? 'cursor-pointer text-neutral-600 hover:text-neutral-300' : 'text-neutral-800',
                  checked && 'text-blue-300 hover:text-blue-200',
                )}
              >
                {checked ? <CheckSquare className="h-3.5 w-3.5" /> : <Square className="h-3.5 w-3.5" />}
              </span>
              <FileEntryRowContent entry={entry} searching={searching} dir={dir} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
