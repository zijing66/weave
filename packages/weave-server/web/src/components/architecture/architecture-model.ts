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

const CONTAINER_LEVEL_COLORS = [
  '#4e79a7',
  '#f28e2b',
  '#59a14f',
  '#b07aa1',
  '#76b7b2',
  '#e15759',
  '#edc948',
  '#ff9da7',
];
const DEFAULT_LEAF_COLOR = '#475569';

function chartNodeColor(
  n: ArchitectureCompositionNode,
  hasChildren: boolean,
  colorMetric: string,
  depth: number,
): string {
  if (n.kind === 'project') return '#2563eb';
  if (hasChildren) {
    const level = Math.max(0, depth - 1);
    return CONTAINER_LEVEL_COLORS[Math.min(level, CONTAINER_LEVEL_COLORS.length - 1)]!;
  }
  if (colorMetric === 'knowledge') {
    return KNOWLEDGE_COLORS[n.colorLabel ?? 'unmodeled'] ?? DEFAULT_LEAF_COLOR;
  }
  if (colorMetric === 'complexity' && n.colorValue !== null) {
    const v = Math.min(1, n.colorValue / 2000);
    return `hsl(${Math.round(120 - v * 120)} 70% 45%)`;
  }
  return DEFAULT_LEAF_COLOR;
}

export function toChartNodes(
  node: ArchitectureCompositionNode | null,
  colorMetric: string,
  filter = '',
): ChartNode[] {
  if (!node) return [];
  const q = filter.trim().toLowerCase();
  const convert = (n: ArchitectureCompositionNode, depth: number): ChartNode => {
    const children = (n.children ?? [])
      .map((child) => convert(child, depth + 1))
      .filter((c) => !q || c.name.toLowerCase().includes(q) || c.path.toLowerCase().includes(q) || (c.children?.length ?? 0) > 0);
    return {
      name: n.name,
      value: q ? Math.max(1, n.value) : n.value,
      id: n.id,
      path: n.path,
      kind: n.kind,
      ...(n.colorValue !== null ? { colorValue: n.colorValue } : {}),
      ...(n.colorLabel ? { colorLabel: n.colorLabel } : {}),
      itemStyle: { color: chartNodeColor(n, children.length > 0, colorMetric, depth) },
      ...(children.length > 0 ? { children } : {}),
    };
  };
  const converted = convert(node, 0);
  if (converted.children) return [converted];
  if (q) {
    const hay = [converted.name, converted.path, converted.id].map((value) => value.toLowerCase());
    if (!hay.some((value) => value.includes(q))) return [];
  }
  return [converted];
}

export function compositionNodePath(
  root: ArchitectureCompositionNode | null,
  id: string,
): ArchitectureCompositionNode[] {
  if (!root) return [];
  const walk = (node: ArchitectureCompositionNode, trail: ArchitectureCompositionNode[]): ArchitectureCompositionNode[] | null => {
    const next = [...trail, node];
    if (node.id === id) return next;
    for (const child of node.children ?? []) {
      const found = walk(child, next);
      if (found) return found;
    }
    return null;
  };
  return walk(root, []) ?? [];
}

