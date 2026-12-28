import { useQuery } from '@tanstack/react-query';
import { api } from '@/lib/api';

/** 把当前前台会话/项目上报给 daemon：只让对应仓库的 git 状态实时刷新。 */
export function useSessionGitForeground(
  projectId: number | null,
  sessionIds: readonly string[],
): void {
  const ids = [...new Set(sessionIds.filter(Boolean))].sort();
  const hasTarget = projectId != null || ids.length > 0;
  useQuery({
    queryKey: ['session-git-foreground', projectId ?? 0, ...ids],
    queryFn: () =>
      api.reportSessionGitForeground({
        ...(projectId != null ? { projectId } : {}),
        ...(ids.length > 0 ? { sessionIds: ids } : {}),
      }),
    enabled: hasTarget,
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
  });
}
