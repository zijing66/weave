import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openDatabase } from './db.js';
import { getDbPath } from './paths.js';
import {
  HookEventRepository,
  type ConversationTimeBound,
  type HookEventRow,
  type SeedEventRow,
  type ToolEchoBound,
} from '../repositories/hook-events.js';
import { SessionRepository } from '../repositories/sessions.js';
import type { SessionRow } from '../repositories/session-rows.js';

export interface DbReadWorker {
  recentBySessions(
    sessionIds: readonly string[],
    limitPerSession: number,
  ): Promise<Map<string, SeedEventRow[]>>;
  listBySession(
    sessionId: string,
    limit?: number,
    beforeId?: number,
    types?: readonly string[],
    afterId?: number,
  ): Promise<HookEventRow[]>;
  listByTools(
    sessionId: string,
    tools: readonly string[],
    needle: string | null,
    limit: number,
    sinceId?: number,
  ): Promise<HookEventRow[]>;
  listByToolsInTime(opts: {
    sessionId: string;
    tools: readonly string[];
    needle: string | null;
    before?: ToolEchoBound;
    after?: ToolEchoBound;
    limit: number;
    order: 'asc' | 'desc';
  }): Promise<HookEventRow[]>;
  latestBySession(
    sessionId: string,
    types?: readonly string[],
  ): Promise<{ id: number; source: string; eventType: string } | null>;
  listConversationByTime(opts: {
    projectId: number;
    sessionId: string;
    before?: ConversationTimeBound;
    after?: ConversationTimeBound;
    limit: number;
    order: 'asc' | 'desc';
  }): Promise<HookEventRow[]>;
  listWithCounts(
    projectId: number | undefined,
    sessionIds: readonly string[] | undefined,
    scopeProjects: readonly number[] | null,
    idleRetentionMs: number,
  ): Promise<SessionRow[]>;
  unreadCountsFor(
    sessionIds: readonly string[],
    scopeProjects: readonly number[] | null,
  ): Promise<Record<string, number>>;
  lastMainEventAtMany(sessionIds: readonly string[]): Promise<Record<string, string>>;
  sessionSignal(sessionId: string): Promise<{
    turnOpen: boolean | null;
    hasRun: boolean;
    lastMainEventAt: string | null;
  } | null>;
  close(): Promise<void>;
}

type ReadJob =
  | {
      id: number;
      kind: 'recentBySessions';
      sessionIds: string[];
      limitPerSession: number;
    }
  | {
      id: number;
      kind: 'listBySession';
      sessionId: string;
      limit: number;
      beforeId?: number;
      types?: string[];
      afterId?: number;
    }
  | {
      id: number;
      kind: 'listByTools';
      sessionId: string;
      tools: string[];
      needle: string | null;
      limit: number;
      sinceId?: number;
    }
  | {
      id: number;
      kind: 'listByToolsInTime';
      sessionId: string;
      tools: string[];
      needle: string | null;
      before?: ToolEchoBound;
      after?: ToolEchoBound;
      limit: number;
      order: 'asc' | 'desc';
    }
  | {
      id: number;
      kind: 'latestBySession';
      sessionId: string;
      types?: string[];
    }
  | {
      id: number;
      kind: 'listConversationByTime';
      projectId: number;
      sessionId: string;
      before?: ConversationTimeBound;
      after?: ConversationTimeBound;
      limit: number;
      order: 'asc' | 'desc';
    }
  | {
      id: number;
      kind: 'listWithCounts';
      projectId?: number;
      sessionIds?: string[];
      scopeProjects: number[] | null;
      idleRetentionMs: number;
    }
  | {
      id: number;
      kind: 'unreadCountsFor';
      sessionIds: string[];
      scopeProjects: number[] | null;
    }
  | {
      id: number;
      kind: 'lastMainEventAtMany';
      sessionIds: string[];
    }
  | {
      id: number;
      kind: 'sessionSignal';
      sessionId: string;
    };

type ReadResult = { id: number; ok: true; result: unknown } | { id: number; ok: false; error: string };
type ReadJobInput =
  | Omit<Extract<ReadJob, { kind: 'recentBySessions' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'listBySession' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'listByTools' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'listByToolsInTime' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'latestBySession' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'listConversationByTime' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'listWithCounts' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'unreadCountsFor' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'lastMainEventAtMany' }>, 'id'>
  | Omit<Extract<ReadJob, { kind: 'sessionSignal' }>, 'id'>;

interface ReadWorkerData {
  dbReadWorker?: boolean;
  dbPath: string;
}

interface QueuedRead {
  id: number;
  job: ReadJob;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  pendingId: number | null;
}

export function dbReadWorkerCount(): number {
  const raw = process.env.WEAVE_DB_READ_WORKERS;
  if (raw === '0') return 0;
  const n = raw ? Number(raw) : NaN;
  return Math.min(4, Number.isInteger(n) && n > 0 ? n : 2);
}

