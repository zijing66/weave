import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeExitedPanes,
  closePane,
  faceKeyOf,
  focusPane,
  focusSessionPanes,
  getTermPaneState,
  minimizePane,
  openPane,
  paneStreamEnded,
  reconcilePoppedPanes,
  reconcileUnboundPanes,
  reconcileWebInstances,
  setPanePopped,
} from '../term-pane-store';
import { closeTerminalPopupPane } from '../pane-transfer';
import { createPopupWindow } from '@/components/popup/core/records';

/**
 * 未建档实例的 pane（sessionId = instanceId）：卡片要等首条消息的 harness 新建后
 * 落进终端，pane 先挂在实例 id 上——真行落地改挂真会话，实例退场才清。
 */
describe('未建档实例的 pane 对账', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const pane of Object.values(getTermPaneState().panes)) closePane(pane.paneId);
    vi.useRealTimers();
  });

  const openUnbound = (instanceId: string) =>
    openPane({ instanceId, label: 'agy', slot: 'panel', sessionId: instanceId, projectId: 1 });

  it('实例还没绑会话：会话清单里查不到不等于实例已退出，对账不清它', () => {
    openUnbound('wvi-1');
    reconcileWebInstances({ 'sess-other': 'wvi-other' });
    expect(Object.values(getTermPaneState().panes).map((p) => p.sessionId)).toEqual(['wvi-1']);
  });

  it('真行落地：pane 改挂真会话（实例不变）', () => {
    openUnbound('wvi-1');
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    reconcileWebInstances({ 'sess-1': 'wvi-1' });
    expect(getTermPaneState().panes[paneId]).toMatchObject({ sessionId: 'sess-1', instanceId: 'wvi-1' });
  });

  it('实例退场而始终没绑会话：按活实例快照清掉', () => {
    openUnbound('wvi-1');
    openUnbound('wvi-2');
    reconcileUnboundPanes(new Set(['wvi-2']));
    expect(Object.values(getTermPaneState().panes).map((p) => p.instanceId)).toEqual(['wvi-2']);
  });

  it('绑了会话的 pane 照旧：实例不在活清单即清', () => {
    openPane({ instanceId: 'wvi-9', label: 'claude', slot: 'panel', sessionId: 'sess-9', projectId: 1 });
    reconcileWebInstances({});
    expect(Object.values(getTermPaneState().panes)).toHaveLength(0);
  });
});

/**
 * 实例已退出的 pane（启动条目 / 项目 shell 的 overlay pane 不绑会话，没有实例快照
 * 替它清账）：终端流报终态才算数——全屏终端层正常退出（码 0）即移除，异常退出保留
 * 退出现场；会话面板面的 pane 记下 exited（此后 X 是关闭）；「查看退出现场」打开的
 * pane 留着看输出，弹层收起时一并移除。
 */
describe('实例已退出的 pane', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const pane of Object.values(getTermPaneState().panes)) closePane(pane.paneId);
    vi.useRealTimers();
  });

  const ids = () => Object.values(getTermPaneState().panes).map((p) => p.instanceId);

  it('全屏终端层：终端流报正常退出（码 0）即移除', () => {
    openPane({ instanceId: 'wvp-1', label: 'dev', slot: 'overlay' });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    paneStreamEnded(paneId, 0);
    paneStreamEnded(paneId, 0);
    expect(ids()).toEqual([]);
  });

  it('全屏终端层：启动命令异常退出（非 0 / 未知）保留 pane 并记下 exited', () => {
    openPane({ instanceId: 'wvp-1', label: 'dev', slot: 'overlay' });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    paneStreamEnded(paneId, 1);
    expect(getTermPaneState().panes[paneId]).toMatchObject({ instanceId: 'wvp-1', exited: true });
  });

  it('「查看退出现场」打开的 pane：报终态不移除，只记下 exited', () => {
    openPane({ instanceId: 'wvp-1', label: '#1', slot: 'overlay', viewExit: true });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    paneStreamEnded(paneId, 0);
    expect(getTermPaneState().panes[paneId]).toMatchObject({ instanceId: 'wvp-1', exited: true });
  });

  it('会话面板面：报终态只记下 exited（此后 X 是关闭）', () => {
    openPane({ instanceId: 'wvi-3', label: 'claude', slot: 'panel', sessionId: 'sess-3' });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    paneStreamEnded(paneId);
    expect(getTermPaneState().panes[paneId]!.exited).toBe(true);
  });

  it('弹层收起：只移除这个面上已退出的 pane', () => {
    openPane({ instanceId: 'wvp-1', label: '#1', slot: 'overlay', viewExit: true });
    openPane({ instanceId: 'wvp-2', label: 'running', slot: 'overlay' });
    openPane({ instanceId: 'wvi-3', label: 'claude', slot: 'panel', sessionId: 'sess-3' });
    const ended = Object.values(getTermPaneState().panes).filter((p) => p.instanceId !== 'wvp-2');
    for (const pane of ended) paneStreamEnded(pane.paneId);
    closeExitedPanes('overlay');
    expect(ids()).toEqual(['wvp-2', 'wvi-3']);
  });

  it('pane 改指到新实例：exited 随之清除', () => {
    openPane({ instanceId: 'wvi-1', label: 'claude', slot: 'panel', sessionId: 'sess-1' });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    paneStreamEnded(paneId);
    reconcileWebInstances({ 'sess-1': 'wvi-2' });
    expect(getTermPaneState().panes[paneId]).toMatchObject({ instanceId: 'wvi-2' });
    expect(getTermPaneState().panes[paneId]!.exited).toBeUndefined();
  });
});

