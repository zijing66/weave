import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type FrameworkRouteSpec,
  type TreeSitterImportSpec,
  type TreeSitterLanguageSpec,
} from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-go.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

function joinGoPath(prefix: string, path: string): string {
  const parts = [prefix, path].map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return '/';
  return `/${parts.join('/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')}`;
}

function extractGoRoutes(source: string): FrameworkRouteSpec[] {
  const lines = source.split(/\r?\n/);
  const routes: FrameworkRouteSpec[] = [];
  const groups = new Map<string, string>();
  const chiHint = /go-chi\/chi/.test(source);
  const ginHint = /gin-gonic\/gin/.test(source);
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const group = line.match(/([A-Za-z_]\w*)\s*:?=\s*([A-Za-z_]\w*)\.Group\(\s*"([^"]*)"/);
    if (group) {
      const parent = groups.get(group[2]!) ?? '';
      groups.set(group[1]!, joinGoPath(parent, group[3] ?? ''));
      continue;
    }
    const handlerExprOf = (raw: string): string => raw.trim().split('.').pop() ?? raw.trim();
    const route = line.match(
      /([A-Za-z_]\w*)\.(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS|Get|Post|Put|Delete|Patch)\(\s*"([^"]*)"\s*,\s*([A-Za-z_][\w.]*)/,
    );
    if (route) {
      const receiver = route[1]!;
      const verb = route[2]!;
      const method = verb.toUpperCase();
      const framework = chiHint && !ginHint ? 'chi' : ginHint ? 'gin' : verb !== method ? 'chi' : 'gin';
      const column = Math.max(0, line.indexOf(`${receiver}.${verb}`));
      routes.push({
        framework,
        method,
        path: joinGoPath(groups.get(receiver) ?? '', route[3] ?? ''),
        handler: handlerExprOf(route[4]!),
        line: i + 1,
        column,
      });
      continue;
    }
    const explicit = line.match(
      /([A-Za-z_]\w*)\.(?:Method|Handle)\(\s*"(GET|POST|PUT|DELETE|PATCH|HEAD|OPTIONS)"\s*,\s*"([^"]*)"\s*,\s*([A-Za-z_][\w.]*)/,
    );
    if (explicit) {
      const receiver = explicit[1]!;
      const framework = chiHint ? 'chi' : ginHint ? 'gin' : 'chi';
      const column = Math.max(0, line.indexOf(`${receiver}.`));
      routes.push({
        framework,
        method: explicit[2]!.toUpperCase(),
        path: joinGoPath(groups.get(receiver) ?? '', explicit[3] ?? ''),
        handler: handlerExprOf(explicit[4]!),
        line: i + 1,
        column,
      });
    }
  }
  return routes;
}

interface GoModuleContext {
  prefix: string | null;
  rootParts: string[];
}

const goModuleCache = new Map<string, { mtimeMs: number; value: GoModuleContext }>();

function readGoModuleCached(file: string): GoModuleContext | null {
  let stat;
  try {
    stat = statSync(file);
  } catch {
    return null;
  }
  const cached = goModuleCache.get(file);
  if (cached && cached.mtimeMs === stat.mtimeMs) return cached.value;
  let content: string;
  try {
    content = readFileSync(file, 'utf-8');
  } catch {
    return null;
  }
  const prefix = content.match(/^\s*module\s+(\S+)/m)?.[1] ?? null;
  const value: GoModuleContext = { prefix, rootParts: [] };
  goModuleCache.set(file, { mtimeMs: stat.mtimeMs, value });
  return value;
}

function goModuleFor(workspaceRoot: string | undefined, file: string): GoModuleContext | null {
  if (!workspaceRoot) return null;
  let dir = path.posix.dirname(file.replaceAll('\\', '/'));
  for (;;) {
    const relGoMod = path.posix.join(dir, 'go.mod');
    const context = readGoModuleCached(path.join(workspaceRoot, relGoMod));
    if (context) {
      context.rootParts = dir && dir !== '.' ? dir.split('/').filter(Boolean) : [];
      return context;
    }
    if (!dir || dir === '.' || dir === '/') return null;
    const parent = path.posix.dirname(dir);
    if (parent === dir) return null;
    dir = parent;
  }
}

