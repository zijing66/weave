import { createHash, randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { ProviderFileResult } from '@weavecode/core';
import type { DiscoveredFile, WorkspaceGitFacts } from '../index/discover.js';
const DEFAULT_PROVIDER_ID = 'unknown';
const DEFAULT_PROVIDER_VERSION = '0';
import { transaction } from './writer.js';
import { pruneGraphProjections } from './graph-projection.js';
import { edgeResolutionDefaults } from '../providers/normalizer.js';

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
  storage_snapshot_id: string | null;
  public_snapshot_id?: string;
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
  origin?: 'ast' | 'compiler' | 'lsp' | 'scip' | 'build' | 'runtime' | 'configuration' | 'documentation' | 'inferred';
}

const ALLOWED_ORIGINS = new Set([
  'ast',
  'compiler',
  'lsp',
  'scip',
  'build',
  'runtime',
  'configuration',
  'documentation',
  'human',
  'inferred',
]);
const ALLOWED_ANALYSIS_LEVELS = new Set(['syntax', 'static-semantic', 'build-aware', 'runtime-evidence']);
const ALLOWED_RESOLUTION_STATUSES = new Set(['resolved', 'partially-resolved', 'unresolved', 'ambiguous']);

export const LEVEL_SCORE: Record<string, number> = {
  syntax: 1,
  'static-semantic': 2,
  'build-aware': 3,
  'runtime-evidence': 4,
};
const ORIGIN_SCORE: Record<string, number> = {
  ast: 1,
  documentation: 1,
  inferred: 1,
  configuration: 2,
  lsp: 3,
  compiler: 3,
  scip: 3,
  build: 4,
  runtime: 4,
  human: 5,
};
const RESOLUTION_SCORE: Record<string, number> = {
  unresolved: 1,
  ambiguous: 2,
  'partially-resolved': 3,
  resolved: 4,
};

export function edgePrimaryScore(origin: string, level: string, status: string): number {
  return (
    (LEVEL_SCORE[level] ?? 0) * 1000 +
    (ORIGIN_SCORE[origin] ?? 0) * 100 +
    (RESOLUTION_SCORE[status] ?? 0) * 10
  );
}

interface CreateBuildingInput {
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
  private readonly stmtCache = new Map<string, ReturnType<DatabaseSync['prepare']>>();

  constructor(private readonly db: DatabaseSync) {}

