import { useEffect, useLayoutEffect, useRef, useState } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import { Unicode11Addon } from '@xterm/addon-unicode11';
import { WebglAddon } from '@xterm/addon-webgl';
import '@xterm/xterm/css/xterm.css';
import { ChevronDown, Keyboard } from 'lucide-react';
import { TerminalClient, keepScrolledOff, type TerminalFrame } from '@/lib/terminal';
import { cssPx, useFontScale } from '@/lib/font-scale';
import { useUiMode } from '@/lib/ui-mode';

/**
 * headless 实例的 Web Terminal（B4）：xterm.js 渲染 + TerminalClient 传输。
 * 只渲染选中实例（挂载即建、卸载即拆——多实例页面不常驻 xterm，§13.2）。
 */

interface TerminalViewProps {
  instanceId: string;
  interactive?: boolean;
  /** 连上后一次性注入的命令（带 \r 结尾；只发一拍，重连不再补发）。 */
  initialCommand?: string;
  /** 实例已退出 / 已不存在（终端流终态）时回调；`exitCode` 仅实例正常退出帧携带。 */
  onExited?: (exitCode?: number) => void;
  /** 实例已退出时状态行的说明；缺省是会话终端的 resume 引导。 */
  exitedHint?: string;
}

/** 终端基准字号：与对话气泡正文一致（text-xs 12px，站内主档），随界面缩放
 *  （font-scale）等比——与 dashboard 一致含缩放。取整防 85% 档出小数 cell。 */
const baseTermFontPx = (scale: number): number => Math.max(8, Math.round(12 * (scale / 100)));


/** 输出合帧窗：ConPTY/WS 把一个 TUI 重绘帧拆成多个 chunk 分批到达（实测簇均
 *  ~6 chunk、簇间隔 33–500ms），逐 chunk 渲染会把「上移重画状态条→下移归位」
 *  的中间态画出来——光标随状态条刷新乱跳（实测 54% 渲染态光标不在帧末位置）。
 *  合帧窗须 ≥ 实测帧内 chunk 间隔（32ms 窗 < 33ms 簇间隔，帧中截断仍会闪），
 *  取 64ms；上限防连续快流饿死。交互回显多在 64ms 内成帧，体感无延迟。 */
const COALESCE_MS = 64;
const COALESCE_MAX_MS = 250;

const KEY_BTN_SIZE = 28;
const KEY_BTN_MARGIN = 4;
const KEY_BTN_DEFAULT = { left: 12, bottom: 12 };
const KEY_PAD_GAP = 8;
const KEY_PAD_MAX_WIDTH = 320;

function clampKeyPos(pos: { left: number; bottom: number }, container: HTMLElement | null) {
  if (!container) return pos;
  const rect = container.getBoundingClientRect();
  const maxLeft = Math.max(KEY_BTN_MARGIN, cssPx(rect.width) - KEY_BTN_SIZE - KEY_BTN_MARGIN);
  const maxBottom = Math.max(KEY_BTN_MARGIN, cssPx(rect.height) - KEY_BTN_SIZE - KEY_BTN_MARGIN);
  return {
    left: Math.min(Math.max(KEY_BTN_MARGIN, pos.left), maxLeft),
    bottom: Math.min(Math.max(KEY_BTN_MARGIN, pos.bottom), maxBottom),
  };
}

/** 快捷键面板跟着按钮走：优先摆在按钮上方，顶部放不下翻到下方，左右/上下
 *  均夹在当前终端视口内；几何值全在 CSS 域（与 keyPos 同一套量纲）。 */
function keyPadPosition(
  keyPos: { left: number; bottom: number },
  viewport: { w: number; h: number },
  pad: { w: number; h: number },
): { left: number; top: number } {
  const maxLeft = Math.max(KEY_BTN_MARGIN, viewport.w - pad.w - KEY_BTN_MARGIN);
  const left = Math.min(
    Math.max(KEY_BTN_MARGIN, keyPos.left + KEY_BTN_SIZE / 2 - pad.w / 2),
    maxLeft,
  );
  const btnTop = viewport.h - keyPos.bottom - KEY_BTN_SIZE;
  const aboveTop = btnTop - KEY_PAD_GAP - pad.h;
  const belowTop = btnTop + KEY_BTN_SIZE + KEY_PAD_GAP;
  let top: number;
  if (aboveTop >= KEY_BTN_MARGIN) top = aboveTop;
  else if (belowTop + pad.h <= viewport.h - KEY_BTN_MARGIN) top = belowTop;
  else top = aboveTop;
  const maxTop = Math.max(KEY_BTN_MARGIN, viewport.h - pad.h - KEY_BTN_MARGIN);
  return { left, top: Math.min(Math.max(KEY_BTN_MARGIN, top), maxTop) };
}

