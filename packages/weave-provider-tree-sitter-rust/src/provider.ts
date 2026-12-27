import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type TreeSitterImportBinding,
  type TreeSitterImportSpec,
  type TreeSitterLanguageSpec,
} from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-rust.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

interface RustModuleInfo {
  [key: string]: unknown;
  modulePath: string[];
  isPackage: boolean;
  moduleKind: string;
}

interface RustUseLeaf {
  segments: string[];
  alias?: string;
  glob?: boolean;
}

const cargoNameCache = new Map<string, { mtimeMs: number; name: string | null }>();

function cargoPackageName(file: string, workspaceRoot: string | undefined): string | null {
  if (!workspaceRoot) return null;
  let dir = path.posix.dirname(file.replaceAll('\\', '/'));
  for (;;) {
    const rel = path.posix.join(dir === '.' ? '' : dir, 'Cargo.toml');
    const full = path.join(workspaceRoot, rel);
    let stat;
    try {
      stat = statSync(full);
    } catch {
      stat = null;
    }
    if (stat) {
      const cached = cargoNameCache.get(full);
      if (cached && cached.mtimeMs === stat.mtimeMs) return cached.name;
      let name: string | null = null;
      try {
        const content = readFileSync(full, 'utf-8');
        const start = content.search(/^\[package\]/m);
        if (start >= 0) {
          const rest = content.slice(start);
          const nextSection = rest.slice(1).search(/^\[/m);
          const packageSection = nextSection >= 0 ? rest.slice(0, nextSection + 1) : rest;
          const match = packageSection.match(/^\s*name\s*=\s*"([^"]+)"/m);
          if (match) name = match[1]!.replaceAll('-', '_');
        }
      } catch {
        name = null;
      }
      cargoNameCache.set(full, { mtimeMs: stat.mtimeMs, name });
      if (name) return name;
    }
    if (!dir || dir === '.' || dir === '/') return null;
    const parent = path.posix.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function rustModuleInfo(file: string, workspaceRoot?: string): RustModuleInfo {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const withoutExt = normalized.replace(/\.rs$/i, '');
  const parts = withoutExt.split('/').filter(Boolean);
  const srcPos = parts.lastIndexOf('src');
  let crateName = 'crate';
  let within: string[];
  if (srcPos >= 0) {
    crateName = srcPos > 0 ? parts[srcPos - 1]! : 'crate';
    within = parts.slice(srcPos + 1);
  } else {
    within = parts;
  }
  const last = within[within.length - 1];
  if (last === 'lib' || last === 'main') within = [];
  else if (last === 'mod') within.pop();
  const manifestName = cargoPackageName(file, workspaceRoot);
  if (manifestName) crateName = manifestName;
  return { modulePath: [crateName, ...within], isPackage: true, moduleKind: 'rust-module' };
}

function splitRustUseItems(text: string): string[] {
  const items: string[] = [];
  let depth = 0;
  let start = 0;
  for (let i = 0; i < text.length; i += 1) {
    const ch = text[i]!;
    if (ch === '{') depth += 1;
    else if (ch === '}') depth -= 1;
    else if (ch === ',' && depth === 0) {
      items.push(text.slice(start, i));
      start = i + 1;
    }
  }
  items.push(text.slice(start));
  return items.map((item) => item.trim()).filter(Boolean);
}

function parseRustUseTree(raw: string, prefix: string[]): RustUseLeaf[] {
  const text = raw.trim();
  if (!text) return [];
  const brace = text.indexOf('{');
  if (brace >= 0) {
    const before = text.slice(0, brace).replace(/::$/, '').trim();
    const close = text.lastIndexOf('}');
    const inside = close > brace ? text.slice(brace + 1, close) : '';
    const base = before ? [...prefix, ...before.split('::').map((part) => part.trim()).filter(Boolean)] : prefix;
    const leaves: RustUseLeaf[] = [];
    for (const item of splitRustUseItems(inside)) leaves.push(...parseRustUseTree(item, base));
    return leaves;
  }
  let body = text;
  let alias: string | undefined;
  const asMatch = body.match(/\s+as\s+([A-Za-z_]\w*)$/);
  if (asMatch) {
    alias = asMatch[1];
    body = body.slice(0, asMatch.index).trim();
  }
  const segments = [...prefix, ...body.split('::').map((part) => part.trim()).filter(Boolean)];
  if (segments.length > 0 && segments[segments.length - 1] === '*') {
    segments.pop();
    return [{ segments, glob: true, alias }];
  }
  return segments.length > 0 ? [{ segments, alias }] : [];
}

function canonicalRustSegments(segments: readonly string[], info: RustModuleInfo): string[] {
  const parts = [...segments];
  const crateName = info.modulePath[0] ?? 'crate';
  if (parts[0] === 'crate') return [crateName, ...parts.slice(1)];
  if (parts[0] === 'self') return [...info.modulePath, ...parts.slice(1)];
  if (parts[0] === 'super') {
    const base = [...info.modulePath];
    while (parts[0] === 'super') {
      parts.shift();
      base.pop();
    }
    return [...base, ...parts];
  }
  return parts;
}

function parseRustImportsFromSource(source: string, file: string, workspaceRoot?: string): TreeSitterImportSpec[] {
  const info = rustModuleInfo(file, workspaceRoot);
  const specs: TreeSitterImportSpec[] = [];
  const cleanedSource = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const useRe = /(?:^|\n)\s*(?:pub(?:\s*\([^)]*\))?\s+)?use\s+([^;]+);/g;
  for (const match of cleanedSource.matchAll(useRe)) {
    const body = match[1]!.trim();
    if (!body) continue;
    const specifier = body.replace(/\s+/g, '').replace(/^::/, '');
    const bindings: NonNullable<TreeSitterImportSpec['bindings']> = [];
    for (const leaf of parseRustUseTree(body, [])) {
      const segments = canonicalRustSegments(leaf.segments, info);
      if (segments.length === 0) continue;
      if (leaf.glob) {
        bindings.push({ kind: 'wildcard', module: segments.join('.') });
        continue;
      }
      const imported = segments[segments.length - 1]!;
      const parent = segments.slice(0, -1);
      if (imported === 'self' && parent.length > 0) {
        bindings.push({ local: leaf.alias ?? parent[parent.length - 1], module: parent.join('.'), kind: 'namespace' });
        continue;
      }
      if (parent.length === 0) continue;
      bindings.push({
        local: leaf.alias ?? imported,
        imported,
        module: parent.join('.'),
        kind: 'named',
      });
    }
    if (bindings.length > 0) specs.push({ specifier, bindings });
  }
  return specs;
}

function rustLineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

function rustLocalBindingsFromSource(source: string): TreeSitterImportBinding[] {
  const bindings: TreeSitterImportBinding[] = [];
  const seen = new Set<string>();
  const add = (local: string, typePath: string, line: number): void => {
    const key = `${local}:${line}`;
    if (!local || !typePath || seen.has(key)) return;
    const segments = typePath.split('::').filter(Boolean);
    const imported = segments[segments.length - 1];
    if (!imported) return;
    seen.add(key);
    bindings.push({ local, imported, kind: 'named', line });
  };
  for (const match of source.matchAll(/\blet\s+(?:mut\s+)?([a-z_]\w*)\s*:\s*([A-Z][A-Za-z0-9_:]*)/g)) {
    add(match[1]!, match[2]!, rustLineAt(source, match.index ?? 0));
  }
  for (const match of source.matchAll(/\blet\s+(?:mut\s+)?([a-z_]\w*)\s*=\s*(?:[A-Za-z_]\w*::)*([A-Z][A-Za-z0-9_]*)/g)) {
    add(match[1]!, match[2]!, rustLineAt(source, match.index ?? 0));
  }
  return bindings;
}

function rustTypeHierarchyFromSource(source: string): Array<{ type: string; bases: string[] }> {
  const out: Array<{ type: string; bases: string[] }> = [];
  const lastSegment = (raw: string): string => raw.replace(/<[^>]*>/g, '').trim().split('::').pop() ?? '';
  for (const match of source.matchAll(/\btrait\s+([A-Z]\w*)(?:<[^>{]*>)?\s*:\s*([^{]+?)\{/g)) {
    const bases = match[2]!
      .split('+')
      .map((part) => lastSegment(part))
      .filter((name) => /^[A-Za-z_]\w*$/.test(name));
    if (bases.length > 0) out.push({ type: match[1]!, bases: [...new Set(bases)] });
  }
  for (const match of source.matchAll(/\bimpl(?:<[^>]*>)?\s+([A-Z][A-Za-z0-9_:<>]*)\s+for\s+([A-Z][A-Za-z0-9_:<>]*)/g)) {
    const base = lastSegment(match[1]!);
    const type = lastSegment(match[2]!);
    if (base && type && /^[A-Za-z_]\w*$/.test(base) && /^[A-Za-z_]\w*$/.test(type)) {
      out.push({ type, bases: [base] });
    }
  }
  return out;
}

const spec: TreeSitterLanguageSpec = {
  id: 'rust',
  extensions: ['.rs'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-rust',
  nodes: {
    function: ['function_item'],
    class: ['struct_item', 'union_item'],
    interface: ['trait_item'],
    enum: ['enum_item'],
    typeAlias: ['type_item'],
    variable: ['const_item', 'static_item'],
    namespace: ['mod_item'],
    import: ['use_declaration'],
    call: ['call_expression', 'macro_invocation'],
    instantiate: ['struct_expression'],
  },
  fields: {
    name: 'name',
    body: 'body',
    params: 'parameters',
    returnType: 'return_type',
  },
  hooks: {
    isExported: (nodeText) => /\bpub\b/.test(nodeText),
    extractImportBindingsFromSource: (source, ctx) =>
      parseRustImportsFromSource(source, ctx.file, ctx.workspaceRoot),
    moduleInfo: ({ file, source, workspaceRoot }) => {
      const info = rustModuleInfo(file, workspaceRoot);
      const localBindings = rustLocalBindingsFromSource(source);
      const typeHierarchy = rustTypeHierarchyFromSource(source);
      return {
        ...info,
        ...(localBindings.length > 0 ? { localBindings } : {}),
        ...(typeHierarchy.length > 0 ? { typeHierarchy } : {}),
      };
    },
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-rust',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
