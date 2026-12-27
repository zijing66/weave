import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureException, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
import type { FreshnessReport } from '../queries/freshness.js';
import type { KnowledgeService } from '../knowledge/knowledge-service.js';
import { matchesAnyGlob, matchesGlob } from '../knowledge/glob.js';
import { findActiveException } from './exceptions.js';
import { loadRuleFacts, type RuleFacts } from './facts.js';
import { evaluateRule, type RuleViolationDraft } from './rules.js';

export interface CheckRequest {
  workspaceId?: string;
  ruleIds?: string[];
  scope?: { files?: string[]; modules?: string[] };
  includeObservations?: boolean;
  requireFresh?: boolean;
  now?: number | Date;
}

export interface CheckViolation {
  ruleId: string;
  severity: ArchitectureRule['severity'];
  enforcement: ArchitectureRule['enforcement'];
  subjectRef: string;
  objectRef?: string;
  location?: { file: string; line?: number; column?: number };
  evidenceKeys: string[];
  message: string;
}

export interface CheckResponse {
  projectId: number;
  snapshotId: string;
  workspaceId: string;
  freshness?: FreshnessReport;
  evaluatedRuleIds: string[];
  status: 'completed' | 'partial';
  violations: CheckViolation[];
  observations: CheckViolation[];
  insufficientEvidence: Array<{
    ruleId: string;
    requiredLevel: string;
    candidates: Array<{ subjectRef: string; why: string; evidenceKeys: string[] }>;
  }>;
  suppressedByException: Array<{
    ruleId: string;
    subjectRef: string;
    exceptionId: string;
    reason: string;
    expiresAt: string | null;
  }>;
  expiredExceptions?: Array<{ exceptionId: string; ruleId: string; reason: string; expiresAt: string | null }>;
  notApplicableRuleIds: string[];
}

const EVALUABLE_KINDS = new Set<string>([
  'import-boundary',
  'import-type-only',
  'string-literal-pattern',
  'harness-branch',
  'file-metric',
  'structure-check',
]);

function isEvaluableRule(rule: ArchitectureRule): boolean {
  return rule.mode === 'deterministic' && EVALUABLE_KINDS.has(rule.condition.kind);
}

function modulesForFiles(modules: ArchitectureModule[], files: string[]): string[] {
  const out: string[] = [];
  for (const m of modules) {
    if (!files.some((f) => matchesAnyGlob(f, m.includedPaths) && !matchesAnyGlob(f, m.excludedPaths))) continue;
    out.push(m.id);
  }
  return out;
}

function inScope(finding: RuleViolationDraft, modules: string[], scope: CheckRequest['scope']): boolean {
  if (!scope || (!scope.files?.length && !scope.modules?.length)) return true;
  const fileMatch = (scope.files ?? []).some((pattern) =>
    finding.files.some((f) => (pattern.includes('*') ? matchesGlob(f, pattern) : f === pattern)),
  );
  const moduleMatch = (scope.modules ?? []).some((m) => modules.includes(m));
  return fileMatch || moduleMatch;
}