/** 移动端快捷键面板（软键盘出不了的键）：字节序列 = 物理键盘经 xterm 按同一键会发出的那一份。 */
const KEY_PAD: Array<{ label: string; data: string }> = [
  { label: 'Esc', data: '\x1b' },
  { label: 'Tab', data: '\t' },
  { label: '↑', data: '\x1b[A' },
  { label: '↓', data: '\x1b[B' },
  { label: '←', data: '\x1b[D' },
  { label: '→', data: '\x1b[C' },
  { label: 'Home', data: '\x1b[H' },
  { label: 'End', data: '\x1b[F' },
  { label: 'PgUp', data: '\x1b[5~' },
  { label: 'PgDn', data: '\x1b[6~' },
  { label: 'Ctrl+C', data: '\x03' },
  { label: 'Ctrl+D', data: '\x04' },
  { label: 'Ctrl+U', data: '\x15' },
  { label: 'Ctrl+L', data: '\x0c' },
  { label: 'Ctrl+A', data: '\x01' },
  { label: 'Ctrl+E', data: '\x05' },
  { label: 'Ctrl+W', data: '\x17' },
  { label: 'Ctrl+Z', data: '\x1a' },
];

// xterm 6 缺少上游 #5759：组词期间 TUI 输出会移动光标，但 textarea/组词层
// 不跟着重定位 ⇒ IME 候选框停在旧位置、把整屏顶偏。修法 = 组词期间每次
// 渲染都重同步两个元素的坐标（7.0.0 上游修复的等价物）。
function patchImeAnchor(term: Terminal): void {
  const { _core: core } = term as unknown as {
    _core?: {
      _syncTextArea?: () => void;
      _compositionHelper?: { updateCompositionElements(): void };
    };
  };
  let composing = false;
  const textarea = term.textarea;
  if (!textarea || !core?._syncTextArea || !core?._compositionHelper) return;
  const sync = () => {
    core._syncTextArea!();
    core._compositionHelper!.updateCompositionElements();
  };
  textarea.addEventListener('compositionstart', sync, true);
  textarea.addEventListener('compositionstart', () => (composing = true));
  textarea.addEventListener('compositionend', () => (composing = false));
  term.onRender(() => {
    if (composing) sync();
  });
}

