import { useEffect, useState } from 'react';
import { Monitor, Plus } from 'lucide-react';
import { ScreenPane } from '@/components/ScreenPane';
import { LocalPreviewPicker } from '@/components/LocalPreviewPicker';
import { useT } from '@/i18n/I18nProvider';
import type { ScreenTarget } from '@/components/popup/core/screen-target';
import {
  getSessionPreviewTarget,
  loadSessionPreviewTarget,
  setSessionPreviewTarget,
  useSessionPreviewTarget,
} from './session-preview-store';

export function SessionPreviewPane({ sessionId }: { sessionId: string }) {
  const t = useT();
  const target = useSessionPreviewTarget(sessionId);
  const [pickerOpen, setPickerOpen] = useState(false);

  useEffect(() => {
    if (!getSessionPreviewTarget(sessionId)) void loadSessionPreviewTarget(sessionId);
  }, [sessionId]);

  const pick = (next: ScreenTarget): void => {
    setSessionPreviewTarget(sessionId, next);
    setPickerOpen(false);
  };

  const addButton = (
    <button
      type="button"
      onClick={() => setPickerOpen(true)}
      className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-edge/[0.12] px-2 py-1 text-xs text-neutral-300 transition-colors hover:border-edge/[0.24] hover:bg-edge/[0.06] hover:text-neutral-100"
    >
      <Plus className="h-3.5 w-3.5" />
      {t('preview.add')}
    </button>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      {target ? (
        <>
          <div className="flex shrink-0 items-center gap-2 px-2 py-1.5">
            <span className="min-w-0 flex-1 truncate text-10 text-neutral-500">{t('preview.sessionScope')}</span>
            <button
              type="button"
              onClick={() => setPickerOpen(true)}
              className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-edge/[0.12] px-2 py-1 text-xs text-neutral-300 transition-colors hover:border-edge/[0.24] hover:bg-edge/[0.06] hover:text-neutral-100"
            >
              {t('preview.change')}
            </button>
          </div>
          <div className="flex min-h-0 flex-1 flex-col p-2 pt-0">
            <ScreenPane
              target={target}
              onClose={() => setSessionPreviewTarget(sessionId, null)}
            />
          </div>
        </>
      ) : (
        <div className="flex h-full min-h-0 flex-1 flex-col items-center justify-center gap-3 px-4 text-center">
          <Monitor className="h-8 w-8 text-neutral-700" />
          <p className="text-xs text-neutral-500">{t('preview.sessionEmpty')}</p>
          <p className="text-10 text-neutral-600">{t('preview.sessionScope')}</p>
          {addButton}
        </div>
      )}
      <LocalPreviewPicker
        open={pickerOpen}
        sessionId={sessionId}
        onPick={pick}
        onClose={() => setPickerOpen(false)}
      />
    </div>
  );
}