export function dbReadWorkersEnabled(): boolean {
  return dbReadWorkerCount() > 0;
}

/** 主数据库的只读查询 worker 池：每线程独立只读连接，主线程只收消息（WAL 并发读）。 */
export function startDbReadWorker(
  dbPath: string = getDbPath(),
  opts: { workers?: number } = {},
): DbReadWorker {
  if (dbPath === ':memory:') throw new Error('db read worker requires a file database');
  const size = Math.max(1, Math.min(4, opts.workers ?? dbReadWorkerCount()));
  let slots: WorkerSlot[] = [];
  let queue: QueuedRead[] = [];
  let seq = 0;
  let closed = false;
  const pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();

  const spawn = (): WorkerSlot => {
    const tsSource = import.meta.url.endsWith('.ts');
    const hasTsxLoader = process.execArgv.some((a) => a.includes('tsx'));
    const w = new Worker(new URL(import.meta.url), {
      workerData: { dbReadWorker: true, dbPath } satisfies ReadWorkerData,
      name: 'weave-db-reader',
      ...(tsSource && !hasTsxLoader ? { execArgv: ['--import', 'tsx'] } : {}),
    });
    const slot: WorkerSlot = { worker: w, busy: false, pendingId: null };
    w.on('message', (msg: ReadResult) => {
      const p = pending.get(msg.id);
      if (!p) return;
      pending.delete(msg.id);
      const current = slots.find((s) => s.worker === w);
      if (current) {
        current.busy = false;
        current.pendingId = null;
      }
      if (msg.ok) p.resolve(msg.result);
      else p.reject(new Error(msg.error));
      pump();
    });
    const fail = (err: Error): void => {
      if (!slots.includes(slot)) return;
      slots = slots.filter((s) => s !== slot);
      const id = slot.pendingId;
      if (id !== null) {
        slot.pendingId = null;
        slot.busy = false;
        const p = pending.get(id);
        if (p) {
          pending.delete(id);
          p.reject(err);
        }
      }
      void w.terminate().catch(() => undefined);
      if (!closed) pump();
    };
    w.on('error', (err) => fail(err instanceof Error ? err : new Error(String(err))));
    w.on('exit', (code) => {
      fail(new Error(`db read worker exited with code ${code}`));
    });
    slots.push(slot);
    return slot;
  };

  const pump = (): void => {
    if (closed) return;
    while (queue.length > 0) {
      let slot = slots.find((s) => !s.busy) ?? null;
      if (!slot && slots.length < size) slot = spawn();
      if (!slot) return;
      const task = queue.shift()!;
      slot.busy = true;
      slot.pendingId = task.id;
      pending.set(task.id, { resolve: task.resolve, reject: task.reject });
      try {
        slot.worker.postMessage(task.job satisfies ReadJob);
      } catch (err) {
        pending.delete(task.id);
        slot.busy = false;
        slot.pendingId = null;
        task.reject(err instanceof Error ? err : new Error(String(err)));
      }
    }
  };

  const enqueue = <T>(job: ReadJobInput, transform: (value: unknown) => T): Promise<T> => {
    if (closed) return Promise.reject(new Error('db read worker closed'));
    return new Promise<T>((resolve, reject) => {
      const id = ++seq;
      queue.push({
        id,
        job: { ...job, id } as ReadJob,
        resolve: (value) => resolve(transform(value)),
        reject,
      });
      pump();
    });
  };

  return {
    recentBySessions(sessionIds, limitPerSession) {
      return enqueue(
        { kind: 'recentBySessions', sessionIds: [...sessionIds], limitPerSession },
        (value) => new Map(value as Array<[string, SeedEventRow[]]>),
      );
    },
    listBySession(sessionId, limit = 300, beforeId, types, afterId) {
      return enqueue<HookEventRow[]>(
        {
          kind: 'listBySession',
          sessionId,
          limit,
          ...(beforeId != null ? { beforeId } : {}),
          ...(types?.length ? { types: [...types] } : {}),
          ...(afterId != null ? { afterId } : {}),
        },
        (value) => value as HookEventRow[],
      );
    },
    listByTools(sessionId, tools, needle, limit, sinceId) {
      return enqueue<HookEventRow[]>(
        {
          kind: 'listByTools',
          sessionId,
          tools: [...tools],
          needle,
          limit,
          ...(sinceId != null ? { sinceId } : {}),
        },
        (value) => value as HookEventRow[],
      );
    },
    listByToolsInTime(opts) {
      return enqueue<HookEventRow[]>(
        {
          kind: 'listByToolsInTime',
          ...opts,
          tools: [...opts.tools],
        },
        (value) => value as HookEventRow[],
      );
    },
    latestBySession(sessionId, types) {
      return enqueue<{ id: number; source: string; eventType: string } | null>(
        {
          kind: 'latestBySession',
          sessionId,
          ...(types?.length ? { types: [...types] } : {}),
        },
        (value) => value as { id: number; source: string; eventType: string } | null,
      );
    },
    listConversationByTime(opts) {
      return enqueue<HookEventRow[]>(
        {
          kind: 'listConversationByTime',
          ...opts,
        },
        (value) => value as HookEventRow[],
      );
    },
    listWithCounts(projectId, sessionIds, scopeProjects, idleRetentionMs) {
      return enqueue<SessionRow[]>(
        {
          kind: 'listWithCounts',
          ...(projectId !== undefined ? { projectId } : {}),
          ...(sessionIds && sessionIds.length > 0 ? { sessionIds: [...sessionIds] } : {}),
          scopeProjects: scopeProjects === null ? null : [...scopeProjects],
          idleRetentionMs,
        },
        (value) => value as SessionRow[],
      );
    },
    unreadCountsFor(sessionIds, scopeProjects) {
      return enqueue<Record<string, number>>(
        {
          kind: 'unreadCountsFor',
          sessionIds: [...sessionIds],
          scopeProjects: scopeProjects === null ? null : [...scopeProjects],
        },
        (value) => value as Record<string, number>,
      );
    },
    lastMainEventAtMany(sessionIds) {
      return enqueue<Record<string, string>>(
        { kind: 'lastMainEventAtMany', sessionIds: [...sessionIds] },
        (value) => value as Record<string, string>,
      );
    },
    sessionSignal(sessionId) {
      return enqueue<{
        turnOpen: boolean | null;
        hasRun: boolean;
        lastMainEventAt: string | null;
      } | null>(
        { kind: 'sessionSignal', sessionId },
        (value) =>
          value as {
            turnOpen: boolean | null;
            hasRun: boolean;
            lastMainEventAt: string | null;
          } | null,
      );
    },
    async close() {
      if (closed) return;
      closed = true;
      for (const task of queue.splice(0)) task.reject(new Error('db read worker closed'));
      for (const [, p] of pending) p.reject(new Error('db read worker closed'));
      pending.clear();
      const workers = slots.map((s) => s.worker);
      slots = [];
      await Promise.all(workers.map((w) => w.terminate().catch(() => undefined)));
    },
  };
}

