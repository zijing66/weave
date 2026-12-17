import { api, type PendingQuestionEntry } from '@/lib/api';
import { errorText, type ActionFeedback } from '@/lib/action-feedback';
import { useT } from '@/i18n/I18nProvider';
import { QuestionAnswer } from './QuestionAnswer';

/** pane 形态的就地作答弹窗：与主窗（SessionList 挂的那扇）同一组件，
 *  数据与提交全走独立 API——作答完成重拉清单，待答面没了弹窗自关。 */
export function ConvPaneAnswer({
  sessionId,
  label,
  entry,
  open,
  onClose,
  fb,
  refreshRow,
}: {
  sessionId: string;
  label: string;
  entry: PendingQuestionEntry | null;
  open: boolean;
  onClose: () => void;
  fb: ActionFeedback;
  refreshRow?: () => Promise<void>;
}) {
  const t = useT();
  if (!open || !entry) return null;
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
            await refreshRow?.();
          },
          { fail: (e) => t('tasks.answerFailed', { error: errorText(e) }) },
        );
      }}
      onClose={onClose}
    />
  );
}
