import { useCallback, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import type { Harness } from '@weavecode/core/harness';
import type { EnableOverride } from '@weavecode/core/tool';
import { api, type AssetScope, type PluginRow, type ToolkitPack } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { packRowKey } from './toolkit-model';

/** 工具包数据面：查询、SSE 失效与启停/卸载/清理动作。 */
export function useToolkit(projectId: number, scope: AssetScope) {
  const t = useT();
  const queryClient = useQueryClient();
  const toolkitQuery = useQuery({
    queryKey: ['toolkit', projectId],
    queryFn: () => api.listToolkit(projectId),
    staleTime: Infinity,
    retry: false,
  });
  const pluginStateQuery = useQuery({
    queryKey: ['plugin-state', projectId],
    queryFn: () => api.listPluginState(projectId),
    enabled: scope === 'user',
    staleTime: Infinity,
    retry: false,
  });
  const packs = toolkitQuery.data?.packs ?? null;
  const legacyCopies = toolkitQuery.data?.legacyCopies ?? [];
  const pluginRows: PluginRow[] = pluginStateQuery.data ?? [];
  const { show } = useToast();
  const fb = useActionFeedback();

  const rowBusy = (pack: ToolkitPack) => fb.stateOf(packRowKey(pack)) === 'loading';

  const refresh = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['toolkit', projectId] });
    if (scope === 'user') {
      void queryClient.invalidateQueries({ queryKey: ['plugin-state', projectId] });
    }
  }, [queryClient, projectId, scope]);

  // 任一客户端开了/卸了工具包后服务端推 invalidate('toolkit') → 重拉当前项目。
  useEffect(
    () => registerInvalidator('toolkit', () => {
      void queryClient.invalidateQueries({ queryKey: ['toolkit', projectId] });
    }),
    [projectId, queryClient],
  );
  useEffect(() => {
    if (toolkitQuery.isError && toolkitQuery.data === undefined) {
      show('error', t('toolkit.loadFailed', { error: errorText(toolkitQuery.error) }));
    }
  }, [toolkitQuery.isError, toolkitQuery.data, toolkitQuery.error, show, t]);

  const toggle = async (pack: ToolkitPack, enabled: boolean): Promise<void> => {
    const key = packRowKey(pack);
    if (rowBusy(pack)) return;
    await fb.run(
      key,
      async () => {
        const result = await api.toggleToolkit(projectId, pack.id, enabled, pack.sourceRoot);
        if (result.warnings.length > 0) show('info', result.warnings.join('；'));
        refresh();
      },
      { fail: (e) => t('toolkit.toggleFailed', { error: errorText(e) }) },
    );
  };

  /** user 档启停覆写循环（inherit → on → off）：状态源 = 服务端行的 enable。 */
  const cycleUserEnable = async (
    pack: ToolkitPack,
    next: EnableOverride,
    harness: Harness,
  ): Promise<void> => {
    const key = packRowKey(pack);
    if (rowBusy(pack)) return;
    await fb.run(
      key,
      async () => {
        await api.putPluginState(projectId, harness, pack.key!, 'user', next);
        refresh();
      },
      { fail: (e) => t('toolkit.toggleFailed', { error: errorText(e) }) },
    );
  };

  /** 卸载：与 harness 对齐（CC/mod = claude plugin uninstall；表面包清扫文件）。 */
  const uninstall = async (pack: ToolkitPack): Promise<void> => {
    const key = packRowKey(pack);
    if (rowBusy(pack)) return;
    await fb.run(
      key,
      async () => {
        const result = await api.uninstallToolkit(projectId, pack.id, pack.sourceRoot);
        if (result.warnings.length > 0) show('info', result.warnings.join('；'));
        refresh();
        show('success', t('toolkit.uninstalled', { name: pack.name }));
      },
      { fail: (e) => t('toolkit.uninstallFailed', { error: errorText(e) }) },
    );
  };

  const cleanupLegacy = async (): Promise<void> => {
    await fb.run(
      'legacy-cleanup',
      async () => {
        await api.cleanupToolkitLegacyCopies(projectId);
        refresh();
        show('success', t('toolkit.legacyCleaned'));
      },
      { fail: (e) => t('toolkit.toggleFailed', { error: errorText(e) }) },
    );
  };

  return {
    packs,
    legacyCopies,
    pluginRows,
    fb,
    rowBusy,
    toggle,
    cycleUserEnable,
    uninstall,
    cleanupLegacy,
  };
}
