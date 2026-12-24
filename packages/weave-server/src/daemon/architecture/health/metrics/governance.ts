import { checkDocRef } from '../../knowledge/doc-refs.js';
import { loadSnapshotEdges, crossModuleEdges, moduleOf, presentFilesOf } from './context.js';
import {
  metricResult,
  statusForThresholds,
  thresholdsFor,
  type HealthContext,
  type HealthMetricResult,
  type HealthMetricThresholds,
} from './model.js';

const FIXED_VIOLATION_THRESHOLDS: HealthMetricThresholds = { warning: 0, error: 0, comparator: 'gt' };

function knowledgeStaleness(ctx: HealthContext): {
  value: number;
  evidenceRefs: string[];
  status: 'ok' | 'warning';
  reason: string;
  checked: number;
} {
  const staleItems = new Set<string>();
  const failedRefs: string[] = [];
  let checked = 0;
  if (ctx.projectRoot) {
    const items = [
      ...ctx.knowledge.modules.map((item) => ({ id: item.id, docRefs: item.docRefs })),
      ...ctx.knowledge.rules.map((item) => ({ id: item.id, docRefs: item.docRefs })),
      ...ctx.knowledge.contracts.map((item) => ({ id: item.id, docRefs: item.docRefs })),
    ];
    for (const item of items) {
      for (const docRef of item.docRefs) {
        checked += 1;
        const result = checkDocRef(ctx.projectRoot, docRef);
        if (!result.ok) {
          staleItems.add(item.id);
          failedRefs.push(`${item.id}:${docRef.file}#${docRef.section ?? docRef.line ?? ''}:${result.reason ?? 'invalid'}`);
        }
      }
    }
  }
  return {
    value: staleItems.size,
    evidenceRefs: failedRefs.slice(0, 50),
    status: staleItems.size > 0 ? 'warning' : 'ok',
    checked,
    reason:
      checked === 0
        ? 'no approved knowledge docRefs to validate'
        : staleItems.size > 0
          ? `${staleItems.size} approved knowledge items have unresolved docRefs (${checked} refs checked)`
          : `${checked} approved knowledge docRefs resolved`,
  };
}

function exportedSymbols(ctx: HealthContext, snapshotId: string): Map<string, string> {
  const rows = ctx.db
    .prepare(
      `SELECT file_path, name, qualified_name, kind, signature
       FROM symbols WHERE snapshot_id = ? AND exported = 1`,
    )
    .all(snapshotId) as Array<{
    file_path: string;
    name: string;
    qualified_name: string | null;
    kind: string;
    signature: string | null;
  }>;
  const map = new Map<string, string>();
  for (const row of rows) {
    const key = `${row.file_path}|${row.qualified_name ?? row.name}|${row.kind}`;
    map.set(key, row.signature ?? '');
  }
  return map;
}

export function governanceMetrics(ctx: HealthContext): HealthMetricResult[] {
  const family = 'governance' as const;
  const staleness = knowledgeStaleness(ctx);
  const deterministicRules = ctx.knowledge.rules.filter((rule) => rule.mode === 'deterministic');
  const presentFiles = presentFilesOf(ctx.db, ctx.snapshotId);
  const coveredFiles = presentFiles.filter((file) => moduleOf(ctx, file)).length;
  const coverageThresholds = thresholdsFor(ctx, 'knowledge-coverage');
  const coverageRatio =
    presentFiles.length > 0 ? Number((coveredFiles / presentFiles.length).toFixed(4)) : null;

  const stalenessMetric = metricResult({
    id: 'knowledge-staleness',
    family,
    value: staleness.value,
    unit: 'items',
    status: ctx.snapshotId ? staleness.status : 'na',
    evaluated: staleness.checked,
    total: staleness.checked,
    sources: ['knowledge'],
    reason: ctx.snapshotId ? staleness.reason : 'no active snapshot',
    evidenceRefs: staleness.evidenceRefs,
  });
  const storageSnapshotId = ctx.snapshotId;
  if (!storageSnapshotId) {
    return [
      stalenessMetric,
      metricResult({
        id: 'knowledge-coverage',
        family,
        value: null,
        status: 'na',
        sources: ['modules', 'snapshot'],
        reason: 'no active snapshot',
      }),
      metricResult({
        id: 'rule-violation',
        family,
        value: null,
        status: 'na',
        sources: ['rules', 'graph'],
        reason: 'no active snapshot',
      }),
    ];
  }

  const knowledgeCoverage = metricResult({
    id: 'knowledge-coverage',
    family,
    value: ctx.knowledge.modules.length === 0 ? null : coverageRatio,
    unit: 'ratio',
    status:
      ctx.knowledge.modules.length === 0 || coverageRatio === null
        ? 'na'
        : statusForThresholds(coverageRatio, coverageThresholds),
    thresholds: coverageThresholds,
    evaluated: presentFiles.length,
    total: presentFiles.length,
    degradedReasons:
      presentFiles.length > coveredFiles ? [`files-outside-approved-modules:${presentFiles.length - coveredFiles}`] : [],
    sources: ['modules', 'snapshot'],
    reason:
      ctx.knowledge.modules.length === 0
        ? 'no approved modules'
        : `${coveredFiles}/${presentFiles.length} present files mapped to approved modules`,
    evidenceRefs: presentFiles.filter((file) => !moduleOf(ctx, file)).slice(0, 20),
  });

  let ruleViolation: HealthMetricResult;
  if (deterministicRules.length === 0) {
    ruleViolation = metricResult({
      id: 'rule-violation',
      family,
      value: null,
      status: 'na',
      evaluated: 0,
      total: 0,
      sources: ['rules', 'graph'],
      reason: 'no approved deterministic rules',
    });
  } else if (!ctx.ruleCheck) {
    ruleViolation = metricResult({
      id: 'rule-violation',
      family,
      value: null,
      status: 'na',
      evaluated: 0,
      total: deterministicRules.length,
      sources: ['rules', 'graph'],
      reason: 'rule check not evaluated',
    });
  } else {
    const check = ctx.ruleCheck;
    const critical = check.violations.filter((violation) => violation.severity === 'critical').length;
    ruleViolation = metricResult({
      id: 'rule-violation',
      family,
      value: check.violations.length,
      unit: 'violations',
      status: check.violations.length === 0 ? 'ok' : critical > 0 ? 'error' : 'warning',
      thresholds: FIXED_VIOLATION_THRESHOLDS,
      evaluated: check.evaluatedRuleIds.length,
      total: deterministicRules.length,
      degradedReasons:
        check.insufficientEvidence.length > 0 ? [`insufficient-evidence:${check.insufficientEvidence.length}`] : [],
      sources: ['rules', 'graph'],
      reason: `${check.violations.length} violations (critical: ${critical}, observations: ${check.observations.length}, insufficient: ${check.insufficientEvidence.length}, suppressed: ${check.suppressedByException.length})`,
      evidenceRefs: check.violations.slice(0, 20).map((violation) => `${violation.ruleId}:${violation.subjectRef}`),
    });
  }

  return [stalenessMetric, knowledgeCoverage, ruleViolation];
}

