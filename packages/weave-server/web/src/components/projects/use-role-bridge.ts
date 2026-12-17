import { useCallback, useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api, type ProjectRow, type RpgExpeditionView, type RpgRoleView } from '@/lib/api';
import { expeditionBadgeCountOf, houseRoleBridgeRowsOf, roleAttentionOf, type RoleBridgeRow } from './role-bridge';

/**
 * G6 角色可见桥的数据面：三份 RPG 端点数据（RPG 未启用 → 503 → 徽章与折叠区
 * 如实缺席，retry:false 不空转）+ goal/信箱提醒。折叠区 = house 成员的出征态；
 * 徽章 = active 出征数。
 */
export function useRoleBridge(projects: readonly ProjectRow[]) {
  const rpgHouses = useQuery({
    queryKey: ['rpg-houses'],
    queryFn: () => api.listHouses(),
    staleTime: 60_000,
    retry: false,
  });
  const rpgRoles = useQuery({
    queryKey: ['rpg-roles'],
    queryFn: () => api.listRoles(),
    staleTime: 60_000,
    retry: false,
  });
  const rpgExpeditions = useQuery({
    queryKey: ['rpg-expeditions-bridge'],
    queryFn: () => api.listExpeditions(),
    staleTime: 30_000,
    retry: false,
  });
  // G6 角色版双路提醒第二路：goal（交叉表态——budget_out/paused 的待裁角色）
  // 与信箱 pending（goal 三岔口上报：预算续期/降级呈批）——落在角色头上的
  // 事件在折叠区角标显形；游戏视图信箱是第一路（同一份 routing 账）。
  const rpgGoals = useQuery({
    queryKey: ['rpg-goals'],
    queryFn: () => api.listGoals(),
    staleTime: 30_000,
    retry: false,
  });
  const rpgRouting = useQuery({
    queryKey: ['rpg-routing'],
    queryFn: () => api.listRoutingDecisions({ limit: 30 }),
    staleTime: 15_000,
    retry: false,
  });

  const bridgeRoles = useMemo(() => {
    const map = new Map<number, RpgRoleView>();
    for (const r of rpgRoles.data?.roles ?? []) map.set(r.id, r);
    return map;
  }, [rpgRoles.data]);
  const bridgeExpeditions: RpgExpeditionView[] = useMemo(
    () => rpgExpeditions.data?.expeditions ?? [],
    [rpgExpeditions.data],
  );
  const bridgeProjectNames = useMemo(() => {
    const map = new Map<number, string>();
    for (const p of projects) map.set(p.id, p.name);
    return map;
  }, [projects]);
  const houses = rpgHouses.data?.houses ?? null;
  const goals = useMemo(() => rpgGoals.data?.goals ?? [], [rpgGoals.data]);
  const pendingDecisions = useMemo(
    () => (rpgRouting.data?.decisions ?? []).filter((d) => d.result === 'pending'),
    [rpgRouting.data],
  );

  const rowsOf = useCallback(
    (projectId: number): RoleBridgeRow[] | null =>
      houses !== null
        ? houseRoleBridgeRowsOf(
            {
              houses,
              roles: bridgeRoles,
              expeditions: bridgeExpeditions,
              projectNames: bridgeProjectNames,
            },
            projectId,
          )
        : null,
    [houses, bridgeRoles, bridgeExpeditions, bridgeProjectNames],
  );
  const attentionOf = useCallback(
    (roleId: number): boolean => roleAttentionOf(roleId, { goals, pendingDecisions }),
    [goals, pendingDecisions],
  );
  const expeditionBadgeOf = useCallback(
    (projectId: number): number => expeditionBadgeCountOf(bridgeExpeditions, projectId),
    [bridgeExpeditions],
  );

  return { rowsOf, attentionOf, expeditionBadgeOf };
}
