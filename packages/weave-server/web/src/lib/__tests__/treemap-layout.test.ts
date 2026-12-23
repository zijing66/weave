import { describe, expect, it } from 'vitest';
import { layoutTreemap } from '@/components/architecture/composition/treemap-layout';
import type { ChartNode } from '@/components/architecture/architecture-model';

function node(id: string, name: string, value: number, children?: ChartNode[]): ChartNode {
  return {
    id,
    name,
    value,
    path: name,
    kind: children?.length ? 'directory' : 'file',
    itemStyle: { color: children?.length ? '#4e79a7' : '#525252' },
    ...(children ? { children } : {}),
  };
}

describe('treemap layout', () => {
  it('lays out nested cells within bounds with distinct depth colors', () => {
    const data = [
      node('a', 'a', 6, [node('a/x', 'x', 4), node('a/y', 'y', 2)]),
      node('b', 'b', 4),
    ];
    const cells = layoutTreemap(data, 200, 100);
    expect(cells.map((c) => c.node.id)).toEqual(['a', 'a/x', 'a/y', 'b']);
    expect(cells[0]!.node.itemStyle?.color).toBe('#4e79a7');
    expect(cells[0]!.headerHeight).toBeGreaterThan(0);
    for (const cell of cells) {
      expect(cell.x).toBeGreaterThanOrEqual(0);
      expect(cell.y).toBeGreaterThanOrEqual(0);
      expect(cell.x + cell.width).toBeLessThanOrEqual(200.01);
      expect(cell.y + cell.height).toBeLessThanOrEqual(100.01);
      expect(cell.width).toBeGreaterThan(0);
      expect(cell.height).toBeGreaterThan(0);
    }
    const parent = cells[0]!;
    for (const child of cells.slice(1, 3)) {
      expect(child.x).toBeGreaterThanOrEqual(parent.x - 0.01);
      expect(child.y).toBeGreaterThanOrEqual(parent.y + parent.headerHeight - 0.01);
      expect(child.x + child.width).toBeLessThanOrEqual(parent.x + parent.width + 0.01);
      expect(child.y + child.height).toBeLessThanOrEqual(parent.y + parent.height + 0.01);
    }
  });

  it('handles zero values without dropping nodes', () => {
    const cells = layoutTreemap([node('a', 'a', 0), node('b', 'b', 0)], 100, 50);
    expect(cells).toHaveLength(2);
    expect(cells.every((c) => c.width > 0 && c.height > 0)).toBe(true);
  });
});