function goCanonicalModule(importPath: string, ctx: { workspaceRoot?: string; file: string }): string {
  const mod = goModuleFor(ctx.workspaceRoot, ctx.file);
  const rawParts = importPath.split('/').filter(Boolean);
  if (mod?.prefix) {
    if (importPath === mod.prefix) return mod.rootParts.join('.') || rawParts.join('.');
    if (importPath.startsWith(`${mod.prefix}/`)) {
      return [...mod.rootParts, ...importPath.slice(mod.prefix.length + 1).split('/').filter(Boolean)].join('.');
    }
  }
  return rawParts.join('.');
}

function goModuleInfo(ctx: { file: string; source: string }): Record<string, unknown> {
  const normalized = ctx.file.replaceAll('\\', '/').replace(/^\.\//, '');
  const parts = normalized.split('/').filter(Boolean);
  parts.pop();
  const packageName = ctx.source.match(/^\s*package\s+([A-Za-z_]\w*)/m)?.[1];
  return {
    modulePath: parts,
    isPackage: true,
    moduleKind: 'go-package',
    ...(packageName ? { packageName } : {}),
  };
}

function parseGoImports(
  source: string,
  ctx: { workspaceRoot?: string; file: string },
): TreeSitterImportSpec[] {
  const specs: TreeSitterImportSpec[] = [];
  const addImport = (alias: string | undefined, importPath: string): void => {
    if (!importPath) return;
    const canonical = goCanonicalModule(importPath, ctx);
    let binding: TreeSitterImportSpec['bindings'];
    if (alias === '_') binding = [];
    else if (alias === '.') binding = [{ kind: 'wildcard', module: canonical }];
    else if (alias) binding = [{ local: alias, module: canonical, kind: 'namespace' }];
    else binding = [{ module: canonical, kind: 'namespace' }];
    specs.push({ specifier: importPath, bindings: binding });
  };
  const blockRe = /\bimport\s*\(([\s\S]*?)\)/g;
  for (const match of source.matchAll(blockRe)) {
    for (const rawLine of match[1]!.split(/\r?\n/)) {
      const line = rawLine.replace(/\/\/.*$/, '');
      const item = line.match(/^\s*(?:([A-Za-z_.]\w*)\s+)?["`]([^"`]+)["`]/);
      if (item) addImport(item[1], item[2]!);
    }
  }
  const withoutBlocks = source.replace(blockRe, '');
  const singleRe = /^\s*import\s+(?:([A-Za-z_.]\w*)\s+)?["`]([^"`]+)["`]/gm;
  for (const match of withoutBlocks.matchAll(singleRe)) {
    addImport(match[1], match[2]!);
  }
  return specs;
}

const spec: TreeSitterLanguageSpec = {
  id: 'go',
  extensions: ['.go'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13',
  nodes: {
    function: ['function_declaration'],
    method: ['method_declaration'],
    typeAlias: ['type_spec'],
    import: ['import_spec'],
    call: ['call_expression'],
  },
  fields: {
    name: 'name',
    body: 'body',
    params: 'parameters',
    returnType: 'result',
    type: 'type',
  },
  hooks: {
    isExported: (nodeText) => {
      const match = nodeText.match(/\b(?:func|type)\s+(?:\([^)]*\)\s*)?([A-Za-z_]\w*)/);
      return Boolean(match?.[1] && /^[A-Z]/.test(match[1]));
    },
    extractImportBindingsFromSource: (source, ctx) => parseGoImports(source, ctx),
    moduleInfo: (ctx) => goModuleInfo(ctx),
    extractRoutes: ({ source }) => extractGoRoutes(source),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-go',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
