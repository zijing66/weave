/** 渲染舞台：精灵动画、内容包围盒、命中区、瞳孔注视与贴边绘制区。 */

import {
  createSpritePlayer,
  GAZE_ROW,
  SPRITE_GRID,
  PET_ANIMATIONS as PET_ANIMS,
  type PetAnimation,
} from './sprite';
import { PEEK_PX, PEEK_SCALE, peekState, reducedMotion, updatePeek } from './window';
import { postToHost } from './host';
import { bubblesEl } from './bubbles';
import { menuElement } from './menu';
import { currentPetSize, isPaused, SIZE_PX } from './controls';

const canvas = document.getElementById('stage') as HTMLCanvasElement;
const ctx = canvas.getContext('2d')!;
const zzzEl = document.getElementById('zzz')!;

let sheet: HTMLImageElement | null = null;
/** 运行中播的行（资产 pet.json 的 busyAnimation 自声明，缺省 review）。 */
let busyAnimation: PetAnimation = 'review';
const player = createSpritePlayer('idle');

let mouseX = 0.5; // 窗内归一位置（0..1；0.5 = 居中）
/** 资产是否带 gaze 行（row 11）：高度不足 = v1/v2 旧资产，静默退回原行。 */
let hasGazeRow = false;

/** 动画时钟（毫秒）：只在播放时推进，`player.tick` 吃这个值。 */
let animClock = performance.now();
let lastTick = 0;

export function setBusyAnimation(anim: PetAnimation): void {
  busyAnimation = anim;
}

export function currentBusyAnimation(): PetAnimation {
  return busyAnimation;
}

export function playAnimation(anim: PetAnimation, loopForever: boolean): void {
  if (!isPaused()) player.play(anim, { loopForever });
}

/** 精灵内容包围盒（按动画行扫 alpha，逐行动画首帧时算一次）：偷窥对齐与
 * **窗口命中区**（宿主 SetWindowRgn）都用它——命中区贴合真实像素，
 * 空白处点穿到桌面，避免整块透明窗误触。 */
const contentBoxes = new Map<PetAnimation, { x0: number; y0: number; x1: number; y1: number }>();

function measureRow(img: HTMLImageElement, anim: PetAnimation): { x0: number; y0: number; x1: number; y1: number } | null {
  const frames = PET_ANIMS[anim].frames;
  const cw = SPRITE_GRID.cellWidth;
  const ch = SPRITE_GRID.cellHeight;
  const probe = document.createElement('canvas');
  probe.width = cw * frames;
  probe.height = ch;
  const pctx = probe.getContext('2d', { willReadFrequently: true });
  if (!pctx) return null;
  pctx.drawImage(img, 0, PET_ANIMS[anim].row * ch, probe.width, ch, 0, 0, probe.width, ch);
  const { data } = pctx.getImageData(0, 0, probe.width, ch);
  // 逐帧算单元格内包围盒再取并集（跨帧的绝对最大/最小不能直接对 cw 取模）
  let x0 = cw;
  let y0 = ch;
  let x1 = -1;
  let y1 = -1;
  for (let f = 0; f < frames; f++) {
    for (let y = 0; y < ch; y++) {
      for (let x = 0; x < cw; x++) {
        if (data[(y * probe.width + f * cw + x) * 4 + 3] > 8) {
          if (x < x0) x0 = x;
          if (x > x1) x1 = x;
          if (y < y0) y0 = y;
          if (y > y1) y1 = y;
        }
      }
    }
  }
  if (x1 < 0) return null;
  return { x0, y0, x1, y1 };
}

function contentBoxOf(anim: PetAnimation): { x0: number; y0: number; x1: number; y1: number } | null {
  if (!sheet) return null;
  let box = contentBoxes.get(anim);
  if (!box) {
    const measured = measureRow(sheet, anim);
    if (!measured) return null;
    box = measured;
    contentBoxes.set(anim, box);
  }
  return box;
}

/** 全部动画行的并集框：命中区/区域（SetWindowRgn）用它恒定基准——按当前动画
 * 的框缩张的话，挥手这类大幅动画一播区域就一伸一缩，肉眼是「宠物在变大变小」。 */
