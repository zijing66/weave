import { describe, expect, it } from 'vitest';
import {
  activityCountsOf,
  groupMessageThreads,
  recentFirst,
  runningCountsOf,
  THREAD_RETIRE_MS,
} from '../activity-strip';
import type { SessionActivity } from '@/lib/api';

const base = (partial: Partial<SessionActivity>): SessionActivity => ({
  supported: true,
  kinds: ['agents', 'tasks', 'shells', 'crons', 'backgroundSessions', 'workflows', 'messages'],
  agents: [],
  tasks: null,
  shells: [],
  crons: null,
  backgroundSessions: null,
  workflows: null,
  messages: null,
  ...partial,
});

describe('activityCountsOf', () => {
  it('无活动 → has:false（按钮 disabled、不弹空壳）', () => {
    expect(activityCountsOf(base({}))).toMatchObject({ has: false, agents: 0, shells: 0, tasksTotal: 0 });
    expect(activityCountsOf(null).has).toBe(false);
  });

  it('codex 的 supported:false（全 null）同样 has:false', () => {
    expect(
      activityCountsOf({
        supported: false,
        kinds: [],
        agents: null,
        tasks: null,
        shells: null,
        crons: null,
        backgroundSessions: null,
        workflows: null,
        messages: null,
      }).has,
    ).toBe(false);
  });

  it('kinds 未声明的类不计（agy 只声明 agents）', () => {
    expect(
      activityCountsOf(base({ kinds: ['agents'], agents: [{ agentId: 'a', status: 'running', transcriptPath: null, startedAt: null }] })),
    ).toMatchObject({ agents: 1, total: 1, has: true });
    // 未声明类给了行也不计——server 本不该下发，前端防御。
    expect(
      activityCountsOf(
        base({
          kinds: ['agents'],
          agents: [],
          shells: [{ taskId: 't', status: 'running', lastSeenAt: '2026-11-04T00:00:00Z' }],
        }),
      ).has,
    ).toBe(false);
  });

  it('任务进度 n/m 只数 completed', () => {
    const counts = activityCountsOf(
      base({
        tasks: [
          { id: '1', subject: 'a', status: 'completed', blocks: [], blockedBy: [] },
          { id: '2', subject: 'b', status: 'in_progress', blocks: [], blockedBy: [] },
          { id: '3', subject: 'c', status: 'pending', blocks: [], blockedBy: [] },
        ],
      }),
    );
    expect(counts).toMatchObject({ tasksDone: 1, tasksTotal: 3, has: true });
  });

  it('只有子 agent / 只有 shell 也算有活动', () => {
    expect(
      activityCountsOf(
        base({
          agents: [
            { agentId: 'a', status: 'running', transcriptPath: null, startedAt: null },
          ],
        }),
      ).has,
    ).toBe(true);
    expect(
      activityCountsOf(
        base({ shells: [{ taskId: 't', status: 'running', lastSeenAt: '2026-11-04T00:00:00Z' }] }),
      ).has,
    ).toBe(true);
  });

  it('已停止但也还在的子 agent 照常计数（存量由 server 过滤，前端不看状态）', () => {
    expect(
      activityCountsOf(
        base({
          agents: [
            { agentId: 'a', status: 'completed', transcriptPath: null, startedAt: null },
            { agentId: 'b', status: 'running', transcriptPath: null, startedAt: null },
          ],
        }),
      ),
    ).toMatchObject({ agents: 2, has: true });
  });

  it('四类扩展也在 has 判据里：只有 workflow / 消息的会话按钮不置灰，total 含七类', () => {
    expect(
      activityCountsOf(base({ workflows: [{ runId: 'wf_1', status: 'completed' }] })).has,
    ).toBe(true);
    expect(
      activityCountsOf(
        base({
          messages: [{ direction: 'out', peer: 'other', ok: true, at: '2026-12-04T00:00:00Z' }],
          crons: [{ id: 'c', schedule: '* * * * *', recurring: true, prompt: 'p', source: 'durable' }],
        }),
      ),
    ).toMatchObject({ has: true, total: 2 });
  });
});

