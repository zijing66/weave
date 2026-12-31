import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Harness } from '@weavecode/core';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { HookRuleRepository } from '../repositories/hook-rules.js';
import { HookDispatchRepository } from '../repositories/hook-dispatches.js';
import { PluginStateRepository } from '../repositories/plugin-states.js';
import { SessionRepository } from '../repositories/sessions.js';
import { AgentInstanceRepository } from '../repositories/agent-instances.js';
import { ClaudeCodeAdapter } from '../hooks/adapter.js';
import { HookRuleRegistry } from '../hooks/registry.js';
import { HookDispatcher } from '../hooks/dispatcher.js';
import { HookEventBus } from '../hooks/bus.js';
import { WeavePluginLoader } from '../hooks/plugin-loader.js';
import { handleIngestedRecords, type InboxRecord } from '../hooks/inbox-worker.js';
import { createWeaveServer } from '../daemon/server.js';
import { DataBus } from '../daemon/data-bus.js';
import {
  TerminalTopologyRefresher,
  type TerminalTopology,
} from '../daemon/terminal-topology-refresher.js';
import { setDaemonSettingsDb, writeDaemonSettings } from '../daemon/settings.js';

const PROJECT_TOKEN = 'ptoken';

describe('daemon server hooks rules/dispatch/sessions API', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let registry: HookRuleRegistry;
  let dispatches: HookDispatchRepository;
  let sessions: SessionRepository;
  let hookEvents: HookEventRepository;
  let projects: ProjectRepository;
  let bus: HookEventBus;
  let dispatcher: HookDispatcher;
  let hooksDir: string;
  let projectId: number;
  let terminalRefresher: TerminalTopologyRefresher;
  /** 手控的探测结果（会话 → 所在可见屏幕）。 */
  const topology: TerminalTopology = { counts: {}, terminals: {} };

  const auth = { 'content-type': 'application/json' };
  const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { headers: auth });
  const post = (p: string, body: unknown, method = 'POST') =>
    fetch(`http://127.0.0.1:${port}${p}`, { method, headers: auth, body: JSON.stringify(body) });

  /** 采集链路的落库端（与 inbox worker 入库同形），供 API 用例造数据。 */
  const seed = (
    sessionId: string,
    eventType: string,
    raw: object = {},
    source: Harness = 'claude',
  ): InboxRecord => {
    const input = {
      projectId,
      source,
      eventType,
      sessionId,
      payload: JSON.stringify({ eventType, raw }),
    };
    const eventId = hookEvents.insert(input);
    sessions.touch(sessionId, projectId);
    return { eventId, projectId, input };
  };

  /** 带工具三元组的事件（计划正文的载体）：归一化 payload，toolName 顶格。 */
  const seedTool = (sessionId: string, eventType: string, payload: object): number => {
    const eventId = hookEvents.insert({
      projectId,
      source: 'claude' as const,
      eventType,
      sessionId,
      payload: JSON.stringify({ eventType, ...payload, raw: {} }),
    });
    sessions.touch(sessionId, projectId);
    return eventId;
  };

  beforeAll(async () => {
    setDaemonSettingsDb(openDatabase(':memory:'));
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    projectId = projects.register({ path: '/api-proj', name: 'p', token: PROJECT_TOKEN, source: 'init' }).id;
    hookEvents = new HookEventRepository(db);
    registry = new HookRuleRegistry(new HookRuleRepository(db));
    dispatches = new HookDispatchRepository(db);
    sessions = new SessionRepository(db);
    bus = new HookEventBus();
    // 终端世界隐藏刷新器（GET /sessions 的 terminal 字段来自它的上次快照）；测试里
    // 用手控变量当探测结果，不 spawn 任何东西。
    terminalRefresher = new TerminalTopologyRefresher(async () => topology, new DataBus());
    hooksDir = await mkdtemp(path.join(tmpdir(), 'weave-hooks-api-'));
    dispatcher = new HookDispatcher({
      registry,
      dispatches,
      bus,
      projects,
      sessions,
    });
    server = createWeaveServer({
      projects,
      port: 0,
      hookEvents,
      adapters: [new ClaudeCodeAdapter()],
      hookRegistry: registry,
      hookDispatches: dispatches,
      hookSessions: sessions,
      hookBus: bus,
      hookDispatcher: dispatcher,
      agentInstances: new AgentInstanceRepository(db),
      terminalRefresher,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    server.close();
    db.close();
    setDaemonSettingsDb(null);
    await rm(hooksDir, { recursive: true, force: true });
  });

  it('规则 CRUD + toggle 全流程', async () => {
    // create（inject 合法事件）
    const created = await post('/hooks/rules', {
      name: '文档更新',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      filter: { pathGlobs: ['**/*.md'] },
      handler: { type: 'inject', template: '更新文档 {file}' },
    });
    expect(created.status).toBe(201);
    const { rule } = (await created.json()) as { rule: { id: string; enabled: boolean } };
    expect(rule.enabled).toBe(true);

    // create（inject 非法事件 → 400）
    const bad = await post('/hooks/rules', {
      name: 'bad',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PreToolUse' },
      handler: { type: 'inject', template: 'x' },
    });
    expect(bad.status).toBe(400);

    // list（带 projectId 附带全局规则）
    const list = (await (await get(`/hooks/rules?projectId=${projectId}`)).json()) as {
      rules: Array<{ id: string }>;
    };
    expect(list.rules.map((r) => r.id)).toContain(rule.id);

    // update
    const updated = await post(`/hooks/rules/${rule.id}`, { name: '文档更新检查' }, 'PUT');
    expect(updated.status).toBe(200);
    expect(((await updated.json()) as { rule: { name: string } }).rule.name).toBe('文档更新检查');

    // toggle off/on
    const toggled = await post(`/hooks/rules/${rule.id}/toggle`, { enabled: false });
    expect(toggled.status).toBe(200);
    expect(((await toggled.json()) as { rule: { enabled: boolean } }).rule.enabled).toBe(false);
    await post(`/hooks/rules/${rule.id}/toggle`, { enabled: true });

    // delete + 404
    const del = await post(`/hooks/rules/${rule.id}`, null, 'DELETE');
    expect(del.status).toBe(200);
    expect((await post(`/hooks/rules/${rule.id}`, null, 'DELETE')).status).toBe(404);
  });

  it('ingest 记录驱动规则：inject 命中时落 injected 派发行（镜像外规则进 outbox）', async () => {
    const created = await post('/hooks/rules', {
      name: 'inject-in-ingest',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'inject', template: 'do {event}' },
    });
    const { rule } = (await created.json()) as { rule: { id: string } };

    const record = seed('sess-api', 'PostToolUse');
    handleIngestedRecords({ projects, hooksDir, dispatcher }, [record]);
    await new Promise((r) => setTimeout(r, 50));

    // 派发记录可查
    const list = (await (await get(`/hooks/dispatches?ruleId=${rule.id}`)).json()) as {
      dispatches: Array<{ status: string; sessionId: string }>;
    };
    expect(list.dispatches).toHaveLength(1);
    expect(list.dispatches[0]).toMatchObject({ status: 'injected', sessionId: 'sess-api' });

    // sessionId 过滤（任务视图按会话查派发）
    const bySession = (await (await get('/hooks/dispatches?sessionId=sess-api')).json()) as {
      dispatches: unknown[];
    };
    expect(bySession.dispatches).toHaveLength(1);
    const missSession = (await (await get('/hooks/dispatches?sessionId=nope')).json()) as {
      dispatches: unknown[];
    };
    expect(missSession.dispatches).toHaveLength(0);

    await post(`/hooks/rules/${rule.id}`, null, 'DELETE');
  });

  it('每条采集记录都经 SSE 推出 event.ingested 帧（任务面板实时刷新源）', async () => {
    const ctrl = new AbortController();
    try {
      const res = await fetch(`http://127.0.0.1:${port}/events`, {
        signal: ctrl.signal,
      });
      expect(res.headers.get('content-type')).toContain('text/event-stream');

      // 流建立后再推记录（先连后发，避免帧早于订阅丢失）
      const record = seed('sse-sess', 'PostToolUse');
      handleIngestedRecords({ projects, hooksDir, bus }, [record]);

      const reader = res.body!.getReader();
      const decoder = new TextDecoder();
      let buffered = '';
      let found = false;
      const deadline = Date.now() + 3000;
      while (Date.now() < deadline && !found) {
        const { value, done } = await reader.read();
        if (done) break;
        buffered += decoder.decode(value, { stream: true });
        found = buffered.includes('"kind":"event.ingested"');
      }
      expect(found).toBe(true);
      expect(buffered).toContain('"type":"hook"');
      expect(buffered).toContain('"sessionId":"sse-sess"');
    } finally {
      ctrl.abort();
    }
  });

  it('GET /sessions 带会话所在可见屏幕（隐藏刷新器上次快照；没探到 = null）', async () => {
    seed('sess-screen', 'Stop');
    const read = async () =>
      (await (await get('/sessions')).json()) as {
        sessions: Array<{ sessionId: string; terminal: unknown }>;
      };
    const screenOf = async () =>
      (await read()).sessions.find((s) => s.sessionId === 'sess-screen')!.terminal;

    expect(await screenOf()).toBeNull(); // 还没探过 → 不分组

    topology.terminals['sess-screen'] = {
      id: 'abcd1234:0:1',
      windowId: 0,
      tabId: 1,
      tabsInWindow: 2,
    };
    await terminalRefresher.tick(true);
    expect(await screenOf()).toEqual({
      id: 'abcd1234:0:1',
      windowId: 0,
      tabId: 1,
      tabsInWindow: 2,
    });
  });

  it('会话列表随事件出现；PATCH 改名挂 pending_title；未知会话 404', async () => {
    seed('sess-rename', 'Stop');

    const list = (await (await get('/sessions')).json()) as {
      sessions: Array<{
        sessionId: string;
        pendingTitle: string | null;
        eventCount?: number;
        turnOpen?: boolean;
        lastEventType?: string | null;
      }>;
    };
    const row = list.sessions.find((s) => s.sessionId === 'sess-rename');
    expect(row).toBeDefined();
    expect(row!.pendingTitle).toBeNull();
    // 事件计数（任务视图左栏，LEFT JOIN 一次查出）
    expect(row!.eventCount).toBe(1);
    // 回合开合基线：只有 Stop（无 UPS）→ 回合已关
    expect(row!.turnOpen).toBe(false);
    // 最新事件类型（web 状态总线判「关闭」用）
    expect(row!.lastEventType).toBe('Stop');

    // 再来一条 UserPromptSubmit → 基线翻为回合开着（最后 UPS 晚于最后 Stop）
    seed('sess-rename', 'UserPromptSubmit');
    const list2 = (await (await get('/sessions')).json()) as {
      sessions: Array<{ sessionId: string; turnOpen?: boolean; lastEventType?: string | null }>;
    };
    const row2 = list2.sessions.find((s) => s.sessionId === 'sess-rename')!;
    expect(row2.turnOpen).toBe(true);
    expect(row2.lastEventType).toBe('UserPromptSubmit');

    const renamed = await post('/sessions/sess-rename', { title: '新标题' }, 'PATCH');
    expect(renamed.status).toBe(200);
    expect(
      ((await renamed.json()) as { session: { pendingTitle: string; title: string } }).session,
    ).toMatchObject({ pendingTitle: '新标题', title: '新标题' }); // display 名立即落

    expect((await post('/sessions/nope', { title: 'x' }, 'PATCH')).status).toBe(404);
    expect((await post('/sessions/sess-rename', { title: '' }, 'PATCH')).status).toBe(400);
  });

  it('终端异常退出后 resume 起来即判回合已关；压缩重启那笔 SessionStart 不算收尾', async () => {
    const turnOf = async (sessionId: string) => {
      const { sessions: rows } = (await (await get('/sessions')).json()) as {
        sessions: Array<{ sessionId: string; turnOpen?: boolean }>;
      };
      return rows.find((s) => s.sessionId === sessionId)!.turnOpen;
    };

    // 上一回合没等到 Stop 就断了（终端被杀，宿主不会补发 Stop）→ 基线挂着「回合开着」
    seed('sess-resume', 'UserPromptSubmit');
    expect(await turnOf('sess-resume')).toBe(true);

    // resume 起来只留一笔 SessionStart(source=resume)：旧回合到此为止
    seed('sess-resume', 'SessionStart', { source: 'resume' });
    expect(await turnOf('sess-resume')).toBe(false);

    // 压缩收尾那笔 SessionStart 发生在回合中途，不能把回合判关
    seed('sess-compact', 'UserPromptSubmit');
    seed('sess-compact', 'PreCompact');
    seed('sess-compact', 'SessionStart', { source: 'compact' });
    expect(await turnOf('sess-compact')).toBe(true);

    // 单会话版（auto 裁决 / 订阅即时段）与列表同一判据
    expect(sessions.turnOpenOf('sess-resume')).toBe(false);
    expect(sessions.turnOpenOf('sess-compact')).toBe(true);
  });

  it('排队回合：UPS 在入队时刻发、上一回合 Stop 之后新回合开跑不再发 UPS——最后收尾后有工具事件仍判回合开着', async () => {
    const turnOf = async (sessionId: string) => {
      const { sessions: rows } = (await (await get('/sessions')).json()) as {
        sessions: Array<{ sessionId: string; turnOpen?: boolean }>;
      };
      return rows.find((s) => s.sessionId === sessionId)!.turnOpen;
    };

    // 上一回合在跑时用户发消息：UPS（入队时刻）→ 上一回合 Stop → 出队开跑（只有工具事件）
    seed('sess-queued', 'UserPromptSubmit');
    seed('sess-queued', 'Stop');
    // Stop 之后 UPS 不再晚于收尾，基线判关……
    expect(await turnOf('sess-queued')).toBe(false);
    // ……但出队的新回合开始跑工具：最后工具事件晚于最后收尾 = 回合实际开着
    seed('sess-queued', 'PreToolUse');
    seed('sess-queued', 'PostToolUse');
    expect(await turnOf('sess-queued')).toBe(true);

    // 新回合正常收尾（Stop 晚于最后工具事件）→ 回合关
    seed('sess-queued', 'Stop');
    expect(await turnOf('sess-queued')).toBe(false);

    // 收尾之后的 Notification / SubagentStop（idle 提示、away 总结）不算回合在跑
    seed('sess-queued', 'Notification');
    seed('sess-queued', 'SubagentStop');
    expect(await turnOf('sess-queued')).toBe(false);

    // 后台任务完成通知以 UserPromptSubmit 形态晚到（<task-notification> 载荷）：
    // 对话面不当真回合（conversationOf 跳过），开轮判据同样不认——否则已收尾的
    // 回合被重新判开，「生成中」挂在早已停止的会话上
    seed('sess-queued', 'UserPromptSubmit', {
      prompt:
        '<task-notification><task-id>a1</task-id><tool-use-id>t1</tool-use-id><status>completed</status><summary>done</summary></task-notification>',
    });
    expect(await turnOf('sess-queued')).toBe(false);

    // 单会话版与列表同一判据
    expect(sessions.turnOpenOf('sess-queued')).toBe(false);
    seed('sess-queued', 'PostToolUse');
    expect(sessions.turnOpenOf('sess-queued')).toBe(true);
  });

  it('回合在跑认宿主自己的开轮信号：agy 首个回合（UserPromptSubmit 先到、SessionStart 后到）不判「已收尾」', async () => {
    const turnOf = async (sessionId: string) => {
      const { sessions: rows } = (await (await get('/sessions')).json()) as {
        sessions: Array<{ sessionId: string; turnOpen?: boolean }>;
      };
      return rows.find((s) => s.sessionId === sessionId)!.turnOpen;
    };
    const agy = (eventType: string, raw: object = {}) => seed('sess-agy', eventType, raw, 'antigravity');

    // agy TUI 实测顺序（2026-12-15）：UserPromptSubmit 由兜底源轮询合成、先到；
    // SessionStart 在首条 prompt 时才发（起落标记算收尾）——只认 open 整轮判关
    agy('UserPromptSubmit');
    agy('SessionStart');
    agy('PreInvocation');
    expect(await turnOf('sess-agy')).toBe(true);

    // 一次 LLM 调用收尾不是回合收尾：到 Stop 之前都判开
    agy('PostInvocation');
    agy('PreInvocation');
    expect(await turnOf('sess-agy')).toBe(true);
    expect(sessions.turnOpenOf('sess-agy')).toBe(true);

    agy('Stop', { termination_reason: 'NO_TOOL_CALL' });
    expect(await turnOf('sess-agy')).toBe(false);
    expect(sessions.turnOpenOf('sess-agy')).toBe(false);
  });

  it('lastMainEventAtOf：SubagentStop 不算主回合事件（后台收尾不该盖掉中断标记）', async () => {
    // 中断前最后一记主回合事件 → SubagentStop 异步到达（晚于中断）→ 基准仍是前者
    seed('sess-main', 'PostToolUse');
    seed('sess-main', 'SubagentStop');
    const main = sessions.lastMainEventAtOf('sess-main');
    expect(main).not.toBeNull();
    // 基准 = PostToolUse 那条（SubagentStop 被排除）：显式带 createdAt 再验一次
    hookEvents.insert({
      projectId,
      source: 'claude' as const,
      eventType: 'SubagentStop',
      sessionId: 'sess-main',
      payload: '{}',
      createdAt: '2026-10-28T10:00:00.000Z',
    });
    expect(sessions.lastMainEventAtOf('sess-main')).toBe(main);
    // 无事件会话 → null
    expect(sessions.lastMainEventAtOf('sess-nobody')).toBeNull();
  });

  it('GET /sessions/:id/plan 摆出最近一次计划模式的正文（老模型带在 events 里，新模型取写盘那次）', async () => {
    // 老模型：正文就在 ExitPlanMode 的 tool_input.plan 上，气泡按这条事件定位
    const commit = seedTool('sess-plan', 'PreToolUse', {
      toolName: 'ExitPlanMode',
      toolInput: { plan: '# 计划\n先改 A', planFilePath: '/nowhere/plans/x.md' },
    });
    seed('sess-plan', 'Stop');
    const got = (await (await get('/sessions/sess-plan/plan')).json()) as {
      plan: { eventId: number; at: string; text: string } | null;
    };
    expect(got.plan).toMatchObject({ eventId: commit, text: '# 计划\n先改 A' });

    // 2.1.296：tool_input 恒空 → 正文取它前一步写计划文件那次调用（文件早已不在）
    seedTool('sess-plan2', 'PreToolUse', {
      toolName: 'Write',
      toolInput: { file_path: '/home/u/.claude/plans/y.md', content: '# 计划二\n再改 B' },
    });
    const commit2 = seedTool('sess-plan2', 'PostToolUse', {
      toolName: 'ExitPlanMode',
      toolInput: {},
      toolResponse: { plan: null, isAgent: false, filePath: '/home/u/.claude/plans/y.md' },
    });
    const got2 = (await (await get('/sessions/sess-plan2/plan')).json()) as {
      plan: { eventId: number; text: string } | null;
    };
    expect(got2.plan).toMatchObject({ eventId: commit2, text: '# 计划二\n再改 B' });

    // 只剩提交那次记下的路径（正文不在事件里）→ 现读文件（待批阅期间文件还在）
    const livePath = path.join(hooksDir, 'plans', 'live.md');
    await mkdir(path.dirname(livePath), { recursive: true });
    await writeFile(livePath, '# 计划三\n现读的文件', 'utf8');
    const commit3 = seedTool('sess-plan3', 'PostToolUse', {
      toolName: 'ExitPlanMode',
      toolInput: {},
      toolResponse: { plan: null, isAgent: false, filePath: livePath },
    });
    const got3 = (await (await get('/sessions/sess-plan3/plan')).json()) as {
      plan: { eventId: number; text: string } | null;
    };
    expect(got3.plan).toMatchObject({ eventId: commit3, text: '# 计划三\n现读的文件' });

    // 提交之后还有一次写盘：那是下一轮计划的正文，不许张冠李戴
    seedTool('sess-plan4', 'PreToolUse', {
      toolName: 'Write',
      toolInput: { file_path: '/home/u/.claude/plans/z.md', content: '# 上一份' },
    });
    seedTool('sess-plan4', 'PreToolUse', { toolName: 'ExitPlanMode', toolInput: {} });
    seedTool('sess-plan4', 'PreToolUse', {
      toolName: 'Write',
      toolInput: { file_path: '/home/u/.claude/plans/z.md', content: '# 下一份' },
    });
    const got4 = (await (await get('/sessions/sess-plan4/plan')).json()) as {
      plan: { text: string } | null;
    };
    expect(got4.plan?.text).toBe('# 上一份');

    // 没进过计划模式的会话 = 常态，返回 null（前端不摆气泡）
    seed('sess-noplan', 'Stop');
    expect(await (await get('/sessions/sess-noplan/plan')).json()).toEqual({ plan: null });
  });

  it('DELETE /sessions/:id 清会话行 + 事件 + 派发；重复删 404', async () => {
    seed('sess-del', 'SessionStart');
    seed('sess-del', 'UserPromptSubmit');

    const before = (await (await get('/sessions')).json()) as {
      sessions: Array<{ sessionId: string; eventCount?: number }>;
    };
    expect(before.sessions.find((s) => s.sessionId === 'sess-del')?.eventCount).toBe(2);

    const del = (method = 'DELETE') =>
      fetch(`http://127.0.0.1:${port}/sessions/sess-del`, { method, headers: auth });
    const res = await del();
    expect(res.status).toBe(200);
    expect((await res.json()) as { ok: boolean; events: number }).toMatchObject({
      ok: true,
      events: 2,
    });

    const after = (await (await get('/sessions')).json()) as {
      sessions: Array<{ sessionId: string }>;
    };
    expect(after.sessions.some((s) => s.sessionId === 'sess-del')).toBe(false);
    expect((await del()).status).toBe(404);
  });

  it('未建档活实例不进会话列表：响应恒纯库行，archive/ids 过滤不合成占位', async () => {
    const instances = new AgentInstanceRepository(db);
    const mkRunning = (id: string): void => {
      instances.create({ id, projectId, harness: 'claude', executionMode: 'headless', workingDirectory: '/x', command: 'claude' });
      instances.markStatus(id, 'running');
    };
    // 已绑实例：真行在库（sess-bound）——任何查询形态都不再冒占位卡。
    mkRunning('wvi-bound');
    instances.bindSession('wvi-bound', 'sess-bound');
    seed('sess-bound', 'SessionStart');
    // 未绑实例（agy 起手）：同样不进列表（启动入口由前端从实例快照派生）。
    mkRunning('wvi-unbound');

    const read = async (q: string) =>
      (await (await get(`/sessions${q}`)).json()) as {
        sessions: Array<{ sessionId: string; placeholder?: boolean }>;
      };

    // 默认 / omit / ids 补丁：三种形态都不含 placeholder 行（截图双卡回归）。
    for (const q of ['', '?archive=omit', '?ids=sess-bound']) {
      const { sessions: rows } = await read(q);
      expect(rows.some((s) => s.placeholder === true)).toBe(false);
    }
    expect((await read('')).sessions.some((s) => s.sessionId === 'wvi-unbound')).toBe(false);

    // 绑定落定后真行照常返回（发送链 unboundInstanceOf 是另一条账，不受影响）。
    expect((await read('')).sessions.some((s) => s.sessionId === 'sess-bound')).toBe(true);
  });

  it('有活 headless 实例的会话不判收纳（真卡恒留主列表）', async () => {
    const instances = new AgentInstanceRepository(db);
    instances.create({ id: 'wvi-live', projectId, harness: 'agy', executionMode: 'headless', workingDirectory: '/x', command: 'agy' });
    instances.markStatus('wvi-live', 'running');
    instances.bindSession('wvi-live', 'sess-old');
    // 造一条远超收纳阈值的老会话（last_seen_at 拨老；archiveDays 默认 0 = 关，先开）。
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
      sessions: { archiveDays: 1 },
    });
    sessions.touch('sess-old', projectId);
    db.prepare(`UPDATE sessions SET last_seen_at = ? WHERE session_id = 'sess-old'`).run(
      new Date(Date.now() - 5 * 86_400_000).toISOString(),
    );

    const omit = (await (await get('/sessions?archive=omit')).json()) as {
      sessions: Array<{ sessionId: string }>;
    };
    expect(omit.sessions.some((s) => s.sessionId === 'sess-old')).toBe(true);
    const only = (await (await get('/sessions?archive=only')).json()) as {
      sessions: Array<{ sessionId: string; placeholder?: boolean }>;
    };
    expect(only.sessions.some((s) => s.sessionId === 'sess-old')).toBe(false);
    expect(only.sessions.some((s) => s.placeholder === true)).toBe(false);
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
  });
});

