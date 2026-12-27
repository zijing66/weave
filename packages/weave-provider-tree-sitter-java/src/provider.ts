import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type FrameworkRouteSpec,
  type TreeSitterImportBinding,
  type TreeSitterImportSpec,
  type TreeSitterLanguageSpec,
} from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-java.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

function joinPath(prefix: string, path: string): string {
  const parts = [prefix, path].map((part) => part.trim()).filter(Boolean);
  if (parts.length === 0) return '/';
  return `/${parts.join('/').replace(/^\/+|\/+$/g, '').replace(/\/+/g, '/')}`;
}

function springMethods(kind: string, args: string): string[] {
  if (kind === 'GetMapping') return ['GET'];
  if (kind === 'PostMapping') return ['POST'];
  if (kind === 'PutMapping') return ['PUT'];
  if (kind === 'DeleteMapping') return ['DELETE'];
  if (kind === 'PatchMapping') return ['PATCH'];
  const found = [...args.matchAll(/RequestMethod\.([A-Z]+)/g)].map((m) => m[1]!);
  return found.length > 0 ? [...new Set(found)] : ['ANY'];
}

function extractJavaRoutes(source: string): FrameworkRouteSpec[] {
  const lines = source.split(/\r?\n/);
  const routes: FrameworkRouteSpec[] = [];
  let pending: Array<{ method: string; path: string; line: number; column: number }> = [];
  let basePrefix = '';
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const annotation = line.match(
      /^\s*@(RequestMapping|GetMapping|PostMapping|PutMapping|DeleteMapping|PatchMapping)\b\s*(?:\((.*)\))?/,
    );
    if (annotation) {
      const kind = annotation[1]!;
      const args = annotation[2] ?? '';
      const path = args.match(/["']([^"']+)["']/)?.[1] ?? '';
      const column = Math.max(0, line.indexOf('@'));
      for (const method of springMethods(kind, args)) {
        pending.push({ method, path, line: i + 1, column });
      }
      continue;
    }
    if (pending.length === 0) continue;
    if (line.trim().startsWith('@') || line.trim().startsWith('//') || line.trim() === '') continue;
    if (/^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|sealed|non-sealed)\s+)*(?:class|record|interface|enum)\b/.test(line)) {
      basePrefix = pending.find((item) => item.path)?.path ?? '';
      pending = [];
      continue;
    }
    const methodDecl = line.match(/^\s*(?:(?:public|protected|private|static|final|abstract|synchronized|native|default)\s+)*[\w<>,.[\]? ]+\s+([A-Za-z_$][\w$]*)\s*\(/);
    if (methodDecl) {
      const handler = methodDecl[1]!;
      for (const item of pending) {
        routes.push({
          framework: 'spring',
          method: item.method,
          path: joinPath(basePrefix, item.path),
          handler,
          line: item.line,
          column: item.column,
        });
      }
      pending = [];
      continue;
    }
    pending = [];
  }
  return routes;
}

function javaModuleInfo(file: string, source: string): Record<string, unknown> {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const base = (normalized.split('/').pop() ?? normalized).replace(/\.java$/i, '');
  const pkg = source.match(/\bpackage\s+([A-Za-z_][\w.]*)\s*;/)?.[1];
  const pkgParts = pkg ? pkg.split('.').filter(Boolean) : [];
  return {
    modulePath: [...pkgParts, base],
    isPackage: true,
    moduleKind: 'java-class',
    ...(pkg ? { packageName: pkg } : {}),
  };
}

function parseJavaImportsFromSource(source: string): TreeSitterImportSpec[] {
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const specs: TreeSitterImportSpec[] = [];
  const importRe = /^\s*import\s+(static\s+)?([A-Za-z_][\w.]*(?:\.\*)?)\s*;/gm;
  for (const match of cleaned.matchAll(importRe)) {
    const isStatic = Boolean(match[1]);
    const raw = match[2]!;
    if (raw.endsWith('.*')) {
      const module = raw.slice(0, -2);
      specs.push({ specifier: raw, bindings: [{ kind: 'wildcard', module }] });
      continue;
    }
    const tokens = raw.split('.').filter(Boolean);
    if (tokens.length === 0) continue;
    const imported = tokens[tokens.length - 1]!;
    if (isStatic) {
      const module = tokens.slice(0, -1).join('.');
      if (!module) continue;
      specs.push({
        specifier: raw,
        bindings: [{ local: imported, imported, module, kind: 'named' }],
      });
    } else {
      specs.push({
        specifier: raw,
        bindings: [{ local: imported, imported, module: raw, kind: 'named' }],
      });
    }
  }
  return specs;
}

function javaLineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

function javaLocalBindingsFromSource(source: string): TreeSitterImportBinding[] {
  const bindings: TreeSitterImportBinding[] = [];
  const seen = new Set<string>();
  const add = (local: string, typePath: string, line: number): void => {
    const key = `${local}:${line}`;
    const tokens = typePath.split('.').filter(Boolean);
    const imported = tokens[tokens.length - 1];
    if (!local || !imported || seen.has(key)) return;
    seen.add(key);
    bindings.push({ local, imported, kind: 'named', line });
  };
  for (const match of source.matchAll(/\bvar\s+([a-z_]\w*)\s*=\s*new\s+([A-Z][A-Za-z0-9_.]*)\s*\(/g)) {
    add(match[1]!, match[2]!, javaLineAt(source, match.index ?? 0));
  }
  for (const match of source.matchAll(/\b([A-Z][A-Za-z0-9_.]*)(?:<[^>{};]+>)?\s+([a-z_]\w*)\s*(?:=|;|\[)/g)) {
    add(match[2]!, match[1]!, javaLineAt(source, match.index ?? 0));
  }
  return bindings;
}

function javaTypeHierarchyFromSource(source: string): Array<{ type: string; bases: string[] }> {
  const out: Array<{ type: string; bases: string[] }> = [];
  const re = /\b(?:class|interface|enum|record)\s+([A-Z]\w*)(?:<[^>{]*>)?[^{]*?\{/g;
  const parseBases = (raw: string): string[] =>
    raw
      .split(',')
      .map((part) => part.replace(/<[^>]*>/g, '').trim().split('.').pop() ?? '')
      .filter((name) => /^[A-Za-z_]\w*$/.test(name));
  for (const match of source.matchAll(re)) {
    const header = match[0].slice(0, match[0].lastIndexOf('{'));
    const bases = new Set<string>();
    const extendsMatch = header.match(/\bextends\s+(.+?)(?=\bimplements\b|$)/);
    const implementsMatch = header.match(/\bimplements\s+(.+?)$/);
    for (const raw of [extendsMatch?.[1], implementsMatch?.[1]]) {
      if (raw) for (const base of parseBases(raw)) bases.add(base);
    }
    if (bases.size > 0) out.push({ type: match[1]!, bases: [...bases] });
  }
  return out;
}

const spec: TreeSitterLanguageSpec = {
  id: 'java',
  extensions: ['.java'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-java',
  nodes: {
    function: ['constructor_declaration'],
    method: ['method_declaration'],
    class: ['class_declaration', 'record_declaration'],
    interface: ['interface_declaration'],
    enum: ['enum_declaration'],
    variable: ['field_declaration'],
    import: ['import_declaration'],
    call: ['method_invocation', 'object_creation_expression'],
  },
  fields: {
    name: 'name',
    body: 'body',
    params: 'parameters',
    returnType: 'type',
  },
  hooks: {
    isExported: (nodeText) => /\bpublic\b/.test(nodeText),
    extractImportBindingsFromSource: (source) => parseJavaImportsFromSource(source),
    moduleInfo: ({ file, source }) => {
      const info = javaModuleInfo(file, source);
      const localBindings = javaLocalBindingsFromSource(source);
      const typeHierarchy = javaTypeHierarchyFromSource(source);
      return {
        ...info,
        ...(localBindings.length > 0 ? { localBindings } : {}),
        ...(typeHierarchy.length > 0 ? { typeHierarchy } : {}),
      };
    },
    extractRoutes: ({ source }) => extractJavaRoutes(source),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-java',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
