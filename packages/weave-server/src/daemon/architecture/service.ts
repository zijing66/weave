import { existsSync, renameSync } from 'node:fs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ProjectRepository, ProjectRow } from '../../repositories/projects.js';
import type { DataBus } from '../data-bus.js';
import type { HookEventBus } from '../../hooks/bus.js';
import { readDaemonSettingsSync } from '../settings.js';
import { DEFAULT_ARCHITECTURE_SETTINGS, type ArchitectureSettings } from '../settings/schema.js';
import { gitStamp } from '../project-git-meta.js';
import { clampLimit } from './limits.js';
import {
  ensureArchitectureCacheDir,
  removeArchitectureCaches,
  resolveArchitectureCachePaths,
  type ArchitectureCachePaths,
} from './paths.js';
import { openArchitectureDatabase } from './persistence/database.js';
import { ArchitectureAnalysisCache } from './persistence/analysis-cache.js';
import { ArchitectureSnapshotStore, type SnapshotRow } from './persistence/snapshot-store.js';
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
import { buildChangeContext } from './intelligence/change-context.js';
import { buildStaticImpact, type StaticImpactInput } from './intelligence/impact.js';
import { SemanticReviewManager } from './intelligence/semantic-review.js';
import { readAiKey } from '../ai-config.js';
import { groupOfDependencyFile } from './graph-grouping.js';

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
}

interface InflightBuild {
  snapshotId: string; abort: AbortController; promise: Promise<PipelineResult>;
  progress: { stage: string; processed: number; total: number; startedAt: number; lastEmitAt: number };
}

export interface ProjectEntry {
  projectId: number;
  root: string;
  db: DatabaseSync;
  dbPath: string;
  paths: ArchitectureCachePaths;
  store: ArchitectureSnapshotStore;
  cache: ArchitectureAnalysisCache;
  writer: WriteQueue;
  lock: ArchitectureProjectLock;
  wsLocks: Map<string, ArchitectureProjectLock>;
  wsInflight: Map<string, InflightBuild>;
  knowledge: KnowledgeService;
  semanticReview: SemanticReviewManager;
  inflight: InflightBuild | null;
  providerReloadPending: boolean;
}

export class ArchitectureService {
  readonly workspaceOps: WorkspaceOps;
  readonly queries: QueryOps;
  private readonly entries = new Map<number, ProjectEntry>();
  private readonly providerWatch: ProviderDevWatcher;
  private unsubscribeHookBus: (() => void) | null = null;
  private closed = false;
  private decisionModel: ArchitectureServiceDeps['decisionModel'];

  constructor(private readonly deps: ArchitectureServiceDeps) {
    this.decisionModel = deps.decisionModel;
    this.providerWatch = new ProviderDevWatcher({ onReload: () => this.onProviderCodeChanged() });
    this.workspaceOps = new WorkspaceOps({
      openEntry: (projectId) => this.openEntry(projectId),
      resolveWorkspace: (project, entry, ref) => this.resolveWorkspace(project, entry, ref),
      workspaceRoot: (project, info) => this.workspaceRoot(project, info),
      lazyMaybe: (project, entry, workspaceId, workspaceRoot) =>
        this.lazyMaybe(project, entry, workspaceId, workspaceRoot),
      requireSnapshot: (projectId, snapshotId, entry) => this.requireSnapshot(projectId, snapshotId, entry),
      settings: () => this.settings(),
      emitInvalidate: (projectPath) => this.emitInvalidate(projectPath),
      hooksDir: deps.hooksDir,
    });
    this.queries = new QueryOps({
      openEntry: (projectId) => this.openEntry(projectId),
      resolveWorkspace: (project, entry, ref) => this.resolveWorkspace(project, entry, ref),
      workspaceRoot: (project, info) => this.workspaceRoot(project, info),
      lazyMaybe: (project, entry, workspaceId, workspaceRoot) =>
        this.lazyMaybe(project, entry, workspaceId, workspaceRoot),
      inflightOf: (entry, workspaceId) => this.inflightOf(entry, workspaceId),
      isStale: (project, entry, active, workspaceId, workspaceRoot) =>
        this.isStale(project, entry, active, workspaceId, workspaceRoot),
      settings: () => this.settings(),
    });
    if (deps.hookBus) {
      this.unsubscribeHookBus = deps.hookBus.subscribe((msg) => {
        if (msg.kind !== 'event.ingested') return;
        this.markDirty(msg.projectId);
        if (msg.editedFile) void this.publishFileActivity(msg.projectId, msg.editedFile);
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
    this.providerWatch.setExtraPaths(settings.providers.devWatch === true ? settings.providers.extraPaths : []);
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
    reconcileProjectWorkspaces(opened.db, projectId, project.path, this.deps.hooksDir);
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
      wsLocks: new Map(),
      wsInflight: new Map(),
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
        decisionModel: this.decisionModel,
      }),
      inflight: null,
      providerReloadPending: false,
    };
    this.entries.set(projectId, entry);
    return { project, entry };
  }

