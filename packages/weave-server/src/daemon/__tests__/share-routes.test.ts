import type { IncomingMessage, ServerResponse } from 'node:http';
import { Readable } from 'node:stream';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { SessionShareRepository } from '../../repositories/session-shares.js';
import { AuthService } from '../dashboard-auth.js';
import { hashSharePassword, issueShareSession, SHARE_COOKIE } from '../share-auth.js';
import { handleShareGuestRoutes } from '../share-routes.js';
import type { WeaveServerDeps } from '../server.js';

/**
 * 会话只读分享的访客面（/share/<id>/*）只读：拉取会话数据、心跳续期都不推进
 * 已读水位线（last_read_event_id）——「有更新」青框只由真实用户的 dashboard
 * 对话视图推进，访客 cookie 也过不了 dashboard 认证门。
 */
describe('分享访客面不推进已读水位线', () => {
  let db: ReturnType<typeof openDatabase>;
  let sessions: SessionRepository;
  let shares: SessionShareRepository;
  let auth: AuthService;
  let deps: WeaveServerDeps;
  let dir: string;
  let shareId: string;
  const sessionId = 'sess-share';

  const call = async (
    method: string,
    urlPath: string,
    cookie?: string,
  ): Promise<{ status: number; body: Record<string, unknown> | null }> => {
    const req = Readable.from([Buffer.from('')]) as unknown as IncomingMessage;
    req.method = method;
    req.url = urlPath;
    req.headers = cookie ? { cookie } : {};
    let out = '';
    const res = {
      statusCode: 0,
      setHeader: () => {},
      writeHead: (code: number) => {
        res.statusCode = code;
      },
      end: (chunk?: unknown) => {
        out = typeof chunk === 'string' ? chunk : '';
      },
    };
    const url = new URL(urlPath, 'http://x');
    await handleShareGuestRoutes(req, res as unknown as ServerResponse, deps, url.pathname);
    return { status: res.statusCode, body: out ? (JSON.parse(out) as Record<string, unknown>) : null };
  };

  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'weave-share-routes-'));
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({ path: dir, name: 'p', token: 't', source: 'init' }).id;
    sessions = new SessionRepository(db);
    const events = new HookEventRepository(db);
    sessions.touch(sessionId, projectId);
    events.insert({
      projectId,
      source: 'claude',
      eventType: 'UserPromptSubmit',
      sessionId,
      payload: JSON.stringify({ raw: { prompt: 'hi' } }),
    });
    events.insert({
      projectId,
      source: 'claude',
      eventType: 'Stop',
      sessionId,
      payload: JSON.stringify({ raw: { last_assistant_message: 'ok' } }),
    });
    shares = new SessionShareRepository(db);
    const { salt, hash } = hashSharePassword('pw-1234');
    shareId = shares.create(sessionId, salt, hash).id;
    auth = new AuthService({
      authPath: path.join(dir, 'auth.json'),
      initialPasswordPath: path.join(dir, 'initial-password'),
    });
    deps = {
      projects,
      hookSessions: sessions,
      hookEvents: events,
      sessionShares: shares,
      auth,
    } as unknown as WeaveServerDeps;
  });

  afterEach(() => {
    db.close();
    rmSync(dir, { recursive: true, force: true });
  });

  it('访客拉取会话数据、续期心跳都不改 lastReadEventId', async () => {
    const guest = `${SHARE_COOKIE}=${issueShareSession(auth.sessionSecret(), shareId)}`;
    const first = await call('GET', `/share/${shareId}/session`, guest);
    expect(first.status).toBe(200);
    expect((first.body?.events as unknown[]).length).toBeGreaterThan(0);
    expect(sessions.getBySessionId(sessionId)?.lastReadEventId ?? null).toBeNull();

    const beat = await call('POST', `/share/${shareId}/heartbeat`, guest);
    expect(beat.status).toBe(200);
    expect(sessions.getBySessionId(sessionId)?.lastReadEventId ?? null).toBeNull();

    // 真实用户视图标过已读后，访客再看也不动水位线
    const marked = sessions.markRead(sessionId);
    expect(marked.changed).toBe(true);
    const again = await call('GET', `/share/${shareId}/session?after=${marked.lastReadEventId}`, guest);
    expect(again.status).toBe(200);
    expect(sessions.getBySessionId(sessionId)?.lastReadEventId).toBe(marked.lastReadEventId);
  });

  it('访客 cookie 过不了 dashboard 认证门（/sessions/:id/read 只认真实用户凭据）', () => {
    const guest = `${SHARE_COOKIE}=${issueShareSession(auth.sessionSecret(), shareId)}`;
    expect(auth.isAuthenticated({ cookie: guest })).toBe(false);
  });
});
