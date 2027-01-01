import { appendFile, mkdir, readdir, unlink } from 'node:fs/promises';
import { mkdirSync, readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import type { HookEventBus } from '../hooks/bus.js';

export const SYSTEM_LOG_LEVELS = ['info', 'warn', 'error', 'critical'] as const;
export type SystemLogLevel = (typeof SYSTEM_LOG_LEVELS)[number];

export const SYSTEM_LOG_CATEGORIES = [
  'memory',
  'session',
  'host',
  'daemon',
  'delivery',
  'orchestration',
  'extension',
  'terminal',
  'preview',
  'backup',
  'notify',
  'storage',
  'security',
  'launch',
] as const;
export type SystemLogCategory = (typeof SYSTEM_LOG_CATEGORIES)[number];

export type SystemLogWindow = '1h' | '6h' | '24h';
export const SYSTEM_LOG_WINDOWS: readonly SystemLogWindow[] = ['1h', '6h', '24h'];
const WINDOW_MS: Record<SystemLogWindow, number> = {
  '1h': 3_600_000,
  '6h': 6 * 3_600_000,
  '24h': 24 * 3_600_000,
};
const HOUR_MS = 3_600_000;
const RETENTION_MS = 24 * HOUR_MS;
const MAX_ENTRIES = 500;
const MAX_QUERY_EVENTS = 200;
const COALESCE_MS = 60_000;

export function isSystemLogWindow(value: unknown): value is SystemLogWindow {
  return value === '1h' || value === '6h' || value === '24h';
}

export interface SystemLogInput {
  level: SystemLogLevel;
  category: SystemLogCategory;
  code: string;
  title: string;
  detail?: string;
  projectId?: number;
  sessionId?: string;
  sessionTitle?: string;
  meta?: Record<string, unknown>;
  at?: string;
}

export interface SystemLogEntry extends SystemLogInput {
  id: string;
  at: string;
  count: number;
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

function emptyLevelCounts(): Record<SystemLogLevel, number> {
  return { info: 0, warn: 0, error: 0, critical: 0 };
}

function hourStartOf(ms: number): number {
  return Math.floor(ms / HOUR_MS) * HOUR_MS;
}

function hourKey(ms: number): string {
  return new Date(hourStartOf(ms)).toISOString();
}

function fileHourOf(name: string): number | null {
  const m = name.match(/^system-(\d{4})-(\d{2})-(\d{2})T(\d{2})\.jsonl$/);
  if (!m) return null;
  return Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]), Number(m[4]));
}

export interface SystemLogStoreOptions {
  /** 小时 JSONL 缓存目录；缺省不落盘（测试/无缓存场景）。 */
  dir?: string | null;
  bus?: Pick<HookEventBus, 'emit'> | null;
  now?: () => number;
  maxEntries?: number;
}

/**
 * 系统关键日志（资源不足杀会话、实例异常退出、Host 断连等）：
 * 仅保留 24h，内存里按小时聚合计数 + 最近 N 条明细；SSE 走既有 hookBus
 * 的 `system.log` 帧；同 code+对象 60s 内合并成一条带 ×N。
 */
export class SystemLogStore {
  private readonly dir: string | null;
  private readonly bus: Pick<HookEventBus, 'emit'> | null;
  private readonly now: () => number;
  private readonly maxEntries: number;
  private readonly entries: SystemLogEntry[] = [];
  private readonly coalesce = new Map<string, SystemLogEntry>();
  private readonly buckets = new Map<string, Record<SystemLogLevel, number>>();
  private seq = 0;
  private persistQueue: Promise<void> = Promise.resolve();
  private lastPurgeHour = -1;

  constructor(opts: SystemLogStoreOptions = {}) {
    this.dir = opts.dir ?? null;
    this.bus = opts.bus ?? null;
    this.now = opts.now ?? (() => Date.now());
    this.maxEntries = opts.maxEntries ?? MAX_ENTRIES;
    if (this.dir) this.loadSync();
    this.prune(this.now());
  }

  emit(input: SystemLogInput): SystemLogEntry {
    const now = this.now();
    const at = input.at ?? new Date(now).toISOString();
    this.prune(now);
    const subject = input.sessionId ?? (input.projectId != null ? `project:${input.projectId}` : '');
    const coalesceKey = `${input.code}|${subject}`;
    const prev = this.coalesce.get(coalesceKey);
    let entry: SystemLogEntry;
    if (prev && now - Date.parse(prev.at) <= COALESCE_MS) {
      entry = {
        ...prev,
        ...input,
        at,
        count: prev.count + 1,
      };
      // 合并后按最新一次活动排到队尾：entries 恒为「最近活动在前」的倒序源
      const idx = this.entries.indexOf(prev);
      if (idx >= 0) this.entries.splice(idx, 1);
      this.entries.push(entry);
      this.coalesce.set(coalesceKey, entry);
    } else {
      this.seq += 1;
      entry = {
        ...input,
        id: `${now.toString(36)}-${this.seq.toString(36)}`,
        at,
        count: 1,
      };
      this.entries.push(entry);
      if (this.entries.length > this.maxEntries) {
        const dropped = this.entries.splice(0, this.entries.length - this.maxEntries);
        for (const d of dropped) {
          const key = `${d.code}|${d.sessionId ?? (d.projectId != null ? `project:${d.projectId}` : '')}`;
          if (this.coalesce.get(key)?.id === d.id) this.coalesce.delete(key);
        }
      }
      this.coalesce.set(coalesceKey, entry);
    }
    const hk = hourKey(now);
    const bucket = this.buckets.get(hk) ?? emptyLevelCounts();
    bucket[entry.level] += 1;
    this.buckets.set(hk, bucket);
    this.bus?.emit({ kind: 'system.log', at, entry });
    this.persist(entry);
    return entry;
  }

