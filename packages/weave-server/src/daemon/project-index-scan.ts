import { execFile } from 'node:child_process';
import { lstat, readdir, realpath, stat } from 'node:fs/promises';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import { firstIndexOf, MAX_INDEX_FILES, type PrevIndex } from './project-index-types.js';
import { hasGitDir, nestedHeadOf } from './project-git-meta.js';

const execFileAsync = promisify(execFile);

/** 复用折叠目录的松量：目录 mtime 与 `prev.at` 同毫秒附近时按「变过」处理。 */
const REUSE_SLACK_MS = 2_000;

/** 嵌套仓递归的并发上限：Windows 上每次 spawn 数百 ms，串行十仓就是两秒。 */
const NESTED_CONCURRENCY = 4;

/** 非 git 目录的回落枚举跳过这些重量级目录。 */
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'build',
  'out',
  '.next',
  'target',
  'coverage',
  '.turbo',
]);

async function gitLsFiles(cwd: string, args: string[]): Promise<string[] | null> {
  try {
    const { stdout } = await execFileAsync('git', ['ls-files', '-z', ...args], {
      cwd,
      timeout: 10_000,
      maxBuffer: 64 * 1024 * 1024,
      windowsHide: true,
    });
    // gitignore 语义（嵌套 / 取反 / 跨源优先级）白拿；--others 让刚建还没 add 的也在列
    return stdout.split('\0').filter(Boolean);
  } catch {
    // 非 git 仓库 / 没有 git / 超时 → 这一层回落枚举
    return null;
  }
}

/**
 * 个人排除文件（`.git/info/exclude`）里的**未跟踪**文件也要进索引——那是用户的
 * 收纳区（不进 .gitignore、也不想提交，但日常还要引用）。做法 = 不用
 * `--exclude-standard`（它把 info/exclude 也算上），改显式给「各级 .gitignore +
 * 全局 excludesFile」两件套：实测与 standard 在取反、跨源优先级上完全同判，唯独
 * info/exclude 不再参与。全局 excludesFile 的落点自己解析（显式给排除参数时
 * config 不被读，XDG 默认 `~/.config/git/ignore` 更不会）：`core.excludesFile`
 * （`--path` 展开 `~/`，相对值按仓库根解）→ XDG → `~/.config/git/ignore`；文件
 * 不存在就跳过这一源（`--exclude-from` 指向缺失文件是 fatal）。
 */
async function globalExcludeFileOf(root: string): Promise<string | null> {
  const exists = async (p: string): Promise<string | null> =>
    (await lstat(p).then(
      () => true,
      () => false,
    ))
      ? p
      : null;
  try {
    const { stdout } = await execFileAsync(
      'git',
      ['config', '--get', '--path', 'core.excludesFile'],
      { cwd: root, timeout: 5_000, windowsHide: true },
    );
    const p = stdout.trim();
    if (p) return exists(path.resolve(root, p));
  } catch {
    // 没配就走默认落点
  }
  const xdg = process.env.XDG_CONFIG_HOME || path.join(homedir(), '.config');
  return exists(path.join(xdg, 'git', 'ignore'));
}

/** 排除参数两件套（standard 减去 info/exclude，见 globalExcludeFileOf）。 */
async function excludeArgsOf(root: string): Promise<string[]> {
  const args = ['--exclude-per-directory=.gitignore'];
  const global = await globalExcludeFileOf(root);
  if (global) args.push(`--exclude-from=${global}`);
  return args;
}

/** 排除参数按根缓存：嵌套仓递归共用同一份（avic 六个子模块，别每次递归都重 spawn）。 */
const excludeArgsCache = new Map<string, string[]>();

/** 缓存版 excludeArgsOf：同一 root 只解析一次全局 excludesFile。 */
async function excludeArgsCached(root: string): Promise<string[]> {
  let args = excludeArgsCache.get(root);
  if (!args) {
    args = await excludeArgsOf(root);
    excludeArgsCache.set(root, args);
  }
  return args;
}

/** 一枪 `git ls-files` 的三种行：`--stage` 的 `<mode> <sha> <stage>\t<path>`
 *  （tracked / gitlink 160000 / 已跟踪符号链接 120000）、`--others` 的裸路径、
 *  `--others --directory` 折叠目录（带尾斜杠）。 */
