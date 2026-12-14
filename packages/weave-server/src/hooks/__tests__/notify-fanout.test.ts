import { describe, it, expect, vi } from 'vitest';
import { HookEventBus } from '../bus.js';
import { NotifyFanout, resolveNotifyChannelIds, resolveNotifyTarget } from '../notify-fanout.js';
import type { NotifyChannelRow } from '../../repositories/notify-channels.js';

/**
 * 外发扇出：与 Web Push 同一份载荷口径（watcher 非 null 的 watch 不外发），
 * 解析集内全发、逐通道失败隔离、绝不把异常带回总线。
 */

const channel = (id: string): NotifyChannelRow => ({
  id,
  kind: 'wecom',
  name: id,
  config: { url: 'https://qy.example/hook' },
  enabled: true,
  createdAt: new Date().toISOString(),
});

const makeFanout = (sendImpl: (channel: NotifyChannelRow) => Promise<{ ok: boolean; status: string }>) => {
  const bus = new HookEventBus();
  const send = vi.fn(async (c: NotifyChannelRow) => sendImpl(c));
  new NotifyFanout({
    channels: { listEnabled: () => [channel('a'), channel('b')] },
    bus,
    labelOf: (id) => `name-${id}`,
    // 目标会话所属项目接入了 a/b（默认不接收，需显式接入）
    sessions: {
      getBySessionId: () => ({ sessionId: 's1', projectId: 1, notifyChannelIds: null, notifyTargets: null }),
    } as never,
    projects: { getById: () => ({ notifyChannelIds: ['a', 'b'], notifyTargets: null }) } as never,
    sendImpl: send as never,
  });
  return { bus, send };
};

const flush = () => new Promise((resolve) => setTimeout(resolve, 0));

const fireWatch = (bus: HookEventBus, watcherSessionId: string | null) =>
  bus.emit({
    kind: 'watch.fired',
    watchId: 1,
    targetSessionId: 's1',
    watcherSessionId,
    reason: 'idle',
    at: new Date().toISOString(),
  });

describe('NotifyFanout', () => {
  it('watch.fired（dashboard 订阅）发给全部启用通道', async () => {
    const { bus, send } = makeFanout(async () => ({ ok: true, status: 'succeeded' }));
    fireWatch(bus, null);
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![1]).toMatchObject({
      title: 'weave',
      body: 'Session name-s1 is now idle',
      tag: 'weave-watch-s1',
    });
  });

  it('会话对会话的 watch（watcher 非 null）不外发', async () => {
    const { bus, send } = makeFanout(async () => ({ ok: true, status: 'succeeded' }));
    fireWatch(bus, 'watcher');
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('question.pending 外发', async () => {
    const { bus, send } = makeFanout(async () => ({ ok: true, status: 'succeeded' }));
    bus.emit({ kind: 'question.pending', sessionId: 's1', harness: 'claude', count: 1, at: new Date().toISOString() });
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]![1]).toMatchObject({ tag: 'weave-question-s1' });
  });

  it('单通道抛异常不影响其他通道，且不抛回 emit', async () => {
    let n = 0;
    const { bus, send } = makeFanout(async () => {
      n += 1;
      if (n === 1) throw new Error('boom');
      return { ok: true, status: 'succeeded' };
    });
    expect(() => fireWatch(bus, null)).not.toThrow();
    await flush();
    expect(send).toHaveBeenCalledTimes(2);
  });
});

