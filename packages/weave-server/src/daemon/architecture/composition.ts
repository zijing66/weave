import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureModule } from '@weavecode/core';
import { matchesAnyGlob } from './knowledge/glob.js';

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
}

export interface DependencyNode {
  id: string;
  name: string;
  kind: 'module' | 'package';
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
}

function packageGroup(file: string): string {
  const parts = file.split('/');
  if (parts[0] === 'packages' && parts.length >= 3) return `${parts[0]}/${parts[1]}`;
  return parts.length > 1 ? parts[0]! : '(root)';
}

function moduleForFile(file: string, modules: ArchitectureModule[]): ArchitectureModule | null {
  return modules.find((m) => matchesAnyGlob(file, m.includedPaths) && !matchesAnyGlob(file, m.excludedPaths)) ?? null;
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
  opts: { workspaceId: string; area: string; color: string; depth: number; limit: number },
): CompositionResponse {
  const maxDepth = Math.max(1, Math.min(Math.trunc(opts.depth) || 5, 8));
  const maxNodes = Math.max(10, Math.min(Math.trunc(opts.limit) || 2000, 5000));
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
  const files = db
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
    .all(snapshotId, snapshotId, snapshotId) as Array<{ file_path: string; lines: number; size_bytes: number; symbols: number; deps: number }>;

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
    if (nodeCount >= maxNodes || depth > maxDepth) {
      truncated = true;
      return null;
    }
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
    if (nodeCount >= maxNodes || leafDepth > maxDepth) {
      truncated = true;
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
  },
): DependenciesResponse {
  const maxNodes = 500;
  const maxEdges = 5000;
  if (!snapshotId) {
    return { workspaceId: opts.workspaceId, snapshotId: null, groupBy: opts.groupBy, nodes: [], edges: [], matrix: [], truncated: false };
  }
  const rows = db
    .prepare(
      `SELECT e.relation, e.resolution_status, e.to_ref, e.confidence, e.evidence_id,
              fs.file_path AS from_file, ts.file_path AS to_file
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
  }>;

  const groupOfFile = (file: string): { id: string; name: string; kind: 'module' | 'package'; path?: string } => {
    const mod = moduleForFile(file, modules);
    if (opts.groupBy === 'module' && mod) return { id: `module:${mod.id}`, name: mod.name, kind: 'module', path: mod.includedPaths[0] };
    const pkg = packageGroup(file);
    return { id: `${opts.groupBy === 'module' ? 'unmapped' : 'package'}:${pkg}`, name: pkg, kind: opts.groupBy === 'module' ? 'module' : 'package', path: pkg };
  };
  const groupOfRef = (ref: string): { id: string; name: string; kind: 'module' | 'package'; path?: string } => {
    let name = ref;
    if (ref.startsWith('@')) {
      const parts = ref.split('/');
      name = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : ref;
    } else if (!ref.startsWith('.')) {
      name = ref.split('/')[0] ?? ref;
    }
    return { id: `external:${name}`, name, kind: 'package', path: name };
  };

  const nodeMap = new Map<string, DependencyNode>();
  const agg = new Map<string, DependencyEdge>();
  for (const row of rows) {
    const from = groupOfFile(row.from_file);
    const to = row.to_file ? groupOfFile(row.to_file) : groupOfRef(row.to_ref ?? '(unresolved)');
    if (from.id === to.id) continue;
    if (opts.moduleId) {
      const target = `module:${opts.moduleId}`;
      const isFrom = from.id === target;
      const isTo = to.id === target;
      if (opts.direction === 'out' ? !isFrom : opts.direction === 'in' ? !isTo : !isFrom && !isTo) continue;
    }
    nodeMap.set(from.id, { id: from.id, name: from.name, kind: from.kind, ...(from.path ? { path: from.path } : {}) });
    nodeMap.set(to.id, { id: to.id, name: to.name, kind: to.kind, ...(to.path ? { path: to.path } : {}) });
    const key = `${from.id}\0${to.id}\0${row.relation}`;
    const existing =
      agg.get(key) ??
      ({ from: from.id, to: to.id, relation: row.relation, count: 0, resolved: 0, unresolved: 0, confidence: 0, evidenceRefs: [] } as DependencyEdge);
    existing.count += 1;
    if (row.resolution_status === 'resolved') existing.resolved += 1;
    else existing.unresolved += 1;
    existing.confidence = Math.max(existing.confidence, Number(row.confidence) || 0);
    if (
      row.evidence_id &&
      existing.evidenceRefs.length < 5 &&
      !existing.evidenceRefs.includes(row.evidence_id)
    ) {
      existing.evidenceRefs.push(row.evidence_id);
    }
    agg.set(key, existing);
  }
  let edges = [...agg.values()].sort((a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to));
  let nodes = [...nodeMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  let truncated = false;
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
  return { workspaceId: opts.workspaceId, snapshotId, groupBy: opts.groupBy, nodes, edges, matrix, truncated };
}
