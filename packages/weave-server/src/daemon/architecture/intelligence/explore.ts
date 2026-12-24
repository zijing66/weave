import type { DatabaseSync } from 'node:sqlite';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ArchitectureModule } from '@weavecode/core';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import {
  isTestPath,
  loadEdgesFor,
  moduleForFile,
  normalizeRelPaths,
  parseDegraded,
  semanticCoverageByLevel,
  type EdgeRow,
} from './common.js';

export interface ExploreInput {
  files?: unknown;
  symbols?: unknown;
  query?: unknown;
  workspaceId?: string;
  snapshotId?: unknown;
  maxSymbols?: unknown;
  maxDepth?: unknown;
  budgetChars?: unknown;
  maxSliceLines?: unknown;
}

interface SymbolInfo {
  key: string;
  filePath: string;
  name: string;
  qualifiedName: string | null;
  kind: string;
  signature: string | null;
  startLine: number;
  startColumn: number;
  endLine: number;
  endColumn: number;
  analysisLevel: string;
  resolutionStatus: string;
}

interface EdgeRef {
  fromName: string;
  fromFile?: string;
  toName?: string;
  toFile?: string;
  toRef?: string;
  relation: string;
  relations?: string[];
  lines?: number[];
  resolutionStatus?: string;
  confidence?: number;
}

const MAX_INPUT_SYMBOLS = 30;
const MAX_DEPTH_CAP = 4;
const MAX_BUDGET = 24_000;
const DEFAULT_BUDGET = 12_000;

function clampInt(value: unknown, fallback: number, min: number, max: number): number {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(Math.trunc(n), max));
}

function queryTokens(query: string): string[] {
  return [...new Set(query.toLowerCase().split(/[^a-z0-9_$./-]+/).filter((t) => t.length >= 2))].slice(0, 8);
}

function rowToSymbol(row: Record<string, unknown>): SymbolInfo {
  return {
    key: String(row.stable_symbol_key),
    filePath: String(row.file_path),
    name: String(row.name),
    qualifiedName: typeof row.qualified_name === 'string' ? row.qualified_name : null,
    kind: String(row.kind),
    signature: typeof row.signature === 'string' ? row.signature : null,
    startLine: Number(row.start_line),
    startColumn: Number(row.start_column),
    endLine: Number(row.end_line),
    endColumn: Number(row.end_column),
    analysisLevel: String(row.analysis_level),
    resolutionStatus: String(row.resolution_status),
  };
}

function normalizeSymbolNames(raw: unknown): string[] {
  if (!Array.isArray(raw)) return [];
  return [...new Set(raw.filter((x): x is string => typeof x === 'string' && x.trim() !== '').map((x) => x.trim()))];
}

function normalizeQuery(raw: unknown): string {
  return typeof raw === 'string' ? raw.trim() : '';
}

function symbolScore(symbol: SymbolInfo, tokens: string[], query: string): number {
  const q = query.toLowerCase();
  const name = symbol.name.toLowerCase();
  const qualified = (symbol.qualifiedName ?? '').toLowerCase();
  const signature = (symbol.signature ?? '').toLowerCase();
  const file = symbol.filePath.toLowerCase();
  let score = 0;
  if (name === q || qualified === q) score += 100;
  if (name.includes(q) || qualified.includes(q)) score += 30;
  for (const token of tokens) {
    if (name === token) score += 24;
    else if (name.includes(token)) score += 12;
    if (qualified.includes(token)) score += 6;
    if (signature.includes(token)) score += 3;
    if (file.includes(token)) score += 2;
  }
  if (symbol.kind === 'module') score -= 8;
  return score;
}

