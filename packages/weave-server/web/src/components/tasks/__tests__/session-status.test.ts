import { describe, it, expect } from 'vitest';
import {
  canInterrupt,
  countSessionsByHarness,
  deriveSessionStatus,
  hasTurnSignal,
  isClosedSessionStatus,
  type SessionStatus,
  type StatusInput,
} from '../session-status';

const NOW = 1_700_000_000_000;
const base: StatusInput = {
  lastSeenAt: new Date(NOW - 3_600_000).toISOString(), // 1h 前
  hasRunningDispatch: false,
  now: NOW,
};
const ago = (ms: number): string => new Date(NOW - ms).toISOString();
const CLAUDE_COMPACTION = { start: 'PreCompact', end: 'SessionStart', endSource: 'compact' };
const NO_COMPACTION = { start: null, end: null, endSource: null };
const CLAUDE_LIFECYCLE = {
  open: 'UserPromptSubmit',
  turnStart: [],
  close: ['Stop', 'StopFailure'],
  closeFailed: ['StopFailure'],
  sessionMarkers: ['SessionStart', 'SessionEnd'],
  subagentStop: 'SubagentStop',
  questionTools: ['AskUserQuestion', 'ExitPlanMode'],
  sessionExit: 'SessionEnd',
};
const ORDER = ['claude', 'codex'] as const;

