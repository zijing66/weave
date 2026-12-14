import type { WeaveServerDeps } from '../daemon/server.js';
import { readLaunchFile, writeLaunchFile, newEntryId, type LaunchEntry } from './store.js';
import { resolveWithinProject } from '../install/reader.js';

/**
 * launch 执行核（双门共用：token 面 /launch/* 与 dashboard 面 /projects/:id/launch/*
 * 都调这里；startSessionInProject 拆分先例）。projectId 只从门上解析，绝不收
 * body/query 里的 projectId；路径解析以库里 project.path 为准。
 */

export type LaunchCoreDeps = Pick<
  WeaveServerDeps,
  'projects' | 'agentInstances' | 'runtimeSupervisor'
>;

export interface EntryInput {
  name?: unknown;
  command?: unknown;
  cwd?: unknown;
  env?: unknown;
  target?: unknown;
  autostart?: unknown;
  sandbox?: unknown;
  sandboxLimits?: unknown;
  previewUrl?: unknown;
}

/** 表单/请求体的逐字段校验；非法字段报原文（400 的 error 走它）。 */
export function validateEntryInput(body: EntryInput): string | null {
  if (body.name !== undefined && (typeof body.name !== 'string' || body.name.trim() === '')) {
    return 'name must be a non-empty string';
  }
  if (body.command !== undefined && (typeof body.command !== 'string' || body.command.trim() === '')) {
    return 'command must be a non-empty string';
  }
  if (body.cwd !== undefined && (typeof body.cwd !== 'string' || body.cwd === '')) {
    return 'cwd must be a non-empty string';
  }
  if (body.env !== undefined) {
    if (!body.env || typeof body.env !== 'object' || Array.isArray(body.env)) {
      return 'env must be an object of string values';
    }
    for (const [k, v] of Object.entries(body.env as Record<string, unknown>)) {
      if (typeof v !== 'string') return 'env must be an object of string values';
      void k;
    }
  }
  if (body.target !== undefined && body.target !== 'web' && body.target !== 'external') {
    return 'target must be "web" or "external"';
  }
  if (body.autostart !== undefined && typeof body.autostart !== 'boolean') {
    return 'autostart must be a boolean';
  }
  if (
    body.sandbox !== undefined &&
    body.sandbox !== 'none' &&
    body.sandbox !== 'light' &&
    body.sandbox !== 'strict'
  ) {
    return 'sandbox must be "none" | "light" | "strict"';
  }
  if (body.previewUrl !== undefined && body.previewUrl !== null) {
    if (typeof body.previewUrl !== 'string') return 'previewUrl must be a string';
    if (body.previewUrl.trim() !== '') {
      try {
        const u = new URL(body.previewUrl.trim());
        if (u.protocol !== 'http:' && u.protocol !== 'https:') return 'previewUrl must be http(s)';
      } catch {
        return 'previewUrl must be a valid absolute URL';
      }
    }
  }
  if (body.sandboxLimits !== undefined && body.sandboxLimits !== null) {
    if (typeof body.sandboxLimits !== 'object' || Array.isArray(body.sandboxLimits)) {
      return 'sandboxLimits must be an object ({ memoryBytes?, cpuRate? })';
    }
    const limits = body.sandboxLimits as { memoryBytes?: unknown; cpuRate?: unknown };
    if (
      limits.memoryBytes !== undefined &&
      (typeof limits.memoryBytes !== 'number' || !Number.isFinite(limits.memoryBytes) || limits.memoryBytes <= 0)
    ) {
      return 'sandboxLimits.memoryBytes must be a positive number (bytes)';
    }
    if (
      limits.cpuRate !== undefined &&
      (typeof limits.cpuRate !== 'number' || !Number.isFinite(limits.cpuRate) || limits.cpuRate < 100 || limits.cpuRate > 10_000)
    ) {
      return 'sandboxLimits.cpuRate must be 100..10000 (1%..100% of total machine capacity)';
    }
  }
  return null;
}

