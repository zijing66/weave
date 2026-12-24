import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-csharp.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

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
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-csharp',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
