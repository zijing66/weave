import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProviderFileResult } from '@weavecode/core';
import type { DiscoveredFile, WorkspaceGitFacts } from '../index/discover.js';
import { BUILTIN_PROVIDER_ID, BUILTIN_PROVIDER_VERSION } from '../providers/builtin-basic/index.js';
import { transaction } from './writer.js';
import { pruneGraphProjections } from './graph-projection.js';

const SNAPSHOT_ID_RE = /^[A-Za-z0-9._:-]+$/;

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

export interface WorkspaceRow {
  workspace_id: string;
  project_id: number;
  kind: string;
  canonical_path: string;
  dirty: number;
  last_git_stamp: string | null;
  last_checked_at: string | null;
  last_indexed_at: string | null;
}

export interface SnapshotRow {
  snapshot_id: string;
  workspace_id: string;
  project_id: number;
  base_commit: string | null;
  head_commit: string | null;
  git_tree_oid: string | null;
  dirty_tree: number;
  manifest_hash: string;
  provider_set_hash: string;
  config_hash: string;
  index_version: number;
  status: 'building' | 'ready' | 'partial' | 'failed';
  failure_reason: string | null;
  degraded_reasons_json: string | null;
  stats_json: string | null;
  created_at: string;
  completed_at: string | null;
}

export interface SnapshotStats {
  filesDiscovered: number;
  filesIndexed: number;
  filesParsed: number;
  filesFailed: number;
  filesSkipped: number;
  filesReused: number;
  cacheHits: number;
  symbols: number;
  edges: number;
  evidence: number;
  durationMs: number;
  truncated: boolean;
  peakRssBytes: number;
}

export interface ProviderWriteMeta {
  id: string;
  version: string;
  analysisLevel?: 'syntax' | 'static-semantic' | 'build-aware' | 'runtime-evidence';
  origin?: 'ast' | 'compiler' | 'lsp' | 'scip' | 'build';
}

export interface CreateBuildingInput {
  workspaceId: string;
  projectId: number;
  manifestHash: string;
  providerSetHash: string;
  configHash: string;
  git: WorkspaceGitFacts;
  indexVersion: number;
  snapshotId?: string;
}

export class ArchitectureSnapshotStore {
  private txDepth = 0;

  constructor(private readonly db: DatabaseSync) {}

  /** 批量写入口：外层事务里每次 COMMIT 都要落盘，逐文件开事务在 Windows 上
   *  上万文件能把一次索引拖成几分钟；调用方把一批文件包进来共用一次提交。 */
  transaction<T>(fn: () => T): T {
    if (this.txDepth > 0) return fn();
    this.txDepth += 1;
    try {
      return transaction(this.db, fn);
    } finally {
      this.txDepth -= 1;
    }
  }

