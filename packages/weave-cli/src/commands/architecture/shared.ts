import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  ArchitectureError,
  ArchitectureService,
  getArchitectureProjectCacheDir,
  getDbPath,
  openDatabase,
  readDaemonSettings,
  ProjectRepository,
} from '@weavecode/server';
import type { ArchitectureSettings } from '@weavecode/server';
import { t } from '../../i18n/index.js';

export interface CliArchitectureContext {
  projectId: number;
  projectPath: string;
  service: ArchitectureService;
  close(): void;
}

export async function withCliArchitecture<T>(
  projectInput: string,
  fn: (ctx: CliArchitectureContext) => Promise<T>,
  opts: { needCache?: boolean } = {},
): Promise<T | null> {
  const projectPath = path.resolve(projectInput);
  const db = openDatabase(getDbPath());
  const projects = new ProjectRepository(db);
  const project = projects.getByPath(projectPath);
  if (!project) {
    console.error(t('out.arch.error.projectNotRegistered', { path: projectPath }));
    process.exitCode = 1;
    db.close();
    return null;
  }
  if (project.archivedAt) {
    console.error(t('out.arch.error.archived', { path: projectPath }));
    process.exitCode = 1;
    db.close();
    return null;
  }
  const settings = (await readDaemonSettings()).architecture;
  if (!settings?.enabled) {
    console.error(t('out.arch.error.disabled'));
    process.exitCode = 1;
    db.close();
    return null;
  }
  const dir = resolveCacheDir(projectPath, project.id, settings);
  if (opts.needCache && !existsSync(path.join(dir, 'architecture.sqlite'))) {
    db.close();
    return null;
  }
  const service = new ArchitectureService({
    projects,
    getSettings: () => settings,
  });
  let closed = false;
  const close = (): void => {
    if (closed) return;
    closed = true;
    service.close();
    try {
      db.close();
    } catch {
      /* already closed */
    }
  };
  try {
    return await fn({
      projectId: project.id,
      projectPath,
      service,
      close,
    });
  } catch (err) {
    if (err instanceof ArchitectureError) {
      console.error(`${t('out.arch.error.failed')}: ${err.code}: ${err.message}`);
    } else {
      console.error(`${t('out.arch.error.failed')}: ${err instanceof Error ? err.message : String(err)}`);
    }
    process.exitCode = 1;
    return null;
  } finally {
    close();
  }
}

function resolveCacheDir(projectPath: string, projectId: number, settings: ArchitectureSettings): string {
  if (settings.cache.location === 'global') return getArchitectureProjectCacheDir(projectId);
  return path.join(projectPath, '.weave', 'architecture', 'cache');
}
