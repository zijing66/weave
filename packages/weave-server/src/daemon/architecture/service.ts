import { existsSync, readFileSync, renameSync, statSync, writeFileSync, type Stats } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectRepository, ProjectRow } from '../../repositories/projects.js';
import type { DataBus } from '../data-bus.js';
import type { HookEventBus } from '../../hooks/bus.js';
import { readDaemonSettingsSync } from '../settings.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { clampLimit } from './limits.js';
import {
  ensureArchitectureCacheDir,
  removeArchitectureCaches,
  resolveArchitectureCachePaths,
  type ArchitectureCachePaths,
} from './paths.js';
import {
  ARCHITECTURE_WAL_TRIM_BYTES,
  architectureNeedsReclaim,
  architectureNeedsSchemaMigration,
  architectureNeedsVacuumMode,
  architectureWalBytes,
  needsArchitectureVacuumMigration,
  openArchitectureCacheDatabase,
  openArchitectureDatabase,
  openArchitectureReadDatabase,
  trimArchitectureWal,
} from './persistence/database.js';
import { ArchitectureAnalysisCache } from './persistence/analysis-cache.js';
import { ArchitectureSnapshotStore, type SnapshotRow } from './persistence/snapshot-store.js';
import { queryEvidence, searchSymbols } from './persistence/query.js';
import {
  architectureConfigHash,
  type PipelineResult,
} from './index/pipeline.js';
import { ArchitectureBuildPool, type ArchitectureBuildJob } from './index/build-worker.js';
import { discoverWorkspace, isSensitiveFile, languageOf, snapshotPreviousFiles, workspaceGitStamp } from './index/discover.js';
import { discoverProviders, resetDiscoveryCache } from './providers/discovery.js';
import { providerSetHashOf } from './providers/provider-set.js';
import { ProviderDevWatcher } from './providers/dev-watch.js';
import { pruneProviderLeases } from './providers/lease-ledger.js';
import { ArchitectureProjectLock } from './lock.js';
import { KnowledgeService } from './knowledge/knowledge-service.js';
import { runArchitectureCheck, type CheckRequest, type CheckResponse } from './rules/engine.js';
import { buildComposition, buildDependencies, type CompositionResponse, type DependenciesResponse } from './composition.js';
import { ArchitectureError } from './service-errors.js';
import { reconcileProjectWorkspaces, resolveWorkspaceRow, type WorkspaceInfo } from './workspaces/registry.js';
import { WorkspaceOps } from './workspaces/ops.js';
import { QueryOps } from './queries/query-ops.js';
import { ArchitectureQueryPool, type ArchitectureQueryJob } from './queries/query-worker.js';
import { buildChangeContext } from './intelligence/change-context.js';
import { buildExplore } from './intelligence/explore.js';
import { buildStaticImpact, type StaticImpactInput } from './intelligence/impact.js';
import { SemanticReviewManager } from './intelligence/semantic-review.js';
import { readAiKey } from '../ai-config.js';
import { ArchitectureActivityPublisher, relativeProjectFile } from './activity.js';
import { ArchitectureAutoIndexScheduler } from './auto-index.js';
import { ArchitectureWorkspaceWatcher } from './watch.js';
import { isSkippedArchitecturePath } from './baseline/scan-files.js';
import {
  buildFreshnessReport,
  collectReferencedFiles,
  verifyReferencedFiles,
  type FreshnessReport,
} from './queries/freshness.js';
import {
  ArchitectureFreshnessPool,
  type StaleCheckJobResult,
} from './queries/freshness-worker.js';

export { ArchitectureError } from './service-errors.js';

export interface ArchitectureServiceDeps {
  projects: ProjectRepository;
  dataBus?: DataBus;
  hookBus?: HookEventBus;
  getSettings?: () => ArchitectureSettings;
  getAiSettings?: () => { baseUrl: string; model: string };
  getAiKey?: () => string | null;
  decisionModel?: {
    ask(input: {
      questions: Record<string, { type: 'noul'; instructions: string }>;
      upstream: string;
    }): Promise<Record<string, number> | null>;
  };
  hooksDir?: string;
  /** 后台启动完成前不让自动增量索引抢主线程（缺省恒可运行，测试/独立装配）。 */
  canAutoIndex?: () => boolean;
}

interface InflightBuild {
  snapshotId: string; abort: AbortController; promise: Promise<PipelineResult>;
  progress: { stage: string; processed: number; total: number; startedAt: number; lastEmitAt: number };
}

interface WatcherState {
  root: string;
  watcher: ArchitectureWorkspaceWatcher;
  idleTimer: ReturnType<typeof setTimeout> | null;
  degraded: string | null;
}

const RECOVERY_STATE_VERSION = 1;

function recoveryStatePath(dbPath: string): string {
  return `${dbPath}.recovery.json`;
}

function recoverySigOf(dbPath: string): string | null {
  try {
    const parts: string[] = [];
    for (const suffix of ['', '-wal']) {
      try {
        const st = statSync(dbPath + suffix, { bigint: true });
        parts.push(`${st.dev}:${st.ino}:${st.size}:${st.mtimeNs}`);
      } catch {
        parts.push('missing');
      }
    }
    return parts.join('|');
  } catch {
    return null;
  }
}

function recoveryAlreadyClean(dbPath: string, sig: string): boolean {
  try {
    const raw = JSON.parse(readFileSync(recoveryStatePath(dbPath), 'utf8')) as {
      version?: unknown;
      sig?: unknown;
    };
    return raw.version === RECOVERY_STATE_VERSION && raw.sig === sig;
  } catch {
    return false;
  }
}

function markRecoveryClean(dbPath: string): void {
  const sig = recoverySigOf(dbPath);
  if (!sig) return;
  try {
    writeFileSync(recoveryStatePath(dbPath), JSON.stringify({ version: RECOVERY_STATE_VERSION, sig }), 'utf8');
  } catch {
    /* best-effort cache */
  }
}

const WATCHER_IDLE_MS = 5 * 60_000;
const RESOLUTION_CONFIG_FILES = new Set([
  '.gitignore',
  'package.json',
  'tsconfig.json',
  'tsconfig.base.json',
  'jsconfig.json',
  'go.mod',
  'Cargo.toml',
  'compile_commands.json',
  'pyproject.toml',
]);

export interface ProjectEntry {
  projectId: number;
  root: string;
  db: DatabaseSync;
  dbPath: string;
  cacheDb: DatabaseSync;
  paths: ArchitectureCachePaths;
  store: ArchitectureSnapshotStore;
  cache: ArchitectureAnalysisCache;
  lock: ArchitectureProjectLock;
  wsLocks: Map<string, ArchitectureProjectLock>;
  wsInflight: Map<string, InflightBuild>;
  knowledge: KnowledgeService;
  semanticReview: SemanticReviewManager;
  inflight: InflightBuild | null;
  providerReloadPending: boolean;
  epoch: number;
  freshnessInflight: Set<Promise<unknown>>;
}

export class ArchitectureService {
  readonly workspaceOps: WorkspaceOps;
  readonly queries: QueryOps;
  private readonly entries = new Map<number, ProjectEntry>();
  private readonly providerWatch: ProviderDevWatcher;
  private readonly activity: ArchitectureActivityPublisher;
  private readonly autoIndex: ArchitectureAutoIndexScheduler;
  private readonly watchers = new Map<number, WatcherState>();
  private readonly autoIndexBuildStarted = new Map<string, number>();
  private readonly maintenanceInflight = new Set<number>();
  private readonly maintenancePromises = new Map<number, Promise<unknown>>();
  private readonly maintenanceAttemptAt = new Map<number, number>();
  private readonly maintenanceFailures = new Map<number, number>();
  private readonly staleInflight = new Map<string, Promise<boolean>>();
  private readonly dbPrepares = new Map<string, Promise<void>>();
  private readonly walTrims = new Map<string, Promise<void>>();
  private readonly dirtyPending = new Set<number>();
  private readonly buildPool = new ArchitectureBuildPool();
  private readonly queryPool = new ArchitectureQueryPool();
  private readonly freshnessPool = new ArchitectureFreshnessPool();
  private nextEntryEpoch = 0;
  private unsubscribeHookBus: (() => void) | null = null;
  private closed = false;
  private closePromise: Promise<void> | null = null;
  private decisionModel: ArchitectureServiceDeps['decisionModel'];

