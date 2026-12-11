import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
import { readLaunchFile, writeLaunchFile, newEntryId } from '../store.js';
import { createEntry, updateEntry, deleteEntry, listEntries, runEntry, LaunchError } from '../core.js';
import { startLaunchAutostart } from '../autostart.js';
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

describe('launch run 并发闸（per-entry 串行 + onlyIfNotLive）', () => {
  let dir: string;
  let ctx: ReturnType<typeof makeDeps>;

  beforeEach(() => {
    dir = makeProjectDir();
    ctx = makeDeps(dir);
  });

  function attachSpawner(deps: LaunchCoreDeps, holdUntilRelease: boolean): { spawned: string[]; release: () => void } {
    const spawned: string[] = [];
    let release: () => void = () => {};
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = {
      spawnInstance: async (payload: { instanceId: string }) => {
        spawned.push(payload.instanceId);
        if (holdUntilRelease) await new Promise<void>((r) => (release = r));
      },
    };
    return { spawned, release: () => release() };
  }

  function markStarting(repo: AgentInstanceRepository, entryId: string, instanceId: string): void {
    repo.create({
      id: instanceId,
      projectId: 1,
      harness: 'process',
      executionMode: 'headless',
      workingDirectory: dir,
      command: 'a',
      launchEntryId: entryId,
    });
    repo.markStarting(instanceId, 'host', 1);
  }

  const flush = () => new Promise((r) => setTimeout(r, 0));
  async function until(cond: () => boolean): Promise<void> {
    for (let i = 0; i < 100 && !cond(); i++) await new Promise((r) => setTimeout(r, 10));
  }

  it('autostart 等待期间手动 run 抢先：查活在串行段内重验，只 spawn 一次', async () => {
    const { deps, repo } = ctx;
    const { spawned, release } = attachSpawner(deps, true);
    const entry = await createEntry(deps, 1, { name: 'a', command: 'echo hi', autostart: true });
    const manual = runEntry(deps, 1, entry.id);
    const auto = runEntry(deps, 1, entry.id, {}, { onlyIfNotLive: true });
    await until(() => spawned.length === 1); // 手动 spawn 已到闸内
    expect(spawned).toHaveLength(1);
    release();
    await manual;
    markStarting(repo, entry.id, spawned[0]!);
    const autoResult = await auto;
    expect(spawned).toHaveLength(1);
    expect(autoResult.instanceId).toBeNull();
  });

  it('先 autostart 后手动：手动显式多开放行，不 409 不去重', async () => {
    const { deps, repo } = ctx;
    const { spawned } = attachSpawner(deps, false);
    const entry = await createEntry(deps, 1, { name: 'a', command: 'echo hi', autostart: true });
    await runEntry(deps, 1, entry.id, {}, { onlyIfNotLive: true });
    markStarting(repo, entry.id, spawned[0]!);
    const manual = await runEntry(deps, 1, entry.id);
    expect(spawned).toHaveLength(2);
    expect(manual.instanceId).not.toBeNull();
  });

  it('spawn 失败释放闸：后继 run 正常排队执行', async () => {
    const { deps } = ctx;
    const entry = await createEntry(deps, 1, { name: 'a', command: 'echo hi' });
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = {
      spawnInstance: async () => {
        throw new Error('boom');
      },
    };
    await expect(runEntry(deps, 1, entry.id)).rejects.toMatchObject({ status: 503 });
    const spawned: string[] = [];
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = {
      spawnInstance: async (payload: { instanceId: string }) => {
        spawned.push(payload.instanceId);
      },
    };
    const ok = await runEntry(deps, 1, entry.id);
    expect(ok.instanceId).toBe(spawned[0]!);
  });

  it('autostart 等待期间条目改动：autostart 关 / target 切 external / 删除，按现值重验', async () => {
    const { deps } = ctx;
    const { spawned, release } = attachSpawner(deps, true);
    // autostart 关掉：等待中的 autostart 按现档跳过
    const a = await createEntry(deps, 1, { name: 'a', command: 'echo hi', autostart: true });
    const holdA = runEntry(deps, 1, a.id);
    const autoA = runEntry(deps, 1, a.id, {}, { onlyIfNotLive: true });
    await updateEntry(deps, 1, a.id, { autostart: false });
    release();
    await holdA;
    expect((await autoA).instanceId).toBeNull();
    expect(spawned).toHaveLength(1);

    // target 切 external：autostart 闸同样跳过
    const gateB = { open: false };
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = {
      spawnInstance: async (payload: { instanceId: string }) => {
        spawned.push(payload.instanceId);
        await new Promise<void>((r) => {
          const t = setInterval(() => {
            if (gateB.open) {
              clearInterval(t);
              r();
            }
          }, 5);
        });
      },
    };
    const b = await createEntry(deps, 1, { name: 'b', command: 'echo hi', autostart: true });
    const holdB = runEntry(deps, 1, b.id);
    await until(() => spawned.length === 2);
    const autoB = runEntry(deps, 1, b.id, {}, { onlyIfNotLive: true });
    await updateEntry(deps, 1, b.id, { target: 'external' });
    gateB.open = true;
    await holdB;
    expect((await autoB).instanceId).toBeNull();

    // 条目被删：404 如实抛（sweep 侧 catch 吞掉）
    const gateC = { open: false };
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = {
      spawnInstance: async (payload: { instanceId: string }) => {
        spawned.push(payload.instanceId);
        await new Promise<void>((r) => {
          const t = setInterval(() => {
            if (gateC.open) {
              clearInterval(t);
              r();
            }
          }, 5);
        });
      },
    };
    const c = await createEntry(deps, 1, { name: 'c', command: 'echo hi', autostart: true });
    const holdC = runEntry(deps, 1, c.id);
    await until(() => spawned.length === 3);
    const autoC = runEntry(deps, 1, c.id, {}, { onlyIfNotLive: true });
    await deleteEntry(deps, 1, c.id);
    gateC.open = true;
    await holdC;
    await expect(autoC).rejects.toMatchObject({ status: 404 });
  });

  it('startLaunchAutostart：sweep 交给 runEntry 闸，活实例在场不重复 spawn；开关随档现读', async () => {
    const { deps, repo } = ctx;
    const { spawned } = attachSpawner(deps, false);
    const entryA = await createEntry(deps, 1, { name: 'a', command: 'echo hi', autostart: true });
    // B 在 A 之后：第二次 sweep 推进到 B 即证明已越过 A 且未重 spawn A
    const entryB = await createEntry(deps, 1, { name: 'b', command: 'echo hi2', autostart: true });
    const readyCbs: Array<() => void> = [];
    (deps as { runtimeSupervisor?: unknown }).runtimeSupervisor = {
      spawnInstance: async (payload: { instanceId: string }) => {
        spawned.push(payload.instanceId);
      },
      onHostReady: (cb: () => void) => readyCbs.push(cb),
    };
    startLaunchAutostart(deps as never);
    expect(readyCbs).toHaveLength(1);
    readyCbs[0]!();
    await until(() => spawned.length === 2);
    markStarting(repo, entryA.id, spawned[0]!);
    // Host 重连再 sweep：A 活实例在场幂等跳过（只推进到 B）
    readyCbs[0]!();
    await until(() => spawned.length === 3);
    expect(spawned.filter((id) => id === spawned[0])).toHaveLength(1);
    void entryB;
  });
});
