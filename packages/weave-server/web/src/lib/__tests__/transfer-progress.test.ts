import { describe, expect, it } from 'vitest';
import type { ClipboardTransferStatus } from '@/lib/api';
import type { DownloadJob } from '../file-download';
import { transferProgressOf } from '../transfer-progress';

function job(patch: Partial<DownloadJob>): DownloadJob {
  return {
    id: 'j1',
    url: '/api/file',
    name: 'a.bin',
    receivedBytes: 0,
    totalBytes: 100,
    status: 'downloading',
    startedAt: 0,
    ...patch,
  };
}

function status(files: ClipboardTransferStatus['files']): ClipboardTransferStatus {
  return { mediums: [], files, history: [], completed: [] };
}

describe('transferProgressOf', () => {
  it('无进行中任务返回 null', () => {
    expect(transferProgressOf([], null)).toBeNull();
    expect(transferProgressOf([job({ status: 'done' })], status([]))).toBeNull();
  });

  it('单一下载按字节比例出进度', () => {
    const p = transferProgressOf([job({ receivedBytes: 25, totalBytes: 100 })], null);
    expect(p).toEqual({ ratio: 0.25, kind: 'download' });
  });

  it('下载完成后保存阶段保持满圈', () => {
    expect(transferProgressOf([job({ status: 'saving', receivedBytes: 100 })], null)?.ratio).toBe(1);
  });

  it('接收文件按块比例换算体积；与下载并用时合账', () => {
    const receiving = transferProgressOf(
      [],
      status([
        {
          mediumId: 'folder',
          transferId: 't1',
          fileIndex: 0,
          filename: 'b.bin',
          fileSize: 80,
          mimeType: 'application/octet-stream',
          status: 'receiving',
          receivedChunks: 2,
          totalChunks: 4,
          missingSeqs: [],
        },
      ]),
    );
    expect(receiving).toEqual({ ratio: 0.5, kind: 'receive' });

    const mixed = transferProgressOf(
      [job({ receivedBytes: 50, totalBytes: 100 })],
      status([
        {
          mediumId: 'folder',
          transferId: 't2',
          fileIndex: 0,
          filename: 'c.bin',
          fileSize: 300,
          mimeType: 'application/octet-stream',
          status: 'receiving',
          receivedChunks: 1,
          totalChunks: 3,
          missingSeqs: [],
        },
      ]),
    );
    expect(mixed).toEqual({ ratio: 0.375, kind: 'mixed' });
  });
});
