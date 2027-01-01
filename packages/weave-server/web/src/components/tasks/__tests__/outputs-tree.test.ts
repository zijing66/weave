import { describe, expect, it } from 'vitest';
import type { SessionArtifact } from '@/lib/api';
import {
  buildArtifactForest,
  defaultCollapsedKeys,
  loadOutputsViewState,
  parseOutputsViewState,
  saveOutputsViewState,
} from '../outputs-tree';

const artifact = (path: string): SessionArtifact => ({
  artifactId: path,
  path,
  scope: 'project',
  ext: 'md',
  name: path.split('/').pop() ?? path,
  status: 'active',
  size: 1,
  mtime: '2026-12-31T00:00:00.000Z',
  firstSeenAt: '2026-12-31T00:00:00.000Z',
  lastSeenAt: '2026-12-31T00:00:00.000Z',
  lastSourceKind: 'write',
  lastSourceSummary: '',
});

describe('outputs tree default expansion', () => {
  it('只展开到第一层直接含文件的目录，其下子目录折叠', () => {
    const forest = buildArtifactForest([
      artifact('/a/b/c/file.md'),
      artifact('/a/b/c/sub/deep.md'),
    ]);
    const collapsed = defaultCollapsedKeys(forest);
    expect(collapsed.has('/a')).toBe(false);
    expect(collapsed.has('/a/b')).toBe(false);
    expect(collapsed.has('/a/b/c')).toBe(false);
    expect(collapsed.has('/a/b/c/sub')).toBe(true);
  });
});

describe('outputs view state persistence', () => {
  it('按会话保存/恢复筛选与排序（搜索、格式、时间范围、排序、历史展开）', () => {
    const store = new Map<string, string>();
    const orig = (globalThis as { sessionStorage?: Storage }).sessionStorage;
    Object.defineProperty(globalThis, 'sessionStorage', {
      value: {
        getItem: (k: string) => store.get(k) ?? null,
        setItem: (k: string, v: string) => void store.set(k, v),
        removeItem: (k: string) => void store.delete(k),
        clear: () => store.clear(),
      },
      configurable: true,
    });
    try {
      saveOutputsViewState('s1', {
        search: 'report',
        extFilter: 'md',
        range: '7d',
        timeSort: 'desc',
        historyOpen: true,
      });
      expect(loadOutputsViewState('s1')).toEqual({
        search: 'report',
        extFilter: 'md',
        range: '7d',
        timeSort: 'desc',
        historyOpen: true,
      });
      expect(loadOutputsViewState('s2')).toBeNull();
    } finally {
      if (orig === undefined) delete (globalThis as { sessionStorage?: Storage }).sessionStorage;
      else Object.defineProperty(globalThis, 'sessionStorage', { value: orig, configurable: true });
    }
  });

  it('坏 JSON 或非法字段被丢弃，不抛错', () => {
    expect(parseOutputsViewState(null)).toBeNull();
    expect(parseOutputsViewState('{bad')).toBeNull();
    expect(parseOutputsViewState('[]')).toBeNull();
    expect(parseOutputsViewState(JSON.stringify({ range: 'bogus', timeSort: 'sideways', search: 1 }))).toBeNull();
    expect(
      parseOutputsViewState(JSON.stringify({ search: 'x', extFilter: null, range: 'today', timeSort: 'asc' })),
    ).toEqual({ search: 'x', extFilter: null, range: 'today', timeSort: 'asc' });
  });
});
