import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api, type SessionProjectContextView } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';

export const sessionProjectContextKey = (sessionId: string): readonly unknown[] => [
  'session-project-context',
  sessionId,
];

/** 每会话跨项目元信息只读视图（懒加载；sessions / projects 既有 SSE 失效域刷新）。 */
export function useSessionProjectContext(sessionId: string, enabled = true) {
  const queryClient = useQueryClient();
  const query = useQuery<SessionProjectContextView>({
    queryKey: sessionProjectContextKey(sessionId),
    queryFn: () => api.sessionProjectContext(sessionId),
    enabled,
    staleTime: Infinity,
    retry: false,
  });
  useEffect(() => {
    const invalidate = (): void => {
      void queryClient.invalidateQueries({ queryKey: sessionProjectContextKey(sessionId) });
    };
    const offSessions = registerInvalidator('sessions', invalidate);
    const offProjects = registerInvalidator('projects', invalidate);
    return () => {
      offSessions();
      offProjects();
    };
  }, [queryClient, sessionId]);
  return query;
}