  private closeEntry(entry: ProjectEntry): void {
    entry.semanticReview.close();
    entry.inflight?.abort.abort();
    for (const inflight of entry.wsInflight.values()) inflight.abort.abort();
    entry.wsInflight.clear();
    for (const lock of entry.wsLocks.values()) lock.release();
    entry.wsLocks.clear();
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

  private readonly activityAt = new Map<string, number>();

  private async publishFileActivity(projectId: number, filePath: string): Promise<void> {
    try {
      const dataBus = this.deps.dataBus;
      if (!this.isEnabled() || !dataBus?.hasSubscribers()) return;
      const entry = this.entries.get(projectId);
      if (!entry) return;
      const project = this.deps.projects.getById(projectId);
      if (!project) return;
      const abs = path.isAbsolute(filePath) ? path.resolve(filePath) : path.resolve(project.path, filePath);
      const rel = path.relative(path.resolve(project.path), abs).split(path.sep).join('/');
      if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) return;
      const active = entry.store.activeSnapshot('baseline');
      if (!active) return;
      const present = entry.db
        .prepare("SELECT 1 AS ok FROM snapshot_files WHERE snapshot_id = ? AND file_path = ? AND file_status = 'present' LIMIT 1")
        .get(active.snapshot_id, rel);
      if (!present) return;
      const now = Date.now();
      const throttleKey = `${projectId}:${rel}`;
      if (now - (this.activityAt.get(throttleKey) ?? 0) < 250) return;
      if (this.activityAt.size > 1000) this.activityAt.clear();
      this.activityAt.set(throttleKey, now);
      const modules = (await entry.knowledge.listModules('approved')).items;
      const group = groupOfDependencyFile(rel, modules, 'module');
      dataBus.emit({
        key: 'architectureActivity',
        projectPath: project.path,
        payload: {
          projectId,
          filePath: rel,
          nodeId: group.id,
          nodeName: group.name,
          nodeKind: group.kind,
          at: new Date(now).toISOString(),
        },
      });
    } catch {
      /* best-effort activity highlight */
    }
  }

  private inflightOf(entry: ProjectEntry, workspaceId: string): InflightBuild | null {
    return workspaceId === 'baseline' ? entry.inflight : entry.wsInflight.get(workspaceId) ?? null;
  }

  private resolveWorkspace(project: ProjectRow, entry: ProjectEntry, ref: string | null | undefined): WorkspaceInfo {
    reconcileProjectWorkspaces(entry.db, project.id, project.path, this.deps.hooksDir);
    const resolved = resolveWorkspaceRow(entry.db, project.id, ref);
    if (!resolved) throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
    return resolved;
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
    const settings = this.settings();
    const promise = buildArchitectureSnapshot(entry.db, {
      projectId: project.id,
      projectRoot: workspaceRoot,
      workspaceId,
      settings,
      snapshotId,
      mode,
      signal: abort.signal,
      onProgress: (p) => {
        const now = Date.now();
        const stageChanged = p.stage !== progress.stage;
        progress.stage = p.stage; progress.processed = p.processed; progress.total = p.total;
        if (stageChanged || p.stage === 'publish' || now - progress.lastEmitAt >= 1000) {
          progress.lastEmitAt = now; this.emitInvalidate(project.path);
        }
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
        if (workspaceId === 'baseline') {
          if (entry.inflight?.snapshotId === snapshotId) entry.inflight = null;
        } else if (entry.wsInflight.get(workspaceId)?.snapshotId === snapshotId) {
          entry.wsInflight.delete(workspaceId);
        }
        lock.release();
        if (workspaceId === 'baseline' && entry.providerReloadPending && !this.closed) {
          entry.providerReloadPending = false;
          try { this.startBuild(project, entry, 'full'); } catch { /* retry on next request */ }
        }
      });
    void promise.catch(() => undefined);
    const inflight: InflightBuild = { snapshotId, abort, promise, progress };
    if (workspaceId === 'baseline') entry.inflight = inflight;
    else entry.wsInflight.set(workspaceId, inflight);
    this.emitInvalidate(project.path);
    return inflight;
  }

  private async isStale(
    project: ProjectRow,
    entry: ProjectEntry,
    active: SnapshotRow | null,
    workspaceId = 'baseline',
    workspaceRoot = project.path,
  ): Promise<boolean> {
    if (!active) return false;
    const settings = this.settings();
    const discovery = await discoverProviders(settings.providers);
    if (active.provider_set_hash !== providerSetHashOf(discovery.validated)) return true;
    if (active.config_hash !== architectureConfigHash(settings)) return true;
    const stamp = await gitStamp(workspaceRoot);
    const ws = entry.store.getWorkspace(workspaceId);
    if ((ws?.last_git_stamp ?? null) !== stamp) return true;
    if (ws?.last_checked_at) {
      const checked = Date.parse(ws.last_checked_at);
      if (Number.isFinite(checked) && Date.now() - checked > 30_000) return true;
    }
    return false;
  }

  private async lazyMaybe(
    project: ProjectRow,
    entry: ProjectEntry,
    workspaceId = 'baseline',
    workspaceRoot = project.path,
  ): Promise<void> {
    if (this.inflightOf(entry, workspaceId)) return;
    const active = entry.store.activeSnapshot(workspaceId);
    if (!active || (await this.isStale(project, entry, active, workspaceId, workspaceRoot))) {
      try {
        this.startBuild(project, entry, 'incremental', workspaceId, workspaceRoot);
      } catch {
        /* another process holds the project lock; leave status as-is */
      }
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
    return snapshot;
  }

  async symbols(
    projectId: number,
    raw: Record<string, string | null>,
  ): Promise<Record<string, unknown>> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    await this.lazyMaybe(project, entry, info.workspaceId, this.workspaceRoot(project, info));
    const query = raw.q?.trim() ?? '';
    if (!query) throw new ArchitectureError('invalid-input', 400, 'q is required');
    const active = entry.store.activeSnapshot(info.workspaceId);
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
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    await this.lazyMaybe(project, entry, info.workspaceId, this.workspaceRoot(project, info));
    const active = entry.store.activeSnapshot(info.workspaceId);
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
      scope:
        body.scope && typeof body.scope === 'object'
          ? (body.scope as CheckRequest['scope'])
          : undefined,
    };
    return runArchitectureCheck(entry.knowledge, entry.db, projectId, root, active.snapshot_id, req);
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
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    const workspaceId = info.workspaceId;
    const active = entry.store.activeSnapshot(workspaceId);
    const modules = (await entry.knowledge.listModules('approved')).items;
    return buildComposition(entry.db, active?.snapshot_id ?? null, project.name, modules, { workspaceId, area, color, depth, limit });
  }

