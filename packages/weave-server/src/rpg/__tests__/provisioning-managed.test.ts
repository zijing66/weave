import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { RpgRoleRepository } from '../roles.js';
import { factoryStatusOf, scaffoldCoordinator } from '../provisioning.js';
import {
  MANAGED_BLOCK_END,
  MANAGED_BLOCK_START,
  writeManagedInstruction,
} from '../provisioning-files.js';

describe('writeManagedInstruction（托管块迁移三态）', () => {
  let root: string;
  afterEach(() => {
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('新文件 / 旧整文件人设 / 旧人设+用户追加 / 用户改过 / 已有块只换块内', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'weave-managed-'));
    const file = path.join(root, 'CLAUDE.md');
    const legacy = 'OLD PERSONA\nline2';
    // 新文件
    const created = await writeManagedInstruction(file, legacy, legacy);
    expect(created).toEqual({ changed: true, userContentPreserved: false });
    expect(readFileSync(file, 'utf-8')).toBe(`${MANAGED_BLOCK_START}\n${legacy}\n${MANAGED_BLOCK_END}\n`);
    // 已有块只换块内，块外保留
    writeFileSync(file, `用户前缀\n${MANAGED_BLOCK_START}\nold\n${MANAGED_BLOCK_END}\n用户后缀`);
    const replaced = await writeManagedInstruction(file, legacy, 'NEW PERSONA');
    expect(replaced.changed).toBe(true);
    expect(readFileSync(file, 'utf-8')).toBe(
      `用户前缀\n${MANAGED_BLOCK_START}\nNEW PERSONA\n${MANAGED_BLOCK_END}\n用户后缀`,
    );
    // 旧整文件人设 → 包成托管块
    writeFileSync(file, legacy);
    const migrated = await writeManagedInstruction(file, legacy, legacy);
    expect(migrated.userContentPreserved).toBe(false);
    expect(readFileSync(file, 'utf-8')).toBe(`${MANAGED_BLOCK_START}\n${legacy}\n${MANAGED_BLOCK_END}\n`);
    // 旧人设 + 用户追加 → 旧人设进块，追加保留在块后
    writeFileSync(file, `${legacy}\n\n用户追加内容`);
    await writeManagedInstruction(file, legacy, 'NEW');
    const moved = readFileSync(file, 'utf-8');
    expect(moved.startsWith(`${MANAGED_BLOCK_START}\nNEW\n${MANAGED_BLOCK_END}\n`)).toBe(true);
    expect(moved).toContain('用户追加内容');
    // 用户改过旧人设 → 原文件保留 + 末尾追加块 + userContentPreserved
    writeFileSync(file, '我的自定义人设');
    const preserved = await writeManagedInstruction(file, legacy, 'NEW');
    expect(preserved.userContentPreserved).toBe(true);
    const kept = readFileSync(file, 'utf-8');
    expect(kept.startsWith('我的自定义人设')).toBe(true);
    expect(kept).toContain(MANAGED_BLOCK_START);
    expect(kept).toContain('NEW');
  });
});

describe('scaffoldCoordinator 多 harness 与 factory 状态', () => {
  let root: string;
  let db: ReturnType<typeof openDatabase> | null = null;
  afterEach(() => {
    db?.close();
    db = null;
    if (root) rmSync(root, { recursive: true, force: true });
  });

  it('按接入 harness 写各指令文件与 skill 根（AGENTS.md 去重）、harness 变化触发更新、用户内容保留', async () => {
    root = mkdtempSync(path.join(tmpdir(), 'weave-factory-multi-'));
    mkdirSync(path.join(root, '.weave'), { recursive: true });
    writeFileSync(path.join(root, '.weave', 'config.yaml'), 'harnesses: ["claude","codex","antigravity"]\n');
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const roles = new RpgRoleRepository(db);
    const deps = { projects, roles };
    await scaffoldCoordinator(deps, root);
    for (const file of ['CLAUDE.md', 'AGENTS.md']) {
      const content = readFileSync(path.join(root, file), 'utf-8');
      expect(content).toContain(MANAGED_BLOCK_START);
      expect(content).toContain(MANAGED_BLOCK_END);
    }
    expect(existsSync(path.join(root, '.claude', 'skills', 'supervise', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(root, '.codex', 'skills', 'supervise', 'SKILL.md'))).toBe(true);
    expect(existsSync(path.join(root, '.agents', 'skills', 'supervise', 'SKILL.md'))).toBe(true);
    const status = await factoryStatusOf(deps, root);
    expect(status).toMatchObject({ outdated: false, state: 'ready' });
    // harness 集合变化 → 待更新；重新 scaffold 后落新指令文件
    writeFileSync(path.join(root, '.weave', 'config.yaml'), 'harnesses: ["claude"]\n');
    expect(await factoryStatusOf(deps, root)).toMatchObject({ outdated: true });
    await scaffoldCoordinator(deps, root);
    // 用户改过 CLAUDE.md：保留原内容并把托管块追加在末尾
    const custom = '用户自己写的人设第一行\n';
    writeFileSync(path.join(root, 'CLAUDE.md'), custom);
    // 删掉出厂文件触发更新
    rmSync(path.join(root, 'README.md'));
    expect(await factoryStatusOf(deps, root)).toMatchObject({ outdated: true });
    const result = await scaffoldCoordinator(deps, root);
    expect(result.factoryOutdated).toBeUndefined();
    const after = readFileSync(path.join(root, 'CLAUDE.md'), 'utf-8');
    expect(after.startsWith('用户自己写的人设第一行')).toBe(true);
    expect(after).toContain(MANAGED_BLOCK_START);
    expect(await factoryStatusOf(deps, root)).toMatchObject({
      outdated: false,
      state: 'ready',
      userContentPreserved: true,
    });
  }, 30_000);
});
