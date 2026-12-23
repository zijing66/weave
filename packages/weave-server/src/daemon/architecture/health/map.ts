import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureModule } from '@weavecode/core';
import { buildDependencies } from '../composition.js';

export interface ArchitectureMapResponse {
  workspaceId: string;
  snapshotId: string | null;
  nodes: Array<{
    id: string;
    kind: 'module' | 'package' | 'external' | 'entry';
    name: string;
    path?: string;
    status?: string;
    metrics?: Record<string, number>;
    evidenceRefs?: string[];
  }>;
  edges: Array<{
    from: string;
    to: string;
    relation: string;
    count: number;
    confidence: number;
    resolutionStatus: string;
    evidenceRefs?: string[];
  }>;
  caps: { maxNodes: number; maxDepth: number; returnedNodes: number };
  truncated: boolean;
  warnings: string[];
}

export function buildArchitectureMap(
  db: DatabaseSync,
  snapshotId: string | null,
  modules: ArchitectureModule[],
  opts: { workspaceId: string; relations?: string; limit: number; depth: number },
): ArchitectureMapResponse {
  const maxNodes = Math.max(10, Math.min(opts.limit || 200, 500));
  const maxDepth = Math.max(1, Math.min(opts.depth || 2, 4));
  if (!snapshotId) {
    return {
      workspaceId: opts.workspaceId,
      snapshotId: null,
      nodes: [],
      edges: [],
      caps: { maxNodes, maxDepth, returnedNodes: 0 },
      truncated: false,
      warnings: ['index-not-ready'],
    };
  }
  const relations = opts.relations
    ? opts.relations.split(',').map((r) => r.trim()).filter(Boolean)
    : undefined;
  const warnings: string[] = [];
  const dep = buildDependencies(db, snapshotId, modules, {
    workspaceId: opts.workspaceId,
    groupBy: 'module',
    relation: relations && relations.length === 1 ? relations[0] : undefined,
    direction: 'both',
    depth: maxDepth,
  });
  let edges = dep.edges
    .filter((e) => !relations || relations.includes(e.relation))
    .map((e) => ({
      from: e.from,
      to: e.to,
      relation: e.relation,
      count: e.count,
      confidence: e.confidence,
      resolutionStatus: e.unresolved === 0 ? 'resolved' : e.resolved > 0 ? 'partially-resolved' : 'unresolved',
      evidenceRefs: e.evidenceRefs.slice(0, 5),
    }));
  const incidentEdges = new Map<string, typeof edges>();
  for (const e of edges) {
    for (const id of [e.from, e.to]) {
      const list = incidentEdges.get(id);
      if (list) list.push(e);
      else incidentEdges.set(id, [e]);
    }
  }
  const moduleById = new Map(modules.map((m) => [`module:${m.id}`, m]));
  let nodes = dep.nodes.map((n) => {
    const isExternal = n.id.startsWith('external:');
    const isModule = n.id.startsWith('module:');
    const module = isModule ? moduleById.get(n.id) ?? null : null;
    const evidenceRefs: string[] = [];
    for (const e of incidentEdges.get(n.id) ?? []) {
      for (const id of e.evidenceRefs) {
        if (evidenceRefs.length >= 10) break;
        if (!evidenceRefs.includes(id)) evidenceRefs.push(id);
      }
      if (evidenceRefs.length >= 10) break;
    }
    return {
      id: n.id,
      kind: isExternal ? ('external' as const) : isModule ? ('module' as const) : ('package' as const),
      name: n.name,
      ...(n.path ? { path: n.path } : {}),
      ...(module ? { status: module.status } : {}),
      evidenceRefs,
    };
  });
  let truncated = dep.truncated;
  if (nodes.length > maxNodes) {
    const keep = new Set(nodes.slice(0, maxNodes).map((n) => n.id));
    nodes = nodes.filter((n) => keep.has(n.id));
    edges = edges.filter((e) => keep.has(e.from) && keep.has(e.to));
    truncated = true;
  }
  if (truncated) warnings.push('truncated');
  return {
    workspaceId: opts.workspaceId,
    snapshotId,
    nodes,
    edges,
    caps: { maxNodes, maxDepth, returnedNodes: nodes.length },
    truncated,
    warnings,
  };
}
