import type { IncomingMessage, ServerResponse } from 'node:http';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { runWithCallerScope } from '../caller-scope.js';
import { handleSearchRoutes } from '../routes/search.js';
import type { WeaveServerDeps } from '../server.js';

/** GET /search 三路聚合：会话名 / 聊天记录 / 项目文件（冷项目跳过）。 */

const call = async (deps: WeaveServerDeps, q: string, params: Record<string, string> = {}) => {
  const req = Readable.from([Buffer.from('')]) as unknown as IncomingMessage;
  req.method = 'GET';
  let out: unknown = null;
  const res = {
    statusCode: 0,
    setHeader: () => undefined,
    writeHead: (code: number) => {
      res.statusCode = code;
    },
    end: (chunk?: unknown) => {
      out = typeof chunk === 'string' ? JSON.parse(chunk) : chunk;
    },
  };
  const search = new URLSearchParams({ q });
  for (const [k, v] of Object.entries(params)) search.set(k, v);
  const url = new URL(`/search?${search.toString()}`, 'http://x');
  await handleSearchRoutes(req, res as unknown as ServerResponse, deps, url.pathname, url);
  return { status: res.statusCode, body: out as Record<string, unknown> };
};

const makeDeps = (): { deps: WeaveServerDeps; db: ReturnType<typeof openDatabase> } => {
  const db = openDatabase(':memory:');
  const projects = new ProjectRepository(db);
  const p = projects.register({ path: '/proj', name: 'proj', token: 't', source: 'init' });
  return {
    db,
    deps: {
      port: 6420,
      projects,
      hookEvents: new HookEventRepository(db),
      hookSessions: new SessionRepository(db),
    } as unknown as WeaveServerDeps,
  };
};

