import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type TreeSitterImportSpec,
  type TreeSitterLanguageSpec,
  type TreeSitterNodeLike,
} from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-c.wasm', import.meta.url));

function resolveCName(node: TreeSitterNodeLike): string | null {
  const direct = node.childForFieldName('name')?.text.trim();
  if (direct) return direct;
  let decl = node.childForFieldName('declarator');
  for (let depth = 0; decl && depth < 8; depth += 1) {
    if (['identifier', 'field_identifier', 'type_identifier', 'qualified_identifier', 'operator_name', 'destructor_name', 'namespace_identifier'].includes(decl.type)) {
      return decl.text.trim();
    }
    decl = decl.childForFieldName('declarator') ?? decl.childForFieldName('name');
  }
  return null;
}

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

function cModuleInfo(file: string): Record<string, unknown> {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const withoutExt = normalized.replace(/\.[A-Za-z0-9+]+$/, '');
  const parts = withoutExt.split('/').filter(Boolean);
  return { modulePath: parts, isPackage: false, moduleKind: 'c-source' };
}

interface CompileCommandEntry {
  directory?: string;
  file?: string;
  command?: string;
  arguments?: string[];
}

const compileCommandsCache = new Map<string, { mtimeMs: number; entries: CompileCommandEntry[] }>();

function tokenizeCommand(command: string): string[] {
  const tokens: string[] = [];
  const re = /"([^"]*)"|'([^']*)'|(\S+)/g;
  for (const match of command.matchAll(re)) tokens.push(match[1] ?? match[2] ?? match[3] ?? '');
  return tokens;
}

function compileIncludeDirs(workspaceRoot: string | undefined, file: string): string[] {
  if (!workspaceRoot) return [];
  const full = path.join(workspaceRoot, 'compile_commands.json');
  let stat;
  try {
    stat = statSync(full);
  } catch {
    return [];
  }
  let cached = compileCommandsCache.get(full);
  if (!cached || cached.mtimeMs !== stat.mtimeMs) {
    try {
      const parsed = JSON.parse(readFileSync(full, 'utf-8'));
      const entries = Array.isArray(parsed)
        ? parsed.filter((item): item is CompileCommandEntry => Boolean(item) && typeof item === 'object')
        : [];
      cached = { mtimeMs: stat.mtimeMs, entries };
      compileCommandsCache.set(full, cached);
    } catch {
      return [];
    }
  }
  const absFile = path.resolve(workspaceRoot, file);
  const matched = cached.entries.filter(
    (entry) => entry.file && path.resolve(path.resolve(workspaceRoot, entry.directory ?? '.'), entry.file) === absFile,
  );
  const selected = matched.length > 0 ? matched : cached.entries;
  const dirs = new Set<string>();
  for (const entry of selected) {
    const base = path.resolve(workspaceRoot, entry.directory ?? '.');
    const args = Array.isArray(entry.arguments)
      ? entry.arguments.map(String)
      : entry.command
        ? tokenizeCommand(entry.command)
        : [];
    for (let i = 0; i < args.length; i += 1) {
      const arg = args[i]!;
      if (arg === '-I' || arg === '-isystem' || arg === '/I') {
        const value = args[i + 1];
        if (value) {
          dirs.add(path.resolve(base, value));
          i += 1;
        }
      } else if ((arg.startsWith('-I') || arg.startsWith('/I')) && arg.length > 2) {
        dirs.add(path.resolve(base, arg.slice(2)));
      }
    }
  }
  return [...dirs];
}

function parseCImportsFromSource(
  source: string,
  file: string,
  workspaceRoot?: string,
): TreeSitterImportSpec[] {
  const normalizedFile = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const dir = path.posix.dirname(normalizedFile);
  const includeDirs = compileIncludeDirs(workspaceRoot, normalizedFile);
  const specs: TreeSitterImportSpec[] = [];
  const includeRe = /^\s*#\s*include\s*(["<])([^">]+)[">]/gm;
  for (const match of source.matchAll(includeRe)) {
    const quote = match[1] === '"';
    const includePath = match[2]!.trim();
    const bases: string[] = [];
    if (quote) bases.push(dir === '.' ? '' : dir);
    if (workspaceRoot) {
      for (const includeDir of includeDirs) {
        const rel = path.relative(workspaceRoot, includeDir).replaceAll('\\', '/');
        if (!rel || (!rel.startsWith('..') && !path.isAbsolute(rel))) bases.push(rel === '.' ? '' : rel);
      }
    }
    if (!quote && bases.length === 0) bases.push('');
    const modules = new Set<string>();
    for (const base of bases) {
      const joined = path.posix.normalize(path.posix.join(base, includePath));
      if (!joined || joined.startsWith('..') || joined.startsWith('/')) continue;
      const module = joined.replace(/\.[A-Za-z0-9+]+$/, '').split('/').filter(Boolean).join('.');
      if (module) modules.add(module);
    }
    if (modules.size === 0) continue;
    specs.push({
      specifier: includePath,
      bindings: [...modules].map((module) => ({ kind: 'wildcard' as const, module })),
    });
  }
  return specs;
}

const spec: TreeSitterLanguageSpec = {
  id: 'c',
  extensions: ['.c'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-c',
  nodes: {
    function: ['function_definition'],
    class: ['struct_specifier', 'union_specifier'],
    enum: ['enum_specifier'],
    typeAlias: ['type_definition'],
    namespace: [],
    import: ['preproc_include'],
    call: ['call_expression'],
  },
  fields: { name: 'name', body: 'body', params: 'parameters', returnType: 'type' },
  hooks: {
    resolveName: resolveCName,
    moduleInfo: ({ file }) => cModuleInfo(file),
    extractImportBindingsFromSource: (source, ctx) =>
      parseCImportsFromSource(source, ctx.file, ctx.workspaceRoot),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-c',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
