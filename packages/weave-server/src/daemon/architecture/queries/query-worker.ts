import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import type { ArchitectureContract, ArchitectureModule, ArchitectureRule } from '@weavecode/core';
import { openArchitectureReadDatabase } from '../persistence/database.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import { snapshotCounts } from '../persistence/query.js';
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
  private pending = new Map<number, { resolve: (value: unknown) => void; reject: (err: Error) => void }>();
  private nextId = 1;
  private nextWorker = 0;
  private disabled = false;
  private closed = false;

  constructor(private readonly size = 2) {
    if (process.env.WEAVE_ARCH_QUERY_WORKERS === '0') this.disabled = true;
  }

  private workerList(): Worker[] {
    if (this.workers.length > 0) return this.workers;
    if (this.disabled) throw new Error('architecture query worker unavailable');
    for (let i = 0; i < Math.max(1, this.size); i += 1) {
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { architectureQueryWorker: true },
        name: `weave-architecture-query-${i}`,
      });
      worker.on('message', (msg: QueryWorkerResponse) => {
        const pending = this.pending.get(msg.id);
        if (!pending) return;
        this.pending.delete(msg.id);
        if (msg.error !== undefined) pending.reject(new Error(msg.error));
        else pending.resolve(msg.result);
      });
      const fail = (err: Error): void => {
        this.disabled = true;
        this.workers = this.workers.filter((w) => w !== worker);
        for (const [id, pending] of this.pending) {
          this.pending.delete(id);
          pending.reject(err);
        }
        void worker.terminate().catch(() => undefined);
      };
      worker.on('error', fail);
      worker.on('exit', (code) => {
        if (code !== 0) fail(new Error(`architecture query worker exited with code ${code}`));
        else this.workers = this.workers.filter((w) => w !== worker);
      });
      this.workers.push(worker);
    }
    return this.workers;
  }

  async run<T>(job: ArchitectureQueryJob): Promise<T> {
    if (this.closed) throw new Error('architecture query pool closed');
    const workers = this.workerList();
    const worker = workers[this.nextWorker++ % workers.length]!;
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (value: unknown) => void, reject });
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
