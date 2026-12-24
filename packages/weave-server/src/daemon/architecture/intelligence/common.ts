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

export function loadEdges(db: DatabaseSync, snapshotId: string, limit = 200_000): EdgeRow[] {
  return db
    .prepare(
      `SELECT e.edge_key, e.from_symbol_key, e.to_symbol_key, e.to_ref, e.relation, e.origin, e.confidence,
              e.resolution_status, e.evidence_id,
              fs.file_path AS from_file, ts.file_path AS to_file,
              fs.analysis_level AS from_level, ts.analysis_level AS to_level
       FROM edges e
       LEFT JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
       WHERE e.snapshot_id = ?
       ORDER BY e.edge_key ASC
       LIMIT ?`,
    )
    .all(snapshotId, limit) as unknown as EdgeRow[];
}

export interface EdgeMatchFilter {
  fromSymbolKeys?: string[];
  toSymbolKeys?: string[];
  fromFiles?: string[];
  toFiles?: string[];
  excludeDocumentation?: boolean;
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
  const select = `SELECT e.edge_key, e.from_symbol_key, e.to_symbol_key, e.to_ref, e.relation, e.origin, e.confidence,
              e.resolution_status, e.evidence_id,
              fs.file_path AS from_file, ts.file_path AS to_file,
              fs.analysis_level AS from_level, ts.analysis_level AS to_level
       FROM edges e
       LEFT JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key`;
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

export function loadUnresolvedEdges(db: DatabaseSync, snapshotId: string, excludeDocumentation = false): EdgeRow[] {
  const docClause = excludeDocumentation ? " AND COALESCE(e.origin, '') <> 'documentation'" : '';
  return db
    .prepare(
      `SELECT e.edge_key, e.from_symbol_key, e.to_symbol_key, e.to_ref, e.relation, e.origin, e.confidence,
              e.resolution_status, e.evidence_id,
              fs.file_path AS from_file, ts.file_path AS to_file,
              fs.analysis_level AS from_level, ts.analysis_level AS to_level
       FROM edges e
       LEFT JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
       WHERE e.snapshot_id = ? AND e.resolution_status <> 'resolved' AND e.to_ref IS NOT NULL${docClause}
       ORDER BY e.edge_key ASC`,
    )
    .all(snapshotId) as unknown as EdgeRow[];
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
