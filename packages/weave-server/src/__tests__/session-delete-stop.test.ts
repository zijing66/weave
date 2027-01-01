import { describe, it, expect, beforeEach, afterEach } from 'vitest';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { SessionRepository } from '../repositories/sessions.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { AgentInstanceRepository } from '../repositories/agent-instances.js';
import { createWeaveServer } from '../daemon/server.js';

describe('DELETE /sessions/:id 停止活实例', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let projectId: number;
  let sessions: SessionRepository;
  let events: HookEventRepository;
  let instances: AgentInstanceRepository;
  let killed: string[];
  let closePaneCalls: string[];

  beforeEach(async () => {
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    projectId = projects.register({ path: '/p', name: 'p', token: 't', source: 'init' }).id;
    sessions = new SessionRepository(db);
    events = new HookEventRepository(db);
    instances = new AgentInstanceRepository(db);
    killed = [];
    closePaneCalls = [];
    server = createWeaveServer({
      projects,
      port: 0,
      hookEvents: events,
      hookSessions: sessions,
      agentInstances: instances,
      runtimeSupervisor: {
        killInstance: async (id: string) => {
          killed.push(id);
        },
      } as never,
      messageDeliverer: {
        closePane: async (id: string) => {
          closePaneCalls.push(id);
          return { ok: true };
        },
        forgetSession: () => 0,
      } as never,
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterEach(async () => {
    await new Promise<void>((resolve) => server.close(() => resolve()));
    db.close();
  });

  const seed = (sessionId: string): void => {
    sessions.touch(sessionId, projectId);
    events.insert({ projectId, source: 'claude', eventType: 'UserPromptSubmit', sessionId, payload: '{}' });
  };

  it('删会话时先杀绑定的活 headless 实例，再清会话数据', async () => {
    seed('s-live');
    instances.create({ id: 'wvi-live', projectId, harness: 'claude', executionMode: 'headless', workingDirectory: '/p', command: 'claude' });
    instances.markStatus('wvi-live', 'running');
    instances.bindSession('wvi-live', 's-live');

    const res = await fetch(`http://127.0.0.1:${port}/sessions/s-live`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(killed).toEqual(['wvi-live']);
    expect(closePaneCalls).toEqual([]);
    expect(sessions.getBySessionId('s-live')).toBeUndefined();
  });

  it('没有活 headless 实例时走关 pane 兜底', async () => {
    seed('s-ext');
    const res = await fetch(`http://127.0.0.1:${port}/sessions/s-ext`, { method: 'DELETE' });
    expect(res.status).toBe(200);
    expect(killed).toEqual([]);
    expect(closePaneCalls).toEqual(['s-ext']);
  });
});
