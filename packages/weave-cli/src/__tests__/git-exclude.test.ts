import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtemp, mkdir, rm, writeFile, readFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { ensureGitExcludes, excludeEntries } from '../init/git-exclude';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await mkdtemp(path.join(os.tmpdir(), 'weave-gitexclude-'));
});

afterEach(async () => {
  await rm(tmpDir, { recursive: true, force: true });
});

const excludeOf = async (repo = tmpDir): Promise<string> =>
  readFile(path.join(repo, '.git', 'info', 'exclude'), 'utf-8');

describe('excludeEntries', () => {
  it('lists weave runtime state only — harness dirs stay visible to the user', () => {
    const entries = excludeEntries();
    expect(entries).toContain('.weave/token');
    expect(entries).toContain('.weave/architecture/cache/');
    expect(entries).toContain('.weave/cache/');
    expect(entries).not.toContain('.weave/');
    expect(entries).toContain('CLAUDE.local.md');
    expect(entries).toContain('AGENTS.override.md');
    expect(entries).toContain('.mcp.json');
    expect(entries).toContain('.codex/config.toml');
    // 2026-11-27 收窄裁决：.claude/.codex 里的 skills/commands 是可提交资产，
    // 不整目录排除（用户自己决定）；本机指令文件仍免登记
    expect(entries).not.toContain('.claude/');
    expect(entries).not.toContain('.codex/');
  });
});

describe('ensureGitExcludes', () => {
  it('writes the weave block into info/exclude when absent', async () => {
    await mkdir(path.join(tmpDir, '.git', 'info'), { recursive: true });
    await writeFile(path.join(tmpDir, '.git', 'info', 'exclude'), 'orig\n');
    await ensureGitExcludes(tmpDir);
    const text = await excludeOf();
    expect(text).toContain('orig\n'); // 用户既有内容原样保留
    expect(text).toContain('# weave:start');
    expect(text).toContain('CLAUDE.local.md');
    expect(text).toContain('AGENTS.override.md');
    expect(text).toContain('.mcp.json');
    expect(text).toContain('.codex/config.toml');
    expect(text).toContain('# weave:end');
  });

  it('is idempotent — a second run leaves the file byte-identical', async () => {
    await mkdir(path.join(tmpDir, '.git', 'info'), { recursive: true });
    await ensureGitExcludes(tmpDir);
    const first = await excludeOf();
    await ensureGitExcludes(tmpDir);
    expect(await excludeOf()).toBe(first);
  });

  it('creates info/ when the repo has no info dir yet', async () => {
    await mkdir(path.join(tmpDir, '.git'), { recursive: true });
    await ensureGitExcludes(tmpDir);
    expect(await excludeOf()).toContain('# weave:start');
  });

  it('no-op outside a git repository', async () => {
    await ensureGitExcludes(tmpDir);
    // 无 .git → 没有任何落盘（目录都不该出现）
    await expect(excludeOf()).rejects.toThrow();
  });

  it('leaves a half-written block alone (does not guess)', async () => {
    await mkdir(path.join(tmpDir, '.git', 'info'), { recursive: true });
    await writeFile(path.join(tmpDir, '.git', 'info', 'exclude'), '# weave:start\nFOO\n');
    await ensureGitExcludes(tmpDir);
    expect(await excludeOf()).toBe('# weave:start\nFOO\n');
  });

  it('replaces a stale block in place (user content before/after kept)', async () => {
    await mkdir(path.join(tmpDir, '.git', 'info'), { recursive: true });
    const pre = 'user rule\n# weave:start\nX\n# weave:end\ntrailing\n';
    await writeFile(path.join(tmpDir, '.git', 'info', 'exclude'), pre);
    await ensureGitExcludes(tmpDir);
    const text = await excludeOf();
    expect(text.startsWith('user rule\n')).toBe(true);
    expect(text.endsWith('trailing\n')).toBe(true);
    expect(text).toContain('.weave/token'); // 段内已换成当前名单
  });

  it('upgrades a legacy block in place (whole-dir lines narrowed, user content kept)', async () => {
    await mkdir(path.join(tmpDir, '.git', 'info'), { recursive: true });
    const legacy = 'user rule\n\n# weave:start\n.claude/\n.codex/\n.weave/\nCLAUDE.local.md\nAGENTS.override.md\n# weave:end\n';
    await writeFile(path.join(tmpDir, '.git', 'info', 'exclude'), legacy);
    await ensureGitExcludes(tmpDir);
    const text = await excludeOf();
    expect(text.startsWith('user rule\n\n')).toBe(true); // 用户内容原样
    expect(text).toContain('.weave/token');
    expect(text).not.toContain('.claude/'); // 旧整目录行被替换
    expect(text.endsWith('# weave:end\n')).toBe(true); // 块后无残留
  });

  it('current-form block is an idempotent hit (no rewrite)', async () => {
    await mkdir(path.join(tmpDir, '.git', 'info'), { recursive: true });
    await writeFile(path.join(tmpDir, '.git', 'info', 'exclude'), 'user rule\n');
    await ensureGitExcludes(tmpDir);
    const first = await excludeOf();
    await ensureGitExcludes(tmpDir);
    expect(await excludeOf()).toBe(first);
  });

  it('resolves a submodule / worktree .git pointer file to its real gitdir', async () => {
    await rm(path.join(tmpDir, '.git'), { recursive: true, force: true });
    const gitDir = path.join(tmpDir, 'modules', 'sub');
    await mkdir(gitDir, { recursive: true });
    await writeFile(path.join(tmpDir, '.git'), 'gitdir: modules/sub\n');
    await ensureGitExcludes(tmpDir);
    const text = await readFile(path.join(gitDir, 'info', 'exclude'), 'utf-8');
    expect(text).toContain('.weave/token');
    expect(text).toContain('# weave:start');
  });

  it('follows commondir for a linked worktree', async () => {
    await rm(path.join(tmpDir, '.git'), { recursive: true, force: true });
    const common = path.join(tmpDir, 'common', '.git');
    const wt = path.join(common, 'worktrees', 'wt');
    await mkdir(wt, { recursive: true });
    await writeFile(path.join(wt, 'commondir'), '../..\n');
    await writeFile(path.join(tmpDir, '.git'), 'gitdir: common/.git/worktrees/wt\n');
    await ensureGitExcludes(tmpDir);
    const text = await readFile(path.join(common, 'info', 'exclude'), 'utf-8');
    expect(text).toContain('.weave/token');
  });
});
