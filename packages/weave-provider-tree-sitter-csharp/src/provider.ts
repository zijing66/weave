import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type TreeSitterImportBinding,
  type TreeSitterImportSpec,
  type TreeSitterLanguageSpec,
} from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-csharp.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

function csharpModuleInfo(file: string, source: string): Record<string, unknown> {
  const normalized = file.replaceAll('\\', '/').replace(/^\.\//, '');
  const base = (normalized.split('/').pop() ?? normalized).replace(/\.cs$/i, '');
  const ns = source.match(/\bnamespace\s+([A-Za-z_][\w.]*)/)?.[1];
  const parts = ns ? ns.split('.').filter(Boolean) : [base];
  return {
    modulePath: parts,
    isPackage: true,
    moduleKind: 'csharp-namespace',
    ...(ns ? { packageName: ns } : {}),
  };
}

function parseCsharpImportsFromSource(source: string): TreeSitterImportSpec[] {
  const cleaned = source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/\/\/[^\n]*/g, '');
  const specs: TreeSitterImportSpec[] = [];
  const usingRe = /^\s*using\s+(?:(static)\s+)?(?:([A-Za-z_]\w*)\s*=\s*)?([A-Za-z_][\w.]*)\s*;/gm;
  for (const match of cleaned.matchAll(usingRe)) {
    const alias = match[2];
    const target = match[3]!;
    if (alias) {
      specs.push({ specifier: target, bindings: [{ local: alias, module: target, kind: 'namespace' }] });
    } else {
      specs.push({ specifier: target, bindings: [{ kind: 'wildcard', module: target }] });
    }
  }
  return specs;
}

function csharpLineAt(source: string, index: number): number {
  let line = 1;
  for (let i = 0; i < index; i += 1) if (source.charCodeAt(i) === 10) line += 1;
  return line;
}

function csharpLocalBindingsFromSource(source: string): TreeSitterImportBinding[] {
  const bindings: TreeSitterImportBinding[] = [];
  const seen = new Set<string>();
  const add = (local: string, typePath: string, line: number): void => {
    const key = `${local}:${line}`;
    if (!local || !typePath || seen.has(key)) return;
    const tokens = typePath.split('.').filter(Boolean);
    const imported = tokens[tokens.length - 1];
    if (!imported) return;
    seen.add(key);
    const module = tokens.length > 1 ? tokens.slice(0, -1).join('.') : undefined;
    bindings.push({
      local,
      imported,
      kind: 'named',
      line,
      ...(module ? { module } : {}),
    });
  };
  for (const match of source.matchAll(/\bvar\s+([a-z_]\w*)\s*=\s*new\s+([A-Z][A-Za-z0-9_.]*)\s*\(/g)) {
    add(match[1]!, match[2]!, csharpLineAt(source, match.index ?? 0));
  }
  for (const match of source.matchAll(/\b([A-Z][A-Za-z0-9_.]*)\s+([a-z_]\w*)\s*=\s*new\s+([A-Z][A-Za-z0-9_.]*)\s*\(/g)) {
    add(match[2]!, match[3]!, csharpLineAt(source, match.index ?? 0));
  }
  for (const match of source.matchAll(/\b([A-Z][A-Za-z0-9_.]*)\s+([a-z_]\w*)\s*=/g)) {
    add(match[2]!, match[1]!, csharpLineAt(source, match.index ?? 0));
  }
  return bindings;
}

function csharpTypeHierarchyFromSource(source: string): Array<{ type: string; bases: string[] }> {
  const out: Array<{ type: string; bases: string[] }> = [];
  const re = /\b(?:class|record|struct|interface)\s+([A-Z]\w*)(?:<[^>{]*>)?\s*:\s*([^{]+?)\{/g;
  for (const match of source.matchAll(re)) {
    const bases = match[2]!
      .replace(/<[^>]*>/g, '')
      .split(',')
      .map((part) => part.trim().split('.').pop() ?? '')
      .filter((name) => /^[A-Za-z_]\w*$/.test(name));
    if (bases.length > 0) out.push({ type: match[1]!, bases: [...new Set(bases)] });
  }
  return out;
}

const spec: TreeSitterLanguageSpec = {
  id: 'csharp',
  extensions: ['.cs'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-c-sharp',
  nodes: {
    function: ['constructor_declaration', 'destructor_declaration', 'local_function_statement'],
    method: ['method_declaration'],
    class: ['class_declaration', 'record_declaration'],
    interface: ['interface_declaration'],
    struct: ['struct_declaration'],
    enum: ['enum_declaration'],
    namespace: ['namespace_declaration'],
    import: ['using_directive'],
    call: ['invocation_expression', 'object_creation_expression'],
  },
  fields: {
    name: 'name',
    body: 'body',
    params: 'parameters',
    returnType: 'type',
  },
  hooks: {
    isExported: (nodeText) => /\bpublic\b/.test(nodeText),
    extractImportBindingsFromSource: (source) => parseCsharpImportsFromSource(source),
    moduleInfo: ({ file, source }) => {
      const info = csharpModuleInfo(file, source);
      const localBindings = csharpLocalBindingsFromSource(source);
      const typeHierarchy = csharpTypeHierarchyFromSource(source);
      return {
        ...info,
        ...(localBindings.length > 0 ? { localBindings } : {}),
        ...(typeHierarchy.length > 0 ? { typeHierarchy } : {}),
      };
    },
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-csharp',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
