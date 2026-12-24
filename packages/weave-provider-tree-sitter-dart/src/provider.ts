import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec, type TreeSitterNodeLike } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-dart.wasm', import.meta.url));

function resolveDartName(node: TreeSitterNodeLike): string | null {
  const direct = node.childForFieldName('name')?.text.trim();
  if (direct) return direct;
  for (const child of node.namedChildren) {
    if (child.type === 'identifier') return child.text.trim();
  }
  return null;
}

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

const spec: TreeSitterLanguageSpec = {
  id: 'dart',
  extensions: ['.dart'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-dart',
  nodes: {
    class: ['class_definition'],
    interface: ['mixin_declaration'],
    enum: ['enum_declaration'],
    method: ['method_signature'],
    function: ['function_signature'],
    import: ['import_or_export'],
  },
  fields: { name: 'name', body: 'body', params: 'formal_parameter_list' },
  hooks: { resolveName: resolveDartName },
};

runTreeSitterProvider({
  id: 'tree-sitter-dart',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
