import { useT } from '@/i18n/I18nProvider';
import type { MessageKey } from '@/i18n/dict';
import { DiffDialog } from './DiffDialog';
import type { ConfigDiffState } from './use-harness-config';

export function HarnessConfigDiffDialog({
  diffState,
  onClose,
}: {
  diffState: ConfigDiffState;
  onClose: () => void;
}) {
  const t = useT();
  return (
    <DiffDialog
      open
      title={diffState.title}
      beforeLabel={diffState.beforeLabel}
      afterLabel={diffState.afterLabel}
      before={diffState.before}
      after={diffState.after}
      split={diffState.split}
      onClose={onClose}
      footer={
        <>
          <button
            onClick={onClose}
            className="rounded-lg bg-neutral-800 px-3 py-1.5 text-xs text-neutral-300 hover:bg-neutral-700"
          >
            {t('common.cancel')}
          </button>
          <button
            onClick={() => {
              diffState.onAccept();
              onClose();
            }}
            className="rounded-lg bg-mac-accent px-3 py-1.5 text-xs text-white hover:opacity-90"
          >
            {t(diffState.acceptKey as MessageKey)}
          </button>
        </>
      }
    />
  );
}
