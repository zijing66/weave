import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../../db/db.js';
import {
  setDaemonSettingsDb,
  writeDaemonSettings,
  DEFAULT_SESSION_IDLE_DAYS,
} from '../../daemon/settings.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { HookDispatchRepository } from '../../repositories/hook-dispatches.js';
import { SessionSweeper, isArchivedSession } from '../session-sweeper.js';
import { PROMPTLESS_GRACE_MS, unboundRetentionOf } from '../../repositories/sessions.js';
import { CLAUDE_REG_GRACE_MS } from '@weavecode/harness';
import { HARNESS_SHELL_DISCARD_GRACE_MS } from '@weavecode/core';

/**
 * 会话自动移除回归：期限两档——没等到用户 prompt 的新会话 1 小时快过期（PROMPTLESS_GRACE_MS），
 * 收到过 prompt 的走 settings `sessions.idleDays` 闲置窗。两档都锚 lastSeenAt，
 * 行内倒计时读的就是这个期限。
 */

let db: DatabaseSync;
let sessions: SessionRepository;
let events: HookEventRepository;
let dispatches: HookDispatchRepository;
let projectId: number;

const IDLE_MS = DEFAULT_SESSION_IDLE_DAYS * 86_400_000;

beforeEach(() => {
  db = openDatabase(':memory:');
  setDaemonSettingsDb(openDatabase(':memory:'));
  projectId = new ProjectRepository(db).register({
    path: '/p',
    name: 'p',
    token: 't',
    source: 'init',
  }).id;
  sessions = new SessionRepository(db);
  events = new HookEventRepository(db);
  dispatches = new HookDispatchRepository(db);
});

afterEach(() => {
  setDaemonSettingsDb(null);
  db.close();
});

const seed = (sessionId: string, eventTypes: string[]): void => {
  sessions.touch(sessionId, projectId);
  for (const eventType of eventTypes) {
    events.insert({ projectId, source: 'claude', eventType, sessionId, payload: '{}' });
  }
};

/** 把会话行改成「最后一次活动在 msAgo 之前」（autoDeleteAt 锚定 last_seen_at）。 */
const age = (sessionId: string, msAgo: number): void => {
  db.prepare('UPDATE sessions SET last_seen_at = ? WHERE session_id = ?').run(
    new Date(Date.now() - msAgo).toISOString(),
    sessionId,
  );
};

describe('自动移除期限（listWithCounts 的 autoDeleteAt，两档）', () => {
  it('无 prompt 的新会话 1 小时快过期；收到过 prompt 的走闲置窗', () => {
    seed('g-single', ['SessionStart']);
    // 只等来一条闲置 Notification、从未提交 prompt——仍是快过期档
    seed('g-notify', ['SessionStart', 'Notification']);
    for (const id of ['g-single', 'g-notify']) {
      const row = sessions.listWithCounts().find((s) => s.sessionId === id)!;
      expect(Date.parse(row.autoDeleteAt!) - Date.parse(row.lastSeenAt)).toBe(PROMPTLESS_GRACE_MS);
    }
    seed('real-full', ['SessionStart', 'UserPromptSubmit', 'PostToolUse', 'Stop']);
    const prompted = sessions.listWithCounts().find((s) => s.sessionId === 'real-full')!;
    expect(Date.parse(prompted.autoDeleteAt!) - Date.parse(prompted.lastSeenAt)).toBe(IDLE_MS);
  });

  it('sessions.idleDays 可调：收到过 prompt 的期限随设置缩放（无 prompt 档不受影响）', async () => {
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
      sessions: { idleDays: 7 },
    });
    seed('t-week', ['SessionStart', 'UserPromptSubmit']);
    seed('t-ghost', ['SessionStart']);
    const row = sessions.listWithCounts().find((s) => s.sessionId === 't-week')!;
    expect(Date.parse(row.autoDeleteAt!) - Date.parse(row.lastSeenAt)).toBe(7 * 86_400_000);
    const ghost = sessions.listWithCounts().find((s) => s.sessionId === 't-ghost')!;
    expect(Date.parse(ghost.autoDeleteAt!) - Date.parse(ghost.lastSeenAt)).toBe(PROMPTLESS_GRACE_MS);
  });
});

