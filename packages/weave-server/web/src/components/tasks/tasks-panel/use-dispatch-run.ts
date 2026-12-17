import { useState } from 'react';
import { api, type SessionRow } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useBackPop } from '@/lib/back-pop';
import { sessionLabel } from '@/lib/hook-payload';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';

export function useDispatchRun({
  fb,
  sessions,
  refreshStatus,
}: {
  fb: ActionFeedback;
  sessions: SessionRow[] | null;
  refreshStatus: () => Promise<string | null>;
}) {
  const t = useT();
  const [pendingRun, setPendingRun] = useState<{
    dispatchId: number;
    sessionId: string;
    sessionLabel: string;
  } | null>(null);
  // 移动端返回键/侧滑逐层退：拖拽执行确认 → 事件链弹窗（后挂的先退）
  useBackPop(pendingRun != null, () => {
    setPendingRun(null);
    return true;
  });

  const onDropDispatch = (dispatchId: number, sessionId: string): void => {
    const session = (sessions ?? []).find((s) => s.sessionId === sessionId);
    setPendingRun({
      dispatchId,
      sessionId,
      sessionLabel: sessionLabel(session?.title ?? null, sessionId),
    });
  };

  /** 拖拽确认执行：与待派发行内按钮同一把 fb 键——同 tick 连点/弹窗内连点都
      只 POST 一次（弹窗点击即关，按钮先于 await 卸载，天然也只有一次）。 */
  const confirmRun = (): void => {
    if (!pendingRun) return;
    const { dispatchId, sessionId } = pendingRun;
    setPendingRun(null);
    void fb.run(
      `dispatch:${dispatchId}`,
      async () => {
        await api.runHookDispatch(dispatchId, sessionId);
        await refreshStatus();
      },
      { fail: (e) => t('tasks.dispatchRunFailed', { error: errorText(e) }) },
    );
  };
  const cancelPendingRun = (): void => setPendingRun(null);

  return { pendingRun, onDropDispatch, confirmRun, cancelPendingRun };
}
