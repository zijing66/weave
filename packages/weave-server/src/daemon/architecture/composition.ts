import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureModule } from '@weavecode/core';
import type { FreshnessReport } from './queries/freshness.js';
import {
  moduleForFile,
  packageGroup,
} from './graph-grouping.js';
import {
  ensureDependencyProjection,
  ensureFileMetricsProjection,
  aggregateDependencyRows,
  queryDependencyProjection,
  queryFileMetricsProjection,
  snapshotProjectionRef,
  type FileMetricRow,
} from './persistence/graph-projection.js';

export interface CompositionNode {
  id: string;
  name: string;
  path: string;
  kind: 'project' | 'package' | 'module' | 'directory' | 'file';
  value: number;
  colorValue: number | null;
  colorLabel: string | null;
  children?: CompositionNode[];
}

export interface CompositionResponse {
  workspaceId: string;
  snapshotId: string | null;
  indexed: boolean;
  areaMetric: string;
  colorMetric: string;
  root: CompositionNode | null;
  truncated: boolean;
  caps: { maxDepth: number; maxNodes: number; returnedNodes: number };
  freshness?: FreshnessReport;
}

export interface DependencyNode {
  id: string;
  name: string;
  kind: 'module' | 'package' | 'external' | 'unresolved' | 'doc' | 'symbol' | 'route';
  category?: 'source' | 'external-library' | 'unresolved-local' | 'unresolved-symbol' | 'documentation' | 'route';
  path?: string;
}

export interface DependencyEdge {
  from: string;
  to: string;
  relation: string;
  count: number;
  resolved: number;
  unresolved: number;
  confidence: number;
  evidenceRefs: string[];
}

export interface DependencyMatrixCell {
  from: string;
  to: string;
  count: number;
  byRelation: Record<string, number>;
  bidirectional: boolean;
}

export interface DependenciesResponse {
  workspaceId: string;
  snapshotId: string | null;
  groupBy: 'module' | 'package';
  nodes: DependencyNode[];
  edges: DependencyEdge[];
  matrix: DependencyMatrixCell[];
  truncated: boolean;
  hiddenExternalNodes?: number;
  hiddenExternalEdges?: number;
  hiddenUnresolvedNodes?: number;
  hiddenUnresolvedEdges?: number;
  freshness?: FreshnessReport;
}

function formatNodeValue(metric: string, file: { lines: number; symbols: number; deps: number }): number {
  if (metric === 'files') return 1;
  if (metric === 'symbols') return file.symbols;
  if (metric === 'dependencies') return file.deps;
  return file.lines;
}

function knowledgeScore(module: ArchitectureModule | null): { value: number | null; label: string | null } {
  if (!module) return { value: 0, label: 'unmodeled' };
  const statusScore: Record<string, number> = { approved: 1, proposed: 0.5, inferred: 0.25, observed: 0.25, deprecated: 0 };
  return { value: statusScore[module.status] ?? 0, label: module.status };
}

