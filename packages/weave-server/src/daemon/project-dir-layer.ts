import { spawn } from 'node:child_process';
import { lstat, readFile, readdir, stat } from 'node:fs/promises';
import path from 'node:path';
import type { PathRefKind } from '@weavecode/harness';
import type { FileIndex } from './project-index-types.js';
import { nestedHeadOf } from './project-git-meta.js';
import { resolveRealProjectPath } from './project-path.js';

/** 自然序（`file-2` 在 `file-10` 前）。**共用一个 `Intl.Collator`**：`localeCompare`
 *  每次都现造排序器，30 万条排一遍要六百毫秒，这个只要二十六毫秒。 */
const BY_NAME = new Intl.Collator(undefined, { numeric: true });

/** 目录浏览：`dir`（相对，'' = 根）的直接子项，目录在前、名字排（自然序）。
 *  嵌套仓目录带 `head`（建索引那一拍的短 hash），前端拿它摆 submodule 徽标。 */
export function listDirOf(
  index: FileIndex,
  dir: string,
): { path: string; kind: PathRefKind; head?: string }[] {
  const kids = index.children.get(dir);
  if (!kids) return [];
  if (!kids.sorted) {
    // 同一父目录下比较全长与只比较名字等价（前缀一致），故直接按全长排
    kids.dirs.sort(BY_NAME.compare);
    kids.files.sort(BY_NAME.compare);
    kids.sorted = true;
  }
  const out: { path: string; kind: PathRefKind; head?: string }[] = [];
  for (const d of kids.dirs) {
    const head = index.submodules[d];
    out.push(head ? { path: d, kind: 'dir', head } : { path: d, kind: 'dir' });
  }
  for (const f of kids.files) out.push({ path: f, kind: 'file' });
  return out;
}

/* ---- 逐层浏览（不递归、不依赖 git） ---- */

/** 忽略来源（决定前端着色）：`.gitignore` 命中 / `.git/info/exclude` 命中 /
 *  全局 excludesFile（也归 exclude 档——用户配置的个人排除，与 info/exclude
 *  同属「个人收纳」语义）。 */
export type IgnoreSource = 'gitignore' | 'exclude';

/** 单层枚举的一行（纯文件系统事实，git 只以 `ignored`/`head` 参与渲染）。 */
export interface DirLayerEntry {
  path: string;
  kind: 'file' | 'dir';
  /** 条目本体是符号链接（lstat 判定）。 */
  symlink?: boolean;
  /** 忽略着色；无 git / 查不动 = 不带（条目照常显示）。 */
  ignored?: IgnoreSource;
  /** 目录自己是个 git 仓（嵌套仓/子模块）：实际 HEAD 短 hash（零子进程读 .git）。 */
  head?: string;
}

/** 层级着色的 mtime 缓存：目录 mtime 没变就复用上一次 check-ignore 的结论
 *  （重量级目录 node_modules 每次展开都重查一遍是浪费）。 */
const layerStampCache = new Map<string, number>();

/** 层级着色缓存（与 mtime 缓存同键）。 */
const layerMarksCache = new Map<string, Map<string, IgnoreSource>>();

/**
 * `check-ignore -v -z --stdin` 批量判一层路径的忽略状态：一次子进程查整层。
 * **-z 下 verbose 的字段分隔也是 NUL**（`source NUL linenum NUL pattern NUL path NUL`
 * 四段一组，官方文档口径）——不是非 -z 的 `source:line:pattern\tpath`。source 字段
 * 区分 `.gitignore` 与 info/exclude / 全局 excludesFile。退出码 1 = 无命中（正常）；
 * 其他失败（非 git 目录、没装 git）= 全部不着色。
 */
async function ignoreMarksOf(
  root: string,
  relPaths: readonly string[],
): Promise<Map<string, IgnoreSource>> {
  const marks = new Map<string, IgnoreSource>();
  if (relPaths.length === 0) return marks;
  await new Promise<void>((resolve) => {
    const child = spawn('git', ['-C', root, 'check-ignore', '-v', '-z', '--stdin'], {
      stdio: ['pipe', 'pipe', 'ignore'],
      windowsHide: true,
    });
    let out = '';
    child.stdout?.setEncoding('utf-8');
    child.stdout?.on('data', (chunk: string) => {
      out += chunk;
    });
    const onDone = (): void => {
      const parts = out.split('\0').filter(Boolean);
      // 四段一组：source / linenum / pattern / path
      for (let i = 0; i + 3 < parts.length; i += 4) {
        const source = parts[i]!.replaceAll('\\', '/').split('/').pop()!;
        marks.set(parts[i + 3]!, source === '.gitignore' ? 'gitignore' : 'exclude');
      }
      resolve();
    };
    child.on('error', () => resolve());
    child.on('close', onDone);
    child.stdin?.end(relPaths.map((p) => `${p}\0`).join(''));
  });
  return marks;
}

/**
 * 浏览面的单层枚举：一次 `readdir(withFileTypes)` 列当前目录的直接子项——
 * 不递归、不看 git、不做 ignore 过滤（node_modules 照常列出来，着色交给
 * `ignored`），跨平台行为一致。**这一层不碰索引**：文件浏览器的浏览路径
 * 不再为冷项目背整棵全树构建。目录名后缀照索引口径不带斜杠（kind 已区分）。
 */
