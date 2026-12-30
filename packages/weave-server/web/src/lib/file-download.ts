import { API_BASE } from './api/client';
import { projectFileDragUrl, sessionFileDragUrl } from './file-drag';
import { openTransferPanel } from './transfer-panel';

export const DOWNLOAD_CHUNK_BYTES = 4 * 1024 * 1024;
export const MAX_DOWNLOAD_BYTES = 512 * 1024 * 1024;

export interface DownloadJob {
  id: string;
  url: string;
  name: string;
  receivedBytes: number;
  totalBytes: number | null;
  status: 'downloading' | 'saving' | 'done' | 'error';
  error?: string;
  errorCode?: 'too-large' | 'http' | 'network';
  startedAt: number;
}

const DB_NAME = 'weave-downloads';
const CHUNK_STORE = 'chunks';
let dbPromise: Promise<IDBDatabase> | null = null;
const memoryChunks = new Map<string, Map<number, Blob>>();
const controllers = new Map<string, AbortController>();

let jobs: DownloadJob[] = [];
let snapshot: readonly DownloadJob[] = jobs;
const listeners = new Set<() => void>();

function publish(): void {
  snapshot = jobs;
  for (const fn of listeners) fn();
}

export function subscribeDownloads(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function downloadJobsSnapshot(): readonly DownloadJob[] {
  return snapshot;
}

function openDb(): Promise<IDBDatabase> {
  if (!dbPromise) {
    dbPromise = new Promise((resolve, reject) => {
      const req = indexedDB.open(DB_NAME, 1);
      req.onupgradeneeded = () => {
        const db = req.result;
        if (!db.objectStoreNames.contains(CHUNK_STORE)) {
          db.createObjectStore(CHUNK_STORE, { keyPath: ['jobId', 'index'] });
        }
      };
      req.onsuccess = () => resolve(req.result);
      req.onerror = () => reject(req.error ?? new Error('IndexedDB open failed'));
    });
  }
  return dbPromise;
}

async function putChunk(jobId: string, index: number, blob: Blob): Promise<void> {
  if (typeof indexedDB === 'undefined') {
    let map = memoryChunks.get(jobId);
    if (!map) {
      map = new Map();
      memoryChunks.set(jobId, map);
    }
    map.set(index, blob);
    return;
  }
  const db = await openDb();
  await new Promise<void>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readwrite');
    tx.objectStore(CHUNK_STORE).put({ jobId, index, blob });
    tx.oncomplete = () => resolve();
    tx.onerror = () => reject(tx.error ?? new Error('IndexedDB write failed'));
    tx.onabort = () => reject(tx.error ?? new Error('IndexedDB write aborted'));
  });
}

async function readChunks(jobId: string): Promise<Blob[]> {
  if (typeof indexedDB === 'undefined') {
    const map = memoryChunks.get(jobId) ?? new Map();
    return [...map.entries()].sort((a, b) => a[0] - b[0]).map((entry) => entry[1]);
  }
  const db = await openDb();
  return new Promise<Blob[]>((resolve, reject) => {
    const tx = db.transaction(CHUNK_STORE, 'readonly');
    const range = IDBKeyRange.bound([jobId, 0], [jobId, Number.MAX_SAFE_INTEGER]);
    const req = tx.objectStore(CHUNK_STORE).getAll(range);
    req.onsuccess = () =>
      resolve(
        (req.result as Array<{ index: number; blob: Blob }>)
          .sort((a, b) => a.index - b.index)
          .map((entry) => entry.blob),
      );
    req.onerror = () => reject(req.error ?? new Error('IndexedDB read failed'));
  });
}

async function deleteChunks(jobId: string): Promise<void> {
  memoryChunks.delete(jobId);
  if (typeof indexedDB === 'undefined') return;
  try {
    const db = await openDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(CHUNK_STORE, 'readwrite');
      tx.objectStore(CHUNK_STORE).delete(
        IDBKeyRange.bound([jobId, 0], [jobId, Number.MAX_SAFE_INTEGER]),
      );
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error ?? new Error('IndexedDB delete failed'));
      tx.onabort = () => reject(tx.error ?? new Error('IndexedDB delete aborted'));
    });
  } catch {
    /* 可弃缓存：删不掉不阻断界面 */
  }
}

/** 触发浏览器保存（同源 Blob，不出网）。 */
export function saveBlob(blob: Blob, name: string): void {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = name;
  a.click();
  window.setTimeout(() => URL.revokeObjectURL(url), 10_000);
}

function patchJob(id: string, patch: Partial<DownloadJob>): void {
  jobs = jobs.map((job) => (job.id === id ? { ...job, ...patch } : job));
  publish();
}

function errorTextOf(status: number): string {
  return status === 413 ? 'too-large' : `HTTP ${status}`;
}

