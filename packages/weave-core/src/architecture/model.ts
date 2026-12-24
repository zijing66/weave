import type { AuthType, RuleSeverity } from './governance.js';

export const ANALYSIS_LEVELS = [
  'syntax',
  'static-semantic',
  'build-aware',
  'runtime-evidence',
] as const;
export type AnalysisLevel = (typeof ANALYSIS_LEVELS)[number];

export const RESOLUTION_STATUSES = [
  'resolved',
  'partially-resolved',
  'unresolved',
  'ambiguous',
] as const;
export type ResolutionStatus = (typeof RESOLUTION_STATUSES)[number];

export const EDGE_RELATIONS = [
  'imports',
  'exports',
  'calls',
  'references',
  'instantiates',
  'extends',
  'implements',
  'injects',
  'registers',
  'reflects',
  'loads-dynamically',
  'subscribes',
  'publishes',
  'generates',
  'tests',
] as const;
export type EdgeRelation = (typeof EDGE_RELATIONS)[number];

export const KNOWLEDGE_STATUSES = [
  'observed',
  'inferred',
  'proposed',
  'approved',
  'deprecated',
] as const;
export type KnowledgeStatus = (typeof KNOWLEDGE_STATUSES)[number];

export interface Evidence {
  file: string;
  line: number;
  column?: number;
  kind?: string;
  detail?: string;
}

export type SymbolKind =
  | 'module'
  | 'namespace'
  | 'class'
  | 'interface'
  | 'type'
  | 'enum'
  | 'function'
  | 'method'
  | 'variable'
  | 'property'
  | 'unknown';

export interface ProviderSpan {
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
}

export const IDENTITY_QUALITIES = [
  'syntax-location-v1',
  'compiler-symbol',
  'lsp-symbol',
  'scip-symbol',
] as const;
export type IdentityQuality = (typeof IDENTITY_QUALITIES)[number];

export interface ProviderSymbol {
  key: string;
  providerSymbolId?: string;
  kind: SymbolKind;
  name: string;
  qualifiedName: string;
  container?: string;
  parentSymbolKey?: string;
  exported?: boolean;
  span: ProviderSpan;
  signature?: string;
  identityQuality: IdentityQuality;
  origin?: string;
  analysisLevel?: AnalysisLevel;
  metadata?: Record<string, unknown>;
}

export interface ProviderEdge {
  relation: EdgeRelation;
  from: { file: string; symbolKey?: string };
  to: { file?: string; symbolKey?: string; ref?: string };
  resolution: 'resolved' | 'external' | 'unresolved' | 'inferred';
  resolutionStatus?: ResolutionStatus;
  confidence?: number;
  origin?: string;
  analysisLevel?: AnalysisLevel;
  candidates?: Array<{ file?: string; symbolKey?: string; ref?: string }>;
  metadata?: Record<string, unknown>;
  typeOnly?: boolean;
  reExport?: boolean;
  evidence: { file: string; line: number; column?: number };
}

export interface ProviderFileResult {
  file: string;
  contentHash: string;
  language?: string;
  status: 'ok' | 'partial' | 'skipped' | 'error';
  reason?: string;
  analysisLevel?: AnalysisLevel;
  origin?: string;
  symbols: ProviderSymbol[];
  edges: ProviderEdge[];
  diagnostics?: Array<{ severity: 'error' | 'warning' | 'info'; message: string; line?: number; column?: number }>;
  truncated?: boolean;
  degradedReasons?: string[];
  grammar?: { id: string; version?: string; abi?: number };
}

export interface DocRef {
  file: string;
  section?: string;
  quote?: string;
  line?: number;
}

export interface BaselinePackage {
  name: string;
  version: string | null;
  root: string;
  private: boolean;
  evidence: Evidence;
}

export interface BaselinePackageEdge {
  from: string;
  to: string;
  kind: 'dependency' | 'devDependency' | 'peerDependency' | 'optionalDependency' | 'tsconfig-reference';
  evidence: Evidence;
}

export interface BaselineTsconfigAlias {
  file: string;
  alias: string;
  targets: string[];
  evidence: Evidence;
}

export interface BaselineKeyFile {
  file: string;
  kind: 'package' | 'workspace' | 'tsconfig';
}

