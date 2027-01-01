import { mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SystemLogStore, type SystemLogInput } from '../system-log.js';

const HOUR = 3_600_000;
const T0 = Date.UTC(2027, 0, 1, 12, 30, 0);

const input = (over: Partial<SystemLogInput> = {}): SystemLogInput => ({
  level: 'warn',
  category: 'memory',
  code: 'session.evicted',
  title: 'evicted',
  sessionId: 's1',
  ...over,
});

describe('SystemLogStore', () => {
  let dir: string;
  let now: number;
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), 'system-log-'));
    now = T0;
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('同 code + 对象 60s 内合并成 ×N；不同对象各自一条', () => {
    const store = new SystemLogStore({ dir: null, now: () => now });
    store.emit(input());
    now += 10_000;
    store.emit(input());
    now += 10_000;
    store.emit(input({ sessionId: 's2' }));
    const events = store.query('1h').events;
    expect(events.map((e) => [e.sessionId, e.count])).toEqual([['s2', 1], ['s1', 2]]);
  });

  it('过 60s 再来不再合并；按小时分桶、按级别计数', () => {
    const store = new SystemLogStore({ dir: null, now: () => now });
    store.emit(input());
    now = Date.UTC(2027, 0, 1, 13, 1, 0);
    store.emit(input());
    store.emit(input({ level: 'error', code: 'x', sessionId: undefined }));
    const r = store.query('1h');
    expect(r.events.map((e) => [e.code, e.count])).toEqual([['x', 1], ['session.evicted', 1], ['session.evicted', 1]]);
    expect(r.totals).toEqual({ info: 0, warn: 2, error: 1, critical: 0 });
    expect(r.buckets.map((b) => [b.hour, b.total])).toEqual([
      ['2027-01-01T12:00:00.000Z', 1],
      ['2027-01-01T13:00:00.000Z', 2],
    ]);
    expect(r.buckets[1]!.byLevel).toEqual({ info: 0, warn: 1, error: 1, critical: 0 });
  });

  it('窗口外的条目与小时桶不进结果；超过 24h 清掉', () => {
    const store = new SystemLogStore({ dir: null, now: () => now });
    store.emit(input({ code: 'old' }));
    now += 2 * HOUR;
    store.emit(input({ code: 'new' }));
    expect(store.query('1h').events.map((e) => e.code)).toEqual(['new']);
    expect(store.query('6h').events).toHaveLength(2);
    now += 23 * HOUR;
    expect(store.query('24h').events.map((e) => e.code)).toEqual(['new']);
  });

  it('明细条数封顶（最老的先出）', () => {
    const store = new SystemLogStore({ dir: null, now: () => now, maxEntries: 3 });
    for (let i = 0; i < 5; i += 1) store.emit(input({ code: `c${i}` }));
    expect(store.query('1h').events.map((e) => e.code)).toEqual(['c4', 'c3', 'c2']);
  });

  it('落盘按小时 JSONL；重启按文件恢复明细与小时桶', async () => {
    const frames: string[] = [];
    const bus = { emit: (m: { kind: string; entry: { code: string } }) => frames.push(`${m.kind}:${m.entry.code}`) };
    const store = new SystemLogStore({ dir, bus, now: () => now });
    store.emit(input({ code: 'a' }));
    now += HOUR;
    store.emit(input({ code: 'b', level: 'error' }));
    await vi.waitFor(() => {
      expect(readdirSync(dir).sort()).toEqual(['system-2027-01-01T12.jsonl', 'system-2027-01-01T13.jsonl']);
    });
    expect(frames).toEqual(['system.log:a', 'system.log:b']);
    const restored = new SystemLogStore({ dir, now: () => now });
    const r = restored.query('24h');
    expect(r.events.map((e) => e.code).sort()).toEqual(['a', 'b']);
    expect(r.buckets.filter((b) => b.total > 0).map((b) => b.hour)).toEqual(['2027-01-01T12:00:00.000Z', '2027-01-01T13:00:00.000Z']);
  });

  it('启动时清掉超过 24h 的小时文件', async () => {
    writeFileSync(join(dir, 'system-2026-12-30T12.jsonl'), '');
    writeFileSync(join(dir, 'system-2026-12-31T12.jsonl'), `${JSON.stringify({ id: 'k', at: new Date(T0 - 2 * HOUR).toISOString(), level: 'info', category: 'daemon', code: 'k', title: 't', count: 1 })}\n`);
    writeFileSync(join(dir, 'notes.txt'), 'keep');
    const store = new SystemLogStore({ dir, now: () => now });
    await vi.waitFor(() => {
      expect(readdirSync(dir).sort()).toEqual(['notes.txt', 'system-2026-12-31T12.jsonl']);
    });
    expect(store.query('24h').events.map((e) => e.code)).toEqual(['k']);
  });

  it('半行 / 坏行跳过，不炸启动', () => {
    writeFileSync(join(dir, 'system-2027-01-01T12.jsonl'), '{"id":"ok","at":"2027-01-01T12:10:00.000Z","level":"info","category":"daemon","code":"ok","title":"t","count":1}\n{"id":"trun');
    const store = new SystemLogStore({ dir, now: () => now });
    expect(store.query('1h').events.map((e) => e.code)).toEqual(['ok']);
  });
});