export async function runArchitectureCheck(
  knowledge: KnowledgeService,
  db: DatabaseSync,
  projectId: number,
  projectRoot: string,
  snapshotId: string,
  req: CheckRequest = {},
): Promise<CheckResponse> {
  const rulesResult = await knowledge.listRules({ status: 'approved' });
  const selectedRules = rulesResult.items
    .filter((r) => r.mode === 'deterministic')
    .filter((r) => !req.ruleIds?.length || req.ruleIds.includes(r.id));

  const response: CheckResponse = {
    projectId,
    snapshotId,
    workspaceId: req.workspaceId ?? 'baseline',
    evaluatedRuleIds: [],
    status: 'completed',
    violations: [],
    observations: [],
    insufficientEvidence: [],
    suppressedByException: [],
    notApplicableRuleIds: [],
  };
  if (selectedRules.length === 0) return response;

  let facts: RuleFacts | null = null;
  let context: { modules: ArchitectureModule[]; exceptions: ArchitectureException[] } | null = null;
  const ensureContext = async () => {
    if (!context) {
      const [modulesResult, exceptionsResult] = await Promise.all([
        knowledge.listModules('approved'),
        knowledge.listExceptions(),
      ]);
      context = { modules: modulesResult.items, exceptions: exceptionsResult.items };
    }
    return context;
  };

  const hasScope = Boolean(req.scope?.files?.length || req.scope?.modules?.length);
  let fileFilter: ((file: string) => boolean) | undefined;
  if (hasScope) {
    const scopedModules = req.scope?.modules?.length ? (await ensureContext()).modules : [];
    const selectedModules = scopedModules.filter((m) => req.scope!.modules!.includes(m.id));
    fileFilter = (file) => {
      if ((req.scope?.files ?? []).some((pattern) =>
        pattern.includes('*') ? matchesGlob(file, pattern) : file === pattern,
      )) return true;
      return selectedModules.some((m) =>
        matchesAnyGlob(file, m.includedPaths) && !matchesAnyGlob(file, m.excludedPaths),
      );
    };
  }

  for (const rule of selectedRules) {
    if (!isEvaluableRule(rule)) {
      response.notApplicableRuleIds.push(rule.id);
      continue;
    }
    if (hasScope && rule.condition.kind === 'structure-check') {
      response.notApplicableRuleIds.push(rule.id);
      continue;
    }
    if (!facts) {
      // Edge rule handlers only inspect import/export edges.
      facts = loadRuleFacts(db, projectId, projectRoot, snapshotId, {
        edgeRelations: ['imports', 'exports'],
        fileFilter,
      });
    }
    const evaluation = await evaluateRule(rule, facts);
    if (evaluation.status === 'not-applicable' && evaluation.findings.length === 0) {
      response.notApplicableRuleIds.push(rule.id);
      continue;
    }
    response.evaluatedRuleIds.push(rule.id);
    if (evaluation.insufficient.length > 0) {
      response.insufficientEvidence.push({
        ruleId: rule.id,
        requiredLevel: rule.minimumEvidenceLevel,
        candidates: evaluation.insufficient,
      });
      response.status = 'partial';
    }
    for (const finding of evaluation.findings) {
      const { modules, exceptions } = await ensureContext();
      const ruleModules = modulesForFiles(modules, finding.files);
      if (!inScope(finding, ruleModules, req.scope)) continue;
      const matchedException = findActiveException(
        exceptions,
        {
          ruleId: rule.id,
          files: finding.files,
          modules: ruleModules,
          symbols: finding.symbols,
          subjectRef: finding.subjectRef,
        },
        req.now ?? Date.now(),
      );
      if (matchedException) {
        response.suppressedByException.push({
          ruleId: rule.id,
          subjectRef: finding.subjectRef,
          exceptionId: matchedException.id,
          reason: matchedException.reason,
          expiresAt: matchedException.expiresAt,
        });
        continue;
      }
      const violation: CheckViolation = {
        ruleId: rule.id,
        severity: rule.severity,
        enforcement: rule.enforcement,
        subjectRef: finding.subjectRef,
        ...(finding.objectRef ? { objectRef: finding.objectRef } : {}),
        ...(finding.location ? { location: finding.location } : {}),
        evidenceKeys: finding.evidenceKeys,
        message: finding.message,
      };
      if (rule.enforcement === 'mandatory') response.violations.push(violation);
      else if (req.includeObservations !== false) response.observations.push(violation);
    }
  }

  if (response.evaluatedRuleIds.length > 0) {
    const { exceptions } = await ensureContext();
    const evaluated = new Set(response.evaluatedRuleIds);
    const nowMs = req.now instanceof Date ? req.now.getTime() : req.now ?? Date.now();
    const expired = exceptions.filter((e) => {
      if (!evaluated.has(e.ruleId) || e.status !== 'approved' || e.revokedAt !== null || e.expiresAt === null) return false;
      const expiry = Date.parse(e.expiresAt);
      return Number.isFinite(expiry) && expiry <= nowMs;
    });
    if (expired.length > 0) {
      response.expiredExceptions = expired.map((e) => ({
        exceptionId: e.id,
        ruleId: e.ruleId,
        reason: e.reason,
        expiresAt: e.expiresAt,
      }));
    }
  }
  return response;
}

export function activeExceptionsSummary(exceptions: ArchitectureException[], now: number | Date = Date.now()) {
  return exceptions.map((e) => {
    const active =
      e.status === 'approved' &&
      e.revokedAt === null &&
      (e.expiresAt === null || (Number.isFinite(Date.parse(e.expiresAt)) && Date.parse(e.expiresAt) > (now instanceof Date ? now.getTime() : now)));
    return { ...e, active, expired: e.expiresAt !== null && Date.parse(e.expiresAt) <= (now instanceof Date ? now.getTime() : now) };
  });
}

export type { RuleFacts };