export function dependencyMatrixData(
  dep: ArchitectureDependenciesResponse,
  filter = '',
  opts: { maxNodes?: number; otherLabel?: string; rootGroupLabel?: string } = {},
) {
  const q = filter.trim().toLowerCase();
  const nameOf = (n: { name: string; path?: string }): string =>
    opts.rootGroupLabel && (n.name === '(root)' || n.path === '(root)') ? opts.rootGroupLabel : n.name;
  const nodeName = new Map(dep.nodes.map((n) => [n.id, nameOf(n)]));
  const matched = dep.nodes.filter((n) => !q || nameOf(n).toLowerCase().includes(q));
  const maxNodes = opts.maxNodes && opts.maxNodes > 0 ? opts.maxNodes : 0;
  let selected = matched;
  let groupedIds = new Set<string>();
  const otherId = '__other__';
  const otherLabel = opts.otherLabel ?? 'Other';
  if (maxNodes > 0 && matched.length > maxNodes) {
    const degree = new Map<string, number>();
    for (const m of dep.matrix) {
      degree.set(m.from, (degree.get(m.from) ?? 0) + m.count);
      degree.set(m.to, (degree.get(m.to) ?? 0) + m.count);
    }
    const sorted = [...matched].sort(
      (a, b) =>
        (degree.get(b.id) ?? 0) - (degree.get(a.id) ?? 0) ||
        nameOf(a).localeCompare(nameOf(b)),
    );
    selected = sorted.slice(0, maxNodes);
    groupedIds = new Set(sorted.slice(maxNodes).map((n) => n.id));
  }
  const allowed = new Set(selected.map((n) => n.id));
  const rows = selected.map((n) => ({ id: n.id, name: nameOf(n) }));
  const cols = selected.map((n) => ({ id: n.id, name: nameOf(n) }));
  if (groupedIds.size > 0) {
    rows.push({ id: otherId, name: otherLabel });
    cols.push({ id: otherId, name: otherLabel });
  }
  const aggregate = new Map<string, { row: number; col: number; from: string; to: string; count: number; bidirectional: boolean }>();
  const rowIdx = new Map(rows.map((r, i) => [r.id, i]));
  const colIdx = new Map(cols.map((c, i) => [c.id, i]));
  for (const m of dep.matrix) {
    const fromAllowed = allowed.has(m.from);
    const toAllowed = allowed.has(m.to);
    if (!fromAllowed && !groupedIds.has(m.from)) continue;
    if (!toAllowed && !groupedIds.has(m.to)) continue;
    const fromId = fromAllowed ? m.from : otherId;
    const toId = toAllowed ? m.to : otherId;
    const r = rowIdx.get(fromId);
    const c = colIdx.get(toId);
    if (r === undefined || c === undefined) continue;
    const key = `${r}:${c}`;
    const from = nodeName.get(m.from) ?? m.from;
    const to = nodeName.get(m.to) ?? m.to;
    const existing = aggregate.get(key);
    if (existing) {
      existing.count += m.count;
      existing.bidirectional = existing.bidirectional || m.bidirectional;
    } else {
      aggregate.set(key, { row: r, col: c, from, to, count: m.count, bidirectional: m.bidirectional });
    }
  }
  return { rows, cols, cells: [...aggregate.values()], groupedCount: groupedIds.size };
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

export interface RuntimeEvidencePromptItem {
  id: string;
  subjectRef: string;
  predicate: string;
  objectRef?: string | null;
  location?: string | null;
  confidence?: number | null;
  rationale?: string | null;
  createdBy?: string | null;
  createdAt?: string | null;
}

export function buildRuntimeEvidencePrompt(input: {
  projectId: number;
  filter: string;
  pending: RuntimeEvidencePromptItem[];
  active: RuntimeEvidencePromptItem[];
}): string {
  const lines: string[] = [
    '# Weave 架构运行时证据协作',
    `项目 ID: ${input.projectId}`,
    `筛选条件: ${input.filter.trim() || '无'}`,
    '',
    '同一项目内跨会话身份可信；以下操作全部通过项目作用域（项目 .weave/token）的 `weave-architecture` MCP 或 REST 完成。',
    '',
    '## 待审提案',
  ];
  if (input.pending.length === 0) lines.push('- （无）');
  for (const item of input.pending) {
    const bits = [
      `subject=${item.subjectRef}`,
      `predicate=${item.predicate}`,
      ...(item.objectRef ? [`object=${item.objectRef}`] : []),
      ...(item.location ? [`location=${item.location}`] : []),
      ...(item.confidence != null ? [`confidence=${item.confidence}`] : []),
      ...(item.rationale ? [`rationale=${item.rationale}`] : []),
      `proposalId=${item.id}`,
    ];
    lines.push(`- ${bits.join(' | ')}`);
  }
  lines.push('', '## 已生效运行时证据');
  if (input.active.length === 0) lines.push('- （无）');
  for (const item of input.active) {
    const bits = [
      `subject=${item.subjectRef}`,
      `predicate=${item.predicate}`,
      ...(item.objectRef ? [`object=${item.objectRef}`] : []),
      ...(item.location ? [`location=${item.location}`] : []),
      ...(item.confidence != null ? [`confidence=${item.confidence}`] : []),
      `evidenceId=${item.id}`,
    ];
    lines.push(`- ${bits.join(' | ')}`);
  }
  lines.push(
    '',
    '## 请执行',
    '1. 核对上述事实与当前代码/运行行为是否一致。',
    '2. 对尚未记录且得到我确认的运行时事实，调用 `architecture_runtime_evidence_propose` 提交提案。',
    '3. 对确认的待审提案调用 `architecture_runtime_evidence_decide`（approve/reject）完成闭环，并回报生效的 evidenceId。',
    '4. 不确定或超出以上范围时先向我确认，不要编造。',
  );
  return lines.join('\n');
}

export function formatEtaSeconds(seconds: number | null | undefined): string | null {
  if (seconds === null || seconds === undefined || !Number.isFinite(seconds) || seconds <= 0) return null;
  const total = Math.max(1, Math.round(seconds));
  if (total < 60) return `${total}s`;
  const minutes = Math.floor(total / 60);
  const rest = total % 60;
  return `${minutes}m ${String(rest).padStart(2, '0')}s`;
}
