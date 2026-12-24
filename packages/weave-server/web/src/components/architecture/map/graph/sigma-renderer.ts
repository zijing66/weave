import Graph from 'graphology';
import Sigma from 'sigma';
import type { ArchitectureGraphEdge, ArchitectureGraphNode } from '@/lib/api';
import { layoutGraphNodes } from './graph-model';
import type { GraphRenderData, GraphRenderer, GraphRendererOptions } from './graph-renderer';

const PALETTE = {
  dark: {
    project: '#f8fafc',
    module: '#38bdf8',
    package: '#94a3b8',
    external: '#64748b',
    entry: '#a78bfa',
    doc: '#22c55e',
    symbol: '#f472b6',
    route: '#f59e0b',
    selected: '#f59e0b',
    edge: 'rgba(100,116,139,0.55)',
    edgeUnresolved: 'rgba(100,116,139,0.25)',
    edgeActive: '#38bdf8',
    flash: '#f59e0b',
    flashDim: '#b45309',
    label: '#e5e7eb',
  },
  light: {
    project: '#0f172a',
    module: '#0284c7',
    package: '#64748b',
    external: '#94a3b8',
    entry: '#7c3aed',
    doc: '#16a34a',
    symbol: '#db2777',
    route: '#d97706',
    selected: '#d97706',
    edge: 'rgba(100,116,139,0.45)',
    edgeUnresolved: 'rgba(100,116,139,0.2)',
    edgeActive: '#0284c7',
    flash: '#d97706',
    flashDim: '#f59e0b',
    label: '#1f2937',
  },
};

function nodeColor(kind: ArchitectureGraphNode['kind'], theme: 'light' | 'dark'): string {
  if (kind === 'project') return PALETTE[theme].project;
  if (kind === 'module') return PALETTE[theme].module;
  if (kind === 'entry') return PALETTE[theme].entry;
  if (kind === 'doc') return PALETTE[theme].doc;
  if (kind === 'route') return PALETTE[theme].route;
  if (kind === 'symbol') return PALETTE[theme].symbol;
  if (kind === 'external' || kind === 'unresolved') return PALETTE[theme].external;
  return PALETTE[theme].package;
}

function edgeTone(edge: ArchitectureGraphEdge, theme: 'light' | 'dark'): string {
  return edge.resolutionStatus === 'resolved' ? PALETTE[theme].edge : PALETTE[theme].edgeUnresolved;
}

