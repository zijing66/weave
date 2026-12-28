import { execFile } from 'node:child_process';
import { existsSync, mkdirSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { promisify } from 'node:util';
import {
  PENDING_WT_PREFIX,
  type GitResult,
  type SessionWorktreeEntry,
  type WorktreeGitExec,
} from './types.js';

const execFileAsync = promisify(execFile);

export const defaultWorktreeGitExec: WorktreeGitExec = async (file, args, options) => {
  try {
    const { stdout, stderr } = await execFileAsync(file, args, {
      cwd: options.cwd,
      windowsHide: true,
      timeout: options.timeoutMs ?? 60_000,
      maxBuffer: 16 * 1024 * 1024,
      ...(options.env ? { env: options.env } : {}),
    });
    return { stdout: String(stdout), stderr: String(stderr), code: 0 };
  } catch (err) {
    const e = err as NodeJS.ErrnoException & {
      code?: number | string;
      stdout?: string;
      stderr?: string;
    };
    // spawn 层失败（git 不在 PATH）与命令非零退出都归一成带码结果——调用方按码判读
    if (e.code === 'ENOENT') throw new Error('git is not available on PATH');
    return {
      stdout: typeof e.stdout === 'string' ? e.stdout : '',
      stderr: typeof e.stderr === 'string' ? e.stderr : String(e.message ?? ''),
      code: typeof e.code === 'number' ? e.code : 1,
    };
  }
};

/** 项目下 worktree 落点（会话一目录，分支一命名规则——两处拼装只在这里）。 */
export function sessionWorktreeDir(projectPath: string, sessionId: string): string {
  return path.join(projectPath, '.weave', 'worktrees', sessionId);
}

export function sessionWorktreeBranch(sessionId: string): string {
  // 占位键剥前缀再截（不然所有 pending 都截成同一个 "pending-"，分支名互撞）
  const slug = sessionId.startsWith(PENDING_WT_PREFIX)
    ? sessionId.slice(PENDING_WT_PREFIX.length, PENDING_WT_PREFIX.length + 8)
    : sessionId.slice(0, 8);
  return `weave/session-${slug}`;
}

// ---- git 操作面 ----

/** `.weave/worktrees` 的嵌套 gitignore（自带 `.gitignore` 那份本身要能提交）。 */
const WORKTREES_GITIGNORE = '*\n!.gitignore\n';

function ensureWorktreesIgnored(projectPath: string, exec: WorktreeGitExec): Promise<void> {
  // 嵌套 gitignore（init 的既有裁决：weave 不碰用户根 .gitignore）——但存量项目
  // 可能还没重跑 init，这里按同一形状补一份（幂等：已存在不覆写用户的手改）。
  const dir = path.join(projectPath, '.weave', 'worktrees');
  const file = path.join(dir, '.gitignore');
  if (existsSync(file)) return Promise.resolve();
  mkdirSync(dir, { recursive: true });
  try {
    writeFileSync(file, WORKTREES_GITIGNORE, 'utf8');
  } catch {
    // 写不了（只读盘等）→ 下面 add 会把未忽略的 worktree 目录列出来，由调用方报错
  }
  // 嵌套 gitignore 生效要求父 `.weave/.gitignore`（init 生成，忽略目录内一切）
  // 与仓库已跟踪状态无关——worktree 目录未被跟踪时嵌套规则即生效，无需 git 命令。
  void exec;
  return Promise.resolve();
}

export interface CreateWorktreeResult {
  ok: boolean;
  /** worktree 绝对路径（成功时返回；失败不带）。 */
  path?: string;
  branch?: string;
  error?: string;
  /** 409 语义：环境不支持（非 git 仓 / git 缺席 / 脏冲突位），前端据此置灰。 */
  unsupported?: boolean;
}

/**
 * 起手建 worktree：`git worktree add <路径> -b <分支>`（分支从项目当前 HEAD 拉出）。
 * 非 git 仓 / git 缺席 → `unsupported:true`（调用方回 409，前端置灰，不炸）。
 * 同一会话重复建 = 幂等命中（路径已存在且登记还在 → 原样返回）。
 */
export async function createSessionWorktree(
  projectPath: string,
  sessionId: string,
  exec: WorktreeGitExec = defaultWorktreeGitExec,
): Promise<CreateWorktreeResult> {
  let check: GitResult;
  try {
    check = await exec('git', ['rev-parse', '--show-toplevel'], { cwd: projectPath });
  } catch (e) {
    // git 缺席（ENOENT 由 exec 抛）：环境不支持——与「非 git 仓」同一面（409/置灰），不炸
    return { ok: false, unsupported: true, error: e instanceof Error ? e.message : 'git unavailable' };
  }
  if (check.code !== 0) {
    return { ok: false, unsupported: true, error: 'not inside a git repository' };
  }
  const branch = sessionWorktreeBranch(sessionId);
  const wtPath = sessionWorktreeDir(projectPath, sessionId);
  const exists = await exec('git', ['rev-parse', '--verify', `${branch}^{commit}`], {
    cwd: projectPath,
  });
  const dirExists = existsSync(wtPath);
  if (exists.code === 0 && dirExists) {
    // 幂等：同一会话二次请求（重试 / 双击）原样返回，不重建
    return { ok: true, path: wtPath, branch };
  }
  if (dirExists) {
    return { ok: false, error: `worktree directory already exists: ${wtPath}` };
  }
  await ensureWorktreesIgnored(projectPath, exec);
  // 起会话那一拍主干工作区可能有用户自己的脏文件：worktree add 只动新目录与
  // 新分支，不碰工作区，安全；分支名冲突（同会话 id 撞了旧分支但目录没了）时
  // 复用既有分支（checkout 而不是 -b）。
  const add = exists.code === 0
    ? await exec('git', ['worktree', 'add', wtPath, branch], { cwd: projectPath })
    : await exec('git', ['worktree', 'add', '-b', branch, wtPath], { cwd: projectPath });
  if (add.code !== 0) {
    const msg = (add.stderr || add.stdout).trim().split('\n').slice(-3).join(' | ');
    return { ok: false, error: msg || 'git worktree add failed' };
  }
  return { ok: true, path: wtPath, branch };
}

export type MergeOutcome =
  | { ok: true; merged: true; branch: string }
  | { ok: false; merged: false; conflict: boolean; error: string };

/**
 * 结束并回：把会话分支 merge 进项目当前分支。约束（裁决钉死）：
 * - merge 前置检查工作区干净吗？**不**——主干工作区的脏文件是用户自己的活，
 *   merge 只要不撞上它们的路径就能走；撞上（git 自己拒绝）原样上报，绝不 stash。
 * - 冲突 = 立刻 `merge --abort` 恢复主干原状，登记落 `conflict`，worktree 完好保留。
 * - 幂等：已 merged 的登记直接命中返回；分支已并过（`git merge-base --is-ancestor`
 *   为真）也算已并（登记丢失时免重并）。
 */
export async function mergeSessionWorktree(
  projectPath: string,
  entry: SessionWorktreeEntry,
  exec: WorktreeGitExec = defaultWorktreeGitExec,
): Promise<MergeOutcome> {
  // 目标分支 = 项目当前检出分支（会话存活期间用户可能切过分支；合进「当下」那支）
  const head = await exec('git', ['rev-parse', '--abbrev-ref', 'HEAD'], { cwd: projectPath });
  if (head.code !== 0) {
    return { ok: false, merged: false, conflict: false, error: 'cannot resolve current branch' };
  }
  const target = head.stdout.trim();
  const ancestor = await exec(
    'git',
    ['merge-base', '--is-ancestor', entry.branch, target],
    { cwd: projectPath },
  );
  if (ancestor.code === 0) {
    return { ok: true, merged: true, branch: entry.branch };
  }
  // 分支还活着吗：登记说有、git 说没有（用户删了）→ 如实报，不重建
  const verify = await exec('git', ['rev-parse', '--verify', `${entry.branch}^{commit}`], {
    cwd: projectPath,
  });
  if (verify.code !== 0) {
    return { ok: false, merged: false, conflict: false, error: `branch ${entry.branch} no longer exists` };
  }
  const merge = await exec('git', ['merge', '--no-edit', '--no-ff', entry.branch], {
    cwd: projectPath,
  });
  if (merge.code === 0) {
    return { ok: true, merged: true, branch: entry.branch };
  }
  // 冲突（或脏文件挡路）：一律 abort 还原，再按输出分档——冲突位由 abort 前的状态
  // 判（CONFLICT 字样），其余（untracked would be overwritten 等）归 error。
  const output = `${merge.stderr}\n${merge.stdout}`;
  await exec('git', ['merge', '--abort'], { cwd: projectPath });
  if (/CONFLICT/i.test(output)) {
    return { ok: false, merged: false, conflict: true, error: 'merge conflicts — worktree kept for manual merge' };
  }
  return { ok: false, merged: false, conflict: false, error: output.trim().split('\n').slice(-3).join(' | ') || 'git merge failed' };
}

/**
 * 清 worktree（已并回 / 会话删除后的落盘收尾）：`git worktree remove` + 删分支。
 * 冲突保留的 worktree **不由这里清**（用户还没并，目录就是他的工作现场）。
 * 失败静默（目录残留由 `git worktree prune` 在下次操作时自愈）。
 */
export async function cleanupSessionWorktree(
  projectPath: string,
  entry: SessionWorktreeEntry,
  exec: WorktreeGitExec = defaultWorktreeGitExec,
): Promise<void> {
  await exec('git', ['worktree', 'remove', entry.path], { cwd: projectPath });
  await exec('git', ['branch', '-D', entry.branch], { cwd: projectPath });
}

/**
 * worktree 路径归一（面板/登记按原样等值匹配口径）：worktree 里的会话 cwd 是
 * worktree 目录本身，与项目登记路径不同——按登记前缀认回所属项目。
 */
export function projectOfCwd(
  projects: ReadonlyArray<{ id: number; path: string }>,
  cwd: string | null | undefined,
): { id: number; path: string } | null {
  if (!cwd) return null;
  const normalized = path.normalize(cwd);
  let best: { id: number; path: string } | null = null;
  let bestLen = -1;
  for (const p of projects) {
    const base = path.normalize(p.path);
    if (normalized === base || normalized.startsWith(base + path.sep)) {
      if (base.length > bestLen) {
        best = p;
        bestLen = base.length;
      }
    }
  }
  return best;
}

/**
 * 孤儿清扫（daemon 启动一拍）：目录还在但登记早没了的 worktree（登记写失败 /
 * 手动删库残留）不猜归属、不删目录——只在 worktree 列表里 prune 已不存在的
 * 目录（git 自己的账本清理，零风险）。登记还在、目录没了的条目原样保留
 * （merge 侧会报 branch/目录问题，状态可见比静默消失诚实）。
 */
export async function pruneOrphanWorktrees(
  projectPaths: readonly string[],
  exec: WorktreeGitExec = defaultWorktreeGitExec,
): Promise<void> {
  for (const projectPath of projectPaths) {
    if (!existsSync(path.join(projectPath, '.weave', 'worktrees'))) continue;
    await exec('git', ['worktree', 'prune'], { cwd: projectPath });
  }
}
