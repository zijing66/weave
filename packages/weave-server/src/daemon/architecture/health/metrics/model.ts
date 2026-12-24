import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureContract, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
import type { CheckResponse } from '../../rules/engine.js';

export const HEALTH_METRIC_FAMILIES = [
  'coverage',
  'boundary',
  'cycle',
  'governance',
  'evolution',
  'api',
  'external',
] as const;
export type HealthMetricFamily = (typeof HEALTH_METRIC_FAMILIES)[number];
export type HealthMetricStatus = 'ok' | 'warning' | 'error' | 'partial' | 'na';

export interface HealthMetricThresholds {
  warning?: number;
  error?: number;
  comparator?: 'gt' | 'gte' | 'lt' | 'lte';
}

export interface HealthMetricCoverage {
  evaluated: number;
  total: number;
  ratio?: number;
  degradedReasons: string[];
}

export interface HealthMetricBasis {
  sources: string[];
  proxy?: boolean;
}

export interface HealthMetricResult {
  id: string;
  family: HealthMetricFamily;
  formulaVersion: string;
  value: number | null;
  unit?: string;
  status: HealthMetricStatus;
  thresholds?: HealthMetricThresholds;
  coverage: HealthMetricCoverage;
  basis: HealthMetricBasis;
  reason?: string;
  evidenceRefs: string[];
}

export interface HealthEdgeFact {
  from_file: string | null;
  to_file: string | null;
  to_ref: string | null;
  relation: string;
  resolution_status: string;
  origin: string | null;
  evidence_id: string | null;
}

export interface HealthSnapshotStats {
  filesDiscovered?: number;
  filesIndexed?: number;
  filesParsed?: number;
  filesFailed?: number;
  filesSkipped?: number;
  filesReused?: number;
}

export interface HealthContext {
  db: DatabaseSync;
  snapshotId: string | null;
  workspaceId: string | null;
  projectRoot?: string;
  knowledge: {
    modules: ArchitectureModule[];
    rules: ArchitectureRule[];
    contracts: ArchitectureContract[];
  };
  ruleCheck?: CheckResponse | null;
  thresholds: Record<string, HealthMetricThresholds>;
  edges: HealthEdgeFact[];
  presentFileCount: number;
  snapshotStats: HealthSnapshotStats;
  previousSnapshotId: string | null;
}

export const HEALTH_FORMULA_VERSION = 'wai-health-v2';

export const DEFAULT_HEALTH_THRESHOLDS: Record<string, HealthMetricThresholds> = {
  'resolution-coverage': { warning: 0.7, error: 0.4, comparator: 'lt' },
  'parse-failure-rate': { warning: 0.01, error: 0.1, comparator: 'gt' },
  'semantic-analysis-coverage': { warning: 0.8, comparator: 'lt' },
  'unresolved-edge-ratio': { warning: 0.5, comparator: 'gt' },
  'fact-coverage': { warning: 0.9, comparator: 'lt' },
  'module-coupling': { warning: 20, comparator: 'gt' },
  'unmodeled-files-ratio': { warning: 0.2, error: 0.5, comparator: 'gt' },
  'knowledge-coverage': { warning: 0.6, comparator: 'lt' },
  'architecture-drift': { warning: 0.1, error: 0.3, comparator: 'gt' },
};

export function thresholdsFor(
  ctx: HealthContext,
  id: string,
): HealthMetricThresholds | undefined {
  return ctx.thresholds[id] ?? DEFAULT_HEALTH_THRESHOLDS[id];
}

export function statusForThresholds(
  value: number | null,
  thresholds?: HealthMetricThresholds,
): HealthMetricStatus {
  if (value === null) return 'na';
  if (!thresholds || (thresholds.warning === undefined && thresholds.error === undefined)) return 'ok';
  const cmp = thresholds.comparator ?? 'gt';
  const hit = (limit: number | undefined): boolean => {
    if (limit === undefined) return false;
    if (cmp === 'gt') return value > limit;
    if (cmp === 'gte') return value >= limit;
    if (cmp === 'lt') return value < limit;
    return value <= limit;
  };
  if (hit(thresholds.error)) return 'error';
  if (hit(thresholds.warning)) return 'warning';
  return 'ok';
}

export function metricResult(input: {
  id: string;
  family: HealthMetricFamily;
  value: number | null;
  unit?: string;
  status: HealthMetricStatus;
  thresholds?: HealthMetricThresholds;
  evaluated?: number;
  total?: number;
  degradedReasons?: string[];
  sources: string[];
  proxy?: boolean;
  reason?: string;
  evidenceRefs?: string[];
}): HealthMetricResult {
  const evaluated = input.evaluated ?? 0;
  const total = input.total ?? evaluated;
  const ratio = total > 0 ? Number((evaluated / total).toFixed(4)) : undefined;
  return {
    id: input.id,
    family: input.family,
    formulaVersion: HEALTH_FORMULA_VERSION,
    value: input.value,
    ...(input.unit ? { unit: input.unit } : {}),
    status: input.status,
    ...(input.thresholds ? { thresholds: input.thresholds } : {}),
    coverage: {
      evaluated,
      total,
      ...(ratio !== undefined ? { ratio } : {}),
      degradedReasons: input.degradedReasons ?? [],
    },
    basis: {
      sources: input.sources,
      ...(input.proxy ? { proxy: true } : {}),
    },
    ...(input.reason ? { reason: input.reason } : {}),
    evidenceRefs: (input.evidenceRefs ?? []).slice(0, 50),
  };
}