interface GitScan {
  tracked: string[];
  untracked: string[];
  /** `--directory` 折叠出来的未跟踪目录（无尾斜杠）。 */
  folded: string[];
  /** 子模块 gitlink（160000）。 */
  links: string[];
  /** 已跟踪符号链接（120000）——目标可能是目录（avic/temp 实测形态）。 */
  symlinks: string[];
  /** 被 ignore 但真有 `.git` 的目录（Obsidian 库 / 独立笔记仓）。 */
  ignoredRepos: string[];
}

const STAGE_LINE = /^\d{6} [0-9a-f]+ \d$/;

/**
 * 一次枚举本仓的三件事（两枪并行）：已跟踪 + 未跟踪（`--directory` 折叠，省掉
 * 逐文件 ignore 判定——bsw 实测 3.2s → 0.15s），以及被忽略的嵌套仓候选。
 * 非 git 仓 / 没 git / 超时返回 null，调用方回落目录遍历。
 *
 * 第二枪（只看忽略项）用 `--exclude-standard`，不用主枪那套显式排除：同样的
 * `--directory` 下单独给 `--exclude-per-directory` 要 **2.1s**（bsw 实测），standard
 * 174ms——两者只差「`info/exclude` 里的条目算不算忽略」，而这一枪只用来找仓库边界，
 * 算不算都不影响索引（那批文件照旧走主枪的未跟踪路径进来）。
 */
async function scanGit(root: string, excludeArgs: string[]): Promise<GitScan | null> {
  const [listed, ignored] = await Promise.all([
    gitLsFiles(root, ['--cached', '--stage', '--others', ...excludeArgs, '--directory']),
    gitLsFiles(root, ['--others', '--ignored', '--exclude-standard', '--directory']),
  ]);
  if (!listed) return null;
  const scan: GitScan = {
    tracked: [],
    untracked: [],
    folded: [],
    links: [],
    symlinks: [],
    ignoredRepos: [],
  };
  for (const line of listed) {
    const tab = line.indexOf('\t');
    const meta = tab > 0 ? line.slice(0, tab) : '';
    const p = tab > 0 ? line.slice(tab + 1) : line;
    if (STAGE_LINE.test(meta)) {
      const mode = meta.slice(0, 6);
      if (mode === '160000') scan.links.push(p);
      else if (mode === '120000') scan.symlinks.push(p);
      else scan.tracked.push(p);
    } else if (p.endsWith('/')) {
      scan.folded.push(p.slice(0, -1));
    } else {
      scan.untracked.push(p);
    }
  }
  for (const p of ignored ?? []) {
    if (!p.endsWith('/')) continue;
    const dir = p.slice(0, -1);
    if (!dir || dir === '.' || dir.startsWith('../')) continue;
    if (await hasGitDir(path.join(root, dir))) scan.ignoredRepos.push(dir);
  }
  return scan;
}

/**
 * 折叠目录的子树状态：目录 mtime 的最大值 + 能不能整段复用。
 *
 * 为什么不是只看折叠目录自己的 mtime：往深处加删文件只动那一层的直属目录，
 * 祖先的 mtime 一点不变（`gen/a/b/new.ts` 不会动 `gen` 的 mtime）。要判「这一整段
 * 自上次建索引以来没变过」必须看子树里**每一个目录**的 mtime —— 于是这遍走法本身
 * 必须便宜：**逐层并发**（一层 Promise.all 再下一层），实测 bsw 的 `temp`（7.5k 目录 /
 * 89k 条目）629ms；串行 + 逐目录 realpath 是 7.9s，比它要省的定向扫描还贵。
 *
 * 不可复用（`blocked`）三种：子树里有 `.git`（嵌套仓按用户裁决每次全扫）、
 * 有指向目录的符号链接 / junction（git 会把目标内容平铺进来，本遍走不到那里，
 * mtime 判据会漏）、条目过多走不完——宁可多扫一次，不拿旧账充数。
 */
