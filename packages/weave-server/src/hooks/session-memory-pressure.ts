import os from 'node:os';
import { join } from 'node:path';
import { readJsonLedger, writeJsonLedger } from '../db/json-ledger.js';
import { dataRoots } from '../db/paths.js';
import {
  DEFAULT_MEMORY_PRESSURE_SETTINGS,
  type MemoryPressureSettings,
} from '../daemon/settings/schema.js';
import type { SessionRow } from '../repositories/session-rows.js';
import type { SystemLogInput } from '../daemon/system-log.js';

/**
 * 内存压力下的 LRU 会话回收：可用物理内存低于低水位时，按会话最近活跃时间
 * （sessions.last_seen_at，即 ingest 维护的最后事件时刻——与 idleDays / archiveDays
 * 同一「最近活动」口径）从最久未活跃的已开启会话开始关闭终端进程，释放会话进程树
 * 及其 MCP 子进程；会话行与对话保留，之后可照常 resume。
 *
 * 保护条件：超级代理项目会话（不自动回收）、回合开着（turnOpen）、有运行中的子 agent / 后台 shell / workflow、
 * 有待答问题、有运行中的派发、带定时任务（cron）的会话、Web 终端正被客户端附着、
 * 对话页正在查看（在场心跳）、以及 minIdleMs 内刚有活动的会话不淘汰。压力态带
 * 迟滞：低于 low 进入，高于 high 退出；每轮按 maxEvictPerRound 限流、批次间
 * cooldownMs 冷却。
 */

export interface MemorySample {
  freeBytes: number;
  totalBytes: number;
}

export function sampleSystemMemory(): MemorySample {
  const totalBytes = os.totalmem();
  const freeBytes = Math.min(os.freemem(), totalBytes);
  return { totalBytes, freeBytes };
}

export function freePercentOf(sample: MemorySample): number {
  return sample.totalBytes > 0 ? (sample.freeBytes / sample.totalBytes) * 100 : 100;
}

export interface EvictionCandidateContext {
  now: number;
  liveness: ReadonlyMap<string, boolean>;
  hasRunningActivity: (sessionId: string) => boolean;
  pendingIds: ReadonlySet<string>;
  runningDispatchIds: ReadonlySet<string>;
  cronCountOf: (sessionId: string) => number;
  hasAttachedTerminal?: (sessionId: string) => boolean;
  isActivelyViewed?: (sessionId: string) => boolean;
  minIdleMs: number;
}

function isActiveSession(
  sessionId: string,
  ctx: EvictionCandidateContext,
  turnOpen?: boolean | null,
): boolean {
  if (turnOpen === true) return true;
  if (ctx.hasRunningActivity(sessionId)) return true;
  if (ctx.pendingIds.has(sessionId)) return true;
  if (ctx.runningDispatchIds.has(sessionId)) return true;
  if (ctx.cronCountOf(sessionId) > 0) return true;
  if (ctx.hasAttachedTerminal?.(sessionId)) return true;
  if (ctx.isActivelyViewed?.(sessionId)) return true;
  return false;
}

/** 选出可淘汰的会话（最久未活跃在前）；所有保护条件都在这里判定。 */
export function memoryEvictionCandidatesOf(
  rows: readonly SessionRow[],
  ctx: EvictionCandidateContext,
): SessionRow[] {
  return rows
    .filter((row) => {
      if (row.projectSuperagent === true) return false;
      if (ctx.liveness.get(row.sessionId) !== true) return false;
      if (isActiveSession(row.sessionId, ctx, row.turnOpen)) return false;
      const seen = Date.parse(row.lastSeenAt);
      return Number.isFinite(seen) && ctx.now - seen >= ctx.minIdleMs;
    })
    .sort((a, b) => Date.parse(a.lastSeenAt) - Date.parse(b.lastSeenAt));
}

export interface MemoryEvictionRecord {
  at: string;
  sessionId: string;
  lastSeenAt: string;
  idleMs: number;
  freePercent: number;
  freeBytes: number;
  totalBytes: number;
  result: 'stopped' | 'failed';
  detail?: string;
}

interface MemoryPressureLedger {
  events: MemoryEvictionRecord[];
}

const LEDGER_MAX = 50;
export const MEMORY_EVICTION_LEDGER_MAX_AGE_MS = 7 * 86_400_000;

