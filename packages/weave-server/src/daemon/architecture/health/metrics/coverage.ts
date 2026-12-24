import {
  metricResult,
  statusForThresholds,
  thresholdsFor,
  type HealthContext,
  type HealthMetricResult,
} from './model.js';

function unresolvedEvidence(ctx: HealthContext, limit = 20): string[] {
  return ctx.edges
    .filter((edge) => edge.resolution_status !== 'resolved')
    .slice(0, limit)
    .map((edge) => `${edge.from_file ?? '?'} -> ${edge.to_file ?? edge.to_ref ?? '?'} (${edge.relation})`);
}

export function coverageMetrics(ctx: HealthContext): HealthMetricResult[] {
  const family = 'coverage' as const;
  if (!ctx.snapshotId) {
    const reason = 'no active snapshot';
    return [
      metricResult({ id: 'resolution-coverage', family, value: null, status: 'na', sources: ['graph'], reason }),
      metricResult({ id: 'unresolved-edge-ratio', family, value: null, status: 'na', sources: ['graph'], reason }),
      metricResult({ id: 'parse-failure-rate', family, value: null, status: 'na', sources: ['snapshot'], reason }),
      metricResult({ id: 'semantic-analysis-coverage', family, value: null, status: 'na', sources: ['graph'], reason }),
      metricResult({ id: 'fact-coverage', family, value: null, status: 'na', sources: ['snapshot'], reason }),
    ];
  }
  const totalEdges = ctx.edges.length;
  const resolvedEdges = ctx.edges.filter((edge) => edge.resolution_status === 'resolved').length;
  const unresolvedEdges = totalEdges - resolvedEdges;
  const unresolvedRefs = unresolvedEvidence(ctx);

  const resolutionThresholds = thresholdsFor(ctx, 'resolution-coverage');
  const resolutionRatio = totalEdges > 0 ? Number((resolvedEdges / totalEdges).toFixed(4)) : null;

  const unresolvedThresholds = thresholdsFor(ctx, 'unresolved-edge-ratio');
  const unresolvedRatio = totalEdges > 0 ? Number((unresolvedEdges / totalEdges).toFixed(4)) : null;

  const parseThresholds = thresholdsFor(ctx, 'parse-failure-rate');
  const filesIndexed = ctx.snapshotStats.filesIndexed ?? ctx.presentFileCount;
  const filesFailed = ctx.snapshotStats.filesFailed ?? 0;
  const parseRatio = filesIndexed > 0 ? Number((filesFailed / filesIndexed).toFixed(4)) : null;
  const degraded: string[] = [];
  if ((ctx.snapshotStats.filesSkipped ?? 0) > 0) degraded.push(`files-skipped:${ctx.snapshotStats.filesSkipped}`);
  if ((ctx.snapshotStats.filesFailed ?? 0) > 0) degraded.push(`parse-failed-file:${ctx.snapshotStats.filesFailed}`);

  const symbolRow = ctx.db
    .prepare(
      `SELECT COUNT(*) AS total,
              SUM(CASE WHEN analysis_level <> 'syntax' THEN 1 ELSE 0 END) AS semantic
       FROM symbols WHERE snapshot_id = ?`,
    )
    .get(ctx.snapshotId) as { total?: number; semantic?: number } | undefined;
  const totalSymbols = Number(symbolRow?.total ?? 0);
  const semanticSymbols = Number(symbolRow?.semantic ?? 0);
  const semanticRatio = totalSymbols > 0 ? Number((semanticSymbols / totalSymbols).toFixed(4)) : null;
  const semanticThresholds = thresholdsFor(ctx, 'semantic-analysis-coverage');

  const factRow = ctx.db
    .prepare(
      `SELECT COUNT(*) AS total,
              (SELECT COUNT(DISTINCT sf.file_path)
               FROM snapshot_files sf
               JOIN symbols s ON s.snapshot_id = sf.snapshot_id AND s.file_path = sf.file_path AND s.kind = 'module'
               WHERE sf.snapshot_id = ? AND sf.file_status = 'present') AS covered
       FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'`,
    )
    .get(ctx.snapshotId, ctx.snapshotId) as { total?: number; covered?: number } | undefined;
  const presentFiles = Number(factRow?.total ?? ctx.presentFileCount);
  const coveredFiles = Number(factRow?.covered ?? 0);
  const factRatio = presentFiles > 0 ? Number((coveredFiles / presentFiles).toFixed(4)) : null;
  const factThresholds = thresholdsFor(ctx, 'fact-coverage');

  const factStatus =
    factRatio === null
      ? 'na'
      : factRatio >= (factThresholds?.warning ?? 0.9)
        ? 'ok'
        : 'partial';
  const semanticStatus =
    semanticRatio === null
      ? 'na'
      : semanticRatio >= (semanticThresholds?.warning ?? 0.8)
        ? 'ok'
        : 'partial';

  return [
    metricResult({
      id: 'resolution-coverage',
      family,
      value: resolutionRatio,
      unit: 'ratio',
      status: resolutionRatio === null ? 'na' : statusForThresholds(resolutionRatio, resolutionThresholds),
      thresholds: resolutionThresholds,
      evaluated: totalEdges,
      total: totalEdges,
      degradedReasons: unresolvedEdges > 0 ? [`unresolved-edges:${unresolvedEdges}`] : [],
      sources: ['graph'],
      reason:
        totalEdges === 0
          ? 'no edges to resolve'
          : `${resolvedEdges}/${totalEdges} edges resolved`,
      evidenceRefs: unresolvedRefs.slice(0, 10),
    }),
    metricResult({
      id: 'unresolved-edge-ratio',
      family,
      value: unresolvedRatio,
      unit: 'ratio',
      status: unresolvedRatio === null ? 'na' : statusForThresholds(unresolvedRatio, unresolvedThresholds),
      thresholds: unresolvedThresholds,
      evaluated: totalEdges,
      total: totalEdges,
      degradedReasons: unresolvedEdges > 0 ? [`unresolved-edges:${unresolvedEdges}`] : [],
      sources: ['graph'],
      reason:
        totalEdges === 0
          ? 'no edges'
          : `${unresolvedEdges}/${totalEdges} edges unresolved (proxy for analysis completeness)`,
      proxy: true,
      evidenceRefs: unresolvedRefs,
    }),
    metricResult({
      id: 'parse-failure-rate',
      family,
      value: parseRatio,
      unit: 'ratio',
      status: parseRatio === null ? 'na' : statusForThresholds(parseRatio, parseThresholds),
      thresholds: parseThresholds,
      evaluated: filesIndexed,
      total: filesIndexed,
      degradedReasons: degraded,
      sources: ['snapshot'],
      reason:
        parseRatio === null
          ? 'no indexed files'
          : `${filesFailed}/${filesIndexed} indexed files failed to parse`,
    }),
    metricResult({
      id: 'semantic-analysis-coverage',
      family,
      value: semanticRatio,
      unit: 'ratio',
      status: semanticStatus,
      thresholds: semanticThresholds,
      evaluated: totalSymbols,
      total: totalSymbols,
      degradedReasons: semanticRatio !== null && semanticRatio < 1 ? ['syntax-only-symbols-present'] : [],
      sources: ['graph'],
      reason:
        semanticRatio === null
          ? 'no symbols'
          : `${semanticSymbols}/${totalSymbols} symbols from non-syntax analysis levels`,
    }),
    metricResult({
      id: 'fact-coverage',
      family,
      value: factRatio,
      unit: 'ratio',
      status: factStatus,
      thresholds: factThresholds,
      evaluated: presentFiles,
      total: presentFiles,
      degradedReasons: presentFiles > coveredFiles ? [`files-without-module-symbol:${presentFiles - coveredFiles}`] : [],
      sources: ['snapshot', 'graph'],
      reason:
        factRatio === null
          ? 'no present files'
          : `${coveredFiles}/${presentFiles} present files have a module symbol`,
    }),
  ];
}
