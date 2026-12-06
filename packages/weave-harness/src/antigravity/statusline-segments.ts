/**
 * agy statusline stdin JSON 能填的块（2026-12-05 活体载荷实测）。与 claude 共享
 * 渲染器（`statusline-generator.ts` 是 claude generator 的平移），但 agy 载荷缺
 * cost / rate_limits / output_style / session_name / pr / worktree / agent /
 * vim / fast_mode / git（vcs 只给 type 无 branch，git 三块由脚本自探 git——
 * claude 脚本本来就这么做，保留）。词表是 agy 知识，web 只认这串。
 */
export const AGY_STATUSLINE_SEGMENTS = [
  'project',
  'git_user',
  'git',
  'changes',
  'model',
  'thinking',
  'context',
  'tokens',
  'time',
  'version',
  'session',
  'exceeds200k',
] as const;
