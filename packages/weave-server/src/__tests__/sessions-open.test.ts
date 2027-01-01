import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { writeFileSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createRuntimeRegistry } from '@weavecode/harness';
import { HARNESS_KEYS } from '@weavecode/core';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { SessionRepository } from '../repositories/sessions.js';
import { createWeaveServer } from '../daemon/server.js';
import { setDaemonSettingsDb, writeDaemonSettings, type TerminalSettings } from '../daemon/settings.js';
import { SessionProbe } from '../daemon/session-probe.js';
import { MessageDeliverer } from '../hooks/message-deliverer.js';
import type { ProjectOpener } from '../daemon/opener.js';

const SESSION = 'sess-open-1';
/** 转录已从磁盘上消失的会话（会话行还在，`--resume` 接不回来）。 */
const SESSION_GONE = 'sess-gone';
/** 刚建、还没跑过的会话：宿主已建出空转录文件，首条消息才写内容。 */
const SESSION_NEW = 'sess-new';
/** 验 wait=true 等就绪的会话（opener 拉起后补 SessionStart）。 */
const SESSION_WAIT = 'sess-wait';

describe('POST /sessions/:id/open-terminal', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let projectPath: string;
  let projectId: number;
  let hookEvents: HookEventRepository;
  let opener: ProjectOpener & {
    runCalls: Array<{ dir: string; argv: string[]; terminal: TerminalSettings }>;
    atCalls: Array<{ dir: string; argv: string[]; target: string }>;
  };
  let hooksTmp: string;

  const post = (url: string): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}${url}`, {
      method: 'POST',
    });

  beforeAll(async () => {
    db = openDatabase(':memory:');
    const projects = new ProjectRepository(db);
    projectPath = await mkdtemp(path.join(tmpdir(), 'weave-open-term-'));
    const row = projects.register({
      path: projectPath,
      name: 'open-term-test',
      token: 'ptoken',
      source: 'init',
    });
    projectId = row.id;
    hookEvents = new HookEventRepository(db);
    const sessions = new SessionRepository(db);
    // claude 会话（有事件 + 有项目）
    sessions.touch(SESSION, row.id);
    hookEvents.insert({ projectId: row.id, source: 'claude', eventType: 'Stop', sessionId: SESSION, payload: '{}' });
    // 同上，但转录文件已经没了（被清理/删掉）→ 打开前就该 409
    sessions.touch(SESSION_GONE, row.id);
    hookEvents.insert({ projectId: row.id, source: 'claude', eventType: 'Stop', sessionId: SESSION_GONE, payload: '{}' });
    // 刚建的会话：只有 SessionStart，还没发过 prompt（转录是空文件）
    sessions.touch(SESSION_NEW, row.id);
    hookEvents.insert({ projectId: row.id, source: 'claude', eventType: 'SessionStart', sessionId: SESSION_NEW, payload: '{}' });
    sessions.touch(SESSION_WAIT, row.id);
    hookEvents.insert({ projectId: row.id, source: 'claude', eventType: 'Stop', sessionId: SESSION_WAIT, payload: '{}' });
    // codex 会话（resume 槽的 openArgs = `codex resume <id>`，id 由 rollout 采集）
    sessions.touch('sess-codex', row.id);
    hookEvents.insert({ projectId: row.id, source: 'codex', eventType: 'Stop', sessionId: 'sess-codex', payload: '{}' });
    // 无事件会话（无法判定 harness → 400）
    sessions.touch('sess-no-events', row.id);
    // 无项目会话（有事件可判 harness，但 sessions.project_id 为空 → 400）
    sessions.touch('sess-no-project', null);
    hookEvents.insert({ projectId: row.id, source: 'claude', eventType: 'Stop', sessionId: 'sess-no-project', payload: '{}' });

    opener = {
      runCalls: [],
      atCalls: [],
      openExplorer: async () => {},
      openTerminal: async () => {},
      runInTerminal: async (dir, argv, terminal) => {
        opener.runCalls.push({ dir, argv, terminal });
      },
      runInTerminalAt: async (dir, argv, target) => {
        opener.atCalls.push({ dir, argv, target });
      },
    };
    // 转录探测：SESSION 有一份在，SESSION_GONE 那份不存在（真机上的清理/手删）
    const transcript = path.join(projectPath, 'session.jsonl');
    writeFileSync(transcript, '{"type":"user","message":{"content":"hi"}}\n');
    const sessionProbe = new SessionProbe(undefined, undefined, undefined, undefined, () => 'claude');
    sessionProbe.noteTranscript(SESSION, transcript);
    sessionProbe.noteTranscript(SESSION_GONE, path.join(projectPath, 'gone.jsonl'));
    const empty = path.join(projectPath, 'new.jsonl');
    writeFileSync(empty, '');
    sessionProbe.noteTranscript(SESSION_NEW, empty);
    const waitTranscript = path.join(projectPath, 'wait.jsonl');
    writeFileSync(waitTranscript, '{"type":"user","message":{"content":"hi"}}\n');
    sessionProbe.noteTranscript(SESSION_WAIT, waitTranscript);
    // 带重字段的会话（模型/模式/上下文从转录照会）
    const heavyTranscript = path.join(projectPath, 'heavy.jsonl');
    writeFileSync(
      heavyTranscript,
      JSON.stringify({
        type: 'assistant',
        permissionMode: 'plan',
        message: { model: 'opus', usage: { input_tokens: 10, output_tokens: 5 } },
      }) + '\n',
    );
    sessions.touch('sess-heavy', row.id);
    hookEvents.insert({ projectId: row.id, source: 'claude', eventType: 'Stop', sessionId: 'sess-heavy', payload: '{}' });
    sessionProbe.noteTranscript('sess-heavy', heavyTranscript);
    setDaemonSettingsDb(db);
    hooksTmp = await mkdtemp(path.join(tmpdir(), 'weave-sess-open-hooks-'));
    // 本文件验外部窗口形态（runInTerminal/runInTerminalAt）——preset 钉死 window 形，
    // 不随缺省（web=headless）漂移
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    server = createWeaveServer({
      projects,
      port: 0,
      hookEvents,
      hookSessions: sessions,
      harnesses: createRuntimeRegistry(),
      opener,
      sessionProbe,
      messageDeliverer: new MessageDeliverer({
        sessions,
        projects,
        hookEvents,
        hooksDir: hooksTmp,
      }),
    });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    server.close();
    db.close();
    setDaemonSettingsDb(null);
    await rm(projectPath, { recursive: true, force: true });
    if (hooksTmp) await rm(hooksTmp, { recursive: true, force: true });
  });

  it('opens a claude session with the interactive resume argv in the project dir', async () => {
    const res = await post(`/sessions/${SESSION}/open-terminal`);
    expect(res.status).toBe(200);
    const data = (await res.json()) as { ok: boolean; command: string; cwd: string };
    expect(data).toMatchObject({ ok: true, command: `claude --resume ${SESSION}`, cwd: projectPath });
    // 独立进程语义在 opener（detached+unref）；路由层只校验传参形态
    expect(opener.runCalls).toHaveLength(1);
    expect(opener.runCalls[0]!.dir).toBe(projectPath);
    expect(opener.runCalls[0]!.argv).toEqual(['claude', '--resume', SESSION]);
    expect(opener.runCalls[0]!.terminal.preset).toBe('auto');
  });

  it('带 target：定点附加走 runInTerminalAt，不落到自动落点', async () => {
    const before = opener.runCalls.length;
    const res = await fetch(`http://127.0.0.1:${port}/sessions/${SESSION}/open-terminal`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ target: 'deadbeef:1:2' }),
    });
    expect(res.status).toBe(200);
    expect((await res.json()) as { target?: string }).toMatchObject({ target: 'deadbeef:1:2' });
    expect(opener.atCalls).toEqual([
      { dir: projectPath, argv: ['claude', '--resume', SESSION], target: 'deadbeef:1:2' },
    ]);
    expect(opener.runCalls).toHaveLength(before);
  });

  it('带 target 但 preset 无定点通道 → 400（明确拒绝，不静默忽略）', async () => {
    await writeDaemonSettings({
      terminal: { preset: 'powershell', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    try {
      const res = await fetch(`http://127.0.0.1:${port}/sessions/${SESSION}/open-terminal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ target: 'deadbeef:1:2' }),
      });
      expect(res.status).toBe(400);
      expect(((await res.json()) as { error: string }).error).toContain(
        'cannot attach to a chosen pane',
      );
    } finally {
      await writeDaemonSettings({
        terminal: { preset: 'auto', customCommand: '' },
        locale: 'zh-CN',
        hooks: { enabled: true },
      });
    }
  });

  it('codex 会话也能开：argv = `codex resume <id>`（id 就是 rollout 的 session_meta.session_id）', async () => {
    const before = opener.runCalls.length;
    const res = await post('/sessions/sess-codex/open-terminal');
    expect(res.status).toBe(200);
    expect(((await res.json()) as { command: string }).command).toBe('codex resume sess-codex');
    expect(opener.runCalls).toHaveLength(before + 1);
    expect(opener.runCalls.at(-1)!.argv).toEqual(['codex', 'resume', 'sess-codex']);
  });

  it('spawn 回执起点：launch 信源（codex）直接落 pane 定位，不走 pending', async () => {
    opener.runInTerminal = async (dir, argv, terminal) => {
      opener.runCalls.push({ dir, argv, terminal });
      return { env: { WEZTERM_PANE: '29', WEZTERM_UNIX_SOCKET: 'D:/sock/gui-sock-7' } };
    };
    const res = await post('/sessions/sess-codex/open-terminal');
    expect(res.status).toBe(200);
    // sessionId 已知 → 直接 notePaneEnv（pane-envs.json 有行），不产生 pending-origins
    const paneEnvs = JSON.parse(
      await readFile(path.join(hooksTmp, 'pane-envs.json'), 'utf8'),
    ) as Record<string, Record<string, string>>;
    expect(paneEnvs['sess-codex']).toMatchObject({ WEZTERM_PANE: '29' });
    await expect(readFile(path.join(hooksTmp, 'pending-origins.json'), 'utf8')).rejects.toThrow();
  });

  it('转录已丢失 → 409（不 spawn 一个注定报 "No conversation found" 的进程）', async () => {
    const before = opener.runCalls.length;
    const res = await post(`/sessions/${SESSION_GONE}/open-terminal`);
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('transcript');
    expect(opener.runCalls).toHaveLength(before);
  });

  it('刚建的会话（空转录、还没跑过）不判丢失：打开照常', async () => {
    const before = opener.runCalls.length;
    const res = await post(`/sessions/${SESSION_NEW}/open-terminal`);
    expect(res.status).toBe(200);
    expect(opener.runCalls).toHaveLength(before + 1);
  });

  it('GET /sessions 逐行带 transcriptPresent：列表与 --resume 对齐同一份文件', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/sessions`);
    const { sessions: rows } = (await res.json()) as {
      sessions: Array<{ sessionId: string; transcriptPresent: boolean | null }>;
    };
    const byId = new Map(rows.map((r) => [r.sessionId, r.transcriptPresent]));
    expect(byId.get(SESSION)).toBe(true);
    expect(byId.get(SESSION_GONE)).toBe(false);
    // 没跑过的会话没内容不是丢失（空文件是宿主的正常初态）→ null，不挂提示
    expect(byId.get(SESSION_NEW)).toBeNull();
    // 不报转录路径的会话（codex）判不动 → null，前端也就不挂提示
    expect(byId.get('sess-codex')).toBeNull();
  });

  it('GET /sessions 逐行带 liveInstances：无活实例 = 0（双开判据的事实面）', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/sessions`);
    const { sessions: rows } = (await res.json()) as {
      sessions: Array<{ sessionId: string; liveInstances: number }>;
    };
    expect(rows.length).toBeGreaterThan(0);
    // 这些会话 id 不可能出现在真机注册表里 → 0；>1 的合成在 liveness 层单测覆盖
    for (const r of rows) expect(r.liveInstances).toBe(0);
  });

  it('GET /sessions 逐行带 canOpenTerminal：按 harness 的 resume 槽派生', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/sessions`);
    const { sessions: rows } = (await res.json()) as {
      sessions: Array<{ sessionId: string; canOpenTerminal: boolean }>;
    };
    const byId = new Map(rows.map((r) => [r.sessionId, r.canOpenTerminal]));
    // claude 注册了 openArgs → 可开（web 只渲染这一位，不再写 s.harness === 'claude'）
    expect(byId.get(SESSION)).toBe(true);
    // codex 也有 openArgs（`codex resume <id>`）→ 可开
    expect(byId.get('sess-codex')).toBe(true);
    // 判不出 harness 的会话（无事件）→ 不可开，不猜
    expect(byId.get('sess-no-events')).toBe(false);
  });

  it('GET /sessions?light=1 模型取已缓存值，其余重字段不下发', async () => {
    type Row = {
      model: string | null;
      modelAlias: string | null;
      mode: string | null;
      effort: string | null;
      contextTokens: number | null;
      transcriptPresent: boolean | null;
    };
    const read = async (qs: string): Promise<Row> => {
      const res = await fetch(`http://127.0.0.1:${port}/sessions?ids=sess-heavy${qs}`);
      const { sessions: rows } = (await res.json()) as { sessions: Row[] };
      return rows[0]!;
    };
    const full = await read('');
    expect(full.model).toBe('opus');
    expect(full.mode).toBe('plan');
    expect(full.contextTokens).toBe(15);
    const light = await read('&light=1');
    expect(light.model).toBe('opus');
    expect(light.modelAlias).toBe(full.modelAlias);
    expect(light.mode).toBeNull();
    expect(light.effort).toBeNull();
    expect(light.contextTokens).toBeNull();
    expect(light.transcriptPresent).toBe(true);
  });

  it('GET /sessions?ids= 单行补拉仍下发全量 harness modelCatalog（不按返回会话截断）', async () => {
    const res = await fetch(`http://127.0.0.1:${port}/sessions?ids=sess-heavy`);
    const body = (await res.json()) as { modelCatalog: Record<string, unknown> };
    expect(Object.keys(body.modelCatalog).sort()).toEqual([...HARNESS_KEYS].sort());
    expect(Array.isArray(body.modelCatalog['claude'])).toBe(true);
  });

  it('returns 404 for an unknown session', async () => {
    expect((await post('/sessions/nope/open-terminal')).status).toBe(404);
  });

  it('returns 400 when the session has no events to determine its harness', async () => {
    const res = await post('/sessions/sess-no-events/open-terminal');
    expect(res.status).toBe(400);
  });

  it('returns 400 when the session is not bound to a project', async () => {
    const res = await post('/sessions/sess-no-project/open-terminal');
    expect(res.status).toBe(400);
  });

  it('wait=true：spawn 后等 SessionStart 并返回 ack；缺省立即返回不带 ack', async () => {
    const before = opener.runCalls.length;
    const immediate = await post(`/sessions/${SESSION_WAIT}/open-terminal`);
    expect(immediate.status).toBe(200);
    expect(((await immediate.json()) as { ack?: string }).ack).toBeUndefined();
    expect(opener.runCalls).toHaveLength(before + 1);

    const original = opener.runInTerminal;
    opener.runInTerminal = async (dir, argv, terminal) => {
      opener.runCalls.push({ dir, argv, terminal });
      hookEvents.insert({
        projectId,
        source: 'claude',
        eventType: 'SessionStart',
        sessionId: SESSION_WAIT,
        payload: '{}',
      });
    };
    try {
      const res = await fetch(`http://127.0.0.1:${port}/sessions/${SESSION_WAIT}/open-terminal`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ wait: true }),
      });
      expect(res.status).toBe(200);
      expect(await res.json()).toMatchObject({ ok: true, ack: 'session-start' });
    } finally {
      opener.runInTerminal = original;
    }
  });
});
