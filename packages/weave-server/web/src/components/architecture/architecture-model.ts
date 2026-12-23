import type {
  ArchitectureCompositionNode,
  ArchitectureDependenciesResponse,
} from '@/lib/api';

export const ARCHITECTURE_TABS = ['overview', 'composition', 'map', 'workspaces', 'review'] as const;
export type ArchitectureTab = (typeof ARCHITECTURE_TABS)[number];

export function flattenComposition(
  root: ArchitectureCompositionNode | null,
  query = '',
): ArchitectureCompositionNode[] {
  if (!root) return [];
  const q = query.trim().toLowerCase();
  const out: ArchitectureCompositionNode[] = [];
  const walk = (node: ArchitectureCompositionNode) => {
    if (!q || node.name.toLowerCase().includes(q) || node.path.toLowerCase().includes(q) || node.id.toLowerCase().includes(q)) {
      out.push(node);
    }
    for (const child of node.children ?? []) walk(child);
  };
  walk(root);
  return out;
}

export interface ChartNode {
  name: string;
  value: number;
  id: string;
  path: string;
  kind: string;
  colorValue?: number;
  colorLabel?: string;
  itemStyle?: { color?: string };
  children?: ChartNode[];
}

const KNOWLEDGE_COLORS: Record<string, string> = {
  approved: '#22c55e',
  proposed: '#eab308',
  inferred: '#60a5fa',
  observed: '#60a5fa',
  deprecated: '#737373',
  unmodeled: '#525252',
};

export function toChartNodes(
  node: ArchitectureCompositionNode | null,
  colorMetric: string,
  filter = '',
): ChartNode[] {
  if (!node) return [];
  const q = filter.trim().toLowerCase();
  const convert = (n: ArchitectureCompositionNode): ChartNode => {
    const children = (n.children ?? [])
      .map(convert)
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q) || (c.children?.length ?? 0) > 0);
    let itemStyle: { color?: string } | undefined;
    if (colorMetric === 'knowledge' && n.kind !== 'project' && n.kind !== 'package' && n.kind !== 'directory') {
      itemStyle = { color: KNOWLEDGE_COLORS[n.colorLabel ?? 'unmodeled'] ?? '#525252' };
    } else if (colorMetric === 'complexity' && n.colorValue !== null) {
      const v = Math.min(1, n.colorValue / 2000);
      itemStyle = { color: `hsl(${Math.round(120 - v * 120)} 70% 45%)` };
    }
    return {
      name: n.name,
      value: q ? Math.max(1, n.value) : n.value,
      id: n.id,
      path: n.path,
      kind: n.kind,
      ...(n.colorValue !== null ? { colorValue: n.colorValue } : {}),
      ...(n.colorLabel ? { colorLabel: n.colorLabel } : {}),
      ...(itemStyle ? { itemStyle } : {}),
      ...(children.length > 0 ? { children } : {}),
    };
  };
  return convert(node).children ?? [convert(node)];
}

export function dependencyMatrixData(dep: ArchitectureDependenciesResponse, filter = '') {
  const q = filter.trim().toLowerCase();
  const nodeName = new Map(dep.nodes.map((n) => [n.id, n.name]));
  const nodes = dep.nodes.filter((n) => !q || n.name.toLowerCase().includes(q));
  const allowed = new Set(nodes.map((n) => n.id));
  const rows = nodes.map((n) => ({ id: n.id, name: n.name }));
  const cols = rows.filter((n) => allowed.has(n.id)).map((n) => ({ id: n.id, name: n.name }));
  const cells: Array<{ row: number; col: number; from: string; to: string; count: number; bidirectional: boolean }> = [];
  const rowIdx = new Map(rows.map((r, i) => [r.id, i]));
  const colIdx = new Map(cols.map((c, i) => [c.id, i]));
  for (const m of dep.matrix) {
    if (!allowed.has(m.from) || !allowed.has(m.to)) continue;
    const r = rowIdx.get(m.from);
    const c = colIdx.get(m.to);
    if (r === undefined || c === undefined) continue;
    cells.push({ row: r, col: c, from: nodeName.get(m.from) ?? m.from, to: nodeName.get(m.to) ?? m.to, count: m.count, bidirectional: m.bidirectional });
  }
  return { rows, cols, cells };
}

export function formatMetricValue(value: number | null | undefined): string {
  if (value === null || value === undefined || !Number.isFinite(value)) return 'N/A';
  return value.toLocaleString('en-US');
}

export function coveragePercent(
  coverage: Array<{ status: string; language: string }>,
): string | null {
  const ts = coverage.filter((c) => c.language === 'typescript' || c.language === 'javascript');
  if (ts.length === 0) return null;
  const available = ts.filter((c) => c.status === 'available' || c.status === 'degraded').length;
  return `${Math.round((available / ts.length) * 100)}%`;
}

export function compositionNodeIdToMap(id: string): string {
  if (id.startsWith('mod:')) return `module:${id.slice(4)}`;
  if (id.startsWith('pkg:')) return `unmapped:${id.slice(4)}`;
  return id;
}

export function mapNodeIdToComposition(id: string): string {
  if (id.startsWith('module:')) return `mod:${id.slice(7)}`;
  if (id.startsWith('unmapped:')) return `pkg:${id.slice(9)}`;
  return id;
}

export function formatEtaSeconds(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.max(1, Math.round(seconds));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}m ${String(rest).padStart(2, '0')}s`;
}