/** pane 头「—」= 最小化（进程照跑）；X 只留给实例已退出的 pane。 */
describe('终端 pane 的最小化', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => {
    for (const pane of Object.values(getTermPaneState().panes)) closePane(pane.paneId);
    vi.useRealTimers();
  });

  it('会话面板面：账与布局位保留，点一下即恢复', () => {
    openPane({ instanceId: 'wvi-1', label: 'claude', slot: 'panel', sessionId: 'sess-1' });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    minimizePane(paneId);
    expect(getTermPaneState().panes[paneId]).toMatchObject({ instanceId: 'wvi-1', minimized: true });
    expect(getTermPaneState().layouts[faceKeyOf('panel', 'sess-1')]).toEqual({ kind: 'pane', paneId });
    focusPane(paneId);
    expect(getTermPaneState().panes[paneId]!.minimized).toBe(false);
  });

  it('切会话保留各会话的面板终端与收起态，不自动展开', () => {
    openPane({ instanceId: 'wvi-1', label: 'claude', slot: 'panel', sessionId: 'sess-1' });
    const paneA = Object.keys(getTermPaneState().panes)[0]!;
    minimizePane(paneA);
    openPane({ instanceId: 'wvi-2', label: 'claude', slot: 'panel', sessionId: 'sess-2' });
    const paneB = Object.values(getTermPaneState().panes).find((p) => p.sessionId === 'sess-2')!.paneId;
    focusSessionPanes('sess-1');
    focusSessionPanes('sess-2');
    expect(getTermPaneState().panes[paneA]!.minimized).toBe(true);
    expect(getTermPaneState().panes[paneB]).toBeDefined();
    focusSessionPanes('sess-1');
    expect(getTermPaneState().panes[paneA]!.minimized).toBe(true);
    // 收起态下再点终端按钮（同实例重复开）= 恢复显示
    openPane({ instanceId: 'wvi-1', label: 'claude', slot: 'panel', sessionId: 'sess-1' });
    expect(getTermPaneState().panes[paneA]!.minimized).toBe(false);
  });

  it('全屏终端层：pane 直接移出这一层，不留账', () => {
    openPane({ instanceId: 'wvp-1', label: 'dev', slot: 'overlay' });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    minimizePane(paneId);
    expect(getTermPaneState().panes).toEqual({});
    expect(getTermPaneState().layouts.overlay).toBeNull();
  });
});

/**
 * 弹出占位对账：弹出窗关掉 / 视图被摘后主窗得恢复显示（不能卡在「终端已在独立窗口
 * 打开」占位）；框架页里点了关闭（X）的则直接清 pane 账。
 */
describe('弹出占位的对账', () => {
  let store: Map<string, string>;

  beforeEach(() => {
    vi.useFakeTimers();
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
    vi.stubGlobal('window', { dispatchEvent: () => true });
  });
  afterEach(() => {
    for (const pane of Object.values(getTermPaneState().panes)) closePane(pane.paneId);
    vi.unstubAllGlobals();
    vi.useRealTimers();
  });

  const openOverlayPopped = (): { paneId: string; frameId: string } => {
    openPane({ instanceId: 'wvp-1', label: 'dev', slot: 'overlay' });
    const paneId = Object.keys(getTermPaneState().panes)[0]!;
    setPanePopped(paneId, 'f1');
    return { paneId, frameId: 'f1' };
  };
  const seedFrame = (frameId: string): string => {
    const record = createPopupWindow(
      'terminal',
      { paneId: 't1', kind: 'terminal', instanceId: 'wvp-1', label: 'dev', projectId: 1, projectLabel: 'p' },
      { windowId: frameId, viewport: { w: 1200, h: 800 } },
    );
    return record.windowId;
  };

  it('框架页记录没了（弹出窗已关）：清掉占位，pane 回主窗显示', () => {
    const { paneId } = openOverlayPopped();
    reconcilePoppedPanes();
    expect(getTermPaneState().panes[paneId]).toMatchObject({ poppedOut: false });
  });

  it('框架页里视图还在：占位保留', () => {
    const { paneId, frameId } = openOverlayPopped();
    seedFrame(frameId);
    reconcilePoppedPanes();
    expect(getTermPaneState().panes[paneId]).toMatchObject({ poppedOut: true, poppedWinId: frameId });
  });

  it('框架页里点了关闭（X）：直接清 pane 账，不挂回主窗', () => {
    const { paneId, frameId } = openOverlayPopped();
    const windowId = seedFrame(frameId);
    closeTerminalPopupPane(windowId, 't1');
    reconcilePoppedPanes();
    expect(getTermPaneState().panes[paneId]).toBeUndefined();
  });
});