function applyInput(entry: LaunchEntry, body: EntryInput, now: string): LaunchEntry {
  return {
    ...entry,
    name: typeof body.name === 'string' ? body.name.trim() : entry.name,
    command: typeof body.command === 'string' ? body.command.trim() : entry.command,
    cwd: typeof body.cwd === 'string' && body.cwd !== '' ? body.cwd : entry.cwd,
    env:
      body.env && typeof body.env === 'object' && !Array.isArray(body.env)
        ? (body.env as Record<string, string>)
        : entry.env,
    target: body.target === 'external' || body.target === 'web' ? body.target : entry.target,
    autostart: typeof body.autostart === 'boolean' ? body.autostart : entry.autostart,
    sandbox:
      body.sandbox === 'none' || body.sandbox === 'light' || body.sandbox === 'strict'
        ? body.sandbox
        : entry.sandbox,
    sandboxLimits:
      body.sandboxLimits === undefined
        ? entry.sandboxLimits
        : sanitizeLimits(body.sandboxLimits),
    previewUrl:
      body.previewUrl === undefined
        ? entry.previewUrl
        : sanitizePreviewUrl(body.previewUrl),
    updatedAt: now,
  };
}

/** 预览地址清洗：空串 = 清除；坏值留空（校验已在 validateEntryInput 拦过）。 */
function sanitizePreviewUrl(raw: unknown): string | undefined {
  if (typeof raw !== 'string' || raw.trim() === '') return undefined;
  try {
    const u = new URL(raw.trim());
    return u.protocol === 'http:' || u.protocol === 'https:' ? u.toString() : undefined;
  } catch {
    return undefined;
  }
}

/** 校验后的落档清洗（与 store.normalizeLimits 同判据）：正数才收、cpuRate 收敛。 */
function sanitizeLimits(raw: unknown): { memoryBytes?: number; cpuRate?: number } | undefined {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return undefined;
  const p = raw as { memoryBytes?: unknown; cpuRate?: unknown };
  const out: { memoryBytes?: number; cpuRate?: number } = {};
  if (typeof p.memoryBytes === 'number' && Number.isFinite(p.memoryBytes) && p.memoryBytes > 0) {
    out.memoryBytes = Math.floor(p.memoryBytes);
  }
  if (typeof p.cpuRate === 'number' && Number.isFinite(p.cpuRate) && p.cpuRate > 0) {
    out.cpuRate = Math.min(10_000, Math.max(100, Math.floor(p.cpuRate)));
  }
  return Object.keys(out).length > 0 ? out : undefined;
}

export async function listEntries(deps: LaunchCoreDeps, projectId: number): Promise<LaunchEntry[]> {
  const project = deps.projects.getById(projectId);
  if (!project) throw new LaunchError(404, 'Project not found');
  return (await readLaunchFile(project.path)).entries;
}

export async function createEntry(
  deps: LaunchCoreDeps,
  projectId: number,
  body: EntryInput,
): Promise<LaunchEntry> {
  const invalid = validateEntryInput(body);
  if (invalid) throw new LaunchError(400, invalid);
  if (typeof body.name !== 'string' || typeof body.command !== 'string') {
    throw new LaunchError(400, 'name and command are required');
  }
  const project = deps.projects.getById(projectId);
  if (!project) throw new LaunchError(404, 'Project not found');
  const file = await readLaunchFile(project.path);
  const now = new Date().toISOString();
  const entry: LaunchEntry = applyInput(
    {
      id: newEntryId(),
      name: '',
      command: '',
      cwd: '.',
      env: {},
      target: 'web',
      autostart: false,
      sandbox: 'none',
      createdAt: now,
      updatedAt: now,
    },
    body,
    now,
  );
  checkCwd(project.path, entry.cwd);
  file.entries.push(entry);
  await writeLaunchFile(project.path, file);
  return entry;
}

export async function updateEntry(
  deps: LaunchCoreDeps,
  projectId: number,
  entryId: string,
  body: EntryInput,
): Promise<LaunchEntry> {
  const invalid = validateEntryInput(body);
  if (invalid) throw new LaunchError(400, invalid);
  const project = deps.projects.getById(projectId);
  if (!project) throw new LaunchError(404, 'Project not found');
  const file = await readLaunchFile(project.path);
  const idx = file.entries.findIndex((e) => e.id === entryId);
  if (idx < 0) throw new LaunchError(404, 'Entry not found');
  const now = new Date().toISOString();
  const updated = applyInput(file.entries[idx]!, body, now);
  checkCwd(project.path, updated.cwd);
  file.entries[idx] = updated;
  await writeLaunchFile(project.path, file);
  return updated;
}

