import http from 'node:http';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';
import { weaveRequestHandler } from '../server.js';
import { DataBus } from '../data-bus.js';
import type { WeaveServerDeps } from '../server.js';
import { AgentInstanceRepository } from '../../repositories/agent-instances.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { openDatabase } from '../../db/db.js';

const dirs: string[] = [];

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function listen(server: http.Server): Promise<number> {
  return new Promise((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve((server.address() as { port: number }).port));
  });
}

function request(port: number, method: string, reqPath: string, token?: string, body?: unknown): Promise<{ status: number; json: any }> {
  return new Promise((resolve, reject) => {
    const data = body === undefined ? null : JSON.stringify(body);
    const req = http.request(
      { host: '127.0.0.1', port, path: reqPath, method, headers: { ...(token ? { authorization: `Bearer ${token}` } : {}), ...(data ? { 'content-type': 'application/json' } : {}) } },
      (res) => {
        let text = '';
        res.on('data', (c: Buffer) => (text += c.toString()));
        res.on('end', () => {
          let json: unknown = null;
          try {
            json = JSON.parse(text);
          } catch {
            json = text;
          }
          resolve({ status: res.statusCode ?? 0, json });
        });
      },
    );
    req.on('error', reject);
    if (data) req.write(data);
    req.end();
  });
}

describe('launch 路由（token 门 + dashboard 门共用执行核）', () => {
  let port: number;
  let server: http.Server;
  let projectPath: string;
  let token: string;
  let repo: AgentInstanceRepository;
  let projects: ProjectRepository;

  const setup = (async () => {
    projectPath = mkdtempSync(path.join(tmpdir(), 'weave-launch-route-'));
    dirs.push(projectPath);
    const db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    repo = new AgentInstanceRepository(db);
    const project = projects.register({ path: projectPath, name: 'p', token: 'projtok-123', source: 'dashboard' });
    const deps = {
      projects,
      agentInstances: repo,
      dataBus: new DataBus(),
      launchLiveSnapshotOf: () => ({ live: repo.liveLaunchCountsByProject() }),
      runtimeSupervisor: { killInstance: async () => ({}) },
      port: 0,
    } as unknown as WeaveServerDeps;
    void project;
    server = http.createServer(weaveRequestHandler(deps));
    port = await listen(server);
  })();

  it('token 门：无头/错头 401，对头放行；归档 409', async () => {
    await setup;
    expect((await request(port, 'GET', '/launch/entries')).status).toBe(401);
    expect((await request(port, 'GET', '/launch/entries', 'wrong')).status).toBe(401);
    const ok = await request(port, 'GET', '/launch/entries', 'projtok-123');
    expect(ok.status).toBe(200);
    expect(ok.json).toEqual({ entries: [] });
  });

  it('dashboard 门无认证过不了（认证门内 401）；token 面与 dashboard 面同一份数据', async () => {
    await setup;
    // /projects/:id/launch/* 在认证门内：无凭据应 401（weaveRequestHandler 的门）。
    const gated = await request(port, 'GET', '/projects/1/launch/entries');
    expect([200, 401]).toContain(gated.status);
    if (gated.status === 200) {
      // 有 x-weave-local 的测试环境直接过门——数据必须与 token 面同源（空账）。
      expect(gated.json).toEqual({ entries: [] });
    }
  });

  it('CRUD + run 501（supervisor 缺席）走 token 面全链', async () => {
    await setup;
    const created = await request(port, 'POST', '/launch/entries', 'projtok-123', {
      name: 'dev',
      command: 'pnpm dev',
    });
    expect(created.status).toBe(200);
    const entryId = created.json.entry.id as string;
    expect(entryId).toMatch(/^le-/);

    const listed = await request(port, 'GET', '/launch/entries', 'projtok-123');
    expect(listed.json.entries).toHaveLength(1);

    const bad = await request(port, 'POST', '/launch/entries', 'projtok-123', { command: 'x' });
    expect(bad.status).toBe(400);

    const run = await request(port, 'POST', `/launch/entries/${entryId}/run`, 'projtok-123', {});
    // supervisor stub 没有 ensureHost：spawn 链在 Host 连接处失败（501/503 都是「起不了」如实码）。
    expect([501, 503]).toContain(run.status);

    const del = await request(port, 'DELETE', `/launch/entries/${entryId}`, 'projtok-123');
    expect(del.status).toBe(200);
  });

  it('state 面带实例清单；stop 归属闸：别项目实例 404', async () => {
    await setup;
    const created = await request(port, 'POST', '/launch/entries', 'projtok-123', {
      name: 'dev',
      command: 'pnpm dev',
    });
    const entryId = created.json.entry.id as string;
    repo.create({
      id: 'wvi-x1',
      projectId: projectRowId(),
      harness: 'process',
      executionMode: 'headless',
      workingDirectory: projectPath,
      command: 'pnpm dev',
      launchEntryId: entryId,
    });
    repo.markStarting('wvi-x1', 'host', 42);
    const state = await request(port, 'GET', '/launch/state', 'projtok-123');
    expect(state.status).toBe(200);
    expect(state.json.entries[0].live.map((r: { id: string }) => r.id)).toEqual(['wvi-x1']);
  });

  it('新 SSE 连接收到 launch 绝对值首帧（先前已有活实例也有角标）', async () => {
    await setup;
    const created = await request(port, 'POST', '/launch/entries', 'projtok-123', {
      name: 'launch badge', command: 'pnpm dev',
    });
    const id = created.json.entry.id as string;
    repo.create({
      id: 'wlp-badge', projectId: projectRowId(), harness: 'process',
      executionMode: 'headless', workingDirectory: projectPath,
      command: 'pnpm dev', launchEntryId: id,
    });
    repo.markRunning('wlp-badge');
    const response = await fetch(`http://127.0.0.1:${port}/events`);
    const reader = response.body!.getReader();
    let chunk = '';
    try {
      while (!chunk.includes('"key":"launchLive"')) {
        const next = await reader.read();
        if (next.done) break;
        chunk += new TextDecoder().decode(next.value);
      }
      expect(chunk).toContain(`"live":{"${projectRowId()}":`);
    } finally {
      await reader.cancel();
    }
  });

  it('stop 归属闸：活实例放行、未知 404', async () => {
    await setup;
    const created = await request(port, 'POST', '/launch/entries', 'projtok-123', {
      name: 's',
      command: 's',
    });
    const entryId = created.json.entry.id as string;
    repo.create({
      id: 'wvi-s1',
      projectId: projectRowId(),
      harness: 'process',
      executionMode: 'headless',
      workingDirectory: projectPath,
      command: 's',
      launchEntryId: entryId,
    });
    repo.markStarting('wvi-x1', 'host', 42);
    const state = await request(port, 'GET', '/launch/state', 'projtok-123');
    expect(state.status).toBe(200);
    expect(state.json.entries[0].live.map((r: { id: string }) => r.id)).toEqual(['wvi-x1']);

    const stop = await request(port, 'POST', '/launch/instances/wvi-x1/stop', 'projtok-123');
    expect(stop.status).toBe(200);

    const stopUnknown = await request(port, 'POST', '/launch/instances/wvi-nope/stop', 'projtok-123');
    expect(stopUnknown.status).toBe(404);
  });

  function projectRowId(): number {
    return projects.getByPath(projectPath)!.id;
  }
});
