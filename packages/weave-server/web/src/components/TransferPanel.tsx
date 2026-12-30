import { useSyncExternalStore } from 'react';
import { ArrowUpDown, Download, X } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { Tooltip } from '@/components/ui/tooltip';
import { Overlay } from '@/components/ui/overlay';
import { downloadJobsSnapshot, subscribeDownloads } from '@/lib/file-download';
import {
  clipboardTransferSnapshot,
  subscribeClipboardTransfer,
} from '@/lib/clipboard-transfer-store';
import {
  setTransferSection,
  subscribeTransferPanel,
  transferPanelSnapshot,
  type TransferSection,
} from '@/lib/transfer-panel';
import { DownloadList } from '@/components/transfer/DownloadList';
import { ClipboardTransferSection } from '@/components/transfer/ClipboardTransferSection';

/** 右下浮球「传输」面板：下载队列与发送接收（剪贴板/共享文件夹/插件通路）。 */
export function TransferPanel({ onClose }: { onClose: () => void }) {
  const t = useT();
  const panel = useSyncExternalStore(
    subscribeTransferPanel,
    transferPanelSnapshot,
    transferPanelSnapshot,
  );
  const jobs = useSyncExternalStore(subscribeDownloads, downloadJobsSnapshot, downloadJobsSnapshot);
  const status = useSyncExternalStore(
    subscribeClipboardTransfer,
    clipboardTransferSnapshot,
    clipboardTransferSnapshot,
  );
  const activeDownloads = jobs.filter(
    (job) => job.status === 'downloading' || job.status === 'saving',
  ).length;
  const activeReceive = status?.files.filter((f) => f.status === 'receiving').length ?? 0;

  const tabClass = (section: TransferSection): string =>
    `flex items-center gap-1.5 rounded-md px-3 py-1.5 text-xs transition-colors ${
      panel.section === section
        ? 'bg-neutral-800 text-neutral-100'
        : 'text-neutral-400 hover:bg-neutral-900 hover:text-neutral-200'
    }`;

  return (
    <Overlay
      open
      onClose={onClose}
      dismissible={false}
      backdrop={false}
      zIndex={55}
      containerClassName="bottom-16 left-4 right-4 z-[55] flex justify-end"
      className="contents"
    >
      <div className="flex h-[560px] max-h-[75%] w-[min(620px,calc(100vw-2rem))] flex-col overflow-hidden rounded-2xl border border-edge/[0.08] bg-neutral-900 shadow-mac">
        <header className="flex h-11 shrink-0 items-center gap-2 border-b border-edge/[0.06] px-4 frosted">
          <ArrowUpDown className="h-4 w-4 text-emerald-400" />
          <span className="text-sm font-semibold text-neutral-200">{t('clipTransfer.title')}</span>
          <Tooltip label={t('ai.close')} side="top" className="ml-auto">
            <button
              type="button"
              onClick={onClose}
              className="rounded p-1 text-neutral-500 hover:bg-neutral-800 hover:text-neutral-200"
            >
              <X className="h-4 w-4" />
            </button>
          </Tooltip>
        </header>
        <div className="flex shrink-0 items-center gap-1 border-b border-edge/[0.06] px-3 py-1.5">
          <button type="button" onClick={() => setTransferSection('downloads')} className={tabClass('downloads')}>
            <Download className="h-3.5 w-3.5" />
            {t('clipTransfer.tab_downloads')}
            {activeDownloads > 0 && (
              <span className="rounded-full bg-blue-500/20 px-1.5 text-10 tabular-nums text-blue-300">
                {activeDownloads}
              </span>
            )}
          </button>
          <button type="button" onClick={() => setTransferSection('clipboard')} className={tabClass('clipboard')}>
            <ArrowUpDown className="h-3.5 w-3.5" />
            {t('clipTransfer.tab_transfer')}
            {activeReceive > 0 && (
              <span className="rounded-full bg-sky-500/20 px-1.5 text-10 tabular-nums text-sky-300">
                {activeReceive}
              </span>
            )}
          </button>
        </div>
        <div className="flex min-h-0 flex-1 flex-col">
          {panel.section === 'downloads' ? <DownloadList /> : <ClipboardTransferSection />}
        </div>
      </div>
    </Overlay>
  );
}
