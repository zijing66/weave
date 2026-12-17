import { useEffect, useMemo, useSyncExternalStore } from 'react';
import { useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { PROJECTS_QUERY } from '@/hooks/use-projects';
import { rpgBoot, type RpgBootKey } from './rpg-boot';
import { rpgRetryHandlers } from './PixelScene';

const RPG_BOOT_QUERIES = {
  roles: { queryKey: ['rpg-roles'], queryFn: () => api.listRoles() },
  orchestrations: { queryKey: ['rpg-orchestrations'], queryFn: () => api.listOrchestrations() },
  runs: { queryKey: ['rpg-runs'], queryFn: () => api.listOrchestrationRuns({ limit: 50 }) },
  sessions: { queryKey: ['rpg-sessions'], queryFn: () => api.listSessions(), staleTime: 0 },
  projects: PROJECTS_QUERY,
};

/** G1 判据⑥：加载进度（真实六格）随 RpgView 挂载驱动——每格 = 一项真实请求
 *  （会话状态总线 = 首拍 listSessions；模块装载 = 挂载完成的事实本身）。 */
export function useRpgBootProgress(): void {
  const snapshot = useSyncExternalStore(rpgBoot.subscribe, rpgBoot.snapshot, rpgBoot.snapshot);
  const qc = useQueryClient();
  const startedRef = useMemo(() => ({ started: false }), []);
  useEffect(() => {
    if (startedRef.started) return;
    startedRef.started = true;
    const runs: Record<RpgBootKey, () => Promise<unknown>> = {
      roles: () => qc.fetchQuery(RPG_BOOT_QUERIES.roles),
      orchestrations: () => qc.fetchQuery(RPG_BOOT_QUERIES.orchestrations),
      runs: () => qc.fetchQuery(RPG_BOOT_QUERIES.runs),
      sessions: () => qc.fetchQuery(RPG_BOOT_QUERIES.sessions),
      projects: () => qc.fetchQuery(RPG_BOOT_QUERIES.projects),
      // 本地模块装载（tile 表/场景定义/组件树）——useEffect 跑到即事实落定。
      modules: () => Promise.resolve(true),
    };
    for (const it of snapshot.items) {
      rpgRetryHandlers.set(it.key, () => bootItem(it.key, runs[it.key]!));
      bootItem(it.key, runs[it.key]!);
    }
    return () => {
      for (const it of snapshot.items) rpgRetryHandlers.delete(it.key);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);
}

function bootItem(key: RpgBootKey, run: () => Promise<unknown>): void {
  rpgBoot.start(key);
  run()
    .then(() => rpgBoot.settle(key, true))
    .catch(() => rpgBoot.settle(key, false));
}
