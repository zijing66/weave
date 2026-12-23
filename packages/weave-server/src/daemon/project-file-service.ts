import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { existsSync, mkdirSync, readdirSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { getIndexDir } from '../db/paths.js';
import { INDEX_VERSION, type FileIndex, type FileIndexSnapshot, type PrevIndex } from './project-index-types.js';
import { buildIndex, dirsOf, hydrateIndex, updateIndexFrom } from './project-index-build.js';
import { gitStamp } from './project-git-meta.js';

/** 硬窗：到点必重建。**新建的未跟踪文件不动 `.git/index`**（实测），只有这条能兜住。 */
const INDEX_TTL_MS = 30_000;

/** 盘上那份能直接端出去的年纪上限（先服务、不阻塞；过了就重建）。 */
const INDEX_MAX_STALE_MS = 10 * 60_000;

/** 最多留几个项目的索引（大仓库索引按 MB 计）。 */
const MAX_CACHED_PROJECTS = 3;

const cache = new Map<number, FileIndex>();
const inflight = new Map<number, Promise<FileIndex>>();

/** 搜索路独立 LRU（不挤占粘贴补全那 3 个名额；跨项目搜索要留得住十几份）。 */
const SEARCH_CACHE_MAX = 16;
const SEARCH_STAMP_CHECK_MS = 30_000;
const searchCache = new Map<number, { index: FileIndex; checkedAt: number }>();

/** 测试注入的落盘根（不设时走项目本地 `.weave/cache/`，不可用时回落 `<data>/cache/index`）。 */
let indexRoot: string | null = null;
const localSnapshotPaths = new Map<string, string | null>();

/** 测试用：把落盘根改到临时目录（null = 回到生产口径）。 */
export function setFileIndexRoot(dir: string | null): void {
  indexRoot = dir;
  localSnapshotPaths.clear();
}

function isUncPath(p: string): boolean {
  return /^\\\\[^\\]+\\[^\\]+/.test(p) || /^\/\/[^/]+\/[^/]+/.test(p);
}

function localSnapshotPath(root: string): string | null {
  const key = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  if (localSnapshotPaths.has(key)) return localSnapshotPaths.get(key) ?? null;
  let resolved: string | null = null;
  const weaveDir = path.join(root, '.weave');
  if (!isUncPath(root) && existsSync(weaveDir)) {
    const dir = path.join(weaveDir, 'cache');
    try {
      mkdirSync(dir, { recursive: true });
      const probe = path.join(dir, `.write-probe-${process.pid}`);
      writeFileSync(probe, '');
      unlinkSync(probe);
      resolved = path.join(dir, 'file-index.json');
    } catch {
      resolved = null;
    }
  }
  localSnapshotPaths.set(key, resolved);
  return resolved;
}

function indexPathOf(projectId: number, root: string): string {
  if (indexRoot) return path.join(indexRoot, `${projectId}.json`);
  return localSnapshotPath(root) ?? path.join(getIndexDir(), `${projectId}.json`);
}

/** 只挑可序列化那些字段：`FileIndex` 上的派生表（小写 / 子项）绝不进盘。 */
function snapshotOf(index: FileIndex): FileIndexSnapshot {
  return {
    v: index.v,
    root: index.root,
    at: index.at,
    stamp: index.stamp,
    truncated: index.truncated,
    files: index.files,
    dirs: index.dirs,
    ...(Object.keys(index.submodules).length > 0 ? { submodules: { ...index.submodules } } : {}),
  };
}

/** 落盘（tmp + rename 原子换）。写不进去不影响这次结果——下次重建就是。 */
async function writeSnapshot(projectId: number, index: FileIndex): Promise<void> {
  const file = indexPathOf(projectId, index.root);
  const tmp = `${file}.tmp`;
  try {
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(tmp, JSON.stringify(snapshotOf(index)), 'utf8');
    await rename(tmp, file);
  } catch {
    // 可弃档：盘满 / 权限 / 并发写同一个项目都只是少一层缓存
  }
}

/** 读盘上的快照：版本与根对不上就作废（项目换了路径、旧格式）。 */
async function readSnapshot(projectId: number, root: string): Promise<FileIndexSnapshot | null> {
  try {
    const snap = JSON.parse(await readFile(indexPathOf(projectId, root), 'utf8')) as FileIndexSnapshot;
    if (snap?.v !== INDEX_VERSION || snap.root !== root) return null;
    if (!Array.isArray(snap.files) || !Array.isArray(snap.dirs)) return null;
    return snap;
  } catch {
    return null;
  }
}

function remember(projectId: number, index: FileIndex): void {
  // 重插到尾部 = 最近使用；超出上限淘汰最旧的
  cache.delete(projectId);
  cache.set(projectId, index);
  while (cache.size > MAX_CACHED_PROJECTS) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) break;
    cache.delete(oldest);
  }
}

