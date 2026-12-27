import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type TreeSitterImportBinding,
  type TreeSitterImportSpec,
  type TreeSitterLanguageSpec,
  type TreeSitterNodeLike,
} from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-cpp.wasm', import.meta.url));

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

function cppModuleInfo(file: string): Record<string, unknown> {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const withoutExt = normalized.replace(/\.[A-Za-z0-9+]+$/, '');
  const parts = withoutExt.split('/').filter(Boolean);
  return { modulePath: parts, isPackage: false, moduleKind: 'cpp-source' };
}

function cppLineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

function cppLocalBindingsFromSource(source: string): TreeSitterImportBinding[] {
  const bindings: TreeSitterImportBinding[] = [];
  const seen = new Set<string>();
  const add = (local: string, typePath: string, line: number): void => {
    const key = `${local}:${line}`;
    const imported = typePath.split('::').filter(Boolean).pop() ?? '';
    if (!local || !imported || seen.has(key)) return;
    seen.add(key);
    bindings.push({ local, imported, kind: 'named', line });
  };
  for (const match of source.matchAll(/\bauto\s+([a-z_]\w*)\s*=\s*new\s+([A-Z][A-Za-z0-9_:]*)\s*\(/g)) {
    add(match[1]!, match[2]!, cppLineAt(source, match.index ?? 0));
  }
  for (const match of source.matchAll(/\b([A-Z][A-Za-z0-9_:]*)(?:<[^>{};]+>)?\s+([a-z_]\w*)\s*[;=\[]/g)) {
    add(match[2]!, match[1]!, cppLineAt(source, match.index ?? 0));
  }
  return bindings;
}

function cppTypeHierarchyFromSource(source: string): Array<{ type: string; bases: string[] }> {
  const out: Array<{ type: string; bases: string[] }> = [];
  const re = /\b(?:class|struct)\s+([A-Z]\w*)[^{;]*?:\s*([^{]+?)\{/g;
  for (const match of source.matchAll(re)) {
    const bases = match[2]!
      .split(',')
      .map((part) =>
        part
          .replace(/\b(?:public|private|protected|virtual)\b/g, '')
          .replace(/<[^>]*>/g, '')
          .trim()
          .split('::')
          .pop() ?? '',
      )
      .filter((name) => /^[A-Za-z_]\w*$/.test(name));
    if (bases.length > 0) out.push({ type: match[1]!, bases: [...new Set(bases)] });
  }
  return out;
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

function compileIncludeDirs(workspaceRoot: string | undefined): string[] {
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
  const dirs = new Set<string>();
  for (const entry of cached.entries) {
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

function parseCppImportsFromSource(
  source: string,
  file: string,
  workspaceRoot?: string,
): TreeSitterImportSpec[] {
  const normalizedFile = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const dir = path.posix.dirname(normalizedFile);
  const includeDirs = compileIncludeDirs(workspaceRoot);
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
  id: 'cpp',
  extensions: ['.cpp'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-cpp',
  nodes: {
    function: ['function_definition'],
    class: ['struct_specifier', 'union_specifier', 'class_specifier'],
    enum: ['enum_specifier'],
    typeAlias: ['type_definition', 'alias_declaration'],
    namespace: ['namespace_definition'],
    import: ['preproc_include', 'using_declaration'],
    call: ['call_expression'],
  },
  fields: { name: 'name', body: 'body', params: 'parameters', returnType: 'type' },
  hooks: {
    resolveName: resolveCName,
    moduleInfo: ({ file, source }) => {
      const info = cppModuleInfo(file);
      const localBindings = cppLocalBindingsFromSource(source);
      const typeHierarchy = cppTypeHierarchyFromSource(source);
      return {
        ...info,
        ...(localBindings.length > 0 ? { localBindings } : {}),
        ...(typeHierarchy.length > 0 ? { typeHierarchy } : {}),
      };
    },
    extractImportBindingsFromSource: (source, ctx) =>
      parseCppImportsFromSource(source, ctx.file, ctx.workspaceRoot),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-cpp',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
