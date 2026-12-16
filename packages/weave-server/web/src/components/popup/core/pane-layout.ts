/**
 * 终端/弹窗分屏布局（纯函数，可单测）：叶子 = pane，内节点 = split（row/col）。
 * 每个浏览器窗口最多 capacity 个 pane；布局渲染成扁平绝对定位，所有 pane 以稳定
 * key 渲染在同一父层，拖拽/重排只改坐标，绝不 unmount xterm。
 */

export const MAX_PANES = 6;
export const MIN_WEIGHT = 0.08;

export interface GridShape {
  cols: number;
  rows: number;
}

export const DEFAULT_GRID_SHAPE: GridShape = { cols: 2, rows: 3 };

export type SplitDir = 'row' | 'col';

export type LayoutNode =
  | { kind: 'pane'; paneId: string }
  | { kind: 'split'; dir: SplitDir; children: LayoutNode[]; weights: number[] };

export type DropSide = 'left' | 'right' | 'top' | 'bottom' | 'center';

export function paneIdsOf(node: LayoutNode): string[] {
  if (node.kind === 'pane') return [node.paneId];
  return node.children.flatMap(paneIdsOf);
}

export function paneCount(node: LayoutNode): number {
  return paneIdsOf(node).length;
}

function replacePane(node: LayoutNode, from: string, to: string): LayoutNode {
  if (node.kind === 'pane') return node.paneId === from ? { kind: 'pane', paneId: to } : node;
  return { ...node, children: node.children.map((c) => replacePane(c, from, to)) };
}

export function removePane(node: LayoutNode, paneId: string): LayoutNode | null {
  if (node.kind === 'pane') return node.paneId === paneId ? null : node;
  const kept: { child: LayoutNode; weight: number }[] = [];
  node.children.forEach((child, i) => {
    const pruned = removePane(child, paneId);
    if (pruned) kept.push({ child: pruned, weight: node.weights[i] ?? 1 });
  });
  if (kept.length === 0) return null;
  if (kept.length === 1) return kept[0]!.child;
  return { kind: 'split', dir: node.dir, children: kept.map((k) => k.child), weights: normalize(kept.map((k) => k.weight)) };
}

export function placePane(
  node: LayoutNode,
  targetPaneId: string,
  dragPaneId: string | null,
  side: DropSide,
  newPaneId?: string,
  maxPanes: number = MAX_PANES,
): LayoutNode | null {
  if (side === 'center' && dragPaneId) {
    if (!paneIdsOf(node).includes(targetPaneId) || !paneIdsOf(node).includes(dragPaneId)) return null;
    return swapPanes(node, targetPaneId, dragPaneId);
  }
  if (!paneIdsOf(node).includes(targetPaneId)) return null;
  if (dragPaneId == null && paneCount(node) >= maxPanes) return null;
  const base = dragPaneId != null ? removePane(node, dragPaneId) : node;
  if (base == null) return null;
  if (dragPaneId != null && paneIdsOf(base).includes(targetPaneId) === false) return null;
  return insertBeside(base, targetPaneId, dragPaneId ?? newPaneId ?? `pane-${nextSeq()}`, side);
}

function swapPanes(node: LayoutNode, a: string, b: string): LayoutNode {
  const withA = replacePane(node, a, '\0a');
  const withB = replacePane(withA, b, a);
  return replacePane(withB, '\0a', b);
}

function insertBeside(node: LayoutNode, targetPaneId: string, newPaneId: string, side: DropSide): LayoutNode | null {
  const horizontal = side === 'left' || side === 'right';
  const after = side === 'right' || side === 'bottom';
  if (node.kind === 'pane') {
    if (node.paneId !== targetPaneId) return node;
    return {
      kind: 'split',
      dir: horizontal ? 'row' : 'col',
      children: after ? [node, { kind: 'pane', paneId: newPaneId }] : [{ kind: 'pane', paneId: newPaneId }, node],
      weights: [0.5, 0.5],
    };
  }
  const hit = node.children.findIndex((c) => paneIdsOf(c).includes(targetPaneId));
  if (hit < 0) return null;
  const sameDir = (node.dir === 'row') === horizontal;
  if (sameDir) {
    const targetIsEdgeLeaf =
      isEdgeLeaf(node.children[hit]!, after) && node.children[hit]!.kind === 'pane';
    if (targetIsEdgeLeaf) {
      const children = [...node.children];
      const weights = [...node.weights];
      children.splice(after ? hit + 1 : hit, 0, { kind: 'pane', paneId: newPaneId });
      weights.splice(after ? hit + 1 : hit, 0, MIN_WEIGHT);
      return { ...node, children, weights: normalize(weights) };
    }
  }
  const children = [...node.children];
  const drilled = insertBeside(children[hit]!, targetPaneId, newPaneId, side);
  if (drilled == null) return null;
  children[hit] = drilled;
  return { ...node, children };
}

