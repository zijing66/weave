/**
 * 会话级 worktree 绑定（B5 最小切片）：
 * 起手 = `git worktree add <项目>/.weave/worktrees/<sessionId> -b weave/session-<id8>`，
 * 会话 cwd 落 worktree（与主干工作区隔离，解并行会话 git 竞态）；
 * 结束 = SessionEnd 后把分支并回项目当前分支（merge）。
 *
 * 冲突策略（定位稿 6.4/6.5 梯队全部后置）：merge 冲突 = **不并、保留 worktree、
 * 如实上报状态**——绝不 --force、绝不 reset 用户分支、绝不替用户解冲突。并回动作
 * 幂等：已并过的登记（merged）不再并第二次；登记落
 * `<dataDir>/cache/hooks/session-worktrees.json`（cache 档，与 pane-envs 同口径：
 * 只解 daemon 自己的重启——worktree 本体登记在项目 `.git` 里，重启不丢）。
 */
export {
  PENDING_WT_PREFIX,
  type GitResult,
  type WorktreeGitExec,
  type WorktreeStatus,
  type SessionWorktreeEntry,
} from './worktree/types.js';
export {
  defaultWorktreeGitExec,
  sessionWorktreeDir,
  sessionWorktreeBranch,
  createSessionWorktree,
  mergeSessionWorktree,
  cleanupSessionWorktree,
  projectOfCwd,
  pruneOrphanWorktrees,
  type CreateWorktreeResult,
  type MergeOutcome,
} from './worktree/git-exec.js';
export {
  readWorktreeRegistry,
  writeWorktreeRegistry,
  upsertWorktreeEntry,
  removeWorktreeEntry,
} from './worktree/registry.js';
export {
  sessionExitEventOf,
  sweepWorktreeMerges,
  WORKTREE_SWEEP_INTERVAL_MS,
  startWorktreeMergeSweeper,
  claimPendingSessionWorktree,
  type WorktreeMergeScanDeps,
} from './worktree/sweep.js';
