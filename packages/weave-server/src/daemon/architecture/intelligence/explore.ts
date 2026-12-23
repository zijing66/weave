import type { DatabaseSync } from 'node:sqlite';
import { readFile, realpath } from 'node:fs/promises';
import path from 'node:path';
import type { ArchitectureModule } from '@weavecode/core';
import type { SnapshotRow } from '../persistence/snapshot-store.js';
import {
  loadEdges,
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
  fromSymbolKey: string;
  toSymbolKey: string | null;
  toRef: string | null;
  fromFile: string | null;
  toFile: string | null;
  relation: string;
  resolutionStatus: string;
  confidence: number;
  evidenceKeys: string[];
  fromName?: string;
  toName?: string;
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
    const ranked = [...candidates.values()]
      .map((sym) => ({ sym, score: symbolScore(sym, tokens, query) }))
      .filter((entry) => entry.score > 0)
      .sort((a, b) => b.score - a.score || a.sym.filePath.localeCompare(b.sym.filePath) || a.sym.startLine - b.sym.startLine)
      .slice(0, maxSymbols - selected.size);
    for (const entry of ranked) selected.set(entry.sym.key, entry.sym);
  }

  return [...selected.values()];
}

function toEdgeRef(row: EdgeRow, symbols: ReadonlyMap<string, SymbolInfo>): EdgeRef {
  return {
    fromSymbolKey: row.from_symbol_key,
    toSymbolKey: row.to_symbol_key,
    toRef: row.to_ref,
    fromFile: row.from_file,
    toFile: row.to_file,
    relation: row.relation,
    resolutionStatus: row.resolution_status,
    confidence: row.confidence,
    evidenceKeys: row.evidence_id ? [row.evidence_id] : [],
    ...(symbols.get(row.from_symbol_key) ? { fromName: symbols.get(row.from_symbol_key)!.name } : {}),
    ...(row.to_symbol_key && symbols.get(row.to_symbol_key) ? { toName: symbols.get(row.to_symbol_key)!.name } : {}),
  };
}

function collectRelatedEdges(
  edges: EdgeRow[],
  matchedKeys: Set<string>,
  matchedFiles: Set<string>,
  symbols: ReadonlyMap<string, SymbolInfo>,
): { callers: EdgeRef[]; callees: EdgeRef[]; all: EdgeRow[] } {
  const related = edges.filter((edge) => {
    if (matchedKeys.has(edge.from_symbol_key) || (edge.to_symbol_key && matchedKeys.has(edge.to_symbol_key))) return true;
    if (edge.from_file && matchedFiles.has(edge.from_file)) return true;
    if (edge.to_file && matchedFiles.has(edge.to_file)) return true;
    return false;
  });
  return {
    callers: related
      .filter((edge) => (edge.to_symbol_key && matchedKeys.has(edge.to_symbol_key)) || (edge.to_file && matchedFiles.has(edge.to_file)))
      .slice(0, 120)
      .map((edge) => toEdgeRef(edge, symbols)),
    callees: related
      .filter((edge) => matchedKeys.has(edge.from_symbol_key) || (edge.from_file && matchedFiles.has(edge.from_file)))
      .slice(0, 120)
      .map((edge) => toEdgeRef(edge, symbols)),
    all: related,
  };
}