export class SigmaGraphRenderer implements GraphRenderer {
  private graph: Graph = new Graph({ multi: true, type: 'directed' });
  private readonly sigma: Sigma;
  private readonly theme: 'light' | 'dark';
  private selectedId: string | null;
  private selectedNeighbors: Set<string> | null = null;
  private nodeKind = new Map<string, ArchitectureGraphNode['kind']>();
  private edgeRelation = new Map<string, string>();
  private edgeResolved = new Map<string, boolean>();
  private lod: 0 | 1 | 2 = 2;
  private flashIds = new Set<string>();
  private flashOn = false;
  private flashTimer: ReturnType<typeof setInterval> | null = null;
  private homeState: { x: number; y: number; ratio: number; angle: number } | null = null;
  private homeTimer: number | null = null;
  private destroyed = false;
  private readonly onCamera = () => this.updateLod();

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
        autoRescaleContent: 'nodes',
        stagePadding: 24,
        allowInvalidContainer: true,
      },
      nodeReducer: (node, data) => {
        const kind = this.nodeKind.get(node) ?? 'package';
        const selected = this.selectedId === node;
        const flashing = this.flashIds.has(node);
        const neighbors = this.selectedNeighbors;
        const adjacent = selected || (neighbors ? neighbors.has(node) : true);
        const showLabel =
          selected ||
          flashing ||
          kind === 'project' ||
          (neighbors ? neighbors.has(node) : this.lod === 2 || (this.lod === 1 && kind === 'module'));
        return {
          ...data,
          color: selected
            ? PALETTE[this.theme].selected
            : flashing
              ? this.flashOn
                ? PALETTE[this.theme].flash
                : PALETTE[this.theme].flashDim
              : nodeColor(kind, this.theme),
          size:
            selected
              ? (data.size ?? 8) + 5
              : flashing
                ? (data.size ?? 8) + 4
                : kind === 'project'
                  ? (data.size ?? 8) + 16
                  : data.size,
          label: adjacent && showLabel ? data.label : '',
          labelColor: PALETTE[this.theme].label,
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
          labelColor: PALETTE[this.theme].label,
        };
      },
    });
    this.sigma.getCamera().on('updated', this.onCamera);
    this.sigma.on('clickNode', ({ node }) => options.onSelect(node));
    this.sigma.on('clickStage', () => options.onSelect(null));
  }

  private updateSelectedNeighbors(): void {
    this.selectedNeighbors =
      this.selectedId !== null && this.graph.hasNode(this.selectedId)
        ? new Set(this.graph.neighbors(this.selectedId))
        : null;
  }

  private updateLod(): void {
    const ratio = this.sigma.getCamera().ratio;
    const next: 0 | 1 | 2 = ratio <= 1.3 ? 2 : ratio <= 2.8 ? 1 : 0;
    if (next === this.lod) return;
    this.lod = next;
    this.sigma.refresh();
  }

  setData(data: GraphRenderData, positions?: Record<string, { x: number; y: number }>): void {
    const nextGraph = new Graph({ multi: true, type: 'directed' });
    const nodeKind = new Map<string, ArchitectureGraphNode['kind']>();
    const edgeRelation = new Map<string, string>();
    const edgeResolved = new Map<string, boolean>();
    const layout = positions ?? Object.fromEntries(layoutGraphNodes(data.nodes));
    const degree = new Map<string, number>();
    for (const edge of data.edges) {
      degree.set(edge.from, (degree.get(edge.from) ?? 0) + 1);
      degree.set(edge.to, (degree.get(edge.to) ?? 0) + 1);
    }
    for (const node of data.nodes) {
      const position = layout[node.id] ?? { x: 0, y: 0 };
      nodeKind.set(node.id, node.kind);
      nextGraph.addNode(node.id, {
        x: position.x,
        y: position.y,
        label: node.status ? `${node.name} · ${node.status}` : node.name,
        size: node.kind === 'project' ? 18 + Math.min(8, (degree.get(node.id) ?? 0) * 0.2) : 6 + Math.min(8, (degree.get(node.id) ?? 0) * 0.8),
        color: nodeColor(node.kind, this.theme),
        labelColor: PALETTE[this.theme].label,
        forceLabel: node.kind === 'project' || node.kind === 'module',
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
        labelColor: PALETTE[this.theme].label,
      });
    }
    this.graph = nextGraph;
    this.nodeKind = nodeKind;
    this.edgeRelation = edgeRelation;
    this.edgeResolved = edgeResolved;
    this.updateSelectedNeighbors();
    this.sigma.setGraph(nextGraph);
    if (!this.homeState && this.homeTimer === null) {
      this.homeTimer = window.requestAnimationFrame(() => {
        this.homeTimer = null;
        if (this.destroyed || this.homeState) return;
        this.homeState = this.sigma.getCamera().getState();
      });
    }
  }

  setSelected(id: string | null): void {
    this.selectedId = id;
    this.updateSelectedNeighbors();
    this.sigma.refresh();
  }

  setFlash(ids: string[]): void {
    const next = new Set(ids);
    if (next.size === 0) {
      this.flashIds = next;
      this.flashOn = false;
      if (this.flashTimer) clearInterval(this.flashTimer);
      this.flashTimer = null;
      this.sigma.refresh();
      return;
    }
    this.flashIds = next;
    this.flashOn = true;
    if (!this.flashTimer) {
      this.flashTimer = setInterval(() => {
        this.flashOn = !this.flashOn;
        this.sigma.refresh();
      }, 260);
    }
    this.sigma.refresh();
  }

  resize(): void {
    this.sigma.refresh();
  }

  zoomBy(factor: number): void {
    const camera = this.sigma.getCamera();
    if (factor >= 1) void camera.zoomIn({ factor, duration: 140 });
    else void camera.zoomOut({ factor: 1 / factor, duration: 140 });
  }

  resetView(): void {
    const state = this.homeState ?? { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
    void this.sigma.getCamera().animate(state, { duration: 180 });
  }

  fitView(): void {
    const state = this.homeState ?? { x: 0.5, y: 0.5, ratio: 1, angle: 0 };
    this.sigma.getCamera().setState(state);
  }

  destroy(): void {
    this.destroyed = true;
    if (this.homeTimer !== null) window.cancelAnimationFrame(this.homeTimer);
    this.homeTimer = null;
    if (this.flashTimer) clearInterval(this.flashTimer);
    this.flashTimer = null;
    this.sigma.getCamera().off('updated', this.onCamera);
    this.sigma.kill();
  }
}
