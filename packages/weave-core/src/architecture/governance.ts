import type { AnalysisLevel, DocRef, KnowledgeStatus } from './model.js';

export const ARCHITECTURE_GOVERNANCE_SCHEMA_VERSION = 1 as const;
export const EVIDENCE_SOURCES = [
  'ast',
  'lsp',
  'scip',
  'compiler',
  'build',
  'runtime',
  'configuration',
  'documentation',
  'human',
  'inferred',
] as const;
export type GovernanceEvidenceSource = (typeof EVIDENCE_SOURCES)[number];

export interface EvidenceRef {
  key: string;
  source: string;
  location?: { file: string; line?: number; column?: number };
}

export type AuthType = 'dashboard-session' | 'local-token' | 'project-token' | 'system';

export interface ActorRef {
  authType: AuthType;
  projectId?: number | null;
  at: string;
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
  status: KnowledgeStatus;
  evidenceRefs: EvidenceRef[];
  docRefs: DocRef[];
  decisionRefs: string[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export const EXPLICIT_CONTRACT_KINDS = [
  'jsonrpc-method',
  'cli-command',
  'ipc-method',
  'path',
  'generated-artifact',
] as const;
export type ExplicitContractKind = (typeof EXPLICIT_CONTRACT_KINDS)[number];

export const EXPLICIT_CONTRACT_RELATIONS = ['calls', 'references', 'generates'] as const;
export type ExplicitContractRelation = (typeof EXPLICIT_CONTRACT_RELATIONS)[number];

export type ContractRuleSpec =
  | { kind: 'allowed-dependencies'; from: string; to: string[] }
  | { kind: 'forbidden-dependencies'; from: string; to: string[] }
  | { kind: 'public-api'; moduleId: string; symbols: string[] }
  | { kind: 'no-cycle'; modules: string[] }
  | {
      kind: 'explicit-contract';
      contractKind: ExplicitContractKind;
      key: string;
      from: string;
      to: string;
      relation?: ExplicitContractRelation;
      confidence?: number;
    };

export interface ArchitectureContract {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  spec: ContractRuleSpec;
  status: KnowledgeStatus;
  docRefs: DocRef[];
  evidenceRefs: EvidenceRef[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export type RuleEnforcement = 'mandatory' | 'advisory';
export type RuleSeverity = 'info' | 'warning' | 'error' | 'critical';
export type RuleMode = 'deterministic' | 'semantic-review';

export type DeterministicCondition =
  | { kind: 'import-boundary'; importers: string[]; forbiddenTargets: string[]; excludePathGlobs?: string[] }
  | { kind: 'import-type-only'; importers: string[]; packages: string[]; excludePathGlobs?: string[] }
  | {
      kind: 'string-literal-pattern';
      pathGlobs: string[];
      contexts: Array<'comparison' | 'string-literal' | 'import-specifier'>;
      patterns: string[];
      excludePathGlobs?: string[];
    }
  | { kind: 'harness-branch'; pathGlobs: string[]; excludePathGlobs?: string[] }
  | {
      kind: 'file-metric';
      pathGlobs: string[];
      metric: 'lines' | 'symbols';
      op: '>=' | '>';
      value: number;
      excludePathGlobs?: string[];
    }
  | { kind: 'structure-check'; checker: 'mcp-registry-closure' };

export interface SemanticReviewCondition {
  kind: 'semantic-review';
  promptVersion: string;
  question: string;
  targets: Array<'module' | 'rule' | 'changed-files' | 'diff'>;
}

export interface ArchitectureRule {
  schemaVersion: 1;
  id: string;
  name: string;
  description: string;
  severity: RuleSeverity;
  enforcement: RuleEnforcement;
  minimumEvidenceLevel: AnalysisLevel;
  mode: RuleMode;
  status: KnowledgeStatus;
  scope: string[];
  condition: DeterministicCondition | SemanticReviewCondition;
  docRefs: DocRef[];
  owner?: string;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ProposalReview {
  decision: 'pending' | 'accepted' | 'rejected' | 'deferred';
  actor: ActorRef | null;
  at: string | null;
  note?: string;
}

export type ProposalKind = 'module' | 'contract' | 'rule' | 'decision-ref' | 'exception' | 'reword' | 'doc-sync';

export interface ArchitectureProposal {
  schemaVersion: 1;
  id: string;
  projectId: number;
  kind: ProposalKind;
  status: KnowledgeStatus;
  title: string;
  summary: string;
  targetRef: string | null;
  proposedValue: Record<string, unknown>;
  rationale: string;
  evidenceRefs: EvidenceRef[];
  docRefs: DocRef[];
  source: 'human' | 'mcp' | 'scan' | 'ai-review';
  model?: string;
  promptVersion?: string;
  snapshotId?: string;
  review: ProposalReview;
  supersededBy?: string | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ExceptionScope {
  modules?: string[];
  files?: string[];
  symbols?: string[];
}

export interface ArchitectureException {
  schemaVersion: 1;
  id: string;
  projectId: number;
  ruleId: string;
  scope: ExceptionScope;
  reason: string;
  status: KnowledgeStatus;
  approval: ActorRef | null;
  expiresAt: string | null;
  revokedAt: string | null;
  revokedBy: ActorRef | null;
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface ArchitectureReword {
  schemaVersion: 1;
  id: string;
  projectId: number;
  targetRef: string;
  language: string;
  text: string;
  status: KnowledgeStatus;
  source: 'ai-review' | 'human';
  model?: string;
  promptVersion?: string;
  approvedBy?: ActorRef | null;
  docRefs: DocRef[];
  revision: number;
  createdAt: string;
  updatedAt: string;
}

export interface DecisionIndexEntry {
  id: string;
  title: string;
  docRef: DocRef;
  status: KnowledgeStatus;
  relatedRuleIds: string[];
  relatedModuleIds: string[];
  revision: number;
}
