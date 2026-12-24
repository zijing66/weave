import type { DatabaseSync } from 'node:sqlite';

interface PendingCallRow {
  edge_key: string;
  to_ref: string;
  relation: string;
  language: string | null;
  from_file: string | null;
  metadata_json: string | null;
}

function isQualifiedCall(metadataJson: string | null): boolean {
  if (!metadataJson) return false;
  try {
    const parsed = JSON.parse(metadataJson) as { qualifiedCallee?: unknown };
    return parsed.qualifiedCallee === true;
  } catch {
    return false;
  }
}

export function resolveSyntaxCallReferences(db: DatabaseSync, snapshotId: string): number {
  const rows = db
    .prepare(
      `SELECT e.edge_key, e.to_ref, e.relation, sf.language, fs.file_path AS from_file, e.metadata_json
       FROM edges e
       JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
       LEFT JOIN snapshot_files sf ON sf.snapshot_id = e.snapshot_id AND sf.file_path = fs.file_path
       WHERE e.snapshot_id = ? AND e.relation IN ('calls', 'instantiates')
         AND e.resolution_status = 'unresolved' AND e.to_symbol_key IS NULL
         AND e.to_ref IS NOT NULL AND COALESCE(e.origin, 'ast') = 'ast'`,
    )
    .all(snapshotId) as unknown as PendingCallRow[];
  if (rows.length === 0) return 0;

  const symbols = db
    .prepare(
      `SELECT s.stable_symbol_key, s.name, s.kind, s.file_path, sf.language
       FROM symbols s
       JOIN snapshot_files sf ON sf.snapshot_id = s.snapshot_id AND sf.file_path = s.file_path
       WHERE s.snapshot_id = ? AND s.kind IN ('function', 'method', 'class', 'enum')`,
    )
    .all(snapshotId) as unknown as Array<{
    stable_symbol_key: string;
    name: string;
    kind: string;
    file_path: string;
    language: string | null;
  }>;
  const candidates = new Map<string, Array<{ key: string; file: string; kind: string }>>();
  for (const symbol of symbols) {
    if (!symbol.language) continue;
    const key = `${symbol.language}\0${symbol.name}`;
    const list = candidates.get(key) ?? [];
    list.push({ key: symbol.stable_symbol_key, file: symbol.file_path, kind: symbol.kind });
    candidates.set(key, list);
  }
  const kindsFor = (relation: string): Set<string> =>
    relation === 'instantiates' ? new Set(['class', 'enum']) : new Set(['function', 'method']);

  const updateEdge = db.prepare(
    `UPDATE edges SET to_symbol_key = ?, resolution_status = 'partially-resolved', confidence = MAX(confidence, ?)
     WHERE snapshot_id = ? AND edge_key = ?`,
  );
  const updateEvidence = db.prepare(
    `UPDATE edge_evidence SET resolution_status = 'partially-resolved', confidence = MAX(confidence, ?)
     WHERE snapshot_id = ? AND edge_key = ?`,
  );
  let resolved = 0;
  for (const row of rows) {
    if (!row.language || isQualifiedCall(row.metadata_json)) continue;
    const allowedKinds = kindsFor(row.relation);
    const matches = (candidates.get(`${row.language}\0${row.to_ref}`) ?? []).filter((match) => allowedKinds.has(match.kind));
    if (matches.length === 0) continue;
    const sameFile = row.from_file ? matches.filter((match) => match.file === row.from_file) : [];
    const pick = sameFile.length === 1 ? sameFile[0] : matches.length === 1 ? matches[0] : null;
    if (!pick) continue;
    const confidence = sameFile.length === 1 ? 0.8 : 0.7;
    updateEdge.run(pick.key, confidence, snapshotId, row.edge_key);
    updateEvidence.run(confidence, snapshotId, row.edge_key);
    resolved += 1;
  }
  return resolved;
}
