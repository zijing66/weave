import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureModule } from '@weavecode/core';
import type { DependencyEdge, DependencyNode } from './composition.js';
import {
  ensureDependencyProjection,
  snapshotProjectionRef,
  type SnapshotProjectionRef,
} from './persistence/graph-projection.js';
import { decodeCursor, encodeCursor } from './persistence/query.js';
import { ArchitectureError } from './service-errors.js';

export interface GraphNodeDto {
  id: string;
  kind: 'module' | 'package' | 'external' | 'entry';
  name: string;
  path?: string;
  status?: string;
  evidenceRefs: string[];
}

export interface GraphEdgeDto {
  id: string;
  from: string;
  to: string;
  relation: string;
  count: number;
  confidence: number;
  resolutionStatus: string;
  evidenceRefs: string[];
}

export interface GraphBootstrapResponse {
  workspaceId: string;
  snapshotId: string | null;
  projectionId: string | null;
  nodes: GraphNodeDto[];
  edges: GraphEdgeDto[];
  nextCursor: string | null;
  hasMore: boolean;
  truncated: boolean;
  caps: { maxLimit: number; returnedNodes: number; returnedEdges: number };
  warnings: string[];
}

export interface GraphExpandResponse {
  workspaceId: string;
  snapshotId: string | null;
  projectionId: string | null;
  nodeId: string;
  direction: 'in' | 'out' | 'both';
  center: GraphNodeDto | null;
  nodes: GraphNodeDto[];
  edges: GraphEdgeDto[];
  nextCursor: string | null;
  hasMore: boolean;
  caps: { maxLimit: number; returnedNodes: number; returnedEdges: number };
  warnings: string[];
}

interface EdgeRow {
  edge_id: string;
  from_node_id: string;
  to_node_id: string;
  relation: string;
  count: number;
  confidence: number;
  payload_json: string;
}

interface NodePayloadRow {
  node_id: string;
  payload_json: string;
}

const MAX_GRAPH_LIMIT = 500;

function parseRelations(raw: string | undefined): string[] | undefined {
  const list = raw
    ?.split(',')
    .map((r) => r.trim())
    .filter(Boolean);
  return list && list.length > 0 ? list : undefined;
}

function parseCursorOffset(cursor: string | null | undefined): number {
  if (!cursor) return 0;
  const decoded = decodeCursor(cursor);
  const offset = decoded && typeof decoded.o === 'number' ? decoded.o : NaN;
  if (!Number.isInteger(offset) || offset < 0) {
    throw new ArchitectureError('invalid-input', 400, 'Invalid cursor');
  }
  return offset;
}

function toEdgeDto(row: EdgeRow): GraphEdgeDto {
  const payload = JSON.parse(row.payload_json) as DependencyEdge;
  return {
    id: row.edge_id,
    from: row.from_node_id,
    to: row.to_node_id,
    relation: row.relation,
    count: row.count,
    confidence: row.confidence,
    resolutionStatus:
      payload.unresolved === 0 ? 'resolved' : payload.resolved > 0 ? 'partially-resolved' : 'unresolved',
    evidenceRefs: payload.evidenceRefs.slice(0, 5),
  };
}

