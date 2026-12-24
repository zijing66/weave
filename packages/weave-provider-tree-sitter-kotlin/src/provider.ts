import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec, type TreeSitterNodeLike } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-kotlin.wasm', import.meta.url));

function resolveKotlinName(node: TreeSitterNodeLike): string | null {
  const direct = node.childForFieldName('name')?.text.trim();
  if (direct) return direct;
  for (const child of node.namedChildren) {
    if (['type_identifier', 'simple_identifier', 'identifier'].includes(child.type)) return child.text.trim();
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

const spec: TreeSitterLanguageSpec = {
  id: 'kotlin',
  extensions: ['.kt', '.kts'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-kotlin',
  nodes: {
    namespace: ['package_header'],
    class: ['class_declaration', 'object_declaration'],
    interface: ['interface_declaration'],
    function: ['function_declaration'],
    import: ['import_header'],
    call: ['call_expression'],
  },
  fields: { name: 'name', body: 'body', params: 'function_value_parameters' },
  hooks: { resolveName: resolveKotlinName },
};

runTreeSitterProvider({
  id: 'tree-sitter-kotlin',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
