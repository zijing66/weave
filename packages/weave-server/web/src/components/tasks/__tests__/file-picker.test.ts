import { describe, expect, it } from 'vitest';
import { rangePick, togglePick } from '../FilePicker';
import { pickKey } from '../file-picker/selection';
import type { ProjectFileEntry } from '@/lib/api';

const entry = (path: string, kind: 'file' | 'dir' = 'file'): ProjectFileEntry => ({
  path,
  name: path.slice(path.lastIndexOf('/') + 1),
  kind,
});

const paths = (rows: readonly ProjectFileEntry[]): string[] => rows.map((r) => r.path);

describe('togglePick（勾选加入 / 移出）', () => {
  it('① 按路径去重、保持加入顺序', () => {
    const a = entry('src/a.ts');
    const b = entry('src/b.ts');
    expect(paths(togglePick([], b))).toEqual(['src/b.ts']);
    expect(paths(togglePick(togglePick([], b), a))).toEqual(['src/b.ts', 'src/a.ts']);
    expect(paths(togglePick(togglePick([], a), a))).toEqual([]);
  });

  it('② 目录与文件同一套：同名路径不重复加入', () => {
    expect(paths(togglePick([entry('src', 'dir')], entry('src', 'dir')))).toEqual([]);
  });
});

describe('rangePick（Shift 连选）', () => {
  const rows = [entry('a.ts'), entry('b.ts'), entry('c.ts')];

  it('① 双向都认：从后往前拖也选中同一段', () => {
    expect(paths(rangePick([], rows, 0, 2))).toEqual(['a.ts', 'b.ts', 'c.ts']);
    expect(paths(rangePick([], rows, 2, 0))).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });

  it('② 已有的保持原位，新增的按列表序追加', () => {
    const picked = [entry('c.ts')];
    expect(paths(rangePick(picked, rows, 0, 1))).toEqual(['c.ts', 'a.ts', 'b.ts']);
  });

  it('③ 越界的下标夹回列表范围', () => {
    expect(paths(rangePick([], rows, -5, 99))).toEqual(['a.ts', 'b.ts', 'c.ts']);
  });
});

describe('跨项目身份键（projectId + rootId + path）', () => {
  it('① 不同项目的同名文件不互相去重/误判', () => {
    const a = { ...entry('src/a.ts'), projectId: 1, rootId: 'main' };
    const b = { ...entry('src/a.ts'), projectId: 2, rootId: 'main' };
    expect(pickKey(a)).not.toBe(pickKey(b));
    const picked = togglePick(togglePick([], a), b);
    expect(picked).toHaveLength(2);
    expect(togglePick(picked, a)).toEqual([b]);
  });

  it('② 不同 root 同名文件也区分', () => {
    const a = { ...entry('src/a.ts'), projectId: 1, rootId: 'main' };
    const wt = { ...entry('src/a.ts'), projectId: 1, rootId: 'wt:1' };
    expect(togglePick(togglePick([], a), wt)).toHaveLength(2);
  });

  it('③ Shift 连选保持已有跨项目选择', () => {
    const other = { ...entry('z.ts'), projectId: 9, rootId: 'main' };
    const rows = [
      { ...entry('a.ts'), projectId: 1, rootId: 'main' },
      { ...entry('b.ts'), projectId: 1, rootId: 'main' },
    ];
    expect(paths(rangePick([other], rows, 0, 1))).toEqual(['z.ts', 'a.ts', 'b.ts']);
  });
});