function isEdgeLeaf(node: LayoutNode, after: boolean): boolean {
  if (node.kind === 'pane') return true;
  return isEdgeLeaf(after ? node.children[node.children.length - 1]! : node.children[0]!, after);
}

let seq = 0;
function nextSeq(): number {
  return ++seq;
}

export function normalizeWeights(weights: number[]): number[] {
  return normalize(weights);
}

interface GridRow {
  ids: string[];
  weights: number[];
  total: number;
}

function gridRowsOf(node: LayoutNode, cols: number): GridRow[] | null {
  if (node.kind === 'pane') return [{ ids: [node.paneId], weights: [1], total: 1 }];
  if (node.dir === 'row') {
    if (node.children.some((c) => c.kind !== 'pane')) return null;
    const rows: GridRow[] = [];
    for (let i = 0; i < node.children.length; i += cols) {
      const ids: string[] = [];
      const weights: number[] = [];
      for (let k = 0; k < cols && i + k < node.children.length; k++) {
        ids.push((node.children[i + k] as { paneId: string }).paneId);
        weights.push(node.weights[i + k] ?? 1);
      }
      rows.push({ ids, weights, total: weights.reduce((a, b) => a + b, 0) });
    }
    return rows;
  }
  if (node.dir !== 'col') return null;
  const rows: GridRow[] = [];
  for (let i = 0; i < node.children.length; i++) {
    const c = node.children[i]!;
    const total = node.weights[i] ?? 1;
    if (c.kind === 'pane') {
      rows.push({ ids: [c.paneId], weights: [1], total });
    } else if (c.dir === 'row' && c.children.length <= cols && c.children.every((g) => g.kind === 'pane')) {
      rows.push({
        ids: c.children.map((g) => (g as { paneId: string }).paneId),
        weights: c.weights,
        total,
      });
    } else return null;
  }
  return rows;
}

export function gridFill(
  node: LayoutNode | null,
  newPaneId: string,
  shape: GridShape = DEFAULT_GRID_SHAPE,
): LayoutNode | null {
  if (!node) return { kind: 'pane', paneId: newPaneId };
  const cols = Math.max(1, shape.cols);
  const rows = gridRowsOf(node, cols);
  if (!rows) return null;
  const half = rows.find((r) => r.ids.length < cols);
  if (half) {
    half.ids.push(newPaneId);
    half.weights = half.ids.length === 2 ? [0.5, 0.5] : normalize([...half.weights, 1]);
  } else {
    rows.push({ ids: [newPaneId], weights: [1], total: 1 });
  }
  const nodes: LayoutNode[] = rows.map((r) =>
    r.ids.length > 1
      ? {
          kind: 'split',
          dir: 'row',
          children: r.ids.map((id) => ({ kind: 'pane', paneId: id })),
          weights: r.weights,
        }
      : { kind: 'pane', paneId: r.ids[0]! },
  );
  const colWeights = rows.map((r) => r.total);
  return nodes.length === 1
    ? nodes[0]!
    : { kind: 'split', dir: 'col', children: nodes, weights: normalize(colWeights) };
}

export function appendPane(
  layout: LayoutNode | null,
  paneId: string,
  shape: GridShape,
  maxPanes: number,
): LayoutNode | null {
  const filled = gridFill(layout, paneId, shape);
  if (filled) return filled;
  if (!layout) return { kind: 'pane', paneId };
  return placePane(layout, paneIdsOf(layout).at(-1)!, null, shape.cols <= 1 ? 'bottom' : 'right', paneId, maxPanes);
}

export function pruneOrphans(layout: LayoutNode | null, validIds: ReadonlySet<string>): LayoutNode | null {
  let node = layout;
  while (node) {
    const orphans = paneIdsOf(node).filter((id) => !validIds.has(id));
    if (orphans.length === 0) break;
    node = removePane(node, orphans[0]!);
  }
  return node;
}

function normalize(values: number[]): number[] {
  const total = values.reduce((a, b) => a + b, 0);
  if (total <= 0) return values.map(() => 1 / values.length);
  return values.map((v) => v / total);
}

export function adjustWeights(node: LayoutNode, path: number[], index: number, delta: number): LayoutNode {
  if (node.kind === 'pane') return node;
  if (path.length === 0) {
    const weights = [...node.weights];
    const lo = MIN_WEIGHT;
    const a = weights[index] ?? 0.5;
    const b = weights[index + 1] ?? 0.5;
    const d = Math.max(Math.min(delta, b - lo), lo - a);
    weights[index] = a + d;
    weights[index + 1] = b - d;
    return { ...node, weights };
  }
  const [head, ...rest] = path;
  const children = [...node.children];
  children[head] = adjustWeights(children[head]!, rest, index, delta);
  return { ...node, children };
}

