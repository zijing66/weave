import { afterEach, describe, expect, it, vi } from 'vitest';
import { api, type HookEventRow } from '@/lib/api';
import { CATCHUP_PAGE, fetchEventsAfter, fetchEventsAfterWindow, fetchLiveBefore, fetchLiveBeforeWindow } from '../conv-thread-queries';

function row(id: number): HookEventRow {
  return {
    id,
    projectId: 1,
    source: 'claude',
    eventType: 'Stop',
    sessionId: 's',
    payload: '{}',
    createdAt: new Date(id * 1000).toISOString(),
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('fetchEventsAfter（增量游标之后全部事件）', () => {
  it('水位线之后超过一页（>20 条）时向前翻页补齐，不漏不重', async () => {
    const all = Array.from({ length: 1200 }, (_, i) => row(i + 1));
    const spy = vi
      .spyOn(api, 'listSessionHooks')
      .mockImplementation(async (_projectId, _sessionId, limit = 300, beforeId, _types, afterId) => {
        const filtered = all.filter(
          (e) => (beforeId === undefined || e.id < beforeId) && (afterId === undefined || e.id > afterId),
        );
        return filtered.slice(Math.max(0, filtered.length - limit));
      });
    const out = await fetchEventsAfter(1, 's', ['Stop'], 10);
    expect(out.map((e) => e.id)).toEqual(all.slice(10).map((e) => e.id));
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('beforeId 限定上界，返回区间内全部事件', async () => {
    const all = Array.from({ length: 30 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId, _types, afterId) => {
        const filtered = all.filter(
          (e) => (beforeId === undefined || e.id < beforeId) && (afterId === undefined || e.id > afterId),
        );
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const out = await fetchEventsAfter(1, 's', ['Stop'], 5, 21);
    expect(out.map((e) => e.id)).toEqual(all.slice(5, 20).map((e) => e.id));
  });

  it('单页内事件按升序返回', async () => {
    const all = Array.from({ length: 5 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockResolvedValue(all);
    const out = await fetchEventsAfter(1, 's', ['Stop'], 0);
    expect(out.map((e) => e.id)).toEqual([1, 2, 3, 4, 5]);
    expect(CATCHUP_PAGE).toBe(500);
  });
});

describe('fetchLiveBefore（按时刻往前补齐 live 事件）', () => {
  it('从最新页往前翻到 minAt 时刻，不漏不重', async () => {
    const all = Array.from({ length: 1200 }, (_, i) => row(i + 1));
    const spy = vi
      .spyOn(api, 'listSessionHooks')
      .mockImplementation(async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      });
    const minAtMs = Date.parse(row(100).createdAt);
    const out = await fetchLiveBefore(1, 's', undefined, minAtMs);
    expect(out.map((e) => e.id)).toEqual(all.slice(99).map((e) => e.id));
    expect(spy.mock.calls.length).toBeGreaterThanOrEqual(3);
  });

  it('beforeId 限定上界，只收 minAt 之后的事件', async () => {
    const all = Array.from({ length: 30 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const out = await fetchLiveBefore(1, 's', 21, Date.parse(row(10).createdAt));
    expect(out.map((e) => e.id)).toEqual(all.slice(9, 20).map((e) => e.id));
  });

  it('maxRows 封顶返回最新那批（长会话不做无界历史回灌）', async () => {
    const all = Array.from({ length: 50 }, (_, i) => row(i + 1));
    const spy = vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const out = await fetchLiveBefore(1, 's', undefined, 0, undefined, 10);
    expect(out.map((e) => e.id)).toEqual(all.slice(-10).map((e) => e.id));
    expect(spy.mock.calls[0]?.[2]).toBe(10);
  });

  it('截断时 complete=false，避免把被裁掉的区间误标为已覆盖', async () => {
    const all = Array.from({ length: 50 }, (_, i) => row(i + 1));
    vi.spyOn(api, 'listSessionHooks').mockImplementation(
      async (_projectId, _sessionId, limit = 300, beforeId) => {
        const filtered = all.filter((e) => beforeId === undefined || e.id < beforeId);
        return filtered.slice(Math.max(0, filtered.length - limit));
      },
    );
    const truncated = await fetchLiveBeforeWindow(1, 's', undefined, 0, undefined, 10);
    expect(truncated.events.map((e) => e.id)).toEqual(all.slice(-10).map((e) => e.id));
    expect(truncated.complete).toBe(false);
    const full = await fetchLiveBeforeWindow(1, 's', undefined, 0, undefined, 60);
    expect(full.events).toHaveLength(50);
    expect(full.complete).toBe(true);

    const afterTruncated = await fetchEventsAfterWindow(
      1,
      's',
      ['Stop'],
      0,
      undefined,
      undefined,
      10,
    );
    expect(afterTruncated.events.map((e) => e.id)).toEqual(all.slice(-10).map((e) => e.id));
    expect(afterTruncated.complete).toBe(false);
    const afterFull = await fetchEventsAfterWindow(
      1,
      's',
      ['Stop'],
      0,
      undefined,
      undefined,
      60,
    );
    expect(afterFull.events).toHaveLength(50);
    expect(afterFull.complete).toBe(true);
  });
});

