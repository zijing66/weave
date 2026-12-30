import { useSyncExternalStore } from 'react';
import { AlertCircle, CheckCircle2, Download, RotateCcw, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import {
  cancelDownload,
  clearDoneDownloads,
  dismissDownload,
  downloadJobsSnapshot,
  retryDownload,
  subscribeDownloads,
  type DownloadJob,
} from '@/lib/file-download';

function formatBytes(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

function pctOf(job: DownloadJob): number | null {
  if (job.totalBytes == null || job.totalBytes <= 0) return null;
  return Math.min(100, Math.round((job.receivedBytes / job.totalBytes) * 100));
}

/** 「传输」面板的下载队列：与文件预览上的下载按钮共用同一份任务状态。 */
export function DownloadList() {
  const t = useT();
  const jobs = useSyncExternalStore(subscribeDownloads, downloadJobsSnapshot, downloadJobsSnapshot);
  const active = jobs.filter((job) => job.status === 'downloading' || job.status === 'saving').length;
  const hasDone = jobs.some((job) => job.status === 'done');

  return (
    <div className="flex min-h-0 flex-1 flex-col">
      <div className="flex shrink-0 items-center gap-2 border-b border-edge/[0.06] px-3 py-1.5">
        <Download className="h-3.5 w-3.5 text-blue-300" />
        <span className="text-xs font-medium text-neutral-300">{t('clipTransfer.tab_downloads')}</span>
        {active > 0 && (
          <span className="text-10 text-neutral-500">{t('common.downloadActiveCount', { n: active })}</span>
        )}
        {hasDone && (
          <button
            type="button"
            onClick={clearDoneDownloads}
            className="ml-auto rounded px-1.5 py-0.5 text-10 text-neutral-500 hover:bg-edge/[0.06] hover:text-neutral-200"
          >
            {t('clipTransfer.downloadsClearDone')}
          </button>
        )}
      </div>
      {jobs.length === 0 ? (
        <div className="flex min-h-0 flex-1 flex-col items-center justify-center gap-1.5 p-4 text-center">
          <p className="text-xs text-neutral-400">{t('clipTransfer.downloadsEmpty')}</p>
          <p className="text-10 text-neutral-600">{t('clipTransfer.downloadsHint')}</p>
        </div>
      ) : (
        <ul className="min-h-0 flex-1 overflow-y-auto py-1">
          {jobs.map((job) => {
            const pct = pctOf(job);
            const errorText =
              job.errorCode === 'too-large'
                ? t('common.downloadTooLarge')
                : job.errorCode === 'network'
                  ? `${t('common.downloadNetwork')}${job.error ? ` · ${job.error}` : ''}`
                  : job.errorCode === 'http'
                    ? `${t('common.downloadFailed')}${job.error ? ` · ${job.error}` : ''}`
                    : (job.error ?? t('common.downloadFailed'));
            return (
              <li key={job.id} className="px-3 py-2">
                <div className="flex items-center gap-2">
                  <span className="min-w-0 flex-1 truncate text-11 text-neutral-200" title={job.name}>
                    {job.name}
                  </span>
                  {job.status === 'downloading' && (
                    <>
                      <span className="shrink-0 text-10 tabular-nums text-neutral-500">
                        {pct != null
                          ? `${pct}% · ${formatBytes(job.receivedBytes)} / ${formatBytes(job.totalBytes ?? 0)}`
                          : formatBytes(job.receivedBytes)}
                      </span>
                      <Tooltip label={t('common.downloadCancel')}>
                        <button
                          type="button"
                          aria-label={t('common.downloadCancel')}
                          onClick={() => cancelDownload(job.id)}
                          className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </Tooltip>
                    </>
                  )}
                  {job.status === 'saving' && (
                    <span className="shrink-0 text-10 text-neutral-500">{t('common.downloadSaving')}</span>
                  )}
                  {job.status === 'done' && (
                    <>
                      <span className="inline-flex shrink-0 items-center gap-1 text-10 text-emerald-300">
                        <CheckCircle2 className="h-3 w-3" />
                        {t('common.downloadDone')}
                      </span>
                      <Tooltip label={t('common.downloadDismiss')}>
                        <button
                          type="button"
                          aria-label={t('common.downloadDismiss')}
                          onClick={() => dismissDownload(job.id)}
                          className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </Tooltip>
                    </>
                  )}
                  {job.status === 'error' && (
                    <>
                      <span className="inline-flex shrink-0 items-center gap-1 text-10 text-rose-300">
                        <AlertCircle className="h-3 w-3" />
                        {t('common.downloadFailed')}
                      </span>
                      <Tooltip label={t('common.downloadRetry')}>
                        <button
                          type="button"
                          aria-label={t('common.downloadRetry')}
                          onClick={() => retryDownload(job.id)}
                          className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                        >
                          <RotateCcw className="h-3 w-3" />
                        </button>
                      </Tooltip>
                      <Tooltip label={t('common.downloadDismiss')}>
                        <button
                          type="button"
                          aria-label={t('common.downloadDismiss')}
                          onClick={() => dismissDownload(job.id)}
                          className="shrink-0 rounded p-0.5 text-neutral-500 hover:text-neutral-200"
                        >
                          <X className="h-3 w-3" />
                        </button>
                      </Tooltip>
                    </>
                  )}
                </div>
                {job.status === 'downloading' && (
                  <div className="mt-1 h-1 overflow-hidden rounded-full bg-neutral-800">
                    <div
                      className="h-full rounded-full bg-blue-400 transition-[width] duration-200"
                      style={{ width: pct != null ? `${pct}%` : '35%' }}
                    />
                  </div>
                )}
                {job.status === 'error' && (
                  <p className="mt-0.5 break-all text-10 text-rose-300/90">{errorText}</p>
                )}
              </li>
            );
          })}
        </ul>
      )}
    </div>
  );
}
