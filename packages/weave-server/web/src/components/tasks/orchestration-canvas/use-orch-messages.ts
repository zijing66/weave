import { useCallback, useState } from 'react';
import type { Harness } from '@weavecode/core/harness';
import { api, type MessagingCapability, type SessionRow } from '@/lib/api';
import { sessionLabel } from '@/lib/hook-payload';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import type { TFunc } from '@/i18n/t';

export interface MessagesTarget {
  sessionId: string;
  projectId: number;
  label: string;
  projectLabel: string;
  capability: MessagingCapability;
  minimized: boolean;
}

/** 对话弹窗域：节点卡片「看对话」目标 + 中断动作反馈。 */
export function useOrchMessages({
  sessionById,
  capabilityMap,
  projectName,
  fb,
  t,
  show,
}: {
  sessionById: ReadonlyMap<string, SessionRow>;
  capabilityMap: ReadonlyMap<Harness, MessagingCapability>;
  projectName: (id: number | null) => string;
  fb: ActionFeedback;
  t: TFunc;
  show: (kind: 'success' | 'error', msg: string) => void;
}) {
  const [messagesTarget, setMessagesTarget] = useState<MessagesTarget | null>(null);

  const onInterrupt = useCallback(
    (sessionId: string): void => {
      void fb.run(
        `interrupt:${sessionId}`,
        async () => {
          await api.interruptSession(sessionId);
          show('success', t('tasks.stopOk'));
        },
        { fail: (e) => t('tasks.stopFail', { error: errorText(e) }) },
      );
    },
    [fb, t, show],
  );
  const interruptStateOf = useCallback(
    (sessionId: string) => fb.stateOf(`interrupt:${sessionId}`),
    [fb],
  );
  const openMessages = useCallback(
    (sessionId: string): void => {
      const row = sessionById.get(sessionId);
      const capability = row?.harness != null ? capabilityMap.get(row.harness) : undefined;
      if (!row || !capability) return;
      setMessagesTarget({
        sessionId,
        projectId: row.projectId ?? 0,
        label: sessionLabel(row.title, sessionId),
        projectLabel: projectName(row.projectId),
        capability,
        minimized: false,
      });
    },
    [sessionById, capabilityMap, projectName],
  );

  return { messagesTarget, setMessagesTarget, openMessages, onInterrupt, interruptStateOf };
}
