export interface GitResult {
  stdout: string;
  stderr: string;
  /** 进程退出码；spawn 层失败（ENOENT 等）由实现直接抛出。 */
  code: number;
}

/** git 调用缝：数组传参无 shell；非零退出不抛（语义由调用方判读）。测试可注入。 */
export type WorktreeGitExec = (
  file: string,
  args: string[],
  options: { cwd: string; timeoutMs?: number; env?: NodeJS.ProcessEnv },
) => Promise<GitResult>;

/**
 * 占位键前缀：new-session 建 worktree 那一刻 sessionId 未知（宿主自己生成）——
 * 先用 `pending-<uuid>` 建目录与登记，首个会话事件到达时按 cwd 前缀认领改绑
 * （claimPendingSessionWorktree）。同 pane-envs 的 pending-origins 一个哲学。
 */
export const PENDING_WT_PREFIX = 'pending-';

export type WorktreeStatus = 'active' | 'merged' | 'conflict' | 'error';

/** 一条会话 worktree 登记（登记 = 提示 + 恢复入口，不是权威——权威在项目 `.git`）。 */
export interface SessionWorktreeEntry {
  sessionId: string;
  projectId: number;
  /** worktree 绝对路径（cwd 指向它）与分支名。 */
  path: string;
  branch: string;
  status: WorktreeStatus;
  /** conflict/error 时的原文（git 输出尾段，脱敏由日志层负责；这里只存原文）。 */
  message?: string;
  at: string;
}
