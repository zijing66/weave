import { createHash } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import { createReadStream } from 'node:fs';
import { lstat, readFile, realpath, stat } from 'node:fs/promises';
import type { Stats } from 'node:fs';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
import { languageForExtension } from '@weavecode/core';
import { scanProjectFiles, isInsideRoot, isSafeRelPath, MAX_BASELINE_FILE_BYTES } from '../baseline/scan-files.js';
import { gitStamp } from '../../project-git-meta.js';

export const MAX_INDEX_FILE_BYTES = MAX_BASELINE_FILE_BYTES;

export type DiscoveredFileStatus =
  | 'present'
  | 'skipped-large'
  | 'skipped-binary'
  | 'skipped-sensitive'
  | 'unreadable';

export interface DiscoveredFile {
  file: string;
  blobHash: string;
  sizeBytes: number;
  lineCount: number | null;
  language: string | null;
  status: DiscoveredFileStatus;
  mtimeMs?: number;
}

export interface WorkspaceGitFacts {
  headCommit: string | null;
  treeOid: string | null;
  dirtyTree: boolean;
  stamp: string | null;
}

export interface DiscoverResult {
  root: string;
  files: DiscoveredFile[];
  manifestHash: string;
  git: WorkspaceGitFacts;
  truncated: boolean;
  warnings: string[];
}

const SENSITIVE_RE =
  /^(?:\.env(?:\..+)?|.*\.(?:pem|key|p12|pfx|keystore|jks)|id_rsa.*|id_ed25519.*|credentials.*|secrets.*|\.npmrc|\.netrc)$/i;

export function languageOf(file: string): string | null {
  return languageForExtension(path.posix.extname(file).toLowerCase());
}

export function isSensitiveFile(file: string): boolean {
  return SENSITIVE_RE.test(path.posix.basename(file));
}

export function sha256Hex(input: string | Buffer): string {
  return createHash('sha256').update(input).digest('hex');
}

async function hashFileStream(abs: string): Promise<string> {
  const hash = createHash('sha256');
  await pipeline(createReadStream(abs), hash);
  return hash.digest('hex');
}

function execText(file: string, args: string[], cwd: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      file,
      args,
      {
        cwd,
        timeout: 5_000,
        maxBuffer: 4 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout) => {
        resolve(err ? null : String(stdout).trim());
      },
    );
  });
}

const GIT_FACTS_TTL_MS = 30_000;
const MAX_GIT_FACTS_ENTRIES = 8;
const gitFactsCache = new Map<string, { baseStamp: string | null; at: number; headCommit: string | null; treeOid: string | null }>();

function gitFactsKey(root: string): string {
  return process.platform === 'win32' ? root.toLowerCase() : root;
}

const DIRTY_STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--untracked-files=all'];

function execGitStatus(root: string): Promise<string | null> {
  return new Promise((resolve) => {
    execFile(
      'git',
      DIRTY_STATUS_ARGS,
      {
        cwd: root,
        timeout: 5_000,
        maxBuffer: 8 * 1024 * 1024,
        windowsHide: true,
        env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
      },
      (err, stdout) => {
        resolve(err ? null : String(stdout));
      },
    );
  });
}

async function dirtyStatusPaths(root: string, statusOut: string): Promise<string> {
  const parts = statusOut.split('\0').filter(Boolean);
  const paths = new Set<string>();
  for (let i = 0; i < parts.length; i += 1) {
    const entry = parts[i]!;
    const xy = entry.slice(0, 2);
    const rel = entry.slice(3);
    if (rel) paths.add(rel);
    if (xy.includes('R') || xy.includes('C')) {
      const orig = parts[++i];
      if (orig) paths.add(orig);
    }
  }
  const rows = await Promise.all(
    [...paths].sort().map(async (rel) => {
      const st = await stat(path.join(root, rel)).catch(() => null);
      return st && st.isFile() ? `${rel}:${st.mtimeMs}:${st.size}` : `${rel}:missing`;
    }),
  );
  return rows.join('\n');
}

function composeStamp(baseStamp: string, statusOut: string | null, dirtyStats: string): string {
  return `${baseStamp}|${sha256Hex(statusOut ?? '')}|${sha256Hex(dirtyStats)}`;
}