export async function listDirLayer(root: string, dir: string): Promise<DirLayerEntry[]> {
  let located: Awaited<ReturnType<typeof resolveRealProjectPath>>;
  try {
    located = await resolveRealProjectPath(root, dir);
    if (!(await stat(located.real)).isDirectory()) return [];
  } catch {
    return [];
  }
  const clean = located.rel;
  const abs = located.real;
  let kids: import('node:fs').Dirent[];
  try {
    kids = await readdir(abs, { withFileTypes: true });
  } catch {
    return [];
  }
  // symlink 穿透判型：目标是目录才算 dir（文件链接 / 失效链接落成 file 叶子）
  const typeOf = async (e: import('node:fs').Dirent): Promise<'file' | 'dir'> => {
    if (e.isDirectory()) return 'dir';
    if (!e.isSymbolicLink()) return 'file';
    try {
      return (await stat(path.join(abs, e.name))).isDirectory() ? 'dir' : 'file';
    } catch {
      return 'file';
    }
  };
  type LayerItem = Omit<DirLayerEntry, 'path'> & { name: string };
  const entries = kids
    .filter((e) => e.name !== '.git')
    .map(async (e): Promise<LayerItem> => ({
      name: e.name,
      kind: await typeOf(e),
      symlink: e.isSymbolicLink() || undefined,
    }));
  const resolved = await Promise.all(entries);
  // 目录里的 `.git` 一眼认嵌套仓（零子进程读 HEAD 拿短 hash，读不到只少徽标）
  const withHeads: LayerItem[] = await Promise.all(
    resolved.map(async (e): Promise<LayerItem> => {
      if (e.kind !== 'dir') return e;
      const head = await nestedHeadOf(path.join(abs, e.name));
      return head ? { ...e, head } : e;
    }),
  );
  withHeads.sort((a, b) => {
    if (a.kind !== b.kind) return a.kind === 'dir' ? -1 : 1;
    return BY_NAME.compare(a.name, b.name);
  });
  return withHeads.map((e) => ({
    path: clean ? `${clean}/${e.name}` : e.name,
    kind: e.kind,
    ...(e.symlink ? { symlink: true } : {}),
    ...(e.head ? { head: e.head } : {}),
  }));
}

/**
 * 给一层浏览结果补忽略着色。探针跑在 **`dir` 所在的最近 git 仓根**：普通子目录
 * 的规则由 check-ignore 沿查询路径逐级读各级 `.gitignore` 天然生效；嵌套仓（子
 * 仓库）内部则必须 `git -C 子仓` 跑——外层 git 把子仓当单个 gitlink，子仓自己的
 * `.gitignore`/`info/exclude` 语义只有子仓的 check-ignore 认（向上找 `.git`，
 * 不越过项目根）。查不到仓根 = 不着色。命中层带 mtime 缓存：目录 mtime 没变就
 * 复用上一次结论（node_modules 这类重量级目录反复展开不重查）。
 */
export async function attachIgnoreMarks(
  root: string,
  dir: string,
  entries: DirLayerEntry[],
): Promise<void> {
  if (entries.length === 0) return;
  let located: Awaited<ReturnType<typeof resolveRealProjectPath>>;
  try {
    located = await resolveRealProjectPath(root, dir);
  } catch {
    return;
  }
  const clean = located.rel;
  // 从当前目录向上找最近 `.git`（目录 = 普通仓，文件 = worktree/子模块同判），
  // 不越过项目根——根外不是 weave 的浏览范围
  let repoRoot: string | null = null;
  const relBase = clean;
  for (let at = clean; ; ) {
    try {
      const dotGit = path.join(root, at, '.git');
      if ((await lstat(dotGit)).isDirectory()) {
        repoRoot = path.join(root, at);
        break;
      }
      if (/^gitdir:\s*(.+)$/m.test(await readFile(dotGit, 'utf8'))) {
        repoRoot = path.join(root, at);
        break;
      }
    } catch {
      // 这层没有 .git：继续向上
    }
    if (at === '') break;
    const slash = at.lastIndexOf('/');
    at = slash >= 0 ? at.slice(0, slash) : '';
  }
  if (!repoRoot) return;
  // 查询路径相对仓根：嵌套仓内部时 = dir 去掉仓根前缀
  const repoPrefix = path.relative(root, repoRoot).replaceAll('\\', '/');
  const relOf = (p: string): string =>
    repoPrefix && p.startsWith(`${repoPrefix}/`) ? p.slice(repoPrefix.length + 1) : p;
  const relBaseInRepo = relOf(relBase);
  const cacheKey = `${repoRoot}\u0000${relBaseInRepo}`;
  const st = await stat(path.join(root, relBase || '.')).catch(() => null);
  const mtime = st?.mtimeMs ?? -1;
  const cached = layerStampCache.get(cacheKey);
  let marks: Map<string, IgnoreSource>;
  if (cached !== undefined && cached === mtime) {
    marks = layerMarksCache.get(cacheKey) ?? new Map();
  } else {
    marks = await ignoreMarksOf(repoRoot, entries.map((e) => relOf(e.path)));
    layerMarksCache.set(cacheKey, marks);
    if (layerStampCache.size > 4096) layerStampCache.clear();
    layerStampCache.set(cacheKey, mtime);
    if (layerMarksCache.size > 4096) layerMarksCache.clear();
    layerMarksCache.set(cacheKey, marks);
  }
  if (marks.size === 0) return;
  for (const e of entries) {
    const mark = marks.get(relOf(e.path));
    if (mark) e.ignored = mark;
  }
}
