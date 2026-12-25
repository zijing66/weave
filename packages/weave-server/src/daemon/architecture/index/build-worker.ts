import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { openArchitectureDatabase, type ArchitectureDatabase } from '../persistence/database.js';
import { resetDiscoveryCache } from '../providers/discovery.js';
import { buildArchitectureSnapshot, type PipelineResult } from './pipeline.js';

export interface ArchitectureBuildJob {
  dbPath: string;
  projectId: number;
  projectRoot: string;
  workspaceId: string;
  settings: ArchitectureSettings;
  snapshotId: string;
  mode: 'incremental' | 'full';
  changedFiles?: readonly string[];
  refreshDiscovery: boolean;
  resetDiscovery?: boolean;
}

interface BuildProgress {
  stage: string;
  processed: number;
  total: number;
}

type BuildWorkerRequest =
  | { type: 'run'; id: number; job: ArchitectureBuildJob }
  | { type: 'cancel'; id: number }
  | { type: 'shutdown' };

type BuildWorkerResponse =
  | { type: 'progress'; id: number; progress: BuildProgress }
  | { type: 'result'; id: number; result: PipelineResult }
  | { type: 'error'; id: number; error: string }
  | { type: 'shutdown-done' };

interface QueuedBuild {
  id: number;
  job: ArchitectureBuildJob;
  signal?: AbortSignal;
  onProgress?: (progress: BuildProgress) => void;
  resolve: (result: PipelineResult) => void;
  reject: (err: Error) => void;
  abortListener?: () => void;
}

function abortError(): Error {
  const err = new Error('The operation was aborted');
  err.name = 'AbortError';
  return err;
}

function workerExecArgv(): string[] | undefined {
  const tsSource = import.meta.url.endsWith('.ts');
  const hasTsxLoader = process.execArgv.some((arg) => arg.includes('tsx'));
  if (!tsSource || hasTsxLoader) return undefined;
  const conditions = process.execArgv.filter((arg) => arg.startsWith('--conditions='));
  return [...conditions, '--import', 'tsx'];
}

export class ArchitectureBuildPool {
  private worker: Worker | null = null;
  private active: QueuedBuild | null = null;
  private queue: QueuedBuild[] = [];
  private nextId = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    const execArgv = workerExecArgv();
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { architectureBuildWorker: true },
      name: 'weave-architecture-build',
      ...(execArgv ? { execArgv } : {}),
    });
    worker.on('message', (msg: BuildWorkerResponse) => this.onMessage(worker, msg));
    const fail = (err: Error): void => this.onWorkerGone(worker, err);
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (code !== 0) fail(new Error(`architecture build worker exited with code ${code}`));
      else this.onWorkerGone(worker, new Error('architecture build worker exited'));
    });
    this.worker = worker;
    return worker;
  }

  private cleanup(entry: QueuedBuild): void {
    if (entry.signal && entry.abortListener) {
      entry.signal.removeEventListener('abort', entry.abortListener);
    }
    entry.abortListener = undefined;
  }

  private onMessage(worker: Worker, msg: BuildWorkerResponse): void {
    if (this.worker !== worker) return;
    if (msg.type === 'shutdown-done') return;
    const current = this.active;
    if (!current || current.id !== msg.id) return;
    if (msg.type === 'progress') {
      current.onProgress?.(msg.progress);
      return;
    }
    this.active = null;
    this.cleanup(current);
    if (msg.type === 'result') current.resolve(msg.result);
    else current.reject(new Error(msg.error));
    this.pump();
  }

  private onWorkerGone(worker: Worker, err: Error): void {
    if (this.worker !== worker) return;
    this.worker = null;
    const current = this.active;
    if (current) {
      this.active = null;
      this.cleanup(current);
      current.reject(err);
    }
    this.pump();
  }

  private pump(): void {
    if (this.closed || this.active) return;
    while (this.queue.length > 0) {
      const entry = this.queue.shift()!;
      if (entry.signal?.aborted) {
        this.cleanup(entry);
        entry.reject(abortError());
        continue;
      }
      let worker: Worker;
      try {
        worker = this.ensureWorker();
      } catch (err) {
        this.cleanup(entry);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      this.active = entry;
      if (entry.signal) {
        entry.abortListener = () => {
          if (this.active?.id === entry.id) {
            try {
              worker.postMessage({ type: 'cancel', id: entry.id } satisfies BuildWorkerRequest);
            } catch {
              /* worker went away; exit handler settles the job */
            }
          }
        };
        entry.signal.addEventListener('abort', entry.abortListener, { once: true });
      }
      try {
        worker.postMessage({ type: 'run', id: entry.id, job: entry.job } satisfies BuildWorkerRequest);
      } catch (err) {
        this.active = null;
        this.cleanup(entry);
        entry.reject(err instanceof Error ? err : new Error(String(err)));
        continue;
      }
      return;
    }
  }

  run(
    job: ArchitectureBuildJob,
    opts: { signal?: AbortSignal; onProgress?: (progress: BuildProgress) => void } = {},
  ): Promise<PipelineResult> {
    if (this.closed) return Promise.reject(new Error('architecture build pool closed'));
    if (opts.signal?.aborted) return Promise.reject(abortError());
    return new Promise<PipelineResult>((resolve, reject) => {
      this.queue.push({
        id: this.nextId++,
        job,
        signal: opts.signal,
        onProgress: opts.onProgress,
        resolve,
        reject,
      });
      this.pump();
    });
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    for (const entry of this.queue.splice(0)) {
      this.cleanup(entry);
      entry.reject(new Error('architecture build pool closed'));
    }
    const worker = this.worker;
    if (!worker) {
      const current = this.active;
      if (current) {
        this.active = null;
        this.cleanup(current);
        current.reject(new Error('architecture build pool closed'));
      }
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    const current = this.active;
    if (current?.signal && !current.signal.aborted) {
      try {
        worker.postMessage({ type: 'cancel', id: current.id } satisfies BuildWorkerRequest);
      } catch {
        /* ignore */
      }
    }
    try {
      worker.postMessage({ type: 'shutdown' } satisfies BuildWorkerRequest);
    } catch {
      /* ignore */
    }
    this.closePromise = new Promise<void>((resolve) => {
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        const active = this.active;
        if (active) {
          this.active = null;
          this.cleanup(active);
          active.reject(new Error('architecture build pool closed'));
        }
        if (this.worker === worker) this.worker = null;
        resolve();
      };
      const timer = setTimeout(() => {
        void worker.terminate().catch(() => undefined);
        finish();
      }, 2_000);
      timer.unref?.();
      worker.once('exit', finish);
      worker.once('message', (msg: BuildWorkerResponse) => {
        if (msg.type === 'shutdown-done') finish();
      });
    });
    return this.closePromise;
  }
}

