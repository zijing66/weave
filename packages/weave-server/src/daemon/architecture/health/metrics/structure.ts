import { crossModuleEdges, moduleOf, presentFilesOf, type CrossModuleEdge } from './context.js';
import {
  metricResult,
  statusForThresholds,
  thresholdsFor,
  type HealthContext,
  type HealthMetricResult,
  type HealthMetricThresholds,
} from './model.js';

const DEPENDENCY_RELATIONS = new Set(['imports', 'exports', 'loads-dynamically']);
const FIXED_VIOLATION_THRESHOLDS: HealthMetricThresholds = { warning: 0, error: 0, comparator: 'gt' };

function dependencyAdjacency(ctx: HealthContext): Map<string, string[]> {
  const adj = new Map<string, string[]>();
  for (const edge of ctx.edges) {
    if (edge.resolution_status !== 'resolved') continue;
    if (edge.origin === 'documentation') continue;
    if (!DEPENDENCY_RELATIONS.has(edge.relation)) continue;
    if (!edge.from_file || !edge.to_file || edge.from_file === edge.to_file) continue;
    const list = adj.get(edge.from_file);
    if (list) {
      if (!list.includes(edge.to_file)) list.push(edge.to_file);
    } else {
      adj.set(edge.from_file, [edge.to_file]);
    }
  }
  return adj;
}

function stronglyConnectedComponents(adj: Map<string, string[]>): string[][] {
  const nodes = new Set<string>();
  const reverse = new Map<string, string[]>();
  for (const [from, targets] of adj) {
    nodes.add(from);
    for (const to of targets) {
      nodes.add(to);
      const list = reverse.get(to);
      if (list) list.push(from);
      else reverse.set(to, [from]);
    }
  }
  const visited = new Set<string>();
  const order: string[] = [];
  for (const start of nodes) {
    if (visited.has(start)) continue;
    const stack: Array<{ node: string; index: number }> = [{ node: start, index: 0 }];
    visited.add(start);
    while (stack.length > 0) {
      const top = stack[stack.length - 1]!;
      const next = adj.get(top.node)?.[top.index];
      if (next === undefined) {
        order.push(top.node);
        stack.pop();
        continue;
      }
      top.index += 1;
      if (!visited.has(next)) {
        visited.add(next);
        stack.push({ node: next, index: 0 });
      }
    }
  }
  const assigned = new Set<string>();
  const components: string[][] = [];
  for (let i = order.length - 1; i >= 0; i -= 1) {
    const start = order[i]!;
    if (assigned.has(start)) continue;
    const component: string[] = [];
    const stack = [start];
    assigned.add(start);
    while (stack.length > 0) {
      const node = stack.pop()!;
      component.push(node);
      for (const prev of reverse.get(node) ?? []) {
        if (!assigned.has(prev)) {
          assigned.add(prev);
          stack.push(prev);
        }
      }
    }
    if (component.length > 1) components.push(component.sort());
  }
  return components.sort((a, b) => b.length - a.length || a[0]!.localeCompare(b[0]!));
}

function edgeLabel(edge: CrossModuleEdge): string {
  return edge.evidenceId ?? `${edge.fromFile} -> ${edge.toFile}`;
}

