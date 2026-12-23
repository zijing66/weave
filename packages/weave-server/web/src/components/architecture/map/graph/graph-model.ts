import type {
  ArchitectureGraphBootstrapResponse,
  ArchitectureGraphEdge,
  ArchitectureGraphExpandResponse,
  ArchitectureGraphNode,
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
  for (const page of bootstrapPages) {
    for (const node of page.nodes) nodes.set(node.id, node);
    for (const edge of page.edges) edges.set(edgeKey(edge), edge);
  }
  for (const expanded of expands) {
    if (!expanded) continue;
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

export function layoutGraphNodes(nodes: ArchitectureGraphNode[]): Map<string, { x: number; y: number }> {
  const positions = new Map<string, { x: number; y: number }>();
  const ordered = [...nodes].sort((a, b) => kindRank(a.kind) - kindRank(b.kind) || a.id.localeCompare(b.id));
  const goldenAngle = Math.PI * (3 - Math.sqrt(5));
  for (let i = 0; i < ordered.length; i += 1) {
    const radius = 40 + 26 * Math.sqrt(i);
    const angle = i * goldenAngle;
    positions.set(ordered[i]!.id, { x: Math.cos(angle) * radius, y: Math.sin(angle) * radius });
  }
  return positions;
}

function kindRank(kind: ArchitectureGraphNode['kind']): number {
  if (kind === 'module') return 0;
  if (kind === 'entry') return 1;
  if (kind === 'package') return 2;
  return 3;
}
