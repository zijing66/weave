import type { MutableRefObject, PointerEvent, RefObject } from 'react';
import type { ProjectFileEntry, ProjectRow, SearchFileHit } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { projectFileDragUrl, setFileDrag } from '@/lib/file-drag';
import { Folder } from 'lucide-react';
import { joinAbsPath, iconFor, ignoredRowClass } from './entry-display';
import { FileEntryRowContent } from './FileEntryRowContent';

interface ProjectListProps {
  projectRows: ProjectRow[];
  fileHits: SearchFileHit[] | null;
  hitsTruncated: boolean;
  projSelected: number;
  finePointer: boolean;
  kbdNav: MutableRefObject<boolean>;
  suppressRowClick: MutableRefObject<boolean>;
  projScrollRef: RefObject<HTMLUListElement | null>;
  onMouseLeave: () => void;
  onHoverHit: (i: number) => void;
  onSelectHit: (i: number, proj: ProjectRow, hit: SearchFileHit) => void;
  onHoverProject: (i: number, p: ProjectRow) => void;
  onSelectProject: (i: number, p: ProjectRow) => void;
  onProjPointerDown: (p: ProjectRow) => (e: PointerEvent) => void;
  onProjPointerMove: (e: PointerEvent) => void;
  clearRowPress: () => void;
  onOpenMenu: (entry: ProjectFileEntry, x: number, y: number) => void;
}

/** 项目列表（虚拟根目录层）：桌面左栏与窄屏左屏共用，恒可用——进项目后
 *  它退居左栏（只换高亮），不是消失。 */
export function ProjectList({
  projectRows,
  fileHits,
  hitsTruncated,
  projSelected,
  finePointer,
  kbdNav,
  suppressRowClick,
  projScrollRef,
  onMouseLeave,
  onHoverHit,
  onSelectHit,
  onHoverProject,
  onSelectProject,
  onProjPointerDown,
  onProjPointerMove,
  clearRowPress,
  onOpenMenu,
}: ProjectListProps) {
  const t = useT();
  return (
    <ul
      ref={projScrollRef}
      role="listbox"
      aria-label={t('app.openFileBrowser')}
      onMouseMove={() => {
        kbdNav.current = false;
      }}
      onMouseLeave={onMouseLeave}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1"
    >
      {fileHits ? (
        // 搜索态：跨项目文件命中平铺（CommandPalette 同源数据），每行带所属项目
        <>
          {fileHits.length === 0 && (
            <li className="px-3 py-6 text-11 text-neutral-500">{t('search.empty')}</li>
          )}
          {fileHits.map((hit, i) => {
            const proj = projectRows.find((p) => p.id === hit.projectId);
            return (
              <li key={`${hit.projectId}:${hit.path}`}>
                <button
                  type="button"
                  role="option"
                  aria-selected={i === projSelected}
                  onMouseEnter={() => onHoverHit(i)}
                  onClick={() => {
                    if (!proj) return;
                    onSelectHit(i, proj, hit);
                  }}
                  className={cn(
                    'flex w-full flex-col gap-0.5 px-2.5 py-1.5 text-left transition-colors select-none',
                    i === projSelected ? 'bg-blue-500/15' : 'hover:bg-edge/[0.04]',
                  )}
                >
                  <span className="flex w-full min-w-0 items-center gap-2">
                    {hit.kind === 'dir' ? (
                      <Folder className="h-3.5 w-3.5 shrink-0 text-blue-300/80" />
                    ) : (
                      iconFor({ kind: 'file', name: hit.path.split('/').pop() ?? hit.path, path: hit.path })
                    )}
                    <span className="min-w-0 flex-1 truncate font-mono text-xs text-neutral-200">
                      {hit.path.split('/').pop()}
                    </span>
                    <span className="shrink-0 rounded bg-neutral-800 px-1.5 text-10 text-neutral-400">
                      {proj?.name ?? hit.projectId}
                    </span>
                  </span>
                  <span className="truncate pl-5.5 font-mono text-10 text-neutral-600" title={hit.path}>
                    {hit.path}
                  </span>
                </button>
              </li>
            );
          })}
          {hitsTruncated && (
            <li className="px-3 py-1.5 text-10 text-neutral-600">{t('search.truncatedHint')}</li>
          )}
        </>
      ) : (
        <>
          {projectRows.length === 0 ? (
            <li className="px-3 py-6 text-11 text-neutral-500">{t('app.noProjects')}</li>
          ) : (
            projectRows.map((p, i) => (
              <li key={p.id}>
                <button
                  type="button"
                  role="option"
                  aria-selected={i === projSelected}
                  onMouseEnter={() => onHoverProject(i, p)}
                  onClick={() => {
                    // 长按刚开的菜单：这一击是抬手补的，不当点选
                    if (suppressRowClick.current) {
                      suppressRowClick.current = false;
                      return;
                    }
                    onSelectProject(i, p);
                  }}
                  onPointerDown={onProjPointerDown(p)}
                  onPointerMove={onProjPointerMove}
                  onPointerUp={clearRowPress}
                  onPointerCancel={clearRowPress}
                  onContextMenu={(e) => {
                    // 触屏长按也会弹原生菜单：一律压掉，但那条路走长按
                    e.preventDefault();
                    e.stopPropagation();
                    if (!finePointer) return;
                    onOpenMenu({ kind: 'dir', name: p.name, path: p.path }, e.clientX, e.clientY);
                  }}
                  className={cn(
                    'flex w-full flex-col gap-0.5 px-2.5 py-1.5 text-left transition-colors select-none',
                    i === projSelected ? 'bg-blue-500/15' : 'hover:bg-edge/[0.04]',
                  )}
                >
                  <span className="flex w-full min-w-0 items-center gap-2">
                    <Folder className={cn('h-3.5 w-3.5 shrink-0 text-blue-300/80')} />
                    <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">{p.name}</span>
                  </span>
                  <span className="truncate pl-5.5 font-mono text-10 text-neutral-600" title={p.path}>
                    {p.path}
                  </span>
                </button>
              </li>
            ))
          )}
        </>
      )}
    </ul>
  );
}

