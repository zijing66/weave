import { createHash } from 'node:crypto';
import { existsSync, readFileSync, realpathSync } from 'node:fs';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import type { ArchitectureContract } from '@weavecode/core';
import { isInsideRoot } from '../baseline/scan-files.js';
import { contractFileSchema, parseSchema } from '../knowledge/schemas.js';
import { YamlStore, parseYaml } from '../knowledge/yaml-store.js';

interface SymbolRow {
  stable_symbol_key: string;
  file_path: string;
  name: string;
  qualified_name: string | null;
  kind: string;
  start_line: number;
  end_line: number;
}

interface ExplicitContract {
  contract: ArchitectureContract & { spec: Extract<ArchitectureContract['spec'], { kind: 'explicit-contract' }> };
  contractFile: string;
  contractLine: number;
}

function sha256(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}

function normalizeSelector(raw: string): { file: string; symbol: string } | null {
  const normalized = raw.trim().replace(/\\/g, '/').replace(/^\.\//, '');
  if (!normalized) return null;
  const split = normalized.indexOf('#');
  const file = (split >= 0 ? normalized.slice(0, split) : normalized).trim();
  const symbol = split >= 0 ? normalized.slice(split + 1).trim() : '';
  if (!file) return null;
  return { file, symbol };
}

function resolveSelector(db: DatabaseSync, snapshotId: string, raw: string): SymbolRow | null {
  const selector = normalizeSelector(raw);
  if (!selector) return null;
  if (!selector.symbol) {
    const row = db
      .prepare(
        `SELECT stable_symbol_key, file_path, name, qualified_name, kind, start_line, end_line
         FROM symbols WHERE snapshot_id = ? AND file_path = ? AND kind = 'module' LIMIT 1`,
      )
      .get(snapshotId, selector.file) as SymbolRow | undefined;
    return row ?? null;
  }
  const exact = db
    .prepare(
      `SELECT stable_symbol_key, file_path, name, qualified_name, kind, start_line, end_line
       FROM symbols
       WHERE snapshot_id = ? AND file_path = ? AND kind <> 'module' AND qualified_name = ?
       LIMIT 2`,
    )
    .all(snapshotId, selector.file, selector.symbol) as unknown as SymbolRow[];
  if (exact.length === 1) return exact[0]!;
  if (exact.length > 1) return null;
  const named = db
    .prepare(
      `SELECT stable_symbol_key, file_path, name, qualified_name, kind, start_line, end_line
       FROM symbols
       WHERE snapshot_id = ? AND file_path = ? AND kind <> 'module' AND name = ?
       LIMIT 2`,
    )
    .all(snapshotId, selector.file, selector.symbol) as unknown as SymbolRow[];
  return named.length === 1 ? named[0]! : null;
}

function loadSourceLines(
  rootReal: string,
  file: string,
  cache: Map<string, string[] | null>,
): string[] | null {
  if (cache.has(file)) return cache.get(file) ?? null;
  const abs = path.resolve(rootReal, file);
  let lines: string[] | null = null;
  if (isInsideRoot(abs, rootReal) && existsSync(abs)) {
    try {
      lines = readFileSync(abs, 'utf-8').split(/\r?\n/);
    } catch {
      lines = null;
    }
  }
  cache.set(file, lines);
  return lines;
}

function findQuotedKeyLine(lines: readonly string[], symbol: SymbolRow, key: string): number | null {
  const start = Math.max(1, symbol.start_line);
  const end = Math.min(lines.length, Math.max(start, symbol.end_line));
  const quoted = [`"${key}"`, `'${key}'`, `\`${key}\``];
  for (let line = start; line <= end; line += 1) {
    const text = lines[line - 1] ?? '';
    if (quoted.some((value) => text.includes(value))) return line;
  }
  return null;
}

function lineOfContractId(text: string, id: string): number {
  const escaped = id.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  const pattern = new RegExp(`^\\s*id:\\s*['"]?${escaped}['"]?\\s*$`);
  const lines = text.split(/\r?\n/);
  const index = lines.findIndex((line) => pattern.test(line));
  return index >= 0 ? index + 1 : 1;
}

function loadExplicitContracts(projectRoot: string): ExplicitContract[] {
  const store = new YamlStore(projectRoot);
  const out: ExplicitContract[] = [];
  for (const name of store.listYamlNames('contracts')) {
    const filePath = store.filePath('contracts', name);
    const raw = store.readRaw(filePath);
    if (!raw) continue;
    let parsed: ReturnType<typeof contractFileSchema.parse>;
    try {
      parsed = parseSchema(contractFileSchema, parseYaml(raw.text), 'contract-file');
    } catch {
      continue;
    }
    for (const contract of parsed.contracts) {
      if (contract.status !== 'approved' || contract.spec.kind !== 'explicit-contract') continue;
      out.push({
        contract: contract as ExplicitContract['contract'],
        contractFile: `.weave/architecture/contracts/${name}`,
        contractLine: lineOfContractId(raw.text, contract.id),
      });
    }
  }
  return out;
}

function defaultRelation(contractKind: ExplicitContract['contract']['spec']['contractKind']): 'calls' | 'references' | 'generates' {
  if (contractKind === 'path') return 'references';
  if (contractKind === 'generated-artifact') return 'generates';
  return 'calls';
}

function deletePreviousEdges(db: DatabaseSync, snapshotId: string): void {
  const previous = db
    .prepare(
      `SELECT edge_key, evidence_id FROM edges
       WHERE snapshot_id = ? AND origin = 'inferred'
         AND json_extract(metadata_json, '$.explicitContract.contractId') IS NOT NULL`,
    )
    .all(snapshotId) as unknown as Array<{ edge_key: string; evidence_id: string | null }>;
  if (previous.length === 0) return;
  const deleteEdge = db.prepare('DELETE FROM edges WHERE snapshot_id = ? AND edge_key = ?');
  const deleteEdgeEvidence = db.prepare('DELETE FROM edge_evidence WHERE snapshot_id = ? AND edge_key = ?');
  const deleteEvidence = db.prepare('DELETE FROM evidence WHERE snapshot_id = ? AND evidence_id = ?');
  for (const row of previous) {
    deleteEdgeEvidence.run(snapshotId, row.edge_key);
    deleteEdge.run(snapshotId, row.edge_key);
    if (row.evidence_id) deleteEvidence.run(snapshotId, row.evidence_id);
  }
}

export function resolveExplicitContracts(db: DatabaseSync, projectRoot: string, snapshotId: string): number {
  deletePreviousEdges(db, snapshotId);
  const contracts = loadExplicitContracts(projectRoot);
  if (contracts.length === 0) return 0;

  const rootReal = realpathSync(projectRoot);
  const linesCache = new Map<string, string[] | null>();
  const insertEdge = db.prepare(
    `INSERT OR IGNORE INTO edges
       (snapshot_id, edge_key, from_symbol_key, to_symbol_key, to_ref, relation, origin, confidence,
        resolution_status, type_only, re_export, evidence_id, metadata_json)
     VALUES (?, ?, ?, ?, NULL, ?, 'inferred', ?, 'partially-resolved', 0, 0, ?, ?)`,
  );
  const insertEvidence = db.prepare(
    `INSERT OR REPLACE INTO evidence
       (snapshot_id, evidence_id, subject_ref, predicate, object_ref, source, analysis_level, provider_id,
        provider_version, confidence, resolution_status, evidence_location, details_json, created_at)
     VALUES (?, ?, ?, ?, ?, 'inferred', 'syntax', 'explicit-contract', '1', ?, 'partially-resolved', ?, NULL, ?)`,
  );
  const insertEdgeEvidence = db.prepare(
    `INSERT OR REPLACE INTO edge_evidence
       (snapshot_id, edge_key, evidence_id, provider_id, provider_version, origin, analysis_level,
        resolution_status, confidence, evidence_location, details_json)
     VALUES (?, ?, ?, 'explicit-contract', '1', 'inferred', 'syntax', 'partially-resolved', ?, ?, ?)`,
  );

  let created = 0;
  const now = new Date().toISOString();
  for (const { contract, contractFile, contractLine } of contracts) {
    const spec = contract.spec;
    const from = resolveSelector(db, snapshotId, spec.from);
    const to = resolveSelector(db, snapshotId, spec.to);
    if (!from || !to || from.stable_symbol_key === to.stable_symbol_key) continue;
    const fromLines = loadSourceLines(rootReal, from.file_path, linesCache);
    const toLines = from.file_path === to.file_path ? fromLines : loadSourceLines(rootReal, to.file_path, linesCache);
    if (!fromLines || !toLines) continue;
    const fromKeyLine = findQuotedKeyLine(fromLines, from, spec.key);
    const toKeyLine = findQuotedKeyLine(toLines, to, spec.key);
    if (fromKeyLine === null || toKeyLine === null) continue;

    const relation = spec.relation ?? defaultRelation(spec.contractKind);
    const confidence =
      typeof spec.confidence === 'number' && Number.isFinite(spec.confidence)
        ? Math.min(1, Math.max(0, spec.confidence))
        : 0.8;
    const fromKey = from.stable_symbol_key;
    const toKey = to.stable_symbol_key;
    const toFile = to.file_path;
    const edgeKey = `e_${sha256(
      JSON.stringify([from.file_path, fromKey, relation, toFile, toKey, toFile, 0, 0, fromKeyLine, 0]),
    ).slice(0, 40)}`;
    const location = `${from.file_path}:${fromKeyLine}:0`;
    const evidenceId = sha256(
      [snapshotId, edgeKey, 'inferred', 'explicit-contract', relation, fromKey, toKey, location].join('|'),
    );
    const metadata = JSON.stringify({
      explicitContract: {
        contractId: contract.id,
        contractFile,
        contractLine,
        contractKind: spec.contractKind,
        key: spec.key,
        fromKeyLine,
        toKeyLine,
      },
    });
    const inserted = insertEdge.run(
      snapshotId,
      edgeKey,
      fromKey,
      toKey,
      relation,
      confidence,
      evidenceId,
      metadata,
    );
    insertEvidence.run(
      snapshotId,
      evidenceId,
      `edge:${edgeKey}`,
      relation,
      toKey,
      confidence,
      location,
      now,
    );
    insertEdgeEvidence.run(snapshotId, edgeKey, evidenceId, confidence, location, metadata);
    if (Number(inserted.changes) > 0) created += 1;
  }
  return created;
}
