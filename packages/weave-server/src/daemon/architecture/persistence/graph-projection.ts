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
  return sha256(JSON.stringify({ builder: 'dependency-projection-v1', groupBy, modules: normalized }));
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
  const groupOfRef = (ref: string) => {
    let group = refGroups.get(ref);
    if (!group) {
      group = groupOfDependencyRef(ref);
      refGroups.set(ref, group);
    }
    return group;
  };
  for (const row of rows) {
    const from = groupOfFile(row.from_file);
    const to = row.to_file ? groupOfFile(row.to_file) : groupOfRef(row.to_ref ?? '(unresolved)');
    if (from.id === to.id) continue;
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
              fs.file_path AS from_file, ts.file_path AS to_file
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
  },
): { nodes: DependencyNode[]; edges: DependencyEdge[]; truncated: boolean } {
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
  const usedIds = new Set<string>();
  for (const edge of edges) {
    usedIds.add(edge.from);
    usedIds.add(edge.to);
  }
  const nodeRows = db
    .prepare('SELECT payload_json FROM graph_projection_nodes WHERE projection_id = ?')
    .all(projectionId) as Array<{ payload_json: string }>;
  let nodes: DependencyNode[] = [];
  for (const row of nodeRows) {
    const node = JSON.parse(row.payload_json) as DependencyNode;
    if (usedIds.has(node.id)) nodes.push(node);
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
  return { nodes, edges, truncated };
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
