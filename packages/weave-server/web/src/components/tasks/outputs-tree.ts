import { File, FileSpreadsheet, FileText, FileType, Presentation } from 'lucide-react';
import type { SessionArtifact } from '@/lib/api';
import { COARSE_RANGE_KEYS, type CoarseRangeKey } from './time-range';

const COLLAPSED_STORAGE_PREFIX = 'weave:outputs-tree:v2:';
const VIEW_STORAGE_PREFIX = 'weave:outputs-view:v1:';

export type OutputsSortMode = 'default' | 'asc' | 'desc';

export interface OutputsViewState {
  search: string;
  extFilter: string | null;
  range: CoarseRangeKey;
  timeSort: OutputsSortMode;
  historyOpen: boolean;
}

export function parseOutputsViewState(raw: string | null): Partial<OutputsViewState> | null {
  if (raw === null) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const obj = parsed as Record<string, unknown>;
  const out: Partial<OutputsViewState> = {};
  if (typeof obj.search === 'string') out.search = obj.search;
  if (obj.extFilter === null || typeof obj.extFilter === 'string') out.extFilter = obj.extFilter;
  if (typeof obj.range === 'string' && (COARSE_RANGE_KEYS as readonly string[]).includes(obj.range)) {
    out.range = obj.range as CoarseRangeKey;
  }
  if (obj.timeSort === 'default' || obj.timeSort === 'asc' || obj.timeSort === 'desc') out.timeSort = obj.timeSort;
  if (typeof obj.historyOpen === 'boolean') out.historyOpen = obj.historyOpen;
  return Object.keys(out).length > 0 ? out : null;
}

export function loadOutputsViewState(sessionId: string): Partial<OutputsViewState> | null {
  try {
    return parseOutputsViewState(sessionStorage.getItem(`${VIEW_STORAGE_PREFIX}${sessionId}`));
  } catch {
    return null;
  }
}

export function saveOutputsViewState(sessionId: string, state: OutputsViewState): void {
  try {
    sessionStorage.setItem(`${VIEW_STORAGE_PREFIX}${sessionId}`, JSON.stringify(state));
  } catch {
    // 隐私模式写不进去：本次窗口内存态照常生效
  }
}

export function sizeText(bytes: number | null): string {
  if (bytes == null) return '';
  if (bytes < 1024) return `${bytes} B`;
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`;
  return `${(bytes / 1024 / 1024).toFixed(1)} MB`;
}

export function compactStamp(iso: string): string {
  const d = new Date(iso);
  if (Number.isNaN(d.getTime())) return '';
  const hm = `${String(d.getHours()).padStart(2, '0')}:${String(d.getMinutes()).padStart(2, '0')}`;
  const now = new Date();
  return d.toDateString() === now.toDateString()
    ? hm
    : `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')} ${hm}`;
}

export function isMarkdown(ext: string): boolean {
  return ext === 'md' || ext === 'markdown';
}

export function formatIconOf(ext: string): { Icon: typeof FileText; className: string; badgeClassName: string } {
  const normalized = ext.toLowerCase();
  if (normalized === 'md' || normalized === 'markdown')
    return { Icon: FileText, className: 'text-sky-300', badgeClassName: 'bg-sky-500/15 text-sky-300' };
  if (normalized === 'pdf') return { Icon: FileType, className: 'text-rose-300', badgeClassName: 'bg-rose-500/15 text-rose-300' };
  if (normalized === 'docx' || normalized === 'doc')
    return { Icon: FileText, className: 'text-blue-300', badgeClassName: 'bg-blue-500/15 text-blue-300' };
  if (normalized === 'xlsx' || normalized === 'xls' || normalized === 'csv')
    return { Icon: FileSpreadsheet, className: 'text-emerald-300', badgeClassName: 'bg-emerald-500/15 text-emerald-300' };
  if (normalized === 'pptx' || normalized === 'ppt')
    return { Icon: Presentation, className: 'text-orange-300', badgeClassName: 'bg-orange-500/15 text-orange-300' };
  return { Icon: File, className: 'text-neutral-400', badgeClassName: 'bg-edge/[0.08] text-neutral-400' };
}

