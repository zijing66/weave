import { useEffect, useState } from 'react';
import { createPortal } from 'react-dom';
import { Globe, Monitor, X } from 'lucide-react';
import { api, type PreviewCandidate } from '@/lib/api';
import { subscribePush } from '@/lib/sse';
import { useT } from '@/i18n/I18nProvider';

/**
 * 画面选择器：现扫全机可预览的目标（浏览器页面、窗口、本机网页服务）。
 * 只读，选中即加一格画面。
 */

export interface LocalPreviewPick {
  target: string;
  label: string;
  source: 'browser' | 'desktop' | 'cdp';
}

const SOURCE_OF: Record<PreviewCandidate['kind'], LocalPreviewPick['source']> = {
  cdp: 'cdp',
  pid: 'desktop',
  url: 'browser',
};

export function LocalPreviewPicker({
  open,
  onPick,
  onClose,
}: {
  open: boolean;
  onPick: (pick: LocalPreviewPick) => void;
  onClose: () => void;
}) {
  const t = useT();
  const [targets, setTargets] = useState<PreviewCandidate[] | null>(null);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    if (!open) return;
    setTargets(null);
    setError(null);
    let active = true;
    const off = subscribePush<{ targets: PreviewCandidate[] }>('previewTargets', (payload) => {
      if (!active) return;
      setTargets(payload.targets ?? []);
      setError(null);
    });
    const load = (): void => {
      api
        .previewTargets()
        .then((r) => {
          if (active) setTargets(r.targets);
        })
        .catch((e) => {
          if (active) setError(e instanceof Error ? e.message : String(e));
        });
    };
    api
      .watchPreviewTargets(true)
      .then((r) => {
        if (active && !r.ok) load();
      })
      .catch(() => {
        if (active) load();
      });
    return () => {
      active = false;
      off();
      void api.watchPreviewTargets(false).catch(() => {});
    };
  }, [open]);

  if (!open) return null;

  const kindLabel = (kind: PreviewCandidate['kind']): string =>
    kind === 'cdp' ? t('preview.kindBrowser') : kind === 'url' ? t('preview.kindWeb') : t('preview.kindWindow');

  return createPortal(
    <div
      className="fixed inset-0 z-[70] flex items-center justify-center bg-black/50 p-4"
      onPointerDown={(e) => e.target === e.currentTarget && onClose()}
    >
      <div className="w-full max-w-sm rounded-xl border border-edge/[0.1] bg-neutral-900 p-4 shadow-mac">
        <div className="mb-3 flex items-center gap-1.5">
          <Monitor className="h-3.5 w-3.5 shrink-0 text-neutral-400" />
          <p className="min-w-0 flex-1 truncate text-sm text-neutral-100">{t('preview.pickTitle')}</p>
          <button type="button" aria-label={t('common.close')} onClick={onClose} className="rounded p-0.5 text-neutral-500 hover:text-neutral-200">
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
        {error && <p className="mb-2 text-11 text-red-300">{error}</p>}
        <div className="max-h-[50vh] overflow-y-auto">
          {targets === null && !error && <p className="py-3 text-11 text-neutral-500">{t('preview.loading')}</p>}
          {targets?.length === 0 && <p className="py-3 text-11 text-neutral-500">{t('preview.noTargets')}</p>}
          <ul className="space-y-1">
            {targets?.map((c) => (
              <li key={c.key}>
                <button
                  type="button"
                  onClick={() => onPick({ target: c.key, label: c.label, source: SOURCE_OF[c.kind] })}
                  className="flex w-full items-center gap-2 rounded-lg border border-edge/[0.08] px-2.5 py-2 text-left text-xs text-neutral-200 hover:bg-edge/[0.06]"
                >
                  {c.kind === 'url' ? (
                    <Globe className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                  ) : (
                    <Monitor className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
                  )}
                  <span className="min-w-0 flex-1 truncate">{c.label}</span>
                  <span className="shrink-0 text-10 text-neutral-500">{kindLabel(c.kind)}</span>
                </button>
              </li>
            ))}
          </ul>
        </div>
      </div>
    </div>,
    document.body,
  );
}
