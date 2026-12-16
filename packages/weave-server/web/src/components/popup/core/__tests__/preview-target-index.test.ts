import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { findPreviewInWallGlobal, PREVIEW_WALL_STORAGE_KEY } from '../preview-target-index';

describe('预览目标全局索引', () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map<string, string>();
    vi.stubGlobal('localStorage', {
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('无本地主墙注册表时回落读主墙存储', () => {
    store.set(
      PREVIEW_WALL_STORAGE_KEY,
      JSON.stringify({
        panes: {
          p1: { instanceId: 'cdp:1', target: 'cdp:1', projectId: 0, label: 'x', source: 'cdp' },
        },
      }),
    );
    expect(findPreviewInWallGlobal('|0|cdp:1')).toBe('p1');
    expect(findPreviewInWallGlobal('|0|cdp:2')).toBeNull();
  });
});
