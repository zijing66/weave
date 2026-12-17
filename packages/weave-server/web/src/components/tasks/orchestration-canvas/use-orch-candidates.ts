import { useMemo } from 'react';
import type { Harness } from '@weavecode/core/harness';
import type { MessagingCapability, SessionRow } from '@/lib/api';

/** 候选 = 全部受管会话（节点可跨项目，收窄到起点那一条）。 */
export function useOrchCandidates(
  sessions: readonly SessionRow[] | null | undefined,
  capabilityMap: ReadonlyMap<Harness, MessagingCapability>,
): SessionRow[] {
  return useMemo(
    () =>
      (sessions ?? []).filter((s) => {
        if (s.promptless) return false;
        const cap = s.harness != null ? capabilityMap.get(s.harness) : undefined;
        return !!cap?.prompt;
      }),
    [sessions, capabilityMap],
  );
}