export async function deleteEntry(
  deps: LaunchCoreDeps,
  projectId: number,
  entryId: string,
): Promise<void> {
  const project = deps.projects.getById(projectId);
  if (!project) throw new LaunchError(404, 'Project not found');
  const live = liveInstancesOf(deps, projectId, entryId);
  if (live.length > 0) {
    throw new LaunchError(409, `Entry has ${live.length} live instance(s); stop them first`);
  }
  const file = await readLaunchFile(project.path);
  const next = file.entries.filter((e) => e.id !== entryId);
  if (next.length === file.entries.length) throw new LaunchError(404, 'Entry not found');
  await writeLaunchFile(project.path, { version: 1, entries: next });
}

/** 某条目名下的活实例（created 也算——刚建档还没 spawn ack，不能放删除）。 */
function liveInstancesOf(
  deps: LaunchCoreDeps,
  projectId: number,
  entryId: string,
): Array<{ id: string; status: string }> {
  return (deps.agentInstances?.listByProject(projectId) ?? [])
    .filter(
      (r) =>
        r.launchEntryId === entryId &&
        (r.status === 'created' || r.status === 'running' || r.status === 'starting'),
    )
    .map((r) => ({ id: r.id, status: r.status }));
}

/** 条目 + 各自实例清单（含最近退出实例行——「pane 保留退出现场」的数据源）。 */
export interface LaunchStateEntry {
  entry: LaunchEntry;
  live: Array<{
    id: string;
    status: string;
    createdAt: string;
    startedAt: string | null;
    /** 绑定的宿主会话（对话头部预览入口按它认实例）。 */
    harnessSessionId: string | null;
    /** 预览入口态：不可用时 reason 供前端置灰说明。 */
    preview: {
      available: boolean;
      reason?: 'no-browser' | 'no-window-capture' | 'no-process';
      transport?: 'webrtc' | 'jpeg';
      source?: 'browser' | 'desktop';
    };
  }>;
  /** 该条目仍活着的实例按 createdAt 升序——pane 序号 #rank 的账。已结束的
   *  （exited/failed）不回（用户裁决 2026-12-12：关了就算结束，不占列表）。 */
  history: Array<{
    id: string;
    status: string;
    exitCode: number | null;
    errorMessage: string | null;
    createdAt: string;
    preview: {
      available: boolean;
      reason?: 'no-browser' | 'no-window-capture' | 'no-process';
      transport?: 'webrtc' | 'jpeg';
      source?: 'browser' | 'desktop';
    };
  }>;
}

export async function launchState(
  deps: LaunchCoreDeps,
  projectId: number,
): Promise<LaunchStateEntry[]> {
  const entries = await listEntries(deps, projectId);
  const project = deps.projects.getById(projectId);
  const rows = deps.agentInstances?.listByProject(projectId) ?? [];
  const { findBrowser, cachedDisplayMedia } = await import('../runtime/screen/capabilities.js');
  const browser = (await findBrowser()) !== null;
  const { sidecarBinaryPath } = await import('../runtime/screen/binary.js');
  const desktopReady =
    (process.platform === 'win32' || process.platform === 'darwin' || Boolean(process.env.DISPLAY)) &&
    sidecarBinaryPath() !== null;
  const { previewSettingsFor } = await import('../runtime/screen/settings.js');
  const transport = project ? (await previewSettingsFor(project.path)).browser.transport : 'webrtc';
  const effectiveTransport = transport === 'webrtc' && cachedDisplayMedia() === 'unavailable' ? 'jpeg' : transport;
  const previewOf = (entry: LaunchEntry, osPid: number | null | undefined): LaunchStateEntry['live'][number]['preview'] => {
    if (entry.previewUrl) {
      return browser
        ? { available: true, transport: effectiveTransport, source: 'browser' as const }
        : { available: false, reason: 'no-browser' as const };
    }
    if (!desktopReady) return { available: false, reason: 'no-window-capture' as const };
    if (!osPid) return { available: false, reason: 'no-process' as const };
    return { available: true, transport: 'jpeg' as const, source: 'desktop' as const };
  };
  return entries.map((entry) => {
    const mine = rows
      .filter((r) => r.launchEntryId === entry.id)
      .sort((a, b) => a.createdAt.localeCompare(b.createdAt) || a.id.localeCompare(b.id));
    return {
      entry,
      live: mine
        .filter((r) => r.status === 'created' || r.status === 'running' || r.status === 'starting')
        .map((r) => ({
          id: r.id,
          status: r.status,
          createdAt: r.createdAt,
          startedAt: r.startedAt ?? null,
          harnessSessionId: r.harnessSessionId ?? null,
          preview: previewOf(entry, r.osPid),
        })),
      history: mine
        .filter((r) => !['exited', 'failed'].includes(r.status))
        .map((r) => ({
          id: r.id,
          status: r.status,
          exitCode: r.exitCode ?? null,
          errorMessage: r.errorMessage ?? null,
          createdAt: r.createdAt,
          preview: previewOf(entry, r.osPid),
        })),
    };
  });
}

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

