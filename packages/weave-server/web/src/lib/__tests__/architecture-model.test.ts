import { describe, expect, it } from 'vitest';
import {
  compositionNodeIdToMap,
  coveragePercent,
  dependencyMatrixData,
  flattenComposition,
  formatMetricValue,
  mapNodeIdToComposition,
  toChartNodes,
} from '@/components/architecture/architecture-model';
import { applyGraphPatchToPages } from '@/components/architecture/map/graph/graph-model';
import type { ArchitectureCompositionNode, ArchitectureDependenciesResponse, ArchitectureGraphBootstrapResponse, ArchitectureGraphPatchResponse } from '@/lib/api';

const root: ArchitectureCompositionNode = {
  id: 'project',
  name: 'demo',
  path: '',
  kind: 'project',
  value: 10,
  colorValue: null,
  colorLabel: null,
  children: [
    {
      id: 'pkg:packages/a',
      name: 'a',
      path: 'packages/a',
      kind: 'package',
      value: 5,
      colorValue: null,
      colorLabel: null,
      children: [
        { id: 'file:packages/a/x.ts', name: 'x.ts', path: 'packages/a/x.ts', kind: 'file', value: 5, colorValue: null, colorLabel: 'approved' },
      ],
    },
  ],
};

describe('architecture model', () => {
  it('flattens and filters composition tree', () => {
    expect(flattenComposition(root).length).toBe(3);
    expect(flattenComposition(root, 'x.ts').map((n) => n.id)).toEqual(['file:packages/a/x.ts']);
    expect(flattenComposition(null)).toEqual([]);
  });

  it('maps tree to chart data with knowledge colors and search filter', () => {
    const nodes = toChartNodes(root, 'knowledge');
    expect(nodes[0]?.children?.[0]?.itemStyle?.color).toBe('#22c55e');
    const filtered = toChartNodes(root, 'knowledge', 'x.ts');
    expect(JSON.stringify(filtered)).toContain('x.ts');
    expect(JSON.stringify(toChartNodes(root, 'complexity'))).not.toContain('itemStyle');
  });

  it('aggregates dependency matrix and supports search', () => {
    const deps: ArchitectureDependenciesResponse = {
      workspaceId: 'baseline',
      snapshotId: 's',
      groupBy: 'package',
      nodes: [
        { id: 'package:a', name: 'a', kind: 'package' },
        { id: 'package:b', name: 'b', kind: 'package' },
      ],
      edges: [
        { from: 'package:a', to: 'package:b', relation: 'imports', count: 2, resolved: 2, unresolved: 0, confidence: 1 },
        { from: 'package:b', to: 'package:a', relation: 'imports', count: 1, resolved: 1, unresolved: 0, confidence: 1 },
      ],
      matrix: [
        { from: 'package:a', to: 'package:b', count: 2, byRelation: { imports: 2 }, bidirectional: true },
        { from: 'package:b', to: 'package:a', count: 1, byRelation: { imports: 1 }, bidirectional: true },
      ],
      truncated: false,
    };
    const m = dependencyMatrixData(deps);
    expect(m.rows.map((r) => r.name)).toEqual(['a', 'b']);
    expect(m.cells.every((c) => c.bidirectional)).toBe(true);
    expect(dependencyMatrixData(deps, 'a').rows.map((r) => r.name)).toEqual(['a']);
  });

  it('formats metrics and coverage honesty', () => {
    expect(formatMetricValue(1500)).toBe('1,500');
    expect(formatMetricValue(2_200_000)).toBe('2,200,000');
    expect(formatMetricValue(null)).toBe('N/A');
    expect(coveragePercent([{ language: 'typescript', status: 'available' }, { language: 'javascript', status: 'missing' }])).toBe('50%');
    expect(coveragePercent([])).toBeNull();
  });

  it('maps selection ids between Composition and Map views', () => {
    expect(compositionNodeIdToMap('mod:mod:a')).toBe('module:mod:a');
    expect(compositionNodeIdToMap('pkg:src')).toBe('unmapped:src');
    expect(mapNodeIdToComposition('module:mod:a')).toBe('mod:mod:a');
    expect(mapNodeIdToComposition('unmapped:src')).toBe('pkg:src');
    expect(mapNodeIdToComposition('external:left-pad')).toBe('external:left-pad');
  });

  it('applies graph patch pages and leaves resetRequired pages unchanged', () => {
    const page: ArchitectureGraphBootstrapResponse = {
      workspaceId: 'baseline',
      snapshotId: 's1',
      projectionId: 'p1',
      nodes: [
        { id: 'module:a', kind: 'module', name: 'A', evidenceRefs: [] },
        { id: 'module:b', kind: 'module', name: 'B', evidenceRefs: [] },
      ],
      edges: [
        { id: 'e1', from: 'module:a', to: 'module:b', relation: 'imports', count: 1, confidence: 1, resolutionStatus: 'resolved', evidenceRefs: [] },
      ],
      nextCursor: null,
      hasMore: false,
      truncated: false,
      caps: { maxLimit: 500, returnedNodes: 2, returnedEdges: 1 },
      warnings: [],
    };
    const patch: ArchitectureGraphPatchResponse = {
      workspaceId: 'baseline',
      baseProjectionId: 'p1',
      targetProjectionId: 'p2',
      baseSnapshotId: 's1',
      targetSnapshotId: 's2',
      baseSequence: 1,
      sequence: 2,
      resetRequired: false,
      operations: {
        upsertNodes: [{ id: 'external:react', kind: 'external', name: 'react', evidenceRefs: [] }],
        removeNodeIds: ['module:b'],
        upsertEdges: [
          { id: 'e2', from: 'module:a', to: 'external:react', relation: 'imports', count: 1, confidence: 1, resolutionStatus: 'resolved', evidenceRefs: [] },
        ],
        removeEdgeIds: ['e1'],
      },
      truncated: false,
    };
    const patched = applyGraphPatchToPages([page], patch);
    expect(patched[0]).toMatchObject({ projectionId: 'p2', snapshotId: 's2' });
    expect(patched[0]!.nodes.map((n) => n.id).sort()).toEqual(['external:react', 'module:a']);
    expect(patched[0]!.edges.map((e) => e.id)).toEqual(['e2']);
    const reset = applyGraphPatchToPages([page], { ...patch, resetRequired: true });
    expect(reset).toEqual([page]);
  });
});
