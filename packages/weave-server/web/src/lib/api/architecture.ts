/** 架构分析 / 治理 API（M1/M2）：status/overview/composition/dependencies/governance。 */
import { apiFetch } from './client';

export interface ArchitectureIndexStats {
  filesDiscovered: number;
  filesIndexed: number;
  filesParsed: number;
  filesFailed: number;
  filesSkipped: number;
  filesReused: number;
  cacheHits: number;
  symbols: number;
  edges: number;
  evidence: number;
  durationMs: number;
  truncated: boolean;
  peakRssBytes: number;
}

export interface ArchitectureStatusResponse {
  projectId: number;
  workspaceId: string;
  schemaVersion: number;
  index: {
    state: 'empty' | 'indexing' | 'ready' | 'partial' | 'failed';
    stage: string | null;
    progress: { processed: number; total: number } | null;
    activeSnapshotId: string | null;
    buildingSnapshotId: string | null;
    status: string | null;
    stale: boolean;
    dirty: boolean;
    baseCommit: string | null;
    headCommit: string | null;
    gitTreeOid: string | null;
    dirtyTree: boolean;
    manifestHash: string | null;
    createdAt: string | null;
    completedAt: string | null;
    failureReason: string | null;
    degradedReasons: string[];
    stats: ArchitectureIndexStats;
  };
  limits: { maxIndexFiles: number; maxIndexFileBytes: number };
  cache: { location: string; path: string; dbBytes: number; analysisCacheBytes: number; analysisCacheMaxBytes: number };
  providerCoverage: Array<{ language: string; status: string; providerId?: string | null; reason?: string; installCommand?: string }>;
  warnings: string[];
}

export interface ArchitectureOverviewResponse {
  projectId: number;
  workspaceId: string;
  indexed: boolean;
  state: string;
  baseline: {
    snapshotId: string;
    status: string;
    createdAt: string;
    completedAt: string | null;
    headCommit: string | null;
    manifestHash: string;
    stale: boolean;
  } | null;
  counts: {
    files: number;
    packages: number;
    symbols: number;
    edges: number;
    unresolvedEdges: number;
    parseFailures: number;
    modules: number | null;
    rules: number | null;
    proposals: number | null;
  };
  coverage: ArchitectureStatusResponse['providerCoverage'];
  languages: Array<{ language: string; files: number }>;
  providers: ArchitectureProviderDiagnostic[];
  health?: {
    cycleCount: number | null;
    violationCount: number | null;
    criticalViolations: number | null;
    pendingProposals: number;
    approvedModules: number;
    approvedRules: number;
    staleKnowledge: number;
  };
  rulesEvaluatedAt: string | null;
  warnings: string[];
}

export interface ArchitectureProviderDiagnostic {
  id: string;
  packageName: string;
  version: string;
  protocolVersion: number | null;
  packageDisplayPath: string;
  source: string;
  status: string;
  reasons: Array<{ code: string; message: string; retryable?: boolean }>;
  languages: string[];
  extensions: string[];
  analysisLevel: string | null;
  lastError?: string | null;
  shadowed?: string[];
}

export interface ArchitectureProvidersResponse {
  installDir: string;
  installPrefix?: string;
  discovery: { scannedAt: string; durationMs: number; sources: string[] };
  providers: ArchitectureProviderDiagnostic[];
  coverage: ArchitectureStatusResponse['providerCoverage'];
}

export interface ArchitectureCompositionNode {
  id: string;
  name: string;
  path: string;
  kind: 'project' | 'package' | 'module' | 'directory' | 'file';
  value: number;
  colorValue: number | null;
  colorLabel: string | null;
  children?: ArchitectureCompositionNode[];
}

export interface ArchitectureCompositionResponse {
  workspaceId: string;
  snapshotId: string | null;
  indexed: boolean;
  areaMetric: string;
  colorMetric: string;
  root: ArchitectureCompositionNode | null;
  truncated: boolean;
  caps: { maxDepth: number; maxNodes: number; returnedNodes: number };
}

export interface ArchitectureDependenciesResponse {
  workspaceId: string;
  snapshotId: string | null;
  groupBy: 'module' | 'package';
  nodes: Array<{ id: string; name: string; kind: string; path?: string }>;
  edges: Array<{ from: string; to: string; relation: string; count: number; resolved: number; unresolved: number; confidence: number }>;
  matrix: Array<{ from: string; to: string; count: number; byRelation: Record<string, number>; bidirectional: boolean }>;
  truncated: boolean;
}

