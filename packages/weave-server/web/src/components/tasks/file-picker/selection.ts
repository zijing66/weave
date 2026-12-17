import type { ProjectFileEntry } from '@/lib/api';

/** 一条被选中的引用：`ref` 是服务端算好的表达式，其余是胶囊自己留的账。 */
export interface PickItem {
  ref: string;
  target: PickTarget;
}

/** 选中一条之后要贴进输入框的东西：`ref` 是表达式原文，其余是胶囊自己留的账
 *  （编辑那枚胶囊时要能回到这个文件与这段行，前端不去解析表达式）。 */
export interface PickTarget {
  path: string;
  kind: 'file' | 'dir';
  lines?: { start: number; end: number };
}

/** 多选的加入/移出：按路径去重，**保持加入顺序**（落定时胶囊的先后 = 点选先后）。 */
export function togglePick(
  picked: readonly ProjectFileEntry[],
  entry: ProjectFileEntry,
): ProjectFileEntry[] {
  return picked.some((p) => p.path === entry.path)
    ? picked.filter((p) => p.path !== entry.path)
    : [...picked, entry];
}

/** Shift 连选：把 `from`…`to` 之间的行并进来（已在的保持原位，新增的按列表序追加）。 */
export function rangePick(
  picked: readonly ProjectFileEntry[],
  rows: readonly ProjectFileEntry[],
  from: number,
  to: number,
): ProjectFileEntry[] {
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(rows.length - 1, Math.max(from, to));
  const out = [...picked];
  for (let i = lo; i <= hi; i++) {
    const row = rows[i];
    if (row && !out.some((p) => p.path === row.path)) out.push(row);
  }
  return out;
}
