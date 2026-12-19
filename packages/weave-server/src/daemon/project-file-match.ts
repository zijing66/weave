import type { PathRefKind } from '@weavecode/harness';
import { firstIndexOf, type FileIndex, type MatchJob, type MatchResult } from './project-index-types.js';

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

/** 每刀 ~8ms：30 万条全扫是一两百毫秒，一口气跑完这段时间里所有请求（含 SSE 写帧）都得等。 */
const MATCH_SLICE_MS = 8;
const MATCH_YIELD_EVERY = 1024;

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
          rank: s.rank,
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
