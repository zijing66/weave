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
  kind?: string | number;
  display_name?: string;
  signature_documentation?: { text?: string };
  enclosing_symbol?: string;
}

export interface ScipDocument {
  relative_path: string;
  language?: string;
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

const SCIP_KIND_NAMES: Record<number, string> = {
  7: 'Class',
  8: 'Constant',
  9: 'Constructor',
  11: 'Enum',
  12: 'EnumMember',
  15: 'Field',
  17: 'Function',
  18: 'Getter',
  21: 'Interface',
  25: 'Macro',
  26: 'Method',
  29: 'Module',
  30: 'Namespace',
  35: 'Package',
  37: 'Parameter',
  41: 'Property',
  45: 'Setter',
  49: 'Struct',
  53: 'Trait',
  54: 'Type',
  55: 'TypeAlias',
  58: 'TypeParameter',
  61: 'Variable',
};

function kindOf(raw: string | number | undefined): SymbolKind {
  const k = (typeof raw === 'number' ? SCIP_KIND_NAMES[raw] ?? '' : raw ?? '').toLowerCase();
  if (k.includes('class')) return 'class';
  if (k.includes('interface')) return 'interface';
  if (k.includes('method')) return 'method';
  if (k.includes('function') || k.includes('constructor')) return 'function';
  if (k.includes('enum')) return 'enum';
  if (k.includes('type')) return 'type';
  if (k.includes('variable') || k.includes('constant')) return 'variable';
  if (k.includes('module') || k.includes('namespace') || k.includes('package')) return 'namespace';
  if (k.includes('property') || k.includes('field')) return 'property';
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

class ProtoReader {
  private pos = 0;

  constructor(private readonly buf: Uint8Array) {}

  get done(): boolean {
    return this.pos >= this.buf.length;
  }

  private varint(): number {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (this.pos >= this.buf.length) throw new Error('invalid-scip-protobuf');
      const byte = this.buf[this.pos++]!;
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) return result;
      shift += 7;
      if (shift > 49) throw new Error('invalid-scip-protobuf');
    }
  }

  private bytes(): Uint8Array {
    const length = this.varint();
    if (length < 0 || this.pos + length > this.buf.length) throw new Error('invalid-scip-protobuf');
    const out = this.buf.subarray(this.pos, this.pos + length);
    this.pos += length;
    return out;
  }

  next(): { field: number; wire: number; value: number | Uint8Array } | null {
    if (this.done) return null;
    const tag = this.varint();
    const field = Math.floor(tag / 8);
    const wire = tag & 7;
    if (field <= 0) throw new Error('invalid-scip-protobuf');
    if (wire === 0) return { field, wire, value: this.varint() };
    if (wire === 1) {
      if (this.pos + 8 > this.buf.length) throw new Error('invalid-scip-protobuf');
      this.pos += 8;
      return { field, wire, value: 0 };
    }
    if (wire === 2) return { field, wire, value: this.bytes() };
    if (wire === 5) {
      if (this.pos + 4 > this.buf.length) throw new Error('invalid-scip-protobuf');
      this.pos += 4;
      return { field, wire, value: 0 };
    }
    throw new Error('invalid-scip-protobuf');
  }
}

const decoder = new TextDecoder('utf-8');

function textOf(bytes: Uint8Array): string {
  return decoder.decode(bytes);
}

function int32Values(value: Uint8Array | number, wire: number): number[] {
  if (wire === 0) return [Number(value)];
  if (!(value instanceof Uint8Array)) return [];
  const out: number[] = [];
  let pos = 0;
  while (pos < value.length) {
    let result = 0;
    let shift = 0;
    for (;;) {
      if (pos >= value.length) throw new Error('invalid-scip-protobuf');
      const byte = value[pos++]!;
      result += (byte & 0x7f) * 2 ** shift;
      if ((byte & 0x80) === 0) break;
      shift += 7;
      if (shift > 49) throw new Error('invalid-scip-protobuf');
    }
    out.push(result);
  }
  return out;
}

function messageOf(value: Uint8Array | number, wire: number): Uint8Array {
  if (wire !== 2 || !(value instanceof Uint8Array)) throw new Error('invalid-scip-protobuf');
  return value;
}

function decodeSingleLineRange(bytes: Uint8Array): number[] {
  let line = 0;
  let start = 0;
  let end = 0;
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.wire !== 0 || typeof item.value !== 'number') continue;
    if (item.field === 1) line = item.value;
    else if (item.field === 2) start = item.value;
    else if (item.field === 3) end = item.value;
  }
  return [line, start, end];
}

function decodeMultiLineRange(bytes: Uint8Array): number[] {
  let startLine = 0;
  let startChar = 0;
  let endLine = 0;
  let endChar = 0;
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.wire !== 0 || typeof item.value !== 'number') continue;
    if (item.field === 1) startLine = item.value;
    else if (item.field === 2) startChar = item.value;
    else if (item.field === 3) endLine = item.value;
    else if (item.field === 4) endChar = item.value;
  }
  return [startLine, startChar, endLine, endChar];
}

