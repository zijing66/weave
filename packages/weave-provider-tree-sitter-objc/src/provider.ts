import { fileURLToPath } from 'node:url';
import { readPackageVersion, type ProviderCapabilities } from '@weavecode/weave-provider-sdk';
import { runTreeSitterProvider, type TreeSitterLanguageSpec, type TreeSitterNodeLike } from '@weavecode/weave-provider-tree-sitter-core';

const grammarPath = fileURLToPath(new URL('../grammar/tree-sitter-objc.wasm', import.meta.url));

function resolveObjCName(node: TreeSitterNodeLike): string | null {
  const text = node.text.trim();
  const method = text.match(/^[+-]\s*\([^)]*\)\s*([A-Za-z_]\w*)/);
  if (method) return method[1]!;
  const declaration = text.match(/^@(?:interface|implementation)\s+([A-Za-z_]\w*)/);
  if (declaration) return declaration[1]!;
  const direct = node.childForFieldName('name')?.text.trim();
  if (direct) return direct;
  let declarator = node.childForFieldName('declarator');
  for (let depth = 0; declarator && depth < 8; depth += 1) {
    if (['identifier', 'field_identifier', 'type_identifier'].includes(declarator.type)) {
      return declarator.text.trim();
    }
    declarator = declarator.childForFieldName('declarator') ?? declarator.childForFieldName('name');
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
  id: 'objc',
  extensions: ['.m', '.mm'],
  grammarPath,
  grammarVersion: 'tree-sitter-wasms@0.1.13/tree-sitter-objc',
  nodes: {
    class: ['class_interface', 'class_implementation'],
    method: ['method_declaration', 'method_definition'],
    function: ['function_definition'],
    import: ['preproc_include'],
    call: ['call_expression'],
  },
  fields: { name: 'name', body: 'body', params: 'parameters' },
  hooks: { resolveName: resolveObjCName },
};

runTreeSitterProvider({
  id: 'tree-sitter-objc',
  version: readPackageVersion(import.meta.url),
  capabilities,
  spec,
});