function toNodeDtos(
  db: DatabaseSync,
  projectionId: string,
  ids: Set<string>,
  edges: GraphEdgeDto[],
  modules: ArchitectureModule[],
): GraphNodeDto[] {
  if (ids.size === 0) return [];
  const rows: NodePayloadRow[] = [];
  const list = [...ids];
  for (let i = 0; i < list.length; i += 400) {
    const chunk = list.slice(i, i + 400);
    const placeholders = chunk.map(() => '?').join(',');
    rows.push(
      ...(db
        .prepare(
          `SELECT node_id, payload_json FROM graph_projection_nodes
           WHERE projection_id = ? AND node_id IN (${placeholders})`,
        )
        .all(projectionId, ...chunk) as unknown as NodePayloadRow[]),
    );
  }
  const nodeMap = new Map(rows.map((row) => [row.node_id, JSON.parse(row.payload_json) as DependencyNode]));
  const incident = new Map<string, GraphEdgeDto[]>();
  for (const edge of edges) {
    for (const id of [edge.from, edge.to]) {
      const arr = incident.get(id);
      if (arr) arr.push(edge);
      else incident.set(id, [edge]);
    }
  }
  const moduleById = new Map(modules.map((m) => [`module:${m.id}`, m]));
  const dtos: GraphNodeDto[] = [];
  for (const id of ids) {
    const node = nodeMap.get(id);
    if (!node) continue;
    const evidenceRefs: string[] = [];
    for (const edge of incident.get(id) ?? []) {
      for (const ref of edge.evidenceRefs) {
        if (evidenceRefs.length >= 10) break;
        if (!evidenceRefs.includes(ref)) evidenceRefs.push(ref);
      }
      if (evidenceRefs.length >= 10) break;
    }
    const module = node.kind === 'module' ? moduleById.get(node.id) : undefined;
    dtos.push({
      id: node.id,
      kind: node.id.startsWith('external:') ? 'external' : node.kind,
      name: node.name,
      ...(node.path ? { path: node.path } : {}),
      ...(module ? { status: module.status } : {}),
      evidenceRefs,
    });
  }
  dtos.sort((a, b) => a.name.localeCompare(b.name) || a.id.localeCompare(b.id));
  return dtos;
}

function ensureProjectionForSnapshot(
  db: DatabaseSync,
  snapshotId: string | null,
  modules: ArchitectureModule[],
): { ref: SnapshotProjectionRef; projectionId: string } | null {
  if (!snapshotId) return null;
  const ref = snapshotProjectionRef(db, snapshotId);
  if (!ref) return null;
  const projectionId = ensureDependencyProjection(db, ref, modules, 'module');
  return { ref, projectionId };
}

