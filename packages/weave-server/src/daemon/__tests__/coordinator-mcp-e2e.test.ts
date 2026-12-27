import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
// homedir 隔离到临时目录：配置面的 user 档 / codex home 探测都不碰真本机文件
const paths = vi.hoisted(() => ({ home: '' }));
vi.mock('node:os', async (importOriginal) => ({
  ...(await importOriginal<typeof import('node:os')>()),
  homedir: () => paths.home,
}));
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createServer as netCreate } from 'node:net';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { createRuntimeRegistry } from '@weavecode/harness';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { MessageDeliverer } from '../../hooks/message-deliverer.js';
import { readPromptbox } from '../../hooks/promptbox.js';
import { createWeaveServer } from '../../daemon/server.js';
import { setDaemonSettingsDb, writeDaemonSettings } from '../../daemon/settings.js';
import { RpgRoleRepository, RpgGrowthRepository } from '../../rpg/roles.js';
import { COORDINATOR_DIRS } from '../../rpg/provisioning.js';
import type { ProjectOpener } from '../../daemon/opener.js';

/**
 * 协调者 MCP 全链验收（波门 C2 后验）：外部 agent 经内置 MCP 的协调者流程——
 * ① MCP weave-projects list_projects（基线可见项目集）→
 * ② REST POST /rpg/coordinator（协调者脚手架，幂等）→
 * ③ REST POST /rpg/roles（建角色 = 项目注册 + RPG 行）→
 * ④ REST new-session（角色会话起在角色项目目录，fake opener 不起真终端）→
 * ⑤ MCP weave-sessions send_message（层③ 入队，落 promptbox 即算送达链通）。
 * 终态断言：角色项目出现在 MCP list_projects、会话行落库、send_message 非 404。
 */
