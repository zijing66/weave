import { useCallback, useEffect, useMemo } from 'react';
import { useInfiniteQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type {
  SearchContentHit,
  SearchFileHit,
  SearchMessageHit,
  SearchSessionHit,
} from '@/lib/api';
import { GROUP_LIMIT, type GroupData, type PaletteGroups, type SearchGroup } from './types';

function useSearchGroup<T>(group: SearchGroup, q: string, enabled: boolean): GroupData<T> {
  const query = useInfiniteQuery({
    queryKey: ['search', group, q],
    queryFn: ({ pageParam, signal }) =>
      api.searchGroup<T>(group, q, { cursor: pageParam, limit: GROUP_LIMIT }, signal),
    initialPageParam: null as string | null,
    getNextPageParam: (last) =>
      last.page.hasMore && last.page.nextCursor ? last.page.nextCursor : undefined,
    enabled: enabled && q !== '',
    staleTime: 0,
    gcTime: 0,
    retry: false,
  });

  const pages = query.data?.pages;
  const items = useMemo(() => {
    const out: T[] = [];
    for (const page of pages ?? []) {
      for (const item of page.items) out.push(item);
    }
    return out;
  }, [pages]);
  const last = pages?.[pages.length - 1];
  const lastPending = last?.page.pending ?? false;
  const lastCount = last?.items.length ?? 0;
  const hasNextPage = query.hasNextPage ?? false;
  const fetchingNext = query.isFetchingNextPage;
  const fetchNextPage = query.fetchNextPage;

  // 服务端 budget 到点先回半页 + pending：页未满时自动续拉，直到填满或扫完。
  useEffect(() => {
    if (!enabled || !lastPending) return;
    if (lastCount >= GROUP_LIMIT) return;
    if (!hasNextPage || fetchingNext) return;
    void fetchNextPage();
  }, [enabled, lastPending, lastCount, hasNextPage, fetchingNext, fetchNextPage]);

  const loadMore = useCallback(() => {
    if (hasNextPage && !fetchingNext) void fetchNextPage();
  }, [hasNextPage, fetchingNext, fetchNextPage]);

  const isNextError = query.isFetchNextPageError;
  const refetch = query.refetch;
  const retry = useCallback(() => {
    if (isNextError) void fetchNextPage();
    else void refetch();
  }, [isNextError, fetchNextPage, refetch]);

  const loading = query.isLoading;
  const error = query.isError
    ? query.error instanceof Error
      ? query.error.message
      : String(query.error)
    : null;
  const truncated = last?.page.truncated ?? false;
  const skippedProjects = last?.page.skippedProjects ?? 0;
  const pageCount = pages?.length ?? 0;

  return useMemo(
    () => ({
      items,
      loading,
      loadingMore: fetchingNext,
      error,
      hasMore: hasNextPage,
      truncated,
      pending: lastPending,
      skippedProjects,
      pageCount,
      loadMore,
      retry,
    }),
    [
      items,
      loading,
      fetchingNext,
      error,
      hasNextPage,
      truncated,
      lastPending,
      skippedProjects,
      pageCount,
      loadMore,
      retry,
    ],
  );
}

export function usePaletteSearch({
  open,
  q,
  enabled,
}: {
  open: boolean;
  q: string;
  enabled: boolean;
}): PaletteGroups {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (!open) void queryClient.cancelQueries({ queryKey: ['search'] });
  }, [open, queryClient]);
  const sessions = useSearchGroup<SearchSessionHit>('sessions', q, enabled);
  const messages = useSearchGroup<SearchMessageHit>('messages', q, enabled);
  const files = useSearchGroup<SearchFileHit>('files', q, enabled);
  const content = useSearchGroup<SearchContentHit>('content', q, enabled);
  return useMemo(
    () => ({ sessions, messages, files, content }),
    [sessions, messages, files, content],
  );
}