export function evolutionMetrics(ctx: HealthContext): HealthMetricResult[] {
  const family = 'evolution' as const;
  if (!ctx.snapshotId) {
    return [
      metricResult({
        id: 'architecture-drift',
        family,
        value: null,
        status: 'na',
        sources: ['snapshots', 'modules', 'graph'],
        reason: 'no active snapshot',
      }),
    ];
  }
  if (!ctx.previousSnapshotId) {
    return [
      metricResult({
        id: 'architecture-drift',
        family,
        value: null,
        status: 'na',
        sources: ['snapshots', 'modules', 'graph'],
        reason: 'no previous snapshot baseline',
      }),
    ];
  }
  const currentPairs = new Set(
    crossModuleEdges(ctx).map((edge) => `${edge.fromFile}->${edge.toFile}`),
  );
  const previousPairs = new Set(
    crossModuleEdges(ctx, loadSnapshotEdges(ctx.db, ctx.previousSnapshotId)).map(
      (edge) => `${edge.fromFile}->${edge.toFile}`,
    ),
  );
  const added = [...currentPairs].filter((pair) => !previousPairs.has(pair));
  const removed = [...previousPairs].filter((pair) => !currentPairs.has(pair));
  const ratio =
    previousPairs.size > 0
      ? Number((added.length / previousPairs.size).toFixed(4))
      : currentPairs.size > 0
        ? 1
        : 0;
  const thresholds = thresholdsFor(ctx, 'architecture-drift');
  return [
    metricResult({
      id: 'architecture-drift',
      family,
      value: ratio,
      unit: 'ratio',
      status: statusForThresholds(ratio, thresholds),
      thresholds,
      evaluated: previousPairs.size,
      total: previousPairs.size,
      degradedReasons: added.length > 0 ? [`new-cross-module-edges:${added.length}`] : [],
      sources: ['snapshots', 'modules', 'graph'],
      reason: `${added.length} new / ${removed.length} removed cross-module edges vs previous snapshot`,
      evidenceRefs: added.slice(0, 20),
    }),
  ];
}

export function apiMetrics(ctx: HealthContext): HealthMetricResult[] {
  const family = 'api' as const;
  if (!ctx.snapshotId) {
    return [
      metricResult({
        id: 'api-instability',
        family,
        value: null,
        status: 'na',
        sources: ['snapshots', 'graph'],
        reason: 'no active snapshot',
      }),
    ];
  }
  if (!ctx.previousSnapshotId) {
    return [
      metricResult({
        id: 'api-instability',
        family,
        value: null,
        status: 'na',
        sources: ['snapshots', 'graph'],
        reason: 'no previous snapshot baseline',
      }),
    ];
  }
  const current = exportedSymbols(ctx, ctx.snapshotId);
  const previous = exportedSymbols(ctx, ctx.previousSnapshotId);
  if (previous.size === 0) {
    return [
      metricResult({
        id: 'api-instability',
        family,
        value: null,
        status: 'na',
        sources: ['snapshots', 'graph'],
        reason: 'no exported symbols in baseline snapshot',
      }),
    ];
  }
  const breaking: string[] = [];
  for (const [key, signature] of previous) {
    if (!current.has(key) || current.get(key) !== signature) breaking.push(key);
  }
  return [
    metricResult({
      id: 'api-instability',
      family,
      value: breaking.length,
      unit: 'breaking changes',
      status: breaking.length > 0 ? 'warning' : 'ok',
      thresholds: FIXED_VIOLATION_THRESHOLDS,
      evaluated: previous.size,
      total: previous.size,
      degradedReasons: breaking.length > 0 ? [`breaking-exported-symbols:${breaking.length}`] : [],
      sources: ['snapshots', 'graph'],
      reason: `${breaking.length}/${previous.size} exported symbols removed or signature-changed vs previous snapshot`,
      evidenceRefs: breaking.slice(0, 20),
    }),
  ];
}

export function externalMetrics(ctx: HealthContext): HealthMetricResult[] {
  return [
    metricResult({
      id: 'test-health',
      family: 'external',
      value: null,
      status: 'na',
      sources: ['test-evidence'],
      reason: ctx.snapshotId ? 'test execution evidence not collected' : 'no active snapshot',
    }),
  ];
}
