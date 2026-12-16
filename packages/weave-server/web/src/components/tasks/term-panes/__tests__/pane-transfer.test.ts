import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  attachFrameView,
  closeFrameView,
  frameHasTerminalView,
  frameLayoutOf,
  openPaneFrame,
  readPaneTransfer,
  takeClosedFrameView,
  validPaneTransfer,
} from '../pane-transfer';
import { paneIdsOf } from '../pane-layout';

const base = {
  schema: 2 as const,
  frameId: 'f1',
  projectId: 1,
  projectLabel: 'p',
  state: 'active' as const,
  seedSessionId: 's1',
  label: 'l',
};

describe('validPaneTransfer', () => {
  it('接受对话视图', () => {
    expect(
      validPaneTransfer({
        ...base,
        views: { 'conversation:s1': { kind: 'conversation', label: 'l', sessionId: 's1' } },
        layout: null,
      }),
    ).toBe(true);
  });

  // 回归：`else if` 曾挂在 terminal 分支上，带 instanceId 的合法终端视图被误判非法，
  // 含终端的框架页记录被当作「已删除」→ 弹出窗自关
  it('接受带 instanceId 的终端视图', () => {
    expect(
      validPaneTransfer({
        ...base,
        views: {
          'conversation:s1': { kind: 'conversation', label: 'l', sessionId: 's1' },
          'terminal:s1': { kind: 'terminal', instanceId: 'wvi-1', label: 'l', sessionId: 's1' },
        },
        layout: null,
      }),
    ).toBe(true);
  });

  it('拒绝空 instanceId 的终端视图与未知 kind', () => {
    expect(
      validPaneTransfer({
        ...base,
        views: { 'terminal:s1': { kind: 'terminal', instanceId: '', label: 'l', sessionId: 's1' } },
        layout: null,
      }),
    ).toBe(false);
    expect(
      validPaneTransfer({
        ...base,
        views: { x: { kind: 'weird', label: 'l', sessionId: 's1' } },
        layout: null,
      }),
    ).toBe(false);
  });
});

describe('attachFrameView 顺序贴（不带锚与落侧）', () => {
  const KEY = 'weave:pane-frame:f1';
  const conv = (sessionId: string) => ({ kind: 'conversation' as const, label: sessionId, sessionId });
  let open: ReturnType<typeof vi.fn>;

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
    open = vi.fn(() => ({ closed: false }));
    vi.stubGlobal('window', {
      innerWidth: 1600,
      innerHeight: 900,
      matchMedia: () => ({ matches: false }),
      dispatchEvent: () => true,
      open,
    });
  });
  afterEach(() => vi.unstubAllGlobals());

  const seed = (views: Record<string, unknown>, layout: string | null): void => {
    localStorage.setItem(KEY, JSON.stringify({ ...base, views, layout }));
  };

  // 回归（2026-12-14 用户实测「弹出窗没有自动分屏」）：单 pane 页 layout 为 null，
  // gridFill(null) 只回新视图——原 pane 被挤出布局，弹出窗只剩新贴的那一扇。
  it('单 pane 页贴第二个对话 → 两格并排，原 pane 保留', () => {
    seed({ 'conversation:s1': conv('s1') }, null);
    expect(attachFrameView('f1', conv('s2'))).toEqual({ ok: true });
    const frame = readPaneTransfer('f1')!;
    expect(paneIdsOf(frameLayoutOf(frame)!).sort()).toEqual(['conversation:s1', 'conversation:s2']);
  });

  it('同项目第二扇贴进已有页，不另开窗', () => {
    seed({ 'conversation:s1': conv('s1') }, null);
    expect(openPaneFrame({ projectId: 1, projectLabel: 'p', sessionId: 's2', label: 's2' }, '')).toBe('f1');
    expect(open).not.toHaveBeenCalled();
  });

  // 手排过的树不是标准网格形：gridFill 答不了，回落末位右侧插入，不拒绝
  it('非网格形的页照贴得进（回落右侧插入）', () => {
    seed(
      { 'conversation:s1': conv('s1'), 'conversation:s2': conv('s2'), 'conversation:s3': conv('s3') },
      JSON.stringify({
        v: 1,
        node: {
          kind: 'split',
          dir: 'col',
          children: [
            { kind: 'pane', paneId: 'conversation:s1' },
            {
              kind: 'split',
              dir: 'col',
              children: [{ kind: 'pane', paneId: 'conversation:s2' }, { kind: 'pane', paneId: 'conversation:s3' }],
              weights: [0.5, 0.5],
            },
          ],
          weights: [0.5, 0.5],
        },
      }),
    );
    expect(attachFrameView('f1', conv('s4'))).toEqual({ ok: true });
    expect(paneIdsOf(frameLayoutOf(readPaneTransfer('f1')!)!).sort()).toEqual([
      'conversation:s1',
      'conversation:s2',
      'conversation:s3',
      'conversation:s4',
    ]);
  });
});

describe('closeFrameView 与主窗对账口', () => {
  const KEY = 'weave:pane-frame:f1';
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
    vi.stubGlobal('window', { dispatchEvent: () => true });
  });
  afterEach(() => vi.unstubAllGlobals());

  const seed = (): void => {
    localStorage.setItem(
      KEY,
      JSON.stringify({
        ...base,
        views: {
          'conversation:s1': { kind: 'conversation', label: 'l', sessionId: 's1' },
          'terminal:x': { kind: 'terminal', instanceId: 'wvp-1', label: 'l', sessionId: 's1' },
        },
        layout: null,
      }),
    );
  };

  it('关掉终端视图：摘视图并留关闭标记，主窗消费一次', () => {
    seed();
    closeFrameView('f1', 'terminal:x');
    expect(readPaneTransfer('f1')!.views['terminal:x']).toBeUndefined();
    expect(takeClosedFrameView('wvp-1')).toBe(true);
    expect(takeClosedFrameView('wvp-1')).toBe(false);
  });

  it('frameHasTerminalView：视图在 = true，记录没了 / 视图不在 = false', () => {
    seed();
    expect(frameHasTerminalView('f1', 's1')).toBe(true);
    expect(frameHasTerminalView('f1', 's2')).toBe(false);
    expect(frameHasTerminalView('missing', 's1')).toBe(false);
  });
});
