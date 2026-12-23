/// <reference lib="webworker" />
import type { ArchitectureGraphNode } from '@/lib/api';
import { layoutGraphNodes } from './graph-model';

interface LayoutRequest {
  requestId: number;
  nodes: Array<Pick<ArchitectureGraphNode, 'id' | 'kind'>>;
}

const ctx = self as unknown as DedicatedWorkerGlobalScope;

ctx.onmessage = (event: MessageEvent<LayoutRequest>) => {
  const { requestId, nodes } = event.data;
  ctx.postMessage({ requestId, positions: Object.fromEntries(layoutGraphNodes(nodes)) });
};
