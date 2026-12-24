import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { KnowledgeService } from '../knowledge/knowledge-service.js';
import type { CheckResponse, CheckViolation } from '../rules/engine.js';

export type AuditTrigger = 'hook' | 'cli' | 'api' | 'mcp' | 'other';
export type AuditScopeKind = 'full' | 'changed' | 'rules' | 'scoped';

const TRIGGERS: AuditTrigger[] = ['hook', 'cli', 'api', 'mcp', 'other'];
const SCOPE_KINDS: AuditScopeKind[] = ['full', 'changed', 'rules', 'scoped'];
const MAX_CHECKS_PER_PROJECT = 500;

export interface AuditCheckMeta {
  trigger?: string;
  scopeKind?: string;
  blocked?: boolean;
}

export interface AuditCheckRow {
  check_id: string;
  project_id: number;
  workspace_id: string;
  snapshot_id: string | null;
  trigger: AuditTrigger;
  scope_kind: AuditScopeKind;
  evaluated_rules: number;
  violation_count: number;
  observation_count: number;
  insufficient_count: number;
  suppressed_count: number;
  blocked: number;
  at: string;
}

function normalizedTrigger(value: string | undefined): AuditTrigger {
  return TRIGGERS.includes(value as AuditTrigger) ? (value as AuditTrigger) : 'other';
}

function normalizedScope(value: string | undefined): AuditScopeKind {
  return SCOPE_KINDS.includes(value as AuditScopeKind) ? (value as AuditScopeKind) : 'scoped';
}

function violationKeyOf(v: Pick<CheckViolation, 'ruleId' | 'subjectRef' | 'objectRef' | 'location'>): {
  ruleId: string;
  subjectRef: string;
  objectRef: string;
} {
  const subjectRef = v.location?.file ? `file:${v.location.file}` : v.subjectRef.replace(/:\d+$/, '');
  return { ruleId: v.ruleId, subjectRef, objectRef: v.objectRef ?? '' };
}