export interface DirNode {
  name: string;
  key: string;
  dirs: Map<string, DirNode>;
  files: SessionArtifact[];
  count: number;
  latest: string;
}

export function mtimeOf(artifact: SessionArtifact): string {
  return artifact.mtime ?? artifact.lastSeenAt;
}

export function buildArtifactForest(items: SessionArtifact[]): DirNode[] {
  if (items.length === 0) return [];
  const roots = new Map<string, DirNode>();
  const make = (name: string, key: string): DirNode => ({
    name,
    key,
    dirs: new Map(),
    files: [],
    count: 0,
    latest: '',
  });
  const childOf = (map: Map<string, DirNode>, parentKey: string, seg: string): DirNode => {
    let child = map.get(seg);
    if (!child) {
      const key = !parentKey ? seg : parentKey === '/' ? `/${seg}` : `${parentKey}/${seg}`;
      child = make(seg, key);
      map.set(seg, child);
    }
    return child;
  };
  for (const item of items) {
    const raw = item.path.replace(/\\/g, '/');
    const segs = raw.split('/').filter(Boolean);
    const dirSegs = raw.startsWith('/') ? ['/', ...segs.slice(0, -1)] : segs.slice(0, -1);
    if (dirSegs.length === 0) dirSegs.push('.');
    let map = roots;
    let node: DirNode | null = null;
    for (const seg of dirSegs) {
      node = childOf(map, node?.key ?? '', seg);
      map = node.dirs;
    }
    node!.files.push(item);
  }
  const finalize = (node: DirNode): void => {
    let count = node.files.length;
    let latest = node.files.reduce((max, f) => (mtimeOf(f) > max ? mtimeOf(f) : max), '');
    for (const child of node.dirs.values()) {
      finalize(child);
      count += child.count;
      if (child.latest > latest) latest = child.latest;
    }
    node.count = count;
    node.latest = latest;
  };
  const list = [...roots.values()].sort((a, b) => a.name.localeCompare(b.name));
  for (const root of list) finalize(root);
  return list;
}

/** 折叠态按树分组（项目内 / 项目外 / 历史）分账：同一绝对目录在两棵树里各自展开。 */
export function collapsedDirKey(group: string, dirKey: string): string {
  return `${group}\u0000${dirKey}`;
}

export function collectDirKeys(
  nodes: readonly DirNode[],
  out: Set<string>,
  keyOf: (key: string) => string = (key) => key,
): void {
  for (const node of nodes) {
    out.add(keyOf(node.key));
    collectDirKeys([...node.dirs.values()], out, keyOf);
  }
}

/** 默认只展开到第一层直接含文件的目录：其下所有子目录折叠。 */
export function defaultCollapsedKeys(
  nodes: readonly DirNode[],
  underFileDir = false,
  out = new Set<string>(),
  keyOf: (key: string) => string = (key) => key,
): Set<string> {
  for (const node of nodes) {
    if (underFileDir) {
      out.add(keyOf(node.key));
      for (const child of node.dirs.values()) defaultCollapsedKeys([child], true, out, keyOf);
      continue;
    }
    const hasFiles = node.files.length > 0;
    for (const child of node.dirs.values()) defaultCollapsedKeys([child], hasFiles, out, keyOf);
  }
  return out;
}


export function loadOutputsTreeCollapsed(sessionId: string): Set<string> | null {
  try {
    const raw = sessionStorage.getItem(`${COLLAPSED_STORAGE_PREFIX}${sessionId}`);
    if (raw === null) return null;
    const parsed = JSON.parse(raw) as unknown;
    if (!Array.isArray(parsed)) return null;
    return new Set(parsed.filter((key): key is string => typeof key === 'string'));
  } catch {
    return null;
  }
}

export function saveOutputsTreeCollapsed(sessionId: string, collapsed: ReadonlySet<string>): void {
  try {
    sessionStorage.setItem(`${COLLAPSED_STORAGE_PREFIX}${sessionId}`, JSON.stringify([...collapsed]));
  } catch {
    // 隐私模式写不进去：本次窗口内存态照常生效
  }
}
