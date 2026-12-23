import path from 'node:path';
import type {
  BaselineTsconfigAlias,
  ProviderEdge,
  ProviderFileResult,
  ProviderSymbol,
  SymbolKind,
} from '@weavecode/core';
import { extractRawImports, resolveSpecifier } from '../../baseline/import-graph.js';
import { sha256Hex } from '../../index/discover.js';

export const BUILTIN_PROVIDER_ID = 'builtin-basic';
export const BUILTIN_PROVIDER_VERSION = '1';
export const BUILTIN_PROTOCOL_VERSION = 1;
const MAX_SYMBOLS_PER_FILE = 20_000;
export const BUILTIN_PROVIDER_LANGUAGES = ['typescript', 'javascript'] as const;
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'];

export function isBasicLanguage(language: string | null | undefined): boolean {
  return Boolean(language) && BUILTIN_PROVIDER_LANGUAGES.includes(language!.toLowerCase() as (typeof BUILTIN_PROVIDER_LANGUAGES)[number]);
}

export function isBasicSourceFile(file: string): boolean {
  return SOURCE_EXTENSIONS.some((ext) => file.endsWith(ext));
}

export function moduleSymbolKey(file: string): string {
  return `basic1f_${sha256Hex(JSON.stringify(['builtin-basic', 'syntax-location-v1', file])).slice(0, 32)}`;
}

function symbolKey(file: string, kind: SymbolKind, qualifiedName: string, line: number, col: number): string {
  const raw = JSON.stringify(['builtin-basic', 'syntax-location-v1', file, kind, qualifiedName, line, col]);
  return `basic1_${sha256Hex(raw).slice(0, 32)}`;
}

function extractSymbols(file: string, content: string, contentHash: string): ProviderFileResult['symbols'] {
  const lines = content.split('\n');
  const symbols: ProviderSymbol[] = [
    {
      key: moduleSymbolKey(file),
      kind: 'module',
      name: path.posix.basename(file),
      qualifiedName: file,
      span: { startLine: 1, startColumn: 0, endLine: Math.max(1, lines.length), endColumn: 0 },
      identityQuality: 'syntax-location-v1',
    },
  ];
  let truncated = false;
  const declRe =
    /^(\s*)(export\s+)?(?:default\s+)?(?:declare\s+)?(?:abstract\s+)?(class|interface|type|enum|function|namespace|module|const|let|var)\s+([A-Za-z_$][\w$]*)/;
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]!;
    if (line.trimStart().startsWith('//') || line.trimStart().startsWith('*')) continue;
    const m = line.match(declRe);
    if (!m) continue;
    if (symbols.length >= MAX_SYMBOLS_PER_FILE) {
      truncated = true;
      break;
    }
    const keyword = m[3]!;
    const kind: SymbolKind =
      keyword === 'class'
        ? 'class'
        : keyword === 'interface'
          ? 'interface'
          : keyword === 'type'
            ? 'type'
            : keyword === 'enum'
              ? 'enum'
              : keyword === 'function'
                ? 'function'
                : keyword === 'namespace' || keyword === 'module'
                  ? 'namespace'
                  : 'variable';
    const name = m[4]!;
    const col = line.indexOf(name);
    const span = {
      startLine: i + 1,
      startColumn: Math.max(0, col),
      endLine: i + 1,
      endColumn: line.length,
    };
    symbols.push({
      key: symbolKey(file, kind, name, i + 1, Math.max(0, col)),
      kind,
      name,
      qualifiedName: name,
      exported: Boolean(m[2]),
      span,
      signature: line.trim().slice(0, 512),
      identityQuality: 'syntax-location-v1',
    });
  }
  void contentHash;
  void truncated;
  return symbols;
}

function buildEdges(
  file: string,
  content: string,
  symbols: ProviderSymbol[],
  fileSet: ReadonlySet<string>,
  aliases: readonly BaselineTsconfigAlias[],
): ProviderEdge[] {
  const moduleKey = symbols[0]?.key;
  const edges: ProviderEdge[] = [];
  for (const raw of extractRawImports(content)) {
    const resolved = resolveSpecifier(file, raw.specifier, fileSet, aliases);
    const relation =
      raw.kind === 'export'
        ? 'exports'
        : raw.kind === 'dynamic-import'
          ? 'loads-dynamically'
          : 'imports';
    const to: ProviderEdge['to'] = { ref: raw.specifier };
    if (resolved.to) {
      to.file = resolved.to;
      if (isBasicSourceFile(resolved.to)) to.symbolKey = moduleSymbolKey(resolved.to);
    }
    edges.push({
      relation,
      from: { file, symbolKey: moduleKey },
      to,
      resolution: resolved.resolution,
      typeOnly: raw.typeOnly,
      reExport: raw.kind === 'export',
      evidence: { file, line: raw.line, column: raw.column },
    });
  }
  return edges;
}

export interface ParseBasicOptions {
  fileSet: ReadonlySet<string>;
  aliases: readonly BaselineTsconfigAlias[];
}

export function parseBasicFile(
  file: string,
  content: string,
  contentHash: string,
  language: string | null,
  opts: ParseBasicOptions,
): ProviderFileResult {
  if (!isBasicSourceFile(file) || !isBasicLanguage(language)) {
    return { file, contentHash, language: language ?? undefined, status: 'skipped', symbols: [], edges: [] };
  }
  const symbols = extractSymbols(file, content, contentHash);
  const edges = buildEdges(file, content, symbols, opts.fileSet, opts.aliases);
  return {
    file,
    contentHash,
    language: language ?? undefined,
    status: 'ok',
    symbols: symbols.slice(0, MAX_SYMBOLS_PER_FILE),
    edges,
  };
}

export function basicProviderSetHash(): string {
  return sha256Hex(
    JSON.stringify([{ id: BUILTIN_PROVIDER_ID, version: BUILTIN_PROVIDER_VERSION, analysisLevel: 'syntax' }]),
  );
}
