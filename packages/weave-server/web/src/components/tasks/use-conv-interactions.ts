import {
  useEffect,
  useLayoutEffect,
  useRef,
  type MutableRefObject,
  type RefObject,
} from 'react';
import { useBackPop } from '@/lib/back-pop';
import type { ConvMenu } from './conv-widgets';

/**
 * 对话面板的交互层：ESC/返回键逐层退（菜单 → 多选 → 确认 → 全屏 → 最小化）、
 * 活动面板返回层、菜单与生成中展开面的外点关闭、多选切换的视口补偿。
 */
export function useConvInteractions(deps: {
  minimized: boolean;
  menu: ConvMenu | null;
  setMenu: (menu: ConvMenu | null) => void;
  sendKeyMenu: boolean;
  setSendKeyMenu: (open: boolean) => void;
  selecting: boolean;
  setSelecting: (selecting: boolean) => void;
  setPicked: (picked: ReadonlySet<string>) => void;
  confirmMode: boolean;
  setConfirmMode: (open: boolean) => void;
  confirming: boolean;
  setConfirming: (open: boolean) => void;
  fullscreen: boolean;
  toggleFullscreen: () => void;
  onMinimize?: () => void;
  coarse: boolean;
  activityOpen: boolean;
  setActivityOpen: (open: boolean) => void;
  activityMobileBackRef: MutableRefObject<(() => boolean) | null>;
  liveOpen: boolean;
  setLiveOpen: (open: boolean) => void;
  lastAnchor: MutableRefObject<{ key: string; offset: number } | null>;
  threadRef: RefObject<HTMLDivElement | null>;
}) {
  const {
    minimized,
    menu,
    setMenu,
    sendKeyMenu,
    setSendKeyMenu,
    selecting,
    setSelecting,
    setPicked,
    confirmMode,
    setConfirmMode,
    confirming,
    setConfirming,
    fullscreen,
    toggleFullscreen,
    onMinimize,
    coarse,
    activityOpen,
    setActivityOpen,
    activityMobileBackRef,
    liveOpen,
    setLiveOpen,
    lastAnchor,
    threadRef,
  } = deps;

  // 多选切换的视口补偿：进/出多选会把过程输出叠层整叠摊平（或收回成叠），
  // 对话中部布局剧变而滚动位置不动 → 视口跳到错误的气泡。摊平后的首拍把
  // 切换前记的锚（视口顶那条气泡）滚回原位——锚不在已加载窗口（清空勾选等）
  // 就不动，交贴底缺省。
  const selectingPrev = useRef(false);
  useLayoutEffect(() => {
    if (selecting === selectingPrev.current) return;
    selectingPrev.current = selecting;
    const a = lastAnchor.current;
    if (!a) return;
    requestAnimationFrame(() => {
      const node = threadRef.current?.querySelector(
        `[data-conv-anchor="${CSS.escape(a.key)}"]`,
      );
      const el = threadRef.current;
      if (!el || !node) return;
      el.scrollTop =
        node.getBoundingClientRect().top - el.getBoundingClientRect().top + el.scrollTop - a.offset;
    });
  }, [selecting, lastAnchor, threadRef]);

  // Esc 逐层退：右键菜单 → 多选态 → 关闭确认 → 最小化（一层层退出，不一把关掉）。
  // 挂起中不挂这个监听：几扇对话同时存活时，只有露着的那扇该吃 ESC。
  useEffect(() => {
    if (minimized) return;
    const onKey = (e: KeyboardEvent): void => {
      if (e.key !== 'Escape') return;
      if (menu) setMenu(null);
      else if (sendKeyMenu) setSendKeyMenu(false);
      else if (selecting) {
        setSelecting(false);
        setPicked(new Set());
      } else if (confirmMode) setConfirmMode(false);
      else if (confirming) setConfirming(false);
      // 全屏优先于挂起：ESC 先把全屏退回去，再按一次才收面板
      else if (fullscreen) toggleFullscreen();
      else onMinimize?.();
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [
    menu,
    sendKeyMenu,
    selecting,
    confirmMode,
    confirming,
    fullscreen,
    minimized,
    onMinimize,
    setMenu,
    setSelecting,
    setPicked,
    setSendKeyMenu,
    toggleFullscreen,
  ]);

  // 移动端返回键/侧滑逐层退：与 ESC 同一顺序（挂起中的扇子不吃返回——只有露着
  // 的那扇该退；嵌入形态没有「挂起」这回事，恒挂）。文件选择器/大图/改动汇总/
  // 旁路会话是各自挂层的弹窗（后挂的先退），不在这条链里。
  useBackPop(!minimized, () => {
    if (menu) {
      setMenu(null);
      return true;
    }
    if (selecting) {
      setSelecting(false);
      setPicked(new Set());
      return true;
    }
    if (confirmMode) {
      setConfirmMode(false);
      return true;
    }
    if (confirming) {
      setConfirming(false);
      return true;
    }
    if (fullscreen) {
      toggleFullscreen();
      return true;
    }
    onMinimize?.();
    return true;
  });

  // 活动面板（触屏 modal）：单独挂层——后挂的先退。返回层级（spec §2.3）：
  // 详情下钻时第一次返回回列表（面板通过 mobileBackRef 登记），列表态返回才关面板。
  // 窄窗桌面走 inline 块（不占返回层）。
  useBackPop(coarse && activityOpen, () => {
    if (activityMobileBackRef.current?.()) return true;
    setActivityOpen(false);
    return true;
  });

  // 菜单外点一下就关（并吞掉这一下：否则同一击会顺手把整扇弹窗关掉）
  useEffect(() => {
    if (!menu) return;
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-conv-menu]')) return;
      e.stopPropagation();
      setMenu(null);
    };
    const close = (): void => setMenu(null);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('contextmenu', dismiss, true);
    window.addEventListener('wheel', close, { capture: true, passive: true });
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('contextmenu', dismiss, true);
      window.removeEventListener('wheel', close, true);
      window.removeEventListener('resize', close);
    };
  }, [menu, setMenu]);

  // 展开面外点一下就收（与菜单同一范式：pointerdown capture 吞掉这一击，滚轮/
  // 缩放也收）——面板自身 onClick stopPropagation，内部滚动不误关。
  useEffect(() => {
    if (!liveOpen) return;
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-live-panel]')) return;
      e.stopPropagation();
      setLiveOpen(false);
    };
    const close = (): void => setLiveOpen(false);
    window.addEventListener('pointerdown', dismiss, true);
    window.addEventListener('wheel', close, { capture: true, passive: true });
    window.addEventListener('resize', close);
    return () => {
      window.removeEventListener('pointerdown', dismiss, true);
      window.removeEventListener('wheel', close, true);
      window.removeEventListener('resize', close);
    };
  }, [liveOpen, setLiveOpen]);
}
