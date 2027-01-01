import { open, realpath, stat as fsStat, type FileHandle } from 'node:fs/promises';
import { realpathSync as realpathSyncNative, type Stats } from 'node:fs';
import path from 'node:path';

/** 路径解析失败的原因：输入非法 / 逃出项目根 / 不存在。 */
export type PathSecurityReason = 'invalid' | 'escape' | 'not_found';

export class PathSecurityError extends Error {
  constructor(
    message: string,
    readonly reason: PathSecurityReason,
  ) {
    super(message);
    this.name = 'PathSecurityError';
  }
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const MAX_PATH_CHARS = 4096;

/** 任意平台口径的绝对路径（Windows 盘符/UNC、POSIX 根）。 */
export function isAbsoluteFsPath(raw: string): boolean {
  return /^(?:[A-Za-z]:[\\/]|[\\/])/.test(raw);
}

/** 项目内相对路径归一化：拒绝绝对路径、盘符/UNC、ADS 冒号、空段、`..`、控制字符。 */
export function normalizeProjectRelativePath(raw: string): string {
  if (typeof raw !== 'string' || raw.length > MAX_PATH_CHARS || CONTROL_CHARS.test(raw)) {
    throw new PathSecurityError('Invalid project path', 'invalid');
  }
  const slashed = raw.replaceAll('\\', '/');
  if (slashed.startsWith('/') || /^[A-Za-z]:/.test(slashed)) {
    throw new PathSecurityError('Absolute paths are not allowed in project-relative paths', 'invalid');
  }
  let trimmed = slashed.replace(/\/+$/, '');
  if (trimmed === '' || trimmed === '.') return '';
  if (trimmed.endsWith('/.')) trimmed = trimmed.slice(0, -2);
  const rawSegments = trimmed.split('/');
  if (rawSegments.some((s) => s === '')) {
    throw new PathSecurityError('Invalid project-relative path segment', 'invalid');
  }
  const segments: string[] = [];
  for (const seg of rawSegments) {
    if (seg === '..') throw new PathSecurityError('Path traversal is not allowed', 'invalid');
    if (seg === '.') continue;
    if (seg.includes(':')) {
      throw new PathSecurityError('Invalid project-relative path segment', 'invalid');
    }
    segments.push(seg);
  }
  return segments.join('/');
}

function pathKey(p: string): string {
  const resolved = path.resolve(p);
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
}

function isWithinReal(rootReal: string, targetReal: string): boolean {
  const root = pathKey(rootReal);
  const target = pathKey(targetReal);
  if (root === target) return true;
  const rel = path.relative(root, target);
  return rel !== '' && !rel.startsWith('..') && !path.isAbsolute(rel);
}

function joinNative(root: string, rel: string): string {
  return rel ? path.join(root, ...rel.split('/')) : root;
}

function mapFsError(err: unknown): never {
  const code = (err as NodeJS.ErrnoException | null)?.code;
  if (code === 'ENOENT' || code === 'ENOTDIR') {
    throw new PathSecurityError('Path not found', 'not_found');
  }
  throw new PathSecurityError('Path cannot be resolved', 'invalid');
}

export interface ResolvedProjectPath {
  rootReal: string;
  rel: string;
  abs: string;
  real: string;
}

/** 解析项目内路径并校验真实路径（realpath）仍落在项目根真实路径内。 */
export async function resolveRealProjectPath(
  root: string,
  relRaw: string,
  opts: { allowMissing?: boolean } = {},
): Promise<ResolvedProjectPath> {
  const rel = normalizeProjectRelativePath(relRaw);
  let rootReal: string;
  try {
    rootReal = await realpath(root);
  } catch (err) {
    mapFsError(err);
  }
  const abs = joinNative(root, rel);
  let real: string;
  try {
    real = await realpath(abs);
  } catch (err) {
    if (!opts.allowMissing) mapFsError(err);
    real = path.join(rootReal, ...rel.split('/'));
  }
  if (!isWithinReal(rootReal, real)) {
    throw new PathSecurityError('Resolved path escapes the project', 'escape');
  }
  return { rootReal, rel, abs, real };
}

/** 同步版本：只用于无法改成异步的调用点（剪贴板复制路径）。 */
export function resolveRealProjectPathSync(root: string, relRaw: string): ResolvedProjectPath {
  const rel = normalizeProjectRelativePath(relRaw);
  let rootReal: string;
  try {
    rootReal = realpathSyncNative(root);
  } catch (err) {
    mapFsError(err);
  }
  const abs = joinNative(root, rel);
  let real: string;
  try {
    real = realpathSyncNative(abs);
  } catch (err) {
    mapFsError(err);
  }
  if (!isWithinReal(rootReal, real)) {
    throw new PathSecurityError('Resolved path escapes the project', 'escape');
  }
  return { rootReal, rel, abs, real };
}

export interface OpenedProjectFile {
  handle: FileHandle;
  stat: Stats;
  abs: string;
}

/** 打开项目内文件：先做真实路径 containment，再用打开后的句柄 fstat，读走同一句柄。 */
export async function openProjectFile(
  root: string,
  relRaw: string,
): Promise<OpenedProjectFile> {
  const resolved = await resolveRealProjectPath(root, relRaw);
  let pre: Stats;
  try {
    pre = await fsStat(resolved.real);
  } catch (err) {
    mapFsError(err);
  }
  if (!pre.isFile()) {
    throw new PathSecurityError('Not a file', 'not_found');
  }
  let handle: FileHandle;
  try {
    handle = await open(resolved.real, 'r');
  } catch (err) {
    mapFsError(err);
  }
  try {
    const stat = await handle.stat();
    if (!stat.isFile()) {
      throw new PathSecurityError('Not a file', 'not_found');
    }
    if (pre.ino !== 0 && stat.ino !== 0 && (pre.ino !== stat.ino || pre.dev !== stat.dev)) {
      throw new PathSecurityError('File changed while opening', 'invalid');
    }
    const again = await realpath(resolved.real).catch(() => null);
    if (!again || !isWithinReal(resolved.rootReal, again)) {
      throw new PathSecurityError('Resolved path escapes the project', 'escape');
    }
    return { handle, stat, abs: resolved.real };
  } catch (err) {
    await handle.close().catch(() => {});
    throw err;
  }
}

export async function statRealProjectPath(
  root: string,
  relRaw: string,
): Promise<{ stat: Stats; resolved: ResolvedProjectPath }> {
  const resolved = await resolveRealProjectPath(root, relRaw);
  let stat: Stats;
  try {
    stat = await fsStat(resolved.real);
  } catch (err) {
    mapFsError(err);
  }
  return { stat, resolved };
}