function buildCallPaths(
  symbols: SymbolInfo[],
  edges: EdgeRow[],
  symbolMap: ReadonlyMap<string, SymbolInfo>,
  maxDepth: number,
): Array<{ nodes: Array<{ symbolKey: string; filePath: string; name: string }>; relations: string[] }> {
  const outgoing = new Map<string, EdgeRow[]>();
  for (const edge of edges) {
    if (!edge.to_symbol_key) continue;
    const list = outgoing.get(edge.from_symbol_key) ?? [];
    list.push(edge);
    outgoing.set(edge.from_symbol_key, list);
  }
  const paths: Array<{ nodes: Array<{ symbolKey: string; filePath: string; name: string }>; relations: string[] }> = [];
  const seen = new Set<string>();
  const visit = (
    startKey: string,
    currentKey: string,
    nodeKeys: string[],
    relations: string[],
    visited: Set<string>,
  ): void => {
    if (paths.length >= 12 || relations.length >= maxDepth) return;
    for (const edge of outgoing.get(currentKey) ?? []) {
      if (paths.length >= 12) return;
      const next = edge.to_symbol_key;
      if (!next || visited.has(next)) continue;
      const nextNodes = [...nodeKeys, next];
      const nextRelations = [...relations, edge.relation];
      const pathKey = `${startKey}:${nextNodes.join('>')}:${nextRelations.join('>')}`;
      if (!seen.has(pathKey)) {
        seen.add(pathKey);
        const nodeDetails = nextNodes.map((key) => {
          const sym = symbolMap.get(key);
          return {
            symbolKey: key,
            filePath: sym?.filePath ?? '',
            name: sym?.name ?? key,
          };
        });
        paths.push({ nodes: nodeDetails, relations: nextRelations });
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
  symbols: SymbolInfo[],
  matchedFiles: Set<string>,
  edges: EdgeRow[],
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
  const reverseByFile = new Map<string, Set<string>>();
  const reverseBySymbol = new Map<string, Set<string>>();
  for (const edge of edges) {
    if (edge.to_file && edge.from_file) {
      const set = reverseByFile.get(edge.to_file) ?? new Set<string>();
      set.add(edge.from_file);
      reverseByFile.set(edge.to_file, set);
    }
    if (edge.to_symbol_key) {
      const set = reverseBySymbol.get(edge.to_symbol_key) ?? new Set<string>();
      set.add(edge.from_symbol_key);
      reverseBySymbol.set(edge.to_symbol_key, set);
    }
  }
  let frontierFiles = new Set(directFiles);
  let frontierSymbols = new Set(directSymbols);
  for (let depth = 1; depth <= maxDepth; depth += 1) {
    const nextFiles = new Set<string>();
    const nextSymbols = new Set<string>();
    for (const file of frontierFiles) {
      for (const dependent of reverseByFile.get(file) ?? []) {
        if (!directFiles.has(dependent) && !transitiveFiles.has(dependent)) nextFiles.add(dependent);
      }
    }
    for (const key of frontierSymbols) {
      for (const dependent of reverseBySymbol.get(key) ?? []) {
        if (!directSymbols.has(dependent) && !transitiveSymbols.has(dependent)) nextSymbols.add(dependent);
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
  const matchedFiles = new Set([...files.filter((file) => presentFiles.has(file)), ...matched.map((s) => s.filePath)]);
  const allSymbols = db
    .prepare(
      `SELECT stable_symbol_key, file_path, name, qualified_name, kind, signature, start_line, start_column,
              end_line, end_column, analysis_level, resolution_status
       FROM symbols WHERE snapshot_id = ? ORDER BY file_path ASC, start_line ASC LIMIT 5000`,
    )
    .all(snapshot.snapshot_id) as Array<Record<string, unknown>>;
  const symbolMap = new Map(allSymbols.map((row) => [String(row.stable_symbol_key), rowToSymbol(row)]));
  for (const sym of matched) symbolMap.set(sym.key, sym);

  const edges = loadEdges(db, snapshot.snapshot_id);
  const related = collectRelatedEdges(edges, matchedKeys, matchedFiles, symbolMap);
  const callPaths = buildCallPaths(matched, edges, symbolMap, maxDepth);
  const blastRadius = buildBlastRadius(matched, matchedFiles, edges, modules, maxDepth);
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
    callers: related.callers,
    callees: related.callees,
    callPaths,
    blastRadius,
    unresolvedEdges: unresolvedEdges.slice(0, 50).map((edge) => ({
      fromSymbolKey: edge.from_symbol_key,
      toSymbolKey: edge.to_symbol_key,
      relation: edge.relation,
      resolutionStatus: edge.resolution_status,
      confidence: edge.confidence,
    })),
    evidenceRefs: evidenceRefs.slice(0, 200),
    coverage: {
      snapshotId: snapshot.snapshot_id,
      byLevel: semanticCoverageByLevel(db, snapshot.snapshot_id),
      degradedReasons: parseDegraded(snapshot),
    },
    warnings,
    budget: { usedChars: 0, truncated: false, budgetChars },
  };

  const trimOrder = ['sourceSlices', 'callPaths', 'callers', 'callees', 'symbols', 'blastRadius'] as const;
  const measure = (): number => JSON.stringify(response).length;
  let truncated = false;
  const trimList = (key: string): void => {
    const value = response[key];
    if (Array.isArray(value)) {
      while (measure() > budgetChars && value.length > 0) {
        value.pop();
        truncated = true;
      }
      return;
    }
    if (key === 'blastRadius' && value && typeof value === 'object') {
      const radius = value as { directFiles: string[]; transitiveFiles: string[]; affectedModules: unknown[]; symbolCount: number };
      while (measure() > budgetChars && radius.transitiveFiles.length > 0) {
        radius.transitiveFiles.pop();
        truncated = true;
      }
      while (measure() > budgetChars && radius.directFiles.length > 0) {
        radius.directFiles.pop();
        truncated = true;
      }
      while (measure() > budgetChars && radius.affectedModules.length > 0) {
        radius.affectedModules.pop();
        truncated = true;
      }
    }
  };
  for (const key of trimOrder) {
    if (measure() <= budgetChars) break;
    trimList(key);
  }
  if (truncated) {
    warnings.push('budget-truncated');
    response.warnings = warnings;
  }
  const usedChars = measure();
  response.budget = { usedChars: Math.min(usedChars, budgetChars), truncated, budgetChars };
  return response;
}
