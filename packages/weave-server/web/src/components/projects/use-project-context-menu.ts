import { useEffect, useRef, useState } from 'react';
import type { ProjectRow } from '@/lib/api';
import { useMediaQuery } from '@/lib/use-media-query';
import { useBackPop } from '@/lib/back-pop';

/** One open context-menu instance: screen position + target project. */
export interface ProjectMenu {
  x: number;
  y: number;
  project: ProjectRow;
}

/** 触屏长按开菜单的门槛（位移超过它算滑动，不算长按）。 */
const LONG_PRESS_MS = 450;
const LONG_PRESS_SLOP = 8;

/**
 * 项目行右键菜单 / 触屏长按的状态与手势：菜单开合、外点/滚动/Esc 收起、
 * 长按计时与抬手补 click 的吞掉标记。渲染归 ProjectContextMenu。
 */
export function useProjectContextMenu() {
  const finePointer = useMediaQuery('(pointer: fine)');
  const [menu, setMenu] = useState<ProjectMenu | null>(null);
  const menuRef = useRef<HTMLDivElement | null>(null);

  // Any interaction outside the menu closes it (press, another right-click,
  // scroll, Esc). Events INSIDE the menu are left to the item buttons' own
  // onClick (which closes the menu itself): closing here first would flush
  // synchronously mid-dispatch, unmount the button before the delegated
  // listener on <body> runs, and React drops the click on the detached target.
  // 触发用 pointerdown 而非 click：触屏长按开菜单后，抬手还会补一个 click，
  // 那一击会当场把刚开的菜单关掉（pointerdown 不会被补发）。
  useEffect(() => {
    if (!menu) return;
    const close = (e: Event): void => {
      if (menuRef.current?.contains(e.target as Node)) return;
      setMenu(null);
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
  }, [menu]);

  useBackPop(!!menu, () => {
    setMenu(null);
    return true;
  });

  /** 触屏长按 = 右键的等价动作（移动端没有右键这回事）；抬手补的那个 click
   *  要吞掉，否则它顺带点选这个项目（用户要的是菜单里那一项）。 */
  const suppressClick = useRef(false);
  const press = useRef<{ x: number; y: number; timer: number } | null>(null);
  const clearPress = (): void => {
    if (!press.current) return;
    window.clearTimeout(press.current.timer);
    press.current = null;
  };
  const onPressDown = (project: ProjectRow) => (e: React.PointerEvent): void => {
    // 上一轮长按若没等到补发的那个 click，别把这一次的点击也吞了
    suppressClick.current = false;
    if (finePointer || e.button !== 0) return;
    const { clientX: x, clientY: y } = e;
    const timer = window.setTimeout(() => {
      press.current = null;
      suppressClick.current = true;
      setMenu({ x, y, project });
    }, LONG_PRESS_MS);
    press.current = { x, y, timer };
  };
  const onPressMove = (e: React.PointerEvent): void => {
    const p = press.current;
    if (!p) return;
    // 位移即取消：滑动列表 / 拖拽手柄都不是长按
    if (Math.abs(e.clientX - p.x) > LONG_PRESS_SLOP || Math.abs(e.clientY - p.y) > LONG_PRESS_SLOP) {
      clearPress();
    }
  };
  const consumeSuppressedClick = (): boolean => {
    if (!suppressClick.current) return false;
    suppressClick.current = false;
    return true;
  };
  const onContextMenu = (project: ProjectRow, e: React.MouseEvent): void => {
    // 触屏长按也会弹原生菜单：一律压掉，但那条路走长按
    e.preventDefault();
    e.stopPropagation();
    if (!finePointer) return;
    setMenu({ x: e.clientX, y: e.clientY, project });
  };
  const closeMenu = (): void => setMenu(null);

  return {
    finePointer,
    menu,
    menuRef,
    closeMenu,
    onPressDown,
    onPressMove,
    clearPress,
    consumeSuppressedClick,
    onContextMenu,
  };
}

export type ProjectContextMenuController = ReturnType<typeof useProjectContextMenu>;
