import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { mkdtempSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ANTIGRAVITY_COMMANDS } from '../commands.js';

let home: string;
let project: string;

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'weave-agy-cmd-'));
  project = mkdtempSync(join(tmpdir(), 'weave-agy-cmd-proj-'));
});
afterEach(() => {
  rmSync(home, { recursive: true, force: true });
  rmSync(project, { recursive: true, force: true });
});

const skill = (root: string, name: string, description: string) => {
  mkdirSync(join(root, name), { recursive: true });
  writeFileSync(join(root, name, 'SKILL.md'), `---\nname: ${name}\ndescription: ${description}\n---\n\nbody`);
};

describe('ANTIGRAVITY_COMMANDS.list', () => {
  it('内建快照在前、inputModes 只有 / 形态', async () => {
    const rows = await ANTIGRAVITY_COMMANDS.list({ projectPath: project, homedir: home });
    expect(rows.length).toBeGreaterThan(10);
    expect(rows[0]!.source).toBe('builtin');
    expect(ANTIGRAVITY_COMMANDS.inputModes).toEqual([{ kind: 'slash', sigil: '/', named: true }]);
  });

  it('builtin / 用户 / 项目三源 skill 扫描，项目重名被内建或用户压住', async () => {
    skill(join(home, '.gemini', 'antigravity-cli', 'builtin', 'skills'), 'automation', 'Built-in automation guide');
    skill(join(home, '.gemini', 'antigravity-cli', 'skills'), 'my-user-skill', 'User skill');
    skill(join(project, '.agents', 'skills'), 'proj-skill', 'Project skill');
    skill(join(project, '.agents', 'skills'), 'my-user-skill', 'Dupe dropped');
    const rows = await ANTIGRAVITY_COMMANDS.list({ projectPath: project, homedir: home });
    const byName = new Map(rows.map((r) => [r.name, r]));
    expect(byName.get('automation')).toMatchObject({ source: 'skill', description: 'Built-in automation guide' });
    expect(byName.get('my-user-skill')).toMatchObject({ description: 'User skill' });
    expect(byName.get('proj-skill')).toMatchObject({ description: 'Project skill' });
  });

  it('没有 SKILL.md 的目录跳过；executions 恒 null', async () => {
    mkdirSync(join(home, '.gemini', 'antigravity-cli', 'skills', 'empty'), { recursive: true });
    const rows = await ANTIGRAVITY_COMMANDS.list({ projectPath: project, homedir: home });
    expect(rows.find((r) => r.name === 'empty')).toBeUndefined();
    expect(await ANTIGRAVITY_COMMANDS.executions(null)).toBeNull();
  });
});
