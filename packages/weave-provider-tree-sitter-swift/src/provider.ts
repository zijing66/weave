import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec, type TreeSitterNodeLike } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-swift.wasm', import.meta.url));

function resolveSwiftName(node: TreeSitterNodeLike): string | null {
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
  id: 'swift',
  extensions: ['.swift'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-swift',
  nodes: {
    class: ['class_declaration', 'struct_declaration', 'actor_declaration'],
    interface: ['protocol_declaration'],
    enum: ['enum_declaration'],
    function: ['function_declaration'],
    import: ['import_declaration'],
    call: ['call_expression'],
  },
  fields: { name: 'name', body: 'body', params: 'function_value_parameters' },
  hooks: { resolveName: resolveSwiftName },
};

runTreeSitterProvider({
  id: 'tree-sitter-swift',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
