import type { ChartNode } from '../architecture-model';

export interface TreemapCell {
  node: ChartNode;
  x: number;
  y: number;
  width: number;
  height: number;
  depth: number;
  headerHeight: number;
}

interface Weighted {
  node: ChartNode;
  area: number;
}

interface Box {
  x: number;
  y: number;
  width: number;
  height: number;
}

interface Positioned {
  node: ChartNode;
  x: number;
  y: number;
  width: number;
  height: number;
}

function worst(row: Weighted[], rowArea: number, side: number): number {
  if (row.length === 0 || rowArea <= 0 || side <= 0) return Infinity;
  let max = 0;
  let min = Infinity;
  for (const item of row) {
    if (item.area > max) max = item.area;
    if (item.area < min) min = item.area;
  }
  const side2 = side * side;
  const area2 = rowArea * rowArea;
  return Math.max((side2 * max) / area2, area2 / (side2 * min));
}

function placeNodes(items: ChartNode[], box: Box): Positioned[] {
  if (items.length === 0 || box.width <= 0 || box.height <= 0) return [];
  const values = items.map((node) => ({
    node,
    value: Number.isFinite(node.value) ? Math.max(0, node.value) : 0,
  }));
  let total = values.reduce((sum, item) => sum + item.value, 0);
  if (total <= 0) {
    total = values.length;
    for (const item of values) item.value = 1;
  }
  const weighted: Weighted[] = values
    .map((item) => ({ node: item.node, area: (item.value / total) * box.width * box.height }))
    .sort((a, b) => b.area - a.area || a.node.name.localeCompare(b.node.name));

  const out: Positioned[] = [];
  let x = box.x;
  let y = box.y;
  let width = box.width;
  let height = box.height;
  let index = 0;
  while (index < weighted.length) {
    const side = Math.min(width, height);
    const row: Weighted[] = [];
    let rowArea = 0;
    let next = index;
    while (next < weighted.length) {
      const candidate = weighted[next]!;
      const nextArea = rowArea + candidate.area;
      const currentWorst = row.length > 0 ? worst(row, rowArea, side) : Infinity;
      const candidateWorst = worst([...row, candidate], nextArea, side);
      if (row.length === 0 || candidateWorst <= currentWorst) {
        row.push(candidate);
        rowArea = nextArea;
        next += 1;
      } else {
        break;
      }
    }
    if (width >= height) {
      const columnWidth = height > 0 ? rowArea / height : 0;
      let cursorY = y;
      for (const item of row) {
        const itemHeight = columnWidth > 0 ? item.area / columnWidth : 0;
        out.push({ node: item.node, x, y: cursorY, width: columnWidth, height: itemHeight });
        cursorY += itemHeight;
      }
      x += columnWidth;
      width -= columnWidth;
    } else {
      const rowHeight = width > 0 ? rowArea / width : 0;
      let cursorX = x;
      for (const item of row) {
        const itemWidth = rowHeight > 0 ? item.area / rowHeight : 0;
        out.push({ node: item.node, x: cursorX, y, width: itemWidth, height: rowHeight });
        cursorX += itemWidth;
      }
      y += rowHeight;
      height -= rowHeight;
    }
    index = next;
  }
  return out;
}

function layoutNodes(items: ChartNode[], box: Box, depth: number, cells: TreemapCell[]): void {
  for (const positioned of placeNodes(items, box)) {
    const children = positioned.node.children ?? [];
    const hasChildren = children.length > 0;
    const headerHeight = hasChildren ? Math.min(depth === 0 ? 24 : 18, positioned.height * 0.4) : 0;
    cells.push({
      node: positioned.node,
      x: positioned.x,
      y: positioned.y,
      width: positioned.width,
      height: positioned.height,
      depth,
      headerHeight,
    });
    if (hasChildren && positioned.height > headerHeight + 1) {
      layoutNodes(
        children,
        {
          x: positioned.x,
          y: positioned.y + headerHeight,
          width: positioned.width,
          height: positioned.height - headerHeight,
        },
        depth + 1,
        cells,
      );
    }
  }
}

export function layoutTreemap(nodes: ChartNode[], width: number, height: number): TreemapCell[] {
  const cells: TreemapCell[] = [];
  layoutNodes(nodes, { x: 0, y: 0, width, height }, 0, cells);
  return cells;
}
