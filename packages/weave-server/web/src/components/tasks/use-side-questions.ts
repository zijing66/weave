import { useCallback, useEffect, useMemo } from 'react';
import { useInfiniteQuery, useQueryClient, type InfiniteData } from '@tanstack/react-query';
import { api, type SideQuestionRow } from '@/lib/api';
import { subscribeHook } from '@/lib/sse';
import { PAGE, mergeSideQuestionPages, upsertSideQuestionRows } from './side-question-model';

const sideQuestionKey = (sessionId: string) => ['side-questions', sessionId] as const;

/**
 * 旁路会话历史的数据域：倒序游标翻页（最新一页 + 向上取更早）、认领帧失效重拉、
 * 发送回执就地并入。查询缓存是唯一落点，组件只消费 rows 与翻页动作。
 */
export function useSideQuestions(sessionId: string) {
  const queryClient = useQueryClient();
  const query = useInfiniteQuery({
    queryKey: sideQuestionKey(sessionId),
    queryFn: ({ pageParam }) => api.listSideQuestions(sessionId, { beforeId: pageParam, limit: PAGE }),
    initialPageParam: undefined as number | undefined,
    getNextPageParam: (lastPage) =>
      lastPage.length < PAGE ? undefined : lastPage[lastPage.length - 1]?.id,
    retry: false,
  });

  // 认领 = 一次转场（旁路回答到账）：重拉最新一页即可，不做增量协议
  useEffect(
    () =>
      subscribeHook(
        (frame) => {
          if (frame.sessionId === sessionId) {
            void queryClient.invalidateQueries({ queryKey: sideQuestionKey(sessionId) });
          }
        },
        ['sideQuestion.answered'],
      ),
    [sessionId, queryClient],
  );

  const rows = useMemo(
    () => (query.isPending ? null : mergeSideQuestionPages(query.data?.pages ?? [])),
    [query.isPending, query.data],
  );
  const headDone = query.isSuccess ? !query.hasNextPage : false;
  const loadingEarlier = query.isFetchingNextPage;

  /** 取更早一页（拉动触发；贴顶不动不取）。 */
  const loadEarlier = useCallback(async (): Promise<void> => {
    if (!query.hasNextPage || query.isFetchingNextPage) return;
    try {
      await query.fetchNextPage();
    } catch {
      // 翻了没翻到不算错（下次拉动再试）
    }
  }, [query]);

  /** 发送回执/乐观回显并入缓存（同 id 覆盖、按 id 倒序）。 */
  const mergeRow = useCallback(
    (row: SideQuestionRow): void => {
      queryClient.setQueryData<InfiniteData<SideQuestionRow[], number | undefined>>(
        sideQuestionKey(sessionId),
        (prev) => {
          if (!prev) return { pages: [[row]], pageParams: [undefined] };
          const pages = prev.pages.length > 0 ? prev.pages : [[]];
          const first = pages[0] ?? [];
          return {
            ...prev,
            pages: [upsertSideQuestionRows(first, row), ...pages.slice(1)],
          };
        },
      );
      void queryClient.invalidateQueries({ queryKey: sideQuestionKey(sessionId) });
    },
    [queryClient, sessionId],
  );

  return { rows, headDone, loadingEarlier, loadEarlier, mergeRow };
}
