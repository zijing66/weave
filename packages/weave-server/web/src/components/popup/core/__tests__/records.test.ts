import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachPopupPane,
  claimPopupWindow,
  closePopupWindow,
  createPopupWindow,
  deletePopupWindow,
  detachPopupPane,
  fillCandidates,
  listPopupWindows,
  minimizePopupWindow,
  movePopupPane,
  readPopupWindow,
  reclaimPopupPane,
  takePopupReclaim,
  updatePopupPane,
  updatePopupWindowCapacity,
  validPopupWindowRecord,
} from '../records';
import { decodeLayout, paneIdsOf } from '../pane-layout';
import type { PopupPane } from '../types';

const term = (paneId: string, instanceId: string, sessionId?: string): PopupPane => ({
  paneId,
  kind: 'terminal',
  instanceId,
  sessionId,
  label: instanceId,
  projectId: 1,
  projectLabel: 'p',
});

const conv = (paneId: string, sessionId: string, projectId = 1): PopupPane => ({
  paneId,
  kind: 'conversation',
  sessionId,
  label: sessionId,
  projectId,
  projectLabel: `p${projectId}`,
});

describe('弹窗记录层（schema 3）', () => {
  let store: Map<string, string>;

  beforeEach(() => {
    store = new Map<string, string>();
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
      matchMedia: () => ({ matches: false }),
      dispatchEvent: () => true,
      addEventListener: () => {},
      removeEventListener: () => {},
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  it('创建记录带首个 pane 的布局，旧 schema 2 不读', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'), { viewport: { w: 900, h: 620, mobile: false } });
    expect(r.schema).toBe(3);
    expect(r.capacity).toBe(6);
    expect(paneIdsOf(decodeLayout(r.layout)!)).toEqual(['t1']);
    expect(readPopupWindow(r.windowId)?.windowId).toBe(r.windowId);
    store.set('weave:popup:old', JSON.stringify({ schema: 2, windowId: 'old', kind: 'terminal', state: 'active', panes: {} }));
    expect(readPopupWindow('old')).toBeNull();
    expect(listPopupWindows().map((x) => x.windowId)).toEqual([r.windowId]);
  });

  it('attach 顺序补格、同 paneKey 幂等、满容量拒绝、kind 不符拒绝', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'), { viewport: { w: 900, h: 620, mobile: false } });
    expect(attachPopupPane(r.windowId, term('t2', 'i2')).ok).toBe(true);
    expect(paneIdsOf(decodeLayout(readPopupWindow(r.windowId)!.layout)!)).toEqual(['t1', 't2']);
    const dup = attachPopupPane(r.windowId, term('t3', 'i1'));
    expect(dup).toMatchObject({ ok: true });
    expect(Object.keys(readPopupWindow(r.windowId)!.panes)).toHaveLength(2);
    expect(attachPopupPane(r.windowId, conv('c1', 's1'))).toEqual({ ok: false, reason: 'kind-mismatch' });
    for (let i = 3; i <= 6; i++) expect(attachPopupPane(r.windowId, term(`t${i}`, `i${i}`)).ok).toBe(true);
    expect(attachPopupPane(r.windowId, term('t7', 'i7'))).toEqual({ ok: false, reason: 'limit' });
  });

  it('detach 摘 pane 并清理布局；最后一扇删除记录', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'));
    attachPopupPane(r.windowId, term('t2', 'i2'));
    detachPopupPane(r.windowId, 't1');
    expect(paneIdsOf(decodeLayout(readPopupWindow(r.windowId)!.layout)!)).toEqual(['t2']);
    detachPopupPane(r.windowId, 't2');
    expect(readPopupWindow(r.windowId)).toBeNull();
    expect(listPopupWindows()).toEqual([]);
  });

  it('move 只改布局不改 pane 账', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'));
    attachPopupPane(r.windowId, term('t2', 'i2'));
    movePopupPane(r.windowId, 't1', 't2', 'bottom');
    const next = readPopupWindow(r.windowId)!;
    expect(paneIdsOf(decodeLayout(next.layout)!)).toEqual(['t2', 't1']);
    expect(Object.keys(next.panes).sort()).toEqual(['t1', 't2']);
  });

  it('updatePopupPane 换绑实例保留 paneId 与布局', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'));
    attachPopupPane(r.windowId, term('t2', 'i2'));
    updatePopupPane(r.windowId, term('t1', 'i9'));
    const next = readPopupWindow(r.windowId)!;
    expect(next.panes.t1).toMatchObject({ instanceId: 'i9' });
    expect(paneIdsOf(decodeLayout(next.layout)!)).toEqual(['t1', 't2']);
  });

  it('claim 单写者：第二个 owner 被拒；minimize 保留；close 删记录', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'));
    expect(claimPopupWindow(r.windowId, 'owner-a')).toMatchObject({ state: 'active', ownerToken: 'owner-a' });
    expect(claimPopupWindow(r.windowId, 'owner-b')).toBeNull();
    expect(claimPopupWindow(r.windowId, 'owner-a')).toMatchObject({ state: 'active' });
    expect(minimizePopupWindow(r.windowId)).toMatchObject({ state: 'minimized' });
    expect(readPopupWindow(r.windowId)?.panes.t1).toBeDefined();
    expect(claimPopupWindow(r.windowId, 'owner-b')).toMatchObject({ state: 'active', ownerToken: 'owner-b' });
    closePopupWindow(r.windowId);
    expect(readPopupWindow(r.windowId)).toBeNull();
  });

  it('缩容不驱逐已有 pane，只更新容量与网格', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'), { viewport: { w: 900, h: 620, mobile: false } });
    for (let i = 2; i <= 6; i++) attachPopupPane(r.windowId, term(`t${i}`, `i${i}`));
    const next = updatePopupWindowCapacity(r.windowId, { w: 1600, h: 900, mobile: true });
    expect(next?.capacity).toBe(2);
    expect(next?.gridShape).toEqual({ cols: 1, rows: 2 });
    expect(Object.keys(next!.panes)).toHaveLength(6);
    expect(paneIdsOf(decodeLayout(next!.layout)!)).toHaveLength(6);
  });

  it('reclaim 会话 pane 写 reclaim 标记，主窗消费一次', () => {
    const r = createPopupWindow('conversation', conv('c1', 's1'));
    attachPopupPane(r.windowId, conv('c2', 's2'));
    reclaimPopupPane(r.windowId, 'c1');
    expect(takePopupReclaim('conversation:s1')).toBe(true);
    expect(takePopupReclaim('conversation:s1')).toBe(false);
    expect(readPopupWindow(r.windowId)?.panes.c2).toBeDefined();
  });

  it('自动填充候选只选 active 同组会话窗口', () => {
    const a = createPopupWindow('conversation', conv('c1', 's1', 1), { state: 'active', viewport: { w: 900, h: 720, mobile: false } });
    const b = createPopupWindow('conversation', conv('c2', 's2', 2), { state: 'active', viewport: { w: 900, h: 720, mobile: false } });
    const c = createPopupWindow('conversation', conv('c3', 's3', 1), { state: 'minimized', viewport: { w: 900, h: 720, mobile: false } });
    expect(fillCandidates('conversation', conv('c4', 's4', 1)).map((r) => r.windowId)).toEqual([a.windowId]);
    expect(fillCandidates('conversation', conv('c5', 's5', 2)).map((r) => r.windowId)).toEqual([b.windowId]);
    expect(fillCandidates('conversation', conv('c6', 's6', 1)).some((r) => r.windowId === c.windowId)).toBe(false);
  });

  it('validPopupWindowRecord 拒绝未知 kind / 空 instanceId / 非 schema 3', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'));
    expect(validPopupWindowRecord(r)).toBe(true);
    expect(validPopupWindowRecord({ ...r, schema: 2 })).toBe(false);
    expect(validPopupWindowRecord({ ...r, kind: 'weird' })).toBe(false);
    expect(
      validPopupWindowRecord({ ...r, panes: { t1: { ...term('t1', ''), paneId: 't1' } } }),
    ).toBe(false);
  });

  it('deletePopupWindow 清空记录与 ready 键', () => {
    const r = createPopupWindow('terminal', term('t1', 'i1'));
    store.set(`weave:popup-ready:${r.windowId}`, 'ot');
    deletePopupWindow(r.windowId);
    expect(listPopupWindows()).toEqual([]);
    expect(store.has(`weave:popup-ready:${r.windowId}`)).toBe(false);
  });
});
