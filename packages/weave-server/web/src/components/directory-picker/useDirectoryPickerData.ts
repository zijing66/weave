import { useQuery } from '@tanstack/react-query';
import { api, type BrowseChild, type BrowseRoot } from '@/lib/api';
import { ROOT_ORDER } from './helpers';

function useFsRoots(open: boolean) {
  const query = useQuery({
    queryKey: ['fs-roots'],
    queryFn: () =>
      api.listFsRoots().then((r) => {
        const order = new Map(ROOT_ORDER.map((k, i) => [k, i]));
        return [...r].sort((a, b) => (order.get(a.kind) ?? 99) - (order.get(b.kind) ?? 99));
      }),
    enabled: open,
    gcTime: 0,
  });
  return {
    roots: query.data ?? ([] as BrowseRoot[]),
    error: query.isError ? String(query.error) : null,
  };
}

/** 目录列表实时查询：每次导航现拉，不落任何缓存。 */
function useFsChildren(scope: 'entries' | 'focused', path: string | null, enabled: boolean) {
  return useQuery({
    queryKey: ['fs-children', scope, path],
    queryFn: () => api.listFsChildren(path!),
    enabled: enabled && path !== null,
    staleTime: 0,
    gcTime: 0,
    placeholderData: (prev, prevQuery) =>
      prevQuery && prevQuery.queryKey[2] !== null ? prev : undefined,
  });
}

export function useDirectoryPickerData({
  open,
  curDir,
  focused,
}: {
  open: boolean;
  curDir: string | null;
  focused: string | null;
}) {
  const rootsQuery = useFsRoots(open);
  const entriesQuery = useFsChildren('entries', curDir, open);
  const focusedQuery = useFsChildren('focused', focused, open);

  const entries: BrowseChild[] =
    curDir === null ? [] : entriesQuery.isError ? [] : (entriesQuery.data ?? []);
  const loading =
    curDir !== null && (entriesQuery.isFetching || entriesQuery.isPending);
  const entriesError = entriesQuery.isError ? String(entriesQuery.error) : null;

  const subEntries: BrowseChild[] | null =
    focused === null ? null : focusedQuery.isError ? [] : (focusedQuery.data ?? null);
  const subLoading =
    focused !== null && (focusedQuery.isFetching || focusedQuery.isPending);

  return {
    roots: rootsQuery.roots,
    entries,
    loading,
    error: entriesError ?? (curDir === null ? rootsQuery.error : null),
    subEntries,
    subLoading,
  };
}
