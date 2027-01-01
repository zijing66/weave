import { useQuery, type QueryClient } from '@tanstack/react-query';
import type { Harness } from '@weavecode/core/harness';
import type { ConfigModelOption } from '@/lib/api';

const STORAGE_PREFIX = 'weave:model-candidates:v1:';
const MAX_STORED = 500;

export function modelCandidatesQueryKey(harness: Harness) {
  return ['config-model-candidates', harness] as const;
}

export function loadModelCandidates(harness: Harness): ConfigModelOption[] {
  try {
    const raw = localStorage.getItem(`${STORAGE_PREFIX}${harness}`);
    if (!raw) return [];
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return [];
    return parsed
      .filter(
        (m): m is ConfigModelOption =>
          typeof m === 'object' && m !== null && typeof (m as ConfigModelOption).id === 'string' && !!(m as ConfigModelOption).id,
      )
      .map((m) => ({ id: m.id, ...(typeof m.name === 'string' && m.name && m.name !== m.id ? { name: m.name } : {}) }))
      .slice(0, MAX_STORED);
  } catch {
    return [];
  }
}

export function publishModelCandidates(
  queryClient: QueryClient,
  harness: Harness,
  models: readonly ConfigModelOption[],
): void {
  const seen = new Set<string>();
  const list: ConfigModelOption[] = [];
  for (const m of models) {
    if (!m.id || seen.has(m.id)) continue;
    seen.add(m.id);
    list.push({ id: m.id, ...(m.name && m.name !== m.id ? { name: m.name } : {}) });
    if (list.length >= MAX_STORED) break;
  }
  try {
    localStorage.setItem(`${STORAGE_PREFIX}${harness}`, JSON.stringify(list));
  } catch {
    // 隐私模式写不进去：当次会话仍经 query cache 生效
  }
  queryClient.setQueryData(modelCandidatesQueryKey(harness), list);
}

export function useConfigModelCandidates(harness: Harness | undefined): ConfigModelOption[] {
  const query = useQuery({
    queryKey: harness ? modelCandidatesQueryKey(harness) : (['config-model-candidates', null] as const),
    queryFn: () => (harness ? loadModelCandidates(harness) : []),
    enabled: harness !== undefined,
    staleTime: Infinity,
    retry: false,
  });
  return query.data ?? [];
}
