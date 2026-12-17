import { api, type PendingQuestionEntry } from '@/lib/api';
import { useT } from '@/i18n/I18nProvider';
import { errorText, useActionFeedback } from '@/lib/action-feedback';
import { QuestionAnswer } from '../QuestionAnswer';

/** 待答作答弹窗（组件自带，主窗/弹出窗同一枚）：数据走独立 API。 */
export function ChainAnswerDialog({
  sessionId,
  label,
  entry,
  refreshStatus,
  onClose,
}: {
  sessionId: string;
  label: string;
  entry: PendingQuestionEntry;
  refreshStatus: () => Promise<string | null>;
  onClose: () => void;
}) {
  const t = useT();
  const fb = useActionFeedback();
  return (
    <QuestionAnswer
      label={label}
      entry={entry}
      busy={fb.stateOf(`answer:${sessionId}`) === 'loading'}
      onAnswer={(answers) => {
        void fb.run(
          `answer:${sessionId}`,
          async () => {
            await api.answerQuestion(sessionId, answers);
            await refreshStatus();
          },
          { fail: (e) => t('tasks.answerFailed', { error: errorText(e) }) },
        );
      }}
      onClose={onClose}
    />
  );
}
