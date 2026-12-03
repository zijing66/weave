import { execFile, spawn } from 'node:child_process';
import { lstat, mkdir, readFile, readdir, realpath, rename, stat, writeFile } from 'node:fs/promises';
import { readdirSync, rmSync } from 'node:fs';
import { homedir } from 'node:os';
import path from 'node:path';
import { promisify } from 'node:util';
import type { PathRefKind } from '@weavecode/harness';
import { getIndexDir } from '../db/paths.js';

const execFileAsync = promisify(execFile);

/**
 * 项目文件索引：对话页的路径补全面。**不常驻、不 watch**——打开选择器那一拍
 * （`?fresh=1`）先端核过指纹的旧账（毫秒级）、同时在后台重建，跟进的请求搭在飞
 * 的车拿新账；开着的期间靠 git 指纹（`.git/index`）重验 + 硬窗兜底；**重建
 * 结果落盘**（`<dataDir>/cache/index/<projectId>.json`，可弃档）当下一次进程启动
 * 的 L2，省掉冷启动后第一次补全/粘贴认引用的整棵重建。
 * 理由：重建是事实、watch 是猜测（事件会漏，漏了就永远陈旧），而枚举一个项目
 * 比 Everything 那种枚举整个卷便宜三四个数量级，常驻索引不划算。
 */

/** 索引条目上限：再大就不是「路径补全」该扛的量了，退化成目录浏览。 */
export const MAX_INDEX_FILES = 300_000;

/** 快照格式版本：作废盘上的旧文件，改形状必须递增。 */
export const INDEX_VERSION = 3;

/** 硬窗：到点必重建。**新建的未跟踪文件不动 `.git/index`**（实测），只有这条能兜住。 */
const INDEX_TTL_MS = 30_000;

/** 盘上那份能直接端出去的年纪上限（先服务、不阻塞；过了就重建）。 */
const INDEX_MAX_STALE_MS = 10 * 60_000;

/** 最多留几个项目的索引（大仓库索引按 MB 计）。 */
const MAX_CACHED_PROJECTS = 3;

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

/**
 * 索引的可序列化部分 = **落盘那一份的形状**：枚举结果 + 建它时的根与 git 指纹。
 * 派生出来的东西（小写表、目录子项映射）**不在这层**，读回来现算。
 */
export interface FileIndexSnapshot {
  v: number;
  /** 建索引时的项目根：路径变了这份就不能再用。 */
  root: string;
  /** 建索引的时刻（硬窗从它算）。 */
  at: number;
  /** 那一拍 `.git/index` 的指纹；null = 非 git / 读不到（重验只能靠硬窗）。 */
  stamp: string | null;
  truncated: boolean;
  /** 项目相对路径（正斜杠分隔），升序。 */
  files: string[];
  /** 目录集：由文件路径前缀派生 + 子模块的 gitlink（git 不列目录）。 */
  dirs: string[];
  /** 嵌套仓（子模块/嵌套 git 仓）路径 → 实际 HEAD 短 hash（建索引那一拍读的）。 */
  submodules?: Record<string, string>;
}

/** 一个目录的直接子项（完整相对路径）。排序**等第一次浏览这个目录时再做**：
 *  30 万条上 `localeCompare({numeric:true})` 是每个比较几微秒，建索引时全排一遍要半分钟。 */
export interface DirChildren {
  dirs: string[];
  files: string[];
  sorted: boolean;
}

export interface FileIndex extends FileIndexSnapshot {
  /** `files` 的小写（同下标）：匹配热路径上半条都要对 30 万条跑，不能现算。 */
  lower: string[];
  dirLower: string[];
  /** 目录 → 直接子项：浏览面 O(子项数)，不再扫全索引。 */
  children: Map<string, DirChildren>;
  /** 嵌套仓 HEAD 短 hash（快照缺省 = 旧快照没有这张表，空）。 */
  submodules: Readonly<Record<string, string>>;
}

