import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-php.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

const spec: TreeSitterLanguageSpec = {
  id: 'php',
  extensions: ['.php', '.phtml'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-php',
  nodes: {
    namespace: ['namespace_definition'],
    class: ['class_declaration', 'enum_declaration'],
    interface: ['interface_declaration', 'trait_declaration'],
    function: ['function_definition'],
    method: ['method_declaration'],
    import: ['namespace_use_declaration'],
    call: ['function_call_expression', 'member_call_expression', 'scoped_call_expression', 'object_creation_expression'],
  },
  fields: { name: 'name', body: 'body', params: 'parameters', returnType: 'return_type' },
  hooks: {
    isExported: (text) => /\bpublic\b/.test(text),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-php',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
