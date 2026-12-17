import { describe, it, expect, beforeAll, afterAll, beforeEach, afterEach } from 'vitest';
import {
  mkdtempSync,
  mkdirSync,
  writeFileSync,
  rmSync,
  existsSync,
  readFileSync,
} from 'node:fs';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import {
  installSkill,
  uninstallSkill,
  installMcp,
  uninstallMcp,
  InstallConflictError,
  AssetNotFoundError,
} from '../installer.js';

describe('installer — skill', () => {
  let project: string;
  const source = mkdtempSync(join(tmpdir(), 'weave-src-'));

  beforeAll(() => {
    mkdirSync(join(source, 'scripts'), { recursive: true });
    writeFileSync(join(source, 'SKILL.md'), '# skill');
    writeFileSync(join(source, 'scripts', 'run.py'), 'print(1)');
  });
  afterAll(() => rmSync(source, { recursive: true, force: true }));

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'weave-proj-'));
    mkdirSync(join(project, '.claude'), { recursive: true });
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));

  it('copies the whole skill directory including subtrees', async () => {
    await installSkill(project, source, 'my-skill', 'claude');
    expect(existsSync(join(project, '.claude', 'skills', 'my-skill', 'SKILL.md'))).toBe(true);
    expect(existsSync(join(project, '.claude', 'skills', 'my-skill', 'scripts', 'run.py'))).toBe(
      true,
    );
  });

  it('throws InstallConflictError when already installed', async () => {
    await installSkill(project, source, 'dup', 'claude');
    await expect(installSkill(project, source, 'dup', 'claude')).rejects.toBeInstanceOf(
      InstallConflictError,
    );
  });

  it('uninstalls a skill directory', async () => {
    await installSkill(project, source, 'gone', 'claude');
    await uninstallSkill(project, 'gone', 'claude');
    expect(existsSync(join(project, '.claude', 'skills', 'gone'))).toBe(false);
  });

  it('throws AssetNotFoundError when uninstalling a missing skill', async () => {
    await expect(uninstallSkill(project, 'nope', 'claude')).rejects.toBeInstanceOf(AssetNotFoundError);
  });

  it('rejects path-traversal names', async () => {
    await expect(installSkill(project, source, '../escape', 'claude')).rejects.toThrow();
  });

  it('codex 共用根 `.agents/skills` 里的同名 skill 也算冲突', async () => {
    mkdirSync(join(project, '.agents', 'skills', 'shared'), { recursive: true });
    await expect(installSkill(project, source, 'shared', 'codex')).rejects.toBeInstanceOf(
      InstallConflictError,
    );
  });

  it('卸载 codex skill 会连共用根里的那份一起管（按根序找存在的那个）', async () => {
    const shared = join(project, '.agents', 'skills', 'theirs');
    mkdirSync(shared, { recursive: true });
    writeFileSync(join(shared, 'SKILL.md'), '# theirs');
    await uninstallSkill(project, 'theirs', 'codex');
    expect(existsSync(shared)).toBe(false);
  });
});

describe('installer — mcp', () => {
  let project: string;

  beforeEach(() => {
    project = mkdtempSync(join(tmpdir(), 'weave-mcp-'));
    writeFileSync(
      join(project, '.mcp.json'),
      JSON.stringify({ mcpServers: { weave: { command: 'npx', args: ['weave'] } } }),
    );
  });
  afterEach(() => rmSync(project, { recursive: true, force: true }));

  it('adds an entry preserving existing ones', async () => {
    await installMcp(project, 'foo', { command: 'node', args: ['svr.js'] }, 'claude');
    const json = JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8'));
    expect(json.mcpServers.weave).toBeDefined();
    expect(json.mcpServers.foo).toEqual({ command: 'node', args: ['svr.js'] });
  });

  it('throws InstallConflictError when already configured', async () => {
    await installMcp(project, 'bar', { command: 'x' }, 'claude');
    await expect(installMcp(project, 'bar', { command: 'x' }, 'claude')).rejects.toBeInstanceOf(
      InstallConflictError,
    );
  });

  it('removes an entry preserving others', async () => {
    await installMcp(project, 'foo', { command: 'x' }, 'claude');
    await uninstallMcp(project, 'foo', 'claude');
    const json = JSON.parse(readFileSync(join(project, '.mcp.json'), 'utf8'));
    expect(json.mcpServers.foo).toBeUndefined();
    expect(json.mcpServers.weave).toBeDefined();
  });

  it('throws AssetNotFoundError when removing a missing entry', async () => {
    await expect(uninstallMcp(project, 'nope', 'claude')).rejects.toBeInstanceOf(AssetNotFoundError);
  });

  it('creates .mcp.json when absent', async () => {
    const empty = mkdtempSync(join(tmpdir(), 'weave-empty-'));
    try {
      await installMcp(empty, 'fresh', { command: 'node' }, 'claude');
      const json = JSON.parse(readFileSync(join(empty, '.mcp.json'), 'utf8'));
      expect(json.mcpServers.fresh).toEqual({ command: 'node' });
    } finally {
      rmSync(empty, { recursive: true, force: true });
    }
  });
});