export async function workspaceGitStamp(rootInput: string): Promise<string | null> {
  const root = path.resolve(rootInput);
  const initialStamp = await gitStamp(root);
  if (initialStamp === null) return null;
  const statusOut = await execGitStatus(root);
  if (statusOut === null) return null;
  const baseStamp = (await gitStamp(root)) ?? initialStamp;
  return composeStamp(baseStamp, statusOut, await dirtyStatusPaths(root, statusOut));
}

async function readGitFacts(root: string): Promise<WorkspaceGitFacts> {
  const initialStamp = await gitStamp(root);
  if (initialStamp === null) return { headCommit: null, treeOid: null, dirtyTree: false, stamp: null };
  const statusOut = await execGitStatus(root);
  const baseStamp = (await gitStamp(root)) ?? initialStamp;
  const key = gitFactsKey(root);
  const cached = gitFactsCache.get(key);
  let headCommit: string | null;
  let treeOid: string | null;
  if (cached && cached.baseStamp === baseStamp && Date.now() - cached.at < GIT_FACTS_TTL_MS) {
    headCommit = cached.headCommit;
    treeOid = cached.treeOid;
  } else {
    const [head, tree] = await Promise.all([
      execText('git', ['rev-parse', 'HEAD'], root),
      execText('git', ['rev-parse', 'HEAD^{tree}'], root),
    ]);
    headCommit = head && /^[0-9a-f]{40}$/i.test(head) ? head : null;
    treeOid = tree && /^[0-9a-f]{40}$/i.test(tree) ? tree : null;
    gitFactsCache.delete(key);
    gitFactsCache.set(key, { baseStamp, at: Date.now(), headCommit, treeOid });
    while (gitFactsCache.size > MAX_GIT_FACTS_ENTRIES) {
      const oldest = gitFactsCache.keys().next().value;
      if (oldest === undefined) break;
      gitFactsCache.delete(oldest);
    }
  }
  return {
    headCommit,
    treeOid,
    dirtyTree: statusOut !== null && statusOut.length > 0,
    stamp:
      statusOut === null
        ? baseStamp
        : composeStamp(baseStamp, statusOut, await dirtyStatusPaths(root, statusOut)),
  };
}

export type PreviousDiscoveredFile = Omit<DiscoveredFile, 'file'>;

export function snapshotPreviousFiles(
  db: DatabaseSync,
  snapshotId: string,
): Map<string, PreviousDiscoveredFile> {
  const rows = db
    .prepare(
      `SELECT file_path, blob_hash, size_bytes, line_count, language, file_status, metrics_json
       FROM snapshot_files WHERE snapshot_id = ?`,
    )
    .all(snapshotId) as Array<{
    file_path: string;
    blob_hash: string;
    size_bytes: number;
    line_count: number | null;
    language: string | null;
    file_status: DiscoveredFile['status'];
    metrics_json: string | null;
  }>;
  return new Map(
    rows.map((row) => {
      let mtimeMs: number | undefined;
      if (row.metrics_json) {
        try {
          const parsed = JSON.parse(row.metrics_json) as { mtimeMs?: unknown };
          if (typeof parsed.mtimeMs === 'number' && Number.isFinite(parsed.mtimeMs)) mtimeMs = parsed.mtimeMs;
        } catch {
          /* ignore corrupt metrics */
        }
      }
      return [
        row.file_path,
        {
          blobHash: row.blob_hash,
          sizeBytes: Number(row.size_bytes),
          lineCount: row.line_count,
          language: row.language,
          status: row.file_status,
          ...(mtimeMs !== undefined ? { mtimeMs } : {}),
        } satisfies PreviousDiscoveredFile,
      ] as const;
    }),
  );
}