export interface PathHit {
  path: string;
  kind: PathRefKind;
  /** 命中字符区间 `[起点, 长度]`（对 `path` 而言），供前端高亮。 */
  ranges: [number, number][];
}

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
    if (await hasGitDir(path.join(root, dir))) scan.ignoredRepos.push(dir);
  }
  return scan;
}

/** 增量复用的上一份账（`FileIndex` 与盘上快照都满足这个形状）。 */
export interface PrevIndex {
  files: readonly string[];
  at: number;
  truncated?: boolean;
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

/** 该目录是不是一个仓库的根（`.git` 目录 = 普通仓，`.git` 文件 = worktree / 子模块）。 */
function hasGitDir(dir: string): Promise<boolean> {
  return lstat(path.join(dir, '.git')).then(
    () => true,
    () => false,
  );
}

/** 嵌套仓的实际 HEAD 短 hash（零子进程：HEAD → loose ref → packed-refs）。
 *  读不动（detached 之外的任何意外）返回 null，条目照常在、只是没徽标。 */
async function nestedHeadOf(dir: string): Promise<string | null> {
  try {
    let gitDir = path.join(dir, '.git');
    if (!(await lstat(gitDir)).isDirectory()) {
      const line = /^gitdir:\s*(.+)$/m.exec(await readFile(gitDir, 'utf8'));
      if (!line) return null;
      gitDir = path.resolve(dir, line[1]!.trim());
    }
    const head = (await readFile(path.join(gitDir, 'HEAD'), 'utf8')).trim();
    const sha: string | null = head.startsWith('ref: ')
      ? await (async () => {
          const ref = head.slice(5);
          try {
            return (await readFile(path.join(gitDir, ref), 'utf8')).trim();
          } catch {
            // loose ref 不在 → packed-refs 兜底
            const packed = await readFile(path.join(gitDir, 'packed-refs'), 'utf8');
            const hit = packed.split('\n').find((l) => l.endsWith(` ${ref}`));
            return hit ? hit.slice(0, hit.indexOf(' ')) : null;
          }
        })()
      : head;
    return sha !== null && /^[0-9a-f]{40}$/i.test(sha) ? sha.slice(0, 7) : null;
  } catch {
    return null;
  }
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
async function listViaGit(
  root: string,
  prev: PrevIndex | null = null,
  prefix = '',
  excludeArgs: string[] = [],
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
  for (const p of scan.ignoredRepos) nested.add(p);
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
    .map((f) => prefix + f);
  const links = [...nested, ...dirLinks].map((p) => prefix + p);
  const heads: Record<string, string> = {};
  const inners = await mapLimit([...nested], NESTED_CONCURRENCY, async (p) => {
    const dir = path.join(root, p);
    // 没克隆的子模块（工作区里没有 `.git`）别去问 git：那样的空目录里 `ls-files`
    // 会一路上溯找到外层仓库，把外层文件挂到子模块名下
    if (!(await hasGitDir(dir))) return null;
    const head = await nestedHeadOf(dir);
    const inner = await listViaGit(dir, prev, `${prefix}${p}/`, excludeArgs);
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
    const inner = (await listViaGit(dir, prev, withPrefix, excludeArgs)) ?? {
      // walk 给的是相对链接目标的路径，挂回本项目要补前缀
      files: (await listViaWalk(dir)).map((f) => withPrefix + f),
      links: [] as string[],
      heads: {} as Record<string, string>,
    };
    files.push(...inner.files);
    links.push(...inner.links);
    Object.assign(heads, inner.heads);
  }
  return { files, links, heads };
}

async function listViaWalk(root: string): Promise<string[]> {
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

/**
 * git 指纹：`.git/index` 的 mtime + 大小。**新建未跟踪文件不动它**（实测），所以它管
 * 「commit / 切分支 / checkout」这类立刻可感的变动，未跟踪的新建仍由硬窗兜。
 * `.git` 是文件（worktree / 子模块）时按里面那行 `gitdir:` 找过去。
 */
async function gitStamp(root: string): Promise<string | null> {
  try {
    let gitDir = path.join(root, '.git');
    if (!(await lstat(gitDir)).isDirectory()) {
      const line = /^gitdir:\s*(.+)$/m.exec(await readFile(gitDir, 'utf8'));
      if (!line) return null;
      gitDir = path.resolve(root, line[1]!.trim());
    }
    const s = await stat(path.join(gitDir, 'index'));
    return `${s.mtimeMs}:${s.size}`;
  } catch {
    return null; // 没 .git / 刚 init 还没 add 过任何东西
  }
}

/** 枚举 → 快照（这一层只落可序列化的东西）。`prev` 给出时走增量（见 expandFolded）。 */
async function enumerateIndex(root: string, prev: PrevIndex | null): Promise<FileIndexSnapshot> {
  const fromGit = await listViaGit(root, prev);
  const files = fromGit?.files ?? (await listViaWalk(root));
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

const cache = new Map<number, FileIndex>();
const inflight = new Map<number, Promise<FileIndex>>();

/** 落盘根（测试注入临时目录；生产 = `<dataDir>/cache/index`）。 */
let indexRoot: string | null = null;

/** 测试用：把落盘根改到临时目录（null = 回到生产口径）。 */
export function setFileIndexRoot(dir: string | null): void {
  indexRoot = dir;
}

function indexPathOf(projectId: number): string {
  return path.join(indexRoot ?? getIndexDir(), `${projectId}.json`);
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
  const file = indexPathOf(projectId);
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
    const snap = JSON.parse(await readFile(indexPathOf(projectId), 'utf8')) as FileIndexSnapshot;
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
    return null;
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
  const clean = dir.replace(/^\/+|\/+$/g, '');
  const abs = clean ? path.join(root, clean) : root;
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
  const clean = dir.replace(/^\/+|\/+$/g, '');
  // 从当前目录向上找最近 `.git`（目录 = 普通仓，文件 = worktree/子模块同判），
  // 不越过项目根——根外不是 weave 的浏览范围
  let repoRoot: string | null = null;
  let relBase = clean;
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

/** 三档排序：名字前缀 > 名字包含 > 名字子序列；同档短的靠前。
 *  只认条目自己的名字——路径段命中不算（用户裁决：匹配叶子节点的名称）。 */
function rankOf(base: string, q: string): number {
  if (base.startsWith(q)) return 3;
  if (base.includes(q)) return 2;
  return isSubsequence(base, q) ? 1 : -1;
}

function isSubsequence(hay: string, needle: string): boolean {
  let i = 0;
  for (let j = 0; j < hay.length && i < needle.length; j++) {
    if (hay[j] === needle[i]) i++;
  }
  return i === needle.length;
}

/** 命中区间：恒落在名字段上（匹配只认名字），供前端上色。 */
function rangesOf(original: string, rank: number, q: string): [number, number][] {
  const baseAt = original.lastIndexOf('/') + 1;
  const base = original.slice(baseAt).toLowerCase();
  if (rank === 3 || rank === 2) {
    const at = base.indexOf(q);
    return at < 0 ? [] : [[baseAt + at, q.length]];
  }
  const out: [number, number][] = [];
  let i = 0;
  for (let j = 0; j < base.length && i < q.length; j++) {
    if (base[j] === q[i]) {
      out.push([baseAt + j, 1]);
      i++;
    }
  }
  return out;
}

interface Candidate {
  path: string;
  kind: PathRefKind;
  rank: number;
  len: number;
}

/** 排序口径：档位高的在前，同档短的在前（更可能是要的那个），再按路径升序。 */
function compareHits(a: Candidate, b: Candidate): number {
  return b.rank - a.rank || a.len - b.len || a.path.localeCompare(b.path);
}

export interface MatchResult {
  hits: PathHit[];
  /** 命中数；`capped` 时是「至少这么多」（提前收工，没再往下数）。 */
  total: number;
  /** 满档即停：后面同档的命中用户本来就翻不到，不必扫完。 */
  capped: boolean;
}

export interface MatchJob {
  /** 跑一小刀（约 `budgetMs`）；true = 完事。 */
  step(budgetMs: number): boolean;
  result(): MatchResult;
}

/** 每刀 ~8ms：30 万条全扫是一两百毫秒，一口气跑完这段时间里所有请求（含 SSE 写帧）都得等。 */
const MATCH_SLICE_MS = 8;
const MATCH_YIELD_EVERY = 1024;

/** 排序数组里 `dir/` 前缀段的起点（二分；'' = 全量从 0 起）。
 *  数组按原始串排序，前缀类在字典序里连续——比较也用原始串，别小写。 */
function firstIndexOf(sorted: readonly string[], prefix: string): number {
  if (!prefix) return 0;
  let lo = 0;
  let hi = sorted.length;
  while (lo < hi) {
    const mid = (lo + hi) >> 1;
    if (sorted[mid]! < prefix) lo = mid + 1;
    else hi = mid;
  }
  return lo;
}

/**
 * 模糊匹配 top `limit`（文件与目录同池竞争），范围 = `dir` 子树（'' = 全项目；
 * 排序数组里 `dir/` 前缀是连续段，二分进段、出段即停）。分刀形态：调用方在刀与
 * 刀之间让出事件循环。`limit` 满且最差那条已是最高档时直接收工——再扫也挤不进榜。
 */
export function startMatch(index: FileIndex, query: string, limit: number, dir = ''): MatchJob {
  const q = query.trim().toLowerCase();
  const prefix = dir ? `${dir}/` : '';
  const best: Candidate[] = [];
  let phase: 'files' | 'dirs' | 'done' = q && limit > 0 ? 'files' : 'done';
  let at = 0;
  let seen = 0;
  let capped = false;

  const offer = (p: string, kind: PathRefKind): void => {
    const base = p.slice(p.lastIndexOf('/') + 1).toLowerCase();
    const rank = rankOf(base, q);
    if (rank < 0) return;
    seen++;
    const c: Candidate = { path: p, kind, rank, len: p.length };
    if (best.length === limit && compareHits(c, best[limit - 1]!) >= 0) return;
    const full = best.length === limit;
    // 满档时新来的顶掉最差那条，再往前冒泡到位
    let i = full ? limit - 1 : best.length;
    if (full) best[limit - 1] = c;
    else best.push(c);
    while (i > 0 && compareHits(c, best[i - 1]!) < 0) {
      best[i] = best[i - 1]!;
      i--;
    }
    best[i] = c;
  };

  return {
    step(budgetMs: number): boolean {
      const deadline = Date.now() + budgetMs;
      let ticks = 0;
      while (phase !== 'done') {
        const paths = phase === 'files' ? index.files : index.dirs;
        const kind: PathRefKind = phase === 'files' ? 'file' : 'dir';
        if (at === 0) at = firstIndexOf(paths, prefix);
        while (at < paths.length) {
          const p = paths[at]!;
          if (prefix && !p.startsWith(prefix)) break;
          offer(p, kind);
          at++;
          if (best.length === limit && best[limit - 1]!.rank === 3) {
            capped = true;
            phase = 'done';
            return true;
          }
          if ((++ticks & (MATCH_YIELD_EVERY - 1)) === 0 && Date.now() > deadline) return false;
        }
        at = 0;
        phase = phase === 'files' ? 'dirs' : 'done';
      }
      return true;
    },
    result(): MatchResult {
      // 命中区间只为真的会下发的那几条算：宽查询（`src`）能命中整个子树，逐条去算
      // 区间就是白烧——被 limit 切掉的没人看。
      return {
        hits: best.map((s) => ({
          path: s.path,
          kind: s.kind,
          ranges: rangesOf(s.path, s.rank, q),
        })),
        total: capped ? best.length : seen,
        capped,
      };
    },
  };
}

/** 模糊匹配 top `limit`（`dir` 子树内）：分刀跑完，刀与刀之间让出事件循环。 */
export async function matchPaths(
  index: FileIndex,
  query: string,
  limit: number,
  dir = '',
): Promise<MatchResult> {
  const job = startMatch(index, query, limit, dir);
  while (!job.step(MATCH_SLICE_MS)) await new Promise<void>((resolve) => setImmediate(resolve));
  return job.result();
}
