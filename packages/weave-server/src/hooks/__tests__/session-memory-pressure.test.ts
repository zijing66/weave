import { describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_MEMORY_PRESSURE_SETTINGS,
  normalizeMemoryPressure,
} from '../../daemon/settings.js';
import type { SystemLogInput } from '../../daemon/system-log.js';
import type { SessionRow } from '../../repositories/session-rows.js';
import {
  MemoryPressureEvictor,
  memoryEvictionCandidatesOf,
  pruneMemoryEvictionRecords,
  type MemoryPressureEvictorDeps,
} from '../session-memory-pressure.js';

const now = Date.parse('2026-12-29T12:00:00Z');
const min = 60_000;

function session(sessionId: string, idleMin: number, partial: Partial<SessionRow> = {}): SessionRow {
  return {
    sessionId,
    projectId: 1,
    title: sessionId,
    pendingTitle: null,
    lastSeenAt: new Date(now - idleMin * min).toISOString(),
    createdAt: new Date(now - 1000 * min).toISOString(),
    notifyChannelIds: null,
    notifyTargets: null,
    ...partial,
  };
}

const ctx = (partial: Partial<Parameters<typeof memoryEvictionCandidatesOf>[1]> = {}) => ({
  now,
  liveness: new Map<string, boolean>([
    ['old', true],
    ['older', true],
    ['mid', true],
    ['busy', true],
    ['shell', true],
    ['pending', true],
    ['cron', true],
    ['recent', true],
    ['terminal', true],
    ['viewing', true],
    ['dead', false],
  ]),
  hasRunningActivity: (id: string) => id === 'shell',
  pendingIds: new Set(['pending']),
  runningDispatchIds: new Set<string>(),
  cronCountOf: (id: string) => (id === 'cron' ? 1 : 0),
  minIdleMs: 10 * min,
  ...partial,
});

describe('memoryEvictionCandidatesOf（LRU + 保护条件）', () => {
  it('超级代理项目会话不参与内存压力回收', () => {
    const rows = [
      session('old', 60),
      session('sa', 120, { projectSuperagent: true }),
    ];
    const c = ctx({ liveness: new Map([...ctx().liveness, ['sa', true]]) });
    expect(memoryEvictionCandidatesOf(rows, c).map((r) => r.sessionId)).toEqual(['old']);
  });

  it('只取有活进程、超空闲保护窗的会话，并按最近活跃时间最旧在前', () => {
    const rows = [
      session('mid', 20),
      session('old', 60),
      session('older', 120),
      session('recent', 5),
      session('dead', 300),
      session('busy', 300, { turnOpen: true }),
      session('shell', 300),
      session('pending', 300),
      session('cron', 300),
    ];
    expect(memoryEvictionCandidatesOf(rows, ctx()).map((r) => r.sessionId)).toEqual([
      'older',
      'old',
      'mid',
    ]);
  });

  it('卡在阻塞问答、运行中派发、cron 会话、刚操作过的都不淘汰', () => {
    const rows = [
      session('busy', 100, { turnOpen: true }),
      session('shell', 100),
      session('pending', 100),
      session('cron', 100),
      session('recent', 5),
      session('old', 100),
    ];
    const c = ctx({
      runningDispatchIds: new Set(['shell']),
      pendingIds: new Set(['pending']),
      cronCountOf: (id) => (id === 'cron' ? 2 : 0),
    });
    expect(memoryEvictionCandidatesOf(rows, c).map((r) => r.sessionId)).toEqual(['old']);
  });

  it('Web 终端被附着、对话页正在查看的活跃会话不淘汰', () => {
    const rows = [
      session('terminal', 100),
      session('viewing', 100),
      session('old', 100),
    ];
    const c = ctx({
      hasAttachedTerminal: (id) => id === 'terminal',
      isActivelyViewed: (id) => id === 'viewing',
    });
    expect(memoryEvictionCandidatesOf(rows, c).map((r) => r.sessionId)).toEqual(['old']);
  });
});

