import { useEffect } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { api } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';

export const architectureKeys = {
  all: (projectId: number) => ['architecture', projectId] as const,
  overview: (projectId: number, workspaceId = 'baseline') => ['architecture', 'overview', projectId, workspaceId] as const,
  status: (projectId: number) => ['architecture', 'status', projectId] as const,
  providers: (projectId: number) => ['architecture', 'providers', projectId] as const,
  composition: (projectId: number, area: string, color: string, depth: number) =>
    ['architecture', 'composition', projectId, 'baseline', area, color, depth] as const,
  dependencies: (projectId: number, groupBy: string, relation: string, direction: string) =>
    ['architecture', 'dependencies', projectId, 'baseline', groupBy, relation, direction] as const,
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
  map: (projectId: number, relations: string, limit: number, depth: number) => ['architecture', 'map', projectId, relations, limit, depth] as const,
};

export function useArchitectureOverview(projectId: number | null, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: architectureKeys.overview(projectId ?? 0),
    queryFn: () => api.getArchitectureOverview(projectId!),
    enabled: projectId !== null && options.enabled !== false,
    staleTime: 5000,
    retry: false,
  });
}

export function useArchitectureStatus(projectId: number | null, options: { enabled?: boolean } = {}) {
  return useQuery({
    queryKey: architectureKeys.status(projectId ?? 0),
    queryFn: () => api.getArchitectureStatus(projectId!),
    enabled: projectId !== null && options.enabled !== false,
    staleTime: 5000,
    retry: false,
  });
}

export function useArchitectureHealth(projectId: number | null, workspaceId = 'baseline') {
  return useQuery({
    queryKey: architectureKeys.health(projectId ?? 0, workspaceId),
    queryFn: () => api.getArchitectureHealth(projectId!, workspaceId),
    enabled: projectId !== null,
    staleTime: 10_000,
    retry: false,
  });
}

export function useArchitectureAuditOutcomes(projectId: number | null, workspaceId = 'baseline') {
  return useQuery({
    queryKey: architectureKeys.auditOutcomes(projectId ?? 0, workspaceId),
    queryFn: () => api.getArchitectureAuditOutcomes(projectId!, workspaceId),
    enabled: projectId !== null,
    staleTime: 10_000,
    retry: false,
  });
}

export function useArchitectureRuntimeEvidence(projectId: number | null) {
  return useQuery({
    queryKey: architectureKeys.runtimeEvidence(projectId ?? 0),
    queryFn: () => api.getArchitectureEvidence(projectId!, { source: 'runtime', limit: 50 }),
    enabled: projectId !== null,
    staleTime: 5000,
    retry: false,
  });
}

export function useArchitectureMap(projectId: number | null, relations: string, limit = 200, depth = 2) {
  return useQuery({
    queryKey: architectureKeys.map(projectId ?? 0, relations, limit, depth),
    queryFn: () => api.getArchitectureMap(projectId!, { relations: relations || undefined, limit, depth }),
    enabled: projectId !== null,
    staleTime: 10_000,
    retry: false,
  });
}

export function useArchitectureProviders(projectId: number | null) {
  return useQuery({
    queryKey: architectureKeys.providers(projectId ?? 0),
    queryFn: () => api.getArchitectureProviders(projectId!),
    enabled: projectId !== null,
    staleTime: 10_000,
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
    queryFn: () => api.getArchitectureComposition(projectId!, { area, color, depth }),
    enabled: projectId !== null && enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useArchitectureDependencies(
  projectId: number | null,
  groupBy: 'module' | 'package',
  relation: string,
  direction: string,
  enabled = true,
) {
  return useQuery({
    queryKey: architectureKeys.dependencies(projectId ?? 0, groupBy, relation, direction),
    queryFn: () => api.getArchitectureDependencies(projectId!, { groupBy, relation: relation || undefined, direction }),
    enabled: projectId !== null && enabled,
    staleTime: 10_000,
    retry: false,
  });
}

export function useArchitectureReview(projectId: number | null, status: string, type: string) {
  return useQuery({
    queryKey: architectureKeys.review(projectId ?? 0, status, type),
    queryFn: () => api.getArchitectureReview(projectId!, { status: status === 'all' ? undefined : status, type: type === 'all' ? undefined : type }),
    enabled: projectId !== null,
    staleTime: 5000,
    retry: false,
  });
}

export function useArchitectureProposal(projectId: number | null, proposalId: string | null) {
  return useQuery({
    queryKey: architectureKeys.proposal(projectId ?? 0, proposalId ?? ''),
    queryFn: () => api.getArchitectureProposal(projectId!, proposalId!),
    enabled: projectId !== null && proposalId !== null,
    staleTime: 0,
    retry: false,
  });
}

export function useArchitectureSemanticJobs(projectId: number | null, limit = 10) {
  return useQuery({
    queryKey: architectureKeys.semanticJobs(projectId ?? 0),
    queryFn: () => api.listArchitectureSemanticJobs(projectId!, limit),
    enabled: projectId !== null,
    staleTime: 5000,
    retry: false,
  });
}

export function useArchitectureSemanticJob(projectId: number | null, jobId: string | null) {
  return useQuery({
    queryKey: architectureKeys.semanticJob(projectId ?? 0, jobId ?? ''),
    queryFn: () => api.getArchitectureSemanticJob(projectId!, jobId!),
    enabled: projectId !== null && jobId !== null,
    staleTime: 0,
    retry: false,
  });
}

export function useArchitectureRules(projectId: number | null) {
  return useQuery({
    queryKey: architectureKeys.rules(projectId ?? 0),
    queryFn: () => api.getArchitectureRules(projectId!),
    enabled: projectId !== null,
    staleTime: 10_000,
    retry: false,
  });
}

export function useArchitectureExceptions(projectId: number | null, includeInactive = true) {
  return useQuery({
    queryKey: architectureKeys.exceptions(projectId ?? 0),
    queryFn: () => api.getArchitectureExceptions(projectId!, { includeInactive }),
    enabled: projectId !== null,
    staleTime: 5000,
    retry: false,
  });
}

export function useArchitectureInvalidator(projectId: number | null) {
  const queryClient = useQueryClient();
  useEffect(() => {
    if (projectId === null) return;
    return registerInvalidator('architecture', () => {
      void queryClient.invalidateQueries({ queryKey: ['architecture'] });
    });
  }, [projectId, queryClient]);
}
