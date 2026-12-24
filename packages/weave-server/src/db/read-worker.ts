import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openDatabase } from './db.js';
import { getDbPath } from './paths.js';
import { HookEventRepository, type SeedEventRow } from '../repositories/hook-events.js';

export interface DbReadWorker {
  recentBySessions(
    sessionIds: readonly string[],
    limitPerSession: number,
  ): Promise<Map<string, SeedEventRow[]>>;
  close(): Promise<void>;
}

type ReadJob = {
  id: number;
  kind: 'recentBySessions';
  sessionIds: string[];
  limitPerSession: number;
};

type ReadResult =
  | { id: number; ok: true; result: Array<[string, SeedEventRow[]]> }
  | { id: number; ok: false; error: string };

interface ReadWorkerData {
  dbReadWorker?: boolean;
  dbPath: string;
}

/** 主数据库的只读查询线程：独立连接，主线程只收消息（WAL 下并发读）。 */
export function startDbReadWorker(dbPath: string = getDbPath()): DbReadWorker {
  let worker: Worker | null = null;
  let seq = 0;
  const pending = new Map<
    number,
    { resolve: (value: Map<string, SeedEventRow[]>) => void; reject: (err: Error) => void }
  >();

  const failAll = (err: Error): void => {
    for (const p of pending.values()) p.reject(err);
    pending.clear();
    worker = null;
  };

  const ensureWorker = (): Worker => {
    if (worker) return worker;
    const tsSource = import.meta.url.endsWith('.ts');
    const hasTsxLoader = process.execArgv.some((a) => a.includes('tsx'));
    const w = new Worker(new URL(import.meta.url), {
      workerData: { dbReadWorker: true, dbPath } satisfies ReadWorkerData,
      name: 'weave-db-reader',
      ...(tsSource && !hasTsxLoader ? { execArgv: ['--import', 'tsx'] } : {}),
    });
    w.on('message', (msg: ReadResult) => {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      if (msg.ok) p.resolve(new Map(msg.result));
      else p.reject(new Error(msg.error));
    });
    w.on('error', (err) => failAll(err instanceof Error ? err : new Error(String(err))));
    w.on('exit', (code) => {
      if (pending.size > 0) failAll(new Error(`db read worker exited with code ${code}`));
      else if (worker === w) worker = null;
    });
    worker = w;
    return w;
  };

  return {
    recentBySessions(sessionIds, limitPerSession) {
      const w = ensureWorker();
      const id = ++seq;
      return new Promise((resolve, reject) => {
        pending.set(id, { resolve, reject });
        try {
          w.postMessage({
            id,
            kind: 'recentBySessions',
            sessionIds: [...sessionIds],
            limitPerSession,
          } satisfies ReadJob);
        } catch (err) {
          pending.delete(id);
          reject(err instanceof Error ? err : new Error(String(err)));
        }
      });
    },
    async close() {
      const w = worker;
      worker = null;
      failAll(new Error('db read worker closed'));
      if (w) await w.terminate();
    },
  };
}

if (!isMainThread && (workerData as ReadWorkerData | undefined)?.dbReadWorker === true) {
  const { dbPath } = workerData as ReadWorkerData;
  const db = openDatabase(dbPath, { migrate: false });
  const repo = new HookEventRepository(db);
  let chain: Promise<void> = Promise.resolve();
  parentPort?.on('message', (job: ReadJob) => {
    chain = chain.then(async () => {
      try {
        if (job.kind === 'recentBySessions') {
          const result = await repo.recentBySessions(job.sessionIds, job.limitPerSession);
          parentPort?.postMessage({
            id: job.id,
            ok: true,
            result: [...result.entries()],
          } satisfies ReadResult);
        }
      } catch (err) {
        parentPort?.postMessage({
          id: job.id,
          ok: false,
          error: err instanceof Error ? err.message : String(err),
        } satisfies ReadResult);
      }
    });
  });
}
