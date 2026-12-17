import { useEffect, useRef, useState } from 'react';
import { usePullLoad } from '@/lib/pull-load';
import type { LifecycleGroup } from '../build-lifecycle-groups';
import { windowGroups } from '../TasksPanel';

/**
 * 折叠条列表窗口与拉动加载：默认最新 10 组、向上/向下触底补拉更早批次，
 * 搜索态自动前翻覆盖整条会话；展开组恒留在窗口内（windowGroups）。
 */
export function useChainPagination({
  sessionId,
  groups,
  matchedGroups,
  expandedGroupId,
  eventsCount,
  olderExhausted,
  query,
  fetchNextPage,
  isFetchingNextPage,
}: {
  sessionId: string;
  groups: LifecycleGroup[];
  matchedGroups: LifecycleGroup[] | null;
  expandedGroupId: string;
  eventsCount: number;
  olderExhausted: boolean;
  query: string;
  fetchNextPage: () => Promise<unknown>;
  isFetchingNextPage: boolean;
}) {
  /** 组头列表滚动窗口：默认最新 10 条，向上滚动/点击加载更早（折叠条级）。 */
  const [groupWindow, setGroupWindow] = useState(10);
  /** 事件链滚动列表（拉动加载要现读它的位置）。 */
  const listRef = useRef<HTMLDivElement | null>(null);

  useEffect(() => {
    setGroupWindow(10);
  }, [sessionId]);

  // 组头列表滚动窗口（折叠条级）：**倒序**（最新组在顶），更早的向列表底部滚触底加载。
  const shownGroups = matchedGroups
    ? matchedGroups.slice().reverse()
    : windowGroups(groups, groupWindow, expandedGroupId).slice().reverse();
  const olderRemaining = groups.length - shownGroups.length;
  const canLoadOlderEvents = !olderExhausted && eventsCount > 0;
  const hasOlder = olderRemaining > 0 || canLoadOlderEvents;
  const atListEnd = (el: HTMLElement | null): boolean =>
    !!el && el.scrollHeight - el.scrollTop - el.clientHeight <= 1;
  const loadOlderGroups = async (): Promise<void> => {
    if (olderRemaining > 0) {
      setGroupWindow((w) => w + 10);
      return;
    }
    if (!canLoadOlderEvents || isFetchingNextPage) return;
    await fetchNextPage();
    setGroupWindow((w) => w + 10);
  };
  /** 拉动加载（向下那头）：触底后继续滚/拖才取更早，且一拉只取一批。 */
  const pull = usePullLoad({
    axis: 'bottom',
    getEdge: () => atListEnd(listRef.current),
    onFire: () => void loadOlderGroups(),
    enabled: hasOlder,
  });

  // 自动补拉：默认承诺「最新 10 条」——头部截断导致窗口内真组不足 10 时静默向前翻页。
  useEffect(() => {
    if (olderExhausted || eventsCount === 0) return;
    if (groups.length >= 10) return;
    void loadOlderGroups();
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [sessionId, groups.length, olderExhausted, eventsCount]);

  // 搜索态自动前翻：折叠条搜索须覆盖整条会话——query 非空时先扩满渲染窗口再逐批拉。
  useEffect(() => {
    if (!query || olderExhausted || eventsCount === 0) return;
    if (groups.length > groupWindow) {
      setGroupWindow(groups.length);
      return;
    }
    const timer = window.setTimeout(() => {
      void loadOlderGroups();
    }, 250);
    return () => window.clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [query, olderExhausted, eventsCount, groups.length, groupWindow]);

  const loadAll = (): void => setGroupWindow((w) => w + groups.length);

  return { listRef, pull, shownGroups, olderRemaining, hasOlder, loadOlderGroups, loadAll };
}
