import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-bash.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

const spec: TreeSitterLanguageSpec = {
  id: 'bash',
  extensions: ['.sh', '.bash'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-bash',
  nodes: {
    function: ['function_definition'],
    call: ['command'],
  },
  fields: { name: 'name', body: 'body' },
  hooks: {
    isImport: (text) => /^(?:source|\.)\s+/.test(text.trim()),
    extractImport: (text) => {
      const match = text.trim().match(/^(?:source|\.)\s+['"]?([^\s'"]+)['"]?/);
      return match ? [match[1]!] : null;
    },
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-bash',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
