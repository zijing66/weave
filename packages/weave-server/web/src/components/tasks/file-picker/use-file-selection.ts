import { useEffect, useRef, useState } from 'react';
import type { ProjectFileEntry } from '@/lib/api';
import { pickKey, rangePick, togglePick, type PickTarget, type PickedEntry } from './selection';

export interface FileSelectionState {
  picked: PickedEntry[];
  lines: { start: number; end: number } | null;
  pickAnchor: number | null;
  setPickAnchor: (index: number | null) => void;
  toggleCurrentPick: (entry: ProjectFileEntry) => void;
  togglePicked: (entry: ProjectFileEntry) => void;
  rangePickTo: (rows: readonly ProjectFileEntry[], selected: number, index: number) => void;
  removePicked: (key: string) => void;
  clearPicked: () => void;
  onGutterClick: (line: number) => void;
}

/** 多选 + 行选区域：勾选、Shift 连选、行号起止与选区联动。
 *  身份键 = projectId + rootId + path：同名文件跨项目不串、已选跨项目保留。 */
export function useFileSelection(
  current: ProjectFileEntry | undefined,
  initial: PickTarget | undefined,
  identity: { projectId: number; rootId: string },
): FileSelectionState {
  const { projectId, rootId } = identity;
  const withId = (e: ProjectFileEntry): PickedEntry => ({ ...e, projectId, rootId });
  const [picked, setPicked] = useState<PickedEntry[]>([]);
  const [pickAnchor, setPickAnchor] = useState<number | null>(null);
  /** 行号选区：`anchor` 存的是「已点了起始行、等第二下」；`lines` 是生效的区间。 */
  const [anchor, setAnchor] = useState<number | null>(null);
  const [lines, setLines] = useState<{ start: number; end: number } | null>(null);
  /** 当前因「选了行」而被自动勾上的那条（离开或取消行选区时按它退勾）。 */
  const rangePicked = useRef<string | null>(null);

  const cur = current ? withId(current) : null;
  const curKey = cur ? pickKey(cur) : '';
  const initialMatches =
    current && current.kind === 'file' && current.path === initial?.path &&
    (initial.projectId == null || initial.projectId === projectId) &&
    (initial.rootId == null || initial.rootId === rootId);

  // 换一条选中：编辑既有引用时按它带来的行区间先选好。
  // 离开上一条文件 = 它那份行选区没了，勾选跟着退（只引用文件才留着手动勾）。
  useEffect(() => {
    setAnchor(null);
    const was = rangePicked.current;
    rangePicked.current = null;
    if (was) setPicked((p) => p.filter((e) => pickKey(e) !== was));
    const keep = initialMatches ? (initial?.lines ?? null) : null;
    setLines(keep);
    if (keep && cur) {
      rangePicked.current = curKey;
      setPicked((p) => (p.some((e) => pickKey(e) === curKey) ? p : [...p, cur]));
    }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [curKey, initial, projectId, rootId]);

  /** 行选区与勾选联动：选上行 ⇒ 自动勾上；取消行 ⇒ 自动取消勾。
   *  「只引用文件」没有行区间可依，仍要手动勾选或空格。 */
  const applyLines = (next: { start: number; end: number } | null): void => {
    setLines(next);
    if (!cur || cur.kind !== 'file') return;
    if (next) {
      rangePicked.current = curKey;
      setPicked((p) => (p.some((e) => pickKey(e) === curKey) ? p : [...p, cur]));
      return;
    }
    const was = rangePicked.current;
    rangePicked.current = null;
    if (was) setPicked((p) => p.filter((e) => pickKey(e) !== was));
  };

  /** 行号点击：第一下起、第二下止（同一行就是单行引用）；再点同一个起点 = 取消。 */
  const onGutterClick = (n: number): void => {
    if (anchor == null) {
      if (lines && lines.start === n && lines.end === n) {
        applyLines(null);
        return;
      }
      setAnchor(n);
      applyLines({ start: n, end: n });
      return;
    }
    setAnchor(null);
    // 起点上再点一下 = 不要这段行了（勾选随之退掉）
    if (anchor === n) {
      applyLines(null);
      return;
    }
    applyLines({ start: Math.min(anchor, n), end: Math.max(anchor, n) });
  };

  /** 勾选/取消一条。取消的正是带行选区的那条 ⇒ 行选区跟着退（两处手势同一口径）。 */
  const toggleCurrentPick = (entry: ProjectFileEntry): void => {
    const target = withId(entry);
    const on = picked.some((p) => pickKey(p) === pickKey(target));
    if (on && lines && pickKey(target) === curKey) {
      applyLines(null);
      return;
    }
    setPicked((p) => togglePick(p, target));
  };

  const togglePicked = (entry: ProjectFileEntry): void => {
    setPicked((p) => togglePick(p, withId(entry)));
  };

  const rangePickTo = (rows: readonly ProjectFileEntry[], selected: number, index: number): void => {
    setPicked((p) => rangePick(p, rows.map(withId), pickAnchor ?? selected, index));
    setPickAnchor(index);
  };

  const removePicked = (key: string): void => {
    setPicked((p) => p.filter((q) => pickKey(q) !== key));
  };

  const clearPicked = (): void => setPicked([]);

  return {
    picked,
    lines,
    pickAnchor,
    setPickAnchor,
    toggleCurrentPick,
    togglePicked,
    rangePickTo,
    removePicked,
    clearPicked,
    onGutterClick,
  };
}
