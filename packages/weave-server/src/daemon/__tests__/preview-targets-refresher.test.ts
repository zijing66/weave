import { describe, it, expect, vi } from 'vitest';
import { DataBus, type DataFrame } from '../data-bus.js';
import { PreviewTargetsRefresher } from '../preview-targets-refresher.js';
import type { PreviewCandidate } from '../../runtime/screen/discover.js';

function collect(bus: DataBus): DataFrame[] {
  const frames: DataFrame[] = [];
  bus.subscribe((f) => frames.push(f));
  return frames;
}

const t1: PreviewCandidate = { kind: 'cdp', key: 'cdp:9333', label: 'App', pid: 10, port: 9333 };

describe('PreviewTargetsRefresher', () => {
  it('打开选择器才探测，变化才推；关闭即停', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    let targets: PreviewCandidate[] = [t1];
    const snapshot = vi.fn(async () => targets);
    const refresher = new PreviewTargetsRefresher(snapshot, bus, { intervalMs: 60_000 });

    await refresher.tick();
    expect(snapshot).not.toHaveBeenCalled();

    refresher.setWatching(true);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    expect(frames[0]).toEqual({ key: 'previewTargets', payload: { targets: [t1] } });

    targets = [t1, { kind: 'pid', key: 'pid:20', label: 'Win', pid: 20 }];
    await refresher.tick();
    expect(frames).toHaveLength(2);

    await refresher.tick();
    expect(frames).toHaveLength(2);

    refresher.setWatching(false);
    await refresher.tick();
    expect(snapshot).toHaveBeenCalledTimes(3);
    refresher.stop();
  });

  it('打开时立即补上次快照，随后再探', async () => {
    const bus = new DataBus();
    const frames = collect(bus);
    const snapshot = vi.fn(async () => [t1]);
    const refresher = new PreviewTargetsRefresher(snapshot, bus, { intervalMs: 60_000 });

    refresher.setWatching(true);
    await vi.waitFor(() => expect(frames).toHaveLength(1));
    refresher.setWatching(false);

    refresher.setWatching(true);
    expect(frames).toHaveLength(2);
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

    refresher.setWatching(true);
    await vi.waitFor(() => expect(refresher.lastSnapshot).toBeNull());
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

    refresher.setWatching(true);
    await vi.waitFor(() => expect(refresher.lastSnapshot).toBeNull());
    await new Promise((r) => setTimeout(r, 10));
    broken = false;
    await refresher.tick();
    expect(frames).toHaveLength(1);
    refresher.stop();
  });
});
