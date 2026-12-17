/** 在野角色锚位（纯函数，可单测）：世界地图（54×32）草地上第 i 个角色的
 *  1×2 sprite 左上角——路南草带一排横列（x=22 起、间隔 4：避开项目房连排
 *  cols 2-20 / 宅基地 / 灵田 (11-14,18-21) 与湖 cols 25+）；出界 = null
 *  （调用方截断，不摆）。 */
export function wandererSpot(i: number): { x: number; y: number } | null {
  if (!Number.isInteger(i) || i < 0) return null;
  const x = 22 + i * 4;
  const y = 12;
  if (x + 1 > 54) return null;
  return { x, y };
}
