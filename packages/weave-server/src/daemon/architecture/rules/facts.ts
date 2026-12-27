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

export interface LoadRuleFactsOptions {
  edgeRelations?: readonly string[];
  fileFilter?: (file: string) => boolean;
}

export function loadRuleFacts(
  db: DatabaseSync,
  projectId: number,
  projectRoot: string,
  snapshotId: string,
  opts: LoadRuleFactsOptions = {},
): RuleFacts {
  const allMetaRows = db
    .prepare(
      `SELECT file_path, language, file_status, blob_hash, size_bytes, line_count
       FROM snapshot_files WHERE snapshot_id = ?`,
    )
    .all(snapshotId) as Array<{
    file_path: string;
    language: string | null;
    file_status: string;
    blob_hash: string;
    size_bytes: number;
    line_count: number | null;
  }>;
  const metaRows = opts.fileFilter ? allMetaRows.filter((r) => opts.fileFilter!(r.file_path)) : allMetaRows;
  const metaByPath = new Map(metaRows.map((r) => [r.file_path, r]));
  let filesCache: SnapshotFactFile[] | null = null;
  let edgesCache: SnapshotFactEdge[] | null = null;
  let symbolsByFile: Map<string, string[]> | null = null;
  let symbolFileByKey: Map<string, string> | null = null;

  const loadSymbols = () => {
    if (symbolFileByKey && symbolsByFile) return;
    const symbols = db
      .prepare('SELECT stable_symbol_key, file_path FROM symbols WHERE snapshot_id = ?')
      .all(snapshotId) as Array<{ stable_symbol_key: string; file_path: string }>;
    const byFile = new Map<string, string[]>();
    const fileByKey = new Map<string, string>();
    for (const s of symbols) {
      fileByKey.set(s.stable_symbol_key, s.file_path);
      const arr = byFile.get(s.file_path) ?? [];
      arr.push(s.stable_symbol_key);
      byFile.set(s.file_path, arr);
    }
    symbolsByFile = byFile;
    symbolFileByKey = fileByKey;
  };

  const getFiles = (): SnapshotFactFile[] => {
    if (filesCache) return filesCache;
    const counts = new Map<string, number>();
    const rows = db
      .prepare('SELECT file_path, COUNT(*) AS n FROM symbols WHERE snapshot_id = ? GROUP BY file_path')
      .all(snapshotId) as Array<{ file_path: string; n: number }>;
    for (const r of rows) {
      if (opts.fileFilter && !opts.fileFilter(r.file_path)) continue;
      counts.set(r.file_path, Number(r.n));
    }
    filesCache = metaRows.map((r) => ({
      file: r.file_path,
      language: r.language,
      status: r.file_status,
      blobHash: r.blob_hash,
      sizeBytes: Number(r.size_bytes),
      lineCount: r.line_count === null ? null : Number(r.line_count),
      symbolCount: counts.get(r.file_path) ?? 0,
    }));
    return filesCache;
  };

  const getEdges = (): SnapshotFactEdge[] => {
    if (edgesCache) return edgesCache;
    const relations = opts.edgeRelations;
    if (relations && relations.length === 0) {
      edgesCache = [];
      return edgesCache;
    }
    const relFilter = relations ? ` AND relation IN (${relations.map(() => '?').join(', ')})` : '';
    const edgeParams: Array<string> = relations ? [snapshotId, ...relations] : [snapshotId];
    const rows = db
      .prepare(
        `SELECT edge_key, from_symbol_key, to_symbol_key, to_ref, relation, type_only,
                re_export, resolution_status, origin, metadata_json, evidence_id
         FROM edges WHERE snapshot_id = ?${relFilter}`,
      )
      .all(...edgeParams) as Array<Record<string, unknown>>;
    if (rows.length === 0) {
      edgesCache = [];
      return edgesCache;
    }
    const evidenceRows = relations
      ? (db
          .prepare(
            `SELECT evidence_id, analysis_level, evidence_location FROM evidence
             WHERE snapshot_id = ? AND evidence_id IN (
               SELECT evidence_id FROM edges WHERE snapshot_id = ? AND evidence_id IS NOT NULL${relFilter}
             )`,
          )
          .all(snapshotId, snapshotId, ...relations) as Array<Record<string, unknown>>)
      : (db
          .prepare('SELECT evidence_id, analysis_level, evidence_location FROM evidence WHERE snapshot_id = ?')
          .all(snapshotId) as Array<Record<string, unknown>>);
    const evidenceByKey = new Map<string, { level: AnalysisLevel | null; location: string | null }>();
    for (const ev of evidenceRows) {
      evidenceByKey.set(String(ev.evidence_id), {
        level: typeof ev.analysis_level === 'string' ? (ev.analysis_level as AnalysisLevel) : null,
        location: typeof ev.evidence_location === 'string' ? ev.evidence_location : null,
      });
    }
    loadSymbols();
    const symbolFiles = symbolFileByKey!;
    edgesCache = [];
    for (const r of rows) {
      const fromFile = symbolFiles.get(String(r.from_symbol_key));
      if (typeof fromFile !== 'string') continue;
      const toKey = typeof r.to_symbol_key === 'string' ? r.to_symbol_key : null;
      const toFile = toKey === null ? null : symbolFiles.get(toKey) ?? null;
      if (opts.fileFilter && !opts.fileFilter(fromFile) && !(toFile && opts.fileFilter(toFile))) continue;
      const evidenceKey = typeof r.evidence_id === 'string' ? r.evidence_id : null;
      const evidence = evidenceKey !== null ? evidenceByKey.get(evidenceKey) : undefined;
      edgesCache.push({
        edgeKey: String(r.edge_key),
        fromFile,
        fromSymbolKey: String(r.from_symbol_key),
        toFile,
        toRef: typeof r.to_ref === 'string' ? r.to_ref : null,
        relation: String(r.relation),
        typeOnly: Number(r.type_only) === 1,
        reExport: Number(r.re_export) === 1,
        resolutionStatus: String(r.resolution_status),
        analysisLevel: evidence?.level ?? null,
        origin: String(r.origin),
        evidenceKey,
        location: evidence?.location ?? null,
        metadata: typeof r.metadata_json === 'string' ? safeJson(r.metadata_json) : null,
      });
    }
    return edgesCache;
  };

  const sourceCache = new Map<string, Promise<string | null>>();
  const rootReal = realpathSync(projectRoot);

  const readSource = (file: string): Promise<string | null> => {
    const cached = sourceCache.get(file);
    if (cached) return cached;
    const p = (async () => {
      const meta = metaByPath.get(file);
      if (!meta || meta.file_status !== 'present' || Number(meta.size_bytes) > MAX_SOURCE_BYTES) return null;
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
    get files() {
      return getFiles();
    },
    get edges() {
      return getEdges();
    },
    readSource,
    symbolsForFile: (file) => {
      loadSymbols();
      return symbolsByFile!.get(file) ?? [];
    },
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
