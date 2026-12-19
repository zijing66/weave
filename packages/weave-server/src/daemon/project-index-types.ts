import type { PathRefKind } from '@weavecode/harness';

/** 索引条目上限：再大就不是「路径补全」该扛的量了，退化成目录浏览。 */
export const MAX_INDEX_FILES = 300_000;

/** 快照格式版本：作废盘上的旧文件，改形状必须递增。 */
export const INDEX_VERSION = 3;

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
  /** 匹配质量档（3 前缀 / 2 包含 / 1 子序列），跨项目合并排序用。 */
  rank: number;
}

/** 增量复用的上一份账（`FileIndex` 与盘上快照都满足这个形状）。 */
export interface PrevIndex {
  files: readonly string[];
  at: number;
  truncated?: boolean;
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

/** 排序数组里 `dir/` 前缀段的起点（二分；'' = 全量从 0 起）。
 *  数组按原始串排序，前缀类在字典序里连续——比较也用原始串，别小写。 */
export function firstIndexOf(sorted: readonly string[], prefix: string): number {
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