describe('daemon server /hooks/plugins API', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let root: string;
  let loader: WeavePluginLoader;

  const auth = { 'content-type': 'application/json' };
  const get = (p: string) => fetch(`http://127.0.0.1:${port}${p}`, { headers: auth });

  beforeAll(async () => {
    root = await mkdtemp(path.join(tmpdir(), 'weave-plugins-api-'));
    const dir = path.join(root, 'demo-plugin');
    const { mkdir, writeFile } = await import('node:fs/promises');
    await mkdir(path.join(dir, 'prompts'), { recursive: true });
    await writeFile(
      path.join(dir, 'weave-plugin.json'),
      JSON.stringify({
        manifestVersion: 1,
        id: 'demo-plugin',
        name: '演示插件',
        version: '1.0.0',
        rules: ['rules.json'],
      }),
    );
    await writeFile(
      path.join(dir, 'rules.json'),
      JSON.stringify([
        {
          name: '演示规则',
          source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
          handler: { type: 'inject', template: '演示 {file}' },
        },
      ]),
    );

    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    projects.register({ path: '/plug-proj', name: 'p', token: PROJECT_TOKEN, source: 'init' });
    const rules = new HookRuleRepository(db);
    const registry = new HookRuleRegistry(rules);
    loader = new WeavePluginLoader({
      rules,
      registry,
      states: new PluginStateRepository(db),
    });
    await loader.loadRoot(root, 'user', null);

    server = createWeaveServer({
      projects,
      port: 0,
      hookRegistry: registry,
      hookPlugins: loader,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    server.close();
    db.close();
    await rm(root, { recursive: true, force: true });
  });

  it('GET /hooks/plugins 列出 SPI 加载结果', async () => {
    const res = await get('/hooks/plugins');
    expect(res.status).toBe(200);
    const data = (await res.json()) as { plugins: Array<{ id: string; status: string; ruleCount: number }> };
    expect(data.plugins).toHaveLength(1);
    expect(data.plugins[0]).toMatchObject({ id: "demo-plugin", status: "active", ruleCount: 1 });
  });

  it('POST toggle 级联启停插件规则（404 未知插件）', async () => {
    const notFound = await fetch(`http://127.0.0.1:${port}/hooks/plugins/nope/toggle`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ enabled: false }),
    });
    expect(notFound.status).toBe(404);

    const ok = await fetch(`http://127.0.0.1:${port}/hooks/plugins/demo-plugin/toggle`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ enabled: false }),
    });
    expect(ok.status).toBe(200);

    const after = (await (await get('/hooks/plugins')).json()) as {
      plugins: Array<{ status: string }>;
    };
    expect(after.plugins[0]!.status).toBe('disabled');
    // 规则级联关闭
    const rules = (await (await get('/hooks/rules')).json()) as { rules: Array<{ enabled: boolean }> };
    expect(rules.rules.every((r) => r.enabled === false)).toBe(true);

    // 恢复
    await fetch(`http://127.0.0.1:${port}/hooks/plugins/demo-plugin/toggle`, {
      method: 'POST',
      headers: auth,
      body: JSON.stringify({ enabled: true }),
    });
    const restored = (await (await get('/hooks/rules')).json()) as { rules: Array<{ enabled: boolean }> };
    expect(restored.rules.every((r) => r.enabled === true)).toBe(true);
  });

  it('GET /hooks/plugins/:id/export → zip 字节流（按 loader 记录的 dir 定位）', async () => {
    const res = await get('/hooks/plugins/demo-plugin/export');
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toBe('application/zip');
    expect(res.headers.get('content-disposition')).toBe(
      'attachment; filename="demo-plugin.zip"; filename*=UTF-8\'\'demo-plugin.zip',
    );
    const buf = Buffer.from(await res.arrayBuffer());
    expect(buf.subarray(0, 4)).toEqual(Buffer.from([0x50, 0x4b, 0x03, 0x04]));

    const missing = await get('/hooks/plugins/nope/export');
    expect(missing.status).toBe(404);
  });

  it('GET /hooks/plugins/search → results（无 sources.json 时零 fetch 返回空）', async () => {
    const res = await get('/hooks/plugins/search?term=demo');
    expect(res.status).toBe(200);
    const data = (await res.json()) as { results: unknown[] };
    expect(data.results).toEqual([]);
  });
});