export function buildGraphBootstrap(
  db: DatabaseSync,
  snapshotId: string | null,
  modules: ArchitectureModule[],
  opts: { workspaceId: string; relations?: string; limit?: number; cursor?: string | null },
): GraphBootstrapResponse {
  const maxLimit = MAX_GRAPH_LIMIT;
  const limit = Math.max(1, Math.min(opts.limit ?? 200, maxLimit));
  const projection = ensureProjectionForSnapshot(db, snapshotId, modules);
  if (!projection) {
    return {
      workspaceId: opts.workspaceId,
      snapshotId: null,
      projectionId: null,
      nodes: [],
      edges: [],
      nextCursor: null,
      hasMore: false,
      truncated: false,
      caps: { maxLimit, returnedNodes: 0, returnedEdges: 0 },
      warnings: ['index-not-ready'],
    };
  }
  const offset = parseCursorOffset(opts.cursor);
  const relations = parseRelations(opts.relations);
  const where = ['projection_id = ?'];
  const params: Array<string | number> = [projection.projectionId];
  if (relations) {
    where.push(`relation IN (${relations.map(() => '?').join(',')})`);
    params.push(...relations);
  }
  const rows = db
    .prepare(
      `SELECT edge_id, from_node_id, to_node_id, relation, count, confidence, payload_json
       FROM graph_projection_edges
       WHERE ${where.join(' AND ')}
       ORDER BY count DESC, from_node_id, to_node_id, relation, edge_id
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit + 1, offset) as unknown as EdgeRow[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const edges = page.map(toEdgeDto);
  const nodeIds = new Set<string>();
  for (const edge of edges) {
    nodeIds.add(edge.from);
    nodeIds.add(edge.to);
  }
  const nodes = toNodeDtos(db, projection.projectionId, nodeIds, edges, modules);
  return {
    workspaceId: opts.workspaceId,
    snapshotId: projection.ref.snapshot_id,
    projectionId: projection.projectionId,
    nodes,
    edges,
    nextCursor: hasMore ? encodeCursor({ o: offset + limit }) : null,
    hasMore,
    truncated: hasMore,
    caps: { maxLimit, returnedNodes: nodes.length, returnedEdges: edges.length },
    warnings: hasMore ? ['truncated'] : [],
  };
}

export function buildGraphExpand(
  db: DatabaseSync,
  snapshotId: string | null,
  modules: ArchitectureModule[],
  opts: {
    workspaceId: string;
    nodeId: string;
    direction?: 'in' | 'out' | 'both';
    relations?: string;
    limit?: number;
    cursor?: string | null;
  },
): GraphExpandResponse {
  const direction = opts.direction ?? 'both';
  const maxLimit = MAX_GRAPH_LIMIT;
  const limit = Math.max(1, Math.min(opts.limit ?? 100, maxLimit));
  const projection = ensureProjectionForSnapshot(db, snapshotId, modules);
  if (!projection) {
    return {
      workspaceId: opts.workspaceId,
      snapshotId: null,
      projectionId: null,
      nodeId: opts.nodeId,
      direction,
      center: null,
      nodes: [],
      edges: [],
      nextCursor: null,
      hasMore: false,
      caps: { maxLimit, returnedNodes: 0, returnedEdges: 0 },
      warnings: ['index-not-ready'],
    };
  }
  const centerRow = db
    .prepare('SELECT node_id, payload_json FROM graph_projection_nodes WHERE projection_id = ? AND node_id = ?')
    .get(projection.projectionId, opts.nodeId) as NodePayloadRow | undefined;
  if (!centerRow) {
    throw new ArchitectureError('graph-node-not-found', 404, 'Graph node not found');
  }
  const offset = parseCursorOffset(opts.cursor);
  const relations = parseRelations(opts.relations);
  const directions = direction === 'both' ? ['in', 'out'] : [direction];
  const where = [
    'a.projection_id = ?',
    'a.node_id = ?',
    `a.direction IN (${directions.map(() => '?').join(',')})`,
  ];
  const params: Array<string | number> = [projection.projectionId, opts.nodeId, ...directions];
  if (relations) {
    where.push(`a.relation IN (${relations.map(() => '?').join(',')})`);
    params.push(...relations);
  }
  const rows = db
    .prepare(
      `SELECT e.edge_id, e.from_node_id, e.to_node_id, e.relation, e.count, e.confidence, e.payload_json
       FROM graph_projection_adjacency a
       JOIN graph_projection_edges e
         ON e.projection_id = a.projection_id AND e.edge_id = a.edge_id
       WHERE ${where.join(' AND ')}
       ORDER BY e.count DESC, e.from_node_id, e.to_node_id, e.relation, e.edge_id
       LIMIT ? OFFSET ?`,
    )
    .all(...params, limit + 1, offset) as unknown as EdgeRow[];
  const hasMore = rows.length > limit;
  const page = hasMore ? rows.slice(0, limit) : rows;
  const edges = page.map(toEdgeDto);
  const nodeIds = new Set<string>([opts.nodeId]);
  for (const edge of edges) {
    nodeIds.add(edge.from);
    nodeIds.add(edge.to);
  }
  const dtos = toNodeDtos(db, projection.projectionId, nodeIds, edges, modules);
  const center = dtos.find((n) => n.id === opts.nodeId) ?? null;
  const nodes = dtos.filter((n) => n.id !== opts.nodeId);
  return {
    workspaceId: opts.workspaceId,
    snapshotId: projection.ref.snapshot_id,
    projectionId: projection.projectionId,
    nodeId: opts.nodeId,
    direction,
    center,
    nodes,
    edges,
    nextCursor: hasMore ? encodeCursor({ o: offset + limit }) : null,
    hasMore,
    caps: { maxLimit, returnedNodes: nodes.length, returnedEdges: edges.length },
    warnings: hasMore ? ['truncated'] : [],
  };
}