/** 重建：手里有上一份账就走增量，没有才整棵全扫。 */
function rebuild(
  projectId: number,
  root: string,
  prev: PrevIndex | null = null,
): Promise<FileIndex> {
  const flying = inflight.get(projectId);
  if (flying) return flying;
  const job = (prev ? updateIndexFrom(prev, root) : buildIndex(root)).then((index) => {
    remember(projectId, index);
    void writeSnapshot(projectId, index);
    return index;
  });
  inflight.set(projectId, job);
  const done = (): void => {
    inflight.delete(projectId);
  };
  job.then(done, done);
  return job;
}

/**
 * 取项目索引：命中缓存则**先核 git 指纹**——变了立刻重建，没变才复用（一次 lstat +
 * 一次 stat，比一个请求本身还便宜）；在飞则共用一次构建（同 `/toolkit` 的口径）。
 *
 * 内存里没有（daemon 刚起来）先看**盘上那份**：版本、根、git 指纹全对得上、年纪
 * 在 `INDEX_MAX_STALE_MS` 内就直接端出去，省掉整棵重建（粘贴认引用是每次粘贴都要
 * 走的路径）。
 *
 * `fresh`（打开选择器那一拍）**不阻塞在重建上**：手里有任何旧账（内存或盘上快照，
 * 指纹变了也算——旧账好过白等）就先端出去；指纹变了才在后台发起重建，没变就
 * 什么都不做（不再每次打开都付一次增量重建）。重建已在飞的 fresh 请求搭车等新账。
 * 只有手里真没有（daemon 首启且从未建过）才同步重建。这样「每次打开」都是毫秒级
 * 出画面，刚建的文件由后台那一拍补上（文件浏览器的浏览面已不依赖本索引，见
 * `listDirLayer`）。
 */
export async function projectFileIndex(
  projectId: number,
  root: string,
  opts: { fresh?: boolean } = {},
): Promise<FileIndex> {
  // 重建已在飞的 fresh 请求（前端补的那一发）搭车：在飞的就是新账本身
  if (opts.fresh) {
    const flying = inflight.get(projectId);
    if (flying) return flying;
  }

  const hit = cache.get(projectId);
  if (hit && hit.root !== root) cache.delete(projectId); // 换了根：内存这份不再作数
  const mem = hit && hit.root === root ? hit : null;

  if (mem && opts.fresh) {
    // 旧账先出（毫秒级）；指纹变了才值得后台重建（增量基准 = 这份旧账）——
    // 指纹没变就什么都不做：TTL 只服务「未跟踪新建文件」的兜底，浏览/搜索
    // 面等下一拍自然兜（不再每次打开都付一次全量增量重建的常态税）。
    if ((await gitStamp(root)) !== mem.stamp) void rebuild(projectId, root, mem).catch(() => {});
    return mem;
  }
  let prev: PrevIndex | null = null;
  if (mem && (await gitStamp(root)) === mem.stamp) {
    if (Date.now() - mem.at < INDEX_TTL_MS) return mem;
    cache.delete(projectId);
    prev = mem;
  } else if (mem) {
    cache.delete(projectId); // 指纹变了：非 fresh 走重建（正确性优先），旧账当增量基准
    prev = mem;
  }

  const flying = inflight.get(projectId);
  if (flying) return flying;

  // 盘上那份只在**内存空着**（daemon 刚起来）时接手：内存里那份是被硬窗判过期的，
  // 再从盘上捞回来等于把 30 秒硬窗悄悄延长到十分钟。fresh 同样先端它（年纪没超限
  // 的旧账好过白等一场重建），后台重建随后把它换掉。
  if (!mem) {
    const snap = await readSnapshot(projectId, root);
    // fresh = 打开选择器那一拍：快照再老也先端（旧账好过白等一场整棵重建），
    // 后台那一拍随后把它换掉；非 fresh 仍按硬窗重验。
    if (snap && (opts.fresh || Date.now() - snap.at < INDEX_MAX_STALE_MS)) {
      const index = hydrateIndex(snap);
      if (opts.fresh) {
        remember(projectId, index);
        // 与内存命中同口径：指纹变了才后台重建，没变就省掉这次
        if ((await gitStamp(root)) !== index.stamp) {
          void rebuild(projectId, root, index).catch(() => {});
        }
        return index;
      }
      if ((await gitStamp(root)) === snap.stamp) {
        remember(projectId, index);
        return index;
      }
      // 指纹变了：盘上这份照样是合法的增量基准（「启动后补上次刷新到现在的变动」
      // 就是这条路）
      prev = index;
    } else if (snap) {
      // 过龄也不整棵重扫：进没变过的目录靠 mtime 判，基准多老都不影响正确性
      prev = hydrateIndex(snap);
    }
  }
  return rebuild(projectId, root, prev);
}

