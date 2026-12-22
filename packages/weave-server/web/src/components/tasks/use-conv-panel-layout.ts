import {
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
  type PointerEvent as ReactPointerEvent,
  type RefObject,
} from 'react';

/** 输入框高度（行数）：分界线可拖（拖动 = 调对话区大小），2~20 行，localStorage 记住；
 *  拖拽时另按面板实测高度动态封顶——对话区至少留 {@link MIN_CONV_PX}，挤不没。 */
const INPUT_ROWS_MIN = 2;
const INPUT_ROWS_MAX = 20;
/** 一行的高度（px）：拖拽位移换算行数用，与 textarea 的实际行高同量级。 */
export const INPUT_ROW_PX = 16;
/** 拖拽时对话区的保底高度（px）：输入区再能吃，也不许把对话区挤到看不见。 */
const MIN_CONV_PX = 120;

/** 发送快捷键：`ctrl-enter` = Ctrl+Enter 发送 / Enter 换行；`enter` = 反过来。
 *  全局偏好，localStorage 记住（与输入框行数同一口径）。 */
export type SendKeyMode = 'ctrl-enter' | 'enter';
const SEND_KEY_KEY = 'weave:conv-send-key';
const sendKeyOf = (): SendKeyMode =>
  localStorage.getItem(SEND_KEY_KEY) === 'enter' ? 'enter' : 'ctrl-enter';

/** 活动分界的拖拽域（百分比记忆，横纵各一份）：右侧列记宽占比、底部块记高
 *  占比——面板 resized 后占比仍成立。钳制：对话区保底（MIN_CONV_PX / 40%）。 */
const ACT_W_KEY = 'weave:conv-activity-w';
const ACT_H_KEY = 'weave:conv-activity-h';
const pctOf = (v: string | null, dflt: number): number => {
  const n = Number(v);
  return Number.isFinite(n) && n >= 15 && n <= 70 ? n : dflt;
};

/**
 * 对话面板的布局域：面板宽度观测（活动列横纵判据）、活动列分界拖拽（宽/高占比
 * 记忆）、输入框行数拖拽、发送键序偏好与菜单、ESC/Ctrl+C 冷却。全部是 UI 态与
 * DOM 手势，不拉数据。
 */
