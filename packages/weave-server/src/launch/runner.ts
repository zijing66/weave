import { readLaunchFile, type LaunchEntry } from './store.js';
import { resolveWithinProject } from '../install/reader.js';
import { LaunchError } from './errors.js';
import { checkCwd, liveInstancesOf } from './entries.js';
import type { LaunchCoreDeps } from './types.js';

/**
 * per-entry 串行闸（repo/project/entry 作用域）：手动 run 与 autostart sweep
 * 并发时同链排队，autostart 的查活因此落在串行段内——先跑手动则不重复 spawn，
 * 先跑 autostart 手动仍可显式多开。失败/跳过都释放队尾，不悬挂后继。
 */
const runChains = new Map<string, Promise<unknown>>();

export async function runEntry(
  deps: LaunchCoreDeps,
  projectId: number,
  entryId: string,
  overrides: { target?: unknown; sandbox?: unknown } = {},
  /** 内部 option：autostart 专用，不进 REST 面（路由只传 target/sandbox overrides）。 */
  opts: { onlyIfNotLive?: boolean } = {},
): Promise<{ entry: LaunchEntry; instanceId: string | null }> {
  const key = `${projectId}/${entryId}`;
  const prev = runChains.get(key) ?? Promise.resolve();
  const task = prev.then(() => runOnce(deps, projectId, entryId, overrides, opts));
  const tail = task.catch(() => {});
  runChains.set(key, tail);
  void tail.then(() => {
    if (runChains.get(key) === tail) runChains.delete(key);
  });
  return task;
}

