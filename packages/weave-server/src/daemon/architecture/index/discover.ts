import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { readFile, realpath, stat } from 'node:fs/promises';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { execFile } from 'node:child_process';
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

const LANGUAGE_BY_EXT: Record<string, string> = {
  '.ts': 'typescript',
  '.tsx': 'typescript',
  '.mts': 'typescript',
  '.cts': 'typescript',
  '.js': 'javascript',
  '.jsx': 'javascript',
  '.mjs': 'javascript',
  '.cjs': 'javascript',
  '.json': 'json',
  '.py': 'python',
};

export function languageOf(file: string): string | null {
  return LANGUAGE_BY_EXT[path.posix.extname(file).toLowerCase()] ?? null;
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
      { cwd, timeout: 5_000, maxBuffer: 4 * 1024 * 1024, windowsHide: true },
      (err, stdout) => {
        resolve(err ? null : String(stdout).trim());
      },
    );
  });
}

async function readGitFacts(root: string): Promise<WorkspaceGitFacts> {
  const stamp = await gitStamp(root);
  if (stamp === null) return { headCommit: null, treeOid: null, dirtyTree: false, stamp: null };
  const [head, tree, statusOut] = await Promise.all([
    execText('git', ['rev-parse', 'HEAD'], root),
    execText('git', ['rev-parse', 'HEAD^{tree}'], root),
    execText('git', ['status', '--porcelain'], root),
  ]);
  const headCommit = head && /^[0-9a-f]{40}$/i.test(head) ? head : null;
  const treeOid = tree && /^[0-9a-f]{40}$/i.test(tree) ? tree : null;
  return {
    headCommit,
    treeOid,
    dirtyTree: statusOut !== null && statusOut.length > 0,
    stamp,
  };
}

export async function discoverWorkspace(rootInput: string): Promise<DiscoverResult> {
  const root = path.resolve(rootInput);
  const rootReal = await realpath(root);
  const scan = await scanProjectFiles(root);
  const files: DiscoveredFile[] = [];
  const warnings = [...scan.warnings];

  for (const rel of scan.files) {
    if (!isSafeRelPath(rel)) continue;
    const abs = path.join(root, rel);
    const real = await realpath(abs).catch(() => null);
    if (real === null || !isInsideRoot(real, rootReal)) {
      warnings.push(`path-escaped:${rel}`);
      continue;
    }
    const st = await stat(real).catch(() => null);
    if (!st || !st.isFile()) continue;
    const language = languageOf(rel);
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
    files.push({ file: rel, blobHash, sizeBytes: st.size, lineCount, language, status });
  }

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
