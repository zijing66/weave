import { describe, it, expect } from 'vitest';
import type { AssetEntry } from '@/lib/api';
import {
  buildTree,
  collectDirPaths,
  countTags,
  filterAssetsByTags,
  sortChipKinds,
  type DirNode,
} from '../file-tree-model';

const asset = (relPath: string, category = 'skill'): AssetEntry =>
  ({ relPath, category, absPath: `/${relPath}`, isSymlink: false }) as unknown as AssetEntry;

describe('file-tree-model', () => {
  it('目录排在文件前、各自按名排序，并汇总递归文件数', () => {
    const tree = buildTree([
      asset('z.md', 'instruction'),
      asset('a/b.md', 'instruction'),
      asset('a/a.md', 'instruction'),
      asset('b.md', 'instruction'),
    ]);
    expect(tree.map((n) => (n.type === 'dir' ? n.name : n.asset.relPath))).toEqual(['a', 'b.md', 'z.md']);
    const dir = tree[0] as DirNode;
    expect(dir.fileCount).toBe(2);
    expect(dir.children.map((c) => (c.type === 'file' ? c.asset.relPath : c.name))).toEqual(['a/b.md', 'a/a.md'].sort((x, y) => x.localeCompare(y)));
  });

  it('collectDirPaths 收集全部目录路径', () => {
    const tree = buildTree([asset('a/b/c.md', 'instruction'), asset('d.md', 'instruction')]);
    expect(collectDirPaths(tree)).toEqual(['a', 'a/b']);
  });

  it('countTags 覆盖已知桶并按多标签计数，filter 按任一命中', () => {
    const assets = [asset('skills/a/SKILL.md', 'skill'), asset('mods/x.md', 'mods')];
    const counts = countTags(assets);
    expect(counts.get('skill')).toBe(1);
    expect(counts.get('mods')).toBe(1);
    const active = new Set(['skill']);
    expect(filterAssetsByTags(assets, active).map((a) => a.relPath)).toEqual(['skills/a/SKILL.md']);
    expect(filterAssetsByTags(assets, new Set())).toHaveLength(2);
  });

  it('sortChipKinds 按计数降序、同数保序', () => {
    const counts = new Map([
      ['skill', 1],
      ['mods', 3],
      ['mcp', 1],
    ]);
    const sorted = sortChipKinds(counts);
    expect(sorted[0]).toBe('mods');
    expect(sorted.slice(1)).toEqual(['skill', 'mcp']);
  });
});
