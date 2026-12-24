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
  kind: 'module' | 'package' | 'external' | 'entry' | 'unresolved' | 'doc' | 'symbol' | 'route';
  category?: 'source' | 'external-library' | 'unresolved-local' | 'unresolved-symbol' | 'documentation' | 'route';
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
  hiddenExternalNodes?: number;
  hiddenExternalEdges?: number;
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
  hiddenExternalNodes?: number;
  hiddenExternalEdges?: number;
}

export interface GraphPatchResponse {
  workspaceId: string;
  baseProjectionId: string;
  targetProjectionId: string | null;
  baseSnapshotId: string | null;
  targetSnapshotId: string | null;
  baseSequence: number | null;
  sequence: number;
  resetRequired: boolean;
  reason?: string;
  operations: {
    upsertNodes: GraphNodeDto[];
    removeNodeIds: string[];
    upsertEdges: GraphEdgeDto[];
    removeEdgeIds: string[];
  };
  truncated: boolean;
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
      kind: node.kind,
      ...(node.category ? { category: node.category } : {}),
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
  readOnly = false,
): { ref: SnapshotProjectionRef; projectionId: string } | null {
  if (!snapshotId) return null;
  const ref = snapshotProjectionRef(db, snapshotId);
  if (!ref) return null;
  const projectionId = ensureDependencyProjection(db, ref, modules, 'module', readOnly);
  return { ref, projectionId };
}

function hiddenExternalCounts(
  db: DatabaseSync,
  projectionId: string,
  relations: string[] | undefined,
): { nodes: number; edges: number } {
  const nodeRow = db
    .prepare("SELECT COUNT(*) AS n FROM graph_projection_nodes WHERE projection_id = ? AND kind = 'external'")
    .get(projectionId) as { n: number } | undefined;
  const relationSql = relations ? ` AND e.relation IN (${relations.map(() => '?').join(',')})` : '';
  const edgeRow = db
    .prepare(
      `SELECT COUNT(*) AS n FROM graph_projection_edges e
       WHERE e.projection_id = ?${relationSql}
         AND (
           EXISTS (SELECT 1 FROM graph_projection_nodes n WHERE n.projection_id = e.projection_id AND n.node_id = e.from_node_id AND n.kind = 'external')
           OR EXISTS (SELECT 1 FROM graph_projection_nodes n WHERE n.projection_id = e.projection_id AND n.node_id = e.to_node_id AND n.kind = 'external')
         )`,
    )
    .get(projectionId, ...(relations ?? [])) as { n: number } | undefined;
  return { nodes: Number(nodeRow?.n ?? 0), edges: Number(edgeRow?.n ?? 0) };
}

export function buildGraphBootstrap(
  db: DatabaseSync,
  snapshotId: string | null,
  modules: ArchitectureModule[],
  opts: { workspaceId: string; relations?: string; limit?: number; cursor?: string | null; readOnly?: boolean; includeExternal?: boolean },
): GraphBootstrapResponse {
  const maxLimit = MAX_GRAPH_LIMIT;
  const limit = Math.max(1, Math.min(opts.limit ?? 200, maxLimit));
  const projection = ensureProjectionForSnapshot(db, snapshotId, modules, opts.readOnly === true);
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
  if (opts.includeExternal === false) {
    where.push(
      "NOT EXISTS (SELECT 1 FROM graph_projection_nodes n WHERE n.projection_id = graph_projection_edges.projection_id AND n.node_id = graph_projection_edges.from_node_id AND n.kind = 'external')",
    );
    where.push(
      "NOT EXISTS (SELECT 1 FROM graph_projection_nodes n WHERE n.projection_id = graph_projection_edges.projection_id AND n.node_id = graph_projection_edges.to_node_id AND n.kind = 'external')",
    );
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
  const hidden = opts.includeExternal === false ? hiddenExternalCounts(db, projection.projectionId, relations) : null;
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
    ...(hidden ? { hiddenExternalNodes: hidden.nodes, hiddenExternalEdges: hidden.edges } : {}),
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
    readOnly?: boolean;
    includeExternal?: boolean;
  },
): GraphExpandResponse {
  const direction = opts.direction ?? 'both';
  const maxLimit = MAX_GRAPH_LIMIT;
  const limit = Math.max(1, Math.min(opts.limit ?? 100, maxLimit));
  const projection = ensureProjectionForSnapshot(db, snapshotId, modules, opts.readOnly === true);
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
  if (opts.includeExternal === false) {
    where.push(
      "NOT EXISTS (SELECT 1 FROM graph_projection_nodes n WHERE n.projection_id = e.projection_id AND n.node_id = e.from_node_id AND n.kind = 'external')",
    );
    where.push(
      "NOT EXISTS (SELECT 1 FROM graph_projection_nodes n WHERE n.projection_id = e.projection_id AND n.node_id = e.to_node_id AND n.kind = 'external')",
    );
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
  const hidden = opts.includeExternal === false ? hiddenExternalCounts(db, projection.projectionId, relations) : null;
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
    ...(hidden ? { hiddenExternalNodes: hidden.nodes, hiddenExternalEdges: hidden.edges } : {}),
  };
}

