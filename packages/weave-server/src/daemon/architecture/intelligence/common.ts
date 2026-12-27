import type { DatabaseSync } from 'node:sqlite';
import type { AnalysisLevel, ArchitectureModule, KnowledgeStatus, ResolutionStatus } from '@weavecode/core';
import { matchesAnyGlob } from '../knowledge/glob.js';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import { ArchitectureError } from '../service-errors.js';

export interface EdgeRow {
  edge_key: string;
  from_symbol_key: string;
  to_symbol_key: string | null;
  to_ref: string | null;
  relation: string;
  origin: string | null;
  confidence: number;
  resolution_status: ResolutionStatus;
  evidence_id: string | null;
  from_file: string | null;
  to_file: string | null;
  from_level: string | null;
  to_level: string | null;
  evidence_location?: string | null;
}

export function isTestPath(file: string): boolean {
  return /(^|\/)(__tests__\/|.*\.(test|spec)\.[cm]?[jt]sx?$)/.test(file);
}

export function testStem(file: string): string {
  return file.replace(/\.(test|spec)\.[cm]?[jt]sx?$/, '').replace(/^(.+)\/__tests__\//, '$1/');
}

export function normalizeRelPath(raw: string): string {
  const cleaned = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!cleaned || cleaned.startsWith('/') || cleaned.split('/').includes('..')) {
    throw new ArchitectureError('unsupported-path', 400, 'Unsupported path');
  }
  return cleaned;
}

export function normalizeRelPaths(raw: readonly unknown[] | undefined): string[] {
  if (!raw) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map(normalizeRelPath))];
}

export function moduleForFile(file: string, modules: readonly ArchitectureModule[]): ArchitectureModule | null {
  return modules.find((m) => matchesAnyGlob(file, m.includedPaths) && !matchesAnyGlob(file, m.excludedPaths)) ?? null;
}

export function parseDegraded(row: SnapshotRow): string[] {
  if (!row.degraded_reasons_json) return [];
  try {
    const parsed: unknown = JSON.parse(row.degraded_reasons_json);
    return Array.isArray(parsed) ? parsed.filter((x): x is string => typeof x === 'string') : [];
  } catch {
    return [];
  }
}

export function edgeLevel(row: EdgeRow): AnalysisLevel | null {
  const level = row.from_level ?? row.to_level;
  return level === 'syntax' || level === 'static-semantic' || level === 'build-aware' || level === 'runtime-evidence'
    ? level
    : null;
}

export interface EdgeMatchFilter {
  fromSymbolKeys?: string[];
  toSymbolKeys?: string[];
  fromFiles?: string[];
  toFiles?: string[];
  excludeDocumentation?: boolean;
  includeEvidenceLocation?: boolean;
}

