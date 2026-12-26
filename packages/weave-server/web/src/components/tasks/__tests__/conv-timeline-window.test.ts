import { describe, expect, it } from 'vitest';
import { computeTimelineRange } from '../conv-thread-scroll';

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
