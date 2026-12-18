import { describe, expect, it, beforeEach, afterEach, vi } from 'vitest';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { DatabaseSync } from 'node:sqlite';
import { createRuntimeRegistry } from '@weavecode/harness';
import { openDatabase } from '../../db/db.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { HookEventRepository } from '../../repositories/hook-events.js';
import { SessionRepository } from '../../repositories/sessions.js';
import { SessionProbe } from '../session-probe.js';
import { setDaemonSettingsDb, writeDaemonSettings } from '../settings.js';
import {
  createEnsureOpen,
  openSessionTerminal,
  readyBaselineOf,
  waitSessionReady,
  type SessionOpenDeps,
} from '../session-open.js';
import type { ProjectOpener } from '../opener.js';

describe('会话就绪等待（waitSessionReady / openSessionTerminal wait / createEnsureOpen）', () => {
  const SESSION = 'sess-wait-1';
  let db: DatabaseSync;
  let projectPath: string;
  let projectId: number;
  let hookEvents: HookEventRepository;
  let openerCalls: string[][];
  let opener: ProjectOpener;
  let deps: SessionOpenDeps;

  beforeEach(async () => {
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    projectPath = await mkdtemp(path.join(tmpdir(), 'weave-open-wait-'));
    projectId = projects.register({
      path: projectPath,
      name: 'open-wait',
      token: 't',
      source: 'init',
    }).id;
    hookEvents = new HookEventRepository(db);
    const sessions = new SessionRepository(db);
    sessions.touch(SESSION, projectId);
    hookEvents.insert({ projectId, source: 'claude', eventType: 'Stop', sessionId: SESSION, payload: '{}' });
    const transcript = path.join(projectPath, 'session.jsonl');
    await writeFile(transcript, '{"type":"user","message":{"content":"hi"}}\n');
    const sessionProbe = new SessionProbe(undefined, undefined, undefined, undefined, () => 'claude');
    sessionProbe.noteTranscript(SESSION, transcript);
    openerCalls = [];
    opener = {
      openExplorer: async () => {},
      openTerminal: async () => {},
      runInTerminal: async (_dir, argv) => {
        openerCalls.push(argv);
      },
    };
    setDaemonSettingsDb(db);
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    deps = {
      hookSessions: sessions,
      hookEvents,
      projects,
      harnesses: createRuntimeRegistry(),
      sessionProbe,
      opener,
      livenessOf: () => new Map(),
    };
  });

  afterEach(async () => {
    setDaemonSettingsDb(null);
    db.close();
    await rm(projectPath, { recursive: true, force: true });
  });

  it('基线后落 SessionStart → ack session-start', async () => {
    const baseline = readyBaselineOf(deps, SESSION);
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'SessionStart',
      sessionId: SESSION,
      payload: '{}',
    });
    await expect(waitSessionReady(deps, SESSION, baseline)).resolves.toEqual({
      ok: true,
      ack: 'session-start',
    });
  });

  it('基线之前的 SessionStart 不算；都没有 → 15s 超时报错', async () => {
    hookEvents.insert({
      projectId,
      source: 'claude',
      eventType: 'SessionStart',
      sessionId: SESSION,
      payload: '{}',
    });
    const baseline = readyBaselineOf(deps, SESSION);
    vi.useFakeTimers();
    try {
      const pending = waitSessionReady(deps, SESSION, baseline);
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toEqual({
        ok: false,
        error: 'session did not report ready within 15s',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('没有 SessionStart 但注册表活 → ack registry', async () => {
    const baseline = readyBaselineOf(deps, SESSION);
    vi.useFakeTimers();
    try {
      const pending = waitSessionReady(
        { ...deps, livenessOf: () => new Map([[SESSION, true]]) },
        SESSION,
        baseline,
      );
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toEqual({ ok: true, ack: 'registry' });
    } finally {
      vi.useRealTimers();
    }
  });

  it('openSessionTerminal wait=true：spawn 后等 SessionStart 并带回 ack', async () => {
    opener.runInTerminal = async (_dir, argv) => {
      openerCalls.push(argv);
      hookEvents.insert({
        projectId,
        source: 'claude',
        eventType: 'SessionStart',
        sessionId: SESSION,
        payload: '{}',
      });
    };
    const result = await openSessionTerminal(deps, SESSION, undefined, { wait: true });
    expect(result).toMatchObject({ ok: true, ack: 'session-start', sessionId: SESSION });
    expect(openerCalls).toHaveLength(1);
  });

  it('openSessionTerminal 缺省不等：立即返回、不带 ack', async () => {
    const result = await openSessionTerminal(deps, SESSION);
    expect(result.ok).toBe(true);
    expect(result.ok && result.ack).toBeUndefined();
    expect(openerCalls).toHaveLength(1);
  });

  it('openSessionTerminal wait=true 超时 → 504 + 原因', async () => {
    let spawned!: () => void;
    const spawnDone = new Promise<void>((resolve) => {
      spawned = resolve;
    });
    opener.runInTerminal = async (_dir, argv) => {
      openerCalls.push(argv);
      vi.useFakeTimers();
      spawned();
    };
    try {
      const pending = openSessionTerminal(deps, SESSION, undefined, { wait: true });
      await spawnDone;
      await vi.advanceTimersByTimeAsync(15_000);
      await expect(pending).resolves.toEqual({
        ok: false,
        status: 504,
        error: 'session did not report ready within 15s',
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('createEnsureOpen 单飞：并发拉起只 spawn 一次、都拿到 ack', async () => {
    opener.runInTerminal = async (_dir, argv) => {
      openerCalls.push(argv);
      await new Promise((resolve) => setTimeout(resolve, 10));
      hookEvents.insert({
        projectId,
        source: 'claude',
        eventType: 'SessionStart',
        sessionId: SESSION,
        payload: '{}',
      });
    };
    const ensureOpen = createEnsureOpen(deps);
    const [a, b] = await Promise.all([ensureOpen(SESSION), ensureOpen(SESSION)]);
    expect(a).toEqual({ ok: true, ack: 'session-start' });
    expect(b).toEqual({ ok: true, ack: 'session-start' });
    expect(openerCalls).toHaveLength(1);
  });
});
