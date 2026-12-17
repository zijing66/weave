import { useCallback, useMemo } from 'react';
import type { SessionRow } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import type { TFunc } from '@/i18n/t';
import { graphDirections, type OrchDraft } from '../orchestration-graph';

/** 节点显示名：session 用会话标题，webhook/trigger/memory 用端点角色名。 */
export function useOrchNodeLabel(
  draft: OrchDraft | null,
  sessionById: ReadonlyMap<string, SessionRow>,
  t: TFunc,
): (nodeId: string) => string {
  const entryIds = useMemo(
    () => (draft ? new Set(graphDirections(draft.nodes, draft.edges).entries.map((n) => n.id)) : null),
    [draft],
  );
  return useCallback(
    (nodeId: string): string => {
      if (nodeId.startsWith('w:')) {
        return t(entryIds?.has(nodeId) ? 'orch.webhookEntry' : 'orch.webhookExit');
      }
      if (nodeId.startsWith('t:')) return t('orch.triggerNode');
      if (nodeId.startsWith('m:')) return t('orch.memoryNode');
      return sessionLabel(sessionById.get(nodeId)?.title ?? null, nodeId);
    },
    [entryIds, sessionById, t],
  );
}