/**
 * 只读窥视：内存/盘上快照就绪且指纹新鲜才给，miss 返回 null——**绝不触发重建**
 * （全局搜索对十几个项目逐个问，冷项目跳过，不能让一次搜索背起整排索引构建）。
 * `maxStaleMs` 放宽盘上快照的年纪窗（搜索路传 24h：文件名索引陈一天照样能用，
 * git 指纹不符仍会拒——10 分钟硬窗是「粘贴认引用」的保真口径，搜索不需要）。
 */
export async function peekCachedIndex(
  projectId: number,
  root: string,
  opts: { maxStaleMs?: number } = {},
): Promise<FileIndex | null> {
  const hit = cache.get(projectId);
  if (hit && hit.root === root) {
    if (Date.now() - hit.at < INDEX_TTL_MS && (await gitStamp(root)) === hit.stamp) return hit;
    cache.delete(projectId);
  }
  const maxStale = opts.maxStaleMs ?? INDEX_MAX_STALE_MS;
  const snap = await readSnapshot(projectId, root);
  if (snap && Date.now() - snap.at < maxStale && (await gitStamp(root)) === snap.stamp) {
    const index = hydrateIndex(snap);
    remember(projectId, index);
    return index;
  }
  return null;
}

function rememberSearch(projectId: number, index: FileIndex): void {
  searchCache.delete(projectId);
  searchCache.set(projectId, { index, checkedAt: Date.now() });
  while (searchCache.size > SEARCH_CACHE_MAX) {
    const oldest = searchCache.keys().next().value;
    if (oldest === undefined) break;
    searchCache.delete(oldest);
  }
}

/** 搜索路后台刷新：旧账先端，重建完换成新账（在飞去重、限并发，免得一次搜索同时重建十几个项目）。 */
const SEARCH_REFRESH_CONCURRENCY = 2;
const searchRefreshing = new Set<number>();
const searchRefreshQueue: Array<{ projectId: number; root: string }> = [];
function pumpSearchRefresh(): void {
  while (searchRefreshing.size < SEARCH_REFRESH_CONCURRENCY && searchRefreshQueue.length > 0) {
    const job = searchRefreshQueue.shift()!;
    if (searchRefreshing.has(job.projectId)) continue;
    searchRefreshing.add(job.projectId);
    void projectFileIndex(job.projectId, job.root)
      .then((index) => {
        if (index.root === job.root) rememberSearch(job.projectId, index);
      })
      .catch(() => {})
      .finally(() => {
        searchRefreshing.delete(job.projectId);
        pumpSearchRefresh();
      });
  }
}
function refreshSearchIndex(projectId: number, root: string): void {
  if (searchRefreshing.has(projectId) || searchRefreshQueue.some((j) => j.projectId === projectId)) return;
  searchRefreshQueue.push({ projectId, root });
  pumpSearchRefresh();
}

/** 搜索路窥视：有快照就先端出去，指纹/年纪不符在后台重建换新账；从没建过返回 null。 */
export async function peekSearchIndex(
  projectId: number,
  root: string,
  opts: { maxStaleMs?: number } = {},
): Promise<FileIndex | null> {
  const maxStale = opts.maxStaleMs ?? INDEX_MAX_STALE_MS;
  const hit = searchCache.get(projectId);
  if (hit && hit.index.root === root) {
    if (Date.now() - hit.checkedAt < SEARCH_STAMP_CHECK_MS) {
      searchCache.delete(projectId);
      searchCache.set(projectId, hit);
      return hit.index;
    }
    if ((await gitStamp(root)) === hit.index.stamp) {
      hit.checkedAt = Date.now();
      searchCache.delete(projectId);
      searchCache.set(projectId, hit);
      return hit.index;
    }
    refreshSearchIndex(projectId, root);
    return hit.index;
  } else if (hit) {
    searchCache.delete(projectId);
  }
  const snap = await readSnapshot(projectId, root);
  if (!snap) return null;
  const index = hydrateIndex(snap);
  rememberSearch(projectId, index);
  if (Date.now() - snap.at >= maxStale || (await gitStamp(root)) !== snap.stamp) {
    refreshSearchIndex(projectId, root);
  }
  return index;
}

