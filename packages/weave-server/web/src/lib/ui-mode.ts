import { useSyncExternalStore } from 'react';

/**
 * 布局模式与交互模式（两轴正交）：
 * - layout 只决定结构（栏数、抽屉/inline、弹窗形态、容量）；
 * - input 只决定输入能力（hover、右键、拖拽、快捷键、tooltip、发送键序、虚拟键帽）。
 * 纯本机显示偏好，localStorage 记忆、不进 daemon settings；组件不得裸写
 * matchMedia / innerWidth 判模式，一律读 useUiMode()。
 */

export type LayoutPreference = 'auto' | 'mobile' | 'tablet' | 'desktop';
export type LayoutMode = 'mobile' | 'tablet' | 'desktop';
export type InputPreference = 'auto' | 'touch' | 'pointer';
export type InputMode = 'touch' | 'pointer';
export type RecentInput = 'touch' | 'pointer' | null;

export interface ViewportInfo {
  width: number;
  height: number;
  shortSide: number;
  orientation: 'portrait' | 'landscape';
  widthClass: 'compact' | 'medium' | 'expanded';
  heightClass: 'compact' | 'regular';
}

export interface InputCapabilities {
  finePointer: boolean;
  hover: boolean;
  touch: boolean;
  keyboard: boolean;
}

export interface UiMode {
  layoutPref: LayoutPreference;
  layout: LayoutMode;
  inputPref: InputPreference;
  input: InputMode;
  viewport: ViewportInfo;
  capabilities: InputCapabilities;
  recentInput: RecentInput;
}

const LAYOUT_KEY = 'weave:ui-layout';
const INPUT_KEY = 'weave:ui-input';

const LAYOUT_PREFS: readonly LayoutPreference[] = ['auto', 'mobile', 'tablet', 'desktop'];
const INPUT_PREFS: readonly InputPreference[] = ['auto', 'touch', 'pointer'];

export function viewportInfoOf(width: number, height: number): ViewportInfo {
  const w = Math.max(0, Math.round(width));
  const h = Math.max(0, Math.round(height));
  return {
    width: w,
    height: h,
    shortSide: Math.min(w, h),
    orientation: w >= h ? 'landscape' : 'portrait',
    widthClass: w < 600 ? 'compact' : w < 1024 ? 'medium' : 'expanded',
    heightClass: h < 480 ? 'compact' : 'regular',
  };
}

/**
 * 自动布局采用窗口尺寸类（Material 3 / Apple size classes 口径）：
 * compact（宽 <600 或高 <480）→ mobile；medium（600–1023）→ tablet；expanded（≥1024）→ desktop。
 * 手机横屏因高度 compact 仍为 mobile；iPad 竖/横可跨 tablet/desktop。
 */
export function resolveLayoutMode(pref: LayoutPreference, viewport: ViewportInfo): LayoutMode {
  if (pref !== 'auto') return pref;
  if (viewport.widthClass === 'compact' || viewport.heightClass === 'compact') return 'mobile';
  if (viewport.widthClass === 'medium') return 'tablet';
  return 'desktop';
}

/**
 * 交互自动判定 = last-input-wins：最近输入是 touch 就触屏，是 pointer（鼠标/键盘）
 * 就键鼠；没有最近输入时按能力兜底（有精细指针/hover/物理键盘 → pointer）。
 * 不设短超时，避免模式抖动；下一次输入自然切换。
 */
export function resolveInputMode(
  pref: InputPreference,
  capabilities: InputCapabilities,
  recentInput: RecentInput,
): InputMode {
  if (pref !== 'auto') return pref;
  if (recentInput === 'touch') return 'touch';
  if (recentInput === 'pointer') return 'pointer';
  return capabilities.finePointer || capabilities.hover || capabilities.keyboard ? 'pointer' : 'touch';
}

const NAV_KEYS = new Set([
  'Tab',
  'Escape',
  'ArrowUp',
  'ArrowDown',
  'ArrowLeft',
  'ArrowRight',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Insert',
  'Delete',
]);

/** 物理键盘启发式：修饰键/导航键/功能键/可辨物理键码算强信号；软键盘常见
 *  Unidentified / keyCode 229 / 组字中一律排除。 */