interface ProjectionMetaRow {
  projection_id: string;
  project_id: number;
  workspace_id: string;
  snapshot_id: string;
  projection_type: string;
  config_hash: string;
  created_at: string;
}

interface ProjectionNodeRow {
  node_id: string;
  payload_json: string;
}

interface ProjectionEdgeRow extends EdgeRow {
  edge_id: string;
  from_node_id: string;
  to_node_id: string;
  relation: string;
  count: number;
  confidence: number;
  payload_json: string;
}

function projectionSequence(createdAt: string | null | undefined): number {
  const parsed = createdAt ? Date.parse(createdAt) : NaN;
  return Number.isFinite(parsed) ? parsed : 0;
}

export function buildGraphPatch(
  db: DatabaseSync,
  snapshotId: string | null,
  modules: ArchitectureModule[],
  opts: { workspaceId: string; baseProjectionId: string; relations?: string; readOnly?: boolean; includeExternal?: boolean },
): GraphPatchResponse {
  const target = ensureProjectionForSnapshot(db, snapshotId, modules, opts.readOnly === true);
  if (!target) {
    return {
      workspaceId: opts.workspaceId,
      baseProjectionId: opts.baseProjectionId,
      targetProjectionId: null,
      baseSnapshotId: null,
      targetSnapshotId: null,
      baseSequence: null,
      sequence: 0,
      resetRequired: true,
      reason: 'index-not-ready',
      operations: { upsertNodes: [], removeNodeIds: [], upsertEdges: [], removeEdgeIds: [] },
      truncated: false,
    };
  }
  const base = db
    .prepare(
      `SELECT projection_id, project_id, workspace_id, snapshot_id, projection_type, config_hash, created_at
       FROM graph_projections WHERE projection_id = ?`,
    )
    .get(opts.baseProjectionId) as ProjectionMetaRow | undefined;
  const targetSequence = (() => {
    const row = db
      .prepare('SELECT created_at FROM graph_projections WHERE projection_id = ?')
      .get(target.projectionId) as { created_at?: string } | undefined;
    return projectionSequence(row?.created_at);
  })();
  const empty = {
    upsertNodes: [] as GraphNodeDto[],
    removeNodeIds: [] as string[],
    upsertEdges: [] as GraphEdgeDto[],
    removeEdgeIds: [] as string[],
  };
  if (
    !base ||
    base.project_id !== target.ref.project_id ||
    base.workspace_id !== target.ref.workspace_id ||
    base.projection_type !== 'module-deps'
  ) {
    return {
      workspaceId: opts.workspaceId,
      baseProjectionId: opts.baseProjectionId,
      targetProjectionId: target.projectionId,
      baseSnapshotId: base?.snapshot_id ?? null,
      targetSnapshotId: target.ref.snapshot_id,
      baseSequence: base ? projectionSequence(base.created_at) : null,
      sequence: targetSequence,
      resetRequired: true,
      reason: 'base-projection-not-found',
      operations: empty,
      truncated: false,
    };
  }
  if (opts.baseProjectionId === target.projectionId) {
    return {
      workspaceId: opts.workspaceId,
      baseProjectionId: opts.baseProjectionId,
      targetProjectionId: target.projectionId,
      baseSnapshotId: base.snapshot_id,
      targetSnapshotId: target.ref.snapshot_id,
      baseSequence: projectionSequence(base.created_at),
      sequence: targetSequence,
      resetRequired: false,
      operations: empty,
      truncated: false,
    };
  }

  const loadNodes = (projectionId: string): Map<string, ProjectionNodeRow> =>
    new Map(
      (
        db
          .prepare('SELECT node_id, payload_json FROM graph_projection_nodes WHERE projection_id = ?')
          .all(projectionId) as unknown as ProjectionNodeRow[]
      ).map((row) => [row.node_id, row]),
    );
  const loadEdges = (projectionId: string): Map<string, ProjectionEdgeRow> => {
    const relationSet = new Set(parseRelations(opts.relations) ?? []);
    const rows = (
      db
        .prepare(
          `SELECT edge_id, from_node_id, to_node_id, relation, count, confidence, payload_json
           FROM graph_projection_edges WHERE projection_id = ?`,
        )
        .all(projectionId) as unknown as ProjectionEdgeRow[]
    ).filter((row) => relationSet.size === 0 || relationSet.has(row.relation));
    return new Map(rows.map((row) => [row.edge_id, row]));
  };
  const isExternalNode = (row: ProjectionNodeRow): boolean => {
    try {
      const payload = JSON.parse(row.payload_json) as { kind?: string; category?: string };
      return payload.kind === 'external' || payload.category === 'external-library';
    } catch {
      return false;
    }
  };
  const filterHidden = (
    nodes: Map<string, ProjectionNodeRow>,
    edges: Map<string, ProjectionEdgeRow>,
  ): void => {
    if (opts.includeExternal !== false) return;
    for (const [id, node] of nodes) {
      if (isExternalNode(node)) nodes.delete(id);
    }
    for (const [id, edge] of edges) {
      if (!nodes.has(edge.from_node_id) || !nodes.has(edge.to_node_id)) edges.delete(id);
    }
  };
  const baseNodes = loadNodes(base.projection_id);
  const targetNodes = loadNodes(target.projectionId);
  const baseEdges = loadEdges(base.projection_id);
  const targetEdges = loadEdges(target.projectionId);
  filterHidden(baseNodes, baseEdges);
  filterHidden(targetNodes, targetEdges);

  const removeNodeIds: string[] = [];
  const upsertNodeIds: string[] = [];
  for (const [id, node] of baseNodes) {
    const next = targetNodes.get(id);
    if (!next) removeNodeIds.push(id);
    else if (next.payload_json !== node.payload_json) upsertNodeIds.push(id);
  }
  for (const id of targetNodes.keys()) {
    if (!baseNodes.has(id)) upsertNodeIds.push(id);
  }
  const upsertEdgeIds: string[] = [];
  const removeEdgeSet = new Set<string>();
  for (const [id, edge] of baseEdges) {
    const next = targetEdges.get(id);
    if (!next) removeEdgeSet.add(id);
    else if (next.payload_json !== edge.payload_json) upsertEdgeIds.push(id);
  }
  for (const [id, edge] of targetEdges) {
    if (!baseEdges.has(id)) upsertEdgeIds.push(id);
    else if (baseEdges.get(id)!.payload_json !== edge.payload_json) {
      if (!upsertEdgeIds.includes(id)) upsertEdgeIds.push(id);
    }
  }
  const removedNodes = new Set(removeNodeIds);
  for (const edge of baseEdges.values()) {
    if (removedNodes.has(edge.from_node_id) || removedNodes.has(edge.to_node_id)) {
      removeEdgeSet.add(edge.edge_id);
    }
  }
  const operationsCount = upsertNodeIds.length + removeNodeIds.length + upsertEdgeIds.length + removeEdgeSet.size;
  if (operationsCount > 5000) {
    return {
      workspaceId: opts.workspaceId,
      baseProjectionId: opts.baseProjectionId,
      targetProjectionId: target.projectionId,
      baseSnapshotId: base.snapshot_id,
      targetSnapshotId: target.ref.snapshot_id,
      baseSequence: projectionSequence(base.created_at),
      sequence: targetSequence,
      resetRequired: true,
      reason: 'too-many-operations',
      operations: empty,
      truncated: true,
    };
  }
  const allTargetEdgeDtos = [...targetEdges.values()].map(toEdgeDto);
  const upsertEdges = upsertEdgeIds
    .map((id) => targetEdges.get(id))
    .filter((row): row is ProjectionEdgeRow => Boolean(row))
    .map(toEdgeDto);
  const upsertNodes = toNodeDtos(
    db,
    target.projectionId,
    new Set(upsertNodeIds),
    allTargetEdgeDtos,
    modules,
  );
  return {
    workspaceId: opts.workspaceId,
    baseProjectionId: opts.baseProjectionId,
    targetProjectionId: target.projectionId,
    baseSnapshotId: base.snapshot_id,
    targetSnapshotId: target.ref.snapshot_id,
    baseSequence: projectionSequence(base.created_at),
    sequence: targetSequence,
    resetRequired: false,
    operations: {
      upsertNodes,
      removeNodeIds: [...removeNodeIds].sort(),
      upsertEdges,
      removeEdgeIds: [...removeEdgeSet].sort(),
    },
    truncated: false,
  };
}