async function subtreeStateOf(dir: string): Promise<{ maxMtime: number; blocked: boolean }> {
  let maxMtime = 0;
  let entries = 0;
  let level = [dir];
  while (level.length > 0) {
    const next: string[] = [];
    let blocked = false;
    await Promise.all(
      level.map(async (at) => {
        let kids;
        try {
          kids = await readdir(at, { withFileTypes: true });
        } catch {
          // 读不动：这一层作废，别拿旧账充数
          blocked = true;
          return;
        }
        entries += kids.length;
        if (entries > MAX_INDEX_FILES) {
          blocked = true;
          return;
        }
        const st = await stat(at).catch(() => null);
        if (st === null) {
          blocked = true;
          return;
        }
        maxMtime = Math.max(maxMtime, st.mtimeMs);
        for (const e of kids) {
          if (e.name === '.git') {
            blocked = true;
            return;
          }
          if (e.isDirectory()) {
            next.push(path.join(at, e.name));
          } else if (e.isSymbolicLink()) {
            // 指到目录的链接 git 会把目标内容平铺进来，本遍走不到 ⇒ 不可复用；
            // 指到文件的链接只是叶子，不影响 mtime 判据
            const to = await stat(path.join(at, e.name)).catch(() => null);
            if (to?.isDirectory()) {
              blocked = true;
              return;
            }
          }
        }
      }),
    );
    if (blocked) return { maxMtime, blocked: true };
    level = next;
  }
  return { maxMtime, blocked: false };
}

/**
 * 展开一个折叠出来的未跟踪目录：**整段复用**上一份账，或定向重扫这一个目录。
 *
 * 复用判据 = 子树可复用且每个目录的 mtime 都早于 `prev.at - REUSE_SLACK_MS`（见
 * subtreeStateOf）**且**上一份账里真有这一段。否则定向 `git ls-files --others`——
 * 与全量扫用的是同一套 ignore 语义，不做本地 readdir 猜忽略规则。
 *
 * 空目录（readdir 一发就知道）直接给空：定向扫也要几百 ms 起子进程，而这类
 * 「刚清空的临时目录」在 note 仓一次刷新能碰见四五个。
 */
async function expandFolded(
  root: string,
  prev: PrevIndex | null,
  prefix: string,
  dir: string,
  excludeArgs: string[],
): Promise<{ files: string[]; repos: string[] }> {
  const under = `${prefix}${dir}/`;
  const kids = await readdir(path.join(root, dir)).catch(() => null);
  if (kids !== null && kids.length === 0) return { files: [], repos: [] };
  if (prev && prev.truncated !== true) {
    const start = firstIndexOf(prev.files, under);
    const hasPrev = start < prev.files.length && prev.files[start]!.startsWith(under);
    if (hasPrev) {
      const state = await subtreeStateOf(path.join(root, dir));
      if (!state.blocked && state.maxMtime < prev.at - REUSE_SLACK_MS) {
        const files: string[] = [];
        for (let i = start; i < prev.files.length && prev.files[i]!.startsWith(under); i++) {
          files.push(prev.files[i]!.slice(prefix.length));
        }
        return { files, repos: [] };
      }
    }
  }
  const listed = await gitLsFiles(root, ['--others', ...excludeArgs, '--', `:(literal)${dir}/`]);
  const files: string[] = [];
  const repos: string[] = [];
  for (const p of listed ?? []) {
    if (p.endsWith('/')) repos.push(p.slice(0, -1));
    else files.push(p);
  }
  return { files, repos };
}

/** 有并发上限的 map（嵌套仓递归用；不引依赖）。 */
async function mapLimit<T, R>(
  items: readonly T[],
  limit: number,
  fn: (item: T) => Promise<R>,
): Promise<R[]> {
  const out = new Array<R>(items.length);
  let next = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    for (;;) {
      const i = next++;
      if (i >= items.length) return;
      out[i] = await fn(items[i]!);
    }
  });
  await Promise.all(workers);
  return out;
}

