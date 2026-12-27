import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type FrameworkRouteSpec,
  type TreeSitterImportBinding,
  type TreeSitterImportSpec,
  type TreeSitterLanguageSpec,
} from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-python.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

function extractPythonRoutes(source: string): FrameworkRouteSpec[] {
  const lines = source.split(/\r?\n/);
  const fastapiHint = /\bFastAPI\b|\bAPIRouter\b/.test(source);
  const flaskHint = /\bFlask\b|\bBlueprint\b/.test(source);
  const routes: FrameworkRouteSpec[] = [];
  let pending: Array<{ framework: string; method: string; path: string; line: number; column: number }> = [];
  for (let i = 0; i < lines.length; i += 1) {
    const line = lines[i]!;
    const dec = line.match(
      /^\s*@([A-Za-z_][\w.]*)\.(get|post|put|delete|patch|options|head|route|api_route)\s*\((.*)$/,
    );
    if (dec) {
      const verb = dec[2]!.toLowerCase();
      const args = dec[3] ?? '';
      const path = args.match(/["']([^"']+)["']/)?.[1];
      if (path) {
        let methods: string[];
        if (verb === 'route' || verb === 'api_route') {
          const list = args.match(/methods\s*=\s*\[([^\]]*)\]/)?.[1] ?? '';
          const parsed = [...list.matchAll(/["']([A-Za-z]+)["']/g)].map((m) => m[1]!.toUpperCase());
          methods = parsed.length > 0 ? parsed : ['GET'];
        } else {
          methods = [verb.toUpperCase()];
        }
        const framework =
          verb === 'route' ? 'flask' : verb === 'api_route' ? 'fastapi' : fastapiHint && !flaskHint ? 'fastapi' : 'flask';
        const column = Math.max(0, line.indexOf('@'));
        for (const method of methods) {
          pending.push({ framework, method, path, line: i + 1, column });
        }
      }
      continue;
    }
    if (pending.length === 0) continue;
    const def = line.match(/^\s*(?:async\s+)?def\s+([A-Za-z_]\w*)\s*\(/);
    if (def) {
      const handler = def[1]!;
      for (const item of pending) routes.push({ ...item, handler });
      pending = [];
      continue;
    }
    if (line.trim() && !line.trim().startsWith('@') && !line.trim().startsWith('#')) pending = [];
  }
  return routes;
}

function pythonModuleInfo(file: string): Record<string, unknown> {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const withoutExt = normalized.replace(/\.(?:py|pyi)$/i, '');
  const parts = withoutExt.split('/').filter(Boolean);
  const isPackage = parts.length > 0 && parts[parts.length - 1] === '__init__';
  if (isPackage) parts.pop();
  return { modulePath: parts, isPackage, moduleKind: 'python-module' };
}

function parseFromImportBindings(body: string): NonNullable<TreeSitterImportSpec['bindings']> {
  const bindings: NonNullable<TreeSitterImportSpec['bindings']> = [];
  const cleaned = body.replace(/\(/g, ' ').replace(/\)/g, ' ').replace(/#[^\n]*/g, ' ');
  for (const part of cleaned.split(',')) {
    const item = part.trim();
    if (!item) continue;
    if (item === '*') {
      bindings.push({ kind: 'wildcard' });
      continue;
    }
    const match = item.match(/^([A-Za-z_]\w*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
    if (!match) continue;
    const imported = match[1]!;
    bindings.push({ local: match[2] ?? imported, imported, kind: 'named' });
  }
  return bindings;
}

function parsePlainImportSpecs(body: string): TreeSitterImportSpec[] {
  const specs: TreeSitterImportSpec[] = [];
  const cleaned = body.replace(/#[^\n]*/g, '');
  for (const part of cleaned.split(',')) {
    const item = part.trim();
    const match = item.match(/^([A-Za-z_][\w.]*)(?:\s+as\s+([A-Za-z_]\w*))?$/);
    if (!match) continue;
    const module = match[1]!;
    const local = match[2] ?? module.split('.')[0]!;
    specs.push({ specifier: module, bindings: [{ local, module, kind: 'module' }] });
  }
  return specs;
}

function parsePythonImports(nodeText: string): TreeSitterImportSpec[] | null {
  const text = nodeText.replace(/\r?\n/g, ' ').replace(/#.*$/, '').trim();
  const fromMatch = text.match(/^from\s+([.\w]+)\s+import\s+(.+)$/);
  if (fromMatch) {
    const specifier = fromMatch[1]!;
    return [{ specifier, bindings: parseFromImportBindings(fromMatch[2]!) }];
  }
  const importMatch = text.match(/^import\s+(.+)$/);
  if (!importMatch) return null;
  const specs = parsePlainImportSpecs(importMatch[1]!);
  return specs.length > 0 ? specs : null;
}

function parsePythonImportsFromSource(source: string): TreeSitterImportSpec[] {
  const text = source.replace(/\r\n?/g, '\n');
  const specs: TreeSitterImportSpec[] = [];
  const fromRe = /^[ \t]*from[ \t]+([.\w]+)[ \t]+import[ \t]+(\([^)]*\)|[^\n#]+)/gm;
  for (const match of text.matchAll(fromRe)) {
    const specifier = match[1]!;
    const bindings = parseFromImportBindings(match[2]!);
    if (bindings.length > 0) specs.push({ specifier, bindings });
  }
  const importRe = /^[ \t]*import[ \t]+([^\n#]+)/gm;
  for (const match of text.matchAll(importRe)) {
    specs.push(...parsePlainImportSpecs(match[1]!));
  }
  return specs;
}

function pythonLineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

function pythonLocalBindingsFromSource(source: string): TreeSitterImportBinding[] {
  const bindings: TreeSitterImportBinding[] = [];
  const seen = new Set<string>();
  const add = (local: string, imported: string, line: number): void => {
    const key = `${local}:${line}`;
    if (!local || !imported || seen.has(key)) return;
    seen.add(key);
    bindings.push({ local, imported, kind: 'named', line });
  };
  for (const match of source.matchAll(/\b([a-z_]\w*)\s*:\s*([A-Z][A-Za-z0-9_]*)\b/g)) {
    add(match[1]!, match[2]!, pythonLineAt(source, match.index ?? 0));
  }
  for (const match of source.matchAll(/^\s*([a-z_]\w*)\s*=\s*([A-Z][A-Za-z0-9_]*)\s*\(/gm)) {
    add(match[1]!, match[2]!, pythonLineAt(source, match.index ?? 0));
  }
  return bindings;
}

function pythonTypeHierarchyFromSource(source: string): Array<{ type: string; bases: string[] }> {
  const out: Array<{ type: string; bases: string[] }> = [];
  const re = /^[ \t]*class[ \t]+([A-Za-z_]\w*)[ \t]*(?:\(([^)]*)\))?[ \t]*:/gm;
  for (const match of source.matchAll(re)) {
    const raw = match[2]?.trim();
    if (!raw) continue;
    const bases = raw
      .split(',')
      .map((part) => part.trim().split('=')[0]!.trim().split('.').pop() ?? '')
      .filter((name) => name && name !== 'object' && /^[A-Za-z_]\w*$/.test(name));
    if (bases.length > 0) out.push({ type: match[1]!, bases: [...new Set(bases)] });
  }
  return out;
}

const spec: TreeSitterLanguageSpec = {
  id: 'python',
  extensions: ['.py', '.pyi'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-python',
  nodes: {
    function: ['function_definition'],
    class: ['class_definition'],
    import: ['import_statement', 'import_from_statement'],
    call: ['call'],
  },
  fields: {
    name: 'name',
    body: 'body',
    params: 'parameters',
    returnType: 'return_type',
  },
  hooks: {
    extractImportBindings: (nodeText) => parsePythonImports(nodeText),
    extractImportBindingsFromSource: (source) => parsePythonImportsFromSource(source),
    moduleInfo: ({ file, source }) => {
      const info = pythonModuleInfo(file);
      const localBindings = pythonLocalBindingsFromSource(source);
      const typeHierarchy = pythonTypeHierarchyFromSource(source);
      return {
        ...info,
        ...(localBindings.length > 0 ? { localBindings } : {}),
        ...(typeHierarchy.length > 0 ? { typeHierarchy } : {}),
      };
    },
    extractRoutes: ({ source }) => extractPythonRoutes(source),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-python',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