export interface BaselineImportEdge {
  from: string;
  to: string | null;
  specifier: string;
  kind: 'import' | 'export' | 'require' | 'dynamic-import';
  typeOnly: boolean;
  resolution: 'resolved' | 'external' | 'unresolved';
  confidence: number;
  evidence: Evidence;
}

export interface BaselineDocHeading {
  line: number;
  level: number;
  text: string;
}

export interface BaselineDocEntry {
  file: string;
  lineCount: number;
  headings: BaselineDocHeading[];
}

export interface BaselineModuleCandidate {
  id: string;
  name: string;
  root: string;
  kind: 'package' | 'directory';
  status: KnowledgeStatus;
  fileCount: number;
  evidence: Evidence;
}

export interface BaselineRuleCandidate {
  id: string;
  title: string;
  status: KnowledgeStatus;
  docRefs: DocRef[];
}

export interface BaselineEnvTool {
  name: string;
  available: boolean;
  version: string | null;
}

export interface BaselineEnvProbe {
  node: { version: string; platform: string; arch: string };
  tools: BaselineEnvTool[];
}

export interface BaselineCounts {
  files: number;
  packages: number;
  packageEdges: number;
  importEdges: number;
  docs: number;
  moduleCandidates: number;
}

export interface BaselineReport {
  schemaVersion: 1;
  generatedAt: string;
  projectRoot: string;
  packages: BaselinePackage[];
  packageEdges: BaselinePackageEdge[];
  tsconfigAliases: BaselineTsconfigAlias[];
  keyFiles: BaselineKeyFile[];
  importEdges: BaselineImportEdge[];
  docRefs: BaselineDocEntry[];
  moduleCandidates: BaselineModuleCandidate[];
  ruleCandidates: BaselineRuleCandidate[];
  envProbe: BaselineEnvProbe;
  counts: BaselineCounts;
  truncated: boolean;
  warnings: string[];
}

export interface BaselineProposalDraft {
  schemaVersion: 1;
  id: string;
  projectId: number | null;
  kind: 'module' | 'rule';
  status: KnowledgeStatus;
  title: string;
  summary: string;
  proposedValue: Record<string, unknown>;
  evidenceRefs: Evidence[];
  docRefs: DocRef[];
  source: 'baseline-scan';
  review: { decision: 'pending'; actor: null; at: null };
  revision: number;
}

export type ImpactLevel = 'direct' | 'transitive' | 'inferred';

export interface ChangeImpactInput {
  projectId: number;
  workspaceId?: string | null;
  snapshotId?: string | null;
  files?: string[];
  symbols?: string[];
  baseCommit?: string | null;
  headCommit?: string | null;
  maxDepth?: number;
  includeTests?: boolean;
  budgetChars?: number;
}

export interface ImpactNode {
  ref: string;
  kind: 'file' | 'symbol' | 'module' | 'test';
  level: ImpactLevel;
  via?: string;
  resolutionStatus: ResolutionStatus;
  evidenceLevel: AnalysisLevel | null;
  evidenceKeys: string[];
  moduleId?: string | null;
}

export interface ChangeImpactResult {
  projectId: number;
  workspaceId: string | null;
  snapshotId: string | null;
  status: 'ready' | 'partial' | 'index-not-ready';
  direct: ImpactNode[];
  transitive: ImpactNode[];
  inferred: ImpactNode[];
  affectedModules: Array<{
    moduleId: string;
    name: string;
    status: KnowledgeStatus;
    directCount: number;
    transitiveCount: number;
  }>;
  boundaryChanges: Array<{ moduleId: string; from: string; to: string; relation: string; level: ImpactLevel }>;
  tests: ImpactNode[];
  ruleRisks: Array<{
    ruleId: string;
    state: 'violation' | 'at-risk' | 'insufficient-evidence' | 'suppressed-by-exception';
    severity?: RuleSeverity;
    evidenceKeys: string[];
    message?: string;
  }>;
  possibleCycles: Array<{ path: string[]; level: ImpactLevel }>;
  runtimeEvidence: Array<{
    evidenceId: string;
    subjectRef: string;
    predicate: string;
    objectRef: string | null;
    location: string | null;
    confidence: number;
    analysisLevel: 'runtime-evidence';
    evidenceLevel: 'runtime-evidence';
    createdAt: string;
  }>;
  coverage: {
    snapshotFiles: number;
    affectedFiles: number;
    semanticCoverage: Partial<Record<AnalysisLevel, number>>;
    degradedReasons: string[];
  };
  warnings: string[];
  recommendedVerification: string[];
}

