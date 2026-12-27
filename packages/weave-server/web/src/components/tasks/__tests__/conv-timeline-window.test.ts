import { describe, expect, it } from 'vitest';
import { computeTimelineRange } from '../conv-thread-scroll';
import {
  clipEntriesToWindow,
  inTimelineWindow,
  latestTimelineOffset,
  mergeTimelineEntries,
  oldestTimelineOffset,
  timelineWindowStart,
  type ConvEntry,
} from '../conv-model';

const items = Array.from({ length: 50 }, (_, i) => ({ key: `k${i}`, estimate: 100 }));

describe('computeTimelineRange', () => {
  it('首屏未滚动且贴底时只挂尾部窗口', () => {
    const r = computeTimelineRange({
      items,
      heights: new Map(),
      stick: true,
      scrolled: false,
      scrollTop: 0,
      viewport: 600,
    });
    expect(r.end).toBe(49);
    expect(r.start).toBeGreaterThan(10);
  });

  it('贴底标记还在但用户已滚动条拖离尾部时按 scrollTop 现算，不留在尾部留白', () => {
    const r = computeTimelineRange({
      items,
      heights: new Map(),
      stick: true,
      scrolled: true,
      scrollTop: 2000,
      viewport: 600,
    });
    expect(r.start).toBeGreaterThan(0);
    expect(r.start).toBeLessThan(15);
    expect(r.end).toBeGreaterThanOrEqual(20);
    expect(r.end).toBeLessThan(49);
  });

  it('超长气泡覆盖整个视口时窗口包含它', () => {
    const heights = new Map(items.map((item) => [item.key, 100]));
    heights.set('k10', 5000);
    const r = computeTimelineRange({
      items,
      heights,
      stick: false,
      scrolled: true,
      scrollTop: 2500,
      viewport: 800,
    });
    expect(r.start).toBeLessThanOrEqual(10);
    expect(r.end).toBeGreaterThanOrEqual(10);
  });

  it('forceKey 把锚点行强制纳入窗口', () => {
    const r = computeTimelineRange({
      items,
      heights: new Map(),
      stick: false,
      scrolled: true,
      scrollTop: 0,
      viewport: 600,
      forceKey: 'k47',
    });
    expect(r.start).toBeLessThanOrEqual(47);
    expect(r.end).toBeGreaterThanOrEqual(47);
  });

  it('贴底分支带滞回：已贴底时离开尾部的容差放宽一倍，不来回切换分支', () => {
    // total = 50 * 108 - 8 = 5392；滚动后尾部距离 = 5392 - (3292 + 600) = 1500。
    const base = { items, heights: new Map(), stick: true, scrolled: true, scrollTop: 3292, viewport: 600 };
    const scrolledAway = computeTimelineRange({ ...base, tailSticky: false });
    expect(scrolledAway.end).toBeLessThan(49);
    expect(scrolledAway.tail).toBe(false);

    const stillTail = computeTimelineRange({ ...base, tailSticky: true });
    expect(stillTail.end).toBe(49);
    expect(stillTail.tail).toBe(true);
  });
});


describe('统一时间窗口裁剪', () => {
  const at = (s: number): string => new Date(Date.UTC(2026, 11, 27, 0, 0, s)).toISOString();
  const entry = (over: Partial<ConvEntry> & { key: string; at: string }): ConvEntry => ({
    role: 'user',
    text: over.key,
    ...over,
  });

  it('窗口下界 = 已加载 hook 对话条目的最早时刻；旁白/live 不拉低下界', () => {
    const entries = [
      entry({ key: 'old-narration', at: at(1), role: 'assistant', narration: true }),
      entry({ key: 'live-old', at: at(2), role: 'assistant', live: true }),
      entry({ key: 'e5', eventId: 5, at: at(10) }),
      entry({ key: 'e6', eventId: 6, at: at(20), role: 'assistant' }),
    ];
    expect(timelineWindowStart(entries)).toBe(Date.parse(at(10)));
    expect(timelineWindowStart([entry({ key: 'only-narration', at: at(1), narration: true })])).toBeNull();
  });

  it('窗口外的旁白/live 隐藏，hook 条目恒保留', () => {
    const entries = [
      entry({ key: 'old-narration', at: at(1), role: 'assistant', narration: true }),
      entry({ key: 'old-live', at: at(2), role: 'assistant', live: true }),
      entry({ key: 'e5', eventId: 5, at: at(10) }),
      entry({ key: 'new-narration', at: at(11), role: 'assistant', narration: true }),
    ];
    const clipped = clipEntriesToWindow(entries, Date.parse(at(10)));
    expect(clipped.map((e) => e.key)).toEqual(['e5', 'new-narration']);
  });

  it('时间窗口按时刻闭区间判定（旧辅助条目不提前露头）', () => {
    expect(inTimelineWindow(at(9), Date.parse(at(10)))).toBe(false);
    expect(inTimelineWindow(at(10), Date.parse(at(10)))).toBe(true);
    expect(inTimelineWindow(at(11), null)).toBe(true);
  });

  it('统一 offset 取最新/最旧并按 key 合并去重', () => {
    const entries = [
      entry({ key: 'e2', at: at(20), offset: '0000000000000002.0.h2' }),
      entry({ key: 'n1', at: at(30), role: 'assistant', narration: true }),
      entry({ key: 'e1', at: at(10), offset: '0000000000000001.0.h1' }),
    ];
    expect(oldestTimelineOffset(entries)).toBe('0000000000000001.0.h1');
    expect(latestTimelineOffset(entries)).toBe('0000000000000002.0.h2');
    expect(oldestTimelineOffset([entry({ key: 'n', at: at(1), narration: true })])).toBeUndefined();
    const merged = mergeTimelineEntries(
      [entry({ key: 'e2', at: at(20), offset: '0000000000000002.0.h2', text: 'old' })],
      [
        entry({ key: 'e2', at: at(20), offset: '0000000000000002.0.h2', text: 'new' }),
        entry({ key: 'e3', at: at(30), offset: '0000000000000003.0.h3' }),
      ],
    );
    expect(merged.map((e) => `${e.key}:${e.text}`)).toEqual(['e2:new', 'e3:e3']);
  });
});
