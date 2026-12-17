import { useCallback, useState } from 'react';
import type { QueryClient } from '@tanstack/react-query';
import { api, type MarketItem, type MarketUpdateCheck } from '@/lib/api';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { loadCheckCache, saveCheckCache } from './market-model';

/** 市场源管理动作：导入、检查/刷新更新、移除、迁入。 */
export function useMarketSources({
  selectedId,
  setSelectedId,
  refreshMarket,
  queryClient,
  fb,
  show,
  t,
}: {
  selectedId: number | null;
  setSelectedId: (id: number | null) => void;
  refreshMarket: () => Promise<void>;
  queryClient: QueryClient;
  fb: ActionFeedback;
  show: (tone: 'success' | 'error' | 'info', message: string) => void;
  t: ReturnType<typeof import('@/i18n/I18nProvider').useT>;
}) {
  const [checkCache, setCheckCache] = useState(loadCheckCache);
  const marketStatus = checkCache.status;
  /** 最近一次检查更新的时刻（结果集同源）：来源行 tooltip 提示新鲜度；0 = 未查过。 */
  const checkedAt = checkCache.checkedAt;
  const [gitUrl, setGitUrl] = useState('');

  const checking = fb.stateOf('mkt-check-updates') === 'loading';
  const refreshing = fb.stateOf('mkt-refresh-all') === 'loading';
  const gitImporting = fb.stateOf('mkt-git-import') === 'loading';

  /** 检查结果并入 status 表 + 记时刻 + 写 sessionStorage（关闭页面后还能接上）。 */
  const mergeCheckResults = useCallback(
    (results: MarketUpdateCheck[]) => {
      const at = Date.now();
      setCheckCache((prev) => {
        const next = new Map(prev.status);
        for (const r of results) next.set(r.id, r.status);
        saveCheckCache(next, at);
        return { status: next, checkedAt: at };
      });
    },
    [],
  );

  async function handleCheckUpdates() {
    if (checking) return;
    await fb.run(
      'mkt-check-updates',
      async () => {
        const results = await api.checkMarketUpdates();
        mergeCheckResults(results);
        show('success', t('library.checkDone', { n: results.filter((r) => r.status === 'update-available').length }));
      },
      { fail: (e) => t('library.checkFailed', { error: errorText(e) }) },
    );
  }

  /** 单源检查更新（来源行的检查图标）：只查这一个，结果并入 status 表。 */
  async function handleCheckOne(item: MarketItem) {
    await fb.run(
      `mkt-check-one:${item.id}`,
      async () => {
        const results = await api.checkMarketUpdates([item.id]);
        mergeCheckResults(results);
        const hit = results.filter((r) => r.status === 'update-available').length;
        show('success', t('library.checkDone', { n: hit }));
      },
      { fail: (e) => t('library.checkFailed', { error: errorText(e) }) },
    );
  }

  /** 单源刷新（检查到有更新后，检查钮变同步钮）：重拷/重 clone + 重查。 */
  async function handleRefreshOne(item: MarketItem) {
    await fb.run(
      `mkt-refresh-one:${item.id}`,
      async () => {
        await api.refreshMarketCache([item.id]);
        await refreshMarket();
        await queryClient.invalidateQueries({ queryKey: ['market-library'] });
        const recheck = await api.checkMarketUpdates([item.id]);
        mergeCheckResults(recheck);
        show('success', t('library.refreshDone', { n: 1 }));
      },
      { fail: (e) => t('library.refreshFailed', { error: errorText(e) }) },
    );
  }

  async function handleRefreshAll() {
    const ids = [...marketStatus.entries()]
      .filter(([, s]) => s === 'update-available')
      .map(([id]) => id);
    if (!ids.length || refreshing) return;
    await fb.run(
      'mkt-refresh-all',
      async () => {
        await api.refreshMarketCache(ids);
        await refreshMarket();
        await queryClient.invalidateQueries({ queryKey: ['market-library'] }); // 副本已刷新，缓存作废重扫
        const recheck = await api.checkMarketUpdates(ids);
        mergeCheckResults(recheck);
        show('success', t('library.refreshDone', { n: ids.length }));
      },
      { fail: (e) => t('library.refreshFailed', { error: errorText(e) }) },
    );
  }

  async function handlePicked(paths: string[]) {
    await fb.run(
      'mkt-import-dirs',
      async () => {
        let lastId: number | null = null;
        let ok = 0;
        for (const p of paths) {
          try {
            const item = await api.importMarketDir(p);
            lastId = item.id;
            ok++;
          } catch (e) {
            show('error', t('library.importDirFail', { path: p, error: errorText(e) }));
          }
        }
        if (ok > 0) show('success', t('library.importDirOk', { n: ok }));
        await refreshMarket();
        await queryClient.invalidateQueries({ queryKey: ['market-library'] });
        if (lastId !== null) setSelectedId(lastId);
      },
      { fail: (e) => t('library.importFailed', { error: errorText(e) }) },
    );
  }

  async function handleGitImport() {
    const url = gitUrl.trim();
    if (!url || gitImporting) return;
    await fb.run(
      'mkt-git-import',
      async () => {
        const item = await api.importMarketGit(url);
        setGitUrl('');
        await refreshMarket();
        await queryClient.invalidateQueries({ queryKey: ['market-library'] });
        setSelectedId(item.id);
        show('success', t('library.importGitOk', { name: item.resourceId ?? item.path }));
      },
      { fail: (e) => t('library.importFailed', { error: errorText(e) }) },
    );
  }

  async function removeItem(item: MarketItem) {
    const key = `mkt-remove:${item.id}`;
    if (fb.stateOf(key) === 'loading') return;
    await fb.run(
      key,
      async () => {
        let warning: string | undefined;
        if (item.managed) warning = (await api.removeMarket(item.id)).warning;
        else await api.removeLibrary(item.id);
        if (selectedId === item.id) setSelectedId(null);
        await refreshMarket();
        queryClient.removeQueries({ queryKey: ['market-library', item.id] });
        show('success', t('library.removedOk', { name: item.resourceId ?? item.path }));
        if (warning) show('info', t('library.removeDeregWarn', { error: warning }));
      },
      { fail: (e) => t('library.removeFailed', { error: errorText(e) }) },
    );
  }

  /** legacy 外部源显式迁入市场（复制 + 改写相对路径）。 */
  async function migrateLibrary(item: MarketItem) {
    const key = `mkt-migrate:${item.id}`;
    if (fb.stateOf(key) === 'loading') return;
    await fb.run(
      key,
      async () => {
        const migrated = await api.migrateLibrary(item.id);
        await refreshMarket();
        await queryClient.invalidateQueries({ queryKey: ['market-library'] });
        setSelectedId(migrated.id);
        show('success', t('library.migratedOk', { name: migrated.resourceId ?? migrated.path }));
      },
      { fail: (e) => t('library.migrateFailed', { error: errorText(e) }) },
    );
  }

  return {
    marketStatus,
    checkedAt,
    gitUrl,
    setGitUrl,
    checking,
    refreshing,
    gitImporting,
    handleCheckUpdates,
    handleCheckOne,
    handleRefreshOne,
    handleRefreshAll,
    handlePicked,
    handleGitImport,
    removeItem,
    migrateLibrary,
  };
}
