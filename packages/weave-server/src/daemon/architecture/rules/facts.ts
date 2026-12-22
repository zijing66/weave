import { readFile } from 'node:fs/promises';
import { realpathSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { AnalysisLevel } from '@weavecode/core';
import { isInsideRoot } from '../baseline/scan-files.js';

export interface SnapshotFactFile {
  file: string;
  language: string | null;
  status: string;
  blobHash: string;
  sizeBytes: number;
  lineCount: number | null;
  symbolCount?: number;
}

export interface SnapshotFactEdge {
  edgeKey: string;
  fromFile: string;
  fromSymbolKey: string;
  toFile: string | null;
  toRef: string | null;
  relation: string;
  typeOnly: boolean;
  reExport: boolean;
  resolutionStatus: string;
  analysisLevel: AnalysisLevel | null;
  origin: string;
  evidenceKey: string | null;
  location: string | null;
  metadata: Record<string, unknown> | null;
}

export interface RuleFacts {
  projectId: number;
  snapshotId: string;
  projectRoot: string;
  files: SnapshotFactFile[];
  edges: SnapshotFactEdge[];
  readSource(file: string): Promise<string | null>;
  symbolsForFile(file: string): string[];
}

const MAX_SOURCE_BYTES = 1_048_576;

export function loadRuleFacts(db: DatabaseSync, projectId: number, projectRoot: string, snapshotId: string): RuleFacts {
  const files = (
    db
      .prepare(
        `SELECT sf.file_path, sf.language, sf.file_status, sf.blob_hash, sf.size_bytes, sf.line_count,
                (SELECT COUNT(*) FROM symbols s WHERE s.snapshot_id = sf.snapshot_id AND s.file_path = sf.file_path) AS symbol_count
         FROM snapshot_files sf WHERE sf.snapshot_id = ?`,
      )
      .all(snapshotId) as Array<{
      file_path: string;
      language: string | null;
      file_status: string;
      blob_hash: string;
      size_bytes: number;
      line_count: number | null;
      symbol_count: number;
    }>
  ).map((r) => ({
    file: r.file_path,
    language: r.language,
    status: r.file_status,
    blobHash: r.blob_hash,
    sizeBytes: Number(r.size_bytes),
    lineCount: r.line_count === null ? null : Number(r.line_count),
    symbolCount: Number(r.symbol_count),
  }));
  const edges = (
    db
      .prepare(
        `SELECT e.edge_key, e.from_symbol_key, e.to_symbol_key, e.to_ref, e.relation, e.type_only,
                e.re_export, e.resolution_status, e.origin, e.metadata_json, e.evidence_id,
                fs.file_path AS from_file, ts.file_path AS to_file,
                ev.analysis_level, ev.evidence_location
         FROM edges e
         LEFT JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
         LEFT JOIN symbols ts ON ts.snapshot_id = e.snapshot_id AND ts.stable_symbol_key = e.to_symbol_key
         LEFT JOIN evidence ev ON ev.snapshot_id = e.snapshot_id AND ev.evidence_id = e.evidence_id
         WHERE e.snapshot_id = ?`,
      )
      .all(snapshotId) as Array<Record<string, unknown>>
  )
    .filter((r) => typeof r.from_file === 'string')
    .map((r) => ({
      edgeKey: String(r.edge_key),
      fromFile: String(r.from_file),
      fromSymbolKey: String(r.from_symbol_key),
      toFile: typeof r.to_file === 'string' ? r.to_file : null,
      toRef: typeof r.to_ref === 'string' ? r.to_ref : null,
      relation: String(r.relation),
      typeOnly: Number(r.type_only) === 1,
      reExport: Number(r.re_export) === 1,
      resolutionStatus: String(r.resolution_status),
      analysisLevel: typeof r.analysis_level === 'string' ? (r.analysis_level as AnalysisLevel) : null,
      origin: String(r.origin),
      evidenceKey: typeof r.evidence_id === 'string' ? r.evidence_id : null,
      location: typeof r.evidence_location === 'string' ? r.evidence_location : null,
      metadata: typeof r.metadata_json === 'string' ? safeJson(r.metadata_json) : null,
    }));

  const fileByPath = new Map(files.map((f) => [f.file, f]));
  const sourceCache = new Map<string, Promise<string | null>>();
  const symbols = db
    .prepare('SELECT stable_symbol_key, file_path FROM symbols WHERE snapshot_id = ?')
    .all(snapshotId) as Array<{ stable_symbol_key: string; file_path: string }>;
  const symbolsByFile = new Map<string, string[]>();
  for (const s of symbols) {
    const arr = symbolsByFile.get(s.file_path) ?? [];
    arr.push(s.stable_symbol_key);
    symbolsByFile.set(s.file_path, arr);
  }
  const rootReal = realpathSync(projectRoot);

  const readSource = (file: string): Promise<string | null> => {
    const cached = sourceCache.get(file);
    if (cached) return cached;
    const p = (async () => {
      const meta = fileByPath.get(file);
      if (!meta || meta.status !== 'present' || meta.sizeBytes > MAX_SOURCE_BYTES) return null;
      const abs = path.resolve(rootReal, file);
      if (!isInsideRoot(abs, rootReal)) return null;
      try {
        const text = await readFile(abs, 'utf-8');
        return text;
      } catch {
        return null;
      }
    })();
    sourceCache.set(file, p);
    return p;
  };

  return {
    projectId,
    snapshotId,
    projectRoot: rootReal,
    files,
    edges,
    readSource,
    symbolsForFile: (file) => symbolsByFile.get(file) ?? [],
  };
}

function safeJson(text: string): Record<string, unknown> | null {
  try {
    const parsed: unknown = JSON.parse(text);
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}
