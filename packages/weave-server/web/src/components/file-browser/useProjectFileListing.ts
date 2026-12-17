import { useCallback, useRef, useState, type Dispatch, type MutableRefObject, type SetStateAction } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ProjectFileEntry } from '@/lib/api';
import { fetchProjectFilesListing, projectFilesQueryKey } from './queries';
import { useDebouncedQuery } from './useDebouncedQuery';

interface ListingParams {
  activeProjectId: number;
  dir: string;
  query: string;
  enabled: boolean;
  setSelected: Dispatch<SetStateAction<number>>;
  focusPathRef: MutableRefObject<string | null>;
  userTouchedRef: MutableRefObject<boolean>;
  visitedRef: MutableRefObject<Map<string, { entries: ProjectFileEntry[]; total: number }>>;
}

export function useProjectFileListing({
  activeProjectId,
  dir,
  query,
  enabled,
  setSelected,
  focusPathRef,
  userTouchedRef,
  visitedRef,
}: ListingParams) {
  // 输入防抖只服务搜索框（连打合并）；项目/目录切换的延迟由驻留表承担（首屏
  // 项目 hover/↑↓ 落定后才到这里），这里 delay=0——再叠一道防抖就是两层延迟。
  const effectiveQ = useDebouncedQuery(query);

  const [epoch, setEpoch] = useState(0);
  /** 打开后的第一拍带 `fresh=1`：旧账毫秒级先出，服务端后台重建、随后静默补一发换新账。 */
  const firstLoad = useRef(true);
  /** 上一波 load 的 (project, dir, q)：同参重复 load 不重置选中（见 queryFn 内）。 */
  const lastLoadKeyRef = useRef<string | null>(null);

  const reload = useCallback((fresh = false) => {
    if (fresh) firstLoad.current = true;
    setEpoch((e) => e + 1);
  }, []);
  const resetLastLoadKey = useCallback(() => {
    lastLoadKeyRef.current = null;
  }, []);

  const listingQuery = useQuery({
    queryKey: projectFilesQueryKey(activeProjectId, { dir, q: effectiveQ, epoch }),
    queryFn: async ({ signal }) => {
      const fresh = firstLoad.current;
      firstLoad.current = false;
      const listing = await fetchProjectFilesListing(
        activeProjectId,
        { dir, q: effectiveQ, fresh },
        signal,
      );
      if (signal.aborted) return listing;
      // 层级递进的账留给父级列：你来时的每一层都在这儿（不为此单独发请求）
      visitedRef.current.set(`${activeProjectId}:${dir}`, {
        entries: listing.entries,
        total: listing.total,
      });
      const want = focusPathRef.current;
      const at = want ? listing.entries.findIndex((e) => e.path === want) : -1;
      focusPathRef.current = null;
      // 父组件重渲会换 projects 引用 → 防抖 effect 同参重跑：这种重复 load
      // 不许重置选中（focusPath 已被首次消费，else 分支会把「返回聚焦」打回
      // 第一行）。只有参数真的变了（换目录/换词/换项目）才落 0 或定位。
      const key = `${activeProjectId}:${dir}:${effectiveQ}`;
      const sameAsLast = lastLoadKeyRef.current === key;
      lastLoadKeyRef.current = key;
      if (userTouchedRef.current) {
        setSelected((i) => Math.min(i, listing.entries.length - 1));
      } else if (!sameAsLast) {
        setSelected(at >= 0 ? at : 0);
      }
      return listing;
    },
    enabled,
    staleTime: 0,
    gcTime: 0,
    placeholderData: (prev, prevQuery) =>
      prevQuery && prevQuery.queryKey[1] === activeProjectId ? prev : undefined,
  });

  const listing = listingQuery.data;
  const entries = listingQuery.isError ? [] : (listing?.entries ?? []);
  const total = listing?.total ?? 0;
  const capped = listing?.capped ?? false;
  const truncated = listing?.truncated ?? false;
  const root = listing?.root ?? '';
  const loading = listingQuery.isFetching || listingQuery.isPending;
  const error = listingQuery.isError
    ? listingQuery.error instanceof Error
      ? listingQuery.error.message
      : String(listingQuery.error)
    : null;

  // 手动索引重建（懒语义）：点按钮才定向重扫当前目录子树，await 新账回来后重拉列表。
  const [refreshing, setRefreshing] = useState(false);
  const refreshIndex = useCallback(() => {
    if (refreshing || !activeProjectId) return;
    setRefreshing(true);
    api
      .refreshProjectFilesDir(activeProjectId, dir)
      .catch(() => {})
      .then(() => {
        // 重扫完成后静默重拉当前目录（带新索引的常规一拍）
        setEpoch((e) => e + 1);
      })
      .finally(() => setRefreshing(false));
  }, [refreshing, activeProjectId, dir]);

  return {
    entries,
    total,
    capped,
    truncated,
    root,
    loading,
    error,
    refreshing,
    refreshIndex,
    reload,
    resetLastLoadKey,
  };
}
