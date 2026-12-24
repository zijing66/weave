import { coverageMetrics } from './coverage.js';
import { boundaryMetrics, cycleMetrics } from './structure.js';
import { apiMetrics, evolutionMetrics, externalMetrics, governanceMetrics } from './governance.js';
import type { HealthContext, HealthMetricResult } from './model.js';
import { createHealthContext } from './context.js';

export type { HealthMetricResult, HealthMetricStatus, HealthMetricFamily, HealthMetricThresholds } from './model.js';
export { createHealthContext } from './context.js';

export function evaluateHealthMetrics(ctx: HealthContext): HealthMetricResult[] {
  return [
    ...coverageMetrics(ctx),
    ...boundaryMetrics(ctx),
    ...cycleMetrics(ctx),
    ...governanceMetrics(ctx),
    ...evolutionMetrics(ctx),
    ...apiMetrics(ctx),
    ...externalMetrics(ctx),
  ];
}

export function buildHealthMetrics(
  db: Parameters<typeof createHealthContext>[0],
  snapshotId: string | null,
  knowledge: Parameters<typeof createHealthContext>[2],
  projectRoot?: string,
  opts?: Parameters<typeof createHealthContext>[4],
): HealthMetricResult[] {
  return evaluateHealthMetrics(createHealthContext(db, snapshotId, knowledge, projectRoot, opts));
}