export class LaunchError extends Error {
  constructor(
    readonly status: number,
    message: string,
  ) {
    super(message);
  }
}

/**
 * sandbox 档 → Host 侧参数（2026-12-10 计划 §9）：light = 优先级降级（无内存/CPU
 * 硬限）；strict = 条目级数值（`sandboxLimits`），缺省回落 1GB 内存 + 25% 全机
 * CPU HARD_CAP。Host 侧平台不支持时如实降级运行。
 */
function sandboxParamsOf(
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

/**
 * sandbox 能力探测（server 单点，2026-12-10 计划 §9）：平台 × koffi 可载性 ×
 * systemd user 实例 + 机器规格（总内存/逻辑核——agent 与 UI 据此评估 strict
 * 数值：cpuRate 是占全机总容量的万分比，内存是绝对字节）。前端只渲染这里答
 * 的档位，不自判平台。
 */
export async function sandboxCapabilities(): Promise<{
  platform: string;
  light: boolean;
  strict: boolean;
  reasons: { light?: string; strict?: string };
  totalMemoryBytes: number;
  logicalCores: number;
}> {
  const platform = process.platform;
  const machine = await machineSpecs();
  if (platform === 'win32') {
    try {
      const { koffiAvailable } = await import('../runtime/adapters/windows-job.js');
      if (koffiAvailable()) return { platform, light: true, strict: true, reasons: {}, ...machine };
      return {
        platform,
        light: false,
        strict: false,
        reasons: { light: 'koffi unavailable', strict: 'koffi unavailable' },
        ...machine,
      };
    } catch {
      return {
        platform,
        light: false,
        strict: false,
        reasons: { light: 'koffi unavailable', strict: 'koffi unavailable' },
        ...machine,
      };
    }
  }
  if (platform === 'linux') {
    const ok = await systemdUserAvailable();
    return ok
      ? { platform, light: true, strict: true, reasons: {}, ...machine }
      : {
          platform,
          light: false,
          strict: false,
          reasons: { light: 'systemd user session unavailable', strict: 'systemd user session unavailable' },
          ...machine,
        };
  }
  return {
    platform,
    light: false,
    strict: false,
    reasons: {
      light: `sandbox is not supported on ${platform} yet`,
      strict: `sandbox is not supported on ${platform} yet`,
    },
    ...machine,
  };
}

/** 机器规格（评估 strict 数值的基准；拿不到回 0——调用方按「未知」渲染）。 */
async function machineSpecs(): Promise<{ totalMemoryBytes: number; logicalCores: number }> {
  try {
    const si = (await import('systeminformation')).default;
    const [mem, cpu] = await Promise.all([si.mem(), si.cpu()]);
    return { totalMemoryBytes: mem.total, logicalCores: cpu.cores };
  } catch {
    return { totalMemoryBytes: 0, logicalCores: 0 };
  }
}

/** systemd user 实例探测：`systemd-run --user --scope true` 一次跑通即在。 */
async function systemdUserAvailable(): Promise<boolean> {
  try {
    const { execFile } = await import('node:child_process');
    await new Promise<void>((resolve, reject) => {
      execFile('systemd-run', ['--user', '--scope', 'true'], { timeout: 5_000 }, (err) =>
        err ? reject(err) : resolve(),
      );
    });
    return true;
  } catch {
    return false;
  }
}

function checkCwd(projectPath: string, cwd: string): void {
  try {
    resolveWithinProject(projectPath, cwd);
  } catch {
    throw new LaunchError(400, `cwd escapes the project: "${cwd}"`);
  }
}