describe('GET /search', () => {
  it('空 q 返回空三组', async () => {
    const { deps, db } = makeDeps();
    try {
      const { status, body } = await call(deps, '');
      expect(status).toBe(200);
      expect(body.sessions).toEqual([]);
      expect(body.messages).toEqual([]);
      expect(body.files).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('会话名与聊天记录命中；文件路对无索引项目静默跳过', async () => {
    const { deps, db } = makeDeps();
    try {
      const project = deps.projects!.list()[0]!;
      const events = deps.hookEvents!;
      const sessions = deps.hookSessions!;
      sessions.touch('sess-1', project.id);
      sessions.setTitle('sess-1', '编排画布讨论');
      events.insert({
        projectId: project.id,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 'sess-1',
        payload: JSON.stringify({ raw: { prompt: '帮我看看编排画布' } }),
      });

      const { status, body } = await call(deps, '编排');
      expect(status).toBe(200);
      expect(body.q).toBe('编排');
      expect((body.sessions as Array<{ sessionId: string }>).map((s) => s.sessionId)).toEqual(['sess-1']);
      const messages = body.messages as Array<{ text: string; offset: number; sessionId: string }>;
      expect(messages).toHaveLength(1);
      expect(messages[0]!.text).toBe('帮我看看编排画布');
      expect(messages[0]!.offset).toBe(4);
      expect(messages[0]!.sessionId).toBe('sess-1');
      // /proj 没建过索引（peekCachedIndex miss）→ files 空但不报错
      expect(body.files).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('长正文截命中窗口(offset/clipped 正确)', async () => {
    const { deps, db } = makeDeps();
    try {
      const project = deps.projects!.list()[0]!;
      const filler = '啊'.repeat(300);
      deps.hookEvents!.insert({
        projectId: project.id,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's',
        payload: JSON.stringify({ raw: { prompt: `${filler}关键词${filler}` } }),
      });
      const { body } = await call(deps, '关键词');
      const messages = body.messages as Array<{ text: string; offset: number; clipped: boolean }>;
      expect(messages[0]!.clipped).toBe(true);
      expect(messages[0]!.offset).toBe(80);
      expect(messages[0]!.text).toContain('关键词');
      expect(messages[0]!.text.length).toBeLessThan(200);
    } finally {
      db.close();
    }
  });

  it('hooks 子系统缺位回 503', async () => {
    const { deps, db } = makeDeps();
    try {
      const bare = { port: 6420, projects: deps.projects } as unknown as WeaveServerDeps;
      const { status } = await call(bare, 'x');
      expect(status).toBe(503);
    } finally {
      db.close();
    }
  });

  it('group 懒加载：分页游标、hasMore、过期游标 410、非法 group 400', async () => {
    const { deps, db } = makeDeps();
    try {
      const project = deps.projects!.list()[0]!;
      const sessions = deps.hookSessions!;
      for (const [id, title] of [['s1', '编排一'], ['s2', '编排二'], ['s3', '编排三']] as const) {
        sessions.touch(id, project.id);
        sessions.setTitle(id, title);
      }
      const first = await call(deps, '编排', { group: 'sessions', limit: '2' });
      expect(first.status).toBe(200);
      expect(first.body.group).toBe('sessions');
      const page1 = first.body.page as { hasMore: boolean; nextCursor: string | null; total: number };
      expect(page1.hasMore).toBe(true);
      expect(page1.total).toBe(3);
      expect((first.body.items as unknown[]).length).toBe(2);
      expect(page1.nextCursor).toBeTruthy();

      const second = await call(deps, '编排', {
        group: 'sessions',
        limit: '2',
        cursor: page1.nextCursor!,
      });
      expect(second.status).toBe(200);
      expect((second.body.items as unknown[]).length).toBe(1);
      expect((second.body.page as { hasMore: boolean }).hasMore).toBe(false);

      const bad = await call(deps, '编排', { group: 'sessions', cursor: 'not-a-cursor' });
      expect(bad.status).toBe(410);
      expect(bad.body.code).toBe('cursor_expired');

      const invalid = await call(deps, '编排', { group: 'nope' });
      expect(invalid.status).toBe(400);
    } finally {
      db.close();
    }
  });

  it('group 懒加载：消息命中带稳定 hitId，内容范围限定只跑对应组', async () => {
    const { deps, db } = makeDeps();
    try {
      const project = deps.projects!.list()[0]!;
      deps.hookEvents!.insert({
        projectId: project.id,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 'sess-1',
        payload: JSON.stringify({ raw: { prompt: '定位关键词在这里' } }),
      });
      const msg = await call(deps, '关键词', { group: 'messages' });
      expect(msg.status).toBe(200);
      const items = msg.body.items as Array<{ hitId: string; eventId: number; text: string }>;
      expect(items).toHaveLength(1);
      expect(items[0]!.hitId).toMatch(/^event:\d+$/);
      expect(items[0]!.text).toContain('关键词');

      const fileOnly = await call(deps, '关键词 :file', { group: 'messages' });
      expect(fileOnly.status).toBe(200);
      expect(fileOnly.body.items).toEqual([]);
    } finally {
      db.close();
    }
  });

  it('聊天记录路只搜 user/assistant 对白正文：跳过工具调用/结果/thinking/system', async () => {
    const { deps, db } = makeDeps();
    const dir = mkdtempSync(path.join(tmpdir(), 'weave-search-'));
    try {
      const project = deps.projects!.list()[0]!;
      const transcript = path.join(dir, 't.jsonl');
      const lines = [
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'Read', input: { file_path: '/needle-tool.txt' } }] } },
        { type: 'user', message: { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: 'needle tool result' }] } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'thinking', thinking: 'needle thinking' }] } },
        { type: 'system', content: 'needle system' },
        { type: 'user', message: { role: 'user', content: 'needle user prompt' } },
        { type: 'assistant', message: { role: 'assistant', content: [{ type: 'text', text: 'needle assistant reply' }] } },
      ];
      writeFileSync(transcript, lines.map((l) => JSON.stringify(l)).join('\n') + '\n', 'utf8');
      deps.hookSessions!.touch('s1', project.id);
      deps.hookEvents!.insert({
        projectId: project.id,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's1',
        payload: JSON.stringify({ transcriptPath: transcript, raw: { prompt: 'unrelated' } }),
      });
      const { body } = await call(deps, 'needle', { group: 'messages' });
      const items = body.items as Array<{ text: string }>;
      expect(items.map((i) => i.text).sort()).toEqual(['needle assistant reply', 'needle user prompt']);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });

  it('联邦 ALS 范围：转录 rg 路不泄露范围外项目的命中', async () => {
    const { deps, db } = makeDeps();
    const dir = mkdtempSync(path.join(tmpdir(), 'weave-search-'));
    try {
      const p1 = deps.projects!.list()[0]!;
      const p2 = deps.projects!.register({ path: '/proj2', name: 'proj2', token: 't2', source: 'init' });
      const transcript = path.join(dir, 't.jsonl');
      writeFileSync(transcript, '{"type":"user","message":{"role":"user","content":"secretterm in p2"}}\n', 'utf8');
      deps.hookSessions!.touch('s2', p2.id);
      deps.hookEvents!.insert({
        projectId: p2.id,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's2',
        payload: JSON.stringify({ transcriptPath: transcript, raw: { prompt: 'unrelated' } }),
      });
      const all = await call(deps, 'secretterm', { group: 'messages' });
      expect((all.body.items as unknown[]).length).toBe(1);
      const scoped = await runWithCallerScope({ scopeProjects: [p1.id] }, () =>
        call(deps, 'secretterm', { group: 'messages' }),
      );
      expect(scoped.status).toBe(200);
      expect(scoped.body.items).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
      db.close();
    }
  });
});
