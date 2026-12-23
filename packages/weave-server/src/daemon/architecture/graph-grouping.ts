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

export interface DependencyGroup {
  id: string;
  name: string;
  kind: 'module' | 'package';
  path?: string;
}

export function groupOfDependencyFile(
  file: string,
  modules: ArchitectureModule[],
  groupBy: 'module' | 'package',
): DependencyGroup {
  if (groupBy === 'module') {
    const mod = moduleForFile(file, modules);
    if (mod) return { id: `module:${mod.id}`, name: mod.name, kind: 'module', path: mod.includedPaths[0] };
    const pkg = packageGroup(file);
    return { id: `unmapped:${pkg}`, name: pkg, kind: 'module', path: pkg };
  }
  const pkg = packageGroup(file);
  return { id: `package:${pkg}`, name: pkg, kind: 'package', path: pkg };
}

export function groupOfDependencyRef(ref: string): DependencyGroup {
  let name = ref;
  if (ref.startsWith('@')) {
    const parts = ref.split('/');
    name = parts.length >= 2 ? `${parts[0]}/${parts[1]}` : ref;
  } else if (!ref.startsWith('.')) {
    name = ref.split('/')[0] ?? ref;
  }
  return { id: `external:${name}`, name, kind: 'package', path: name };
}