/** 回收记录清理：只留 7 天内、最多 50 条（写盘与启动时各清一次）。 */
export function pruneMemoryEvictionRecords(
  events: readonly MemoryEvictionRecord[],
  now: number,
): MemoryEvictionRecord[] {
  const cutoff = now - MEMORY_EVICTION_LEDGER_MAX_AGE_MS;
  const kept = events.filter((event) => {
    const at = Date.parse(event.at);
    return Number.isFinite(at) && at >= cutoff;
  });
  return kept.length > LEDGER_MAX ? kept.slice(kept.length - LEDGER_MAX) : kept;
}

export interface MemoryPressureEvictorDeps {
  settings: () => MemoryPressureSettings;
  listSessions: () => Promise<SessionRow[]> | SessionRow[];
  livenessOf: () => ReadonlyMap<string, boolean>;
  hasRunningActivity: (sessionId: string) => boolean;
  pendingIds: () => ReadonlySet<string>;
  runningDispatchIds: () => ReadonlySet<string>;
  cronCountOf: (sessionId: string) => number;
  hasAttachedTerminal?: (sessionId: string) => boolean;
  isActivelyViewed?: (sessionId: string) => boolean;
  turnOpenOf?: (sessionId: string) => boolean | null;
  /** 文件面定时任务（durable cron）等异步检查；命中即保护。 */
  hasScheduledTasks?: (row: SessionRow) => Promise<boolean> | boolean;
  stopSession: (sessionId: string) => Promise<{ ok: boolean; error?: string }>;
  sampleMemory?: () => MemorySample;
  now?: () => number;
  log?: (message: string) => void;
  /** 系统关键日志出口（内存压力/回收结果）；缺省不记。 */
  onSystemEvent?: (event: SystemLogInput) => void;
  /** 回收记录落盘路径；null = 不落盘（测试用）。缺省 cache 账面文件。 */
  ledgerPath?: string | null;
  onChange?: () => void;
}

function formatMb(bytes: number): number {
  return Math.round(bytes / 1024 / 1024);
}

const STOP_FAILURE_BASE_MS = 5 * 60_000;
const STOP_FAILURE_MAX_MS = 30 * 60_000;

export class MemoryPressureEvictor {
  private timer: NodeJS.Timeout | null = null;
  private pressure = false;
  private lastEvictAt = 0;
  private running = false;
  private stopped = false;
  private readonly evictedAt = new Map<string, number>();
  private readonly failedUntil = new Map<string, { attempts: number; until: number }>();

  constructor(private readonly deps: MemoryPressureEvictorDeps) {}

  get underPressure(): boolean {
    return this.pressure;
  }

