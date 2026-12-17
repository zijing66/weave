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

/** 目录列表 / 搜索的查询域：防抖、首拍 fresh 预热、错误与加载态。 */
export function useFileListing(projectId: number, dir: string, query: string): FileListingState {
  const debouncedQ = useDebouncedQuery(query);
  const firstLoad = useRef(true);
  const lastListing = useRef<ProjectFileListing | null>(null);
  const result = useQuery({
    queryKey: projectFilesQueryKey(projectId, { dir, q: debouncedQ }),
    queryFn: async ({ signal }) => {
      const fresh = firstLoad.current;
      firstLoad.current = false;
      return fetchProjectFilesListing(projectId, { dir, q: debouncedQ, fresh }, signal);
    },
    staleTime: 0,
    gcTime: 0,
    retry: false,
    placeholderData: keepPreviousData,
  });
  if (result.data && !result.isPlaceholderData) lastListing.current = result.data;
  const base = result.data ?? lastListing.current;
  const error = result.isError
    ? result.error instanceof Error
      ? result.error.message
      : String(result.error)
    : null;
  return {
    q: debouncedQ,
    listing: result.data && !result.isPlaceholderData ? result.data : null,
    entries: result.isError ? [] : (result.data?.entries ?? base?.entries ?? []),
    rootPath: base?.root ?? '',
    total: base?.total ?? 0,
    capped: base?.capped ?? false,
    truncated: base?.truncated ?? false,
    loading: result.isFetching,
    error,
  };
}
