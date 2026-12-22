import type { DatabaseSync } from 'node:sqlite';
import path from 'node:path';
import { readFile } from 'node:fs/promises';
import { randomUUID } from 'node:crypto';
import type { ProjectRow } from '../../../repositories/projects.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import type { ProjectEntry } from '../service.js';
import { ArchitectureError } from '../service-errors.js';
import type { ArchitectureSettings } from '../../settings/schema.js';
import { snapshotCounts } from '../persistence/query.js';
import { compareSnapshots, healthMetrics, mergePreviewSnapshots } from './compare.js';
import { listWorkspaceInfos, reconcileProjectWorkspaces, resolveWorkspaceRow, type WorkspaceInfo } from './registry.js';
import { buildArchitectureMap } from '../health/map.js';
import { auditHealthMetrics, auditOutcomes, recordAuditCheck, type AuditCheckMeta } from '../audit/outcomes.js';
import type { CheckResponse } from '../rules/engine.js';
import { resolveProviderRuntime, type ProviderFileInput } from '../providers/runtime.js';
import { languageOf, sha256Hex } from '../index/discover.js';

export interface WorkspaceOpsContext {
  openEntry(projectId: number): Promise<{ project: ProjectRow; entry: ProjectEntry }>;
  resolveWorkspace(project: ProjectRow, entry: ProjectEntry, ref: string | null | undefined): WorkspaceInfo;
  workspaceRoot(project: ProjectRow, info: WorkspaceInfo): string;
  lazyMaybe(project: ProjectRow, entry: ProjectEntry, workspaceId: string, workspaceRoot: string): Promise<void>;
  requireSnapshot(projectId: number, snapshotId: string, entry: ProjectEntry): SnapshotRow;
  settings(): ArchitectureSettings;
  emitInvalidate(projectPath: string): void;
  hooksDir?: string;
}

export class WorkspaceOps {
  constructor(private readonly ctx: WorkspaceOpsContext) {}

  private async snapshotRef(
    project: ProjectRow,
    entry: ProjectEntry,
    ref: { workspaceId?: string; snapshotId?: string } | undefined,
    fallbackWorkspace = 'baseline',
  ): Promise<{ workspaceId: string; kind: 'baseline' | 'session-worktree'; snapshot: SnapshotRow; root: string }> {
    if (ref?.snapshotId) {
      const snapshot = this.ctx.requireSnapshot(project.id, ref.snapshotId, entry);
      const info = ref.workspaceId
        ? this.ctx.resolveWorkspace(project, entry, ref.workspaceId)
        : resolveWorkspaceRow(entry.db, project.id, snapshot.workspace_id);
      if (!info) throw new ArchitectureError('workspace-not-in-project', 404, 'Workspace not found in project');
      return { workspaceId: info.workspaceId, kind: info.kind, snapshot, root: this.ctx.workspaceRoot(project, info) };
    }
    const info = this.ctx.resolveWorkspace(project, entry, ref?.workspaceId ?? fallbackWorkspace);
    const snapshot = entry.store.activeSnapshot(info.workspaceId);
    if (!snapshot) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    return { workspaceId: info.workspaceId, kind: info.kind, snapshot, root: this.ctx.workspaceRoot(project, info) };
  }

  private displayWorkspacePath(projectPath: string, info: WorkspaceInfo): string {
    if (info.kind === 'baseline') return '.';
    const rel = path.relative(projectPath, info.canonicalPath).split(path.sep).join('/');
    return rel && !rel.startsWith('..') ? rel : path.basename(info.canonicalPath);
  }

  async list(projectId: number, opts: { lazy?: boolean } = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const infos = listWorkspaceInfos(entry.db, projectId, project.path);
    if (opts.lazy !== false) {
      for (const info of infos) {
        await this.ctx.lazyMaybe(project, entry, info.workspaceId, this.ctx.workspaceRoot(project, info));
      }
    }
    const workspaces = infos.map((info) => {
      const active = entry.store.activeSnapshot(info.workspaceId);
      return {
        workspaceId: info.workspaceId,
        kind: info.kind,
        ...(info.sessionId ? { sessionId: info.sessionId } : {}),
        path: this.displayWorkspacePath(project.path, info),
        branch: info.branch,
        state: info.state,
        baseSnapshotId:
          info.kind === 'baseline' ? (active?.snapshot_id ?? null) : (entry.store.activeSnapshot('baseline')?.snapshot_id ?? null),
        activeSnapshotId: active?.snapshot_id ?? null,
        updatedAt: active?.completed_at ?? info.lastIndexedAt ?? info.createdAt,
      };
    });
    return { workspaces };
  }

