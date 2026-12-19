import { useEffect, useLayoutEffect, useRef } from 'react';
import { ChevronRight, Loader2 } from 'lucide-react';
import { cn } from '@/lib/utils';
import type { TFunc } from './query';
import { RowPreview } from './RowPreview';
import { CopyButton, GroupIcon, Highlight } from './RowBits';
import { GROUP_LIMIT, SEARCH_GROUPS, type PaletteGroups, type PaletteRow, type SearchGroup } from './types';

interface ResultGroupsProps {
  t: TFunc;
  touch: boolean;
  queryEmpty: boolean;
  searchQ: string;
  rows: PaletteRow[];
  groups: PaletteGroups;
  activeKey: string | null;
  onActive: (key: string) => void;
  onActivate: (row: PaletteRow) => void;
  onOpenSession: (row: PaletteRow) => void;
  previewKey: string | null;
  onCollapsePreview: () => void;
  listRef: React.RefObject<HTMLDivElement | null>;
  showEmpty: boolean;
  hidden: boolean;
}

const GROUP_TITLE_KEY: Record<SearchGroup, Parameters<TFunc>[0]> = {
  sessions: 'search.sectionSessions',
  messages: 'search.sectionMessages',
  files: 'search.sectionFiles',
  content: 'search.sectionContent',
};

function groupVisible(g: PaletteGroups[SearchGroup]): boolean {
  return (
    g.loading ||
    g.loadingMore ||
    g.error !== null ||
    g.items.length > 0 ||
    g.hasMore ||
    g.pending ||
    g.truncated ||
    g.skippedProjects > 0
  );
}

