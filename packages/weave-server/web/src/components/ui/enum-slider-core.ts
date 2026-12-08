/**
 * 离散档位 slider 的纯逻辑（web 侧没有 jsdom/RTL，组件不测、逻辑抽出来——
 * 先例：feedback-core）。
 */

/**
 * 拖动/键盘改档后的提交裁决：`next` 是 slider 的目标索引。**值没变不提交**
 * （拖回原位松手不该给宿主打命令）；越界钳回词表内。返回要提交的档位，null =
 * 不提交。
 */
export function commitOf(levels: readonly string[], value: string | null, next: number): string | null {
  if (levels.length === 0) return null;
  const clamped = Math.min(levels.length - 1, Math.max(0, next));
  const level = levels[clamped]!;
  return level === value ? null : level;
}

/** 当前选中索引（value 不在词表内 = 没有选中态，滑块停第一档）。 */
export function indexOf(levels: readonly string[], value: string | null): number {
  return Math.max(0, levels.indexOf(value ?? ''));
}

/**
 * 置灰档掩码：`available` 为空 = 全可用（旧口径不置灰）；词表外的档一律不可用。
 * 返回与 `levels` 等长的布尔数组。
 */
export function disabledMask(levels: readonly string[], available: readonly string[] | undefined): boolean[] {
  if (!available || available.length === 0) return levels.map(() => false);
  return levels.map((l) => !available.includes(l));
}

/**
 * 目标索引落在置灰档时的钳回：**就近取可用档**（距离同分取低档——档位梯子上
 * 保守方向），宿主语义同源（agy 的 nearestEffortModel）。无可用的可用档 = null。
 */
export function nearestEnabled(mask: boolean[], next: number): number | null {
  const enabled = mask.map((d, i) => (d ? -1 : i)).filter((i) => i >= 0);
  if (enabled.length === 0) return null;
  let best = enabled[0]!;
  for (const i of enabled) {
    if (Math.abs(i - next) < Math.abs(best - next)) best = i;
  }
  return best;
}

/**
 * 刻度文字的可见性：**只显示当前档相邻的两档**（i ∈ [shown-1, shown+1]）——
 * 五个档名一字排开放不进控制行，挤在一起反而读不清；远档只留刻度点。
 */
export function labelVisible(shown: number, i: number): boolean {
  return Math.abs(i - shown) <= 1;
}
