import { useCallback, useEffect, useState } from 'react';
import {
  api,
  type AnswerPick,
  type PendingQuestionEntry,
  type SessionRow,
} from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { sessionLabel } from '@/lib/hook-payload';

export function useSessionActions({
  fb,
  refreshStatus,
  sessions,
  selectedId,
  clearSelection,
  questionOf,
}: {
  fb: ActionFeedback;
  refreshStatus: () => Promise<string | null>;
  sessions: SessionRow[] | null;
  selectedId: string | null;
  clearSelection: () => void;
  questionOf: (sessionId: string) => PendingQuestionEntry | undefined;
}) {
  const t = useT();
  const { show } = useToast();
  const [, setError] = useState<string | null>(null);
  /** 待答弹窗目标（会话行图标与事件链组头/画布 tag 共开同一份；null = 关）。 */
  const [answerFor, setAnswerFor] = useState<string | null>(null);
  const [deleteTarget, setDeleteTarget] = useState<{ sessionId: string; label: string } | null>(null);

  // 待答面无了（答完/解除/被换掉）而弹窗已随之自关 → 目标一并归位；否则 answerFor
  // 还留着旧会话 id，该会话下次挂起会「无点击自动弹脸」。
  useEffect(() => {
    if (answerFor && !questionOf(answerFor)?.questions.length) setAnswerFor(null);
  }, [answerFor, questionOf]);

  /** 远程作答：整 call 一次提交，成功即乐观摘问（服务端口径），失败 toast
   *  （键序没进终端，可重试）。 */
  const onAnswerQuestion = useCallback(
    (sessionId: string, answers: AnswerPick[]): void => {
      void fb.run(
        `answer:${sessionId}`,
        async () => {
          await api.answerQuestion(sessionId, answers);
          await refreshStatus();
        },
        { fail: (e) => t('tasks.answerFailed', { error: errorText(e) }) },
      );
    },
    [fb, t, refreshStatus],
  );
  const answerStateOf = useCallback(
    (sessionId: string) => fb.stateOf(`answer:${sessionId}`),
    [fb],
  );

  /** 停止会话：向 pane 打一记 ESC（长工具卡住 / API 报错重试 / 模态框都吃这一记），
   *  读屏确认没停再补一记 Ctrl+C。宿主在工具执行窗口里两记都会吞——这时服务端答
   *  `confirmed:false`，就地如实说「没停」，不摆成功态。 */
  const onInterrupt = useCallback(
    (sessionId: string): void => {
      void fb.run(
        `interrupt:${sessionId}`,
        async () => {
          const r = await api.interruptSession(sessionId);
          if (r.confirmed === false) show('info', t('tasks.stopUnconfirmed'));
          else show('success', t('tasks.stopOk'));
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

  const onRename = async (sessionId: string, title: string): Promise<void> => {
    try {
      const row = await api.renameSession(sessionId, title);
      // 实际更名校验：服务器确认挂起（pendingTitle）或已直接生效（title），
      // 两者都不匹配 = 写入未落地——明确报错而不是静默显示「待生效」。
      if (row.pendingTitle !== title && row.title !== title) {
        setError(t('tasks.renameVerifyFail'));
        return;
      }
      await refreshStatus();
    } catch (e) {
      setError(e instanceof Error ? e.message : String(e));
    }
  };

  /** 删会话（手动）：先弹应用内确认（deleteTarget），确认后删（连带事件与派发）
   *  → 刷新列表 → toast。删掉的若是当前选中项，一并清选择，避免右栏挂在已消失的会话上。 */
  const handleDeleteSession = useCallback(
    (sessionId: string) => {
      const row = sessions?.find((s) => s.sessionId === sessionId);
      const label = row ? sessionLabel(row.title, row.sessionId) : sessionId.slice(0, 8);
      setDeleteTarget({ sessionId, label });
    },
    [sessions],
  );
  const confirmDeleteSession = (): void => {
    if (!deleteTarget) return;
    const { sessionId } = deleteTarget;
    setDeleteTarget(null);
    void fb.run(
      `del:${sessionId}`,
      async () => {
        const res = await api.deleteSession(sessionId);
        if (selectedId === sessionId) clearSelection();
        await refreshStatus();
        show('success', t('toast.sessionDeleted', { n: res.events }));
      },
      { fail: (e) => t('tasks.deleteFailed', { error: errorText(e) }) },
    );
  };
  const deleteStateOf = useCallback((sessionId: string) => fb.stateOf(`del:${sessionId}`), [fb]);

  return {
    onAnswerQuestion,
    answerStateOf,
    onInterrupt,
    interruptStateOf,
    onRename,
    handleDeleteSession,
    confirmDeleteSession,
    deleteStateOf,
    answerFor,
    setAnswerFor,
    deleteTarget,
    setDeleteTarget,
  };
}
