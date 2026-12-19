import { useEffect, useRef, type Dispatch, type SetStateAction } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';
import type { SearchFileHit } from '@/lib/api';
import { useDebouncedQuery } from './useDebouncedQuery';

export function useGlobalFileSearch({
  query,
  projectListShown,
  setProjSelected,
}: {
  query: string;
  projectListShown: boolean;
  setProjSelected: Dispatch<SetStateAction<number>>;
}) {
  const trimmed = query.trim();
  const effectiveQ = useDebouncedQuery(query);

  const searchQuery = useQuery({
    queryKey: ['search-files', effectiveQ],
    queryFn: ({ signal }) =>
      api.searchGroup<SearchFileHit>('files', effectiveQ, { limit: 100 }, signal),
    enabled: projectListShown && effectiveQ !== '',
    staleTime: 0,
    gcTime: 0,
    placeholderData: keepPreviousData,
  });

  /** 上一拍搜索词有无：只在「有词 → 无词」（用户清词退出搜索）时才重置首屏
   *  聚焦——effect 随 projectListShown 每次进出项目都重跑，无脑 setProjSelected(0)
   *  会把返回首屏的聚焦打回第一行。 */
  const hadQueryRef = useRef(false);
  useEffect(() => {
    if (!projectListShown) return;
    if (!trimmed) {
      if (hadQueryRef.current) {
        hadQueryRef.current = false;
        setProjSelected(0);
      }
      return;
    }
    hadQueryRef.current = true;
  }, [trimmed, projectListShown, setProjSelected]);

  const active = projectListShown && effectiveQ !== '';
  const fileHits = active && !searchQuery.isError ? (searchQuery.data?.items ?? null) : null;
  const hitsTruncated =
    active && !searchQuery.isError
      ? (searchQuery.data?.page.hasMore ?? false) || (searchQuery.data?.page.truncated ?? false)
      : false;
  return { fileHits, hitsTruncated };
}
