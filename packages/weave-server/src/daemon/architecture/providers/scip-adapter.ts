import type { ProviderEdge, ProviderFileResult, ProviderSymbol, SymbolKind } from '@weavecode/core';

export const SCIP_SUPPORTED_VERSIONS = [0, 1] as const;

export interface ScipOccurrence {
  range?: number[];
  symbol?: string;
  symbol_roles?: number;
  enclosing_range?: number[];
}

export interface ScipDocumentSymbol {
  symbol: string;
  kind?: string;
  display_name?: string;
  signature_documentation?: { text?: string };
  enclosing_symbol?: string;
}

export interface ScipDocument {
  relative_path: string;
  symbols?: ScipDocumentSymbol[];
  occurrences?: ScipOccurrence[];
}

export interface ScipIndex {
  metadata?: { version?: number; tool_info?: { name?: string; version?: string } };
  documents?: ScipDocument[];
}

export interface ScipParseResult {
  version: number;
  tool: { name: string; version: string };
  results: Map<string, ProviderFileResult>;
  warnings: string[];
}

function kindOf(raw: string | undefined): SymbolKind {
  const k = (raw ?? '').toLowerCase();
  if (k.includes('class')) return 'class';
  if (k.includes('interface')) return 'interface';
  if (k.includes('method')) return 'method';
  if (k.includes('function') || k.includes('constructor')) return 'function';
  if (k.includes('enum')) return 'enum';
  if (k.includes('type')) return 'type';
  if (k.includes('variable') || k.includes('constant')) return 'variable';
  if (k.includes('module') || k.includes('namespace')) return 'namespace';
  return 'unknown';
}

function lineOf(range: number[] | undefined): { line: number; column: number } {
  if (!Array.isArray(range) || range.length < 1) return { line: 1, column: 0 };
  return { line: Math.max(1, (range[0] ?? 0) + 1), column: Math.max(0, range[1] ?? 0) };
}

export function parseScipIndex(
  index: ScipIndex,
  opts: { contentHashes: Map<string, string>; languageForFile?: (file: string) => string | null },
): ScipParseResult {
  const version = index.metadata?.version;
  if (typeof version !== 'number' || !(SCIP_SUPPORTED_VERSIONS as readonly number[]).includes(version)) {
    throw new Error(`unsupported-scip-version:${String(version)}`);
  }
  const tool = {
    name: index.metadata?.tool_info?.name ?? 'unknown',
    version: index.metadata?.tool_info?.version ?? 'unknown',
  };
  const results = new Map<string, ProviderFileResult>();
  const warnings: string[] = [];
  for (const doc of index.documents ?? []) {
    const file = doc.relative_path.replace(/\\/g, '/');
    const contentHash = opts.contentHashes.get(file);
    if (!contentHash) {
      warnings.push(`scip-unknown-file:${file}`);
      continue;
    }
    const symbols: ProviderSymbol[] = [];
    for (const sym of doc.symbols ?? []) {
      if (!sym.symbol) continue;
      const occurrence = (doc.occurrences ?? []).find((o) => o.symbol === sym.symbol);
      const pos = lineOf(occurrence?.enclosing_range ?? occurrence?.range);
      const name = sym.display_name ?? sym.symbol.split(/[#.$`:/]+/).filter(Boolean).pop() ?? sym.symbol;
      symbols.push({
        key: `scip_${Buffer.from(sym.symbol).toString('base64url').slice(0, 48)}`,
        kind: kindOf(sym.kind),
        name,
        qualifiedName: sym.symbol,
        container: sym.enclosing_symbol,
        span: { startLine: pos.line, startColumn: pos.column, endLine: pos.line, endColumn: pos.column + name.length },
        signature: sym.signature_documentation?.text,
        identityQuality: 'scip-symbol',
      });
    }
    const edges: ProviderEdge[] = [];
    for (const occ of doc.occurrences ?? []) {
      if (!occ.symbol || occ.range === undefined) continue;
      const pos = lineOf(occ.range);
      const role = occ.symbol_roles ?? 0;
      if (role === 0 || role === 1) continue; // definitions handled as symbols; reference roles only
      edges.push({
        relation: 'references',
        from: { file },
        to: { ref: occ.symbol },
        resolution: 'inferred',
        evidence: { file, line: pos.line, column: pos.column },
      });
    }
    results.set(file, {
      file,
      contentHash,
      ...(opts.languageForFile?.(file) ? { language: opts.languageForFile(file)! } : {}),
      status: 'ok',
      symbols,
      edges,
    });
  }
  return { version, tool, results, warnings };
}
