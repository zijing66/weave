import { readLaunchFile, writeLaunchFile, newEntryId, type LaunchEntry } from './store.js';
import { resolveWithinProject } from '../install/reader.js';
import { LaunchError } from './errors.js';
import type { EntryInput, LaunchCoreDeps } from './types.js';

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

export function checkCwd(projectPath: string, cwd: string): void {
  try {
    resolveWithinProject(projectPath, cwd);
  } catch {
    throw new LaunchError(400, `cwd escapes the project: "${cwd}"`);
  }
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
export function liveInstancesOf(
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
