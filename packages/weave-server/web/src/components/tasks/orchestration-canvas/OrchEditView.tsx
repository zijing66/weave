import type { ReactNode } from 'react';
import { Controls, Panel, ReactFlow, type Connection, type Edge, type Node } from '@xyflow/react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { CanvasBackground } from '@/components/CanvasBackground';
import { edgeTypes, nodeTypes } from '../orchestration-canvas-nodes';

/** 编辑画布：图即编辑面 + 工具条 + 贴屏检查器 + 底部状态行。 */
export function OrchEditView({
  editingId,
  flowNodes,
  flowEdges,
  orchNodeIdOf,
  connectEdge,
  selectEdge,
  setSel,
  setEdgeError,
  statusText,
  statusWarn,
  edgeTone,
  toolbar,
  inspector,
}: {
  editingId: number | null;
  flowNodes: Node[];
  flowEdges: Edge[];
  orchNodeIdOf: (flowNodeId: string | undefined) => string | null;
  connectEdge: (connection: Connection) => void;
  selectEdge: (flowEdgeId: string) => void;
  setSel: (s: { kind: 'node' | 'edge'; id: string } | null) => void;
  setEdgeError: (e: string | null) => void;
  statusText: string;
  statusWarn: boolean;
  edgeTone: Map<string, 'new' | 'invalid'>;
  toolbar: ReactNode;
  inspector: ReactNode;
}) {
  const t = useT();
  return (
    <ReactFlow
      key={editingId ?? 'new'}
      nodes={flowNodes}
      edges={flowEdges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      fitView
      fitViewOptions={{ maxZoom: 1, padding: 0.12 }}
      minZoom={0.15}
      maxZoom={1.5}
      nodesDraggable={false}
      nodesConnectable
      deleteKeyCode={null}
      onConnect={connectEdge}
      onNodeClick={(_, node) => {
        // 点连接点 = 选中那条连线（正文/提取就在面板里改）。
        if (node.id.startsWith('h:')) {
          selectEdge(node.id);
          return;
        }
        const nodeId = orchNodeIdOf(node.id);
        if (nodeId) setSel({ kind: 'node', id: nodeId });
      }}
      onEdgeClick={(_, edge) => selectEdge(edge.id)}
      onPaneClick={() => {
        setSel(null);
        setEdgeError(null);
      }}
    >
      <CanvasBackground />
      <Controls showInteractive={false} />
      {toolbar}
      {inspector}
      {/* 状态行贴底居中：连线被拒 > 起点未定 / 校验不过 > 操作提示。 */}
      <Panel position="bottom-center" className="pointer-events-none max-w-[70%]">
        <Tooltip label={statusText} className="max-w-full">
          <p
            className={cn(
              'min-w-0 truncate text-11',
              statusWarn ? 'text-amber-400/80' : 'text-neutral-600',
            )}
          >
            {statusText}
          </p>
        </Tooltip>
        {edgeTone.size > 0 && (
          <p className="truncate text-center text-10 text-neutral-600">
            {t('orch.edgePendingHint')}
          </p>
        )}
      </Panel>
    </ReactFlow>
  );
}
