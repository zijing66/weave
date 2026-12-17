import { useQuery } from '@tanstack/react-query';
import { authState, refreshAuth } from '@/lib/auth';

/**
 * 认证探测（启动时一次）：探测结果写 lib/auth 的模块级 store，渲染门读
 * useAuthState；这里把「挂载即探一次」收进 TanStack Query，不再在 useEffect 里发请求。
 */
export function useAuthProbe(): void {
  useQuery({
    queryKey: ['auth-status'],
    queryFn: async () => {
      await refreshAuth();
      return authState();
    },
    staleTime: Infinity,
    retry: false,
  });
}
