import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec, type TreeSitterNodeLike } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-cpp.wasm', import.meta.url));

function resolveCName(node: TreeSitterNodeLike): string | null {
  const direct = node.childForFieldName('name')?.text.trim();
  if (direct) return direct;
  let decl = node.childForFieldName('declarator');
  for (let depth = 0; decl && depth < 8; depth += 1) {
    if (['identifier', 'field_identifier', 'type_identifier', 'qualified_identifier', 'operator_name', 'destructor_name', 'namespace_identifier'].includes(decl.type)) {
      return decl.text.trim();
    }
    decl = decl.childForFieldName('declarator') ?? decl.childForFieldName('name');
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
  id: 'cpp',
  extensions: ['.cpp'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-cpp',
  nodes: {
    function: ['function_definition'],
    class: ['struct_specifier', 'union_specifier', 'class_specifier'],
    enum: ['enum_specifier'],
    typeAlias: ['type_definition', 'alias_declaration'],
    namespace: ['namespace_definition'],
    import: ['preproc_include', 'using_declaration'],
    call: ['call_expression'],
  },
  fields: { name: 'name', body: 'body', params: 'parameters', returnType: 'type' },
  hooks: { resolveName: resolveCName },
};

runTreeSitterProvider({
  id: 'tree-sitter-cpp',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
