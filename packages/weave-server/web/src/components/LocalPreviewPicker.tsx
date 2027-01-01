import { useEffect, useState } from 'react';
import { Globe, Monitor } from 'lucide-react';
import { api, type PreviewCandidate } from '@/lib/api';
import { formatStamp } from '@/lib/hook-payload';
import { baseTargetKeyOf, type ScreenTarget } from '@/components/popup/core/screen-target';
import { beginPreviewPicker, usePreviewTargets } from '@/lib/preview-targets-store';
import { usePreviewWall } from '@/components/preview-wall-store';
import { usePopupWindows } from '@/components/popup/core/records';
import { useT } from '@/i18n/I18nProvider';
import { PreviewPickerDialog } from '@/components/preview/PreviewPickerDialog';
import {
  getSessionPreviewSince,
  useOpenSessionPreviewKeys,
} from '@/components/preview/session-preview-store';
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
  const wall = usePreviewWall();
  const popupWindows = usePopupWindows();
  const sessionOpenKeys = useOpenSessionPreviewKeys();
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

  const openKeys = new Set<string>();
  if (wall.open) {
    for (const target of Object.values(wall.panes)) openKeys.add(baseTargetKeyOf(target));
  }
  for (const record of popupWindows) {
    if (record.kind !== 'preview' || (record.state !== 'active' && record.state !== 'opening')) continue;
    for (const pane of Object.values(record.panes)) {
      if (pane.kind === 'preview') openKeys.add(baseTargetKeyOf(pane.target));
    }
  }
  for (const key of sessionOpenKeys) openKeys.add(key);

  const sortedTargets = [...(targets ?? [])].sort((a, b) => {
    if (a.startedAt !== undefined && b.startedAt !== undefined && a.startedAt !== b.startedAt) {
      return b.startedAt - a.startedAt;
    }
    if (a.startedAt !== undefined && b.startedAt === undefined) return -1;
    if (a.startedAt === undefined && b.startedAt !== undefined) return 1;
    if (a.origin !== b.origin) return a.origin === 'weave' ? -1 : 1;
    return a.key.localeCompare(b.key);
  });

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
      options={sortedTargets.map((c) => {
        const target = screenTargetOfCandidate(c);
        const opened = openKeys.has(baseTargetKeyOf(target));
        return {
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
          previewable: !opened && c.minimized,
          opened,
          time: c.startedAt !== undefined ? formatStamp(new Date(c.startedAt).toISOString()) : '—',
          marquee: true,
          disabled: opened,
          statusText: opened
            ? undefined
            : c.status === 'unavailable'
              ? t(previewUnavailableKey(c.reason))
              : c.minimized
                ? t('preview.unavailableMinimized')
                : t('preview.available'),
          onClick: () => onPick(target),
        };
      })}
      zIndex={70}
    />
  );
}
