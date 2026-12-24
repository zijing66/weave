import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-ruby.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

const spec: TreeSitterLanguageSpec = {
  id: 'ruby',
  extensions: ['.rb', '.rake', '.gemspec', '.ru'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-ruby',
  nodes: {
    class: ['class'],
    namespace: ['module'],
    method: ['method', 'singleton_method'],
    call: ['call'],
  },
  fields: { name: 'name', body: 'body', params: 'parameters' },
  hooks: {
    isImport: (text) => /^(?:require|require_relative|load)\b/.test(text.trim()),
    extractImport: (text) => {
      const match = text.trim().match(/^(?:require|require_relative|load)[\s(]+['"]([^'"]+)['"]/);
      return match ? [match[1]!] : null;
    },
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-ruby',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
