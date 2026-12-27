import type { DatabaseSync } from 'node:sqlite';

interface ImportBindingFact {
  local?: string;
  imported?: string;
  module?: string;
  kind?: string;
  line?: number;
}

interface TypeHierarchyFact {
  type: string;
  bases: string[];
}

interface ModuleInfo {
  modulePath: string[];
  isPackage: boolean;
  packageName?: string;
  localBindings: ImportBindingFact[];
  typeHierarchy: TypeHierarchyFact[];
}

interface ModuleRow {
  key: string;
  file: string;
  metadata_json: string | null;
}

interface SymbolRow {
  key: string;
  file: string;
  name: string;
  qualified_name: string | null;
  kind: string;
  start_line: number;
  end_line: number;
}

type LocalBinding =
  | { kind: 'symbol'; symbol: SymbolRow; line?: number }
  | { kind: 'namespace'; module: string; line?: number };

interface ImportEdgeRow {
  edge_key: string;
  from_file: string;
  to_ref: string;
  metadata_json: string | null;
}

interface CallEdgeRow {
  edge_key: string;
  from_file: string;
  to_ref: string;
  relation: string;
  from_kind: string | null;
  from_start_line: number | null;
  from_end_line: number | null;
  evidence_location: string | null;
}

interface ModuleLookup {
  rows: ModuleRow[];
  path: string;
  remaining: string[];
}

function parseModuleInfo(metadataJson: string | null): ModuleInfo | null {
  if (!metadataJson) return null;
  try {
    const parsed = JSON.parse(metadataJson) as {
      modulePath?: unknown;
      isPackage?: unknown;
      packageName?: unknown;
      localBindings?: unknown;
      typeHierarchy?: unknown;
    };
    if (!Array.isArray(parsed.modulePath) || !parsed.modulePath.every((part) => typeof part === 'string' && part.length > 0)) {
      return null;
    }
    const localBindings = Array.isArray(parsed.localBindings)
      ? parsed.localBindings.filter((item): item is ImportBindingFact => Boolean(item) && typeof item === 'object')
      : [];
    const typeHierarchy = Array.isArray(parsed.typeHierarchy)
      ? parsed.typeHierarchy.filter(
          (item): item is TypeHierarchyFact =>
            Boolean(item) &&
            typeof item === 'object' &&
            typeof (item as { type?: unknown }).type === 'string' &&
            Array.isArray((item as { bases?: unknown }).bases) &&
            (item as { bases: unknown[] }).bases.every((base) => typeof base === 'string' && base.length > 0),
        )
      : [];
    return {
      modulePath: parsed.modulePath,
      isPackage: parsed.isPackage === true,
      ...(typeof parsed.packageName === 'string' && parsed.packageName ? { packageName: parsed.packageName } : {}),
      localBindings,
      typeHierarchy,
    };
  } catch {
    return null;
  }
}

function parseImportBindings(metadataJson: string | null): ImportBindingFact[] {
  if (!metadataJson) return [];
  try {
    const parsed = JSON.parse(metadataJson) as { importBindings?: unknown };
    if (!Array.isArray(parsed.importBindings)) return [];
    return parsed.importBindings.filter((item): item is ImportBindingFact => Boolean(item) && typeof item === 'object');
  } catch {
    return [];
  }
}

function moduleKey(parts: readonly string[]): string {
  return parts.join('.');
}

