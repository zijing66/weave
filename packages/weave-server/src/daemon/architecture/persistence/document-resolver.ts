import type { DatabaseSync } from 'node:sqlite';
import { documentAnchorSlug } from '../providers/builtin-document/markdown.js';

interface DocEdgeRow {
  edge_key: string;
  from_symbol_key: string;
  from_file: string;
  to_ref: string | null;
  metadata_json: string;
  resolution_status: string;
  confidence: number;
  evidence_location: string | null;
}

interface SymbolRow {
  stable_symbol_key: string;
  name: string;
  qualified_name: string | null;
  kind: string;
  metadata_json: string | null;
}

interface DocumentReference {
  mode?: string;
  targetFile?: string;
  symbolRef?: string;
  anchor?: string;
}

function parseJsonObject(raw: string | null): Record<string, unknown> | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as unknown;
    return parsed && typeof parsed === 'object' && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : null;
  } catch {
    return null;
  }
}

function sectionSlug(row: SymbolRow): string | null {
  const metadata = parseJsonObject(row.metadata_json);
  return typeof metadata?.slug === 'string' ? metadata.slug : null;
}

function matchesLocalSymbol(row: SymbolRow, ref: string, anchor: boolean): boolean {
  if (row.kind === 'module') return false;
  const slug = sectionSlug(row);
  if (anchor) {
    const anchorSlug = documentAnchorSlug(ref);
    if (slug && anchorSlug && slug === anchorSlug) return true;
    if (documentAnchorSlug(row.name) === anchorSlug) return true;
  }
  if (row.name === ref) return true;
  if (row.qualified_name === ref) return true;
  if (row.qualified_name?.endsWith(`.${ref}`)) return true;
  return false;
}

function locationLineColumn(location: string | null): { line: number; column: number } | null {
  if (!location) return null;
  const parts = location.split(':');
  if (parts.length < 3) return null;
  const column = Number(parts[parts.length - 1]);
  const line = Number(parts[parts.length - 2]);
  if (!Number.isInteger(line) || line < 1 || !Number.isInteger(column) || column < 0) return null;
  return { line, column };
}

