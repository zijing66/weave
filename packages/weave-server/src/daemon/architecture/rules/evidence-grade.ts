import type { AnalysisLevel } from '@weavecode/core';

export const ANALYSIS_LEVEL_RANK: Record<AnalysisLevel, number> = {
  syntax: 0,
  'static-semantic': 1,
  'build-aware': 2,
  'runtime-evidence': 3,
};

export function evidenceLevelSufficient(have: AnalysisLevel | null | undefined, minimum: AnalysisLevel): boolean {
  if (!have) return false;
  return (ANALYSIS_LEVEL_RANK[have] ?? -1) >= ANALYSIS_LEVEL_RANK[minimum];
}

export function maxEvidenceLevel(levels: Array<AnalysisLevel | null | undefined>): AnalysisLevel | null {
  let best: AnalysisLevel | null = null;
  for (const level of levels) {
    if (!level) continue;
    if (best === null || ANALYSIS_LEVEL_RANK[level] > ANALYSIS_LEVEL_RANK[best]) best = level;
  }
  return best;
}