export interface PaneRect {
  paneId: string;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface SepRect {
  key: string;
  path: number[];
  index: number;
  dir: SplitDir;
  bx: number;
  by: number;
  x: number;
  y: number;
  w: number;
  h: number;
}

export interface LayoutGeometry {
  panes: PaneRect[];
  seps: SepRect[];
}

export function layoutGeometry(node: LayoutNode, keyPrefix = 's'): LayoutGeometry {
  return walk(node, 0, 0, 1, 1, keyPrefix);
}

function walk(node: LayoutNode, x: number, y: number, w: number, h: number, key: string): LayoutGeometry {
  if (node.kind === 'pane') return { panes: [{ paneId: node.paneId, x, y, w, h }], seps: [] };
  const weights = node.weights.length === node.children.length ? normalizeWeights(node.weights) : node.children.map(() => 1 / node.children.length);
  const panes: PaneRect[] = [];
  const seps: SepRect[] = [];
  let cursor = 0;
  node.children.forEach((child, i) => {
    const span = weights[i]!;
    const childKey = `${key}/${i}`;
    if (node.dir === 'row') {
      const cx = x + cursor * w;
      const cw = span * w;
      const g = walk(child, cx, y, cw, h, childKey);
      panes.push(...g.panes);
      seps.push(...g.seps);
      if (i > 0) {
        seps.push({ key: `${key}:${i - 1}`, path: pathOf(key), index: i - 1, dir: 'row', bx: cx, by: y, x: cx, y, w: 0, h });
      }
    } else {
      const cy = y + cursor * h;
      const ch = span * h;
      const g = walk(child, x, cy, w, ch, childKey);
      panes.push(...g.panes);
      seps.push(...g.seps);
      if (i > 0) {
        seps.push({ key: `${key}:${i - 1}`, path: pathOf(key), index: i - 1, dir: 'col', bx: x, by: cy, x, y: cy, w, h: 0 });
      }
    }
    cursor += span;
  });
  return { panes, seps };
}

function pathOf(key: string): number[] {
  return key.split('/').slice(1).map(Number);
}

export const PANE_LAYOUT_SCHEMA = 1;

export function encodeLayout(node: LayoutNode): string {
  return JSON.stringify({ v: PANE_LAYOUT_SCHEMA, node });
}

export function decodeLayout(raw: string | null): LayoutNode | null {
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { v?: number; node?: LayoutNode };
    if (parsed.v !== PANE_LAYOUT_SCHEMA || !parsed.node) return null;
    return validNode(parsed.node) ? parsed.node : null;
  } catch {
    return null;
  }
}

function validNode(node: unknown): node is LayoutNode {
  if (typeof node !== 'object' || node === null) return false;
  const n = node as Record<string, unknown>;
  if (n.kind === 'pane') return typeof n.paneId === 'string';
  if (n.kind !== 'split') return false;
  if (n.dir !== 'row' && n.dir !== 'col') return false;
  if (!Array.isArray(n.children) || n.children.length < 2) return false;
  return n.children.every(validNode);
}

export interface ScreenBounds {
  x: number;
  y: number;
  w: number;
  h: number;
}

export function contentBounds(win: Pick<Window, 'screenX' | 'screenY' | 'outerWidth' | 'outerHeight' | 'innerWidth' | 'innerHeight'> = window): ScreenBounds {
  const x = win.screenX + Math.max(0, (win.outerWidth - win.innerWidth) / 2);
  const y = win.screenY + (win.outerHeight - win.innerHeight);
  return { x, y, w: win.innerWidth, h: win.innerHeight };
}

export function clientOfScreen(
  screenX: number,
  screenY: number,
  win: Pick<Window, 'screenX' | 'screenY' | 'outerWidth' | 'outerHeight' | 'innerWidth' | 'innerHeight'> = window,
): { x: number; y: number } {
  const b = contentBounds(win);
  return { x: screenX - b.x, y: screenY - b.y };
}

export function hitTestPane(
  geo: LayoutGeometry,
  box: { left: number; top: number; width: number; height: number },
  clientX: number,
  clientY: number,
): { target: string; side: DropSide } | null {
  if (box.width <= 0 || box.height <= 0) return null;
  const x = (clientX - box.left) / box.width;
  const y = (clientY - box.top) / box.height;
  let target: PaneRect | null = null;
  for (const rect of geo.panes) {
    if (x >= rect.x && x <= rect.x + rect.w && y >= rect.y && y <= rect.y + rect.h) {
      target = rect;
      break;
    }
  }
  if (!target) return null;
  const dx = (x - target.x) / target.w - 0.5;
  const dy = (y - target.y) / target.h - 0.5;
  if (Math.abs(dx) < 0.18 && Math.abs(dy) < 0.18) return { target: target.paneId, side: 'center' };
  if (Math.abs(dx) > Math.abs(dy)) return { target: target.paneId, side: dx > 0 ? 'right' : 'left' };
  return { target: target.paneId, side: dy > 0 ? 'bottom' : 'top' };
}
