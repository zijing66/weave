import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { handleHooksRoutes } from '../hooks-routes.js';
import { resetCombinedLivenessForTest } from '../liveness.js';
import { verifySessionTarget } from '../session-target.js';
import { resetSessionGitCacheForTest } from '../session-git.js';
import type { WeaveServerDeps } from '../server.js';

describe('派单前项目归属核验', () => {
  let db: ReturnType<typeof openDatabase>;
  let projects: ProjectRepository;
  let sessions: SessionRepository;
  let deps: WeaveServerDeps;
  let send: ReturnType<typeof vi.fn>;
  let hooksDir: string;
  const TARGET = '11111111-1111-4111-8111-111111111111';
  const NOTES = '22222222-2222-4222-8222-222222222222';
  const ORPHAN = '33333333-3333-4333-8333-333333333333';

  beforeEach(() => {
    resetCombinedLivenessForTest();
    hooksDir = mkdtempSync(path.join(tmpdir(), 'weave-target-check-'));
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    sessions = new SessionRepository(db);
    const code = projects.register({ path: '/repo/vxdock-dev', name: 'vxdock-dev', token: 't1', source: 'init' });
    const notes = projects.register({ path: '/repo/note-zijing-yao', name: 'note-zijing-yao', token: 't2', source: 'init' });
    sessions.touch(TARGET, code.id);
    sessions.touch(NOTES, notes.id);
    sessions.touch(ORPHAN, null);
    send = vi.fn(async () => ({
      ok: true,
      messageId: 'm1',
      status: 'queued',
      message: { id: 'm1', text: 'x', status: 'queued' },
    }));
    deps = {
      projects,
      hooksDir,
      hookSessions: sessions,
      messageDeliverer: { send, kickFlush: () => {} },
      ensureOpen: vi.fn(async () => ({ ok: true, ack: 'session-start' })),
    } as unknown as WeaveServerDeps;
  });

  afterEach(() => {
    db.close();
    resetCombinedLivenessForTest();
    rmSync(hooksDir, { recursive: true, force: true });
  });

  const call = async (
    method: string,
    target: string,
    body?: unknown,
  ): Promise<{ status: number; body: any }> => {
    const url = new URL(target, 'http://x');
    const req = Readable.from([
      Buffer.from(body === undefined ? '' : JSON.stringify(body)),
    ]) as unknown as IncomingMessage;
    req.method = method;
    let out: unknown = null;
    const res = {
      statusCode: 0,
      setHeader: () => {},
      writeHead: (code: number) => {
        res.statusCode = code;
      },
      end: (chunk?: unknown) => {
        out = typeof chunk === 'string' ? JSON.parse(chunk) : chunk;
      },
    };
    await handleHooksRoutes(req, res as unknown as ServerResponse, deps, url.pathname, url);
    return { status: res.statusCode, body: out };
  };

  it('verifySessionTarget 匹配项目归属，并区分 id / 路径 / 无项目 / 不存在', () => {
    const codeProject = projects.getById(sessions.getBySessionId(TARGET)!.projectId!)!;
    const notesProject = projects.getById(sessions.getBySessionId(NOTES)!.projectId!)!;
    expect(
      verifySessionTarget(sessions, projects, TARGET, {
        projectId: codeProject.id,
        projectPath: `${codeProject.path}/`,
      }),
    ).toMatchObject({ ok: true, reason: 'ok', project: { id: codeProject.id, path: codeProject.path } });
    expect(
      verifySessionTarget(sessions, projects, TARGET, { projectId: notesProject.id }),
    ).toMatchObject({ ok: false, reason: 'project-id-mismatch' });
    expect(
      verifySessionTarget(sessions, projects, TARGET, { projectPath: notesProject.path }),
    ).toMatchObject({ ok: false, reason: 'project-path-mismatch' });
    expect(verifySessionTarget(sessions, projects, ORPHAN, { projectId: 1 })).toMatchObject({
      ok: false,
      reason: 'session-without-project',
    });
    expect(verifySessionTarget(sessions, projects, 'missing', { projectId: 1 })).toMatchObject({
      ok: false,
      reason: 'session-not-found',
    });
  });

  it('GET /sessions 返回 projectName / projectPath', async () => {
    const listed = await call('GET', '/sessions');
    expect(listed.status).toBe(200);
    expect(listed.body.sessions.find((s: { sessionId: string }) => s.sessionId === TARGET)).toMatchObject({
      projectName: 'vxdock-dev',
      projectPath: path.resolve('/repo/vxdock-dev'),
    });
    expect(listed.body.sessions.find((s: { sessionId: string }) => s.sessionId === ORPHAN)).toMatchObject({
      projectName: null,
      projectPath: null,
    });
  });

  it('GET /sessions 下发 git 摘要，git-status 路由返回文件级改动（含未追踪）', async () => {
    resetSessionGitCacheForTest();
    deps.worktreeGitExec = async () => ({
      code: 0,
      stdout: '## feature...origin/feature\0 M a.txt\0?? u.txt\0',
      stderr: '',
    });
    deps.hookEvents = {
      listBySession: () => [],
      listByProject: () => [],
    } as unknown as WeaveServerDeps['hookEvents'];
    const emit = vi.fn();
    deps.dataBus = { emit } as unknown as WeaveServerDeps['dataBus'];
    const before = await call('GET', '/sessions');
    expect(before.status).toBe(200);
    expect(before.body.sessions.find((s: { sessionId: string }) => s.sessionId === TARGET).git).toBeNull();
    const targetProjectId = sessions.getBySessionId(TARGET)!.projectId!;
    const foreground = await call('POST', '/session-git/foreground', { sessionIds: [TARGET] });
    expect(foreground.status).toBe(200);
    expect(foreground.body).toEqual({ ok: true, repos: 1 });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'sessionGit',
        payload: expect.objectContaining({
          summary: expect.objectContaining({
            branch: 'feature',
            detached: false,
            clean: false,
            counts: expect.objectContaining({ total: 2, modified: 1, untracked: 1 }),
          }),
        }),
      }),
    );
    const listed = await call('GET', '/sessions');
    expect(listed.status).toBe(200);
    expect(listed.body.sessions.find((s: { sessionId: string }) => s.sessionId === TARGET).git).toMatchObject({
      branch: 'feature',
      detached: false,
      clean: false,
      counts: { total: 2, modified: 1, untracked: 1 },
    });
    expect(listed.body.sessions.find((s: { sessionId: string }) => s.sessionId === TARGET).gitKey).toBeTruthy();
    const detail = await call('GET', `/sessions/${TARGET}/git-status`);
    expect(detail.status).toBe(200);
    expect(detail.body).toMatchObject({
      available: true,
      branch: 'feature',
      clean: false,
      counts: { total: 2, untracked: 1 },
    });
    const refreshed = await call('POST', `/sessions/${TARGET}/git-status/refresh`);
    expect(refreshed.status).toBe(200);
    expect(refreshed.body).toMatchObject({ available: true, branch: 'feature' });
    expect(emit).toHaveBeenCalledWith(
      expect.objectContaining({
        key: 'sessionGit',
        payload: expect.objectContaining({
          summary: expect.objectContaining({ branch: 'feature' }),
        }),
      }),
    );
    expect(targetProjectId).toBeGreaterThan(0);
  });

  it('GET /sessions/:id/target-check 校验预期项目并拒绝缺参数 / 未知会话', async () => {
    const codeProject = projects.getById(sessions.getBySessionId(TARGET)!.projectId!)!;
    const notesProject = projects.getById(sessions.getBySessionId(NOTES)!.projectId!)!;
    const ok = await call(
      'GET',
      `/sessions/${TARGET}/target-check?expectedProjectId=${codeProject.id}&expectedProjectPath=${encodeURIComponent(codeProject.path)}`,
    );
    expect(ok.status).toBe(200);
    expect(ok.body).toMatchObject({ ok: true, reason: 'ok' });

    const mismatch = await call(
      'GET',
      `/sessions/${TARGET}/target-check?expectedProjectId=${notesProject.id}`,
    );
    expect(mismatch.status).toBe(200);
    expect(mismatch.body).toMatchObject({ ok: false, reason: 'project-id-mismatch' });

    const missingExpected = await call('GET', `/sessions/${TARGET}/target-check`);
    expect(missingExpected.status).toBe(400);

    const missingSession = await call('GET', '/sessions/missing/target-check?expectedProjectId=1');
    expect(missingSession.status).toBe(404);
  });

  it('POST /sessions/:id/messages 带 expectedProject 不匹配返回 409 且不投递', async () => {
    const codeProject = projects.getById(sessions.getBySessionId(TARGET)!.projectId!)!;
    const notesProject = projects.getById(sessions.getBySessionId(NOTES)!.projectId!)!;
    const rejected = await call('POST', `/sessions/${TARGET}/messages`, {
      text: 'P0 工单',
      expectedProjectId: notesProject.id,
    });
    expect(rejected.status).toBe(409);
    expect(rejected.body).toMatchObject({ reason: 'project-mismatch' });
    expect(send).not.toHaveBeenCalled();

    const accepted = await call('POST', `/sessions/${TARGET}/messages`, {
      text: 'P0 工单',
      expectedProjectId: codeProject.id,
      expectedProjectPath: codeProject.path,
    });
    expect(accepted.status).toBe(201);
    expect(send).toHaveBeenCalledTimes(1);
  });
});