export function useConvPanelLayout(deps: {
  panelRef: RefObject<HTMLDivElement | null>;
  threadRef: RefObject<HTMLDivElement | null>;
}) {
  const { panelRef, threadRef } = deps;

  /** 对话面板自身宽度（ResizeObserver 观测 panelRef）：活动列横纵的判据——
   *  浮窗拖窄 / 嵌入右栏不宽时视口再宽也该落底部，按视口判会挤占对话区
   *  （2026-12-04 用户截图实测）。640px = 右列 320px + 对话可读下限。 */
  const [panelWide, setPanelWide] = useState<boolean | null>(null);
  useLayoutEffect(() => {
    const el = panelRef.current;
    if (!el || typeof ResizeObserver === 'undefined') {
      setPanelWide((prev) => prev ?? true);
      return;
    }
    // 只认 clientWidth 一把尺（CSS px，根 zoom 不改布局值）：gBCR 是视觉 px、
    // contentRect 不含 padding——两把尺对 640 各判各的，正是首帧「先纵后横」闪动。
    const apply = (): void => setPanelWide(el.clientWidth >= 640);
    // 首帧 paint 前同步量一次：初值不猜方向。
    apply();
    const ro = new ResizeObserver(() => apply());
    ro.observe(el);
    return () => ro.disconnect();
  }, [panelRef]);

  const [actW, setActW] = useState<number>(() => pctOf(localStorage.getItem(ACT_W_KEY), 32));
  const [actH, setActH] = useState<number>(() => pctOf(localStorage.getItem(ACT_H_KEY), 35));
  const actGrip = useRef<{ x: number; y: number; w: number; h: number; pw: number; ph: number } | null>(null);
  const onActGripDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const asideEl = e.currentTarget.parentElement as HTMLElement | null;
    const aside = asideEl?.getBoundingClientRect();
    // 百分比基准是 flex 容器 .conv-activity-split 的内容盒（不是带 padding 的面板壳），
    // 否则换算值在窄拖拽里对不上 CSS 实际宽度而出现死区。
    const split = asideEl?.parentElement?.getBoundingClientRect();
    actGrip.current = {
      x: e.clientX,
      y: e.clientY,
      w: aside?.width ?? 0,
      h: aside?.height ?? 0,
      pw: split?.width ?? 1,
      ph: split?.height ?? 1,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onActGripMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const g = actGrip.current;
    if (!g) return;
    if (panelWide) {
      // 右侧列：手柄拖左 = 变宽。占面板宽的百分比，钳 [15, 55]。
      const wPct = ((g.w - (e.clientX - g.x)) / g.pw) * 100;
      setActW(Math.min(55, Math.max(15, Math.round(wPct * 10) / 10)));
    } else {
      // 底部块：手柄拖上 = 变高。占面板高的百分比，钳 [15, 60]。
      const hPct = ((g.h - (e.clientY - g.y)) / g.ph) * 100;
      setActH(Math.min(60, Math.max(15, Math.round(hPct * 10) / 10)));
    }
  };
  const onActGripUp = (): void => {
    if (!actGrip.current) return;
    actGrip.current = null;
    try {
      localStorage.setItem(ACT_W_KEY, String(actW));
      localStorage.setItem(ACT_H_KEY, String(actH));
    } catch {
      // 隐私模式禁写：本次会话有效
    }
  };

  const [inputRows, setInputRows] = useState<number>(() => {
    const v = Number(localStorage.getItem('weave:conv-input-rows'));
    return Number.isFinite(v) && v > 0
      ? Math.min(INPUT_ROWS_MAX, Math.max(INPUT_ROWS_MIN, v))
      : INPUT_ROWS_MIN;
  });
  useEffect(() => localStorage.setItem('weave:conv-input-rows', String(inputRows)), [inputRows]);
  const rowsGrip = useRef<{ y: number; rows: number; chrome: number } | null>(null);
  /** 分界线拖拽（调对话区大小，等价于反向调输入框行数）：向上拖 = 输入框变高、
   *  对话区让位；**上限按拖拽起点实测**——面板高 − 对话保底 − 输入区其余（控制行/
   *  头部/边距，起点量一次）⇒ 输入框最多能让到几行。死值 20 行在矮面板里会把对话
   *  挤没；算错则怎么拖都被钳在原地（2026-11-11 用户实测「拖动没效果」两连）。 */
  const onRowsDown = (e: ReactPointerEvent<HTMLDivElement>): void => {
    let chrome = 0;
    const panel = panelRef.current;
    const conv = threadRef.current;
    if (panel && conv) {
      chrome = panel.offsetHeight - conv.clientHeight - (inputRows * INPUT_ROW_PX + 12);
    }
    rowsGrip.current = { y: e.clientY, rows: inputRows, chrome };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onRowsMove = (e: ReactPointerEvent<HTMLDivElement>): void => {
    const g = rowsGrip.current;
    if (!g) return;
    const rows = g.rows + Math.round((g.y - e.clientY) / INPUT_ROW_PX);
    let max = INPUT_ROWS_MAX;
    if (g.chrome > 0 || panelRef.current) {
      const panelH = panelRef.current?.offsetHeight ?? 0;
      max = Math.max(
        INPUT_ROWS_MIN,
        Math.floor((panelH - MIN_CONV_PX - g.chrome) / INPUT_ROW_PX),
      );
    }
    setInputRows(Math.min(INPUT_ROWS_MAX, max, Math.max(INPUT_ROWS_MIN, rows)));
  };
  const onRowsUp = (e: ReactPointerEvent<HTMLDivElement>): void => {
    rowsGrip.current = null;
    e.currentTarget.releasePointerCapture(e.pointerId);
  };

  /** 发送快捷键（全局偏好）：ctrl-enter = Ctrl+Enter 发送 / Enter 换行；enter = 交换。 */
  const [sendKey, setSendKey] = useState<SendKeyMode>(sendKeyOf);
  useEffect(() => localStorage.setItem(SEND_KEY_KEY, sendKey), [sendKey]);
  const sendCombo = sendKey === 'ctrl-enter' ? 'Ctrl+Enter' : 'Enter';
  const newlineCombo = sendKey === 'ctrl-enter' ? 'Enter' : 'Ctrl+Enter';
  /** 发送钮的下拉（桌面限定：切发送/换行键序；移动端只有发送钮本体）。 */
  const [sendKeyMenu, setSendKeyMenu] = useState(false);
  useEffect(() => {
    if (!sendKeyMenu) return;
    const dismiss = (e: Event): void => {
      if ((e.target as HTMLElement | null)?.closest?.('[data-send-key-menu]')) return;
      setSendKeyMenu(false);
    };
    window.addEventListener('pointerdown', dismiss, true);
    return () => window.removeEventListener('pointerdown', dismiss, true);
  }, [sendKeyMenu]);

  /** ESC 键帽的冷却剩余秒数（0 = 可点），防连发。 */
  const [escCooldown, setEscCooldown] = useState(0);
  /** Ctrl+C 键帽的冷却剩余秒数（0 = 可点），防连发（硬中断连发没有意义）。 */
  const [ctrlCCooldown, setCtrlCCooldown] = useState(0);
  // ESC 键帽的冷却：一秒一格倒数，数到 0 才允许下一记。
  useEffect(() => {
    if (escCooldown <= 0) return;
    const id = window.setTimeout(() => setEscCooldown((n) => n - 1), 1000);
    return () => window.clearTimeout(id);
  }, [escCooldown]);
  // Ctrl+C 键帽的冷却：同 ESC 口径。
  useEffect(() => {
    if (ctrlCCooldown <= 0) return;
    const id = window.setTimeout(() => setCtrlCCooldown((n) => n - 1), 1000);
    return () => window.clearTimeout(id);
  }, [ctrlCCooldown]);

  return {
    panelWide,
    actW,
    actH,
    onActGripDown,
    onActGripMove,
    onActGripUp,
    inputRows,
    onRowsDown,
    onRowsMove,
    onRowsUp,
    sendKey,
    setSendKey,
    sendKeyMenu,
    setSendKeyMenu,
    sendCombo,
    newlineCombo,
    escCooldown,
    setEscCooldown,
    ctrlCCooldown,
    setCtrlCCooldown,
  };
}
