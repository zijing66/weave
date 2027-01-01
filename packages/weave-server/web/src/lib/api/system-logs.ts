import { apiFetch } from './client';

export type SystemLogLevel = 'info' | 'warn' | 'error' | 'critical';
export type SystemLogCategory =
  | 'memory'
  | 'session'
  | 'host'
  | 'daemon'
  | 'delivery'
  | 'orchestration'
  | 'extension'
  | 'terminal'
  | 'preview'
  | 'backup'
  | 'notify'
  | 'storage'
  | 'security'
  | 'launch';
export type SystemLogWindow = '1h' | '6h' | '24h';

export interface SystemLogEntry {
  id: string;
  at: string;
  level: SystemLogLevel;
  category: SystemLogCategory;
  code: string;
  title: string;
  detail?: string;
  count?: number;
  projectId?: number;
  sessionId?: string;
  sessionTitle?: string;
  meta?: Record<string, unknown>;
}

export interface SystemLogHourBucket {
  hour: string;
  total: number;
  byLevel: Record<SystemLogLevel, number>;
}

export interface SystemLogQueryResult {
  window: SystemLogWindow;
  from: string;
  to: string;
  totals: Record<SystemLogLevel, number>;
  buckets: SystemLogHourBucket[];
  events: SystemLogEntry[];
}

export function systemLogsApi() {
  return {
    listSystemLogs(window: SystemLogWindow = '1h'): Promise<SystemLogQueryResult> {
      return apiFetch(`/system-logs?window=${encodeURIComponent(window)}`);
    },
  };
}

/** SSE `system.log` 帧就地并进当前查询结果（同 id 合并更新，新事件进头部）。 */
export function applySystemLogFrame(
  data: SystemLogQueryResult,
  entry: SystemLogEntry,
): SystemLogQueryResult {
  const atMs = Date.parse(entry.at);
  if (!Number.isFinite(atMs) || atMs < Date.parse(data.from)) return data;
  const level = entry.level;
  const hour = `${entry.at.slice(0, 13)}:00:00.000Z`;
  const buckets = data.buckets.map((b) =>
    b.hour === hour
      ? {
          ...b,
          total: b.total + 1,
          byLevel: { ...b.byLevel, [level]: b.byLevel[level] + 1 },
        }
      : b,
  );
  if (!buckets.some((b) => b.hour === hour)) {
    buckets.push({
      hour,
      total: 1,
      byLevel: { info: 0, warn: 0, error: 0, critical: 0, [level]: 1 },
    });
    buckets.sort((a, b) => (a.hour < b.hour ? -1 : a.hour > b.hour ? 1 : 0));
  }
  const existing = data.events.findIndex((e) => e.id === entry.id);
  const events =
    existing >= 0
      ? data.events.map((e, i) => (i === existing ? { ...e, ...entry } : e))
      : [entry, ...data.events].slice(0, 200);
  return {
    ...data,
    totals: { ...data.totals, [level]: data.totals[level] + 1 },
    buckets,
    events,
  };
}
