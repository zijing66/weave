import type { MarketUpdateStatus } from '@/lib/api';
import type { ActionFeedback } from '@/lib/action-feedback';
import { Input } from '@/components/ui/input';
import { Tooltip } from '@/components/ui/tooltip';
import { FeedbackIcon } from '@/components/FeedbackIcon';
import { useT } from '@/i18n/I18nProvider';
import { Download, FolderOpen, GitBranch, RefreshCw } from 'lucide-react';

/** 源管理条（导入 / 检查更新 / 一键更新）。 */
export function SourcesToolbar({
  marketCount,
  gitUrl,
  setGitUrl,
  onGitImport,
  onOpenPicker,
  onCheckUpdates,
  onRefreshAll,
  marketStatus,
  fb,
}: {
  marketCount: number;
  gitUrl: string;
  setGitUrl: (value: string) => void;
  onGitImport: () => void;
  onOpenPicker: () => void;
  onCheckUpdates: () => void;
  onRefreshAll: () => void;
  marketStatus: Map<number, MarketUpdateStatus>;
  fb: ActionFeedback;
}) {
  const t = useT();
  const checking = fb.stateOf('mkt-check-updates') === 'loading';
  const refreshing = fb.stateOf('mkt-refresh-all') === 'loading';
  const gitImporting = fb.stateOf('mkt-git-import') === 'loading';
  return (
    <div className="shrink-0 space-y-2 border-b border-edge/[0.06] bg-neutral-900/60 px-3 py-2">
      <div className="flex items-center gap-1 max-lg:flex-wrap">
        <Tooltip label={t('library.addFoldersTip')} side="top">
          <button
            type="button"
            onClick={onOpenPicker}
            className="flex items-center gap-1.5 rounded bg-neutral-800 px-2 py-1.5 text-xs hover:bg-neutral-700"
          >
            <FeedbackIcon
              state={fb.stateOf('mkt-import-dirs')}
              className="h-3.5 w-3.5"
              icon={<FolderOpen className="h-3.5 w-3.5" />}
            />
            {t('library.addFolders')}
          </button>
        </Tooltip>
        <Input
          value={gitUrl}
          onChange={(e) => setGitUrl(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') onGitImport();
          }}
          placeholder={t('library.gitPlaceholder')}
          className="min-w-0 flex-1 font-mono"
        />
        <Tooltip label={t('library.importGitTip')} side="top">
          <button
            type="button"
            onClick={onGitImport}
            disabled={!gitUrl.trim() || gitImporting}
            className="shrink-0 rounded bg-neutral-800 px-2 py-1.5 text-xs hover:bg-neutral-700 disabled:opacity-40"
          >
            <FeedbackIcon
              state={fb.stateOf('mkt-git-import')}
              className="h-3.5 w-3.5"
              icon={<GitBranch className="h-3.5 w-3.5" />}
            />
            {gitImporting ? t('library.scanning') : t('library.importGit')}
          </button>
        </Tooltip>
      </div>
      {marketCount > 0 && (
        <div className="flex items-center gap-1">
          <Tooltip label={t('library.checkUpdatesTip')} side="top" className="flex-1">
            <button
              type="button"
              onClick={onCheckUpdates}
              disabled={checking}
              className="flex w-full items-center justify-center gap-1.5 rounded bg-neutral-800 px-2 py-1.5 text-xs hover:bg-neutral-700 disabled:opacity-40"
            >
              <FeedbackIcon
                state={fb.stateOf('mkt-check-updates')}
                className="h-3.5 w-3.5"
                icon={<RefreshCw className="h-3.5 w-3.5" />}
              />
              {checking ? t('library.checking') : t('library.checkUpdates')}
            </button>
          </Tooltip>
          <Tooltip label={t('library.refreshUpdatesTip')} side="top" className="flex-1">
            <button
              type="button"
              onClick={onRefreshAll}
              disabled={refreshing || [...marketStatus.values()].filter((s) => s === 'update-available').length === 0}
              className="flex w-full items-center justify-center gap-1.5 rounded bg-blue-900/40 px-2 py-1.5 text-xs text-blue-300 hover:bg-blue-900/60 disabled:opacity-40"
            >
              <FeedbackIcon
                state={fb.stateOf('mkt-refresh-all')}
                className="h-3.5 w-3.5"
                icon={<Download className="h-3.5 w-3.5" />}
              />
              {refreshing ? t('library.scanning') : t('library.refreshUpdates')}
            </button>
          </Tooltip>
        </div>
      )}
    </div>
  );
}
