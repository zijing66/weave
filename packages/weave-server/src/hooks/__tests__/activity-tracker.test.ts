import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { ActivityTracker, type ActivityEventInput } from '../activity-tracker.js';
import { buildMessageThreads, sessionBusyForRetire } from '../activity-messages.js';
import type { TrackedMessage } from '../activity-types.js';
import type { NormalizedHookPayload } from '../types.js';

const SESSION = 'sess-a';

/** NormalizedHookPayload 的窄构造（tracker 只读这几个字段）。 */
const payload = (partial: Partial<NormalizedHookPayload>): NormalizedHookPayload => ({
  eventType: 'PostToolUse',
  toolName: null,
  toolInput: null,
  toolResponse: null,
  cwd: null,
  transcriptPath: null,
  raw: null,
  ...partial,
});

describe('ActivityTracker 状态机', () => {
  let db: ReturnType<typeof openDatabase>;
  let tracker: ActivityTracker;

  beforeEach(() => {
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({
      path: '/a-proj',
      name: 'a',
      token: 'atoken',
      source: 'init',
    }).id;
    const sessions = new SessionRepository(db);
    const events = new HookEventRepository(db);
    sessions.touch(SESSION, projectId);
    tracker = new ActivityTracker({ sessions, hookEvents: events });
  });

  afterEach(() => {
    db.close();
  });

  const feed = (input: Partial<ActivityEventInput> & { payload: NormalizedHookPayload | null }): void =>
    tracker.onEvent({ sessionId: SESSION, ...input });

  it('PostToolUse(Agent, isAsync) → 子 agent 出生 running', () => {
    feed({
      payload: payload({
        toolName: 'Agent',
        toolResponse: { isAsync: true, agentId: 'ag1', description: 'scan repo' },
      }),
    });
    const row = tracker.agentsOf(SESSION).get('ag1')!;
    expect(row.status).toBe('running');
    expect(row.description).toBe('scan repo');
  });

  it('SubagentStart 的 agent_id → 子 agent 出生 running（前台 agent 没有 isAsync 回执）', () => {
    feed({
      payload: payload({ eventType: 'SubagentStart', raw: { agent_id: 'ag0', agent_type: 'Explore' } }),
    });
    expect(tracker.agentsOf(SESSION).get('ag0')).toMatchObject({
      status: 'running',
      agentType: 'Explore',
    });
  });

  it('SubagentStart → Stop 的完整一轮：running 起、SubagentStop 落 completed', () => {
    feed({ payload: payload({ eventType: 'SubagentStart', raw: { agent_id: 'ag9' } }) });
    expect(tracker.agentsOf(SESSION).get('ag9')?.status).toBe('running');
    feed({ payload: payload({ eventType: 'SubagentStop', raw: { agent_id: 'ag9' } }) });
    expect(tracker.agentsOf(SESSION).get('ag9')?.status).toBe('completed');
  });

  it('SubagentStop 的 agent_id → completed（账上没有也记一条 completed）', () => {
    feed({
      payload: payload({ eventType: 'SubagentStop', raw: { agent_id: 'ag2', agent_type: 'Explore' } }),
    });
    expect(tracker.agentsOf(SESSION).get('ag2')).toMatchObject({
      status: 'completed',
      agentType: 'Explore',
    });
  });

  it('PostToolUse(Bash) + bgShell → 后台 shell 出生，command 取 toolInput', () => {
    feed({
      payload: payload({ toolName: 'Bash', toolInput: { command: 'npm test' } }),
      bgShell: { taskId: 'sh1' },
    });
    expect(tracker.shellsOf(SESSION).get('sh1')).toMatchObject({
      taskId: 'sh1',
      status: 'running',
      command: 'npm test',
    });
  });

  it('payload 里的 backgroundTaskId/backgroundOutputPath 也能建账（seed 重放无 bgShell）', async () => {
    const events = new HookEventRepository(db);
    events.insert({
      projectId: 1,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: SESSION,
      payload: JSON.stringify(
        payload({
          toolName: 'Bash',
          toolInput: { command: 'make' },
          toolResponse: { backgroundTaskId: 'sh7', backgroundOutputPath: 'C:\\tmp\\tasks\\sh7.output' },
        }),
      ),
    });
    const fresh = new ActivityTracker({ sessions: new SessionRepository(db), hookEvents: events });
    await fresh.seedFromDb();
    expect(fresh.shellsOf(SESSION).get('sh7')).toMatchObject({
      status: 'running',
      command: 'make',
      outputPath: 'C:\\tmp\\tasks\\sh7.output',
    });
  });

  it('task-notification 的 UserPromptSubmit → 对应 shell 翻 completed', () => {
    feed({
      payload: payload({
        toolName: 'Bash',
        toolInput: { command: 'npm test' },
        toolResponse: { backgroundTaskId: 'sh1' },
      }),
    });
    feed({
      payload: payload({
        eventType: 'UserPromptSubmit',
        raw: { prompt: '<task-notification><task-id>sh1</task-id><status>completed</status></task-notification>' },
      }),
    });
    expect(tracker.shellsOf(SESSION).get('sh1')!.status).toBe('completed');
  });

  it('reconcileShells：文件面判已退出翻 completed；判不动保持原状', async () => {
    feed({
      payload: payload({ toolName: 'Bash', toolInput: { command: 'a' }, toolResponse: { backgroundTaskId: 'sh1' } }),
    });
    feed({
      payload: payload({ toolName: 'Bash', toolInput: { command: 'b' }, toolResponse: { backgroundTaskId: 'sh2' } }),
    });
    const changed = await tracker.reconcileShells(
      SESSION,
      {
        shellExited: async ({ taskId }) => (taskId === 'sh1' ? true : null),
      },
      '/a-proj',
    );
    expect(changed).toBe(true);
    expect(tracker.shellsOf(SESSION).get('sh1')!.status).toBe('completed');
    expect(tracker.shellsOf(SESSION).get('sh2')!.status).toBe('running');
  });

  it('background_tasks 整集对账：subagent 翻 completed、shell 更新 status', () => {
    feed({
      payload: payload({ toolName: 'Agent', toolResponse: { isAsync: true, agentId: 'ag1' } }),
    });
    feed({
      payload: payload({ toolName: 'Bash', toolInput: { command: 'sleep 9' } }),
      bgShell: { taskId: 'sh1' },
    });
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [
        { id: 'ag1', status: 'completed', type: 'subagent' },
        { id: 'sh1', status: 'completed', type: 'shell', command: 'sleep 9' },
      ],
    });
    expect(tracker.agentsOf(SESSION).get('ag1')!.status).toBe('completed');
    expect(tracker.shellsOf(SESSION).get('sh1')!.status).toBe('completed');
  });

  it('壳不在 background_tasks 快照里 → 翻 completed 留账（不删，交给前端收纳）', () => {
    feed({
      payload: payload({ toolName: 'Bash', toolInput: { command: 'a' } }),
      bgShell: { taskId: 'sh1' },
    });
    feed({
      payload: payload({ toolName: 'Bash', toolInput: { command: 'b' } }),
      bgShell: { taskId: 'sh2' },
    });
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'sh1', status: 'running', type: 'shell', command: 'a' }],
    });
    expect(tracker.shellsOf(SESSION).get('sh1')!.status).toBe('running');
    expect(tracker.shellsOf(SESSION).get('sh2')!.status).toBe('completed');
    expect([...tracker.shellsOf(SESSION).keys()]).toEqual(['sh1', 'sh2']);
  });

  it('seedFromDb：从库里重放 background_tasks 快照', async () => {
    const events = new HookEventRepository(db);
    const stop = JSON.stringify(
      payload({
        eventType: 'Stop',
        raw: {
          background_tasks: [
            { id: 'ag9', status: 'completed', type: 'subagent', description: 'done thing' },
            { id: 'sh9', status: 'running', type: 'shell', command: 'npm run dev' },
          ],
        },
      }),
    );
    events.insert({ projectId: 1, source: 'claude', eventType: 'Stop', sessionId: SESSION, payload: stop });

    const fresh = new ActivityTracker({ sessions: new SessionRepository(db), hookEvents: events });
    await fresh.seedFromDb();
    expect(fresh.agentsOf(SESSION).get('ag9')).toMatchObject({ status: 'completed', description: 'done thing' });
    expect(fresh.shellsOf(SESSION).get('sh9')).toMatchObject({ status: 'running', command: 'npm run dev' });
  });

  it('PostToolUse(Monitor) / bgMonitor → Monitor 账出生；task-notification 与快照缺项翻 completed', () => {
    feed({
      payload: payload({
        toolName: 'Monitor',
        toolInput: { description: 'watch build', command: 'while true; do sleep 1; done' },
        toolResponse: { taskId: 'mon1' },
      }),
    });
    expect(tracker.monitorsOf(SESSION).get('mon1')).toMatchObject({
      status: 'running',
      description: 'watch build',
      command: 'while true; do sleep 1; done',
    });
    feed({
      payload: payload({ toolName: 'Monitor', toolInput: { description: 'watch deploy' } }),
      bgMonitor: { taskId: 'mon2', description: 'watch deploy' },
    });
    feed({
      payload: payload({
        eventType: 'UserPromptSubmit',
        raw: { prompt: '<task-notification><task-id>mon1</task-id><status>completed</status></task-notification>' },
      }),
    });
    expect(tracker.monitorsOf(SESSION).get('mon1')!.status).toBe('completed');
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'mon2', status: 'running', type: 'monitor', description: 'watch deploy' }],
    });
    expect(tracker.monitorsOf(SESSION).get('mon2')!.status).toBe('running');
    feed({ payload: payload({ eventType: 'Stop', raw: {} }), backgroundTasks: [] });
    expect(tracker.monitorsOf(SESSION).get('mon2')!.status).toBe('completed');
    expect([...tracker.monitorsOf(SESSION).keys()]).toEqual(['mon1', 'mon2']);
  });

  it('background_tasks 快照里的 monitor 条目直接建账（seed 重放）', () => {
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'mon9', status: 'running', type: 'monitor', description: 'bg watch', command: 'sleep' }],
    });
    expect(tracker.monitorsOf(SESSION).get('mon9')).toMatchObject({
      status: 'running',
      description: 'bg watch',
      command: 'sleep',
    });
  });

  it('forgetSession 清两账', () => {
    feed({
      payload: payload({ toolName: 'Agent', toolResponse: { isAsync: true, agentId: 'ag1' } }),
    });
    feed({
      payload: payload({ toolName: 'Bash', toolInput: { command: 'a' } }),
      bgShell: { taskId: 'sh1' },
    });
    tracker.forgetSession(SESSION);
    expect(tracker.agentsOf(SESSION).size).toBe(0);
    expect(tracker.shellsOf(SESSION).size).toBe(0);
  });

  it('session_crons 快照 → 整账替换；空数组清空；字段缺席不动账', () => {
    const cron = { id: 'c1', schedule: '6 10 * * *', recurring: false, prompt: 'check' };
    feed({ payload: payload({ eventType: 'Stop', raw: {} }), sessionCrons: [cron] });
    expect(tracker.cronsOf(SESSION)).toHaveLength(1);
    // 下一条快照整账替换（声明性全集：新快照即新账）
    feed({ payload: payload({ eventType: 'Stop', raw: {} }), sessionCrons: [] });
    expect(tracker.cronsOf(SESSION)).toHaveLength(0);
    // 字段缺席（老版本宿主）不动账——上一条快照仍是权威
    feed({ payload: payload({ eventType: 'Stop', raw: {} }) });
    expect(tracker.cronsOf(SESSION)).toHaveLength(0);
    feed({ payload: payload({ eventType: 'Stop', raw: {} }), sessionCrons: [cron] });
    feed({ payload: payload({ eventType: 'Stop', raw: {} }) });
    expect(tracker.cronsOf(SESSION)).toHaveLength(1);
  });

  it('PostToolUse(SendMessage) → 发出向流水；toolResponse.success 落 ok；message 对象不炸', () => {
    feed({
      payload: payload({
        toolName: 'SendMessage',
        toolInput: { to: 'peer-a', summary: 'hi', message: '第一行\n第二行' },
        toolResponse: { success: true },
      }),
    });
    feed({
      payload: payload({
        toolName: 'SendMessage',
        toolInput: { to: 'peer-b', message: { type: 'shutdown_response' } },
        toolResponse: null,
      }),
    });
    const rows = tracker.messagesOf(SESSION);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({ direction: 'out', peer: 'peer-a', summary: 'hi', preview: '第一行', ok: true });
    expect(rows[1]).toMatchObject({ direction: 'out', peer: 'peer-b', ok: null });
    expect(rows[1]!.preview).toBeUndefined();
  });

  it('UserPromptSubmit 的 cross-session-message 包裹 → 收到向流水（peer 取 from-name，剥包裹取首行）', () => {
    feed({
      payload: payload({
        eventType: 'UserPromptSubmit',
        raw: {
          prompt:
            '<cross-session-message from="uds:\\\\.\\pipe\\LOCAL\\cc-msg-x" from-name="打包集成" from-mode="bypass">\n正文第一行\n正文第二行\n</cross-session-message>',
        },
      }),
    });
    feed({
      payload: payload({
        eventType: 'UserPromptSubmit',
        raw: { prompt: '普通用户输入，不是跨会话消息' },
      }),
    });
    const rows = tracker.messagesOf(SESSION);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ direction: 'in', peer: '打包集成', preview: '正文第一行 正文第二行', ok: null });
  });

  it('对端名字带宿主 ref 时按会话表归一，并记录 canonical sessionId 与 projectId', () => {
    const sessions = new SessionRepository(db);
    const projectId = new ProjectRepository(db).list()[0]!.id;
    sessions.touch('peer-session', projectId);
    sessions.setTitle('peer-session', '目标会话');
    feed({
      payload: payload({
        toolName: 'SendMessage',
        toolInput: { to: '目标会话 [0ba552]', message: 'hello' },
        toolResponse: { success: true },
      }),
    });
    feed({
      payload: payload({
        eventType: 'UserPromptSubmit',
        raw: {
          prompt: '<cross-session-message from="uds:x" from-name="目标会话">reply</cross-session-message>',
        },
      }),
    });
    const rows = tracker.messagesOf(SESSION);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatchObject({
      peer: '目标会话',
      peerSessionId: 'peer-session',
      peerProjectId: projectId,
    });
    expect(rows[1]).toMatchObject({
      peer: '目标会话',
      peerSessionId: 'peer-session',
      peerProjectId: projectId,
    });
  });

  it('background_tasks 的 workflow 型 → workflow 账 upsert；缺席快照翻 completed', () => {
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wf1', status: 'running', type: 'workflow', name: 'review-changes' }],
    });
    expect(tracker.workflowsOf(SESSION).get('wf1')).toMatchObject({ status: 'running', name: 'review-changes' });
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wf2', status: 'running', type: 'workflow' }],
    });
    // 下一轮快照 wf1 不在 → completed
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wf2', status: 'completed', type: 'workflow' }],
    });
    expect(tracker.workflowsOf(SESSION).get('wf1')!.status).toBe('completed');
    expect(tracker.workflowsOf(SESSION).get('wf2')!.status).toBe('completed');
  });

  it('Workflow 回执建 taskId→runId 别名：快照按 taskId 对账落到 runId 真账（不双行）', () => {
    // 磁盘面先见：journal 目录 id 的账（由 phases/磁盘行先建，这里用快照模拟）
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wf_abc', status: 'running', type: 'workflow' }],
    });
    // 启动回执：宿主 taskId 与 runId 同时到手
    feed({
      payload: payload({ toolName: 'Workflow', toolResponse: { status: 'async_launched', taskId: 'wx1', runId: 'wf_abc', workflowName: 'deep-research' } }),
    });
    // 之后快照恒发 taskId——必须落到 wf_abc 真账，不另立 wx1 行
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wx1', status: 'running', type: 'workflow', name: 'deep-research' }],
    });
    const map = tracker.workflowsOf(SESSION);
    expect(map.size).toBe(1);
    expect(map.get('wf_abc')).toMatchObject({ status: 'running', name: 'deep-research' });
    // taskId 不在快照 → runId 真账翻 completed
    feed({ payload: payload({ eventType: 'Stop', raw: {} }), backgroundTasks: [] });
    expect(map.get('wf_abc')!.status).toBe('completed');
  });

  it('无别名兜底：快照 id 直接是账键时行为不变', () => {
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wf_plain', status: 'running', type: 'workflow' }],
    });
    expect(tracker.workflowsOf(SESSION).get('wf_plain')).toMatchObject({ status: 'running' });
  });

  it('seedFromDb 重放 session_crons 与 messages', async () => {
    const events = new HookEventRepository(db);
    events.insert({
      projectId: 1,
      source: 'claude',
      eventType: 'Stop',
      sessionId: SESSION,
      payload: JSON.stringify(
        payload({
          eventType: 'Stop',
          raw: { session_crons: [{ id: 'c9', schedule: '0 9 * * 1-5', recurring: true, prompt: 'daily' }] },
        }),
      ),
    });
    events.insert({
      projectId: 1,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: SESSION,
      payload: JSON.stringify(
        payload({
          toolName: 'SendMessage',
          toolInput: { to: 'peer-x', message: 'hello' },
          toolResponse: { success: false },
        }),
      ),
    });
    const fresh = new ActivityTracker({ sessions: new SessionRepository(db), hookEvents: events });
    await fresh.seedFromDb();
    expect(fresh.cronsOf(SESSION)).toHaveLength(1);
    expect(fresh.messagesOf(SESSION)).toMatchObject([{ direction: 'out', peer: 'peer-x', ok: false }]);
  });

  it('seedFromDb：长回合把 Stop 挤出 50 条窗口后仍从最新 Stop 快照恢复 crons', async () => {
    const events = new HookEventRepository(db);
    events.insert({
      projectId: 1,
      source: 'claude',
      eventType: 'Stop',
      sessionId: SESSION,
      payload: JSON.stringify(
        payload({
          eventType: 'Stop',
          raw: { session_crons: [{ id: 'c60', schedule: '* * * * *', recurring: true, prompt: 'every minute' }] },
        }),
      ),
    });
    for (let i = 0; i < 60; i++) {
      events.insert({
        projectId: 1,
        source: 'claude',
        eventType: 'PostToolUse',
        sessionId: SESSION,
        payload: JSON.stringify(payload({ toolName: 'Read', toolInput: { file_path: `/f${i}` } })),
      });
    }
    const fresh = new ActivityTracker({ sessions: new SessionRepository(db), hookEvents: events });
    await fresh.seedFromDb();
    expect(fresh.cronsOf(SESSION)).toHaveLength(1);
    expect(fresh.cronsOf(SESSION)[0]!.cron.id).toBe('c60');
  });

  it('forgetSession 清五账', () => {
    feed({
      payload: payload({ toolName: 'SendMessage', toolInput: { to: 'p', message: 'x' }, toolResponse: { success: true } }),
    });
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      sessionCrons: [{ id: 'c1', schedule: '* * * * *', recurring: false, prompt: 'p' }],
    });
    feed({
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wf1', status: 'running', type: 'workflow' }],
    });
    tracker.forgetSession(SESSION);
    expect(tracker.cronsOf(SESSION)).toHaveLength(0);
    expect(tracker.workflowsOf(SESSION).size).toBe(0);
    expect(tracker.messagesOf(SESSION)).toHaveLength(0);
  });

  it('seed 重放传 created_at：消息 at 是事件真实时刻而非重放墙钟', async () => {
    const events = new HookEventRepository(db);
    const old = '2026-12-01T02:03:04.000Z';
    events.insert({
      projectId: 1,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: SESSION,
      createdAt: old,
      payload: JSON.stringify(
        payload({ toolName: 'SendMessage', toolInput: { to: 'peer', message: 'hi' }, toolResponse: { success: true } }),
      ),
    });
    const fresh = new ActivityTracker({ sessions: new SessionRepository(db), hookEvents: events });
    await fresh.seedFromDb();
    const rows = fresh.messagesOf(SESSION);
    expect(rows).toHaveLength(1);
    expect(rows[0]!.at).toBe(old);
  });

  it('ensureWorkflowAliases：回执落库后（哪怕滑出 seed 窗口）按需补出别名', () => {
    const events = new HookEventRepository(db);
    events.insert({
      projectId: 1,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: SESSION,
      payload: JSON.stringify(
        payload({ toolName: 'Workflow', toolResponse: { status: 'async_launched', taskId: 'wx9', runId: 'wf_r9', workflowName: 'deep-research' } }),
      ),
    });
    // 新 tracker（未喂过任何事件）直接补采：别名与名字都到手
    const fresh = new ActivityTracker({ sessions: new SessionRepository(db), hookEvents: events });
    fresh.ensureWorkflowAliases(SESSION);
    // 快照按 taskId 对账 → 落到 runId 真账且带名
    fresh.onEvent({
      sessionId: SESSION,
      payload: payload({ eventType: 'Stop', raw: {} }),
      backgroundTasks: [{ id: 'wx9', status: 'running', type: 'workflow', name: 'deep-research' }],
    });
    const map = fresh.workflowsOf(SESSION);
    expect(map.size).toBe(1);
    expect(map.get('wf_r9')).toMatchObject({ status: 'running', name: 'deep-research' });
  });
});

