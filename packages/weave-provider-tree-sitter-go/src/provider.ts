import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type FrameworkRouteSpec,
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
    extractRoutes: ({ source }) => extractGoRoutes(source),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-go',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