/** 搜索路取索引：有快照先端（旧账后台刷新），从没建过才现建；建不出来抛错。 */
export async function searchIndexFor(
  projectId: number,
  root: string,
  opts: { maxStaleMs?: number } = {},
): Promise<FileIndex> {
  const peeked = await peekSearchIndex(projectId, root, opts);
  if (peeked) return peeked;
  const index = await projectFileIndex(projectId, root);
  rememberSearch(projectId, index);
  return index;
}

/**
 * 手动定向重建：只重扫 `dir` 子树，其余整段复用现账（文件浏览器里的「刷新索引」
 * 按钮——懒语义，点一下才扫这一刀，不等 30s TTL / 下一次打开）。
 *
 * 手法：把现账里 `dir/` 前缀段整体剔掉，按「刚建索引」的口径拼一份 prev（at=0
 * 让 expandFolded 的 mtime 复用判据必不命中 → 定向 `git ls-files --others` 重扫
 * 这一刀），再走既有增量管线合并回整棵树。subtreeStateOf 的 mtime 判据被 at=0
 * 打穿，但 blocked 检查（嵌套仓/目录链接）照常生效——该全扫的子树照旧全扫。
 * 手里没有任何现账时退化为整棵重建（没有可复用的东西，「只扫这一刀」无从谈起）。
 * 在飞去重沿用 rebuild 同一把 inflight 锁。
 */
export async function refreshDir(
  projectId: number,
  root: string,
  dir: string,
): Promise<FileIndex> {
  const clean = dir.replace(/^\/+|\/+$/g, '');
  const hit = cache.get(projectId);
  const current = hit && hit.root === root ? hit : ((await peekCachedIndex(projectId, root)) ?? null);
  if (!current || clean === '') return rebuild(projectId, root, current);
  const under = `${clean}/`;
  const keep: string[] = [];
  const scoped: string[] = [];
  for (const f of current.files) (f.startsWith(under) ? scoped : keep).push(f);
  const prev: PrevIndex = { files: scoped, at: 0, truncated: current.truncated === true };
  const flying = inflight.get(projectId);
  if (flying) return flying;
  const job = updateIndexFrom(prev, root).then((fresh) => {
    // 定向扫只认得 `dir/` 子树，整包 = 现账剔掉子树 + 新扫的子树
    const merged = [...keep, ...fresh.files].sort();
    const dirs = [...new Set([...current.dirs.filter((d) => !d.startsWith(under) && d !== clean),
      ...fresh.dirs, ...dirsOf(merged)])].sort();
    const submodules: Record<string, string> = {};
    for (const [k, v] of Object.entries(current.submodules)) if (!k.startsWith(under)) submodules[k] = v;
    // 子树里嵌套仓的 HEAD 重新探（ freshly 扫出来的 links 带 HEAD）
    const index = hydrateIndex({
      v: current.v, root, at: Date.now(), stamp: current.stamp,
      truncated: current.truncated, files: merged, dirs, submodules,
    });
    remember(projectId, index);
    void writeSnapshot(projectId, index);
    return index;
  });
  inflight.set(projectId, job);
  const done = (): void => { inflight.delete(projectId); };
  job.then(done, done);
  return job;
}

/** 测试用：清空索引缓存。 */
export function clearFileIndexCache(): void {
  cache.clear();
  searchCache.clear();
}

/** 项目归档/删除时摘掉该项目落盘的快照（本地与全局回落位置都清）。 */
export function removeProjectFileIndex(projectId: number, root: string): void {
  const file = indexPathOf(projectId, root);
  for (const p of [file, `${file}.tmp`]) {
    try {
      rmSync(p, { force: true });
    } catch {
      /* 删不掉只留下可弃档 */
    }
  }
  const key = process.platform === 'win32' ? path.resolve(root).toLowerCase() : path.resolve(root);
  localSnapshotPaths.delete(key);
}

/** 删掉已不在库里的项目的快照（大仓库一份按 MB 计），daemon 启动时清一次。 */
export function pruneFileIndexes(projectIds: readonly number[]): void {
  const dir = indexRoot ?? getIndexDir();
  const keep = new Set(projectIds.map((id) => `${id}.json`));
  let names: string[];
  try {
    names = readdirSync(dir);
  } catch {
    return; // 还没建过索引
  }
  for (const name of names) {
    if (!name.endsWith('.json') || keep.has(name)) continue;
    try {
      rmSync(path.join(dir, name));
    } catch {
      // 正被别的进程写着：下次启动再清
    }
  }
}