  ensureBaselineWorkspace(projectId: number, canonicalPath: string): WorkspaceRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workspaces (workspace_id, project_id, kind, canonical_path, state, dirty, created_at, last_seen_at)
         VALUES ('baseline', ?, 'baseline', ?, 'active', 1, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET canonical_path = excluded.canonical_path, last_seen_at = excluded.last_seen_at`,
      )
      .run(projectId, canonicalPath, now, now);
    return this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get('baseline') as unknown as WorkspaceRow;
  }

  getWorkspace(workspaceId: string): WorkspaceRow | null {
    const row = this.db.prepare('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    return row ? (row as unknown as WorkspaceRow) : null;
  }

  markWorkspaceDirty(workspaceId = 'baseline'): void {
    this.db.prepare('UPDATE workspaces SET dirty = 1 WHERE workspace_id = ?').run(workspaceId);
  }

  createBuilding(input: CreateBuildingInput): { snapshotId: string; startedAt: string } {
    const now = new Date().toISOString();
    const snapshotId = input.snapshotId ?? randomUUID();
    transaction(this.db, () => {
      this.db
        .prepare(
          `UPDATE index_snapshots SET status = 'failed', failure_reason = 'superseded', completed_at = ?
           WHERE workspace_id = ? AND status = 'building'`,
        )
        .run(now, input.workspaceId);
      this.db
        .prepare("DELETE FROM index_snapshots WHERE workspace_id = ? AND status = 'failed'")
        .run(input.workspaceId);
      this.db
        .prepare(
          `INSERT INTO index_snapshots
             (snapshot_id, workspace_id, project_id, base_commit, head_commit, git_tree_oid, dirty_tree,
              manifest_hash, provider_set_hash, config_hash, index_version, status, created_at)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'building', ?)`,
        )
        .run(
          snapshotId,
          input.workspaceId,
          input.projectId,
          input.git.headCommit,
          input.git.headCommit,
          input.git.treeOid,
          input.git.dirtyTree ? 1 : 0,
          input.manifestHash,
          input.providerSetHash,
          input.configHash,
          input.indexVersion,
          now,
        );
    });
    return { snapshotId, startedAt: now };
  }

  writeDiscoveredFile(
    snapshotId: string,
    file: DiscoveredFile,
    result?: ProviderFileResult,
    meta?: ProviderWriteMeta,
    now = new Date().toISOString(),
  ): { symbols: number; edges: number; evidence: number } {
    const counts = { symbols: 0, edges: 0, evidence: 0 };
    const providerId = meta?.id ?? BUILTIN_PROVIDER_ID;
    const providerVersion = meta?.version ?? BUILTIN_PROVIDER_VERSION;
    const analysisLevel = meta?.analysisLevel ?? 'syntax';
    const origin = meta?.origin ?? (analysisLevel === 'syntax' ? 'ast' : 'compiler');
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO snapshot_files (snapshot_id, file_path, blob_hash, language, file_status, size_bytes, line_count, metrics_json)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .run(
          snapshotId,
          file.file,
          file.blobHash,
          file.language,
          file.status,
          file.sizeBytes,
          file.lineCount,
          result || file.mtimeMs !== undefined
            ? JSON.stringify({
                ...(result ? { symbols: result.symbols.length, edges: result.edges.length } : {}),
                ...(file.mtimeMs !== undefined ? { mtimeMs: file.mtimeMs } : {}),
              })
            : null,
        );
      if (!result || (result.status !== 'ok' && result.status !== 'partial')) return;
      const insertSymbol = this.db.prepare(
        `INSERT OR REPLACE INTO symbols
           (snapshot_id, stable_symbol_key, provider_symbol_id, file_path, name, qualified_name, kind, signature,
            start_line, start_column, end_line, end_column, analysis_level, resolution_status, identity_quality)
         VALUES (?, ?, NULL, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolved', ?)`,
      );
      for (const sym of result.symbols) {
        insertSymbol.run(
          snapshotId,
          sym.key,
          file.file,
          sym.name,
          sym.qualifiedName,
          sym.kind,
          sym.signature ?? null,
          sym.span.startLine,
          sym.span.startColumn,
          sym.span.endLine,
          sym.span.endColumn,
          analysisLevel,
          sym.identityQuality,
        );
        counts.symbols += 1;
      }
      const insertEdge = this.db.prepare(
        `INSERT OR REPLACE INTO edges
           (snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
            resolution_status, type_only, re_export, evidence_id, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertEvidence = this.db.prepare(
        `INSERT OR REPLACE INTO evidence
           (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level, provider_id,
            provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      );
      for (const edge of result.edges) {
        const fromKey = edge.from.symbolKey ?? `file:${edge.from.file}`;
        const toRef = edge.to.ref ?? edge.to.file ?? null;
        const edgeKey = `e_${sha256(
          JSON.stringify([
            edge.from.file,
            fromKey,
            edge.relation,
            edge.to.file ?? '',
            edge.to.symbolKey ?? '',
            toRef ?? '',
            edge.typeOnly ? 1 : 0,
            edge.reExport ? 1 : 0,
            edge.evidence.line,
            edge.evidence.column ?? 0,
          ]),
        ).slice(0, 40)}`;
        const location = `${edge.evidence.file}:${edge.evidence.line}:${edge.evidence.column ?? 0}`;
        const evidenceId = sha256(
          [snapshotId, edgeKey, origin, providerId, edge.relation, fromKey, edge.to.symbolKey ?? toRef ?? '', location].join('|'),
        );
        const resolutionStatus =
          edge.resolution === 'resolved'
            ? 'resolved'
            : edge.resolution === 'inferred'
              ? 'partially-resolved'
              : 'unresolved';
        const confidence = edge.resolution === 'resolved' ? 1 : edge.resolution === 'external' ? 0.9 : 0.4;
        const metadata = edge.resolution === 'external' ? JSON.stringify({ external: true }) : null;
        insertEdge.run(
          snapshotId,
          edgeKey,
          fromKey,
          edge.to.symbolKey ?? null,
          toRef,
          edge.relation === 'loads-dynamically' ? 'loads-dynamically' : edge.relation,
          origin,
          confidence,
          resolutionStatus,
          edge.typeOnly ? 1 : 0,
          edge.reExport ? 1 : 0,
          evidenceId,
          metadata,
        );
        insertEvidence.run(
          snapshotId,
          evidenceId,
          `edge:${edgeKey}`,
          edge.relation,
          edge.to.symbolKey ?? toRef,
          origin,
          analysisLevel,
          providerId,
          providerVersion,
          confidence,
          resolutionStatus,
          location,
          now,
        );
        counts.edges += 1;
        counts.evidence += 1;
      }
    });
    return counts;
  }

  copyFileFromSnapshot(newSnapshotId: string, oldSnapshotId: string, filePath: string): { symbols: number; edges: number; evidence: number } {
    return this.copyFilesFromSnapshot(newSnapshotId, oldSnapshotId, [filePath]);
  }

  copyFilesFromSnapshot(
    newSnapshotId: string,
    oldSnapshotId: string,
    filePaths: readonly string[],
    mtimeMsByFile?: ReadonlyMap<string, number>,
  ): { symbols: number; edges: number; evidence: number } {
    const counts = { symbols: 0, edges: 0, evidence: 0 };
    if (filePaths.length === 0) return counts;
    const marks = filePaths.map(() => '?').join(', ');
    this.transaction(() => {
      this.db
        .prepare(
          `INSERT INTO snapshot_files (snapshot_id, file_path, blob_hash, language, file_status, size_bytes, line_count, metrics_json)
           SELECT ?, file_path, blob_hash, language, file_status, size_bytes, line_count, metrics_json
           FROM snapshot_files WHERE snapshot_id = ? AND file_path IN (${marks})`,
        )
        .run(newSnapshotId, oldSnapshotId, ...filePaths);
      if (mtimeMsByFile && mtimeMsByFile.size > 0) {
        const updateMtime = this.db.prepare(
          `UPDATE snapshot_files SET metrics_json = json_set(COALESCE(metrics_json, '{}'), '$.mtimeMs', ?)
           WHERE snapshot_id = ? AND file_path = ?`,
        );
        for (const filePath of filePaths) {
          const mtimeMs = mtimeMsByFile.get(filePath);
          if (mtimeMs !== undefined) updateMtime.run(mtimeMs, newSnapshotId, filePath);
        }
      }
      const syms = this.db
        .prepare(
          `INSERT INTO symbols
             (snapshot_id, stable_symbol_key, provider_symbol_id, file_path, name, qualified_name, kind, signature,
              start_line, start_column, end_line, end_column, analysis_level, resolution_status, identity_quality)
           SELECT ?, stable_symbol_key, provider_symbol_id, file_path, name, qualified_name, kind, signature,
              start_line, start_column, end_line, end_column, analysis_level, resolution_status, identity_quality
           FROM symbols WHERE snapshot_id = ? AND file_path IN (${marks})`,
        )
        .run(newSnapshotId, oldSnapshotId, ...filePaths);
      counts.symbols = Number(syms.changes);
      const edges = this.db
        .prepare(
          `INSERT INTO edges
             (snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
              resolution_status, type_only, re_export, evidence_id, metadata_json)
           SELECT ?, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
              resolution_status, type_only, re_export, evidence_id, metadata_json
           FROM edges WHERE snapshot_id = ?
             AND from_symbol_key IN (
               SELECT stable_symbol_key FROM symbols WHERE snapshot_id = ? AND file_path IN (${marks})
             )`,
        )
        .run(newSnapshotId, oldSnapshotId, oldSnapshotId, ...filePaths);
      counts.edges = Number(edges.changes);
      const evidence = this.db
        .prepare(
          `INSERT INTO evidence
             (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level, provider_id,
              provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
           SELECT ?, ev.evidence_id, ev.subject_ref, ev.predicate, ev.object_ref, ev.source, ev.analysis_level,
              ev.provider_id, ev.provider_version, ev.confidence, ev.resolution_status, ev.evidence_location,
              ev.details_json, ev.created_at
           FROM evidence ev WHERE ev.snapshot_id = ?
             AND ev.subject_ref IN (
               SELECT 'edge:' || e.edge_key FROM edges e
               WHERE e.snapshot_id = ?
                 AND e.from_symbol_key IN (
                   SELECT stable_symbol_key FROM symbols WHERE snapshot_id = ? AND file_path IN (${marks})
                 )
             )`,
        )
        .run(newSnapshotId, oldSnapshotId, oldSnapshotId, oldSnapshotId, ...filePaths);
      counts.evidence = Number(evidence.changes);
    });
    return counts;
  }

  /** 内容未变时只刷新工作区的最近核对时刻（不重写整份快照）。 */
  ensureWorkspace(input: {
    workspaceId: string;
    projectId: number;
    kind: 'session-worktree';
    adminName: string;
    sessionId: string | null;
    canonicalPath: string;
    branch: string | null;
  }): WorkspaceRow {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `INSERT INTO workspaces (workspace_id, project_id, kind, admin_name, session_id, canonical_path, branch, state, dirty, created_at, last_seen_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, 'active', 1, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET
           admin_name = excluded.admin_name,
           session_id = excluded.session_id,
           canonical_path = excluded.canonical_path,
           branch = excluded.branch,
           state = 'active',
           last_seen_at = excluded.last_seen_at`,
      )
      .run(input.workspaceId, input.projectId, input.kind, input.adminName, input.sessionId, input.canonicalPath, input.branch, now, now);
    return this.getWorkspace(input.workspaceId)!;
  }

  touchWorkspace(workspaceId: string, git: WorkspaceGitFacts): void {
    const now = new Date().toISOString();
    this.db
      .prepare(
        `UPDATE workspaces SET dirty = 0, last_git_stamp = ?, last_checked_at = ? WHERE workspace_id = ?`,
      )
      .run(git.stamp, now, workspaceId);
  }

  publish(
    snapshotId: string,
    status: 'ready' | 'partial',
    stats: SnapshotStats,
    degradedReasons: string[],
    git: WorkspaceGitFacts,
    changes?: { workspaceId: string; baselineSnapshotId: string | null; rows: Array<{ filePath: string; changeKind: 'added' | 'modified' | 'deleted' | 'renamed'; oldPath?: string | null; oldBlobHash?: string | null; newBlobHash?: string | null }> },
  ): boolean {
    const now = new Date().toISOString();
    const snapshot = this.getSnapshot(snapshotId);
    if (!snapshot) return false;
    let published = false;
    transaction(this.db, () => {
      const res = this.db
        .prepare(
          `UPDATE index_snapshots
           SET status = ?, completed_at = ?, stats_json = ?, degraded_reasons_json = ?, failure_reason = NULL
           WHERE snapshot_id = ? AND status = 'building'`,
        )
        .run(
          status,
          now,
          JSON.stringify(stats),
          status === 'partial' ? JSON.stringify(degradedReasons) : null,
          snapshotId,
        );
      if (Number(res.changes) === 0) return;
      const previousActive = this.db
        .prepare('SELECT snapshot_id FROM active_snapshots WHERE workspace_id = ?')
        .get(snapshot.workspace_id) as { snapshot_id?: string } | undefined;
      if (previousActive?.snapshot_id && previousActive.snapshot_id !== snapshotId) {
        this.db
          .prepare(
            `INSERT OR IGNORE INTO evidence
               (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level,
                provider_id, provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
             SELECT ?, evidence_id, subject_ref, predicate, object_ref, source, analysis_level,
                    provider_id, provider_version, confidence, resolution_status, evidence_location, details_json, created_at
             FROM evidence WHERE snapshot_id = ? AND source = 'runtime'`,
          )
          .run(snapshotId, previousActive.snapshot_id);
      }
      this.db
        .prepare(
          `INSERT INTO active_snapshots (workspace_id, snapshot_id, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET snapshot_id = excluded.snapshot_id, updated_at = excluded.updated_at`,
        )
        .run(snapshot.workspace_id, snapshotId, now);
      this.db
        .prepare(
          `UPDATE workspaces SET dirty = 0, last_git_stamp = ?, last_checked_at = ?, last_indexed_at = ?
           WHERE workspace_id = ?`,
        )
        .run(git.stamp, now, now, snapshot.workspace_id);
      if (changes) {
        this.db.prepare('DELETE FROM workspace_changes WHERE snapshot_id = ?').run(snapshotId);
        const insertChange = this.db.prepare(
          `INSERT INTO workspace_changes
             (snapshot_id, workspace_id, baseline_snapshot_id, file_path, change_kind, old_path, old_blob_hash, new_blob_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const row of changes.rows) {
          insertChange.run(
            snapshotId,
            changes.workspaceId,
            changes.baselineSnapshotId,
            row.filePath,
            row.changeKind,
            row.oldPath ?? null,
            row.oldBlobHash ?? null,
            row.newBlobHash ?? null,
          );
        }
      }
      published = true;
    });
    return published;
  }

  fail(snapshotId: string, reason: string): boolean {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE index_snapshots SET status = 'failed', failure_reason = ?, completed_at = ?
         WHERE snapshot_id = ? AND status = 'building'`,
      )
      .run(reason.slice(0, 500), now, snapshotId);
    return Number(res.changes) > 0;
  }

  recoverOnBoot(): number {
    const now = new Date().toISOString();
    const res = this.db
      .prepare(
        `UPDATE index_snapshots SET status = 'failed', failure_reason = 'daemon-restart', completed_at = ?
         WHERE status = 'building'`,
      )
      .run(now);
    return Number(res.changes);
  }

  activeSnapshot(workspaceId = 'baseline'): SnapshotRow | null {
    const row = this.db
      .prepare(
        `SELECT s.* FROM active_snapshots a JOIN index_snapshots s ON s.snapshot_id = a.snapshot_id
         WHERE a.workspace_id = ?`,
      )
      .get(workspaceId);
    return row ? (row as unknown as SnapshotRow) : null;
  }

  buildingSnapshot(workspaceId = 'baseline'): SnapshotRow | null {
    const row = this.db
      .prepare("SELECT * FROM index_snapshots WHERE workspace_id = ? AND status = 'building' LIMIT 1")
      .get(workspaceId);
    return row ? (row as unknown as SnapshotRow) : null;
  }

  getSnapshot(snapshotId: string): SnapshotRow | null {
    if (!SNAPSHOT_ID_RE.test(snapshotId)) return null;
    const row = this.db.prepare('SELECT * FROM index_snapshots WHERE snapshot_id = ?').get(snapshotId);
    return row ? (row as unknown as SnapshotRow) : null;
  }

  listSnapshots(workspaceId = 'baseline', limit = 50): SnapshotRow[] {
    const rows = this.db
      .prepare('SELECT * FROM index_snapshots WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(workspaceId, limit);
    return rows as unknown as SnapshotRow[];
  }

  applyRetention(retainPerWorkspace = 2, nowMs = Date.now()): void {
    const workspaces = this.db.prepare('SELECT DISTINCT workspace_id FROM index_snapshots').all() as { workspace_id: string }[];
    for (const ws of workspaces) {
      const rows = this.db
        .prepare(
          `SELECT snapshot_id FROM index_snapshots WHERE workspace_id = ? AND status IN ('ready','partial')
           ORDER BY completed_at DESC, created_at DESC LIMIT ?`,
        )
        .all(ws.workspace_id, retainPerWorkspace) as { snapshot_id: string }[];
      const keep = new Set(rows.map((r) => r.snapshot_id));
      const active = this.db
        .prepare('SELECT snapshot_id FROM active_snapshots WHERE workspace_id = ?')
        .get(ws.workspace_id) as { snapshot_id?: string } | undefined;
      if (active?.snapshot_id) keep.add(active.snapshot_id);
      if (keep.size === 0) continue;
      const placeholders = [...keep].map(() => '?').join(',');
      this.db
        .prepare(
          `DELETE FROM index_snapshots WHERE workspace_id = ? AND status IN ('ready','partial') AND snapshot_id NOT IN (${placeholders})`,
        )
        .run(ws.workspace_id, ...keep);
    }
    const cutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    this.db
      .prepare("DELETE FROM index_snapshots WHERE status IN ('failed','building') AND created_at < ?")
      .run(cutoff);
    pruneGraphProjections(this.db);
  }
}