if (!isMainThread && (workerData as ReadWorkerData | undefined)?.dbReadWorker === true) {
  const { dbPath } = workerData as ReadWorkerData;
  const db = openDatabase(dbPath, { migrate: false, readOnly: true });
  const repo = new HookEventRepository(db);
  const sessions = new SessionRepository(db);
  const withReadTx = <T>(fn: () => T): T => {
    db.exec('BEGIN');
    try {
      const result = fn();
      db.exec('COMMIT');
      return result;
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        /* closed */
      }
      throw err;
    }
  };
  let chain: Promise<void> = Promise.resolve();
  parentPort?.on('message', (job: ReadJob) => {
    chain = chain.then(async () => {
      try {
        let result: unknown;
        if (job.kind === 'recentBySessions') {
          const rows = await repo.recentBySessions(job.sessionIds, job.limitPerSession);
          result = [...rows.entries()];
        } else if (job.kind === 'listBySession') {
          result = repo.listBySession(job.sessionId, job.limit, job.beforeId, job.types, job.afterId);
        } else if (job.kind === 'listByTools') {
          result = repo.listByTools(job.sessionId, job.tools, job.needle, job.limit, job.sinceId);
        } else if (job.kind === 'listByToolsInTime') {
          result = repo.listByToolsInTime(job);
        } else if (job.kind === 'latestBySession') {
          result = repo.latestMetaBySession(job.sessionId, job.types);
        } else if (job.kind === 'listConversationByTime') {
          result = repo.listConversationByTime(job);
        } else if (job.kind === 'listWithCounts') {
          result = withReadTx(() =>
            sessions.listWithCountsScoped(
              job.projectId,
              job.sessionIds,
              job.scopeProjects,
              job.idleRetentionMs,
            ),
          );
        } else if (job.kind === 'unreadCountsFor') {
          result = withReadTx(() =>
            sessions.unreadCountsForScoped(job.sessionIds, job.scopeProjects),
          );
        } else if (job.kind === 'lastMainEventAtMany') {
          result = sessions.lastMainEventAtOfMany(job.sessionIds);
        } else {
          result = sessions.getBySessionId(job.sessionId)
            ? {
                turnOpen: sessions.turnOpenOf(job.sessionId),
                hasRun: sessions.hasRunOf(job.sessionId),
                lastMainEventAt: sessions.lastMainEventAtOf(job.sessionId),
              }
            : null;
        }
        parentPort?.postMessage({ id: job.id, ok: true, result } satisfies ReadResult);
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
