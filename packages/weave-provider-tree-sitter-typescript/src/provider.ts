import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-typescript.wasm', import.meta.url));
const tsxGrammarPath = fileURLToPath(new URL('../grammar/tree-sitter-tsx.wasm', import.meta.url));
const jsGrammarPath = fileURLToPath(new URL('../grammar/tree-sitter-javascript.wasm', import.meta.url));

const capabilities: ProviderCapabilities = {
  features: ['symbols', 'imports', 'calls', 'diagnostics'],
  incremental: false,
  workspaceIsolation: true,
  workspaceIndex: false,
  statefulness: 'stateless',
};

const spec: TreeSitterLanguageSpec = {
  id: 'typescript',
  extensions: ['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'],
  grammarPath,
  grammarPathByExtension: {
    '.ts': grammarPath,
    '.mts': grammarPath,
    '.cts': grammarPath,
    '.tsx': tsxGrammarPath,
    '.js': jsGrammarPath,
    '.jsx': jsGrammarPath,
    '.mjs': jsGrammarPath,
    '.cjs': jsGrammarPath,
  },
  grammarVersion: 'tree-sitter-wasms@0.1.13',
  nodes: {
    function: ['function_declaration', 'generator_function_declaration'],
    method: ['method_definition'],
    class: ['class_declaration', 'abstract_class_declaration'],
    interface: ['interface_declaration'],
    enum: ['enum_declaration'],
    typeAlias: ['type_alias_declaration'],
    variable: ['variable_declarator'],
    import: ['import_statement'],
    call: ['call_expression'],
  },
  fields: {
    name: 'name',
    body: 'body',
    params: 'parameters',
    returnType: 'return_type',
  },
  hooks: {
    isExported: (nodeText) => /^\s*export\b/.test(nodeText),
  },
};

runTreeSitterProvider({
  id: 'tree-sitter-typescript',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
