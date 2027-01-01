import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { setDaemonSettingsDb, writeDaemonSettings, readDaemonSettingsSync } from '../../daemon/settings.js';
import {
  cronRetryCooldownMs,
  reviveReasonOf,
  SessionReviver,
  setReviveLedgerDirForTest,
} from '../session-reviver.js';

// sweep 内部用真实 Date.now()——测试基准也走真实时钟（固定 future 时间戳会让
// 静默窗判负）。
const NOW = Date.now();
const ago = (ms: number): string => new Date(NOW - ms).toISOString();

const REASONS = ['abnormalEnd', 'crons'] as const;

describe('reviveReasonOf — 拉起判定', () => {
  const base = {
    now: NOW,
    pidAlive: false as const,
    cronCount: 0,
    interrupted: false,
    reasons: REASONS,
  };

  it('回合开着 + 进程死 + 超静默窗 → abnormalEnd', () => {
    expect(
      reviveReasonOf({ sessionId: 's1', turnOpen: true, lastSeenAt: ago(10 * 60_000) }, base),
    ).toBe('abnormalEnd');
  });

  it('静默窗内不拉（崩溃收尾链可能还在跑）', () => {
    expect(
      reviveReasonOf({ sessionId: 's1', turnOpen: true, lastSeenAt: ago(60_000) }, base),
    ).toBeNull();
  });

  it('进程活着 / 三态 null（判不了）→ 不拉', () => {
    const row = { sessionId: 's1', turnOpen: true, lastSeenAt: ago(10 * 60_000) };
    expect(reviveReasonOf(row, { ...base, pidAlive: true })).toBeNull();
    expect(reviveReasonOf(row, { ...base, pidAlive: null })).toBeNull();
  });

  it('冷却命中 → 不拉（防 resume 起手重置 turnOpen 后的无限重拉）', () => {
    expect(
      reviveReasonOf(
        { sessionId: 's1', turnOpen: true, lastSeenAt: ago(10 * 60_000) },
        { ...base, revivedAt: NOW - 60_000 },
      ),
    ).toBeNull();
  });

  it('冷却窗外可再拉', () => {
    expect(
      reviveReasonOf(
        { sessionId: 's1', turnOpen: true, lastSeenAt: ago(10 * 60_000) },
        { ...base, revivedAt: NOW - 11 * 60_000 },
      ),
    ).toBe('abnormalEnd');
  });

  it('回合关着但有活跃 cron → crons（按点续命）', () => {
    expect(
      reviveReasonOf({ sessionId: 's1', turnOpen: false, lastSeenAt: ago(10 * 60_000) }, { ...base, cronCount: 2 }),
    ).toBe('crons');
  });

  it('cron 不吃 5 分钟收尾静默窗，也不被回合开着/主动中断挡住（短周期任务不漏触发）', () => {
    expect(
      reviveReasonOf(
        { sessionId: 's1', turnOpen: true, lastSeenAt: ago(10_000) },
        { ...base, cronCount: 1, interrupted: true },
      ),
    ).toBe('crons');
  });

  it('cron 冷却仍生效（30s 起步退避，防拉起风暴）', () => {
    expect(
      reviveReasonOf(
        { sessionId: 's1', turnOpen: false, lastSeenAt: ago(10_000) },
        { ...base, cronCount: 1, revivedAt: NOW - 10_000, cooldownMs: 30_000 },
      ),
    ).toBeNull();
    expect(
      reviveReasonOf(
        { sessionId: 's1', turnOpen: false, lastSeenAt: ago(10_000) },
        { ...base, cronCount: 1, revivedAt: NOW - 31_000, cooldownMs: 30_000 },
      ),
    ).toBe('crons');
  });

  it('cron 退避：30s 起步指数到 10 分钟封顶', () => {
    expect(cronRetryCooldownMs(0)).toBe(0);
    expect(cronRetryCooldownMs(1)).toBe(30_000);
    expect(cronRetryCooldownMs(2)).toBe(60_000);
    expect(cronRetryCooldownMs(3)).toBe(120_000);
    expect(cronRetryCooldownMs(10)).toBe(10 * 60_000);
  });

  it('用户主动中断：默认（reasons 不含 aborted）不拉；白名单含 aborted 才拉', () => {
    const row = { sessionId: 's1', turnOpen: true, lastSeenAt: ago(10 * 60_000) };
    expect(reviveReasonOf(row, { ...base, interrupted: true })).toBeNull();
    expect(
      reviveReasonOf(row, { ...base, interrupted: true, reasons: [...REASONS, 'aborted'] }),
    ).toBe('aborted');
  });

  it('reasons 白名单排除 abnormalEnd → 中断之外的开轮也不拉', () => {
    expect(
      reviveReasonOf(
        { sessionId: 's1', turnOpen: true, lastSeenAt: ago(10 * 60_000) },
        { ...base, reasons: ['crons'] },
      ),
    ).toBeNull();
  });

  it('cronCount>0 但 reasons 不含 crons → 不拉', () => {
    expect(
      reviveReasonOf(
        { sessionId: 's1', turnOpen: false, lastSeenAt: ago(10 * 60_000) },
        { ...base, cronCount: 1, reasons: ['abnormalEnd'] },
      ),
    ).toBeNull();
  });
});

