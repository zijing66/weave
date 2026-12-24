import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureModule } from '@weavecode/core';
import type { DependencyEdge, DependencyNode } from '../composition.js';
import {
  groupOfDependencyFile,
  groupOfDependencyRef,
} from '../graph-grouping.js';
import { transaction } from './writer.js';

export type GraphProjectionType = 'module-deps' | 'package-deps' | 'file-metrics';

export interface SnapshotProjectionRef {
  snapshot_id: string;
  project_id: number;
  workspace_id: string;
}

interface RawDependencyRow {
  relation: string;
  resolution_status: string;
  to_ref: string | null;
  confidence: number;
  evidence_id: string | null;
  from_file: string;
  to_file: string | null;
  origin?: string | null;
  to_symbol_key?: string | null;
  to_symbol_name?: string | null;
  to_symbol_kind?: string | null;
  metadata_json?: string | null;
}

export interface FileMetricRow {
  file_path: string;
  lines: number;
  size_bytes: number;
  symbols: number;
  deps: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export function snapshotProjectionRef(db: DatabaseSync, snapshotId: string): SnapshotProjectionRef | null {
  const row = db
    .prepare('SELECT snapshot_id, project_id, workspace_id FROM index_snapshots WHERE snapshot_id = ?')
    .get(snapshotId) as SnapshotProjectionRef | undefined;
  return row ?? null;
}

export function dependencyProjectionType(groupBy: 'module' | 'package'): GraphProjectionType {
  return groupBy === 'module' ? 'module-deps' : 'package-deps';
}

export function dependencyProjectionConfigHash(modules: ArchitectureModule[], groupBy: 'module' | 'package'): string {
  const normalized = modules
    .map((m) => ({
      id: m.id,
      name: m.name,
      includedPaths: [...m.includedPaths].sort(),
      excludedPaths: [...(m.excludedPaths ?? [])].sort(),
    }))
    .sort((a, b) => a.id.localeCompare(b.id));
  return sha256(JSON.stringify({ builder: 'dependency-projection-v4', groupBy, modules: normalized }));
}

export function fileMetricsConfigHash(): string {
  return sha256(JSON.stringify({ builder: 'file-metrics-projection-v1' }));
}

export function graphProjectionId(input: {
  projectId: number;
  workspaceId: string;
  snapshotId: string;
  projectionType: GraphProjectionType;
  configHash: string;
}): string {
  return sha256(
    JSON.stringify([
      input.projectId,
      input.workspaceId,
      input.snapshotId,
      input.projectionType,
      input.configHash,
    ]),
  );
}

export function aggregateDependencyRows(
  rows: RawDependencyRow[],
  modules: ArchitectureModule[],
  groupBy: 'module' | 'package',
): { nodes: DependencyNode[]; edges: DependencyEdge[] } {
  const nodeMap = new Map<string, DependencyNode>();
  const agg = new Map<string, DependencyEdge>();
  const fileGroups = new Map<string, ReturnType<typeof groupOfDependencyFile>>();
  const refGroups = new Map<string, ReturnType<typeof groupOfDependencyRef>>();
  const groupOfFile = (file: string) => {
    let group = fileGroups.get(file);
    if (!group) {
      group = groupOfDependencyFile(file, modules, groupBy);
      fileGroups.set(file, group);
    }
    return group;
  };
  const groupOfRef = (ref: string, relation: string) => {
    const key = `${relation}\0${ref}`;
    let group = refGroups.get(key);
    if (!group) {
      group = groupOfDependencyRef(ref, relation);
      refGroups.set(key, group);
    }
    return group;
  };
  const docNode = (file: string) => ({
    id: `doc:${file}`,
    name: file,
    kind: 'doc' as const,
    category: 'documentation' as const,
    path: file,
  });
  const routeOf = (row: RawDependencyRow): { framework: string; method: string; path: string } | null => {
    if (row.relation !== 'registers' || !row.metadata_json) return null;
    try {
      const parsed = JSON.parse(row.metadata_json) as { route?: { framework?: unknown; method?: unknown; path?: unknown } };
      const route = parsed.route;
      if (!route || typeof route.method !== 'string' || typeof route.path !== 'string') return null;
      return {
        framework: typeof route.framework === 'string' ? route.framework : 'unknown',
        method: route.method.toUpperCase(),
        path: route.path,
      };
    } catch {
      return null;
    }
  };
  for (const row of rows) {
    let from: ReturnType<typeof groupOfFile>;
    let to: ReturnType<typeof groupOfFile>;
    const route = routeOf(row);
    if (route) {
      const routeId = `route:${sha256(JSON.stringify([row.from_file, route.framework, route.method, route.path])).slice(0, 20)}`;
      from = {
        id: routeId,
        name: `${route.method} ${route.path}`,
        kind: 'route',
        category: 'route',
        path: row.from_file,
      };
      if (row.to_file && row.to_symbol_key && row.to_symbol_kind && row.to_symbol_kind !== 'module') {
        to = {
          id: `symbol:${row.to_symbol_key}`,
          name: row.to_symbol_name ?? row.to_ref ?? row.to_symbol_key,
          kind: 'symbol',
          category: 'route',
          path: row.to_file,
        };
      } else {
        to = groupOfRef(row.to_ref ?? '(unresolved)', row.relation);
      }
    } else if (row.origin === 'documentation') {
      from = docNode(row.from_file);
      if (row.to_file && /\.(?:md|mdx)$/i.test(row.to_file)) {
        to = docNode(row.to_file);
      } else if (row.to_symbol_key && row.to_symbol_kind && row.to_symbol_kind !== 'module' && row.to_file) {
        to = {
          id: `symbol:${row.to_symbol_key}`,
          name: row.to_symbol_name ?? row.to_ref ?? row.to_symbol_key,
          kind: 'symbol',
          category: 'documentation',
          path: row.to_file,
        };
      } else if (row.to_file) {
        to = groupOfFile(row.to_file);
      } else {
        continue;
      }
    } else {
      from = groupOfFile(row.from_file);
      to = row.to_file ? groupOfFile(row.to_file) : groupOfRef(row.to_ref ?? '(unresolved)', row.relation);
    }
    if (from.id === to.id) continue;
    nodeMap.set(from.id, { id: from.id, name: from.name, kind: from.kind, category: from.category, ...(from.path ? { path: from.path } : {}) });
    nodeMap.set(to.id, { id: to.id, name: to.name, kind: to.kind, category: to.category, ...(to.path ? { path: to.path } : {}) });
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
  const edges = [...agg.values()].sort(
    (a, b) => b.count - a.count || a.from.localeCompare(b.from) || a.to.localeCompare(b.to),
  );
  const nodes = [...nodeMap.values()].sort((a, b) => a.name.localeCompare(b.name));
  return { nodes, edges };
}

function rawDependencyRows(db: DatabaseSync, snapshotId: string): RawDependencyRow[] {
  return db
    .prepare(
      `SELECT e.relation, e.resolution_status, e.to_ref, e.confidence, e.evidence_id,
              fs.file_path AS from_file, ts.file_path AS to_file,
              e.origin, e.to_symbol_key, ts.name AS to_symbol_name, ts.kind AS to_symbol_kind,
              e.metadata_json
       FROM edges e
       JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
       WHERE e.snapshot_id = ?`,
    )
    .all(snapshotId) as unknown as RawDependencyRow[];
}

function existingProjection(db: DatabaseSync, projectionId: string, readOnly = false): boolean {
  const row = db.prepare('SELECT projection_id FROM graph_projections WHERE projection_id = ?').get(projectionId);
  if (!row) return false;
  if (!readOnly) {
    db.prepare('UPDATE graph_projections SET last_accessed_at = ? WHERE projection_id = ?').run(
      new Date().toISOString(),
      projectionId,
    );
  }
  return true;
}

export function ensureDependencyProjection(
  db: DatabaseSync,
  snapshot: SnapshotProjectionRef,
  modules: ArchitectureModule[],
  groupBy: 'module' | 'package',
  readOnly = false,
): string {
  const projectionType = dependencyProjectionType(groupBy);
  const configHash = dependencyProjectionConfigHash(modules, groupBy);
  const projectionId = graphProjectionId({
    projectId: snapshot.project_id,
    workspaceId: snapshot.workspace_id,
    snapshotId: snapshot.snapshot_id,
    projectionType,
    configHash,
  });
  if (existingProjection(db, projectionId, readOnly)) return projectionId;
  if (readOnly) throw new Error('projection-missing-readonly');

  const startedAt = Date.now();
  const rows = rawDependencyRows(db, snapshot.snapshot_id);
  const { nodes, edges } = aggregateDependencyRows(rows, modules, groupBy);
  const now = new Date().toISOString();
  transaction(db, () => {
    db.prepare(
      `DELETE FROM graph_projections
       WHERE project_id = ? AND workspace_id = ? AND snapshot_id = ? AND projection_type = ? AND config_hash <> ?`,
    ).run(snapshot.project_id, snapshot.workspace_id, snapshot.snapshot_id, projectionType, configHash);
    db.prepare('DELETE FROM graph_projections WHERE projection_id = ?').run(projectionId);
    db.prepare(
      `INSERT INTO graph_projections
         (projection_id, project_id, workspace_id, snapshot_id, projection_type, config_hash, stats_json, created_at, last_accessed_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    ).run(
      projectionId,
      snapshot.project_id,
      snapshot.workspace_id,
      snapshot.snapshot_id,
      projectionType,
      configHash,
      JSON.stringify({ nodes: nodes.length, edges: edges.length, buildMs: Date.now() - startedAt }),
      now,
      now,
    );
    const insertNode = db.prepare(
      `INSERT INTO graph_projection_nodes (projection_id, node_id, kind, name, path, payload_json)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const node of nodes) {
      insertNode.run(projectionId, node.id, node.kind, node.name, node.path ?? null, JSON.stringify(node));
    }
    const insertEdge = db.prepare(
      `INSERT INTO graph_projection_edges
         (projection_id, edge_id, from_node_id, to_node_id, relation, count, resolved, unresolved, confidence, evidence_refs_json, payload_json)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
    );
    const insertAdj = db.prepare(
      `INSERT INTO graph_projection_adjacency (projection_id, node_id, direction, neighbor_node_id, edge_id, relation)
       VALUES (?, ?, ?, ?, ?, ?)`,
    );
    for (const edge of edges) {
      const edgeId = sha256(JSON.stringify([edge.from, edge.to, edge.relation]));
      insertEdge.run(
        projectionId,
        edgeId,
        edge.from,
        edge.to,
        edge.relation,
        edge.count,
        edge.resolved,
        edge.unresolved,
        edge.confidence,
        JSON.stringify(edge.evidenceRefs),
        JSON.stringify(edge),
      );
      insertAdj.run(projectionId, edge.from, 'out', edge.to, edgeId, edge.relation);
      insertAdj.run(projectionId, edge.to, 'in', edge.from, edgeId, edge.relation);
    }
  });
  return projectionId;
}

export function queryDependencyProjection(
  db: DatabaseSync,
  projectionId: string,
  opts: {
    relation?: string;
    direction: 'in' | 'out' | 'both';
    moduleId?: string;
    includeExternal?: boolean;
    includeDocumentation?: boolean;
    includeRoutes?: boolean;
    includeUnresolved?: boolean;
  },
): {
  nodes: DependencyNode[];
  edges: DependencyEdge[];
  truncated: boolean;
  hiddenExternalNodes: number;
  hiddenExternalEdges: number;
  hiddenUnresolvedNodes: number;
  hiddenUnresolvedEdges: number;
} {
  const maxNodes = 500;
  const maxEdges = 5000;
  const where: string[] = ['projection_id = ?'];
  const params: Array<string | number> = [projectionId];
  if (opts.relation) {
    where.push('relation = ?');
    params.push(opts.relation);
  }
  if (opts.moduleId) {
    const target = `module:${opts.moduleId}`;
    if (opts.direction === 'out') {
      where.push('from_node_id = ?');
      params.push(target);
    } else if (opts.direction === 'in') {
      where.push('to_node_id = ?');
      params.push(target);
    } else {
      where.push('(from_node_id = ? OR to_node_id = ?)');
      params.push(target, target);
    }
  }
  const edgeRows = db
    .prepare(
      `SELECT from_node_id, to_node_id, relation, count, resolved, unresolved, confidence, evidence_refs_json
       FROM graph_projection_edges
       WHERE ${where.join(' AND ')}
       ORDER BY count DESC, from_node_id, to_node_id, relation`,
    )
    .all(...params) as Array<{
    from_node_id: string;
    to_node_id: string;
    relation: string;
    count: number;
    resolved: number;
    unresolved: number;
    confidence: number;
    evidence_refs_json: string | null;
  }>;
  let edges: DependencyEdge[] = edgeRows.map((row) => ({
    from: row.from_node_id,
    to: row.to_node_id,
    relation: row.relation,
    count: row.count,
    resolved: row.resolved,
    unresolved: row.unresolved,
    confidence: row.confidence,
    evidenceRefs: row.evidence_refs_json ? (JSON.parse(row.evidence_refs_json) as string[]) : [],
  }));
  const nodeRows = db
    .prepare('SELECT payload_json FROM graph_projection_nodes WHERE projection_id = ?')
    .all(projectionId) as Array<{ payload_json: string }>;
  const allNodes = nodeRows.map((row) => JSON.parse(row.payload_json) as DependencyNode);
  if (opts.includeDocumentation === false) {
    const docIds = new Set(
      allNodes
        .filter((node) => node.kind === 'doc' || node.category === 'documentation')
        .map((node) => node.id),
    );
    edges = edges.filter((edge) => !docIds.has(edge.from) && !docIds.has(edge.to));
  }
  if (opts.includeRoutes !== true) {
    const routeIds = new Set(
      allNodes
        .filter((node) => node.kind === 'route' || node.category === 'route')
        .map((node) => node.id),
    );
    edges = edges.filter((edge) => !routeIds.has(edge.from) && !routeIds.has(edge.to));
  }
  const externalIds = new Set(allNodes.filter((node) => node.kind === 'external').map((node) => node.id));
  let hiddenExternalNodes = 0;
  let hiddenExternalEdges = 0;
  let hiddenUnresolvedNodes = 0;
  let hiddenUnresolvedEdges = 0;
  const usedIds = new Set<string>();
  for (const edge of edges) {
    usedIds.add(edge.from);
    usedIds.add(edge.to);
  }
  let nodes: DependencyNode[] = allNodes.filter((node) => usedIds.has(node.id));
  if (opts.includeExternal === false) {
    hiddenExternalEdges = edges.filter((edge) => externalIds.has(edge.from) || externalIds.has(edge.to)).length;
    hiddenExternalNodes = nodes.filter((node) => externalIds.has(node.id)).length;
    edges = edges.filter((edge) => !externalIds.has(edge.from) && !externalIds.has(edge.to));
    const visibleUsed = new Set<string>();
    for (const edge of edges) {
      visibleUsed.add(edge.from);
      visibleUsed.add(edge.to);
    }
    nodes = nodes.filter((node) => !externalIds.has(node.id) && visibleUsed.has(node.id));
  }
  if (opts.includeUnresolved === false) {
    const unresolvedIds = new Set(allNodes.filter((node) => node.kind === 'unresolved').map((node) => node.id));
    hiddenUnresolvedEdges = edges.filter((edge) => unresolvedIds.has(edge.from) || unresolvedIds.has(edge.to)).length;
    hiddenUnresolvedNodes = nodes.filter((node) => unresolvedIds.has(node.id)).length;
    edges = edges.filter((edge) => !unresolvedIds.has(edge.from) && !unresolvedIds.has(edge.to));
    const visibleUsed = new Set<string>();
    for (const edge of edges) {
      visibleUsed.add(edge.from);
      visibleUsed.add(edge.to);
    }
    nodes = nodes.filter((node) => !unresolvedIds.has(node.id) && visibleUsed.has(node.id));
  }
  nodes.sort((a, b) => a.name.localeCompare(b.name));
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
  return {
    nodes,
    edges,
    truncated,
    hiddenExternalNodes,
    hiddenExternalEdges,
    hiddenUnresolvedNodes,
    hiddenUnresolvedEdges,
  };
}

export function ensureFileMetricsProjection(db: DatabaseSync, snapshot: SnapshotProjectionRef, readOnly = false): string {
  const configHash = fileMetricsConfigHash();
  const projectionId = graphProjectionId({
    projectId: snapshot.project_id,
    workspaceId: snapshot.workspace_id,
    snapshotId: snapshot.snapshot_id,
    projectionType: 'file-metrics',
    configHash,
  });
  if (existingProjection(db, projectionId, readOnly)) return projectionId;
  if (readOnly) throw new Error('projection-missing-readonly');

  const startedAt = Date.now();
  const rows = db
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
    .all(snapshot.snapshot_id, snapshot.snapshot_id, snapshot.snapshot_id) as unknown as FileMetricRow[];
  const now = new Date().toISOString();
  transaction(db, () => {
    db.prepare(
      `DELETE FROM graph_projections
       WHERE project_id = ? AND workspace_id = ? AND snapshot_id = ? AND projection_type = 'file-metrics' AND config_hash <> ?`,
    ).run(snapshot.project_id, snapshot.workspace_id, snapshot.snapshot_id, configHash);
    db.prepare('DELETE FROM graph_projections WHERE projection_id = ?').run(projectionId);
    db.prepare(
      `INSERT INTO graph_projections
         (projection_id, project_id, workspace_id, snapshot_id, projection_type, config_hash, stats_json, created_at, last_accessed_at)
       VALUES (?, ?, ?, ?, 'file-metrics', ?, ?, ?, ?)`,
    ).run(
      projectionId,
      snapshot.project_id,
      snapshot.workspace_id,
      snapshot.snapshot_id,
      configHash,
      JSON.stringify({ files: rows.length, buildMs: Date.now() - startedAt }),
      now,
      now,
    );
    const insertMetric = db.prepare(
      'INSERT INTO graph_projection_metrics (projection_id, metric_key, payload_json) VALUES (?, ?, ?)',
    );
    for (const row of rows) {
      insertMetric.run(projectionId, row.file_path, JSON.stringify(row));
    }
  });
  return projectionId;
}

export function queryFileMetricsProjection(db: DatabaseSync, projectionId: string): FileMetricRow[] {
  const rows = db
    .prepare('SELECT payload_json FROM graph_projection_metrics WHERE projection_id = ? ORDER BY metric_key')
    .all(projectionId) as Array<{ payload_json: string }>;
  return rows.map((row) => JSON.parse(row.payload_json) as FileMetricRow);
}

export function pruneGraphProjections(db: DatabaseSync): number {
  const res = db
    .prepare(
      `DELETE FROM graph_projections
       WHERE snapshot_id NOT IN (SELECT snapshot_id FROM index_snapshots)
          OR workspace_id NOT IN (SELECT workspace_id FROM workspaces)`,
    )
    .run();
  return Number(res.changes);
}