  private prep(sql: string): ReturnType<DatabaseSync['prepare']> {
    let statement = this.stmtCache.get(sql);
    if (!statement) {
      if (this.stmtCache.size >= 256) this.stmtCache.clear();
      statement = this.db.prepare(sql);
      this.stmtCache.set(sql, statement);
    }
    return statement;
  }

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
    this.prep(
        `INSERT INTO workspaces (workspace_id, project_id, kind, canonical_path, state, dirty, created_at, last_seen_at)
         VALUES ('baseline', ?, 'baseline', ?, 'active', 1, ?, ?)
         ON CONFLICT(workspace_id) DO UPDATE SET canonical_path = excluded.canonical_path, last_seen_at = excluded.last_seen_at`,
      )
      .run(projectId, canonicalPath, now, now);
    return this.prep('SELECT * FROM workspaces WHERE workspace_id = ?').get('baseline') as unknown as WorkspaceRow;
  }

  getWorkspace(workspaceId: string): WorkspaceRow | null {
    const row = this.prep('SELECT * FROM workspaces WHERE workspace_id = ?').get(workspaceId);
    return row ? (row as unknown as WorkspaceRow) : null;
  }

  markWorkspaceDirty(workspaceId = 'baseline'): void {
    this.prep('UPDATE workspaces SET dirty = 1 WHERE workspace_id = ?').run(workspaceId);
  }

  createBuilding(input: CreateBuildingInput): { snapshotId: string; startedAt: string } {
    const now = new Date().toISOString();
    const snapshotId = input.snapshotId ?? randomUUID();
    transaction(this.db, () => {
      this.prep(
          `UPDATE index_snapshots SET status = 'failed', failure_reason = 'superseded', completed_at = ?
           WHERE workspace_id = ? AND status = 'building'`,
        )
        .run(now, input.workspaceId);
      this.prep("DELETE FROM index_snapshots WHERE workspace_id = ? AND status = 'failed'")
        .run(input.workspaceId);
      this.prep(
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
    const providerId = meta?.id ?? DEFAULT_PROVIDER_ID;
    const providerVersion = meta?.version ?? DEFAULT_PROVIDER_VERSION;
    const analysisLevel =
      result?.analysisLevel && ALLOWED_ANALYSIS_LEVELS.has(result.analysisLevel)
        ? result.analysisLevel
        : (meta?.analysisLevel ?? 'syntax');
    const origin =
      result?.origin && ALLOWED_ORIGINS.has(result.origin)
        ? result.origin
        : (meta?.origin ?? (analysisLevel === 'syntax' ? 'ast' : 'compiler'));
    this.transaction(() => {
      this.prep(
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
      const insertSymbol = this.prep(
        `INSERT INTO symbols
           (snapshot_id, stable_symbol_key, provider_symbol_id, file_path, name, qualified_name, kind, signature,
            start_line, start_column, end_line, end_column, analysis_level, resolution_status, identity_quality,
            parent_symbol_key, exported, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'resolved', ?, ?, ?, ?)
         ON CONFLICT(snapshot_id, stable_symbol_key) DO UPDATE SET
           provider_symbol_id = excluded.provider_symbol_id,
           file_path = excluded.file_path,
           name = excluded.name,
           qualified_name = excluded.qualified_name,
           kind = excluded.kind,
           signature = excluded.signature,
           start_line = excluded.start_line,
           start_column = excluded.start_column,
           end_line = excluded.end_line,
           end_column = excluded.end_column,
           analysis_level = excluded.analysis_level,
           resolution_status = 'resolved',
           identity_quality = excluded.identity_quality,
           parent_symbol_key = excluded.parent_symbol_key,
           exported = excluded.exported,
           metadata_json = excluded.metadata_json`,
      );
      const insertSymbolSource = this.prep(
        `INSERT OR REPLACE INTO symbol_sources
           (snapshot_id, symbol_key, provider_id, provider_version, provider_symbol_id, origin, analysis_level,
            identity_quality, evidence_id, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      );
      for (const sym of result.symbols) {
        const symbolOrigin = sym.origin && ALLOWED_ORIGINS.has(sym.origin) ? sym.origin : origin;
        const symbolLevel =
          sym.analysisLevel && ALLOWED_ANALYSIS_LEVELS.has(sym.analysisLevel) ? sym.analysisLevel : analysisLevel;
        insertSymbol.run(
          snapshotId,
          sym.key,
          sym.providerSymbolId ?? null,
          file.file,
          sym.name,
          sym.qualifiedName,
          sym.kind,
          sym.signature ?? null,
          sym.span.startLine,
          sym.span.startColumn,
          sym.span.endLine,
          sym.span.endColumn,
          symbolLevel,
          sym.identityQuality,
          sym.parentSymbolKey ?? null,
          sym.exported === undefined ? null : sym.exported ? 1 : 0,
          sym.metadata ? JSON.stringify(sym.metadata) : null,
        );
        insertSymbolSource.run(
          snapshotId,
          sym.key,
          providerId,
          providerVersion,
          sym.providerSymbolId ?? null,
          symbolOrigin,
          symbolLevel,
          sym.identityQuality,
          JSON.stringify({
            ...(sym.container ? { container: sym.container } : {}),
            ...(sym.metadata ?? {}),
          }),
        );
        counts.symbols += 1;
      }
      const insertEdge = this.prep(
        `INSERT INTO edges
           (snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
            resolution_status, type_only, re_export, evidence_id, metadata_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(snapshot_id, edge_key) DO NOTHING`,
      );
      const updatePrimaryEdge = this.prep(
        `UPDATE edges SET from_symbol_key = ?, to_symbol_key = ?, to_ref = ?, relation = ?, origin = ?,
           confidence = ?, resolution_status = ?, type_only = ?, re_export = ?, evidence_id = ?, metadata_json = ?
         WHERE snapshot_id = ? AND edge_key = ?`,
      );
      const existingEdge = this.prep(
        `SELECT e.origin AS origin, e.resolution_status AS resolution_status, ev.analysis_level AS analysis_level
         FROM edges e
         LEFT JOIN evidence ev ON ev.snapshot_id = e.snapshot_id AND ev.evidence_id = e.evidence_id
         WHERE e.snapshot_id = ? AND e.edge_key = ?`,
      );
      const insertEvidence = this.prep(
        `INSERT OR REPLACE INTO evidence
           (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level, provider_id,
            provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL, ?)`,
      );
      const insertEdgeEvidence = this.prep(
        `INSERT OR REPLACE INTO edge_evidence
           (snapshot_id, edge_key, evidence_id, provider_id, provider_version, origin, analysis_level,
            resolution_status, confidence, evidence_location, details_json)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      );
      const insertUnresolved = this.prep(
        `INSERT OR REPLACE INTO unresolved_refs
           (snapshot_id, ref_id, from_symbol_key, from_file, language, relation, ref_name, ref_qualifier,
            module_specifier, line, column, candidates_json, status, provider_id, evidence_id)
         VALUES (?, ?, ?, ?, ?, ?, ?, NULL, ?, ?, ?, ?, ?, ?, ?)`,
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
        const resolutionDefaults = edgeResolutionDefaults(
          edge.resolution,
          edge.resolutionStatus && ALLOWED_RESOLUTION_STATUSES.has(edge.resolutionStatus)
            ? edge.resolutionStatus
            : undefined,
          edge.confidence,
        );
        const resolutionStatus = resolutionDefaults.resolutionStatus;
        const confidence = resolutionDefaults.confidence;
        const edgeOrigin = edge.origin && ALLOWED_ORIGINS.has(edge.origin) ? edge.origin : origin;
        const edgeLevel =
          edge.analysisLevel && ALLOWED_ANALYSIS_LEVELS.has(edge.analysisLevel) ? edge.analysisLevel : analysisLevel;
        const metadata =
          edge.metadata || edge.resolution === 'external'
            ? JSON.stringify({ ...(edge.metadata ?? {}), ...(edge.resolution === 'external' ? { external: true } : {}) })
            : null;
        const inserted = insertEdge.run(
          snapshotId,
          edgeKey,
          fromKey,
          edge.to.symbolKey ?? null,
          toRef,
          edge.relation,
          edgeOrigin,
          confidence,
          resolutionStatus,
          edge.typeOnly ? 1 : 0,
          edge.reExport ? 1 : 0,
          evidenceId,
          metadata,
        );
        if (Number(inserted.changes) === 0) {
          const existing = existingEdge.get(snapshotId, edgeKey) as
            | { origin?: string; resolution_status?: string; analysis_level?: string | null }
            | undefined;
          const existingScore = edgePrimaryScore(
            existing?.origin ?? 'inferred',
            existing?.analysis_level ?? 'syntax',
            existing?.resolution_status ?? 'unresolved',
          );
          const nextScore = edgePrimaryScore(edgeOrigin, edgeLevel, resolutionStatus);
          if (nextScore > existingScore) {
            updatePrimaryEdge.run(
              fromKey,
              edge.to.symbolKey ?? null,
              toRef,
              edge.relation,
              edgeOrigin,
              confidence,
              resolutionStatus,
              edge.typeOnly ? 1 : 0,
              edge.reExport ? 1 : 0,
              evidenceId,
              metadata,
              snapshotId,
              edgeKey,
            );
          }
        } else {
          counts.edges += 1;
        }
        insertEvidence.run(
          snapshotId,
          evidenceId,
          `edge:${edgeKey}`,
          edge.relation,
          edge.to.symbolKey ?? toRef,
          edgeOrigin,
          edgeLevel,
          providerId,
          providerVersion,
          confidence,
          resolutionStatus,
          location,
          now,
        );
        insertEdgeEvidence.run(
          snapshotId,
          edgeKey,
          evidenceId,
          providerId,
          providerVersion,
          edgeOrigin,
          edgeLevel,
          resolutionStatus,
          confidence,
          location,
          metadata,
        );
        counts.evidence += 1;
        if (resolutionStatus !== 'resolved') {
          const refName = edge.to.ref ?? edge.to.file ?? edge.to.symbolKey ?? '';
          if (refName) {
            const refId = `u_${sha256(JSON.stringify([edgeKey, providerId, edge.relation, refName])).slice(0, 40)}`;
            const docTarget =
              edge.metadata?.documentReference &&
              typeof (edge.metadata.documentReference as { targetFile?: unknown }).targetFile === 'string'
                ? ((edge.metadata.documentReference as { targetFile: string }).targetFile)
                : null;
            const moduleSpecifier =
              edge.relation === 'imports' || edge.relation === 'loads-dynamically'
                ? (edge.to.ref ?? edge.to.file ?? null)
                : docTarget;
            const refStatus =
              resolutionStatus === 'ambiguous'
                ? 'ambiguous'
                : edge.resolution === 'external'
                  ? 'external'
                  : 'pending';
            insertUnresolved.run(
              snapshotId,
              refId,
              fromKey,
              edge.from.file,
              file.language ?? null,
              edge.relation,
              refName.slice(0, 512),
              moduleSpecifier ? moduleSpecifier.slice(0, 512) : null,
              Math.max(1, edge.evidence.line),
              Math.max(0, edge.evidence.column ?? 0),
              edge.candidates ? JSON.stringify(edge.candidates.slice(0, 50)) : null,
              refStatus,
              providerId,
              evidenceId,
            );
          }
        }
      }
    });
    return counts;
  }

  resolveTargetRanges(snapshotId: string): number {
    let resolved = 0;
    const rows = this.prep(
        `SELECT edge_key, to_ref, metadata_json FROM edges
         WHERE snapshot_id = ? AND resolution_status = 'partially-resolved'
           AND to_symbol_key IS NULL AND to_ref IS NOT NULL AND metadata_json LIKE '%targetRange%'`,
      )
      .all(snapshotId) as Array<{ edge_key: string; to_ref: string; metadata_json: string | null }>;
    if (rows.length === 0) return 0;
    const updateEdge = this.prep(
      `UPDATE edges SET to_symbol_key = ?, resolution_status = 'resolved', confidence = MAX(confidence, 0.9), metadata_json = ?
       WHERE snapshot_id = ? AND edge_key = ?`,
    );
    const updateEvidence = this.prep(
      `UPDATE edge_evidence SET resolution_status = 'resolved', confidence = MAX(confidence, 0.9)
       WHERE snapshot_id = ? AND edge_key = ?`,
    );
    this.transaction(() => {
      for (const row of rows) {
        let metadata: Record<string, unknown> | null = null;
        try {
          metadata = row.metadata_json ? (JSON.parse(row.metadata_json) as Record<string, unknown>) : null;
        } catch {
          metadata = null;
        }
        const range = metadata?.targetRange as
          | { startLine?: number; startColumn?: number; endLine?: number; endColumn?: number }
          | undefined;
        if (!range || typeof range.startLine !== 'number') continue;
        const candidates = this.prep(
            `SELECT stable_symbol_key, start_line, start_column, end_line, end_column
             FROM symbols WHERE snapshot_id = ? AND file_path = ? AND kind <> 'module'
               AND start_line <= ? AND end_line >= ?`,
          )
          .all(snapshotId, row.to_ref, range.startLine, range.startLine) as Array<{
          stable_symbol_key: string;
          start_line: number;
          start_column: number;
          end_line: number;
          end_column: number;
        }>;
        if (candidates.length === 0) continue;
        const column = typeof range.startColumn === 'number' ? range.startColumn : 0;
        const ranked = candidates.sort((a, b) => {
          const aContainsCol =
            (a.start_line < range.startLine! || column >= a.start_column) &&
            (a.end_line > range.startLine! || column <= a.end_column)
              ? 1
              : 0;
          const bContainsCol =
            (b.start_line < range.startLine! || column >= b.start_column) &&
            (b.end_line > range.startLine! || column <= b.end_column)
              ? 1
              : 0;
          if (aContainsCol !== bContainsCol) return bContainsCol - aContainsCol;
          return a.end_line - a.start_line - (b.end_line - b.start_line);
        });
        const hasColumnTie = ranked.length > 1 && (ranked[0]!.end_line - ranked[0]!.start_line) === (ranked[1]!.end_line - ranked[1]!.start_line);
        if (hasColumnTie) continue;
        const target = ranked[0]!;
        const nextMetadata = { ...(metadata ?? {}), targetSymbolKey: target.stable_symbol_key };
        updateEdge.run(target.stable_symbol_key, JSON.stringify(nextMetadata), snapshotId, row.edge_key);
        updateEvidence.run(snapshotId, row.edge_key);
        resolved += 1;
      }
    });
    return resolved;
  }

  writeDefinitionDeltas(
    snapshotId: string,
    filePath: string,
    oldBlobHash: string | null,
    newBlobHash: string | null,
    changedNames: readonly string[],
    kind: 'added' | 'modified' | 'deleted' | 'renamed',
  ): void {
    this.transaction(() => {
      this.prep(
          `INSERT OR REPLACE INTO definition_deltas
             (snapshot_id, file_path, old_blob_hash, new_blob_hash, changed_symbol_names_json, kind)
           VALUES (?, ?, ?, ?, ?, ?)`,
        )
        .run(snapshotId, filePath, oldBlobHash, newBlobHash, JSON.stringify([...new Set(changedNames)].slice(0, 500)), kind);
    });
  }

  pruneStaleResolvedEdges(snapshotId: string, candidateTargetKeys?: readonly string[]): number {
    return this.transaction(() => {
      if (candidateTargetKeys && candidateTargetKeys.length === 0) return 0;
      const updated = candidateTargetKeys
        ? this.prep(
            `UPDATE edges SET to_symbol_key = NULL, resolution_status = 'unresolved', confidence = MIN(confidence, 0.4),
               metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.staleTargetRemoved', 1)
             WHERE snapshot_id = ? AND resolution_status IN ('resolved', 'partially-resolved')
               AND to_symbol_key IN (SELECT value FROM json_each(?))
               AND NOT EXISTS (
                 SELECT 1 FROM symbols s WHERE s.snapshot_id = edges.snapshot_id AND s.stable_symbol_key = edges.to_symbol_key
               )`,
          ).run(snapshotId, JSON.stringify(candidateTargetKeys))
        : this.prep(
            `UPDATE edges SET to_symbol_key = NULL, resolution_status = 'unresolved', confidence = MIN(confidence, 0.4),
               metadata_json = json_set(COALESCE(metadata_json, '{}'), '$.staleTargetRemoved', 1)
             WHERE snapshot_id = ? AND resolution_status IN ('resolved', 'partially-resolved')
               AND to_symbol_key IS NOT NULL
               AND NOT EXISTS (
                 SELECT 1 FROM symbols s WHERE s.snapshot_id = edges.snapshot_id AND s.stable_symbol_key = edges.to_symbol_key
               )`,
          ).run(snapshotId);
      const changed = Number(updated.changes);
      if (changed > 0) {
        this.prep(
          `UPDATE edge_evidence SET resolution_status = 'unresolved', confidence = MIN(confidence, 0.4)
           WHERE snapshot_id = ? AND edge_key IN (
             SELECT edge_key FROM edges
             WHERE snapshot_id = ? AND resolution_status = 'unresolved'
               AND json_extract(metadata_json, '$.staleTargetRemoved') = 1
           )`,
        ).run(snapshotId, snapshotId);
      }
      return changed;
    });
  }

  mergeSnapshotIntoStorage(
    newSnapshotId: string,
    baseSnapshotId: string,
    reusedFilePaths: readonly string[],
    mtimeMsByFile?: ReadonlyMap<string, number>,
  ): { removedSymbolKeys: string[] } {
    if (newSnapshotId === baseSnapshotId) return { removedSymbolKeys: [] };
    let removedSymbolKeys: string[] = [];
    this.transaction(() => {
      this.db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS _wai_merge_reused(file_path TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS _wai_merge_del_files(file_path TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS _wai_merge_del_symbols(stable_symbol_key TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS _wai_merge_del_edges(edge_key TEXT PRIMARY KEY);
        DELETE FROM temp._wai_merge_reused;
        DELETE FROM temp._wai_merge_del_files;
        DELETE FROM temp._wai_merge_del_symbols;
        DELETE FROM temp._wai_merge_del_edges;
      `);
      this.prep('INSERT OR IGNORE INTO temp._wai_merge_reused SELECT value FROM json_each(?)').run(
        JSON.stringify(reusedFilePaths),
      );
      this.prep(
        `INSERT OR IGNORE INTO temp._wai_merge_del_files
         SELECT sf.file_path FROM snapshot_files sf
         WHERE sf.snapshot_id = ?
           AND NOT EXISTS (SELECT 1 FROM temp._wai_merge_reused r WHERE r.file_path = sf.file_path)`,
      ).run(baseSnapshotId);
      this.prep(
        `INSERT OR IGNORE INTO temp._wai_merge_del_symbols
         SELECT s.stable_symbol_key FROM temp._wai_merge_del_files f
         CROSS JOIN symbols s INDEXED BY idx_symbols_file
         WHERE s.snapshot_id = ? AND s.file_path = f.file_path`,
      ).run(baseSnapshotId);
      removedSymbolKeys = (
        this.prep('SELECT stable_symbol_key FROM temp._wai_merge_del_symbols').all() as Array<{
          stable_symbol_key: string;
        }>
      ).map((r) => r.stable_symbol_key);
      this.prep(
        `INSERT OR IGNORE INTO temp._wai_merge_del_symbols
         SELECT 'file:' || file_path FROM temp._wai_merge_del_files`,
      ).run();
      this.prep(
        `INSERT OR IGNORE INTO temp._wai_merge_del_edges
         SELECT e.edge_key FROM temp._wai_merge_del_symbols ds
         CROSS JOIN edges e INDEXED BY idx_edges_from
         WHERE e.snapshot_id = ? AND e.from_symbol_key = ds.stable_symbol_key`,
      ).run(baseSnapshotId);
      this.prep(
        `DELETE FROM edge_evidence
         WHERE snapshot_id = ? AND edge_key IN (SELECT edge_key FROM temp._wai_merge_del_edges)`,
      ).run(baseSnapshotId);
      this.prep(
        `DELETE FROM evidence
         WHERE snapshot_id = ? AND subject_ref IN (SELECT 'edge:' || edge_key FROM temp._wai_merge_del_edges)`,
      ).run(baseSnapshotId);
      this.prep(
        `DELETE FROM unresolved_refs
         WHERE snapshot_id = ? AND from_file IN (SELECT file_path FROM temp._wai_merge_del_files)`,
      ).run(baseSnapshotId);
      this.prep(
        `DELETE FROM edges
         WHERE snapshot_id = ? AND edge_key IN (SELECT edge_key FROM temp._wai_merge_del_edges)`,
      ).run(baseSnapshotId);
      this.prep(
        `DELETE FROM symbol_sources
         WHERE snapshot_id = ? AND symbol_key IN (SELECT stable_symbol_key FROM temp._wai_merge_del_symbols)`,
      ).run(baseSnapshotId);
      this.prep(
        `DELETE FROM symbols
         WHERE snapshot_id = ? AND stable_symbol_key IN (SELECT stable_symbol_key FROM temp._wai_merge_del_symbols)`,
      ).run(baseSnapshotId);
      this.prep(
        `DELETE FROM snapshot_files
         WHERE snapshot_id = ? AND file_path IN (SELECT file_path FROM temp._wai_merge_del_files)`,
      ).run(baseSnapshotId);
      for (const table of [
        'snapshot_files',
        'symbols',
        'symbol_sources',
        'edges',
        'evidence',
        'edge_evidence',
        'unresolved_refs',
      ]) {
        this.prep(`UPDATE ${table} SET snapshot_id = ? WHERE snapshot_id = ?`).run(baseSnapshotId, newSnapshotId);
      }
      if (mtimeMsByFile && mtimeMsByFile.size > 0) {
        const pairs: Array<[string, number]> = [];
        for (const [filePath, mtimeMs] of mtimeMsByFile) pairs.push([filePath, mtimeMs]);
        this.prep(
          `UPDATE snapshot_files
           SET metrics_json = json_set(COALESCE(metrics_json, '{}'), '$.mtimeMs', json_extract(je.value, '$[1]'))
           FROM json_each(?) je
           WHERE snapshot_id = ? AND file_path = json_extract(je.value, '$[0]') AND file_path IN (SELECT file_path FROM temp._wai_merge_reused)`,
        ).run(JSON.stringify(pairs), baseSnapshotId);
      }
      this.prep('UPDATE index_snapshots SET storage_snapshot_id = ? WHERE snapshot_id = ?').run(
        baseSnapshotId,
        newSnapshotId,
      );
      this.db.exec(
        'DELETE FROM temp._wai_merge_reused; DELETE FROM temp._wai_merge_del_files; DELETE FROM temp._wai_merge_del_symbols; DELETE FROM temp._wai_merge_del_edges;',
      );
    });
    return { removedSymbolKeys };
  }

  snapshotDataCounts(snapshotId: string): { symbols: number; edges: number; evidence: number } {
    const one = (sql: string): number =>
      Number((this.prep(sql).get(snapshotId) as { n?: number } | undefined)?.n ?? 0);
    return {
      symbols: one('SELECT COUNT(*) AS n FROM symbols WHERE snapshot_id = ?'),
      edges: one('SELECT COUNT(*) AS n FROM edges WHERE snapshot_id = ?'),
      evidence: one('SELECT COUNT(*) AS n FROM evidence WHERE snapshot_id = ?'),
    };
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
    this.transaction(() => {
      this.db.exec(`
        CREATE TEMP TABLE IF NOT EXISTS _wai_copy_files(file_path TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS _wai_copy_symbol_keys(stable_symbol_key TEXT PRIMARY KEY);
        CREATE TEMP TABLE IF NOT EXISTS _wai_copy_edge_keys(edge_key TEXT PRIMARY KEY);
        DELETE FROM temp._wai_copy_files;
        DELETE FROM temp._wai_copy_symbol_keys;
        DELETE FROM temp._wai_copy_edge_keys;
      `);
      this.prep('INSERT OR IGNORE INTO temp._wai_copy_files SELECT value FROM json_each(?)').run(JSON.stringify(filePaths));
      this.prep(
        `INSERT OR IGNORE INTO temp._wai_copy_symbol_keys
         SELECT s.stable_symbol_key FROM symbols s
         JOIN temp._wai_copy_files f ON f.file_path = s.file_path
         WHERE s.snapshot_id = ?`,
      ).run(oldSnapshotId);
      this.prep(
        `INSERT OR IGNORE INTO temp._wai_copy_edge_keys
         SELECT e.edge_key FROM edges e
         WHERE e.snapshot_id = ? AND e.from_symbol_key IN (SELECT stable_symbol_key FROM temp._wai_copy_symbol_keys)`,
      ).run(oldSnapshotId);
      this.prep(
        `INSERT INTO snapshot_files (snapshot_id, file_path, blob_hash, language, file_status, size_bytes, line_count, metrics_json)
         SELECT ?, s.file_path, s.blob_hash, s.language, s.file_status, s.size_bytes, s.line_count, s.metrics_json
         FROM snapshot_files s JOIN temp._wai_copy_files f ON f.file_path = s.file_path
         WHERE s.snapshot_id = ?`,
      ).run(newSnapshotId, oldSnapshotId);
      if (mtimeMsByFile && mtimeMsByFile.size > 0) {
        const pairs: Array<[string, number]> = [];
        for (const [filePath, mtimeMs] of mtimeMsByFile) pairs.push([filePath, mtimeMs]);
        this.prep(
          `UPDATE snapshot_files
           SET metrics_json = json_set(COALESCE(metrics_json, '{}'), '$.mtimeMs', json_extract(je.value, '$[1]'))
           FROM json_each(?) je
           WHERE snapshot_id = ? AND file_path = json_extract(je.value, '$[0]')`,
        ).run(JSON.stringify(pairs), newSnapshotId);
      }
      const syms = this.prep(
        `INSERT INTO symbols
           (snapshot_id, stable_symbol_key, provider_symbol_id, file_path, name, qualified_name, kind, signature,
            start_line, start_column, end_line, end_column, analysis_level, resolution_status, identity_quality,
            parent_symbol_key, exported, metadata_json)
         SELECT ?, s.stable_symbol_key, s.provider_symbol_id, s.file_path, s.name, s.qualified_name, s.kind, s.signature,
            s.start_line, s.start_column, s.end_line, s.end_column, s.analysis_level, s.resolution_status, s.identity_quality,
            s.parent_symbol_key, s.exported, s.metadata_json
         FROM symbols s JOIN temp._wai_copy_files f ON f.file_path = s.file_path
         WHERE s.snapshot_id = ?`,
      ).run(newSnapshotId, oldSnapshotId);
      counts.symbols += Number(syms.changes);
      this.prep(
        `INSERT INTO symbol_sources
           (snapshot_id, symbol_key, provider_id, provider_version, provider_symbol_id, origin, analysis_level,
            identity_quality, evidence_id, details_json)
         SELECT ?, ss.symbol_key, ss.provider_id, ss.provider_version, ss.provider_symbol_id, ss.origin, ss.analysis_level,
            ss.identity_quality, ss.evidence_id, ss.details_json
         FROM symbol_sources ss
         WHERE ss.snapshot_id = ? AND ss.symbol_key IN (SELECT stable_symbol_key FROM temp._wai_copy_symbol_keys)`,
      ).run(newSnapshotId, oldSnapshotId);
      const edges = this.prep(
        `INSERT INTO edges
           (snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
            resolution_status, type_only, re_export, evidence_id, metadata_json)
         SELECT ?, e.edge_key, e.from_symbol_key, e.to_symbol_key, e.to_ref, e.relation, e.origin, e.confidence,
            e.resolution_status, e.type_only, e.re_export, e.evidence_id, e.metadata_json
         FROM edges e
         WHERE e.snapshot_id = ? AND e.edge_key IN (SELECT edge_key FROM temp._wai_copy_edge_keys)`,
      ).run(newSnapshotId, oldSnapshotId);
      counts.edges += Number(edges.changes);
      const evidence = this.prep(
        `INSERT INTO evidence
           (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level, provider_id,
            provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
         SELECT ?, ev.evidence_id, ev.subject_ref, ev.predicate, ev.object_ref, ev.source, ev.analysis_level,
            ev.provider_id, ev.provider_version, ev.confidence, ev.resolution_status, ev.evidence_location,
            ev.details_json, ev.created_at
         FROM evidence ev
         WHERE ev.snapshot_id = ?
           AND ev.subject_ref IN (SELECT 'edge:' || edge_key FROM temp._wai_copy_edge_keys)`,
      ).run(newSnapshotId, oldSnapshotId);
      counts.evidence += Number(evidence.changes);
      this.prep(
        `INSERT INTO edge_evidence
           (snapshot_id, edge_key, evidence_id, provider_id, provider_version, origin, analysis_level,
            resolution_status, confidence, evidence_location, details_json)
         SELECT ?, ee.edge_key, ee.evidence_id, ee.provider_id, ee.provider_version, ee.origin, ee.analysis_level,
            ee.resolution_status, ee.confidence, ee.evidence_location, ee.details_json
         FROM edge_evidence ee
         WHERE ee.snapshot_id = ? AND ee.edge_key IN (SELECT edge_key FROM temp._wai_copy_edge_keys)`,
      ).run(newSnapshotId, oldSnapshotId);
      this.prep(
        `INSERT INTO unresolved_refs
           (snapshot_id, ref_id, from_symbol_key, from_file, language, relation, ref_name, ref_qualifier,
            module_specifier, line, column, candidates_json, status, provider_id, evidence_id)
         SELECT ?, ur.ref_id, ur.from_symbol_key, ur.from_file, ur.language, ur.relation, ur.ref_name, ur.ref_qualifier,
            ur.module_specifier, ur.line, ur.column, ur.candidates_json, ur.status, ur.provider_id, ur.evidence_id
         FROM unresolved_refs ur JOIN temp._wai_copy_files f ON f.file_path = ur.from_file
         WHERE ur.snapshot_id = ?`,
      ).run(newSnapshotId, oldSnapshotId);
      this.db.exec('DELETE FROM temp._wai_copy_files; DELETE FROM temp._wai_copy_symbol_keys; DELETE FROM temp._wai_copy_edge_keys;');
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
    this.prep(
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
    this.prep(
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
    const dataSnapshotId = snapshot.storage_snapshot_id ?? snapshotId;
    let published = false;
    this.transaction(() => {
      const res = this.prep(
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
      const previousActive = this.prep(
        `SELECT COALESCE(s.storage_snapshot_id, a.snapshot_id) AS data_id
         FROM active_snapshots a JOIN index_snapshots s ON s.snapshot_id = a.snapshot_id
         WHERE a.workspace_id = ?`,
      ).get(snapshot.workspace_id) as { data_id?: string } | undefined;
      if (previousActive?.data_id && previousActive.data_id !== dataSnapshotId) {
        this.prep(
            `INSERT OR IGNORE INTO evidence
               (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level,
                provider_id, provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
             SELECT ?, evidence_id, subject_ref, predicate, object_ref, source, analysis_level,
                    provider_id, provider_version, confidence, resolution_status, evidence_location, details_json, created_at
             FROM evidence WHERE snapshot_id = ? AND source = 'runtime'`,
          )
          .run(dataSnapshotId, previousActive.data_id);
      }
      this.prep(
          `INSERT INTO active_snapshots (workspace_id, snapshot_id, updated_at) VALUES (?, ?, ?)
           ON CONFLICT(workspace_id) DO UPDATE SET snapshot_id = excluded.snapshot_id, updated_at = excluded.updated_at`,
        )
        .run(snapshot.workspace_id, snapshotId, now);
      this.prep(
          `UPDATE workspaces SET dirty = 0, last_git_stamp = ?, last_checked_at = ?, last_indexed_at = ?
           WHERE workspace_id = ?`,
        )
        .run(git.stamp, now, now, snapshot.workspace_id);
      if (changes) {
        this.prep('DELETE FROM workspace_changes WHERE snapshot_id = ?').run(dataSnapshotId);
        const insertChange = this.prep(
          `INSERT INTO workspace_changes
             (snapshot_id, workspace_id, baseline_snapshot_id, file_path, change_kind, old_path, old_blob_hash, new_blob_hash)
           VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
        );
        for (const row of changes.rows) {
          insertChange.run(
            dataSnapshotId,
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

  private deleteSnapshotData(snapshotId: string): void {
    for (const table of [
      'snapshot_files',
      'symbols',
      'symbol_sources',
      'edges',
      'evidence',
      'edge_evidence',
      'unresolved_refs',
      'definition_deltas',
      'workspace_changes',
      'graph_projections',
    ]) {
      this.prep(`DELETE FROM ${table} WHERE snapshot_id = ?`).run(snapshotId);
    }
  }

  fail(snapshotId: string, reason: string): boolean {
    const now = new Date().toISOString();
    return this.transaction(() => {
      const res = this.prep(
          `UPDATE index_snapshots SET status = 'failed', failure_reason = ?, completed_at = ?
           WHERE snapshot_id = ? AND status = 'building'`,
        )
        .run(reason.slice(0, 500), now, snapshotId);
      if (Number(res.changes) > 0) this.deleteSnapshotData(snapshotId);
      return Number(res.changes) > 0;
    });
  }

  recoverOnBoot(): number {
    const now = new Date().toISOString();
    return this.transaction(() => {
      const building = this.prep("SELECT snapshot_id FROM index_snapshots WHERE status = 'building'").all() as Array<{
        snapshot_id: string;
      }>;
      for (const row of building) this.deleteSnapshotData(row.snapshot_id);
      const res = this.prep(
          `UPDATE index_snapshots SET status = 'failed', failure_reason = 'daemon-restart', completed_at = ?
           WHERE status = 'building'`,
        )
        .run(now);
      return Number(res.changes);
    });
  }

  withDataSnapshot(row: SnapshotRow): SnapshotRow {
    const storage = row.storage_snapshot_id ?? row.snapshot_id;
    return { ...row, public_snapshot_id: row.snapshot_id, storage_snapshot_id: storage, snapshot_id: storage };
  }

  activeSnapshot(workspaceId = 'baseline'): SnapshotRow | null {
    const row = this.prep(
        `SELECT s.* FROM active_snapshots a JOIN index_snapshots s ON s.snapshot_id = a.snapshot_id
         WHERE a.workspace_id = ?`,
      )
      .get(workspaceId);
    return row ? this.withDataSnapshot(row as unknown as SnapshotRow) : null;
  }

  buildingSnapshot(workspaceId = 'baseline'): SnapshotRow | null {
    const row = this.prep("SELECT * FROM index_snapshots WHERE workspace_id = ? AND status = 'building' LIMIT 1")
      .get(workspaceId);
    return row ? (row as unknown as SnapshotRow) : null;
  }

  getSnapshot(snapshotId: string): SnapshotRow | null {
    if (!SNAPSHOT_ID_RE.test(snapshotId)) return null;
    const row = this.prep('SELECT * FROM index_snapshots WHERE snapshot_id = ?').get(snapshotId);
    return row ? (row as unknown as SnapshotRow) : null;
  }

  listSnapshots(workspaceId = 'baseline', limit = 50): SnapshotRow[] {
    const rows = this.prep('SELECT * FROM index_snapshots WHERE workspace_id = ? ORDER BY created_at DESC LIMIT ?')
      .all(workspaceId, limit);
    return rows as unknown as SnapshotRow[];
  }

  applyRetention(retainPerWorkspace = 2, nowMs = Date.now()): void {
    const workspaces = this.prep('SELECT DISTINCT workspace_id FROM index_snapshots').all() as { workspace_id: string }[];
    for (const ws of workspaces) {
      const rows = this.prep(
          `SELECT snapshot_id FROM index_snapshots WHERE workspace_id = ? AND status IN ('ready','partial')
           ORDER BY completed_at DESC, created_at DESC LIMIT ?`,
        )
        .all(ws.workspace_id, retainPerWorkspace) as { snapshot_id: string }[];
      const keep = new Set(rows.map((r) => r.snapshot_id));
      const active = this.prep('SELECT snapshot_id FROM active_snapshots WHERE workspace_id = ?')
        .get(ws.workspace_id) as { snapshot_id?: string } | undefined;
      if (active?.snapshot_id) keep.add(active.snapshot_id);
      if (keep.size > 0) {
        const placeholders = [...keep].map(() => '?').join(',');
        const storageRows = this.prep(
          `SELECT DISTINCT COALESCE(storage_snapshot_id, snapshot_id) AS sid
           FROM index_snapshots WHERE snapshot_id IN (${placeholders})`,
        ).all(...keep) as Array<{ sid: string }>;
        for (const row of storageRows) keep.add(row.sid);
      }
      if (keep.size === 0) continue;
      const placeholders = [...keep].map(() => '?').join(',');
      this.prep(
          `DELETE FROM index_snapshots WHERE workspace_id = ? AND status IN ('ready','partial') AND snapshot_id NOT IN (${placeholders})`,
        )
        .run(ws.workspace_id, ...keep);
    }
    const cutoff = new Date(nowMs - 24 * 60 * 60 * 1000).toISOString();
    this.prep("DELETE FROM index_snapshots WHERE status IN ('failed','building') AND created_at < ?")
      .run(cutoff);
    pruneGraphProjections(this.db);
  }
}
