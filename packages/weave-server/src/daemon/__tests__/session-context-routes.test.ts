import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { createRuntimeRegistry } from '@weavecode/harness';
import { openDatabase } from '../../db/db.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { handleHooksRoutes } from '../hooks-routes.js';
import { handleProjectNewSessionRoute } from '../routes/projects/session-start.js';
import { SessionProjectContextService, sessionContextReadState } from '../session-context.js';
import { setDaemonSettingsDb, writeDaemonSettings } from '../settings.js';
import { runWithCallerAuth, runWithCallerScope } from '../caller-scope.js';
import type { WeaveServerDeps } from '../server.js';

describe('会话跨项目元信息路由与 new-session 接入', () => {
  let db: ReturnType<typeof openDatabase>;
  let root: string;
  let projects: ProjectRepository;
  let sessions: SessionRepository;
  let events: HookEventRepository;
  let contextSvc: SessionProjectContextService;
  let deps: WeaveServerDeps;
  let host: { id: number; path: string };
  let primary: { id: number; path: string };
  let related: { id: number; path: string };
  let ordinary: { id: number; path: string };
  let openerCalls: number;

  const call = async (
    path: string,
    opts: { method?: string; body?: unknown } = {},
  ): Promise<{ status: number; body: any }> => {
    const method = opts.method ?? (opts.body === undefined ? 'GET' : 'POST');
    const req = Readable.from([
      Buffer.from(opts.body === undefined ? '' : JSON.stringify(opts.body)),
    ]) as unknown as IncomingMessage;
    req.method = method;
    let bodyOut: unknown = null;
    const res = {
      statusCode: 0,
      setHeader: () => {},
      writeHead: (code: number, headers?: Record<string, string>) => {
        res.statusCode = code;
        void headers;
      },
      end: (chunk?: unknown) => {
        bodyOut = typeof chunk === 'string' ? JSON.parse(chunk) : chunk;
      },
    } as unknown as ServerResponse;
    const url = new URL(path, 'http://x');
    const handled = await handleHooksRoutes(req, res, deps, url.pathname, url);
    if (!handled) {
      await handleProjectNewSessionRoute(req, res, deps, url.pathname);
    }
    return { status: (res as unknown as { statusCode: number }).statusCode, body: bodyOut };
  };

  const makeProject = (name: string, superagent = false): { id: number; path: string } => {
    const dir = mkdtempSync(join(root, `p-${name}-`));
    mkdirSync(join(dir, '.weave'), { recursive: true });
    writeFileSync(join(dir, '.weave', 'config.yaml'), 'harnesses: ["claude"]\n');
    const row = projects.register({
      path: dir,
      name,
      token: `tok-${name}`,
      source: 'init',
      superagent,
    });
    return { id: row.id, path: dir };
  };

  beforeEach(async () => {
    db = openDatabase(':memory:');
    root = mkdtempSync(join(tmpdir(), 'weave-ctx-routes-'));
    projects = new ProjectRepository(db);
    sessions = new SessionRepository(db);
    events = new HookEventRepository(db);
    contextSvc = new SessionProjectContextService(db, { dataDir: root, projects });
    host = makeProject('host', true);
    primary = makeProject('primary');
    related = makeProject('related');
    ordinary = makeProject('ordinary');
    openerCalls = 0;
    setDaemonSettingsDb(db);
    await writeDaemonSettings({ terminal: { preset: 'auto', customCommand: '' } });
    deps = {
      projects,
      port: 0,
      harnesses: createRuntimeRegistry(),
      hookSessions: sessions,
      hookEvents: events,
      sessionContexts: contextSvc,
      dataBus: { emit: () => {} },
      opener: {
        openExplorer: async () => {},
        openTerminal: async () => {},
        runInTerminal: async () => {
          openerCalls++;
          return undefined as never;
        },
      },
    } as unknown as WeaveServerDeps;
  });

  afterEach(() => {
    setDaemonSettingsDb(null);
    db.close();
    rmSync(root, { recursive: true, force: true });
  });

  it('GET/PUT：unconfigured → legacy revision0 建行；CAS 冲突 409；校验主仓/越权/范围', async () => {
    sessions.touch('s1', host.id);
    events.insert({ projectId: host.id, source: 'claude', eventType: 'SessionStart', sessionId: 's1', payload: '{}' });
    const before = await call('/sessions/s1/project-context');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ state: 'unconfigured', revision: 0, primary: null, projects: [] });
    const put = await call('/sessions/s1/project-context', {
      method: 'PUT',
      body: { revision: 0, projectIds: [related.id, related.id] },
    });
    expect(put.status).toBe(200);
    expect(put.body).toMatchObject({ state: 'configured', revision: 1 });
    expect(put.body.projects).toEqual([
      { id: related.id, name: 'related', root: related.path, available: true },
    ]);
    expect(JSON.stringify(put.body)).not.toContain('tok-related');
    const conflict = await call('/sessions/s1/project-context', {
      method: 'PUT',
      body: { revision: 0, projectIds: [] },
    });
    expect(conflict.status).toBe(409);
    expect(conflict.body).toMatchObject({ error: 'revision_conflict', currentRevision: 1 });
    // 主仓不可写入 projectIds
    contextSvc.create({
      sessionId: 's-primary',
      hostProjectId: host.id,
      harness: 'claude',
      primaryProjectId: primary.id,
    });
    sessions.touch('s-primary', host.id);
    const includesPrimary = await call('/sessions/s-primary/project-context', {
      method: 'PUT',
      body: { revision: 1, projectIds: [primary.id] },
    });
    expect(includesPrimary.status).toBe(400);
    // 普通项目会话：GET 返回只读派生视图（当前项目即项目），PUT 仍 409
    sessions.touch('s-ordinary', ordinary.id);
    const ordinaryView = await call('/sessions/s-ordinary/project-context');
    expect(ordinaryView.status).toBe(200);
    expect(ordinaryView.body).toMatchObject({
      state: 'configured',
      derived: true,
      revision: 0,
      projects: [],
      primary: { id: ordinary.id, name: 'ordinary', available: true },
    });
    const unsupported = await call('/sessions/s-ordinary/project-context', {
      method: 'PUT',
      body: { revision: 0, projectIds: [] },
    });
    expect(unsupported.status).toBe(409);
    expect(unsupported.body.error).toBe('project_context_unsupported');
    // project-token 写权限 / scope
    const forbidden = await runWithCallerAuth('project-token', () =>
      runWithCallerScope({ scopeProjects: [ordinary.id] }, () =>
        call('/sessions/s1/project-context', {
          method: 'PUT',
          body: { revision: 1, projectIds: [] },
        }),
      ),
    );
    expect(forbidden.status).toBe(403);
    const forbiddenGet = await runWithCallerScope({ scopeProjects: [ordinary.id] }, () =>
      call('/sessions/s1/project-context'),
    );
    expect(forbiddenGet.status).toBe(403);
    // 超范围目标项目 403（宿主项目在 scope 内、目标项目不在）
    const forbiddenTarget = await runWithCallerAuth('project-token', () =>
      runWithCallerScope({ scopeProjects: [host.id] }, () =>
        call('/sessions/s1/project-context', {
          method: 'PUT',
          body: { revision: 1, projectIds: [ordinary.id] },
        }),
      ),
    );
    expect(forbiddenTarget.status).toBe(403);
  });

  it('new-session：superagent 主仓校验、worktree 409、operation 幂等不二次 spawn、pending 查询', async () => {
    const base = await call(`/projects/${host.id}/new-session`, { body: {} });
    expect(base.status).toBe(200);
    const ctx = base.body.projectContext as { state: string; revision: number; operationId: string };
    expect(ctx).toMatchObject({ state: 'empty', revision: 1 });
    const opId = ctx.operationId;
    expect(typeof opId).toBe('string');
    // 同一 operationId 重放返回同一结果，不再 spawn
    const callsBefore = openerCalls;
    const replay = await call(`/projects/${host.id}/new-session`, {
      body: { operationId: opId },
    });
    expect(replay.status).toBe(200);
    expect(replay.body).toEqual(base.body);
    expect(openerCalls).toBe(callsBefore);
    const op = await call(`/session-context/operations/${encodeURIComponent(opId)}`);
    expect(op.status).toBe(200);
    expect(op.body).toMatchObject({ state: 'spawned', operationId: opId });
    const pending = await call(`/session-context/pending/${encodeURIComponent(`op:${opId}`)}`);
    expect(pending.status).toBe(200);
    expect(pending.body.state).toBe('pending');
    // 选主仓
    const withPrimary = await call(`/projects/${host.id}/new-session`, {
      body: { projectContext: { primaryProjectId: primary.id } },
    });
    expect(withPrimary.status).toBe(200);
    expect(withPrimary.body.projectContext).toMatchObject({ state: 'configured', revision: 1 });
    // 校验错误
    expect(
      (
        await call(`/projects/${host.id}/new-session`, {
          body: { projectContext: { primaryProjectId: 'x' } },
        })
      ).status,
    ).toBe(400);
    expect(
      (
        await call(`/projects/${host.id}/new-session`, {
          body: { projectContext: { primaryProjectId: 99999 } },
        })
      ).status,
    ).toBe(404);
    expect(
      (
        await call(`/projects/${host.id}/new-session`, {
          body: { projectContext: { primaryProjectId: host.id } },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/projects/${host.id}/new-session`, {
          body: { worktree: true, projectContext: { primaryProjectId: primary.id } },
        })
      ).status,
    ).toBe(409);
    expect(
      (
        await call(`/projects/${ordinary.id}/new-session`, {
          body: { projectContext: { primaryProjectId: related.id } },
        })
      ).status,
    ).toBe(409);
    // 不存在的 pending/operation 返回 precreated
    expect((await call('/session-context/pending/unknown')).body).toMatchObject({
      state: 'precreated',
    });
    expect((await call('/session-context/operations/unknown')).body).toMatchObject({
      state: 'precreated',
    });
  });

  it('历史超级代理会话无 context 行：GET unconfigured rev0，首次 PUT revision0 建行关联关联项目；无 harness 事件也能建', async () => {
    sessions.touch('s-legacy', host.id);
    events.insert({
      projectId: host.id,
      source: 'claude',
      eventType: 'SessionStart',
      sessionId: 's-legacy',
      payload: '{}',
    });
    const before = await call('/sessions/s-legacy/project-context');
    expect(before.status).toBe(200);
    expect(before.body).toMatchObject({ state: 'unconfigured', revision: 0, primary: null, projects: [] });
    const saved = await call('/sessions/s-legacy/project-context', {
      method: 'PUT',
      body: { revision: 0, projectIds: [related.id, ordinary.id] },
    });
    expect(saved.status).toBe(200);
    expect(saved.body).toMatchObject({
      state: 'configured',
      revision: 1,
      primary: null,
    });
    expect(saved.body.projects.map((p: { id: number }) => p.id)).toEqual([related.id, ordinary.id]);
    // 没有 hook 事件、harness 未知的历史会话同样可经 agent 首次关联（harness 存空串）
    sessions.touch('s-legacy-noevents', host.id);
    const noEvents = await call('/sessions/s-legacy-noevents/project-context', {
      method: 'PUT',
      body: { revision: 0, projectIds: [related.id] },
    });
    expect(noEvents.status).toBe(200);
    expect(noEvents.body.projects.map((p: { id: number }) => p.id)).toEqual([related.id]);
    expect(contextSvc.get('s-legacy-noevents')?.harness).toBe('');
  });

  it('consider：决策模型阈值自动加入 / 跳过 / 中间带，CAS 写入并返回结果', async () => {
    const low = makeProject('low');
    const mid = makeProject('mid');
    contextSvc.create({ sessionId: 's-consider', hostProjectId: host.id, harness: 'claude', primaryProjectId: primary.id });
    sessions.touch('s-consider', host.id);
    events.insert({
      projectId: host.id,
      source: 'claude',
      eventType: 'UserPromptSubmit',
      sessionId: 's-consider',
      payload: JSON.stringify({ raw: { prompt: '请真正修改 related 项目的代码，顺便提到 low 和 mid' } }),
    });
    const ask = vi.fn(async ({ questions }: { questions: Record<string, unknown>; upstream: string }) => {
      expect(Object.keys(questions).sort()).toEqual([String(low.id), String(mid.id), String(related.id)].sort());
      return { [String(related.id)]: 0.8, [String(low.id)]: 0.2, [String(mid.id)]: 0.5 };
    });
    deps.decisionModel = { ask } as never;
    const res = await call('/sessions/s-consider/project-context/consider', {
      method: 'POST',
      body: { candidateProjectIds: [related.id, low.id, mid.id, related.id, host.id] },
    });
    expect(res.status).toBe(200);
    expect(res.body).toEqual({
      decided: 'decision-model',
      added: [related.id],
      skipped: expect.arrayContaining([low.id, host.id]),
      undecided: [mid.id],
    });
    expect(contextSvc.get('s-consider')?.projectIds).toEqual([related.id]);
    expect(contextSvc.get('s-consider')?.revision).toBe(2);
    // 已加入的候选再问 = skipped，不再调模型（无新候选直接返回）
    const again = await call('/sessions/s-consider/project-context/consider', {
      method: 'POST',
      body: { candidateProjectIds: [related.id] },
    });
    expect(again.status).toBe(200);
    expect(again.body).toEqual({ decided: 'decision-model', added: [], skipped: [related.id], undecided: [] });
  });

  it('consider：决策模型不可用/无 prompt → decided agent 且不写盘；scope/非 superagent 拒绝', async () => {
    contextSvc.create({ sessionId: 's-agent', hostProjectId: host.id, harness: 'claude' });
    sessions.touch('s-agent', host.id);
    events.insert({
      projectId: host.id,
      source: 'claude',
      eventType: 'UserPromptSubmit',
      sessionId: 's-agent',
      payload: JSON.stringify({ raw: { prompt: '看 related' } }),
    });
    deps.decisionModel = { ask: async () => null } as never;
    const failed = await call('/sessions/s-agent/project-context/consider', {
      method: 'POST',
      body: { candidateProjectIds: [related.id] },
    });
    expect(failed.status).toBe(200);
    expect(failed.body).toEqual({
      decided: 'agent',
      added: [],
      skipped: [],
      undecided: [related.id],
      reason: 'decision-model-unavailable',
    });
    expect(contextSvc.get('s-agent')?.projectIds).toEqual([]);
    expect(contextSvc.get('s-agent')?.revision).toBe(1);
    // 无 prompt
    contextSvc.create({ sessionId: 's-noprompt', hostProjectId: host.id, harness: 'claude' });
    sessions.touch('s-noprompt', host.id);
    deps.decisionModel = { ask: async () => ({ [String(related.id)]: 0.9 }) } as never;
    const noPrompt = await call('/sessions/s-noprompt/project-context/consider', {
      method: 'POST',
      body: { candidateProjectIds: [related.id] },
    });
    expect(noPrompt.status).toBe(200);
    expect(noPrompt.body).toMatchObject({ decided: 'agent', added: [], reason: 'no-prompt' });
    expect(contextSvc.get('s-noprompt')?.projectIds).toEqual([]);
    // 候选越 scope → skipped
    const scoped = await runWithCallerScope({ scopeProjects: [host.id, primary.id] }, () =>
      call('/sessions/s-agent/project-context/consider', {
        method: 'POST',
        body: { candidateProjectIds: [related.id] },
      }),
    );
    expect(scoped.body).toEqual({ decided: 'decision-model', added: [], skipped: [related.id], undecided: [] });
    // 非 superagent 宿主会话 409
    sessions.touch('s-ordinary-c', ordinary.id);
    expect(
      (
        await call('/sessions/s-ordinary-c/project-context/consider', {
          method: 'POST',
          body: { candidateProjectIds: [related.id] },
        })
      ).status,
    ).toBe(409);
  });

  it('precreated（codex 预建）行进入 mirror 快照并在首事件绑定为 active', () => {
    contextSvc.create({
      sessionId: 'pre-1',
      hostProjectId: host.id,
      harness: 'codex',
      primaryProjectId: primary.id,
      state: 'precreated',
    });
    expect(sessionContextReadState(contextSvc.get('pre-1'))).toBe('configured');
    expect(contextSvc.mirrorContextsForHost(host.id)['pre-1']).toMatchObject({ revision: 1 });
    contextSvc.bindPendingSession({ sessionId: 'pre-1', harness: 'codex', eventType: 'SessionStart' });
    expect(contextSvc.get('pre-1')?.state).toBe('active');
    expect(sessionContextReadState(contextSvc.get('pre-1'))).toBe('configured');
  });
});
