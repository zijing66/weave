import type { MessageKey } from '@/i18n/dict';

export type CoarseRangeKey = 'all' | 'today' | '1d' | '3d' | '7d' | '30d' | 'over30';
export type RangeKey = CoarseRangeKey | 'custom';

export const COARSE_RANGE_KEYS: readonly CoarseRangeKey[] = [
  'all',
  'today',
  '1d',
  '3d',
  '7d',
  '30d',
  'over30',
];

export const RANGE_KEYS: readonly RangeKey[] = [...COARSE_RANGE_KEYS, 'custom'];

export const RANGE_LABEL: Record<RangeKey, MessageKey> = {
  all: 'tasks.rangeAll',
  today: 'tasks.rangeToday',
  '1d': 'tasks.range1d',
  '3d': 'tasks.range3d',
  '7d': 'tasks.range7d',
  '30d': 'tasks.range30d',
  over30: 'tasks.rangeOver30',
  custom: 'tasks.rangeCustom',
};

export function matchesTimeRange(
  ts: number,
  range: RangeKey,
  opts: { now?: number; today0?: number; fromDate?: string; toDate?: string } = {},
): boolean {
  const now = opts.now ?? Date.now();
  const today0 = opts.today0 ?? (() => {
    const d = new Date(now);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  })();
  switch (range) {
    case 'today':
      return ts >= today0;
    case '1d':
      return ts >= now - 86_400_000;
    case '3d':
      return ts >= now - 3 * 86_400_000;
    case '7d':
      return ts >= now - 7 * 86_400_000;
    case '30d':
      return ts >= now - 30 * 86_400_000;
    case 'over30':
      return ts < now - 30 * 86_400_000;
    case 'custom': {
      if (opts.fromDate) {
        const from = Date.parse(`${opts.fromDate}T00:00:00`);
        if (Number.isFinite(from) && ts < from) return false;
      }
      if (opts.toDate) {
        const to = Date.parse(`${opts.toDate}T23:59:59.999`);
        if (Number.isFinite(to) && ts > to) return false;
      }
      return true;
    }
    default:
      return true;
  }
}