  query(window: SystemLogWindow): SystemLogQueryResult {
    const now = this.now();
    this.prune(now);
    const fromMs = now - WINDOW_MS[window];
    const from = new Date(fromMs).toISOString();
    const to = new Date(now).toISOString();
    const buckets: SystemLogHourBucket[] = [];
    const totals = emptyLevelCounts();
    const firstHour = hourStartOf(fromMs);
    const lastHour = hourStartOf(now);
    for (let h = firstHour; h <= lastHour; h += HOUR_MS) {
      if (h + HOUR_MS <= fromMs) continue;
      const counts = this.buckets.get(new Date(h).toISOString()) ?? emptyLevelCounts();
      const byLevel = { ...counts };
      const total = SYSTEM_LOG_LEVELS.reduce((sum, lv) => sum + byLevel[lv], 0);
      for (const lv of SYSTEM_LOG_LEVELS) totals[lv] += byLevel[lv];
      buckets.push({ hour: new Date(h).toISOString(), total, byLevel });
    }
    const events: SystemLogEntry[] = [];
    for (let i = this.entries.length - 1; i >= 0 && events.length < MAX_QUERY_EVENTS; i -= 1) {
      const entry = this.entries[i]!;
      if (Date.parse(entry.at) >= fromMs) events.push(entry);
    }
    return { window, from, to, totals, buckets, events };
  }

  private prune(now: number): void {
    const cutoff = now - RETENTION_MS;
    while (this.entries.length > 0 && Date.parse(this.entries[0]!.at) < cutoff) {
      const dropped = this.entries.shift()!;
      const key = `${dropped.code}|${dropped.sessionId ?? (dropped.projectId != null ? `project:${dropped.projectId}` : '')}`;
      if (this.coalesce.get(key)?.id === dropped.id) this.coalesce.delete(key);
    }
    for (const key of this.buckets.keys()) {
      if (Date.parse(key) + HOUR_MS < cutoff) this.buckets.delete(key);
    }
    if (this.dir) {
      const hour = hourStartOf(now);
      if (hour !== this.lastPurgeHour) {
        this.lastPurgeHour = hour;
        this.purgeFiles(now);
      }
    }
  }

  private loadSync(): void {
    if (!this.dir) return;
    try {
      mkdirSync(this.dir, { recursive: true });
      const now = this.now();
      const cutoff = now - RETENTION_MS;
      const names = readdirSync(this.dir)
        .filter((name) => {
          const h = fileHourOf(name);
          return h !== null && h + HOUR_MS >= cutoff;
        })
        .sort();
      const byId = new Map<string, SystemLogEntry>();
      for (const name of names) {
        let text: string;
        try {
          text = readFileSync(join(this.dir, name), 'utf8');
        } catch {
          continue;
        }
        for (const line of text.split(/\r?\n/)) {
          if (!line.trim()) continue;
          try {
            const entry = JSON.parse(line) as SystemLogEntry;
            if (typeof entry?.id === 'string' && typeof entry.at === 'string') {
              byId.set(entry.id, entry);
            }
          } catch {
            /* 半行/坏行跳过 */
          }
        }
      }
      const loaded = [...byId.values()]
        .filter((entry) => Date.parse(entry.at) >= cutoff)
        .sort((a, b) => (a.at < b.at ? -1 : a.at > b.at ? 1 : 0));
      for (const entry of loaded.slice(-this.maxEntries)) {
        this.entries.push(entry);
        const key = `${entry.code}|${entry.sessionId ?? (entry.projectId != null ? `project:${entry.projectId}` : '')}`;
        this.coalesce.set(key, entry);
        const bucket = this.buckets.get(hourKey(Date.parse(entry.at))) ?? emptyLevelCounts();
        bucket[entry.level] += entry.count ?? 1;
        this.buckets.set(hourKey(Date.parse(entry.at)), bucket);
      }
    } catch {
      /* 缓存目录不可用：纯内存运行 */
    }
  }

  private persist(entry: SystemLogEntry): void {
    if (!this.dir) return;
    const dir = this.dir;
    const name = `system-${new Date(Date.parse(entry.at)).toISOString().slice(0, 13)}.jsonl`;
    this.persistQueue = this.persistQueue
      .then(() => mkdir(dir, { recursive: true }))
      .then(() => appendFile(join(dir, name), `${JSON.stringify(entry)}\n`, 'utf8'))
      .catch(() => {});
  }

  private purgeFiles(now: number): void {
    if (!this.dir) return;
    const dir = this.dir;
    const cutoff = now - RETENTION_MS;
    this.persistQueue = this.persistQueue
      .then(async () => {
        const names = await readdir(dir).catch(() => [] as string[]);
        for (const name of names) {
          const h = fileHourOf(name);
          if (h === null || h + HOUR_MS >= cutoff) continue;
          await unlink(join(dir, name)).catch(() => {});
        }
      })
      .catch(() => {});
  }
}
