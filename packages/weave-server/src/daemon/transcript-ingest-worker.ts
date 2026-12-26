import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { Harness } from '@weavecode/core';
import { transcriptProjectorOf, type TranscriptProjector as HarnessProjector } from '@weavecode/harness';
import {
  IngestConflictError,
  ingestTranscriptFile,
  openTranscriptStore,
  type TranscriptProjector as StoreProjector,
  type TranscriptStore,
} from '@weavecode/transcript-store';

export function asStoreProjector(projector: HarnessProjector): StoreProjector {
  const adapter: StoreProjector = {
    get seq() {
      return projector.seq;
    },
    feed(line, out) {
      projector.feed(line, out);
    },
    serialize() {
      return projector.serialize();
    },
  };
  if (projector.restore) {
    adapter.restore = (state) => projector.restore!(state);
  }
  return adapter;
}

export interface TranscriptIngestJob {
  sessionId: string;
  harness: Harness;
  transcriptPath: string;
  pruneBeforeIso: string | null;
}

type WorkerRequest =
  | ({ id: number; kind: 'ingest' } & TranscriptIngestJob)
  | { id: number; kind: 'deleteScope'; sessionId: string }
  | { id: number; kind: 'pruneBefore'; cutoffIso: string }
  | { id: number; kind: 'pruneOrphans'; validSessionIds: string[] }
  | { id: number; kind: 'close' };

type WorkerResponse =
  | { id: number; ok: true; result?: unknown; closed?: boolean }
  | { id: number; ok: false; error: string };

interface WorkerData {
  transcriptIngestWorker?: boolean;
  dbPath: string;
}

export interface TranscriptIngestWorker {
  ingest(job: TranscriptIngestJob): Promise<boolean>;
  deleteScope(sessionId: string): void;
  pruneBefore(cutoffIso: string): void;
  pruneOrphans(validSessionIds: readonly string[]): void;
  close(): Promise<void>;
}

function workerExecArgv(): string[] | undefined {
  const tsSource = import.meta.url.endsWith('.ts');
  const hasTsxLoader = process.execArgv.some((arg) => arg.includes('tsx'));
  if (!tsSource || hasTsxLoader) return undefined;
  const conditions = process.execArgv.filter((arg) => arg.startsWith('--conditions='));
  return [...conditions, '--import', 'tsx'];
}

export function startTranscriptIngestWorker(dbPath: string): TranscriptIngestWorker {
  if (dbPath === ':memory:') throw new Error('transcript ingest worker requires a file database');
  const execArgv = workerExecArgv();
  const worker = new Worker(new URL(import.meta.url), {
    workerData: { transcriptIngestWorker: true, dbPath } satisfies WorkerData,
    name: 'weave-transcript-ingest',
    ...(execArgv ? { execArgv } : {}),
  });
  let closed = false;
  let exitResolve: (() => void) | null = null;
  let seq = 0;
  const pending = new Map<number, { resolve: (v: unknown) => void; reject: (err: Error) => void }>();

  const rejectPending = (err: Error): void => {
    for (const [, p] of pending) p.reject(err);
    pending.clear();
  };
  worker.on('message', (msg: WorkerResponse) => {
    if (msg.ok && msg.closed) {
      if (exitResolve) {
        const resolve = exitResolve;
        exitResolve = null;
        resolve();
      }
      return;
    }
    const p = pending.get(msg.id);
    if (!p) return;
    pending.delete(msg.id);
    if (msg.ok) p.resolve(msg.result);
    else p.reject(new Error(msg.error));
  });
  const failed = (err: Error): void => {
    if (closed) return;
    closed = true;
    rejectPending(err);
    if (exitResolve) {
      const resolve = exitResolve;
      exitResolve = null;
      resolve();
    }
  };
  worker.on('error', (err) => failed(err instanceof Error ? err : new Error(String(err))));
  worker.on('exit', (code) => failed(new Error(`transcript ingest worker exited with code ${code}`)));

  const nextId = (): number => {
    seq += 1;
    return seq;
  };
  const post = (request: WorkerRequest): void => {
    if (closed) return;
    try {
      worker.postMessage(request);
    } catch (err) {
      failed(err instanceof Error ? err : new Error(String(err)));
    }
  };

  return {
    ingest(job) {
      if (closed) return Promise.reject(new Error('transcript ingest worker closed'));
      const id = nextId();
      return new Promise<boolean>((resolve, reject) => {
        pending.set(id, {
          resolve: (value) => resolve(value === true),
          reject,
        });
        post({ id, kind: 'ingest', ...job });
      });
    },
    deleteScope(sessionId) {
      post({ id: nextId(), kind: 'deleteScope', sessionId });
    },
    pruneBefore(cutoffIso) {
      post({ id: nextId(), kind: 'pruneBefore', cutoffIso });
    },
    pruneOrphans(validSessionIds) {
      post({ id: nextId(), kind: 'pruneOrphans', validSessionIds: [...validSessionIds] });
    },
    close() {
      if (closed) return Promise.resolve();
      closed = true;
      return new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          void worker.terminate().catch(() => undefined);
          resolve();
        }, 2_000);
        timer.unref?.();
        exitResolve = () => {
          clearTimeout(timer);
          resolve();
        };
        try {
          worker.postMessage({ id: nextId(), kind: 'close' } satisfies WorkerRequest);
        } catch {
          clearTimeout(timer);
          exitResolve = null;
          resolve();
        }
      });
    },
  };
}

