/** 传输服务域：SCP/USCP 经可插拔通路（剪贴板/共享文件夹）摆渡文件（浮球「发送接收」页）。 */

import { apiFetch } from './client';

export interface TransferMediumInfo {
  id: string;
  label: string;
}

/** mirror of `GET /clipboard-transfer/status`（daemon/routes/clipboard-transfer.ts）。 */
export interface ClipboardTransferStatus {
  mediums: Array<{
    id: string;
    label: string;
    listening: boolean;
    sending: boolean;
    dir?: string;
    sendProgress: TransferProgress | null;
  }>;
  files: ReceivedFileInfo[];
  history: Array<{
    transferId: string;
    mediumId: string;
    filename: string;
    totalChunks: number;
    status: 'sending' | 'done' | 'failed';
    at: number;
  }>;
  completed: Array<{ key: string; mediumId: string; filename: string; mimeType: string; dataBase64: string; size: number }>;
}

export interface TransferProgress {
  transferId: string;
  mediumId: string;
  filename: string;
  totalChunks: number;
  sentChunks: number;
  status: 'pending' | 'sending' | 'done' | 'failed';
  /** 可靠性档位：udp = 广播尽力而为；tcp = 滑窗确认（流量控制）。 */
  reliability: 'udp' | 'tcp';
  /** TCP 档：对端累积确认已连续收齐到的块数（滑窗下界）。 */
  ackedThrough?: number;
  bytesPerSecond?: number;
  /** 对端已确认收齐校验过（ACK 回执）；确认窗超时未回 = false（广播降级，不等于失败）。 */
  acknowledged?: boolean;
  error?: string;
}

export interface ReceivedFileInfo {
  mediumId: string;
  transferId: string;
  fileIndex: number;
  filename: string;
  fileSize: number;
  mimeType: string;
  status: 'receiving' | 'complete' | 'failed';
  receivedChunks: number;
  totalChunks: number;
  missingSeqs: number[];
  error?: string;
}

export const clipboardTransferApi = {
  clipboardTransferStatus: (): Promise<ClipboardTransferStatus> =>
    apiFetch<ClipboardTransferStatus>('/clipboard-transfer/status'),
  clipboardTransferMediums: (): Promise<{ mediums: TransferMediumInfo[] }> =>
    apiFetch<{ mediums: TransferMediumInfo[] }>('/clipboard-transfer/mediums'),
  clipboardTransferSend: (body: {
    mediumId: string;
    filename: string;
    mimeType: string;
    dataBase64: string;
    mode?: 'SCP' | 'USCP';
    chunkSize?: number;
    reliability?: 'udp' | 'tcp';
    windowSize?: number;
  }): Promise<{ accepted: boolean }> =>
    apiFetch<{ accepted: boolean }>('/clipboard-transfer/send', { method: 'POST', body: JSON.stringify(body) }),
  clipboardTransferCancel: (mediumId: string): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>('/clipboard-transfer/cancel', { method: 'POST', body: JSON.stringify({ mediumId }) }),
  clipboardTransferListen: (mediumId: string, mode?: 'SCP' | 'USCP'): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>('/clipboard-transfer/listen', {
      method: 'POST',
      body: JSON.stringify({ mediumId, mode }),
    }),
  clipboardTransferStop: (mediumId: string): Promise<{ ok: boolean }> =>
    apiFetch<{ ok: boolean }>('/clipboard-transfer/stop', { method: 'POST', body: JSON.stringify({ mediumId }) }),
  clipboardTransferResend: (mediumId: string, transferId: string, fromSeq: number): Promise<{ accepted: boolean }> =>
    apiFetch<{ accepted: boolean }>('/clipboard-transfer/resend', {
      method: 'POST',
      body: JSON.stringify({ mediumId, transferId, fromSeq }),
    }),
};
