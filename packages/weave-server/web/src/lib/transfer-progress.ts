import { useMemo, useSyncExternalStore } from 'react';
import type { ClipboardTransferStatus } from '@/lib/api';
import type { DownloadJob } from './file-download';
import { downloadJobsSnapshot, subscribeDownloads } from './file-download';
import { clipboardTransferSnapshot, subscribeClipboardTransfer } from './clipboard-transfer-store';

export interface TransferProgress {
  ratio: number;
  kind: 'download' | 'receive' | 'mixed';
}

export function transferProgressOf(
  jobs: readonly DownloadJob[],
  status: ClipboardTransferStatus | null,
): TransferProgress | null {
  let received = 0;
  let total = 0;
  let downloading = false;
  let receiving = false;
  for (const job of jobs) {
    if (job.status !== 'downloading' && job.status !== 'saving') continue;
    downloading = true;
    if (job.totalBytes != null && job.totalBytes > 0) {
      received += Math.min(job.receivedBytes, job.totalBytes);
      total += job.totalBytes;
    }
  }
  for (const file of status?.files ?? []) {
    if (file.status !== 'receiving') continue;
    receiving = true;
    const size = file.fileSize > 0 ? file.fileSize : file.totalChunks;
    const done =
      file.fileSize > 0
        ? size * (file.receivedChunks / Math.max(1, file.totalChunks))
        : file.receivedChunks;
    received += Math.min(done, size);
    total += size;
  }
  if (!downloading && !receiving) return null;
  const ratio = total > 0 ? Math.min(1, Math.max(0, received / total)) : 0;
  return {
    ratio,
    kind: downloading && receiving ? 'mixed' : receiving ? 'receive' : 'download',
  };
}

export function useTransferProgress(): TransferProgress | null {
  const jobs = useSyncExternalStore(subscribeDownloads, downloadJobsSnapshot, downloadJobsSnapshot);
  const status = useSyncExternalStore(
    subscribeClipboardTransfer,
    clipboardTransferSnapshot,
    clipboardTransferSnapshot,
  );
  return useMemo(() => transferProgressOf(jobs, status), [jobs, status]);
}