describe('通知通道级联选择', () => {
  it('resolveNotifyChannelIds：会话级优先，否则项目级，两级 null = 不发', () => {
    expect(resolveNotifyChannelIds(['a'], ['b'])).toEqual(['a']);
    expect(resolveNotifyChannelIds([], ['b'])).toEqual([]);
    expect(resolveNotifyChannelIds(null, ['b'])).toEqual(['b']);
    expect(resolveNotifyChannelIds(null, null)).toEqual([]);
    expect(resolveNotifyChannelIds(undefined, undefined)).toEqual([]);
  });

  /** 会话行（只含级联用字段）。 */
  const session = (
    id: string,
    projectId: number | null,
    notifyChannelIds: string[] | null,
    notifyTargets: Record<string, string> | null = null,
  ) => ({
    sessionId: id,
    projectId,
    notifyChannelIds,
    notifyTargets,
  });

  const makeCascadingFanout = (
    sendImpl: (channel: NotifyChannelRow) => Promise<{ ok: boolean; status: string }>,
    opts: {
      sessions?: Map<string, ReturnType<typeof session>>;
      projects?: Map<number, { notifyChannelIds: string[] | null; notifyTargets?: Record<string, string> | null }>;
    },
  ) => {
    const bus = new HookEventBus();
    const send = vi.fn(async (c: NotifyChannelRow) => sendImpl(c));
    new NotifyFanout({
      channels: { listEnabled: () => [channel('a'), channel('b'), channel('c')] },
      bus,
      labelOf: (id) => `name-${id}`,
      sessions: { getBySessionId: (id) => opts.sessions?.get(id) } as never,
      projects: { getById: (id) => opts.projects?.get(id) } as never,
      sendImpl: send as never,
    });
    return { bus, send };
  };

  it('会话级选择生效：只发勾选通道，失效 id 静默剔除', async () => {
    const { bus, send } = makeCascadingFanout(async () => ({ ok: true, status: 'succeeded' }), {
      sessions: new Map([['s1', session('s1', 1, ['a', 'gone'])]]),
      projects: new Map([[1, { notifyChannelIds: ['b'] }]]),
    });
    fireWatch(bus, null);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].id).toBe('a');
  });

  it('会话级 [] = 本会话不发；继承时落项目级', async () => {
    const { bus, send } = makeCascadingFanout(async () => ({ ok: true, status: 'succeeded' }), {
      sessions: new Map([
        ['s-none', session('s-none', 1, [])],
        ['s-inherit', session('s-inherit', 1, null)],
      ]),
      projects: new Map([[1, { notifyChannelIds: ['b'] }]]),
    });
    bus.emit({ kind: 'question.pending', sessionId: 's-none', harness: 'claude', count: 1, at: new Date().toISOString() });
    await flush();
    expect(send).not.toHaveBeenCalled();

    bus.emit({ kind: 'question.pending', sessionId: 's-inherit', harness: 'claude', count: 1, at: new Date().toISOString() });
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![0].id).toBe('b');
  });

  it('会话不在册（无行）= 不发', async () => {
    const { bus, send } = makeCascadingFanout(async () => ({ ok: true, status: 'succeeded' }), {
      projects: new Map([[1, { notifyChannelIds: ['b'] }]]),
    });
    fireWatch(bus, null);
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('两级都未配置 = 不发（默认不接收）', async () => {
    const { bus, send } = makeCascadingFanout(async () => ({ ok: true, status: 'succeeded' }), {
      sessions: new Map([['s1', session('s1', 2, null)]]),
      projects: new Map([[2, { notifyChannelIds: null }]]),
    });
    fireWatch(bus, null);
    await flush();
    expect(send).not.toHaveBeenCalled();
  });

  it('resolveNotifyTarget：会话覆盖 → 项目 → null', () => {
    expect(resolveNotifyTarget('c', { c: 'sess' }, { c: 'proj' })).toBe('sess');
    expect(resolveNotifyTarget('c', null, { c: 'proj' })).toBe('proj');
    expect(resolveNotifyTarget('c', {}, { c: 'proj' })).toBe('proj');
    expect(resolveNotifyTarget('c', null, null)).toBeNull();
  });

  it('目标群随帧解析并传给发送端（会话覆盖项目）', async () => {
    const { bus, send } = makeCascadingFanout(async () => ({ ok: true, status: 'succeeded' }), {
      sessions: new Map([['s1', session('s1', 1, ['a'], { a: 'sess-g' })]]),
      projects: new Map([[1, { notifyChannelIds: ['a', 'b'], notifyTargets: { a: 'proj-g', b: 'proj-b' } }]]),
    });
    fireWatch(bus, null);
    await flush();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]![3]).toBe('sess-g');
  });
});
