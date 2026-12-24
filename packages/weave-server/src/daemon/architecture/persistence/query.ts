import type { DatabaseSync } from 'node:sqlite';
import type { SnapshotRow } from './snapshot-store.js';

export function encodeCursor(value: Record<string, unknown>): string {
  return Buffer.from(JSON.stringify(value), 'utf8').toString('base64url');
}

export function decodeCursor(cursor: string | null | undefined): Record<string, unknown> | null {
  if (!cursor) return null;
  try {
    const parsed: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

export interface ArchitectureCounts {
  files: number;
  filesPresent: number;
  packages: number;
  symbols: number;
  edges: number;
  unresolvedEdges: number;
  parseFailures: number;
  skippedSensitive: number;
  skippedLarge: number;
  skippedBinary: number;
  evidence: number;
}

export function snapshotCounts(db: DatabaseSync, snapshotId: string): ArchitectureCounts {
  const one = (sql: string): number => {
    const row = db.prepare(sql).get(snapshotId) as { n?: number } | undefined;
    return Number(row?.n ?? 0);
  };
  const files = one('SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ?');
  const packages = one(
    "SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND (file_path = 'package.json' OR file_path LIKE '%/package.json')",
  );
  return {
    files,
    filesPresent: one("SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'"),
    packages,
    symbols: one('SELECT COUNT(*) AS n FROM symbols WHERE snapshot_id = ?'),
    edges: one('SELECT COUNT(*) AS n FROM edges WHERE snapshot_id = ?'),
    unresolvedEdges: one(
      "SELECT COUNT(*) AS n FROM edges WHERE snapshot_id = ? AND resolution_status <> 'resolved'",
    ),
    parseFailures: one(
      "SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status IN ('error','unreadable')",
    ),
    skippedSensitive: one(
      "SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'skipped-sensitive'",
    ),
    skippedLarge: one(
      "SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'skipped-large'",
    ),
    skippedBinary: one(
      "SELECT COUNT(*) AS n FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'skipped-binary'",
    ),
    evidence: one('SELECT COUNT(*) AS n FROM evidence WHERE snapshot_id = ?'),
  };
}

export interface SymbolRow {
  stable_symbol_key: string;
  provider_symbol_id: string | null;
  file_path: string;
  name: string;
  qualified_name: string | null;
  kind: string;
  signature: string | null;
  start_line: number;
  start_column: number;
  end_line: number;
  end_column: number;
  analysis_level: string;
  resolution_status: string;
}

export function toSymbolItem(row: SymbolRow): Record<string, unknown> {
  return {
    stableSymbolKey: row.stable_symbol_key,
    providerSymbolId: row.provider_symbol_id,
    filePath: row.file_path,
    name: row.name,
    qualifiedName: row.qualified_name,
    kind: row.kind,
    signature: row.signature,
    startLine: row.start_line,
    startColumn: row.start_column,
    endLine: row.end_line,
    endColumn: row.end_column,
    analysisLevel: row.analysis_level,
    resolutionStatus: row.resolution_status,
  };
}

export interface SymbolSearchParams {
  query: string;
  file?: string;
  kind?: string;
  limit: number;
  cursor?: string | null;
}

export function searchSymbols(
  db: DatabaseSync,
  snapshotId: string,
  params: SymbolSearchParams,
): { items: Record<string, unknown>[]; nextCursor: string | null } {
  const useFts = params.query.length >= 3 && /^[A-Za-z0-9_$.]+$/.test(params.query);
  const prefix = useFts ? 's.' : '';
  const clauses: string[] = [];
  const args: Array<string | number> = [];
  if (useFts) {
    clauses.push('symbols_fts.snapshot_id = ?', 'symbols_fts MATCH ?');
    args.push(snapshotId, `{name qualified_name} : "${params.query}"`);
  } else {
    clauses.push('snapshot_id = ?', '(name LIKE ? OR qualified_name LIKE ?)');
    args.push(snapshotId, `%${params.query}%`, `%${params.query}%`);
  }
  if (params.file) {
    clauses.push(`${prefix}file_path = ?`);
    args.push(params.file);
  }
  if (params.kind) {
    clauses.push(`${prefix}kind = ?`);
    args.push(params.kind);
  }
  const cursor = decodeCursor(params.cursor);
  const from = useFts ? 'symbols_fts JOIN symbols s ON s.rowid = symbols_fts.rowid' : 'symbols';
  const rankExpr = `CASE WHEN ${prefix}name = ? THEN 0 WHEN ${prefix}qualified_name = ? THEN 1 ELSE 2 END`;
  const outerClauses: string[] = [];
  const outerArgs: Array<string | number> = [];
  if (cursor && typeof cursor.file === 'string' && typeof cursor.key === 'string' && typeof cursor.line === 'number') {
    if (typeof cursor.rank === 'number') {
      outerClauses.push(
        '(_rank > ? OR (_rank = ? AND (file_path > ? OR (file_path = ? AND start_line > ?) OR (file_path = ? AND start_line = ? AND stable_symbol_key > ?))))',
      );
      outerArgs.push(
        cursor.rank,
        cursor.rank,
        cursor.file,
        cursor.file,
        cursor.line,
        cursor.file,
        cursor.line,
        cursor.key,
      );
    } else {
      outerClauses.push(
        '(file_path > ? OR (file_path = ? AND start_line > ?) OR (file_path = ? AND start_line = ? AND stable_symbol_key > ?))',
      );
      outerArgs.push(cursor.file, cursor.file, cursor.line, cursor.file, cursor.line, cursor.key);
    }
  }
  const where = outerClauses.length > 0 ? ` WHERE ${outerClauses.join(' AND ')}` : '';
  const rows = db
    .prepare(
      `SELECT * FROM (
         SELECT ${useFts ? 's.*' : '*'}, ${rankExpr} AS _rank
         FROM ${from} WHERE ${clauses.join(' AND ')}
       ) sub${where}
       ORDER BY _rank ASC, file_path ASC, start_line ASC, stable_symbol_key ASC LIMIT ?`,
    )
    .all(params.query, params.query, ...args, ...outerArgs, params.limit + 1) as unknown as Array<
    SymbolRow & { _rank?: number }
  >;
  const page = rows.slice(0, params.limit);
  const last = page[page.length - 1];
  const nextCursor =
    rows.length > params.limit && last
      ? encodeCursor({
          ...(typeof last._rank === 'number' ? { rank: last._rank } : {}),
          file: last.file_path,
          line: last.start_line,
          key: last.stable_symbol_key,
        })
      : null;
  return { items: page.map(toSymbolItem), nextCursor };
}

export interface SnapshotFileRow {
  file_path: string;
  blob_hash: string;
  language: string | null;
  file_status: string;
  size_bytes: number;
  line_count: number | null;
  metrics_json: string | null;
}

export function listSnapshotFiles(
  db: DatabaseSync,
  snapshotId: string,
  opts: { status?: string; limit: number; cursor?: string | null },
): { items: Record<string, unknown>[]; nextCursor: string | null } {
  const clauses = ['snapshot_id = ?'];
  const args: Array<string | number> = [snapshotId];
  if (opts.status) {
    clauses.push('file_status = ?');
    args.push(opts.status);
  }
  if (opts.cursor) {
    clauses.push('file_path > ?');
    args.push(opts.cursor);
  }
  const rows = db
    .prepare(`SELECT * FROM snapshot_files WHERE ${clauses.join(' AND ')} ORDER BY file_path ASC LIMIT ?`)
    .all(...args, opts.limit + 1) as unknown as SnapshotFileRow[];
  const page = rows.slice(0, opts.limit);
  const nextCursor = rows.length > opts.limit ? page[page.length - 1]!.file_path : null;
  return {
    items: page.map((row) => ({
      filePath: row.file_path,
      blobHash: row.blob_hash,
      language: row.language,
      fileStatus: row.file_status,
      sizeBytes: row.size_bytes,
      lineCount: row.line_count,
      metrics: row.metrics_json ? JSON.parse(row.metrics_json) : null,
    })),
    nextCursor,
  };
}

export function listSnapshotSymbols(
  db: DatabaseSync,
  snapshotId: string,
  opts: { file?: string; limit: number; cursor?: string | null },
): { items: Record<string, unknown>[]; nextCursor: string | null } {
  const clauses = ['snapshot_id = ?'];
  const args: Array<string | number> = [snapshotId];
  if (opts.file) {
    clauses.push('file_path = ?');
    args.push(opts.file);
  }
  const cursor = decodeCursor(opts.cursor);
  if (cursor && typeof cursor.file === 'string' && typeof cursor.key === 'string' && typeof cursor.line === 'number') {
    clauses.push('(file_path > ? OR (file_path = ? AND start_line > ?) OR (file_path = ? AND start_line = ? AND stable_symbol_key > ?))');
    args.push(cursor.file, cursor.file, cursor.line, cursor.file, cursor.line, cursor.key);
  }
  const rows = db
    .prepare(
      `SELECT * FROM symbols WHERE ${clauses.join(' AND ')}
       ORDER BY file_path ASC, start_line ASC, stable_symbol_key ASC LIMIT ?`,
    )
    .all(...args, opts.limit + 1) as unknown as SymbolRow[];
  const page = rows.slice(0, opts.limit);
  const nextCursor =
    rows.length > opts.limit && page.length > 0
      ? encodeCursor({
          file: page[page.length - 1]!.file_path,
          line: page[page.length - 1]!.start_line,
          key: page[page.length - 1]!.stable_symbol_key,
        })
      : null;
  return { items: page.map(toSymbolItem), nextCursor };
}

export function listSnapshotEdges(
  db: DatabaseSync,
  snapshotId: string,
  opts: {
    from?: string;
    to?: string;
    relation?: string;
    resolutionStatus?: string;
    limit: number;
    cursor?: string | null;
  },
): { items: Record<string, unknown>[]; nextCursor: string | null } {
  const clauses = ['snapshot_id = ?'];
  const args: Array<string | number> = [snapshotId];
  if (opts.from) {
    clauses.push('from_symbol_key = ?');
    args.push(opts.from);
  }
  if (opts.to) {
    clauses.push('(to_symbol_key = ? OR to_ref = ?)');
    args.push(opts.to, opts.to);
  }
  if (opts.relation) {
    clauses.push('relation = ?');
    args.push(opts.relation);
  }
  if (opts.resolutionStatus) {
    clauses.push('resolution_status = ?');
    args.push(opts.resolutionStatus);
  }
  if (opts.cursor) {
    clauses.push('edge_key > ?');
    args.push(opts.cursor);
  }
  const rows = db
    .prepare(`SELECT * FROM edges WHERE ${clauses.join(' AND ')} ORDER BY edge_key ASC LIMIT ?`)
    .all(...args, opts.limit + 1) as unknown as Record<string, unknown>[];
  const page = rows.slice(0, opts.limit);
  const nextCursor = rows.length > opts.limit ? String(page[page.length - 1]!.edge_key) : null;
  return {
    items: page.map((row) => ({
      edgeKey: row.edge_key,
      fromSymbolKey: row.from_symbol_key,
      toSymbolKey: row.to_symbol_key,
      toRef: row.to_ref,
      relation: row.relation,
      origin: row.origin,
      confidence: row.confidence,
      resolutionStatus: row.resolution_status,
      evidenceId: row.evidence_id,
      metadata: row.metadata_json ? JSON.parse(String(row.metadata_json)) : null,
    })),
    nextCursor,
  };
}

export function queryEvidence(
  db: DatabaseSync,
  snapshotId: string,
  opts: {
    subjectRef?: string;
    predicate?: string;
    source?: string;
    ids?: string[];
    limit: number;
    cursor?: string | null;
  },
): { items: Record<string, unknown>[]; nextCursor: string | null } {
  const clauses = ['snapshot_id = ?'];
  const args: Array<string | number> = [snapshotId];
  if (opts.subjectRef) {
    clauses.push('subject_ref = ?');
    args.push(opts.subjectRef);
  }
  if (opts.predicate) {
    clauses.push('predicate = ?');
    args.push(opts.predicate);
  }
  if (opts.source) {
    clauses.push('source = ?');
    args.push(opts.source);
  }
  if (opts.ids && opts.ids.length > 0) {
    clauses.push(`evidence_id IN (${opts.ids.map(() => '?').join(',')})`);
    args.push(...opts.ids);
  }
  if (opts.cursor) {
    clauses.push('evidence_id > ?');
    args.push(opts.cursor);
  }
  const rows = db
    .prepare(`SELECT * FROM evidence WHERE ${clauses.join(' AND ')} ORDER BY evidence_id ASC LIMIT ?`)
    .all(...args, opts.limit + 1) as unknown as Record<string, unknown>[];
  const page = rows.slice(0, opts.limit);
  const nextCursor = rows.length > opts.limit ? String(page[page.length - 1]!.evidence_id) : null;
  return {
    items: page.map((row) => ({
      evidenceId: row.evidence_id,
      subjectRef: row.subject_ref,
      predicate: row.predicate,
      objectRef: row.object_ref,
      source: row.source,
      analysisLevel: row.analysis_level,
      providerId: row.provider_id,
      providerVersion: row.provider_version,
      confidence: row.confidence,
      resolutionStatus: row.resolution_status,
      evidenceLocation: row.evidence_location,
      details: row.details_json ? JSON.parse(String(row.details_json)) : null,
      createdAt: row.created_at,
    })),
    nextCursor,
  };
}

export function snapshotSummary(row: SnapshotRow): Record<string, unknown> {
  return {
    snapshotId: row.public_snapshot_id ?? row.snapshot_id,
    workspaceId: row.workspace_id,
    status: row.status,
    createdAt: row.created_at,
    completedAt: row.completed_at,
    manifestHash: row.manifest_hash,
    headCommit: row.head_commit,
    dirtyTree: Boolean(row.dirty_tree),
    degradedReasons: row.degraded_reasons_json ? JSON.parse(row.degraded_reasons_json) : [],
    stats: row.stats_json ? JSON.parse(row.stats_json) : null,
  };
}
