import { existsSync, statSync } from 'node:fs';
import type { ProjectRow } from '../../../repositories/projects.js';
import type { ProjectEntry } from '../service.js';
import type { SnapshotRow, SnapshotStats } from '../persistence/snapshot-store.js';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { clampLimit, MAX_INDEX_FILES, MAX_INDEX_FILE_BYTES } from '../limits.js';
import { architectureLocationWarnings } from '../paths.js';
import {
  listSnapshotEdges,
  listSnapshotFiles,
  listSnapshotSymbols,
  snapshotCounts,
  snapshotSummary,
} from '../persistence/query.js';
import { discoverProviders, projectProviderCoverage, providerInstallPrefixDisplay } from '../providers/discovery.js';
import type { FreshnessReport } from './freshness.js';
import { RECOMMENDED_PROVIDER_PACKAGE, type ManagedExternalTool, type ProviderDiagnostic } from '@weavecode/core';
import { scanProjectFiles } from '../baseline/scan-files.js';
import { languageOf } from '../index/discover.js';
import { providerInstallMode } from '../providers/installer.js';
import { missingBuildMetadata } from '../providers/manifest.js';
import { installManagedTool, managedToolPlatformKey, resolveManagedToolBin, uninstallManagedTool } from '../providers/managed-tools.js';
import { readProviderLeases } from '../providers/lease-ledger.js';
import type { WorkspaceInfo } from '../workspaces/registry.js';
import { healthMetrics } from '../workspaces/compare.js';
import { runArchitectureCheck } from '../rules/engine.js';
import { buildGraphBootstrap, buildGraphExpand, buildGraphPatch, type GraphBootstrapResponse, type GraphExpandResponse, type GraphPatchResponse } from '../graph-query.js';
import { ArchitectureError } from '../service-errors.js';
import type { ArchitectureQueryJob, OverviewWorkerResult } from './query-worker.js';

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

function providerCoverage(discovery: { coverage: Parameters<typeof projectProviderCoverage>[0] }, languages: readonly string[] = []): unknown[] {
  return projectProviderCoverage(discovery.coverage, languages);
}

function overviewProviders(providers: readonly ProviderDiagnostic[]): Array<Record<string, unknown>> {
  return providers.map((p) => ({
    id: p.id,
    packageName: p.packageName,
    version: p.version,
    source: p.source,
    status: p.status,
    reasons: p.reasons,
    languages: p.languages,
    extensions: p.extensions,
    analysisLevel: p.analysisLevel,
    ...(p.lastError !== undefined ? { lastError: p.lastError } : {}),
    ...(p.shadowed !== undefined ? { shadowed: p.shadowed } : {}),
  }));
}

function snapshotProjectLanguages(db: ProjectEntry['db'], snapshotId: string | null | undefined): string[] {
  if (!snapshotId) return [];
  try {
    const rows = db
      .prepare(
        "SELECT DISTINCT language FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' AND language IS NOT NULL",
      )
      .all(snapshotId) as Array<{ language: string | null }>;
    return rows.map((row) => row.language).filter((lang): lang is string => Boolean(lang));
  } catch {
    return [];
  }
}

async function detectProjectLanguages(root: string): Promise<string[]> {
  const scan = await scanProjectFiles(root).catch(() => ({ files: [] as string[] }));
  const languages = new Set<string>();
  for (const file of scan.files) {
    const language = languageOf(file);
    if (language) languages.add(language.toLowerCase());
  }
  return [...languages];
}

function recommendedProviderOptions(): Array<{ package: string; languages: string[] }> {
  const byPackage = new Map<string, string[]>();
  for (const [language, pkg] of Object.entries(RECOMMENDED_PROVIDER_PACKAGE)) {
    const list = byPackage.get(pkg) ?? [];
    list.push(language);
    byPackage.set(pkg, list);
  }
  return [...byPackage.entries()]
    .map(([pkg, languages]) => ({ package: pkg, languages: languages.sort() }))
    .sort((a, b) => a.package.localeCompare(b.package));
}

