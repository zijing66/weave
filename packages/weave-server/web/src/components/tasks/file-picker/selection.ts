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
  /** 跨项目引用：来源项目与工作区根（缺省 = 会话所属项目/main）。 */
  projectId?: number;
  rootId?: string;
}

/** 已选条目带项目身份（跨项目同名文件不能靠相对 path 当同一枚）。 */
export type PickedEntry = ProjectFileEntry & { projectId: number; rootId: string };

/** 跨项目选择器的项目候选项（受 caller scope 过滤；不可用项置灰）。 */
export interface PickerProject {
  projectId: number;
  name: string;
  rootId: string;
  rootLabel?: string;
  available: boolean;
}

/** 条目的身份键：`projectId + rootId + path`（普通会话 projectId 缺省按 0 处理）。 */
export function pickKey(e: { path: string; projectId?: number; rootId?: string }): string {
  return `${e.projectId ?? 0}|${e.rootId ?? 'main'}|${e.path}`;
}

/** 多选的加入/移出：按身份键去重，**保持加入顺序**（落定时胶囊的先后 = 点选先后）。 */
export function togglePick<T extends { path: string; projectId?: number; rootId?: string }>(
  picked: readonly T[],
  entry: T,
): T[] {
  const key = pickKey(entry);
  return picked.some((p) => pickKey(p) === key)
    ? picked.filter((p) => pickKey(p) !== key)
    : [...picked, entry];
}

/** Shift 连选：把 `from`…`to` 之间的行并进来（已在的保持原位，新增的按列表序追加）。 */
export function rangePick<T extends { path: string; projectId?: number; rootId?: string }>(
  picked: readonly T[],
  rows: readonly T[],
  from: number,
  to: number,
): T[] {
  const lo = Math.max(0, Math.min(from, to));
  const hi = Math.min(rows.length - 1, Math.max(from, to));
  const out = [...picked];
  for (let i = lo; i <= hi; i++) {
    const row = rows[i];
    if (row && !out.some((p) => pickKey(p) === pickKey(row))) out.push(row);
  }
  return out;
}