interface FileListProps {
  entries: ProjectFileEntry[];
  selected: number;
  searching: boolean;
  dir: string;
  loading: boolean;
  error: string | null;
  isDesktop: boolean;
  finePointer: boolean;
  kbdNav: MutableRefObject<boolean>;
  suppressRowClick: MutableRefObject<boolean>;
  listRef: RefObject<HTMLUListElement | null>;
  activeProjectId: number;
  root: string;
  onHover: (i: number) => void;
  onSelect: (i: number, entry: ProjectFileEntry) => void;
  onEnter: (entry: ProjectFileEntry) => void;
  onRowPointerDown: (entry: ProjectFileEntry) => (e: PointerEvent) => void;
  onRowPointerMove: (e: PointerEvent) => void;
  clearRowPress: () => void;
  onOpenMenu: (entry: ProjectFileEntry, x: number, y: number) => void;
}

export function FileList({
  entries,
  selected,
  searching,
  dir,
  loading,
  error,
  isDesktop,
  finePointer,
  kbdNav,
  suppressRowClick,
  listRef,
  activeProjectId,
  root,
  onHover,
  onSelect,
  onEnter,
  onRowPointerDown,
  onRowPointerMove,
  clearRowPress,
  onOpenMenu,
}: FileListProps) {
  const t = useT();
  return (
    <ul
      ref={listRef}
      role="listbox"
      // 鼠标真的动了才把选中权交回悬停（键盘优先：停着不动的指针不许抢）
      onMouseMove={() => {
        kbdNav.current = false;
      }}
      className="min-h-0 flex-1 overflow-y-auto overscroll-contain py-1"
    >
      {!loading && entries.length === 0 && (
        <li className="px-3 py-6 text-11 text-neutral-500">
          {error ? t('tasks.fileLoadFailed', { error }) : t('tasks.fileEmpty')}
        </li>
      )}
      {entries.map((entry, i) => {
        return (
          <li key={entry.path}>
            <button
              type="button"
              role="option"
              aria-selected={i === selected}
              onMouseEnter={() => onHover(i)}
              onClick={() => {
                // 长按刚开的菜单：这一击是抬手补的，不当点选
                if (suppressRowClick.current) {
                  suppressRowClick.current = false;
                  return;
                }
                onSelect(i, entry);
              }}
              onPointerDown={onRowPointerDown(entry)}
              onPointerMove={onRowPointerMove}
              onPointerUp={clearRowPress}
              onPointerCancel={clearRowPress}
              onContextMenu={(e) => {
                // 触屏长按也会弹原生菜单：一律压掉，但那条路走长按
                e.preventDefault();
                e.stopPropagation();
                if (!finePointer) return;
                onOpenMenu(entry, e.clientX, e.clientY);
              }}
              // 文件行可拖出（OS 级文件拖，落资源管理器/聊天发送框）；目录行不拖
              draggable={entry.kind === 'file'}
              onDragStart={(e) => {
                if (entry.kind !== 'file') return;
                setFileDrag(
                  e.dataTransfer,
                  entry.name,
                  projectFileDragUrl(activeProjectId, entry.path),
                  joinAbsPath(root, entry.path, false),
                );
              }}
              onDoubleClick={() => isDesktop && onEnter(entry)}
              className={cn(
                'flex w-full items-center gap-2 px-2.5 py-1 text-left text-xs transition-colors select-none',
                i === selected
                  ? 'bg-blue-500/15 text-neutral-100'
                  : cn('hover:bg-edge/[0.04]', ignoredRowClass(entry)),
              )}
            >
              <FileEntryRowContent entry={entry} searching={searching} dir={dir} />
            </button>
          </li>
        );
      })}
    </ul>
  );
}