export function isPhysicalKeyboardEvent(
  e: Pick<KeyboardEvent, 'isTrusted' | 'isComposing' | 'key' | 'code' | 'keyCode' | 'ctrlKey' | 'metaKey' | 'altKey'>,
): boolean {
  if (!e.isTrusted || e.isComposing || e.keyCode === 229) return false;
  if (e.ctrlKey || e.metaKey || e.altKey) return true;
  if (NAV_KEYS.has(e.key) || /^F\d{1,2}$/.test(e.key)) return true;
  if (!e.code || e.code === 'Unidentified' || e.key === 'Unidentified') return false;
  return /^(Key|Digit|Numpad)/.test(e.code);
}

function readPref<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  try {
    const raw = localStorage.getItem(key);
    return raw && (allowed as readonly string[]).includes(raw) ? (raw as T) : fallback;
  } catch {
    return fallback;
  }
}

function writePref(key: string, value: string): void {
  try {
    localStorage.setItem(key, value);
  } catch {
    // 隐私模式写不进去：本次会话内照样生效
  }
}

function initialViewport(): ViewportInfo {
  if (typeof window === 'undefined') return viewportInfoOf(1280, 800);
  return viewportInfoOf(window.innerWidth, window.innerHeight);
}

function match(query: string): boolean {
  try {
    return typeof window !== 'undefined' && window.matchMedia(query).matches;
  } catch {
    return false;
  }
}

function initialCapabilities(): InputCapabilities {
  return {
    finePointer: match('(any-pointer: fine)'),
    hover: match('(any-hover: hover)'),
    touch: match('(any-pointer: coarse)'),
    keyboard: false,
  };
}

function buildState(
  layoutPref: LayoutPreference,
  inputPref: InputPreference,
  viewport: ViewportInfo,
  capabilities: InputCapabilities,
  recentInput: RecentInput,
): UiMode {
  return {
    layoutPref,
    layout: resolveLayoutMode(layoutPref, viewport),
    inputPref,
    input: resolveInputMode(inputPref, capabilities, recentInput),
    viewport,
    capabilities,
    recentInput,
  };
}

let layoutPref: LayoutPreference =
  typeof window === 'undefined' ? 'auto' : readPref(LAYOUT_KEY, LAYOUT_PREFS, 'auto');
let inputPref: InputPreference =
  typeof window === 'undefined' ? 'auto' : readPref(INPUT_KEY, INPUT_PREFS, 'auto');
let viewport = initialViewport();
let capabilities = initialCapabilities();
let recentInput: RecentInput = null;

let state: UiMode = buildState(layoutPref, inputPref, viewport, capabilities, recentInput);
const listeners = new Set<() => void>();

function sameState(a: UiMode, b: UiMode): boolean {
  return (
    a.layoutPref === b.layoutPref &&
    a.layout === b.layout &&
    a.inputPref === b.inputPref &&
    a.input === b.input &&
    a.recentInput === b.recentInput &&
    a.viewport.width === b.viewport.width &&
    a.viewport.height === b.viewport.height &&
    a.capabilities.finePointer === b.capabilities.finePointer &&
    a.capabilities.hover === b.capabilities.hover &&
    a.capabilities.touch === b.capabilities.touch &&
    a.capabilities.keyboard === b.capabilities.keyboard
  );
}

function publish(): void {
  const next = buildState(layoutPref, inputPref, viewport, capabilities, recentInput);
  if (sameState(state, next)) return;
  state = next;
  for (const listener of listeners) listener();
}

export function uiMode(): UiMode {
  return state;
}

export function setLayoutPreference(pref: LayoutPreference): void {
  if (!(LAYOUT_PREFS as readonly string[]).includes(pref)) return;
  layoutPref = pref;
  writePref(LAYOUT_KEY, pref);
  publish();
}

export function setInputPreference(pref: InputPreference): void {
  if (!(INPUT_PREFS as readonly string[]).includes(pref)) return;
  inputPref = pref;
  writePref(INPUT_KEY, pref);
  publish();
}

