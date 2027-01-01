import { describe, it, expect, vi } from 'vitest';
// 配置面的 user 档落 <homedir>/.claude——homedir 隔离到临时目录，别碰真本机文件
const paths = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => paths.home,
}));
import { MCP_SERVERS, mcpServerForPath } from '../registry.js';
import { toolRequest as orchestrationToolRequest } from '../orchestration.js';
import { toolRequest as sessionsToolRequest, SESSIONS_TOOLS } from '../sessions.js';
import { toolRequest as projectsToolRequest, PROJECTS_TOOLS } from '../projects.js';
import { toolRequest as eventsToolRequest, EVENTS_TOOLS } from '../events.js';
import { toolRequest as launchToolRequest, LAUNCH_TOOLS } from '../launch.js';
import { callTool as notifyCallTool, toolRequest as notifyToolRequest, NOTIFY_TOOLS } from '../notify.js';
import { toolRequest as processInjectToolRequest, PROCESS_INJECT_TOOLS } from '../process-inject.js';

/**
 * MCP-1 对账测试（「及时更新」的机器侧底线）：每个工具转发的 path 必须命中
 * daemon 路由表——路由改名后 MCP 工具静默 404 是最可能发生的漂移形态。
 *
 * 手法 = 起真 daemon（createWeaveServer，测试夹具仓储），把每条
 * `toolRequest` 的 method+path 实际打一遍：命中路由 = 非 404；不命中 = 404，
 * 测试当场报出是哪个工具踩了哪条死路由。
 */
const SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
  list_orchestrations: {},
  get_orchestration: { id: 1 },
  create_orchestration: {
    name: 't',
    nodes: [{ id: 's', kind: 'session' }],
    edges: [{ id: 'e', from: 's', to: 's', text: 'x' }],
  },
  update_orchestration: { id: 1 },
  delete_orchestration: { id: 1 },
  trigger_orchestration: { id: 1 },
  list_runs: {},
  get_run: { id: 1 },
  cancel_run: { id: 1 },
  get_decision_model: {},
  judge_condition: { condition: 'does the output mention deployment?' },
};

const SESSION_SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
  list_sessions: {},
  get_session: { sessionId: 's1' },
  verify_session_target: { sessionId: 's1', expectedProjectId: 1 },
  send_message: { sessionId: 's1', text: 'hi' },
  get_message_status: { sessionId: 's1', messageId: 'm-1' },
  request_user_input: {
    title: 'Pick',
    fields: [{ id: 'mode', label: 'Mode', type: 'select', options: [{ value: 'a', label: 'A' }] }],
  },
  list_questions: {},
  answer_question: { sessionId: 's1', answers: [{ questionKey: 'q', options: [0] }] },
  interrupt_session: { sessionId: 's1' },
  watch_session: { sessionId: 's1', on: ['idle'] },
  get_session_edits: { sessionId: 's1' },
  get_session_activity: { sessionId: 's1' },
  set_model: { sessionId: 's1', model: 'sonnet' },
  set_effort: { sessionId: 's1', level: 'high' },
  resend_message: { sessionId: 's1', messageId: 'm-1' },
  dismiss_message: { sessionId: 's1', messageId: 'm-1' },
  send_side_question: { sessionId: 's1', question: 'hi' },
  list_side_questions: { sessionId: 's1' },
  get_plan: { sessionId: 's1' },
  list_commands: { sessionId: 's1' },
  open_terminal: { sessionId: 's1' },
  rename_session: { sessionId: 's1', title: 'fix login race' },
  search: { q: 'probe' },
  get_session_project_context: { sessionId: 's1' },
  save_session_project_context: { sessionId: 's1', revision: 0, projectIds: [] },
  consider_session_project_context: { sessionId: 's1', candidateProjectIds: [1] },
};

