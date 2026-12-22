import { existsSync, renameSync, statSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectRepository, ProjectRow } from '../../repositories/projects.js';
import type { DataBus } from '../data-bus.js';
import type { HookEventBus } from '../../hooks/bus.js';
import { readDaemonSettingsSync } from '../settings.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { gitStamp } from '../project-git-meta.js';
import { MAX_INDEX_FILES, MAX_INDEX_FILE_BYTES, clampLimit } from './limits.js';
import {
  architectureLocationWarnings,
  ensureArchitectureCacheDir,
  removeArchitectureCaches,
  resolveArchitectureCachePaths,
  type ArchitectureCachePaths,
} from './paths.js';
import { openArchitectureDatabase } from './persistence/database.js';
import { ArchitectureAnalysisCache } from './persistence/analysis-cache.js';
import { ArchitectureSnapshotStore, type SnapshotRow, type SnapshotStats } from './persistence/snapshot-store.js';
import { WriteQueue } from './persistence/writer.js';
import {
  listSnapshotEdges,
  listSnapshotFiles,
  listSnapshotSymbols,
  queryEvidence,
  searchSymbols,
  snapshotCounts,
  snapshotSummary,
} from './persistence/query.js';
import {
  architectureConfigHash,
  buildArchitectureSnapshot,
  type PipelineResult,
} from './index/pipeline.js';
import { discoverProviders, providerInstallPrefixDisplay } from './providers/discovery.js';
import { providerSetHashOf } from './providers/provider-set.js';
import { pruneProviderLeases, readProviderLeases } from './providers/lease-ledger.js';
import { ArchitectureProjectLock } from './lock.js';
import { KnowledgeService } from './knowledge/knowledge-service.js';
import { runArchitectureCheck, type CheckRequest, type CheckResponse } from './rules/engine.js';
import { buildComposition, buildDependencies, type CompositionResponse, type DependenciesResponse } from './composition.js';
import { ArchitectureError } from './service-errors.js';
import { buildChangeContext } from './intelligence/change-context.js';
import { buildStaticImpact, type StaticImpactInput } from './intelligence/impact.js';
import { SemanticReviewManager } from './intelligence/semantic-review.js';
import { readAiKey } from '../ai-config.js';

export { ArchitectureError } from './service-errors.js';

export interface ArchitectureServiceDeps {
  projects: ProjectRepository;
  dataBus?: DataBus;
  hookBus?: HookEventBus;
  getSettings?: () => ArchitectureSettings;
  getAiSettings?: () => { baseUrl: string; model: string };
  getAiKey?: () => string | null;
}

interface InflightBuild {
  snapshotId: string;
  abort: AbortController;
  promise: Promise<PipelineResult>;
  progress: { stage: string; processed: number; total: number };
}

interface ProjectEntry {
  projectId: number;
  root: string;
  db: DatabaseSync;
  dbPath: string;
  paths: ArchitectureCachePaths;
  store: ArchitectureSnapshotStore;
  cache: ArchitectureAnalysisCache;
  writer: WriteQueue;
  lock: ArchitectureProjectLock;
  knowledge: KnowledgeService;
  semanticReview: SemanticReviewManager;
  inflight: InflightBuild | null;
}

const ZERO_STATS: SnapshotStats = {
  filesDiscovered: 0,
  filesIndexed: 0,
  filesParsed: 0,
  filesFailed: 0,
  filesSkipped: 0,
  filesReused: 0,
  cacheHits: 0,
  symbols: 0,
  edges: 0,
  evidence: 0,
  durationMs: 0,
  truncated: false,
  peakRssBytes: 0,
};

function parseStats(row: SnapshotRow | null): SnapshotStats {
  if (!row?.stats_json) return ZERO_STATS;
  try {
    return { ...ZERO_STATS, ...(JSON.parse(row.stats_json) as Partial<SnapshotStats>) };
  } catch {
    return ZERO_STATS;
  }
}