  constructor(private readonly deps: ArchitectureServiceDeps) {
    this.decisionModel = deps.decisionModel;
    this.providerWatch = new ProviderDevWatcher({ onReload: () => this.onProviderCodeChanged() });
    this.activity = new ArchitectureActivityPublisher({
      isEnabled: () => this.isEnabled(),
      hasSubscribers: () => this.deps.dataBus?.hasSubscribers() === true,
      getEntry: (projectId) => this.entries.get(projectId),
      getProject: (projectId) => this.deps.projects.getById(projectId),
      emit: (frame) => this.deps.dataBus?.emit(frame),
    });
    this.autoIndex = new ArchitectureAutoIndexScheduler({
      config: () => this.settings().autoIndex ?? { enabled: true, delayMs: 3000 },
      indexedFilesOf: (projectId) => this.indexedFilesOf(projectId),
      onFlush: (projectId, changedFiles, startedAt, fullRescan) =>
        this.onAutoIndexFlush(projectId, changedFiles, startedAt, fullRescan),
    });
    this.workspaceOps = new WorkspaceOps({
      openEntry: (projectId) => this.openEntry(projectId),
      resolveWorkspace: (project, entry, ref) => this.resolveWorkspace(project, entry, ref),
      workspaceRoot: (project, info) => this.workspaceRoot(project, info),
      requireSnapshot: (projectId, snapshotId, entry) => this.requireSnapshot(projectId, snapshotId, entry),
      settings: () => this.settings(),
      emitInvalidate: (projectPath) => this.emitInvalidate(projectPath),
      hooksDir: deps.hooksDir,
    });
    this.queries = new QueryOps({
      openEntry: (projectId) => this.openEntry(projectId),
      resolveWorkspace: (project, entry, ref) => this.resolveWorkspace(project, entry, ref),
      workspaceRoot: (project, info) => this.workspaceRoot(project, info),
      inflightOf: (entry, workspaceId) => this.inflightOf(entry, workspaceId),
      isStale: (project, entry, active, workspaceId, workspaceRoot) =>
        this.isStale(project, entry, active, workspaceId, workspaceRoot),
      freshnessOf: (project, entry, active, workspaceId, workspaceRoot) =>
        this.refreshFreshness(project, entry, active, workspaceId, workspaceRoot, undefined, { full: true }),
      requireSnapshot: (projectId, snapshotId, entry) => this.requireSnapshot(projectId, snapshotId, entry),
      settings: () => this.settings(),
      runQuery: (job) => this.runQueryJob(job),
    });
    if (deps.hookBus) {
      this.unsubscribeHookBus = deps.hookBus.subscribe((msg) => {
        if (msg.kind !== 'event.ingested' || !msg.editedFile) return;
        this.markDirty(msg.projectId);
        void this.activity.publish(msg.projectId, msg.editedFile);
        const project = this.deps.projects.getById(msg.projectId);
        const rel = project ? relativeProjectFile(project.path, msg.editedFile) : null;
        if (rel) this.autoIndex.record(msg.projectId, rel);
      });
    }
  }

  private settings(): ArchitectureSettings {
    return this.deps.getSettings?.() ?? readDaemonSettingsSync().architecture ?? DEFAULT_ARCHITECTURE_SETTINGS;
  }

  private indexedFilesOf(projectId: number): number {
    try {
      const active = this.entries.get(projectId)?.store.activeSnapshot('baseline');
      if (!active?.stats_json) return 0;
      const stats = JSON.parse(active.stats_json) as { filesDiscovered?: unknown };
      return typeof stats.filesDiscovered === 'number' && Number.isFinite(stats.filesDiscovered)
        ? Math.max(0, Math.floor(stats.filesDiscovered))
        : 0;
    } catch {
      return 0;
    }
  }

  private async runQueryJob<T>(job: ArchitectureQueryJob): Promise<T | null> {
    try {
      return await this.queryPool.run<T>(job);
    } catch {
      return null;
    }
  }

  private trimWalIfNeeded(dbPath: string): Promise<void> {
    if (architectureWalBytes(dbPath) < ARCHITECTURE_WAL_TRIM_BYTES) return Promise.resolve();
    const existing = this.walTrims.get(dbPath);
    if (existing) return existing;
    const task = (async () => {
      try {
        const remote = await this.runQueryJob<{ trimmed: boolean }>({
          kind: 'wal-trim',
          dbPath,
          projectId: 0,
          projectRoot: '',
        });
        if (remote === null) trimArchitectureWal(dbPath);
      } catch {
        /* best-effort: opening path owns corruption recovery */
      }
    })().finally(() => {
      if (this.walTrims.get(dbPath) === task) this.walTrims.delete(dbPath);
    });
    this.walTrims.set(dbPath, task);
    return task;
  }

  private prepareDatabase(dbPath: string): Promise<void> {
    const existing = this.dbPrepares.get(dbPath);
    if (existing) return existing;
    const task = this.prepareDatabaseImpl(dbPath).finally(() => {
      if (this.dbPrepares.get(dbPath) === task) this.dbPrepares.delete(dbPath);
    });
    this.dbPrepares.set(dbPath, task);
    return task;
  }

  private async prepareDatabaseImpl(dbPath: string): Promise<void> {
    await this.trimWalIfNeeded(dbPath);
    if (!architectureNeedsSchemaMigration(dbPath)) return;
    const remote = await this.runQueryJob<{ migrated: boolean }>({
      kind: 'schema-migrate',
      dbPath,
      projectId: 0,
      projectRoot: '',
    });
    if (remote === null) {
      const opened = openArchitectureDatabase(dbPath);
      opened.close();
    }
  }

  private isEnabled(): boolean {
    return this.settings().enabled !== false;
  }

  private projectOf(projectId: number): ProjectRow {
    const project = this.deps.projects.getById(projectId);
    if (!project) throw new ArchitectureError('project-not-found', 404, 'Project not found');
    if (project.archivedAt) throw new ArchitectureError('project-archived', 409, 'Project is archived');
    return project;
  }

