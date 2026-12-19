import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, writeFileSync, mkdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { ClaudeCodeAdapter } from '../hooks/adapter.js';
import { createWeaveServer } from '../daemon/server.js';

const PROJECT_TOKEN = 'ptoken';

describe('daemon server — /api prefix, hooks listing, static hosting', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let staticDir: string;
  let projectId: number;
  let hookEvents: HookEventRepository;
  let projects: ProjectRepository;

  beforeAll(async () => {
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    const row = projects.register({
      path: '/proj',
      name: 'test',
      token: PROJECT_TOKEN,
      source: 'init',
    });
    projectId = row.id;

    hookEvents = new HookEventRepository(db);
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: 's1',
      payload: '{}',
    });
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'PreToolUse',
      sessionId: 's1',
      payload: '{}',
    });

    staticDir = mkdtempSync(join(tmpdir(), 'weave-static-'));
    writeFileSync(
      join(staticDir, 'index.html'),
      '<!doctype html><html><body>weave</body></html>',
    );
    mkdirSync(join(staticDir, 'assets'));
    writeFileSync(join(staticDir, 'assets', 'app.js'), 'console.log("app");');

    server = createWeaveServer({
      projects,
      port: 0,
      hookEvents,
      adapters: [new ClaudeCodeAdapter()],
      staticDir,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(() => {
    server.close();
    db.close();
    rmSync(staticDir, { recursive: true, force: true });
  });

  it('strips the /api prefix so /api/projects works like /projects', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/projects`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { projects: Array<{ path: string }> };
    expect(data.projects).toHaveLength(1);
    expect(data.projects[0].path).toBe(resolve('/proj'));
  });

  it('GET /api/projects/:id/hooks lists hook events for the task view', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/api/projects/${projectId}/hooks`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as {
      events: Array<{ eventType: string; sessionId: string }>;
    };
    expect(data.events).toHaveLength(2);
    expect(data.events.map((e) => e.eventType).sort()).toEqual([
      'PostToolUse',
      'PreToolUse',
    ]);
    expect(data.events.every((e) => e.sessionId === 's1')).toBe(true);
  });

  it('GET /api/projects/:id/hooks honors a limit query param', async () => {
    const res = await fetch(
      `http://127.0.0.1:${port}/api/projects/${projectId}/hooks?limit=1`,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { events: unknown[] };
    expect(data.events).toHaveLength(1);
  });

  it('GET /projects/:id/hooks?sessionId= 按会话过滤（任务视图事件链），projectId 仅作鉴权锚点', async () => {
    // s2 的事件带不同 projectId 语义也应返回——sessionId-only 过滤
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'Stop',
      sessionId: 's2',
      payload: '{}',
    });

    const s1 = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=s1`,
    );
    const s1Data = (await s1.json()) as { events: Array<{ sessionId: string; eventType: string }> };
    expect(s1Data.events).toHaveLength(2);
    expect(s1Data.events.every((e) => e.sessionId === 's1')).toBe(true);
    // 时间升序（事件链保序）
    expect(s1Data.events.map((e) => e.eventType)).toEqual(['PostToolUse', 'PreToolUse']);

    const s2 = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=s2`,
    );
    const s2Data = (await s2.json()) as { events: Array<{ eventType: string }> };
    expect(s2Data.events).toHaveLength(1);
    expect(s2Data.events[0]!.eventType).toBe('Stop');

    const missing = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=nope`,
    );
    expect(((await missing.json()) as { events: unknown[] }).events).toHaveLength(0);
  });

  it('GET /projects/:id/hooks?sessionId=&afterId= 只返回游标之后的新事件', async () => {
    const first = hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'UserPromptSubmit',
      sessionId: 's3',
      payload: '{}',
    });
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'Stop',
      sessionId: 's3',
      payload: '{}',
    });
    const res = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=s3&afterId=${first}`,
    );
    const data = (await res.json()) as { events: Array<{ eventType: string }> };
    expect(data.events.map((e) => e.eventType)).toEqual(['Stop']);
  });

  it('GET /projects/:id/hooks?sessionId=&watermark=1 返回最新对话事件 id', async () => {
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'UserPromptSubmit',
      sessionId: 's4',
      payload: '{}',
    });
    const stop = hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'Stop',
      sessionId: 's4',
      payload: '{}',
    });
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'PostToolUse',
      sessionId: 's4',
      payload: '{}',
    });
    const res = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=s4&watermark=1&types=UserPromptSubmit,Stop`,
    );
    expect(res.status).toBe(200);
    const data = (await res.json()) as { watermark: number | null };
    expect(data.watermark).toBe(stop);
    const empty = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=nope&watermark=1&types=UserPromptSubmit,Stop`,
    );
    expect(((await empty.json()) as { watermark: number | null }).watermark).toBeNull();
    const missing = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?watermark=1`,
    );
    expect(missing.status).toBe(400);
    const noTypes = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=s4&watermark=1`,
    );
    expect(noTypes.status).toBe(400);
    const badCursor = await fetch(
      `http://127.0.0.1:${port}/projects/${projectId}/hooks?sessionId=s4&afterId=abc`,
    );
    expect(badCursor.status).toBe(400);
  });

  it('serves index.html at the root (SPA entrypoint)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('weave');
  });

  it('serves a known static asset with the right mime type', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/assets/app.js`);
    expect(res.status).toBe(200);
    expect(res.headers.get('content-type')).toContain('javascript');
    expect(await res.text()).toContain('console.log');
  });

  it('falls back to index.html for unknown non-api routes (SPA)', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/some/spa/route`);
    expect(res.status).toBe(200);
    expect(await res.text()).toContain('weave');
  });

  it('未认证 API GET 带 Accept: text/html 回 HTML 外壳（不再放行 JSON 数据）', async () => {
    const authDir = mkdtempSync(join(tmpdir(), 'weave-auth-'));
    const { AuthService } = await import('../daemon/dashboard-auth.js');
    // authPath 走 options——裸传目录字符串会回落真机 auth.json（federation-routes 同款坑）
    const auth = new AuthService({ authPath: join(authDir, 'auth.json') });
    auth.setPassword('test-pass-123');
    const authed = createWeaveServer({
      projects,
      port: 0,
      hookEvents,
      adapters: [new ClaudeCodeAdapter()],
      staticDir,
      auth,
    });
    await new Promise<void>((resolve) => authed.listen(0, '127.0.0.1', resolve));
    const authedPort = (authed.address() as { port: number }).port;
    try {
      // API GET 带 text/html 头：回外壳（200 + HTML），不再是项目数据
      const api = await fetch(`http://127.0.0.1:${authedPort}/api/projects`, {
        headers: { accept: 'text/html' },
      });
      expect(api.headers.get('content-type')).toContain('text/html');
      expect(await api.text()).not.toContain('"projects"');
      // SPA 深链带 text/html 头：外壳照常可载（导航回落）
      const spa = await fetch(`http://127.0.0.1:${authedPort}/some/spa/route`, {
        headers: { accept: 'text/html' },
      });
      expect(spa.status).toBe(200);
      expect(await spa.text()).toContain('weave');
      // 登录后 API GET 恢复可达
      const login = await fetch(`http://127.0.0.1:${authedPort}/auth/login`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ password: 'test-pass-123' }),
      });
      expect(login.status).toBe(200);
      const setCookie = login.headers.get('set-cookie') ?? '';
      const cookie = setCookie.split(';')[0] ?? '';
      const ok = await fetch(`http://127.0.0.1:${authedPort}/api/projects`, {
        headers: { accept: 'text/html', cookie },
      });
      expect(ok.status).toBe(200);
    } finally {
      authed.close();
      rmSync(authDir, { recursive: true, force: true });
    }
  });
});