function parseReasons(row: SnapshotRow | null | undefined): string[] {
  if (!row?.degraded_reasons_json) return [];
  try {
    const parsed: unknown = JSON.parse(row.degraded_reasons_json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

function providerCoverage(discovery: { coverage: unknown[] }): unknown[] {
  return discovery.coverage;
}

export class ArchitectureService {
  private readonly entries = new Map<number, ProjectEntry>();
  private unsubscribeHookBus: (() => void) | null = null;
  private closed = false;

  constructor(private readonly deps: ArchitectureServiceDeps) {
    if (deps.hookBus) {
      this.unsubscribeHookBus = deps.hookBus.subscribe((msg) => {
        if (msg.kind === 'event.ingested') this.markDirty(msg.projectId);
      });
    }
  }

  private settings(): ArchitectureSettings {
    return this.deps.getSettings?.() ?? readDaemonSettingsSync().architecture ?? DEFAULT_ARCHITECTURE_SETTINGS;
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

  private async openEntry(projectId: number): Promise<{ project: ProjectRow; entry: ProjectEntry }> {
    if (!this.isEnabled()) throw new ArchitectureError('architecture-disabled', 503, 'Architecture analysis is disabled');
    const project = this.projectOf(projectId);
    const settings = this.settings();
    const paths = resolveArchitectureCachePaths(project.path, projectId, settings);
    const existing = this.entries.get(projectId);
    if (existing && existing.paths.location === paths.location) return { project, entry: existing };
    if (existing) this.closeEntry(existing);

    try {
      await ensureArchitectureCacheDir(paths);
    } catch {
      throw new ArchitectureError('cache-unwritable', 503, 'Architecture cache directory is not writable');
    }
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
    const knowledge = new KnowledgeService(project.path, projectId);
    const cache = new ArchitectureAnalysisCache(opened.db);
    const entry: ProjectEntry = {
      projectId,
      root: project.path,
      db: opened.db,
      dbPath: opened.dbPath,
      paths,
      store,
      cache,
      writer: new WriteQueue(),
      lock: new ArchitectureProjectLock(paths.dir),
      knowledge,
      semanticReview: new SemanticReviewManager({
        db: opened.db,
        knowledge,
        projectId,
        projectRoot: project.path,
        getSettings: () => this.settings().semanticReview,
        getAi: () => this.deps.getAiSettings?.() ?? readDaemonSettingsSync().ai ?? { baseUrl: '', model: '' },
        getAiKey: () => (this.deps.getAiKey ? this.deps.getAiKey() : readAiKey()),
        activeSnapshot: () => store.activeSnapshot('baseline'),
        emitInvalidate: () => this.emitInvalidate(project.path),
      }),
      inflight: null,
    };
    this.entries.set(projectId, entry);
    return { project, entry };
  }

  private closeEntry(entry: ProjectEntry): void {
    entry.semanticReview.close();
    entry.inflight?.abort.abort();
    entry.lock.release();
    try {
      entry.db.close();
    } catch {
      /* closed */
    }
    this.entries.delete(entry.projectId);
  }

  private emitInvalidate(projectPath: string): void {
    this.deps.dataBus?.emit({ key: 'architecture', projectPath });
  }

  private startBuild(project: ProjectRow, entry: ProjectEntry, mode: 'incremental' | 'full'): InflightBuild {
    if (entry.inflight) return entry.inflight;
    entry.lock.acquire();
    const snapshotId = randomUUID();
    const abort = new AbortController();
    const progress = { stage: 'discover', processed: 0, total: 0 };
    const settings = this.settings();
    const promise = buildArchitectureSnapshot(entry.db, {
      projectId: project.id,
      projectRoot: project.path,
      settings,
      snapshotId,
      mode,
      signal: abort.signal,
      onProgress: (p) => {
        progress.stage = p.stage;
        progress.processed = p.processed;
        progress.total = p.total;
        if (p.stage === 'parse' && p.processed % 50 === 0) this.emitInvalidate(project.path);
      },
    })
      .then((result) => {
        this.emitInvalidate(project.path);
        return result;
      })
      .catch((err) => {
        this.emitInvalidate(project.path);
        throw err;
      })
      .finally(() => {
        if (entry.inflight?.snapshotId === snapshotId) entry.inflight = null;
        entry.lock.release();
      });
    void promise.catch(() => undefined);
    const inflight: InflightBuild = { snapshotId, abort, promise, progress };
    entry.inflight = inflight;
    this.emitInvalidate(project.path);
    return inflight;
  }

  private async isStale(project: ProjectRow, entry: ProjectEntry, active: SnapshotRow | null): Promise<boolean> {
    if (!active) return false;
    const settings = this.settings();
    const discovery = await discoverProviders(settings.providers);
    if (active.provider_set_hash !== providerSetHashOf(discovery.validated)) return true;
    if (active.config_hash !== architectureConfigHash(settings)) return true;
    const stamp = await gitStamp(project.path);
    const ws = entry.store.getWorkspace('baseline');
    if ((ws?.last_git_stamp ?? null) !== stamp) return true;
    if (ws?.last_checked_at) {
      const checked = Date.parse(ws.last_checked_at);
      if (Number.isFinite(checked) && Date.now() - checked > 30_000) return true;
    }
    return false;
  }

  private async lazyMaybe(project: ProjectRow, entry: ProjectEntry): Promise<void> {
    if (entry.inflight) return;
    const active = entry.store.activeSnapshot('baseline');
    if (!active || (await this.isStale(project, entry, active))) {
      try {
        this.startBuild(project, entry, 'incremental');
      } catch {
        /* another process holds the project lock; leave status as-is */
      }
    }
  }

  async reindex(projectId: number, mode: 'incremental' | 'full' = 'incremental'): Promise<{
    accepted: true;
    deduped: boolean;
    workspaceId: string;
    snapshotId: string;
    status: 'building';
  }> {
    const { project, entry } = await this.openEntry(projectId);
    if (entry.inflight) {
      return {
        accepted: true,
        deduped: true,
        workspaceId: 'baseline',
        snapshotId: entry.inflight.snapshotId,
        status: 'building',
      };
    }
    const inflight = this.startBuild(project, entry, mode);
    return {
      accepted: true,
      deduped: false,
      workspaceId: 'baseline',
      snapshotId: inflight.snapshotId,
      status: 'building',
    };
  }

  async indexAndWait(projectId: number, mode: 'incremental' | 'full' = 'incremental'): Promise<PipelineResult> {
    const { project, entry } = await this.openEntry(projectId);
    const inflight = this.startBuild(project, entry, mode);
    return inflight.promise;
  }

  async waitForIdle(projectId: number): Promise<void> {
    const entry = this.entries.get(projectId);
    if (entry?.inflight) await entry.inflight.promise.catch(() => undefined);
  }

  async status(projectId: number, opts: { workspaceId?: string; lazy?: boolean } = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    if (opts.workspaceId && opts.workspaceId !== 'baseline') {
      throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    }
    if (opts.lazy !== false) await this.lazyMaybe(project, entry);
    const active = entry.store.activeSnapshot('baseline');
    const building = entry.inflight ? null : entry.store.buildingSnapshot('baseline');
    const latest = entry.store.listSnapshots('baseline', 1)[0] ?? null;
    const stale = await this.isStale(project, entry, active);
    const ws = entry.store.getWorkspace('baseline');
    const baseRow = active ?? building ?? latest;
    const stats = parseStats(active);
    const inflight = entry.inflight;
    const state = inflight || building
      ? 'indexing'
      : active
        ? active.status === 'partial'
          ? 'partial'
          : 'ready'
        : latest?.status === 'failed'
          ? 'failed'
          : 'empty';
    const dbBytes = ['', '-wal', '-shm'].reduce((sum, suffix) => {
      try {
        return sum + (existsSync(entry.dbPath + suffix) ? statSync(entry.dbPath + suffix).size : 0);
      } catch {
        return sum;
      }
    }, 0);
    const warnings = architectureLocationWarnings(project.path, entry.paths);
    const discovery = await discoverProviders(this.settings().providers);
    return {
      projectId,
      workspaceId: 'baseline',
      schemaVersion: 1,
      index: {
        state,
        stage: inflight?.progress.stage ?? (building ? 'discover' : null),
        progress: inflight
          ? { processed: inflight.progress.processed, total: inflight.progress.total }
          : null,
        activeSnapshotId: active?.snapshot_id ?? null,
        buildingSnapshotId: inflight?.snapshotId ?? building?.snapshot_id ?? null,
        status: active?.status ?? building?.status ?? latest?.status ?? null,
        stale,
        dirty: Boolean(ws?.dirty),
        baseCommit: baseRow?.base_commit ?? null,
        headCommit: baseRow?.head_commit ?? null,
        gitTreeOid: baseRow?.git_tree_oid ?? null,
        dirtyTree: Boolean(baseRow?.dirty_tree),
        manifestHash: baseRow?.manifest_hash ?? null,
        createdAt: baseRow?.created_at ?? null,
        completedAt: active?.completed_at ?? null,
        failureReason: latest?.status === 'failed' ? latest.failure_reason : null,
        degradedReasons: parseReasons(active ?? latest),
        stats,
      },
      limits: { maxIndexFiles: MAX_INDEX_FILES, maxIndexFileBytes: MAX_INDEX_FILE_BYTES },
      cache: {
        location: entry.paths.location,
        path:
          entry.paths.location === 'project'
            ? '.weave/architecture/cache'
            : `<cache>/architecture/${projectId}`,
        dbBytes,
        analysisCacheBytes: entry.cache.totalBytes(),
        analysisCacheMaxBytes: this.settings().cache.analysisMaxBytes,
      },
      providerCoverage: providerCoverage(discovery),
      warnings,
    };
  }

  async overview(projectId: number, opts: { workspaceId?: string; lazy?: boolean } = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    if (opts.workspaceId && opts.workspaceId !== 'baseline') {
      throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    }
    if (opts.lazy !== false) await this.lazyMaybe(project, entry);
    const active = entry.store.activeSnapshot('baseline');
    const stale = await this.isStale(project, entry, active);
    const counts = active ? snapshotCounts(entry.db, active.snapshot_id) : null;
    const languages = active
      ? (
          entry.db
            .prepare(
              "SELECT COALESCE(language, 'other') AS language, COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' GROUP BY COALESCE(language, 'other') ORDER BY language",
            )
            .all(active.snapshot_id) as { language: string; n: number }[]
        ).map((r) => ({ language: r.language, files: Number(r.n) }))
      : [];
    const warnings = architectureLocationWarnings(project.path, entry.paths);
    const discovery = await discoverProviders(this.settings().providers);
    return {
      projectId,
      workspaceId: 'baseline',
      indexed: active !== null,
      state: entry.inflight ? 'indexing' : active ? (active.status === 'partial' ? 'partial' : 'ready') : 'empty',
      baseline: active
        ? {
            snapshotId: active.snapshot_id,
            status: active.status,
            createdAt: active.created_at,
            completedAt: active.completed_at,
            headCommit: active.head_commit,
            manifestHash: active.manifest_hash,
            stale,
          }
        : null,
      counts: {
        files: counts?.files ?? 0,
        packages: counts?.packages ?? 0,
        symbols: counts?.symbols ?? 0,
        edges: counts?.edges ?? 0,
        unresolvedEdges: counts?.unresolvedEdges ?? 0,
        parseFailures: counts?.parseFailures ?? 0,
        modules: (await entry.knowledge.listModules('approved')).items.length,
        rules: (await entry.knowledge.listRules({ status: 'approved' })).items.length,
        proposals: entry.knowledge.listProposals({ decision: 'pending' }).items.length,
      },
      coverage: providerCoverage(discovery),
      languages,
      providers: discovery.providers,
      health: {
        cycleCount: null,
        violationCount: null,
        criticalViolations: null,
        pendingProposals: entry.knowledge.listProposals({ decision: 'pending' }).items.length,
        approvedModules: (await entry.knowledge.listModules('approved')).items.length,
        approvedRules: (await entry.knowledge.listRules({ status: 'approved' })).items.length,
        staleKnowledge: (await entry.knowledge.listRules()).errors.length + (await entry.knowledge.listModules()).errors.length,
      },
      rulesEvaluatedAt: null,
      warnings,
    };
  }

  private requireSnapshot(projectId: number, snapshotId: string, entry: ProjectEntry): SnapshotRow {
    const snapshot = entry.store.getSnapshot(snapshotId);
    if (!snapshot || snapshot.project_id !== projectId) {
      throw new ArchitectureError('snapshot-not-found', 404, 'Snapshot not found');
    }
    return snapshot;
  }

  async symbols(
    projectId: number,
    raw: Record<string, string | null>,
  ): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    await this.lazyMaybe(project, entry);
    const query = raw.q?.trim() ?? '';
    if (!query) throw new ArchitectureError('invalid-input', 400, 'q is required');
    const active = entry.store.activeSnapshot('baseline');
    if (!active) {
      return { projectId, snapshotId: null, stale: false, items: [], nextCursor: null };
    }
    const limit = clampLimit(raw.limit, 20, 50);
    const result = searchSymbols(entry.db, active.snapshot_id, {
      query,
      file: raw.file ?? undefined,
      kind: raw.kind ?? undefined,
      limit,
      cursor: raw.cursor ?? null,
    });
    return { projectId, snapshotId: active.snapshot_id, stale: await this.isStale(project, entry, active), ...result };
  }

  async listSnapshots(projectId: number, limitRaw: string | null): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    const limit = clampLimit(limitRaw, 50, 200);
    return {
      snapshots: entry.store.listSnapshots('baseline', limit).map((row) => snapshotSummary(row)),
    };
  }

  async getSnapshot(projectId: number, snapshotId: string): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    const snapshot = this.requireSnapshot(projectId, snapshotId, entry);
    return { snapshot: snapshotSummary(snapshot), counts: snapshotCounts(entry.db, snapshotId) };
  }

  async snapshotFiles(projectId: number, snapshotId: string, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    this.requireSnapshot(projectId, snapshotId, entry);
    return listSnapshotFiles(entry.db, snapshotId, {
      status: raw.status ?? undefined,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    });
  }

  async snapshotSymbols(projectId: number, snapshotId: string, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    this.requireSnapshot(projectId, snapshotId, entry);
    return listSnapshotSymbols(entry.db, snapshotId, {
      file: raw.file ?? undefined,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    });
  }

  async snapshotEdges(projectId: number, snapshotId: string, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    this.requireSnapshot(projectId, snapshotId, entry);
    return listSnapshotEdges(entry.db, snapshotId, {
      from: raw.from ?? undefined,
      to: raw.to ?? undefined,
      relation: raw.relation ?? undefined,
      resolutionStatus: raw.resolutionStatus ?? undefined,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    });
  }

  async evidence(projectId: number, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    await this.lazyMaybe(project, entry);
    const active = entry.store.activeSnapshot('baseline');
    const snapshot = raw.snapshotId
      ? this.requireSnapshot(projectId, raw.snapshotId, entry)
      : active;
    if (!snapshot) return { snapshotId: null, stale: false, items: [], nextCursor: null };
    const ids = raw.ids ? raw.ids.split(',').map((s) => s.trim()).filter(Boolean) : undefined;
    const result = queryEvidence(entry.db, snapshot.snapshot_id, {
      subjectRef: raw.subjectRef ?? undefined,
      predicate: raw.predicate ?? undefined,
      source: raw.source ?? undefined,
      ids,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    });
    return {
      snapshotId: snapshot.snapshot_id,
      stale: await this.isStale(project, entry, active),
      ...result,
    };
  }

  async providers(projectId: number, opts: { force?: boolean } = {}): Promise<Record<string, unknown>> {
    await this.openEntry(projectId);
    const discovery = await discoverProviders(this.settings().providers, { force: opts.force });
    const leases = readProviderLeases();
    const providers = discovery.providers.map((p) => ({
      ...p,
      activeLeaseCount: leases.filter((lease) => lease.providerId === p.id).length,
    }));
    return {
      installDir: providerInstallPrefixDisplay(),
      installPrefix: providerInstallPrefixDisplay(),
      discovery: {
        scannedAt: discovery.scannedAt,
        durationMs: discovery.durationMs,
        sources: discovery.sources,
      },
      providers,
      coverage: discovery.coverage,
    };
  }

  async providersRescan(projectId: number): Promise<Record<string, unknown>> {
    return this.providers(projectId, { force: true });
  }

  async knowledgeFor(projectId: number): Promise<KnowledgeService> {
    const { entry } = await this.openEntry(projectId);
    return entry.knowledge;
  }

  async checkRules(projectId: number, body: Record<string, unknown> = {}): Promise<CheckResponse> {
    const { project, entry } = await this.openEntry(projectId);
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : 'baseline';
    if (workspaceId !== 'baseline') throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    const active = entry.store.activeSnapshot('baseline');
    if (!active) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const req: CheckRequest = {
      workspaceId,
      ruleIds: Array.isArray(body.ruleIds) ? body.ruleIds.filter((x): x is string => typeof x === 'string') : undefined,
      includeObservations: body.includeObservations !== false,
      scope:
        body.scope && typeof body.scope === 'object'
          ? (body.scope as CheckRequest['scope'])
          : undefined,
    };
    return runArchitectureCheck(entry.knowledge, entry.db, projectId, project.path, active.snapshot_id, req);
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
    return { snapshotId: active.snapshot_id, items, computedAt: new Date().toISOString() };
  }

  async composition(projectId: number, raw: Record<string, string | null>): Promise<CompositionResponse> {
    const { project, entry } = await this.openEntry(projectId);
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
    const limit = raw.limit === null || raw.limit === undefined ? 2000 : Number(raw.limit);
    if (!Number.isInteger(limit) || limit <= 0) throw new ArchitectureError('invalid-input', 400, 'limit must be a positive integer');
    const workspaceId = raw.workspaceId ?? 'baseline';
    if (workspaceId !== 'baseline') throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    const active = entry.store.activeSnapshot('baseline');
    const modules = (await entry.knowledge.listModules('approved')).items;
    return buildComposition(entry.db, active?.snapshot_id ?? null, project.name, modules, { workspaceId, area, color, depth, limit });
  }

  async dependencies(projectId: number, raw: Record<string, string | null>): Promise<DependenciesResponse> {
    const { entry } = await this.openEntry(projectId);
    const workspaceId = raw.workspaceId ?? 'baseline';
    if (workspaceId !== 'baseline') throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    const groupBy = raw.groupBy === 'module' ? 'module' : 'package';
    if (raw.groupBy && raw.groupBy !== 'module' && raw.groupBy !== 'package') {
      throw new ArchitectureError('invalid-input', 400, 'groupBy must be module or package');
    }
    const direction = raw.direction === 'in' || raw.direction === 'out' ? raw.direction : 'both';
    const depth = raw.depth === null || raw.depth === undefined ? 1 : Number(raw.depth);
    if (!Number.isInteger(depth) || depth <= 0) throw new ArchitectureError('invalid-input', 400, 'depth must be a positive integer');
    const active = entry.store.activeSnapshot('baseline');
    const modules = (await entry.knowledge.listModules('approved')).items;
    return buildDependencies(entry.db, active?.snapshot_id ?? null, modules, {
      workspaceId,
      groupBy,
      relation: raw.relation ?? undefined,
      direction,
      moduleId: raw.moduleId ?? undefined,
      depth,
    });
  }

  async architectureCoverage(projectId: number): Promise<Record<string, unknown>> {
    const { entry } = await this.openEntry(projectId);
    const active = entry.store.activeSnapshot('baseline');
    const discovery = await discoverProviders(this.settings().providers);
    if (!active) {
      return {
        byLevel: [],
        missingReasons: [],
        providerVersions: discovery.providers.map((p) => ({ id: p.id, version: p.version, status: p.status })),
        languages: [],
      };
    }
    const byLevel = (
      entry.db
        .prepare('SELECT COALESCE(analysis_level, ?) AS level, COUNT(*) AS n FROM evidence WHERE snapshot_id = ? GROUP BY level ORDER BY level')
        .all('unknown', active.snapshot_id) as Array<{ level: string; n: number }>
    ).map((r) => ({ level: r.level, count: Number(r.n) }));
    const missingReasons = parseReasons(active);
    const languages = (
      entry.db
        .prepare("SELECT COALESCE(language, 'other') AS language, COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' GROUP BY COALESCE(language, 'other') ORDER BY language")
        .all(active.snapshot_id) as Array<{ language: string; n: number }>
    ).map((r) => ({ language: r.language, files: Number(r.n) }));
    return {
      byLevel,
      missingReasons,
      providerVersions: discovery.providers.map((p) => ({ id: p.id, version: p.version, status: p.status })),
      languages,
    };
  }

  async changeContext(projectId: number, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const workspaceId = raw.workspaceId ?? 'baseline';
    if (workspaceId !== 'baseline') throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    await this.lazyMaybe(project, entry);
    const active = entry.store.activeSnapshot('baseline');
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
    return buildChangeContext(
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
  }

  async impact(projectId: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const workspaceId = typeof body.workspaceId === 'string' ? body.workspaceId : 'baseline';
    if (workspaceId !== 'baseline') throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    if (body.projectId !== undefined && Number(body.projectId) !== projectId) {
      throw new ArchitectureError('invalid-input', 400, 'projectId mismatch');
    }
    let snapshot: SnapshotRow | null;
    if (typeof body.snapshotId === 'string' && body.snapshotId !== '') {
      snapshot = this.requireSnapshot(projectId, body.snapshotId, entry);
    } else {
      await this.lazyMaybe(project, entry);
      snapshot = entry.store.activeSnapshot('baseline');
    }
    const input: StaticImpactInput = { ...(body as StaticImpactInput), workspaceId };
    return buildStaticImpact({
      db: entry.db,
      knowledge: entry.knowledge,
      snapshot,
      projectId,
      projectRoot: project.path,
      input,
    }) as unknown as Record<string, unknown>;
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
    try {
      entry.store.markWorkspaceDirty('baseline');
    } catch {
      /* closed */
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
    for (const project of this.deps.projects.list()) {
      try {
        const { entry } = await this.openEntry(project.id);
        entry.store.recoverOnBoot();
        entry.semanticReview.recoverOnBoot();
        entry.store.applyRetention(2);
        entry.cache.prune(settings.cache.analysisMaxBytes);
      } catch {
        /* per-project failure must not block boot */
      }
    }
  }

  async onProjectArchived(projectId: number, projectPath: string): Promise<void> {
    const entry = this.entries.get(projectId);
    if (entry) this.closeEntry(entry);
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

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.unsubscribeHookBus?.();
    this.unsubscribeHookBus = null;
    for (const entry of [...this.entries.values()]) this.closeEntry(entry);
  }
}

export type { PipelineResult };