  private async openEntry(
    projectId: number,
    opts?: { deferMaintenance?: boolean },
  ): Promise<{ project: ProjectRow; entry: ProjectEntry }> {
    if (!this.isEnabled()) throw new ArchitectureError('architecture-disabled', 503, 'Architecture analysis is disabled');
    const project = this.projectOf(projectId);
    const settings = this.settings();
    this.providerWatch.setExtraPaths(settings.providers.devWatch === true ? settings.providers.extraPaths : []);
    const paths = resolveArchitectureCachePaths(project.path, projectId, settings);
    const existing = this.entries.get(projectId);
    if (existing && existing.paths.location === paths.location) {
      this.ensureWatcher(project, existing);
      return { project, entry: existing };
    }
    if (existing) this.closeEntry(existing);

    try {
      await ensureArchitectureCacheDir(paths);
    } catch {
      throw new ArchitectureError('cache-unwritable', 503, 'Architecture cache directory is not writable');
    }
    await this.prepareDatabase(paths.dbPath);
    let opened = openArchitectureDatabase(paths.dbPath);
    let store = new ArchitectureSnapshotStore(opened.db);
    const baseline = store.getWorkspace('baseline');
    if (baseline && baseline.project_id !== projectId) {
      opened.close();
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      for (const suffix of ['', '-wal', '-shm']) {
        try {
          if (existsSync(paths.dbPath + suffix)) renameSync(paths.dbPath + suffix, `${paths.dbPath}.foreign-${stamp}${suffix}`);
        } catch {
          /* best-effort */
        }
      }
      opened = openArchitectureDatabase(paths.dbPath);
      store = new ArchitectureSnapshotStore(opened.db);
    }
    store.ensureBaselineWorkspace(projectId, path.resolve(project.path).split(path.sep).join('/'));
    reconcileProjectWorkspaces(opened.db, projectId, project.path, this.deps.hooksDir);
    const knowledge = new KnowledgeService(project.path, projectId);
    await this.trimWalIfNeeded(paths.cachePath);
    const cacheOpened = openArchitectureCacheDatabase(paths.cachePath);
    const cache = new ArchitectureAnalysisCache(cacheOpened.db);
    const entry: ProjectEntry = {
      projectId,
      root: project.path,
      db: opened.db,
      dbPath: opened.dbPath,
      cacheDb: cacheOpened.db,
      paths,
      store,
      cache,
      lock: new ArchitectureProjectLock(paths.dir),
      wsLocks: new Map(),
      wsInflight: new Map(),
      knowledge,
      semanticReview: new SemanticReviewManager({
        db: opened.db,
        cacheDb: cacheOpened.db,
        knowledge,
        projectId,
        projectRoot: project.path,
        getSettings: () => this.settings().semanticReview,
        getAi: () => this.deps.getAiSettings?.() ?? readDaemonSettingsSync().ai ?? { baseUrl: '', model: '' },
        getAiKey: () => (this.deps.getAiKey ? this.deps.getAiKey() : readAiKey()),
        activeSnapshot: () => store.activeSnapshot('baseline'),
        emitInvalidate: () => this.emitInvalidate(project.path),
        decisionModel: this.decisionModel,
      }),
      inflight: null,
      providerReloadPending: false,
      epoch: ++this.nextEntryEpoch,
      freshnessInflight: new Set(),
    };
    this.entries.set(projectId, entry);
    this.ensureWatcher(project, entry);
    if (!opts?.deferMaintenance) this.scheduleStorageMaintenance(entry);
    return { project, entry };
  }

  private closeEntry(entry: ProjectEntry): void {
    this.stopWatcher(entry.projectId);
    this.dirtyPending.delete(entry.projectId);
    entry.semanticReview.close();
    entry.inflight?.abort.abort();
    for (const inflight of entry.wsInflight.values()) inflight.abort.abort();
    entry.wsInflight.clear();
    for (const lock of entry.wsLocks.values()) lock.release();
    entry.wsLocks.clear();
    entry.lock.release();
    try {
      entry.cacheDb.close();
    } catch {
      /* closed */
    }
    try {
      entry.db.close();
    } catch {
      /* closed */
    }
    this.entries.delete(entry.projectId);
  }

  private needsStorageMaintenance(entry: ProjectEntry): boolean {
    return (
      needsArchitectureVacuumMigration(entry.db) ||
      architectureNeedsVacuumMode(entry.db) ||
      architectureNeedsReclaim(entry.db) ||
      architectureNeedsVacuumMode(entry.cacheDb) ||
      architectureNeedsReclaim(entry.cacheDb)
    );
  }

  private scheduleStorageMaintenance(entry: ProjectEntry, force = false): void {
    if (this.closed || this.entries.get(entry.projectId) !== entry) return;
    if (entry.inflight || entry.wsInflight.size > 0) return;
    if (!this.needsStorageMaintenance(entry)) return;
    if (this.maintenanceInflight.has(entry.projectId)) return;
    const now = Date.now();
    if (!force && now - (this.maintenanceAttemptAt.get(entry.projectId) ?? 0) < 30_000) return;
    this.maintenanceAttemptAt.set(entry.projectId, now);
    this.maintenanceInflight.add(entry.projectId);
    const task = this.runQueryJob<unknown>({
      kind: 'storage-maintenance',
      dbPath: entry.dbPath,
      projectId: entry.projectId,
      projectRoot: entry.root,
    })
      .catch(() => null)
      .then((result) => {
        if (result !== null) {
          this.maintenanceFailures.delete(entry.projectId);
        } else {
          const fails = (this.maintenanceFailures.get(entry.projectId) ?? 0) + 1;
          this.maintenanceFailures.set(entry.projectId, fails);
        }
        this.maintenanceInflight.delete(entry.projectId);
        if (this.maintenancePromises.get(entry.projectId) === task) this.maintenancePromises.delete(entry.projectId);
        if (this.closed) return;
        const current = this.entries.get(entry.projectId);
        if (!current) return;
        if (current !== entry) {
          this.scheduleStorageMaintenance(current, true);
          return;
        }
        if (!this.needsStorageMaintenance(current)) return;
        const fails = this.maintenanceFailures.get(entry.projectId) ?? 0;
        const delay = result === null ? Math.min(300_000, 2_000 * 2 ** Math.min(Math.max(0, fails - 1), 7)) : 2_000;
        const timer = setTimeout(() => this.scheduleStorageMaintenance(current, true), delay);
        timer.unref?.();
      });
    this.maintenancePromises.set(entry.projectId, task);
  }

  private emitInvalidate(projectPath: string, progress = false): void {
    this.deps.dataBus?.emit({ key: 'architecture', projectPath, ...(progress ? { progress: true } : {}) });
  }

  private onAutoIndexFlush(
    projectId: number,
    changedFiles: readonly string[],
    startedAt: number,
    fullRescan: boolean,
  ): boolean | 'done' {
    if (this.closed || !this.isEnabled()) return 'done';
    if (this.deps.canAutoIndex && !this.deps.canAutoIndex()) return false;
    const project = this.deps.projects.getById(projectId);
    if (!project || project.archivedAt) return 'done';
    const entry = this.entries.get(projectId);
    if (entry) {
      if (!entry.store.activeSnapshot('baseline')) return 'done';
      if (this.inflightOf(entry, 'baseline')) return false;
      try {
        const inflight = this.startBuild(
          project,
          entry,
          'incremental',
          'baseline',
          project.path,
          fullRescan ? { refresh: true } : { changedFiles },
        );
        this.autoIndexBuildStarted.set(inflight.snapshotId, startedAt);
        return true;
      } catch {
        return false;
      }
    }
    const paths = resolveArchitectureCachePaths(project.path, projectId, this.settings());
    if (!existsSync(paths.dbPath)) return 'done';
    void this.openEntry(projectId)
      .then(({ project: openedProject, entry: openedEntry }) => {
        if (this.closed || !this.isEnabled()) {
          this.autoIndex.release(projectId, startedAt, true);
          return;
        }
        if (this.inflightOf(openedEntry, 'baseline') || !openedEntry.store.activeSnapshot('baseline')) {
          this.autoIndex.release(projectId, startedAt, !openedEntry.store.activeSnapshot('baseline') ? true : false);
          return;
        }
        try {
          const inflight = this.startBuild(
            openedProject,
            openedEntry,
            'incremental',
            'baseline',
            openedProject.path,
            fullRescan ? { refresh: true } : { changedFiles },
          );
          this.autoIndexBuildStarted.set(inflight.snapshotId, startedAt);
        } catch {
          this.autoIndex.release(projectId, startedAt, false);
        }
      })
      .catch(() => this.autoIndex.release(projectId, startedAt, false));
    return true;
  }

  private inflightOf(entry: ProjectEntry, workspaceId: string): InflightBuild | null {
    return workspaceId === 'baseline' ? entry.inflight : entry.wsInflight.get(workspaceId) ?? null;
  }

