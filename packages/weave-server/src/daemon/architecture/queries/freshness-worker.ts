import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { openArchitectureReadDatabase } from '../persistence/database.js';
import { architectureConfigHash } from '../index/pipeline.js';
import {
  discoverWorkspace,
  snapshotPreviousFiles,
  workspaceGitStamp,
  type WorkspaceGitFacts,
} from '../index/discover.js';
import { discoverProviders, resetDiscoveryCache } from '../providers/discovery.js';
import { providerSetHashOf } from '../providers/provider-set.js';
import { verifyReferencedPaths } from './freshness.js';

export interface StaleCheckJob {
  kind: 'stale-check';
  dbPath: string;
  workspaceId: string;
  workspaceRoot: string;
  active: {
    snapshotId: string;
    storageSnapshotId: string | null;
    manifestHash: string;
    providerSetHash: string;
    configHash: string;
  };
  hasWorkspace: boolean;
  lastGitStamp: string | null;
  settings: ArchitectureSettings;
}

export interface VerifyFilesJob {
  kind: 'verify-files';
  dbPath: string;
  snapshotId: string;
  workspaceRoot: string;
  candidates: string[];
}

export type FreshnessJob =
  | StaleCheckJob
  | VerifyFilesJob
  | { kind: 'reset-discovery' };

export interface StaleCheckJobResult {
  stale: boolean;
  touchGit: WorkspaceGitFacts | null;
}

export interface VerifyFilesResult {
  changedFiles: string[];
  uncheckedFiles: string[];
}

type WorkerResponse =
  | { id: number; ok: true; result?: unknown }
  | { id: number; ok: false; error: string };

interface FreshnessWorkerData {
  freshnessWorker?: boolean;
}

function workerExecArgv(): string[] | undefined {
  const tsSource = import.meta.url.endsWith('.ts');
  const hasTsxLoader = process.execArgv.some((arg) => arg.includes('tsx'));
  if (!tsSource || hasTsxLoader) return undefined;
  const conditions = process.execArgv.filter((arg) => arg.startsWith('--conditions='));
  return [...conditions, '--import', 'tsx'];
}

export class ArchitectureFreshnessPool {
  private worker: Worker | null = null;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private queue: Array<{
    id: number;
    job: FreshnessJob;
    resolve: (v: unknown) => void;
    reject: (e: Error) => void;
  }> = [];
  private busy = false;
  private nextId = 1;
  private closed = false;
  private disabled: boolean;

  constructor() {
    this.disabled = process.env.WEAVE_ARCH_FRESHNESS_WORKERS === '0';
  }

  get available(): boolean {
    return !this.disabled && !this.closed;
  }