export interface SemanticReviewJob {
  id: string;
  status: 'queued' | 'running' | 'succeeded' | 'failed' | 'cancelled';
  targets: {
    files?: string[];
    moduleIds?: string[];
    ruleIds?: string[];
    diff?: boolean;
  };
  model?: string | null;
  promptVersion?: string;
  snapshotId?: string | null;
  actor?: { authType: AuthType; at: string } | null;
  inputChars?: number;
  fileCount?: number;
  sourceSnippetsSent?: boolean;
  cacheHit?: boolean;
  prefilter?: Record<string, unknown> | null;
  proposalIds?: string[];
  usage?: Record<string, unknown> | null;
  error?: string | null;
  createdAt?: string;
  startedAt?: string | null;
  finishedAt?: string | null;
}


export interface WorkspaceRef {
  workspaceId?: string;
  snapshotId?: string;
}

export interface WorkspaceCompareInput {
  a?: WorkspaceRef;
  b?: WorkspaceRef;
  includeRules?: boolean;
  includeEvidence?: boolean;
}

export interface WorkspaceCompareResponse {
  a: { workspaceId: string; snapshotId: string | null; kind: 'baseline' | 'session-worktree' };
  b: { workspaceId: string; snapshotId: string | null; kind: 'baseline' | 'session-worktree' };
  diff: {
    files: {
      added: Array<{ filePath: string; blobHash: string }>;
      removed: Array<{ filePath: string; blobHash: string }>;
      modified: Array<{ filePath: string; beforeHash: string; afterHash: string }>;
      renamed: Array<{ from: string; to: string }>;
    };
    symbols: {
      added: Array<{ key: string; file: string; name: string; kind: string; identityQuality: string }>;
      removed: Array<{ key: string; file: string; name: string; kind: string; identityQuality: string }>;
      changed: Array<{
        key: string;
        file: string;
        before: { qualifiedName?: string | null; signature?: string | null; kind?: string };
        after: { qualifiedName?: string | null; signature?: string | null; kind?: string };
        identityQuality: string;
      }>;
    };
    edges: {
      added: Array<Record<string, unknown>>;
      removed: Array<Record<string, unknown>>;
      changed: Array<{ before: Record<string, unknown>; after: Record<string, unknown> }>;
    };
    modules: { added: string[]; removed: string[]; changed: string[] };
    publicApi: { changed: Array<{ key: string; file: string; name: string; moduleId: string }> };
    rules: { newViolations: Array<Record<string, unknown>>; resolvedViolations: Array<Record<string, unknown>> };
    risks: { items: Array<{ kind: string; severity: string; description: string; evidenceRefs: string[] }> };
    coverage: { a: Record<string, unknown>; b: Record<string, unknown> };
  };
  identityQuality: { a: Record<string, number>; b: Record<string, number>; uncertain: boolean };
  truncated: boolean;
  warnings: string[];
}

export interface MergePreviewInput {
  target?: WorkspaceRef;
  source?: WorkspaceRef;
}

export interface MergePreviewResponse {
  target: { workspaceId: string; snapshotId: string | null };
  source: { workspaceId: string; snapshotId: string | null };
  mergedRisks: Array<{
    kind: 'cycle' | 'contract' | 'module-conflict' | 'api-break';
    severity: 'warning' | 'error' | 'critical';
    description: string;
    evidenceRefs: string[];
    confidence: number;
  }>;
  truncated: boolean;
  warnings: string[];
}

export interface ArchitectureHealthMetric {
  id:
    | 'forbidden-dependency'
    | 'circular-dependency'
    | 'contract-violation'
    | 'module-coupling'
    | 'api-instability'
    | 'test-health'
    | 'architecture-drift'
    | 'knowledge-staleness'
    | 'audit-hook-interceptions'
    | 'audit-code-fix-rate';
  value: number | null;
  unit?: string;
  status: 'ok' | 'warning' | 'error' | 'na';
  formulaVersion: string;
  evidenceRefs: string[];
  reason?: string;
}

export interface ArchitectureHealthResponse {
  projectId: number;
  snapshotId: string | null;
  computedAt: string;
  metrics: ArchitectureHealthMetric[];
}
