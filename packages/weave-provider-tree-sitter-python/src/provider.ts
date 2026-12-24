import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import {
  runTreeSitterProvider,
  type FrameworkRouteSpec,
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
    extractRoutes: ({ source }) => extractPythonRoutes(source),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-python',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