describe('协调者 MCP 全链（weave-projects → rpg → weave-sessions）', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let rolesRoot: string;
  let saRoot: string;
  let hooksTmp: string;
  let runDirs: string[];
  const tmpDirs: string[] = [];

  const rest = (method: string, url: string, body?: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/api${url}`, {
      method,
      headers: { 'content-type': 'application/json' },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });

  const mcp = async (serverPath: string, method: string, params?: unknown): Promise<any> => {
    const res = await fetch(`http://127.0.0.1:${port}${serverPath}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method, ...(params ? { params } : {}) }),
    });
    return res.json();
  };

  const mcpCall = async (serverPath: string, name: string, args: Record<string, unknown>) => {
    const body = await mcp(serverPath, 'tools/call', { name, arguments: args });
    if (body.result?.isError) throw new Error((body.result.content as Array<{ text: string }>)[0]?.text);
    return body.result.structuredContent;
  };

  beforeAll(async () => {
    paths.home = mkdtempSync(path.join(tmpdir(), 'weave-coord-mcp-home-'));
    tmpDirs.push(paths.home);
    // 超级代理仓根必须隔离：不传就落回真实数据目录，脚手架会往真实的仓里写文件
    // （2026-12-14 实测：本测试把真实仓的 .weave/token 换成了测试库的新值，活实例
    // 的 hook 事件从此整项目不入库）。
    saRoot = mkdtempSync(path.join(tmpdir(), 'weave-coord-mcp-sa-'));
    tmpDirs.push(saRoot);
    db = openDatabase(':memory:');
    setDaemonSettingsDb(db);
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    rolesRoot = mkdtempSync(path.join(tmpdir(), 'weave-coord-mcp-roles-'));
    tmpDirs.push(rolesRoot);
    hooksTmp = mkdtempSync(path.join(tmpdir(), 'weave-coord-mcp-hooks-'));
    tmpDirs.push(hooksTmp);
    runDirs = [];
    const opener: ProjectOpener = {
      openExplorer: async () => {},
      openTerminal: async () => {},
      runInTerminal: async (dir) => {
        runDirs.push(dir);
      },
    };
    const projects = new ProjectRepository(db);
    const sessions = new SessionRepository(db);
    // MCP 工具转发回自己的 REST（127.0.0.1:${ctx.port}）⇒ port 必须先探好再装
    const probe = netCreate();
    port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    server = createWeaveServer({
      projects,
      port,
      hookSessions: sessions,
      harnesses: createRuntimeRegistry(),
      opener,
      hooksDir: hooksTmp,
      rpgRoles: new RpgRoleRepository(db),
      rpgGrowth: new RpgGrowthRepository(db),
      rpgRolesRoot: rolesRoot,
      superagentRoot: saRoot,
      messageDeliverer: new MessageDeliverer({
        sessions,
        projects,
        hookEvents: new HookEventRepository(db),
        hooksDir: hooksTmp,
        // 判活全查不到（不猜）：新会话照常入队，也避开 codex PowerShell 探针
        livenessOf: () => new Map(),
      }),
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  });

  afterAll(async () => {
    server.close();
    db.close();
    setDaemonSettingsDb(null);
    paths.home = '';
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('① 基线：MCP weave-projects list_projects 走通', async () => {
    const listed = await mcp('/mcp/projects', 'tools/list');
    expect((listed.result.tools as Array<{ name: string }>).map((t) => t.name)).toContain('list_projects');
    const out = await mcpCall('/mcp/projects', 'list_projects', {});
    expect(out.projects).toEqual([]);
  });

  let roleProjectId = 0;
  let rolePath = '';
  let roleToken = '';

  it('② 协调者脚手架：POST /rpg/coordinator', async () => {
    const res = await rest('POST', '/rpg/coordinator');
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; created: string[]; rolesSeeded: number };
    expect(body.ok).toBe(true);
    expect(body.created).toEqual([...COORDINATOR_DIRS]);
    // 落在隔离根里，而不是真实数据目录下的超级代理仓
    expect(existsSync(path.join(saRoot, '.weave', 'token'))).toBe(true);
    // 幂等：再敲一次不炸
    const again = await rest('POST', '/rpg/coordinator');
    expect(again.status).toBe(200);
  });

  it('③ 建角色：POST /rpg/roles → 项目注册 + RPG 行', async () => {
    const res = await rest('POST', '/rpg/roles', { name: 'frontend-dev', archetype: '创造' });
    expect(res.status).toBe(201);
    const role = (await res.json()) as { projectId: number; path: string; reused: boolean };
    expect(role.reused).toBe(false);
    expect(path.dirname(role.path)).toBe(rolesRoot);
    roleProjectId = role.projectId;
    rolePath = role.path;
  });

  it('④ 角色会话起在角色项目目录：new-session（fake opener）', async () => {
    const res = await rest('POST', `/projects/${roleProjectId}/new-session`, { harness: 'claude' });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { ok: boolean; cwd: string };
    expect(body.cwd).toBe(rolePath);
    expect(runDirs).toEqual([rolePath]);
  });

  it('⑤ MCP weave-sessions send_message：非 404、入队落 promptbox', async () => {
    roleToken = new ProjectRepository(db).getByPath(rolePath)!.token;
    const sessionId = 'coord-e2e-1';
    // 送达链前提：会话行 + 该会话至少一条 hook 事件（harness 归属判定）
    new SessionRepository(db).touch(sessionId, roleProjectId);
    new HookEventRepository(db).insert({
      projectId: roleProjectId,
      source: 'claude',
      eventType: 'Stop',
      sessionId,
      payload: '{}',
    });

    const out = await mcpCall('/mcp/sessions', 'send_message', { sessionId, text: '开始干活' });
    expect(out).toMatchObject({ ok: true, status: 'pending' });
    expect(typeof out.messageId).toBe('string');

    const box = readPromptbox(hooksTmp, roleToken);
    expect(box).toHaveLength(1);
    expect(box[0]!.sessionId).toBe(sessionId);
    expect(box[0]!.text.endsWith('开始干活')).toBe(true);
  });

  it('终态：角色项目出现在 MCP list_projects（token 不出栈）', async () => {
    const out = await mcpCall('/mcp/projects', 'list_projects', {});
    const found = (out.projects as Array<Record<string, unknown>>).find((p) => p.id === roleProjectId);
    expect(found).toMatchObject({ name: 'frontend-dev', path: rolePath, source: 'init' });
    expect(found?.token).toBeUndefined();
    const sessionsOut = await mcpCall('/mcp/sessions', 'list_sessions', { projectId: roleProjectId });
    expect((sessionsOut.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId)).toContain(
      'coord-e2e-1',
    );
  });
});

describe('普通项目 MCP：项目 token 作用域 + 按需安装内置服务', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let auth: import('../dashboard-auth.js').AuthService;
  let projects: ProjectRepository;
  let p1: { id: number; token: string; path: string };
  let p2: { id: number; token: string; path: string };
  const tmpDirs: string[] = [];

  const call = async (
    reqPath: string,
    init: { method?: string; token?: string; body?: unknown } = {},
  ): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/api${reqPath}`, {
      method: init.method ?? 'GET',
      headers: {
        ...(init.token ? { authorization: `Bearer ${init.token}` } : {}),
        ...(init.body === undefined ? {} : { 'content-type': 'application/json' }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    });

  const mcpCall = async (serverPath: string, tool: string, args: Record<string, unknown>, token: string) => {
    const res = await fetch(`http://127.0.0.1:${port}${serverPath}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        accept: 'application/json, text/event-stream',
        authorization: `Bearer ${token}`,
      },
      body: JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'tools/call',
        params: { name: tool, arguments: args },
      }),
    });
    expect(res.status).toBe(200);
    const body = (await res.json()) as { result?: { structuredContent?: any; isError?: boolean } };
    return body.result?.structuredContent;
  };

  beforeAll(async () => {
    paths.home = mkdtempSync(path.join(tmpdir(), 'weave-proj-mcp-home-'));
    tmpDirs.push(paths.home);
    db = openDatabase(':memory:');
    setDaemonSettingsDb(db);
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    projects = new ProjectRepository(db);
    const dir1 = mkdtempSync(path.join(tmpdir(), 'weave-proj-mcp-p1-'));
    const dir2 = mkdtempSync(path.join(tmpdir(), 'weave-proj-mcp-p2-'));
    tmpDirs.push(dir1, dir2);
    for (const dir of [dir1, dir2]) {
      mkdirSync(path.join(dir, '.weave'), { recursive: true });
      writeFileSync(path.join(dir, '.weave', 'config.yaml'), 'harnesses: ["claude", "codex"]\n');
    }
    const r1 = projects.register({ path: dir1, name: 'p1', token: 'proj-token-1', source: 'init' });
    const r2 = projects.register({ path: dir2, name: 'p2', token: 'proj-token-2', source: 'init' });
    p1 = { id: r1.id, token: r1.token, path: dir1 };
    p2 = { id: r2.id, token: r2.token, path: dir2 };
    const sessions = new SessionRepository(db);
    sessions.touch('p1-sess', p1.id);
    sessions.touch('p2-sess', p2.id);

    const authDir = mkdtempSync(path.join(tmpdir(), 'weave-proj-mcp-auth-'));
    tmpDirs.push(authDir);
    const { AuthService } = await import('../dashboard-auth.js');
    auth = new AuthService({ authPath: path.join(authDir, 'auth.json') });
    auth.setPassword('proj-mcp-pass');

    const probe = netCreate();
    port = await new Promise<number>((resolve) => {
      probe.listen(0, '127.0.0.1', () => resolve((probe.address() as { port: number }).port));
    }).finally(() => new Promise<void>((resolve) => probe.close(() => resolve())));
    server = createWeaveServer({
      projects,
      port,
      hookSessions: sessions,
      harnesses: createRuntimeRegistry(),
      auth,
    });
    await new Promise<void>((resolve) => server.listen(port, '127.0.0.1', resolve));
  });

  afterAll(() => {
    server.close();
    setDaemonSettingsDb(null);
    db.close();
    paths.home = '';
    for (const dir of tmpDirs) rmSync(dir, { recursive: true, force: true });
  });

  it('无凭据 / 错 token 走认证门 401；项目 token 可调 /mcp 且项目作用域只回本项目', async () => {
    const anon = await fetch(`http://127.0.0.1:${port}/mcp/projects`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'tools/list' }),
    });
    expect(anon.status).toBe(401);
    expect((await call('/projects', { token: 'bad-token' })).status).toBe(401);

    const listed = await mcpCall('/mcp/projects', 'list_projects', {}, p1.token);
    expect((listed.projects as Array<{ id: number }>).map((p) => p.id)).toEqual([p1.id]);

    const sessionsOut = await mcpCall('/mcp/sessions', 'list_sessions', {}, p1.token);
    expect((sessionsOut.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId)).toEqual(['p1-sess']);
  });

  it('跨项目路径 403、跨项目会话 404；归档项目 token 409', async () => {
    expect((await call(`/projects/${p2.id}`, { token: p1.token })).status).toBe(403);
    expect((await call(`/projects/${p2.id}/hooks`, { token: p1.token })).status).toBe(403);
    expect((await call('/sessions/p2-sess/plan', { token: p1.token })).status).toBe(404);
    expect((await call('/projects', { token: p1.token })).status).toBe(200);

    const archived = projects.register({
      path: mkdtempSync(path.join(tmpdir(), 'weave-proj-mcp-arch-')),
      name: 'arch',
      token: 'arch-token',
      source: 'init',
    });
    tmpDirs.push(archived.path);
    projects.setArchived(archived.id, true);
    expect((await call('/projects', { token: archived.token })).status).toBe(409);
  });

  it('POST /projects/:id/mcp/builtin：按需装项目档，只带项目 Bearer；Claude 自动批准、Codex 落项目 config；拒绝 orchestration', async () => {
    const claude = await call(`/projects/${p1.id}/mcp/builtin`, {
      method: 'POST',
      token: p1.token,
      body: { name: 'weave-sessions', harness: 'claude' },
    });
    expect(claude.status).toBe(201);
    const mcpJson = JSON.parse(readFileSync(path.join(p1.path, '.mcp.json'), 'utf-8')) as {
      mcpServers: Record<string, { type?: string; url?: string; headers?: Record<string, string> }>;
    };
    expect(mcpJson.mcpServers['weave-sessions']).toEqual({
      type: 'http',
      url: `https://127.0.0.1:${port}/api/mcp/sessions`,
      headers: { authorization: `Bearer ${p1.token}` },
    });
    const claudeSettings = JSON.parse(
      readFileSync(path.join(p1.path, '.claude', 'settings.json'), 'utf-8'),
    ) as { enabledMcpjsonServers?: string[] };
    expect(claudeSettings.enabledMcpjsonServers).toContain('weave-sessions');

    const codex = await call(`/projects/${p1.id}/mcp/builtin`, {
      method: 'POST',
      token: p1.token,
      body: { name: 'weave-launch', harness: 'codex' },
    });
    expect(codex.status).toBe(201);
    const codexToml = readFileSync(path.join(p1.path, '.codex', 'config.toml'), 'utf-8');
    expect(codexToml).toContain('[mcp_servers.weave-launch]');
    expect(codexToml).toContain(`https://127.0.0.1:${port}/api/mcp/launch`);
    expect(codexToml).toContain(`authorization = "Bearer ${p1.token}"`);
    expect(codexToml).not.toContain('x-weave-local');

    const orchestration = await call(`/projects/${p1.id}/mcp/builtin`, {
      method: 'POST',
      token: p1.token,
      body: { name: 'weave-orchestration', harness: 'claude' },
    });
    expect(orchestration.status).toBe(400);
    expect(((await orchestration.json()) as { error: string }).error).toMatch(/superagent-only/);
  });

  it('安装/卸载 weave-architecture 时同步项目 instruction block', async () => {
    const claudeMd = path.join(p1.path, 'CLAUDE.md');
    const codexOverride = path.join(p1.path, 'AGENTS.override.md');

    const claude = await call(`/projects/${p1.id}/mcp/builtin`, {
      method: 'POST',
      token: p1.token,
      body: { name: 'weave-architecture', harness: 'claude' },
    });
    expect(claude.status).toBe(201);
    expect(readFileSync(claudeMd, 'utf-8')).toContain('<!-- weave-architecture:start -->');

    const codex = await call(`/projects/${p1.id}/mcp/builtin`, {
      method: 'POST',
      token: p1.token,
      body: { name: 'weave-architecture', harness: 'codex' },
    });
    expect(codex.status).toBe(201);
    expect(readFileSync(codexOverride, 'utf-8')).toContain('<!-- weave-architecture:start -->');

    const removeClaude = await call(`/projects/${p1.id}/uninstall`, {
      method: 'POST',
      token: p1.token,
      body: { category: 'mcp', name: 'weave-architecture', scope: 'project', harness: 'claude' },
    });
    expect(removeClaude.status).toBe(200);
    expect(readFileSync(claudeMd, 'utf-8')).toContain('<!-- weave-architecture:start -->');

    const removeCodex = await call(`/projects/${p1.id}/uninstall`, {
      method: 'POST',
      token: p1.token,
      body: { category: 'mcp', name: 'weave-architecture', scope: 'project', harness: 'codex' },
    });
    expect(removeCodex.status).toBe(200);
    expect(existsSync(claudeMd)).toBe(false);
    expect(existsSync(codexOverride)).toBe(false);
  });
});
