import Graph from 'graphology';
import Sigma from 'sigma';
import type { ArchitectureGraphEdge, ArchitectureGraphNode } from '@/lib/api';
import { layoutGraphNodes } from './graph-model';
import type { GraphRenderData, GraphRenderer, GraphRendererOptions } from './graph-renderer';

const PALETTE = {
  dark: {
    module: '#38bdf8',
    package: '#94a3b8',
    external: '#64748b',
    entry: '#a78bfa',
    selected: '#f59e0b',
    edge: 'rgba(100,116,139,0.55)',
    edgeUnresolved: 'rgba(100,116,139,0.25)',
    edgeActive: '#38bdf8',
    label: '#e5e7eb',
  },
  light: {
    module: '#0284c7',
    package: '#64748b',
    external: '#94a3b8',
    entry: '#7c3aed',
    selected: '#d97706',
    edge: 'rgba(100,116,139,0.45)',
    edgeUnresolved: 'rgba(100,116,139,0.2)',
    edgeActive: '#0284c7',
    label: '#1f2937',
  },
};

function nodeColor(kind: ArchitectureGraphNode['kind'], theme: 'light' | 'dark'): string {
  return PALETTE[theme][kind] ?? PALETTE[theme].package;
}

function edgeTone(edge: ArchitectureGraphEdge, theme: 'light' | 'dark'): string {
  return edge.resolutionStatus === 'resolved' ? PALETTE[theme].edge : PALETTE[theme].edgeUnresolved;
}

export class SigmaGraphRenderer implements GraphRenderer {
  private graph: Graph = new Graph({ multi: true, type: 'directed' });
  private readonly sigma: Sigma;
  private readonly theme: 'light' | 'dark';
  private selectedId: string | null;
  private nodeKind = new Map<string, ArchitectureGraphNode['kind']>();
  private edgeRelation = new Map<string, string>();
  private edgeResolved = new Map<string, boolean>();

  constructor(container: HTMLElement, options: GraphRendererOptions) {
    this.theme = options.theme;
    this.selectedId = options.selectedId;
    this.sigma = new Sigma(this.graph, container, {
      settings: {
        renderEdgeLabels: false,
        hideEdgesOnMove: true,
        labelRenderedSizeThreshold: 6,
        minCameraRatio: 0.05,
        maxCameraRatio: 4,
        allowInvalidContainer: true,
      },
      nodeReducer: (node, data) => {
        const kind = this.nodeKind.get(node) ?? 'package';
        const selected = this.selectedId === node;
        const hasSelected = this.selectedId !== null && this.graph.hasNode(this.selectedId);
        const neighbors = hasSelected ? new Set(this.graph.neighbors(this.selectedId!)) : null;
        const adjacent = selected || (neighbors ? neighbors.has(node) : true);
        return {
          ...data,
          color: selected ? PALETTE[this.theme].selected : nodeColor(kind, this.theme),
          size: selected ? (data.size ?? 8) + 5 : data.size,
          label: adjacent ? data.label : '',
        };
      },
      edgeReducer: (edge, data) => {
        if (!this.graph.hasEdge(edge)) return data;
        const resolved = this.edgeResolved.get(edge) ?? true;
        const source = this.graph.source(edge);
        const target = this.graph.target(edge);
        const active = !this.selectedId || source === this.selectedId || target === this.selectedId;
        return {
          ...data,
          color: active && this.selectedId ? PALETTE[this.theme].edgeActive : resolved ? PALETTE[this.theme].edge : PALETTE[this.theme].edgeUnresolved,
          size: active && this.selectedId ? 2 : 1,
          label: this.selectedId ? this.edgeRelation.get(edge) ?? '' : '',
        };
      },
    });
    this.sigma.on('clickNode', ({ node }) => options.onSelect(node));
    this.sigma.on('clickStage', () => options.onSelect(null));
  }

  setData(data: GraphRenderData): void {
    const nextGraph = new Graph({ multi: true, type: 'directed' });
    const nodeKind = new Map<string, ArchitectureGraphNode['kind']>();
    const edgeRelation = new Map<string, string>();
    const edgeResolved = new Map<string, boolean>();
    const positions = layoutGraphNodes(data.nodes);
    const degree = new Map<string, number>();
    for (const edge of data.edges) {
      degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
      degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
    }
    for (const node of data.nodes) {
      const position = positions.get(node.id) ?? { x: 0, y: 0 };
      nodeKind.set(node.id, node.kind);
      nextGraph.addNode(node.id, {
        x: position.x,
        y: position.y,
        label: node.status ? `${node.name} · ${node.status}` : node.name,
        size: 6 + Math.min(8, (degree.get(node.id) ?? 0) * 0.8),
        color: nodeColor(node.kind, this.theme),
        forceLabel: node.kind === 'module',
      });
    }
    let fallback = 0;
    for (const edge of data.edges) {
      if (!nextGraph.hasNode(edge.from) || !nextGraph.hasNode(edge.to)) continue;
      const key = edge.id ?? `${edge.from}\u0000${edge.to}\u0000${edge.relation}\u0000${fallback++}`;
      if (nextGraph.hasEdge(key)) continue;
      edgeRelation.set(key, edge.relation);
      edgeResolved.set(key, edge.resolutionStatus === 'resolved');
      nextGraph.addEdgeWithKey(key, edge.from, edge.to, {
        color: edgeTone(edge, this.theme),
        size: 1,
        label: edge.relation,
      });
    }
    this.graph = nextGraph;
    this.nodeKind = nodeKind;
    this.edgeRelation = edgeRelation;
    this.edgeResolved = edgeResolved;
    this.sigma.setGraph(nextGraph);
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
    this.sigma.refresh();
  }

  resize(): void {
    this.sigma.refresh();
  }

  destroy(): void {
    this.sigma.kill();
  }
}
