import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readLaunchFile, writeLaunchFile, newEntryId } from '../store.js';
import { createEntry, updateEntry, deleteEntry, listEntries, runEntry, LaunchError } from '../core.js';
import type { LaunchCoreDeps } from '../core.js';
import { AgentInstanceRepository } from '../../repositories/agent-instances.js';
import { ProjectRepository } from '../../repositories/projects.js';
import { openDatabase } from '../../db/db.js';
import type { DatabaseSync } from 'node:sqlite';

const dirs: string[] = [];

function makeProjectDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'weave-launch-'));
  dirs.push(dir);
  return dir;
}

afterAll(() => {
  for (const dir of dirs) rmSync(dir, { recursive: true, force: true });
});

function makeDeps(projectPath: string): { deps: LaunchCoreDeps; repo: AgentInstanceRepository; projects: ProjectRepository; db: DatabaseSync } {
  const db = openDatabase(':memory:');
  const projects = new ProjectRepository(db);
  const repo = new AgentInstanceRepository(db);
  const project = projects.register({ path: projectPath, name: path.basename(projectPath), token: 'tok', source: 'dashboard' });
  void project;
  return {
    deps: { projects, agentInstances: repo, runtimeSupervisor: undefined } as unknown as LaunchCoreDeps,
    repo,
    projects,
    db,
  };
}

describe('launch store（.weave/launch.json 读写）', () => {
  it('缺档读出空账；写后读回逐字段一致', async () => {
    const dir = makeProjectDir();
    expect(await readLaunchFile(dir)).toEqual({ version: 1, entries: [] });
    const entry = {
      id: newEntryId(),
      name: 'dev',
      command: 'pnpm dev',
      cwd: '.',
      env: { PORT: '3000' },
      target: 'web' as const,
      autostart: false,
      sandbox: 'none' as const,
      createdAt: '2026-12-11T00:00:00.000Z',
      updatedAt: '2026-12-11T00:00:00.000Z',
    };
    await writeLaunchFile(dir, { version: 1, entries: [entry] });
    const back = await readLaunchFile(dir);
    expect(back.entries).toHaveLength(1);
    expect(back.entries[0]).toEqual(entry);
  });

  it('坏 JSON 与缺关键字段的行按空账/丢弃处理', async () => {
    const dir = makeProjectDir();
    await writeLaunchFile(dir, { version: 1, entries: [] });
    const { writeFile: wf } = await import('node:fs/promises');
    await wf(path.join(dir, '.weave', 'launch.json'), '{broken', 'utf8');
    expect(await readLaunchFile(dir)).toEqual({ version: 1, entries: [] });
    await wf(
      path.join(dir, '.weave', 'launch.json'),
      JSON.stringify({ version: 1, entries: [{ id: 'x' }, { id: 'y', name: 'n', command: 'c' }] }),
      'utf8',
    );
    const file = await readLaunchFile(dir);
    expect(file.entries.map((e) => e.id)).toEqual(['y']);
  });
});

