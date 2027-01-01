import { describe, expect, it } from 'vitest';
import { applySystemLogFrame, type SystemLogQueryResult } from '../system-logs';

const base = (): SystemLogQueryResult => ({
  window: '1h',
  from: '2027-01-01T12:00:00.000Z',
  to: '2027-01-01T13:00:00.000Z',
  totals: { info: 0, warn: 1, error: 0, critical: 0 },
  buckets: [
    { hour: '2027-01-01T12:00:00.000Z', total: 1, byLevel: { info: 0, warn: 1, error: 0, critical: 0 } },
    { hour: '2027-01-01T13:00:00.000Z', total: 0, byLevel: { info: 0, warn: 0, error: 0, critical: 0 } },
  ],
  events: [
    {
      id: 'e1',
      at: '2027-01-01T12:30:00.000Z',
      level: 'warn',
      category: 'memory',
      code: 'session.evicted',
      title: 'evicted',
      count: 1,
    },
  ],
});

describe('applySystemLogFrame', () => {
  it('新事件进头部并累计小时桶与总数', () => {
    const next = applySystemLogFrame(base(), {
      id: 'e2',
      at: '2027-01-01T13:05:00.000Z',
      level: 'critical',
      category: 'host',
      code: 'host.disconnected',
      title: 'down',
    });
    expect(next.events.map((e) => e.id)).toEqual(['e2', 'e1']);
    expect(next.totals).toEqual({ info: 0, warn: 1, error: 0, critical: 1 });
    expect(next.buckets[1]).toMatchObject({ total: 1, byLevel: { critical: 1 } });
  });

  it('同 id 合并更新（×N）不重复插行', () => {
    const next = applySystemLogFrame(base(), {
      id: 'e1',
      at: '2027-01-01T12:35:00.000Z',
      level: 'warn',
      category: 'memory',
      code: 'session.evicted',
      title: 'evicted',
      count: 2,
    });
    expect(next.events).toHaveLength(1);
    expect(next.events[0]).toMatchObject({ id: 'e1', count: 2 });
    expect(next.totals.warn).toBe(2);
  });

  it('窗口外（早于 from）的条目忽略；跨整点的帧补新小时桶', () => {
    const old = applySystemLogFrame(base(), {
      id: 'old',
      at: '2027-01-01T11:00:00.000Z',
      level: 'info',
      category: 'daemon',
      code: 'x',
      title: 'x',
    });
    expect(old.events.map((e) => e.id)).toEqual(['e1']);
    const data = { ...base(), to: '2027-01-01T14:00:00.000Z' };
    const next = applySystemLogFrame(data, {
      id: 'e3',
      at: '2027-01-01T14:01:00.000Z',
      level: 'info',
      category: 'daemon',
      code: 'x',
      title: 'x',
    });
    expect(next.buckets.at(-1)).toMatchObject({ hour: '2027-01-01T14:00:00.000Z', total: 1 });
  });
});
