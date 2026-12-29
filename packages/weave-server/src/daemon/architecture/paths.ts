import { mkdir, rm } from 'node:fs/promises';
import { existsSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getArchitectureProjectCacheDir } from '../../db/paths.js';
import type { ArchitectureSettings } from '../settings/schema.js';

export const ARCHITECTURE_CACHE_DB_FILENAME = 'analysis-cache.sqlite';

export interface ArchitectureCachePaths {
  location: 'project' | 'global';
  dir: string;
  dbPath: string;
  cachePath: string;
}

export function resolveArchitectureCachePaths(
  projectRoot: string,
  projectId: number,
  settings: Pick<ArchitectureSettings, 'cache'>,
): ArchitectureCachePaths {
  const location = settings.cache.location === 'global' ? 'global' : 'project';
  const dir =
    location === 'global'
      ? getArchitectureProjectCacheDir(projectId)
      : path.join(projectRoot, '.weave', 'architecture', 'cache');
  return {
    location,
    dir,
    dbPath: path.join(dir, 'architecture.sqlite'),
    cachePath: path.join(dir, ARCHITECTURE_CACHE_DB_FILENAME),
  };
}

export function isUncPath(p: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(p) || /^\/\/[^/]+\/[^/]+/.test(p);
}

export async function ensureArchitectureCacheDir(paths: ArchitectureCachePaths): Promise<void> {
  await mkdir(paths.dir, { recursive: true });
}

export function architectureLocationWarnings(
  projectRoot: string,
  paths: ArchitectureCachePaths,
): string[] {
  const warnings: string[] = [];
  if (paths.location === 'project' && isUncPath(path.resolve(projectRoot))) {
    warnings.push('wal-unreliable');
  }
  if (!existsSync(paths.dir)) return warnings;
  try {
    // 目录存在但不可写时提示改全局缓存；只做探测，不写文件。
    const probe = path.join(paths.dir, `.write-probe-${process.pid}`);
    writeFileSync(probe, '');
    unlinkSync(probe);
  } catch {
    warnings.push('cache-unwritable');
  }
  return warnings;
}

export async function removeArchitectureCaches(projectRoot: string, projectId: number): Promise<void> {
  await rm(path.join(projectRoot, '.weave', 'architecture', 'cache'), {
    recursive: true,
    force: true,
    maxRetries: 2,
  });
  await rm(getArchitectureProjectCacheDir(projectId), { recursive: true, force: true, maxRetries: 2 });
}
