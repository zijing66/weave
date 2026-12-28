import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { openArchitectureCacheDatabase, openArchitectureDatabase, type ArchitectureDatabase } from '../persistence/database.js';
import { ArchitectureAnalysisCache } from '../persistence/analysis-cache.js';
import { resetDiscoveryCache } from '../providers/discovery.js';
import { buildArchitectureSnapshot, type PipelineResult } from './pipeline.js';

export interface ArchitectureBuildJob {
  dbPath: string;
  cachePath: string;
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
  private workers: Worker[] = [];
  private active = new Map<Worker, QueuedBuild>();
  private activeProjects = new Map<number, Worker>();
  private queue: QueuedBuild[] = [];
  private nextId = 1;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private readonly size: number;

  constructor(size = 2) {
    const raw = process.env.WEAVE_ARCH_BUILD_WORKERS;
    const envSize = raw ? Number(raw) : NaN;
    this.size = Math.max(1, Math.min(4, Number.isInteger(envSize) && envSize > 0 ? envSize : size));
  }

  private spawnWorker(): Worker {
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
    this.workers.push(worker);
    return worker;
  }

  private cleanup(entry: QueuedBuild): void {
    if (entry.signal && entry.abortListener) {
      entry.signal.removeEventListener('abort', entry.abortListener);
    }
    entry.abortListener = undefined;
  }

  private settle(worker: Worker, entry: QueuedBuild, err: Error | null, result?: PipelineResult): void {
    this.active.delete(worker);
    if (this.activeProjects.get(entry.job.projectId) === worker) {
      this.activeProjects.delete(entry.job.projectId);
    }
    this.cleanup(entry);
    if (err) entry.reject(err);
    else entry.resolve(result!);
    this.pump();
  }

  private onMessage(worker: Worker, msg: BuildWorkerResponse): void {
    if (msg.type === 'shutdown-done') return;
    const current = this.active.get(worker);
    if (!current || current.id !== msg.id) return;
    if (msg.type === 'progress') {
      current.onProgress?.(msg.progress);
      return;
    }
    if (msg.type === 'result') this.settle(worker, current, null, msg.result);
    else this.settle(worker, current, new Error(msg.error));
  }

  private onWorkerGone(worker: Worker, err: Error): void {
    if (!this.workers.includes(worker)) return;
    this.workers = this.workers.filter((w) => w !== worker);
    const current = this.active.get(worker);
    if (current) {
      this.settle(worker, current, err);
      return;
    }
    this.pump();
  }

  private pump(): void {
    if (this.closed) return;
    for (;;) {
      for (const entry of this.queue) {
        if (entry.signal?.aborted) {
          this.cleanup(entry);
          entry.reject(abortError());
        }
      }
      this.queue = this.queue.filter((entry) => !entry.signal?.aborted);
      const index = this.queue.findIndex((entry) => !this.activeProjects.has(entry.job.projectId));
      if (index < 0) return;
      let worker = this.workers.find((w) => !this.active.has(w)) ?? null;
      if (!worker && this.workers.length < this.size) worker = this.spawnWorker();
      if (!worker) return;
      const entry = this.queue.splice(index, 1)[0]!;
      this.active.set(worker, entry);
      this.activeProjects.set(entry.job.projectId, worker);
      if (entry.signal) {
        entry.abortListener = () => {
          if (this.active.get(worker)?.id === entry.id) {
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
        this.settle(worker, entry, err instanceof Error ? err : new Error(String(err)));
      }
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
    const workers = [...this.workers];
    for (const worker of workers) {
      const current = this.active.get(worker);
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
    }
    const rejectActive = (): void => {
      for (const [worker, current] of [...this.active.entries()]) {
        this.active.delete(worker);
        this.cleanup(current);
        current.reject(new Error('architecture build pool closed'));
      }
      this.activeProjects.clear();
    };
    if (workers.length === 0) {
      rejectActive();
      this.closePromise = Promise.resolve();
      return this.closePromise;
    }
    this.closePromise = new Promise<void>((resolve) => {
      let remaining = workers.length;
      let done = false;
      const finish = (): void => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        rejectActive();
        this.workers = this.workers.filter((w) => !workers.includes(w));
        resolve();
      };
      const timer = setTimeout(() => {
        for (const worker of workers) void worker.terminate().catch(() => undefined);
        finish();
      }, 2_000);
      timer.unref?.();
      for (const worker of workers) {
        worker.once('exit', () => {
          remaining -= 1;
          if (remaining <= 0) finish();
        });
      }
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
    let cacheDatabase: ArchitectureDatabase | null = null;
    let response: BuildWorkerResponse;
    try {
      if (job.resetDiscovery) resetDiscoveryCache();
      database = openArchitectureDatabase(job.dbPath);
      cacheDatabase = openArchitectureCacheDatabase(job.cachePath);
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
        cache: new ArchitectureAnalysisCache(cacheDatabase.db),
        onProgress: (progress) => post({ type: 'progress', id, progress }),
      });
      response = { type: 'result', id, result };
    } catch (err) {
      response = { type: 'error', id, error: err instanceof Error ? err.message : String(err) };
    } finally {
      controllers.delete(id);
      cacheDatabase?.close();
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