  private resolveWorkspace(project: ProjectRow, entry: ProjectEntry, ref: string | null | undefined): WorkspaceInfo {
    const resolved = resolveWorkspaceRow(entry.db, project.id, ref);
    if (resolved) return resolved;
    reconcileProjectWorkspaces(entry.db, project.id, project.path, this.deps.hooksDir);
    const retried = resolveWorkspaceRow(entry.db, project.id, ref);
    if (!retried) throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    return retried;
  }

  private workspaceRoot(project: ProjectRow, info: WorkspaceInfo): string {
    return info.kind === 'baseline' ? project.path : info.canonicalPath;
  }

  private startBuild(
    project: ProjectRow,
    entry: ProjectEntry,
    mode: 'incremental' | 'full',
    workspaceId = 'baseline',
    workspaceRoot = project.path,
    discovery: { changedFiles?: readonly string[]; refresh?: boolean; refreshProviders?: boolean } = {},
  ): InflightBuild {
    const existing = this.inflightOf(entry, workspaceId);
    if (existing) return existing;
    let lock: ArchitectureProjectLock;
    if (workspaceId === 'baseline') {
      lock = entry.lock;
    } else {
      let wsLock = entry.wsLocks.get(workspaceId);
      if (!wsLock) {
        wsLock = new ArchitectureProjectLock(
          entry.paths.dir,
          `.lock-${workspaceId.replace(/[^A-Za-z0-9._-]/g, '_')}`,
        );
        entry.wsLocks.set(workspaceId, wsLock);
      }
      lock = wsLock;
    }
    lock.acquire();
    const snapshotId = randomUUID();
    const abort = new AbortController();
    const progress = { stage: 'discover', processed: 0, total: 0, startedAt: Date.now(), lastEmitAt: 0 };
    const job: ArchitectureBuildJob = {
      dbPath: entry.dbPath,
      cachePath: entry.paths.cachePath,
      projectId: project.id,
      projectRoot: workspaceRoot,
      workspaceId,
      settings: this.settings(),
      snapshotId,
      mode,
      changedFiles: discovery.changedFiles ? [...discovery.changedFiles] : undefined,
      refreshDiscovery: discovery.refresh ?? discovery.changedFiles === undefined,
      resetDiscovery: discovery.refreshProviders === true,
    };
    const buildStartedAt = Date.now();
    const pendingMaintenance = this.maintenancePromises.get(entry.projectId);
    const runBuild = async (): Promise<PipelineResult> => {
      if (pendingMaintenance) await pendingMaintenance.catch(() => null);
      return this.buildPool.run(job, {
        signal: abort.signal,
        onProgress: (p) => {
          const now = Date.now();
          const stageChanged = p.stage !== progress.stage;
          progress.stage = p.stage; progress.processed = p.processed; progress.total = p.total;
          if (stageChanged || p.stage === 'publish' || now - progress.lastEmitAt >= 1000) {
            progress.lastEmitAt = now;
            this.emitInvalidate(project.path, true);
          }
        },
      });
    };
    const promise = runBuild()
      .then((result) => {
        if (workspaceId === 'baseline') {
          const autoStartedAt = this.autoIndexBuildStarted.get(snapshotId);
          if (autoStartedAt !== undefined) this.autoIndex.complete(project.id, autoStartedAt, true);
          else this.autoIndex.noteSuccess(project.id, buildStartedAt);
          this.ensureWatcher(project, entry);
        }
        this.emitInvalidate(project.path);
        return result;
      })
      .catch((err) => {
        if (workspaceId === 'baseline') {
          const autoStartedAt = this.autoIndexBuildStarted.get(snapshotId);
          if (autoStartedAt !== undefined) this.autoIndex.complete(project.id, autoStartedAt, false);
        }
        this.emitInvalidate(project.path);
        throw err;
      })
      .finally(() => {
        if (workspaceId === 'baseline') {
          this.autoIndexBuildStarted.delete(snapshotId);
          if (entry.inflight?.snapshotId === snapshotId) entry.inflight = null;
          if (this.dirtyPending.has(project.id)) this.writeDirty(entry, project.id);
        } else if (entry.wsInflight.get(workspaceId)?.snapshotId === snapshotId) {
          entry.wsInflight.delete(workspaceId);
        }
        lock.release();
        this.scheduleStorageMaintenance(entry);
        if (
          workspaceId === 'baseline' &&
          entry.providerReloadPending &&
          !this.closed &&
          this.entries.get(entry.projectId) === entry
        ) {
          entry.providerReloadPending = false;
          try {
            this.startBuild(project, entry, 'full', 'baseline', project.path, { refreshProviders: true });
          } catch {
            /* retry on next request */
          }
        }
      });
    void promise.catch(() => undefined);
    const inflight: InflightBuild = { snapshotId, abort, promise, progress };
    if (workspaceId === 'baseline') entry.inflight = inflight;
    else entry.wsInflight.set(workspaceId, inflight);
    this.emitInvalidate(project.path);
    return inflight;
  }

  private trackFreshness<T>(entry: ProjectEntry, promise: Promise<T>): Promise<T> {
    entry.freshnessInflight.add(promise);
    const clear = (): void => {
      entry.freshnessInflight.delete(promise);
    };
    void promise.then(clear, clear);
    return promise;
  }

  private async isStale(
    project: ProjectRow,
    entry: ProjectEntry,
    active: SnapshotRow | null,
    workspaceId = 'baseline',
    workspaceRoot = project.path,
  ): Promise<boolean> {
    if (!active) return false;
    if (
      this.inflightOf(entry, workspaceId) !== null ||
      (workspaceId === 'baseline' && this.autoIndex.isIndexing(project.id))
    ) {
      return true;
    }
    const key = `${project.id}\u0000${workspaceId}\u0000${workspaceRoot}\u0000${active.snapshot_id}\u0000${entry.epoch}`;
    const pending = this.staleInflight.get(key);
    if (pending) return pending;
    const promise = this.computeIsStale(project, entry, active, workspaceId, workspaceRoot).finally(() => {
      if (this.staleInflight.get(key) === promise) this.staleInflight.delete(key);
    });
    this.staleInflight.set(key, promise);
    return promise;
  }

  private async computeIsStale(
    project: ProjectRow,
    entry: ProjectEntry,
    active: SnapshotRow | null,
    workspaceId = 'baseline',
    workspaceRoot = project.path,
  ): Promise<boolean> {
    if (!active) return false;
    const settings = this.settings();
    const ws = entry.store.getWorkspace(workspaceId);
    const entryEpoch = entry.epoch;
    const activeSnapshotId = active.snapshot_id;
    const activeStorageSnapshotId = active.storage_snapshot_id;
    if (this.freshnessPool.available) {
      let result: StaleCheckJobResult | null = null;
      try {
        result = await this.trackFreshness(
          entry,
          this.freshnessPool.staleCheck({
            kind: 'stale-check',
            dbPath: entry.dbPath,
            workspaceId,
            workspaceRoot,
            active: {
              snapshotId: active.snapshot_id,
              storageSnapshotId: active.storage_snapshot_id,
              manifestHash: active.manifest_hash,
              providerSetHash: active.provider_set_hash,
              configHash: active.config_hash,
            },
            hasWorkspace: ws !== null,
            lastGitStamp: ws?.last_git_stamp ?? null,
            settings,
          }),
        );
      } catch {
        result = null;
      }
      if (result) {
        if (this.closed || this.entries.get(project.id) !== entry || entry.epoch !== entryEpoch) {
          return true;
        }
        if (
          this.inflightOf(entry, workspaceId) !== null ||
          (workspaceId === 'baseline' && this.autoIndex.isIndexing(project.id))
        ) {
          return true;
        }
        const currentActive = entry.store.activeSnapshot(workspaceId);
        if (
          !currentActive ||
          currentActive.snapshot_id !== activeSnapshotId ||
          currentActive.storage_snapshot_id !== activeStorageSnapshotId
        ) {
          return true;
        }
        if (!result.stale && result.touchGit) {
          try {
            entry.store.touchWorkspace(workspaceId, result.touchGit);
          } catch {
            return true;
          }
        }
        return result.stale;
      }
    }
    return this.computeIsStaleInline(entry, active, workspaceId, workspaceRoot, settings);
  }

