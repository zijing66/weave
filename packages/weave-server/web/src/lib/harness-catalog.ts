/**
 * harness 元数据目录（web 侧唯一消费入口）：descriptor 由服务端 `/capabilities`
 * 派生下发，web 不再持有数据镜像。组件经 `useHarnessCatalog()` 取同一份查询缓存。
 */
import { useMemo } from 'react';
import { useQuery } from '@tanstack/react-query';
import { api } from './api';
import { useAuthState } from './auth';
import { catalogOf, type HarnessCatalog } from './harness-catalog-core';

export const CAPABILITIES_QUERY = {
  queryKey: ['capabilities'] as const,
  queryFn: () => api.capabilities(),
  staleTime: Infinity,
  retry: 2,
};

export function useHarnessCatalog(): HarnessCatalog {
  const auth = useAuthState();
  const query = useQuery({ ...CAPABILITIES_QUERY, enabled: auth === 'authenticated' });
  return useMemo(
    () => catalogOf(query.data, { settled: !query.isPending, error: query.error }),
    [query.data, query.isPending, query.error],
  );
}
