import { useEffect, useState } from 'react';
import { Globe, Monitor } from 'lucide-react';
import { api, type PreviewCandidate } from '@/lib/api';
import type { ScreenTarget } from '@/components/popup/core/screen-target';
import { beginPreviewPicker, usePreviewTargets } from '@/lib/preview-targets-store';
import { useT } from '@/i18n/I18nProvider';
import { PreviewPickerDialog } from '@/components/preview/PreviewPickerDialog';
import { getSessionPreviewSince } from '@/components/preview/session-preview-store';
import { previewUnavailableKey, screenTargetOfCandidate } from '@/components/preview/preview-target';

/**
 * 画面选择器：现扫全机可预览的目标（浏览器页面、窗口、本机网页服务）。
 * 只读，选中即加一格画面。
 */
export function LocalPreviewPicker({
  open,
  onPick,
  onClose,
  sessionId,
}: {
  open: boolean;
  onPick: (target: ScreenTarget) => void;
  onClose: () => void;
  sessionId?: string;
}) {
  const t = useT();
  const globalSnapshot = usePreviewTargets();
  const [scoped, setScoped] = useState<{
    targets: PreviewCandidate[] | null;
    error: string | null;
  }>({ targets: null, error: null });

  useEffect(() => {
    if (!open || !sessionId) return;
    let cancelled = false;
    setScoped({ targets: null, error: null });
    api
      .previewTargets(sessionId, getSessionPreviewSince(sessionId))
      .then((r) => {
        if (!cancelled) setScoped({ targets: r.targets, error: null });
      })
      .catch((e) => {
        if (!cancelled) {
          setScoped({ targets: null, error: e instanceof Error ? e.message : String(e) });
        }
      });
    return () => {
      cancelled = true;
    };
  }, [open, sessionId]);

  useEffect(() => {
    if (!open || sessionId) return;
    return beginPreviewPicker();
  }, [open, sessionId]);

  const { targets, error } = sessionId ? scoped : globalSnapshot;

  const kindLabel = (kind: PreviewCandidate['kind']): string =>
    kind === 'cdp'
      ? t('preview.kindBrowser')
      : kind === 'url'
        ? t('preview.kindWeb')
        : kind === 'desktop'
          ? t('preview.kindDesktop')
          : t('preview.kindWindow');

  return (
    <PreviewPickerDialog
      open={open}
      onClose={onClose}
      title={sessionId ? t('preview.pickSessionTitle') : t('preview.pickTitle')}
      icon={<Monitor className="h-3.5 w-3.5 shrink-0 text-neutral-400" />}
      error={error}
      loading={targets === null}
      emptyText={sessionId ? t('preview.sessionEmpty') : t('preview.noTargets')}
      options={(targets ?? []).map((c) => ({
        key: c.key,
        icon:
          c.kind === 'url' ? (
            <Globe className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
          ) : (
            <Monitor className="h-3.5 w-3.5 shrink-0 text-neutral-500" />
          ),
        label:
          c.kind === 'desktop'
            ? c.displayId !== undefined
              ? `${t('preview.desktop')} · ${c.label}`
              : t('preview.desktop')
            : c.label,
        tag: c.origin === 'external' ? t('preview.externalWindow') : undefined,
        meta: kindLabel(c.kind),
        status: c.minimized ? 'warn' : (c.status ?? 'ok'),
        previewable: c.minimized,
        statusText:
          c.status === 'unavailable'
            ? t(previewUnavailableKey(c.reason))
            : c.minimized
              ? t('preview.unavailableMinimized')
              : t('preview.available'),
        onClick: () => onPick(screenTargetOfCandidate(c)),
      }))}
      zIndex={70}
    />
  );
}
