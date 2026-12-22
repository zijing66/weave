import {
  INDEX_VERSION,
  MAX_INDEX_FILES,
  type DirChildren,
  type FileIndex,
  type FileIndexSnapshot,
  type PrevIndex,
} from './project-index-types.js';
import { gitStamp } from './project-git-meta.js';
import { listViaGit, listViaWalk } from './project-index-scan.js';

/** 由文件路径前缀派生目录（`a/b/c.ts` → `a`、`a/b`）。 */
function dirsOf(files: readonly string[]): string[] {
  const set = new Set<string>();
  for (const f of files) {
    let i = f.lastIndexOf('/');
    while (i > 0) {
      const dir = f.slice(0, i);
      if (set.has(dir)) break;
      set.add(dir);
      i = dir.lastIndexOf('/');
    }
  }
  return [...set].sort();
}

/** weave 自己的项目级缓存目录不进文件索引（否则索引文件会把自己列进去）。 */
export function isProjectCachePath(relDir: string): boolean {
  return relDir === '.weave/cache' || relDir.startsWith('.weave/cache/');
}

/** 枚举 → 快照（这一层只落可序列化的东西）。`prev` 给出时走增量（见 expandFolded）。 */
async function enumerateIndex(root: string, prev: PrevIndex | null): Promise<FileIndexSnapshot> {
  const fromGit = await listViaGit(root, prev, '', [], isProjectCachePath);
  const files = fromGit?.files ?? (await listViaWalk(root, isProjectCachePath));
  const truncated = files.length > MAX_INDEX_FILES;
  const kept = truncated ? files.slice(0, MAX_INDEX_FILES) : files;
  kept.sort();
  // 子模块目录直接由 gitlink 给出——没克隆的子模块没有内容可派生，它自己也还要在
  // （连同它的上层目录：`vendor/lib` 空着时 `vendor` 仍然得能进去）
  const links = fromGit?.links ?? [];
  const dirs = [...new Set([...dirsOf(kept), ...links, ...dirsOf(links)])].sort();
  return {
    v: INDEX_VERSION,
    root,
    at: Date.now(),
    stamp: await gitStamp(root),
    truncated,
    files: kept,
    dirs,
    ...(fromGit && Object.keys(fromGit.heads).length > 0 ? { submodules: fromGit.heads } : {}),
  };
}

/**
 * 快照 → 可查的索引：小写表与目录子项映射这些**派生态**在这里算好挂在索引上。
 * 落盘那份读回来走的也是这一条（只存快照、不存派生）。
 */
export function hydrateIndex(snap: FileIndexSnapshot): FileIndex {
  const lower = new Array<string>(snap.files.length);
  for (let i = 0; i < snap.files.length; i++) lower[i] = snap.files[i]!.toLowerCase();
  const dirLower = new Array<string>(snap.dirs.length);
  for (let i = 0; i < snap.dirs.length; i++) dirLower[i] = snap.dirs[i]!.toLowerCase();

  const children = new Map<string, DirChildren>();
  const kidsOf = (dir: string): DirChildren => {
    let kids = children.get(dir);
    if (!kids) children.set(dir, (kids = { dirs: [], files: [], sorted: false }));
    return kids;
  };
  for (const d of snap.dirs) kidsOf(d.slice(0, Math.max(0, d.lastIndexOf('/')))).dirs.push(d);
  for (const f of snap.files) kidsOf(f.slice(0, Math.max(0, f.lastIndexOf('/')))).files.push(f);
  return { ...snap, lower, dirLower, children, submodules: snap.submodules ?? {} };
}

/** 首建（手里没有上一份账）：整棵全扫。 */
export async function buildIndex(root: string): Promise<FileIndex> {
  return hydrateIndex(await enumerateIndex(root, null));
}

/**
 * 增量重建：拿着上一份账（内存命中或刚读的盘上快照）只重扫「可能变过」的部分——
 * 未动过的折叠目录整段复用，嵌套仓照旧全扫（并发）。结果与 `buildIndex` 等价，
 * 只是不再把 80k 条重建的 3.8s 花在没变的地方。
 */
export async function updateIndexFrom(prev: PrevIndex, root: string): Promise<FileIndex> {
  return hydrateIndex(await enumerateIndex(root, prev));
}

export { dirsOf };