  private spawn(): Worker {
    const execArgv = workerExecArgv();
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { freshnessWorker: true } satisfies FreshnessWorkerData,
      name: 'weave-architecture-freshness',
      ...(execArgv ? { execArgv } : {}),
    });
    worker.on('message', (msg: WorkerResponse) => {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      this.busy = false;
      if (msg.ok) pending.resolve(msg.result);
      else pending.reject(new Error(msg.error));
      this.pump();
    });
    const fail = (err: Error): void => {
      if (!this.worker) return;
      this.worker = null;
      this.busy = false;
      for (const [id, pending] of [...this.pending.entries()]) {
        this.pending.delete(id);
        pending.reject(err);
      }
      void worker.terminate().catch(() => undefined);
      this.pump();
    };
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (this.closed) return;
      fail(new Error(`architecture freshness worker exited with code ${code}`));
    });
    this.worker = worker;
    return worker;
  }

  private pump(): void {
    if (this.closed || this.disabled || this.busy) return;
    const next = this.queue.shift();
    if (!next) return;
    const worker = this.worker ?? this.spawn();
    this.busy = true;
    this.pending.set(next.id, { resolve: next.resolve, reject: next.reject });
    try {
      worker.postMessage({ id: next.id, job: next.job });
    } catch (err) {
      this.pending.delete(next.id);
      this.busy = false;
      next.reject(err instanceof Error ? err : new Error(String(err)));
      this.pump();
    }
  }

  private submit<T>(job: FreshnessJob): Promise<T> {
    if (this.closed) return Promise.reject(new Error('architecture freshness pool closed'));
    if (this.disabled) return Promise.reject(new Error('architecture freshness worker disabled'));
    return new Promise<T>((resolve, reject) => {
      this.queue.push({
        id: this.nextId++,
        job,
        resolve: resolve as (v: unknown) => void,
        reject,
      });
      this.pump();
    });
  }

  staleCheck(job: StaleCheckJob): Promise<StaleCheckJobResult> {
    return this.submit<StaleCheckJobResult>(job);
  }

  verifyFiles(job: VerifyFilesJob): Promise<VerifyFilesResult> {
    return this.submit<VerifyFilesResult>(job);
  }

  resetDiscovery(): void {
    if (this.closed || this.disabled || !this.worker) return;
    const id = this.nextId++;
    try {
      this.worker.postMessage({ id, job: { kind: 'reset-discovery' } satisfies FreshnessJob });
    } catch {
      /* worker unavailable */
    }
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    const err = new Error('architecture freshness pool closed');
    for (const queued of this.queue.splice(0)) queued.reject(err);
    for (const [, pending] of this.pending) pending.reject(err);
    this.pending.clear();
    this.busy = false;
    const worker = this.worker;
    this.worker = null;
    if (worker) void worker.terminate().catch(() => undefined);
  }
}

if (!isMainThread && (workerData as FreshnessWorkerData | undefined)?.freshnessWorker === true) {
  let chain: Promise<void> = Promise.resolve();

  const runJob = async (job: FreshnessJob): Promise<unknown> => {
    if (job.kind === 'reset-discovery') {
      resetDiscoveryCache();
      return null;
    }
    const database = openArchitectureReadDatabase(job.dbPath);
    try {
      if (job.kind === 'verify-files') {
        return await verifyReferencedPaths(
          database.db,
          job.snapshotId,
          job.workspaceRoot,
          job.candidates,
        );
      }
      const settings = job.settings;
      if (job.active.configHash !== architectureConfigHash(settings)) {
        return { stale: true, touchGit: null } satisfies StaleCheckJobResult;
      }
      const discovery = await discoverProviders(settings.providers);
      if (job.active.providerSetHash !== providerSetHashOf(discovery.validated)) {
        return { stale: true, touchGit: null } satisfies StaleCheckJobResult;
      }
      const stamp = await workspaceGitStamp(job.workspaceRoot);
      if (stamp !== null && job.lastGitStamp === stamp) {
        return { stale: false, touchGit: null } satisfies StaleCheckJobResult;
      }
      if (job.hasWorkspace && job.active.manifestHash) {
        try {
          const previousFiles = snapshotPreviousFiles(
            database.db,
            job.active.storageSnapshotId ?? job.active.snapshotId,
          );
          const discovered = await discoverWorkspace(job.workspaceRoot, { previousFiles });
          if (discovered.manifestHash === job.active.manifestHash) {
            return { stale: false, touchGit: discovered.git } satisfies StaleCheckJobResult;
          }
        } catch {
          /* fall through to stale */
        }
      }
      return { stale: true, touchGit: null } satisfies StaleCheckJobResult;
    } finally {
      database.close();
    }
  };

  parentPort?.on('message', (msg: { id: number; job: FreshnessJob }) => {
    if (!msg || typeof msg.id !== 'number' || !msg.job) return;
    chain = chain.then(() =>
      runJob(msg.job)
        .then((result) =>
          parentPort?.postMessage({ id: msg.id, ok: true, result } satisfies WorkerResponse),
        )
        .catch((err: unknown) =>
          parentPort?.postMessage({
            id: msg.id,
            ok: false,
            error: err instanceof Error ? err.message : String(err),
          } satisfies WorkerResponse),
        ),
    );
  });
}