function unionBoxOf(): { x0: number; y0: number; x1: number; y1: number } | null {
  if (!sheet) return null;
  let x0 = SPRITE_GRID.cellWidth;
  let y0 = SPRITE_GRID.cellHeight;
  let x1 = -1;
  let y1 = -1;
  for (const anim of Object.keys(PET_ANIMS) as PetAnimation[]) {
    const b = contentBoxOf(anim);
    if (!b) continue;
    x0 = Math.min(x0, b.x0);
    y0 = Math.min(y0, b.y0);
    x1 = Math.max(x1, b.x1);
    y1 = Math.max(y1, b.y1);
  }
  return x1 < 0 ? null : { x0, y0, x1, y1 };
}

/** 常态绘制区：底部居中、单元比例适配（气泡留顶部空间）。 */
function normalPetRect(): { x: number; y: number; w: number; h: number } {
  const w = canvas.width;
  const h = canvas.height;
  const scale = Math.min(w / SPRITE_GRID.cellWidth, (h * 0.82) / SPRITE_GRID.cellHeight);
  const pw = SPRITE_GRID.cellWidth * scale;
  const ph = SPRITE_GRID.cellHeight * scale;
  return { x: (w - pw) / 2, y: h - ph, w: pw, h: ph };
}

/** 偷窥全藏位：整只缩小到 PEEK_SCALE、只露出靠边那一截——悬停滑出并放大回常态。
 * 露出量按**内容包围盒**对齐（单元格留白大，按整格对齐露出的会是空白）。 */
function peekPetRect(side: 'left' | 'right' | 'bottom'): { x: number; y: number; w: number; h: number } {
  const n = normalPetRect();
  const w = n.w * PEEK_SCALE;
  const h = n.h * PEEK_SCALE;
  const peekPx = PEEK_PX * (window.devicePixelRatio || 1);
  const box = contentBoxOf(player.current());
  const top = (box ? box.y0 : SPRITE_GRID.cellHeight * 0.2) / SPRITE_GRID.cellHeight;
  const left = (box ? box.x0 : SPRITE_GRID.cellWidth * 0.25) / SPRITE_GRID.cellWidth;
  const rightGap = (box ? SPRITE_GRID.cellWidth - 1 - box.x1 : SPRITE_GRID.cellWidth * 0.25) / SPRITE_GRID.cellWidth;
  if (side === 'bottom') {
    // 内容顶压在「画布底 − PEEK_PX」：头顶露出一条、身子沉出底缘
    return { x: n.x + (n.w - w) / 2, y: canvas.height - peekPx - top * h, w, h };
  }
  if (side === 'right') {
    return { x: canvas.width - peekPx - left * w, y: n.y + (n.h - h) / 2, w, h };
  }
  return { x: peekPx - (1 - rightGap) * w, y: n.y + (n.h - h) / 2, w, h };
}

/** 当前帧绘制区：常态位（满尺寸）与偷窥位（缩小贴边）按 peekProgress 插值。 */
function currentPetRect(): { x: number; y: number; w: number; h: number } {
  const n = normalPetRect();
  const peek = peekState();
  if (peek.side === null || peek.progress >= 1) return n;
  const p = peekPetRect(peek.side);
  const t = 1 - peek.progress; // 1 = 常态位（progress 1），0 = 藏身位
  return {
    x: n.x + (p.x - n.x) * t,
    y: n.y + (p.y - n.y) * t,
    w: n.w + (p.w - n.w) * t,
    h: n.h + (p.h - n.h) * t,
  };
}

/** 窗口命中区 = 精灵真实像素包围盒 ∪ 气泡 ∪ 菜单（宿主 SetWindowRgn）。
 * 区域外既不显示也不收鼠标 ⇒ 点空白处穿透到桌面，不会「点到窗」。
 * 偷窥过渡期间同时算常态位与藏身位并集——区域每帧缩张会带出成对
 * enter/leave，悬停判定跟着抖。 */
