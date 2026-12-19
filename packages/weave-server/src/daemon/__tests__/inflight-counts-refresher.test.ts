import { describe, expect, it } from 'vitest';
import { DataBus, type DataFrame } from '../data-bus.js';
import { HookEventBus } from '../../hooks/bus.js';
import { InflightCountsRefresher } from '../inflight-counts-refresher.js';

function collect(bus: DataBus): DataFrame[] {
  const frames: DataFrame[] = [];
  bus.subscribe((f) => frames.push(f));
  return frames;
}

function messageCreated(bus: HookEventBus): void {
  bus.emit({
    kind: 'message.created',
    messageId: 'm1',
    sessionId: 's1',
    mode: 'prompt',
    at: new Date().toISOString(),
  });
}

describe('InflightCountsRefresher', () => {
  it('新 SSE 客户端接入无条件补快照（值未变也发）', () => {
    const bus = new DataBus();
    const frames = collect(bus);
    const refresher = new InflightCountsRefresher(
      () => new Map([['s1', 1]]),
      () => new Map([['s1', 2]]),
      bus,
      new HookEventBus(),
    );

    refresher.onSubscriberJoin();
    expect(frames).toEqual([
      { key: 'inflightCounts', payload: { counts: { s1: 1 }, failed: { s1: 2 } } },
    ]);

    refresher.onSubscriberJoin();
    expect(frames).toHaveLength(2);
    expect(frames[1]).toEqual(frames[0]);
  });

  it('message.* 帧驱动重算，值变才推', () => {
    const bus = new DataBus();
    const frames = collect(bus);
    const hookBus = new HookEventBus();
    let counts = new Map<string, number>();
    let failed = new Map<string, number>();
    new InflightCountsRefresher(
      () => counts,
      () => failed,
      bus,
      hookBus,
    );

    messageCreated(hookBus);
    expect(frames).toEqual([{ key: 'inflightCounts', payload: { counts: {}, failed: {} } }]);

    messageCreated(hookBus);
    expect(frames).toHaveLength(1);

    counts = new Map([['s1', 1]]);
    messageCreated(hookBus);
    expect(frames).toHaveLength(2);
    expect(frames[1]).toEqual({
      key: 'inflightCounts',
      payload: { counts: { s1: 1 }, failed: {} },
    });

    failed = new Map([['s1', 1]]);
    messageCreated(hookBus);
    expect(frames).toHaveLength(3);
    expect(frames[2]).toEqual({
      key: 'inflightCounts',
      payload: { counts: { s1: 1 }, failed: { s1: 1 } },
    });
  });
});
