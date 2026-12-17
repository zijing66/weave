import type { ConfigCatalogResponse, ConfigFileId, ConfigView } from '@/lib/api';
import { cn } from '@/lib/utils';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { useT } from '@/i18n/I18nProvider';
import { RefreshCw, SlidersHorizontal } from 'lucide-react';
import type { ActionFeedback } from '@/lib/action-feedback';
import { FILE_LABEL } from './config-labels';

export function HarnessConfigHeader({
  files,
  view,
  file,
  controlledFile,
  manage,
  onSelectFile,
  dirty,
  fb,
  onShowPendingDiff,
  onResetDraft,
  onSave,
  onLoad,
  onOpenEditor,
}: {
  files: ConfigCatalogResponse['files'];
  view: ConfigView;
  file: ConfigFileId;
  controlledFile?: ConfigFileId;
  manage: boolean;
  onSelectFile: (file: ConfigFileId) => void;
  dirty: boolean;
  fb: ActionFeedback;
  onShowPendingDiff: () => void;
  onResetDraft: () => void;
  onSave: () => void;
  onLoad: () => void;
  onOpenEditor?: () => void;
}) {
  const t = useT();
  return (
    <div className="flex flex-wrap items-center gap-2">
      {/* 档位 + 落点 + 保存（受控档位的抽屉形态隐藏手动档位栏；manage 形态恒显示并绑定受控切换） */}
      {(!controlledFile || manage) && (
        <div className="flex items-center gap-1 rounded-lg bg-neutral-900/60 border border-edge/[0.06] p-0.5 w-fit">
          {files.map((f) => (
            <button
              key={f.id}
              onClick={() => onSelectFile(f.id)}
              className={cn(
                'rounded-md px-2.5 py-1 text-xs font-medium transition-colors duration-150',
                file === f.id
                  ? 'bg-neutral-800 text-neutral-100 shadow-mac-sm'
                  : 'text-neutral-500 hover:text-neutral-300',
              )}
            >
              {t(FILE_LABEL[f.id])}
            </button>
          ))}
        </div>
      )}
      <Tooltip label={t('cfg.fileHint')} className="min-w-0">
        <span className="block break-all font-mono text-10 text-neutral-600">
          {view.path || '—'}
        </span>
      </Tooltip>
      {!view.exists && <span className="text-10 text-amber-400/80">{t('cfg.notExists')}</span>}
      <div className="ml-auto flex items-center gap-2">
        {manage ? (
          onOpenEditor && (
            <button
              onClick={onOpenEditor}
              className="inline-flex items-center gap-1.5 rounded-md bg-mac-accent px-2.5 py-1 text-xs font-medium text-white transition-opacity hover:opacity-90"
            >
              <SlidersHorizontal className="size-3.5" />
              {t('cfg.setup.openEditor')}
            </button>
          )
        ) : (
          <>
            {dirty && (
              <button
                onClick={onShowPendingDiff}
                className="text-11 text-amber-300 underline decoration-dotted decoration-amber-300/40 underline-offset-2 hover:text-amber-200"
              >
                {t('cfg.dirtyBadge')}
              </button>
            )}
            {dirty && (
              <button
                onClick={onResetDraft}
                className="rounded-md bg-neutral-800 px-2 py-1 text-11 text-neutral-300 hover:bg-neutral-700"
              >
                {t('cfg.reset')}
              </button>
            )}
            <button
              disabled={fb.stateOf('cfg-save') === 'loading' || !dirty}
              onClick={onSave}
              className="rounded-md bg-mac-accent px-3 py-1 text-11 font-medium text-white hover:opacity-90 disabled:opacity-40"
            >
              <FeedbackIcon state={fb.stateOf('cfg-save')} className="h-3 w-3" />
              {t('cfg.save')}
            </button>
          </>
        )}
        <Tooltip label={t('cfg.reload')} side="top">
          <button
            onClick={onLoad}
            className="p-1 rounded text-neutral-500 hover:text-neutral-200 hover:bg-neutral-800"
          >
            <RefreshCw className="h-3.5 w-3.5" />
          </button>
        </Tooltip>
      </div>
    </div>
  );
}
