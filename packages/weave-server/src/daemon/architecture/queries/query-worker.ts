import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { ArchitectureContract, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
import { openArchitectureReadDatabase } from '../persistence/database.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import {
  listSnapshotEdges,
  listSnapshotFiles,
  listSnapshotSymbols,
  queryEvidence,
  searchSymbols,
  snapshotCounts,
} from '../persistence/query.js';
import { healthMetrics } from '../workspaces/compare.js';
import type { HealthMetricThresholds } from '../health/metrics/model.js';
import { runArchitectureCheck } from '../rules/engine.js';
import { KnowledgeService } from '../knowledge/knowledge-service.js';
import { buildExplore } from '../intelligence/explore.js';
import { buildStaticImpact, type StaticImpactInput } from '../intelligence/impact.js';
import { buildComposition, buildDependencies } from '../composition.js';
import { buildGraphBootstrap, buildGraphExpand, buildGraphPatch } from '../graph-query.js';

type QueryJobBase = {
  dbPath: string;
  projectId: number;
  projectRoot: string;
};

export type ArchitectureQueryJob =
  | (QueryJobBase & {
      kind: 'overview';
      workspaceId: string;
      active: SnapshotRow;
      modules: ArchitectureModule[];
      rules: ArchitectureRule[];
      contracts: ArchitectureContract[];
      thresholds?: Record<string, HealthMetricThresholds>;
    })
  | (QueryJobBase & {
      kind: 'explore';
      snapshot: SnapshotRow;
      workspaceId: string;
      modules: ArchitectureModule[];
      input: Record<string, unknown>;
    })
  | (QueryJobBase & {
      kind: 'impact';
      snapshot: SnapshotRow | null;
      input: StaticImpactInput;
    })
  | (QueryJobBase & {
      kind: 'composition';
      snapshotId: string | null;
      projectName: string;
      modules: ArchitectureModule[];
      opts: { workspaceId: string; area: string; color: string; depth: number; limit: number; readOnly?: boolean };
    })
  | (QueryJobBase & {
      kind: 'dependencies';
      snapshotId: string | null;
      modules: ArchitectureModule[];
      opts: {
        workspaceId: string;
        groupBy: 'module' | 'package';
        relation?: string;
        direction?: 'in' | 'out' | 'both';
        moduleId?: string;
        depth: number;
        readOnly?: boolean;
        includeExternal?: boolean;
        includeDocumentation?: boolean;
        includeUnresolved?: boolean;
      };
    })
  | (QueryJobBase & {
      kind: 'graph-bootstrap';
      snapshotId: string | null;
      modules: ArchitectureModule[];
      opts: {
        workspaceId: string;
        relations?: string;
        limit?: number;
        cursor?: string | null;
        readOnly?: boolean;
        includeExternal?: boolean;
        depth?: number;
        projectName?: string;
      };
    })
  | (QueryJobBase & {
      kind: 'graph-expand';
      snapshotId: string | null;
      modules: ArchitectureModule[];
      opts: {
        workspaceId: string;
        nodeId: string;
        direction?: 'in' | 'out' | 'both';
        relations?: string;
        limit?: number;
        cursor?: string | null;
        readOnly?: boolean;
      };
    })
  | (QueryJobBase & {
      kind: 'graph-patch';
      snapshotId: string | null;
      modules: ArchitectureModule[];
      opts: { workspaceId: string; baseProjectionId: string; relations?: string; readOnly?: boolean };
    })
  | (QueryJobBase & {
      kind: 'status-cache';
      snapshotId: string | null;
    })
  | (QueryJobBase & {
      kind: 'snapshot-files';
      snapshotId: string;
      opts: { status?: string; limit: number; cursor?: string | null };
    })
  | (QueryJobBase & {
      kind: 'snapshot-symbols';
      snapshotId: string;
      opts: { file?: string; limit: number; cursor?: string | null };
    })
  | (QueryJobBase & {
      kind: 'snapshot-edges';
      snapshotId: string;
      opts: {
        from?: string;
        to?: string;
        relation?: string;
        resolutionStatus?: string;
        limit: number;
        cursor?: string | null;
      };
    })
  | (QueryJobBase & {
      kind: 'symbol-search';
      snapshotId: string;
      params: {
        query: string;
        file?: string;
        kind?: string;
        limit: number;
        cursor?: string | null;
      };
    })
  | (QueryJobBase & {
      kind: 'evidence-query';
      snapshotId: string;
      opts: {
        subjectRef?: string;
        predicate?: string;
        source?: string;
        ids?: string[];
        limit: number;
        cursor?: string | null;
      };
    })
  | (QueryJobBase & {
      kind: 'coverage';
      snapshotId: string;
    })
  | (QueryJobBase & {
      kind: 'snapshot-counts';
      snapshotId: string;
    })
  | (QueryJobBase & {
      kind: 'recover-probe';
    });

