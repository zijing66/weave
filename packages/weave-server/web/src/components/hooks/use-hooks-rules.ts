import { useCallback, useEffect, useMemo } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type HookRule, type ProjectRow } from '@/lib/api';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { errMsg } from './hooks-model';

export type FlowMode = 'project' | 'global';

/** 规则数据面：查询、SSE/窗口事件重拉与「当前生效」判定。 */
export function useHooksRules(projectId: number, mode: FlowMode) {
  const queryClient = useQueryClient();
  const rulesQuery = useQuery({
    queryKey: ['hooks-rules', mode, projectId],
    queryFn: () => api.listHooksRules(mode === 'project' ? projectId : undefined),
    staleTime: Infinity,
    retry: false,
  });
  const pluginsQuery = useQuery({
    queryKey: ['hook-plugins', projectId],
    queryFn: () => api.listHookPlugins(projectId),
    enabled: mode === 'project',
    staleTime: Infinity,
    retry: false,
  });
  const injectableQuery = useQuery({
    queryKey: ['hooks-injectable'],
    queryFn: () => api.listInjectableEvents(),
    staleTime: Infinity,
    retry: false,
  });
  const projectsQuery = useQuery(PROJECTS_QUERY);
  const rules = rulesQuery.data ?? null;
  const injectable = injectableQuery.data ?? {};
  const projects: ProjectRow[] = projectsQuery.data ?? [];
  const pluginStatus = useMemo(
    () => new Map(pluginsQuery.data?.map((p) => [p.id, p.status]) ?? []),
    [pluginsQuery.data],
  );
  const projectById = useMemo(
    () => new Map(projects.map((p) => [p.id, p.name])),
    [projects],
  );

  const refreshRules = useCallback(() => {
    void queryClient.invalidateQueries({ queryKey: ['hooks-rules', mode, projectId] });
    if (mode === 'project') {
      void queryClient.invalidateQueries({ queryKey: ['hook-plugins', projectId] });
    }
  }, [queryClient, mode, projectId]);

  /** 画布「当前生效」判定：项目模式的插件规则随项目级开关（effective），其余看规则级 enabled。 */
  const isActiveRule = useCallback(
    (r: HookRule): boolean =>
      mode === 'project' && r.pluginId != null
        ? pluginStatus.get(r.pluginId) === 'active'
        : r.enabled,
    [mode, pluginStatus],
  );

  // 规则变更事件（本面板 CRUD + 插件段级联启停/装卸）→ 重拉并重建数据流画布。
  useEffect(() => {
    const onRulesChanged = (): void => {
      refreshRules();
    };
    window.addEventListener('weave:rules-changed', onRulesChanged);
    return () => window.removeEventListener('weave:rules-changed', onRulesChanged);
  }, [refreshRules]);

  return {
    rules,
    injectable,
    projects,
    projectById,
    isActiveRule,
    refreshRules,
    rulesError: rulesQuery.error ? errMsg(rulesQuery.error) : null,
  };
}
