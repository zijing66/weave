import { describe, it, expect, vi } from 'vitest';
import { DataBus, type DataFrame } from '../data-bus.js';
import { applyPreviewHealth, PreviewTargetsRefresher } from '../preview-targets-refresher.js';
import type { PreviewCandidate } from '../../runtime/screen/discover.js';

function collect(bus: DataBus): DataFrame[] {
  const frames: DataFrame[] = [];
  bus.subscribe((f) => frames.push(f));
  return frames;
}

const t1: PreviewCandidate = { kind: 'cdp', key: 'cdp:9333', label: 'App', pid: 10, port: 9333 };

describe('PreviewTargetsRefresher', () => {
  it('常驻探测，变化才推', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    let targets: PreviewCandidate[] = [t1];
    const snapshot = vi.fn(async () => targets);
    const refresher = new PreviewTargetsRefresher(snapshot, bus, { intervalMs: 60_000 });

    await refresher.tick();
    expect(frames).toHaveLength(1);
    expect(frames[0]).toEqual({ key: 'previewTargets', payload: { targets: [t1] } });

    targets = [t1, { kind: 'pid', key: 'pid:20', label: 'Win', pid: 20 }];
    await refresher.tick();
    expect(frames).toHaveLength(2);

    await refresher.tick();
    expect(frames).toHaveLength(2);
    refresher.stop();
  });

  it('新客户端接入立即补上次快照，随后再探', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    const snapshot = vi.fn(async () => [t1]);
    const refresher = new PreviewTargetsRefresher(snapshot, bus, {
      intervalMs: 60_000,
      joinFreshnessMs: 0,
    });

    await refresher.tick();
    expect(frames).toHaveLength(1);
    frames.splice(0);

    refresher.onSubscriberJoin();
    expect(frames).toHaveLength(1);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
    refresher.stop();
  });

  it('新客户端接入：快照够新鲜只补帧、不重探', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    const snapshot = vi.fn(async () => [t1]);
    const refresher = new PreviewTargetsRefresher(snapshot, bus, { intervalMs: 60_000 });

    await refresher.tick();
    frames.splice(0);
    refresher.onSubscriberJoin();
    await Promise.resolve();
    expect(frames).toHaveLength(1);
    expect(snapshot).toHaveBeenCalledTimes(1);
    refresher.stop();
  });

  it('选择器打开时立即补上次快照', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    const snapshot = vi.fn(async () => [t1]);
    const refresher = new PreviewTargetsRefresher(snapshot, bus, { intervalMs: 60_000 });

    await refresher.tick();
    expect(frames).toHaveLength(1);
    frames.splice(0);

    refresher.setWatching(true);
    expect(frames).toHaveLength(1);
    await vi.waitFor(() => expect(snapshot).toHaveBeenCalledTimes(2));
    refresher.stop();
  });

  it('没人看时不探（shouldRun 为假）', async () => {
    const bus = new DataBus();
    const snapshot = vi.fn(async () => [t1]);
    let watching = false;
    const refresher = new PreviewTargetsRefresher(snapshot, bus, {
      intervalMs: 60_000,
      shouldRun: () => watching,
    });

    await refresher.tick();
    expect(snapshot).not.toHaveBeenCalled();

    watching = true;
    await refresher.tick();
    expect(snapshot).toHaveBeenCalledTimes(1);
    refresher.stop();
  });

  it('发现失败不推不抛，下一轮恢复', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    let broken = true;
    const refresher = new PreviewTargetsRefresher(
      async () => {
        if (broken) throw new Error('boom');
        return [t1];
      },
      bus,
      { intervalMs: 60_000 },
    );

    await refresher.tick();
    expect(refresher.lastSnapshot).toBeNull();
    broken = false;
    await refresher.tick();
    expect(frames).toHaveLength(1);
    refresher.stop();
  });

  it('发现探测能判定的原因以新一轮发现为准（窗口恢复即清掉旧失败）', () => {
    expect(
      applyPreviewHealth([{ kind: 'pid', key: 'pid:1', label: 'Win', pid: 1 }], () => ({
        status: 'unavailable',
        reason: 'window-minimized',
      })),
    ).toEqual([{ kind: 'pid', key: 'pid:1', label: 'Win', pid: 1 }]);
    expect(
      applyPreviewHealth([{ kind: 'pid', key: 'pid:1', label: 'Win', pid: 1 }], () => ({
        status: 'unavailable',
        reason: 'permission-denied: nope',
      })),
    ).toEqual([
      { kind: 'pid', key: 'pid:1', label: 'Win', pid: 1, status: 'unavailable', reason: 'permission-denied: nope' },
    ]);
  });

  it('采集器健康态覆盖发现结果，变化即推快照不重扫', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    const snapshot = vi.fn(async () => [t1]);
    let health: { status: 'ok' | 'unavailable'; reason?: string; at?: number } | null = null;
    let notify: (() => void) | null = null;
    const refresher = new PreviewTargetsRefresher(snapshot, bus, {
      intervalMs: 60_000,
      healthOf: () => health,
      subscribeHealth: (listener) => {
        notify = listener;
        return () => {
          notify = null;
        };
      },
    });
    refresher.start();

    await refresher.tick();
    expect(frames[0]?.payload).toEqual({ targets: [t1] });

    health = { status: 'unavailable', reason: 'window-minimized', at: Date.now() + 1_000 };
    notify?.();
    expect(frames).toHaveLength(2);
    expect(frames[1]?.payload).toEqual({
      targets: [{ ...t1, status: 'unavailable', reason: 'window-minimized' }],
    });
    expect(snapshot).toHaveBeenCalledTimes(1);

    health = { status: 'ok', at: Date.now() + 2_000 };
    notify?.();
    expect(frames).toHaveLength(3);
    expect(frames[2]?.payload).toEqual({ targets: [{ ...t1, status: 'ok' }] });
    expect(snapshot).toHaveBeenCalledTimes(1);
    refresher.stop();
  });
});
