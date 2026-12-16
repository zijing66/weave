import { describe, expect, it } from 'vitest';
import {
  activeFillCandidates,
  capacityFor,
  findWindowContaining,
  gridShapeFor,
  groupKeyOf,
  paneKeyOf,
  parseWindowName,
  pickWindowFeatures,
  projectLabelsOf,
  windowNameOf,
} from '../policy';
import type { PopupPane, PopupWindowRecord } from '../types';

const conv = (paneId: string, sessionId: string, projectId = 1): PopupPane => ({
  paneId,
  kind: 'conversation',
  sessionId,
  label: sessionId,
  projectId,
  projectLabel: `p${projectId}`,
});

const term = (paneId: string, instanceId: string, sessionId?: string): PopupPane => ({
  paneId,
  kind: 'terminal',
  instanceId,
  sessionId,
  label: instanceId,
});

const record = (over: Partial<PopupWindowRecord> & Pick<PopupWindowRecord, 'windowId' | 'kind' | 'panes'>): PopupWindowRecord => ({
  schema: 3,
  groupKey: null,
  state: 'active',
  layout: null,
  capacity: 6,
  gridShape: { cols: 3, rows: 2 },
  ownerToken: null,
  revision: 1,
  createdAt: 1,
  updatedAt: 1,
  handoff: null,
  ...over,
});

describe('动态容量与网格', () => {
  it('移动端 1x2 = 2', () => {
    expect(gridShapeFor('conversation', { w: 1600, h: 900, mobile: true })).toEqual({ cols: 1, rows: 2 });
    expect(capacityFor('conversation', { w: 1600, h: 900, mobile: true })).toBe(2);
  });

  it('桌面标准窗口三类都算 6', () => {
    expect(capacityFor('conversation', { w: 900, h: 720, mobile: false })).toBe(6);
    expect(capacityFor('terminal', { w: 900, h: 620, mobile: false })).toBe(6);
    expect(capacityFor('preview', { w: 1200, h: 800, mobile: false })).toBe(6);
  });

  it('超大视口硬上限 6，小视口按网格收缩', () => {
    expect(capacityFor('preview', { w: 4000, h: 3000, mobile: false })).toBe(6);
    expect(capacityFor('conversation', { w: 600, h: 400, mobile: false })).toBe(2);
    expect(capacityFor('preview', { w: 300, h: 200, mobile: false })).toBe(1);
  });

  it('窗口名与 features 按 kind 区分', () => {
    expect(windowNameOf('conversation', 'w1')).toBe('weave-popup:conversation:w1');
    expect(parseWindowName('weave-popup:terminal:w2')).toEqual({ kind: 'terminal', windowId: 'w2' });
    expect(parseWindowName('weave-popup:preview:w3')).toEqual({ kind: 'preview', windowId: 'w3' });
    expect(parseWindowName('weave-pane:old')).toBeNull();
    expect(pickWindowFeatures('preview')).toContain('1200');
    expect(pickWindowFeatures('terminal')).toContain('900');
  });
});

describe('分组与唯一键', () => {
  it('只有会话弹窗按项目分组', () => {
    expect(groupKeyOf('conversation', conv('c1', 's1', 7))).toBe('project:7');
    expect(groupKeyOf('terminal', term('t1', 'i1'))).toBeNull();
    expect(groupKeyOf('preview', { paneId: 'p1', kind: 'preview', target: { instanceId: 'x', label: 'x' }, targetKey: 'x' })).toBeNull();
  });

  it('paneKey 按业务键，terminal 无 sessionId 也稳定', () => {
    expect(paneKeyOf(conv('c1', 's1'))).toBe('conversation:s1');
    expect(paneKeyOf(term('t1', 'i1'))).toBe('terminal:i1');
    expect(paneKeyOf(term('t2', 'i2', 's2'))).toBe('terminal:i2');
  });

  it('项目标签去重', () => {
    const r = record({
      windowId: 'w1',
      kind: 'conversation',
      panes: { c1: conv('c1', 's1', 1), c2: conv('c2', 's2', 1), c3: conv('c3', 's3', 2) },
    });
    expect(projectLabelsOf(r)).toEqual(['p1', 'p2']);
  });
});

describe('查找与自动填充候选', () => {
  const r1 = record({ windowId: 'w1', kind: 'conversation', groupKey: 'project:1', panes: { c1: conv('c1', 's1', 1) }, createdAt: 1 });
  const r2 = record({ windowId: 'w2', kind: 'conversation', groupKey: 'project:1', panes: { c2: conv('c2', 's2', 1) }, createdAt: 2 });
  const r3 = record({ windowId: 'w3', kind: 'conversation', groupKey: 'project:2', panes: { c3: conv('c3', 's3', 2) }, createdAt: 3 });
  const r4 = record({ windowId: 'w4', kind: 'terminal', panes: { t1: term('t1', 'i1') }, createdAt: 4 });
  const r5 = record({ windowId: 'w5', kind: 'terminal', panes: { t2: term('t2', 'i2') }, state: 'minimized', createdAt: 5 });
  const r6 = record({ windowId: 'w6', kind: 'terminal', panes: { t3: term('t3', 'i3') }, state: 'closing', createdAt: 6 });
  const all = [r1, r2, r3, r4, r5, r6];

  it('同 pane 幂等扫描 active + minimized，排除 closing', () => {
    expect(findWindowContaining(all, 'terminal', 'terminal:i2')?.windowId).toBe('w5');
    expect(findWindowContaining(all, 'terminal', 'terminal:i3')).toBeNull();
  });

  it('会话自动填充只选同项目 active 且有空位，按创建时间排序', () => {
    expect(activeFillCandidates(all, 'conversation', 'project:1').map((r) => r.windowId)).toEqual(['w1', 'w2']);
    expect(activeFillCandidates(all, 'conversation', 'project:2').map((r) => r.windowId)).toEqual(['w3']);
  });

  it('终端/预览不按项目过滤，minimized 不参与自动填充', () => {
    expect(activeFillCandidates(all, 'terminal', null).map((r) => r.windowId)).toEqual(['w4']);
  });

  it('满容量窗口不参与自动填充', () => {
    const full = record({ windowId: 'wf', kind: 'terminal', panes: { t: term('t', 'ix') }, capacity: 1 });
    expect(activeFillCandidates([full], 'terminal', null)).toEqual([]);
  });
});