  async detail(projectId: number, workspaceRef: string): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, workspaceRef);
    const snapshot = entry.store.activeSnapshot(info.workspaceId);
    const rows = snapshot
      ? (entry.db
          .prepare(
            `SELECT file_path, change_kind, old_path, old_blob_hash, new_blob_hash
             FROM workspace_changes WHERE snapshot_id = ? ORDER BY file_path ASC`,
          )
          .all(snapshot.snapshot_id) as Array<Record<string, unknown>>)
      : [];
    const changedFiles = rows.slice(0, 2000).map((r) => ({
      filePath: String(r.file_path),
      changeKind: String(r.change_kind) as 'added' | 'modified' | 'deleted' | 'renamed',
      ...(r.old_path ? { oldPath: String(r.old_path) } : {}),
      ...(r.old_blob_hash ? { oldBlobHash: String(r.old_blob_hash) } : {}),
      ...(r.new_blob_hash ? { newBlobHash: String(r.new_blob_hash) } : {}),
    }));
    const wsRow = entry.store.getWorkspace(info.workspaceId);
    const counts = snapshot ? snapshotCounts(entry.db, snapshot.snapshot_id) : { files: 0, symbols: 0, edges: 0 };
    return {
      workspace: {
        workspaceId: info.workspaceId,
        kind: info.kind,
        ...(info.sessionId ? { sessionId: info.sessionId } : {}),
        ...(info.adminName ? { adminName: info.adminName } : {}),
        path: this.displayWorkspacePath(project.path, info),
        branch: info.branch,
        state: info.state,
        baseCommit: wsRow?.last_git_stamp ? null : (snapshot?.base_commit ?? null),
        headCommit: snapshot?.head_commit ?? null,
        activeSnapshotId: snapshot?.snapshot_id ?? null,
        updatedAt: snapshot?.completed_at ?? info.lastIndexedAt ?? info.createdAt,
      },
      changedFiles,
      overlayStats: {
        filesChanged: rows.length,
        filesAdded: rows.filter((r) => r.change_kind === 'added').length,
        filesDeleted: rows.filter((r) => r.change_kind === 'deleted').length,
        symbols: counts.symbols,
        edges: counts.edges,
      },
      truncated: rows.length > 2000,
    };
  }

  async compare(projectId: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const aRef = body.a && typeof body.a === 'object' ? (body.a as { workspaceId?: string; snapshotId?: string }) : {};
    const bRef = body.b && typeof body.b === 'object' ? (body.b as { workspaceId?: string; snapshotId?: string }) : {};
    const a = await this.snapshotRef(project, entry, aRef, 'baseline');
    const b = await this.snapshotRef(project, entry, bRef, 'baseline');
    return compareSnapshots({
      db: entry.db,
      knowledge: entry.knowledge,
      projectId,
      projectRoot: project.path,
      a: { workspaceId: a.workspaceId, kind: a.kind, snapshot: a.snapshot },
      b: { workspaceId: b.workspaceId, kind: b.kind, snapshot: b.snapshot },
      includeRules: body.includeRules !== false,
      includeEvidence: body.includeEvidence === true,
    }) as unknown as Record<string, unknown>;
  }

  async mergePreview(projectId: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const targetRef = body.target && typeof body.target === 'object' ? (body.target as { workspaceId?: string; snapshotId?: string }) : {};
    const sourceRef = body.source && typeof body.source === 'object' ? (body.source as { workspaceId?: string; snapshotId?: string }) : {};
    const target = await this.snapshotRef(project, entry, targetRef, 'baseline');
    const source = await this.snapshotRef(project, entry, sourceRef, 'baseline');
    const result = await mergePreviewSnapshots({
      db: entry.db,
      knowledge: entry.knowledge,
      projectId,
      target: { workspaceId: target.workspaceId, snapshot: target.snapshot, root: target.root },
      source: { workspaceId: source.workspaceId, snapshot: source.snapshot, root: source.root },
    });
    return {
      target: { workspaceId: target.workspaceId, snapshotId: target.snapshot.snapshot_id },
      source: { workspaceId: source.workspaceId, snapshotId: source.snapshot.snapshot_id },
      ...result,
    };
  }

  async health(projectId: number, raw: Record<string, string | null> = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, raw.workspaceId);
    const active = entry.store.activeSnapshot(info.workspaceId);
    const modules = (await entry.knowledge.listModules('approved')).items;
    const rules = (await entry.knowledge.listRules({ status: 'approved' })).items;
    const contracts = (await entry.knowledge.listContracts('approved')).items;
    const metrics = healthMetrics(entry.db, active?.snapshot_id ?? null, { modules, rules, contracts }, project.path);
    const outcomes = await auditOutcomes(entry.db, entry.knowledge, projectId, info.workspaceId);
    return {
      projectId,
      snapshotId: active?.snapshot_id ?? null,
      computedAt: new Date().toISOString(),
      metrics: [...metrics, ...auditHealthMetrics(outcomes)],
    };
  }

  async recordAuditCheck(projectId: number, result: CheckResponse, meta: AuditCheckMeta = {}): Promise<{ checkId: string }> {
    const { entry } = await this.ctx.openEntry(projectId);
    return { checkId: recordAuditCheck(entry.db, projectId, result, meta) };
  }

  async auditOutcomes(projectId: number, raw: Record<string, string | null> = {}): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, raw.workspaceId);
    const limit = raw.limit ? Number(raw.limit) : 20;
    const recentLimit = Number.isInteger(limit) && limit > 0 ? Math.min(100, limit) : 20;
    const outcomes = await auditOutcomes(entry.db, entry.knowledge, projectId, info.workspaceId, recentLimit);
    return outcomes as unknown as Record<string, unknown>;
  }

  async map(projectId: number, raw: Record<string, string | null>): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const info = this.ctx.resolveWorkspace(project, entry, raw.workspaceId);
    await this.ctx.lazyMaybe(project, entry, info.workspaceId, this.ctx.workspaceRoot(project, info));
    const active = entry.store.activeSnapshot(info.workspaceId);
    const limit = raw.limit === null || raw.limit === undefined ? 200 : Number(raw.limit);
    if (!Number.isInteger(limit) || limit <= 0) throw new ArchitectureError('invalid-input', 400, 'limit must be a positive integer');
    const depth = raw.depth === null || raw.depth === undefined ? 2 : Number(raw.depth);
    if (!Number.isInteger(depth) || depth <= 0) throw new ArchitectureError('invalid-input', 400, 'depth must be a positive integer');
    const modules = (await entry.knowledge.listModules('approved')).items;
    return buildArchitectureMap(entry.db, active?.snapshot_id ?? null, modules, {
      workspaceId: info.workspaceId,
      relations: raw.relations ?? undefined,
      limit,
      depth,
    }) as unknown as Record<string, unknown>;
  }

  async ingestRuntimeEvidence(projectId: number, body: Record<string, unknown>): Promise<Record<string, unknown>> {
    const settings = this.ctx.settings().runtimeEvidence ?? { enabled: false, maxEntries: 1000 };
    if (!settings.enabled) throw new ArchitectureError('runtime-evidence-disabled', 409, 'Runtime evidence channel is disabled');
    if (body.authorized !== true) throw new ArchitectureError('runtime-evidence-unauthorized', 403, 'Explicit authorization is required');
    const { entry } = await this.ctx.openEntry(projectId);
    const active = entry.store.activeSnapshot('baseline');
    if (!active) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const entries = Array.isArray(body.entries) ? body.entries.slice(0, settings.maxEntries) : [];
    const insert = entry.db.prepare(
      `INSERT OR REPLACE INTO evidence
         (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level, provider_id,
          provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
       VALUES (?, ?, ?, ?, ?, 'runtime', 'runtime-evidence', 'runtime-evidence-report', '1', ?, 'resolved', ?, ?, ?)`,
    );
    const now = new Date().toISOString();
    let inserted = 0;
    for (const raw of entries) {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) continue;
      const item = raw as Record<string, unknown>;
      if (typeof item.subjectRef !== 'string' || !item.subjectRef) continue;
      const subjectRef = item.subjectRef.slice(0, 500);
      const predicate = typeof item.predicate === 'string' && item.predicate ? item.predicate.slice(0, 200) : 'runtime-observed';
      const objectRef = typeof item.objectRef === 'string' ? item.objectRef.slice(0, 500) : null;
      const location = typeof item.location === 'string' ? item.location.slice(0, 500) : null;
      const confidence =
        typeof item.confidence === 'number' && Number.isFinite(item.confidence)
          ? Math.max(0, Math.min(1, item.confidence))
          : 0.8;
      insert.run(active.snapshot_id, randomUUID(), subjectRef, predicate, objectRef, confidence, location, JSON.stringify({ runtimeEvidence: true }), now);
      inserted += 1;
    }
    this.ctx.emitInvalidate(entry.root);
    return { snapshotId: active.snapshot_id, inserted };
  }

  async probeProvider(projectId: number, rawFiles: string[]): Promise<Record<string, unknown>> {
    const { project, entry } = await this.ctx.openEntry(projectId);
    const active = entry.store.activeSnapshot('baseline');
    if (!active) throw new ArchitectureError('index-not-ready', 409, 'Architecture index is not ready');
    const files = rawFiles.map((f) => f.trim()).filter(Boolean);
    if (files.length === 0) throw new ArchitectureError('invalid-input', 400, 'at least one file is required');
    const rows = entry.db
      .prepare("SELECT file_path, blob_hash, language, size_bytes FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'")
      .all(active.snapshot_id) as Array<{ file_path: string; blob_hash: string; language: string | null; size_bytes: number }>;
    const rowMap = new Map(rows.map((r) => [r.file_path, r]));
    const allFiles = rows.map((r) => ({ path: r.file_path, blobHash: r.blob_hash, sizeBytes: Number(r.size_bytes) }));
    const runtime = await resolveProviderRuntime(project.path, 'baseline', this.ctx.settings().providers, { force: true });
    const results: Array<Record<string, unknown>> = [];
    const errors: Array<Record<string, unknown>> = [];
    try {
      for (const raw of files) {
        const abs = path.isAbsolute(raw) ? raw : path.resolve(project.path, raw);
        const rel = path.relative(project.path, abs).split(path.sep).join('/');
        if (!rel || rel.startsWith('../') || path.isAbsolute(rel)) {
          errors.push({ file: raw, error: 'path-outside-project' });
          continue;
        }
        const row = rowMap.get(rel);
        const language = row?.language ?? languageOf(rel);
        if (!language) {
          errors.push({ file: rel, error: 'unsupported-file' });
          continue;
        }
        const extension = path.posix.extname(rel).toLowerCase();
        const provider = runtime.activeProviderForLanguage(language, extension);
        if (!provider) {
          errors.push({ file: rel, error: 'provider-missing', language });
          continue;
        }
        let content: string;
        try {
          content = await readFile(abs, 'utf-8');
        } catch {
          errors.push({ file: rel, error: 'file-unreadable' });
          continue;
        }
        const input: ProviderFileInput = {
          file: rel,
          contentHash: sha256Hex(content),
          language,
          sizeBytes: Buffer.byteLength(content, 'utf8'),
        };
        const analyzed = await runtime.analyze(provider, [input], allFiles);
        const parsed = analyzed.results.get(rel);
        if (parsed) {
          results.push({
            file: rel,
            providerId: provider.manifest.id,
            providerVersion: provider.packageVersion,
            providerFingerprint: provider.entryFingerprint,
            analysisLevel: provider.manifest.analysisLevel,
            result: parsed,
          });
        } else {
          errors.push({
            file: rel,
            providerId: provider.manifest.id,
            error: analyzed.errors.get(rel) ?? 'provider-result-missing',
            degraded: analyzed.degraded,
          });
        }
      }
      return {
        projectId,
        snapshotId: active.snapshot_id,
        providers: runtime.discovery.providers.map((p) => ({
          id: p.id,
          version: p.version,
          status: p.status,
          source: p.source,
          reasons: p.reasons,
        })),
        results,
        errors,
      };
    } finally {
      await runtime.close().catch(() => undefined);
    }
  }

  async hookContextFor(projectId: number): Promise<string | null> {
    if (!this.ctx.settings().hookContext.enabled) return null;
    try {
      const { entry } = await this.ctx.openEntry(projectId);
      const modules = (await entry.knowledge.listModules('approved')).items;
      const rules = (await entry.knowledge.listRules({ status: 'approved' })).items;
      if (modules.length === 0 && rules.length === 0) return null;
      const lines: string[] = ['[wai] architecture context (approved knowledge only; unapproved proposals are not active)'];
      if (modules.length > 0) {
        lines.push(
          `modules: ${modules
            .slice(0, 20)
            .map((m) => `${m.id}${m.includedPaths.length ? ` [${m.includedPaths.slice(0, 3).join(', ')}]` : ''}`)
            .join('; ')}`,
        );
      }
      if (rules.length > 0) {
        lines.push(`rules: ${rules.slice(0, 20).map((r) => `${r.id} (${r.severity}/${r.enforcement})`).join('; ')}`);
      }
      const docRefs = [...modules.flatMap((m) => m.docRefs), ...rules.flatMap((r) => r.docRefs)]
        .map((d) => (d.section ? `${d.file}#${d.section}` : d.file))
        .filter((v, i, arr) => arr.indexOf(v) === i)
        .slice(0, 15);
      if (docRefs.length > 0) lines.push(`docs: ${docRefs.join('; ')}`);
      const max = Math.max(200, this.ctx.settings().hookContext.maxChars);
      return lines.join(String.fromCharCode(10)).slice(0, max);
    } catch {
      return null;
    }
  }

  reconcile(projectId: number, projectRoot: string, db: DatabaseSync): void {
    reconcileProjectWorkspaces(db, projectId, projectRoot, this.ctx.hooksDir);
  }

  reconcileOpen(projects: Iterable<ProjectRow>, entries: Map<number, ProjectEntry>): void {
    for (const project of projects) {
      const entry = entries.get(project.id);
      if (!entry) continue;
      try {
        reconcileProjectWorkspaces(entry.db, project.id, project.path, this.ctx.hooksDir);
      } catch {
        /* best-effort */
      }
    }
  }
}
