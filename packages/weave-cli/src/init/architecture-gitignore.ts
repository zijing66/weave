import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { logger } from '@weavecode/core';
import { WEAVE_ARCHITECTURE_GITIGNORE } from './weave-runtime-paths.js';
import { findGitRepoRoot } from './git-commit.js';
import { t } from '../i18n/index.js';

export async function ensureArchitectureGitignore(targetDir: string): Promise<boolean> {
  if (!(await findGitRepoRoot(targetDir))) return false;
  const file = path.join(targetDir, '.weave', 'architecture', '.gitignore');
  const existing = await readFile(file, 'utf-8').catch(() => null);
  if (existing !== null) {
    if (existing !== WEAVE_ARCHITECTURE_GITIGNORE) logger.dim(t('init.archGitignore.exists'));
    return false;
  }
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, WEAVE_ARCHITECTURE_GITIGNORE, 'utf-8');
  return true;
}
