import { describe, it, expect } from 'vitest';
import type { ToolkitPack } from '@/lib/api';
import {
  SCOPE_ROOT_KEY,
  allFoldKeysOf,
  groupByScope,
  isFlatRepo,
  toolkitReposOf,
  visibleToolkitPacks,
} from '../toolkit-model';

const pack = (over: Partial<ToolkitPack> & Pick<ToolkitPack, 'id' | 'name'>): ToolkitPack =>
  ({
    version: '1.0.0',
    kind: 'skill',
    provenance: 'market',
    sourceRoot: '/src',
    scope: '',
    targets: ['claude'],
    enabled: true,
    installed: true,
    weavePack: false,
    ...over,
  }) as unknown as ToolkitPack;

describe('toolkit-model', () => {
  it('visibleToolkitPacks 过滤 weavePack、runtimeTab 与 user 未安装 CC 包', () => {
    const packs = [
      pack({ id: 'a', name: 'a', targets: ['claude'] }),
      pack({ id: 'b', name: 'b', targets: ['codex'] }),
      pack({ id: 'c', name: 'c', targets: ['claude'], key: 'c@m', installed: false }),
      pack({ id: 'd', name: 'd', targets: ['claude'], weavePack: true }),
    ];
    expect(visibleToolkitPacks(packs, 'claude', 'project').map((p) => p.id)).toEqual(['a', 'c']);
    expect(visibleToolkitPacks(packs, 'claude', 'user').map((p) => p.id)).toEqual(['a']);
    expect(visibleToolkitPacks(packs, 'codex', 'project').map((p) => p.id)).toEqual(['b']);
    expect(visibleToolkitPacks(null, 'all', 'project')).toEqual([]);
  });

  it('groupByScope 把空 scope 归到根块', () => {
    const groups = groupByScope([
      pack({ id: 'a', name: 'a', scope: '' }),
      pack({ id: 'b', name: 'b', scope: 'folder' }),
      pack({ id: 'c', name: 'c', scope: 'folder' }),
    ]);
    expect(groups.map((g) => g.key)).toEqual([SCOPE_ROOT_KEY, 'folder']);
    expect(groups[1].packs).toHaveLength(2);
  });

  it('isFlatRepo 与 allFoldKeysOf 生成两级折叠键', () => {
    const flat = toolkitReposOf([pack({ id: 'a', name: 'a', namespace: 'm', scope: '' })])[0];
    expect(isFlatRepo(flat)).toBe(true);
    expect(allFoldKeysOf([flat])).toEqual(['m']);

    const nested = toolkitReposOf([
      pack({ id: 'a', name: 'a', namespace: 'm', scope: 'folder' }),
    ])[0];
    expect(isFlatRepo(nested)).toBe(false);
    expect(allFoldKeysOf([nested])).toEqual(['m', 'm:folder']);
  });
});
