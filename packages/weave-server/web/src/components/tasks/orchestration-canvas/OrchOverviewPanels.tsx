import { Panel } from '@xyflow/react';
import { Plus, Waypoints, X } from 'lucide-react';
import type { OrchestrationRow, SessionRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { sessionLabel } from '@/lib/hook-payload';
import { addSessionNode, type MergedOrchEdge } from '../orchestration-graph';
import {
  emptyDraft,
  orchIdOfRenderKey,
  serialize,
  type Editing,
} from '../orchestration-canvas-nodes';

/** 总览右上角面板：首节点编辑/新建入口，与连线只读信息。 */
export function OrchOverviewPanels({
  entryPick,
  setEntryPick,
  sessionById,
  entryOrchestrations,
  enterOrchestration,
  projectId,
  setEditing,
  edgeInfo,
  setEdgeInfo,
  overview,
  nodeLabel,
  list,
}: {
  entryPick: string | null;
  setEntryPick: (value: string | null) => void;
  sessionById: ReadonlyMap<string, SessionRow>;
  entryOrchestrations: (nodeId: string) => OrchestrationRow[];
  enterOrchestration: (row: OrchestrationRow) => void;
  projectId: number | null;
  setEditing: (editing: Editing | null) => void;
  edgeInfo: string | null;
  setEdgeInfo: (value: string | null) => void;
  overview: { edges: MergedOrchEdge[] } | null;
  nodeLabel: (nodeId: string) => string;
  list: OrchestrationRow[] | null;
}) {
  const t = useT();
  return (
    <>
      {/* 首节点面板：编辑以它为入口的编排，或以它为入口新建一份。 */}
      {entryPick != null && (
        <Panel
          position="top-right"
          className="nopan w-60 space-y-1.5 rounded-lg border border-edge/[0.12] bg-neutral-900/95 p-2 shadow-mac"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-100">
              {entryPick.startsWith('w:')
                ? t('orch.webhookEntry')
                : sessionLabel(sessionById.get(entryPick)?.title ?? null, entryPick)}
            </span>
            <Tooltip label={t('common.close')} side="top">
              <button
                type="button"
                onClick={() => setEntryPick(null)}
                aria-label={t('common.close')}
                className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
          {entryOrchestrations(entryPick).map((row) => (
            <button
              key={row.id}
              type="button"
              onClick={() => {
                setEntryPick(null);
                enterOrchestration(row);
              }}
              className="flex w-full items-center gap-1 rounded px-1 py-1 text-left text-11 text-neutral-200 transition-colors hover:bg-edge/[0.08]"
            >
              <Waypoints className="h-3 w-3 shrink-0 text-teal-400" />
              <span className="min-w-0 flex-1 truncate">
                {row.name || t('orch.untitled')}
              </span>
            </button>
          ))}
          {!entryPick.startsWith('w:') && (
            <button
              type="button"
              onClick={() => {
                const d = addSessionNode(emptyDraft(), entryPick);
                setEntryPick(null);
                setEditing({ id: null, draft: d, base: serialize(d), projectId: projectId ?? null });
              }}
              className="flex w-full items-center gap-1 rounded border border-dashed border-edge/[0.14] px-1 py-1 text-left text-11 text-neutral-400 transition-colors hover:bg-edge/[0.06] hover:text-neutral-200"
            >
              <Plus className="h-3 w-3 shrink-0" />
              {t('orch.newFromEntry')}
            </button>
          )}
        </Panel>
      )}
      {/* 连接点（只读）：这条线在各份编排里的正文，点各自编排去改。 */}
      {edgeInfo != null && overview != null && (
        <Panel
          position="top-right"
          className="nopan w-64 space-y-1.5 rounded-lg border border-edge/[0.12] bg-neutral-900/95 p-2 shadow-mac"
          onClick={(e) => e.stopPropagation()}
        >
          <div className="flex items-center gap-1">
            <span className="min-w-0 flex-1 truncate text-11 font-medium text-neutral-100">
              {nodeLabel(orchIdOfRenderKey(edgeInfo.split('->')[0] ?? '') ?? '')}
              {' → '}
              {nodeLabel(
                orchIdOfRenderKey(
                  edgeInfo.slice((edgeInfo.split('->')[0] ?? '').length + 2),
                ) ?? '',
              )}
            </span>
            <Tooltip label={t('common.close')} side="top">
              <button
                type="button"
                onClick={() => setEdgeInfo(null)}
                aria-label={t('common.close')}
                className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
              >
                <X className="h-3 w-3" />
              </button>
            </Tooltip>
          </div>
          {(() => {
            const [fromKey, toKey] = edgeInfo.split('->');
            const pairKey = `${orchIdOfRenderKey(fromKey ?? '')}->${orchIdOfRenderKey(toKey ?? '')}`;
            return (overview.edges.find((e) => `${e.from}->${e.to}` === pairKey)?.pairs ?? []).map(
              (pair) => {
                const name =
                  list?.find((row) => row.id === pair.orchId)?.name || t('orch.untitled');
                return (
                  <div key={`${pair.orchId}:${pair.edgeId}`} className="space-y-0.5">
                    <span className="block truncate text-11 text-neutral-500">{name}</span>
                    <p className="break-words whitespace-pre-wrap rounded bg-neutral-950 px-1.5 py-1 text-11 text-neutral-300">
                      {pair.text.trim() || t('orch.edgeTextEmpty')}
                    </p>
                  </div>
                );
              },
            );
          })()}
          <p className="text-10 leading-relaxed text-neutral-600">
            {t('orch.edgeInfoHint')}
          </p>
        </Panel>
      )}
    </>
  );
}
