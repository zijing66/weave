import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-rust.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

const spec: TreeSitterLanguageSpec = {
  id: 'rust',
  extensions: ['.rs'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-rust',
  nodes: {
    function: ['function_item'],
    class: ['struct_item', 'union_item'],
    interface: ['trait_item'],
    enum: ['enum_item'],
    typeAlias: ['type_item'],
    variable: ['const_item', 'static_item'],
    namespace: ['mod_item'],
    import: ['use_declaration'],
    call: ['call_expression', 'macro_invocation'],
    instantiate: ['struct_expression'],
  },
  fields: {
    name: 'name',
    body: 'body',
    params: 'parameters',
    returnType: 'return_type',
  },
  hooks: {
    isExported: (nodeText) => /\bpub\b/.test(nodeText),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-rust',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
