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
  setData(data: GraphRenderData): void;
  setSelected(id: string | null): void;
  resize(): void;
  destroy(): void;
}