function moduleTokens(specifier: string): string[] {
  return specifier.replace(/::|->|\//g, '.').split('.').filter(Boolean);
}

function relativeModuleBase(info: ModuleInfo): string[] {
  return info.isPackage ? info.modulePath : info.modulePath.slice(0, -1);
}

function resolveSpecifierParts(specifier: string, fromInfo: ModuleInfo): string[] | null {
  const normalized = specifier.trim();
  if (!normalized) return null;
  let parts: string[];
  if (normalized.startsWith('.')) {
    const dots = normalized.match(/^\.+/)![0].length;
    const rest = normalized.slice(dots).replace(/^\./, '');
    const base = relativeModuleBase(fromInfo);
    const drop = Math.max(0, dots - 1);
    const trimmed = base.slice(0, Math.max(0, base.length - drop));
    parts = [...trimmed, ...(rest ? rest.split('.').filter(Boolean) : [])];
  } else {
    parts = moduleTokens(normalized);
  }
  return parts.length > 0 ? parts : null;
}

function lookupModule(parts: readonly string[], modulesByPath: Map<string, ModuleRow[]>): ModuleLookup | null {
  const exact = modulesByPath.get(moduleKey(parts));
  if (exact && exact.length > 0) return { rows: exact, path: moduleKey(parts), remaining: [] };
  for (let len = parts.length - 1; len > 0; len -= 1) {
    const key = moduleKey(parts.slice(0, len));
    const rows = modulesByPath.get(key);
    if (rows && rows.length > 0) return { rows, path: key, remaining: parts.slice(len) };
  }
  return null;
}

function callLineFromLocation(location: string | null): number | undefined {
  if (!location) return undefined;
  const match = location.match(/:(\d+)(?::\d+)?$/);
  return match ? Number(match[1]) : undefined;
}

const SEPARATORS = /::|->/g;
const TYPE_KINDS = new Set(['class', 'interface', 'type', 'enum']);
const FUNCTION_KINDS = new Set(['function', 'method']);

function normalizedQualified(symbol: SymbolRow): string {
  return (symbol.qualified_name ?? symbol.name).replace(SEPARATORS, '.');
}

export function resolveModuleReferences(db: DatabaseSync, snapshotId: string): number {
  const moduleRows = db
    .prepare(
      `SELECT stable_symbol_key AS key, file_path AS file, metadata_json
         FROM symbols
        WHERE snapshot_id = ? AND kind = 'module' AND metadata_json IS NOT NULL`,
    )
    .all(snapshotId) as unknown as ModuleRow[];
  if (moduleRows.length === 0) return 0;

  const modulesByFile = new Map<string, ModuleInfo>();
  const modulesByPath = new Map<string, ModuleRow[]>();
  const rawHierarchyByFile = new Map<string, TypeHierarchyFact[]>();
  for (const row of moduleRows) {
    const info = parseModuleInfo(row.metadata_json);
    if (!info) continue;
    modulesByFile.set(row.file, info);
    const key = moduleKey(info.modulePath);
    const list = modulesByPath.get(key) ?? [];
    list.push(row);
    modulesByPath.set(key, list);
    if (info.typeHierarchy.length > 0) {
      const facts = rawHierarchyByFile.get(row.file) ?? [];
      facts.push(...info.typeHierarchy);
      rawHierarchyByFile.set(row.file, facts);
    }
  }
  if (modulesByFile.size === 0) return 0;

  const symbolCache = new Map<string, SymbolRow[]>();
  const symbolsOf = (file: string): SymbolRow[] => {
    const cached = symbolCache.get(file);
    if (cached) return cached;
    const rows = db
      .prepare(
        `SELECT stable_symbol_key AS key, file_path AS file, name, qualified_name, kind, start_line, end_line
           FROM symbols
          WHERE snapshot_id = ? AND file_path = ? AND kind <> 'module'`,
      )
      .all(snapshotId, file) as unknown as SymbolRow[];
    const normalized = rows.map((row) => ({
      ...row,
      start_line: Number(row.start_line),
      end_line: Number(row.end_line),
    }));
    symbolCache.set(file, normalized);
    return normalized;
  };

  const findSymbol = (file: string, parts: readonly string[]): SymbolRow | null => {
    if (parts.length === 0) return null;
    const list = symbolsOf(file);
    const target = parts.join('.');
    const exact = list.filter((s) => {
      const qualified = (s.qualified_name ?? '').replace(SEPARATORS, '.');
      const name = s.name.replace(SEPARATORS, '.');
      return qualified === target || name === target;
    });
    if (exact.length === 1) return exact[0]!;
    const suffix = list.filter((s) => {
      const qualified = (s.qualified_name ?? '').replace(SEPARATORS, '.');
      const name = s.name.replace(SEPARATORS, '.');
      return (qualified && qualified.endsWith(`.${target}`)) || (name && name.endsWith(`.${target}`));
    });
    if (suffix.length === 1) return suffix[0]!;
    if (parts.length === 1) {
      const byName = list.filter((s) => s.name.replace(SEPARATORS, '.') === target);
      if (byName.length === 1) return byName[0]!;
    }
    return null;
  };

  const findSymbolInRows = (rows: readonly ModuleRow[], parts: readonly string[]): SymbolRow | null => {
    const matches = new Map<string, SymbolRow>();
    for (const row of rows) {
      const symbol = findSymbol(row.file, parts);
      if (symbol) matches.set(symbol.key, symbol);
      if (matches.size > 1) return null;
    }
    return matches.size === 1 ? [...matches.values()][0]! : null;
  };

  const resolveCandidate = (parts: readonly string[]): SymbolRow | null => {
    for (let len = parts.length; len >= 1; len -= 1) {
      const rows = modulesByPath.get(moduleKey(parts.slice(0, len)));
      if (!rows || rows.length === 0) continue;
      const remaining = parts.slice(len);
      const symbol = findSymbolInRows(rows, remaining.length > 0 ? remaining : [parts[len - 1]!]);
      if (symbol) return symbol;
    }
    return null;
  };

  const updateEdge = db.prepare(
    `UPDATE edges SET to_symbol_key = ?, resolution_status = 'partially-resolved', confidence = MAX(confidence, ?)
     WHERE snapshot_id = ? AND edge_key = ?`,
  );
  const updateEvidence = db.prepare(
    `UPDATE edge_evidence SET resolution_status = 'partially-resolved', confidence = MAX(confidence, ?)
     WHERE snapshot_id = ? AND edge_key = ?`,
  );
  const resolveEdge = (edgeKey: string, targetKey: string, confidence: number): void => {
    updateEdge.run(targetKey, confidence, snapshotId, edgeKey);
    updateEvidence.run(confidence, snapshotId, edgeKey);
  };

  const bindingsByFile = new Map<string, Map<string, LocalBinding[]>>();
  const wildcardsByFile = new Map<string, Set<string>>();
  const addBinding = (file: string, local: string, binding: LocalBinding): void => {
    const table = bindingsByFile.get(file) ?? new Map<string, LocalBinding[]>();
    const list = table.get(local) ?? [];
    list.push(binding);
    table.set(local, list);
    bindingsByFile.set(file, table);
  };
  const bindingsOf = (file: string, local: string): LocalBinding[] => bindingsByFile.get(file)?.get(local) ?? [];
  const addWildcard = (file: string, module: string): void => {
    const set = wildcardsByFile.get(file) ?? new Set<string>();
    set.add(module);
    wildcardsByFile.set(file, set);
  };

  let resolved = 0;
  const importRows = db
    .prepare(
      `SELECT e.edge_key, fs.file_path AS from_file, e.to_ref, e.metadata_json
         FROM edges e
         JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
        WHERE e.snapshot_id = ? AND e.relation = 'imports' AND e.resolution_status = 'unresolved'
          AND e.to_symbol_key IS NULL AND e.to_ref IS NOT NULL AND COALESCE(e.origin, 'ast') = 'ast'`,
    )
    .all(snapshotId) as unknown as ImportEdgeRow[];
  for (const row of importRows) {
    const fromInfo = modulesByFile.get(row.from_file);
    if (!fromInfo) continue;
    const facts = parseImportBindings(row.metadata_json);
    const specParts = resolveSpecifierParts(row.to_ref, fromInfo);
    const bindingPartsOf = (fact: ImportBindingFact): string[] | null => {
      if (!fact.module) return specParts;
      return resolveSpecifierParts(fact.module, fromInfo);
    };
    let primaryTarget: ModuleRow | null = null;
    if (facts.length > 0) {
      for (const fact of facts) {
        const parts = bindingPartsOf(fact);
        if (!parts) continue;
        const lookup = lookupModule(parts, modulesByPath);
        if (lookup && lookup.rows.length === 1 && lookup.remaining.length === 0) {
          primaryTarget = lookup.rows[0]!;
          break;
        }
      }
    } else if (specParts) {
      const lookup = lookupModule(specParts, modulesByPath);
      if (lookup && lookup.rows.length === 1 && lookup.remaining.length === 0) primaryTarget = lookup.rows[0]!;
    }
    if (primaryTarget) {
      resolveEdge(row.edge_key, primaryTarget.key, 0.85);
      resolved += 1;
    }
    for (const fact of facts) {
      const parts = bindingPartsOf(fact);
      if (!parts) continue;
      const lookup = lookupModule(parts, modulesByPath);
      const canonical = lookup?.path ?? moduleKey(parts);
      if (fact.kind === 'wildcard') {
        addWildcard(row.from_file, canonical);
        continue;
      }
      if (fact.kind === 'module' || fact.kind === 'namespace') {
        const targetInfo =
          lookup && lookup.remaining.length === 0 && lookup.rows.length === 1
            ? modulesByFile.get(lookup.rows[0]!.file)
            : null;
        const localName = fact.local ?? targetInfo?.packageName ?? canonical.split('.').pop();
        if (localName) addBinding(row.from_file, localName, { kind: 'namespace', module: canonical });
        continue;
      }
      if (fact.kind !== 'named' && fact.kind !== 'default') continue;
      if (!fact.imported) continue;
      const basePath = lookup?.path.split('.') ?? parts;
      const searchParts = [...(lookup?.remaining ?? []), fact.imported];
      const found = lookup ? findSymbolInRows(lookup.rows, searchParts) : null;
      if (found && found.kind !== 'namespace') {
        addBinding(row.from_file, fact.local ?? fact.imported, { kind: 'symbol', symbol: found });
        continue;
      }
      const subParts = [...basePath, fact.imported];
      const subLookup = lookupModule(subParts, modulesByPath);
      if (subLookup && subLookup.remaining.length === 0 && subLookup.rows.length > 0) {
        addBinding(row.from_file, fact.local ?? fact.imported, { kind: 'namespace', module: subLookup.path });
        continue;
      }
      if (found) addBinding(row.from_file, fact.local ?? fact.imported, { kind: 'symbol', symbol: found });
    }
  }
  for (const [file, info] of modulesByFile) {
    if (info.localBindings.length === 0) continue;
    for (const fact of info.localBindings) {
      if (fact.kind !== 'named' && fact.kind !== 'default') continue;
      if (!fact.local || !fact.imported) continue;
      const line = typeof fact.line === 'number' && Number.isFinite(fact.line) && fact.line > 0 ? fact.line : undefined;
      if (fact.module) {
        const parts = resolveSpecifierParts(fact.module, info);
        if (!parts) continue;
        const lookup = lookupModule(parts, modulesByPath);
        if (!lookup) continue;
        const found = findSymbolInRows(lookup.rows, [...lookup.remaining, fact.imported]);
        if (found) addBinding(file, fact.local, { kind: 'symbol', symbol: found, ...(line ? { line } : {}) });
        continue;
      }
      const existing = bindingsOf(file, fact.imported).find((binding) => binding.kind === 'symbol');
      if (existing?.kind === 'symbol') {
        addBinding(file, fact.local, { ...existing, ...(line ? { line } : {}) });
        continue;
      }
      const matches = new Map<string, SymbolRow>();
      for (const wildcard of wildcardsByFile.get(file) ?? []) {
        const symbol = resolveCandidate([...moduleTokens(wildcard), fact.imported]);
        if (symbol) matches.set(symbol.key, symbol);
      }
      if (matches.size === 1) {
        const found = [...matches.values()][0]!;
        addBinding(file, fact.local, { kind: 'symbol', symbol: found, ...(line ? { line } : {}) });
      }
    }
  }
  if (bindingsByFile.size === 0 && wildcardsByFile.size === 0) return resolved;

  const functionSpansCache = new Map<string, SymbolRow[]>();
  const functionSpansOf = (file: string): SymbolRow[] => {
    const cached = functionSpansCache.get(file);
    if (cached) return cached;
    const spans = symbolsOf(file).filter((symbol) => FUNCTION_KINDS.has(symbol.kind));
    functionSpansCache.set(file, spans);
    return spans;
  };
  const insideFunction = (file: string, line: number): boolean =>
    functionSpansOf(file).some((span) => line >= span.start_line && line <= span.end_line);
  const isTypeSymbol = (symbol: SymbolRow | null | undefined): boolean =>
    Boolean(symbol && TYPE_KINDS.has(symbol.kind));

  const rawBasesByKey = new Map<string, string[]>();
  for (const [file, facts] of rawHierarchyByFile) {
    const types = symbolsOf(file).filter(isTypeSymbol);
    for (const fact of facts) {
      const target = fact.type.replace(SEPARATORS, '.');
      const matches = types.filter(
        (symbol) => symbol.name === target || normalizedQualified(symbol) === target || normalizedQualified(symbol).endsWith(`.${target}`),
      );
      if (matches.length === 1) rawBasesByKey.set(matches[0]!.key, [...new Set(fact.bases)]);
    }
  }

  const resolveTypeByQualified = (file: string, target: string): SymbolRow | null => {
    const types = symbolsOf(file).filter(isTypeSymbol);
    const exact = types.filter((symbol) => normalizedQualified(symbol) === target || symbol.name === target);
    if (exact.length === 1) return exact[0]!;
    const suffix = types.filter((symbol) => normalizedQualified(symbol).endsWith(`.${target}`));
    return suffix.length === 1 ? suffix[0]! : null;
  };

  const resolveTypeRef = (base: string, contextFile: string): SymbolRow | null => {
    const tokens = moduleTokens(base.trim());
    if (tokens.length === 0) return null;
    const direct = resolveTypeByQualified(contextFile, tokens.join('.'));
    if (direct) return direct;
    for (const binding of bindingsOf(contextFile, tokens[0]!)) {
      if (binding.kind === 'symbol') {
        if (tokens.length === 1 && isTypeSymbol(binding.symbol)) return binding.symbol;
        if (tokens.length > 1) {
          const nested = findSymbol(binding.symbol.file, [normalizedQualified(binding.symbol), ...tokens.slice(1)]);
          if (isTypeSymbol(nested)) return nested;
        }
      } else {
        const candidate = resolveCandidate([...moduleTokens(binding.module), ...tokens.slice(1)]);
        if (isTypeSymbol(candidate)) return candidate;
      }
    }
    for (const wildcard of wildcardsByFile.get(contextFile) ?? []) {
      const candidate = resolveCandidate([...moduleTokens(wildcard), ...tokens]);
      if (isTypeSymbol(candidate)) return candidate;
    }
    const fallback = resolveCandidate(tokens);
    if (isTypeSymbol(fallback)) return fallback;
    const packageName = modulesByFile.get(contextFile)?.packageName;
    if (packageName) {
      const candidate = resolveCandidate([...moduleTokens(packageName), ...tokens]);
      if (isTypeSymbol(candidate)) return candidate;
    }
    return null;
  };

  const findMemberInType = (typeSymbol: SymbolRow, parts: readonly string[]): SymbolRow | null => {
    if (parts.length === 0) return null;
    const owner = normalizedQualified(typeSymbol);
    const target = `${owner}.${parts.join('.')}`;
    const exact = symbolsOf(typeSymbol.file).filter((symbol) => normalizedQualified(symbol) === target);
    if (exact.length === 1) return exact[0]!;
    if (exact.length > 1) return null;
    const fallback = findSymbol(typeSymbol.file, parts);
    if (!fallback) return null;
    const qualified = normalizedQualified(fallback);
    return !qualified.includes('.') || qualified.startsWith(`${owner}.`) ? fallback : null;
  };

  const resolveMemberOnType = (typeSymbol: SymbolRow, parts: readonly string[], seen: Set<string>): SymbolRow | null => {
    if (seen.has(typeSymbol.key)) return null;
    seen.add(typeSymbol.key);
    const direct = findMemberInType(typeSymbol, parts);
    if (direct) return direct;
    for (const base of rawBasesByKey.get(typeSymbol.key) ?? []) {
      const baseSymbol = resolveTypeRef(base, typeSymbol.file);
      if (!baseSymbol) continue;
      const found = resolveMemberOnType(baseSymbol, parts, seen);
      if (found) return found;
    }
    return null;
  };

  const resolveTypeMemberChain = (chain: readonly string[], file: string): SymbolRow | null => {
    for (let len = chain.length - 1; len >= 1; len -= 1) {
      const typeSymbol = resolveTypeRef(chain.slice(0, len).join('.'), file);
      if (!typeSymbol) continue;
      const found = resolveMemberOnType(typeSymbol, chain.slice(len), new Set());
      if (found) return found;
    }
    return null;
  };

  const lookupBinding = (
    file: string,
    local: string,
    scope: { kind: string | null; startLine: number | null; endLine: number | null; callLine?: number },
  ): LocalBinding | null => {
    const candidates = bindingsOf(file, local);
    if (candidates.length === 0) return null;
    const callerIsFunction = scope.kind !== null && FUNCTION_KINDS.has(scope.kind);
    let eligible = candidates.filter((binding) => {
      if (binding.line === undefined) return true;
      if (!insideFunction(file, binding.line)) return true;
      if (!callerIsFunction || scope.startLine === null || scope.endLine === null) return false;
      return binding.line >= scope.startLine && binding.line <= scope.endLine;
    });
    if (scope.callLine !== undefined) {
      eligible = eligible.filter((binding) => binding.line === undefined || binding.line <= scope.callLine!);
    }
    if (eligible.length === 0) return null;
    eligible.sort((a, b) => (b.line ?? -1) - (a.line ?? -1));
    return eligible[0]!;
  };

  const callRows = db
    .prepare(
      `SELECT e.edge_key, fs.file_path AS from_file, e.to_ref, e.relation,
              fs.kind AS from_kind, fs.start_line AS from_start_line, fs.end_line AS from_end_line,
              ev.evidence_location AS evidence_location
         FROM edges e
         JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
         LEFT JOIN evidence ev ON ev.snapshot_id = e.snapshot_id AND ev.evidence_id = e.evidence_id
        WHERE e.snapshot_id = ? AND e.relation IN ('calls', 'instantiates')
          AND e.resolution_status = 'unresolved' AND e.to_symbol_key IS NULL
          AND e.to_ref IS NOT NULL AND COALESCE(e.origin, 'ast') = 'ast'`,
    )
    .all(snapshotId) as unknown as CallEdgeRow[];
  for (const row of callRows) {
    const bindings = bindingsByFile.get(row.from_file);
    const wildcards = wildcardsByFile.get(row.from_file);
    if (!bindings && !wildcards) continue;
    const chain = moduleTokens(row.to_ref);
    if (chain.length === 0) continue;
    const scope = {
      kind: row.from_kind,
      startLine: row.from_start_line === null ? null : Number(row.from_start_line),
      endLine: row.from_end_line === null ? null : Number(row.from_end_line),
      callLine: callLineFromLocation(row.evidence_location),
    };
    const binding = lookupBinding(row.from_file, chain[0]!, scope);
    if (binding) {
      if (binding.kind === 'symbol') {
        if (chain.length === 1) {
          resolveEdge(row.edge_key, binding.symbol.key, 0.85);
          resolved += 1;
        } else {
          const member = isTypeSymbol(binding.symbol)
            ? resolveMemberOnType(binding.symbol, chain.slice(1), new Set())
            : findSymbol(binding.symbol.file, chain.slice(1));
          if (member) {
            resolveEdge(row.edge_key, member.key, 0.8);
            resolved += 1;
          }
        }
        continue;
      }
      const namespaceTokens = moduleTokens(binding.module);
      const candidate = [...namespaceTokens, ...chain.slice(1)];
      const symbol = candidate.length > 0 ? resolveCandidate(candidate) : null;
      if (symbol) {
        resolveEdge(row.edge_key, symbol.key, 0.8);
        resolved += 1;
      }
      continue;
    }
    if (!wildcards) continue;
    let resolvedByWildcard = false;
    for (const module of wildcards) {
      const candidate = [...moduleTokens(module), ...chain];
      const symbol = resolveCandidate(candidate);
      if (symbol) {
        resolveEdge(row.edge_key, symbol.key, 0.8);
        resolved += 1;
        resolvedByWildcard = true;
        break;
      }
    }
    if (!resolvedByWildcard) {
      const typed = resolveTypeMemberChain(chain, row.from_file);
      if (typed) {
        resolveEdge(row.edge_key, typed.key, 0.8);
        resolved += 1;
      }
    }
  }
  return resolved;
}
