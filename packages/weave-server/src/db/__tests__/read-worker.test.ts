import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { openDatabase } from '../db.js';
import { startDbReadWorker } from '../read-worker.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { SessionRepository } from '../../repositories/sessions.js';

const dirs: string[] = [];
const tmpDbPath = (): string => {
  const dir = mkdtempSync(path.join(tmpdir(), 'weave-read-worker-'));
  dirs.push(dir);
  return path.join(dir, 'weave.db');
};

afterEach(() => {
  while (dirs.length) rmSync(dirs.pop()!, { recursive: true, force: true });
});

describe('db read worker', () => {
  it('在独立线程连接上执行 recentBySessions，返回按会话分组的升序事件', async () => {
    const dbPath = tmpDbPath();
    const db = openDatabase(dbPath);
    let worker: ReturnType<typeof startDbReadWorker> | null = null;
    try {
      new ProjectRepository(db).register({
        path: 'C:/proj',
        name: 'proj',
        token: 'tok',
        source: 'init',
      });
      const repo = new HookEventRepository(db);
      const payload = (eventType: string, prompt: string): string =>
        JSON.stringify({ eventType, raw: { prompt } });
      repo.insert({
        projectId: 1,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's1',
        payload: payload('UserPromptSubmit', 'first'),
      });
      repo.insert({
        projectId: 1,
        source: 'claude',
        eventType: 'Stop',
        sessionId: 's1',
        payload: payload('Stop', 'second'),
      });
      repo.insert({
        projectId: 1,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's2',
        payload: payload('UserPromptSubmit', 'other'),
      });

      worker = startDbReadWorker(dbPath);
      const rows = await worker.recentBySessions(['s1', 's2', 'missing'], 50);
      expect(rows.get('s1')?.map((r) => r.payload?.eventType)).toEqual(['UserPromptSubmit', 'Stop']);
      expect(rows.get('s2')).toHaveLength(1);
      expect(rows.has('missing')).toBe(false);
    } finally {
      if (worker) await worker.close();
      db.close();
    }
  });

  it('并发 worker 池支持 listBySession / listByTools / latestBySession', async () => {
    const dbPath = tmpDbPath();
    const db = openDatabase(dbPath);
    let worker: ReturnType<typeof startDbReadWorker> | null = null;
    try {
      new ProjectRepository(db).register({
        path: 'C:/proj',
        name: 'proj',
        token: 'tok',
        source: 'init',
      });
      const repo = new HookEventRepository(db);
      const ups = repo.insert({
        projectId: 1,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's1',
        payload: JSON.stringify({ eventType: 'UserPromptSubmit', raw: { prompt: 'hi' } }),
      });
      const stop = repo.insert({
        projectId: 1,
        source: 'claude',
        eventType: 'Stop',
        sessionId: 's1',
        payload: JSON.stringify({ eventType: 'Stop', raw: { prompt: 'done' } }),
      });
      const tool = repo.insert({
        projectId: 1,
        source: 'claude',
        eventType: 'PostToolUse',
        sessionId: 's1',
        payload: JSON.stringify({
          eventType: 'PostToolUse',
          toolName: 'AskUserQuestion',
          toolResponse: { answers: { q: 'a' } },
        }),
      });
      worker = startDbReadWorker(dbPath, { workers: 2 });
      const [all, typed, between, byTools, latest, latestStop] = await Promise.all([
        worker.listBySession('s1', 10),
        worker.listBySession('s1', 10, undefined, ['UserPromptSubmit']),
        worker.listBySession('s1', 10, tool, undefined, ups),
        worker.listByTools('s1', ['AskUserQuestion'], null, 10),
        worker.latestBySession('s1'),
        worker.latestBySession('s1', ['Stop']),
      ]);
      expect(all.map((r) => r.id)).toEqual([ups, stop, tool]);
      expect(typed.map((r) => r.id)).toEqual([ups]);
      expect(between.map((r) => r.id)).toEqual([stop]);
      expect(byTools.map((r) => r.id)).toEqual([tool]);
      expect(latest).toEqual({ id: tool, source: 'claude', eventType: 'PostToolUse' });
      expect(latestStop).toEqual({ id: stop, source: 'claude', eventType: 'Stop' });
    } finally {
      if (worker) await worker.close();
      db.close();
    }
  });

  it('runs scoped session list, unread counts and main-event batch reads off main thread', async () => {
    const dbPath = tmpDbPath();
    const db = openDatabase(dbPath);
    let worker: ReturnType<typeof startDbReadWorker> | null = null;
    try {
      const projects = new ProjectRepository(db);
      const p1 = projects.register({ path: 'C:/p1', name: 'p1', token: 't1', source: 'init' }).id;
      const p2 = projects.register({ path: 'C:/p2', name: 'p2', token: 't2', source: 'init' }).id;
      const sessions = new SessionRepository(db);
      sessions.touch('s1', p1);
      sessions.touch('s2', p2);
      const repo = new HookEventRepository(db);
      const ups = repo.insert({
        projectId: p1,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's1',
        payload: JSON.stringify({ raw: { prompt: 'hi' } }),
      });
      repo.insert({
        projectId: p1,
        source: 'claude',
        eventType: 'Stop',
        sessionId: 's1',
        payload: JSON.stringify({ last_assistant_message: 'ok' }),
      });
      repo.insert({
        projectId: p2,
        source: 'claude',
        eventType: 'UserPromptSubmit',
        sessionId: 's2',
        payload: JSON.stringify({ raw: { prompt: 'other' } }),
      });
      sessions.markRead('s1', ups);
      repo.insert({
        projectId: p1,
        source: 'claude',
        eventType: 'Stop',
        sessionId: 's1',
        payload: JSON.stringify({ raw: { last_assistant_message: 'ok2' } }),
      });
      worker = startDbReadWorker(dbPath, { workers: 2 });
      const all = await worker.listWithCounts(undefined, undefined, [p1], 90 * 86_400_000);
      expect(all.map((r) => r.sessionId)).toEqual(['s1']);
      expect(all[0]?.turnOpen).toBe(false);
      const none = await worker.listWithCounts(undefined, undefined, [], 90 * 86_400_000);
      expect(none).toEqual([]);
      const unread = await worker.unreadCountsFor(['s1', 's2'], [p1]);
      expect(unread).toEqual({ s1: 1 });
      const lastMain = await worker.lastMainEventAtMany(['s1', 's2']);
      expect(Object.keys(lastMain).sort()).toEqual(['s1', 's2']);
      expect(lastMain.s1).toBeTruthy();
    } finally {
      if (worker) await worker.close();
      db.close();
    }
  });
});

