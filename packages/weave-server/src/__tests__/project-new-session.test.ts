import { describe, it, expect, beforeAll, afterAll, vi } from 'vitest';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { CLAUDE_DRIVER, HarnessRegistry, createRuntimeRegistry } from '@weavecode/harness';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { createWeaveServer } from '../daemon/server.js';
import { setDaemonSettingsDb, writeDaemonSettings, type TerminalSettings } from '../daemon/settings.js';
import { MessageDeliverer } from '../hooks/message-deliverer.js';
import { SessionRepository } from '../repositories/sessions.js';
import { HookEventRepository } from '../repositories/hook-events.js';
import { readWorktreeRegistry } from '../daemon/worktree.js';
import { startSessionInProject } from '../daemon/routes/projects.js';
import type { ProjectOpener } from '../daemon/opener.js';

describe('POST /projects/:id/new-session', () => {
  let db: DatabaseSync;
  let server: Server;
  let port: number;
  let projects: ProjectRepository;
  let projectPath: string;
  let projectId: number;
  let runCalls: Array<{ dir: string; argv: string[]; terminal: TerminalSettings }>;
  /** 记录 runInTerminal 调用的假终端（一条 501 用例要另起一个注册表不同的服务）。 */
  let opener: ProjectOpener;
  /** 临时项目目录清单（afterAll 统一清）。 */
  const tmpDirs: string[] = [];
  let hooksTmp: string;
  let saRoot: string;

  const post = (url: string, body?: unknown): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}${url}`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify(body ?? {}),
    });

  /** 新注册一个项目目录，并把 init 选择结果写进它的 `.weave/config.yaml`。 */
  async function makeProject(name: string, harnesses: string[]): Promise<number> {
    const dir = await mkdtemp(path.join(tmpdir(), `weave-new-session-${name}-`));
    tmpDirs.push(dir);
    await mkdir(path.join(dir, '.weave'), { recursive: true });
    await writeFile(
      path.join(dir, '.weave', 'config.yaml'),
      `initVersion: 0.1.0\nharnesses: ${JSON.stringify(harnesses)}\n`,
      'utf-8',
    );
    return projects.register({ path: dir, name, token: `${name}-token`, source: 'init' }).id;
  }

  beforeAll(async () => {
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    projectPath = await mkdtemp(path.join(tmpdir(), 'weave-new-session-'));
    tmpDirs.push(projectPath);
    projectId = projects.register({
      path: projectPath,
      name: 'new-session-test',
      token: 'nstoken',
      source: 'init',
    }).id;
    runCalls = [];
    opener = {
      openExplorer: async () => {},
      openTerminal: async () => {},
      runInTerminal: async (dir, argv, terminal) => {
        runCalls.push({ dir, argv, terminal });
      },
    };
    setDaemonSettingsDb(db);
    await writeDaemonSettings({
      terminal: { preset: 'auto', customCommand: '' },
      locale: 'zh-CN',
      hooks: { enabled: true },
    });
    // 真 deliverer（临时 hooksDir）：起点候选落盘的断言面
    hooksTmp = await mkdtemp(path.join(tmpdir(), 'weave-new-session-hooks-'));
    tmpDirs.push(hooksTmp);
    saRoot = await mkdtemp(path.join(tmpdir(), 'weave-new-session-sa-root-'));
    tmpDirs.push(saRoot);
    server = createWeaveServer({
      projects,
      port: 0,
      harnesses: createRuntimeRegistry(),
      opener,
      hooksDir: hooksTmp, // worktree 登记落盘的断言面（同起点候选口径）
      superagentRoot: saRoot,
      messageDeliverer: new MessageDeliverer({
        sessions: new SessionRepository(db),
        projects,
        hookEvents: new HookEventRepository(db),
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
    for (const dir of tmpDirs) await rm(dir, { recursive: true, force: true });
  });

  it('用 harness 裸 bin（新会话，不带 resume 参数）落进项目目录', async () => {
    const res = await post(`/projects/${projectId}/new-session`);
    expect(res.status).toBe(200);
    expect((await res.json()) as { command: string }).toMatchObject({
      ok: true,
      command: 'claude',
      cwd: projectPath,
    });
    expect(runCalls).toEqual([
      { dir: projectPath, argv: ['claude'], terminal: { preset: 'auto', customCommand: '', webShell: '' } },
    ]);
  });

  it('本项目一台终端都没开也照样起（落点自决，不是硬闸）', async () => {
    const before = runCalls.length;
    const res = await post(`/projects/${projectId}/new-session`);
    expect(res.status).toBe(200);
    expect(runCalls.slice(before).map((c) => c.argv)).toEqual([['claude']]);
  });

  it('未知项目 404', async () => {
    expect((await post('/projects/9999/new-session')).status).toBe(404);
  });

  it('taskPath 归属校验：superagent 记录区 projects/<项目>/** 归 <项目>，传给 superagent 项目 409 拒建', async () => {
    const recDir = path.join(saRoot, 'projects', 'new-session-test');
    await mkdir(path.join(recDir, '标准测试'), { recursive: true });
    await writeFile(path.join(recDir, '.project-id'), `${projectId}\n`, 'utf-8');
    const taskPath = path.join(recDir, '标准测试', 'run.mjs');
    const saId = projects.register({
      path: saRoot,
      name: 'weave-sa',
      token: 'sa-root-token',
      source: 'init',
      superagent: true,
    }).id;
    const before = runCalls.length;
    const wrong = await post(`/projects/${saId}/new-session`, { taskPath });
    expect(wrong.status).toBe(409);
    expect(((await wrong.json()) as { error: string }).error).toContain(`projectId ${projectId}`);
    expect(runCalls).toHaveLength(before);
    const right = await post(`/projects/${projectId}/new-session`, { taskPath });
    expect(right.status).toBe(200);
    expect(runCalls.slice(before).map((c) => c.argv)).toEqual([['claude']]);
  });

  it('超级代理项目：MCP/联邦自动创建 409，前台手动创建照常', async () => {
    const dir = await mkdtemp(path.join(tmpdir(), 'weave-new-session-sa-'));
    tmpDirs.push(dir);
    await mkdir(path.join(dir, '.weave'), { recursive: true });
    await writeFile(path.join(dir, '.weave', 'config.yaml'), 'initVersion: 0.1.0\nharnesses: ["claude"]\n', 'utf-8');
    const id = projects.register({
      path: dir,
      name: 'sa-new-session',
      token: 'sa-new-session-token',
      source: 'init',
      superagent: true,
    }).id;
    const before = runCalls.length;
    const auto = await post(`/projects/${id}/new-session`, { __viaMcp: true });
    expect(auto.status).toBe(409);
    expect(((await auto.json()) as { error: string }).error).toContain('manually');
    expect(runCalls).toHaveLength(before);
    const manual = await post(`/projects/${id}/new-session`);
    expect(manual.status).toBe(200);
    expect(runCalls.slice(before).map((c) => c.argv)).toEqual([['claude']]);
  });

  it('body 指定已接入的 harness：起它', async () => {
    const id = await makeProject('pick', ['claude', 'codex']);
    runCalls = [];
    const res = await post(`/projects/${id}/new-session`, { harness: 'claude' });
    expect(res.status).toBe(200);
    expect(runCalls.map((c) => c.argv)).toEqual([['claude']]);
  });

  it('未接入的 harness 409（不替用户跨配置起会话）、非法值 400', async () => {
    const id = await makeProject('codex-only', ['codex']);
    const before = runCalls.length;
    const res = await post(`/projects/${id}/new-session`, { harness: 'claude' });
    expect(res.status).toBe(409);
    expect(((await res.json()) as { error: string }).error).toContain('not integrated');
    expect((await post(`/projects/${id}/new-session`, { harness: 'bogus' })).status).toBe(400);
    expect(runCalls).toHaveLength(before);
  });

  it('body 指定 codex：起 codex 裸 bin（与手动 TUI 同一路径，hook 由共享 daemon 代跑）', async () => {
    const id = await makeProject('codex-pick', ['codex']);
    runCalls = [];
    const res = await post(`/projects/${id}/new-session`, { harness: 'codex' });
    expect(res.status).toBe(200);
    expect(runCalls.map((c) => c.argv)).toEqual([['codex']]);
  });

  it('spawn 回执起点：launch 信源的 harness（codex）记起点候选，hook 信源（claude）不记', async () => {
    const codexId = await makeProject('origin-codex', ['codex']);
    const claudeId = await makeProject('origin-claude', ['claude']);
    runCalls = [];
    opener.runInTerminal = async (dir, argv, terminal) => {
      runCalls.push({ dir, argv, terminal });
      return { env: { WEZTERM_PANE: '42', WEZTERM_UNIX_SOCKET: 'D:/sock/gui-sock-9' } };
    };
    await post(`/projects/${codexId}/new-session`, { harness: 'codex' });
    await post(`/projects/${claudeId}/new-session`, { harness: 'claude' });
    // 起点候选落盘（paneEnvSource='launch' 才记；claude 的 pending 永无人认领，不记）
    const origins = JSON.parse(
      await readFile(path.join(hooksTmp, 'pending-origins.json'), 'utf8'),
    ) as Array<{ harness: string; projectId: number; env: Record<string, string> }>;
    expect(origins).toHaveLength(1);
    expect(origins[0]).toMatchObject({
      harness: 'codex',
      projectId: codexId,
      env: { WEZTERM_PANE: '42' },
    });
  });

  it('引导注入：spec 声明 bootstrapText 且有 spawn 回执 → 延时向起点 pane 贴文本并补 CR', async () => {
    vi.useFakeTimers();
    try {
      const texts: Array<{ paneId: string; text: string }> = [];
      const keys: Array<{ paneId: string; keys: string }> = [];
      const codexId = await makeProject('bootstrap-codex', ['codex']);
      runCalls = [];
      opener.runInTerminal = async (dir, argv, terminal) => {
        runCalls.push({ dir, argv, terminal });
        return { env: { WEZTERM_PANE: '7', WEZTERM_UNIX_SOCKET: 'D:/sock/gui-sock-3' } };
      };
      const terminal = {
        available: () => true,
        listPanes: async () => [],
        locatePane: async (env: Record<string, string>) => env['WEZTERM_PANE'] ?? null,
        sendText: async (paneId: string, text: string) => {
          texts.push({ paneId, text });
        },
        sendKeys: async (paneId: string, sent: string) => {
          keys.push({ paneId, keys: sent });
        },
        closePane: async () => {},
      };
      const alt = createWeaveServer({
        projects,
        port: 0,
        harnesses: createRuntimeRegistry(),
        opener,
        terminal,
      });
      await new Promise<void>((resolve) => alt.listen(0, '127.0.0.1', resolve));
      const altPort = (alt.address() as { port: number }).port;
      const postAlt = (body?: unknown): Promise<Response> =>
        fetch(`http://127.0.0.1:${altPort}/projects/${codexId}/new-session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        });
      try {
        await postAlt({ harness: 'codex' });
        // T1 前不注入
        expect(texts).toHaveLength(0);
        await vi.advanceTimersByTimeAsync(8_000);
        // T1：/rename <项目名> 贴进起点 pane
        expect(texts).toEqual([{ paneId: '7', text: '/rename bootstrap-codex' }]);
        expect(keys).toHaveLength(0);
        // T2 补 CR、T3 整段重来——定时器在 T1 的 sendText 微任务延续里才注册，
        // 先冲几拍微任务让它挂上，再一把跑完
        for (let i = 0; i < 5; i++) await Promise.resolve();
        await vi.runAllTimersAsync();
        expect(keys).toEqual([{ paneId: '7', keys: '\r' }]);
        expect(texts).toEqual([
          { paneId: '7', text: '/rename bootstrap-codex' },
          { paneId: '7', text: '/rename bootstrap-codex' },
        ]);
      } finally {
        alt.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('引导注入不触发：无 spawn 回执（legacy start）或 harness 未声明 bootstrapText（claude）', async () => {
    vi.useFakeTimers();
    try {
      const texts: string[] = [];
      const terminal = {
        available: () => true,
        listPanes: async () => [],
        locatePane: async () => '9',
        sendText: async (_paneId: string, text: string) => {
          texts.push(text);
        },
        sendKeys: async () => {},
        closePane: async () => {},
      };
      const alt = createWeaveServer({
        projects,
        port: 0,
        harnesses: createRuntimeRegistry(),
        opener,
        terminal,
      });
      await new Promise<void>((resolve) => alt.listen(0, '127.0.0.1', resolve));
      const altPort = (alt.address() as { port: number }).port;
      const postAlt = (id: number, body?: unknown): Promise<Response> =>
        fetch(`http://127.0.0.1:${altPort}/projects/${id}/new-session`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(body ?? {}),
        });
      try {
        // claude：无 bootstrapText（SessionStart 启动即发，无需引导）
        const claudeId = await makeProject('bootstrap-claude', ['claude']);
        opener.runInTerminal = async (dir, argv, terminal) => {
          runCalls.push({ dir, argv, terminal });
          return { env: { WEZTERM_PANE: '8' } };
        };
        await postAlt(claudeId, { harness: 'claude' });
        // codex 但无回执（fake opener 这次不返回 origin）
        const codexId = await makeProject('bootstrap-noorigin', ['codex']);
        opener.runInTerminal = async (dir, argv, terminal) => {
          runCalls.push({ dir, argv, terminal });
        };
        await postAlt(codexId, { harness: 'codex' });
        await vi.advanceTimersByTimeAsync(15_000);
        expect(texts).toEqual([]);
      } finally {
        alt.close();
      }
    } finally {
      vi.useRealTimers();
    }
  });

  it('已接入但注册表里没有该 harness（无 resume 槽）→ 501，缺省亦然', async () => {
    const id = await makeProject('no-driver', ['codex']);
    // 只注册 claude 的注册表：codex 在 init 选择结果里，但 weave 手里没有它的驱动。
    const claudeOnly = new HarnessRegistry();
    claudeOnly.register(CLAUDE_DRIVER);
    const alt = createWeaveServer({ projects, port: 0, harnesses: claudeOnly, opener });
    await new Promise<void>((resolve) => alt.listen(0, '127.0.0.1', resolve));
    const altPort = (alt.address() as { port: number }).port;
    const postAlt = (body?: unknown): Promise<Response> =>
      fetch(`http://127.0.0.1:${altPort}/projects/${id}/new-session`, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body ?? {}),
      });
    try {
      const before = runCalls.length;
      expect((await postAlt({ harness: 'codex' })).status).toBe(501);
      expect((await postAlt()).status).toBe(501);
      expect(runCalls).toHaveLength(before);
    } finally {
      alt.close();
    }
  });

  // ---- B5：会话级 worktree 绑定（真临时 git 仓；sessionEnd 并回见 worktree.test.ts）----
  describe('worktree 隔离选项', () => {
    const hasGit = (() => {
      try {
        execFileSync('git', ['--version'], { stdio: 'ignore' });
        return true;
      } catch {
        return false;
      }
    })();

    const git = (args: string[], cwd: string): string =>
      execFileSync('git', args, { cwd, encoding: 'utf8', env: {
        ...process.env,
        GIT_AUTHOR_NAME: 'weave-test',
        GIT_AUTHOR_EMAIL: 'test@example.invalid',
        GIT_COMMITTER_NAME: 'weave-test',
        GIT_COMMITTER_EMAIL: 'test@example.invalid',
      } });

    it.skipIf(!hasGit)('worktree: true → 会话起在 worktree 路径（cwd 指向 worktree），登记落盘', async () => {
      // 真 git 仓项目（init 选择结果照旧）
      const dir = await mkdtemp(path.join(tmpdir(), 'weave-wt-e2e-'));
      tmpDirs.push(dir);
      execFileSync('git', ['init', '-b', 'main'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.email', 'test@example.invalid'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['config', 'user.name', 'weave-test'], { cwd: dir, stdio: 'ignore' });
      await writeFile(path.join(dir, 'seed.txt'), 'seed\n', 'utf-8');
      execFileSync('git', ['add', '-A'], { cwd: dir, stdio: 'ignore' });
      execFileSync('git', ['commit', '-qm', 'init'], { cwd: dir, stdio: 'ignore' });
      await mkdir(path.join(dir, '.weave'), { recursive: true });
      await writeFile(
        path.join(dir, '.weave', 'config.yaml'),
        'initVersion: 0.1.0\nharnesses: ["claude"]\n',
        'utf-8',
      );
      const id = projects.register({ path: dir, name: 'wt-e2e', token: 'wt-e2e-token', source: 'init' }).id;

      runCalls = [];
      const res = await post(`/projects/${id}/new-session`, { worktree: true });
      expect(res.status).toBe(200);
      const body = (await res.json()) as { cwd: string; worktree?: string };
      expect(body.cwd).not.toBe(dir);
      expect(body.cwd.startsWith(path.join(dir, '.weave', 'worktrees', 'pending-'))).toBe(true);
      // spawn 落点 = worktree 目录
      expect(runCalls.map((c) => c.dir)).toEqual([body.cwd]);
      // 登记落盘（占位键，等首个会话事件按 cwd 认领改绑）
      const entries = readWorktreeRegistry(hooksTmp);
      const pending = Object.values(entries).find((e) => e.projectId === id);
      expect(pending).toBeDefined();
      expect(pending!.path).toBe(body.cwd);
      expect(git(['rev-parse', '--abbrev-ref', 'HEAD'], body.cwd).trim()).toBe(pending!.branch);
      // worktree 目录不进 git status（嵌套 gitignore 生效——.weave/ 本身未跟踪
      // 是测试项目的既有形状，worktrees/ 子树不再单独冒出来）
      expect(git(['status', '--porcelain'], dir)).not.toContain('worktrees');
      // 再起一个会话 = 另一个 worktree（每会话一隔离域；同会话幂等在 worktree.test.ts）
      runCalls = [];
      const again = await post(`/projects/${id}/new-session`, { worktree: true });
      expect((await again.json()) as { cwd: string }).toMatchObject({
        ok: true,
      });
      expect(runCalls[0]!.dir).not.toBe(body.cwd);
    });

    it.skipIf(!hasGit)('非 git 项目 + worktree: true → 409（如实报因，不炸不回落）', async () => {
      const id = await makeProject('wt-plain', ['claude']);
      const before = runCalls.length;
      const res = await post(`/projects/${id}/new-session`, { worktree: true });
      expect(res.status).toBe(409);
      expect(((await res.json()) as { error: string }).error).toContain('git');
      expect(runCalls).toHaveLength(before); // 没 spawn（不静默回落到非隔离起法）
    });

    it('worktree 非布尔值 → 400', async () => {
      const id = await makeProject('wt-bad', ['claude']);
      expect((await post(`/projects/${id}/new-session`, { worktree: 'yes' })).status).toBe(400);
    });
  });

  // headless 预建分支：直接调执行核（假 registry 覆盖真 codex，不真起 app-server；
  // executionMode 强制 headless，绕开终端 preset）。
  describe('startSessionInProject headless 预建（precreate）', () => {
    const fakeSpec = (precreate?: (cwd: string) => Promise<string | null>) => ({
      supported: true,
      bin: 'fake-bin',
      args: (id: string) => ['exec', 'resume', id, '-'],
      promptStdin: true,
      openArgs: (id: string) => ['resume', id],
      ...(precreate ? { precreate } : {}),
    });

    const run = async (spec: ReturnType<typeof fakeSpec>, title?: string) => {
      const id = await makeProject(`pre-${Math.random().toString(36).slice(2, 7)}`, ['codex']);
      const project = projects.getById(id)!;
      const binds: Array<[string, string]> = [];
      const titled: Array<[string, string]> = [];
      const spawns: Array<{ instanceId: string; args: string[]; env: Record<string, string>; cwd: string }> = [];
      const deps = {
        projects,
        harnesses: { get: (h: string) => (h === 'codex' ? { resume: spec } : undefined) },
        runtimeSupervisor: {
          spawnInstance: async (
            payload: { instanceId: string; args: string[]; env: Record<string, string>; cwd: string },
            _meta: unknown,
            opts?: { harnessSessionId?: string | null },
          ) => {
            // 真 supervisor 在推帧前按 opts.harnessSessionId 绑定；假件照做。
            if (opts?.harnessSessionId) binds.push([payload.instanceId, opts.harnessSessionId]);
            spawns.push({ instanceId: payload.instanceId, args: payload.args, env: payload.env, cwd: payload.cwd });
          },
        },
        agentInstances: {
          bindSession: (instanceId: string, sessionId: string) => binds.push([instanceId, sessionId]),
        },
        hookSessions: {
          getBySessionId: (sessionId: string) => ({ sessionId }),
          setPendingTitle: (sessionId: string, t: string) => titled.push([sessionId, t]),
        },
      };
      const res = await startSessionInProject(deps as never, project, {
        harness: 'codex',
        executionMode: 'headless',
        ...(title ? { title } : {}),
      });
      // title 认领是 500ms 一拍的限时轮询（行落库后挂 pending）——等一拍再收账。
      await new Promise((r) => setTimeout(r, 650));
      return { res, binds, titled, spawns };
    };

    it('预建成功：openArgs resume 形起、实例起手即绑、title 直挂已知 id', async () => {
      const { res, binds, titled, spawns } = await run(fakeSpec(async () => 'pre-0001'), '任务一');
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.command).toBe('fake-bin resume pre-0001');
      expect(spawns).toHaveLength(1);
      expect(spawns[0]!.args).toEqual(['resume', 'pre-0001']);
      expect(spawns[0]!.env['WEAVE_INSTANCE_ID']).toBe(spawns[0]!.instanceId);
      expect(binds).toEqual([[spawns[0]!.instanceId, 'pre-0001']]);
      expect(titled).toEqual([['pre-0001', '任务一']]);
    });

    it('预建失败（null）→ 回落裸起：不绑实例、title 走 instanceId 轮询分支', async () => {
      const { res, binds, titled, spawns } = await run(fakeSpec(async () => null));
      expect(res.ok).toBe(true);
      expect(spawns[0]!.args).toEqual([]);
      expect(binds).toEqual([]);
      expect(titled).toEqual([]);
    });

    it('无 precreate 能力面（claude 形）→ 裸起不绑，spawn env 照带实例 id', async () => {
      const { res, binds, spawns } = await run(fakeSpec());
      expect(res.ok).toBe(true);
      expect(spawns[0]!.args).toEqual([]);
      expect(binds).toEqual([]);
    });

  });
});