if (!isMainThread && (workerData as WorkerData | undefined)?.transcriptIngestWorker === true) {
  const { dbPath } = workerData as WorkerData;
  const store = openTranscriptStore(dbPath, { synchronous: 'off', initialize: false });
  let chain: Promise<void> = Promise.resolve();
  const post = (msg: WorkerResponse): void => parentPort?.postMessage(msg);

  const ingestOnce = async (
    job: TranscriptIngestJob,
    store: TranscriptStore,
  ): Promise<boolean> => {
    const surface = transcriptProjectorOf(job.harness);
    if (!surface) return false;
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const sources = store.listSources(job.sessionId);
        if (sources.some((s) => s.sourceKey !== job.transcriptPath)) {
          store.deleteScope(job.sessionId);
        }
        const ingested = await ingestTranscriptFile(store, {
          scopeId: job.sessionId,
          sourceKey: job.transcriptPath,
          harness: job.harness,
          filePath: job.transcriptPath,
          factory: () => asStoreProjector(surface.createProjector()),
        });
        if (ingested.rebuilt && job.pruneBeforeIso) {
          try {
            store.pruneBefore(job.pruneBeforeIso, job.sessionId);
          } catch {
            /* 缓存可重建：清理失败不拦查询 */
          }
        }
        return true;
      } catch (err) {
        if (err instanceof IngestConflictError && attempt === 0) continue;
        return false;
      }
    }
    return false;
  };

  const handle = async (msg: WorkerRequest): Promise<void> => {
    try {
      if (msg.kind === 'ingest') {
        const result = await ingestOnce(msg, store);
        post({ id: msg.id, ok: true, result });
        return;
      }
      if (msg.kind === 'deleteScope') {
        store.deleteScope(msg.sessionId);
        post({ id: msg.id, ok: true });
        return;
      }
      if (msg.kind === 'pruneBefore') {
        const result = store.pruneBefore(msg.cutoffIso);
        post({ id: msg.id, ok: true, result });
        return;
      }
      if (msg.kind === 'pruneOrphans') {
        const valid = new Set(msg.validSessionIds);
        const scopes = new Set(store.listSources().map((s) => s.scopeId));
        let removed = 0;
        for (const scopeId of scopes) {
          if (valid.has(scopeId)) continue;
          store.deleteScope(scopeId);
          removed += 1;
        }
        post({ id: msg.id, ok: true, result: removed });
        return;
      }
      try {
        store.close();
      } catch {
        /* already closed */
      }
      post({ id: msg.id, ok: true, closed: true });
      parentPort?.close();
      setImmediate(() => process.exit(0));
    } catch (err) {
      post({ id: msg.id, ok: false, error: err instanceof Error ? err.message : String(err) });
    }
  };

  parentPort?.on('message', (msg: WorkerRequest) => {
    if (!msg) return;
    chain = chain.then(() => handle(msg));
  });
}
