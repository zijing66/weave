import { useEffect, useMemo } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type HookDispatch, type HookEventRow, type HookRule } from '@/lib/api';
import { subscribeHook, type HookFrame } from '@/lib/sse';

/**
 * 事件链数据面：本会话 hook 事件分页拉取、本项目规则、SSE 帧驱动的 500ms
 * 防抖失效（只认自己 sessionId，不因别的会话抖动）、派发按会话归表。
 */
export function useSessionChainData({
  projectId,
  sessionId,
  dispatches,
}: {
  projectId: number;
  sessionId: string;
  dispatches: HookDispatch[];
}) {
  const queryClient = useQueryClient();
  const eventsQuery = useInfiniteQuery({
    queryKey: ['session-hooks', projectId, sessionId],
    queryFn: ({ pageParam }) => api.listSessionHooks(projectId, sessionId, 300, pageParam),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (lastPage, allPages) => {
      if (lastPage.length < 300) return undefined;
      const seen = new Set<number>();
      for (const page of allPages.slice(0, -1)) for (const e of page) seen.add(e.id);
      if (lastPage.every((e) => seen.has(e.id))) return undefined;
      const ids = allPages.flat().map((e) => e.id);
      return ids.length > 0 ? Math.min(...ids) : undefined;
    },
    staleTime: Infinity,
    retry: false,
  });
  const rulesQuery = useQuery({
    queryKey: ['hooks-rules', 'project', projectId],
    queryFn: () => api.listHooksRules(projectId),
    staleTime: Infinity,
    retry: false,
  });
  const events = useMemo(() => {
    const map = new Map<number, HookEventRow>();
    for (const page of eventsQuery.data?.pages ?? []) for (const e of page) map.set(e.id, e);
    return [...map.values()].sort((a, b) => a.id - b.id);
  }, [eventsQuery.data]);
  const loading = eventsQuery.isFetching;
  const rules: HookRule[] = rulesQuery.data ?? [];
  const olderExhausted = eventsQuery.data ? !eventsQuery.hasNextPage : false;

  // 本会话的 hook 帧 → 防抖失效事件链（只认自己 sessionId，不因别的会话抖动）。
  useEffect(() => {
    let refreshTimer: number | null = null;
    const onHook = (f: HookFrame): void => {
      if (f.sessionId !== sessionId) return;
      if (refreshTimer !== null) window.clearTimeout(refreshTimer);
      refreshTimer = window.setTimeout(() => {
        refreshTimer = null;
        void queryClient.invalidateQueries({ queryKey: ['session-hooks', projectId, sessionId] });
      }, 500);
    };
    return subscribeHook(onHook);
  }, [projectId, sessionId, queryClient]);

  const dispatchesBySession = useMemo(() => {
    const m = new Map<string, (typeof dispatches)[number][]>();
    for (const d of dispatches) {
      if (!d.sessionId) continue;
      const list = m.get(d.sessionId) ?? [];
      list.push(d);
      m.set(d.sessionId, list);
    }
    return m;
  }, [dispatches]);

  return {
    events,
    loading,
    rules,
    olderExhausted,
    fetchNextPage: eventsQuery.fetchNextPage,
    isFetchingNextPage: eventsQuery.isFetchingNextPage,
    dispatchesBySession,
  };
}
