import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import {
  normalizeProjectRelativePath,
  openProjectFile,
  PathSecurityError,
  resolveRealProjectPath,
} from '../project-path.js';

describe('project-path — 统一真实路径解析', () => {
  let root: string;
  let project: string;
  let outside: string;

  beforeEach(() => {
    root = mkdtempSync(join(tmpdir(), 'weave-path-'));
    project = join(root, 'proj');
    outside = join(root, 'outside');
    mkdirSync(join(project, 'src'), { recursive: true });
    mkdirSync(outside, { recursive: true });
    writeFileSync(join(project, 'src', 'a.ts'), 'export const a = 1;\n');
    writeFileSync(join(outside, 'secret.txt'), 'secret');
  });

  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it('相对路径归一化：接受普通路径与 ./、拒绝绝对/盘符/UNC/..//空段/冒号/控制字符', () => {
    expect(normalizeProjectRelativePath('src/a.ts')).toBe('src/a.ts');
    expect(normalizeProjectRelativePath('src/')).toBe('src');
    expect(normalizeProjectRelativePath('./src/./a.ts')).toBe('src/a.ts');
    expect(normalizeProjectRelativePath('')).toBe('');
    expect(normalizeProjectRelativePath('.')).toBe('');
    for (const bad of [
      '../x',
      'src/../x',
      '/etc/passwd',
      'D:/Windows/win.ini',
      '\\\\server\\share\\a',
      'src//a.ts',
      'src/a.ts:stream',
      'src/a\0.ts',
      'src/a\n.ts',
    ]) {
      expect(() => normalizeProjectRelativePath(bad), bad).toThrow(PathSecurityError);
    }
  });

  it('真实路径 containment：项目内链接可用，指向项目外的链接拒；缺失报 not_found', async () => {
    symlinkSync(join(project, 'src', 'a.ts'), join(project, 'link.ts'));
    symlinkSync(join(outside, 'secret.txt'), join(project, 'escape.ts'));
    mkdirSync(join(project, 'sub'));
    symlinkSync(outside, join(project, 'escape-dir'), process.platform === 'win32' ? 'junction' : 'dir');
    await expect(resolveRealProjectPath(project, 'src/a.ts')).resolves.toMatchObject({ rel: 'src/a.ts' });
    await expect(resolveRealProjectPath(project, 'link.ts')).resolves.toMatchObject({ rel: 'link.ts' });
    await expect(resolveRealProjectPath(project, 'escape.ts')).rejects.toMatchObject({ reason: 'escape' });
    await expect(resolveRealProjectPath(project, 'escape-dir')).rejects.toMatchObject({ reason: 'escape' });
    await expect(resolveRealProjectPath(project, 'missing.ts')).rejects.toMatchObject({ reason: 'not_found' });
  });

  it('openProjectFile 走同一句柄 fstat 与读取；目录/缺失拒', async () => {
    const opened = await openProjectFile(project, 'src/a.ts');
    try {
      expect(opened.stat.isFile()).toBe(true);
      expect(await opened.handle.readFile('utf-8')).toBe('export const a = 1;\n');
    } finally {
      await opened.handle.close();
    }
    await expect(openProjectFile(project, 'src')).rejects.toMatchObject({ reason: 'not_found' });
    await expect(openProjectFile(project, 'nope.ts')).rejects.toMatchObject({ reason: 'not_found' });
    symlinkSync(join(outside, 'secret.txt'), join(project, 'escape.ts'));
    await expect(openProjectFile(project, 'escape.ts')).rejects.toMatchObject({ reason: 'escape' });
  });
});