function refreshViewport(): void {
  if (typeof window === 'undefined') return;
  const next = viewportInfoOf(window.innerWidth, window.innerHeight);
  if (next.width === viewport.width && next.height === viewport.height) return;
  viewport = next;
  publish();
}

function refreshCapabilities(): void {
  const next: InputCapabilities = {
    finePointer: match('(any-pointer: fine)'),
    hover: match('(any-hover: hover)'),
    touch: match('(any-pointer: coarse)'),
    keyboard: capabilities.keyboard,
  };
  if (
    next.finePointer === capabilities.finePointer &&
    next.hover === capabilities.hover &&
    next.touch === capabilities.touch
  ) {
    return;
  }
  capabilities = next;
  publish();
}

function setRecentInput(next: RecentInput): void {
  if (recentInput === next) return;
  recentInput = next;
  publish();
}

let cleanups: Array<() => void> = [];

function attachListeners(): void {
  if (typeof window === 'undefined' || cleanups.length > 0) return;
  let frame: number | null = null;
  const scheduleViewport = (): void => {
    if (frame !== null) return;
    const run = (): void => {
      frame = null;
      refreshViewport();
    };
    frame =
      typeof requestAnimationFrame === 'function'
        ? requestAnimationFrame(run)
        : (setTimeout(run, 0) as unknown as number);
  };
  const onResize = (): void => scheduleViewport();
  window.addEventListener('resize', onResize);
  window.addEventListener('orientationchange', onResize);
  cleanups.push(() => {
    window.removeEventListener('resize', onResize);
    window.removeEventListener('orientationchange', onResize);
    if (frame !== null) {
      if (typeof cancelAnimationFrame === 'function') cancelAnimationFrame(frame);
      else clearTimeout(frame);
      frame = null;
    }
  });

  const vv = window.visualViewport;
  if (vv) {
    vv.addEventListener('resize', onResize);
    cleanups.push(() => vv.removeEventListener('resize', onResize));
  }

  if (typeof ResizeObserver !== 'undefined' && document.documentElement) {
    const ro = new ResizeObserver(onResize);
    ro.observe(document.documentElement);
    cleanups.push(() => ro.disconnect());
  }

  for (const query of ['(any-pointer: fine)', '(any-pointer: coarse)', '(any-hover: hover)']) {
    try {
      const mql = window.matchMedia(query);
      const onChange = (): void => refreshCapabilities();
      mql.addEventListener('change', onChange);
      cleanups.push(() => mql.removeEventListener('change', onChange));
    } catch {
      // 老浏览器不支持 any-*：能力兜底为 false
    }
  }

  const onPointerDown = (e: PointerEvent): void => {
    if (e.pointerType === 'touch') setRecentInput('touch');
    else if (e.pointerType === 'mouse' || e.pointerType === 'pen') setRecentInput('pointer');
  };
  const onPointerMove = (e: PointerEvent): void => {
    if ((e.pointerType === 'mouse' || e.pointerType === 'pen') && recentInput !== 'pointer') {
      setRecentInput('pointer');
    }
  };
  const onKeyDown = (e: KeyboardEvent): void => {
    if (!isPhysicalKeyboardEvent(e)) return;
    const keyboardChanged = !capabilities.keyboard;
    if (keyboardChanged) capabilities = { ...capabilities, keyboard: true };
    if (recentInput !== 'pointer') {
      recentInput = 'pointer';
      publish();
    } else if (keyboardChanged) {
      publish();
    }
  };
  window.addEventListener('pointerdown', onPointerDown, { capture: true, passive: true });
  window.addEventListener('pointermove', onPointerMove, { capture: true, passive: true });
  window.addEventListener('keydown', onKeyDown, { capture: true });
  cleanups.push(() => {
    window.removeEventListener('pointerdown', onPointerDown, true);
    window.removeEventListener('pointermove', onPointerMove, true);
    window.removeEventListener('keydown', onKeyDown, true);
  });
}

function detachListeners(): void {
  for (const cleanup of cleanups) cleanup();
  cleanups = [];
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  attachListeners();
  return () => {
    listeners.delete(listener);
    if (listeners.size === 0) detachListeners();
  };
}

export function useUiMode(): UiMode {
  return useSyncExternalStore(subscribe, uiMode, uiMode);
}