export interface IndexProgressView {
  stage: string;
  processed: number;
  total: number;
  percent: number | null;
  etaSeconds: number | null;
}

function progressView(
  progress: { stage: string; processed: number; total: number; startedAt: number },
  now = Date.now(),
): IndexProgressView {
  const total = Math.max(0, Number(progress.total) || 0);
  const processed = Math.max(0, Math.min(total || Number(progress.processed) || 0, Number(progress.processed) || 0));
  const percent =
    progress.stage === 'publish'
      ? 100
      : total > 0
        ? Math.max(0, Math.min(100, Math.floor((processed / total) * 100)))
        : null;
  const elapsed = Math.max(0, now - progress.startedAt);
  const etaSeconds =
    progress.stage === 'parse' && total > 0 && processed > 0 && processed < total && elapsed >= 1500
      ? Math.max(1, Math.ceil(((elapsed / processed) * (total - processed)) / 1000))
      : null;
  return { stage: progress.stage, processed, total, percent, etaSeconds };
}

export interface QueryOpsContext {
  openEntry(projectId: number): Promise<{ project: ProjectRow; entry: ProjectEntry }>;
  resolveWorkspace(project: ProjectRow, entry: ProjectEntry, ref: string | null | undefined): WorkspaceInfo;
  workspaceRoot(project: ProjectRow, info: WorkspaceInfo): string;
  inflightOf(entry: ProjectEntry, workspaceId: string): { snapshotId: string; progress: { stage: string; processed: number; total: number; startedAt: number; lastEmitAt: number } } | null;
  isStale(
    project: ProjectRow,
    entry: ProjectEntry,
    active: SnapshotRow | null,
    workspaceId: string,
    workspaceRoot: string,
  ): Promise<boolean>;
  freshnessOf?(
    project: ProjectRow,
    entry: ProjectEntry,
    active: SnapshotRow | null,
    workspaceId: string,
    workspaceRoot: string,
  ): Promise<FreshnessReport>;
  requireSnapshot(projectId: number, snapshotId: string, entry: ProjectEntry): SnapshotRow;
  settings(): ArchitectureSettings;
  runQuery<T>(job: ArchitectureQueryJob): Promise<T | null>;
}

export class QueryOps {
  constructor(private readonly ctx: QueryOpsContext) {}

  async listSnapshots(projectId: number, limitRaw: string | null): Promise<Record<string, unknown>> {
    const { entry } = await this.ctx.openEntry(projectId);
    const limit = clampLimit(limitRaw, 50, 200);
    return {
      snapshots: entry.store.listSnapshots('baseline', limit).map((row) => snapshotSummary(row)),
    };
  }