interface QueryWorkerRequest {
  id: number;
  job: ArchitectureQueryJob;
}

interface QueryWorkerResponse {
  id: number;
  result?: unknown;
  error?: string;
}

export interface OverviewWorkerResult {
  counts: ReturnType<typeof snapshotCounts>;
  languages: Array<{ language: string; files: number }>;
  metrics: ReturnType<typeof healthMetrics>;
  ruleViolationCount: number | null;
  criticalViolations: number | null;
}

export class ArchitectureQueryPool {
  private workers: Worker[] = [];
  private pending = new Map<
    number,
    { worker: Worker; resolve: (value: unknown) => void; reject: (err: Error) => void }
  >();
  private nextId = 1;
  private nextWorker = 0;
  private disabled = false;
  private closed = false;

  constructor(private readonly size = 2) {
    if (process.env.WEAVE_ARCH_QUERY_WORKERS === '0') this.disabled = true;
  }

  private spawnWorker(slot: number): void {
    const tsSource = import.meta.url.endsWith('.ts');
    const hasTsxLoader = process.execArgv.some((arg) => arg.includes('tsx'));
    const execArgv =
      tsSource && !hasTsxLoader
        ? [...process.execArgv.filter((arg) => arg.startsWith('--conditions=')), '--import', 'tsx']
        : undefined;
    const worker = new Worker(new URL(import.meta.url), {
      workerData: { architectureQueryWorker: true },
      name: `weave-architecture-query-${slot}`,
      ...(execArgv ? { execArgv } : {}),
    });
    worker.on('message', (msg: QueryWorkerResponse) => {
      const pending = this.pending.get(msg.id);
      if (!pending) return;
      this.pending.delete(msg.id);
      if (msg.error !== undefined) pending.reject(new Error(msg.error));
      else pending.resolve(msg.result);
    });
    const fail = (err: Error): void => {
      if (this.closed || !this.workers.includes(worker)) return;
      this.workers = this.workers.filter((w) => w !== worker);
      for (const [id, pending] of [...this.pending.entries()]) {
        if (pending.worker !== worker) continue;
        this.pending.delete(id);
        pending.reject(err);
      }
      void worker.terminate().catch(() => undefined);
    };
    worker.on('error', fail);
    worker.on('exit', (code) => {
      if (this.closed) {
        this.workers = this.workers.filter((w) => w !== worker);
        return;
      }
      fail(new Error(`architecture query worker exited with code ${code}`));
    });
    this.workers.push(worker);
  }

  private workerList(): Worker[] {
    if (this.disabled) throw new Error('architecture query worker unavailable');
    const target = Math.max(1, this.size);
    for (let slot = 0; this.workers.length < target; slot += 1) this.spawnWorker(slot);
    return this.workers;
  }

  async run<T>(job: ArchitectureQueryJob): Promise<T> {
    if (this.closed) throw new Error('architecture query pool closed');
    const workers = this.workerList();
    const worker = workers[this.nextWorker++ % workers.length]!;
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { worker, resolve: resolve as (value: unknown) => void, reject });
      try {
        worker.postMessage({ id, job } satisfies QueryWorkerRequest);
      } catch (err) {
        this.pending.delete(id);
        reject(err instanceof Error ? err : new Error(String(err)));
      }
    });
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    for (const [, pending] of this.pending) pending.reject(new Error('architecture query pool closed'));
    this.pending.clear();
    for (const worker of this.workers) void worker.terminate().catch(() => undefined);
    this.workers = [];
  }
}