describe('MemoryPressureEvictor（压力态迟滞、冷却、只淘汰最旧）', () => {
  const makeDeps = (overrides: Partial<MemoryPressureEvictorDeps> = {}) => {
    let freePercent = 5;
    const stopped: string[] = [];
    const logs: string[] = [];
    const settings = {
      ...DEFAULT_MEMORY_PRESSURE_SETTINGS,
      lowAvailablePercent: 10,
      highAvailablePercent: 15,
      minIdleMs: 10 * min,
      cooldownMs: 60_000,
      maxEvictPerRound: 1,
    };
    let nowMs = now;
    const deps: MemoryPressureEvictorDeps = {
      settings: () => settings,
      listSessions: () => [
        session('older', 120),
        session('old', 60),
        session('mid', 20),
        session('busy', 300, { turnOpen: true }),
      ],
      livenessOf: () =>
        new Map([
          ['older', true],
          ['old', true],
          ['mid', true],
          ['busy', true],
        ]),
      hasRunningActivity: () => false,
      pendingIds: () => new Set(),
      runningDispatchIds: () => new Set(),
      cronCountOf: () => 0,
      stopSession: async (id) => {
        stopped.push(id);
        return { ok: true };
      },
      sampleMemory: () => ({
        totalBytes: 1000,
        freeBytes: (freePercent / 100) * 1000,
      }),
      now: () => nowMs,
      log: (m) => logs.push(m),
      ledgerPath: null,
      ...overrides,
    };
    return {
      deps,
      stopped,
      logs,
      setFree: (pct: number) => {
        freePercent = pct;
      },
      advance: (ms: number) => {
        nowMs += ms;
      },
    };
  };

  it('低于低水位时只淘汰最久未使用的一个；冷却期内不重复淘汰', async () => {
    const h = makeDeps();
    const evictor = new MemoryPressureEvictor(h.deps);
    expect(await evictor.tick()).toBe(1);
    expect(h.stopped).toEqual(['older']);
    expect(evictor.underPressure).toBe(true);

    // 冷却期内不再动
    expect(await evictor.tick()).toBe(0);
    expect(h.stopped).toEqual(['older']);

    // 冷却结束、仍处低水位：淘汰下一个最旧的（跳过 turnOpen 的 busy）
    h.advance(60_000);
    expect(await evictor.tick()).toBe(1);
    expect(h.stopped).toEqual(['older', 'old']);
  });

  it('可用内存回到高水位以上才退出压力态（迟滞）', async () => {
    const h = makeDeps();
    const evictor = new MemoryPressureEvictor(h.deps);
    await evictor.tick();
    expect(evictor.underPressure).toBe(true);

    // 12% 在 low 与 high 之间：仍保持压力态
    h.setFree(12);
    h.advance(60_000);
    await evictor.tick();
    expect(evictor.underPressure).toBe(true);
    expect(h.stopped).toEqual(['older', 'old']);

    // 15% 达到恢复水位：退出压力态，不淘汰
    h.setFree(15);
    h.advance(60_000);
    expect(await evictor.tick()).toBe(0);
    expect(evictor.underPressure).toBe(false);
  });

  it('压力进入 / 回收 / 回收失败 / 恢复各出一条系统事件', async () => {
    const events: SystemLogInput[] = [];
    const h = makeDeps({
      onSystemEvent: (e) => {
        events.push(e);
      },
    });
    const evictor = new MemoryPressureEvictor(h.deps);
    await evictor.tick();
    expect(events.map((e) => e.code)).toEqual(['memory.low', 'session.evicted']);
    expect(events[1]).toMatchObject({
      level: 'warn',
      category: 'memory',
      sessionId: 'older',
      sessionTitle: 'older',
      projectId: 1,
    });

    h.advance(60_000);
    h.deps.stopSession = async () => ({ ok: false, error: 'boom' });
    await evictor.tick();
    expect(events.at(-1)).toMatchObject({ code: 'session.evict_failed', level: 'error', detail: 'boom' });

    h.setFree(20);
    h.advance(60_000);
    await evictor.tick();
    expect(events.at(-1)).toMatchObject({ code: 'memory.recovered', level: 'info' });
  });

  it('关闭时不动作；低于低水位时只取排序最旧者（maxEvictPerRound=1）', async () => {
    const h = makeDeps({
      settings: () => ({ ...DEFAULT_MEMORY_PRESSURE_SETTINGS, enabled: false }),
    });
    const evictor = new MemoryPressureEvictor(h.deps);
    expect(await evictor.tick()).toBe(0);
    expect(h.stopped).toEqual([]);
  });

  it('stop 失败记录日志、按退避下轮重试且期间不标记已淘汰', async () => {
    let fail = true;
    const h = makeDeps({
      listSessions: () => [session('older', 120)],
      stopSession: async (id) => {
        h.stopped.push(id);
        return fail ? { ok: false, error: 'boom' } : { ok: true };
      },
    });
    const evictor = new MemoryPressureEvictor(h.deps);
    expect(await evictor.tick()).toBe(0);
    expect(h.logs.some((l) => l.includes('failed: boom'))).toBe(true);
    fail = false;
    h.advance(60_000);
    expect(await evictor.tick()).toBe(0);
    h.advance(4 * 60_000);
    expect(await evictor.tick()).toBe(1);
  });

  it('stop 失败退避期间让位给下一个候选', async () => {
    const h = makeDeps({
      stopSession: async (id) => {
        h.stopped.push(id);
        return id === 'older' ? { ok: false, error: 'boom' } : { ok: true };
      },
    });
    const evictor = new MemoryPressureEvictor(h.deps);
    expect(await evictor.tick()).toBe(0);
    expect(h.stopped).toEqual(['older']);
    h.advance(60_000);
    expect(await evictor.tick()).toBe(1);
    expect(h.stopped).toEqual(['older', 'old']);
  });

  it('选中后临杀前变活跃（正在查看 / 回合打开）则跳过不杀', async () => {
    let olderChecks = 0;
    const viewed = makeDeps({
      isActivelyViewed: (id) => {
        if (id !== 'older') return false;
        olderChecks += 1;
        return olderChecks > 1;
      },
    });
    expect(await new MemoryPressureEvictor(viewed.deps).tick()).toBe(0);
    expect(viewed.stopped).toEqual([]);
    expect(olderChecks).toBe(2);

    const busy = makeDeps({ turnOpenOf: (id) => id === 'older' });
    expect(await new MemoryPressureEvictor(busy.deps).tick()).toBe(0);
    expect(busy.stopped).toEqual([]);
  });

  it('文件面 durable 定时任务（hasScheduledTasks）命中的会话跳过并继续取下一个', async () => {
    const h = makeDeps({
      hasScheduledTasks: async (row) => row.sessionId === 'older',
    });
    const evictor = new MemoryPressureEvictor(h.deps);
    expect(await evictor.tick()).toBe(1);
    expect(h.stopped).toEqual(['old']);
    h.advance(60_000);
    await evictor.tick();
    expect(h.stopped).toEqual(['old', 'mid']);
  });

  it('回收记录只留 7 天内、最多 50 条', () => {
    const base = now;
    const events = Array.from({ length: 60 }, (_, i) => ({
      at: new Date(base - (i === 59 ? 10 * 86_400_000 : i * min)).toISOString(),
      sessionId: `s${i}`,
      lastSeenAt: new Date(base).toISOString(),
      idleMs: 0,
      freePercent: 5,
      freeBytes: 1,
      totalBytes: 2,
      result: 'stopped' as const,
    }));
    const kept = pruneMemoryEvictionRecords(events, base);
    expect(kept).toHaveLength(50);
    expect(kept.some((e) => e.sessionId === 's59')).toBe(false);
    expect(kept.every((e) => base - Date.parse(e.at) <= 7 * 86_400_000)).toBe(true);
  });

  it('采样值与阈值按配置归一（低水位不得高于恢复水位）', () => {
    const s = normalizeMemoryPressure({
      enabled: false,
      intervalMs: 1,
      lowAvailablePercent: 30,
      highAvailablePercent: 20,
      minIdleMs: -1,
      maxEvictPerRound: 0,
      cooldownMs: 9_999_999,
    });
    expect(s.enabled).toBe(false);
    expect(s.intervalMs).toBe(5_000);
    expect(s.lowAvailablePercent).toBe(30);
    expect(s.highAvailablePercent).toBe(31);
    expect(s.minIdleMs).toBe(0);
    expect(s.maxEvictPerRound).toBe(1);
    expect(s.cooldownMs).toBe(3_600_000);
  });
});
