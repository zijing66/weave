import { useEffect, useRef, useState } from 'react';
import type { ProjectFileEntry, ProjectRow } from '@/lib/api';
import { projectFileDragUrl, warmFileDrag } from '@/lib/file-drag';
import { LONG_PRESS_MS, LONG_PRESS_SLOP } from './helpers';

export interface RowMenuState {
  x: number;
  y: number;
  entry: ProjectFileEntry;
}

/** 行右键菜单（桌面右键 / 触屏长按）与其长按手势状态。 */
export function useRowMenu({
  activeProjectId,
  finePointer,
}: {
  activeProjectId: number;
  finePointer: boolean;
}) {
  const [rowMenu, setRowMenu] = useState<RowMenuState | null>(null);
  const rowMenuRef = useRef<HTMLDivElement | null>(null);
  /** 抬手补的那个 click 要吞掉，否则它顺带改选中。 */
  const suppressRowClick = useRef(false);
  const rowPress = useRef<{ x: number; y: number; timer: number } | null>(null);

  const clearRowPress = (): void => {
    if (!rowPress.current) return;
    window.clearTimeout(rowPress.current.timer);
    rowPress.current = null;
  };

  const openRowMenu = (entry: ProjectFileEntry, x: number, y: number): void => {
    setRowMenu({ x, y, entry });
  };

  /** 行右键菜单：桌面右键直开；触屏长按等价（粗指针才挂，位移即取消——滑动
   *  列表不是长按）。 */
  const onRowPointerDown = (entry: ProjectFileEntry) => (e: React.PointerEvent): void => {
    suppressRowClick.current = false;
    // 拖出预热（dragstart 后 DataTransfer 只读，字节必须提前在手）
    if (entry.kind === 'file') warmFileDrag(projectFileDragUrl(activeProjectId, entry.path));
    if (finePointer || e.button !== 0) return;
    const { clientX: x, clientY: y } = e;
    const timer = window.setTimeout(() => {
      rowPress.current = null;
      suppressRowClick.current = true;
      // 触屏长按浏览器会顺带起文字选区：菜单弹出前清掉，菜单里不留蓝影
      window.getSelection()?.removeAllRanges();
      openRowMenu(entry, x, y);
    }, LONG_PRESS_MS);
    rowPress.current = { x, y, timer };
  };

  const onRowPointerMove = (e: React.PointerEvent): void => {
    const p = rowPress.current;
    if (!p) return;
    if (Math.abs(e.clientX - p.x) > LONG_PRESS_SLOP || Math.abs(e.clientY - p.y) > LONG_PRESS_SLOP) {
      clearRowPress();
    }
  };

  /** 项目行长按/右键 = 同款菜单（项目根当作一条目录条目，「复制绝对路径」即根路径）。 */
  const onProjPointerDown = (p: ProjectRow) => (e: React.PointerEvent): void => {
    suppressRowClick.current = false;
    if (finePointer || e.button !== 0) return;
    const { clientX: x, clientY: y } = e;
    const timer = window.setTimeout(() => {
      rowPress.current = null;
      suppressRowClick.current = true;
      openRowMenu({ kind: 'dir', name: p.name, path: p.path }, x, y);
    }, LONG_PRESS_MS);
    rowPress.current = { x, y, timer };
  };

  // 菜单开着时点外面 / 滚动 / Esc / 再右键即关（ProjectList 同款：菜单内的事件
  // 留给条目自己的 onClick，这里先关会在派发中途卸载条目、React 丢掉那一击）。
  useEffect(() => {
    if (!rowMenu) return;
    const close = (e: Event): void => {
      if (rowMenuRef.current?.contains(e.target as Node)) return;
      setRowMenu(null);
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('contextmenu', close, true);
    window.addEventListener('scroll', close, { capture: true, passive: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('contextmenu', close, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [rowMenu]);

  return {
    rowMenu,
    rowMenuRef,
    closeRowMenu: () => setRowMenu(null),
    suppressRowClick,
    openRowMenu,
    onRowPointerDown,
    onRowPointerMove,
    onProjPointerDown,
    clearRowPress,
  };
}