/**
 * git 索引 + **仓库边界里的索引**：git 只给仓库边界一个名字，里面的文件得各自进去
 * 列一遍（`--recurse-submodules` 只认 `--cached`/`--stage`，给不了 `--others`，
 * 里面刚建还没 add 的文件正是最想引用的那种）。边界有三种同形的来源——子模块的
 * gitlink、未跟踪的嵌套仓（`--others` 给 `dir/`）、被 ignore 的嵌套仓。前后两种
 * 都是「用户的另一个仓」，不是「该被忽略的文件」，故一律进去列。
 *
 * 增量：`--directory` 把未跟踪目录折叠成一条，展开时**整段复用上一份账**（子树
 * 没动过）或定向重扫那一个目录（见 expandFolded）。嵌套仓本身按用户裁决每次全扫，
 * 但递归改并发（串行十仓 ~2s → 并发 ~0.3s）。
 */
export interface ListViaGitOptions {
  ignoreIgnoredRepos?: boolean;
}

export async function listViaGit(
  root: string,
  prev: PrevIndex | null = null,
  prefix = '',
  excludeArgs: string[] = [],
  skipDir?: (relDir: string) => boolean,
  opts: ListViaGitOptions = {},
): Promise<{ files: string[]; links: string[]; heads: Record<string, string> } | null> {
  // 个人排除文件（.git/info/exclude）里的未跟踪文件也进索引（用户的收纳区，
  // 日常还要引用）——不用 --exclude-standard（它把 info/exclude 也算上），改
  // 显式「各级 .gitignore + 全局 excludesFile」两件套，实测与 standard 同判
  const exclude = excludeArgs.length ? excludeArgs : await excludeArgsCached(root);
  const scan = await scanGit(root, exclude);
  if (!scan) return null;
  const nested = new Set<string>();
  // gitlink 直接认 `--stage` 的 160000 行——不门在 `.gitmodules` 上（子模块可以
  // 没登记进它，avic/aadl-adapter 实测：gitlink 在、.gitmodules 无，门住就进不去）
  for (const p of scan.links) nested.add(p);
  if (!opts.ignoreIgnoredRepos) for (const p of scan.ignoredRepos) nested.add(p);
  const collected: string[] = [...scan.tracked, ...scan.untracked];
  // 折叠出来的未跟踪目录：自己就是仓库边界（没 add 的嵌套仓）→ 递归；否则展开。
  // 并发跑（每个展开都要么走树要么起 git 子进程，串行四五个就是大半秒）
  const expanded = await mapLimit(scan.folded, NESTED_CONCURRENCY, async (p) => ({
    p,
    got: (await hasGitDir(path.join(root, p)))
      ? null
      : await expandFolded(root, prev, prefix, p, exclude),
  }));
  for (const { p, got } of expanded) {
    if (got === null) {
      nested.add(p);
      continue;
    }
    collected.push(...got.files);
    for (const r of got.repos) nested.add(r);
  }
  // 已跟踪的目录型符号链接也当目录（avic/temp 实测：git 记 120000 叶子，但用户眼里
  // 它就是个能进的文件夹）——stat 穿透判型，目标目录的挪进 links 并递归列内容
  const dirLinks = new Set<string>();
  for (const p of scan.symlinks) {
    if (nested.has(p)) continue;
    try {
      if ((await stat(path.join(root, p))).isDirectory()) dirLinks.add(p);
    } catch {
      // 失效链接：留在 files 当叶子，至少名字可见
    }
  }
  // 边界自身不是文件——它由 links 当目录给出，留在 files 里会让同一行出现两次
  const files = [...new Set(collected)]
    .filter((f) => !nested.has(f) && !dirLinks.has(f))
    .filter((f) => !pathSkippedBy(f, skipDir))
    .map((f) => prefix + f);
  const links = [...nested, ...dirLinks]
    .filter((p) => !pathSkippedBy(p, skipDir))
    .map((p) => prefix + p);
  const heads: Record<string, string> = {};
  const inners = await mapLimit([...nested], NESTED_CONCURRENCY, async (p) => {
    const dir = path.join(root, p);
    // 没克隆的子模块（工作区里没有 `.git`）别去问 git：那样的空目录里 `ls-files`
    // 会一路上溯找到外层仓库，把外层文件挂到子模块名下
    if (!(await hasGitDir(dir))) return null;
    const head = await nestedHeadOf(dir);
    const inner = await listViaGit(dir, prev, `${prefix}${p}/`, excludeArgs, skipDir, opts);
    return { p, head, inner };
  });
  for (const r of inners) {
    if (!r) continue;
    if (r.head) heads[`${prefix}${r.p}`] = r.head;
    if (!r.inner) continue;
    files.push(...r.inner.files);
    links.push(...r.inner.links);
    Object.assign(heads, r.inner.heads);
  }
  // 目录链接的内容：目标可能在仓外（temp → 别的仓/普通目录），git/walk 各按其形；
  // 环防护 = 祖先 realpath 集（起点 root 在内，指回根的链接第一次就拦下）。
  // git 对 junction 会把目标内容平铺进 --others（link/inside.ts），与递归结果重复
  // ——递归前先剔掉前缀命中的，递归结果才是权威（含刚建未跟踪的）。
  const ancestors = new Set<string>([await realpath(root).catch(() => root)]);
  for (const p of dirLinks) {
    const dir = path.join(root, p);
    const real = await realpath(dir).catch(() => null);
    if (real === null || ancestors.has(real)) continue;
    ancestors.add(real);
    const withPrefix = `${prefix}${p}/`;
    for (let i = files.length - 1; i >= 0; i--) {
      if (files[i]!.startsWith(withPrefix)) files.splice(i, 1);
    }
    const inner = (await listViaGit(dir, prev, withPrefix, excludeArgs, skipDir, opts)) ?? {
      // walk 给的是相对链接目标的路径，挂回本项目要补前缀
      files: (await listViaWalk(dir, skipDir)).map((f) => withPrefix + f),
      links: [] as string[],
      heads: {} as Record<string, string>,
    };
    files.push(...inner.files);
    links.push(...inner.links);
    Object.assign(heads, inner.heads);
  }
  return { files, links, heads };
}

