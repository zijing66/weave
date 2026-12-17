import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest';
import { openDatabase } from '../../db/db.js';
import type { DatabaseSync } from 'node:sqlite';
import { ProjectRepository, type ProjectRow } from '../../repositories/projects.js';
import { HookRuleRepository } from '../../repositories/hook-rules.js';
import { HookDispatchRepository } from '../../repositories/hook-dispatches.js';
import { PluginStateRepository } from '../../repositories/plugin-states.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { HookRuleRegistry } from '../registry.js';
import { HookEventBus, type HookBusMessage } from '../bus.js';
import { HookDispatcher, type IngestContext } from '../dispatcher.js';
import { setDaemonSettingsDb, writeDaemonSettings } from '../../daemon/settings.js';
import { DISPATCH_MARKER } from '../match.js';
import type { NormalizedHookPayload } from '../types.js';

function payload(over: Partial<NormalizedHookPayload> = {}): NormalizedHookPayload {
  return {
    eventType: 'PostToolUse',
    toolName: 'Edit',
    toolInput: { file_path: 'D:\\proj\\docs\\guide.md' },
    toolResponse: { big: 'x'.repeat(100) },
    cwd: 'D:\\proj',
    transcriptPath: null,
    raw: {},
    ...over,
  };
}

describe('HookDispatcher', () => {
  let db: DatabaseSync;
  let projects: ProjectRepository;
  let project: ProjectRow;
  let hookEvents: HookEventRepository;
  let registry: HookRuleRegistry;
  let dispatches: HookDispatchRepository;
  let bus: HookEventBus;
  let messages: HookBusMessage[];
  let dispatcher: HookDispatcher;
  let fetchCalls: Array<{ url: string; init: RequestInit }>;
  let classifyCalls: Array<{ sessionId: string; prompt: string }>;
  let classifyImpl: (input: { sessionId: string; prompt: string }) => Promise<string | null>;

  /** 每次调用先落一条真实 hook_events 行（event_id 是外键），再构造 ctx。 */
  const ctx = (over: Partial<IngestContext> = {}): IngestContext => {
    const payload0 = payload(over.payload ?? {});
    const eventId = hookEvents.insert({
      projectId: project.id,
      source: 'claude',
      eventType: payload0.eventType,
      sessionId: over.sessionId ?? 's1',
      payload: JSON.stringify(payload0),
    });
    return {
      eventId,
      project,
      sessionId: 's1',
      payload: payload0,
      source: 'claude',
      ...over,
      payload: payload0,
    };
  };

  beforeEach(async () => {
    setDaemonSettingsDb(openDatabase(':memory:')); // 隔离真实用户配置
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    hookEvents = new HookEventRepository(db);
    project = projects.register({ path: 'D:\\proj', name: 'proj', token: 't1', source: 'init' });
    registry = new HookRuleRegistry(new HookRuleRepository(db));
    dispatches = new HookDispatchRepository(db);
    bus = new HookEventBus();
    messages = [];
    bus.subscribe((m) => messages.push(m));
    fetchCalls = [];
    classifyCalls = [];
    classifyImpl = async () => null;
    dispatcher = new HookDispatcher({
      registry,
      dispatches,
      bus,
      projects,
      sessions: new SessionRepository(db),
      fetchImpl: (async (url: URL | string, init?: RequestInit) => {
        fetchCalls.push({ url: String(url), init: init ?? {} });
        return new Response('ok', { status: 200 });
      }) as typeof fetch,
      classify: (input) => {
        classifyCalls.push(input);
        return classifyImpl(input);
      },
    });
  });

  afterEach(() => {
    setDaemonSettingsDb(null);
    db.close();
  });

  it('总开关关闭时整体短路：不匹配、不入池、不发事件', async () => {
    registry.create({
      name: 'r',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'inject', template: 'x {file}' },
    });
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: false },
    });

    const outcome = await dispatcher.onIngest(ctx());
    expect(outcome).toEqual({});
    expect(dispatches.list()).toHaveLength(0);
    expect(messages).toHaveLength(0);
  });

  it('inject：命中注入渲染 + 入池(injected) + 防递归标记 + bus 事件', async () => {
    registry.create({
      name: '文档更新',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      filter: { toolNames: ['Edit', 'Write'], pathGlobs: ['**/*.md'] },
      handler: { type: 'inject', template: '检查文档 {file}（规则 {rule}）' },
    });

    const outcome = await dispatcher.onIngest(ctx());
    // 模板 {file} 以 posix 归一渲染（跨平台指令文本）
    expect(outcome.additionalContext).toContain('检查文档 D:/proj/docs/guide.md');
    expect(outcome.additionalContext).toContain(`规则 文档更新`);
    expect(outcome.additionalContext).toContain(DISPATCH_MARKER);
    // 镜像内规则由 hook 本地渲染交付 → 不进 outbox（防重复注入）
    expect(outcome.deferred).toBeUndefined();

    const rows = dispatches.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'injected', mode: 'auto', sessionId: 's1' });
    expect(messages.some((m) => m.kind === 'rule.matched')).toBe(true);
    expect(messages.some((m) => m.kind === 'dispatch.created')).toBe(true);

    // 60s 去重：同 rule × session 第二次不入池
    const again = await dispatcher.onIngest(ctx());
    expect(again.additionalContext).toBeUndefined();
    expect(dispatches.list()).toHaveLength(1);
  });

  it('过滤：toolNames 与 pathGlobs 不命中则不触发；非白名单事件无 inject 候选', async () => {
    registry.create({
      name: 'md only',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      filter: { toolNames: ['Edit'], pathGlobs: ['**/*.md'] },
      handler: { type: 'inject', template: 'go' },
    });

    // 文件类型不符
    const ts = await dispatcher.onIngest(
      ctx({ payload: payload({ toolInput: { file_path: 'D\\proj\\src\\a.ts' } }) }),
    );
    expect(ts.additionalContext).toBeUndefined();
    // 工具不符
    const tool = await dispatcher.onIngest(
      ctx({ payload: payload({ toolName: 'Bash' }) }),
    );
    expect(tool.additionalContext).toBeUndefined();
    // 事件不符（无该事件候选）
    const ev = await dispatcher.onIngest(
      ctx({ payload: payload({ eventType: 'PreToolUse' }) }),
    );
    expect(ev.additionalContext).toBeUndefined();
    expect(dispatches.list()).toHaveLength(0);
  });

  it('项目归属：projectId=null 全局命中，scoped 规则只对本项目命中', async () => {
    const other = projects.register({ path: 'D:\\other', name: 'other', token: 't2', source: 'scan' });
    registry.create({
      name: 'global',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'inject', template: 'global' },
    });
    registry.create({
      name: 'scoped-other',
      projectId: other.id,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'inject', template: 'scoped' },
    });

    const outcome = await dispatcher.onIngest(ctx());
    expect(outcome.additionalContext).toContain('global');
    expect(outcome.additionalContext).not.toContain('scoped');
    expect(dispatches.list()).toHaveLength(1);
  });

  it('crossProjectOnly：路径落在其他已注册项目根下才命中', async () => {
    projects.register({ path: 'D:\\lib', name: 'lib', token: 't3', source: 'scan' });
    registry.create({
      name: 'cross',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      filter: { crossProjectOnly: true },
      handler: { type: 'inject', template: 'cross {file}' },
    });

    const outside = await dispatcher.onIngest(
      ctx({ payload: payload({ toolInput: { file_path: 'D:\\lib\\README.md' } }) }),
    );
    expect(outside.additionalContext).toContain('cross');
    // 未镜像规则（hook 本地裁决不了跨项目）：注入走 outbox 顺延
    expect(outside.deferred).toContain('cross');

    const inside = await dispatcher.onIngest(
      ctx({ payload: payload({ toolInput: { file_path: 'D:\\proj\\docs\\a.md' } }) }),
    );
    expect(inside.additionalContext).toBeUndefined();
    expect(inside.deferred).toBeUndefined();
  });

  it('log：只发 bus，不落 dispatch 行', async () => {
    registry.create({
      name: 'log-rule',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'log' },
      record: false,
    });
    const outcome = await dispatcher.onIngest(ctx());
    expect(outcome).toEqual({});
    expect(dispatches.list()).toHaveLength(0);
    expect(messages.filter((m) => m.kind === 'rule.matched')).toHaveLength(1);
  });

  it('manual：入池 pending、不注入；模板渲染 + 标记', async () => {
    registry.create({
      name: 'manual-rule',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'manual', template: '手动处理 {file}' },
    });
    const outcome = await dispatcher.onIngest(ctx());
    expect(outcome).toEqual({});
    const rows = dispatches.list();
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ status: 'pending', mode: 'manual' });
    expect(rows[0]!.prompt).toContain('手动处理 D:/proj/docs/guide.md');
    expect(rows[0]!.prompt).toContain(DISPATCH_MARKER);
  });

  it('webhook：异步出站，成功回写 succeeded，body 为事件摘要且带 HMAC 签名', async () => {
    registry.create({
      name: 'hook-out',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'webhook', url: 'https://example.com/ci', secret: 's3cret' },
    });
    const outcome = await dispatcher.onIngest(ctx());
    expect(outcome).toEqual({});
    expect(messages.some((m) => m.kind === 'dispatch.started')).toBe(true);

    // 等异步链完成（信号量 + fetch stub 立即返回）
    for (let i = 0; i < 50 && fetchCalls.length === 0; i++) await new Promise((r) => setTimeout(r, 10));
    expect(fetchCalls).toHaveLength(1);
    await new Promise((r) => setTimeout(r, 20));

    const rows = dispatches.list();
    expect(rows[0]!.status).toBe('succeeded');
    expect(rows[0]!.output).toBe('ok');
    const body = String(fetchCalls[0]!.init.body);
    const parsed = JSON.parse(body) as { ruleName: string; filePath: string; toolName: string };
    expect(parsed.ruleName).toBe('hook-out');
    expect(parsed.filePath).toBe('D:\\proj\\docs\\guide.md');
    // 不透传全量 toolResponse
    expect(body).not.toContain('xxxx');
    const headers = fetchCalls[0]!.init.headers as Record<string, string>;
    expect(headers['x-weave-signature']).toMatch(/^sha256=[0-9a-f]{64}$/);
    expect(messages.some((m) => m.kind === 'dispatch.finished' && m.status === 'succeeded')).toBe(true);
  });

  it('webhook：网络失败回写 failed，不抛出', async () => {
    dispatcher = new HookDispatcher({
      registry,
      dispatches,
      bus,
      projects,
      sessions: new SessionRepository(db),
      fetchImpl: (async () => {
        throw new Error('ECONNREFUSED');
      }) as typeof fetch,
    });
    registry.create({
      name: 'down',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
      handler: { type: 'webhook', url: 'https://example.com/x' },
    });
    await dispatcher.onIngest(ctx());
    for (let i = 0; i < 50 && dispatches.list()[0]?.status === 'running'; i++) {
      await new Promise((r) => setTimeout(r, 10));
    }
    const row = dispatches.list()[0]!;
    expect(row.status).toBe('failed');
    expect(row.error).toContain('ECONNREFUSED');
  });

  it('rename 双向：session_title diff 采纳外部改名；pending 交付即落定并广播', async () => {
    // 会话行由 server 路由 ingest 前 touch（单一 owner）——单测显式建行
    const sessions = new SessionRepository(db);
    sessions.touch('s1', project.id);
    // 无任何规则也要跑 rename 逻辑
    const first = await dispatcher.onIngest(ctx({ payload: payload({ raw: { session_title: '外部改名' } }) }));
    expect(first.sessionTitle).toBeUndefined();
    // applyReportedTitle 落定由 sessions 完成——经 repo 直接验证
    expect(sessions.getBySessionId('s1')?.title).toBe('外部改名');
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(1);

    // dashboard 挂 pending：title 立即更新（display 不代持旧名）
    sessions.setPendingTitle('s1', 'dashboard改名');
    expect(sessions.getBySessionId('s1')).toMatchObject({
      title: 'dashboard改名',
      pendingTitle: 'dashboard改名',
    });

    // 工具事件（无回执 = 旧 handler，且不携带 session_title 上报）：照常下发
    // sessionTitle 但不落定——pending 保留，等下一次携带上报的事件落定
    const tool = await dispatcher.onIngest(ctx({ payload: payload({ raw: {} }) }));
    expect(tool.sessionTitle).toBe('dashboard改名');
    expect(sessions.getBySessionId('s1')).toMatchObject({
      title: 'dashboard改名',
      pendingTitle: 'dashboard改名',
    });
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(1); // 未广播

    // 携带 session_title 上报的事件（UserPromptSubmit）：下发 + 落定 + 广播
    const ups = await dispatcher.onIngest(
      ctx({ payload: payload({ eventType: 'UserPromptSubmit', raw: { session_title: '旧名' } }) }),
    );
    expect(ups.sessionTitle).toBe('dashboard改名');
    expect(sessions.getBySessionId('s1')).toMatchObject({
      title: 'dashboard改名',
      pendingTitle: null,
    });
    const renamedEvents = messages.filter((m) => m.kind === 'session.renamed');
    expect(renamedEvents).toHaveLength(2);
    expect(renamedEvents[1]).toMatchObject({ sessionId: 's1', title: 'dashboard改名' });

    // 自纠兜底：会话若未真正应用改名，下一次上报的旧标题经 diff 通道改回
    await dispatcher.onIngest(
      ctx({ payload: payload({ eventType: 'UserPromptSubmit', raw: { session_title: '旧名' } }) }),
    );
    expect(sessions.getBySessionId('s1')).toMatchObject({ title: '旧名', pendingTitle: null });

    // pending 已清 → 后续事件不再下发 sessionTitle
    const third = await dispatcher.onIngest(
      ctx({ payload: payload({ eventType: 'UserPromptSubmit', raw: {} }) }),
    );
    expect(third.sessionTitle).toBeUndefined();

    // 交付回执臂（新 handler）：回执只在标题生效事件产生。工具事件的回执
    // （旧 handler 会带）不落定——Claude Code 对工具事件的 sessionTitle 下发
    // 即弃，落定即假清 pending、改名永不再投递
    sessions.setPendingTitle('s1', '中途改名');
    const staleToolAck = await dispatcher.onIngest(ctx({ deliveredTitle: '中途改名' }));
    expect(staleToolAck.sessionTitle).toBe('中途改名');
    expect(sessions.getBySessionId('s1')).toMatchObject({
      title: '中途改名',
      pendingTitle: '中途改名',
    });

    // 标题生效事件（UserPromptSubmit）的回执与 pending 同值 → 落定 + 广播
    await dispatcher.onIngest(
      ctx({ deliveredTitle: '中途改名', payload: payload({ eventType: 'UserPromptSubmit' }) }),
    );
    expect(sessions.getBySessionId('s1')).toMatchObject({ title: '中途改名', pendingTitle: null });
    // 前面已有 3 次广播（外部采纳 / UPS 落定 / 自纠改回），回执落定 = 第 4 次
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(4);

    // 回执与 pending 不同值（hook 之后用户又改过名）→ 旧回执作废，不落定
    sessions.setPendingTitle('s1', '再改一次');
    await dispatcher.onIngest(
      ctx({ deliveredTitle: '中途改名', payload: payload({ eventType: 'UserPromptSubmit' }) }),
    );
    expect(sessions.getBySessionId('s1')).toMatchObject({
      title: '再改一次',
      pendingTitle: '再改一次',
    });
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(4);
  });

  it('没有任何规则命中时返回空对象', async () => {
    expect(await dispatcher.onIngest(ctx())).toEqual({});
    expect(messages).toHaveLength(0);
  });

  it('titles 读方向：sessionTitleOf diff 采纳（TUI 改名反显）；pending 存在时只认同值', async () => {
    const sessions = new SessionRepository(db);
    sessions.touch('s1', project.id);
    let hostName: string | null = null;
    let titleCalls = 0;
    const dispatcher2 = new HookDispatcher({
      registry,
      dispatches,
      bus,
      projects,
      sessions,
      sessionTitleOf: (sessionId) => {
        expect(sessionId).toBe('s1');
        titleCalls += 1;
        return Promise.resolve(hostName);
      },
    });

    // 宿主侧无名 → null → 无动作
    await dispatcher2.onIngest(ctx());
    expect(sessions.getBySessionId('s1')?.title).toBeNull();
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(0);

    // TUI 改名 → 下一次事件 diff 采纳 + 广播
    hostName = 'codex测试';
    await dispatcher2.onIngest(ctx());
    expect(sessions.getBySessionId('s1')?.title).toBe('codex测试');
    const renamed = messages.filter((m) => m.kind === 'session.renamed');
    expect(renamed).toHaveLength(1);
    expect(renamed[0]).toMatchObject({ sessionId: 's1', title: 'codex测试' });

    // 同名幂等：不再广播
    await dispatcher2.onIngest(ctx());
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(1);

    // pending 存在（dashboard 挂起）→ 宿主名不同值被忽略（pending 更晚创建）
    sessions.setPendingTitle('s1', 'dashboard改名');
    hostName = '宿主名';
    await dispatcher2.onIngest(ctx());
    expect(sessions.getBySessionId('s1')).toMatchObject({
      title: 'dashboard改名',
      pendingTitle: 'dashboard改名',
    });
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(1);

    // 宿主名与 pending 同值 → 落定清 pending；title 无实际变化 → 不广播
    hostName = 'dashboard改名';
    await dispatcher2.onIngest(ctx());
    expect(sessions.getBySessionId('s1')).toMatchObject({ title: 'dashboard改名', pendingTitle: null });
    expect(messages.filter((m) => m.kind === 'session.renamed')).toHaveLength(1);
    expect(titleCalls).toBe(5);
  });

  it('titles 仲裁：注册表 nameSource=user/hook 时 hook 上报的滞后名不回写', async () => {
    const sessions = new SessionRepository(db);
    sessions.touch('s1', project.id);
    let hostName: string | null = null;
    let hostSource: string | null = null;
    const dispatcher2 = new HookDispatcher({
      registry,
      dispatches,
      bus,
      projects,
      sessions,
      sessionTitleOf: () => Promise.resolve(hostName),
      titleSourceOf: () => Promise.resolve(hostSource),
    });
    const reportedCtx = () => ({
      ...ctx(),
      payload: payload({
        eventType: 'UserPromptSubmit',
        raw: { session_title: '旧内存名' },
      }),
    });

    // derived 来源 → 上报名照常采纳
    hostSource = 'derived';
    await dispatcher2.onIngest(reportedCtx());
    expect(sessions.getBySessionId('s1')?.title).toBe('旧内存名');

    // user 来源（宿主内 /rename 已落盘）→ 滞后的上报名被压下
    sessions.touch('s1', project.id);
    hostName = '宿主侧新名';
    hostSource = 'user';
    await dispatcher2.onIngest(reportedCtx());
    expect(sessions.getBySessionId('s1')?.title).toBe('宿主侧新名');

    // hook 来源（weave 下发已生效）→ 旧内存名不再回写
    sessions.touch('s1', project.id);
    sessions.setPendingTitle('s1', '下发名');
    await dispatcher2.onIngest(reportedCtx());
    expect(sessions.getBySessionId('s1')).toMatchObject({ title: '下发名', pendingTitle: null });
  });

  it('titles 读方向：derived 派生名只填空、不覆盖已确认的标题', async () => {
    const sessions = new SessionRepository(db);
    sessions.touch('s1', project.id);
    let hostName: string | null = 'weave-60';
    const dispatcher2 = new HookDispatcher({
      registry,
      dispatches,
      bus,
      projects,
      sessions,
      sessionTitleOf: () => Promise.resolve(hostName),
      titleSourceOf: () => Promise.resolve('derived'),
    });

    // 还没名字 → 派生名填空（宿主侧唯一可读的名字）
    await dispatcher2.onIngest(ctx());
    expect(sessions.getBySessionId('s1')?.title).toBe('weave-60');

    // 改名落定（UPS 上报同值清 pending）后，宿主 resume 换了份新派生名 → 不许覆盖
    sessions.setPendingTitle('s1', '对话问题修复1129');
    await dispatcher2.onIngest({
      ...ctx(),
      payload: payload({ eventType: 'UserPromptSubmit', raw: { session_title: '对话问题修复1129' } }),
    });
    expect(sessions.getBySessionId('s1')).toMatchObject({
      title: '对话问题修复1129',
      pendingTitle: null,
    });
    hostName = 'weave-61';
    await dispatcher2.onIngest(ctx());
    expect(sessions.getBySessionId('s1')?.title).toBe('对话问题修复1129');
  });

  it('titles 读方向：注入面抛错不拦 ingest', async () => {
    const sessions = new SessionRepository(db);
    sessions.touch('s1', project.id);
    const dispatcher2 = new HookDispatcher({
      registry,
      dispatches,
      bus,
      projects,
      sessions,
      sessionTitleOf: () => Promise.reject(new Error('read failed')),
    });
    await expect(dispatcher2.onIngest(ctx())).resolves.toEqual({});
    expect(sessions.getBySessionId('s1')?.title).toBeNull();
  });

  describe('plugin 处理器分支', () => {
    /** 构造一个带 plugin host 的 dispatcher（复用既有 db/registry/bus）。 */
    const makeDispatcher = (handlers: Record<string, (c: unknown) => unknown>, config: Record<string, unknown> = {}): HookDispatcher =>
      new HookDispatcher({
        registry,
        dispatches,
        bus,
        projects,
        sessions: new SessionRepository(db),
        plugins: {
          getHandler: (pluginId, type) => {
            const fn = handlers[`${pluginId}:${type}`];
            return fn ? { type, execute: fn } : undefined;
          },
          getConfig: () => config,
        },
      });

    const createPluginRule = (timeoutMs?: number) =>
      registry.create({
        name: '插件规则',
        projectId: null,
        source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
        handler: { type: 'plugin', pluginId: 'demo', handlerType: 'lint' },
        ...(timeoutMs !== undefined ? { timeoutMs } : {}),
      });

    it('返回 prompt → 入池 pending（带防递归标记）+ dispatch.created', async () => {
      createPluginRule();
      const d = makeDispatcher({ 'demo:lint': () => ({ prompt: '插件指令' }) });
      const outcome = await d.onIngest(ctx());
      expect(outcome.additionalContext).toBeUndefined();

      const rows = dispatches.list();
      expect(rows).toHaveLength(1);
      expect(rows[0]).toMatchObject({ status: 'pending', mode: 'auto' });
      expect(rows[0].prompt).toContain('插件指令');
      expect(rows[0].prompt).toContain(DISPATCH_MARKER);
      expect(messages.some((m) => m.kind === 'dispatch.created')).toBe(true);
    });

    it('返回 additionalContext（白名单事件）→ 注入响应体；非白名单事件 → 丢弃', async () => {
      createPluginRule();
      const d = makeDispatcher({ 'demo:lint': () => ({ additionalContext: '插件注入' }) });
      const outcome = await d.onIngest(ctx());
      expect(outcome.additionalContext).toContain('插件注入');

      // PreToolUse 规则（plugin 类型允许非白名单事件挂载）→ 注入内容丢弃
      registry.create({
        name: 'pre 规则',
        projectId: null,
        source: { kind: 'hook-event', harness: 'claude', event: 'PreToolUse' },
        handler: { type: 'plugin', pluginId: 'demo', handlerType: 'lint' },
      });
      const off = await d.onIngest(ctx({ payload: payload({ eventType: 'PreToolUse' }) }));
      expect(off.additionalContext).toBeUndefined();
    });

    it('ctx 收到 config 与 logger；handler 抛异常/超时 → 静默跳过，不影响 ingest', async () => {
      createPluginRule(50);
      let seen: unknown;
      const d = makeDispatcher(
        {
          'demo:lint': (c) => {
            seen = c;
            throw new Error('boom');
          },
        },
        { threshold: 3 },
      );
      const outcome = await d.onIngest(ctx());
      expect(outcome).toEqual({}); // 异常吞掉，ingest 正常
      expect(dispatches.list()).toHaveLength(0);
      const ctxArg = seen as { config: Record<string, unknown>; logger: { error: (m: string) => void } };
      expect(ctxArg.config).toEqual({ threshold: 3 });
      expect(typeof ctxArg.logger.error).toBe('function');

      // 超时路径
      const slow = makeDispatcher({ 'demo:lint': () => new Promise((r) => setTimeout(r, 500)) });
      expect(await slow.onIngest(ctx())).toEqual({});
    });

    it('60s 去重：同 rule × session 第二次不重复执行', async () => {
      createPluginRule();
      let calls = 0;
      const d = makeDispatcher({
        'demo:lint': () => {
          calls++;
          return { prompt: 'p' };
        },
      });
      await d.onIngest(ctx());
      await d.onIngest(ctx());
      expect(calls).toBe(1);
      expect(dispatches.list()).toHaveLength(1);
    });

    it('PluginHost 未注入 / handler 未注册 → 跳过不报错', async () => {
      createPluginRule();
      const noHost = new HookDispatcher({
        registry,
        dispatches,
        bus,
        projects,
        sessions: new SessionRepository(db),
      });
      expect(await noHost.onIngest(ctx())).toEqual({});
      const emptyHost = makeDispatcher({});
      expect(await emptyHost.onIngest(ctx())).toEqual({});
      expect(dispatches.list()).toHaveLength(0);
    });
  });

  describe('插件项目启用门控（D3 effective）', () => {
    let states: PluginStateRepository;

    const makeGated = (): HookDispatcher =>
      new HookDispatcher({
        registry,
        dispatches,
        bus,
        projects,
        sessions: new SessionRepository(db),
        pluginStates: states,
      });

    /** 顶层 pluginId 的插件规则（loader 形）+ 一条普通规则做对照。 */
    const createRules = (withPlain = false): void => {
      registry.create({
        name: 'plugin-rule',
        projectId: null,
        source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
        handler: { type: 'inject', template: 'plugin-hit' },
        pluginId: 'demo-plugin',
      });
      if (withPlain) {
        registry.create({
          name: 'plain-rule',
          projectId: null,
          source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
          handler: { type: 'inject', template: 'plain-hit' },
        });
      }
    };

    beforeEach(() => {
      states = new PluginStateRepository(db);
    });

    it('未同步项目回落全局：states 开 → 命中（现状语义）', async () => {
      states.setEnabled('demo-plugin', true);
      createRules();
      const outcome = await makeGated().onIngest(ctx());
      expect(outcome.additionalContext).toContain('plugin-hit');
    });

    it('已同步未启用 → 不命中；非插件规则不受门控影响（fail-closed 只限插件规则）', async () => {
      states.setEnabled('demo-plugin', true);
      projects.setMeta(project.id, {
        plugins: { syncedAt: '2026-01-01T00:00:00.000Z', enabled: {} },
      });
      project = projects.getById(project.id)!;
      createRules(true);
      const outcome = await makeGated().onIngest(ctx());
      expect(outcome.additionalContext).toContain('plain-hit');
      expect(outcome.additionalContext).not.toContain('plugin-hit');
    });

    it('显式启用 → 命中（即使全局为关）', async () => {
      states.setEnabled('demo-plugin', false);
      projects.setMeta(project.id, {
        plugins: { syncedAt: null, enabled: { 'demo-plugin': true } },
      });
      project = projects.getById(project.id)!;
      createRules();
      const outcome = await makeGated().onIngest(ctx());
      expect(outcome.additionalContext).toContain('plugin-hit');
    });

    it('显式禁用 → 不命中（即使全局为开）', async () => {
      states.setEnabled('demo-plugin', true);
      projects.setMeta(project.id, {
        plugins: { syncedAt: null, enabled: { 'demo-plugin': false } },
      });
      project = projects.getById(project.id)!;
      createRules();
      const outcome = await makeGated().onIngest(ctx());
      expect(outcome.additionalContext).toBeUndefined();
      expect(dispatches.list()).toHaveLength(0);
    });

    it('反向闭环：全局关（loader 级联规则停用）+ 项目同步 + 显式开 → 命中', async () => {
      states.setEnabled('demo-plugin', false);
      projects.setMeta(project.id, {
        plugins: { syncedAt: '2026-01-01T00:00:00.000Z', enabled: { 'demo-plugin': true } },
      });
      project = projects.getById(project.id)!;
      // 全局关 → loader 级联把规则级 enabled 写 false（本批不动 plugin-loader，等值模拟）
      registry.create({
        name: 'plugin-rule',
        projectId: null,
        source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
        handler: { type: 'inject', template: 'plugin-hit' },
        pluginId: 'demo-plugin',
        enabled: false,
      });
      const outcome = await makeGated().onIngest(ctx());
      expect(outcome.additionalContext).toContain('plugin-hit');
    });

    it('项目无显式记录 → 规则级停用不被 effective 回落 true 复活（presets/规则级关语义保留）', async () => {
      // 无全局 plugin_states 行（presets 形）：effective 回落 true，但 rule.enabled 仍否决
      registry.create({
        name: 'plugin-rule',
        projectId: null,
        source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
        handler: { type: 'inject', template: 'plugin-hit' },
        pluginId: 'demo-plugin',
        enabled: false,
      });
      const outcome = await makeGated().onIngest(ctx());
      expect(outcome.additionalContext).toBeUndefined();
      expect(dispatches.list()).toHaveLength(0);
    });

    it('门控下非插件停用规则仍不命中（enabled 预滤语义不变）', async () => {
      registry.create({
        name: 'plain-off',
        projectId: null,
        source: { kind: 'hook-event', harness: 'claude', event: 'PostToolUse' },
        handler: { type: 'inject', template: 'plain-hit' },
        enabled: false,
      });
      const outcome = await makeGated().onIngest(ctx());
      expect(outcome.additionalContext).toBeUndefined();
      expect(dispatches.list()).toHaveLength(0);
    });
  });


  it('classify：Stop 回合过预筛 → 无头子 agent 判标签 → POST 到对应下游', async () => {
    registry.create({
      name: '发布判定',
      projectId: null,
      source: { kind: 'hook-event', harness: 'claude', event: 'Stop' },
      handler: {
        type: 'classify',
        prompt: '判断这一轮是否完成了发布，只输出 JSON {label}',
        prefilter: ['publish'],
        routes: [{ label: 'release', url: 'http://127.0.0.1:9/release-hook' }],
      },
    });
    classifyImpl = async () => '{"label":"release","reason":"npm publish"}';

    // 不含关键词的一轮：不 fork、不出站
    await dispatcher.onIngest(
      ctx({ payload: payload({ eventType: 'Stop', toolName: undefined, toolInput: undefined, raw: { last_assistant_message: '普通回复' } }) }),
    );
    await new Promise((r) => setTimeout(r, 10));
    expect(classifyCalls).toHaveLength(0);
    expect(fetchCalls).toHaveLength(0);

    // 含关键词：fork 判定 → 命中 route → POST
    await dispatcher.onIngest(
      ctx({ payload: payload({ eventType: 'Stop', toolName: undefined, toolInput: undefined, raw: { last_assistant_message: '已执行 npm publish 发布 0.1.3' } }) }),
    );
    await vi.waitFor(() => expect(fetchCalls).toHaveLength(1));
    expect(classifyCalls[0]!.prompt).toContain('npm publish');
    expect(fetchCalls[0]!.url).toBe('http://127.0.0.1:9/release-hook');
    const body = JSON.parse(String(fetchCalls[0]!.init.body));
    expect(body).toMatchObject({ label: 'release', ruleName: '发布判定' });
    await vi.waitFor(() => expect(dispatches.list()[0]?.status).toBe('succeeded'));
  });
});
