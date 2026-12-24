import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-go.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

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
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-go',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