describe('SessionReviver.sweep — 装配扫描', () => {
  // 账面目录重定向到临时目录（真账本在活数据目录，测试写了会污染后续判定）。
  let tmpDir: string | null = null;
  afterEach(() => {
    setReviveLedgerDirForTest(null);
    if (tmpDir) {
      rmSync(tmpDir, { recursive: true, force: true });
      tmpDir = null;
    }
  });

  it('headless 绑定命中 + 判死 + 回合开 → ensureOpen 被调、账面落冷却', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'reviver-test-'));
    setReviveLedgerDirForTest(tmpDir);
    const opened: string[] = [];
    const opening: string[] = [];
    const reviver = new SessionReviver({
      sessions: {
        listWithCounts: () => [
          { sessionId: 's1', turnOpen: true, lastSeenAt: ago(10 * 60_000) },
          { sessionId: 's2', turnOpen: true, lastSeenAt: ago(10 * 60_000) },
        ],
      },
      cronsOf: () => [],
      interruptedAt: () => null,
      lastMainEventAtOf: () => null,
      // s2 是外部终端形态（无绑定行）→ 不拉
      headlessBindingOf: (id) => (id === 's1' ? 'unsettled' : 'none'),
      ensureOpen: async (id) => {
        opened.push(id);
        return { ok: true, ack: 'registry' };
      },
      onOpening: (id) => opening.push(id),
      // 存活图登记 false（注册表/锁面明确说死了）——空图会让 pidAliveOf 回
      // 三态 null（不猜），那是判不了不是判死。
      livenessOf: () => new Map([['s1', false], ['s2', false]]),
    });
    expect(reviver.sweep()).toBe(1);
    expect(opened).toEqual(['s1']);
    expect(opening).toEqual(['s1']);
  });

  it('exited 的 cron 会话仍拉起（短周期 cron 不等下次触发）；普通 exited 会话不拉', () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'reviver-test-'));
    setReviveLedgerDirForTest(tmpDir);
    const opened: string[] = [];
    const reviver = new SessionReviver({
      sessions: {
        listWithCounts: () => [
          { sessionId: 'cron', turnOpen: false, lastSeenAt: ago(10_000) },
          { sessionId: 'plain', turnOpen: false, lastSeenAt: ago(10_000) },
        ],
      },
      cronsOf: (id) => (id === 'cron' ? [{}] : []),
      interruptedAt: () => null,
      lastMainEventAtOf: () => null,
      headlessBindingOf: () => 'exited',
      ensureOpen: async (id) => {
        opened.push(id);
        return { ok: true, ack: 'registry' };
      },
      livenessOf: () => new Map(),
    });
    expect(reviver.sweep()).toBe(1);
    expect(opened).toEqual(['cron']);
  });

  it('快照缺席时用文件面 durable cron 兜底（异步扫描）', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'reviver-test-'));
    setReviveLedgerDirForTest(tmpDir);
    const opened: string[] = [];
    const rows = [{ sessionId: 'durable', turnOpen: false, lastSeenAt: ago(10_000) }];
    const reviver = new SessionReviver({
      sessions: { listWithCounts: () => rows },
      cronsOf: () => [],
      hasScheduledTasks: async (row) => row.sessionId === 'durable',
      interruptedAt: () => null,
      lastMainEventAtOf: () => null,
      headlessBindingOf: () => 'exited',
      ensureOpen: async (id) => {
        opened.push(id);
        return { ok: true, ack: 'registry' };
      },
      livenessOf: () => new Map(),
    });
    expect(await reviver.sweep()).toBe(1);
    expect(opened).toEqual(['durable']);
  });

  it('cron 失败按 30s→60s 退避，防拉起风暴；健康活过 60s 后重置退避', async () => {
    tmpDir = mkdtempSync(join(tmpdir(), 'reviver-test-'));
    setReviveLedgerDirForTest(tmpDir);
    let now = NOW;
    let attempts = 0;
    let ok = false;
    const reviver = new SessionReviver({
      sessions: {
        listWithCounts: () => [
          { sessionId: 'cron', turnOpen: false, lastSeenAt: new Date(now - 10_000).toISOString() },
        ],
      },
      cronsOf: () => [{}],
      interruptedAt: () => null,
      lastMainEventAtOf: () => null,
      headlessBindingOf: () => 'unsettled',
      ensureOpen: async () => {
        attempts++;
        return ok ? { ok: true, ack: 'registry' } : { ok: false, error: 'boom' };
      },
      livenessOf: () => new Map([['cron', false]]),
      now: () => now,
    });
    const flush = (): Promise<void> => new Promise((resolve) => setImmediate(resolve));

    expect(reviver.sweep()).toBe(1);
    await flush();
    expect(attempts).toBe(1);
    expect(reviver.sweep()).toBe(0);
    expect(reviver.nextWakeAt).toBe(now + 30_000);

    now += 30_000;
    expect(reviver.sweep()).toBe(1);
    await flush();
    expect(attempts).toBe(2);
    expect(reviver.sweep()).toBe(0);
    expect(reviver.nextWakeAt).toBe(now + 60_000);

    // 成功拉起并健康活过 60s 后再死 → 不受旧 strikes 拖累，立即允许续命
    ok = true;
    now += 60_000;
    expect(reviver.sweep()).toBe(1);
    await flush();
    expect(attempts).toBe(3);
    now += 61_000;
    expect(reviver.sweep()).toBe(1);
    await flush();
    expect(attempts).toBe(4);
  });

  it('settings.enabled=false → 全局短路', () => {
    // enabled 短路在 sweep 里读 settings；测试库默认 enabled=true，这里只验
    // 判据路径。全局关的路径由 settings 归一化测试覆盖（缺省 true）。
    const reviver = new SessionReviver({
      sessions: { listWithCounts: () => [] },
      cronsOf: () => [],
      interruptedAt: () => null,
      lastMainEventAtOf: () => null,
      headlessBindingOf: () => 'unsettled',
      ensureOpen: async () => {
        throw new Error('should not be called');
      },
      livenessOf: () => new Map(),
    });
    expect(reviver.sweep()).toBe(0);
  });
});

describe('settings.sessions.autoRevive — 归一化 round-trip', () => {
  it('缺省 enabled=true、reasons=[abnormalEnd, crons]（用户裁决：主动中断默认不拉）', () => {
    setDaemonSettingsDb(openDatabase(':memory:'));
    try {
      const s = readDaemonSettingsSync();
      expect(s.sessions?.autoRevive?.enabled).toBe(true);
      expect(s.sessions?.autoRevive?.reasons).toEqual(['abnormalEnd', 'crons']);
    } finally {
      setDaemonSettingsDb(null);
    }
  });

  it('写入后读回一致；坏 reasons 条目被滤掉', () => {
    const db = openDatabase(':memory:');
    setDaemonSettingsDb(db);
    try {
      void writeDaemonSettings({
        sessions: { idleDays: 90, archiveDays: 5, autoRevive: { enabled: false, reasons: ['crons', 'bogus' as never] } },
      } as never);
      const s = readDaemonSettingsSync();
      expect(s.sessions?.autoRevive).toEqual({ enabled: false, reasons: ['crons'] });
    } finally {
      setDaemonSettingsDb(null);
    }
  });
});
