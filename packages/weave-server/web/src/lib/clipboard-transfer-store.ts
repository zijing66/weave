import type { ClipboardTransferStatus } from '@/lib/api';
import { api } from '@/lib/api';
import { b64ToUint8Array } from '@/lib/push';
import { saveBlob } from './file-download';

let status: ClipboardTransferStatus | null = null;
let timer: ReturnType<typeof setTimeout> | null = null;
let inFlight = false;
const listeners = new Set<() => void>();
const claimed = new Set<string>();

function emit(): void {
  for (const fn of listeners) fn();
}

function busyOf(next: ClipboardTransferStatus | null): boolean {
  if (!next) return false;
  if (next.files.some((f) => f.status === 'receiving')) return true;
  return next.mediums.some(
    (m) =>
      m.sending ||
      m.sendProgress?.status === 'sending' ||
      m.sendProgress?.status === 'pending',
  );
}

function schedule(): void {
  if (timer || listeners.size === 0) return;
  timer = setTimeout(() => {
    timer = null;
    void tick();
  }, busyOf(status) ? 500 : 2000);
}

async function tick(): Promise<void> {
  if (inFlight) return;
  inFlight = true;
  try {
    const next = await api.clipboardTransferStatus();
    for (const file of next.completed) {
      if (claimed.has(file.key)) continue;
      claimed.add(file.key);
      const blob = new Blob([b64ToUint8Array(file.dataBase64)], { type: file.mimeType || 'application/octet-stream' });
      saveBlob(blob, file.filename);
    }
    status = next;
    emit();
  } catch {
    // daemon 不可用/网络抖动：保留下一次轮询
  } finally {
    inFlight = false;
    schedule();
  }
}

export function subscribeClipboardTransfer(listener: () => void): () => void {
  listeners.add(listener);
  if (listeners.size === 1) {
    if (timer) clearTimeout(timer);
    timer = null;
    void tick();
  }
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0 && timer) {
      clearTimeout(timer);
      timer = null;
    }
  };
}

export function clipboardTransferSnapshot(): ClipboardTransferStatus | null {
  return status;
}

export function refreshClipboardTransfer(): void {
  if (listeners.size === 0) return;
  if (timer) {
    clearTimeout(timer);
    timer = null;
  }
  void tick();
}
