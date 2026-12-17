import { useCallback, useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import {
  api,
  type GlobalSkillGroup,
  type McpRow,
  type PluginRow,
  type ProjectRow,
  type StatuslineSource,
} from '@/lib/api';
import { useToast } from '@/components/Toast';

export const projectAssetsKey = (projectId: number) => ['project-assets', projectId] as const;
export const projectMcpKey = (projectId: number) => ['project-mcp', projectId] as const;
export const globalSkillsKey = (projectId: number) => ['global-skills', projectId] as const;
export const pluginStateKey = (projectId: number) => ['plugin-state', projectId] as const;
export const statuslineKey = (projectId: number) => ['statusline', projectId, null] as const;
export const globalFileAssetsKey = ['global-file-assets'] as const;

const CAPABILITIES_QUERY = {
  queryKey: ['capabilities'] as const,
  queryFn: () => api.capabilities(),
  staleTime: Infinity,
  retry: false,
};

const FACTORY_STATUS_QUERY = {
  queryKey: ['factory-status'] as const,
  queryFn: () => api.factoryStatus(),
  staleTime: Infinity,
  retry: false,
};

/**
 * Dashboard 服务端数据面（TanStack Query）：能力矩阵、出厂状态、项目资产/MCP/
 * 全局技能/插件行/statusline、全局文件树。选中项目/模式变化由 query key 驱动；
 * 旧代码里 loadProject/selectGlobal 的「每次进项目/全局都重拉」由 route 层
 * invalidate 对应 key 保留。SSE 帧与变更后的刷新走下面这些 invalidate 回调。
 */
export function useDashboardData({
  selected,
  globalMode,
  projects,
}: {
  selected: ProjectRow | null;
  globalMode: boolean;
  projects: ProjectRow[];
}) {
  const queryClient = useQueryClient();
  const { show } = useToast();
  const capsQuery = useQuery(CAPABILITIES_QUERY);
  const factoryQuery = useQuery(FACTORY_STATUS_QUERY);
  const anchorProject = selected ?? projects[0];
  const anchorId = anchorProject?.id ?? 0;
  const projectId = selected?.id;
  const projectScopedEnabled = globalMode || !!selected;

  const assetsQuery = useQuery({
    queryKey: projectAssetsKey(projectId ?? 0),
    queryFn: () => api.listAssets(projectId!),
    enabled: projectId !== undefined && !globalMode,
    staleTime: 0,
    retry: false,
  });
  const mcpQuery = useQuery({
    queryKey: projectMcpKey(anchorId),
    queryFn: () => api.listMcp(anchorId),
    enabled: projectScopedEnabled,
    staleTime: 0,
    retry: false,
  });
  const globalSkillsQuery = useQuery({
    queryKey: globalSkillsKey(anchorId),
    queryFn: () => api.listGlobalSkills(anchorId),
    enabled: projectScopedEnabled,
    staleTime: 0,
    retry: false,
  });
  const pluginRowsQuery = useQuery({
    queryKey: pluginStateKey(anchorId),
    queryFn: () => api.listPluginState(anchorId),
    enabled: projectScopedEnabled,
    staleTime: 0,
    retry: false,
  });
  const statuslineQuery = useQuery({
    queryKey: statuslineKey(projectId ?? 0),
    queryFn: () => api.getStatusline(projectId!),
    enabled: projectId !== undefined && !globalMode,
    staleTime: 0,
    retry: false,
  });
  const globalAssetsQuery = useQuery({
    queryKey: globalFileAssetsKey,
    queryFn: () => api.listGlobalFileAssets(),
    enabled: globalMode,
    staleTime: 0,
    retry: false,
  });

  useEffect(() => {
    if (assetsQuery.isError) show('error', String(assetsQuery.error));
  }, [assetsQuery.isError, assetsQuery.error, show]);
  useEffect(() => {
    if (globalAssetsQuery.isError) show('error', String(globalAssetsQuery.error));
  }, [globalAssetsQuery.isError, globalAssetsQuery.error, show]);

  const refreshAssets = useCallback(
    (p: ProjectRow) => {
      void queryClient.invalidateQueries({ queryKey: projectAssetsKey(p.id) });
    },
    [queryClient],
  );
  const refreshMcp = useCallback(
    (projectId: number) => {
      void queryClient.invalidateQueries({ queryKey: projectMcpKey(projectId) });
    },
    [queryClient],
  );
  const refreshGlobalSkills = useCallback(
    (projectId: number) => {
      void queryClient.invalidateQueries({ queryKey: globalSkillsKey(projectId) });
    },
    [queryClient],
  );
  const refreshPluginRows = useCallback(
    (projectId: number) => {
      void queryClient.invalidateQueries({ queryKey: pluginStateKey(projectId) });
    },
    [queryClient],
  );
  const refreshFactoryStatus = useCallback(async (): Promise<boolean> => {
    const status = await queryClient.fetchQuery({ ...FACTORY_STATUS_QUERY, staleTime: 0 });
    return status.factoryOutdated;
  }, [queryClient]);

  const assets = assetsQuery.data?.assets ?? [];
  const globalAssets = globalAssetsQuery.data?.assets ?? [];
  const mcpRows: McpRow[] = mcpQuery.data ?? [];
  const globalSkillGroups: GlobalSkillGroup[] = globalSkillsQuery.data ?? [];
  const pluginRows: PluginRow[] = pluginRowsQuery.data ?? [];
  const statuslineSource: StatuslineSource | null = globalMode
    ? null
    : (statuslineQuery.data?.config.source ?? null);

  return {
    installCaps: capsQuery.data ?? null,
    factoryOutdated: factoryQuery.data?.factoryOutdated ?? false,
    assets,
    globalAssets,
    homeDir: globalMode
      ? (globalAssetsQuery.data?.home ?? null)
      : (assetsQuery.data?.home ?? null),
    mcpRows,
    globalSkillGroups,
    pluginRows,
    statuslineSource,
    refreshAssets,
    refreshMcp,
    refreshGlobalSkills,
    refreshPluginRows,
    refreshFactoryStatus,
  };
}
