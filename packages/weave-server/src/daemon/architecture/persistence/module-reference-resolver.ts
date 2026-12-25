import type { DatabaseSync } from 'node:sqlite';

interface ImportBindingFact {
  local?: string;
  imported?: string;
  module?: string;
  kind?: string;
}

interface ModuleInfo {
  modulePath: string[];
  isPackage: boolean;
  packageName?: string;
  localBindings: ImportBindingFact[];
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
}

type LocalBinding =
  | { kind: 'symbol'; symbolKey: string; file: string }
  | { kind: 'namespace'; module: string };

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
    };
    if (!Array.isArray(parsed.modulePath) || !parsed.modulePath.every((part) => typeof part === 'string' && part.length > 0)) {
      return null;
    }
    const localBindings = Array.isArray(parsed.localBindings)
      ? parsed.localBindings.filter((item): item is ImportBindingFact => Boolean(item) && typeof item === 'object')
      : [];
    return {
      modulePath: parsed.modulePath,
      isPackage: parsed.isPackage === true,
      ...(typeof parsed.packageName === 'string' && parsed.packageName ? { packageName: parsed.packageName } : {}),
      localBindings,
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

const SEPARATORS = /::|->/g;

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
  for (const row of moduleRows) {
    const info = parseModuleInfo(row.metadata_json);
    if (!info) continue;
    modulesByFile.set(row.file, info);
    const key = moduleKey(info.modulePath);
    const list = modulesByPath.get(key) ?? [];
    list.push(row);
    modulesByPath.set(key, list);
  }
  if (modulesByFile.size === 0) return 0;

  const symbolCache = new Map<string, SymbolRow[]>();
  const symbolsOf = (file: string): SymbolRow[] => {
    const cached = symbolCache.get(file);
    if (cached) return cached;
    const rows = db
      .prepare(
        `SELECT stable_symbol_key AS key, file_path AS file, name, qualified_name, kind
           FROM symbols
          WHERE snapshot_id = ? AND file_path = ? AND kind <> 'module'`,
      )
      .all(snapshotId, file) as unknown as SymbolRow[];
    symbolCache.set(file, rows);
    return rows;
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

  const bindingsByFile = new Map<string, Map<string, LocalBinding>>();
  const wildcardsByFile = new Map<string, Set<string>>();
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
    const local = bindingsByFile.get(row.from_file) ?? new Map<string, LocalBinding>();
    const wildcards = wildcardsByFile.get(row.from_file) ?? new Set<string>();
    bindingsByFile.set(row.from_file, local);
    wildcardsByFile.set(row.from_file, wildcards);
    for (const fact of facts) {
      const parts = bindingPartsOf(fact);
      if (!parts) continue;
      const lookup = lookupModule(parts, modulesByPath);
      const canonical = lookup?.path ?? moduleKey(parts);
      if (fact.kind === 'wildcard') {
        wildcards.add(canonical);
        continue;
      }
      if (fact.kind === 'module' || fact.kind === 'namespace') {
        const targetInfo =
          lookup && lookup.remaining.length === 0 && lookup.rows.length === 1
            ? modulesByFile.get(lookup.rows[0]!.file)
            : null;
        const localName = fact.local ?? targetInfo?.packageName ?? canonical.split('.').pop();
        if (localName) local.set(localName, { kind: 'namespace', module: canonical });
        continue;
      }
      if (fact.kind !== 'named' && fact.kind !== 'default') continue;
      if (!fact.imported) continue;
      const basePath = lookup?.path.split('.') ?? parts;
      const searchParts = [...(lookup?.remaining ?? []), fact.imported];
      const found = lookup ? findSymbolInRows(lookup.rows, searchParts) : null;
      if (found && found.kind !== 'namespace') {
        local.set(fact.local ?? fact.imported, { kind: 'symbol', symbolKey: found.key, file: found.file });
        continue;
      }
      const subParts = [...basePath, fact.imported];
      const subLookup = lookupModule(subParts, modulesByPath);
      if (subLookup && subLookup.remaining.length === 0 && subLookup.rows.length > 0) {
        local.set(fact.local ?? fact.imported, { kind: 'namespace', module: subLookup.path });
        continue;
      }
      if (found) local.set(fact.local ?? fact.imported, { kind: 'symbol', symbolKey: found.key, file: found.file });
    }
    if (local.size === 0) bindingsByFile.delete(row.from_file);
    if (wildcards.size === 0) wildcardsByFile.delete(row.from_file);
  }
  for (const [file, info] of modulesByFile) {
    if (info.localBindings.length === 0) continue;
    const local = bindingsByFile.get(file) ?? new Map<string, LocalBinding>();
    const wildcards = wildcardsByFile.get(file) ?? new Set<string>();
    bindingsByFile.set(file, local);
    wildcardsByFile.set(file, wildcards);
    for (const fact of info.localBindings) {
      if (fact.kind !== 'named' && fact.kind !== 'default') continue;
      if (!fact.local || !fact.imported) continue;
      if (fact.module) {
        const parts = resolveSpecifierParts(fact.module, info);
        if (!parts) continue;
        const lookup = lookupModule(parts, modulesByPath);
        if (!lookup) continue;
        const found = findSymbolInRows(lookup.rows, [...lookup.remaining, fact.imported]);
        if (found) local.set(fact.local, { kind: 'symbol', symbolKey: found.key, file: found.file });
        continue;
      }
      const existing = local.get(fact.imported);
      if (existing?.kind === 'symbol') {
        local.set(fact.local, existing);
        continue;
      }
      const matches = new Map<string, SymbolRow>();
      for (const wildcard of wildcards) {
        const symbol = resolveCandidate([...moduleTokens(wildcard), fact.imported]);
        if (symbol) matches.set(symbol.key, symbol);
      }
      if (matches.size === 1) {
        const found = [...matches.values()][0]!;
        local.set(fact.local, { kind: 'symbol', symbolKey: found.key, file: found.file });
      }
    }
    if (local.size === 0) bindingsByFile.delete(file);
    if (wildcards.size === 0) wildcardsByFile.delete(file);
  }
  if (bindingsByFile.size === 0 && wildcardsByFile.size === 0) return resolved;

  const callRows = db
    .prepare(
      `SELECT e.edge_key, fs.file_path AS from_file, e.to_ref, e.relation
         FROM edges e
         JOIN symbols fs ON fs.snapshot_id = e.snapshot_id AND fs.stable_symbol_key = e.from_symbol_key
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
    const binding = bindings?.get(chain[0]!);
    if (binding) {
      if (binding.kind === 'symbol') {
        if (chain.length === 1) {
          resolveEdge(row.edge_key, binding.symbolKey, 0.85);
          resolved += 1;
        } else {
          const symbol = findSymbol(binding.file, chain.slice(1));
          if (symbol) {
            resolveEdge(row.edge_key, symbol.key, 0.8);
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
    for (const module of wildcards) {
      const candidate = [...moduleTokens(module), ...chain];
      const symbol = resolveCandidate(candidate);
      if (symbol) {
        resolveEdge(row.edge_key, symbol.key, 0.8);
        resolved += 1;
        break;
      }
    }
  }
  return resolved;
}
