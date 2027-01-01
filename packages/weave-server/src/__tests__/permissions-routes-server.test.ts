import { describe, it, expect, beforeAll, afterAll } from 'vitest';
import { mkdir, mkdtemp, rm, readFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import type { Server } from 'node:http';
import type { DatabaseSync } from 'node:sqlite';
import { openDatabase } from '../db/db.js';
import { ProjectRepository } from '../repositories/projects.js';
import { createWeaveServer } from '../daemon/server.js';
import { setDaemonSettingsDb } from '../daemon/settings.js';
import type { ProjectOpener } from '../daemon/opener.js';

/**
 * 权限子面路由集成（claude/codex/agy 三家 + 步派生）。WEAVE_DATA_DIR 隔离快照
 * 落盘、HOME/USERPROFILE 替身隔离 homedir() 解析的用户级配置——绝不写真机文件。
 */
describe('POST /harness-config/permissions + setup-steps 权限步', () => {
  let db: DatabaseSync;
  let projects: ProjectRepository;
  let server: Server;
  let port: number;
  let dataDir: string;
  let prevDataDir: string | undefined;
  let homeDir: string;
  let prevHome: string | undefined;
  let prevUserProfile: string | undefined;
  const opener: ProjectOpener = {
    openExplorer: async () => {},
    openTerminal: async () => {},
    runInTerminal: async () => {},
  };

  const post = (harness: string, body: Record<string, unknown>): Promise<Response> =>
    fetch(`http://127.0.0.1:${port}/harness-config/permissions`, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ harness, ...body }),
    });

  beforeAll(async () => {
    db = openDatabase(':memory:');
    projects = new ProjectRepository(db);
    dataDir = await mkdtemp(path.join(tmpdir(), 'weave-perm-data-'));
    prevDataDir = process.env.WEAVE_DATA_DIR;
    process.env.WEAVE_DATA_DIR = dataDir;
    homeDir = await mkdtemp(path.join(tmpdir(), 'weave-perm-home-'));
    prevHome = process.env.HOME;
    prevUserProfile = process.env.USERPROFILE;
    process.env.HOME = homeDir;
    process.env.USERPROFILE = homeDir;
    setDaemonSettingsDb(db);
    server = createWeaveServer({ projects, port: 0, opener });
    await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', resolve));
    port = (server.address() as { port: number }).port;
  });

  afterAll(async () => {
    server.close();
    db.close();
    setDaemonSettingsDb(null);
    if (prevDataDir === undefined) delete process.env.WEAVE_DATA_DIR;
    else process.env.WEAVE_DATA_DIR = prevDataDir;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    await rm(dataDir, { recursive: true, force: true });
    await rm(homeDir, { recursive: true, force: true });
  });

  it('claude：两拍确认 → 落盘 defaultMode + skip 键；步派生带 permissions 行', async () => {
    const first = await post('claude', { mode: 'bypassPermissions' });
    expect(first.status).toBe(200);
    const probe = (await first.json()) as { requiresConfirm: boolean; before: string; after: string };
    expect(probe.requiresConfirm).toBe(true);
    expect(probe.after).toContain('"defaultMode": "bypassPermissions"');
    expect(probe.after).toContain('"skipDangerousModePermissionPrompt": true');
    // 未确认不落盘
    expect(JSON.parse(probe.before)).toEqual({});

    const second = await post('claude', { mode: 'bypassPermissions', confirm: true });
    expect(second.status).toBe(200);
    const done = (await second.json()) as { current: string | null };
    expect(done.current).toBe('bypassPermissions');
    const settings = JSON.parse(
      await readFile(path.join(homeDir, '.claude', 'settings.json'), 'utf8'),
    ) as Record<string, unknown>;
    expect(settings['skipDangerousModePermissionPrompt']).toBe(true);

    const steps = await fetch(`http://127.0.0.1:${port}/harness-setup-steps?harness=claude`);
    const stepsBody = (await steps.json()) as {
      steps: Array<{ id: string; state: string; permissions?: { current: string | null; modes: unknown } | null }>;
    };
    const permStep = stepsBody.steps.find((s) => s.id === 'permissions')!;
    expect(permStep.state).toBe('ok');
    expect(permStep.permissions?.current).toBe('bypassPermissions');
    expect(Array.isArray(permStep.permissions?.modes)).toBe(true);
  });

  it('codex：TOML 落 approval_policy/sandbox_mode；mode 白名单 400', async () => {
    const first = await post('codex', { mode: 'fullAccess' });
    const probe = (await first.json()) as { after: string };
    expect(probe.after).toContain('approval_policy = "never"');
    expect(probe.after).toContain('sandbox_mode = "danger-full-access"');

    const second = await post('codex', { mode: 'fullAccess', confirm: true });
    expect(second.status).toBe(200);
    const config = await readFile(path.join(homeDir, '.codex', 'config.toml'), 'utf8');
    expect(config).toContain('approval_policy = "never"');
    expect(config).toContain('sandbox_mode = "danger-full-access"');

    const bad = await post('codex', { mode: 'nope', confirm: true });
    expect(bad.status).toBe(400);
  });

  it('项目视图：未设项目覆盖 = 继承全局档（已完成），项目覆盖与清除可按档切换', async () => {
    const projectPath = path.join(dataDir, 'perm-project');
    await mkdir(projectPath, { recursive: true });
    const projectId = projects.register({ path: projectPath, name: 'perm-project', token: 't', source: 'init' }).id;
    const fetchSteps = async () => {
      const res = await fetch(`http://127.0.0.1:${port}/harness-setup-steps?harness=codex&projectId=${projectId}`);
      const body = (await res.json()) as {
        steps: Array<{
          id: string;
          state: string;
          permissions?: {
            state: string;
            inherited?: boolean;
            globalCurrent?: string | null;
            current: string | null;
          } | null;
        }>;
      };
      return body.steps.find((s) => s.id === 'permissions')!;
    };

    const inherited = await fetchSteps();
    expect(inherited.state).toBe('ok');
    expect(inherited.permissions).toMatchObject({
      state: 'ok',
      inherited: true,
      globalCurrent: 'fullAccess',
      current: null,
    });

    const setProject = await post('codex', { projectId, mode: 'readOnly', confirm: true });
    expect(setProject.status).toBe(200);
    const overridden = await fetchSteps();
    expect(overridden.state).toBe('ok');
    expect(overridden.permissions).toMatchObject({
      inherited: false,
      globalCurrent: 'fullAccess',
      current: 'readOnly',
    });

    const resetProject = await post('codex', { projectId, action: 'reset', confirm: true });
    expect(resetProject.status).toBe(200);
    const backToInherit = await fetchSteps();
    expect(backToInherit.state).toBe('ok');
    expect(backToInherit.permissions).toMatchObject({
      inherited: true,
      globalCurrent: 'fullAccess',
      current: null,
    });
  });

  it('agy：toolPermission 落 settings.json；reset 清键回 pending', async () => {
    const second = await post('antigravity', { mode: 'always-proceed', confirm: true });
    expect(second.status).toBe(200);
    const settingsPath = path.join(homeDir, '.gemini', 'antigravity-cli', 'settings.json');
    const settings = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect(settings['toolPermission']).toBe('always-proceed');

    const reset = await post('antigravity', { action: 'reset', confirm: true });
    expect(reset.status).toBe(200);
    const after = JSON.parse(await readFile(settingsPath, 'utf8')) as Record<string, unknown>;
    expect('toolPermission' in after).toBe(false);

    const steps = await fetch(`http://127.0.0.1:${port}/harness-setup-steps?harness=antigravity`);
    const stepsBody = (await steps.json()) as { steps: Array<{ id: string; state: string }> };
    expect(stepsBody.steps.find((s) => s.id === 'permissions')!.state).toBe('pending');
  });
});
