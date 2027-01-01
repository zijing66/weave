import { useRef } from 'react';
import { keepPreviousData, useQuery } from '@tanstack/react-query';
import type { ProjectFileEntry, ProjectFileListing } from '@/lib/api';
import { fetchProjectFilesListing, projectFilesQueryKey } from '@/components/file-browser/queries';
import { useDebouncedQuery } from '@/components/file-browser/useDebouncedQuery';

export interface FileListingState {
  /** 实际用于查询的搜索词（防抖后的）。 */
  q: string;
  /** 当前查询的真实回包（不含占位旧数据；副作用按它落账）。 */
  listing: ProjectFileListing | null;
  entries: ProjectFileEntry[];
  rootPath: string;
  total: number;
  capped: boolean;
  truncated: boolean;
  loading: boolean;
  error: string | null;
}

/** 目录列表 / 搜索的查询域：防抖、首拍 fresh 预热、错误与加载态。
 *  数据按 projectId + rootId 归属：切项目时旧项目的迟到响应与占位数据都丢弃。 */
export function useFileListing(
  projectId: number,
  rootId: string,
  dir: string,
  query: string,
): FileListingState {
  const debouncedQ = useDebouncedQuery(query);
  const firstLoad = useRef(true);
  const lastListing = useRef<{ id: string; data: ProjectFileListing } | null>(null);
  const id = `${projectId}|${rootId}`;
  const loadedId = useRef(id);
  if (loadedId.current !== id) {
    loadedId.current = id;
    lastListing.current = null;
  }
  const result = useQuery({
    queryKey: [...projectFilesQueryKey(projectId, { dir, q: debouncedQ }), rootId],
    queryFn: async ({ signal }) => {
      const fresh = firstLoad.current;
      firstLoad.current = false;
      const data = await fetchProjectFilesListing(projectId, { dir, q: debouncedQ, fresh }, signal);
      return { id, data };
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
    placeholderData: keepPreviousData,
  });
  const payload = result.data;
  const sameId = payload?.id === id;
  if (payload && sameId && !result.isPlaceholderData) lastListing.current = payload;
  const base = sameId ? (payload?.data ?? lastListing.current?.data) : undefined;
  const error = result.isError
    ? result.error instanceof Error
      ? result.error.message
      : String(result.error)
    : null;
  return {
    q: debouncedQ,
    listing: result.data && sameId && !result.isPlaceholderData ? result.data.data : null,
    entries: result.isError || !sameId ? [] : (result.data?.data.entries ?? lastListing.current?.data.entries ?? []),
    rootPath: base?.root ?? '',
    total: base?.total ?? 0,
    capped: base?.capped ?? false,
    truncated: base?.truncated ?? false,
    loading: result.isFetching || !sameId,
    error,
  };
}
