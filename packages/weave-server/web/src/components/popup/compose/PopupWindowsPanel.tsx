import { X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Tooltip } from '@/components/ui/tooltip';
import { projectLabelsOf } from '../core/policy';
import { usePopupWindows } from '../core/records';
import { focusPopupRecord } from '../core/open';
import { closePopupWindowExplicit } from '../core/window';

export function PopupWindowsPanel() {
  const t = useT();
  const { show } = useToast();
  const windows = usePopupWindows().filter((record) => record.state !== 'closing');
  if (windows.length === 0) return null;
  return (
    <div className="mx-2 mb-2 rounded-xl border border-edge/[0.08] bg-edge/[0.02] p-2">
      <p className="mb-1.5 text-10 uppercase tracking-wide text-neutral-500">{t('popup.windowsTitle')}</p>
      <ul className="space-y-1">
        {windows.map((record) => {
          const labels = projectLabelsOf(record);
          const kindLabel = t(
            record.kind === 'conversation'
              ? 'popup.kindConversation'
              : record.kind === 'terminal'
                ? 'popup.kindTerminal'
                : 'popup.kindPreview',
          );
          const minimized = record.state === 'minimized';
          return (
            <li key={record.windowId} className="flex items-center gap-1.5 text-11 text-neutral-400">
              <span className="min-w-0 flex-1 truncate">
                {kindLabel}
                {labels.length > 0 ? ` · ${labels.join(' · ')}` : ''}
                <span className="ml-1 text-neutral-600">
                  {minimized ? t('popup.stateMinimized') : t('popup.stateActive')} ·{' '}
                  {t('popup.paneCount', { n: Object.keys(record.panes).length })}
                </span>
              </span>
              <button
                type="button"
                onClick={() => {
                  if (!focusPopupRecord(record)) show('error', t('preview.popoutBlocked'));
                }}
                className="shrink-0 rounded px-1.5 py-0.5 text-10 text-emerald-300 transition-colors hover:bg-emerald-500/15"
              >
                {minimized ? t('popup.reopen') : t('popup.focus')}
              </button>
              <Tooltip label={t('popup.close')}>
                <button
                  type="button"
                  aria-label={t('popup.close')}
                  onClick={() => {
                    for (const pane of Object.values(record.panes)) {
                      if (pane.kind === 'conversation') {
                        try {
                          localStorage.removeItem(`weave:pane-term-carry:${pane.sessionId}`);
                        } catch {
                          /* ignore */
                        }
                      }
                    }
                    closePopupWindowExplicit(record.windowId);
                  }}
                  className="shrink-0 rounded p-0.5 text-neutral-600 transition-colors hover:bg-edge/[0.08] hover:text-neutral-300"
                >
                  <X className="size-3" />
                </button>
              </Tooltip>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