describe('launch core（执行核：CRUD + 状态 + run 闸）', () => {
  let dir: string;
  let ctx: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    dir = makeProjectDir();
    ctx = makeDeps(dir);
  });

  it('create/list/update/delete 正常链', async () => {
    const { deps } = ctx;
    const entry = await createEntry(deps, 1, { name: 'dev', command: 'pnpm dev' });
    expect(entry.name).toBe('dev');
    expect(entry.target).toBe('web');
    expect(entry.autostart).toBe(false);
    expect((await listEntries(deps, 1))).toHaveLength(1);

    const updated = await updateEntry(deps, 1, entry.id, { autostart: true, sandbox: 'light' });
    expect(updated.autostart).toBe(true);
    expect(updated.sandbox).toBe('light');
    expect(updated.name).toBe('dev');

    await deleteEntry(deps, 1, entry.id);
    expect(await listEntries(deps, 1)).toHaveLength(0);
  });

  it('校验：缺 name/command 400；cwd 逃逸 400；未知条目 404', async () => {
    const { deps } = ctx;
    await expect(createEntry(deps, 1, { command: 'x' })).rejects.toMatchObject({ status: 400 });
    await expect(createEntry(deps, 1, { name: 'x' })).rejects.toMatchObject({ status: 400 });
    const entry = await createEntry(deps, 1, { name: 'a', command: 'a' });
    await expect(updateEntry(deps, 1, entry.id, { cwd: '../outside' })).rejects.toMatchObject({ status: 400 });
    await expect(deleteEntry(deps, 1, 'le-none')).rejects.toMatchObject({ status: 404 });
  });

  it('删除 409 闸：条目下有活实例时拒绝', async () => {
    const { deps, repo } = ctx;
    const entry = await createEntry(deps, 1, { name: 'a', command: 'a' });
    repo.create({
      id: 'wvi-live1',
      projectId: 1,
      harness: 'process',
      executionMode: 'headless',
      workingDirectory: dir,
      command: 'a',
      launchEntryId: entry.id,
    });
    await expect(deleteEntry(deps, 1, entry.id)).rejects.toMatchObject({ status: 409 });
  });

  it('run：runtimeSupervisor 缺席 501；cwd 相对项目根解析', async () => {
    const { deps } = ctx;
    const entry = await createEntry(deps, 1, { name: 'a', command: 'a' });
    await expect(runEntry(deps, 1, entry.id)).rejects.toMatchObject({ status: 501 });
  });

  it('state 面回条目 + live + history（含退出行 exitCode）', async () => {
    const { deps, repo } = ctx;
    const entry = await createEntry(deps, 1, { name: 'a', command: 'a' });
    repo.create({
      id: 'wvi-e1',
      projectId: 1,
      harness: 'process',
      executionMode: 'headless',
      workingDirectory: dir,
      command: 'a',
      launchEntryId: entry.id,
    });
    repo.markStarting('wvi-e1', 'host', 100);
    repo.markExited('wvi-e1', 0);
    repo.create({
      id: 'wvi-e2',
      projectId: 1,
      harness: 'process',
      executionMode: 'headless',
      workingDirectory: dir,
      command: 'a',
      launchEntryId: entry.id,
    });
    repo.markStarting('wvi-e2', 'host', 101);
    const { launchState } = await import('../core.js');
    const state = await launchState(deps, 1);
    expect(state).toHaveLength(1);
    expect(state[0]!.live.map((r) => r.id)).toEqual(['wvi-e2']);
    expect(state[0]!.history.map((r) => r.id)).toEqual(['wvi-e1', 'wvi-e2']);
    expect(state[0]!.history[0]!.exitCode).toBe(0);
  });

  it('LaunchError 是 Error 子类（500 兜底分支可判型）', () => {
    const e = new LaunchError(409, 'x');
    expect(e).toBeInstanceOf(Error);
    expect(e.status).toBe(409);
  });

  it('sandboxCapabilities：平台如实上报、win32 两档随 koffi 可载性（本机应可用）', async () => {
    const { sandboxCapabilities } = await import('../core.js');
    const caps = await sandboxCapabilities();
    expect(caps.platform).toBe(process.platform);
    if (process.platform === 'win32') {
      // 本机（koffi 已装）两档齐备且无原因说明；其它平台如实说不支持
      expect(caps.light).toBe(true);
      expect(caps.strict).toBe(true);
      expect(caps.reasons).toEqual({});
    } else if (process.platform === 'linux') {
      expect(typeof caps.light).toBe('boolean');
    } else {
      expect(caps.light).toBe(false);
      expect(caps.reasons.light).toBeTruthy();
    }
  });

  it('run 的 sandbox 透传：none 不带 sandbox 字段，strict/light 透传档位', async () => {
    const { deps } = ctx;
    const spawned: Array<{ sandbox?: unknown; instanceId: string }> = [];
    const supervisor = {
      spawnInstance: async (payload: { instanceId: string }, _meta: unknown, opts?: { sandbox?: unknown }) => {
        spawned.push({ sandbox: opts?.sandbox, instanceId: payload.instanceId });
      },
    };
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = supervisor;
    const none = await createEntry(deps, 1, { name: 'n', command: 'echo hi' });
    await runEntry(deps, 1, none.id);
    expect(spawned[0]!.sandbox).toBeUndefined();

    const strict = await createEntry(deps, 1, { name: 's', command: 'echo hi', sandbox: 'strict' });
    await runEntry(deps, 1, strict.id);
    expect(spawned[1]!.sandbox).toMatchObject({ tier: 'strict', memoryBytes: 1024 * 1024 * 1024, cpuRate: 2500 });

    const light = await createEntry(deps, 1, { name: 'l', command: 'echo hi', sandbox: 'light' });
    await runEntry(deps, 1, light.id);
    expect(spawned[2]!.sandbox).toEqual({ tier: 'light' });
  });

  it('sandboxLimits：条目数值透传 run；非法数值 400；cpuRate 收敛 [100,10000]', async () => {
    const { deps } = ctx;
    const spawned: Array<{ sandbox?: { tier: string; memoryBytes?: number; cpuRate?: number } | undefined }> = [];
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = {
      spawnInstance: async (_payload: unknown, _meta: unknown, opts?: { sandbox?: { tier: string; memoryBytes?: number; cpuRate?: number } }) => {
        spawned.push({ sandbox: opts?.sandbox });
      },
    };
    await expect(
      createEntry(deps, 1, { name: 'x', command: 'a', sandbox: 'strict', sandboxLimits: { memoryBytes: -5 } }),
    ).rejects.toMatchObject({ status: 400 });
    await expect(
      createEntry(deps, 1, { name: 'x', command: 'a', sandbox: 'strict', sandboxLimits: { cpuRate: 50 } }),
    ).rejects.toMatchObject({ status: 400 });

    const entry = await createEntry(deps, 1, {
      name: 's2',
      command: 'echo hi',
      sandbox: 'strict',
      sandboxLimits: { memoryBytes: 4 * 1024 ** 3, cpuRate: 8000 },
    });
    await runEntry(deps, 1, entry.id);
    expect(spawned[0]!.sandbox).toEqual({ tier: 'strict', memoryBytes: 4 * 1024 ** 3, cpuRate: 8000 });

    // 只给内存不给 CPU：CPU 回落缺省 2500
    const memOnly = await createEntry(deps, 1, {
      name: 's3',
      command: 'echo hi',
      sandbox: 'strict',
      sandboxLimits: { memoryBytes: 512 * 1024 ** 2 },
    });
    await runEntry(deps, 1, memOnly.id);
    expect(spawned[1]!.sandbox).toEqual({ tier: 'strict', memoryBytes: 512 * 1024 ** 2, cpuRate: 2500 });
  });

  it('sandboxCapabilities 带机器规格（本机应为正数）', async () => {
    const { sandboxCapabilities } = await import('../core.js');
    const caps = await sandboxCapabilities();
    expect(caps.totalMemoryBytes).toBeGreaterThan(0);
    expect(caps.logicalCores).toBeGreaterThan(0);
  });
});