export function resolveDocumentReferences(db: DatabaseSync, snapshotId: string): number {
  const rows = db
    .prepare(
      `SELECT e.edge_key, e.from_symbol_key, fs.file_path AS from_file, e.to_ref, e.metadata_json,
              e.resolution_status, e.confidence, ev.evidence_location
       FROM edges e
       JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN evidence ev ON ev.snapshot_id = e.snapshot_id AND ev.evidence_id = e.evidence_id
       WHERE e.snapshot_id = ?
         AND e.origin = 'documentation'
         AND e.relation = 'references'
         AND e.metadata_json LIKE '%"documentReference"%'
         AND COALESCE(json_extract(e.metadata_json, '$.documentReference.resolved'), 0) = 0`,
    )
    .all(snapshotId) as unknown as DocEdgeRow[];
  if (rows.length === 0) return 0;

  const presentFile = db.prepare(
    "SELECT 1 AS found FROM snapshot_files WHERE snapshot_id = ? AND file_path = ? AND file_status = 'present'",
  );
  const symbolsForFile = db.prepare(
    "SELECT stable_symbol_key, name, qualified_name, kind, metadata_json FROM symbols WHERE snapshot_id = ? AND file_path = ? AND kind <> 'module'",
  );
  const moduleForFile = db.prepare(
    "SELECT stable_symbol_key FROM symbols WHERE snapshot_id = ? AND file_path = ? AND kind = 'module' LIMIT 1",
  );
  const qualifiedSymbols = db.prepare(
    "SELECT stable_symbol_key, name, qualified_name, kind, metadata_json FROM symbols WHERE snapshot_id = ? AND qualified_name = ? AND kind NOT IN ('module', 'namespace') LIMIT 5",
  );
  const namedSymbols = db.prepare(
    "SELECT stable_symbol_key, name, qualified_name, kind, metadata_json FROM symbols WHERE snapshot_id = ? AND name = ? AND kind NOT IN ('module', 'namespace') LIMIT 20",
  );
  const updateEdge = db.prepare(
    `UPDATE edges SET to_symbol_key = ?, resolution_status = ?, confidence = ?, metadata_json = ?
     WHERE snapshot_id = ? AND edge_key = ?`,
  );
  const updateEdgeEvidence = db.prepare(
    `UPDATE edge_evidence SET resolution_status = ?, confidence = MAX(confidence, ?)
     WHERE snapshot_id = ? AND edge_key = ?`,
  );
  const updateUnresolved = db.prepare(
    `UPDATE unresolved_refs SET status = ?
     WHERE snapshot_id = ? AND from_file = ? AND from_symbol_key = ?
       AND relation = 'references' AND ref_name = ? AND line = ? AND column = ?`,
  );

  const loadFileSymbols = new Map<string, SymbolRow[]>();
  const fileSymbols = (file: string): SymbolRow[] => {
    let list = loadFileSymbols.get(file);
    if (!list) {
      list = symbolsForFile.all(snapshotId, file) as unknown as SymbolRow[];
      loadFileSymbols.set(file, list);
    }
    return list;
  };

  let resolvedCount = 0;
  for (const row of rows) {
    const metadata = parseJsonObject(row.metadata_json);
    const docRef = metadata?.documentReference as DocumentReference | undefined;
    if (!docRef || typeof docRef !== 'object') continue;
    const mode = docRef.mode ?? 'link';
    const targetFile = typeof docRef.targetFile === 'string' ? docRef.targetFile : null;
    const ref = typeof docRef.symbolRef === 'string'
      ? docRef.symbolRef
      : typeof docRef.anchor === 'string'
        ? docRef.anchor
        : null;
    const isAnchor = typeof docRef.anchor === 'string' && docRef.anchor.length > 0;
    let target: { key: string; name: string; kind: string } | null = null;
    let status: 'resolved' | 'partially-resolved' | 'ambiguous' | null = null;
    let confidence = 0;
    let extra: Record<string, unknown> = {};

    if (targetFile) {
      const exists = presentFile.get(snapshotId, targetFile);
      if (!exists) continue;
      const moduleRow = moduleForFile.get(snapshotId, targetFile) as { stable_symbol_key?: string } | undefined;
      const moduleKey = moduleRow?.stable_symbol_key ?? null;
      if (ref) {
        const matches = fileSymbols(targetFile).filter((symbol) => matchesLocalSymbol(symbol, ref, isAnchor));
        if (matches.length === 1) {
          const match = matches[0]!;
          target = { key: match.stable_symbol_key, name: match.name, kind: match.kind };
          status = mode === 'inline-symbol' ? 'partially-resolved' : 'resolved';
          confidence = mode === 'inline-symbol' ? 0.7 : 1;
        } else if (matches.length > 1) {
          status = 'ambiguous';
          confidence = 0.5;
          extra = {
            candidates: matches.slice(0, 10).map((match) => ({
              symbolKey: match.stable_symbol_key,
              name: match.name,
              kind: match.kind,
            })),
          };
        } else if (moduleKey) {
          target = { key: moduleKey, name: targetFile, kind: 'module' };
          status = 'partially-resolved';
          confidence = 0.6;
          extra = { unresolvedSymbolRef: ref };
        }
      } else if (moduleKey) {
        target = { key: moduleKey, name: targetFile, kind: 'module' };
        status = 'resolved';
        confidence = 1;
      }
    } else if (ref) {
      const exact = qualifiedSymbols.all(snapshotId, ref) as unknown as SymbolRow[];
      const matches = exact.length > 0 ? exact : (namedSymbols.all(snapshotId, ref) as unknown as SymbolRow[]);
      if (matches.length === 1) {
        const match = matches[0]!;
        target = { key: match.stable_symbol_key, name: match.name, kind: match.kind };
        status = 'partially-resolved';
        confidence = 0.7;
      } else if (matches.length > 1) {
        status = 'ambiguous';
        confidence = 0.5;
        extra = {
          candidates: matches.slice(0, 10).map((match) => ({
            symbolKey: match.stable_symbol_key,
            name: match.name,
            kind: match.kind,
          })),
        };
      }
    }

    if (!status) continue;
    const nextReference: Record<string, unknown> = {
      ...docRef,
      resolved: true,
      ...(target ? { targetSymbolKey: target.key, targetSymbolName: target.name, targetKind: target.kind } : {}),
      ...extra,
    };
    const nextMetadata = JSON.stringify({ ...(metadata ?? {}), documentReference: nextReference });
    updateEdge.run(target?.key ?? null, status, Math.max(row.confidence ?? 0, confidence), nextMetadata, snapshotId, row.edge_key);
    updateEdgeEvidence.run(status, confidence, snapshotId, row.edge_key);
    if (status === 'resolved' || status === 'ambiguous') {
      const loc = locationLineColumn(row.evidence_location);
      const refName = row.to_ref ?? targetFile ?? ref ?? '';
      if (loc && refName) {
        updateUnresolved.run(
          status === 'resolved' ? 'resolved' : 'ambiguous',
          snapshotId,
          row.from_file,
          row.from_symbol_key,
          refName,
          loc.line,
          loc.column,
        );
      }
    }
    if (target) resolvedCount += 1;
  }
  return resolvedCount;
}
