import { lstat, readdir, readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { listViaGit } from '../../project-index-scan.js';
import { gitStamp, hasGitDir } from '../../project-git-meta.js';
import { MAX_INDEX_FILES, type PrevIndex } from '../../project-index-types.js';

export const MAX_BASELINE_FILE_BYTES = 1_048_576;

const SKIP_SEGMENTS = new Set([
  '.weave',
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  'target',
  'coverage',
  '.turbo',
  '.cache',
]);

export function isSafeRelPath(rel: string): boolean {
  if (!rel || rel.includes('\0') || rel.includes('\\')) return false;
  if (rel.startsWith('/') || /^[a-zA-Z]:/.test(rel)) return false;
  const parts = rel.split('/');
  return parts.every((p) => p !== '' && p !== '.' && p !== '..');
}

export function isInsideRoot(target: string, root: string): boolean {
  const rel = path.relative(root, target);
  if (path.isAbsolute(rel)) return false;
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${path.sep}`));
}

function skippedPath(rel: string): boolean {
  if (rel === '.claude/worktrees' || rel.startsWith('.claude/worktrees/')) return true;
  return rel.split('/').some((part) => SKIP_SEGMENTS.has(part));
}

export function isSkippedArchitecturePath(rel: string): boolean {
  return skippedPath(rel);
}

export interface ScanFilesOptions {
  maxFiles?: number;
  /** 事件驱动的调用方带上本批变更文件：已存在则复用文件清单，出现新路径才刷新。 */
  changedFiles?: readonly string[];
  /** 手动重建：忽略文件清单缓存，直接重扫 git。 */
  refresh?: boolean;
}

export interface ScanFilesResult {
  files: string[];
  truncated: boolean;
  warnings: string[];
}

const SCAN_CACHE_TTL_MS = 30_000;
const MAX_SCAN_CACHE_ENTRIES = 8;

interface ScanCacheEntry {
  stamp: string | null;
  at: number;
  files: string[];
  warnings: string[];
}

const scanCache = new Map<string, ScanCacheEntry>();

function scanCacheKey(root: string): string {
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

function normalizeChangedFile(rel: string): string {
  return rel.replaceAll('\\', '/').replace(/^\.\//, '');
}

function cachedScanUsable(
  entry: ScanCacheEntry,
  stamp: string | null,
  changedFiles: readonly string[] | undefined,
): boolean {
  if (entry.stamp !== stamp) return false;
  if (Date.now() - entry.at >= SCAN_CACHE_TTL_MS) return false;
  if (!changedFiles || changedFiles.length === 0) return true;
  const known = new Set(entry.files);
  return changedFiles.every((file) => {
    const rel = normalizeChangedFile(file);
    return skippedPath(rel) || known.has(rel);
  });
}

function rememberScan(key: string, entry: ScanCacheEntry): void {
  scanCache.delete(key);
  scanCache.set(key, entry);
  while (scanCache.size > MAX_SCAN_CACHE_ENTRIES) {
    const oldest = scanCache.keys().next().value;
    if (oldest === undefined) break;
    scanCache.delete(oldest);
  }
}

async function inGitWorkTree(root: string): Promise<boolean> {
  let dir = root;
  for (let depth = 0; depth < 32; depth += 1) {
    if (await hasGitDir(dir)) return true;
    const parent = path.dirname(dir);
    if (parent === dir) return false;
    dir = parent;
  }
  return false;
}

async function walkFallback(root: string, rootReal: string, maxFiles: number): Promise<ScanFilesResult> {
  const collected: string[] = [];
  let truncated = false;
  const ancestors = new Set<string>([rootReal]);

  const walk = async (relDir: string): Promise<void> => {
    if (truncated) return;
    let entries;
    try {
      entries = await readdir(path.join(root, relDir), { withFileTypes: true });
    } catch {
      return;
    }
    entries.sort((a, b) => a.name.localeCompare(b.name));
    for (const entry of entries) {
      if (truncated) return;
      if (SKIP_SEGMENTS.has(entry.name)) continue;
      const rel = relDir ? `${relDir}/${entry.name}` : entry.name;
      if (skippedPath(rel)) continue;
      const abs = path.join(root, relDir, entry.name);
      if (entry.isSymbolicLink()) {
        const real = await realpath(abs).catch(() => null);
        if (real === null || !isInsideRoot(real, rootReal)) continue;
        const target = await stat(abs).catch(() => null);
        if (!target) continue;
        if (target.isDirectory()) {
          if (ancestors.has(real)) continue;
          ancestors.add(real);
          try {
            await walk(rel);
          } finally {
            ancestors.delete(real);
          }
        } else if (target.isFile()) {
          collected.push(rel);
        }
      } else if (entry.isDirectory()) {
        await walk(rel);
      } else if (entry.isFile()) {
        collected.push(rel);
      }
      if (collected.length > maxFiles) {
        truncated = true;
        return;
      }
    }
  };

  await walk('');
  return finish(collected, truncated, maxFiles, []);
}

function finish(
  collected: string[],
  truncatedIn: boolean,
  maxFiles: number,
  warnings: string[],
): ScanFilesResult {
  const files = [...new Set(collected.filter(isSafeRelPath))].sort();
  const truncated = truncatedIn || files.length > maxFiles;
  return {
    files: truncated ? files.slice(0, maxFiles) : files,
    truncated,
    warnings,
  };
}

export async function scanProjectFiles(
  rootInput: string,
  opts: ScanFilesOptions = {},
): Promise<ScanFilesResult> {
  const maxFiles = opts.maxFiles ?? MAX_INDEX_FILES;
  const root = path.resolve(rootInput);
  const st = await lstat(root);
  if (!st.isDirectory()) throw new Error('project root is not a directory');
  const rootReal = await realpath(root);
  const cacheKey = scanCacheKey(root);
  const stamp = await gitStamp(root);
  const cached = scanCache.get(cacheKey);

  if (cached && !opts.refresh && cachedScanUsable(cached, stamp, opts.changedFiles)) {
    return finish(cached.files, false, maxFiles, cached.warnings);
  }

  let gitResult: Awaited<ReturnType<typeof listViaGit>> = null;
  if (await inGitWorkTree(root)) {
    try {
      const prev: PrevIndex | null = cached ? { files: cached.files, at: cached.at, truncated: false } : null;
      gitResult = await listViaGit(root, prev, '', ['--exclude-standard'], (relDir) => {
        if (relDir === '.claude/worktrees') return true;
        return relDir.split('/').some((seg) => SKIP_SEGMENTS.has(seg));
      }, { ignoreIgnoredRepos: true });
    } catch {
      gitResult = null;
    }
  }

  if (gitResult) {
    const links = gitResult.links.map((l) => l.replace(/\/+$/, ''));
    const files = [...new Set(gitResult.files.filter((f) => {
      if (!isSafeRelPath(f) || skippedPath(f)) return false;
      return !links.some((link) => f === link || f.startsWith(`${link}/`));
    }))].sort();
    const warnings: string[] = [];
    if (links.length > 0) warnings.push(`linked-boundaries-skipped:${links.length}`);
    rememberScan(cacheKey, { stamp: await gitStamp(root), at: Date.now(), files, warnings });
    return finish(files, false, maxFiles, warnings);
  }

  return walkFallback(root, rootReal, maxFiles);
}

export interface WorkspaceReader {
  read(rel: string, maxBytes?: number): Promise<string | null>;
}

export async function createWorkspaceReader(rootInput: string): Promise<WorkspaceReader> {
  const root = path.resolve(rootInput);
  const rootReal = await realpath(root);
  return {
    async read(rel: string, maxBytes = MAX_BASELINE_FILE_BYTES): Promise<string | null> {
      if (!isSafeRelPath(rel)) return null;
      const abs = path.join(root, rel);
      const real = await realpath(abs).catch(() => null);
      if (real === null || !isInsideRoot(real, rootReal)) return null;
      const st = await stat(real).catch(() => null);
      if (!st || !st.isFile() || st.size > maxBytes) return null;
      const buf = await readFile(real).catch(() => null);
      if (!buf) return null;
      if (buf.subarray(0, 8192).includes(0)) return null;
      return buf.toString('utf8');
    },
  };
}