  /** 跑一拍；返回本轮实际关闭的会话数（测试直接调用）。 */
  async tick(): Promise<number> {
    const settings = this.deps.settings();
    const now = this.deps.now?.() ?? Date.now();
    if (!settings.enabled) {
      this.pressure = false;
      return 0;
    }
    const sample = (this.deps.sampleMemory ?? sampleSystemMemory)();
    if (!Number.isFinite(sample.totalBytes) || sample.totalBytes <= 0) return 0;
    const freePercent = freePercentOf(sample);
    if (!this.pressure) {
      if (freePercent >= settings.lowAvailablePercent) return 0;
      this.pressure = true;
      this.log(
        `low memory: available ${freePercent.toFixed(1)}% (${formatMb(sample.freeBytes)}/${formatMb(sample.totalBytes)} MB) < ${settings.lowAvailablePercent}% — evicting idle sessions`,
      );
      this.deps.onSystemEvent?.({
        level: 'warn',
        category: 'memory',
        code: 'memory.low',
        title: `可用内存不足（${freePercent.toFixed(1)}%）`,
        detail: `可用 ${formatMb(sample.freeBytes)} MB / ${formatMb(sample.totalBytes)} MB，低于阈值 ${settings.lowAvailablePercent}%，开始回收空闲会话`,
        meta: {
          freePercent: Math.round(freePercent * 10) / 10,
          freeBytes: sample.freeBytes,
          totalBytes: sample.totalBytes,
          thresholdPercent: settings.lowAvailablePercent,
        },
      });
    } else if (freePercent >= settings.highAvailablePercent) {
      this.pressure = false;
      this.log(
        `memory recovered: available ${freePercent.toFixed(1)}% >= ${settings.highAvailablePercent}% — stop evicting`,
      );
      this.deps.onSystemEvent?.({
        level: 'info',
        category: 'memory',
        code: 'memory.recovered',
        title: `内存已恢复（${freePercent.toFixed(1)}%）`,
        detail: `可用 ${formatMb(sample.freeBytes)} MB / ${formatMb(sample.totalBytes)} MB，达到恢复阈值 ${settings.highAvailablePercent}%`,
        meta: {
          freePercent: Math.round(freePercent * 10) / 10,
          freeBytes: sample.freeBytes,
          totalBytes: sample.totalBytes,
          thresholdPercent: settings.highAvailablePercent,
        },
      });
      return 0;
    }
    if (this.lastEvictAt > 0 && now - this.lastEvictAt < settings.cooldownMs) return 0;

    const rows = await this.deps.listSessions();
    const liveness = this.deps.livenessOf();
    const candidates = memoryEvictionCandidatesOf(rows, {
      now,
      liveness,
      hasRunningActivity: this.deps.hasRunningActivity,
      pendingIds: this.deps.pendingIds(),
      runningDispatchIds: this.deps.runningDispatchIds(),
      cronCountOf: this.deps.cronCountOf,
      hasAttachedTerminal: this.deps.hasAttachedTerminal,
      isActivelyViewed: this.deps.isActivelyViewed,
      minIdleMs: settings.minIdleMs,
    }).filter((row) => {
      const last = this.evictedAt.get(row.sessionId);
      if (last !== undefined && now - last < settings.minIdleMs) return false;
      const failed = this.failedUntil.get(row.sessionId);
      return failed === undefined || now >= failed.until;
    });

    if (candidates.length === 0) {
      this.lastEvictAt = now;
      return 0;
    }

    const batch: SessionRow[] = [];
    for (const row of candidates) {
      if (batch.length >= settings.maxEvictPerRound) break;
      if (this.deps.hasScheduledTasks && (await this.deps.hasScheduledTasks(row))) continue;
      batch.push(row);
    }
    if (batch.length === 0) {
      this.lastEvictAt = now;
      return 0;
    }
    let evicted = 0;
    for (const row of batch) {
      const nowCtx: EvictionCandidateContext = {
        now,
        liveness: this.deps.livenessOf(),
        hasRunningActivity: this.deps.hasRunningActivity,
        pendingIds: this.deps.pendingIds(),
        runningDispatchIds: this.deps.runningDispatchIds(),
        cronCountOf: this.deps.cronCountOf,
        hasAttachedTerminal: this.deps.hasAttachedTerminal,
        isActivelyViewed: this.deps.isActivelyViewed,
        minIdleMs: settings.minIdleMs,
      };
      if (
        nowCtx.liveness.get(row.sessionId) !== true ||
        isActiveSession(row.sessionId, nowCtx, this.deps.turnOpenOf?.(row.sessionId))
      ) {
        continue;
      }
      let result: { ok: boolean; error?: string };
      try {
        result = await this.deps.stopSession(row.sessionId);
      } catch (err) {
        result = { ok: false, error: err instanceof Error ? err.message : String(err) };
      }
      const idleMs = now - Date.parse(row.lastSeenAt);
      const record: MemoryEvictionRecord = {
        at: new Date(now).toISOString(),
        sessionId: row.sessionId,
        lastSeenAt: row.lastSeenAt,
        idleMs,
        freePercent: Math.round(freePercent * 10) / 10,
        freeBytes: sample.freeBytes,
        totalBytes: sample.totalBytes,
        result: result.ok ? 'stopped' : 'failed',
        ...(result.error ? { detail: result.error } : {}),
      };
      this.record(record);
      const sessionLabel = row.title ? `「${row.title}」` : row.sessionId;
      if (result.ok) {
        evicted++;
        this.evictedAt.set(row.sessionId, now);
        this.failedUntil.delete(row.sessionId);
        this.log(
          `evicted ${row.sessionId} (idle ${Math.round(idleMs / 1000)}s, available ${freePercent.toFixed(1)}%)`,
        );
        this.deps.onSystemEvent?.({
          level: 'warn',
          category: 'memory',
          code: 'session.evicted',
          title: `内存不足，关闭空闲会话 ${sessionLabel}`,
          detail: `空闲 ${Math.round(idleMs / 1000)}s · 可用内存 ${freePercent.toFixed(1)}%（${formatMb(sample.freeBytes)} MB）`,
          sessionId: row.sessionId,
          ...(row.title ? { sessionTitle: row.title } : {}),
          ...(row.projectId != null ? { projectId: row.projectId } : {}),
          meta: { idleMs, freePercent: record.freePercent, freeBytes: sample.freeBytes, totalBytes: sample.totalBytes },
        });
      } else {
        const attempts = (this.failedUntil.get(row.sessionId)?.attempts ?? 0) + 1;
        const backoffMs = Math.min(
          STOP_FAILURE_MAX_MS,
          STOP_FAILURE_BASE_MS * 2 ** (attempts - 1),
        );
        this.failedUntil.set(row.sessionId, { attempts, until: now + backoffMs });
        this.log(
          `evict ${row.sessionId} failed: ${result.error ?? 'unknown error'} (idle ${Math.round(idleMs / 1000)}s, retry in ${Math.round(backoffMs / 1000)}s)`,
        );
        this.deps.onSystemEvent?.({
          level: 'error',
          category: 'memory',
          code: 'session.evict_failed',
          title: `内存压力回收会话失败 ${sessionLabel}`,
          detail: result.error ?? 'unknown error',
          sessionId: row.sessionId,
          ...(row.title ? { sessionTitle: row.title } : {}),
          ...(row.projectId != null ? { projectId: row.projectId } : {}),
          meta: { idleMs, freePercent: record.freePercent, retryMs: backoffMs },
        });
      }
    }
    this.lastEvictAt = now;
    if (evicted > 0) this.deps.onChange?.();
    return evicted;
  }