  private async computeIsStaleInline(
    entry: ProjectEntry,
    active: SnapshotRow,
    workspaceId: string,
    workspaceRoot: string,
    settings: ArchitectureSettings,
  ): Promise<boolean> {
    if (active.config_hash !== architectureConfigHash(settings)) return true;
    const discovery = await discoverProviders(settings.providers);
    if (active.provider_set_hash !== providerSetHashOf(discovery.validated)) return true;
    const stamp = await workspaceGitStamp(workspaceRoot);
    const ws = entry.store.getWorkspace(workspaceId);
    if (stamp !== null && (ws?.last_git_stamp ?? null) === stamp) return false;
    if (ws && active.manifest_hash) {
      try {
        const previousFiles = snapshotPreviousFiles(
          entry.db,
          active.storage_snapshot_id ?? active.snapshot_id,
        );
        const discovered = await discoverWorkspace(workspaceRoot, { previousFiles });
        if (discovered.manifestHash === active.manifest_hash) {
          entry.store.touchWorkspace(workspaceId, discovered.git);
          return false;
        }
      } catch {
        /* fall through to stale */
      }
    }
    return true;
  }

  private watchRelevant(rel: string): boolean {
    if (!rel || isSkippedArchitecturePath(rel) || isSensitiveFile(rel)) return false;
    const base = path.posix.basename(rel);
    if (base === 'package-lock.json' || base === 'pnpm-lock.yaml' || base === 'yarn.lock') return false;
    if (RESOLUTION_CONFIG_FILES.has(base)) return true;
    return languageOf(rel) !== null;
  }

  private isFileStateCurrent(projectId: number, rel: string, st: Stats): boolean {
    const entry = this.entries.get(projectId);
    if (!entry) return false;
    const active = entry.store.activeSnapshot('baseline');
    if (!active) return false;
    const row = entry.db
      .prepare("SELECT size_bytes, metrics_json FROM snapshot_files WHERE snapshot_id = ? AND file_path = ? AND file_status = 'present'")
      .get(active.snapshot_id, rel) as { size_bytes: number; metrics_json: string | null } | undefined;
    if (!row) return false;
    if (Number(row.size_bytes) !== st.size) return false;
    if (!row.metrics_json) return false;
    try {
      const parsed = JSON.parse(row.metrics_json) as { mtimeMs?: unknown };
      return typeof parsed.mtimeMs === 'number' && Math.floor(parsed.mtimeMs) === Math.floor(st.mtimeMs);
    } catch {
      return false;
    }
  }

  private ensureWatcher(project: ProjectRow, entry: ProjectEntry): void {
    if (this.closed || !this.isEnabled()) return;
    const config = this.settings().autoIndex ?? { enabled: true, delayMs: 3000 };
    if (!config.enabled) return;
    const root = project.path;
    const existing = this.watchers.get(project.id);
    if (existing) {
      if (existing.root !== root) this.stopWatcher(project.id);
      else {
        if (!existing.degraded) this.resetWatcherIdle(project.id, existing);
        return;
      }
    }
    if (!entry.store.activeSnapshot('baseline')) return;
    const watcher = new ArchitectureWorkspaceWatcher(root, {
      onFile: (rel) => {
        if (this.closed || this.watchers.get(project.id) !== state) return;
        this.touchWatcher(project.id);
        this.markDirty(project.id);
        const base = path.posix.basename(rel);
        if (RESOLUTION_CONFIG_FILES.has(base)) this.autoIndex.recordFull(project.id);
        else this.autoIndex.record(project.id, rel);
      },
      onRescan: () => {
        if (this.closed || this.watchers.get(project.id) !== state) return;
        this.touchWatcher(project.id);
        this.markDirty(project.id);
        this.autoIndex.recordFull(project.id);
      },
      onDegraded: (reason) => {
        state.degraded = reason;
        this.emitInvalidate(project.path);
      },
      isRelevant: (rel) => this.watchRelevant(rel),
      isFileStateCurrent: (rel, st) => this.isFileStateCurrent(project.id, rel, st),
    });
    const state: WatcherState = { root, watcher, idleTimer: null, degraded: null };
    this.watchers.set(project.id, state);
    if (!watcher.start()) {
      state.degraded = 'watch-unavailable';
      return;
    }
    this.resetWatcherIdle(project.id, state);
    void this.isStale(project, entry, entry.store.activeSnapshot('baseline'), 'baseline', root)
      .then((stale) => {
        if (!stale || this.closed || this.watchers.get(project.id) !== state) return;
        if (this.inflightOf(entry, 'baseline')) return;
        this.markDirty(project.id);
        this.autoIndex.recordFull(project.id);
      })
      .catch(() => undefined);
  }

  private resetWatcherIdle(projectId: number, state: WatcherState): void {
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.idleTimer = setTimeout(() => {
      if (this.watchers.get(projectId) === state) this.stopWatcher(projectId);
    }, WATCHER_IDLE_MS);
    state.idleTimer.unref?.();
  }

  private touchWatcher(projectId: number): void {
    const state = this.watchers.get(projectId);
    if (state && !state.degraded) this.resetWatcherIdle(projectId, state);
  }

  private stopWatcher(projectId: number): void {
    const state = this.watchers.get(projectId);
    if (!state) return;
    if (state.idleTimer) clearTimeout(state.idleTimer);
    state.watcher.stop();
    this.watchers.delete(projectId);
  }

  private watcherDegradedOf(projectId: number): string | null {
    return this.watchers.get(projectId)?.degraded ?? null;
  }

  private async refreshFreshness(
    project: ProjectRow,
    entry: ProjectEntry,
    active: SnapshotRow | null,
    workspaceId: string,
    workspaceRoot: string,
    result?: unknown,
    opts: { full?: boolean; verifySnapshot?: SnapshotRow | null } = {},
  ): Promise<FreshnessReport> {
    let changedFiles: string[] = [];
    let uncheckedFiles: string[] = [];
    const verifySnapshot = opts.verifySnapshot ?? active;
    if (verifySnapshot && result !== undefined) {
      const candidates = collectReferencedFiles(result);
      let verified: { changedFiles: string[]; uncheckedFiles: string[] } | null = null;
      if (candidates.length === 0) {
        verified = { changedFiles: [], uncheckedFiles: [] };
      } else if (this.freshnessPool.available) {
        try {
          verified = await this.trackFreshness(
            entry,
            this.freshnessPool.verifyFiles({
              kind: 'verify-files',
              dbPath: entry.dbPath,
              snapshotId: verifySnapshot.snapshot_id,
              workspaceRoot,
              candidates,
            }),
          );
        } catch {
          verified = null;
        }
      }
      if (!verified) {
        verified = await verifyReferencedFiles(
          entry.db,
          verifySnapshot.snapshot_id,
          workspaceRoot,
          result,
        );
      }
      changedFiles = verified.changedFiles;
      uncheckedFiles = verified.uncheckedFiles;
    }
    const inflight = this.inflightOf(entry, workspaceId) !== null || (workspaceId === 'baseline' && this.autoIndex.isIndexing(project.id));
    const reconcileStale = opts.full && !inflight
      ? await this.isStale(project, entry, active, workspaceId, workspaceRoot)
      : false;
    const pending = workspaceId === 'baseline' ? this.autoIndex.getPending(project.id) : [];
    const watcherDegraded = workspaceId === 'baseline'
      ? this.watcherDegradedOf(project.id) ?? this.autoIndex.degradedReason(project.id)
      : null;
    const reportSnapshot = active ?? verifySnapshot;
    return buildFreshnessReport({
      activeSnapshotId: reportSnapshot ? reportSnapshot.public_snapshot_id ?? reportSnapshot.snapshot_id : null,
      pendingFiles: pending,
      changedFiles,
      uncheckedFiles,
      inflight,
      watcherDegraded,
      reconcileStale,
    });
  }

