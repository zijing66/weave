import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  closeTerminalPopupPane,
  findConversationPopupWindow,
  findPopupWindowByPaneKey,
  findTerminalPopupWindow,
  reclaimConversationPopupPane,
  reclaimTerminalPopupPane,
  rekeyTerminalPopupInstance,
  takeClosedFrameView,
} from '../pane-transfer';
import {
  attachPopupPane,
  createPopupWindow,
  listPopupWindows,
  readPopupWindow,
  takePopupReclaim,
} from '@/components/popup/core/records';
import { decodeLayout, paneIdsOf } from '@/components/popup/core/pane-layout';

const terminalPane = (paneId: string, instanceId: string, sessionId?: string) => ({
  paneId,
  kind: 'terminal' as const,
  instanceId,
  sessionId,
  label: instanceId,
  projectId: 1,
  projectLabel: 'p',
});

const conversationPane = (paneId: string, sessionId: string) => ({
  paneId,
  kind: 'conversation' as const,
  sessionId,
  label: sessionId,
  projectId: 1,
  projectLabel: 'p',
});

describe('弹窗记录适配', () => {
  beforeEach(() => {
    const store = new Map<string, string>();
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

  it('独立终端（无 sessionId）与绑定终端都能按 instanceId 找到，会话查找不串', () => {
    const record = createPopupWindow('terminal', terminalPane('t1', 'wvi-1'));
    attachPopupPane(record.windowId, terminalPane('t2', 'wvi-2', 's2'));
    expect(findTerminalPopupWindow('wvi-1')?.windowId).toBe(record.windowId);
    expect(findTerminalPopupWindow('wvi-2')?.windowId).toBe(record.windowId);
    expect(findConversationPopupWindow('s2')).toBeNull();
    expect(findPopupWindowByPaneKey('terminal', 'terminal:wvi-1')?.windowId).toBe(record.windowId);
  });

  it('rekey 换绑实例：paneId 与布局位不变', () => {
    const record = createPopupWindow('terminal', terminalPane('t1', 'wvi-1'));
    attachPopupPane(record.windowId, terminalPane('t2', 'wvi-2'));
    rekeyTerminalPopupInstance('wvi-1', 'wvi-9');
    const next = readPopupWindow(record.windowId)!;
    expect(next.panes.t1).toMatchObject({ instanceId: 'wvi-9' });
    expect(paneIdsOf(decodeLayout(next.layout)!)).toEqual(['t1', 't2']);
  });

  it('关闭单个终端 pane：留关闭标记、只摘该 pane，整窗空了删记录', () => {
    const record = createPopupWindow('terminal', terminalPane('t1', 'wvi-1'));
    attachPopupPane(record.windowId, terminalPane('t2', 'wvi-2'));
    closeTerminalPopupPane(record.windowId, 't1');
    expect(readPopupWindow(record.windowId)?.panes.t1).toBeUndefined();
    expect(readPopupWindow(record.windowId)?.panes.t2).toBeDefined();
    expect(takeClosedFrameView('wvi-1')).toBe(true);
    expect(takeClosedFrameView('wvi-1')).toBe(false);
    closeTerminalPopupPane(record.windowId, 't2');
    expect(listPopupWindows()).toEqual([]);
  });

  it('reclaim 终端 pane：只摘那一扇，不写关闭标记', () => {
    const record = createPopupWindow('terminal', terminalPane('t1', 'wvi-1'));
    attachPopupPane(record.windowId, terminalPane('t2', 'wvi-2'));
    expect(reclaimTerminalPopupPane(record.windowId, 't1')).toMatchObject({ instanceId: 'wvi-1' });
    expect(readPopupWindow(record.windowId)?.panes.t1).toBeUndefined();
    expect(readPopupWindow(record.windowId)?.panes.t2).toBeDefined();
    expect(takeClosedFrameView('wvi-1')).toBe(false);
  });

  it('reclaim 会话 pane：写 reclaim 标记供主窗消费一次', () => {
    const record = createPopupWindow('conversation', conversationPane('c1', 's1'));
    attachPopupPane(record.windowId, conversationPane('c2', 's2'));
    expect(reclaimConversationPopupPane(record.windowId, 'c1')).toMatchObject({ sessionId: 's1' });
    expect(takePopupReclaim('conversation:s1')).toBe(true);
    expect(takePopupReclaim('conversation:s1')).toBe(false);
    expect(readPopupWindow(record.windowId)?.panes.c2).toBeDefined();
  });
});