/** instanceId 为 null = onlyIfNotLive 重验后跳过（未 spawn）。 */
async function runOnce(
  deps: LaunchCoreDeps,
  projectId: number,
  entryId: string,
  overrides: { target?: unknown; sandbox?: unknown },
  opts: { onlyIfNotLive?: boolean },
): Promise<{ entry: LaunchEntry; instanceId: string | null }> {
  const project = deps.projects.getById(projectId);
  if (!project) throw new LaunchError(404, 'Project not found');
  // 串行段内重读档（一致性以 DB 实例行 launch_entry_id 为准的另一半：档案可能
  // 被手编改走），覆盖参数只允许 target/sandbox。
  const file = await readLaunchFile(project.path);
  const entry = file.entries.find((e) => e.id === entryId);
  if (!entry) throw new LaunchError(404, 'Entry not found');
  const effective: LaunchEntry = {
    ...entry,
    target: overrides.target === 'external' || overrides.target === 'web' ? overrides.target : entry.target,
    sandbox:
      overrides.sandbox === 'none' || overrides.sandbox === 'light' || overrides.sandbox === 'strict'
        ? overrides.sandbox
        : entry.sandbox,
  };
  checkCwd(project.path, effective.cwd);
  // autostart 专用闸：查活已在串行段内，手动 run 抢先 spawn 的行即时可认。
  // autostart 等队期间条目可能被删/改（autostart 关、target 切 external）——
  // 按 effective 重验跳过，不启动旧快照。
  if (opts.onlyIfNotLive) {
    if (!entry.autostart || effective.target !== 'web') {
      return { entry: effective, instanceId: null };
    }
    const live = liveInstancesOf(deps, projectId, entryId);
    if (live.length > 0) return { entry: effective, instanceId: null };
  }
  const cwdAbs = resolveWithinProject(project.path, effective.cwd);
  const command = effective.command.trim();
  const instanceId = `wlp-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
  if (effective.target === 'external') {
    return runExternal(deps, projectId, effective, cwdAbs, command, instanceId);
  }
  if (!deps.runtimeSupervisor) {
    throw new LaunchError(501, 'Runtime host is not available (daemon too old or disabled)');
  }
  const { platformShell } = await import('./shell.js');
  const { command: cmd, args } = platformShell(command);
  const { spawnHeadlessInstance } = await import('../daemon/session-open.js');
  const spawned = await spawnHeadlessInstance(
    deps as unknown as Parameters<typeof spawnHeadlessInstance>[0],
    { projectId, harness: 'process' },
    {
      command: cmd,
      args,
      cwd: cwdAbs,
      instanceId,
      headlessEnv: false,
      launchEntryId: entryId,
      sandbox: sandboxParamsOf(effective.sandbox, effective.sandboxLimits),
    },
  );
  if (!spawned.ok) throw new LaunchError(spawned.status, spawned.error);
  return { entry: effective, instanceId: spawned.instanceId };
}

/**
 * external 臂：TerminalBackend 开外部终端窗跑命令（daemon 拉起、进程归宿主终端）。
 * 行落库 execution_mode='interactive'、状态恒 'launched'——**不追踪退出**（宿主
 * 拥有进程，无句柄无事件），不进 metrics/WS 流；stop 不可用。
 */
async function runExternal(
  deps: LaunchCoreDeps,
  projectId: number,
  entry: LaunchEntry,
  cwdAbs: string,
  command: string,
  instanceId: string,
): Promise<{ entry: LaunchEntry; instanceId: string }> {
  const repo = deps.agentInstances;
  if (!repo) throw new LaunchError(503, 'agent instance store unavailable');
  const { platformShell } = await import('./shell.js');
  const { command: cmd, args } = platformShell(command);
  const { runInTerminal } = await import('../daemon/opener/world.js');
  const { readDaemonSettings } = await import('../daemon/settings.js');
  const settings = await readDaemonSettings();
  try {
    await runInTerminal(cwdAbs, [cmd, ...args], settings.terminal);
  } catch (e) {
    throw new LaunchError(409, e instanceof Error ? e.message : 'external terminal launch failed');
  }
  repo.create({
    id: instanceId,
    projectId,
    harness: 'process',
    executionMode: 'interactive',
    workingDirectory: cwdAbs,
    command: `${cmd} ${args.join(' ')}`.trim(),
    launchEntryId: entry.id,
  });
  repo.markStatus(instanceId, 'launched');
  return { entry, instanceId };
}

export async function stopInstance(
  deps: LaunchCoreDeps,
  projectId: number,
  instanceId: string,
): Promise<void> {
  if (!deps.runtimeSupervisor) {
    throw new LaunchError(501, 'Runtime host is not available (daemon too old or disabled)');
  }
  const row = deps.agentInstances?.get(instanceId) ?? null;
  // 归属闸：不匹配回 404（不泄露存在性）；本项目的退出行重杀 = 404 同口径。
  if (!row || row.projectId !== projectId || row.launchEntryId === undefined) {
    throw new LaunchError(404, 'Instance not found');
  }
  if (row.status !== 'running' && row.status !== 'starting') {
    throw new LaunchError(409, `Instance is ${row.status}`);
  }
  try {
    await deps.runtimeSupervisor.killInstance(instanceId);
  } catch (e) {
    throw new LaunchError(409, e instanceof Error ? e.message : 'kill failed');
  }
  const { dropInstance } = await import('../runtime/screen/registry.js');
  dropInstance(projectId, instanceId);
}

/**
 * sandbox 档 → Host 侧参数（2026-12-10 计划 §9）：light = 优先级降级（无内存/CPU
 * 硬限）；strict = 条目级数值（`sandboxLimits`），缺省回落 1GB 内存 + 25% 全机
 * CPU HARD_CAP。Host 侧平台不支持时如实降级运行。
 */
export function sandboxParamsOf(
  tier: 'none' | 'light' | 'strict',
  limits?: { memoryBytes?: number; cpuRate?: number },
): { tier: 'light' | 'strict'; memoryBytes?: number; cpuRate?: number } | undefined {
  if (tier === 'none') return undefined;
  if (tier === 'light') return { tier: 'light' };
  return {
    tier: 'strict',
    memoryBytes: limits?.memoryBytes ?? 1024 * 1024 * 1024,
    cpuRate: limits?.cpuRate ?? 2500,
  };
}