if (!isMainThread && (workerData as { architectureQueryWorker?: boolean } | undefined)?.architectureQueryWorker === true) {
  const knowledgeByRoot = new Map<string, KnowledgeService>();
  const knowledgeFor = (projectRoot: string, projectId: number): KnowledgeService => {
    const key = `${projectRoot}\0${projectId}`;
    let knowledge = knowledgeByRoot.get(key);
    if (!knowledge) {
      knowledge = new KnowledgeService(projectRoot, projectId);
      knowledgeByRoot.set(key, knowledge);
    }
    return knowledge;
  };

  const runJob = async (job: ArchitectureQueryJob): Promise<unknown> => {
    const database = openArchitectureReadDatabase(job.dbPath);
    try {
      const db = database.db;
      switch (job.kind) {
        case 'overview': {
          const knowledge = knowledgeFor(job.projectRoot, job.projectId);
          const counts = snapshotCounts(db, job.active.snapshot_id);
          const languages = (
            db
              .prepare(
                "SELECT COALESCE(language, 'other') AS language, COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' GROUP BY COALESCE(language, 'other') ORDER BY language",
              )
              .all(job.active.snapshot_id) as Array<{ language: string; n: number }>
          ).map((r) => ({ language: r.language, files: Number(r.n) }));
          const check =
            job.rules.length > 0
              ? await runArchitectureCheck(knowledge, db, job.projectId, job.projectRoot, job.active.snapshot_id, {
                  workspaceId: job.workspaceId,
                  includeObservations: false,
                })
              : null;
          const metrics = healthMetrics(
            db,
            job.active.snapshot_id,
            { modules: job.modules, rules: job.rules, contracts: job.contracts },
            job.projectRoot,
            { ruleCheck: check, workspaceId: job.workspaceId, thresholds: job.thresholds },
          );
          return {
            counts,
            languages,
            metrics,
            ruleViolationCount: check ? check.violations.length : 0,
            criticalViolations: check ? check.violations.filter((v) => v.severity === 'critical').length : 0,
          } satisfies OverviewWorkerResult;
        }
        case 'explore':
          return await buildExplore({
            db,
            snapshot: job.snapshot,
            projectRoot: job.projectRoot,
            workspaceId: job.workspaceId,
            modules: job.modules,
            input: job.input,
          });
        case 'impact':
          return await buildStaticImpact({
            db,
            knowledge: knowledgeFor(job.projectRoot, job.projectId),
            snapshot: job.snapshot,
            projectId: job.projectId,
            projectRoot: job.projectRoot,
            input: job.input,
          });
        case 'composition':
          return buildComposition(db, job.snapshotId, job.projectName, job.modules, {
            ...job.opts,
            readOnly: true,
          });
        case 'dependencies':
          return buildDependencies(db, job.snapshotId, job.modules, { ...job.opts, readOnly: true });
        case 'graph-bootstrap':
          return buildGraphBootstrap(db, job.snapshotId, job.modules, { ...job.opts, readOnly: true });
        case 'graph-expand':
          return buildGraphExpand(db, job.snapshotId, job.modules, { ...job.opts, readOnly: true });
        case 'graph-patch':
          return buildGraphPatch(db, job.snapshotId, job.modules, { ...job.opts, readOnly: true });
        case 'status-cache': {
          const row = db
            .prepare('SELECT COALESCE(SUM(payload_bytes), 0) AS total FROM analysis_cache')
            .get() as { total?: number } | undefined;
          const languages = job.snapshotId
            ? (
                db
                  .prepare(
                    "SELECT DISTINCT language FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' AND language IS NOT NULL",
                  )
                  .all(job.snapshotId) as Array<{ language: string | null }>
              )
                .map((item) => item.language)
                .filter((language): language is string => Boolean(language))
            : [];
          return { analysisCacheBytes: Number(row?.total ?? 0), languages };
        }
        case 'snapshot-files':
          return listSnapshotFiles(db, job.snapshotId, job.opts);
        case 'snapshot-symbols':
          return listSnapshotSymbols(db, job.snapshotId, job.opts);
        case 'snapshot-edges':
          return listSnapshotEdges(db, job.snapshotId, job.opts);
        case 'symbol-search':
          return searchSymbols(db, job.snapshotId, job.params);
        case 'evidence-query':
          return queryEvidence(db, job.snapshotId, job.opts);
        case 'coverage': {
          const byLevel = (
            db
              .prepare(
                'SELECT COALESCE(analysis_level, ?) AS level, COUNT(*) AS n FROM evidence WHERE snapshot_id = ? GROUP BY level ORDER BY level',
              )
              .all('unknown', job.snapshotId) as Array<{ level: string; n: number }>
          ).map((row) => ({ level: row.level, count: Number(row.n) }));
          const languages = (
            db
              .prepare(
                "SELECT COALESCE(language, 'other') AS language, COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' GROUP BY COALESCE(language, 'other') ORDER BY language",
              )
              .all(job.snapshotId) as Array<{ language: string; n: number }>
          ).map((row) => ({ language: row.language, files: Number(row.n) }));
          return { byLevel, languages };
        }
        case 'snapshot-counts':
          return snapshotCounts(db, job.snapshotId);
        case 'recover-probe': {
          const building = db
            .prepare("SELECT 1 AS hit FROM index_snapshots WHERE status = 'building' LIMIT 1")
            .get();
          let runningReview = false;
          try {
            runningReview = Boolean(
              db
                .prepare(
                  "SELECT 1 AS hit FROM semantic_review_jobs WHERE project_id = ? AND status = 'running' LIMIT 1",
                )
                .get(job.projectId),
            );
          } catch {
            /* older cache schema without semantic_review_jobs */
          }
          return { interrupted: Boolean(building) || runningReview };
        }
      }
    } finally {
      database.close();
    }
  };

  parentPort?.on('message', (msg: QueryWorkerRequest) => {
    if (!msg || typeof msg.id !== 'number' || !msg.job) return;
    void runJob(msg.job)
      .then((result) => parentPort?.postMessage({ id: msg.id, result } satisfies QueryWorkerResponse))
      .catch((err: unknown) =>
        parentPort?.postMessage({
          id: msg.id,
          error: err instanceof Error ? err.message : String(err),
        } satisfies QueryWorkerResponse),
      );
  });
}