describe('deriveSessionStatus', () => {
  it('placeholder 恒判占位态（压过一切——启动实例条目无事实可判）', () => {
    expect(
      deriveSessionStatus({ ...base, placeholder: true, latestEventType: 'SessionEnd' }),
    ).toBe('placeholder');
    expect(deriveSessionStatus({ ...base, placeholder: true, overlay: 'running' })).toBe(
      'placeholder',
    );
  });

  it('overlay 最优先（SSE 帧已到、refetch 未回）', () => {
    expect(deriveSessionStatus({ ...base, overlay: 'running', hasRunningDispatch: false })).toBe(
      'running',
    );
    expect(deriveSessionStatus({ ...base, overlay: 'failed' })).toBe('failed');
    expect(
      deriveSessionStatus({ ...base, overlay: 'running', latestEventType: 'SessionEnd' }),
    ).toBe('running');
  });

  it('存在 running dispatch / 后台子 agent → running（即使很久没事件）', () => {
    expect(deriveSessionStatus({ ...base, hasRunningDispatch: true })).toBe('running');
    expect(deriveSessionStatus({ ...base, hasRunningSubagent: true })).toBe('running');
    // 子 agent 存活压过派发失败与静默
    expect(
      deriveSessionStatus({ ...base, hasRunningSubagent: true, latestDispatchFailed: true }),
    ).toBe('running');
  });

  it('最新 dispatch failed/timeout 且无 running → failed', () => {
    expect(deriveSessionStatus({ ...base, latestDispatchFailed: true })).toBe('failed');
    // running 压过 failed
    expect(
      deriveSessionStatus({ ...base, hasRunningDispatch: true, latestDispatchFailed: true }),
    ).toBe('running');
  });

  it('lastTurnFailed（服务端派生：失败收尾后无实质活动）→ failed；收尾后的 Notification 哑事件不顶掉（2026-12-13 实测）', () => {
    expect(deriveSessionStatus({ ...base, lastTurnFailed: true })).toBe('failed');
    // latestEventType 是哑事件但服务端派生仍 true——红框不闪失
    expect(
      deriveSessionStatus({ ...base, lastTurnFailed: true, latestEventType: 'Notification' }),
    ).toBe('failed');
    // 下一轮 UPS 到（服务端派生翻 false）→ 不再 failed
    expect(
      deriveSessionStatus({
        ...base,
        lastTurnFailed: false,
        latestEventType: 'UserPromptSubmit',
        turnOpen: true,
      }),
    ).not.toBe('failed');
  });

  it('最新事件 SessionEnd → closed，无条件（压过 turnOpen 与新鲜度）', () => {
    expect(deriveSessionStatus({ ...base, latestEventType: 'SessionEnd' })).toBe('closed');
    expect(
      deriveSessionStatus({ ...base, lastSeenAt: ago(1_000), latestEventType: 'SessionEnd' }),
    ).toBe('closed');
    expect(
      deriveSessionStatus({ ...base, lastSeenAt: ago(1_000), turnOpen: true, latestEventType: 'SessionEnd' }),
    ).toBe('closed');
    // failed 压过 closed（最新派发失败比旧 SessionEnd 更新）
    expect(
      deriveSessionStatus({ ...base, latestEventType: 'SessionEnd', latestDispatchFailed: true }),
    ).toBe('failed');
  });

  it('转录没了（transcriptGone）→ gone，压过 closed/turnOpen，判不动不猜', () => {
    expect(deriveSessionStatus({ ...base, transcriptGone: true })).toBe('gone');
    // 压过 SessionEnd：接不回来比「正常退出」更具体
    expect(
      deriveSessionStatus({ ...base, transcriptGone: true, latestEventType: 'SessionEnd' }),
    ).toBe('gone');
    expect(
      deriveSessionStatus({ ...base, transcriptGone: true, turnOpen: false }),
    ).toBe('gone');
    // 判不动（null/未跑过）不改判
    expect(deriveSessionStatus({ ...base, transcriptGone: false })).toBe('open');
    expect(deriveSessionStatus({ ...base })).toBe('open');
  });

  it('回合开着且未静默超 5min → running（长工具/长思考不丢状态）', () => {
    expect(deriveSessionStatus({ ...base, lastSeenAt: ago(120_000), turnOpen: true })).toBe('running');
    // 临界内侧：4min59s 仍是 running
    expect(deriveSessionStatus({ ...base, lastSeenAt: ago(299_000), turnOpen: true })).toBe('running');
  });

  it('回合开着但静默超 5min → open（异常退出不永久卡运行中）', () => {
    expect(deriveSessionStatus({ ...base, lastSeenAt: ago(301_000), turnOpen: true })).toBe('open');
  });

  it('回合已关（收到 Stop）→ open，无论刚停还是静默很久', () => {
    expect(deriveSessionStatus({ ...base, lastSeenAt: ago(1_000), turnOpen: false })).toBe('open');
    expect(deriveSessionStatus({ ...base, lastSeenAt: ago(600_000), turnOpen: false })).toBe('open');
  });

  it('后台 shell 正在跑 → running，压过回合静默超时与 turnOpen=false', () => {
    expect(
      deriveSessionStatus({ ...base, lastSeenAt: ago(301_000), turnOpen: true, hasRunningShell: true }),
    ).toBe('running');
    expect(
      deriveSessionStatus({ ...base, lastSeenAt: ago(3_600_000), turnOpen: false, hasRunningShell: true }),
    ).toBe('running');
    // 显式终态/中断仍优先
    expect(
      deriveSessionStatus({ ...base, latestEventType: 'SessionEnd', hasRunningShell: true }),
    ).toBe('closed');
    expect(deriveSessionStatus({ ...base, pidAlive: false, hasRunningShell: true })).toBe('terminated');
    expect(
      deriveSessionStatus({
        ...base,
        lastSeenAt: ago(60_000),
        turnOpen: true,
        interruptedAt: NOW - 30_000,
        hasRunningShell: true,
      }),
    ).toBe('interrupted');
  });

  it('回合开合未知（旧 daemon / 无 UPS）→ 30s 窗口内有活动算 running，否则 open', () => {
    expect(deriveSessionStatus({ ...base, lastSeenAt: ago(5_000) })).toBe('running');
    expect(deriveSessionStatus({ ...base, lastSeenAt: ago(31_000) })).toBe('open');
    expect(deriveSessionStatus({ ...base })).toBe('open');
  });

  it('无 SessionEnd 的旧会话一律 open（不按静默时长兜底）', () => {
    expect(
      deriveSessionStatus({ ...base, lastSeenAt: ago(30 * 86_400_000), turnOpen: false }),
    ).toBe('open');
  });

  it('最新事件时间比 lastSeen 新时以事件为准', () => {
    expect(
      deriveSessionStatus({ ...base, latestEventAt: ago(1_000), latestEventType: 'PostToolUse' }),
    ).toBe('running');
  });

  it('claude 注册表判死（无 SessionEnd）→ terminated', () => {
    expect(deriveSessionStatus({ ...base, pidAlive: false })).toBe('terminated');
    // 压过回合新鲜度——进程都死了就不是运行中
    expect(
      deriveSessionStatus({ ...base, pidAlive: false, lastSeenAt: ago(1_000), turnOpen: true }),
    ).toBe('terminated');
  });

  it('terminated 只认明确 false：SessionEnd 优先 closed；running/failed、未知不猜', () => {
    expect(
      deriveSessionStatus({ ...base, pidAlive: false, latestEventType: 'SessionEnd' }),
    ).toBe('closed');
    expect(
      deriveSessionStatus({ ...base, pidAlive: false, hasRunningDispatch: true }),
    ).toBe('running');
    expect(deriveSessionStatus({ ...base, pidAlive: false, latestDispatchFailed: true })).toBe(
      'failed',
    );
    // null/undefined = 查不到登记（codex/旧会话）→ 不判死
    expect(deriveSessionStatus({ ...base, pidAlive: null, turnOpen: false })).toBe('open');
    expect(deriveSessionStatus({ ...base, pidAlive: true, turnOpen: false })).toBe('open');
  });

  it('最新事件是压缩开始事件 → compacting（压过回合逻辑：压缩期间无事件）', () => {
    const compacting: StatusInput = {
      ...base,
      compaction: CLAUDE_COMPACTION,
      lastSeenAt: ago(60_000),
      latestEventType: 'PreCompact',
      turnOpen: true,
    };
    expect(deriveSessionStatus(compacting)).toBe('compacting');
    // 回合已关也一样（手动 /compact 落在 idle 上）
    expect(deriveSessionStatus({ ...compacting, turnOpen: false })).toBe('compacting');
  });

  it('压缩态只认本 harness 的表：别的 harness / 未报 harness 不判', () => {
    const at = { lastSeenAt: ago(1_000), latestEventType: 'PreCompact', turnOpen: true };
    expect(deriveSessionStatus({ ...base, ...at, compaction: NO_COMPACTION })).toBe('running');
    expect(deriveSessionStatus({ ...base, ...at })).toBe('running');
  });

  it('压缩收尾（后续事件顶掉）与超窗兜底：不在压缩中就按常规判', () => {
    // 收尾笔 SessionStart(source=compact) 成为最新事件 → 回常规逻辑
    expect(
      deriveSessionStatus({
        ...base,
        compaction: CLAUDE_COMPACTION,
        lastSeenAt: ago(1_000),
        latestEventType: 'SessionStart',
        turnOpen: true,
      }),
    ).toBe('running');
    // 会话被杀在压缩中：超 10min 无任何事件 → 不永久卡「压缩中」
    expect(
      deriveSessionStatus({
        ...base,
        compaction: CLAUDE_COMPACTION,
        lastSeenAt: ago(601_000),
        latestEventType: 'PreCompact',
        turnOpen: true,
      }),
    ).toBe('open');
  });

  it('转录中断标记晚于最后一条事件 → interrupted（压过 turnOpen 与压缩态）', () => {
    // ESC 打断后宿主多数连 Stop 都不发，turnOpen 一直开着——不压住就永远「运行中」
    expect(
      deriveSessionStatus({
        ...base,
        lastSeenAt: ago(60_000),
        turnOpen: true,
        interruptedAt: NOW - 30_000,
      }),
    ).toBe('interrupted');
    // 中断标记也比「最新事件是压缩开始」更新时，中断更靠前
    expect(
      deriveSessionStatus({
        ...base,
        compaction: CLAUDE_COMPACTION,
        lastSeenAt: ago(60_000),
        latestEventType: 'PreCompact',
        turnOpen: true,
        interruptedAt: NOW - 30_000,
      }),
    ).toBe('interrupted');
  });

  it('中断标记不比最后一条事件新就不认（本地新事件一到即顶掉，不等下一拍探测）', () => {
    expect(
      deriveSessionStatus({
        ...base,
        lastSeenAt: ago(10_000),
        turnOpen: true,
        interruptedAt: NOW - 60_000,
      }),
    ).toBe('running');
    // 无标记（null/undefined）不改判
    expect(
      deriveSessionStatus({ ...base, lastSeenAt: ago(10_000), turnOpen: true, interruptedAt: null }),
    ).toBe('running');
  });

  it('中断态只压得住还在等结果的回合：正常退出 / 判死各有更硬的依据', () => {
    const interruptedAt = NOW - 30_000;
    expect(
      deriveSessionStatus({
        ...base,
        lastSeenAt: ago(60_000),
        latestEventType: 'SessionEnd',
        interruptedAt,
      }),
    ).toBe('closed');
    expect(
      deriveSessionStatus({ ...base, lastSeenAt: ago(60_000), pidAlive: false, interruptedAt }),
    ).toBe('terminated');
  });
});

