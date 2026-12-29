import { useSyncExternalStore } from 'react';

/**
 * 界面缩放：CSS zoom 落在 `<html>` 上，文字/间距/弹层整体等比（与浏览器 Ctrl±
 * 同语义，css-viewport 标准属性）。纯本机显示偏好——localStorage 记忆、不进
 * daemon settings；index.html 的内联脚本在样式表生效前先落一次，首屏不跳尺寸。
 */
const KEY = 'weave:fontScale';
export const FONT_SCALE_MIN = 85;
export const FONT_SCALE_MAX = 125;
export const FONT_SCALE_STEP = 5;
export const FONT_SCALE_DEFAULT = 100;

const clamp = (n: number): number =>
  Math.min(FONT_SCALE_MAX, Math.max(FONT_SCALE_MIN, Math.round(n)));

function stored(): number {
  try {
    const n = Number(localStorage.getItem(KEY));
    return Number.isFinite(n) && n !== 0 ? clamp(n) : FONT_SCALE_DEFAULT;
  } catch {
    return FONT_SCALE_DEFAULT;
  }
}

let saved = FONT_SCALE_DEFAULT;
let current = FONT_SCALE_DEFAULT;
const listeners = new Set<() => void>();

export function applyFontScale(scale: number): void {
  document.documentElement.style.zoom = scale === FONT_SCALE_DEFAULT ? '' : String(scale / 100);
}

export function fontScale(): number {
  return current;
}

export function savedFontScale(): number {
  return saved;
}

/** 仅预览（实时生效、不落 localStorage）；关闭设置未保存时回退到 savedFontScale()。 */
export function previewFontScale(scale: number): void {
  const next = clamp(scale);
  if (next === current) return;
  current = next;
  applyFontScale(current);
  for (const listener of listeners) listener();
}

export function setFontScale(scale: number): void {
  saved = clamp(scale);
  current = saved;
  try {
    localStorage.setItem(KEY, String(saved));
  } catch {
    // 隐私模式写不进去：本次会话内照样生效，下次开页面回到默认
  }
  applyFontScale(current);
  for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
  listeners.add(listener);
  return () => listeners.delete(listener);
}

export function useFontScale(): number {
  return useSyncExternalStore(subscribe, fontScale);
}

/**
 * fixed 弹层定位量纲纪律（全站唯一换算点）。CSS zoom 下三套坐标各归各位：
 * - `getBoundingClientRect` / `clientX·Y` 是**视觉 px**（被根 zoom 放大）；
 * - `window.innerWidth/innerHeight` 是 **CSS px**（zoom 不改视口 CSS 尺寸）；
 * - fixed 元素的 CSS 定位值渲染时被根 zoom **再乘一次**。
 * ⇒ 定位计算全程在 CSS 域做：测量值先除以 zoom 回 CSS 域（cssRect / menuPos），
 * 夹取/翻转/对齐都在 CSS 域算，落 style 直接用 CSS 值——渲染时恰好还原到目标
 * 视觉位置。混用两域即系统性偏移（缩放 ≠100% 时弹层飞离锚点，实测 18.5 视觉 px）。
 * zoom=100% 时一切换算恒等。
 */

/** 视觉 px → CSS px（cssRect/menuPos 的内核；未迁移完的散写点仍直接用它）。 */
export function cssPx(visual: number): number {
  const z = current / 100;
  return z === 1 ? visual : visual / z;
}

interface RectLike {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

/** 测量矩形（视觉 px）→ CSS 域：配合 window.innerWidth/innerHeight 直接比较。 */
export function cssRect(r: RectLike): RectLike {
  const z = current / 100;
  if (z === 1) return r;
  return {
    left: r.left / z,
    top: r.top / z,
    right: r.right / z,
    bottom: r.bottom / z,
    width: r.width / z,
    height: r.height / z,
  };
}

/** 指点菜单落点（x/y = clientX/Y 视觉 px；w/h = 菜单 CSS 尺寸）：CSS 域夹回
 *  视口内（四边留 8px），返回值即 style 的 left/top。 */
export function menuPos(x: number, y: number, w: number, h: number): { left: number; top: number } {
  const p = cssRect({ left: x, top: y, right: x, bottom: y, width: 0, height: 0 });
  return clampToViewport(p.left, p.top, w, h);
}

/** 贴着触发按钮摆的弹层落点：anchor 与 width/height 都是视觉 px（量出来的）。
 *  左对齐按钮、摆在它下方；下方放不下翻到按钮上方（弹层不盖住自己的按钮）；
 *  两头都放不下再夹回视口。 */
export function anchorPos(
  anchor: RectLike,
  width: number,
  height: number,
): { left: number; top: number } {
  const a = cssRect(anchor);
  const size = cssRect({ left: 0, top: 0, right: width, bottom: height, width, height });
  const below = a.bottom + 4;
  const top = below + size.height <= window.innerHeight - 8 ? below : a.top - 4 - size.height;
  return clampToViewport(a.left, top, size.width, size.height);
}

function clampToViewport(left: number, top: number, w: number, h: number): { left: number; top: number } {
  return {
    left: Math.max(8, Math.min(left, window.innerWidth - w - 8)),
    top: Math.max(8, Math.min(top, window.innerHeight - h - 8)),
  };
}

/** 单测（node）里没有 document：那里只 import 类型，不落缩放。 */
if (typeof document !== 'undefined') {
  saved = stored();
  current = saved;
  applyFontScale(current);
}
