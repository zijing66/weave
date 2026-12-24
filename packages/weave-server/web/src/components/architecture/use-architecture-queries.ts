import { keepPreviousData, useInfiniteQuery, useQueries, useQuery } from '@tanstack/react-query';
import { api, type ArchitectureGraphBootstrapResponse, type ArchitectureGraphExpandResponse } from '@/lib/api';
import {
  readGraphCache,
  writeGraphCache,
} from './map/graph/graph-cache';
import { applyGraphPatchToPages } from './map/graph/graph-model';

const ARCHITECTURE_STALE_MS = 60_000;

type GraphPatchListener = (projectId: number, nodeIds: string[]) => void;
const graphPatchListeners = new Map<number, Set<GraphPatchListener>>();

export function subscribeGraphPatchChanges(projectId: number, listener: GraphPatchListener): () => void {
  const set = graphPatchListeners.get(projectId) ?? new Set<GraphPatchListener>();
  set.add(listener);
  graphPatchListeners.set(projectId, set);
  return () => {
    const current = graphPatchListeners.get(projectId);
    if (!current) return;
    current.delete(listener);
    if (current.size === 0) graphPatchListeners.delete(projectId);
  };
}

function emitGraphPatchChanges(projectId: number, nodeIds: string[]): void {
  for (const listener of graphPatchListeners.get(projectId) ?? []) listener(projectId, nodeIds);
}

export const architectureKeys = {
  all: (_projectId: number) => ['architecture'] as const,
  overview: (projectId: number, workspaceId = 'baseline') => ['architecture', 'overview', projectId, workspaceId] as const,
  status: (projectId: number) => ['architecture', 'status', projectId] as const,
  providers: (projectId: number) => ['architecture', 'providers', projectId] as const,
  composition: (projectId: number, area: string, color: string, depth: number) =>
    ['architecture', 'composition', projectId, 'baseline', area, color, depth] as const,
  modules: (projectId: number, status: string) => ['architecture', 'modules', projectId, status] as const,
  dependencies: (projectId: number, groupBy: string, relation: string, direction: string, includeExternal: boolean) =>
    ['architecture', 'dependencies', projectId, 'baseline', groupBy, relation, direction, includeExternal] as const,
  review: (projectId: number, status: string, type: string) =>
    ['architecture', 'review', projectId, status, type] as const,
  proposal: (projectId: number, proposalId: string) => ['architecture', 'proposal', projectId, proposalId] as const,
  rules: (projectId: number) => ['architecture', 'rules', projectId] as const,
  exceptions: (projectId: number) => ['architecture', 'exceptions', projectId] as const,
  semanticJob: (projectId: number, jobId: string) => ['architecture', 'semantic-job', projectId, jobId] as const,
  semanticJobs: (projectId: number) => ['architecture', 'semantic-jobs', projectId] as const,
  health: (projectId: number, workspaceId = 'baseline') => ['architecture', 'health', projectId, workspaceId] as const,
  auditOutcomes: (projectId: number, workspaceId = 'baseline') => ['architecture', 'audit-outcomes', projectId, workspaceId] as const,
  runtimeEvidence: (projectId: number) => ['architecture', 'runtime-evidence', projectId] as const,
  runtimeProposals: (projectId: number, status: string) => ['architecture', 'runtime-proposals', projectId, status] as const,
  map: (projectId: number, relations: string, limit: number, depth: number) => ['architecture', 'map', projectId, relations, limit, depth] as const,
  graphBootstrap: (projectId: number, relations: string, includeExternal: boolean, limit: number) =>
    ['architecture', 'graph-bootstrap', projectId, relations, includeExternal, limit] as const,
  graphExpand: (projectId: number, nodeId: string, relations: string, includeExternal: boolean) =>
    ['architecture', 'graph-expand', projectId, nodeId, relations, includeExternal] as const,
  symbols: (projectId: number, query: string) => ['architecture', 'symbols', projectId, query] as const,
};

