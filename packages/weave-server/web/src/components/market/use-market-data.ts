import { useCallback, useEffect, useMemo } from 'react';
import { useQueries, useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type MarketItem } from '@/lib/api';
import {
  buildInstallationIndex,
  filterAndRankRows,
  rowsOfLibrary,
  rowsOfSharedMcp,
  type MarketRow,
} from '@/lib/market-rows';
import { registerInvalidator, subscribeFrame } from '@/lib/sse';
import { MCP_VIEW_ID, fetchLibraryAssets } from './market-model';

/** 市场数据面：市场源、MCP 共享、安装位置与库资产的查询/失效/行集派生。 */
export function useMarketData({
  selectedId,
  query,
}: {
  selectedId: number | null;
  query: string;
}) {
  const queryClient = useQueryClient();
  const marketQuery = useQuery({
    queryKey: ['market'],
    queryFn: () => api.listMarket(),
    staleTime: Infinity,
    retry: false,
  });
  const sharedMcpQuery = useQuery({
    queryKey: ['mcp-shared'],
    queryFn: () => api.listMcpShared().then((r) => r.shared),
    staleTime: Infinity,
    retry: false,
  });
  const installationsQuery = useQuery({
    queryKey: ['installations'],
    queryFn: () => api.listInstallations(),
    staleTime: Infinity,
    retry: false,
  });
  const market: MarketItem[] = marketQuery.data ?? [];
  const sharedMcp = sharedMcpQuery.data ?? [];
  const installIndex = useMemo(
    () => buildInstallationIndex(installationsQuery.data ?? []),
    [installationsQuery.data],
  );

  const reloadInstallations = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['installations'] });
  }, [queryClient]);
  const reloadSharedMcp = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['mcp-shared'] });
  }, [queryClient]);
  const refreshMarket = useCallback(async () => {
    await queryClient.invalidateQueries({ queryKey: ['market'] });
  }, [queryClient]);

  useEffect(
    () =>
      registerInvalidator('market', () => {
        void queryClient.invalidateQueries({ queryKey: ['market'] });
        void queryClient.invalidateQueries({ queryKey: ['market-library'] });
      }),
    [queryClient],
  );

  // 安装返显：装/卸成功后服务端发 installations 失效帧（watch 账异步落，装完的
  // 响应先回）——帧到即重拉位置快照，滑条/徽标随之点亮。
  useEffect(
    () => registerInvalidator('installations', () => {
      void queryClient.invalidateQueries({ queryKey: ['installations'] });
    }),
    [queryClient],
  );

  // 项目档资产走 watch 缓存（最终一致）：安装响应先回、watch 账稍后才落，
  // asset 帧到即重拉一次位置快照补上返显。
  useEffect(() => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const off = subscribeFrame('asset', () => {
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        void queryClient.invalidateQueries({ queryKey: ['installations'] });
      }, 250);
    });
    return () => {
      off();
      if (timer) clearTimeout(timer);
    };
  }, [queryClient]);

  const searching = query.trim().length > 0;
  const selectedLibQuery = useQuery({
    queryKey: ['market-library', selectedId],
    queryFn: () => fetchLibraryAssets(selectedId!),
    enabled: selectedId !== null && selectedId !== MCP_VIEW_ID,
    staleTime: Infinity,
    retry: false,
  });
  const searchQueries = useQueries({
    queries: searching
      ? market.map((m) => ({
          queryKey: ['market-library', m.id],
          queryFn: () => fetchLibraryAssets(m.id),
          staleTime: Infinity,
          retry: false,
        }))
      : [],
  });
  const loadingLib = selectedLibQuery.isLoading;
  const queryError =
    marketQuery.error ??
    installationsQuery.error ??
    sharedMcpQuery.error ??
    selectedLibQuery.error ??
    searchQueries.find((q) => q.error)?.error ??
    null;

  /** 当前展示的行集：搜索 = 全部源并集过滤排序；否则 = 选中源的摊平行。
   *  MCP 共享行只属于 MCP 配置视图（专属渲染），不混进这里的兜底。 */
  const rows: MarketRow[] = useMemo(() => {
    const shared = rowsOfSharedMcp(sharedMcp);
    if (searching) {
      const all = [
        ...shared,
        ...searchQueries.flatMap((q) => (q.data ? rowsOfLibrary(0, q.data) : [])),
      ];
      return filterAndRankRows(all, query);
    }
    if (selectedId === null) return [];
    const assets = selectedLibQuery.data;
    return assets ? rowsOfLibrary(selectedId, assets) : [];
  }, [searching, query, selectedLibQuery.data, selectedId, sharedMcp, searchQueries]);

  return {
    market,
    sharedMcp,
    installIndex,
    reloadInstallations,
    reloadSharedMcp,
    refreshMarket,
    queryClient,
    searching,
    loadingLib,
    queryError,
    rows,
  };
}