describe('跨会话消息轮次（服务端判定归档/待回应）', () => {
  const row = (direction: 'out' | 'in', at: string): TrackedMessage => ({
    direction,
    peer: 'peer',
    peerSessionId: 'peer',
    ok: direction === 'out' ? true : null,
    at,
  });
  const t0 = Date.parse('2026-12-04T00:00:00Z');
  const min = 60_000;

  it('分轮与状态：发送+回应 = replied；接收+回复 = replied；失败 = failed', () => {
    const threads = buildMessageThreads(
      [
        row('out', '2026-12-04T00:00:00Z'),
        row('in', '2026-12-04T00:01:00Z'),
        { ...row('out', '2026-12-04T00:02:00Z'), peer: 'b', peerSessionId: 'b', ok: false },
      ],
      () => null,
      t0 + min,
    );
    expect(threads).toHaveLength(2);
    expect(threads[0]).toMatchObject({ state: 'replied' });
    expect(threads[1]).toMatchObject({ peer: 'b', state: 'failed' });
  });

  it('目标会话运行中不归档；停止后在最后活动/轮次末满 5 分钟才归档', () => {
    const rows = [row('out', '2026-12-04T00:00:00Z')];
    expect(
      buildMessageThreads(rows, () => ({ busy: true, lastSeenAt: '2026-12-04T00:00:00Z' }), t0 + 60 * min)[0]!.retired,
    ).toBe(false);
    expect(
      buildMessageThreads(rows, () => ({ busy: false, lastSeenAt: '2026-12-04T00:00:00Z' }), t0 + 4 * min)[0]!.retired,
    ).toBe(false);
    expect(
      buildMessageThreads(rows, () => ({ busy: false, lastSeenAt: '2026-12-04T00:00:00Z' }), t0 + 5 * min)[0]!.retired,
    ).toBe(true);
    // 目标会话之后又活动过：从它的最后活动起算
    expect(
      buildMessageThreads(rows, () => ({ busy: false, lastSeenAt: '2026-12-04T00:03:00Z' }), t0 + 6 * min)[0]!.retired,
    ).toBe(false);
    expect(
      buildMessageThreads(rows, () => ({ busy: false, lastSeenAt: '2026-12-04T00:03:00Z' }), t0 + 8 * min)[0]!.retired,
    ).toBe(true);
  });

  it('归档粘住：目标会话重新运行不弹回；同轮来了新消息才重新计', () => {
    const keys = new Set<string>();
    const rows = [row('out', '2026-12-04T00:00:00Z')];
    expect(buildMessageThreads(rows, () => ({ busy: false }), t0 + 5 * min, keys)[0]!.retired).toBe(true);
    expect(buildMessageThreads(rows, () => ({ busy: true }), t0 + 6 * min, keys)[0]!.retired).toBe(true);
    const newer = [...rows, row('in', '2026-12-04T00:10:00Z')];
    expect(buildMessageThreads(newer, () => ({ busy: true }), t0 + 11 * min, keys)[0]!.retired).toBe(false);
  });

  it('待回应：只发出且超过 5 分钟；有回应/失败不标', () => {
    expect(
      buildMessageThreads([row('out', '2026-12-04T00:00:00Z')], () => null, t0 + 4 * min)[0]!.awaiting,
    ).toBe(false);
    expect(
      buildMessageThreads([row('out', '2026-12-04T00:00:00Z')], () => null, t0 + 6 * min)[0]!.awaiting,
    ).toBe(true);
    expect(
      buildMessageThreads(
        [row('out', '2026-12-04T00:00:00Z'), row('in', '2026-12-04T00:01:00Z')],
        () => null,
        t0 + 10 * min,
      )[0]!.awaiting,
    ).toBe(false);
  });

  it('sessionBusyForRetire：running 活动/dispatch 恒忙；turnOpen 静默超 5 分钟视为已停', () => {
    expect(sessionBusyForRetire({ lastSeenAt: '2026-12-04T00:00:00Z', turnOpen: false }, { runningActivity: false, runningDispatch: false }, t0 + min)).toBe(false);
    expect(sessionBusyForRetire({ lastSeenAt: '2026-12-04T00:00:00Z', turnOpen: false }, { runningActivity: true, runningDispatch: false }, t0 + 60 * min)).toBe(true);
    expect(sessionBusyForRetire({ lastSeenAt: '2026-12-04T00:00:00Z', turnOpen: true }, { runningActivity: false, runningDispatch: false }, t0 + 4 * min)).toBe(true);
    expect(sessionBusyForRetire({ lastSeenAt: '2026-12-04T00:00:00Z', turnOpen: true }, { runningActivity: false, runningDispatch: false }, t0 + 6 * min)).toBe(false);
  });
});
