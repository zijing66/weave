import type { AssetEntry, FileAssetUpdate } from '@/lib/api';
import { BUCKET_ORDER, tagsOf } from '@/lib/file-tags';

export type FileNode = { type: 'file'; asset: AssetEntry };
export type DirNode = {
  type: 'dir';
  name: string;
  path: string;
  children: TreeNode[];
  /** Recursive file count — computed once in buildTree (render is O(1)). */
  fileCount: number;
};
export type TreeNode = FileNode | DirNode;

export function lastSegment(relPath: string): string {
  const i = relPath.lastIndexOf('/');
  return i < 0 ? relPath : relPath.slice(i + 1);
}

export function fileStem(relPath: string): string {
  return lastSegment(relPath).replace(/\.(md|js)$/u, '');
}

/** Build a sorted tree from flat asset paths. Directories come before files
 * at every level, both alphabetically — the whole project surface (.claude/,
 * .codex/, root instruction files …) in one hierarchy. */
export function buildTree(assets: AssetEntry[]): TreeNode[] {
  const root: DirNode = { type: 'dir', name: '', path: '', children: [], fileCount: 0 };
  for (const asset of assets) {
    const parts = asset.relPath.split('/');
    let node = root;
    let acc = '';
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i];
      acc = acc ? `${acc}/${part}` : part;
      if (i === parts.length - 1) {
        node.children.push({ type: 'file', asset });
      } else {
        let dir = node.children.find((c): c is DirNode => c.type === 'dir' && c.name === part);
        if (!dir) {
          dir = { type: 'dir', name: part, path: acc, children: [], fileCount: 0 };
          node.children.push(dir);
        }
        node = dir;
      }
    }
  }
  const sort = (dir: DirNode) => {
    dir.children.sort((a, b) => {
      const aDir = a.type === 'dir';
      const bDir = b.type === 'dir';
      if (aDir !== bDir) return aDir ? -1 : 1;
      const aName = a.type === 'file' ? lastSegment(a.asset.relPath) : a.name;
      const bName = b.type === 'file' ? lastSegment(b.asset.relPath) : b.name;
      return aName.localeCompare(bName);
    });
    dir.children.forEach((c) => {
      if (c.type === 'dir') sort(c);
    });
    // 排序后自底向上汇总（与逐层递归计数等价，只算一次）
    dir.fileCount = dir.children.reduce(
      (n, c) => n + (c.type === 'file' ? 1 : c.fileCount),
      0,
    );
  };
  sort(root);
  return root.children;
}

export function collectDirPaths(tree: TreeNode[]): string[] {
  const out: string[] = [];
  const walk = (nodes: TreeNode[]) => {
    for (const n of nodes) {
      if (n.type === 'dir') {
        out.push(n.path);
        walk(n.children);
      }
    }
  };
  walk(tree);
  return out;
}

export function countTags(assets: AssetEntry[]): Map<string, number> {
  const m = new Map<string, number>();
  for (const k of BUCKET_ORDER) m.set(k, 0);
  for (const a of assets) {
    for (const tag of tagsOf(a.category, a.relPath)) {
      m.set(tag, (m.get(tag) ?? 0) + 1);
    }
  }
  return m;
}

export function filterAssetsByTags(assets: AssetEntry[], active: ReadonlySet<string>): AssetEntry[] {
  return active.size
    ? assets.filter((a) => tagsOf(a.category, a.relPath).some((tag) => active.has(tag)))
    : assets;
}

/** Count-descending (ties keep the taxonomy order), so the busiest kinds sit leftmost. */
export function sortChipKinds(counts: ReadonlyMap<string, number>): string[] {
  const rank = new Map<string, number>();
  BUCKET_ORDER.forEach((k, i) => rank.set(k, i));
  return [...counts.keys()].sort((a, b) => {
    const d = (counts.get(b) ?? 0) - (counts.get(a) ?? 0);
    return d !== 0 ? d : (rank.get(a) ?? Infinity) - (rank.get(b) ?? Infinity);
  });
}

export function updateMapOf(updates?: FileAssetUpdate[]): Map<string, FileAssetUpdate> | undefined {
  if (!updates) return undefined;
  const m = new Map<string, FileAssetUpdate>();
  for (const u of updates) m.set(`${u.name}::${u.category}`, u);
  return m;
}