export async function discoverWorkspace(
  rootInput: string,
  opts: {
    changedFiles?: readonly string[];
    refresh?: boolean;
    previousFiles?: ReadonlyMap<string, PreviousDiscoveredFile>;
    languageByExtension?: ReadonlyMap<string, string>;
  } = {},
): Promise<DiscoverResult> {
  const root = path.resolve(rootInput);
  const rootReal = await realpath(root);
  const scan = await scanProjectFiles(root, { changedFiles: opts.changedFiles, refresh: opts.refresh });
  const files: DiscoveredFile[] = [];
  const warnings = [...scan.warnings];
  const changedSet =
    opts.changedFiles && opts.changedFiles.length > 0
      ? new Set(opts.changedFiles.map((rel) => rel.replaceAll('\\', '/').replace(/^\.\//, '')))
      : null;

  const scanFiles = scan.files;
  const discovered: Array<DiscoveredFile | null> = new Array(scanFiles.length).fill(null);
  const realDirCache = new Map<string, Promise<string | null>>();
  const realDirOf = (rel: string): Promise<string | null> => {
    const dirRel = path.posix.dirname(rel);
    const key = dirRel === '.' ? '' : dirRel;
    let cached = realDirCache.get(key);
    if (!cached) {
      cached = realpath(path.join(root, key)).catch(() => null);
      realDirCache.set(key, cached);
    }
    return cached;
  };
  let nextFileIndex = 0;
  const worker = async (): Promise<void> => {
    for (;;) {
      const index = nextFileIndex++;
      if (index >= scanFiles.length) return;
      const rel = scanFiles[index]!;
      if (!isSafeRelPath(rel)) continue;
      const abs = path.join(root, rel);
      const realDir = await realDirOf(rel);
      if (realDir === null || !isInsideRoot(realDir, rootReal)) {
        warnings.push(`path-escaped:${rel}`);
        continue;
      }
      const lstatResult = await lstat(abs).catch(() => null);
      if (!lstatResult) continue;
      let st: Stats = lstatResult;
      let real = path.join(realDir, path.posix.basename(rel));
      if (lstatResult.isSymbolicLink()) {
        const target = await realpath(abs).catch(() => null);
        if (target === null || !isInsideRoot(target, rootReal)) {
          warnings.push(`path-escaped:${rel}`);
          continue;
        }
        const targetStat = await stat(target).catch(() => null);
        if (!targetStat) continue;
        real = target;
        st = targetStat;
      }
      if (!st.isFile()) continue;
      const prev = opts.previousFiles?.get(rel);
      const hintedChange = changedSet?.has(rel) ?? false;
      if (prev && !hintedChange) {
        if (prev.mtimeMs !== undefined) {
          if (prev.sizeBytes === st.size && prev.mtimeMs === st.mtimeMs) {
            discovered[index] = { file: rel, ...prev, mtimeMs: st.mtimeMs };
            continue;
          }
        } else if (changedSet) {
          discovered[index] = { file: rel, ...prev, mtimeMs: st.mtimeMs };
          continue;
        }
      }
      const language = opts.languageByExtension?.get(path.posix.extname(rel).toLowerCase()) ?? languageOf(rel);
      let blobHash = sha256Hex('');
      let status: DiscoveredFileStatus = 'present';
      let lineCount: number | null = null;
      if (isSensitiveFile(rel)) {
        status = 'skipped-sensitive';
        blobHash = await hashFileStream(real).catch(() => sha256Hex(''));
      } else if (st.size > MAX_INDEX_FILE_BYTES) {
        status = 'skipped-large';
        blobHash = await hashFileStream(real).catch(() => sha256Hex(''));
      } else {
        const buf = await readFile(real).catch(() => null);
        if (!buf) {
          status = 'unreadable';
        } else {
          blobHash = sha256Hex(buf);
          if (buf.subarray(0, 8192).includes(0)) {
            status = 'skipped-binary';
          } else {
            const text = buf.toString('utf8');
            lineCount = text.length === 0 ? 0 : text.split('\n').length;
          }
        }
      }
      discovered[index] = { file: rel, blobHash, sizeBytes: st.size, lineCount, language, status, mtimeMs: st.mtimeMs };
    }
  };
  await Promise.all(Array.from({ length: Math.min(64, Math.max(1, scanFiles.length)) }, () => worker()));
  for (const file of discovered) if (file) files.push(file);

  files.sort((a, b) => a.file.localeCompare(b.file));
  const manifest = files.map((f) => `${f.file}\0${f.blobHash}\0${f.status}`).join('\n');
  return {
    root,
    files,
    manifestHash: sha256Hex(manifest),
    git: await readGitFacts(root),
    truncated: scan.truncated,
    warnings,
  };
}