function decodeOccurrence(bytes: Uint8Array): ScipOccurrence {
  let range: number[] | undefined;
  let symbol = '';
  let symbolRoles = 0;
  let enclosingRange: number[] | undefined;
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.field === 1) {
      if (item.wire === 0) range = [...(range ?? []), Number(item.value)];
      else if (item.wire === 2) range = int32Values(item.value, item.wire);
    } else if (item.field === 2 && item.wire === 2 && item.value instanceof Uint8Array) {
      symbol = textOf(item.value);
    } else if (item.field === 3 && item.wire === 0) {
      symbolRoles = Number(item.value);
    } else if (item.field === 7) {
      if (item.wire === 0) enclosingRange = [...(enclosingRange ?? []), Number(item.value)];
      else if (item.wire === 2) enclosingRange = int32Values(item.value, item.wire);
    } else if (item.field === 8) {
      range = decodeSingleLineRange(messageOf(item.value, item.wire));
    } else if (item.field === 9) {
      range = decodeMultiLineRange(messageOf(item.value, item.wire));
    } else if (item.field === 10) {
      enclosingRange = decodeSingleLineRange(messageOf(item.value, item.wire));
    } else if (item.field === 11) {
      enclosingRange = decodeMultiLineRange(messageOf(item.value, item.wire));
    }
  }
  return {
    ...(range ? { range } : {}),
    ...(symbol ? { symbol } : {}),
    symbol_roles: symbolRoles,
    ...(enclosingRange ? { enclosing_range: enclosingRange } : {}),
  };
}

function decodeSignature(bytes: Uint8Array): { text?: string } {
  let text: string | undefined;
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.field === 5 && item.wire === 2 && item.value instanceof Uint8Array) {
      text = textOf(item.value);
    }
  }
  return text ? { text } : {};
}

function decodeDocumentSymbol(bytes: Uint8Array): ScipDocumentSymbol {
  let symbol = '';
  let kind: number | undefined;
  let displayName: string | undefined;
  let signature: { text?: string } | undefined;
  let enclosingSymbol: string | undefined;
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.field === 1 && item.wire === 2 && item.value instanceof Uint8Array) {
      symbol = textOf(item.value);
    } else if (item.field === 5 && item.wire === 0) {
      kind = Number(item.value);
    } else if (item.field === 6 && item.wire === 2 && item.value instanceof Uint8Array) {
      displayName = textOf(item.value);
    } else if (item.field === 7 && item.wire === 2) {
      signature = decodeSignature(messageOf(item.value, item.wire));
    } else if (item.field === 8 && item.wire === 2 && item.value instanceof Uint8Array) {
      enclosingSymbol = textOf(item.value);
    }
  }
  return {
    symbol,
    ...(kind !== undefined ? { kind } : {}),
    ...(displayName ? { display_name: displayName } : {}),
    ...(signature ? { signature_documentation: signature } : {}),
    ...(enclosingSymbol ? { enclosing_symbol: enclosingSymbol } : {}),
  };
}

function decodeDocument(bytes: Uint8Array): ScipDocument {
  let relativePath = '';
  let language: string | undefined;
  const symbols: ScipDocumentSymbol[] = [];
  const occurrences: ScipOccurrence[] = [];
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.field === 1 && item.wire === 2 && item.value instanceof Uint8Array) {
      relativePath = textOf(item.value);
    } else if (item.field === 2 && item.wire === 2) {
      occurrences.push(decodeOccurrence(messageOf(item.value, item.wire)));
    } else if (item.field === 3 && item.wire === 2) {
      symbols.push(decodeDocumentSymbol(messageOf(item.value, item.wire)));
    } else if (item.field === 4 && item.wire === 2 && item.value instanceof Uint8Array) {
      language = textOf(item.value);
    }
  }
  return {
    relative_path: relativePath,
    ...(language ? { language } : {}),
    symbols,
    occurrences,
  };
}

function decodeToolInfo(bytes: Uint8Array): { name?: string; version?: string } {
  const out: { name?: string; version?: string } = {};
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.wire !== 2 || !(item.value instanceof Uint8Array)) continue;
    if (item.field === 1) out.name = textOf(item.value);
    else if (item.field === 2) out.version = textOf(item.value);
  }
  return out;
}

function decodeMetadata(bytes: Uint8Array): ScipIndex['metadata'] {
  let version: number | undefined;
  let toolInfo: { name?: string; version?: string } | undefined;
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.field === 1 && item.wire === 0) version = Number(item.value);
    else if (item.field === 2 && item.wire === 2) {
      toolInfo = decodeToolInfo(messageOf(item.value, item.wire));
    }
  }
  return {
    ...(version !== undefined ? { version } : {}),
    ...(toolInfo ? { tool_info: toolInfo } : {}),
  };
}

export function decodeScipIndex(bytes: Uint8Array): ScipIndex {
  let metadata: ScipIndex['metadata'];
  const documents: ScipDocument[] = [];
  const reader = new ProtoReader(bytes);
  for (let item = reader.next(); item; item = reader.next()) {
    if (item.field === 1 && item.wire === 2) metadata = decodeMetadata(messageOf(item.value, item.wire));
    else if (item.field === 2 && item.wire === 2) documents.push(decodeDocument(messageOf(item.value, item.wire)));
  }
  return { ...(metadata ? { metadata } : {}), documents };
}

export function parseScipBuffer(
  bytes: Uint8Array,
  opts: { contentHashes: Map<string, string>; languageForFile?: (file: string) => string | null },
): ScipParseResult {
  let index: ScipIndex;
  try {
    index = decodeScipIndex(bytes);
  } catch {
    throw new Error('invalid-scip-protobuf');
  }
  return parseScipIndex(index, opts);
}