function symbolKeysInFiles(db: DatabaseSync, snapshotId: string, files: string[] | undefined): string[] {
  if (!files || files.length === 0) return [];
  const unique = [...new Set(files.filter((v) => v.length > 0))];
  const keys: string[] = [];
  for (let i = 0; i < unique.length; i += 300) {
    const chunk = unique.slice(i, i + 300);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT stable_symbol_key FROM symbols WHERE snapshot_id = ? AND file_path IN (${placeholders})`)
      .all(snapshotId, ...chunk) as Array<{ stable_symbol_key: string }>;
    for (const row of rows) keys.push(row.stable_symbol_key);
  }
  return keys;
}

export function loadEdgesFor(db: DatabaseSync, snapshotId: string, filter: EdgeMatchFilter): EdgeRow[] {
  const out = new Map<string, EdgeRow>();
  const docClause = filter.excludeDocumentation ? " AND COALESCE(e.origin, '') <> 'documentation'" : '';
  const withEvidence = filter.includeEvidenceLocation !== false;
  const select = `SELECT e.edge_key, e.from_symbol_key, e.to_symbol_key, e.to_ref, e.relation, e.origin, e.confidence,
              e.resolution_status, e.evidence_id,
              fs.file_path AS from_file, ts.file_path AS to_file,
              fs.analysis_level AS from_level, ts.analysis_level AS to_level,
              ${withEvidence ? 'ev.evidence_location' : 'NULL'} AS evidence_location
       FROM edges e
       LEFT JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
       ${withEvidence ? 'LEFT JOIN evidence ev ON ev.snapshot_id = e.snapshot_id AND ev.evidence_id = e.evidence_id' : ''}`;
  const add = (column: string, values: string[]): void => {
    if (values.length === 0) return;
    const unique = [...new Set(values)];
    for (let i = 0; i < unique.length; i += 300) {
      const chunk = unique.slice(i, i + 300);
      const placeholders = chunk.map(() => '?').join(',');
      const rows = db
        .prepare(`${select} WHERE e.snapshot_id = ? AND ${column} IN (${placeholders})${docClause}`)
        .all(snapshotId, ...chunk) as unknown as EdgeRow[];
      for (const row of rows) out.set(row.edge_key, row);
    }
  };
  add('e.from_symbol_key', [
    ...(filter.fromSymbolKeys ?? []),
    ...symbolKeysInFiles(db, snapshotId, filter.fromFiles),
  ]);
  add('e.to_symbol_key', [
    ...(filter.toSymbolKeys ?? []),
    ...symbolKeysInFiles(db, snapshotId, filter.toFiles),
  ]);
  return [...out.values()].sort((a, b) => a.edge_key.localeCompare(b.edge_key));
}

const UNRESOLVED_PREFILTER_STEM_LIMIT = 32;

export function loadUnresolvedEdgesTargetingFiles(
  db: DatabaseSync,
  snapshotId: string,
  files: readonly string[],
  excludeDocumentation = false,
): EdgeRow[] {
  const uniqueFiles = [...new Set(files)];
  if (uniqueFiles.length === 0) return [];
  const inputFiles = new Set(uniqueFiles);
  const stems = new Set(uniqueFiles.map((f) => f.replace(/\.[^./]+$/, '').split('/').pop() ?? f));
  const suffixes = new Set<string>();
  for (const file of uniqueFiles) {
    for (let i = file.indexOf('/'); i !== -1; i = file.indexOf('/', i + 1)) {
      suffixes.add(file.slice(i + 1));
    }
  }
  const docClause = excludeDocumentation ? " AND COALESCE(u.origin, '') <> 'documentation'" : '';
  const params: Array<string | number> = [snapshotId];
  let prefilter = '';
  const stemList = [...stems];
  if (stemList.length <= UNRESOLVED_PREFILTER_STEM_LIMIT) {
    const normalizedRef = "CASE WHEN substr(u.to_ref, 1, 2) = './' THEN substr(u.to_ref, 3) ELSE u.to_ref END";
    const haystack = `/${uniqueFiles.join('//')}/`;
    const stemClauses = stemList.map(() => `${normalizedRef} = ? OR substr(${normalizedRef}, ?) = ?`);
    prefilter = ` AND (instr(?, '/' || u.to_ref || '/') > 0 OR instr(?, '/' || ${normalizedRef} || '/') > 0${stemClauses.length > 0 ? ` OR ${stemClauses.join(' OR ')}` : ''})`;
    params.push(haystack, haystack);
    for (const stem of stemList) params.push(stem, -(stem.length + 1), `/${stem}`);
  }
  const rows = db
    .prepare(
      `SELECT u.edge_key, u.from_symbol_key, u.to_ref, u.relation, u.origin, u.confidence,
              u.resolution_status, u.evidence_id
       FROM edges u INDEXED BY idx_edges_unresolved
       WHERE u.snapshot_id = ? AND u.resolution_status <> 'resolved' AND u.to_ref IS NOT NULL${docClause}${prefilter}`,
    )
    .all(...params) as unknown as Array<{
    edge_key: string;
    from_symbol_key: string;
    to_ref: string;
    relation: string;
    origin: string | null;
    confidence: number;
    resolution_status: ResolutionStatus;
    evidence_id: string | null;
  }>;
  const matched = rows.filter((row) => {
    const normalized = row.to_ref.replace(/^\.\//, '');
    return inputFiles.has(row.to_ref) ||
      suffixes.has(normalized) ||
      stems.has(normalized.split('/').pop() ?? '');
  });
  if (matched.length === 0) return [];
  const symbols = new Map<string, { file_path: string; analysis_level: string }>();
  const symbolKeys = [...new Set(matched.map((row) => row.from_symbol_key))];
  for (let i = 0; i < symbolKeys.length; i += 300) {
    const chunk = symbolKeys.slice(i, i + 300);
    const placeholders = chunk.map(() => '?').join(',');
    const symbolRows = db
      .prepare(
        `SELECT stable_symbol_key, file_path, analysis_level
         FROM symbols WHERE snapshot_id = ? AND stable_symbol_key IN (${placeholders})`,
      )
      .all(snapshotId, ...chunk) as unknown as Array<{
      stable_symbol_key: string;
      file_path: string;
      analysis_level: string;
    }>;
    for (const symbol of symbolRows) symbols.set(symbol.stable_symbol_key, symbol);
  }
  return matched
    .map((row): EdgeRow => {
      const symbol = symbols.get(row.from_symbol_key);
      return {
        edge_key: row.edge_key,
        from_symbol_key: row.from_symbol_key,
        to_symbol_key: null,
        to_ref: row.to_ref,
        relation: row.relation,
        origin: row.origin,
        confidence: row.confidence,
        resolution_status: row.resolution_status,
        evidence_id: row.evidence_id,
        from_file: symbol?.file_path ?? null,
        to_file: null,
        from_level: symbol?.analysis_level ?? null,
        to_level: null,
      };
    })
    .sort((a, b) => (a.edge_key < b.edge_key ? -1 : a.edge_key > b.edge_key ? 1 : 0));
}

export function semanticCoverageByLevel(db: DatabaseSync, snapshotId: string): Partial<Record<AnalysisLevel, number>> {
  const rows = db
    .prepare(
      `SELECT COALESCE(analysis_level, 'syntax') AS level, COUNT(*) AS n
       FROM evidence WHERE snapshot_id = ? GROUP BY COALESCE(analysis_level, 'syntax')`,
    )
    .all(snapshotId) as Array<{ level: string; n: number }>;
  const out: Partial<Record<AnalysisLevel, number>> = {};
  for (const row of rows) {
    if (row.level === 'syntax' || row.level === 'static-semantic' || row.level === 'build-aware' || row.level === 'runtime-evidence') {
      out[row.level] = Number(row.n);
    }
  }
  return out;
}

export function evidenceRefOf(row: EdgeRow): { key: string; source: string; location?: { file: string; line?: number } } | null {
  if (!row.evidence_id) return null;
  return {
    key: row.evidence_id,
    source: row.from_level === 'syntax' || row.from_level === null ? 'ast' : 'compiler',
    ...(row.from_file ? { location: { file: row.from_file } } : {}),
  };
}

export interface RuntimeEvidenceRow {
  evidence_id: string;
  subject_ref: string;
  predicate: string;
  object_ref: string | null;
  evidence_location: string | null;
  confidence: number;
  created_at: string;
}

export interface RuntimeEvidenceSummary {
  evidenceId: string;
  subjectRef: string;
  predicate: string;
  objectRef: string | null;
  location: string | null;
  confidence: number;
  analysisLevel: 'runtime-evidence';
  evidenceLevel: 'runtime-evidence';
  createdAt: string;
}

export function loadRuntimeEvidence(db: DatabaseSync, snapshotId: string, limit = 500): RuntimeEvidenceRow[] {
  return db
    .prepare(
      `SELECT evidence_id, subject_ref, predicate, object_ref, evidence_location, confidence, created_at
       FROM evidence WHERE snapshot_id = ? AND source = 'runtime'
       ORDER BY created_at DESC, evidence_id ASC LIMIT ?`,
    )
    .all(snapshotId, limit) as unknown as RuntimeEvidenceRow[];
}

export function relevantRuntimeEvidence(
  rows: readonly RuntimeEvidenceRow[],
  hints: Iterable<string>,
): RuntimeEvidenceSummary[] {
  const normalized = [...new Set([...hints].map((hint) => hint.trim().toLowerCase()).filter(Boolean))];
  if (normalized.length === 0) return [];
  const matches = (row: RuntimeEvidenceRow): boolean => {
    const refs = [row.subject_ref, row.object_ref ?? ''].map((ref) => ref.toLowerCase());
    for (const hint of normalized) {
      for (const ref of refs) {
        if (!ref) continue;
        if (ref === hint || ref.startsWith(`${hint}:`) || ref.startsWith(`${hint}#`)) return true;
      }
    }
    return false;
  };
  return rows
    .filter(matches)
    .slice(0, 80)
    .map((row) => ({
      evidenceId: row.evidence_id,
      subjectRef: row.subject_ref,
      predicate: row.predicate,
      objectRef: row.object_ref,
      location: row.evidence_location,
      confidence: row.confidence,
      analysisLevel: 'runtime-evidence',
      evidenceLevel: 'runtime-evidence',
      createdAt: row.created_at,
    }));
}

export function knowledgeStatusOf(value: string | undefined | null): KnowledgeStatus {
  return value === 'approved' ||
    value === 'proposed' ||
    value === 'inferred' ||
    value === 'deprecated' ||
    value === 'observed'
    ? value
    : 'observed';
}