function resolveSymbols(
  db: DatabaseSync,
  snapshotId: string,
  files: string[],
  symbolNames: string[],
  query: string,
  maxSymbols: number,
): SymbolInfo[] {
  const tokens = queryTokens(query);
  const selected = new Map<string, SymbolInfo>();

  if (symbolNames.length > 0) {
    const placeholders = symbolNames.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT * FROM symbols WHERE snapshot_id = ? AND (
           stable_symbol_key IN (${placeholders}) OR name IN (${placeholders}) OR qualified_name IN (${placeholders})
         ) ORDER BY file_path ASC, start_line ASC LIMIT 200`,
      )
      .all(snapshotId, ...symbolNames, ...symbolNames, ...symbolNames) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const sym = rowToSymbol(row);
      selected.set(sym.key, sym);
      if (selected.size >= maxSymbols) break;
    }
  }

  if (files.length > 0 && selected.size < maxSymbols) {
    const placeholders = files.map(() => '?').join(',');
    const rows = db
      .prepare(
        `SELECT * FROM symbols WHERE snapshot_id = ? AND file_path IN (${placeholders})
         ORDER BY file_path ASC, start_line ASC LIMIT 200`,
      )
      .all(snapshotId, ...files) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const sym = rowToSymbol(row);
      if (!selected.has(sym.key)) selected.set(sym.key, sym);
      if (selected.size >= maxSymbols) break;
    }
  }

  if (query && selected.size < maxSymbols) {
    const candidates = new Map<string, SymbolInfo>();
    if (tokens.length === 0) {
      const rows = db
        .prepare(
          `SELECT * FROM symbols WHERE snapshot_id = ? AND (name LIKE ? OR qualified_name LIKE ? OR signature LIKE ? OR file_path LIKE ?)
           ORDER BY file_path ASC, start_line ASC LIMIT 300`,
        )
        .all(snapshotId, `%${query}%`, `%${query}%`, `%${query}%`, `%${query}%`) as Array<Record<string, unknown>>;
      for (const row of rows) {
        const sym = rowToSymbol(row);
        candidates.set(sym.key, sym);
      }
    } else {
      const stmt = db.prepare(
        `SELECT * FROM symbols WHERE snapshot_id = ? AND (
           name LIKE ? OR qualified_name LIKE ? OR signature LIKE ? OR file_path LIKE ?
         ) ORDER BY file_path ASC, start_line ASC LIMIT 80`,
      );
      for (const token of tokens) {
        const rows = stmt.all(snapshotId, `%${token}%`, `%${token}%`, `%${token}%`, `%${token}%`) as Array<Record<string, unknown>>;
        for (const row of rows) {
          const sym = rowToSymbol(row);
          candidates.set(sym.key, sym);
        }
      }
    }
    const scored = [...candidates.values()]
      .map((sym) => ({ sym, score: symbolScore(sym, tokens, query) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.sym.filePath.localeCompare(b.sym.filePath) || a.sym.startLine - b.sym.startLine);
    const topScore = scored[0]?.score ?? 0;
    const minScore = Math.max(1, Math.ceil(topScore * 0.6));
    const ranked = scored.filter((entry) => entry.score >= minScore).slice(0, maxSymbols - selected.size);
    for (const entry of ranked) selected.set(entry.sym.key, entry.sym);
  }

  return [...selected.values()];
}

const SYMBOL_COLUMNS = `stable_symbol_key, file_path, name, qualified_name, kind, signature, start_line, start_column,
  end_line, end_column, analysis_level, resolution_status`;

function hydrateSymbols(
  db: DatabaseSync,
  snapshotId: string,
  keys: Iterable<string>,
  symbolMap: Map<string, SymbolInfo>,
): void {
  const missing = [...new Set(keys)].filter((key) => !symbolMap.has(key));
  for (let i = 0; i < missing.length; i += 400) {
    const chunk = missing.slice(i, i + 400);
    const placeholders = chunk.map(() => '?').join(',');
    const rows = db
      .prepare(`SELECT ${SYMBOL_COLUMNS} FROM symbols WHERE snapshot_id = ? AND stable_symbol_key IN (${placeholders})`)
      .all(snapshotId, ...chunk) as Array<Record<string, unknown>>;
    for (const row of rows) {
      const sym = rowToSymbol(row);
      symbolMap.set(sym.key, sym);
    }
  }
}

function evidenceLineOf(row: EdgeRow): number | null {
  const location = row.evidence_location;
  if (!location) return null;
  const parts = location.split(':');
  const line = parts.length >= 3 ? Number(parts[parts.length - 2]) : Number(parts[parts.length - 1]);
  return Number.isInteger(line) && line > 0 ? line : null;
}

const RELATION_PRIORITY = [
  'calls',
  'instantiates',
  'references',
  'extends',
  'implements',
  'imports',
  'exports',
  'loads-dynamically',
];

function aggregateEdgeRefs(rows: readonly EdgeRow[], symbols: ReadonlyMap<string, SymbolInfo>): EdgeRef[] {
  const groups = new Map<
    string,
    {
      row: EdgeRow;
      relations: Set<string>;
      lines: Set<number>;
      statuses: Set<string>;
      confidence: number;
    }
  >();
  for (const row of rows) {
    const key = `${row.from_symbol_key}|${row.to_symbol_key ?? `ref:${row.to_ref ?? ''}`}`;
    let group = groups.get(key);
    if (!group) {
      group = { row, relations: new Set(), lines: new Set(), statuses: new Set(), confidence: row.confidence };
      groups.set(key, group);
    }
    group.relations.add(row.relation);
    group.statuses.add(row.resolution_status);
    group.confidence = Math.min(group.confidence, row.confidence);
    const line = evidenceLineOf(row);
    if (line !== null) group.lines.add(line);
  }
  const refs: EdgeRef[] = [];
  for (const group of groups.values()) {
    const { row } = group;
    const from = symbols.get(row.from_symbol_key);
    const to = row.to_symbol_key ? symbols.get(row.to_symbol_key) : undefined;
    const relations = [...group.relations].sort((a, b) => {
      const ai = RELATION_PRIORITY.indexOf(a);
      const bi = RELATION_PRIORITY.indexOf(b);
      if (ai !== bi) return (ai === -1 ? 99 : ai) - (bi === -1 ? 99 : bi);
      return a.localeCompare(b);
    });
    const lines = [...group.lines].sort((a, b) => a - b).slice(0, 100);
    const unresolvedStatus = ['unresolved', 'ambiguous', 'partially-resolved'].find((status) =>
      group.statuses.has(status),
    );
    refs.push({
      fromName: from?.name ?? row.from_symbol_key,
      ...(row.from_file ? { fromFile: row.from_file } : {}),
      ...(to ? { toName: to.name } : row.to_symbol_key ? { toName: row.to_symbol_key } : {}),
      ...(row.to_file ? { toFile: row.to_file } : {}),
      ...(!row.to_symbol_key && row.to_ref ? { toRef: row.to_ref } : {}),
      relation: relations[0] ?? row.relation,
      ...(relations.length > 1 ? { relations } : {}),
      ...(lines.length > 0 ? { lines } : {}),
      ...(unresolvedStatus ? { resolutionStatus: unresolvedStatus } : {}),
      ...(group.confidence < 1 ? { confidence: group.confidence } : {}),
    });
  }
  const isTestRef = (ref: EdgeRef): boolean =>
    (ref.fromFile ? isTestPath(ref.fromFile) : false) || (ref.toFile ? isTestPath(ref.toFile) : false);
  refs.sort(
    (a, b) =>
      Number(isTestRef(a)) - Number(isTestRef(b)) ||
      (a.fromFile ?? '').localeCompare(b.fromFile ?? '') ||
      a.fromName.localeCompare(b.fromName) ||
      (a.toFile ?? '').localeCompare(b.toFile ?? '') ||
      (a.toName ?? '').localeCompare(b.toName ?? '') ||
      (a.toRef ?? '').localeCompare(b.toRef ?? ''),
  );
  return refs;
}

function collectRelatedEdges(
  edges: EdgeRow[],
  matchedKeys: Set<string>,
  matchedFiles: Set<string>,
): { callers: EdgeRow[]; callees: EdgeRow[]; all: EdgeRow[] } {
  const related = edges.filter((edge) => {
    if (edge.origin === 'documentation') return false;
    if (matchedKeys.has(edge.from_symbol_key) || (edge.to_symbol_key && matchedKeys.has(edge.to_symbol_key))) return true;
    if (matchedFiles.size > 0) {
      if (edge.from_file && matchedFiles.has(edge.from_file)) return true;
      if (edge.to_file && matchedFiles.has(edge.to_file)) return true;
    }
    return false;
  });
  return {
    callers: related.filter(
      (edge) =>
        (edge.to_symbol_key && matchedKeys.has(edge.to_symbol_key)) ||
        (matchedFiles.size > 0 && edge.to_file && matchedFiles.has(edge.to_file)),
    ),
    callees: related.filter(
      (edge) =>
        matchedKeys.has(edge.from_symbol_key) ||
        (matchedFiles.size > 0 && edge.from_file && matchedFiles.has(edge.from_file)),
    ),
    all: related,
  };
}

function buildCallPaths(
  symbols: SymbolInfo[],
  outgoingOf: (key: string) => EdgeRow[],
  maxDepth: number,
): Array<{ nodeKeys: string[]; relations: string[] }> {
  const paths: Array<{ nodeKeys: string[]; relations: string[] }> = [];
  const seen = new Set<string>();
  const visit = (
    startKey: string,
    currentKey: string,
    nodeKeys: string[],
    relations: string[],
    visited: Set<string>,
  ): void => {
    if (paths.length >= 12 || relations.length >= maxDepth) return;
    for (const edge of outgoingOf(currentKey)) {
      if (paths.length >= 12) return;
      const next = edge.to_symbol_key;
      if (!next || visited.has(next)) continue;
      const nextNodes = [...nodeKeys, next];
      const nextRelations = [...relations, edge.relation];
      const pathKey = `${startKey}:${nextNodes.join('>')}:${nextRelations.join('>')}`;
      if (!seen.has(pathKey)) {
        seen.add(pathKey);
        paths.push({ nodeKeys: nextNodes, relations: nextRelations });
      }
      visited.add(next);
      visit(startKey, next, nextNodes, nextRelations, visited);
      visited.delete(next);
    }
  };
  for (const sym of symbols) {
    if (paths.length >= 12) break;
    visit(sym.key, sym.key, [sym.key], [], new Set([sym.key]));
  }
  return paths;
}

function buildBlastRadius(
  db: DatabaseSync,
  snapshotId: string,
  symbols: SymbolInfo[],
  matchedFiles: Set<string>,
  modules: ArchitectureModule[],
  maxDepth: number,
): {
  directFiles: string[];
  transitiveFiles: string[];
  affectedModules: Array<{ moduleId: string; name: string; directFiles: number; transitiveFiles: number }>;
  symbolCount: number;
} {
  const directFiles = new Set<string>(matchedFiles);
  const directSymbols = new Set(symbols.map((s) => s.key));
  const transitiveFiles = new Set<string>();
  const transitiveSymbols = new Set<string>();
  let frontierFiles = new Set(directFiles);
  let frontierSymbols = new Set(directSymbols);
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const nextFiles = new Set<string>();
    const nextSymbols = new Set<string>();
    if (frontierFiles.size > 0) {
      const incoming = loadEdgesFor(db, snapshotId, {
        toFiles: [...frontierFiles],
        excludeDocumentation: true,
      });
      for (const edge of incoming) {
        if (!edge.from_file) continue;
        if (!directFiles.has(edge.from_file) && !transitiveFiles.has(edge.from_file)) nextFiles.add(edge.from_file);
      }
    }
    if (frontierSymbols.size > 0) {
      const incoming = loadEdgesFor(db, snapshotId, {
        toSymbolKeys: [...frontierSymbols],
        excludeDocumentation: true,
      });
      for (const edge of incoming) {
        if (edge.to_symbol_key && !directSymbols.has(edge.from_symbol_key) && !transitiveSymbols.has(edge.from_symbol_key)) {
          nextSymbols.add(edge.from_symbol_key);
        }
      }
    }
    for (const file of nextFiles) transitiveFiles.add(file);
    for (const key of nextSymbols) transitiveSymbols.add(key);
    if (nextFiles.size === 0 && nextSymbols.size === 0) break;
    frontierFiles = nextFiles;
    frontierSymbols = nextSymbols;
  }
  const moduleStats = new Map<string, { moduleId: string; name: string; directFiles: number; transitiveFiles: number }>();
  for (const file of [...directFiles, ...transitiveFiles]) {
    const module = moduleForFile(file, modules);
    if (!module) continue;
    const entry = moduleStats.get(module.id) ?? { moduleId: module.id, name: module.name, directFiles: 0, transitiveFiles: 0 };
    if (directFiles.has(file)) entry.directFiles += 1;
    else entry.transitiveFiles += 1;
    moduleStats.set(module.id, entry);
  }
  return {
    directFiles: [...directFiles].sort(),
    transitiveFiles: [...transitiveFiles].sort(),
    affectedModules: [...moduleStats.values()].sort((a, b) => b.directFiles - a.directFiles || b.transitiveFiles - a.transitiveFiles || a.moduleId.localeCompare(b.moduleId)),
    symbolCount: directSymbols.size + transitiveSymbols.size,
  };
}

async function readSlices(
  root: string,
  rootReal: string | null,
  symbols: SymbolInfo[],
  presentFiles: ReadonlySet<string>,
  maxSliceLines: number,
): Promise<Array<{ filePath: string; symbolKey: string; startLine: number; endLine: number; content: string; truncated: boolean }>> {
  const slices: Array<{ filePath: string; symbolKey: string; startLine: number; endLine: number; content: string; truncated: boolean }> = [];
  const seenKeys = new Set<string>();
  for (const sym of symbols) {
    if (slices.length >= 12) break;
    if (!presentFiles.has(sym.filePath)) continue;
    const rangeKey = `${sym.filePath}:${sym.startLine}:${sym.endLine}`;
    if (seenKeys.has(rangeKey)) continue;
    seenKeys.add(rangeKey);
    const abs = path.resolve(root, sym.filePath);
    const rel = path.relative(root, abs);
    if (!rel || rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const real = await realpath(abs).catch(() => null);
    if (!real) continue;
    if (rootReal && real !== rootReal && !real.startsWith(rootReal + path.sep)) continue;
    const content = await readFile(real, 'utf8').catch(() => null);
    if (content === null) continue;
    const lines = content.split(/\r?\n/);
    const startLine = Math.max(1, sym.startLine);
    const requestedEnd = Math.max(startLine, sym.endLine);
    const endLine = Math.min(requestedEnd, startLine + maxSliceLines - 1, lines.length);
    slices.push({
      filePath: sym.filePath,
      symbolKey: sym.key,
      startLine,
      endLine,
      content: lines.slice(startLine - 1, endLine).join('\n'),
      truncated: endLine < requestedEnd,
    });
  }
  return slices;
}

export async function buildExplore(args: {
  db: DatabaseSync;
  snapshot: SnapshotRow;
  projectRoot: string;
  workspaceId: string;
  modules: ArchitectureModule[];
  input: ExploreInput;
}): Promise<Record<string, unknown>> {
  const { db, snapshot, projectRoot, workspaceId, modules, input } = args;
  const files = normalizeRelPaths(Array.isArray(input.files) ? input.files : []);
  const symbolNames = normalizeSymbolNames(input.symbols).slice(0, MAX_INPUT_SYMBOLS);
  const query = normalizeQuery(input.query);
  const maxSymbols = clampInt(input.maxSymbols, 8, 1, 30);
  const maxDepth = clampInt(input.maxDepth, 2, 1, MAX_DEPTH_CAP);
  const maxSliceLines = clampInt(input.maxSliceLines, 80, 5, 200);
  const budgetChars = clampInt(input.budgetChars, DEFAULT_BUDGET, 500, MAX_BUDGET);
  const warnings: string[] = [];
  const presentFiles = new Set(
    (
      db
        .prepare("SELECT file_path FROM snapshot_files WHERE snapshot_id = ? AND file_status = 'present'")
        .all(snapshot.snapshot_id) as Array<{ file_path: string }>
    ).map((r) => r.file_path),
  );
  const unknownFiles = files.filter((file) => !presentFiles.has(file));
  if (unknownFiles.length > 0) warnings.push(`files-not-indexed:${unknownFiles.slice(0, 5).join(',')}`);

  const matched = resolveSymbols(db, snapshot.snapshot_id, files, symbolNames, query, maxSymbols);
  const matchedKeys = new Set(matched.map((s) => s.key));
  const explicitFiles = new Set(files.filter((file) => presentFiles.has(file)));
  const blastDirectFiles = new Set([...explicitFiles, ...matched.map((s) => s.filePath)]);
  const symbolMap = new Map(matched.map((sym) => [sym.key, sym]));

  const relatedEdges =
    matchedKeys.size === 0 && explicitFiles.size === 0
      ? []
      : loadEdgesFor(db, snapshot.snapshot_id, {
          fromSymbolKeys: [...matchedKeys],
          toSymbolKeys: [...matchedKeys],
          fromFiles: [...explicitFiles],
          toFiles: [...explicitFiles],
          excludeDocumentation: true,
        });
  const related = collectRelatedEdges(relatedEdges, matchedKeys, explicitFiles);
  const relatedKeys = new Set<string>();
  for (const edge of related.all) {
    relatedKeys.add(edge.from_symbol_key);
    if (edge.to_symbol_key) relatedKeys.add(edge.to_symbol_key);
  }
  hydrateSymbols(db, snapshot.snapshot_id, relatedKeys, symbolMap);
  const callers = aggregateEdgeRefs(related.callers, symbolMap).slice(0, 120);
  const callees = aggregateEdgeRefs(related.callees, symbolMap).slice(0, 120);
  const outgoingCache = new Map<string, EdgeRow[]>();
  const outgoingOf = (key: string): EdgeRow[] => {
    let rows = outgoingCache.get(key);
    if (!rows) {
      rows = loadEdgesFor(db, snapshot.snapshot_id, { fromSymbolKeys: [key], excludeDocumentation: true }).filter((edge) =>
        Boolean(edge.to_symbol_key),
      );
      outgoingCache.set(key, rows);
    }
    return rows;
  };
  const rawCallPaths = buildCallPaths(matched, outgoingOf, maxDepth);
  const pathKeys = new Set<string>();
  for (const path of rawCallPaths) for (const key of path.nodeKeys) pathKeys.add(key);
  hydrateSymbols(db, snapshot.snapshot_id, pathKeys, symbolMap);
  const callPaths = rawCallPaths.map((path) => ({
    nodes: path.nodeKeys.map((key) => {
      const sym = symbolMap.get(key);
      return { name: sym?.name ?? key, filePath: sym?.filePath ?? '' };
    }),
    relations: path.relations,
  }));
  const blastRadius = buildBlastRadius(db, snapshot.snapshot_id, matched, blastDirectFiles, modules, maxDepth);
  const rootReal = await realpath(projectRoot).catch(() => null);
  const sourceSlices = await readSlices(projectRoot, rootReal, matched, presentFiles, maxSliceLines);
  if (matched.length === 0 && files.length === 0 && symbolNames.length === 0 && query === '') {
    warnings.push('empty-explore-input');
  }
  const unresolvedEdges = related.all.filter((edge) => edge.resolution_status !== 'resolved');
  if (unresolvedEdges.length > 0) warnings.push(`unresolved-edges:${unresolvedEdges.length}`);
  const evidenceRefs = [...new Set(related.all.map((edge) => edge.evidence_id).filter((id): id is string => Boolean(id)))];
  const publicSymbols = matched.map((sym) => ({
    stableSymbolKey: sym.key,
    filePath: sym.filePath,
    name: sym.name,
    qualifiedName: sym.qualifiedName,
    kind: sym.kind,
    signature: sym.signature,
    startLine: sym.startLine,
    startColumn: sym.startColumn,
    endLine: sym.endLine,
    endColumn: sym.endColumn,
    analysisLevel: sym.analysisLevel,
    resolutionStatus: sym.resolutionStatus,
  }));

  const response: Record<string, unknown> = {
    projectId: snapshot.project_id,
    workspaceId,
    snapshotId: snapshot.snapshot_id,
    query,
    files,
    symbols: publicSymbols,
    sourceSlices,
    callers,
    callees,
    callPaths,
    blastRadius,
    unresolvedEdges: unresolvedEdges.slice(0, 20).map((edge) => ({
      fromSymbolKey: edge.from_symbol_key,
      toSymbolKey: edge.to_symbol_key,
      relation: edge.relation,
      resolutionStatus: edge.resolution_status,
      confidence: edge.confidence,
    })),
    evidenceRefs: evidenceRefs.slice(0, 40),
    coverage: {
      snapshotId: snapshot.snapshot_id,
      byLevel: semanticCoverageByLevel(db, snapshot.snapshot_id),
      degradedReasons: parseDegraded(snapshot),
    },
    warnings,
    budget: { usedChars: 0, truncated: false, budgetChars },
  };

  const budget = response.budget as { usedChars: number; truncated: boolean; budgetChars: number };
  let truncated = false;
  const markTruncated = (): void => {
    if (truncated) return;
    truncated = true;
    warnings.push('budget-truncated');
  };
  const measure = (truncatedFlag = false): number => {
    budget.usedChars = budgetChars;
    budget.truncated = truncatedFlag;
    return JSON.stringify(response).length;
  };
  const trimArray = (key: string): boolean => {
    const value = response[key];
    if (!Array.isArray(value) || value.length === 0) return false;
    value.pop();
    markTruncated();
    return true;
  };
  const trimBlastRadius = (): boolean => {
    const radius = response.blastRadius as {
      directFiles: string[];
      transitiveFiles: string[];
      affectedModules: unknown[];
    };
    if (radius.transitiveFiles.length > 0) radius.transitiveFiles.pop();
    else if (radius.directFiles.length > 0) radius.directFiles.pop();
    else if (radius.affectedModules.length > 0) radius.affectedModules.pop();
    else return false;
    markTruncated();
    return true;
  };
  const trimSymbols = (): boolean => {
    const symbols = response.symbols as Array<{ stableSymbolKey: string; name: string; filePath: string }>;
    if (symbols.length === 0) return false;
    const slices = response.sourceSlices as Array<{ symbolKey: string }>;
    const callers = response.callers as EdgeRef[];
    const callees = response.callees as EdgeRef[];
    const rawPaths = response.callPaths as Array<{
      nodes: Array<{ name: string; filePath: string }>;
      relations: string[];
    }>;
    const refOf = (sym: { name: string; filePath: string }): string => `${sym.filePath}#${sym.name}`;
    const weightOf = (sym: { stableSymbolKey: string; name: string; filePath: string }): number => {
      const ref = refOf(sym);
      let weight = slices.filter((slice) => slice.symbolKey === sym.stableSymbolKey).length * 2;
      for (const edge of [...callers, ...callees]) {
        if (
          (edge.fromFile && `${edge.fromFile}#${edge.fromName}` === ref) ||
          (edge.toFile && edge.toName && `${edge.toFile}#${edge.toName}` === ref)
        ) {
          weight += 1;
        }
      }
      weight += rawPaths.filter((path) => path.nodes.length > 0 && refOf(path.nodes[0]!) === ref).length;
      if (explicitFiles.has(sym.filePath)) weight += 1;
      return weight;
    };
    let dropIndex = symbols.length - 1;
    let lowest = Number.POSITIVE_INFINITY;
    for (let i = 0; i < symbols.length; i += 1) {
      const weight = weightOf(symbols[i]!);
      if (weight <= lowest) {
        lowest = weight;
        dropIndex = i;
      }
    }
    symbols.splice(dropIndex, 1);
    markTruncated();
    const keptKeys = new Set(symbols.map((s) => s.stableSymbolKey));
    const keptRefs = new Set(symbols.map(refOf));
    response.sourceSlices = slices.filter((slice) => keptKeys.has(slice.symbolKey));
    const edgeMatches = (edge: EdgeRef): boolean =>
      Boolean(
        (edge.fromFile && keptRefs.has(`${edge.fromFile}#${edge.fromName}`)) ||
        (edge.toFile && edge.toName && keptRefs.has(`${edge.toFile}#${edge.toName}`)),
      );
    response.callers = callers.filter(edgeMatches);
    response.callees = callees.filter(edgeMatches);
    response.callPaths = rawPaths.filter((path) => path.nodes.length > 0 && keptRefs.has(refOf(path.nodes[0]!)));
    const keptFiles = new Set(symbols.map((s) => s.filePath));
    const radius = response.blastRadius as { directFiles: string[] };
    radius.directFiles = radius.directFiles.filter((file) => keptFiles.has(file) || explicitFiles.has(file));
    return true;
  };
  let over = measure() > budgetChars;
  for (const key of ['evidenceRefs', 'unresolvedEdges']) {
    while (over && trimArray(key)) over = measure() > budgetChars;
  }
  const radius = response.blastRadius as {
    directFiles: string[];
    transitiveFiles: string[];
    affectedModules: unknown[];
  };
  const sections = [
    {
      key: 'callPaths',
      size: () => JSON.stringify(response.callPaths).length,
      count: () => (response.callPaths as unknown[]).length,
      trim: () => trimArray('callPaths'),
    },
    {
      key: 'callers',
      size: () => JSON.stringify(response.callers).length,
      count: () => (response.callers as unknown[]).length,
      trim: () => trimArray('callers'),
    },
    {
      key: 'callees',
      size: () => JSON.stringify(response.callees).length,
      count: () => (response.callees as unknown[]).length,
      trim: () => trimArray('callees'),
    },
    {
      key: 'blastRadius',
      size: () => JSON.stringify(radius).length,
      count: () => radius.transitiveFiles.length + radius.directFiles.length + radius.affectedModules.length,
      trim: trimBlastRadius,
    },
    {
      key: 'symbols',
      size: () => JSON.stringify(response.symbols).length,
      count: () => (response.symbols as unknown[]).length,
      trim: trimSymbols,
    },
  ];
  const trimLargest = (minCount: number): boolean => {
    const candidates = sections.filter((section) => section.count() >= minCount && section.count() > 0);
    if (candidates.length === 0) return false;
    let best = candidates[0];
    let bestSize = best.size();
    for (const section of candidates.slice(1)) {
      const size = section.size();
      if (size > bestSize) {
        best = section;
        bestSize = size;
      }
    }
    return best.trim();
  };
  while (over) {
    if (!trimLargest(2)) break;
    over = measure() > budgetChars;
  }
  const slices = response.sourceSlices as Array<{ content: string; truncated: boolean }>;
  while (over && slices.length > 0) {
    const slice = slices[slices.length - 1];
    const lines = slice.content.split('\n');
    if (lines.length > 1) {
      lines.pop();
      slice.content = lines.join('\n');
      slice.truncated = true;
      markTruncated();
      over = measure() > budgetChars;
      continue;
    }
    slices.pop();
    markTruncated();
    over = measure() > budgetChars;
  }
  while (over) {
    if (!trimLargest(1)) break;
    over = measure() > budgetChars;
  }
  let usedChars = budgetChars;
  for (let i = 0; i < 5; i += 1) {
    budget.usedChars = usedChars;
    budget.truncated = truncated;
    const len = JSON.stringify(response).length;
    if (len === usedChars) break;
    usedChars = len;
  }
  budget.usedChars = usedChars;
  return response;
}