describe('runningCountsOf（图标上的分色计数）', () => {
  it('只数正在活动的：agent/shell/workflow = running、任务 = in_progress', () => {
    expect(
      runningCountsOf(
        base({
          agents: [
            { agentId: 'a', status: 'running', transcriptPath: null, startedAt: null },
            { agentId: 'b', status: 'completed', transcriptPath: null, startedAt: null },
          ],
          tasks: [
            { id: '1', subject: 'a', status: 'in_progress', blocks: [], blockedBy: [] },
            { id: '2', subject: 'b', status: 'completed', blocks: [], blockedBy: [] },
          ],
          shells: [{ taskId: 's', status: 'running', lastSeenAt: '2026-11-04T00:00:00Z' }],
          workflows: [{ runId: 'wf_1', status: 'running' }],
        }),
      ),
    ).toEqual({ agents: 1, tasks: 1, shells: 1, workflows: 1 });
  });

  it('全停了 → 四个都是 0（按钮退回总数）', () => {
    expect(runningCountsOf(null)).toEqual({ agents: 0, tasks: 0, shells: 0, workflows: 0 });
  });
});

describe('recentFirst', () => {
  it('子 agent 按最近写入倒序（缺 updatedAt 退回 startedAt）', () => {
    const rows = recentFirst([
      { agentId: 'old', startedAt: '2026-11-01T00:00:00Z', updatedAt: '2026-11-01T00:10:00Z' },
      { agentId: 'new', startedAt: '2026-11-03T00:00:00Z' },
      { agentId: 'mid', startedAt: '2026-11-02T00:00:00Z', updatedAt: '2026-11-02T09:00:00Z' },
    ]);
    expect(rows.map((r) => r.agentId)).toEqual(['new', 'mid', 'old']);
  });

  it('shell 按 lastSeenAt 倒序；没有时间的排最后', () => {
    const rows = recentFirst([
      { taskId: 'none' },
      { taskId: 'a', lastSeenAt: '2026-11-04T01:00:00Z' },
      { taskId: 'b', lastSeenAt: '2026-11-04T03:00:00Z' },
    ]);
    expect(rows.map((r) => r.taskId)).toEqual(['b', 'a', 'none']);
  });
});

describe('groupMessageThreads（跨会话消息轮次分组）', () => {
  const msg = (direction: 'out' | 'in', peer: string, at: string, ok: boolean | null = true) => ({
    direction,
    peer,
    ok,
    at,
  });

  it('发送+收到回应 = 一轮 replied；换对端即换轮', () => {
    const threads = groupMessageThreads([
      msg('out', 'alpha', '2026-12-04T00:00:00Z'),
      msg('in', 'alpha', '2026-12-04T00:01:00Z'),
      msg('out', 'beta', '2026-12-04T00:02:00Z'),
    ]);
    expect(threads).toHaveLength(2);
    expect(threads[0]).toMatchObject({ peer: 'alpha', state: 'replied' });
    expect(threads[0]?.rows).toHaveLength(2);
    expect(threads[1]).toMatchObject({ peer: 'beta', state: 'sent' });
  });

  it('收到+随后回复 = 一轮（in 开轮、out 并入）；纯接收自成轮 received', () => {
    const threads = groupMessageThreads([
      msg('in', 'gamma', '2026-12-04T00:00:00Z', null),
      msg('out', 'gamma', '2026-12-04T00:03:00Z'),
      msg('in', 'delta', '2026-12-04T00:05:00Z', null),
    ]);
    expect(threads).toHaveLength(2);
    expect(threads[0]).toMatchObject({ peer: 'gamma', state: 'replied' });
    expect(threads[1]).toMatchObject({ peer: 'delta', state: 'received' });
  });

  it('发送失败（ok:false）→ 轮次 failed；已闭环轮次后再发起 = 新一轮', () => {
    const threads = groupMessageThreads([
      msg('out', 'eps', '2026-12-04T00:00:00Z', false),
      msg('out', 'zeta', '2026-12-04T00:01:00Z'),
      msg('in', 'zeta', '2026-12-04T00:02:00Z', null),
      msg('out', 'zeta', '2026-12-04T00:03:00Z', false),
    ]);
    expect(threads[0]).toMatchObject({ peer: 'eps', state: 'failed' });
    // zeta 第一轮 out→in 已闭环（replied）；随后的 out 是新一轮，失败标 failed。
    expect(threads[1]).toMatchObject({ peer: 'zeta', state: 'replied' });
    expect(threads[2]).toMatchObject({ peer: 'zeta', state: 'failed' });
  });

  it('驻留截止 = 组末 + 10 分钟', () => {
    const threads = groupMessageThreads([msg('out', 'eta', '2026-12-04T00:00:00Z')]);
    expect(threads[0]?.retireAt).toBe(Date.parse('2026-12-04T00:00:00Z') + THREAD_RETIRE_MS);
  });
});
