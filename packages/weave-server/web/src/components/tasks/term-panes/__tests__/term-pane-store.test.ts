import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closePane,
  getTermPaneState,
  openPane,
  reconcileUnboundPanes,
  reconcileWebInstances,
} from '../term-pane-store';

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