  async getSnapshot(projectId: number, snapshotId: string): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const snapshot = this.ctx.requireSnapshot(projectId, snapshotId, entry);
    const counts = await this.ctx.runQuery<ReturnType<typeof snapshotCounts>>({
      kind: 'snapshot-counts',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: snapshot.snapshot_id,
    });
    return {
      snapshot: snapshotSummary(snapshot),
      counts: counts ?? snapshotCounts(entry.db, snapshot.snapshot_id),
    };
  }

  async snapshotFiles(projectId: number, snapshotId: string, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const snapshot = this.ctx.requireSnapshot(projectId, snapshotId, entry);
    const opts = {
      status: raw.status ?? undefined,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    };
    const remote = await this.ctx.runQuery<{ items: Record<string, unknown>[]; nextCursor: string | null }>({
      kind: 'snapshot-files',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: snapshot.snapshot_id,
      opts,
    });
    return remote ?? listSnapshotFiles(entry.db, snapshot.snapshot_id, opts);
  }

  async snapshotSymbols(projectId: number, snapshotId: string, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const snapshot = this.ctx.requireSnapshot(projectId, snapshotId, entry);
    const opts = {
      file: raw.file ?? undefined,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    };
    const remote = await this.ctx.runQuery<{ items: Record<string, unknown>[]; nextCursor: string | null }>({
      kind: 'snapshot-symbols',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: snapshot.snapshot_id,
      opts,
    });
    return remote ?? listSnapshotSymbols(entry.db, snapshot.snapshot_id, opts);
  }

  async snapshotEdges(projectId: number, snapshotId: string, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const snapshot = this.ctx.requireSnapshot(projectId, snapshotId, entry);
    const opts = {
      from: raw.from ?? undefined,
      to: raw.to ?? undefined,
      relation: raw.relation ?? undefined,
      resolutionStatus: raw.resolutionStatus ?? undefined,
      limit: clampLimit(raw.limit),
      cursor: raw.cursor ?? null,
    };
    const remote = await this.ctx.runQuery<{ items: Record<string, unknown>[]; nextCursor: string | null }>({
      kind: 'snapshot-edges',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: snapshot.snapshot_id,
      opts,
    });
    return remote ?? listSnapshotEdges(entry.db, snapshot.snapshot_id, opts);
  }

  async graphBootstrap(projectId: number, raw: Record<string, string | null>): Promise<GraphBootstrapResponse> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, raw.workspaceId);
    let depth: number | undefined;
    if (raw.depth !== null && raw.depth !== undefined && raw.depth !== '') {
      depth = Number(raw.depth);
      if (!Number.isInteger(depth) || depth <= 0 || depth > 10) {
        throw new ArchitectureError('invalid-input', 400, 'depth must be an integer between 1 and 10');
      }
    }
    const limit = raw.limit === null || raw.limit === undefined ? (depth ? 2000 : 200) : Number(raw.limit);
    if (!Number.isInteger(limit) || limit <= 0) throw new ArchitectureError('invalid-input', 400, 'limit must be a positive integer');
    const active = entry.store.activeSnapshot(info.workspaceId);
    const modules = (await entry.knowledge.listModules('approved')).items;
    const opts = {
      workspaceId: info.workspaceId,
      relations: raw.relations ?? undefined,
      limit,
      cursor: raw.cursor ?? null,
      includeExternal: raw.includeExternal !== '0' && raw.includeExternal !== 'false',
      ...(depth !== undefined ? { depth } : {}),
      projectName: project.name,
    };
    const remote = await this.ctx.runQuery<GraphBootstrapResponse>({
      kind: 'graph-bootstrap',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: active?.snapshot_id ?? null,
      modules,
      opts,
    });
    const result = remote ?? buildGraphBootstrap(entry.db, active?.snapshot_id ?? null, modules, opts);
    if (active && result.snapshotId === active.snapshot_id) {
      result.snapshotId = active.public_snapshot_id ?? active.snapshot_id;
    }
    return result;
  }

  async graphExpand(projectId: number, raw: Record<string, string | null>): Promise<GraphExpandResponse> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, raw.workspaceId);
    const nodeId = raw.nodeId?.trim();
    if (!nodeId) throw new ArchitectureError('invalid-input', 400, 'nodeId is required');
    const rawDirection = raw.direction === null || raw.direction === undefined ? 'both' : raw.direction;
    if (rawDirection !== 'in' && rawDirection !== 'out' && rawDirection !== 'both') {
      throw new ArchitectureError('invalid-input', 400, 'direction must be in, out, or both');
    }
    const direction: 'in' | 'out' | 'both' = rawDirection;
    const limit = raw.limit === null || raw.limit === undefined ? 100 : Number(raw.limit);
    if (!Number.isInteger(limit) || limit <= 0) throw new ArchitectureError('invalid-input', 400, 'limit must be a positive integer');
    const active = entry.store.activeSnapshot(info.workspaceId);
    const modules = (await entry.knowledge.listModules('approved')).items;
    const opts = {
      workspaceId: info.workspaceId,
      nodeId,
      direction,
      relations: raw.relations ?? undefined,
      limit,
      cursor: raw.cursor ?? null,
      includeExternal: raw.includeExternal !== '0' && raw.includeExternal !== 'false',
    };
    const remote = await this.ctx.runQuery<GraphExpandResponse>({
      kind: 'graph-expand',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: active?.snapshot_id ?? null,
      modules,
      opts,
    });
    const result = remote ?? buildGraphExpand(entry.db, active?.snapshot_id ?? null, modules, opts);
    if (active && result.snapshotId === active.snapshot_id) {
      result.snapshotId = active.public_snapshot_id ?? active.snapshot_id;
    }
    return result;
  }

  async graphPatch(projectId: number, raw: Record<string, string | null>): Promise<GraphPatchResponse> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, raw.workspaceId);
    const baseProjectionId = raw.baseProjectionId?.trim();
    if (!baseProjectionId) throw new ArchitectureError('invalid-input', 400, 'baseProjectionId is required');
    const active = entry.store.activeSnapshot(info.workspaceId);
    const modules = (await entry.knowledge.listModules('approved')).items;
    const opts = {
      workspaceId: info.workspaceId,
      baseProjectionId,
      relations: raw.relations ?? undefined,
      includeExternal: raw.includeExternal !== '0' && raw.includeExternal !== 'false',
    };
    const remote = await this.ctx.runQuery<GraphPatchResponse>({
      kind: 'graph-patch',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: active?.snapshot_id ?? null,
      modules,
      opts,
    });
    if (remote) return remote;
    return buildGraphPatch(entry.db, active?.snapshot_id ?? null, modules, opts);
  }

  async status(projectId: number, opts: { workspaceId?: string; lazy?: boolean } = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, opts.workspaceId);
    const workspaceId = info.workspaceId;
    const root = this.ctx.workspaceRoot(project, info);
    const active = entry.store.activeSnapshot(workspaceId);
    const inflight = this.ctx.inflightOf(entry, workspaceId);
    const building = inflight ? null : entry.store.buildingSnapshot(workspaceId);
    const latest = entry.store.listSnapshots(workspaceId, 1)[0] ?? null;
    const freshness = this.ctx.freshnessOf
      ? await this.ctx.freshnessOf(project, entry, active, workspaceId, root)
      : null;
    const stale = freshness ? freshness.stale : await this.ctx.isStale(project, entry, active, workspaceId, root);
    const ws = entry.store.getWorkspace(workspaceId);
    const baseRow = active ?? building ?? latest;
    const stats = parseStats(active);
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
    const discovery = await discoverProviders(this.ctx.settings().providers);
    const cacheSnapshotId = active?.snapshot_id ?? latest?.storage_snapshot_id ?? latest?.snapshot_id ?? null;
    const remoteStatus = await this.ctx.runQuery<{ analysisCacheBytes: number; languages: string[] }>({
      kind: 'status-cache',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: cacheSnapshotId,
    });
    const analysisCacheBytes = remoteStatus?.analysisCacheBytes ?? entry.cache.totalBytes();
    const projectLanguages =
      remoteStatus?.languages ?? snapshotProjectLanguages(entry.db, cacheSnapshotId);
    return {
      projectId,
      workspaceId,
      schemaVersion: 1,
      index: {
        state,
        stage: inflight?.progress.stage ?? (building ? 'discover' : null),
        progress: inflight ? progressView(inflight.progress) : null,
        activeSnapshotId: active ? (active.public_snapshot_id ?? active.snapshot_id) : null,
        buildingSnapshotId: inflight?.snapshotId ?? building?.snapshot_id ?? null,
        status: active?.status ?? building?.status ?? latest?.status ?? null,
        stale,
        ...(freshness ? { freshness } : {}),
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
        path: entry.paths.location === 'project' ? '.weave/architecture/cache' : `<cache>/architecture/${projectId}`,
        dbBytes,
        analysisCacheBytes,
        analysisCacheMaxBytes: this.ctx.settings().cache.analysisMaxBytes,
      },
      providerCoverage: providerCoverage(discovery, projectLanguages),
      warnings,
    };
  }

  async overview(projectId: number, opts: { workspaceId?: string; lazy?: boolean } = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, opts.workspaceId);
    const workspaceId = info.workspaceId;
    const root = this.ctx.workspaceRoot(project, info);
    const active = entry.store.activeSnapshot(workspaceId);
    const inflight = this.ctx.inflightOf(entry, workspaceId);
    const freshness = this.ctx.freshnessOf
      ? await this.ctx.freshnessOf(project, entry, active, workspaceId, root)
      : null;
    const stale = freshness ? freshness.stale : await this.ctx.isStale(project, entry, active, workspaceId, root);
    const warnings = architectureLocationWarnings(project.path, entry.paths);
    const discovery = await discoverProviders(this.ctx.settings().providers);
    const detectedLanguages = active ? [] : await detectProjectLanguages(root);
    const approvedModules = (await entry.knowledge.listModules('approved')).items;
    const approvedRules = (await entry.knowledge.listRules({ status: 'approved' })).items;
    const approvedContracts = (await entry.knowledge.listContracts('approved')).items;
    const pendingProposals = entry.knowledge.listProposals({ decision: 'pending' }).items.length;
    let counts: ReturnType<typeof snapshotCounts> | null = null;
    let languages: Array<{ language: string; files: number }> = [];
    let metrics: ReturnType<typeof healthMetrics> | null = null;
    let ruleViolationCount: number | null = null;
    let criticalViolations: number | null = null;
    const evaluatedRules = active !== null && approvedRules.length > 0;
    if (active) {
      const remote = await this.ctx.runQuery<OverviewWorkerResult>({
        kind: 'overview',
        dbPath: entry.dbPath,
        projectId,
        projectRoot: project.path,
        workspaceId,
        active,
        modules: approvedModules,
        rules: approvedRules,
        contracts: approvedContracts,
        thresholds: this.ctx.settings().healthThresholds,
      });
      if (remote) {
        counts = remote.counts;
        languages = remote.languages;
        metrics = remote.metrics;
        ruleViolationCount = remote.ruleViolationCount;
        criticalViolations = remote.criticalViolations;
      } else {
        counts = snapshotCounts(entry.db, active.snapshot_id);
        languages = (
          entry.db
            .prepare(
              "SELECT COALESCE(language, 'other') AS language, COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' GROUP BY COALESCE(language, 'other') ORDER BY language",
            )
            .all(active.snapshot_id) as { language: string; n: number }[]
        ).map((r) => ({ language: r.language, files: Number(r.n) }));
        const check =
          approvedRules.length > 0
            ? await runArchitectureCheck(entry.knowledge, entry.db, projectId, project.path, active.snapshot_id, {
                workspaceId,
                includeObservations: false,
              })
            : null;
        metrics = healthMetrics(
          entry.db,
          active.snapshot_id,
          { modules: approvedModules, rules: approvedRules, contracts: approvedContracts },
          project.path,
          { ruleCheck: check, workspaceId, thresholds: this.ctx.settings().healthThresholds },
        );
        ruleViolationCount = check?.violations.length ?? 0;
        criticalViolations = check ? check.violations.filter((v) => v.severity === 'critical').length : 0;
      }
    } else {
      metrics = healthMetrics(
        entry.db,
        null,
        { modules: approvedModules, rules: approvedRules, contracts: approvedContracts },
        project.path,
        { workspaceId, thresholds: this.ctx.settings().healthThresholds },
      );
    }
    const resolvedMetrics = metrics ?? [];
    const metricValue = (id: string): number | null => {
      const metric = resolvedMetrics.find((item) => item.id === id);
      return typeof metric?.value === 'number' ? metric.value : null;
    };
    const forbiddenCount = metricValue('forbidden-dependency');
    const contractCount = metricValue('contract-violation');
    const violationsBase = forbiddenCount === null && contractCount === null ? null : (forbiddenCount ?? 0) + (contractCount ?? 0);
    const violationCount = active ? (ruleViolationCount ?? 0) + (violationsBase ?? 0) : null;
    const staleKnowledge = metricValue('knowledge-staleness');
    return {
      projectId,
      workspaceId,
      indexed: active !== null,
      state: inflight ? 'indexing' : active ? (active.status === 'partial' ? 'partial' : 'ready') : 'empty',
      progress: inflight ? progressView(inflight.progress) : null,
      baseline: active
        ? {
            snapshotId: active.public_snapshot_id ?? active.snapshot_id,
            status: active.status,
            createdAt: active.created_at,
            completedAt: active.completed_at,
            headCommit: active.head_commit,
            manifestHash: active.manifest_hash,
            stale,
            ...(freshness ? { freshness } : {}),
          }
        : null,
      counts: {
        files: counts?.files ?? 0,
        packages: counts?.packages ?? 0,
        symbols: counts?.symbols ?? 0,
        edges: counts?.edges ?? 0,
        unresolvedEdges: counts?.unresolvedEdges ?? 0,
        parseFailures: counts?.parseFailures ?? 0,
        modules: approvedModules.length,
        rules: approvedRules.length,
        proposals: pendingProposals,
      },
      coverage: providerCoverage(
        discovery,
        active ? languages.map((item) => item.language) : detectedLanguages,
      ),
      languages,
      providers: overviewProviders(discovery.providers),
      health: {
        cycleCount: metricValue('circular-dependency'),
        violationCount,
        criticalViolations,
        pendingProposals,
        approvedModules: approvedModules.length,
        approvedRules: approvedRules.length,
        staleKnowledge: staleKnowledge ?? 0,
      },
      rulesEvaluatedAt: evaluatedRules ? new Date().toISOString() : null,
      warnings,
    };
  }

  async providers(projectId: number, opts: { force?: boolean } = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const discovery = await discoverProviders(this.ctx.settings().providers, { force: opts.force });
    const leases = readProviderLeases();
    const validatedById = new Map(discovery.validated.map((item) => [item.manifest.id, item]));
    const providers = discovery.providers.map((p) => {
      const validated = validatedById.get(p.id);
      const missingMetadata = validated ? missingBuildMetadata(validated.manifest, project.path) : [];
      if (missingMetadata.length === 0) {
        return {
          ...p,
          activeLeaseCount: leases.filter((lease) => lease.providerId === p.id).length,
        };
      }
      const reasons = [...p.reasons];
      for (const item of missingMetadata) {
        if (!reasons.some((reason) => reason.code === item.reason.code)) reasons.push(item.reason);
      }
      return {
        ...p,
        reasons,
        status: p.status === 'available' ? 'degraded' : p.status,
        activeLeaseCount: leases.filter((lease) => lease.providerId === p.id).length,
      };
    });
    const languages = [
      ...new Set([
        ...snapshotProjectLanguages(entry.db, entry.store.activeSnapshot('baseline')?.snapshot_id),
        ...(await detectProjectLanguages(project.path)),
      ]),
    ];
    return {
      installDir: providerInstallPrefixDisplay(),
      installPrefix: providerInstallPrefixDisplay(),
      installMode: providerInstallMode(),
      discovery: { scannedAt: discovery.scannedAt, durationMs: discovery.durationMs, sources: discovery.sources },
      providers,
      coverage: providerCoverage(discovery, languages),
      recommended: recommendedProviderOptions(),
    };
  }

  async providersRescan(projectId: number): Promise<Record<string, unknown>> {
    return this.providers(projectId, { force: true });
  }

  async installProviderTool(
    projectId: number,
    input: { bin: string; providerId?: string; archivePath?: string; allowDownload?: boolean },
  ): Promise<Record<string, unknown>> {
    if (!input.archivePath && !input.allowDownload) {
      throw new ArchitectureError('invalid-input', 400, 'installation requires archivePath or explicit allowDownload');
    }
    const discovery = await discoverProviders(this.ctx.settings().providers, { force: true });
    const candidates = discovery.validated.filter((provider) => {
      if (input.providerId && provider.manifest.id !== input.providerId) return false;
      return Boolean(
        provider.manifest.requires?.externalBins?.some((entry) => entry.bin === input.bin && entry.managed),
      );
    });
    if (candidates.length === 0) {
      throw new ArchitectureError('invalid-input', 400, `no managed tool declaration found for ${input.bin}`);
    }
    if (candidates.length > 1) {
      throw new ArchitectureError('invalid-input', 400, 'providerId is required when multiple providers declare this tool');
    }
    const provider = candidates[0]!;
    const declaration = provider.manifest.requires!.externalBins!.find((entry) => entry.bin === input.bin);
    const managed = declaration?.managed as ManagedExternalTool | undefined;
    if (!managed) throw new ArchitectureError('invalid-input', 400, `no managed tool declaration found for ${input.bin}`);
    try {
      const result = await installManagedTool({
        bin: input.bin,
        managed,
        archivePath: input.archivePath,
        allowDownload: input.allowDownload === true,
      });
      const providers = await this.providersRescan(projectId);
      return { ...providers, installedTool: result, providerId: provider.manifest.id };
    } catch (err) {
      throw new ArchitectureError('install-failed', 400, err instanceof Error ? err.message : String(err));
    }
  }

  async uninstallProviderTool(
    projectId: number,
    input: { bin: string; providerId?: string },
  ): Promise<Record<string, unknown>> {
    const discovery = await discoverProviders(this.ctx.settings().providers, { force: true });
    const candidates = discovery.validated.filter((provider) => {
      if (input.providerId && provider.manifest.id !== input.providerId) return false;
      return Boolean(
        provider.manifest.requires?.externalBins?.some((entry) => entry.bin === input.bin && entry.managed),
      );
    });
    if (candidates.length === 0) {
      throw new ArchitectureError('invalid-input', 400, `no managed tool declaration found for ${input.bin}`);
    }
    if (candidates.length > 1) {
      throw new ArchitectureError('invalid-input', 400, 'providerId is required when multiple providers declare this tool');
    }
    const provider = candidates[0]!;
    const removed = await uninstallManagedTool(input.bin);
    if (!removed) throw new ArchitectureError('invalid-input', 400, `managed tool is not installed: ${input.bin}`);
    const providers = await this.providersRescan(projectId);
    return { ...providers, uninstalledTool: input.bin, providerId: provider.manifest.id };
  }

  async managedToolStatus(providerId: string, bin: string): Promise<{ installed: boolean; binPath?: string; platform: string }> {
    const discovery = await discoverProviders(this.ctx.settings().providers);
    const provider = discovery.validated.find((item) => item.manifest.id === providerId);
    const managed = provider?.manifest.requires?.externalBins?.find((entry) => entry.bin === bin)?.managed;
    const platform = managedToolPlatformKey();
    const binPath = managed ? resolveManagedToolBin(bin, { version: managed.version, platform }) : null;
    return { installed: Boolean(binPath), ...(binPath ? { binPath } : {}), platform };
  }

  async architectureCoverage(projectId: number): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const active = entry.store.activeSnapshot('baseline');
    const discovery = await discoverProviders(this.ctx.settings().providers);
    if (!active) {
      return {
        byLevel: [],
        missingReasons: [],
        providerVersions: discovery.providers.map((p) => ({ id: p.id, version: p.version, status: p.status })),
        languages: [],
      };
    }
    const missingReasons = parseReasons(active);
    const providerVersions = discovery.providers.map((p) => ({ id: p.id, version: p.version, status: p.status }));
    const remote = await this.ctx.runQuery<{
      byLevel: Array<{ level: string; count: number }>;
      languages: Array<{ language: string; files: number }>;
    }>({
      kind: 'coverage',
      dbPath: entry.dbPath,
      projectId,
      projectRoot: project.path,
      snapshotId: active.snapshot_id,
    });
    if (remote) return { ...remote, missingReasons, providerVersions };
    const byLevel = (
      entry.db
        .prepare('SELECT COALESCE(analysis_level, ?) AS level, COUNT(*) AS n FROM evidence WHERE snapshot_id = ? GROUP BY level ORDER BY level')
        .all('unknown', active.snapshot_id) as Array<{ level: string; n: number }>
    ).map((r) => ({ level: r.level, count: Number(r.n) }));
    const languages = (
      entry.db
        .prepare("SELECT COALESCE(language, 'other') AS language, COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present' GROUP BY COALESCE(language, 'other') ORDER BY language")
        .all(active.snapshot_id) as Array<{ language: string; n: number }>
    ).map((r) => ({ language: r.language, files: Number(r.n) }));
    return { byLevel, missingReasons, providerVersions, languages };
  }
}
