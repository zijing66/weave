import type { ArchitectureModule } from '@weavecode/core';
import { matchesAnyGlob } from './knowledge/glob.js';

export function packageGroup(file: string): string {
  const parts = file.split('/');
  if (parts[0] === 'packages' && parts.length >= 3) return `${parts[0]}/${parts[1]}`;
  return parts.length > 1 ? parts[0]! : '(root)';
}

export function moduleForFile(file: string, modules: ArchitectureModule[]): ArchitectureModule | null {
  return modules.find((m) => matchesAnyGlob(file, m.includedPaths) && !matchesAnyGlob(file, m.excludedPaths)) ?? null;
}

export type DependencyGroupKind = 'module' | 'package' | 'external' | 'unresolved' | 'doc' | 'symbol' | 'route';
export type DependencyGroupCategory =
  | 'source'
  | 'external-library'
  | 'unresolved-local'
  | 'unresolved-symbol'
  | 'documentation'
  | 'route';

export interface DependencyGroup {
  id: string;
  name: string;
  kind: DependencyGroupKind;
  category: DependencyGroupCategory;
  path?: string;
}

export function groupOfDependencyFile(
  file: string,
  modules: ArchitectureModule[],
  groupBy: 'module' | 'package',
): DependencyGroup {
  if (groupBy === 'module') {
    const mod = moduleForFile(file, modules);
    if (mod) return { id: `module:${mod.id}`, name: mod.name, kind: 'module', category: 'source', path: mod.includedPaths[0] };
    const pkg = packageGroup(file);
    return { id: `unmapped:${pkg}`, name: pkg, kind: 'module', category: 'source', path: pkg };
  }
  const pkg = packageGroup(file);
  return { id: `package:${pkg}`, name: pkg, kind: 'package', category: 'source', path: pkg };
}

const LIBRARY_RELATIONS = new Set(['imports', 'exports', 'loads-dynamically']);

function isLocalSpecifier(ref: string): boolean {
  return (
    ref.startsWith('.') ||
    ref.startsWith('/') ||
    ref.startsWith('\\') ||
    ref.startsWith('@/') ||
    ref.startsWith('~/') ||
    ref.startsWith('#') ||
    /^[A-Za-z]:[\\/]/.test(ref)
  );
}

function normalizeExternalRef(ref: string): string {
  if (ref.startsWith('@')) {
    const parts = ref.split('/');
    return parts.length >= 2 ? `${parts[0]}/${parts[1]}` : ref;
  }
  return ref.split('/')[0] ?? ref;
}

export function groupOfDependencyRef(ref: string, relation = 'references'): DependencyGroup {
  const normalizedRef = ref.trim();
  if (!normalizedRef || normalizedRef === '(unresolved)') {
    return {
      id: 'unresolved-symbol:(unresolved)',
      name: normalizedRef || '(unresolved)',
      kind: 'unresolved',
      category: 'unresolved-symbol',
      path: normalizedRef,
    };
  }
  if (!LIBRARY_RELATIONS.has(relation) || isLocalSpecifier(normalizedRef)) {
    const category = LIBRARY_RELATIONS.has(relation) ? 'unresolved-local' : 'unresolved-symbol';
    return {
      id: `${category}:${normalizedRef}`,
      name: normalizedRef,
      kind: 'unresolved',
      category,
      path: normalizedRef,
    };
  }
  const name = normalizeExternalRef(normalizedRef);
  return { id: `external:${name}`, name, kind: 'external', category: 'external-library', path: name };
}
