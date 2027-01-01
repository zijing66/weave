import { readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { defaultWorktreeGitExec, type WorktreeGitExec } from './worktree.js';

export type GitChangeKind = 'modified' | 'added' | 'deleted' | 'renamed' | 'untracked' | 'conflicted';

export interface GitStatusCounts {
  total: number;
  staged: number;
  modified: number;
  added: number;
  deleted: number;
  renamed: number;
  untracked: number;
  conflicted: number;
}

export interface SessionGitStatus {
  available: boolean;
  reason?: string;
  repoKey?: string;
  branch: string | null;
  detached: boolean;
  clean: boolean;
  counts: GitStatusCounts;
  checkedAt: string;
}

export interface SessionGitSummary {
  repoKey?: string;
  branch: string | null;
  detached: boolean;
  clean: boolean;
  counts: GitStatusCounts;
  checkedAt: string;
  /** 仅有分支、状态尚未读到的临时快照（列表现算，随后由 sessionGit 推送补齐）。 */
  pending?: boolean;
}

const CONFLICT_CODES = new Set(['DD', 'AU', 'UD', 'UA', 'DU', 'AA', 'UU']);
const GIT_STATUS_TTL_MS = 30_000;
const MAX_CACHE_ENTRIES = 64;
const GIT_STATUS_ARGS = ['status', '--porcelain=v1', '-z', '--branch', '--untracked-files=all'];

function emptyCounts(): GitStatusCounts {
  return { total: 0, staged: 0, modified: 0, added: 0, deleted: 0, renamed: 0, untracked: 0, conflicted: 0 };
}

function classifyChange(xy: string): GitChangeKind {
  if (xy === '??') return 'untracked';
  if (CONFLICT_CODES.has(xy)) return 'conflicted';
  const code = xy[0] !== ' ' ? xy[0] : xy[1];
  if (code === 'A' || code === 'C') return 'added';
  if (code === 'D') return 'deleted';
  if (code === 'R') return 'renamed';
  return 'modified';
}

function parseBranchHeader(header: string): { branch: string | null; detached: boolean } {
  const body = header.slice(3).trim();
  if (body.startsWith('HEAD (no branch)')) return { branch: null, detached: true };
  const unborn = 'No commits yet on ';
  if (body.startsWith(unborn)) {
    const branch = body.slice(unborn.length).trim() || null;
    return { branch, detached: false };
  }
  const branch = body.split('...')[0]!.trim() || null;
  return { branch, detached: false };
}

export function parseGitStatusOutput(stdout: string, checkedAt = new Date().toISOString()): SessionGitStatus {
  const parts = stdout.split('\0');
  let branch: string | null = null;
  let detached = false;
  let start = 0;
  if (parts[0]?.startsWith('## ')) {
    ({ branch, detached } = parseBranchHeader(parts[0]));
    start = 1;
  }
  const counts = emptyCounts();
  for (let i = start; i < parts.length; i += 1) {
    const entry = parts[i];
    if (!entry) continue;
    const xy = entry.slice(0, 2);
    if (!entry.slice(3)) continue;
    if (xy.includes('R') || xy.includes('C')) {
      if (parts[i + 1]) i += 1;
    }
    const status = classifyChange(xy);
    const staged = status !== 'untracked' && status !== 'conflicted' && xy[0] !== ' ';
    counts.total += 1;
    if (staged) counts.staged += 1;
    counts[status] += 1;
  }
  return {
    available: true,
    branch,
    detached,
    clean: counts.total === 0,
    counts,
    checkedAt,
  };
}

export function gitSummaryOf(status: SessionGitStatus): SessionGitSummary | null {
  if (!status.available) return null;
  return {
    ...(status.repoKey !== undefined ? { repoKey: status.repoKey } : {}),
    branch: status.branch,
    detached: status.detached,
    clean: status.clean,
    counts: status.counts,
    checkedAt: status.checkedAt,
  };
}

const cache = new Map<string, { at: number; status: SessionGitStatus }>();
const inflight = new Map<string, Promise<SessionGitStatus>>();
const warming = new Set<string>();

export function resetSessionGitCacheForTest(): void {
  cache.clear();
  inflight.clear();
  warming.clear();
}

export interface GitHeadState {
  branch: string | null;
  detached: boolean;
}

/** 同步读工作区 HEAD（跨平台 fs，不启 git）：无仓 / 读不到返回 null。 */
export function readGitHeadState(cwd: string): GitHeadState | null {
  try {
    let dir = path.resolve(cwd);
    for (;;) {
      const dotGit = path.join(dir, '.git');
      let gitDir: string | null = null;
      try {
        const st = statSync(dotGit);
        if (st.isDirectory()) gitDir = dotGit;
        else if (st.isFile()) {
          const match = /^gitdir:\s*(.+)$/m.exec(readFileSync(dotGit, 'utf8'));
          if (match) gitDir = path.resolve(dir, match[1]!.trim());
        }
      } catch {
        // 继续向父目录找
      }
      if (gitDir) {
        const head = readFileSync(path.join(gitDir, 'HEAD'), 'utf8').trim();
        if (head.startsWith('ref:')) {
          const ref = head.slice(4).trim();
          const branch = ref.startsWith('refs/heads/') ? ref.slice('refs/heads/'.length) : ref;
          return { branch: branch || null, detached: false };
        }
        if (/^[0-9a-f]{40,64}$/i.test(head)) return { branch: null, detached: true };
        return null;
      }
      const parent = path.dirname(dir);
      if (parent === dir) return null;
      dir = parent;
    }
  } catch {
    return null;
  }
}

export function provisionalGitSummary(
  cwd: string,
  knownBranch?: string | null,
): SessionGitSummary | null {
  const head = readGitHeadState(cwd);
  const detached = head?.detached === true;
  const branch = detached ? null : (head?.branch ?? (knownBranch?.trim() || null));
  if (!detached && !branch) return null;
  return {
    repoKey: sessionGitRepoKey(cwd),
    branch,
    detached,
    clean: true,
    counts: emptyCounts(),
    checkedAt: new Date().toISOString(),
    pending: true,
  };
}

function cacheKeyOf(cwd: string): string {
  const normalized = cwd.replaceAll('\\', '/');
  return process.platform === 'win32' ? normalized.toLowerCase() : normalized;
}

export function sessionGitRepoKey(cwd: string): string {
  return cacheKeyOf(cwd);
}

async function readGitStatus(
  cwd: string,
  exec: WorktreeGitExec,
): Promise<SessionGitStatus> {
  try {
    const res = await exec('git', GIT_STATUS_ARGS, {
      cwd,
      timeoutMs: 5_000,
      env: { ...process.env, GIT_OPTIONAL_LOCKS: '0' },
    });
    if (res.code !== 0) {
      const reason = (res.stderr || res.stdout).trim().split('\n').pop() || 'git status failed';
      return {
        available: false,
        reason,
        branch: null,
        detached: false,
        clean: true,
        counts: emptyCounts(),
        checkedAt: new Date().toISOString(),
      };
    }
    const parsed = parseGitStatusOutput(res.stdout);
    if (parsed.branch || parsed.detached) return parsed;
    const head = readGitHeadState(cwd);
    if (head?.detached) return { ...parsed, branch: null, detached: true };
    if (head?.branch) return { ...parsed, branch: head.branch };
    return parsed;
  } catch (e) {
    return {
      available: false,
      reason: e instanceof Error ? e.message : 'git unavailable',
      branch: null,
      detached: false,
      clean: true,
      counts: emptyCounts(),
      checkedAt: new Date().toISOString(),
    };
  }
}

function refreshSessionGitStatus(
  key: string,
  cwd: string,
  exec: WorktreeGitExec,
): Promise<SessionGitStatus> {
  const pending = inflight.get(key);
  if (pending) return pending;
  const promise = readGitStatus(cwd, exec)
    .then((raw) => {
      const status: SessionGitStatus = { ...raw, repoKey: key };
      cache.delete(key);
      cache.set(key, { at: Date.now(), status });
      if (cache.size > MAX_CACHE_ENTRIES) {
        const oldest = cache.keys().next().value;
        if (oldest !== undefined) cache.delete(oldest);
      }
      return status;
    })
    .finally(() => {
      inflight.delete(key);
    });
  inflight.set(key, promise);
  return promise;
}

export async function readSessionGitStatus(
  cwd: string,
  exec: WorktreeGitExec = defaultWorktreeGitExec,
  opts: { fresh?: boolean } = {},
): Promise<SessionGitStatus> {
  const key = cacheKeyOf(cwd);
  if (opts.fresh) {
    const pending = inflight.get(key);
    if (pending) await pending.catch(() => undefined);
    return refreshSessionGitStatus(key, cwd, exec);
  }
  const hit = cache.get(key);
  if (hit) {
    if (Date.now() - hit.at >= GIT_STATUS_TTL_MS) {
      void refreshSessionGitStatus(key, cwd, exec);
    }
    return hit.status;
  }
  return refreshSessionGitStatus(key, cwd, exec);
}

export function peekSessionGitSummaries(
  cwds: readonly string[],
): Map<string, SessionGitSummary> {
  const out = new Map<string, SessionGitSummary>();
  for (const cwd of new Set(cwds)) {
    const hit = cache.get(cacheKeyOf(cwd));
    const summary = hit ? gitSummaryOf(hit.status) : null;
    if (summary) out.set(cwd, summary);
  }
  return out;
}

export function warmSessionGitSummaries(
  cwds: readonly string[],
  exec: WorktreeGitExec = defaultWorktreeGitExec,
  onSummary?: (cwd: string, repoKey: string, summary: SessionGitSummary | null) => void,
): void {
  for (const cwd of new Set(cwds)) {
    const key = cacheKeyOf(cwd);
    if (cache.has(key) || warming.has(key)) continue;
    warming.add(key);
    void readSessionGitStatus(cwd, exec)
      .then((status) => {
        onSummary?.(cwd, status.repoKey ?? key, gitSummaryOf(status));
      })
      .catch(() => {
        onSummary?.(cwd, key, null);
      })
      .finally(() => {
        warming.delete(key);
      });
  }
}

export async function gitSummariesFor(
  cwds: readonly string[],
  exec: WorktreeGitExec = defaultWorktreeGitExec,
  opts: { fresh?: boolean } = {},
): Promise<Map<string, SessionGitSummary>> {
  const unique = [...new Set(cwds)];
  const out = new Map<string, SessionGitSummary>();
  let next = 0;
  const workers = Array.from({ length: Math.min(4, unique.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= unique.length) return;
      const cwd = unique[i]!;
      const summary = gitSummaryOf(await readSessionGitStatus(cwd, exec, opts));
      if (summary) out.set(cwd, summary);
    }
  });
  await Promise.all(workers);
  return out;
}
