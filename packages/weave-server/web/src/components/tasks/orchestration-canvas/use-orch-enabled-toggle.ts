import { useCallback, type Dispatch, type SetStateAction } from 'react';
import { api, type OrchestrationRow } from '@/lib/api';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import type { TFunc } from '@/i18n/t';

/** 启用开关：就地更新列表行的 enabled。 */
export function useOrchEnabledToggle({
  setList,
  fb,
  t,
}: {
  setList: Dispatch<SetStateAction<OrchestrationRow[] | null>>;
  fb: ActionFeedback;
  t: TFunc;
}): (id: number, enabled: boolean) => void {
  return useCallback(
    (id: number, enabled: boolean): void => {
      void fb.run(
        'orch:enabled',
        async () => {
          const res = await api.updateOrchestration(id, { enabled: !enabled });
          setList((prev) =>
            prev?.map((row) => (row.id === id ? res.orchestration : row)) ?? prev,
          );
        },
        { fail: (e) => t('orch.saveFailed', { error: errorText(e) }) },
      );
    },
    [setList, fb, t],
  );
}