if (!isMainThread && (workerData as { architectureBuildWorker?: boolean } | undefined)?.architectureBuildWorker === true) {
  const controllers = new Map<number, AbortController>();
  let shuttingDown = false;
  let chain: Promise<void> = Promise.resolve();

  const post = (msg: BuildWorkerResponse): void => parentPort?.postMessage(msg);

  const execute = async (id: number, job: ArchitectureBuildJob): Promise<void> => {
    const controller = new AbortController();
    controllers.set(id, controller);
    let database: ArchitectureDatabase | null = null;
    let response: BuildWorkerResponse;
    try {
      if (job.resetDiscovery) resetDiscoveryCache();
      database = openArchitectureDatabase(job.dbPath);
      const result = await buildArchitectureSnapshot(database.db, {
        projectId: job.projectId,
        projectRoot: job.projectRoot,
        workspaceId: job.workspaceId,
        settings: job.settings,
        snapshotId: job.snapshotId,
        mode: job.mode,
        changedFiles: job.changedFiles,
        refreshDiscovery: job.refreshDiscovery,
        signal: controller.signal,
        onProgress: (progress) => post({ type: 'progress', id, progress }),
      });
      response = { type: 'result', id, result };
    } catch (err) {
      response = { type: 'error', id, error: err instanceof Error ? err.message : String(err) };
    } finally {
      controllers.delete(id);
      database?.close();
    }
    post(response);
  };

  parentPort?.on('message', (msg: BuildWorkerRequest) => {
    if (!msg) return;
    if (msg.type === 'run') {
      chain = chain
        .then(async () => {
          if (shuttingDown) {
            post({ type: 'error', id: msg.id, error: 'architecture build worker is shutting down' });
            return;
          }
          await execute(msg.id, msg.job);
        })
        .catch(() => undefined);
      return;
    }
    if (msg.type === 'cancel') {
      controllers.get(msg.id)?.abort();
      return;
    }
    if (msg.type === 'shutdown') {
      shuttingDown = true;
      for (const controller of controllers.values()) controller.abort();
      void chain.then(() => {
        post({ type: 'shutdown-done' });
        parentPort?.close();
        setImmediate(() => process.exit(0));
      });
    }
  });
}
