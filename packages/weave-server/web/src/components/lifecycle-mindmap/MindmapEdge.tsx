import { BaseEdge, MarkerType, type Edge, type EdgeProps } from '@xyflow/react';
import type { LaidEdge } from './layout';

/** 折点序列 → 圆角折线 path（拐点用二次贝塞尔，圆角半径受邻段半长约束）。 */
function polylinePath(pts: { x: number; y: number }[], r = 14): string {
  let d = `M${pts[0]!.x} ${pts[0]!.y}`;
  for (let i = 1; i < pts.length - 1; i++) {
    const a = pts[i - 1]!;
    const p = pts[i]!;
    const b = pts[i + 1]!;
    const len = (u: { x: number; y: number }, v: { x: number; y: number }): number =>
      Math.hypot(v.x - u.x, v.y - u.y);
    const rr = Math.min(r, len(a, p) / 2, len(p, b) / 2);
    const enter = { x: p.x + (a.x - p.x) * (rr / len(a, p)), y: p.y + (a.y - p.y) * (rr / len(a, p)) };
    const exit = { x: p.x + (b.x - p.x) * (rr / len(p, b)), y: p.y + (b.y - p.y) * (rr / len(p, b)) };
    d += ` L${enter.x} ${enter.y} Q${p.x} ${p.y} ${exit.x} ${exit.y}`;
  }
  const last = pts[pts.length - 1]!;
  return `${d} L${last.x} ${last.y}`;
}

/** 自定义边：按 layout 给出的 waypoints 画折线（簇尾回环——内置 smoothstep
 *  的右→右折线会横穿成员列，手算绕行点才能成环）。 */
function WaypointEdge({
  id,
  sourceX,
  sourceY,
  targetX,
  targetY,
  markerEnd,
  style,
  data,
}: EdgeProps): React.ReactElement {
  const waypoints = (data?.waypoints as { x: number; y: number }[] | undefined) ?? [];
  const pts = [{ x: sourceX, y: sourceY }, ...waypoints, { x: targetX, y: targetY }];
  return (
    <BaseEdge
      id={id}
      path={polylinePath(pts)}
      markerEnd={markerEnd}
      style={style}
    />
  );
}

export const edgeTypes = { waypoint: WaypointEdge };

// 箭头 + 亮蓝加粗：显著表达调用方向。锚点四分：同列时序链底出顶入；
// 跨列层级右出左入；closure（组闭环）左出左入走外侧通道、实线成环；
// 簇/派发「子回父」环（clusterLoop 虚线 / ringLoop 实线）子端左出、
// waypoints 走列间空隙、父端右 78% 入点错开。静态描边（无流光）。
export function flowEdgesOf(edges: LaidEdge[]): Edge[] {
  return edges.map((e) => ({
    id: e.id,
    ...(e.waypoints ? { data: { waypoints: e.waypoints } } : {}),
    source: e.source,
    target: e.target,
    sourceHandle: e.closure || e.clusterLoop || e.ringLoop ? 'c' : e.vertical ? 'b' : 'r',
    targetHandle: e.closure ? 'l' : e.clusterLoop || e.ringLoop ? 'rt' : e.vertical ? 't' : 'l',
    type: e.waypoints ? 'waypoint' : 'smoothstep',
    markerEnd: { type: MarkerType.ArrowClosed, width: 16, height: 16 },
    style: e.dashed || e.clusterLoop
      ? {
          stroke: 'rgba(96,165,250,0.55)',
          strokeWidth: 1.5,
          strokeDasharray: '7 5',
        }
      : { stroke: 'rgba(96,165,250,0.8)', strokeWidth: 2 },
  }));
}