function pathSkippedBy(rel: string, skipDir?: (relDir: string) => boolean): boolean {
  if (!skipDir) return false;
  const parts = rel.split('/');
  let dir = '';
  for (let i = 0; i < parts.length - 1; i++) {
    dir = dir ? `${dir}/${parts[i]}` : parts[i]!;
    if (skipDir(dir)) return true;
  }
  return false;
}

export async function listViaWalk(
  root: string,
  skipDir?: (relDir: string) => boolean,
): Promise<string[]> {
  const out: string[] = [];
  // 目录型符号链接也递归（用户建链就是为了把别处的目录挂进项目里）；环防护 =
  // 递归链上的祖先 realpath 集（起点 root 也在内：指回根的链接第一次就拦下）——
  // 同一真实目录在本枝出现第二次就不再进去。
  const ancestors = new Set<string>([await realpath(root).catch(() => root)]);
  const walk = async (rel: string): Promise<void> => {
    if (out.length >= MAX_INDEX_FILES) return;
    let entries;
    try {
      entries = await readdir(path.join(root, rel), { withFileTypes: true });
    } catch {
      return; // 读不动的目录（权限 / 竞态删除）跳过，不打断整棵树的枚举
    }
    for (const e of entries) {
      if (out.length >= MAX_INDEX_FILES) return;
      const child = rel ? `${rel}/${e.name}` : e.name;
      if (e.isDirectory() || e.isSymbolicLink()) {
        if (SKIP_DIRS.has(e.name)) continue;
        if (skipDir?.(child)) continue;
        // symlink 穿透判型：目标是目录才递归（文件链接/失效链接落成叶子）
        if (e.isSymbolicLink()) {
          let targetIsDir: boolean;
          try {
            targetIsDir = (await stat(path.join(root, child))).isDirectory();
          } catch {
            targetIsDir = false; // 失效链接：当叶子留着，至少名字可见
          }
          if (!targetIsDir) {
            if (e.name !== '.git') out.push(child);
            continue;
          }
          const real = await realpath(path.join(root, child)).catch(() => null);
          if (real === null || ancestors.has(real)) continue;
          ancestors.add(real);
          try {
            await walk(child);
          } finally {
            ancestors.delete(real);
          }
        } else {
          await walk(child);
        }
      } else if (e.isFile()) {
        // `.git` 文件（worktree / 子模块）不是要看的东西
        if (e.name !== '.git') out.push(child);
      }
    }
  };
  await walk('');
  return out;
}