export function TerminalView({ instanceId, interactive = true, initialCommand, onExited, exitedHint }: TerminalViewProps) {
  const holder = useRef<HTMLDivElement | null>(null);
  // 回调经 ref 取：进 effect 依赖的话，调用方每次重渲染都会拆掉 xterm 重连。
  const onExitedRef = useRef(onExited);
  useEffect(() => {
    onExitedRef.current = onExited;
  }, [onExited]);
  const termRef = useRef<Terminal | null>(null);
  const clientRef = useRef<TerminalClient | null>(null);
  const fitRef = useRef<FitAddon | null>(null);
  const initialSentRef = useRef(false);
  const [status, setStatus] = useState<'connecting' | 'live' | 'disconnected' | 'exited'>('connecting');
  const [lease, setLease] = useState<'pending' | 'granted' | 'denied'>('pending');
  // 视口是否离开底部（上翻看历史）：悬浮「滚到底」按钮的显隐。
  const [scrolledUp, setScrolledUp] = useState(false);
  // 移动端软键盘没有 Esc/方向键/Ctrl 组合：触屏交互模式下给一个快捷键面板。
  const coarse = useUiMode().input === 'touch';
  const fontScale = useFontScale();
  const [showKeys, setShowKeys] = useState(false);
  const sendKey = (data: string): void => clientRef.current?.stdin(data);
  const viewportRef = useRef<HTMLDivElement | null>(null);
  const [keyPos, setKeyPos] = useState({ ...KEY_BTN_DEFAULT });
  const [viewportSize, setViewportSize] = useState({ w: 0, h: 0 });
  const padRef = useRef<HTMLDivElement | null>(null);
  const [padHeight, setPadHeight] = useState(0);
  const padWidth =
    viewportSize.w > 0 ? Math.max(0, Math.min(KEY_PAD_MAX_WIDTH, viewportSize.w - 2 * KEY_BTN_MARGIN)) : KEY_PAD_MAX_WIDTH;
  const padPos =
    showKeys && viewportSize.w > 0 && padHeight > 0
      ? keyPadPosition(keyPos, viewportSize, { w: padWidth, h: padHeight })
      : null;
  const keyDragRef = useRef<{
    startX: number;
    startY: number;
    origLeft: number;
    origBottom: number;
    moved: boolean;
    pointerId: number;
  } | null>(null);
  const keyMovedClickRef = useRef(false);

  useEffect(() => {
    const el = viewportRef.current;
    if (!el) return;
    const clamp = (): void => {
      const rect = el.getBoundingClientRect();
      const w = cssPx(rect.width);
      const h = cssPx(rect.height);
      setViewportSize((prev) => (prev.w === w && prev.h === h ? prev : { w, h }));
      setKeyPos((p) => {
        const next = clampKeyPos(p, el);
        return next.left === p.left && next.bottom === p.bottom ? p : next;
      });
    };
    clamp();
    const ro = new ResizeObserver(clamp);
    ro.observe(el);
    window.addEventListener('resize', clamp);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', clamp);
    };
  }, []);

  useLayoutEffect(() => {
    if (!showKeys) {
      setPadHeight(0);
      return;
    }
    const el = padRef.current;
    if (!el) return;
    const measure = (): void => {
      const h = cssPx(el.getBoundingClientRect().height);
      setPadHeight((prev) => (prev === h ? prev : h));
    };
    measure();
    const ro = new ResizeObserver(measure);
    ro.observe(el);
    return () => ro.disconnect();
  }, [showKeys, padWidth, fontScale]);

  // 界面缩放变化：字号跟 dashboard 同步重设，PTY 几何跟着重 fit（列行数随
  // 字号重算——缩放不是纯视觉放大，宿主拿到的 cols/rows 与屏上所见一致）。
  // 下发统一走 term.onResize（见挂载 effect），这里只负责重 fit。
  useEffect(() => {
    const term = termRef.current;
    if (!term) return;
    const size = baseTermFontPx(fontScale);
    if (term.options.fontSize === size) return;
    term.options.fontSize = size;
    term.scrollToBottom();
    requestAnimationFrame(() => fitRef.current?.fit());
  }, [fontScale]);

  useEffect(() => {
    setStatus('connecting');
    setLease('pending');
    setKeyPos({ ...KEY_BTN_DEFAULT });
    setShowKeys(false);
    initialSentRef.current = false;
    const term = new Terminal({
      fontFamily: "'Weave Mono', 'Cascadia Mono', Consolas, ui-monospace, monospace",
      fontSize: baseTermFontPx(fontScale),
      cursorBlink: true,
      convertEol: false,
      scrollback: 5000,
      // Unicode11Addon 注册宽度表走 proposed API（registerProvider）
      allowProposedApi: true,
    });
    termRef.current = term;
    const fit = new FitAddon();
    fitRef.current = fit;
    term.loadAddon(fit);
    // emoji 等宽字符计宽（unicode 11 宽度表）：TUI 状态栏的 emoji 实占 2 列，
    // 缺它按 1 列算 → 状态条错位、字形落成方块。
    const unicode11 = new Unicode11Addon();
    term.loadAddon(unicode11);
    term.unicode.activeVersion = '11';
    if (holder.current) {
      term.open(holder.current);
      // WebGL renderer（官方推荐，6.0 canvas 已移除）：光标画在独立 cursor layer、
      // 与行内容解耦——DOM renderer 光标是行内容一部分、每次重画行都现读当下光标
      // 坐标，宿主高频整屏重画时光标随「刚被重画的行」乱跳（用户实测：哪里渲染
      // 文字光标跳哪里）。拿不到 WebGL context（老设备/驱动禁用）抛错则留在 DOM。
      try {
        term.loadAddon(new WebglAddon());
      } catch {
        /* 回退 DOM renderer */
      }
      patchImeAnchor(term);
      fit.fit();
    }
    // Weave Mono 是 font-display: swap 的异步 woff2：首拍 fit 用 fallback 字形量
    // cell，字体到位后 rows/cols 偏小 → 渲染区矮一截（屏下半黑）。字体就绪后重 fit
    // （几何变化经 onResize 下发，PTY 跟着对齐）。
    void document.fonts?.ready.then(() => {
      if (termRef.current !== term || term.element?.isConnected !== true) return;
      fit.fit();
    });

    /** 重放有过缺口（旧 Host / ring 截断）⇒ 屏上是残片，拿到写权后清屏重绘。 */
    let replayGap = false;
    // attach 的回放是否已结束（回放流里的几何边界帧与实时流的处理不同）；写权是否在手。
    let attached = false;
    let leaseHeld = false;
    // 视口滚动偏移跟踪（xterm 6 IBuffer 不暴露 ydisp）：钉底判据的数据面。
    let trackedYdisp = 0;
    term.onScroll((ydisp) => {
      trackedYdisp = ydisp;
      setScrolledUp(ydisp + term.rows < term.buffer.active.length);
    });
    // 合帧写：全部写入走同一队列（gap 横幅/退出提示也一样），顺序不乱。
    let pendingOut = '';
    let outSince = 0;
    let outTimer: number | null = null;
    const flushOut = (): void => {
      if (outTimer !== null) {
        window.clearTimeout(outTimer);
        outTimer = null;
      }
      if (pendingOut === '') return;
      const data = pendingOut;
      pendingOut = '';
      outSince = 0;
      // write 是异步解析：滚动必须挂在完成回调，否则这一拍仍按旧 buffer 钉底，
      // 大块 TUI 重绘解析完后又把光标推到视口外。钉底判据 = 写前就在底部
      //（ydisp 触底）——上翻看历史时新输出不再把视口拽回底，滚回底部才恢复跟随。
      // xterm 6 的 IBuffer 不暴露滚动偏移（ydisp 是私有态）；经 onScroll 跟踪
      //（程序滚动与用户滚动都会触发，write 回调里用写前快照判「在底部」）。
      const atBottom = trackedYdisp + term.rows >= term.buffer.active.length;
      const view = (): { archived: string[]; screen: string[] } => {
        const b = term.buffer.active;
        const top = b.viewportY;
        const line = (i: number): string => (b.getLine(i)?.translateToString(true) ?? '').replace(/\s+$/, '');
        const from = Math.max(0, top - (term.rows - 1));
        return {
          archived: Array.from({ length: top - from }, (_, i) => line(from + i)),
          screen: Array.from({ length: term.rows }, (_, i) => line(top + i)),
        };
      };
      // 回放期不归档：历史帧是旧几何的整屏帧，与按当前列宽折行的屏逐行比对会偶合。
      term.write(
        attached && term.buffer.active.type === 'normal' ? keepScrolledOff(data, view) : data,
        () => {
          if (atBottom) term.scrollToBottom();
        },
      );
    };
    const queueOut = (data: string): void => {
      pendingOut += data;
      if (outSince === 0) outSince = Date.now();
      if (Date.now() - outSince >= COALESCE_MAX_MS) {
        flushOut();
        return;
      }
      if (outTimer !== null) window.clearTimeout(outTimer);
      outTimer = window.setTimeout(flushOut, COALESCE_MS);
    };
    const client = new TerminalClient(instanceId, interactive ? 'interactive' : 'readonly', {
      onFrame: (frame: TerminalFrame) => {
        switch (frame.type) {
          case 'attached':
            attached = true;
            setStatus('live');
            break;
          case 'terminal.output':
            queueOut(frame.data);
            break;
          case 'terminal.resize':
            // PTY 几何变化的边界。几何真变后 ConPTY 会从首行起整屏重绘可见屏，
            // 所以可见屏不用清；回滚缓冲是真实历史，更不能清。
            if (!attached) {
              // 回放流里的边界帧（attach 对齐 / 历史里的旧边界）：它前面的历史是
              // 旧几何的整屏帧，按当前列宽解析后只剩折行残片并已滚进回滚缓冲。
              flushOut();
              queueOut('\x1b[3J');
            } else if (frame.cols !== term.cols || frame.rows !== term.rows) {
              // 别的客户端把 PTY 改成了另一套几何：重绘帧按它的几何落进来，盖不到
              // 的行留着旧帧残影（状态条叠行、内容缩在左上角实测）。只清可见屏。
              flushOut();
              queueOut('\x1b[H\x1b[0J');
              // 写权在手就把自己这套几何重新压回去（只认帧、不订阅别人）。
              if (leaseHeld) scheduleResize();
            }
            break;
          case 'terminal.gap':
            replayGap = true;
            queueOut(
              frame.reason === 'replay-unsupported'
                ? '\r\n\x1b[90m── 历史回放不可用（Runtime Host 版本旧），触发重绘以恢复当前屏 ──\x1b[0m\r\n'
                : '\r\n\x1b[90m── 输出缺口（' + (frame.until ?? '?') + ' 前）──\x1b[0m\r\n',
            );
            break;
          case 'lease.granted':
            leaseHeld = true;
            setLease('granted');
            client.startLeaseHeartbeat(frame.leaseId);
            if (initialCommand && !initialSentRef.current) {
              // 等一拍让 shell 提示符先出来（spawn 到 prompt 就绪有一拍间隙）
              setTimeout(() => client.stdin(initialCommand), 500);
              initialSentRef.current = true;
            }
            // TUI 是重绘型字节流：PTY resize 触发宿主整屏重画——重放有缺口时屏上
            // 只是残片（旧 Host 无 replay / ring 从半帧截断），先清屏（含回滚缓冲）
            // 再触发重绘，残字与错位重叠不会留在屏上。缺口本身仍由 gap 帧如实标注。
            if (replayGap) {
              replayGap = false;
              flushOut();
              term.write('\x1b[2J\x1b[3J\x1b[H');
            }
            fit.fit();
            // 写权到手立即对齐一次（attach 到获批之间的几何变化，resize 请求
            // 在无写权时被网关丢弃，只能在这里补）。
            if (resizeTimer !== null) clearTimeout(resizeTimer);
            pushResize();
            break;
          case 'lease.denied':
          case 'lease.released':
            leaseHeld = false;
            setLease('denied');
            break;
          case 'instance.exited':
            // 终态：实例退出（宿主 TUI 正常退出 / Host 崩溃连带）——重连无意义
            //（TerminalClient 已停摆），给恢复引导。
            setStatus('exited');
            setLease('pending');
            flushOut();
            term.write('\r\n\x1b[90m── 实例已退出 ──\x1b[0m\r\n');
            onExitedRef.current?.(typeof frame.exitCode === 'number' ? frame.exitCode : undefined);
            break;
          case 'error':
            if (frame.fatal) {
              setStatus('exited');
              setLease('pending');
              flushOut();
              term.write('\r\n\x1b[90m── 实例已不存在（Runtime Host 崩溃或实例已退出）──\x1b[0m\r\n');
              onExitedRef.current?.();
            }
            break;
          default:
            break;
        }
      },
      onDisconnect: () => setStatus('disconnected'),
      onReconnect: () => setStatus('live'),
    });
    clientRef.current = client;
    // attach 带真实视口几何：网关在 attach 时按它对齐 PTY（readonly 没有 Lease
    // 发不了 resize，只有这条路能把真尺寸带过去）。
    client.setDimensions(term.cols, term.rows);
    client.connect();

    // 几何变化统一出口：xterm 只在 cols/rows 真变时触发，天然去重；再叠一层
    // 防抖把软键盘/地址栏动画期间的连续变化并成一拍。
    let resizeTimer: ReturnType<typeof setTimeout> | null = null;
    const pushResize = (): void => {
      client.setDimensions(term.cols, term.rows);
      client.resize(term.cols, term.rows);
    };
    const scheduleResize = (): void => {
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      resizeTimer = setTimeout(pushResize, 120);
    };
    const resizeSub = term.onResize(scheduleResize);

    if (interactive) {
      // TUI 的键序原样进 stdin；写权在 WebSocket open 后申请。
      term.onData((data) => client.stdin(data));
    }

    // 移动端触摸滚动：xterm 6 内建 Gesture 的 targets 从未被填充（上游 addTarget
    // 无调用方），touchmove 不被消费也不放行默认滚动 ⇒ 触屏滑不动。自接手势：
    // 普通屏滚 scrollLines；备用屏（TUI fullscreen）没有回滚缓冲，按行距换算成
    // 方向键注入（与桌面滚轮在 alt buffer 下的行为一致）。
    let touchLastY = 0;
    let touchAccLines = 0;
    let touchMoved = false;
    const cellHeight = () => {
      const h = holder.current?.clientHeight ?? 0;
      return term.rows > 0 && h > 0 ? h / term.rows : 16;
    };
    const onTouchStart = (e: TouchEvent): void => {
      if (e.touches.length !== 1) return;
      // 触摸即聚焦（用户手势同步栈内）：xterm 的聚焦靠 mousedown 监听，触摸
      // 设备上合成链不可靠（viewport 层/手势处理都会打断）——软键盘唤不起
      // 的根因。手势内 focus 隐藏 textarea，软键盘即弹；滚动手势下无副作用。
      if (interactive) term.focus();
      touchLastY = e.touches[0].clientY;
      touchAccLines = 0;
      touchMoved = false;
    };
    const onTouchMove = (e: TouchEvent): void => {
      if (e.touches.length !== 1) return;
      const y = e.touches[0].clientY;
      const dy = touchLastY - y;
      touchLastY = y;
      touchAccLines += dy / cellHeight();
      if (!touchMoved) {
        if (Math.abs(touchAccLines) < 0.6) return;
        touchMoved = true;
      }
      // 手势已认定为滚动：拦下默认行为（页面滚/手势被外层吞），逐行消费。
      e.preventDefault();
      const lines = Math.trunc(touchAccLines);
      if (lines === 0) return;
      touchAccLines -= lines;
      const down = lines > 0;
      const n = Math.min(Math.abs(lines), 12);
      if (term.buffer.active.type === 'alternate') {
        const key = down ? '\x1b[B' : '\x1b[A';
        for (let i = 0; i < n; i++) client.stdin(key);
      } else {
        term.scrollLines(down ? n : -n);
      }
    };
    const onTouchEnd = (): void => {
      touchMoved = false;
    };
    const el = holder.current;
    el?.addEventListener('touchstart', onTouchStart, { passive: true });
    el?.addEventListener('touchmove', onTouchMove, { passive: false });
    el?.addEventListener('touchend', onTouchEnd, { passive: true });

    const safeFit = (): void => {
      const el = holder.current;
      if (!el || el.clientWidth <= 0 || el.clientHeight <= 0) return;
      fit.fit();
    };
    const onResize = () => safeFit();
    window.addEventListener('resize', onResize);
    // 容器级尺寸变化（分屏重排 / 弹窗首帧晚一拍）window resize 盖不到：
    // 没有它 PTY 几何停在挂载那拍的错值，屏下留空黑区。隐藏/0 尺寸 pane 不 fit。
    const ro = new ResizeObserver(() => safeFit());
    if (holder.current) ro.observe(holder.current);
    return () => {
      window.removeEventListener('resize', onResize);
      el?.removeEventListener('touchstart', onTouchStart);
      el?.removeEventListener('touchmove', onTouchMove);
      el?.removeEventListener('touchend', onTouchEnd);
      ro.disconnect();
      resizeSub.dispose();
      if (resizeTimer !== null) clearTimeout(resizeTimer);
      if (outTimer !== null) window.clearTimeout(outTimer);
      client.close();
      term.dispose();
    };
  }, [instanceId, interactive, initialCommand]);

  return (
    // h-full：父层是 display:block 的占位（flex-1 在它身上不生效），不撑满就
    // 停在内容高——fit 按矮一截的容器量行数，屏下留黑区（2026-11-23 实测定案）。
    <div className="flex h-full min-h-0 flex-1 flex-col">
      <div className="flex items-center gap-2 px-3 py-1.5 text-xs text-[var(--w-muted-foreground, #666)]">
        <span
          className={
            'inline-block size-2 rounded-full ' +
            (status === 'live'
              ? 'animate-pulse bg-blue-500'
              : status === 'connecting'
                ? 'bg-amber-500'
                : 'bg-red-500')
          }
        />
        {status === 'live'
          ? '已连接'
          : status === 'connecting'
            ? '连接中…'
            : status === 'exited'
              ? (exitedHint ?? '实例已退出——关掉此面板后用会话的终端按钮可恢复（resume）')
              : '已断开，重连中…'}
        {interactive && status === 'live' && (
          <span>
            {lease === 'granted' ? '· 输入已解锁' : lease === 'pending' ? '· 申请输入权…' : '· 只读（输入权被占用）'}
          </span>
        )}
      </div>
      <div ref={viewportRef} className="relative min-h-0 flex-1">
        <div ref={holder} className="h-full overflow-hidden bg-black/90 p-1" />
        {coarse && interactive && status === 'live' && lease === 'granted' && (
          <>
            {showKeys && (
              <div
                ref={padRef}
                style={{
                  width: padWidth || undefined,
                  left: padPos?.left ?? 0,
                  top: padPos?.top ?? 0,
                  visibility: padPos ? 'visible' : 'hidden',
                }}
                className="absolute z-10 flex flex-wrap gap-1 rounded-lg border border-edge/[0.16] bg-neutral-900/95 p-1.5 shadow-mac"
              >
                {KEY_PAD.map((k) => (
                  <button
                    key={k.label}
                    type="button"
                    onClick={() => sendKey(k.data)}
                    className="min-w-10 rounded px-2 py-1.5 text-xs text-neutral-300 transition-colors hover:bg-edge/[0.12] active:bg-edge/[0.2]"
                  >
                    {k.label}
                  </button>
                ))}
              </div>
            )}
            <button
              type="button"
              aria-label="快捷键"
              aria-expanded={showKeys}
              style={{ left: keyPos.left, bottom: keyPos.bottom }}
              onPointerDown={(e) => {
                if (keyDragRef.current) return;
                keyMovedClickRef.current = false;
                keyDragRef.current = {
                  startX: e.clientX,
                  startY: e.clientY,
                  origLeft: keyPos.left,
                  origBottom: keyPos.bottom,
                  moved: false,
                  pointerId: e.pointerId,
                };
              }}
              onPointerMove={(e) => {
                const d = keyDragRef.current;
                if (!d || d.pointerId !== e.pointerId) return;
                const dx = e.clientX - d.startX;
                const dy = e.clientY - d.startY;
                if (!d.moved && Math.hypot(dx, dy) < 5) return;
                if (!d.moved) {
                  d.moved = true;
                  try {
                    e.currentTarget.setPointerCapture(d.pointerId);
                  } catch {
                    /* 指针已走 */
                  }
                }
                setKeyPos(
                  clampKeyPos(
                    { left: d.origLeft + cssPx(dx), bottom: d.origBottom - cssPx(dy) },
                    viewportRef.current,
                  ),
                );
              }}
              onPointerUp={(e) => {
                const d = keyDragRef.current;
                if (!d || d.pointerId !== e.pointerId) return;
                keyDragRef.current = null;
                try {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                } catch {
                  /* 已释放 */
                }
                if (d.moved) {
                  keyMovedClickRef.current = true;
                  e.preventDefault();
                }
              }}
              onPointerCancel={(e) => {
                const d = keyDragRef.current;
                if (!d || d.pointerId !== e.pointerId) return;
                keyDragRef.current = null;
                try {
                  e.currentTarget.releasePointerCapture(e.pointerId);
                } catch {
                  /* 已释放 */
                }
                if (d.moved) keyMovedClickRef.current = false;
              }}
              onClick={() => {
                if (keyMovedClickRef.current) {
                  keyMovedClickRef.current = false;
                  return;
                }
                setShowKeys((v) => !v);
              }}
              className="absolute z-20 flex size-7 cursor-move touch-none select-none items-center justify-center rounded-full border border-edge/[0.16] bg-neutral-900/90 text-neutral-300 shadow-mac transition-colors hover:border-edge/[0.3] hover:text-neutral-100"
            >
              <Keyboard className="h-4 w-4" />
            </button>
          </>
        )}
        {scrolledUp && (
          <button
            type="button"
            onClick={() => {
              termRef.current?.scrollToBottom();
              setScrolledUp(false);
            }}
            aria-label="滚动到底部"
            className="absolute right-3 bottom-3 flex size-7 items-center justify-center rounded-full border border-edge/[0.16] bg-neutral-900/90 text-neutral-300 shadow-mac transition-colors hover:border-edge/[0.3] hover:text-neutral-100"
          >
            <ChevronDown className="h-4 w-4" />
          </button>
        )}
      </div>
    </div>
  );
}
