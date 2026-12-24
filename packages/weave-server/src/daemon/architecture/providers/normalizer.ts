import {
  EDGE_RELATIONS,
  IDENTITY_QUALITIES,
  RESOLUTION_STATUSES,
  type AnalysisLevel,
  type ProviderEdge,
  type ProviderFileResult,
  type ProviderSymbol,
} from '@weavecode/core';

export interface NormalizeContext {
  analysisLevel?: AnalysisLevel;
  origin?: string;
}

export function edgeResolutionDefaults(
  resolution: ProviderEdge['resolution'],
  resolutionStatus?: ProviderEdge['resolutionStatus'],
  confidence?: number,
): { resolutionStatus: NonNullable<ProviderEdge['resolutionStatus']>; confidence: number } {
  const status: NonNullable<ProviderEdge['resolutionStatus']> =
    resolutionStatus && ALLOWED_RESOLUTION_STATUSES.has(resolutionStatus)
      ? resolutionStatus
      : resolution === 'resolved'
        ? 'resolved'
        : resolution === 'inferred'
          ? 'partially-resolved'
          : 'unresolved';
  const score =
    typeof confidence === 'number' && Number.isFinite(confidence)
      ? Math.min(1, Math.max(0, confidence))
      : resolution === 'resolved'
        ? 1
        : resolution === 'external'
          ? 0.9
          : 0.4;
  return { resolutionStatus: status, confidence: score };
}

const ALLOWED_SYMBOL_KINDS = new Set([
  'module',
  'namespace',
  'class',
  'interface',
  'type',
  'enum',
  'function',
  'method',
  'variable',
  'property',
  'unknown',
]);
const ALLOWED_EDGE_RELATIONS = new Set<string>(EDGE_RELATIONS);
const ALLOWED_RESOLUTIONS = new Set(['resolved', 'external', 'unresolved', 'inferred']);
const ALLOWED_IDENTITY_QUALITIES = new Set<string>(IDENTITY_QUALITIES);
const ALLOWED_RESOLUTION_STATUSES = new Set<string>(RESOLUTION_STATUSES);
const SEMANTIC_RELATIONS = new Set(['calls', 'references', 'extends', 'implements', 'instantiates']);

function finiteInt(value: unknown, min: number): number | undefined {
  const n = Number(value);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(min, Math.trunc(n));
}

function optionalMetadata(value: unknown): Record<string, unknown> | undefined {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return undefined;
  return value as Record<string, unknown>;
}

