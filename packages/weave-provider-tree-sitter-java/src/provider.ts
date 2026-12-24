import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-java.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

const spec: TreeSitterLanguageSpec = {
  id: 'java',
  extensions: ['.java'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-java',
  nodes: {
    function: ['constructor_declaration'],
    method: ['method_declaration'],
    class: ['class_declaration', 'record_declaration'],
    interface: ['interface_declaration'],
    enum: ['enum_declaration'],
    variable: ['field_declaration'],
    import: ['import_declaration'],
    call: ['method_invocation', 'object_creation_expression'],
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
  id: 'tree-sitter-java',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
