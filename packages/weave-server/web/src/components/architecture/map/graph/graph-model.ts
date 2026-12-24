import type {
  ArchitectureGraphBootstrapResponse,
  ArchitectureGraphEdge,
  ArchitectureGraphExpandResponse,
  ArchitectureGraphNode,
  ArchitectureGraphPatchResponse,
  ArchitectureSymbolSearchItem,
} from '@/lib/api';

export interface GraphData {
  nodes: ArchitectureGraphNode[];
  edges: ArchitectureGraphEdge[];
  nodeIds: string[];
  edgeIds: string[];
}

export function mergeGraphData(
  bootstrapPages: ArchitectureGraphBootstrapResponse[],
  expands: Array<ArchitectureGraphExpandResponse | undefined>,
): GraphData {
  const nodes = new Map<string, ArchitectureGraphNode>();
  const edges = new Map<string, ArchitectureGraphEdge>();
  const projectionId = bootstrapPages[0]?.projectionId ?? null;
  for (const page of bootstrapPages) {
    for (const node of page.nodes) nodes.set(node.id, node);
    for (const edge of page.edges) edges.set(edgeKey(edge), edge);
  }
  for (const expanded of expands) {
    if (!expanded) continue;
    if (projectionId && expanded.projectionId && expanded.projectionId !== projectionId) continue;
    if (expanded.center) nodes.set(expanded.center.id, expanded.center);
    for (const node of expanded.nodes) nodes.set(node.id, node);
    for (const edge of expanded.edges) edges.set(edgeKey(edge), edge);
  }
  const nodeIds = [...nodes.keys()].sort();
  const edgeIds = [...edges.keys()].sort();
  const validEdges: ArchitectureGraphEdge[] = [];
  for (const id of edgeIds) {
    const edge = edges.get(id)!;
    if (nodes.has(edge.from) && nodes.has(edge.to)) validEdges.push(edge);
  }
  return {
    nodes: nodeIds.map((id) => nodes.get(id)!),
    edges: validEdges,
    nodeIds,
    edgeIds: validEdges.map(edgeKey),
  };
}

export function edgeKey(edge: Pick<ArchitectureGraphEdge, 'from' | 'to' | 'relation' | 'id'>): string {
  return edge.id ?? `${edge.from}\u0000${edge.to}\u0000${edge.relation}`;
}

export function applyGraphPatchToPages(
  pages: ArchitectureGraphBootstrapResponse[],
  patch: ArchitectureGraphPatchResponse,
): ArchitectureGraphBootstrapResponse[] {
  if (patch.resetRequired) return pages;
  if (pages.some((page) => page.projectionId && patch.baseProjectionId && page.projectionId !== patch.baseProjectionId)) {
    return pages;
  }
  const removedNodes = new Set(patch.operations.removeNodeIds);
  const upsertNodes = new Map(patch.operations.upsertNodes.map((node) => [node.id, node]));
  const removedEdges = new Set(patch.operations.removeEdgeIds);
  const upsertEdges = new Map(patch.operations.upsertEdges.map((edge) => [edgeKey(edge), edge]));
  return pages.map((page) => {
    const nodes = new Map(page.nodes.filter((node) => !removedNodes.has(node.id)).map((node) => [node.id, node]));
    for (const node of upsertNodes.values()) {
      if (!removedNodes.has(node.id)) nodes.set(node.id, node);
    }
    const edges = new Map(
      page.edges
        .filter((edge) => !removedEdges.has(edge.id ?? edgeKey(edge)))
        .filter((edge) => !upsertEdges.has(edgeKey(edge)))
        .map((edge) => [edgeKey(edge), edge]),
    );
    for (const edge of upsertEdges.values()) edges.set(edgeKey(edge), edge);
    return {
      ...page,
      projectionId: patch.targetProjectionId ?? page.projectionId,
      snapshotId: patch.targetSnapshotId ?? page.snapshotId,
      nodes: [...nodes.values()],
      edges: [...edges.values()],
    };
  });
}

export function layoutGraphNodes(nodes: Array<Pick<ArchitectureGraphNode, 'id' | 'kind'>>): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const ordered = [...nodes].sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.id.localeCompare(b.id));
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  const root = ordered.find((node) => node.kind === 'project');
  if (root) positions.set(root.id, { x: 0, y: 0 });
  const ring = root ? ordered.filter((node) => node !== root) : ordered;
  for (let i = 0; i < ring.length; i += 1) {
    const radius = (root ? 72 : 40) + 26 * Math.sqrt(i);
    const angle = i * goldenAngle;
    positions.set(ring[i]!.id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
  }
  return positions;
}

function kindRank(kind: ArchitectureGraphNode['kind']): number {
  if (kind === 'project') return -1;
  if (kind === 'module') return 0;
  if (kind === 'entry') return 1;
  if (kind === 'package') return 2;
  if (kind === 'doc') return 3;
  if (kind === 'route') return 4;
  if (kind === 'symbol') return 5;
  return 5;
}

function prefixOfNodePath(path: string | undefined): string | null {
  if (!path) return null;
  const prefix = path.replace(/\/\*\*?$/, '').replace(/\/\*$/, '');
  return prefix.length > 0 ? prefix : null;
}

export function findGraphNodeForSymbol(
  nodes: ArchitectureGraphNode[],
  item: Pick<ArchitectureSymbolSearchItem, 'stableSymbolKey' | 'filePath' | 'kind'>,
): ArchitectureGraphNode | null {
  const exact = nodes.find((node) => node.id === `symbol:${item.stableSymbolKey}`);
  if (exact) return exact;
  const doc = nodes.find((node) => node.id === `doc:${item.filePath}`);
  if (doc) return doc;
  let best: { node: ArchitectureGraphNode; length: number } | null = null;
  for (const node of nodes) {
    if (node.kind !== 'module' && node.kind !== 'package') continue;
    const prefix = prefixOfNodePath(node.path);
    if (!prefix) continue;
    if (item.filePath !== prefix && !item.filePath.startsWith(`${prefix}/`)) continue;
    if (!best || prefix.length > best.length) best = { node, length: prefix.length };
  }
  if (best) return best.node;
  const route = nodes.find((node) => node.kind === 'route' && node.path === item.filePath);
  return route ?? null;
}