describe('canInterrupt', () => {
  it('回合开着就露——含静默超窗（长工具/报错重试正是要 ESC 的时候）', () => {
    expect(canInterrupt('running', true)).toBe(true);
    expect(canInterrupt('open', true)).toBe(true);
    expect(canInterrupt('compacting', true)).toBe(true);
  });

  it('回合已关（正常收尾）不露，不按状态兜底', () => {
    expect(canInterrupt('running', false)).toBe(false);
    expect(canInterrupt('open', false)).toBe(false);
  });

  it('关闭 / 终止 / 失败落定一律不露', () => {
    expect(canInterrupt('closed', true)).toBe(false);
    expect(canInterrupt('terminated', true)).toBe(false);
    expect(canInterrupt('failed', true)).toBe(false);
    expect(canInterrupt('closed')).toBe(false);
  });

  it('已中断不露——这一轮已经停下来了（turnOpen 还挂着是它没发 Stop，不是还有活）', () => {
    expect(canInterrupt('interrupted', true)).toBe(false);
    expect(canInterrupt('interrupted', undefined)).toBe(false);
  });

  it('回合开合未知（无回合信号的 harness / 旧 daemon）按状态兜底', () => {
    expect(canInterrupt('running')).toBe(true);
    expect(canInterrupt('compacting')).toBe(true);
    expect(canInterrupt('open')).toBe(false);
    expect(canInterrupt('open', null)).toBe(false);
  });
});

