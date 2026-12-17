import { useEffect, useRef, useState } from 'react';
import type { ProjectFileEntry } from '@/lib/api';
import { rangePick, togglePick, type PickTarget } from './selection';

export interface FileSelectionState {
  picked: ProjectFileEntry[];
  lines: { start: number; end: number } | null;
  pickAnchor: number | null;
  setPickAnchor: (index: number | null) => void;
  toggleCurrentPick: (entry: ProjectFileEntry) => void;
  togglePicked: (entry: ProjectFileEntry) => void;
  rangePickTo: (rows: readonly ProjectFileEntry[], selected: number, index: number) => void;
  removePicked: (path: string) => void;
  clearPicked: () => void;
  onGutterClick: (line: number) => void;
}

/** 多选 + 行选区域：勾选、Shift 连选、行号起止与选区联动。 */
export function useFileSelection(
  current: ProjectFileEntry | undefined,
  initial: PickTarget | undefined,
): FileSelectionState {
  const [picked, setPicked] = useState<ProjectFileEntry[]>([]);
  const [pickAnchor, setPickAnchor] = useState<number | null>(null);
  /** 行号选区：`anchor` 存的是「已点了起始行、等第二下」；`lines` 是生效的区间。 */
  const [anchor, setAnchor] = useState<number | null>(null);
  const [lines, setLines] = useState<{ start: number; end: number } | null>(null);
  /** 当前因「选了行」而被自动勾上的那条（离开或取消行选区时按它退勾）。 */
  const rangePicked = useRef<string | null>(null);

  // 换一条选中：编辑既有引用时按它带来的行区间先选好。
  // 离开上一条文件 = 它那份行选区没了，勾选跟着退（只引用文件才留着手动勾）。
  useEffect(() => {
    setAnchor(null);
    const was = rangePicked.current;
    rangePicked.current = null;
    if (was) setPicked((p) => p.filter((e) => e.path !== was));
    const keep = current && current.kind === 'file' && current.path === initial?.path ? (initial?.lines ?? null) : null;
    setLines(keep);
    if (keep && current) {
      rangePicked.current = current.path;
      setPicked((p) => (p.some((e) => e.path === current.path) ? p : [...p, current]));
    }
  }, [current?.path, initial]);

  /** 行选区与勾选联动：选上行 ⇒ 自动勾上；取消行 ⇒ 自动取消勾。
   *  「只引用文件」没有行区间可依，仍要手动勾选或空格。 */
  const applyLines = (next: { start: number; end: number } | null): void => {
    setLines(next);
    const cur = current;
    if (!cur || cur.kind !== 'file') return;
    if (next) {
      rangePicked.current = cur.path;
      setPicked((p) => (p.some((e) => e.path === cur.path) ? p : [...p, cur]));
      return;
    }
    const was = rangePicked.current;
    rangePicked.current = null;
    if (was) setPicked((p) => p.filter((e) => e.path !== was));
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
    const on = picked.some((p) => p.path === entry.path);
    if (on && lines && entry.path === current?.path) {
      applyLines(null);
      return;
    }
    setPicked((p) => togglePick(p, entry));
  };

  const togglePicked = (entry: ProjectFileEntry): void => {
    setPicked((p) => togglePick(p, entry));
  };

  const rangePickTo = (rows: readonly ProjectFileEntry[], selected: number, index: number): void => {
    setPicked((p) => rangePick(p, rows, pickAnchor ?? selected, index));
    setPickAnchor(index);
  };

  const removePicked = (path: string): void => {
    setPicked((p) => p.filter((q) => q.path !== path));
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