let lastRegionKey = '';
function syncRegion(): void {
  const dpr = window.devicePixelRatio || 1;
  // 恒用全动画并集框：动画切换（idle↔waving↔…）不再改变命中区——
  // 按当前动画框缩张 = 宠物随动画「变大变小」（挥手帧 bbox 明显大于 idle）
  const box = unionBoxOf();
  const peek = peekState();
  const rects = [currentPetRect()];
  // 过渡中与展开态都取「常态位 ∪ 藏身位」并集：只认当前位的话，过渡收敛的
  // 一瞬间两块之间的空隙被踢出命中区——鼠标停在那儿就 enter/leave 循环，
  // 宠物一伸一缩抖个不停（悬停抖动真凶）。全藏且鼠标不在窗上才收缩到那条缝。
  if (peek.side !== null && (peek.expanded || (peek.progress > 0.01 && peek.progress < 0.99)))
    rects.push(normalPetRect(), peekPetRect(peek.side));
  let x0 = Infinity;
  let y0 = Infinity;
  let x1 = -Infinity;
  let y1 = -Infinity;
  for (const rect of rects) {
    if (box) {
      x0 = Math.min(x0, rect.x + (box.x0 / SPRITE_GRID.cellWidth) * rect.w);
      x1 = Math.max(x1, rect.x + ((box.x1 + 1) / SPRITE_GRID.cellWidth) * rect.w);
      y0 = Math.min(y0, rect.y + (box.y0 / SPRITE_GRID.cellHeight) * rect.h);
      y1 = Math.max(y1, rect.y + ((box.y1 + 1) / SPRITE_GRID.cellHeight) * rect.h);
    } else {
      x0 = Math.min(x0, rect.x);
      y0 = Math.min(y0, rect.y);
      x1 = Math.max(x1, rect.x + rect.w);
      y1 = Math.max(y1, rect.y + rect.h);
    }
  }
  // 视线微移 + 取整余量（CSS px；区域在设备像素坐标系，dpr 别丢）
  const pad = 5 * dpr; // 取整余量（原视线微移 LEAN_MAX 已退役，留 5px 抗边缘裁切）
  x0 -= pad;
  y0 -= pad;
  x1 += pad;
  y1 += pad;
  // 区域量化到 4 设备像素：zzz 浮动这类 1~2px 的逐帧变化不再
  // 触发 SetWindowRgn 重设（每帧重设带一拍重绘，肉眼即抖）。
  x0 = Math.floor(x0 / 4) * 4;
  y0 = Math.floor(y0 / 4) * 4;
  x1 = Math.ceil(x1 / 4) * 4;
  y1 = Math.ceil(y1 / 4) * 4;
  const overlays: Element[] = [...bubblesEl.children];
  if (zzzEl.classList.contains('show')) overlays.push(zzzEl);
  const menu = menuElement();
  if (menu) overlays.push(menu);
  for (const el of overlays) {
    const r = el.getBoundingClientRect();
    if (r.width <= 0 || r.height <= 0) continue;
    x0 = Math.min(x0, r.left * dpr);
    y0 = Math.min(y0, r.top * dpr);
    x1 = Math.max(x1, r.right * dpr);
    y1 = Math.max(y1, r.bottom * dpr);
  }
  const rx = Math.max(0, Math.round(x0));
  const ry = Math.max(0, Math.round(y0));
  const rw = Math.round(Math.min(canvas.width, x1) - rx);
  const rh = Math.round(Math.min(canvas.height, y1) - ry);
  if (rw <= 0 || rh <= 0) return;
  const key = `${rx},${ry},${rw},${rh}`;
  if (key === lastRegionKey) return;
  lastRegionKey = key;
  postToHost(`region:${rx},${ry},${rw},${rh}`);
}

/** 睡眠（sleep）时头右上飘 zzz；位置跟着绘制区与视线微移走，停止时冻住。
 * 字号与浮距按宠物档等比缩放（small 为基准 1）。 */
