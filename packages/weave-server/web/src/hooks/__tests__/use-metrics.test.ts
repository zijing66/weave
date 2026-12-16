import { describe, expect, it } from 'vitest';
import { mergeSystemHistory, type SystemHistoryPoint } from '../use-metrics';

const NOW = Date.parse('2026-12-16T10:00:00Z');
const at = (minAgo: number): string =>
  new Date(NOW - minAgo * 60_000).toISOString().slice(0, 19);
const point = (minAgo: number): SystemHistoryPoint => ({
  at: at(minAgo),
  cpuPercent: 1,
  memUsedBytes: 1,
  memTotalBytes: 2,
  diskUsedBytes: 1,
  diskTotalBytes: 2,
});

describe('mergeSystemHistory（增量帧只有近 1h，累计账保 24h）', () => {
  it('增量并入已有账，不丢更早的点', () => {
    const prev = [point(120), point(60)];
    const merged = mergeSystemHistory(prev, [point(0)], NOW);
    expect(merged.map((p) => p.at)).toEqual([at(120), at(60), at(0)]);
  });

  it('同一 at 以新点为准', () => {
    const merged = mergeSystemHistory([point(10)], [{ ...point(10), cpuPercent: 9 }], NOW);
    expect(merged).toHaveLength(1);
    expect(merged[0]!.cpuPercent).toBe(9);
  });

  it('超过 24h 的旧点裁掉', () => {
    const merged = mergeSystemHistory([point(25 * 60), point(23 * 60)], [point(0)], NOW);
    expect(merged.map((p) => p.at)).toEqual([at(23 * 60), at(0)]);
  });

  it('结果按时间升序', () => {
    const merged = mergeSystemHistory([point(30), point(10)], [point(20), point(0)], NOW);
    expect(merged.map((p) => p.at)).toEqual([at(30), at(20), at(10), at(0)]);
  });
});