describe('hasTurnSignal', () => {
  it('只认有「回合开合」事件名的 harness', () => {
    expect(hasTurnSignal(CLAUDE_LIFECYCLE)).toBe(true);
    // codex 也有回合开合（rollout 里的 UserPromptSubmit / task_complete）
    expect(hasTurnSignal({ ...CLAUDE_LIFECYCLE, close: ['Stop', 'TurnAborted'], closeFailed: [] })).toBe(true);
    expect(hasTurnSignal(null)).toBe(false);
    expect(hasTurnSignal(undefined)).toBe(false);
    expect(hasTurnSignal({ ...CLAUDE_LIFECYCLE, open: '' })).toBe(false);
  });
});

describe('countSessionsByHarness', () => {
  const rows = [
    { sessionId: 'a', harness: 'claude' as const },
    { sessionId: 'b', harness: 'claude' as const },
    { sessionId: 'c', harness: 'codex' as const },
    { sessionId: 'd', harness: null },
  ];
  const statuses = new Map<string, SessionStatus>([
    ['a', 'running'],
    ['b', 'open'],
    ['c', 'closed'],
    ['d', 'failed'],
  ]);

  it('按 harness 分桶合并一枚：运行中/已打开未运行（failed 不入桶）', () => {
    expect(countSessionsByHarness(rows, statuses, ORDER)).toEqual([
      { harness: 'claude', running: 1, open: 1 },
    ]);
  });

  it('桶序稳定：claude → codex → 未知', () => {
    const all = new Map<string, SessionStatus>([
      ['a', 'open'],
      ['b', 'open'],
      ['c', 'open'],
      ['d', 'open'],
    ]);
    expect(countSessionsByHarness(rows, all, ORDER).map((b) => b.harness)).toEqual([
      'claude',
      'codex',
      null,
    ]);
  });

  it('压缩中算运行中（会话正忙）', () => {
    const compacting = new Map<string, SessionStatus>([
      ['a', 'compacting'],
      ['b', 'open'],
      ['c', 'closed'],
      ['d', 'failed'],
    ]);
    expect(countSessionsByHarness(rows, compacting, ORDER)).toEqual([
      { harness: 'claude', running: 1, open: 1 },
    ]);
  });

  it('已中断算「已打开未运行」— 同在等输入，占位（启动中）同算；failed 态不入桶', () => {
    const interrupted = new Map<string, SessionStatus>([
      ['a', 'interrupted'],
      ['b', 'placeholder'],
      ['c', 'closed'],
      ['d', 'failed'],
    ]);
    expect(countSessionsByHarness(rows, interrupted, ORDER)).toEqual([
      { harness: 'claude', running: 0, open: 2 },
    ]);
  });

  it('已丢弃（转录没了）不入桶——提示它只会误导成「有会话可用」', () => {
    const gone = new Map<string, SessionStatus>([
      ['a', 'gone'],
      ['b', 'gone'],
      ['c', 'gone'],
      ['d', 'gone'],
    ]);
    expect(countSessionsByHarness(rows, gone, ORDER)).toEqual([]);
  });

  it('状态缺失按打开计；无会话则无桶', () => {
    const first = rows[0]!;
    expect(countSessionsByHarness([first], new Map(), ORDER)).toEqual([
      { harness: 'claude', running: 0, open: 1 },
    ]);
    expect(countSessionsByHarness([], new Map(), ORDER)).toEqual([]);
  });
});

describe('isClosedSessionStatus（已关闭会话不提醒「有更新」）', () => {
  it('closed / terminated / gone 三态算已关闭；其余不算', () => {
    for (const s of ['closed', 'terminated', 'gone'] as const) {
      expect(isClosedSessionStatus(s)).toBe(true);
    }
    for (const s of ['running', 'compacting', 'failed', 'open', 'interrupted', 'placeholder'] as const) {
      expect(isClosedSessionStatus(s)).toBe(false);
    }
  });
});
