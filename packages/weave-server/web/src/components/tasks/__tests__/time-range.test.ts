import { describe, expect, it } from 'vitest';
import { matchesTimeRange } from '../time-range';

const now = new Date(2027, 0, 10, 12, 0, 0).getTime();
const today0 = new Date(2027, 0, 10, 0, 0, 0).getTime();
const day = 86_400_000;

describe('matchesTimeRange', () => {
  it('coarse buckets use local midnight and rolling windows', () => {
    expect(matchesTimeRange(today0 + 1, 'today', { now, today0 })).toBe(true);
    expect(matchesTimeRange(today0 - 1, 'today', { now, today0 })).toBe(false);
    expect(matchesTimeRange(now - day + 1, '1d', { now, today0 })).toBe(true);
    expect(matchesTimeRange(now - day - 1, '1d', { now, today0 })).toBe(false);
    expect(matchesTimeRange(now - 7 * day, '7d', { now, today0 })).toBe(true);
    expect(matchesTimeRange(now - 7 * day - 1, '7d', { now, today0 })).toBe(false);
    expect(matchesTimeRange(now - 31 * day, 'over30', { now, today0 })).toBe(true);
    expect(matchesTimeRange(now - 31 * day, '30d', { now, today0 })).toBe(false);
    expect(matchesTimeRange(Number.NaN, 'all', { now, today0 })).toBe(true);
  });

  it('custom range bounds are inclusive by date', () => {
    expect(
      matchesTimeRange(new Date(2027, 0, 5, 0, 0, 0).getTime(), 'custom', {
        fromDate: '2027-01-05',
        toDate: '2027-01-05',
      }),
    ).toBe(true);
    expect(
      matchesTimeRange(new Date(2027, 0, 4, 23, 59, 59).getTime(), 'custom', {
        fromDate: '2027-01-05',
      }),
    ).toBe(false);
  });
});