export interface ArchitectureModule {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  responsibility: string[];
  includedPaths: string[];
  excludedPaths?: string[];
  publicSymbols?: string[];
  allowedDependencies: string[];
  forbiddenDependencies: string[];
  owner?: string;
  status: string;
  docRefs: Array<{ file: string; section?: string; quote?: string }>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ArchitectureRule {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  severity: string;
  enforcement: string;
  minimumEvidenceLevel: string;
  mode: string;
  status: string;
  scope: string[];
  condition: Record<string, unknown>;
  docRefs: Array<{ file: string; section?: string; quote?: string }>;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ArchitectureProposal {
  schemaVersion: 1;
  id: string;
  projectId: number;
  kind: string;
  status: string;
  title: string;
  summary: string;
  targetRef: string | null;
  proposedValue: Record<string, unknown>;
  rationale: string;
  evidenceRefs: Array<{ key: string; source: string; location?: { file: string; line?: number; column?: number } }>;
  docRefs: Array<{ file: string; section?: string; quote?: string }>;
  source: string;
  review: { decision: string; actor: { authType: string; at: string } | null; at: string | null; note?: string };
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ArchitectureException {
  schemaVersion: 1;
  id: string;
  projectId: number;
  ruleId: string;
  scope: { modules?: string[]; files?: string[]; symbols?: string[] };
  reason: string;
  status: string;
  approval: { authType: string; at: string } | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedBy: { authType: string; at: string } | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
  active?: boolean;
  expired?: boolean;
}

export interface ArchitectureCheckResponse {
  projectId: number;
  snapshotId: string;
  workspaceId: string;
  evaluatedRuleIds: string[];
  status: 'completed' | 'partial';
  violations: Array<Record<string, unknown>>;
  observations: Array<Record<string, unknown>>;
  insufficientEvidence: Array<Record<string, unknown>>;
  suppressedByException: Array<Record<string, unknown>>;
  notApplicableRuleIds: string[];
}

export interface ArchitectureReviewItem {
  id: string;
  type: string;
  status: string;
  summary: string;
  source: string;
  docRefs: Array<{ file: string; section?: string; quote?: string }>;
  createdAt: string;
}

const base = (projectId: number) => `/projects/${projectId}/architecture`;

export const architectureApi = {
  getArchitectureStatus: (projectId: number, workspaceId = 'baseline') =>
    apiFetch<ArchitectureStatusResponse>(`${base(projectId)}/status?workspaceId=${encodeURIComponent(workspaceId)}`),
  getArchitectureOverview: (projectId: number, workspaceId = 'baseline') =>
    apiFetch<ArchitectureOverviewResponse>(`${base(projectId)}/overview?workspaceId=${encodeURIComponent(workspaceId)}`),
  reindexArchitecture: (projectId: number, mode: 'incremental' | 'full' = 'incremental') =>
    apiFetch<{ accepted: boolean; deduped: boolean; workspaceId: string; snapshotId: string; status: string }>(
      `${base(projectId)}/reindex`,
      { method: 'POST', body: JSON.stringify({ mode }) },
    ),
  getArchitectureProviders: (projectId: number) =>
    apiFetch<ArchitectureProvidersResponse>(`${base(projectId)}/providers`),
  rescanArchitectureProviders: (projectId: number) =>
    apiFetch<ArchitectureProvidersResponse>(`${base(projectId)}/providers/rescan`, { method: 'POST' }),
  getArchitectureComposition: (
    projectId: number,
    params: { area?: string; color?: string; depth?: number; limit?: number; workspaceId?: string } = {},
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    return apiFetch<ArchitectureCompositionResponse>(`${base(projectId)}/composition?${qs}`);
  },
  getArchitectureDependencies: (
    projectId: number,
    params: { groupBy?: 'module' | 'package'; relation?: string; direction?: string; moduleId?: string; workspaceId?: string } = {},
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureDependenciesResponse>(`${base(projectId)}/dependencies?${qs}`);
  },
  getArchitectureModules: (projectId: number, status?: string) =>
    apiFetch<{ modules: ArchitectureModule[]; warnings: unknown[] }>(
      `${base(projectId)}/modules${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),
  getArchitectureContracts: (projectId: number) =>
    apiFetch<{ contracts: Array<Record<string, unknown>> }>(`${base(projectId)}/contracts`),
  getArchitectureRules: (projectId: number, params: { status?: string; mode?: string } = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
    return apiFetch<{ rules: ArchitectureRule[] }>(`${base(projectId)}/rules${qs.size ? `?${qs}` : ''}`);
  },
  getArchitectureProposals: (
    projectId: number,
    params: { status?: string; kind?: string; decision?: string; limit?: number; cursor?: string } = {},
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<{ proposals: ArchitectureProposal[]; nextCursor: string | null }>(
      `${base(projectId)}/proposals${qs.size ? `?${qs}` : ''}`,
    );
  },
  getArchitectureProposal: (projectId: number, proposalId: string) =>
    apiFetch<{ proposal: ArchitectureProposal; etag: string }>(`${base(projectId)}/proposals/${encodeURIComponent(proposalId)}`),
  createArchitectureProposal: (
    projectId: number,
    body: Record<string, unknown>,
  ) => apiFetch<{ proposal: ArchitectureProposal; etag: string }>(`${base(projectId)}/proposals`, { method: 'POST', body: JSON.stringify(body) }),
  updateArchitectureProposal: (
    projectId: number,
    proposalId: string,
    body: Record<string, unknown>,
  ) =>
    apiFetch<{ proposal: ArchitectureProposal; etag: string }>(`${base(projectId)}/proposals/${encodeURIComponent(proposalId)}`, {
      method: 'PATCH',
      body: JSON.stringify(body),
    }),
  decideArchitectureProposal: (
    projectId: number,
    proposalId: string,
    body: { decision: 'accept' | 'reject' | 'defer'; note?: string; etag?: string },
  ) =>
    apiFetch<{ proposal: ArchitectureProposal; writtenFiles?: string[]; etag: string }>(
      `${base(projectId)}/proposals/${encodeURIComponent(proposalId)}/decide`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  getArchitectureReview: (projectId: number, params: { status?: string; type?: string; limit?: number; cursor?: string } = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<{ items: ArchitectureReviewItem[]; nextCursor: string | null }>(
      `${base(projectId)}/review${qs.size ? `?${qs}` : ''}`,
    );
  },
  checkArchitecture: (projectId: number, body: Record<string, unknown> = {}) =>
    apiFetch<ArchitectureCheckResponse>(`${base(projectId)}/check`, { method: 'POST', body: JSON.stringify(body) }),
  getArchitectureViolations: (projectId: number, params: { ruleId?: string; status?: string; severity?: string } = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
    return apiFetch<{ snapshotId: string; items: Array<Record<string, unknown>>; computedAt: string }>(
      `${base(projectId)}/violations${qs.size ? `?${qs}` : ''}`,
    );
  },
  getArchitectureExceptions: (projectId: number, params: { ruleId?: string; status?: string; includeInactive?: boolean } = {}) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<{ exceptions: ArchitectureException[] }>(`${base(projectId)}/exceptions${qs.size ? `?${qs}` : ''}`);
  },
  grantArchitectureException: (
    projectId: number,
    body: { ruleId: string; scope: ArchitectureException['scope']; reason: string; expiresAt: string | null },
  ) =>
    apiFetch<{ exception: ArchitectureException; etag: string }>(`${base(projectId)}/exceptions`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  revokeArchitectureException: (projectId: number, exceptionId: string, body: { reason?: string } = {}) =>
    apiFetch<{ exception: ArchitectureException; etag: string }>(
      `${base(projectId)}/exceptions/${encodeURIComponent(exceptionId)}/revoke`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  getArchitectureCoverage: (projectId: number) =>
    apiFetch<Record<string, unknown>>(`${base(projectId)}/coverage`),
  startArchitectureSemanticReview: (projectId: number, body: Record<string, unknown> = {}) =>
    apiFetch<{ jobId: string; status: string }>(`${base(projectId)}/semantic-review`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  getArchitectureSemanticJob: (projectId: number, jobId: string) =>
    apiFetch<{ job: { id: string; status: string; error?: string | null; proposalIds?: string[]; cacheHit?: boolean } }>(
      `${base(projectId)}/semantic-review/jobs/${encodeURIComponent(jobId)}`,
    ),
};