  async ensureProviderAvailable(): Promise<void> {
    const discovery = await discoverProviders(this.settings().providers);
    const usable = discovery.validated.some(
      (provider) => provider.diagnostic.status === 'available' || provider.diagnostic.status === 'degraded',
    );
    if (!usable) {
      throw new ArchitectureError('provider-required', 409, 'Install at least one language provider before indexing');
    }
  }

  async reindex(
    projectId: number,
    mode: 'incremental' | 'full' = 'incremental',
    workspaceRef: string | null | undefined = 'baseline',
  ): Promise<{
    accepted: true;
    deduped: boolean;
    workspaceId: string;
    snapshotId: string;
    status: 'building';
  }> {
    await this.ensureProviderAvailable();
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, workspaceRef);
    const existing = this.inflightOf(entry, info.workspaceId);
    if (existing) {
      return {
        accepted: true,
        deduped: true,
        workspaceId: info.workspaceId,
        snapshotId: existing.snapshotId,
        status: 'building',
      };
    }
    const inflight = this.startBuild(project, entry, mode, info.workspaceId, this.workspaceRoot(project, info));
    return {
      accepted: true,
      deduped: false,
      workspaceId: info.workspaceId,
      snapshotId: inflight.snapshotId,
      status: 'building',
    };
  }

  async indexAndWait(
    projectId: number,
    mode: 'incremental' | 'full' = 'incremental',
    workspaceRef: string | null | undefined = 'baseline',
  ): Promise<PipelineResult> {
    await this.ensureProviderAvailable();
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, workspaceRef);
    const inflight = this.startBuild(project, entry, mode, info.workspaceId, this.workspaceRoot(project, info));
    return inflight.promise;
  }

  async waitForIdle(projectId: number, workspaceRef: string | null | undefined = 'baseline'): Promise<void> {
    const entry = this.entries.get(projectId);
    if (!entry) return;
    const id = workspaceRef === 'baseline' || !workspaceRef ? 'baseline' : workspaceRef.startsWith('wt:') ? workspaceRef : workspaceRef;
    const inflight = this.inflightOf(entry, id);
    if (inflight) await inflight.promise.catch(() => undefined);
  }

  private requireSnapshot(projectId: number, snapshotId: string, entry: ProjectEntry): SnapshotRow {
    const snapshot = entry.store.getSnapshot(snapshotId);
    if (!snapshot || snapshot.project_id !== projectId) {
      throw new ArchitectureError('snapshot-not-found', 404, 'Snapshot not found');
    }
    return entry.store.withDataSnapshot(snapshot);
  }

  async symbols(
    projectId: number,
    raw: Record<string, string | null>,
  ): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    const query = raw.q?.trim() ?? '';
    if (!query) throw new ArchitectureError('invalid-input', 400, 'q is required');
    const active = entry.store.activeSnapshot(info.workspaceId);
    if (!active) {
      const freshness = await this.refreshFreshness(project, entry, active, info.workspaceId, this.workspaceRoot(project, info));
      return { projectId, snapshotId: null, stale: false, freshness, items: [], nextCursor: null };
    }
    const limit = clampLimit(raw.limit, 20, 50);
    const params = {
      query,
      file: raw.file ?? undefined,
      kind: raw.kind ?? undefined,
      limit,
      cursor: raw.cursor ?? null,
    };
    const remote = await this.runQueryJob<{ items: Record<string, unknown>[]; nextCursor: string | null }>({
      kind: 'symbol-search',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: active.snapshot_id,
      params,
    });
    const result = remote ?? searchSymbols(entry.db, active.snapshot_id, params);
    const freshness = await this.refreshFreshness(
      project,
      entry,
      active,
      info.workspaceId,
      this.workspaceRoot(project, info),
      result,
    );
    return {
      projectId,
      snapshotId: active.public_snapshot_id ?? active.snapshot_id,
      stale: freshness.stale,
      freshness,
      ...result,
    };
  }

  async evidence(projectId: number, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    const active = entry.store.activeSnapshot(info.workspaceId);
    const snapshot = raw.snapshotId
      ? this.requireSnapshot(projectId, raw.snapshotId, entry)
      : active;
    if (!snapshot) {
      const freshness = await this.refreshFreshness(
        project,
        entry,
        active,
        info.workspaceId,
        this.workspaceRoot(project, info),
      );
      return { snapshotId: null, stale: false, freshness, items: [], nextCursor: null };
    }
    const ids = raw.ids ? raw.ids.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const opts = {
      subjectRef: raw.subjectRef ?? undefined,
      predicate: raw.predicate ?? undefined,
      source: raw.source ?? undefined,
      ids,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    };
    const remote = await this.runQueryJob<{ items: Record<string, unknown>[]; nextCursor: string | null }>({
      kind: 'evidence-query',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: snapshot.snapshot_id,
      opts,
    });
    const result = remote ?? queryEvidence(entry.db, snapshot.snapshot_id, opts);
    const freshness = await this.refreshFreshness(
      project,
      entry,
      active,
      info.workspaceId,
      this.workspaceRoot(project, info),
      result,
      { verifySnapshot: snapshot },
    );
    return {
      snapshotId: snapshot.public_snapshot_id ?? snapshot.snapshot_id,
      stale: freshness.stale,
      freshness,
      ...result,
    };
  }

  async knowledgeFor(projectId: number): Promise<KnowledgeService> {
    const { entry } = await this.openEntry(projectId);
    return entry.knowledge;
  }

  async checkRules(projectId: number, body: Record<string, unknown> = {}): Promise<CheckResponse> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, typeof body.workspaceId === 'string' ? body.workspaceId : 'baseline');
    const workspaceId = info.workspaceId;
    const root = this.workspaceRoot(project, info);
    const active = entry.store.activeSnapshot(workspaceId);
    if (!active) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const req: CheckRequest = {
      workspaceId,
      ruleIds: Array.isArray(body.ruleIds) ? body.ruleIds.filter((x): x is string => typeof x === 'string') : undefined,
      includeObservations: body.includeObservations !== false,
      requireFresh: body.requireFresh === true,
      scope:
        body.scope && typeof body.scope === 'object'
          ? (body.scope as CheckRequest['scope'])
          : undefined,
    };
    const result = await runArchitectureCheck(entry.knowledge, entry.db, projectId, root, active.snapshot_id, req);
    const freshness = await this.refreshFreshness(project, entry, active, workspaceId, root, result, { full: true });
    return freshness.stale || req.requireFresh ? { ...result, freshness } : result;
  }

  async violations(projectId: number, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    const active = entry.store.activeSnapshot('baseline');
    if (!active) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const check = await this.checkRules(projectId, { ruleIds: raw.ruleId ? [raw.ruleId] : undefined });
    const status = raw.status;
    const severity = raw.severity;
    const items: Array<Record<string, unknown>> = [];
    if (status !== 'suppressed') {
      for (const v of check.violations) {
        if (severity && v.severity !== severity) continue;
        items.push({ ...v, status: 'open' });
      }
    }
    if (status !== 'open') {
      for (const s of check.suppressedByException) {
        if (raw.ruleId && s.ruleId !== raw.ruleId) continue;
        items.push({ ...s, status: 'suppressed' });
      }
    }
    return {
      snapshotId: active.public_snapshot_id ?? active.snapshot_id,
      items,
      computedAt: new Date().toISOString(),
    };
  }

  async composition(projectId: number, raw: Record<string, string | null>): Promise<CompositionResponse> {
    const area = raw.area ?? 'loc';
    if (!['loc', 'files', 'symbols', 'dependencies'].includes(area)) {
      throw new ArchitectureError('invalid-input', 400, 'invalid area metric');
    }
    const color = raw.color ?? 'knowledge';
    if (!['health', 'complexity', 'knowledge', 'none'].includes(color)) {
      throw new ArchitectureError('invalid-input', 400, 'invalid color metric');
    }
    const depth = raw.depth === null || raw.depth === undefined ? 5 : Number(raw.depth);
    if (!Number.isInteger(depth) || depth <= 0) throw new ArchitectureError('invalid-input', 400, 'depth must be a positive integer');
    const limit = raw.limit === null || raw.limit === undefined ? 5000 : Number(raw.limit);
    if (!Number.isInteger(limit) || limit <= 0) throw new ArchitectureError('invalid-input', 400, 'limit must be a positive integer');
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    const workspaceId = info.workspaceId;
    const active = entry.store.activeSnapshot(workspaceId);
    const modules = (await entry.knowledge.listModules('approved')).items;
    const opts = { workspaceId, area, color, depth, limit };
    const remote = await this.runQueryJob<CompositionResponse>({
      kind: 'composition',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: active?.snapshot_id ?? null,
      projectName: project.name,
      modules,
      opts,
    });
    const result = remote ?? buildComposition(entry.db, active?.snapshot_id ?? null, project.name, modules, opts);
    if (active && result.snapshotId === active.snapshot_id) {
      result.snapshotId = active.public_snapshot_id ?? active.snapshot_id;
    }
    const freshness = await this.refreshFreshness(
      project,
      entry,
      active,
      workspaceId,
      this.workspaceRoot(project, info),
      result,
    );
    if (freshness.stale) result.freshness = freshness;
    return result;
  }

  async dependencies(projectId: number, raw: Record<string, string | null>): Promise<DependenciesResponse> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    const workspaceId = info.workspaceId;
    const groupBy: 'module' | 'package' = raw.groupBy === 'module' ? 'module' : 'package';
    if (raw.groupBy && raw.groupBy !== 'module' && raw.groupBy !== 'package') {
      throw new ArchitectureError('invalid-input', 400, 'groupBy must be module or package');
    }
    const direction: 'in' | 'out' | 'both' = raw.direction === 'in' || raw.direction === 'out' ? raw.direction : 'both';
    const depth = raw.depth === null || raw.depth === undefined ? 1 : Number(raw.depth);
    if (!Number.isInteger(depth) || depth <= 0) throw new ArchitectureError('invalid-input', 400, 'depth must be a positive integer');
    const active = entry.store.activeSnapshot(workspaceId);
    const modules = (await entry.knowledge.listModules('approved')).items;
    const opts = {
      workspaceId,
      groupBy,
      relation: raw.relation ?? undefined,
      direction,
      moduleId: raw.moduleId ?? undefined,
      depth,
      includeExternal: raw.includeExternal !== '0' && raw.includeExternal !== 'false',
      includeDocumentation: raw.includeDocs === '1' || raw.includeDocs === 'true',
      ...(raw.includeUnresolved !== null && raw.includeUnresolved !== undefined
        ? { includeUnresolved: raw.includeUnresolved === '1' || raw.includeUnresolved === 'true' }
        : {}),
    };
    const remote = await this.runQueryJob<DependenciesResponse>({
      kind: 'dependencies',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: active?.snapshot_id ?? null,
      modules,
      opts,
    });
    const result = remote ?? buildDependencies(entry.db, active?.snapshot_id ?? null, modules, opts);
    if (active && result.snapshotId === active.snapshot_id) {
      result.snapshotId = active.public_snapshot_id ?? active.snapshot_id;
    }
    const freshness = await this.refreshFreshness(
      project,
      entry,
      active,
      workspaceId,
      this.workspaceRoot(project, info),
      result,
    );
    if (freshness.stale) result.freshness = freshness;
    return result;
  }

  async reconcileAllWorkspaces(): Promise<void> {
    this.workspaceOps.reconcileOpen(this.deps.projects.list(), this.entries);
  }

  setDecisionModel(model: ArchitectureServiceDeps['decisionModel']): void {
    this.decisionModel = model;
    for (const entry of this.entries.values()) entry.semanticReview.setDecisionModel(model);
  }

  async changeContext(projectId: number, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    const workspaceId = info.workspaceId;
    const active = entry.store.activeSnapshot(workspaceId);
    const budget = raw.budgetChars === null || raw.budgetChars === undefined ? undefined : Number(raw.budgetChars);
    if (budget !== undefined && (!Number.isFinite(budget) || budget <= 0)) {
      throw new ArchitectureError('invalid-input', 400, 'budgetChars must be a positive number');
    }
    const modules = await entry.knowledge.listModules('approved');
    const contracts = await entry.knowledge.listContracts('approved');
    const rules = await entry.knowledge.listRules({ status: 'approved' });
    const decisions = await entry.knowledge.listDecisions();
    const errors = [
      ...modules.errors,
      ...contracts.errors,
      ...rules.errors,
      ...decisions.errors,
    ];
    const result = buildChangeContext(
      entry.db,
      active,
      {
        modules: modules.items,
        contracts: contracts.items,
        rules: rules.items,
        decisions: decisions.items,
        errors: errors.map((e) => `${e.file}:${e.message}`),
      },
      {
        files: raw.files ? raw.files.split(',') : [],
        symbols: raw.symbols ? raw.symbols.split(',') : [],
        task: raw.task ?? undefined,
        budgetChars: budget,
        workspaceId,
      },
    );
    const freshness = await this.refreshFreshness(
      project,
      entry,
      active,
      workspaceId,
      this.workspaceRoot(project, info),
      result,
    );
    if (freshness.stale) result.freshness = freshness;
    return result;
  }

  async explore(projectId: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, typeof body.workspaceId === 'string' ? body.workspaceId : 'baseline');
    const workspaceId = info.workspaceId;
    const root = this.workspaceRoot(project, info);
    let snapshot: SnapshotRow | null;
    if (typeof body.snapshotId === 'string' && body.snapshotId !== '') {
      snapshot = this.requireSnapshot(projectId, body.snapshotId, entry);
    } else {
      snapshot = entry.store.activeSnapshot(workspaceId);
    }
    if (!snapshot) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const modules = (await entry.knowledge.listModules('approved')).items;
    const remote = await this.runQueryJob<Record<string, unknown>>({
      kind: 'explore',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: root,
      snapshot,
      workspaceId,
      modules,
      input: body,
    });
    const result =
      remote ??
      (await buildExplore({
        db: entry.db,
        snapshot,
        projectRoot: root,
        workspaceId,
        modules,
        input: body,
      }));
    const publicId = snapshot.public_snapshot_id ?? snapshot.snapshot_id;
    if (result.snapshotId === snapshot.snapshot_id) result.snapshotId = publicId;
    const coverage = result.coverage as Record<string, unknown> | undefined;
    if (coverage && coverage.snapshotId === snapshot.snapshot_id) coverage.snapshotId = publicId;
    const freshness = await this.refreshFreshness(
      project,
      entry,
      entry.store.activeSnapshot(workspaceId),
      workspaceId,
      root,
      result,
      { verifySnapshot: snapshot },
    );
    if (freshness.stale) result.freshness = freshness;
    return result;
  }

  async impact(projectId: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, typeof body.workspaceId === 'string' ? body.workspaceId : 'baseline');
    const workspaceId = info.workspaceId;
    const root = this.workspaceRoot(project, info);
    if (body.projectId !== undefined && Number(body.projectId) !== projectId) {
      throw new ArchitectureError('invalid-input', 400, 'projectId mismatch');
    }
    let snapshot: SnapshotRow | null;
    if (typeof body.snapshotId === 'string' && body.snapshotId !== '') {
      snapshot = this.requireSnapshot(projectId, body.snapshotId, entry);
    } else {
      snapshot = entry.store.activeSnapshot(workspaceId);
    }
    const input: StaticImpactInput = { ...(body as StaticImpactInput), workspaceId };
    const remote = await this.runQueryJob<Record<string, unknown>>({
      kind: 'impact',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: root,
      snapshot,
      input,
    });
    const result =
      remote ??
      (buildStaticImpact({
        db: entry.db,
        knowledge: entry.knowledge,
        snapshot,
        projectId,
        projectRoot: root,
        input,
      }) as unknown as Record<string, unknown>);
    if (snapshot && result.snapshotId === snapshot.snapshot_id) {
      result.snapshotId = snapshot.public_snapshot_id ?? snapshot.snapshot_id;
    }
    const freshness = await this.refreshFreshness(
      project,
      entry,
      entry.store.activeSnapshot(workspaceId),
      workspaceId,
      root,
      result,
      { verifySnapshot: snapshot },
    );
    if (freshness.stale) result.freshness = freshness;
    return result;
  }

  async evidenceById(projectId: number, evidenceId: string): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    const active = entry.store.activeSnapshot('baseline');
    if (!active) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const result = queryEvidence(entry.db, active.snapshot_id, { ids: [evidenceId], limit: 1, cursor: null });
    const evidence = result.items[0];
    if (!evidence) throw new ArchitectureError('evidence-not-found', 404, 'Evidence not found');
    return { evidence };
  }

  async enqueueSemanticReview(
    projectId: number,
    body: { targets?: unknown; forceRefresh?: unknown },
    actor: { authType: import('@weavecode/core').AuthType; at: string },
  ): Promise<{ jobId: string; status: 'queued' }> {
    const { entry } = await this.openEntry(projectId);
    return entry.semanticReview.enqueue(body, actor);
  }

  async semanticReviewJobs(projectId: number, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    const limit = raw.limit ? Number(raw.limit) : 50;
    if (raw.limit && (!Number.isInteger(limit) || limit <= 0)) {
      throw new ArchitectureError('invalid-input', 400, 'limit must be a positive integer');
    }
    return entry.semanticReview.listJobs({ limit, cursor: raw.cursor ?? null });
  }

  async semanticReviewJob(projectId: number, jobId: string): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    return entry.semanticReview.getJobStatus(jobId);
  }

  async cancelSemanticReviewJob(projectId: number, jobId: string): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    return entry.semanticReview.cancelJob(jobId);
  }

  markDirty(projectId: number): void {
    const entry = this.entries.get(projectId);
    if (!entry || !this.isEnabled()) return;
    if (this.inflightOf(entry, 'baseline')) {
      this.dirtyPending.add(projectId);
      return;
    }
    this.writeDirty(entry, projectId);
  }

  private writeDirty(entry: ProjectEntry, projectId: number): void {
    try {
      entry.store.markWorkspaceDirty('baseline');
      this.dirtyPending.delete(projectId);
    } catch {
      this.dirtyPending.add(projectId);
    }
  }

  private onProviderCodeChanged(): void {
    if (this.closed || !this.isEnabled()) return;
    resetDiscoveryCache();
    this.freshnessPool.resetDiscovery();
    for (const entry of this.entries.values()) {
      if (this.inflightOf(entry, 'baseline')) {
        entry.providerReloadPending = true;
        continue;
      }
      const project = this.deps.projects.getById(entry.projectId);
      if (!project) continue;
      try {
        this.startBuild(project, entry, 'full', 'baseline', project.path, { refreshProviders: true });
      } catch {
        /* retry on next change */
      }
    }
  }

  async recoverOnBoot(): Promise<void> {
    if (!this.isEnabled()) return;
    try {
      pruneProviderLeases();
    } catch {
      /* lease ledger is best-effort cache */
    }
    const settings = this.settings();
    const targets = this.deps.projects
      .list()
      .map((project) => ({
        project,
        paths: resolveArchitectureCachePaths(project.path, project.id, settings),
      }))
      .filter(({ paths }) => existsSync(paths.dbPath));
    const probed: Array<{ project: ProjectRow; paths: ArchitectureCachePaths; interrupted: boolean }> = [];
    let index = 0;
    for (const { project, paths } of targets) {
      const sig = recoverySigOf(paths.dbPath);
      if (sig && recoveryAlreadyClean(paths.dbPath, sig)) {
        void this.trimWalIfNeeded(paths.dbPath).catch(() => {});
        continue;
      }
      try {
        void this.trimWalIfNeeded(paths.dbPath).catch(() => {});
        const probe = openArchitectureReadDatabase(paths.dbPath);
        let interrupted = false;
        try {
          const building = probe.db
            .prepare("SELECT 1 AS hit FROM index_snapshots WHERE status = 'building' LIMIT 1")
            .get();
          let runningReview = false;
          try {
            runningReview = Boolean(
              probe.db
                .prepare(
                  "SELECT 1 AS hit FROM semantic_review_jobs WHERE project_id = ? AND status = 'running' LIMIT 1",
                )
                .get(project.id),
            );
          } catch {
            /* older cache schema without semantic_review_jobs */
          }
          interrupted = Boolean(building) || runningReview;
        } finally {
          probe.close();
        }
        probed.push({ project, paths, interrupted });
        if (!interrupted) markRecoveryClean(paths.dbPath);
      } catch {
        probed.push({ project, paths, interrupted: false });
      }
      index += 1;
      if (index % 4 === 0) await new Promise<void>((resolve) => setImmediate(resolve));
    }
    for (const { project, paths, interrupted } of probed) {
      if (!interrupted) continue;
      try {
        const { entry } = await this.openEntry(project.id, { deferMaintenance: true });
        try {
          entry.store.recoverOnBoot();
          entry.semanticReview.recoverOnBoot();
        } finally {
          this.scheduleStorageMaintenance(entry);
        }
        markRecoveryClean(paths.dbPath);
      } catch {
        /* per-project failure must not block boot */
      }
    }
  }

  async onProjectArchived(projectId: number, projectPath: string): Promise<void> {
    const entry = this.entries.get(projectId);
    if (entry) {
      const pending = [
        ...(entry.inflight ? [entry.inflight.promise] : []),
        ...[...entry.wsInflight.values()].map((inflight) => inflight.promise),
        ...[...entry.freshnessInflight],
        ...[...this.maintenancePromises.values()],
      ];
      this.closeEntry(entry);
      await Promise.all(pending.map((promise) => promise.catch(() => undefined)));
    }
    try {
      await removeArchitectureCaches(projectPath, projectId);
    } catch {
      /* cache cleanup is best-effort */
    }
    this.emitInvalidate(projectPath);
  }

  async onProjectDeleted(projectId: number, projectPath: string): Promise<void> {
    await this.onProjectArchived(projectId, projectPath);
  }

  close(): Promise<void> {
    if (this.closePromise) return this.closePromise;
    this.closed = true;
    this.providerWatch.close();
    this.autoIndex.close();
    for (const projectId of [...this.watchers.keys()]) this.stopWatcher(projectId);
    this.unsubscribeHookBus?.();
    this.unsubscribeHookBus = null;
    for (const entry of [...this.entries.values()]) this.closeEntry(entry);
    this.queryPool.close();
    this.freshnessPool.close();
    this.closePromise = this.buildPool.close();
    return this.closePromise;
  }
}

export type { PipelineResult };
