import type { ProjectRow } from '@/lib/api';

/**
 * 侧栏可见项目（隐藏过滤的唯一判据，纯函数供单测）：内建仓库（RPG 角色仓/
 * 协调者仓，`hidden:true`）不进列表——过滤在渲染层，缓存仍全量（use-projects 注）。
 */
export function visibleProjectsOf(projects: readonly ProjectRow[]): ProjectRow[] {
  return projects.filter((p) => !p.hidden);
}
