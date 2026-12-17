import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openPopupPane } from '../open';
import { claimPopupWindow, createPopupWindow, listPopupWindows, readPopupWindow } from '../records';
import type { PopupPane } from '../types';

const conv = (paneId: string, sessionId: string, projectId = 1): PopupPane => ({
  paneId,
  kind: 'conversation',
  sessionId,
  label: sessionId,
  projectId,
  projectLabel: `p${projectId}`,
});

const term = (paneId: string, instanceId: string, projectId = 1): PopupPane => ({
  paneId,
  kind: 'terminal',
  instanceId,
  label: instanceId,
  projectId,
  projectLabel: `p${projectId}`,
});

describe('openPopupPane', () => {
  let open: ReturnType<typeof vi.fn>;
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map<string, string>();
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
    vi.stubGlobal('window', {
      innerWidth: 1200,
      innerHeight: 800,
      outerWidth: 1200,
      outerHeight: 800,
      screenX: 0,
      screenY: 0,
      matchMedia: () => ({ matches: false }),
      open,
      focus: () => {},
      addEventListener: () => {},
      removeEventListener: () => {},
      dispatchEvent: () => true,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('会话弹窗同项目自动聚合，不同项目各开一扇', async () => {
    const a = await openPopupPane('conversation', conv('c1', 's1', 1), { viewport: { w: 900, h: 720, mobile: false } });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    claimPopupWindow(a.windowId, 'owner');
    const b = await openPopupPane('conversation', conv('c2', 's2', 1), { viewport: { w: 900, h: 720, mobile: false } });
    expect(b).toMatchObject({ ok: true, action: 'attached', windowId: a.windowId });
    const c = await openPopupPane('conversation', conv('c3', 's3', 2), { viewport: { w: 900, h: 720, mobile: false } });
    expect(c.ok).toBe(true);
    if (c.ok) expect(c.windowId).not.toBe(a.windowId);
    expect(open).toHaveBeenCalledTimes(2);
  });

  it('第一扇还没 claim（opening）时，同项目第二扇会话也贴进同一扇', async () => {
    const a = await openPopupPane('conversation', conv('c1', 's1', 1), { viewport: { w: 900, h: 720, mobile: false } });
    expect(a).toMatchObject({ ok: true, action: 'created' });
    if (!a.ok) return;
    expect(readPopupWindow(a.windowId)!.state).toBe('opening');
    const b = await openPopupPane('conversation', conv('c2', 's2', 1), { viewport: { w: 900, h: 720, mobile: false } });
    expect(b).toMatchObject({ ok: true, action: 'attached', windowId: a.windowId });
    expect(open).toHaveBeenCalledTimes(1);
    expect(Object.keys(readPopupWindow(a.windowId)!.panes)).toEqual(['c1', 'c2']);
  });

  it('终端弹窗不按项目分，满容量自动新开', async () => {
    const a = await openPopupPane('terminal', term('t1', 'i1', 1), { viewport: { w: 900, h: 620, mobile: false } });
    expect(a.ok).toBe(true);
    if (!a.ok) return;
    claimPopupWindow(a.windowId, 'owner');
    const b = await openPopupPane('terminal', term('t2', 'i2', 2), { viewport: { w: 900, h: 620, mobile: false } });
    expect(b).toMatchObject({ ok: true, action: 'attached', windowId: a.windowId });
    for (let i = 3; i <= 6; i++) {
      const r = await openPopupPane('terminal', term(`t${i}`, `i${i}`, 1), { viewport: { w: 900, h: 620, mobile: false } });
      expect(r).toMatchObject({ ok: true, action: 'attached', windowId: a.windowId });
    }
    const seventh = await openPopupPane('terminal', term('t7', 'i7', 1), { viewport: { w: 900, h: 620, mobile: false } });
    expect(seventh).toMatchObject({ ok: true, action: 'created' });
    if (seventh.ok) expect(seventh.windowId).not.toBe(a.windowId);
    expect(listPopupWindows()).toHaveLength(2);
  });

  it('同 pane 幂等：跨项目、最小化也能找回并重开', async () => {
    const seeded = createPopupWindow('conversation', conv('c1', 's1', 1), {
      state: 'minimized',
      viewport: { w: 900, h: 720, mobile: false },
    });
    const res = await openPopupPane('conversation', conv('c9', 's1', 2), { viewport: { w: 900, h: 720, mobile: false } });
    expect(res).toMatchObject({ ok: true, action: 'focus', windowId: seeded.windowId });
    expect(open).toHaveBeenCalledWith(
      '/pane-frame',
      `weave-popup:conversation:${seeded.windowId}`,
      'width=900,height=720',
    );
    expect(listPopupWindows()).toHaveLength(1);
  });

  it('多候选强制选择器：选已有窗贴入，取消保持原样，选新开则新建', async () => {
    const a = createPopupWindow('terminal', term('t1', 'i1'), { state: 'active', viewport: { w: 900, h: 620, mobile: false } });
    const b = createPopupWindow('terminal', term('t2', 'i2'), { state: 'active', viewport: { w: 900, h: 620, mobile: false } });
    const chosen = await openPopupPane('terminal', term('t3', 'i3'), {
      viewport: { w: 900, h: 620, mobile: false },
      choose: async (candidates) => candidates.find((c) => c.windowId === b.windowId) ?? null,
    });
    expect(chosen).toMatchObject({ ok: true, action: 'attached', windowId: b.windowId });
    expect(Object.keys(readPopupWindow(b.windowId)!.panes)).toEqual(['t2', 't3']);
    expect(Object.keys(readPopupWindow(a.windowId)!.panes)).toEqual(['t1']);

    const cancelled = await openPopupPane('terminal', term('t4', 'i4'), {
      viewport: { w: 900, h: 620, mobile: false },
      choose: async () => null,
    });
    expect(cancelled).toEqual({ ok: false, reason: 'cancelled' });
    expect(listPopupWindows()).toHaveLength(2);

    const fresh = await openPopupPane('terminal', term('t5', 'i5'), {
      viewport: { w: 900, h: 620, mobile: false },
      choose: async () => 'new',
    });
    expect(fresh).toMatchObject({ ok: true, action: 'created' });
    expect(listPopupWindows()).toHaveLength(3);
  });

  it('弹窗被拦截返回 blocked 且不残留记录', async () => {
    open.mockReturnValueOnce(null);
    const res = await openPopupPane('terminal', term('t1', 'i1'));
    expect(res).toEqual({ ok: false, reason: 'blocked' });
    expect(listPopupWindows()).toEqual([]);
  });
});