  async dependencies(projectId: number, raw: Record<string, string | null>): Promise<DependenciesResponse> {
    const { project, entry } = await this.openEntry(projectId);
    const info = this.resolveWorkspace(project, entry, raw.workspaceId);
    const workspaceId = info.workspaceId;
    const groupBy = raw.groupBy === 'module' ? 'module' : 'package';
    if (raw.groupBy && raw.groupBy !== 'module' && raw.groupBy !== 'package') {
      throw new ArchitectureError('invalid-input', 400, 'groupBy must be module or package');
    }
    const direction = raw.direction === 'in' || raw.direction === 'out' ? raw.direction : 'both';
    const depth = raw.depth === null || raw.depth === undefined ? 1 : Number(raw.depth);
    if (!Number.isInteger(depth) || depth <= 0) throw new ArchitectureError('invalid-input', 400, 'depth must be a positive integer');
    const active = entry.store.activeSnapshot(workspaceId);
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
    await this.lazyMaybe(project, entry, workspaceId, this.workspaceRoot(project, info));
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
      await this.lazyMaybe(project, entry, workspaceId, root);
      snapshot = entry.store.activeSnapshot(workspaceId);
    }
    const input: StaticImpactInput = { ...(body as StaticImpactInput), workspaceId };
    return buildStaticImpact({
      db: entry.db,
      knowledge: entry.knowledge,
      snapshot,
      projectId,
      projectRoot: root,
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

  private onProviderCodeChanged(): void {
    if (this.closed || !this.isEnabled()) return;
    resetDiscoveryCache();
    for (const entry of this.entries.values()) {
      if (this.inflightOf(entry, 'baseline')) {
        entry.providerReloadPending = true;
        continue;
      }
      const project = this.deps.projects.getById(entry.projectId);
      if (!project) continue;
      try { this.startBuild(project, entry, 'full'); } catch { /* retry on next change */ }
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
        reconcileProjectWorkspaces(entry.db, project.id, project.path, this.deps.hooksDir);
        const cutoff = new Date(Date.now() - 30 * 24 * 3600_000).toISOString();
        entry.db.prepare('DELETE FROM semantic_review_jobs WHERE project_id = ? AND created_at < ?').run(project.id, cutoff);
        entry.db.prepare(`DELETE FROM semantic_review_jobs WHERE project_id = ? AND job_id NOT IN (SELECT job_id FROM semantic_review_jobs WHERE project_id = ? ORDER BY created_at DESC LIMIT 200)`).run(project.id, project.id);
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
    this.providerWatch.close();
    this.unsubscribeHookBus?.();
    this.unsubscribeHookBus = null;
    for (const entry of [...this.entries.values()]) this.closeEntry(entry);
  }
}

export type { PipelineResult };
