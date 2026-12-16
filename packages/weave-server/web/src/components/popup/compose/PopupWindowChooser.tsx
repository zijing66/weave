import { createPortal } from 'react-dom';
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
  return createPortal(
    <div className="fixed inset-0 z-[70] flex items-center justify-center p-3 lg:p-6">
      <div className="absolute inset-0 bg-black/60" onClick={() => resolvePopupChoice(null)} />
      <div className="relative flex w-[420px] max-w-full flex-col overflow-hidden rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-edge/[0.06] px-4 frosted">
          <span className="text-sm font-semibold text-neutral-200">{t('popup.chooseTitle')}</span>
          <span className="ml-auto text-10 text-neutral-500">{kindLabel}</span>
        </header>
        <div className="flex max-h-[50vh] flex-col gap-1.5 overflow-y-auto px-4 py-3">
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
        </div>
        <footer className="flex shrink-0 items-center justify-end gap-2 border-t border-edge/[0.06] px-4 py-2.5 frosted">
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
        </footer>
      </div>
    </div>,
    document.body,
  );
}