export function boundaryMetrics(ctx: HealthContext): HealthMetricResult[] {
  const family = 'boundary' as const;
  if (!ctx.snapshotId) {
    const reason = 'no active snapshot';
    return [
      metricResult({ id: 'forbidden-dependency', family, value: null, status: 'na', sources: ['modules', 'graph'], reason }),
      metricResult({ id: 'contract-violation', family, value: null, status: 'na', sources: ['contracts', 'graph'], reason }),
      metricResult({ id: 'allowed-boundary-violation', family, value: null, status: 'na', sources: ['contracts', 'graph'], reason }),
      metricResult({ id: 'module-coupling', family, value: null, status: 'na', sources: ['modules', 'graph'], reason }),
      metricResult({ id: 'unmodeled-files-ratio', family, value: null, status: 'na', sources: ['modules', 'snapshot'], reason }),
    ];
  }
  const edges = crossModuleEdges(ctx);
  const modules = ctx.knowledge.modules;
  const forbiddenModuleHits = edges.filter((edge) =>
    edge.fromModule.forbiddenDependencies.includes(edge.toModule.id),
  );

  const dependencyContracts = ctx.knowledge.contracts.filter(
    (contract) =>
      contract.spec.kind === 'forbidden-dependencies' || contract.spec.kind === 'allowed-dependencies',
  );
  const contractHits: CrossModuleEdge[] = [];
  const allowedHits: CrossModuleEdge[] = [];
  let forbiddenContractHits = 0;
  for (const contract of dependencyContracts) {
    const spec = contract.spec;
    if (spec.kind !== 'forbidden-dependencies' && spec.kind !== 'allowed-dependencies') continue;
    const targets = Array.isArray(spec.to) ? spec.to : [];
    for (const edge of edges) {
      if (edge.fromModule.id !== spec.from) continue;
      const violates =
        spec.kind === 'forbidden-dependencies'
          ? targets.includes(edge.toModule.id) || targets.includes(edge.toRef ?? '')
          : !targets.includes(edge.toModule.id);
      if (!violates) continue;
      contractHits.push(edge);
      if (spec.kind === 'forbidden-dependencies') forbiddenContractHits += 1;
      else allowedHits.push(edge);
    }
  }

  const couplingByModule = new Map<string, CrossModuleEdge[]>();
  for (const edge of edges) {
    const list = couplingByModule.get(edge.fromModule.id);
    if (list) list.push(edge);
    else couplingByModule.set(edge.fromModule.id, [edge]);
  }
  let topModule: string | null = null;
  for (const id of couplingByModule.keys()) {
    if (topModule === null || (couplingByModule.get(id)?.length ?? 0) > (couplingByModule.get(topModule)?.length ?? 0)) {
      topModule = id;
    }
  }
  const maxCoupling = topModule ? couplingByModule.get(topModule)?.length ?? 0 : 0;
  const couplingThresholds = thresholdsFor(ctx, 'module-coupling');

  const presentFiles = presentFilesOf(ctx.db, ctx.snapshotId);
  const unmodeledFiles = presentFiles.filter((file) => !moduleOf(ctx, file));
  const unmodeledRatio = presentFiles.length > 0 ? Number((unmodeledFiles.length / presentFiles.length).toFixed(4)) : null;
  const unmodeledThresholds = thresholdsFor(ctx, 'unmodeled-files-ratio');

  const dependencyContractReason =
    dependencyContracts.length === 0
      ? 'no approved dependency contracts'
      : `forbidden: ${forbiddenContractHits}, allowed: ${allowedHits.length}`;

  return [
    metricResult({
      id: 'forbidden-dependency',
      family,
      value: modules.length === 0 ? null : forbiddenModuleHits.length,
      unit: 'edges',
      status: modules.length === 0 ? 'na' : forbiddenModuleHits.length > 0 ? 'error' : 'ok',
      thresholds: FIXED_VIOLATION_THRESHOLDS,
      evaluated: modules.length,
      total: modules.length,
      degradedReasons: modules.length === 0 ? ['no-approved-modules'] : [],
      sources: ['modules', 'graph'],
      reason:
        modules.length === 0
          ? 'no approved modules to enforce forbiddenDependencies'
          : `${forbiddenModuleHits.length} resolved cross-module edges hit module forbiddenDependencies`,
      evidenceRefs: forbiddenModuleHits.map(edgeLabel),
    }),
    metricResult({
      id: 'contract-violation',
      family,
      value: dependencyContracts.length === 0 ? null : contractHits.length,
      unit: 'violations',
      status: dependencyContracts.length === 0 ? 'na' : contractHits.length > 0 ? 'error' : 'ok',
      thresholds: FIXED_VIOLATION_THRESHOLDS,
      evaluated: dependencyContracts.length,
      total: dependencyContracts.length,
      degradedReasons: dependencyContracts.length === 0 ? ['no-approved-dependency-contracts'] : [],
      sources: ['contracts', 'graph'],
      reason: dependencyContractReason,
      evidenceRefs: contractHits.map(edgeLabel),
    }),
    metricResult({
      id: 'allowed-boundary-violation',
      family,
      value:
        dependencyContracts.filter((contract) => contract.spec.kind === 'allowed-dependencies').length === 0
          ? null
          : allowedHits.length,
      unit: 'violations',
      status:
        dependencyContracts.filter((contract) => contract.spec.kind === 'allowed-dependencies').length === 0
          ? 'na'
          : allowedHits.length > 0
            ? 'error'
            : 'ok',
      thresholds: FIXED_VIOLATION_THRESHOLDS,
      evaluated: edges.length,
      total: edges.length,
      degradedReasons: allowedHits.length > 0 ? ['allowed-boundary-violations'] : [],
      sources: ['contracts', 'graph'],
      reason:
        dependencyContracts.filter((contract) => contract.spec.kind === 'allowed-dependencies').length === 0
          ? 'no approved allowed-dependencies contracts'
          : `${allowedHits.length} resolved edges cross outside allowed-dependencies`,
      evidenceRefs: allowedHits.map(edgeLabel),
    }),
    metricResult({
      id: 'module-coupling',
      family,
      value: modules.length === 0 ? null : maxCoupling,
      unit: 'cross-module edges',
      status: modules.length === 0 ? 'na' : statusForThresholds(maxCoupling, couplingThresholds),
      thresholds: couplingThresholds,
      evaluated: edges.length,
      total: edges.length,
      degradedReasons: modules.length === 0 ? ['no-approved-modules'] : [],
      sources: ['modules', 'graph'],
      reason:
        modules.length === 0
          ? 'no approved modules'
          : `max outgoing cross-module edges${topModule ? ` (${topModule})` : ''}`,
      evidenceRefs: topModule ? (couplingByModule.get(topModule) ?? []).map(edgeLabel) : [],
    }),
    metricResult({
      id: 'unmodeled-files-ratio',
      family,
      value: modules.length === 0 ? null : unmodeledRatio,
      unit: 'ratio',
      status:
        modules.length === 0 || unmodeledRatio === null
          ? 'na'
          : statusForThresholds(unmodeledRatio, unmodeledThresholds),
      thresholds: unmodeledThresholds,
      evaluated: presentFiles.length,
      total: presentFiles.length,
      degradedReasons:
        unmodeledFiles.length > 0 ? [`unmodeled-files:${unmodeledFiles.length}`] : [],
      sources: ['modules', 'snapshot'],
      reason:
        modules.length === 0
          ? 'no approved modules'
          : `${unmodeledFiles.length}/${presentFiles.length} present files are not covered by an approved module`,
      evidenceRefs: unmodeledFiles.slice(0, 20),
    }),
  ];
}

export function cycleMetrics(ctx: HealthContext): HealthMetricResult[] {
  const family = 'cycle' as const;
  if (!ctx.snapshotId) {
    return [
      metricResult({
        id: 'circular-dependency',
        family,
        value: null,
        status: 'na',
        sources: ['graph'],
        reason: 'no active snapshot',
      }),
    ];
  }
  const adjacency = dependencyAdjacency(ctx);
  const components = stronglyConnectedComponents(adjacency);
  const edgeCount = [...adjacency.values()].reduce((sum, list) => sum + list.length, 0);
  return [
    metricResult({
      id: 'circular-dependency',
      family,
      value: components.length,
      unit: 'components',
      status: components.length > 0 ? 'warning' : 'ok',
      evaluated: edgeCount,
      total: edgeCount,
      degradedReasons: components.length > 0 ? [`cyclic-components:${components.length}`] : [],
      sources: ['graph'],
      reason:
        edgeCount === 0
          ? 'no resolved dependency edges'
          : 'strongly connected components over resolved dependency edges (imports/exports/loads-dynamically; documentation excluded)',
      evidenceRefs: components.slice(0, 10).map((component) => component.join(' <-> ')),
    }),
  ];
}