describe('SessionSweeper.sweep', () => {
  it('清会话时一并删转录派生事实库 scope 并回收孤儿 scope', () => {
    seed('s-store', ['SessionStart']);
    age('s-store', PROMPTLESS_GRACE_MS + 60_000);
    const deleted: string[] = [];
    let valid: ReadonlySet<string> | null = null;
    let pruned = 0;
    new SessionSweeper({
      sessions,
      events,
      dispatches,
      transcriptStore: {
        deleteScope: (id) => deleted.push(id),
        pruneOrphans: (ids) => {
          valid = ids;
          return 0;
        },
        pruneExpired: () => {
          pruned += 1;
          return 0;
        },
      },
    }).sweep();
    expect(deleted).toContain('s-store');
    expect(valid).not.toBeNull();
    expect(valid!.has('s-store')).toBe(false);
    expect(pruned).toBe(1);
  });

  it('各自窗口内的不清；过窗即清（无 prompt 走 1 小时、长会话走闲置窗）；幂等', () => {
    seed('a-idle', ['SessionStart']);
    seed('b-idle', ['SessionStart', 'Notification']);
    seed('c-real', ['SessionStart', 'UserPromptSubmit']);

    // 都在各自窗内 → 一个都不清
    expect(new SessionSweeper({ sessions, events, dispatches }).sweep()).toBe(0);
    expect(sessions.getBySessionId('a-idle')).toBeDefined();

    // 无 prompt 的静默推过 1 小时 → 清；长会话 1 小时还远没到闲置窗 → 留下
    age('a-idle', PROMPTLESS_GRACE_MS + 60_000);
    age('b-idle', PROMPTLESS_GRACE_MS + 60_000);
    const hourLater = new SessionSweeper(
      { sessions, events, dispatches },
      () => Date.now() + 1_000,
    );
    expect(hourLater.sweep()).toBe(2);
    expect(sessions.getBySessionId('a-idle')).toBeUndefined();
    expect(events.listBySession('b-idle')).toHaveLength(0);
    expect(sessions.getBySessionId('c-real')).toBeDefined();

    // 长会话静默推过闲置窗 → 同样清
    age('c-real', IDLE_MS + 60_000);
    expect(hourLater.sweep()).toBe(1);
    expect(sessions.getBySessionId('c-real')).toBeUndefined();
    expect(hourLater.sweep()).toBe(0);
  });

  it('超级代理项目会话不自动回收：不过期删除、不收纳、不归档关 pane，autoDeleteAt 为 null', () => {
    const sa = new ProjectRepository(db).register({
      path: '/sa',
      name: 'sa',
      token: 't2',
      source: 'init',
      superagent: true,
    }).id;
    sessions.touch('sa-old', sa);
    events.insert({
      projectId: sa,
      source: 'claude',
      eventType: 'UserPromptSubmit',
      sessionId: 'sa-old',
      payload: '{}',
    });
    age('sa-old', IDLE_MS + 60_000);
    const row = sessions.listWithCounts().find((s) => s.sessionId === 'sa-old')!;
    expect(row.projectSuperagent).toBe(true);
    expect(row.autoDeleteAt).toBeNull();
    const closePane = vi.fn(async () => ({}));
    const sweeper = new SessionSweeper({
      sessions,
      events,
      dispatches,
      archiveCloser: { closePane },
      archiveDays: 5,
      livenessOf: () => new Map([['sa-old', true]]),
    });
    expect(sweeper.sweep()).toBe(0);
    expect(sessions.getBySessionId('sa-old')).toBeDefined();
    expect(closePane).not.toHaveBeenCalled();
    expect(
      isArchivedSession(row, {
        days: 5,
        now: Date.now(),
        pidAlive: true,
        pendingIds: new Set(),
        busyIds: new Set(),
      }),
    ).toBe(false);
  });

  it('带定时任务的会话不被过期清理删除，也不被归档自动关 pane', () => {
    seed('cron-expire', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('cron-expire', IDLE_MS + 60_000);
    seed('cron-archive', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('cron-archive', 6 * 86_400_000);
    const closePane = vi.fn(async () => ({}));
    const sweeper = new SessionSweeper({
      sessions,
      events,
      dispatches,
      isScheduled: (id) => id === 'cron-expire' || id === 'cron-archive',
      archiveCloser: { closePane },
      archiveDays: 5,
      livenessOf: () => new Map([['cron-archive', true]]),
    });
    expect(sweeper.sweep()).toBe(0);
    expect(sessions.getBySessionId('cron-expire')).toBeDefined();
    expect(sessions.getBySessionId('cron-archive')).toBeDefined();
    expect(closePane).not.toHaveBeenCalled();
  });

  it('异步定时任务判据（durable cron 文件面）同样保留会话，不清理不归档关闭', async () => {
    seed('durable-expire', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('durable-expire', IDLE_MS + 60_000);
    seed('durable-archive', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('durable-archive', 6 * 86_400_000);
    const closePane = vi.fn(async () => ({}));
    const sweeper = new SessionSweeper({
      sessions,
      events,
      dispatches,
      isScheduledAsync: async (row) =>
        row.sessionId === 'durable-expire' || row.sessionId === 'durable-archive',
      archiveCloser: { closePane },
      archiveDays: 5,
      livenessOf: () => new Map([['durable-archive', true]]),
    });
    expect(await sweeper.sweep()).toBe(0);
    expect(sessions.getBySessionId('durable-expire')).toBeDefined();
    expect(sessions.getBySessionId('durable-archive')).toBeDefined();
    expect(closePane).not.toHaveBeenCalled();
  });

  it('异步定时任务判据读失败时保留会话（fail-safe，避免误删）', async () => {
    seed('unreadable-expire', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('unreadable-expire', IDLE_MS + 60_000);
    const sweeper = new SessionSweeper({
      sessions,
      events,
      dispatches,
      isScheduledAsync: async () => {
        throw new Error('scheduled_tasks.json unreadable');
      },
    });
    expect(await sweeper.sweep()).toBe(0);
    expect(sessions.getBySessionId('unreadable-expire')).toBeDefined();
  });

  it('start() 启动即扫一轮（不等首个 5 分钟间隔——dev 重启周期常短于间隔）', () => {
    seed('a-boot', ['SessionStart', 'Notification']);
    age('a-boot', PROMPTLESS_GRACE_MS + 60_000);
    const sweeper = new SessionSweeper(
      { sessions, events, dispatches },
      () => Date.now() + 1_000,
    );
    clearInterval(sweeper.start());
    expect(sessions.getBySessionId('a-boot')).toBeUndefined();
  });

  it('清空循环之后挂空闲订阅补射（批 2：同 tick 释放刚清掉会话的 pending watch）', () => {
    const sweepTerminated = vi.fn(() => 0);
    const sweeper = new SessionSweeper({
      sessions,
      events,
      dispatches,
      watchEngine: { sweepTerminated },
    });
    expect(sweeper.sweep()).toBe(0);
    expect(sweepTerminated).toHaveBeenCalledTimes(1);
  });

  it('订阅补射之后再挂编排补射（同 tick 判死编排里等待的目标会话）', () => {
    const watchSweep = vi.fn(() => 0);
    const orchestrationSweep = vi.fn(() => 0);
    const sweeper = new SessionSweeper({
      sessions,
      events,
      dispatches,
      watchEngine: { sweepTerminated: watchSweep },
      orchestrationEngine: { sweepTerminated: orchestrationSweep },
    });
    expect(sweeper.sweep()).toBe(0);
    expect(watchSweep).toHaveBeenCalledTimes(1);
    expect(orchestrationSweep).toHaveBeenCalledTimes(1);
  });
});

/** claude 一句没说就退出：它那边连 id 带转录一起删，不留 SessionEnd——本清清扫器靠注册表查无登记认。 */
describe('宿主丢弃的空壳会话不等 1 小时保活期', () => {
  const sweepWith = (liveness: [string, boolean][]): number =>
    new SessionSweeper({ sessions, events, dispatches, livenessOf: () => new Map(liveness) }).sweep();

  it('查无登记且过了豁免窗 → 立刻清（离保活期还有 1 小时也清）', () => {
    seed('x-exited', ['SessionStart']);
    age('x-exited', CLAUDE_REG_GRACE_MS + 60_000);
    expect(sweepWith([])).toBe(1);
    expect(sessions.getBySessionId('x-exited')).toBeUndefined();
  });

  it('登记在册 / 豁免窗内 / 说过话 → 都留着', () => {
    seed('x-idle', ['SessionStart']);
    age('x-idle', CLAUDE_REG_GRACE_MS + 60_000);
    seed('x-fresh', ['SessionStart']);
    age('x-fresh', 30_000);
    seed('x-talked', ['SessionStart', 'UserPromptSubmit']);
    age('x-talked', CLAUDE_REG_GRACE_MS + 60_000);

    expect(sweepWith([['x-idle', true]])).toBe(0);
    for (const id of ['x-idle', 'x-fresh', 'x-talked']) {
      expect(sessions.getBySessionId(id)).toBeDefined();
    }
  });

  it('codex 同判据、窗更长：过窗且锁不在 → 清；锁 HELD / 仍在窗内 → 留着', () => {
    const seedCodex = (id: string, msAgo: number) => {
      sessions.touch(id, projectId);
      events.insert({ projectId, source: 'codex', eventType: 'SessionStart', sessionId: id, payload: '{}' });
      age(id, msAgo);
    };
    const codexGrace = HARNESS_SHELL_DISCARD_GRACE_MS.codex!;
    seedCodex('cx-gone', codexGrace + 60_000);
    seedCodex('cx-live', codexGrace + 60_000);
    seedCodex('cx-fresh', codexGrace - 60_000);

    // 存活图里 cx-live = true（thread 锁 HELD），cx-gone 查无此 id（锁已随会话消失）
    expect(sweepWith([['cx-live', true]])).toBe(1);
    expect(sessions.getBySessionId('cx-gone')).toBeUndefined();
    expect(sessions.getBySessionId('cx-live')).toBeDefined();
    expect(sessions.getBySessionId('cx-fresh')).toBeDefined();
  });
});

/** 收纳的自动关 pane（用户裁决 2026-11-17）：超收纳阈值且活着的会话关 pane 收尾——
 *  不删会话行，只是让宿主随 pane 退出。 */
describe('归档自动关 pane', () => {
  const sweepArchive = (
    liveness: [string, boolean][],
    archiveDays: number | (() => number),
  ): { closePane: ReturnType<typeof vi.fn> } => {
    const closePane = vi.fn(async () => ({}));
    new SessionSweeper({
      sessions,
      events,
      dispatches,
      livenessOf: () => new Map(liveness),
      archiveCloser: { closePane },
      archiveDays,
    }).sweep();
    return { closePane };
  };

  it('超阈值且活着 → 关 pane、会话行保留；阈值内 / 查无登记 → 不关', () => {
    seed('ar-old', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('ar-old', 6 * 86_400_000);
    seed('ar-new', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('ar-new', 2 * 86_400_000);
    seed('ar-dead', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('ar-dead', 6 * 86_400_000);

    const { closePane } = sweepArchive(
      [['ar-old', true], ['ar-new', true], ['ar-dead', false]],
      5,
    );
    // 异步关（allSettled），行不删
    expect(closePane).toHaveBeenCalledWith('ar-old');
    expect(closePane).not.toHaveBeenCalledWith('ar-new');
    expect(closePane).not.toHaveBeenCalledWith('ar-dead');
    expect(sessions.getBySessionId('ar-old')).toBeDefined();
  });

  it('阈值 0 / 未配 closer = 关闭收纳', () => {
    seed('ar-off', ['SessionStart', 'UserPromptSubmit', 'Stop']);
    age('ar-off', 30 * 86_400_000);
    const a = sweepArchive([['ar-off', true]], 0);
    expect(a.closePane).not.toHaveBeenCalled();
    const b = sweepArchive([], 5);
    expect(b.closePane).not.toHaveBeenCalled();
  });
});

/** 列表「已收纳」分区判据（`/sessions?archive=omit|only` 共用的唯一实现）：
 *  超阈值天数、回合没开、进程不在、无待答、无未收尾的派发——全满足才收纳。 */
describe('isArchivedSession（列表收纳分区）', () => {
  const NOW = Date.parse('2026-11-30T00:00:00.000Z');
  const row = (over: Partial<{ lastSeenAt: string; turnOpen: boolean }> = {}) => ({
    sessionId: 's1',
    lastSeenAt: new Date(NOW - 30 * 86_400_000).toISOString(),
    turnOpen: false,
    ...over,
  });
  const input = (over: Partial<Parameters<typeof isArchivedSession>[1]> = {}) => ({
    days: 5,
    now: NOW,
    pidAlive: false as boolean | null,
    pendingIds: new Set<string>(),
    busyIds: new Set<string>(),
    ...over,
  });

  it('超阈值且安静 → 收纳；阈值内 / 关闭收纳（days=0）→ 不收纳', () => {
    expect(isArchivedSession(row(), input())).toBe(true);
    expect(isArchivedSession(row(), input({ days: 0 }))).toBe(false);
    expect(
      isArchivedSession(row({ lastSeenAt: new Date(NOW - 2 * 86_400_000).toISOString() }), input()),
    ).toBe(false);
  });

  it('豁免：回合开着 / 进程在 / 有待答 / 派发未收尾 → 不收纳', () => {
    expect(isArchivedSession(row({ turnOpen: true }), input())).toBe(false);
    expect(isArchivedSession(row(), input({ pidAlive: true }))).toBe(false);
    expect(isArchivedSession(row(), input({ pendingIds: new Set(['s1']) }))).toBe(false);
    expect(isArchivedSession(row(), input({ busyIds: new Set(['s1']) }))).toBe(false);
  });
});

describe('unboundRetentionOf — 未建档实例充当会话卡的保留期', () => {
  const createdAt = '2026-12-15T03:10:54.316Z';
  const deadline = Date.parse(createdAt) + PROMPTLESS_GRACE_MS;

  it('与没等到 prompt 的新会话同一档窗，起点 = 实例建档时刻；到期那一拍翻转', () => {
    expect(unboundRetentionOf({ createdAt }, deadline - 1)).toEqual({
      autoDeleteAt: new Date(deadline).toISOString(),
      autoDeleteExpired: false,
    });
    expect(unboundRetentionOf({ createdAt }, deadline).autoDeleteExpired).toBe(true);
  });

  it('期限恰好是建档时刻加一个整窗（卡片显示的时刻就是它，多 1 毫秒就会把 1 小时显示成 2 小时）', () => {
    const { autoDeleteAt } = unboundRetentionOf({ createdAt }, Date.parse(createdAt));
    expect(Date.parse(autoDeleteAt) - Date.parse(createdAt)).toBe(PROMPTLESS_GRACE_MS);
  });
});

describe('lastMessageEventId — 最新一条助手侧对话消息的事件 id', () => {
  const push = (sessionId: string, eventType: string, raw: Record<string, unknown>): number => {
    sessions.touch(sessionId, projectId);
    return events.insert({
      projectId,
      source: 'claude',
      eventType,
      sessionId,
      payload: JSON.stringify({ raw }),
    });
  };
  const lastOf = (sessionId: string): number | null | undefined =>
    sessions.listWithCounts().find((s) => s.sessionId === sessionId)?.lastMessageEventId;

  it('只认助手侧消息：闭轮总结 / 压缩收尾；用户开轮气泡、工具事件、通知、task-notification、空正文不算', () => {
    push('m1', 'SessionStart', {});
    expect(lastOf('m1')).toBeNull();
    push('m1', 'UserPromptSubmit', { prompt: 'hello' });
    expect(lastOf('m1')).toBeNull();
    push('m1', 'PostToolUse', { tool_name: 'Bash' });
    push('m1', 'Notification', {});
    push('m1', 'UserPromptSubmit', { prompt: '<task-notification>done</task-notification>' });
    push('m1', 'UserPromptSubmit', { prompt: '' });
    push('m1', 'Stop', { last_assistant_message: '' });
    expect(lastOf('m1')).toBeNull();
    const stop = push('m1', 'Stop', { last_assistant_message: 'answer' });
    expect(lastOf('m1')).toBe(stop);
    const compact = push('m1', 'SessionStart', { source: 'compact' });
    expect(lastOf('m1')).toBe(compact);
    push('m1', 'UserPromptSubmit', { prompt: 'again' });
    expect(lastOf('m1')).toBe(compact);
    push('m1', 'SessionStart', { source: 'resume' });
    expect(lastOf('m1')).toBe(compact);
  });

  it('?ids= 增量补丁同口径', () => {
    push('m2', 'UserPromptSubmit', { prompt: 'hi' });
    expect(sessions.listWithCounts(undefined, ['m2'])[0]!.lastMessageEventId).toBeNull();
    const stop = push('m2', 'Stop', { last_assistant_message: 'ok' });
    const row = sessions.listWithCounts(undefined, ['m2'])[0]!;
    expect(row.lastMessageEventId).toBe(stop);
  });

  it('unreadCountsSince：按偏移之后数助手侧对话消息（用户开轮、task-notification、空正文不算）', () => {
    const a1 = push('u1', 'UserPromptSubmit', { prompt: 'hi' });
    const s1 = push('u1', 'Stop', { last_assistant_message: 'ok' });
    push('u1', 'PostToolUse', { tool_name: 'Bash' });
    push('u1', 'UserPromptSubmit', { prompt: '<task-notification>x</task-notification>' });
    push('u1', 'UserPromptSubmit', { prompt: '' });
    push('u1', 'UserPromptSubmit', { prompt: 'again' });
    push('u1', 'Stop', { last_assistant_message: 'ok2' });
    push('u1', 'SessionStart', { source: 'compact' });
    const c1 = push('u2', 'UserPromptSubmit', { prompt: 'yo' });
    expect(sessions.unreadCountsSince({ u1: a1 })).toEqual({ u1: 3 });
    expect(sessions.unreadCountsSince({ u1: s1 })).toEqual({ u1: 2 });
    expect(sessions.unreadCountsSince({ u1: a1, u2: c1 })).toEqual({ u1: 3, u2: 0 });
    expect(sessions.unreadCountsSince({})).toEqual({});
  });

  it('markRead：夹到最新对话消息（含用户开轮）、单调只增；lastReadEventId 随行下发；unreadCountsFor 按服务端已读位置计数', () => {
    const a1 = push('r1', 'UserPromptSubmit', { prompt: 'hi' });
    const s1 = push('r1', 'Stop', { last_assistant_message: 'ok' });
    const rowOf = () => sessions.listWithCounts(undefined, ['r1'])[0]!;
    expect(rowOf().lastReadEventId).toBeNull();
    // 缺省标到当前最新对话消息
    expect(sessions.markRead('r1')).toEqual({ lastReadEventId: s1, changed: true });
    expect(rowOf().lastReadEventId).toBe(s1);
    // 已到最新：再标不回退、不报变化
    expect(sessions.markRead('r1', a1)).toEqual({ lastReadEventId: s1, changed: false });
    // 用户开轮推进已读位置（最新对话消息 = 开轮事件）：未读仍为 0
    const a2 = push('r1', 'UserPromptSubmit', { prompt: 'again' });
    expect(sessions.markRead('r1')).toEqual({ lastReadEventId: a2, changed: true });
    expect(sessions.unreadCountsFor(['r1'])).toEqual({ r1: 0 });
    // 助手回复到达：未读 1 条；越界 id 被夹到最新消息
    const s2 = push('r1', 'Stop', { last_assistant_message: 'ok2' });
    expect(sessions.unreadCountsFor(['r1'])).toEqual({ r1: 1 });
    expect(sessions.markRead('r1', 999999)).toEqual({ lastReadEventId: s2, changed: true });
    expect(sessions.unreadCountsFor(['r1'])).toEqual({ r1: 0 });
    // 无对话消息的会话：markRead 不动
    push('r2', 'SessionStart', {});
    expect(sessions.markRead('r2')).toEqual({ lastReadEventId: null, changed: false });
  });
});
