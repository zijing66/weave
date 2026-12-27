import { chmodSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { t } from '../../i18n/index.js';
import type { Command } from '../../parser.js';

const START = '# weave-arch-hook:start';
const END = '# weave-arch-hook:end';
const BLOCK = `${START}\nWEAVE_ARCH_HOOK=1 weave arch check --project "$(git rev-parse --show-toplevel)" --changed --require-fresh --reindex >/dev/null || exit 1\n${END}`;

export function preCommitHookPath(projectPath: string): string {
  let hooksPath = '';
  try {
    hooksPath = execFileSync('git', ['config', '--get', 'core.hooksPath'], {
      cwd: projectPath,
      encoding: 'utf8',
      windowsHide: true,
      timeout: 10_000,
    }).trim();
  } catch {
    hooksPath = '';
  }
  if (hooksPath) return path.resolve(projectPath, hooksPath, 'pre-commit');
  const gitPath = execFileSync('git', ['rev-parse', '--git-path', 'hooks/pre-commit'], {
    cwd: projectPath,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
  }).trim();
  return path.resolve(projectPath, gitPath);
}

export function installArchHook(projectPath: string): { path: string; changed: boolean } {
  let hookPath: string;
  try {
    hookPath = preCommitHookPath(projectPath);
  } catch {
    throw new Error('not a git repository');
  }
  const existing = existsSync(hookPath) ? readFileSync(hookPath, 'utf8') : '';
  const start = existing.indexOf(START);
  const end = existing.indexOf(END);
  let next: string;
  if (start >= 0 && end > start) {
    next = existing.slice(0, start) + BLOCK + existing.slice(end + END.length);
  } else {
    const prefix = existing.length > 0 && !existing.endsWith('\n') ? `${existing}\n` : existing;
    next = `${prefix}${prefix ? '\n' : '#!/bin/sh\n'}${BLOCK}\n`;
  }
  if (next === existing) return { path: hookPath, changed: false };
  mkdirSync(path.dirname(hookPath), { recursive: true });
  writeFileSync(hookPath, next, 'utf8');
  if (process.platform !== 'win32') {
    try {
      chmodSync(hookPath, 0o755);
    } catch {
      /* best-effort */
    }
  }
  return { path: hookPath, changed: true };
}

export function uninstallArchHook(projectPath: string): { path: string; changed: boolean; removed: boolean } {
  let hookPath: string;
  try {
    hookPath = preCommitHookPath(projectPath);
  } catch {
    throw new Error('not a git repository');
  }
  if (!existsSync(hookPath)) return { path: hookPath, changed: false, removed: false };
  const existing = readFileSync(hookPath, 'utf8');
  const start = existing.indexOf(START);
  const end = existing.indexOf(END);
  if (start < 0 || end <= start) return { path: hookPath, changed: false, removed: false };
  const next = (existing.slice(0, start) + existing.slice(end + END.length)).replace(/\n{3,}/g, '\n\n');
  if (next.trim() === '' || next.trim() === '#!/bin/sh') {
    rmSync(hookPath, { force: true });
    return { path: hookPath, changed: true, removed: true };
  }
  writeFileSync(hookPath, next.endsWith('\n') ? next : `${next}\n`, 'utf8');
  return { path: hookPath, changed: true, removed: false };
}

export const installArchHookCommand: Command = {
  name: 'install',
  description: 'cmd.arch.hook.install.desc',
  options: [{ name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() }],
  action(ctx) {
    try {
      const result = installArchHook(path.resolve(String(ctx.flags.project ?? process.cwd())));
      console.log(t('out.arch.hook.installed', { path: result.path }));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  },
};

export const uninstallArchHookCommand: Command = {
  name: 'uninstall',
  description: 'cmd.arch.hook.uninstall.desc',
  options: [{ name: 'project', description: 'flag.arch.project', type: 'string', default: process.cwd() }],
  action(ctx) {
    try {
      const result = uninstallArchHook(path.resolve(String(ctx.flags.project ?? process.cwd())));
      console.log(t('out.arch.hook.uninstalled', { path: result.path }));
    } catch (err) {
      console.error(err instanceof Error ? err.message : String(err));
      process.exitCode = 1;
    }
  },
};

export const archHookCommand: Command = {
  name: 'hook',
  description: 'cmd.arch.hook.desc',
  subcommands: [installArchHookCommand, uninstallArchHookCommand],
  action() {
    console.error('usage: weave arch hook <install|uninstall>');
    process.exitCode = 1;
  },
};