export function buildComposition(
  db: DatabaseSync,
  snapshotId: string | null,
  projectName: string,
  modules: ArchitectureModule[],
  opts: { workspaceId: string; area: string; color: string; depth: number; limit: number; readOnly?: boolean },
): CompositionResponse {
  const maxDepth = Math.max(1, Math.min(Math.trunc(opts.depth) || 5, 8));
  const maxNodes = Math.max(10, Math.min(Math.trunc(opts.limit) || 5000, 5000));
  if (!snapshotId) {
    return {
      workspaceId: opts.workspaceId,
      snapshotId: null,
      indexed: false,
      areaMetric: opts.area,
      colorMetric: opts.color,
      root: null,
      truncated: false,
      caps: { maxDepth, maxNodes, returnedNodes: 0 },
    };
  }
  const snapshotRef = snapshotProjectionRef(db, snapshotId);
  const files: FileMetricRow[] = snapshotRef
    ? queryFileMetricsProjection(db, ensureFileMetricsProjection(db, snapshotRef, opts.readOnly === true))
    : (db
        .prepare(
          `WITH symbol_counts AS (
             SELECT file_path, COUNT(*) AS n FROM symbols WHERE snapshot_id = ? GROUP BY file_path
           ),
           edge_counts AS (
             SELECT fs.file_path AS file_path, COUNT(*) AS n
             FROM edges e
             JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
             WHERE e.snapshot_id = ?
             GROUP BY fs.file_path
           )
           SELECT sf.file_path, COALESCE(sf.line_count, 0) AS lines, sf.size_bytes,
                  COALESCE(sc.n, 0) AS symbols, COALESCE(ec.n, 0) AS deps
           FROM snapshot_files sf
           LEFT JOIN symbol_counts sc ON sc.file_path = sf.file_path
           LEFT JOIN edge_counts ec ON ec.file_path = sf.file_path
           WHERE sf.snapshot_id = ? AND sf.file_status = 'present'
           ORDER BY sf.file_path`,
        )
        .all(snapshotId, snapshotId, snapshotId) as unknown as FileMetricRow[]);

  const nodes = new Map<string, CompositionNode>();
  const root: CompositionNode = {
    id: 'project',
    name: projectName || 'project',
    path: '',
    kind: 'project',
    value: 0,
    colorValue: null,
    colorLabel: null,
    children: [],
  };
  nodes.set('project', root);
  let nodeCount = 1;
  let truncated = false;

  const ensureNode = (
    parent: CompositionNode,
    id: string,
    name: string,
    path: string,
    kind: CompositionNode['kind'],
    module: ArchitectureModule | null,
    depth: number,
  ): CompositionNode | null => {
    const existing = nodes.get(id);
    if (existing) return existing;
    if (nodeCount >= maxNodes) {
      truncated = true;
      return null;
    }
    if (depth > maxDepth) return null;
    const k = knowledgeScore(module);
    const node: CompositionNode = {
      id,
      name,
      path,
      kind,
      value: 0,
      colorValue: opts.color === 'knowledge' ? k.value : opts.color === 'complexity' ? null : null,
      colorLabel: opts.color === 'knowledge' ? k.label : null,
      children: kind === 'file' ? undefined : [],
    };
    parent.children!.push(node);
    nodes.set(id, node);
    nodeCount += 1;
    return node;
  };

  for (const f of files) {
    const module = moduleForFile(f.file_path, modules);
    const pkgPath = packageGroup(f.file_path);
    const pkg = ensureNode(root, `pkg:${pkgPath}`, pkgPath.split('/').pop() ?? pkgPath, pkgPath, 'package', null, 1);
    if (!pkg) continue;
    let container = pkg;
    let depth = 1;
    const restParts = (pkgPath === '(root)' ? f.file_path : f.file_path.slice(pkgPath.length + 1)).split('/').filter(Boolean);
    if (module) {
      const modNode = ensureNode(pkg, `mod:${module.id}`, module.name, module.includedPaths.join(','), 'module', module, depth + 1);
      if (modNode) {
        container = modNode;
        depth += 1;
      }
    }
    const dirs = restParts.slice(0, -1);
    for (const dir of dirs.slice(0, Math.max(0, maxDepth - depth))) {
      const next = ensureNode(
        container,
        `${container.id}/dir:${dir}`,
        dir,
        container.path ? `${container.path}/${dir}` : dir,
        'directory',
        module,
        ++depth,
      );
      if (!next) break;
      container = next;
    }
    const fileName = restParts[restParts.length - 1] ?? f.file_path;
    const leafDepth = depth + 1;
    const value = formatNodeValue(opts.area, {
      lines: Number(f.lines),
      symbols: Number(f.symbols),
      deps: Number(f.deps),
    });
    if (nodeCount >= maxNodes) {
      truncated = true;
      container.value += value;
      continue;
    }
    if (leafDepth > maxDepth) {
      container.value += value;
      continue;
    }
    const leaf = ensureNode(container, `file:${f.file_path}`, fileName, f.file_path, 'file', module, leafDepth);
    if (leaf) {
      leaf.value = value;
      if (opts.color === 'complexity') {
        leaf.colorValue = Number(f.lines);
        leaf.colorLabel = `${f.lines} lines`;
      }
    } else {
      container.value += value;
    }
  }

  const aggregate = (node: CompositionNode): number => {
    if (node.kind === 'file') return node.value;
    let sum = 0;
    for (const child of node.children ?? []) sum += aggregate(child);
    node.value += sum;
    if (node.children) node.children.sort((a, b) => b.value - a.value || a.name.localeCompare(b.name));
    return node.value;
  };
  aggregate(root);
  return {
    workspaceId: opts.workspaceId,
    snapshotId,
    indexed: true,
    areaMetric: opts.area,
    colorMetric: opts.color,
    root,
    truncated,
    caps: { maxDepth, maxNodes, returnedNodes: nodeCount },
  };
}