export function useArchitectureOverview(projectId: number | null, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: architectureKeys.overview(projectId ?? 0),
    queryFn: ({ signal }) => api.getArchitectureOverview(projectId!, 'baseline', signal),
    enabled: projectId !== null && options.enabled !== false,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureStatus(projectId: number | null, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: architectureKeys.status(projectId ?? 0),
    queryFn: ({ signal }) => api.getArchitectureStatus(projectId!, 'baseline', signal),
    enabled: projectId !== null && options.enabled !== false,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureHealth(projectId: number | null, workspaceId = 'baseline') {
  return useQuery({
    queryKey: architectureKeys.health(projectId ?? 0, workspaceId),
    queryFn: ({ signal }) => api.getArchitectureHealth(projectId!, workspaceId, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureAuditOutcomes(projectId: number | null, workspaceId = 'baseline') {
  return useQuery({
    queryKey: architectureKeys.auditOutcomes(projectId ?? 0, workspaceId),
    queryFn: ({ signal }) => api.getArchitectureAuditOutcomes(projectId!, workspaceId, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureRuntimeEvidence(projectId: number | null) {
  return useQuery({
    queryKey: architectureKeys.runtimeEvidence(projectId ?? 0),
    queryFn: ({ signal }) => api.getArchitectureEvidence(projectId!, { source: 'runtime', limit: 50 }, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureRuntimeProposals(projectId: number | null, status = 'pending') {
  return useQuery({
    queryKey: architectureKeys.runtimeProposals(projectId ?? 0, status),
    queryFn: ({ signal }) =>
      api.getArchitectureRuntimeEvidenceProposals(projectId!, { status, limit: 100 }, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureModules(projectId: number | null, status = 'approved') {
  return useQuery({
    queryKey: architectureKeys.modules(projectId ?? 0, status),
    queryFn: () => api.getArchitectureModules(projectId!, status),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureSymbolSearch(projectId: number | null, query: string) {
  const trimmed = query.trim();
  return useQuery({
    queryKey: architectureKeys.symbols(projectId ?? 0, trimmed),
    queryFn: ({ signal }) => api.findArchitectureSymbols(projectId!, { query: trimmed, limit: 20 }, signal),
    enabled: projectId !== null && trimmed.length > 0,
    staleTime: ARCHITECTURE_STALE_MS,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useArchitectureMap(projectId: number | null, relations: string, limit = 200, depth = 2) {
  return useQuery({
    queryKey: architectureKeys.map(projectId ?? 0, relations, limit, depth),
    queryFn: ({ signal }) =>
      api.getArchitectureMap(projectId!, { relations: relations || undefined, limit, depth }, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useArchitectureGraphBootstrap(projectId: number | null, relations: string, includeExternal = false, limit = 200) {
  const queryKey = architectureKeys.graphBootstrap(projectId ?? 0, relations, includeExternal, limit);
  return useInfiniteQuery({
    queryKey,
    queryFn: async ({ pageParam, signal, client }) => {
      const cacheKey = `bootstrap:${projectId}:${relations}:${includeExternal ? 'lib' : 'src'}:${limit}:${pageParam ?? ''}`;
      const cached = await readGraphCache<ArchitectureGraphBootstrapResponse>(cacheKey);
      if (cached) return cached;
      if (pageParam === null) {
        const current = client.getQueryData<{
          pages: ArchitectureGraphBootstrapResponse[];
          pageParams: unknown[];
        }>(queryKey);
        const baseProjectionId = current?.pages[0]?.projectionId;
        if (current && baseProjectionId) {
          try {
            const patch = await api.getArchitectureGraphPatch(
              projectId!,
              { baseProjectionId, relations: relations || undefined, includeExternal },
              signal,
            );
            if (!patch.resetRequired && patch.targetProjectionId) {
              const patched = applyGraphPatchToPages(current.pages, patch);
              if (patch.targetProjectionId !== baseProjectionId || patched !== current.pages) {
                client.setQueryData(queryKey, { ...current, pages: patched });
              }
              const changedNodeIds = new Set<string>();
              for (const node of patch.operations.upsertNodes) changedNodeIds.add(node.id);
              for (const edge of patch.operations.upsertEdges) {
                changedNodeIds.add(edge.from);
                changedNodeIds.add(edge.to);
              }
              if (changedNodeIds.size > 0) emitGraphPatchChanges(projectId!, [...changedNodeIds]);
              const firstPage = patched[0] ?? current.pages[0]!;
              void writeGraphCache(cacheKey, firstPage);
              return firstPage;
            }
          } catch {
            /* fall through to full bootstrap */
          }
        }
      }
      const result = await api.getArchitectureGraphBootstrap(
        projectId!,
        { relations: relations || undefined, limit, cursor: pageParam, includeExternal },
        signal,
      );
      void writeGraphCache(cacheKey, result);
      return result;
    },
    initialPageParam: null as string | null,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useArchitectureGraphExpands(projectId: number | null, nodeIds: string[], relations: string, includeExternal = false) {
  return useQueries({
    queries: nodeIds.map((nodeId) => ({
      queryKey: architectureKeys.graphExpand(projectId ?? 0, nodeId, relations, includeExternal),
      queryFn: async ({ signal }: { signal: AbortSignal }) => {
        const cacheKey = `expand:${projectId}:${relations}:${includeExternal ? 'lib' : 'src'}:${nodeId}`;
        const cached = await readGraphCache<ArchitectureGraphExpandResponse>(cacheKey);
        if (cached) return cached;
        const result = await api.getArchitectureGraphExpand(
          projectId!,
          { nodeId, relations: relations || undefined, includeExternal },
          signal,
        );
        void writeGraphCache(cacheKey, result);
        return result;
      },
      enabled: projectId !== null,
      staleTime: ARCHITECTURE_STALE_MS,
      retry: false,
    })),
  });
}

export function useArchitectureProviders(projectId: number | null) {
  return useQuery({
    queryKey: architectureKeys.providers(projectId ?? 0),
    queryFn: ({ signal }) => api.getArchitectureProviders(projectId!, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureComposition(
  projectId: number | null,
  area: string,
  color: string,
  depth: number,
  enabled = true,
) {
  return useQuery({
    queryKey: architectureKeys.composition(projectId ?? 0, area, color, depth),
    queryFn: ({ signal }) => api.getArchitectureComposition(projectId!, { area, color, depth }, signal),
    enabled: projectId !== null && enabled,
    staleTime: ARCHITECTURE_STALE_MS,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useArchitectureDependencies(
  projectId: number | null,
  groupBy: 'module' | 'package',
  relation: string,
  direction: string,
  includeExternal = false,
  enabled = true,
) {
  return useQuery({
    queryKey: architectureKeys.dependencies(projectId ?? 0, groupBy, relation, direction, includeExternal),
    queryFn: ({ signal }) =>
      api.getArchitectureDependencies(projectId!, { groupBy, relation: relation || undefined, direction, includeExternal }, signal),
    enabled: projectId !== null && enabled,
    staleTime: ARCHITECTURE_STALE_MS,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useArchitectureReview(projectId: number | null, status: string, type: string) {
  return useInfiniteQuery({
    queryKey: architectureKeys.review(projectId ?? 0, status, type),
    queryFn: ({ signal, pageParam }) =>
      api.getArchitectureReview(
        projectId!,
        { status, type: type === 'all' ? undefined : type, ...(pageParam ? { cursor: pageParam } : {}) },
        signal,
      ),
    initialPageParam: undefined as string | undefined,
    getNextPageParam: (last) => last.nextCursor ?? undefined,
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    placeholderData: keepPreviousData,
    retry: false,
  });
}

export function useArchitectureProposal(projectId: number | null, proposalId: string | null) {
  return useQuery({
    queryKey: architectureKeys.proposal(projectId ?? 0, proposalId ?? ''),
    queryFn: ({ signal }) => api.getArchitectureProposal(projectId!, proposalId!, signal),
    enabled: projectId !== null && proposalId !== null,
    staleTime: 0,
    retry: false,
  });
}

export function useArchitectureSemanticJobs(projectId: number | null, limit = 10) {
  return useQuery({
    queryKey: architectureKeys.semanticJobs(projectId ?? 0),
    queryFn: ({ signal }) => api.listArchitectureSemanticJobs(projectId!, limit, signal),
    enabled: projectId !== null,
    staleTime: 30_000,
    retry: false,
  });
}

export function useArchitectureSemanticJob(projectId: number | null, jobId: string | null) {
  return useQuery({
    queryKey: architectureKeys.semanticJob(projectId ?? 0, jobId ?? ''),
    queryFn: ({ signal }) => api.getArchitectureSemanticJob(projectId!, jobId!, signal),
    enabled: projectId !== null && jobId !== null,
    staleTime: 0,
    retry: false,
  });
}

export function useArchitectureRules(projectId: number | null) {
  return useQuery({
    queryKey: architectureKeys.rules(projectId ?? 0),
    queryFn: ({ signal }) => api.getArchitectureRules(projectId!, {}, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

export function useArchitectureExceptions(projectId: number | null, includeInactive = true) {
  return useQuery({
    queryKey: architectureKeys.exceptions(projectId ?? 0),
    queryFn: ({ signal }) => api.getArchitectureExceptions(projectId!, { includeInactive }, signal),
    enabled: projectId !== null,
    staleTime: ARCHITECTURE_STALE_MS,
    retry: false,
  });
}

