import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, readFile, rm, writeFile, stat } from 'node:fs/promises';
import { spawnSync } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { executeInit } from '../init/executor';
import { executeUninstall } from '../init/uninstall';
import { WEAVE_ARCHITECTURE_GITIGNORE } from '../init/weave-runtime-paths';

let tmpDir: string;
let homeDir: string;
let savedHome: string | undefined;

const BASE_OPTIONS = {
  targetDir: '' as string,
  force: false,
  interactive: false,
  preset: 'default' as const,
  components: {},
  hooks: {},
  skills: {},
  commands: {},
  agents: {},
  mcp: {},
};

const git = (dir: string, ...args: string[]) =>
  spawnSync('git', args, { cwd: dir, encoding: 'utf-8' });

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'weave-arch-init-'));
  homeDir = await mkdtemp(path.join(os.tmpdir(), 'weave-arch-home-'));
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  savedHome = process.env[key];
  process.env[key] = homeDir;
});

afterEach(async () => {
  const key = process.platform === 'win32' ? 'USERPROFILE' : 'HOME';
  if (savedHome === undefined) delete process.env[key];
  else process.env[key] = savedHome;
  await rm(tmpDir, { recursive: true, force: true });
  await rm(homeDir, { recursive: true, force: true });
});

describe('architecture init/uninstall integration', () => {
  it('keeps architecture knowledge committable and ignores cache/runtime files', async () => {
    git(tmpDir, 'init');
    git(tmpDir, 'config', 'user.name', 't');
    git(tmpDir, 'config', 'user.email', 't@t');
    await executeInit({ ...BASE_OPTIONS, targetDir: tmpDir });
    expect(await readFile(path.join(tmpDir, '.weave', 'architecture', '.gitignore'), 'utf-8')).toBe(
      WEAVE_ARCHITECTURE_GITIGNORE,
    );
    const exclude = await readFile(path.join(tmpDir, '.git', 'info', 'exclude'), 'utf-8');
    expect(exclude).not.toContain('\n.weave/\n');
    expect(exclude).toContain('.weave/token');
    expect(exclude).toContain('.weave/architecture/cache/');

    await mkdir(path.join(tmpDir, '.weave', 'architecture', 'modules'), { recursive: true });
    await mkdir(path.join(tmpDir, '.weave', 'architecture', 'cache'), { recursive: true });
    await writeFile(path.join(tmpDir, '.weave', 'architecture', 'modules', 'foo.yaml'), 'modules: []\n');
    await writeFile(path.join(tmpDir, '.weave', 'architecture', 'cache', 'architecture.sqlite'), 'db');
    await writeFile(path.join(tmpDir, '.weave', 'token'), 'secret\n');
    git(tmpDir, 'add', '--', '.weave');
    const staged = git(tmpDir, 'diff', '--cached', '--name-only').stdout;
    expect(staged).toContain('.weave/architecture/modules/foo.yaml');
    expect(staged).toContain('.weave/architecture/.gitignore');
    expect(staged).not.toContain('architecture.sqlite');
    expect(staged).not.toContain('.weave/token');
  });

  it('uninstall preserves architecture knowledge while removing cache and runtime state', async () => {
    await executeInit({ ...BASE_OPTIONS, targetDir: tmpDir });
    const knowledge = path.join(tmpDir, '.weave', 'architecture', 'modules', 'keep.yaml');
    await mkdir(path.dirname(knowledge), { recursive: true });
    await writeFile(knowledge, 'keep: true\n');
    await mkdir(path.join(tmpDir, '.weave', 'architecture', 'cache'), { recursive: true });
    await writeFile(path.join(tmpDir, '.weave', 'architecture', 'cache', 'architecture.sqlite'), 'db');
    await writeFile(path.join(tmpDir, '.weave', 'token'), 'tok\n');
    await writeFile(path.join(tmpDir, '.weave', '.gitignore'), '# weave — generated; do not commit\n*\n!.gitignore\n');

    const result = await executeUninstall({ targetDir: tmpDir });
    expect(result.status).toBe('ok');
    expect(await readFile(knowledge, 'utf-8')).toBe('keep: true\n');
    await expect(stat(path.join(tmpDir, '.weave', 'architecture', 'cache'))).rejects.toThrow();
    await expect(stat(path.join(tmpDir, '.weave', 'token'))).rejects.toThrow();
    await expect(stat(path.join(tmpDir, '.weave', '.gitignore'))).rejects.toThrow();
    await expect(stat(path.join(tmpDir, '.weave', 'architecture', '.gitignore'))).rejects.toThrow();
    expect(result.keptDirs?.some((d) => d.endsWith(path.join('.weave', 'architecture')))).toBe(true);
  });

  it('uninstall keeps a custom architecture .gitignore', async () => {
    git(tmpDir, 'init');
    await executeInit({ ...BASE_OPTIONS, targetDir: tmpDir });
    const archGi = path.join(tmpDir, '.weave', 'architecture', '.gitignore');
    await writeFile(archGi, '# custom\ncache/\n');
    await executeUninstall({ targetDir: tmpDir });
    expect(await readFile(archGi, 'utf-8')).toBe('# custom\ncache/\n');
  });
});
