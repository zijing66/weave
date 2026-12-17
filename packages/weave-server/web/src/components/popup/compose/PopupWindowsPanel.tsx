import { useState } from 'react';
import { AppWindow, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { useToast } from '@/components/Toast';
import { Tooltip } from '@/components/ui/tooltip';
import { AnchorPopover } from '@/components/ui/anchor-popover';
import { cn } from '@/lib/utils';
import { QuickButton } from '@/components/projects/quick-button';
import { projectLabelsOf } from '../core/policy';
import { usePopupWindows } from '../core/records';
import { focusPopupRecord } from '../core/open';
import { closePopupWindowExplicit } from '../core/window';

export function PopupWindowsPanel({ className }: { className?: string }) {
  const t = useT();
  const { show } = useToast();
  const [anchor, setAnchor] = useState<HTMLElement | null>(null);
  const windows = usePopupWindows().filter((record) => record.state !== 'closing');
  return (
    <span className={cn('relative inline-flex', className)}>
      <QuickButton
        tooltip={windows.length > 0 ? t('popup.windowsCount', { n: windows.length }) : t('popup.windowsTitle')}
        onClick={(e) => setAnchor((prev) => (prev ? null : e.currentTarget))}
      >
        <AppWindow className={cn('h-3.5 w-3.5', windows.length > 0 && 'text-emerald-400')} />
      </QuickButton>
      {windows.length > 0 && (
        <span className="pointer-events-none absolute -top-1 -right-1.5 rounded-full bg-emerald-900/80 px-1 text-9 leading-3 text-emerald-300">
          {windows.length}
        </span>
      )}
      {anchor && (
        <AnchorPopover anchor={anchor} onClose={() => setAnchor(null)}>
          <p className="px-1.5 py-1 text-10 uppercase tracking-wide text-neutral-500">
            {t('popup.windowsTitle')}
          </p>
          {windows.length === 0 ? (
            <p className="px-1.5 py-2 text-11 text-neutral-500">{t('popup.windowsEmpty')}</p>
          ) : (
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
                  <li key={record.windowId} className="flex items-center gap-1.5 rounded px-1.5 py-1 text-11 text-neutral-400">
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
                        else setAnchor(null);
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
          )}
        </AnchorPopover>
      )}
    </span>
  );
}
