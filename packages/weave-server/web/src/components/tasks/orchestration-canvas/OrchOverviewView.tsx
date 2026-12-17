import { Controls, Panel, ReactFlow, type Edge, type Node } from '@xyflow/react';
import type { OrchestrationRow, SessionRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { CanvasBackground } from '@/components/CanvasBackground';
import { edgeTypes, nodeTypes, type LiveRun } from '../orchestration-canvas-nodes';
import type { MergedOrchEdge } from '../orchestration-graph';
import type { Editing } from '../orchestration-canvas-nodes';
import { OrchOverviewToolbar } from './OrchOverviewToolbar';
import { OrchOverviewPanels } from './OrchOverviewPanels';

/** 总览画布（默认面）：所有编排合并成一张图，只读；编辑入口在首节点卡片上。 */
export function OrchOverviewView({
  overviewFlowNodes,
  overviewFlowEdges,
  orchNodeIdOf,
  pickEntry,
  setEdgeInfo,
  setEntryPick,
  overview,
  list,
  editing,
  setEditing,
  projectId,
  liveRuns,
  refreshList,
  refreshRuns,
  orchQuery,
  setOrchQuery,
  projectQuery,
  setProjectQuery,
  sessionQuery,
  setSessionQuery,
  groupProjects,
  lrMode,
  setLrMode,
  entryPick,
  edgeInfo,
  entryOrchestrations,
  enterOrchestration,
  sessionById,
  nodeLabel,
}: {
  overviewFlowNodes: Node[];
  overviewFlowEdges: Edge[];
  orchNodeIdOf: (flowNodeId: string | undefined) => string | null;
  pickEntry: (nodeId: string | null) => void;
  setEdgeInfo: (value: string | null) => void;
  setEntryPick: (value: string | null) => void;
  overview: {
    nodes: unknown[];
    edges: MergedOrchEdge[];
  };
  list: OrchestrationRow[] | null;
  editing: Editing | null;
  setEditing: (editing: Editing | null) => void;
  projectId: number | null;
  liveRuns: ReadonlyMap<number, LiveRun>;
  refreshList: () => Promise<void>;
  refreshRuns: () => Promise<void>;
  orchQuery: string;
  setOrchQuery: (value: string) => void;
  projectQuery: string;
  setProjectQuery: (value: string) => void;
  sessionQuery: string;
  setSessionQuery: (value: string) => void;
  groupProjects: boolean;
  lrMode: boolean;
  setLrMode: (updater: (value: boolean) => boolean) => void;
  entryPick: string | null;
  edgeInfo: string | null;
  entryOrchestrations: (nodeId: string) => OrchestrationRow[];
  enterOrchestration: (row: OrchestrationRow) => void;
  sessionById: ReadonlyMap<string, SessionRow>;
  nodeLabel: (nodeId: string) => string;
}) {
  const t = useT();
  return (
    <ReactFlow
      key="overview"
      nodes={overviewFlowNodes}
      edges={overviewFlowEdges}
      nodeTypes={nodeTypes}
      edgeTypes={edgeTypes}
      fitView
      fitViewOptions={{ maxZoom: 1, padding: 0.12 }}
      minZoom={0.15}
      maxZoom={1.5}
      nodesDraggable={false}
      nodesConnectable={false}
      deleteKeyCode={null}
      onNodeClick={(_, node) => pickEntry(orchNodeIdOf(node.id))}
      onEdgeClick={(_, edge) => setEdgeInfo(edge.id)}
      onPaneClick={() => {
        setEntryPick(null);
        setEdgeInfo(null);
      }}
    >
      <CanvasBackground />
      <Controls showInteractive={false} />
      <OrchOverviewToolbar
        entryPick={entryPick}
        edgeInfo={edgeInfo}
        liveRuns={liveRuns}
        refreshList={refreshList}
        refreshRuns={refreshRuns}
        editing={editing}
        list={list}
        setEditing={setEditing}
        projectId={projectId}
        orchQuery={orchQuery}
        setOrchQuery={setOrchQuery}
        projectQuery={projectQuery}
        setProjectQuery={setProjectQuery}
        sessionQuery={sessionQuery}
        setSessionQuery={setSessionQuery}
        groupProjects={groupProjects}
        lrMode={lrMode}
        setLrMode={setLrMode}
        overview={overview}
      />
      <OrchOverviewPanels
        entryPick={entryPick}
        setEntryPick={setEntryPick}
        sessionById={sessionById}
        entryOrchestrations={entryOrchestrations}
        enterOrchestration={enterOrchestration}
        projectId={projectId}
        setEditing={setEditing}
        edgeInfo={edgeInfo}
        setEdgeInfo={setEdgeInfo}
        overview={overview}
        nodeLabel={nodeLabel}
        list={list}
      />
      <Panel position="bottom-center" className="pointer-events-none max-w-[70%]">
        <p className="min-w-0 truncate text-11 text-neutral-600">
          {t('orch.overviewHint')}
        </p>
      </Panel>
    </ReactFlow>
  );
}