function syncZzz(): void {
  const cur = player.current();
  const resting = cur === 'sleep';
  zzzEl.classList.toggle('show', resting);
  zzzEl.classList.toggle('frozen', isPaused());
  if (!resting) return;
  const s = SIZE_PX[currentPetSize()].w / SIZE_PX.small.w;
  zzzEl.style.setProperty('--zzz-scale', s.toFixed(2));
  const r = currentPetRect();
  const box = contentBoxOf(cur);
  // 倒挂睡眠行：丝线顶到格顶会把 y0 拉满格，zzz 会飘到窗顶离头太远——锚回身体段
  const bodyTop = cur === 'sleep' && box ? Math.max(box.y0, Math.round(SPRITE_GRID.cellHeight * 0.35)) : box?.y0;
  const right = box ? r.x + ((box.x1 + 1) / SPRITE_GRID.cellWidth) * r.w : r.x + r.w;
  const top = bodyTop !== undefined ? r.y + (bodyTop / SPRITE_GRID.cellHeight) * r.h : r.y;
  // 容器（44×40×s）右上角锚在头部右上：偏移量随容器放大同步调大
  zzzEl.style.left = `${Math.round(right - 22 * s)}px`;
  zzzEl.style.top = `${Math.round(top - 20 * s)}px`;
}

export function fitCanvas(): void {
  // 宠物窗尺寸由宿主给定（右键可调档）；画布按 devicePixelRatio 出清晰像素
  const dpr = window.devicePixelRatio || 1;
  canvas.width = Math.round(canvas.clientWidth * dpr);
  canvas.height = Math.round(canvas.clientHeight * dpr);
  ctx.imageSmoothingEnabled = false; // 像素风精灵禁平滑
}

/** 当前绘制行：idle 且鼠标在中心右侧（留 0.1 居中死区）用 gaze 行。 */
function drawRowOf(anim: PetAnimation): number {
  if (hasGazeRow && anim === 'idle' && mouseX > 0.6) return GAZE_ROW;
  return PET_ANIMS[anim].row;
}

export function initStage(): void {
  window.addEventListener('mousemove', (e) => {
    mouseX = e.clientX / Math.max(1, window.innerWidth);
  });
}

export function startLoop(): void {
  if (reducedMotion) {
    // 静止首帧：动画契约时长表不走，但偷窥仍要动（贴边检测/展开收回）——
    // 低频节拍替代 rAF，进度直接跳位（updatePeek 里 reducedMotion 分支）
    const tick = (now: number): void => {
      updatePeek(now);
      if (sheet) {
        const r = currentPetRect();
        ctx.clearRect(0, 0, canvas.width, canvas.height);
        ctx.drawImage(sheet, 0, drawRowOf('idle') * SPRITE_GRID.cellHeight, SPRITE_GRID.cellWidth, SPRITE_GRID.cellHeight, r.x, r.y, r.w, r.h);
        syncZzz();
        syncRegion();
      }
      window.setTimeout(tick, 250);
    };
    window.setTimeout(tick, 250);
    return;
  }
  const render = (now: number): void => {
    updatePeek(now);
    if (sheet) {
      // 动画时钟：停止时冻结（恢复后从原处接着走，不按真实流逝快进）
      const dt = lastTick === 0 ? 0 : now - lastTick;
      lastTick = now;
      if (!isPaused()) animClock += dt;
      const frame = player.tick(animClock);
      const r = currentPetRect();
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.drawImage(
        sheet,
        Math.min(frame, SPRITE_GRID.columns - 1) * SPRITE_GRID.cellWidth,
        drawRowOf(player.current()) * SPRITE_GRID.cellHeight,
        SPRITE_GRID.cellWidth,
        SPRITE_GRID.cellHeight,
        r.x,
        r.y,
        r.w,
        r.h,
      );
      syncZzz();
      syncRegion();
    }
    requestAnimationFrame(render);
  };
  requestAnimationFrame(render);
}

export async function loadSheet(petId: string, updatedAt: number): Promise<void> {
  const img = new Image();
  img.src = `/pets/${encodeURIComponent(petId)}/spritesheet?v=${updatedAt}`;
  await img.decode().catch(() => {});
  if (img.naturalWidth > 0) {
    sheet = img;
    // gaze 行在位（资产高 ≥ 12 行）才启用注视切换；旧资产静默退回原行
    hasGazeRow = img.naturalHeight >= GAZE_ROW * SPRITE_GRID.cellHeight + SPRITE_GRID.cellHeight;
    unionBoxOf(); // 预热：全动画行并集框（命中区基准）与偷窥对齐立刻有真值
  }
}