export function buildDependencies(
  db: DatabaseSync,
  snapshotId: string | null,
  modules: ArchitectureModule[],
  opts: {
    workspaceId: string;
    groupBy: 'module' | 'package';
    relation?: string;
    direction?: 'in' | 'out' | 'both';
    moduleId?: string;
    depth: number;
    readOnly?: boolean;
    includeExternal?: boolean;
    includeDocumentation?: boolean;
    includeUnresolved?: boolean;
  },
): DependenciesResponse {
  const maxNodes = 500;
  const maxEdges = 5000;
  if (!snapshotId) {
    return { workspaceId: opts.workspaceId, snapshotId: null, groupBy: opts.groupBy, nodes: [], edges: [], matrix: [], truncated: false };
  }
  const snapshotRef = snapshotProjectionRef(db, snapshotId);
  let nodes: DependencyNode[];
  let edges: DependencyEdge[];
  let truncated = false;
  let hiddenExternalNodes = 0;
  let hiddenExternalEdges = 0;
  let hiddenUnresolvedNodes = 0;
  let hiddenUnresolvedEdges = 0;
  if (snapshotRef) {
    const projectionId = ensureDependencyProjection(db, snapshotRef, modules, opts.groupBy, opts.readOnly === true);
    ({
      nodes,
      edges,
      truncated,
      hiddenExternalNodes,
      hiddenExternalEdges,
      hiddenUnresolvedNodes,
      hiddenUnresolvedEdges,
    } = queryDependencyProjection(db, projectionId, {
      relation: opts.relation,
      direction: opts.direction ?? 'both',
      moduleId: opts.moduleId,
      includeExternal: opts.includeExternal !== false,
      includeDocumentation: opts.includeDocumentation === true,
      includeRoutes: false,
      includeUnresolved: opts.includeUnresolved !== false,
    }));
  } else {
    const rows = db
      .prepare(
        `SELECT e.relation, e.resolution_status, e.to_ref, e.confidence, e.evidence_id,
                fs.file_path AS from_file, ts.file_path AS to_file,
                e.origin, e.to_symbol_key, ts.name AS to_symbol_name, ts.kind AS to_symbol_kind,
                e.metadata_json
         FROM edges e
         JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
         LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
         WHERE e.snapshot_id = ? ${opts.relation ? 'AND e.relation = ?' : ''}`,
      )
      .all(...(opts.relation ? [snapshotId, opts.relation] : [snapshotId])) as Array<{
      relation: string;
      resolution_status: string;
      to_ref: string | null;
      confidence: number;
      evidence_id: string | null;
      from_file: string;
      to_file: string | null;
      origin: string | null;
      to_symbol_key: string | null;
      to_symbol_name: string | null;
      to_symbol_kind: string | null;
      metadata_json: string | null;
    }>;
    const full = aggregateDependencyRows(rows, modules, opts.groupBy);
    nodes = full.nodes;
    edges = full.edges;
    if (opts.includeDocumentation !== true) {
      const docIds = new Set(
        nodes
          .filter((node) => node.kind === 'doc' || node.category === 'documentation')
          .map((node) => node.id),
      );
      edges = edges.filter((edge) => !docIds.has(edge.from) && !docIds.has(edge.to));
    }
    const routeIds = new Set(
      nodes
        .filter((node) => node.kind === 'route' || node.category === 'route')
        .map((node) => node.id),
    );
    edges = edges.filter((edge) => !routeIds.has(edge.from) && !routeIds.has(edge.to));
    if (opts.moduleId) {
      const target = `module:${opts.moduleId}`;
      edges = edges.filter((e) =>
        opts.direction === 'out' ? e.from === target : opts.direction === 'in' ? e.to === target : e.from === target || e.to === target,
      );
      const used = new Set<string>();
      for (const edge of edges) {
        used.add(edge.from);
        used.add(edge.to);
      }
      nodes = nodes.filter((n) => used.has(n.id));
    }
    if (opts.includeExternal === false) {
      const externalIds = new Set(nodes.filter((node) => node.kind === 'external').map((node) => node.id));
      hiddenExternalEdges = edges.filter((edge) => externalIds.has(edge.from) || externalIds.has(edge.to)).length;
      hiddenExternalNodes = nodes.filter((node) => externalIds.has(node.id)).length;
      edges = edges.filter((edge) => !externalIds.has(edge.from) && !externalIds.has(edge.to));
      const used = new Set<string>();
      for (const edge of edges) {
        used.add(edge.from);
        used.add(edge.to);
      }
      nodes = nodes.filter((node) => !externalIds.has(node.id) && used.has(node.id));
    }
    if (opts.includeUnresolved === false) {
      const unresolvedIds = new Set(nodes.filter((node) => node.kind === 'unresolved').map((node) => node.id));
      hiddenUnresolvedEdges = edges.filter((edge) => unresolvedIds.has(edge.from) || unresolvedIds.has(edge.to)).length;
      hiddenUnresolvedNodes = nodes.filter((node) => unresolvedIds.has(node.id)).length;
      edges = edges.filter((edge) => !unresolvedIds.has(edge.from) && !unresolvedIds.has(edge.to));
      const used = new Set<string>();
      for (const edge of edges) {
        used.add(edge.from);
        used.add(edge.to);
      }
      nodes = nodes.filter((node) => !unresolvedIds.has(node.id) && used.has(node.id));
    }
    if (nodes.length > maxNodes) {
      const keep = new Set(nodes.slice(0, maxNodes).map((n) => n.id));
      nodes = nodes.filter((n) => keep.has(n.id));
      edges = edges.filter((e) => keep.has(e.from) && keep.has(e.to));
      truncated = true;
    }
    if (edges.length > maxEdges) {
      edges = edges.slice(0, maxEdges);
      truncated = true;
    }
  }
  const matrixMap = new Map<string, DependencyMatrixCell>();
  for (const edge of edges) {
    const key = `${edge.from}\0${edge.to}`;
    const cell = matrixMap.get(key) ?? { from: edge.from, to: edge.to, count: 0, byRelation: {}, bidirectional: false };
    cell.count += edge.count;
    cell.byRelation[edge.relation] = (cell.byRelation[edge.relation] ?? 0) + edge.count;
    matrixMap.set(key, cell);
  }
  for (const cell of matrixMap.values()) cell.bidirectional = matrixMap.has(`${cell.to}\0${cell.from}`);
  const matrix = [...matrixMap.values()].sort((a, b) => b.count - a.count);
  return {
    workspaceId: opts.workspaceId,
    snapshotId,
    groupBy: opts.groupBy,
    nodes,
    edges,
    matrix,
    truncated,
    ...(opts.includeExternal === false ? { hiddenExternalNodes, hiddenExternalEdges } : {}),
    ...(opts.includeUnresolved === false ? { hiddenUnresolvedNodes, hiddenUnresolvedEdges } : {}),
  };
}