export function ResultGroups({
  t,
  touch,
  queryEmpty,
  searchQ,
  rows,
  groups,
  activeKey,
  onActive,
  onActivate,
  onOpenSession,
  previewKey,
  onCollapsePreview,
  listRef,
  showEmpty,
  hidden,
}: ResultGroupsProps) {
  const armedRef = useRef(false);
  const anchorRef = useRef<{ key: string; top: number } | null>(null);
  const sentinelRef = useRef<HTMLDivElement | null>(null);

  const lastNonEmpty: SearchGroup | null = queryEmpty
    ? null
    : ([...SEARCH_GROUPS].reverse().find((id) => groups[id].items.length > 0) ?? null);
  const lastHasMore = lastNonEmpty ? groups[lastNonEmpty].hasMore : false;
  const lastLoadingMore = lastNonEmpty ? groups[lastNonEmpty].loadingMore : false;
  const loadMoreRef = useRef<() => void>(() => undefined);
  loadMoreRef.current = lastNonEmpty ? groups[lastNonEmpty].loadMore : () => undefined;
  const canAutoLoadRef = useRef(false);
  canAutoLoadRef.current = !!lastNonEmpty && lastHasMore && !lastLoadingMore;

  useEffect(() => {
    anchorRef.current = null;
    armedRef.current = false;
  }, [searchQ, queryEmpty]);

  useEffect(() => {
    const el = listRef.current;
    if (!el) return;
    const onScroll = (): void => {
      armedRef.current = true;
      const top = el.getBoundingClientRect().top;
      const nodes = el.querySelectorAll<HTMLElement>('[data-row-key]');
      for (const node of nodes) {
        const rect = node.getBoundingClientRect();
        if (rect.bottom > top + 1) {
          anchorRef.current = { key: node.dataset.rowKey ?? '', top: rect.top - top };
          break;
        }
      }
      const target = sentinelRef.current;
      if (target && canAutoLoadRef.current && armedRef.current) {
        const rootRect = el.getBoundingClientRect();
        const rect = target.getBoundingClientRect();
        if (rect.top <= rootRect.bottom + 200 && rect.bottom >= rootRect.top) {
          armedRef.current = false;
          loadMoreRef.current();
        }
      }
    };
    el.addEventListener('scroll', onScroll, { passive: true });
    return () => el.removeEventListener('scroll', onScroll);
  }, [listRef]);

  useLayoutEffect(() => {
    const el = listRef.current;
    const anchor = anchorRef.current;
    if (!el || !anchor || !anchor.key) return;
    const node = el.querySelector<HTMLElement>(`[data-row-key="${CSS.escape(anchor.key)}"]`);
    if (!node) return;
    const top = el.getBoundingClientRect().top;
    const newTop = node.getBoundingClientRect().top - top;
    const delta = newTop - anchor.top;
    if (Math.abs(delta) > 1) el.scrollTop += delta;
  }, [rows, listRef]);

  useEffect(() => {
    const root = listRef.current;
    const target = sentinelRef.current;
    if (!root || !target || !lastNonEmpty || !lastHasMore) return;
    const io = new IntersectionObserver(
      (entries) => {
        if (!entries.some((e) => e.isIntersecting)) return;
        if (!armedRef.current || lastLoadingMore) return;
        armedRef.current = false;
        loadMoreRef.current();
      },
      { root, rootMargin: '200px 0px' },
    );
    io.observe(target);
    return () => io.disconnect();
  }, [listRef, lastNonEmpty, lastHasMore, lastLoadingMore, searchQ]);

  return (
    <>
      {showEmpty && (
        <div className="px-3 py-6 text-center">
          <p className="text-xs text-neutral-500">{t('search.empty')}</p>
          <p className="mt-1 text-11 text-neutral-600">{t('search.emptyHint')}</p>
        </div>
      )}
      {!showEmpty &&
        !hidden &&
        SEARCH_GROUPS.map((groupId) => {
          const g = groups[groupId];
          const groupRows = rows.filter((r) => r.groupId === groupId);
          if (queryEmpty ? groupRows.length === 0 : !groupVisible(g) && groupRows.length === 0) {
            return null;
          }
          return (
            <div key={groupId} className="mb-1">
              <p className="px-2.5 pt-1.5 pb-1 text-11 font-medium text-neutral-500">
                {t(GROUP_TITLE_KEY[groupId])}
              </p>
              {!queryEmpty && g.loading && g.items.length === 0 && (
                <div className="space-y-1 px-2.5 py-1">
                  {[0, 1, 2].map((i) => (
                    <div
                      key={i}
                      className="h-3 animate-pulse rounded bg-edge/[0.06]"
                      style={{ width: `${72 - i * 12}%` }}
                    />
                  ))}
                </div>
              )}
              {groupRows.map((row) => {
                const isActive = activeKey === row.key;
                if (row.kind === 'footer' && row.footer) {
                  const state = row.footer.state;
                  return (
                    <button
                      key={row.key}
                      type="button"
                      data-row-key={row.key}
                      data-active={isActive ? 'true' : undefined}
                      onMouseEnter={() => onActive(row.key)}
                      onClick={() => row.footer?.onActivate()}
                      className={cn(
                        'w-full flex items-center justify-center gap-2 rounded-lg px-2.5 text-11',
                        touch ? 'min-h-11 py-2' : 'py-1.5',
                        isActive ? 'bg-edge/[0.08]' : 'hover:bg-edge/[0.04]',
                        state === 'error'
                          ? 'text-red-400'
                          : state === 'loading' || state === 'pending'
                            ? 'text-neutral-400'
                            : 'text-neutral-300',
                      )}
                    >
                      {(state === 'loading' || state === 'pending') && (
                        <Loader2 className="h-3 w-3 shrink-0 animate-spin" />
                      )}
                      <span className="truncate">{row.label}</span>
                      {row.meta && <span className="shrink-0 text-neutral-600">{row.meta}</span>}
                    </button>
                  );
                }
                const expanded = previewKey === row.key;
                return (
                  <div key={row.key}>
                    <button
                      type="button"
                      data-row-key={row.key}
                      data-active={isActive ? 'true' : undefined}
                      onMouseEnter={() => onActive(row.key)}
                      onClick={() => onActivate(row)}
                      className={cn(
                        'w-full flex items-center gap-2 rounded-lg px-2.5 text-left',
                        touch ? 'min-h-11 py-2' : 'py-1.5',
                        isActive ? 'bg-edge/[0.08]' : 'hover:bg-edge/[0.04]',
                      )}
                    >
                      <GroupIcon
                        groupId={row.groupId}
                        path={row.groupId === 'files' ? row.label : undefined}
                      />
                      <span className="min-w-0 flex-1 truncate text-xs text-neutral-200">
                        <Highlight label={row.label} ranges={row.ranges} />
                      </span>
                      {row.meta && (
                        <span className="shrink-0 max-w-[40%] truncate text-11 text-neutral-500">
                          {row.meta}
                        </span>
                      )}
                      {row.copyText && (
                        <CopyButton
                          text={row.copyText}
                          tip={row.metaFull ?? row.copyText}
                          ariaLabel={t('search.copy')}
                          touch={touch}
                        />
                      )}
                      {(row.groupId === 'sessions' || row.groupId === 'messages') && (
                        <ChevronRight
                          className={cn(
                            'h-3 w-3 shrink-0 text-neutral-600 transition-transform',
                            expanded && 'rotate-90',
                          )}
                        />
                      )}
                    </button>
                    {expanded && (
                      <RowPreview
                        row={row}
                        q={searchQ}
                        t={t}
                        touch={touch}
                        onOpenSession={onOpenSession}
                        onCollapse={onCollapsePreview}
                      />
                    )}
                  </div>
                );
              })}
              {!queryEmpty && (
                <>
                  {g.truncated && (
                    <p className="px-3 py-1.5 text-11 text-neutral-600">{t('search.truncatedHint')}</p>
                  )}
                  {g.skippedProjects > 0 && (
                    <p className="px-3 py-1.5 text-11 text-neutral-600">
                      {t('search.skippedProjects', { count: g.skippedProjects })}
                    </p>
                  )}
                  {!g.hasMore &&
                    !g.error &&
                    !g.pending &&
                    !g.loading &&
                    (g.pageCount > 1 || g.items.length >= GROUP_LIMIT) && (
                      <p className="px-3 py-1.5 text-11 text-neutral-600">
                        {t('search.allLoaded', { count: g.items.length })}
                      </p>
                    )}
                  {groupId === lastNonEmpty && lastHasMore && (
                    <div ref={sentinelRef} className="h-px" aria-hidden />
                  )}
                </>
              )}
            </div>
          );
        })}
    </>
  );
}
