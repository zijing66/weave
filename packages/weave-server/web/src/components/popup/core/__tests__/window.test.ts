import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  announceReady,
  claimPopupForPage,
  closePopupWindowExplicit,
  openPopupWindow,
  waitForPopupReady,
} from '../window';
import { readPopupWindow } from '../records';
import type { PopupPane } from '../types';

const pane: PopupPane = {
  paneId: 't1',
  kind: 'terminal',
  instanceId: 'i1',
  label: 'i1',
  projectId: 1,
  projectLabel: 'p',
};

describe('弹窗窗口生命周期', () => {
  let store: Map<string, string>;
  let session: Map<string, string>;
  let listeners: Map<string, Set<(event: unknown) => void>>;
  let open: ReturnType<typeof vi.fn>;

  beforeEach(() => {
    store = new Map<string, string>();
    session = new Map<string, string>();
    listeners = new Map();
    open = vi.fn(() => ({ focus: () => {} }));
    vi.stubGlobal('localStorage', {
      get length() {
        return store.size;
      },
      key: (i: number) => [...store.keys()][i] ?? null,
      getItem: (k: string) => store.get(k) ?? null,
      setItem: (k: string, v: string) => void store.set(k, String(v)),
      removeItem: (k: string) => void store.delete(k),
    });
    vi.stubGlobal('sessionStorage', {
      getItem: (k: string) => session.get(k) ?? null,
      setItem: (k: string, v: string) => void session.set(k, String(v)),
      removeItem: (k: string) => void session.delete(k),
    });
    vi.stubGlobal('window', {
      innerWidth: 1200,
      innerHeight: 800,
      matchMedia: () => ({ matches: false }),
      open,
      focus: () => {},
      addEventListener: (type: string, fn: (event: unknown) => void) => {
        const set = listeners.get(type) ?? new Set();
        set.add(fn);
        listeners.set(type, set);
      },
      removeEventListener: (type: string, fn: (event: unknown) => void) => {
        listeners.get(type)?.delete(fn);
      },
      dispatchEvent: () => true,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('open 成功创建 opening 记录；被浏览器拦截则回滚删记录', () => {
    const ok = openPopupWindow('terminal', pane);
    expect(ok.ok).toBe(true);
    expect(readPopupWindow(ok.windowId)).toMatchObject({ state: 'opening', kind: 'terminal' });
    expect(open).toHaveBeenCalledWith('/pane-frame', `weave-popup:terminal:${ok.windowId}`, 'width=900,height=620');

    open.mockReturnValueOnce(null);
    const blocked = openPopupWindow('terminal', pane);
    expect(blocked).toMatchObject({ ok: false, reason: 'blocked' });
    expect(readPopupWindow(blocked.windowId)).toBeNull();
  });

  it('claim 置 active + owner；pagehide 最小化；pageshow.persisted 重新 claim', () => {
    const opened = openPopupWindow('terminal', pane);
    const claimed = claimPopupForPage(opened.windowId)!;
    expect(claimed.record).toMatchObject({ state: 'active', ownerToken: claimed.token });
    for (const fn of listeners.get('pagehide') ?? []) fn({});
    expect(readPopupWindow(opened.windowId)).toMatchObject({ state: 'minimized' });
    for (const fn of listeners.get('pageshow') ?? []) fn({ persisted: true });
    expect(readPopupWindow(opened.windowId)).toMatchObject({ state: 'active' });
    claimed.cleanup();
  });

  it('显式关闭删记录，pagehide 不复活', () => {
    const opened = openPopupWindow('terminal', pane);
    const claimed = claimPopupForPage(opened.windowId)!;
    closePopupWindowExplicit(opened.windowId);
    expect(readPopupWindow(opened.windowId)).toBeNull();
    for (const fn of listeners.get('pagehide') ?? []) fn({});
    expect(readPopupWindow(opened.windowId)).toBeNull();
    claimed.cleanup();
  });

  it('ready 按 windowId 定向', async () => {
    const opened = openPopupWindow('terminal', pane);
    expect(await waitForPopupReady(opened.windowId, 50)).toBe(false);
    announceReady(opened.windowId, 'token');
    expect(await waitForPopupReady(opened.windowId, 50)).toBe(true);
  });
});
