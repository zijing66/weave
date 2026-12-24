import type { ArchitectureGraphEdge, ArchitectureGraphNode } from '@/lib/api';

export interface GraphRenderData {
  nodes: ArchitectureGraphNode[];
  edges: ArchitectureGraphEdge[];
}

export interface GraphRendererOptions {
  theme: 'light' | 'dark';
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}

export interface GraphRenderer {
  setData(data: GraphRenderData, positions?: Record<string, { x: number; y: number }>): void;
  setSelected(id: string | null): void;
  setFlash(ids: string[]): void;
  resize(): void;
  zoomBy(factor: number): void;
  resetView(): void;
  fitView(): void;
  destroy(): void;
}
