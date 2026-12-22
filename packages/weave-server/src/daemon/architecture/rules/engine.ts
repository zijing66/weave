import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureException, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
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
  evaluatedRuleIds: string[];
  status: 'completed' | 'partial';
  violations: CheckViolation[];
  observations: CheckViolation[];
  insufficientEvidence: Array<{
    ruleId: string;
    requiredLevel: string;
    candidates: Array<{ subjectRef: string; why: string; evidenceKeys: string[] }>;
  }>;
  suppressedByException: Array<{ ruleId: string; subjectRef: string; exceptionId: string }>;
  notApplicableRuleIds: string[];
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
  const modulesResult = await knowledge.listModules('approved');
  const exceptionsResult = await knowledge.listExceptions();
  const facts = loadRuleFacts(db, projectId, projectRoot, snapshotId);
  const modules = modulesResult.items;
  const exceptions = exceptionsResult.items;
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

  for (const rule of selectedRules) {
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
