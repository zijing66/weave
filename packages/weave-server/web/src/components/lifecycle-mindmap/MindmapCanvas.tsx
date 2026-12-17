import { useCallback, useEffect, useMemo, useRef } from 'react';
import {
  Controls,
  MarkerType,
  ReactFlow,
  type Edge,
  type ReactFlowInstance,
} from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { CanvasBackground } from '@/components/CanvasBackground';
import type { LaidEdge, LaidNode, RuleInfo } from './layout';
import { COL_W, NODE_H, NODE_W } from './layout';
import { RunningGroupsCtx, nodeTypes, type MindmapFlowNode } from './MindmapNode';
import { edgeTypes, flowEdgesOf } from './MindmapEdge';

/**
 * 画布与视口交互：布局结果 → ReactFlow 节点/边；展开/折叠重布局后把被操作的
 * 节点平移到视口中心（保持当前 zoom），SSE 重拉不重复居中。
 */
export function MindmapCanvas({
  laid,
  onToggle,
  flashKey,
  ruleInfo,
  runningGroups,
  answerable,
  onOpenAnswer,
  onOpenDetail,
  focusGroupId,
}: {
  laid: { nodes: LaidNode[]; edges: LaidEdge[] };
  onToggle: (key: string) => void;
  flashKey: string | null;
  ruleInfo: ReadonlyMap<string, RuleInfo>;
  runningGroups: ReadonlySet<string>;
  answerable?: boolean;
  onOpenAnswer?: () => void;
  onOpenDetail: (node: LaidNode) => void;
  focusGroupId?: string;
}) {
  const instRef = useRef<ReactFlowInstance<MindmapFlowNode, Edge> | null>(null);
  /** 最近一次 toggle 的节点 key——布局重算后把该节点平移至视口中心。 */
  const centerKeyRef = useRef<string | null>(null);

  const toggle = useCallback(
    (key: string) => {
      centerKeyRef.current = key;
      onToggle(key);
    },
    [onToggle],
  );

  // 展开/折叠重布局后：把被操作的节点置于视口中心（替代全图 fitView——
  // 缩到全图会把刚展开的细节压到边角）。保持当前 zoom 只平移（setCenter
  // 缺省 zoom 会跳 maxZoom，必须显式传）；key 一次性消费，SSE 重拉不重复居中。
  useEffect(() => {
    const key = centerKeyRef.current;
    if (!key) return;
    centerKeyRef.current = null;
    const n = laid.nodes.find((x) => x.key === key);
    const inst = instRef.current;
    if (!n || !inst) return;
    inst.setCenter(n.depth * COL_W + NODE_W / 2, n.y + NODE_H / 2, {
      zoom: inst.getZoom(),
      duration: 250,
    });
  }, [laid]);

  const flowNodes: MindmapFlowNode[] = useMemo(
    () =>
      laid.nodes.map((n) => ({
        id: n.key,
        type: 'mindmap',
        position: { x: n.depth * COL_W, y: n.y },
        data: {
          node: n,
          flash: flashKey === n.key,
          ruleName: n.dispatch ? (ruleInfo.get(n.dispatch.ruleId)?.name ?? undefined) : undefined,
          onToggle: toggle,
          onOpenDetail,
          answerable: n.kind === 'group' && (answerable ?? false),
          onOpenAnswer,
        },
        draggable: true,
      })),
    [laid.nodes, flashKey, ruleInfo, toggle, onOpenDetail, answerable, onOpenAnswer],
  );
  const flowEdges: Edge[] = useMemo(() => flowEdgesOf(laid.edges), [laid.edges]);

  return (
    <RunningGroupsCtx.Provider value={runningGroups}>
      <ReactFlow
        onInit={(inst) => {
          instRef.current = inst as ReactFlowInstance<MindmapFlowNode, Edge>;
        }}
        nodes={flowNodes}
        edges={flowEdges}
        nodeTypes={nodeTypes}
        edgeTypes={edgeTypes}
        // 单组动辄上百事件：首帧停在顶部 0.75 倍（节点可读、连线可见）；
        // 会话模式首帧 fitView 全图。之后的展开/折叠由 setCenter 把被
        // 操作节点平移到视口中心（保持 zoom），不重挂不全图缩放。
        fitView={!focusGroupId}
        fitViewOptions={{ maxZoom: 1, padding: 0.12 }}
        {...(focusGroupId ? { defaultViewport: { x: 24, y: 12, zoom: 0.75 } } : {})}
        minZoom={0.15}
        maxZoom={1.5}
        nodesDraggable
        nodesConnectable={false}
        deleteKeyCode={null}
        defaultEdgeOptions={{
          type: 'smoothstep',
          markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
          style: { stroke: 'rgba(96,165,250,0.8)', strokeWidth: 2 },
        }}
      >
        <CanvasBackground />
        <Controls showInteractive={false} />
      </ReactFlow>
    </RunningGroupsCtx.Provider>
  );
}
