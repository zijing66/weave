import { Dialog } from '@/components/ui/dialog';
import { useT } from '@/i18n/I18nProvider';
import { projectLabelsOf } from '../core/policy';
import { resolvePopupChoice, usePopupChoice } from '../core/chooser';

export function PopupWindowChooser() {
  const t = useT();
  const request = usePopupChoice();
  if (!request) return null;
  const kindLabel = t(
    request.kind === 'conversation'
      ? 'popup.kindConversation'
      : request.kind === 'terminal'
        ? 'popup.kindTerminal'
        : 'popup.kindPreview',
  );
  return (
    <Dialog
      open
      onClose={() => resolvePopupChoice(null)}
      zIndex={70}
      width={420}
      title={t('popup.chooseTitle')}
      showClose={false}
      headerExtra={<span className="ml-auto text-10 text-neutral-500">{kindLabel}</span>}
      bodyClassName="flex max-h-[50vh] flex-col gap-1.5 overflow-y-auto px-4 py-3"
      footer={
        <>
          <button
            type="button"
            onClick={() => resolvePopupChoice(null)}
            className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.cancel')}
          </button>
          <button
            type="button"
            onClick={() => resolvePopupChoice('new')}
            className="rounded-lg bg-blue-600 px-3 py-1.5 text-xs text-white hover:bg-blue-500"
          >
            {t('popup.newWindow')}
          </button>
        </>
      }
    >
      {request.candidates.map((candidate) => {
        const labels = projectLabelsOf(candidate);
        return (
          <button
            key={candidate.windowId}
            type="button"
            onClick={() => resolvePopupChoice(candidate)}
            className="flex items-center gap-2 rounded-lg border border-edge/[0.08] px-3 py-2 text-left text-xs text-neutral-300 transition-colors hover:border-edge/[0.2] hover:bg-edge/[0.06]"
          >
            <span className="min-w-0 flex-1 truncate">
              {labels.length > 0 ? labels.join(' · ') : kindLabel}
            </span>
            <span className="shrink-0 text-10 text-neutral-500">
              {t('popup.paneCount', { n: Object.keys(candidate.panes).length })}
            </span>
          </button>
        );
      })}
    </Dialog>
  );
}
