import type { LifecycleGroup } from '../build-lifecycle-groups';

/**
 * 折叠条的渲染窗口：最新 `size` 组，**但展开着的那组一定在窗口里**。
 * 新 turn 落地 = 组表变长，纯 `slice(-size)` 会把最旧那一行挤出去——若那行正展开着
 * 事件链画布，整块画布会随行一起卸载，看着就是「刷新出新事件后节点全没了」。
 * 命中时把窗口往前扩到那一组（保持时序，不把该组挪到顶部）。
 */
export function windowGroups(
  groups: readonly LifecycleGroup[],
  size: number,
  activeId: string,
): readonly LifecycleGroup[] {
  const tailStart = Math.max(0, groups.length - size);
  if (!activeId) return groups.slice(tailStart);
  const idx = groups.findIndex((g) => g.id === activeId);
  return idx >= 0 && idx < tailStart ? groups.slice(idx) : groups.slice(tailStart);
}
