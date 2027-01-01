import { execFileSync } from 'node:child_process';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import {
  parseGitStatusOutput,
  provisionalGitSummary,
  readGitHeadState,
  readSessionGitStatus,
  resetSessionGitCacheForTest,
} from '../session-git.js';

const hasGit = (() => {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
})();

const GIT_ENV = {
  ...process.env,
  GIT_AUTHOR_NAME: 'weave-test',
  GIT_AUTHOR_EMAIL: 'test@example.invalid',
  GIT_COMMITTER_NAME: 'weave-test',
  GIT_COMMITTER_EMAIL: 'test@example.invalid',
};

const git = (args: string[], cwd: string): string =>
  execFileSync('git', args, { cwd, encoding: 'utf8', env: GIT_ENV });

const dirs: string[] = [];
afterEach(() => {
  resetSessionGitCacheForTest();
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true, maxRetries: 5 });
});

describe('session git status', () => {
  it('parses branch, staged/unstaged, rename, conflict and untracked entries', () => {
    const stdout = [
      '## main...origin/main [ahead 5]',
      ' M a.ts',
      'A  b.ts',
      '?? new.txt',
      'R  renamed.ts',
      'old.ts',
      'UU conflict.ts',
      '',
    ].join('\0');
    const status = parseGitStatusOutput(stdout, '2026-12-28T00:00:00.000Z');
    expect(status).toMatchObject({
      available: true,
      branch: 'main',
      detached: false,
      clean: false,
      checkedAt: '2026-12-28T00:00:00.000Z',
      counts: {
        total: 5,
        staged: 2,
        modified: 1,
        added: 1,
        deleted: 0,
        renamed: 1,
        untracked: 1,
        conflicted: 1,
      },
    });
  });

  it('parses detached HEAD and clean tree', () => {
    const status = parseGitStatusOutput('## HEAD (no branch)\0');
    expect(status).toMatchObject({ branch: null, detached: true, clean: true });
    expect(status.counts.total).toBe(0);
  });

  it.skipIf(!hasGit)('reads branch/detached from HEAD and builds provisional summary', () => {
    const root = mkdtempSync(path.join(tmpdir(), 'weave-session-head-'));
    dirs.push(root);
    git(['init', '-b', 'main'], root);
    git(['config', 'user.email', 'test@example.invalid'], root);
    git(['config', 'user.name', 'weave-test'], root);
    writeFileSync(path.join(root, 'a.txt'), 'a\n');
    git(['add', '-A'], root);
    git(['commit', '-qm', 'init'], root);
    expect(readGitHeadState(root)).toEqual({ branch: 'main', detached: false });
    expect(provisionalGitSummary(root)).toMatchObject({
      branch: 'main',
      detached: false,
      pending: true,
      clean: true,
    });
    git(['checkout', '-q', '--detach'], root);
    expect(readGitHeadState(root)).toEqual({ branch: null, detached: true });
    expect(provisionalGitSummary(root)).toMatchObject({ branch: null, detached: true, pending: true });
  });

  it.skipIf(!hasGit)('falls back to HEAD when git status omits the branch header', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'weave-session-fallback-'));
    dirs.push(root);
    git(['init', '-b', 'main'], root);
    git(['config', 'user.email', 'test@example.invalid'], root);
    git(['config', 'user.name', 'weave-test'], root);
    writeFileSync(path.join(root, 'a.txt'), 'a\n');
    git(['add', '-A'], root);
    git(['commit', '-qm', 'init'], root);
    const status = await readSessionGitStatus(
      root,
      async () => ({ code: 0, stdout: ' M a.txt\0', stderr: '' }),
      { fresh: true },
    );
    expect(status).toMatchObject({ available: true, branch: 'main', detached: false, clean: false });
  });

  it.skipIf(!hasGit)('reads real repository status including untracked files', async () => {
    const root = mkdtempSync(path.join(tmpdir(), 'weave-session-git-'));
    dirs.push(root);
    git(['init', '-b', 'main'], root);
    git(['config', 'user.email', 'test@example.invalid'], root);
    git(['config', 'user.name', 'weave-test'], root);
    writeFileSync(path.join(root, 'tracked.txt'), 'base\n');
    git(['add', '-A'], root);
    git(['commit', '-qm', 'init'], root);

    writeFileSync(path.join(root, 'tracked.txt'), 'changed\n');
    mkdirSync(path.join(root, 'nested'));
    writeFileSync(path.join(root, 'nested', 'new.txt'), 'untracked\n');
    git(['mv', 'tracked.txt', 'renamed.txt'], root);
    writeFileSync(path.join(root, 'renamed.txt'), 'changed again\n');

    const status = await readSessionGitStatus(root, undefined, { fresh: true });
    expect(status.available).toBe(true);
    expect(status.branch).toBe('main');
    expect(status.clean).toBe(false);
    expect(status.counts).toMatchObject({ untracked: 1, renamed: 1, total: 2 });
  });
});