describe('MCP 注册表', () => {
  it('/mcp 裸路径指向编排（存量已装配置不断）', () => {
    const def = mcpServerForPath('/mcp');
    expect(def?.name).toBe('weave-orchestration');
    expect(def?.tools.length).toBe(11);
    expect(MCP_SERVERS.map((s) => s.path)).toContain('/mcp');
  });

  it('未知 /mcp/<server> 不命中注册表（server.ts 回 404）', () => {
    expect(mcpServerForPath('/mcp/nope')).toBeNull();
  });

  it('open_terminal：MCP 缺省 wait=true、显式 false 透传；open_terminal / send_message 描述载明等就绪', () => {
    expect(sessionsToolRequest('open_terminal', { sessionId: 's1' }).body).toEqual({ wait: true });
    expect(sessionsToolRequest('open_terminal', { sessionId: 's1', wait: false }).body).toEqual({ wait: false });
    expect(sessionsToolRequest('open_terminal', { sessionId: 's1', target: 't1' }).body).toEqual({
      target: 't1',
      wait: true,
    });
    const open = SESSIONS_TOOLS.find((t) => t.name === 'open_terminal')!;
    expect(open.description).toContain('SessionStart');
    expect(open.description).toContain('ack');
    const send = SESSIONS_TOOLS.find((t) => t.name === 'send_message')!;
    expect(send.description).toContain('SessionStart');
    expect(send.description).toContain('for same-agent sessions always use the host');
    expect(send.description).toContain('cross-machine, or the host');
    expect(send.description).toContain('verify_session_target');
    expect(send.description).toContain('expectedProjectId');
    expect(sessionsToolRequest('send_message', { sessionId: 's1', text: 'hi', expectedProjectId: 2 }).body).toMatchObject({
      expectedProjectId: 2,
    });
    expect(
      sessionsToolRequest('verify_session_target', { sessionId: 's1', expectedProjectId: 2, expectedProjectPath: '/repo/a' }).path,
    ).toBe('/sessions/s1/target-check?expectedProjectId=2&expectedProjectPath=%2Frepo%2Fa');
  });

  it('/mcp/sessions 指向 weave-sessions；工具面全量、各自带 outputSchema', () => {
    const def = mcpServerForPath('/mcp/sessions');
    expect(def?.name).toBe('weave-sessions');
    expect(def?.tools).toHaveLength(SESSIONS_TOOLS.length);
    expect(SESSIONS_TOOLS.map((t) => t.name)).toEqual([
      'list_sessions',
      'get_session',
      'verify_session_target',
      'send_message',
      'get_message_status',
      'request_user_input',
      'list_questions',
      'answer_question',
      'interrupt_session',
      'watch_session',
      'get_session_edits',
      'get_session_activity',
      'set_model',
      'set_effort',
      'resend_message',
      'dismiss_message',
      'send_side_question',
      'list_side_questions',
      'get_plan',
      'list_commands',
      'open_terminal',
      'rename_session',
      'search',
      'get_session_project_context',
      'save_session_project_context',
      'consider_session_project_context',
    ]);
    for (const tool of SESSIONS_TOOLS) {
      expect(tool.outputSchema.type, `${tool.name} outputSchema`).toBeTruthy();
    }
  });

  it('weave-sessions e2e：tools/list 出全量工具、list_sessions/get_session 走通真返回', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const projectDir = mkdtempSync(join(tmpdir(), 'weave-mcp-sessions-'));
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: projectDir, name: 'e2e', token: 't', source: 'init' }).id;
    const { SessionRepository } = await import('../../../repositories/sessions.js');
    const sessions = new SessionRepository(db);
    for (const id of ['s1', 's2']) sessions.touch(id, projectId);
    const { HookEventRepository } = await import('../../../repositories/hook-events.js');
    const { QuestionTracker } = await import('../../../hooks/question-tracker.js');
    const questionTracker = new QuestionTracker({ sessions, hookEvents: new HookEventRepository(db) });
    const { createServer: netCreate } = await import('node:net');
    const probe = netCreate();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const httpServer = createWeaveServer({ projects, port, hookSessions: sessions, questionTracker });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    const call = async (method: string, params?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/sessions`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      const listed = await call('tools/list');
      expect(listed.status).toBe(200);
      const names = (listed.body.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toHaveLength(SESSIONS_TOOLS.length);
      expect(names).toContain('send_message');

      const list = await call('tools/call', { name: 'list_sessions', arguments: {} });
      expect(list.status).toBe(200);
      const listedSessions = list.body.result.structuredContent?.sessions;
      expect(
        listedSessions ?? `isError: ${(list.body.result.content as Array<{ text: string }>)[0]?.text}`,
      ).toHaveLength(2);
      expect(listedSessions[0]).toMatchObject({ projectId, projectName: 'e2e', projectPath: projectDir });

      const got = await call('tools/call', { name: 'get_session', arguments: { sessionId: 's1' } });
      expect(got.body.result.structuredContent?.session?.sessionId).toBe('s1');
      expect(got.body.result.structuredContent?.session).toMatchObject({
        projectId,
        projectName: 'e2e',
        projectPath: projectDir,
      });

      const verified = await call('tools/call', {
        name: 'verify_session_target',
        arguments: { sessionId: 's1', expectedProjectId: projectId, expectedProjectPath: projectDir },
      });
      expect(verified.body.result.structuredContent).toMatchObject({
        ok: true,
        reason: 'ok',
        project: { id: projectId, name: 'e2e' },
      });
      const wrongProject = await call('tools/call', {
        name: 'verify_session_target',
        arguments: { sessionId: 's1', expectedProjectId: projectId + 100 },
      });
      expect(wrongProject.body.result.structuredContent).toMatchObject({
        ok: false,
        reason: 'project-id-mismatch',
      });
      const wrongPath = await call('tools/call', {
        name: 'verify_session_target',
        arguments: { sessionId: 's1', expectedProjectPath: '/definitely/other-project' },
      });
      expect(wrongPath.body.result.structuredContent).toMatchObject({
        ok: false,
        reason: 'project-path-mismatch',
      });

      const missing = await call('tools/call', { name: 'get_session', arguments: { sessionId: 'nope' } });
      expect(missing.body.result.isError).toBe(true);

      const questions = await call('tools/call', { name: 'list_questions', arguments: {} });
      expect(questions.body.result.structuredContent).toMatchObject({ questions: [] });

      const inputTool = (listed.body.result.tools as Array<{ name: string; _meta?: any }>).find(
        (t) => t.name === 'request_user_input',
      );
      expect(inputTool?._meta?.ui?.resourceUri).toBe('ui://weave/forms/request-user-input');
      const questionTool = (listed.body.result.tools as Array<{ name: string; _meta?: any }>).find(
        (t) => t.name === 'list_questions',
      );
      expect(questionTool?._meta?.ui?.resourceUri).toBe('ui://weave/forms/answer-questions');

      const resources = await call('resources/list');
      expect(resources.body.result.resources.map((r: { uri: string }) => r.uri)).toEqual([
        'ui://weave/forms/request-user-input',
        'ui://weave/forms/answer-questions',
      ]);
      const readInput = await call('resources/read', { uri: 'ui://weave/forms/request-user-input' });
      expect(readInput.body.result.contents[0]).toMatchObject({ mimeType: 'text/html;profile=mcp-app' });
      expect(readInput.body.result.contents[0].text).toContain('ui/initialize');
      const readQuestions = await call('resources/read', { uri: 'ui://weave/forms/answer-questions' });
      expect(readQuestions.body.result.contents[0].text).toContain('answer_question');
      const directInput = await call('tools/call', {
        name: 'request_user_input',
        arguments: {
          title: 'Pick',
          fields: [{ id: 'mode', label: 'Mode', type: 'select', options: [{ value: 'a', label: 'A' }] }],
        },
      });
      expect(directInput.body.result.structuredContent).toMatchObject({ ok: true, awaitingUser: true });

      // rename_session：写回 effectiveTitle（title 落 sessions.title + pending_title）
      const renamed = await call('tools/call', {
        name: 'rename_session',
        arguments: { sessionId: 's1', title: 'fix login race' },
      });
      const renamedSession = renamed.body.result.structuredContent?.session;
      expect(
        renamedSession ?? `isError: ${(renamed.body.result.content as Array<{ text: string }>)[0]?.text}`,
      ).toMatchObject({ sessionId: 's1', title: 'fix login race', pendingTitle: 'fix login race' });

      // rename_session：幂等——同名重复改名维持 pending（等 hook 确认才清，既有语义）
      const again = await call('tools/call', {
        name: 'rename_session',
        arguments: { sessionId: 's1', title: 'fix login race' },
      });
      expect(again.body.result.structuredContent?.session).toMatchObject({
        title: 'fix login race',
        pendingTitle: 'fix login race',
      });

      // rename_session：无效 title 拒绝（空串 400）
      const bad = await call('tools/call', {
        name: 'rename_session',
        arguments: { sessionId: 's1', title: '' },
      });
      expect(bad.body.result.isError).toBe(true);

      // rename_session：未知会话 404 → isError
      const unknown = await call('tools/call', {
        name: 'rename_session',
        arguments: { sessionId: 'nope', title: 'x' },
      });
      expect(unknown.body.result.isError).toBe(true);
    } finally {
      httpServer.close();
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('对账：weave-sessions 每个工具转发的请求都命中 daemon 路由（非 404）', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const projectDir = mkdtempSync(join(tmpdir(), 'weave-mcp-sessions-recon-'));
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    projects.register({ path: projectDir, name: 'recon', token: 't', source: 'init' });
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const httpServer = createWeaveServer({ projects, port: 0 });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    try {
      for (const tool of SESSIONS_TOOLS) {
        if (tool.name === 'request_user_input') continue;
        const req = sessionsToolRequest(tool.name, SESSION_SAMPLE_ARGS[tool.name] ?? {});
        const res = await fetch(`http://127.0.0.1:${port}/api${req.path}`, {
          method: req.method,
          headers: req.body === undefined ? {} : { 'content-type': 'application/json' },
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
        });
        // 404 = 路由表里没有这条 path；其余（200/201/400/409/503…）= 命中了路由
        expect(res.status, `tool "${tool.name}" -> ${req.method} ${req.path} is a dead route`)
          .not.toBe(404);
      }
    } finally {
      httpServer.close();
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('既有 /mcp 调用回归：tools/list 出 10 工具、tools/call 走通编排转发', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const projectDir = mkdtempSync(join(tmpdir(), 'weave-mcp-e2e-'));
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: projectDir, name: 'e2e', token: 't', source: 'init' }).id;
    const { OrchestrationRepository, OrchestrationRunRepository } = await import(
      '../../../repositories/orchestrations.js'
    );
    const { SessionRepository } = await import('../../../repositories/sessions.js');
    const sessions = new SessionRepository(db);
    for (const id of ['s1', 's2']) sessions.touch(id, projectId);
    // MCP 工具的转发目标 = deps.port（ctx.port）——先探一个空端口再起 server，
    // 让 deps.port 与实际监听一致（port:0 的随机分配拿不到 deps 里的回填）。
    const { createServer: netCreate } = await import('node:net');
    const probe = netCreate();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const httpServer = createWeaveServer({
      projects,
      port,
      orchestrations: new OrchestrationRepository(db),
      orchestrationRuns: new OrchestrationRunRepository(db),
      hookSessions: sessions,
    });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    const call = async (method: string, params?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      const listed = await call('tools/list');
      expect(listed.status).toBe(200);
      const names = (listed.body.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toContain('list_orchestrations');
      expect(names).toHaveLength(11); // 编排面 11 工具（重复 list_sessions 已收敛进 weave-sessions）

      const created = await call('tools/call', {
        name: 'create_orchestration',
        arguments: {
          name: 'recon',
          nodes: [{ id: 's1', kind: 'session' }, { id: 's2', kind: 'session' }],
          edges: [{ id: 'e1', from: 's1', to: 's2', text: 'x' }],
        },
      });
      expect(created.status).toBe(200);
      // 工具转发失败会在 isError 里（不是 structuredContent）——失败即断言失败并带出文本
      expect(
        created.body.result.structuredContent ??
          `isError: ${(created.body.result.content as Array<{ text: string }>)[0]?.text}`,
      ).toMatchObject({ ok: true });
      expect(created.body.result.structuredContent.orchestration.name).toBe('recon');

      const runs = await call('tools/call', { name: 'list_runs', arguments: {} });
      expect(runs.body.result.structuredContent).toMatchObject({ runs: [] });
    } finally {
      httpServer.close();
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('对账：每个工具转发的请求都命中 daemon 路由（非 404）', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const projectDir = mkdtempSync(join(tmpdir(), 'weave-mcp-recon-'));
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: projectDir, name: 'recon', token: 't', source: 'init' }).id;
    void projectId;
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const httpServer = createWeaveServer({ projects, port: 0 });
    await new Promise<void>((resolve) => httpServer.listen(0, '127.0.0.1', resolve));
    const port = (httpServer.address() as { port: number }).port;
    try {
      for (const tool of mcpServerForPath('/mcp')!.tools) {
        const req = orchestrationToolRequest(tool.name, SAMPLE_ARGS[tool.name] ?? {});
        const res = await fetch(`http://127.0.0.1:${port}/api${req.path}`, {
          method: req.method,
          headers: req.body === undefined ? {} : { 'content-type': 'application/json' },
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
        });
        // 404 = 路由表里没有这条 path；其余（200/201/400/409/503…）= 命中了路由
        expect(res.status, `tool "${tool.name}" -> ${req.method} ${req.path} is a dead route`)
          .not.toBe(404);
      }
    } finally {
      httpServer.close();
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('/mcp/projects 指向 weave-projects；工具面全量、各自带 outputSchema', () => {
    const def = mcpServerForPath('/mcp/projects');
    expect(def?.name).toBe('weave-projects');
    expect(def?.tools).toHaveLength(PROJECTS_TOOLS.length);
    expect(PROJECTS_TOOLS.map((t) => t.name)).toEqual([
      'list_projects',
      'get_project',
      'resolve_task_project',
      'get_config_catalog',
      'get_config',
      'set_config',
      'list_plugins',
      'install_plugin',
      'uninstall_plugin',
      'list_skills',
      'list_market_items',
      'new_session',
      'list_terminals',
      'set_terminal_visibility',
      'check_updates',
      'install_asset',
    ]);
    for (const tool of PROJECTS_TOOLS) {
      expect(tool.outputSchema.type, `${tool.name} outputSchema`).toBeTruthy();
    }
  });

  it('/mcp/events 指向 weave-events；工具面全量、各自带 outputSchema', () => {
    const def = mcpServerForPath('/mcp/events');
    expect(def?.name).toBe('weave-events');
    expect(def?.tools).toHaveLength(EVENTS_TOOLS.length);
    expect(EVENTS_TOOLS.map((t) => t.name)).toEqual([
      'list_events',
      'get_dashboard',
      'query_api_logs',
      'get_session_usage',
      'get_backup_status',
      'run_backup',
    ]);
    for (const tool of EVENTS_TOOLS) {
      expect(tool.outputSchema.type, `${tool.name} outputSchema`).toBeTruthy();
    }
  });

  it('内置 MCP 目录 = 八枚内置服务（user 档）', () => {
    expect(MCP_SERVERS.map((s) => s.path)).toEqual([
      '/mcp',
      '/mcp/sessions',
      '/mcp/projects',
      '/mcp/events',
      '/mcp/launch',
      '/mcp/notify',
      '/mcp/process-inject',
      '/mcp/architecture',
    ]);
  });

  it('领域卡片绑定：architecture/launch/notify 的工具带 _meta.ui.resourceUri 且服务端声明 resources', () => {
    const arch = mcpServerForPath('/mcp/architecture')!;
    expect(arch.resources?.map((r) => r.uri)).toEqual([
      'ui://weave/cards/architecture-proposal',
      'ui://weave/cards/runtime-evidence',
    ]);
    expect(arch.tools.find((t) => t.name === 'architecture_proposal_get')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://weave/cards/architecture-proposal',
    });
    expect(arch.tools.find((t) => t.name === 'architecture_runtime_evidence_list')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://weave/cards/runtime-evidence',
    });
    const launch = mcpServerForPath('/mcp/launch')!;
    expect(launch.resources?.map((r) => r.uri)).toEqual(['ui://weave/cards/launch-state']);
    expect(launch.tools.find((t) => t.name === 'launch_state')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://weave/cards/launch-state',
    });
    const notify = mcpServerForPath('/mcp/notify')!;
    expect(notify.resources?.map((r) => r.uri)).toEqual(['ui://weave/cards/notify-compose']);
    expect(notify.tools.find((t) => t.name === 'notify_compose')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://weave/cards/notify-compose',
    });
    const orchestration = mcpServerForPath('/mcp')!;
    expect(orchestration.resources?.map((r) => r.uri)).toEqual([
      'ui://weave/cards/orchestration-trigger',
      'ui://weave/cards/orchestration-run',
    ]);
    expect(orchestration.tools.find((t) => t.name === 'get_orchestration')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://weave/cards/orchestration-trigger',
    });
    expect(orchestration.tools.find((t) => t.name === 'get_run')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://weave/cards/orchestration-run',
    });
    const processInject = mcpServerForPath('/mcp/process-inject')!;
    expect(processInject.resources?.map((r) => r.uri)).toEqual(['ui://weave/cards/process-inject']);
    expect(processInject.tools.find((t) => t.name === 'process_inject_get')?._meta?.ui).toMatchObject({
      resourceUri: 'ui://weave/cards/process-inject',
    });
  });

  it('notify_compose 是纯卡片工具：直接返回 awaitingUser，不转发 REST', async () => {
    await expect(
      notifyCallTool({ port: 0, token: null }, 'notify_compose', { content: 'draft' }),
    ).resolves.toEqual({ ok: true, awaitingUser: true });
  });

  it('weave-projects e2e：tools/list 出 10 工具、list_projects/set_config 走通真返回', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const { mkdtempSync, mkdirSync, writeFileSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    // 配置面读真 homedir 下的 ~/.claude——mock 已把它隔离到临时目录
    const root = mkdtempSync(join(tmpdir(), 'weave-mcp-projects-'));
    const home = join(root, 'home');
    mkdirSync(home, { recursive: true });
    paths.home = home;
    const projectDir = join(root, 'proj');
    mkdirSync(join(projectDir, '.claude'), { recursive: true });
    writeFileSync(join(projectDir, '.claude', 'settings.json'), JSON.stringify({ model: 'opus' }), 'utf8');
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: projectDir, name: 'e2e', token: 't', source: 'init' }).id;
    const saDir = join(root, 'sa');
    mkdirSync(saDir, { recursive: true });
    const sa = projects.register({ path: saDir, name: 'SuperAgent', token: 'sa', source: 'init', superagent: true });
    const { createServer: netCreate } = await import('node:net');
    const probe = netCreate();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const httpServer = createWeaveServer({ projects, port });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    const call = async (method: string, params?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/projects`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      const listed = await call('tools/list');
      expect(listed.status).toBe(200);
      const names = (listed.body.result.tools as Array<{ name: string }>).map((t) => t.name);
      expect(names).toHaveLength(PROJECTS_TOOLS.length);
      expect(names).toContain('set_config');

      const list = await call('tools/call', { name: 'list_projects', arguments: {} });
      expect(list.status).toBe(200);
      const rows = list.body.result.structuredContent?.projects;
      expect(rows ?? `isError: ${(list.body.result.content as Array<{ text: string }>)[0]?.text}`).toHaveLength(2);
      expect(rows.find((r: { id: number }) => r.id === projectId)?.path).toBe(projectDir);
      expect(rows[0].token).toBeUndefined();
      const byQuery = await call('tools/call', {
        name: 'list_projects',
        arguments: { query: 'superagent' },
      });
      expect(byQuery.body.result.structuredContent.projects.map((p: { id: number }) => p.id)).toEqual([sa.id]);
      const byPath = await call('tools/call', {
        name: 'list_projects',
        arguments: { query: 'e2e' },
      });
      expect(byPath.body.result.structuredContent.projects.map((p: { id: number }) => p.id)).toEqual([projectId]);
      const normalOnly = await call('tools/call', {
        name: 'list_projects',
        arguments: { superagent: false },
      });
      expect(normalOnly.body.result.structuredContent.projects.map((p: { id: number }) => p.id)).toEqual([projectId]);
      const saOnly = await call('tools/call', {
        name: 'list_projects',
        arguments: { superagent: true },
      });
      expect(saOnly.body.result.structuredContent.projects.map((p: { id: number }) => p.id)).toEqual([sa.id]);

      const got = await call('tools/call', { name: 'get_project', arguments: { projectId } });
      expect(got.body.result.structuredContent?.project?.id).toBe(projectId);

      const missing = await call('tools/call', { name: 'get_project', arguments: { projectId: 999 } });
      expect(missing.body.result.isError).toBe(true);

      const read = await call('tools/call', {
        name: 'get_config',
        arguments: { harness: 'claude', file: 'project', projectId },
      });
      expect(read.body.result.structuredContent).toMatchObject({ values: { model: 'opus' } });

      const write = await call('tools/call', {
        name: 'set_config',
        arguments: { harness: 'claude', file: 'project', projectId, values: { model: 'sonnet' } },
      });
      expect(write.body.result.structuredContent).toMatchObject({ values: { model: 'sonnet' } });
    } finally {
      paths.home = '';
      httpServer.close();
      db.close();
      rmSync(root, { recursive: true, force: true });
    }
  });

  it('weave-events e2e：tools/list 出 4 工具、get_dashboard/list_events 走通真返回、outputSchema 断言', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const { DashboardRateCache } = await import('../../../hooks/dashboard-rate.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const projectDir = mkdtempSync(join(tmpdir(), 'weave-mcp-events-'));
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: projectDir, name: 'e2e', token: 't', source: 'init' }).id;
    const { HookEventRepository } = await import('../../../repositories/hook-events.js');
    const hookEvents = new HookEventRepository(db);
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'UserPromptSubmit',
      sessionId: 's1',
      payload: JSON.stringify({ raw: { prompt: 'hi' } }),
    });
    const { SessionRepository } = await import('../../../repositories/sessions.js');
    const sessions = new SessionRepository(db);
    sessions.touch('s1', projectId);
    const { createServer: netCreate } = await import('node:net');
    const probe = netCreate();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const httpServer = createWeaveServer({ projects, port, hookEvents, hookSessions: sessions, dashboardRate: new DashboardRateCache() });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    const call = async (method: string, params?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/events`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      const listed = await call('tools/list');
      expect(listed.status).toBe(200);
      const tools = listed.body.result.tools as Array<{ name: string; outputSchema: Record<string, unknown> }>;
      expect(tools).toHaveLength(EVENTS_TOOLS.length);
      for (const t of tools) expect(t.outputSchema.type).toBeTruthy();

      const dash = await call('tools/call', { name: 'get_dashboard', arguments: {} });
      expect(dash.status).toBe(200);
      expect(
        dash.body.result.structuredContent?.totals ?? `isError: ${(dash.body.result.content as Array<{ text: string }>)[0]?.text}`,
      ).toMatchObject({ projects: 1, events: 1 });
      expect(Array.isArray(dash.body.result.structuredContent?.series)).toBe(true);

      const events = await call('tools/call', { name: 'list_events', arguments: { projectId } });
      const rows = events.body.result.structuredContent?.events;
      expect(rows ?? `isError: ${(events.body.result.content as Array<{ text: string }>)[0]?.text}`).toHaveLength(1);
      expect(rows[0]).toMatchObject({ eventType: 'UserPromptSubmit', sessionId: 's1' });

      const usage = await call('tools/call', { name: 'get_session_usage', arguments: { sessionId: 's1' } });
      expect(usage.body.result.structuredContent).toMatchObject({ supported: false, usage: null });
    } finally {
      httpServer.close();
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('weave-launch e2e：tools/list 出全量工具、launch_create/launch_state 走通真返回', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const projectDir = mkdtempSync(join(tmpdir(), 'weave-mcp-launch-'));
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: projectDir, name: 'e2e', token: 't', source: 'init' }).id;
    const { createServer: netCreate } = await import('node:net');
    const probe = netCreate();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const httpServer = createWeaveServer({ projects, port });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    const call = async (method: string, params?: unknown): Promise<{ status: number; body: any }> => {
      const res = await fetch(`http://127.0.0.1:${port}/mcp/launch`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
        body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
      });
      return { status: res.status, body: await res.json() };
    };
    try {
      const listed = await call('tools/list');
      expect(listed.status).toBe(200);
      const tools = listed.body.result.tools as Array<{ name: string; outputSchema: Record<string, unknown> }>;
      expect(tools).toHaveLength(LAUNCH_TOOLS.length);
      expect(tools.map((t) => t.name)).toEqual([
        'launch_state',
        'launch_sandbox_capabilities',
        'launch_create',
        'launch_update',
        'launch_delete',
        'launch_run',
        'launch_stop',
      ]);
      for (const t of tools) expect(t.outputSchema.type).toBeTruthy();

      const created = await call('tools/call', {
        name: 'launch_create',
        arguments: { projectId, name: 'dev server', command: 'pnpm dev', target: 'web' },
      });
      const entry = created.body.result.structuredContent?.entry;
      expect(entry ?? `isError: ${(created.body.result.content as Array<{ text: string }>)[0]?.text}`)
        .toMatchObject({ name: 'dev server', command: 'pnpm dev', target: 'web', autostart: false, sandbox: 'none' });

      const state = await call('tools/call', { name: 'launch_state', arguments: { projectId } });
      const rows = state.body.result.structuredContent?.entries;
      expect(rows ?? `isError: ${(state.body.result.content as Array<{ text: string }>)[0]?.text}`).toHaveLength(1);
      expect(rows[0].entry.id).toBe(entry.id);
      expect(rows[0].history).toEqual([]);
    } finally {
      httpServer.close();
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });

  it('对账：weave-projects / weave-events / weave-launch / weave-notify / weave-process-inject 每个工具转发的请求都命中 daemon 路由（非 404）', { timeout: 30_000 }, async () => {
    const { openDatabase } = await import('../../../db/db.js');
    const { ProjectRepository } = await import('../../../repositories/projects.js');
    const { NotifyChannelRepository } = await import('../../../repositories/notify-channels.js');
    const { createWeaveServer } = await import('../../../daemon/server.js');
    const { mkdtempSync, rmSync } = await import('node:fs');
    const { tmpdir } = await import('node:os');
    const { join } = await import('node:path');

    const projectDir = mkdtempSync(join(tmpdir(), 'weave-mcp-pe-recon-'));
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: projectDir, name: 'recon', token: 't', source: 'init' }).id;
    void projectId;
    const { createServer: netCreate } = await import('node:net');
    const probe = netCreate();
    const port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    const httpServer = createWeaveServer({ projects, port });
    await new Promise<void>((resolve) => httpServer.listen(port, '127.0.0.1', resolve));
    const PROJECT_SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
      list_projects: {},
      get_project: { projectId },
      resolve_task_project: { path: projectDir },
      get_config_catalog: { harness: 'claude' },
      get_config: { harness: 'claude', file: 'project', projectId },
      set_config: { harness: 'claude', file: 'project', projectId, values: {} },
      list_plugins: {},
      install_plugin: { src: 'x' },
      uninstall_plugin: { pluginId: 'p' },
      list_skills: { projectId },
      list_market_items: {},
      new_session: { projectId, harness: 'claude' },
      list_terminals: { projectId },
      set_terminal_visibility: { projectId, visibility: 'show' },
      check_updates: { projectId },
      install_asset: { projectId, category: 'skill', name: 'x', scope: 'project', source: 'x' },
    };
    const EVENT_SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
      list_events: { projectId },
      get_dashboard: {},
      query_api_logs: {},
      get_session_usage: { sessionId: 's1' },
      get_backup_status: {},
      run_backup: { includeHistory: false },
    };
    const LAUNCH_SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
      launch_state: { projectId },
      launch_sandbox_capabilities: { projectId },
      launch_create: { projectId, name: 'x', command: 'echo hi' },
      launch_update: { projectId, entryId: 'le-x', name: 'y' },
      launch_delete: { projectId, entryId: 'le-x' },
      launch_run: { projectId, entryId: 'le-x' },
      launch_stop: { projectId, instanceId: 'wlp-x' },
    };
    const NOTIFY_SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
      notify_channels: {},
      notify_test: { channelId: 'nc-x' },
      notify_send_email: { to: 'a@example.com', subject: 's', body: 'b' },
      notify_send: { content: 'probe' },
      notify_channel_save: { kind: 'wecom', name: 'recon-save', config: { url: 'https://qy.example' } },
      notify_scope_get: { projectId },
      notify_scope_set: { projectId, channelIds: [] },
      notify_capabilities: {},
    };
    const PROCESS_INJECT_SAMPLE_ARGS: Record<string, Record<string, unknown>> = {
      process_inject_get: {},
      process_inject_save: { enabled: true, rules: [] },
      process_inject_reset_builtins: {},
    };
    try {
      // launch 对账要真 entryId（业务 404 与死路由 404 不可分）：先落两条真条目
      const entryIds: string[] = [];
      for (const name of ['recon-a', 'recon-b']) {
        const req = launchToolRequest('launch_create', { projectId, name, command: 'echo hi' });
        const res = await fetch(`http://127.0.0.1:${port}/api${req.path}`, {
          method: req.method,
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(req.body),
        });
        entryIds.push(((await res.json()) as { entry: { id: string } }).entry.id);
      }
      LAUNCH_SAMPLE_ARGS.launch_update = { projectId, entryId: entryIds[0], name: 'y' };
      LAUNCH_SAMPLE_ARGS.launch_run = { projectId, entryId: entryIds[0] };
      LAUNCH_SAMPLE_ARGS.launch_delete = { projectId, entryId: entryIds[1] };
      // notify 对账要真 channelId（测试发送/删除 404 与死路由 404 不可分）：先落真通道
      const notifyChannels = new NotifyChannelRepository(db);
      NOTIFY_SAMPLE_ARGS.notify_test = { channelId: notifyChannels.create({ kind: 'wecom', name: 'recon', config: { url: 'https://qy.example' } }).id };
      NOTIFY_SAMPLE_ARGS.notify_channel_delete = { id: notifyChannels.create({ kind: 'wecom', name: 'recon-del', config: { url: 'https://qy.example' } }).id };
      for (const [toolRequest, sample, tools] of [
        [projectsToolRequest, PROJECT_SAMPLE_ARGS, PROJECTS_TOOLS],
        [eventsToolRequest, EVENT_SAMPLE_ARGS, EVENTS_TOOLS],
        [launchToolRequest, LAUNCH_SAMPLE_ARGS, LAUNCH_TOOLS],
        [notifyToolRequest, NOTIFY_SAMPLE_ARGS, NOTIFY_TOOLS],
        [processInjectToolRequest, PROCESS_INJECT_SAMPLE_ARGS, PROCESS_INJECT_TOOLS],
      ] as const) {
        for (const tool of tools) {
          if (tool.name === 'notify_compose') continue;
          const req = toolRequest(tool.name, sample[tool.name] ?? {});
          const res = await fetch(`http://127.0.0.1:${port}/api${req.path}`, {
            method: req.method,
            headers: req.body === undefined ? {} : { 'content-type': 'application/json' },
            body: req.body === undefined ? undefined : JSON.stringify(req.body),
          });
          // 404 = 路由表里没有这条 path；其余（200/201/400/409/503…）= 命中了路由
          expect(res.status, `tool "${tool.name}" -> ${req.method} ${req.path} is a dead route`)
            .not.toBe(404);
        }
      }
    } finally {
      httpServer.close();
      db.close();
      rmSync(projectDir, { recursive: true, force: true });
    }
  });
});
