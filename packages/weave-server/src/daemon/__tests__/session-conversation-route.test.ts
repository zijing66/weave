import type { IncomingMessage, ServerResponse } from 'node:http';
import { describe, expect, it } from 'vitest';
import { openDatabase } from '../../db/db.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';
import type { WeaveServerDeps } from '../server.js';
import { handleSessionConversationRoutes } from '../routes/session-insights/conversation-routes.js';

/**
 * 统一对话时间线 API：hook 对话事件 + 转录命令回显 + 作答回显按同一时间戳排序，
 * 用同一 offset 游标前后翻页；同刻按 hook → answer → command 稳定排序。
 */
describe('GET /sessions/:id/conversation', () => {
  const setup = () => {
    const db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    const projectId = projects.register({
      path: 'C:/project',
      name: 'p',
      token: 't',
      source: 'init',
    }).id;
    const sessions = new SessionRepository(db);
    sessions.touch('sess', projectId);
    const hookEvents = new HookEventRepository(db);
    const commands: Array<{ name: string; args: string; at: string; output?: string }> = [];
    const deps = {
      projects,
      hookSessions: sessions,
      hookEvents,
      transcriptStore: { commands: async () => commands },
      sessionProbe: { transcriptPathOf: () => null },
    } as unknown as WeaveServerDeps;
    const call = async (query = ''): Promise<{ status: number; body: Record<string, unknown> }> => {
      const req = { method: 'GET' } as unknown as IncomingMessage;
      let bodyOut = '';
      const res = {
        statusCode: 0,
        setHeader: () => {},
        end: (chunk?: unknown) => {
          bodyOut = typeof chunk === 'string' ? chunk : '';
        },
      } as unknown as ServerResponse;
      const url = new URL(`/sessions/sess/conversation${query}`, 'http://x');
      await handleSessionConversationRoutes(req, res, deps, url.pathname, url);
      return { status: (res as unknown as { statusCode: number }).statusCode, body: JSON.parse(bodyOut) };
    };
    const push = (
      eventType: string,
      payload: Record<string, unknown>,
      createdAt: string,
    ): number =>
      hookEvents.insert({
        projectId,
        source: 'claude',
        eventType,
        sessionId: 'sess',
        payload: JSON.stringify(payload),
        createdAt,
      });
    return { call, push, commands, db, deps };
  };

  it('hook/answer/command 混排、同刻稳定次序、before/after 游标', async () => {
    const { call, push, commands, db } = setup();
    try {
      push('UserPromptSubmit', { raw: { prompt: 'question' } }, '2026-01-01T00:00:01.000Z');
      push(
        'PostToolUse',
        {
          eventType: 'PostToolUse',
          toolName: 'AskUserQuestion',
          toolResponse: { answers: { '选哪个？': 'A' } },
        },
        '2026-01-01T00:00:03.000Z',
      );
      commands.push({
        name: 'model',
        args: 'fable',
        at: '2026-01-01T00:00:03.000Z',
        output: 'Set model',
      });
      push('Stop', { raw: { last_assistant_message: 'done' } }, '2026-01-01T00:00:05.000Z');

      const latest = await call('?limit=2');
      expect(latest.status).toBe(200);
      const latestItems = latest.body.items as Array<Record<string, unknown>>;
      expect(
        latestItems.map((i) => [i.kind, i.at, typeof i.offset]),
      ).toEqual([
        ['command', '2026-01-01T00:00:03.000Z', 'string'],
        ['hook', '2026-01-01T00:00:05.000Z', 'string'],
      ]);
      expect(latest.body.hasMore).toBe(true);

      const before = (latestItems[0]!.offset as string);
      const older = await call(`?limit=2&before=${encodeURIComponent(before)}`);
      const olderItems = older.body.items as Array<Record<string, unknown>>;
      expect(olderItems.map((i) => i.kind)).toEqual(['hook', 'answer']);
      expect(olderItems[1]).toMatchObject({
        key: expect.stringContaining('answer:'),
        question: '选哪个？',
        answer: 'A',
      });
      expect(older.body.hasMore).toBe(false);

      const after = await call(
        `?limit=2&after=${encodeURIComponent(olderItems[0]!.offset as string)}`,
      );
      const afterItems = after.body.items as Array<Record<string, unknown>>;
      expect(afterItems.map((i) => i.kind)).toEqual(['answer', 'command']);
      expect(after.body.hasMoreAfter).toBe(true);
    } finally {
      db.close();
    }
  });

  it('同刻稳定排序：hook(0) → answer(1) → command(2)', async () => {
    const { call, push, commands, db } = setup();
    try {
      const at = '2026-01-01T00:00:02.000Z';
      push('UserPromptSubmit', { raw: { prompt: 'u' } }, at);
      push(
        'PostToolUse',
        { eventType: 'PostToolUse', toolName: 'AskUserQuestion', toolResponse: { answers: { q: 'a' } } },
        at,
      );
      commands.push({ name: 'compact', args: '', at });
      const res = await call('?limit=10');
      const items = res.body.items as Array<Record<string, unknown>>;
      expect(items.map((i) => i.kind)).toEqual(['hook', 'answer', 'command']);
      const offsets = items.map((i) => i.offset as string);
      expect([...offsets].sort()).toEqual(offsets);
    } finally {
      db.close();
    }
  });

  it('坏游标 400、before+after 同传 400', async () => {
    const { call, db } = setup();
    try {
      expect((await call('?before=bad')).status).toBe(400);
      expect((await call('?before=0000000000000001.0.x&after=0000000000000002.0.x')).status).toBe(400);
    } finally {
      db.close();
    }
  });

  it('同刻大量 hook 跨页不丢不重（before/after 游标按 (created_at, id) 精确界）', async () => {
    const { call, push, commands, db } = setup();
    try {
      const at = '2026-01-01T00:00:02.000Z';
      for (let i = 1; i <= 70; i += 1) {
        push('UserPromptSubmit', { raw: { prompt: `p${i}` } }, at);
      }
      push(
        'PostToolUse',
        { eventType: 'PostToolUse', toolName: 'AskUserQuestion', toolResponse: { answers: { q: 'a' } } },
        at,
      );
      commands.push({ name: 'model', args: 'opus', at });
      const label = (i: Record<string, unknown>): string =>
        i.kind === 'hook'
          ? `h${(i.event as { id: number }).id}`
          : i.kind === 'answer'
            ? 'answer'
            : 'command';

      const backward: string[] = [];
      let cursor: string | undefined;
      let oldestOffset: string | undefined;
      for (;;) {
        const res = await call(`?limit=10${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`);
        const items = res.body.items as Array<Record<string, unknown>>;
        backward.unshift(...items.map(label));
        if (items.length === 0 || !res.body.hasMore) {
          oldestOffset = items[0]?.offset as string | undefined;
          break;
        }
        cursor = items[0]!.offset as string;
      }
      const expected = [
        ...Array.from({ length: 70 }, (_, i) => `h${i + 1}`),
        'answer',
        'command',
      ];
      expect(backward).toEqual(expected);

      const forward: string[] = [];
      let afterCursor = oldestOffset!;
      for (;;) {
        const res = await call(`?limit=10&after=${encodeURIComponent(afterCursor)}`);
        const items = res.body.items as Array<Record<string, unknown>>;
        forward.push(...items.map(label));
        if (items.length === 0) break;
        afterCursor = items[items.length - 1]!.offset as string;
        if (!res.body.hasMoreAfter) break;
      }
      expect(forward).toEqual(expected.slice(1));
    } finally {
      db.close();
    }
  });

  it('开轮事件回落随附图（气泡按路径内联预览图）', async () => {
    const { call, push, db, deps } = setup();
    try {
      const eventId = push(
        'UserPromptSubmit',
        { raw: { prompt: 'D:/up/aa.png' } },
        '2026-01-01T00:00:01.000Z',
      );
      const row = {
        id: 'a'.repeat(64),
        name: 'aa.png',
        mediaType: 'image/png',
        size: 10,
        createdAt: '2026-01-01T00:00:00.000Z',
        dir: null,
      };
      (deps as unknown as { uploads: unknown }).uploads = {
        imagesBySession: () => new Map([[eventId, [row]]]),
        pathOf: () => 'D:/up/aa.png',
      };
      const res = await call('?limit=10');
      const items = res.body.items as Array<{ kind: string; event?: { images?: unknown } }>;
      expect(items[0]?.kind).toBe('hook');
      expect(items[0]?.event?.images).toEqual([
        { id: 'a'.repeat(64), name: 'aa.png', mediaType: 'image/png', size: 10, path: 'D:/up/aa.png' },
      ]);
    } finally {
      db.close();
    }
  });

  it('作答回显跨页不丢（不再受最近 2000 条扫描窗口限制）', async () => {
    const { call, push, db } = setup();
    try {
      const total = 2_005;
      const base = Date.parse('2026-01-01T00:00:00.000Z');
      for (let i = 0; i < total; i += 1) {
        push(
          'PostToolUse',
          {
            eventType: 'PostToolUse',
            toolName: 'AskUserQuestion',
            toolResponse: { answers: { [`q${i}`]: 'a' } },
          },
          new Date(base + i * 1_000).toISOString(),
        );
      }
      let collected = 0;
      let cursor: string | undefined;
      for (;;) {
        const res = await call(
          `?limit=200${cursor ? `&before=${encodeURIComponent(cursor)}` : ''}`,
        );
        const items = res.body.items as Array<Record<string, unknown>>;
        collected += items.length;
        if (items.length === 0 || !res.body.hasMore) break;
        cursor = items[0]!.offset as string;
      }
      expect(collected).toBe(total);
    } finally {
      db.close();
    }
  });
});