async function runDownload(id: string, url: string, name: string): Promise<void> {
  const controller = new AbortController();
  controllers.set(id, controller);
  let total: number | null = null;
  let offset = 0;
  let chunkIndex = 0;
  try {
    for (;;) {
      if (controller.signal.aborted) return;
      const end: number =
        total === null ? DOWNLOAD_CHUNK_BYTES - 1 : Math.min(offset + DOWNLOAD_CHUNK_BYTES - 1, total - 1);
      if (total !== null && offset >= total) break;
      const res: Response = await fetch(url, {
        credentials: 'same-origin',
        headers: { Range: `bytes=${offset}-${end}` },
        signal: controller.signal,
      });
      if (!res.ok) {
        const code: DownloadJob['errorCode'] = res.status === 413 ? 'too-large' : 'http';
        const err = new Error(errorTextOf(res.status));
        Object.assign(err, { code });
        throw err;
      }
      if (total === null) {
        const contentRange: string | null = res.headers.get('content-range');
        const m = contentRange ? /\/(\d+)$/.exec(contentRange) : null;
        const parsed: number = m ? Number(m[1]) : Number(res.headers.get('content-length') ?? 0);
        total = Number.isFinite(parsed) && parsed >= 0 ? parsed : null;
        if (total !== null && total > MAX_DOWNLOAD_BYTES) {
          const err = new Error('too-large');
          Object.assign(err, { code: 'too-large' });
          throw err;
        }
        patchJob(id, { totalBytes: total });
      }
      const blob = await res.blob();
      if (blob.size === 0) {
        if (total === 0) break;
        const err = new Error('HTTP empty response');
        Object.assign(err, { code: 'http' });
        throw err;
      }
      await putChunk(id, chunkIndex, blob);
      chunkIndex += 1;
      offset += blob.size;
      if (total === null) total = offset;
      patchJob(id, { receivedBytes: offset, totalBytes: total });
      if (res.status === 200) break;
      if (total !== null && offset >= total) break;
    }
    if (total === 0) await putChunk(id, 0, new Blob([]));
    patchJob(id, { status: 'saving' });
    const parts = await readChunks(id);
    const blob = new Blob(parts, { type: 'application/octet-stream' });
    saveBlob(blob, name);
    await deleteChunks(id);
    patchJob(id, { status: 'done', receivedBytes: blob.size, totalBytes: blob.size });
  } catch (err) {
    if (controller.signal.aborted) return;
    const code = (err as { code?: DownloadJob['errorCode'] }).code ?? 'network';
    patchJob(id, {
      status: 'error',
      error: err instanceof Error ? err.message : String(err),
      errorCode: code,
    });
    await deleteChunks(id);
  } finally {
    controllers.delete(id);
  }
}

export function startDownload(input: { url: string; name: string }): string {
  const name = input.name || 'download';
  const existing = jobs.find(
    (job) => job.url === input.url && job.name === name && (job.status === 'downloading' || job.status === 'saving'),
  );
  if (existing) {
    openTransferPanel('downloads');
    return existing.id;
  }
  const id =
    typeof crypto !== 'undefined' && 'randomUUID' in crypto
      ? crypto.randomUUID()
      : `${Date.now()}-${Math.random().toString(36).slice(2)}`;
  const job: DownloadJob = {
    id,
    url: input.url,
    name,
    receivedBytes: 0,
    totalBytes: null,
    status: 'downloading',
    startedAt: Date.now(),
  };
  jobs = [...jobs, job];
  openTransferPanel('downloads');
  publish();
  void runDownload(id, input.url, name);
  return id;
}

export function cancelDownload(id: string): void {
  controllers.get(id)?.abort();
  void deleteChunks(id);
  dismissDownload(id);
}

export function dismissDownload(id: string): void {
  controllers.get(id)?.abort();
  jobs = jobs.filter((job) => job.id !== id);
  publish();
  void deleteChunks(id);
}

export function clearDoneDownloads(): void {
  jobs = jobs.filter((job) => job.status !== 'done');
  publish();
}

export function retryDownload(id: string): void {
  const job = jobs.find((item) => item.id === id);
  if (!job) return;
  const { url, name } = job;
  dismissDownload(id);
  startDownload({ url, name });
}

export function uploadDownloadUrl(id: string): string {
  return `${API_BASE}/images/${encodeURIComponent(id)}?dl=1`;
}

export function projectDownloadUrl(projectId: number, relPath: string): string {
  return projectFileDragUrl(projectId, relPath);
}

export function sessionDownloadUrl(sessionId: string, path: string): string {
  return sessionFileDragUrl(sessionId, path);
}

export function sessionZipEntryDownloadUrl(sessionId: string, key: string, entry: string): string {
  return `${API_BASE}/sessions/${encodeURIComponent(sessionId)}/file?dl=1&zip=${encodeURIComponent(key)}&entry=${encodeURIComponent(entry)}`;
}

export function projectAssetDownloadUrl(projectId: number, relPath: string): string {
  return `${API_BASE}/projects/${projectId}/asset-file?dl=1&path=${encodeURIComponent(relPath)}`;
}

export function globalFileDownloadUrl(relPath: string): string {
  return `${API_BASE}/global-file?dl=1&path=${encodeURIComponent(relPath)}`;
}

export function libraryAssetDownloadUrl(libraryId: number, rel: string, path: string): string {
  return `${API_BASE}/libraries/${libraryId}/asset-file?dl=1&rel=${encodeURIComponent(rel)}&path=${encodeURIComponent(path)}`;
}

export function globalSkillDownloadUrl(
  projectId: number,
  q: { source: string; name: string; pluginKey?: string; path: string },
): string {
  const params = new URLSearchParams({ dl: '1', source: q.source, name: q.name, path: q.path });
  if (q.pluginKey) params.set('pluginKey', q.pluginKey);
  return `${API_BASE}/projects/${projectId}/skills/global/file?${params}`;
}

export function hookPluginExportDownloadUrl(id: string): string {
  return `${API_BASE}/hooks/plugins/${encodeURIComponent(id)}/export`;
}