export function recordAuditCheck(
  db: DatabaseSync,
  projectId: number,
  result: CheckResponse,
  meta: AuditCheckMeta = {},
): string {
  const checkId = randomUUID();
  const trigger = normalizedTrigger(meta.trigger);
  const scopeKind = normalizedScope(meta.scopeKind);
  const blocked = meta.blocked === true ? 1 : 0;
  const at = new Date().toISOString();
  const insertCheck = db.prepare(
    `INSERT INTO audit_checks
       (check_id, project_id, workspace_id, snapshot_id, trigger, scope_kind,
        evaluated_rules, violation_count, observation_count, insufficient_count, suppressed_count, blocked, at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  );
  const insertViolation = db.prepare(
    `INSERT OR IGNORE INTO audit_check_violations (check_id, rule_id, subject_ref, object_ref)
     VALUES (?, ?, ?, ?)`,
  );
  db.exec('BEGIN IMMEDIATE');
  try {
    insertCheck.run(
      checkId,
      projectId,
      result.workspaceId || 'baseline',
      result.snapshotId || null,
      trigger,
      scopeKind,
      result.evaluatedRuleIds.length,
      result.violations.length,
      result.observations.length,
      result.insufficientEvidence.reduce((sum, item) => sum + item.candidates.length, 0),
      result.suppressedByException.length,
      blocked,
      at,
    );
    for (const violation of result.violations) {
      const key = violationKeyOf(violation);
      insertViolation.run(checkId, key.ruleId, key.subjectRef, key.objectRef);
    }
    db.prepare(
      `DELETE FROM audit_checks
       WHERE project_id = ? AND check_id NOT IN (
         SELECT check_id FROM audit_checks WHERE project_id = ? ORDER BY at DESC, rowid DESC LIMIT ?
       )`,
    ).run(projectId, projectId, MAX_CHECKS_PER_PROJECT);
    db.exec('COMMIT');
  } catch (err) {
    db.exec('ROLLBACK');
    throw err;
  }
  return checkId;
}

function violationKeysOf(db: DatabaseSync, checkId: string): Set<string> {
  const rows = db
    .prepare('SELECT rule_id, subject_ref, object_ref FROM audit_check_violations WHERE check_id = ?')
    .all(checkId) as Array<{ rule_id: string; subject_ref: string; object_ref: string }>;
  return new Set(rows.map((r) => `${r.rule_id}\u0000${r.subject_ref}\u0000${r.object_ref}`));
}

function compareKeys(previous: Set<string>, current: Set<string>): { resolved: number; stillOpen: number; newViolations: number } {
  let stillOpen = 0;
  let resolved = 0;
  for (const key of previous) {
    if (current.has(key)) stillOpen += 1;
    else resolved += 1;
  }
  let newViolations = 0;
  for (const key of current) {
    if (!previous.has(key)) newViolations += 1;
  }
  return { resolved, stillOpen, newViolations };
}

export interface AuditOutcomes {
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
  checks: {
    total: number;
    blocked: number;
    byTrigger: Record<string, number>;
    lastCheckAt: string | null;
  };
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
  proposals: {
    total: number;
    pending: number;
    accepted: number;
    rejected: number;
    deferred: number;
    acceptanceRate: number | null;
  };
  recent: Array<{
    checkId: string;
    at: string;
    trigger: AuditTrigger;
    scopeKind: AuditScopeKind;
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

export async function auditOutcomes(
  db: DatabaseSync,
  knowledge: Pick<KnowledgeService, 'listProposals'>,
  projectId: number,
  workspaceId = 'baseline',
  recentLimit = 20,
): Promise<AuditOutcomes> {
  const rows = db
    .prepare(
      `SELECT check_id, project_id, workspace_id, snapshot_id, trigger, scope_kind,
              evaluated_rules, violation_count, observation_count, insufficient_count, suppressed_count, blocked, at
       FROM audit_checks
       WHERE project_id = ? AND workspace_id = ?
       ORDER BY at DESC, rowid DESC`,
    )
    .all(projectId, workspaceId) as unknown as AuditCheckRow[];
  const hookRows = rows.filter((r) => r.trigger === 'hook');
  const blockedHook = hookRows.filter((r) => Number(r.blocked) === 1);
  const fullRows = rows.filter((r) => r.scope_kind === 'full');
  const codeFix: AuditOutcomes['codeFix'] = {
    rate: null,
    resolved: 0,
    stillOpen: 0,
    newViolations: 0,
    previousCheckId: null,
    latestCheckId: null,
    reason: 'requires at least two full-scope audit checks',
    reasonCode: 'need-two-full-checks',
  };
  let fullPair: { resolved: number; stillOpen: number; newViolations: number } | null = null;
  if (fullRows.length >= 2) {
    const latest = fullRows[0]!;
    const previous = fullRows[1]!;
    const latestKeys = violationKeysOf(db, latest.check_id);
    const previousKeys = violationKeysOf(db, previous.check_id);
    const delta = compareKeys(previousKeys, latestKeys);
    fullPair = delta;
    const denominator = delta.resolved + delta.stillOpen;
    codeFix.previousCheckId = previous.check_id;
    codeFix.latestCheckId = latest.check_id;
    codeFix.resolved = delta.resolved;
    codeFix.stillOpen = delta.stillOpen;
    codeFix.newViolations = delta.newViolations;
    if (denominator > 0) {
      codeFix.rate = Number((delta.resolved / denominator).toFixed(4));
      delete codeFix.reason;
      codeFix.reasonCode = null;
    } else {
      codeFix.reason = 'previous full-scope audit check reported no violations';
      codeFix.reasonCode = 'no-previous-violations';
    }
  }
  const byTrigger: Record<string, number> = {};
  for (const row of rows) byTrigger[row.trigger] = (byTrigger[row.trigger] ?? 0) + 1;
  const proposals = knowledge.listProposals().items;
  const decisionCounts = { pending: 0, accepted: 0, rejected: 0, deferred: 0 };
  for (const p of proposals) decisionCounts[p.review.decision] += 1;
  const decided = decisionCounts.accepted + decisionCounts.rejected;
  const fullIndex = new Map(fullRows.map((r, i) => [r.check_id, i]));
  const recent = rows.slice(0, recentLimit).map((row) => {
    let delta: { resolved: number; stillOpen: number; newViolations: number } | null = null;
    if (row.scope_kind === 'full') {
      const at = fullIndex.get(row.check_id);
      if (at === 0 && fullPair) delta = fullPair;
      else if (at !== undefined && at > 0) {
        const previous = fullRows[at + 1];
        if (previous) {
          const d = compareKeys(violationKeysOf(db, previous.check_id), violationKeysOf(db, row.check_id));
          delta = d;
        }
      }
    }
    return {
      checkId: row.check_id,
      at: row.at,
      trigger: row.trigger,
      scopeKind: row.scope_kind,
      blocked: Number(row.blocked) === 1,
      snapshotId: row.snapshot_id,
      evaluatedRules: Number(row.evaluated_rules),
      violations: Number(row.violation_count),
      observations: Number(row.observation_count),
      insufficientEvidence: Number(row.insufficient_count),
      suppressedByException: Number(row.suppressed_count),
      resolved: delta ? delta.resolved : null,
      stillOpen: delta ? delta.stillOpen : null,
      newViolations: delta ? delta.newViolations : null,
    };
  });
  return {
    projectId,
    workspaceId,
    computedAt: new Date().toISOString(),
    hooks: {
      checks: hookRows.length,
      blocked: blockedHook.length,
      interceptionRate: hookRows.length > 0 ? Number((blockedHook.length / hookRows.length).toFixed(4)) : null,
      lastCheckedAt: hookRows[0]?.at ?? null,
      lastBlockedAt: blockedHook[0]?.at ?? null,
      blockedCheckIds: blockedHook.slice(0, 50).map((r) => `audit-check:${r.check_id}`),
    },
    checks: {
      total: rows.length,
      blocked: rows.filter((r) => Number(r.blocked) === 1).length,
      byTrigger,
      lastCheckAt: rows[0]?.at ?? null,
    },
    codeFix,
    proposals: {
      total: proposals.length,
      ...decisionCounts,
      acceptanceRate: decided > 0 ? Number((decisionCounts.accepted / decided).toFixed(4)) : null,
    },
    recent,
  };
}

export function auditHealthMetrics(outcomes: AuditOutcomes): Array<Record<string, unknown>> {
  const base = {
    formulaVersion: 'wai-audit-v1',
    family: 'governance',
    basis: { sources: ['audit'] },
  };
  const hookHasData = outcomes.hooks.checks > 0;
  const rateText =
    outcomes.hooks.interceptionRate === null ? 'n/a' : `${(outcomes.hooks.interceptionRate * 100).toFixed(1)}%`;
  return [
    {
      ...base,
      id: 'audit-hook-interceptions',
      value: hookHasData ? outcomes.hooks.blocked : null,
      unit: 'interceptions',
      status: hookHasData ? 'ok' : 'na',
      thresholds: { warning: 0, comparator: 'gt' },
      coverage: {
        evaluated: outcomes.hooks.checks,
        total: outcomes.hooks.checks,
        ...(outcomes.hooks.checks > 0 ? { ratio: 1 } : {}),
        degradedReasons: hookHasData ? [] : ['no-hook-audit-checks'],
      },
      evidenceRefs: outcomes.hooks.blockedCheckIds,
      reason: hookHasData
        ? `blocked ${outcomes.hooks.blocked} of ${outcomes.hooks.checks} hook checks (rate ${rateText})`
        : 'no hook audit checks recorded',
    },
    {
      ...base,
      id: 'audit-code-fix-rate',
      value: outcomes.codeFix.rate,
      unit: 'ratio',
      status:
        outcomes.codeFix.rate === null
          ? 'na'
          : outcomes.codeFix.rate >= 0.5
            ? 'ok'
            : 'warning',
      thresholds: { warning: 0.5, comparator: 'lt' },
      coverage: {
        evaluated: outcomes.codeFix.rate === null ? 0 : outcomes.codeFix.resolved + outcomes.codeFix.stillOpen,
        total: outcomes.codeFix.rate === null ? 0 : outcomes.codeFix.resolved + outcomes.codeFix.stillOpen,
        degradedReasons: outcomes.codeFix.rate === null ? [outcomes.codeFix.reasonCode ?? 'insufficient-audit-history'] : [],
      },
      evidenceRefs: [outcomes.codeFix.previousCheckId, outcomes.codeFix.latestCheckId]
        .filter((id): id is string => Boolean(id))
        .map((id) => `audit-check:${id}`),
      reason:
        outcomes.codeFix.rate === null
          ? (outcomes.codeFix.reason ?? 'requires at least two full-scope audit checks')
          : `resolved ${outcomes.codeFix.resolved} / (resolved ${outcomes.codeFix.resolved} + still open ${outcomes.codeFix.stillOpen}); new ${outcomes.codeFix.newViolations}`,
    },
  ];
}
