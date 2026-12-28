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
    progress: { stage: string; processed: number; total: number; percent: number | null; etaSeconds: number | null } | null;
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
  cache: {
    location: string;
    path: string;
    dbBytes: number;
    cacheDbBytes: number;
    analysisCacheBytes: number | null;
    analysisCacheMaxBytes: number;
  };
  providerCoverage: Array<{ language: string; status: string; providerId?: string | null; reason?: string; installCommand?: string }>;
  warnings: string[];
}

export interface ArchitectureOverviewResponse {
  projectId: number;
  workspaceId: string;
  indexed: boolean;
  state: string;
  progress?: {
    stage: string;
    processed: number;
    total: number;
    percent: number | null;
    etaSeconds: number | null;
  } | null;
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
  providers: ArchitectureOverviewProviderDiagnostic[];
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

export interface ArchitectureManagedToolInfo {
  bin: string;
  version: string;
  license?: string;
  notice?: string;
  archive?: string;
  installed: boolean;
  installedVersion?: string;
  platform: string;
  platformSupported: boolean;
  platformInfo?: {
    url?: string;
    sha256: string;
    archive?: string;
    bin?: string;
    verifyArgs?: string[];
    sizeBytes?: number;
  };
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
  activeLeaseCount?: number;
  managedTools?: ArchitectureManagedToolInfo[];
}

export interface ArchitectureOverviewProviderDiagnostic
  extends Omit<ArchitectureProviderDiagnostic, 'packageDisplayPath' | 'protocolVersion' | 'activeLeaseCount'> {
  packageDisplayPath?: string;
  protocolVersion?: number | null;
  activeLeaseCount?: number;
}

export interface ArchitectureProvidersResponse {
  installDir: string;
  installPrefix?: string;
  installMode?: 'workspace' | 'registry';
  discovery: { scannedAt: string; durationMs: number; sources: string[] };
  providers: ArchitectureProviderDiagnostic[];
  coverage: ArchitectureStatusResponse['providerCoverage'];
  recommended?: Array<{ package: string; languages: string[] }>;
  installResult?: { mode: 'workspace' | 'registry'; languages: string[]; packages: string[]; installed: string[] };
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
  nodes: Array<{ id: string; name: string; kind: string; category?: string; path?: string }>;
  edges: Array<{ from: string; to: string; relation: string; count: number; resolved: number; unresolved: number; confidence: number; evidenceRefs?: string[] }>;
  matrix: Array<{ from: string; to: string; count: number; byRelation: Record<string, number>; bidirectional: boolean }>;
  truncated: boolean;
  hiddenExternalNodes?: number;
  hiddenExternalEdges?: number;
  hiddenUnresolvedNodes?: number;
  hiddenUnresolvedEdges?: number;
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
  model?: string;
  promptVersion?: string;
  snapshotId?: string;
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

export interface ArchitectureSemanticJob {
  id: string;
  status: string;
  targets?: Record<string, unknown>;
  model?: string | null;
  promptVersion?: string;
  snapshotId?: string | null;
  error?: string | null;
  proposalIds?: string[];
  cacheHit?: boolean;
  createdAt?: string;
  finishedAt?: string | null;
}
export interface ArchitectureHealthMetric {
  id: string;
  family?: 'coverage' | 'boundary' | 'cycle' | 'governance' | 'evolution' | 'api' | 'external';
  value: number | null;
  unit?: string;
  status: 'ok' | 'warning' | 'error' | 'partial' | 'na';
  formulaVersion: string;
  thresholds?: { warning?: number; error?: number; comparator?: 'gt' | 'gte' | 'lt' | 'lte' };
  coverage?: { evaluated: number; total: number; ratio?: number; degradedReasons: string[] };
  basis?: { sources: string[]; proxy?: boolean };
  evidenceRefs: string[];
  reason?: string;
}
export interface ArchitectureEvidenceItem {
  evidenceId: string;
  subjectRef: string;
  predicate: string;
  objectRef: string | null;
  source: string;
  analysisLevel: string | null;
  providerId: string | null;
  providerVersion: string | null;
  confidence: number;
  resolutionStatus: string;
  evidenceLocation: string | null;
  details?: Record<string, unknown> | null;
  createdAt: string;
}
export interface ArchitectureEvidenceResponse {
  snapshotId: string | null;
  stale: boolean;
  items: ArchitectureEvidenceItem[];
  nextCursor: string | null;
}
export interface ArchitectureRuntimeEvidenceProposal {
  proposalId: string;
  subjectRef: string;
  predicate: string;
  objectRef: string | null;
  location: string | null;
  confidence: number;
  rationale: string;
  sourceSessionId: string | null;
  sourceHarness: string | null;
  createdBy: string;
  status: 'pending' | 'approved' | 'rejected';
  createdAt: string;
  decidedAt: string | null;
  decidedBy: string | null;
  decisionReason: string | null;
  approvedEvidenceId: string | null;
}
export interface ArchitectureRuntimeEvidenceProposalList {
  items: ArchitectureRuntimeEvidenceProposal[];
  counts: { pending: number; approved: number; rejected: number };
}
export interface ArchitectureRuntimeEvidenceProposalResponse {
  proposal: ArchitectureRuntimeEvidenceProposal;
  evidenceId?: string;
}
export interface ArchitectureHealthResponse {
  projectId: number;
  snapshotId: string | null;
  computedAt: string;
  metrics: ArchitectureHealthMetric[];
}
export interface ArchitectureAuditOutcomes {
  projectId: number;
  workspaceId: string;
  computedAt: string;
  hooks: {
    checks: number;
    blocked: number;
    interceptionRate: number | null;
    lastCheckedAt: string | null;
    lastBlockedAt: string | null;
    blockedCheckIds: string[];
  };
  checks: { total: number; blocked: number; byTrigger: Record<string, number>; lastCheckAt: string | null };
  codeFix: {
    rate: number | null;
    resolved: number;
    stillOpen: number;
    newViolations: number;
    previousCheckId: string | null;
    latestCheckId: string | null;
    reason?: string;
    reasonCode: 'need-two-full-checks' | 'no-previous-violations' | null;
  };
  proposals: { total: number; pending: number; accepted: number; rejected: number; deferred: number; acceptanceRate: number | null };
  recent: Array<{
    checkId: string;
    at: string;
    trigger: string;
    scopeKind: string;
    blocked: boolean;
    snapshotId: string | null;
    evaluatedRules: number;
    violations: number;
    observations: number;
    insufficientEvidence: number;
    suppressedByException: number;
    resolved: number | null;
    stillOpen: number | null;
    newViolations: number | null;
  }>;
}
export interface ArchitectureMapResponse {
  workspaceId: string;
  snapshotId: string | null;
  nodes: Array<{ id: string; kind: 'module' | 'package' | 'external' | 'entry' | 'unresolved'; category?: string; name: string; path?: string; status?: string; metrics?: Record<string, number>; evidenceRefs?: string[] }>;
  edges: Array<{ from: string; to: string; relation: string; count: number; confidence: number; resolutionStatus: string; evidenceRefs?: string[] }>;
  caps: { maxNodes: number; maxDepth: number; returnedNodes: number };
  truncated: boolean;
  warnings: string[];
}
export interface ArchitectureGraphNode {
  id: string;
  kind: 'project' | 'module' | 'package' | 'external' | 'entry' | 'unresolved' | 'doc' | 'symbol' | 'route';
  category?: 'source' | 'external-library' | 'unresolved-local' | 'unresolved-symbol' | 'documentation' | 'route';
  name: string;
  path?: string;
  status?: string;
  level?: number;
  evidenceRefs: string[];
}
export interface ArchitectureSymbolSearchItem {
  stableSymbolKey: string;
  filePath: string;
  name: string;
  qualifiedName: string | null;
  kind: string;
  signature: string | null;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  analysisLevel: string;
  resolutionStatus: string;
}
export interface ArchitectureSymbolSearchResponse {
  projectId: number;
  snapshotId: string | null;
  stale: boolean;
  items: ArchitectureSymbolSearchItem[];
  nextCursor: string | null;
}
export interface ArchitectureGraphEdge {
  id?: string;
  from: string;
  to: string;
  relation: string;
  count: number;
  confidence: number;
  resolutionStatus: string;
  evidenceRefs: string[];
}
export interface ArchitectureActivityPayload {
  projectId: number;
  filePath: string;
  nodeId: string;
  nodeName: string;
  nodeKind: 'module' | 'package';
  at: string;
}

export interface ArchitectureGraphBootstrapResponse {
  workspaceId: string;
  snapshotId: string | null;
  projectionId: string | null;
  nodes: ArchitectureGraphNode[];
  edges: ArchitectureGraphEdge[];
  nextCursor: string | null;
  hasMore: boolean;
  truncated: boolean;
  caps: { maxLimit: number; returnedNodes: number; returnedEdges: number };
  warnings: string[];
  depth?: number;
  hiddenExternalNodes?: number;
  hiddenExternalEdges?: number;
}
export interface ArchitectureGraphExpandResponse {
  workspaceId: string;
  snapshotId: string | null;
  projectionId: string | null;
  nodeId: string;
  direction: 'in' | 'out' | 'both';
  center: ArchitectureGraphNode | null;
  nodes: ArchitectureGraphNode[];
  edges: ArchitectureGraphEdge[];
  nextCursor: string | null;
  hasMore: boolean;
  caps: { maxLimit: number; returnedNodes: number; returnedEdges: number };
  warnings: string[];
  hiddenExternalNodes?: number;
  hiddenExternalEdges?: number;
}
export interface ArchitectureGraphPatchResponse {
  workspaceId: string;
  baseProjectionId: string;
  targetProjectionId: string | null;
  baseSnapshotId: string | null;
  targetSnapshotId: string | null;
  baseSequence: number | null;
  sequence: number;
  resetRequired: boolean;
  reason?: string;
  operations: {
    upsertNodes: ArchitectureGraphNode[];
    removeNodeIds: string[];
    upsertEdges: ArchitectureGraphEdge[];
    removeEdgeIds: string[];
  };
  truncated: boolean;
}
export interface ArchitectureWorkspace {
  workspaceId: string;
  kind: 'baseline' | 'session-worktree';
  sessionId?: string;
  path: string;
  branch?: string | null;
  state: string;
  baseSnapshotId?: string | null;
  activeSnapshotId?: string | null;
  updatedAt?: string;
}
export interface ArchitectureWorkspaceDetail {
  workspace: ArchitectureWorkspace & { adminName?: string; baseCommit?: string | null; headCommit?: string | null };
  changedFiles: Array<{ filePath: string; changeKind: 'added' | 'modified' | 'deleted' | 'renamed'; oldPath?: string; oldBlobHash?: string; newBlobHash?: string }>;
  overlayStats: { filesChanged: number; filesAdded: number; filesDeleted: number; symbols: number; edges: number };
  truncated: boolean;
}
export interface ArchitectureWorkspaceCompare {
  a: { workspaceId: string; snapshotId: string | null; kind: string };
  b: { workspaceId: string; snapshotId: string | null; kind: string };
  diff: {
    files: { added: Array<{ filePath: string }>; removed: Array<{ filePath: string }>; modified: Array<{ filePath: string }>; renamed: Array<{ from: string; to: string }> };
    symbols: { added: Array<{ key: string; name: string; file: string }>; removed: Array<{ key: string; name: string; file: string }>; changed: Array<{ key: string; file: string; identityQuality: string }> };
    edges: { added: Array<Record<string, unknown>>; removed: Array<Record<string, unknown>>; changed: Array<Record<string, unknown>> };
    modules: { added: string[]; removed: string[]; changed: string[] };
    publicApi: { changed: Array<{ key: string; file: string; name: string; moduleId: string }> };
    rules: { newViolations: Array<Record<string, unknown>>; resolvedViolations: Array<Record<string, unknown>> };
    risks: { items: Array<{ kind: string; severity: string; description: string; evidenceRefs: string[] }> };
    coverage: Record<string, unknown>;
  };
  identityQuality: { a: Record<string, number>; b: Record<string, number>; uncertain: boolean };
  truncated: boolean;
  warnings: string[];
}
export interface ArchitectureMergePreview {
  target: { workspaceId: string; snapshotId: string | null };
  source: { workspaceId: string; snapshotId: string | null };
  mergedRisks: Array<{ kind: string; severity: string; description: string; evidenceRefs: string[]; confidence: number }>;
  truncated: boolean;
  warnings: string[];
}
export const architectureApi = {
  getArchitectureStatus: (projectId: number, workspaceId = 'baseline', signal?: AbortSignal) =>
    apiFetch<ArchitectureStatusResponse>(`${base(projectId)}/status?workspaceId=${encodeURIComponent(workspaceId)}`, { signal }),
  getArchitectureOverview: (projectId: number, workspaceId = 'baseline', signal?: AbortSignal) =>
    apiFetch<ArchitectureOverviewResponse>(`${base(projectId)}/overview?workspaceId=${encodeURIComponent(workspaceId)}`, { signal }),
  reindexArchitecture: (projectId: number, mode: 'incremental' | 'full' = 'incremental') =>
    apiFetch<{ accepted: boolean; deduped: boolean; workspaceId: string; snapshotId: string; status: string }>(
      `${base(projectId)}/reindex`,
      { method: 'POST', body: JSON.stringify({ mode }) },
    ),
  getArchitectureProviders: (projectId: number, signal?: AbortSignal) =>
    apiFetch<ArchitectureProvidersResponse>(`${base(projectId)}/providers`, { signal }),
  rescanArchitectureProviders: (projectId: number) =>
    apiFetch<ArchitectureProvidersResponse>(`${base(projectId)}/providers/rescan`, { method: 'POST' }),
  installArchitectureProviders: (projectId: number, languages: string[]) =>
    apiFetch<ArchitectureProvidersResponse>(`${base(projectId)}/providers/install`, {
      method: 'POST',
      body: JSON.stringify({ languages }),
    }),
  installArchitectureProviderTool: (
    projectId: number,
    input: { bin: string; providerId?: string; archivePath?: string; allowDownload?: boolean },
  ) =>
    apiFetch<ArchitectureProvidersResponse>(
      `${base(projectId)}/providers/tools/install`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  uninstallArchitectureProviderTool: (projectId: number, input: { bin: string; providerId?: string }) =>
    apiFetch<ArchitectureProvidersResponse>(
      `${base(projectId)}/providers/tools/uninstall`,
      { method: 'POST', body: JSON.stringify(input) },
    ),
  getArchitectureComposition: (
    projectId: number,
    params: { area?: string; color?: string; depth?: number; limit?: number; workspaceId?: string } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined) qs.set(k, String(v));
    return apiFetch<ArchitectureCompositionResponse>(`${base(projectId)}/composition?${qs}`, { signal });
  },
  getArchitectureDependencies: (
    projectId: number,
    params: { groupBy?: 'module' | 'package'; relation?: string; direction?: string; moduleId?: string; workspaceId?: string; includeExternal?: boolean; includeDocs?: boolean; includeUnresolved?: boolean } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureDependenciesResponse>(`${base(projectId)}/dependencies?${qs}`, { signal });
  },
  getArchitectureModules: (projectId: number, status?: string) =>
    apiFetch<{ modules: ArchitectureModule[]; warnings: unknown[] }>(
      `${base(projectId)}/modules${status ? `?status=${encodeURIComponent(status)}` : ''}`,
    ),
  getArchitectureContracts: (projectId: number) =>
    apiFetch<{ contracts: Array<Record<string, unknown>> }>(`${base(projectId)}/contracts`),
  getArchitectureRules: (projectId: number, params: { status?: string; mode?: string } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v) qs.set(k, String(v));
    return apiFetch<{ rules: ArchitectureRule[] }>(`${base(projectId)}/rules${qs.size ? `?${qs}` : ''}`, { signal });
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
  getArchitectureProposal: (projectId: number, proposalId: string, signal?: AbortSignal) =>
    apiFetch<{ proposal: ArchitectureProposal; etag: string; currentValue?: Record<string, unknown> | null }>(
      `${base(projectId)}/proposals/${encodeURIComponent(proposalId)}`,
      { signal },
    ),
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
  getArchitectureReview: (projectId: number, params: { status?: string; type?: string; limit?: number; cursor?: string } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<{ items: ArchitectureReviewItem[]; nextCursor: string | null }>(
      `${base(projectId)}/review${qs.size ? `?${qs}` : ''}`,
      { signal },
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
  getArchitectureExceptions: (projectId: number, params: { ruleId?: string; status?: string; includeInactive?: boolean } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<{ exceptions: ArchitectureException[] }>(`${base(projectId)}/exceptions${qs.size ? `?${qs}` : ''}`, { signal });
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
  getArchitectureHealth: (projectId: number, workspaceId = 'baseline', signal?: AbortSignal) =>
    apiFetch<ArchitectureHealthResponse>(`${base(projectId)}/health?workspaceId=${encodeURIComponent(workspaceId)}`, { signal }),
  getArchitectureEvidence: (
    projectId: number,
    params: { source?: string; subjectRef?: string; limit?: number; workspaceId?: string } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureEvidenceResponse>(`${base(projectId)}/evidence${qs.size ? `?${qs}` : ''}`, { signal });
  },
  getArchitectureEvidenceById: (projectId: number, evidenceId: string, signal?: AbortSignal) =>
    apiFetch<{ evidence: ArchitectureEvidenceItem }>(`${base(projectId)}/evidence/${encodeURIComponent(evidenceId)}`, { signal }),
  getArchitectureRuntimeEvidenceProposals: (
    projectId: number,
    params: { status?: string; limit?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureRuntimeEvidenceProposalList>(
      `${base(projectId)}/runtime-evidence/proposals${qs.size ? `?${qs}` : ''}`,
      { signal },
    );
  },
  proposeArchitectureRuntimeEvidence: (
    projectId: number,
    body: {
      subjectRef: string;
      predicate?: string;
      objectRef?: string;
      location?: string;
      confidence?: number;
      rationale?: string;
      sourceSessionId?: string;
      sourceHarness?: string;
    },
  ) =>
    apiFetch<ArchitectureRuntimeEvidenceProposalResponse>(`${base(projectId)}/runtime-evidence/proposals`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  decideArchitectureRuntimeEvidenceProposal: (
    projectId: number,
    proposalId: string,
    body: { decision: 'approve' | 'reject'; reason?: string },
  ) =>
    apiFetch<ArchitectureRuntimeEvidenceProposalResponse>(
      `${base(projectId)}/runtime-evidence/proposals/${encodeURIComponent(proposalId)}/decide`,
      { method: 'POST', body: JSON.stringify(body) },
    ),
  ingestArchitectureRuntimeEvidence: (
    projectId: number,
    entries: Array<{ subjectRef: string; predicate?: string; objectRef?: string; location?: string; confidence?: number }>,
  ) =>
    apiFetch<{ snapshotId: string; inserted: number }>(`${base(projectId)}/runtime-evidence`, {
      method: 'POST',
      body: JSON.stringify({ authorized: true, entries }),
    }),
  getArchitectureAuditOutcomes: (projectId: number, workspaceId = 'baseline', signal?: AbortSignal) =>
    apiFetch<ArchitectureAuditOutcomes>(`${base(projectId)}/audit-outcomes?workspaceId=${encodeURIComponent(workspaceId)}`, { signal }),
  getArchitectureMap: (projectId: number, params: { workspaceId?: string; relations?: string; limit?: number; depth?: number } = {}, signal?: AbortSignal) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureMapResponse>(`${base(projectId)}/map${qs.size ? `?${qs}` : ''}`, { signal });
  },
  findArchitectureSymbols: (
    projectId: number,
    params: { query: string; file?: string; kind?: string; limit?: number; workspaceId?: string; cursor?: string | null },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams({ q: params.query });
    for (const [k, v] of Object.entries(params)) {
      if (k !== 'query' && v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    }
    return apiFetch<ArchitectureSymbolSearchResponse>(`${base(projectId)}/symbols?${qs.toString()}`, { signal });
  },
  getArchitectureGraphBootstrap: (
    projectId: number,
    params: { workspaceId?: string; relations?: string; limit?: number; cursor?: string | null; includeExternal?: boolean; depth?: number } = {},
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureGraphBootstrapResponse>(`${base(projectId)}/graph/bootstrap${qs.size ? `?${qs}` : ''}`, { signal });
  },
  getArchitectureGraphExpand: (
    projectId: number,
    params: { nodeId: string; workspaceId?: string; relations?: string; direction?: 'in' | 'out' | 'both'; limit?: number; cursor?: string | null; includeExternal?: boolean },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== null && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureGraphExpandResponse>(`${base(projectId)}/graph/expand?${qs}`, { signal });
  },
  getArchitectureGraphPatch: (
    projectId: number,
    params: { baseProjectionId: string; workspaceId?: string; relations?: string; includeExternal?: boolean },
    signal?: AbortSignal,
  ) => {
    const qs = new URLSearchParams();
    for (const [k, v] of Object.entries(params)) if (v !== undefined && v !== '') qs.set(k, String(v));
    return apiFetch<ArchitectureGraphPatchResponse>(`${base(projectId)}/graph/patch?${qs}`, { signal });
  },
  listArchitectureWorkspaces: (projectId: number, lazy = false, signal?: AbortSignal) =>
    apiFetch<{ workspaces: ArchitectureWorkspace[] }>(`${base(projectId)}/workspaces${lazy ? '' : '?lazy=false'}`, { signal }),
  getArchitectureWorkspace: (projectId: number, workspaceId: string) =>
    apiFetch<ArchitectureWorkspaceDetail>(`${base(projectId)}/workspaces/${encodeURIComponent(workspaceId)}`),
  compareArchitectureWorkspaces: (projectId: number, body: Record<string, unknown>) =>
    apiFetch<ArchitectureWorkspaceCompare>(`${base(projectId)}/workspaces/compare`, { method: 'POST', body: JSON.stringify(body) }),
  mergePreviewArchitecture: (projectId: number, body: Record<string, unknown>) =>
    apiFetch<ArchitectureMergePreview>(`${base(projectId)}/workspaces/merge-preview`, { method: 'POST', body: JSON.stringify(body) }),
  reindexArchitectureWorkspace: (projectId: number, workspaceId: string, mode: 'incremental' | 'full' = 'incremental') =>
    apiFetch<{ accepted: boolean; workspaceId: string; snapshotId: string }>(
      `${base(projectId)}/workspaces/${encodeURIComponent(workspaceId)}/reindex`,
      { method: 'POST', body: JSON.stringify({ mode }) },
    ),
  startArchitectureSemanticReview: (projectId: number, body: Record<string, unknown> = {}) =>
    apiFetch<{ jobId: string; status: string }>(`${base(projectId)}/semantic-review`, {
      method: 'POST',
      body: JSON.stringify(body),
    }),
  listArchitectureSemanticJobs: (projectId: number, limit = 20, signal?: AbortSignal) =>
    apiFetch<{ jobs: ArchitectureSemanticJob[]; nextCursor: string | null }>(
      `${base(projectId)}/semantic-review/jobs?limit=${limit}`,
      { signal },
    ),
  cancelArchitectureSemanticJob: (projectId: number, jobId: string) =>
    apiFetch<{ job: ArchitectureSemanticJob }>(
      `${base(projectId)}/semantic-review/jobs/${encodeURIComponent(jobId)}/cancel`,
      { method: 'POST' },
    ),
  getArchitectureSemanticJob: (projectId: number, jobId: string, signal?: AbortSignal) =>
    apiFetch<{ job: ArchitectureSemanticJob }>(
      `${base(projectId)}/semantic-review/jobs/${encodeURIComponent(jobId)}`,
      { signal },
    ),
};