export function validateProviderFileResult(
  result: unknown,
  file: string,
  contentHash: string,
  context?: NormalizeContext,
): ProviderFileResult {
  if (!result || typeof result !== 'object') throw new Error('provider-result-invalid');
  const r = result as Partial<ProviderFileResult>;
  if (r.file !== file) throw new Error('provider-result-file-mismatch');
  if (r.contentHash !== contentHash) throw new Error('content-hash-mismatch');
  if (!Array.isArray(r.symbols) || !Array.isArray(r.edges)) throw new Error('provider-result-invalid');

  const diagnostics: NonNullable<ProviderFileResult['diagnostics']> = Array.isArray(r.diagnostics)
    ? r.diagnostics.slice(0, 50)
    : [];
  let droppedSymbols = 0;
  let droppedEdges = 0;
  let downgradedEdges = 0;

  const symbols: ProviderSymbol[] = [];
  for (const raw of r.symbols) {
    if (!raw || typeof raw !== 'object') {
      droppedSymbols += 1;
      continue;
    }
    const s = raw as Partial<ProviderSymbol>;
    if (typeof s.key !== 'string' || s.key.length === 0 || typeof s.name !== 'string' || !s.span) {
      droppedSymbols += 1;
      continue;
    }
    const identityQuality = ALLOWED_IDENTITY_QUALITIES.has(String(s.identityQuality))
      ? (s.identityQuality as ProviderSymbol['identityQuality'])
      : 'syntax-location-v1';
    if (s.identityQuality && identityQuality !== s.identityQuality) {
      diagnostics.push({ severity: 'warning', message: `invalid identityQuality clamped: ${String(s.identityQuality)}` });
    }
    symbols.push({
      key: s.key.slice(0, 256),
      ...(typeof s.providerSymbolId === 'string' ? { providerSymbolId: s.providerSymbolId.slice(0, 256) } : {}),
      kind: ALLOWED_SYMBOL_KINDS.has(String(s.kind)) ? (s.kind as ProviderSymbol['kind']) : 'unknown',
      name: s.name.slice(0, 512),
      qualifiedName: (s.qualifiedName ?? s.name).slice(0, 1024),
      container: s.container?.slice(0, 512),
      parentSymbolKey: s.parentSymbolKey?.slice(0, 256),
      exported: s.exported,
      span: {
        startLine: finiteInt(s.span?.startLine, 1) ?? 1,
        startColumn: finiteInt(s.span?.startColumn, 0) ?? 0,
        endLine: finiteInt(s.span?.endLine, 1) ?? 1,
        endColumn: finiteInt(s.span?.endColumn, 0) ?? 0,
      },
      signature: s.signature?.slice(0, 512),
      identityQuality,
      ...(typeof s.origin === 'string' ? { origin: s.origin } : {}),
      ...(typeof s.analysisLevel === 'string' ? { analysisLevel: s.analysisLevel } : {}),
      ...(optionalMetadata(s.metadata) ? { metadata: optionalMetadata(s.metadata) } : {}),
    });
  }

  const edges: ProviderEdge[] = [];
  for (const raw of r.edges) {
    if (!raw || typeof raw !== 'object') {
      droppedEdges += 1;
      continue;
    }
    const e = raw as Partial<ProviderEdge>;
    if (
      e.from?.file !== file ||
      e.evidence?.file !== file ||
      !ALLOWED_EDGE_RELATIONS.has(String(e.relation)) ||
      !ALLOWED_RESOLUTIONS.has(String(e.resolution)) ||
      !Number.isFinite(Number(e.evidence?.line))
    ) {
      droppedEdges += 1;
      continue;
    }
    const to = e.to ?? {};
    let resolution = e.resolution as ProviderEdge['resolution'];
    let metadata = optionalMetadata(e.metadata);
    const crossFile = Boolean(to.file && to.file !== file);
    if (context?.analysisLevel === 'syntax' && crossFile && resolution === 'resolved' && SEMANTIC_RELATIONS.has(String(e.relation))) {
      resolution = 'unresolved';
      downgradedEdges += 1;
      metadata = { ...(metadata ?? {}), providerResolution: 'syntax-cross-file-downgraded' };
    }
    const defaults = edgeResolutionDefaults(
      resolution,
      ALLOWED_RESOLUTION_STATUSES.has(String(e.resolutionStatus))
        ? (e.resolutionStatus as ProviderEdge['resolutionStatus'])
        : undefined,
      Number.isFinite(Number(e.confidence)) ? Number(e.confidence) : undefined,
    );
    edges.push({
      relation: e.relation as ProviderEdge['relation'],
      from: e.from!,
      to,
      resolution,
      ...defaults,
      ...(typeof e.origin === 'string' ? { origin: e.origin } : {}),
      ...(typeof e.analysisLevel === 'string' ? { analysisLevel: e.analysisLevel } : {}),
      ...(Array.isArray(e.candidates) ? { candidates: e.candidates.slice(0, 50) } : {}),
      ...(metadata ? { metadata } : {}),
      typeOnly: e.typeOnly,
      reExport: e.reExport,
      evidence: {
        file,
        line: finiteInt(e.evidence!.line, 1) ?? 1,
        column: Number.isFinite(Number(e.evidence!.column)) ? Math.max(0, Math.trunc(Number(e.evidence!.column))) : undefined,
      },
    });
  }

  if (droppedSymbols > 0) {
    diagnostics.push({ severity: 'warning', message: `dropped ${droppedSymbols} invalid symbol(s)` });
  }
  if (droppedEdges > 0) {
    diagnostics.push({ severity: 'warning', message: `dropped ${droppedEdges} invalid edge(s)` });
  }
  if (downgradedEdges > 0) {
    diagnostics.push({ severity: 'warning', message: `downgraded ${downgradedEdges} cross-file resolved edge(s) from syntax provider` });
  }
  const status =
    r.status === 'partial' || r.status === 'skipped' || r.status === 'error'
      ? r.status
      : droppedSymbols > 0 || droppedEdges > 0 || downgradedEdges > 0
        ? 'partial'
        : 'ok';
  return {
    file,
    contentHash,
    language: r.language,
    status,
    reason: r.reason,
    ...(typeof r.analysisLevel === 'string' ? { analysisLevel: r.analysisLevel } : {}),
    ...(typeof r.origin === 'string' ? { origin: r.origin } : {}),
    symbols,
    edges,
    diagnostics: diagnostics.length > 0 ? diagnostics.slice(0, 50) : undefined,
    truncated: r.truncated,
    ...(Array.isArray(r.degradedReasons) ? { degradedReasons: r.degradedReasons.slice(0, 50).map(String) } : {}),
    ...(r.grammar && typeof r.grammar === 'object'
      ? {
          grammar: {
            id: String(r.grammar.id ?? ''),
            ...(r.grammar.version ? { version: String(r.grammar.version) } : {}),
            ...(typeof r.grammar.abi === 'number' ? { abi: r.grammar.abi } : {}),
          },
        }
      : {}),
  };
}

export const normalizeProviderFileResult = validateProviderFileResult;