  start(initialDelayMs: number): void {
    if (this.timer || this.stopped) return;
    this.pruneLedger(Date.now());
    const loop = (): void => {
      if (this.stopped) return;
      if (this.running) return;
      this.running = true;
      void this.tick()
        .catch(() => 0)
        .finally(() => {
          this.running = false;
          if (this.stopped) return;
          const ms = Math.min(
            600_000,
            Math.max(5_000, this.deps.settings().intervalMs ?? DEFAULT_MEMORY_PRESSURE_SETTINGS.intervalMs),
          );
          this.timer = setTimeout(loop, ms);
          this.timer.unref();
        });
    };
    this.timer = setTimeout(loop, initialDelayMs);
    this.timer.unref();
  }

  stop(): void {
    this.stopped = true;
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
  }

  private log(message: string): void {
    if (this.deps.log) this.deps.log(message);
  }

  private ledgerFile(): string | null {
    if (this.deps.ledgerPath === null) return null;
    return this.deps.ledgerPath ?? join(dataRoots().cache, 'session-memory-pressure-ledger.json');
  }

  private pruneLedger(now: number): void {
    const path = this.ledgerFile();
    if (!path) return;
    const ledger = readJsonLedger<MemoryPressureLedger>(path);
    if (!ledger) return;
    const events = Array.isArray(ledger.events) ? ledger.events : [];
    const kept = pruneMemoryEvictionRecords(events, now);
    if (kept.length !== events.length) writeJsonLedger(path, { events: kept });
  }

  private record(entry: MemoryEvictionRecord): void {
    const path = this.ledgerFile();
    if (!path) return;
    const ledger = readJsonLedger<MemoryPressureLedger>(path) ?? { events: [] };
    const events = Array.isArray(ledger.events) ? ledger.events : [];
    events.push(entry);
    writeJsonLedger(path, {
      events: pruneMemoryEvictionRecords(events, Date.parse(entry.at)),
    });
  }
}

export const MEMORY_PRESSURE_INITIAL_DELAY_MS = 30_000;

export function startSessionMemoryPressureEvictor(
  deps: MemoryPressureEvictorDeps,
): MemoryPressureEvictor {
  const evictor = new MemoryPressureEvictor(deps);
  evictor.start(MEMORY_PRESSURE_INITIAL_DELAY_MS);
  return evictor;
}
