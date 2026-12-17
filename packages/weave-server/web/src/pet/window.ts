/** 贴边偷窥与拖拽记位：窗贴屏幕边缘时「沉下去」只露一小条（头），鼠标移入探出全身，
 * 移走自动收回。**窗永远完整在工作区内**——WPF 分层窗透明像素对鼠标穿透，
 * 窗滑出屏后露出的窄条若没有不透明像素就永远 hover 不到（CDP 实证）；
 * 故藏/露全部用绘制实现：canvas 底边/侧边就是天然的「屏幕边缘」裁剪线，
 * 精灵朝边外平移、身子被画布裁掉，视觉与沉到屏外一致而命中测试始终可靠。 */

import { API_BASE } from './data';
import { hostWebview, postToHost } from './host';
import { menuElement } from './menu';

export const reducedMotion = window.matchMedia('(prefers-reduced-motion: reduce)').matches;

/** 偷窥态露出的宽度（CSS px）：够一眼认出「那儿蹲着个东西」且可 hover。 */
export const PEEK_PX = 36;
/** 偷窥全藏时的缩放：缩小躲进边缘，悬停滑出并放大回常态。 */
export const PEEK_SCALE = 0.55;
/** 贴边判定：窗缘距所在屏工作区缘 ≤ 此值算贴边。 */
const SNAP_TOLERANCE = 24;
/** 展开/收回过渡时长（毫秒）。 */
const PEEK_TRANSITION_MS = 220;

export type PeekSide = 'left' | 'right' | 'bottom';

let peekSide: PeekSide | null = null; // 当前贴边侧（null = 自由位，不管窗）
let peekExpanded = false; // 鼠标在窗上 → 展开；移走/从未进来 → 收回头（初值 false：daemon 拉窗落贴边位就直接藏）
let dragging = false; // DragMove 模态循环进行中：暂停一切自动挪窗
let peekProgress = 1; // 1 = 常态位，0 = 全藏（只露 PEEK_PX）
let snapped = false; // 已完成一次性吸附（窗 flush 到工作区缘）
let lastTs = 0;

/** 窗口位置（屏幕 CSS px）。WebView2 的 screenX/Y 不随宿主挪窗更新 ⇒ 以宿主 pos: 回执为准。 */
let hostPos = { x: window.screenX, y: window.screenY };

export interface PeekState {
  side: PeekSide | null;
  progress: number;
  expanded: boolean;
  dragging: boolean;
}

export function peekState(): PeekState {
  return { side: peekSide, progress: peekProgress, expanded: peekExpanded, dragging };
}

/** 当前窗相对所在屏工作区的几何（CSS px）。 */
export function windowGeometry(): {
  wx: number; wy: number; ww: number; wh: number;
  availLeft: number; availTop: number; sw: number; sh: number;
} {
  const scr = window.screen;
  // 多屏：窗口可能落在副屏（坐标为负），availLeft/availTop 补工作区原点
  const availLeft = (scr as Screen & { availLeft?: number }).availLeft ?? 0;
  const availTop = (scr as Screen & { availTop?: number }).availTop ?? 0;
  return {
    wx: hostPos.x,
    wy: hostPos.y,
    ww: window.innerWidth,
    wh: window.innerHeight,
    availLeft,
    availTop,
    sw: scr.availWidth,
    sh: scr.availHeight,
  };
}

export type Geo = ReturnType<typeof windowGeometry>;

/** 贴边侧：窗缘距工作区缘 ≤ 容差即贴边。 */
function detectPeekSide(g: Geo): PeekSide | null {
  if (g.wx - g.availLeft <= SNAP_TOLERANCE) return 'left';
  if (g.availLeft + g.sw - (g.wx + g.ww) <= SNAP_TOLERANCE) return 'right';
  if (g.availTop + g.sh - (g.wy + g.wh) <= SNAP_TOLERANCE) return 'bottom';
  return null;
}

/**
 * 一次性吸附：进入贴边态时沿贴边轴把窗 flush 到工作区缘（另一轴不动）。
 * 只在这一刻挪窗——之后窗稳稳贴在缘上，整个窗都在屏内，命中区恒可靠。
 */
function snapToEdge(side: PeekSide, g: Geo): void {
  let nx = g.wx;
  let ny = g.wy;
  if (side === 'left') nx = g.availLeft;
  else if (side === 'right') nx = g.availLeft + g.sw - g.ww;
  else ny = g.availTop + g.sh - g.wh;
  // 目标与当前差不足半像素就视为已到位：浮点严格比较会把 DIP 换算的零点几
  // 像素残差当「没到位」，moveto 每拍重发、窗持续微挪。
  if (Math.abs(nx - g.wx) >= 0.5 || Math.abs(ny - g.wy) >= 0.5) postToHost(`moveto:${nx},${ny}`);
}

/** 每帧推进：贴边检测、一次性吸附、进度缓动（藏/露全在绘制层，不再挪窗）。 */
export function updatePeek(now: number): void {
  if (dragging) {
    lastTs = now; // DragMove 模态循环里宿主正被用户拖着走，我们不发 moveto
    snapped = false;
    return;
  }
  const dt = lastTs === 0 ? 16 : now - lastTs;
  lastTs = now;
  const side = detectPeekSide(windowGeometry());
  if (side !== peekSide) {
    peekSide = side;
    snapped = false;
    if (side === null) {
      peekProgress = Math.min(1, peekProgress + dt / PEEK_TRANSITION_MS); // 离开贴边 → 回全身
      return;
    }
    snapToEdge(side, windowGeometry());
    return;
  }
  if (peekSide === null) return;
  if (!snapped) {
    snapToEdge(peekSide, windowGeometry()); // moveto 异步，到位前每拍补发
    const g = windowGeometry();
    // ≤2px 就算到位：moveto 目标与宿主实际落点差 1px 时，≤1 的判据永远不满
    // 足 ⇒ snapped 反复跳变、moveto 每拍重发、窗持续 1px 微挪 = 整只高频颤动
    // （悬停贴边时实测）。
    const done =
      peekSide === 'left'
        ? g.wx - g.availLeft <= 2
        : peekSide === 'right'
          ? g.availLeft + g.sw - (g.wx + g.ww) <= 2
          : g.availTop + g.sh - (g.wy + g.wh) <= 2;
    if (done) snapped = true;
    return;
  }

  // 目标进度：展开 → 全身；收起 → 只露头。reducedMotion 直接跳到位。
  const goal = peekExpanded ? 1 : 0;
  if (reducedMotion) {
    peekProgress = goal;
  } else {
    const step = (goal - peekProgress) * Math.min(1, dt / PEEK_TRANSITION_MS);
    peekProgress += step;
    if (Math.abs(goal - peekProgress) < 0.01) peekProgress = goal;
  }
}

const POS_KEY = 'weave:pet-pos';

function savePos(): void {
  // 窗恒完整在屏内（吸附后贴缘），直接记当前位置即可
  const pos = hostPos;
  try {
    // localStorage 兜底（settings 写失败时下次至少同浏览器记得）
    localStorage.setItem(POS_KEY, JSON.stringify(pos));
  } catch {
    // 存不进就算了
  }
  // 权威记档进 settings（daemon 拉窗带 --pos；跨重启跨浏览器一致）。
  // WebView2 里 window.screenX/Y 即屏幕坐标（DIP）。
  void fetch(`${API_BASE}/settings`, {
    method: 'PUT',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ pet: { pos } }),
  }).catch(() => {});
}

export function initWindow(): void {
  window.addEventListener('mouseup', () => {
    dragging = false; // 普通浏览器没有 drag-end 回执，这里兜底解除
    document.body.classList.remove('dragging');
    savePos();
  });
  window.addEventListener('blur', () => {
    document.body.classList.remove('dragging');
    savePos();
  });
  // 宿主通道：pos:x,y = 窗口位置真值，drag-end:x,y = 拖拽结束回执（模态循环期间
  // 页面收不到 mouseup）。收到 drag-end 即解除拖拽标志并记位（updatePeek 恢复
  // 接管；若拖到了屏缘，下一拍自动进偷窥态）。
  hostWebview()?.addEventListener('message', (e) => {
    const msg = String((e as MessageEvent).data ?? '');
    const xy = msg.slice(msg.indexOf(':') + 1).split(',').map(Number);
    if (msg.startsWith('pos:') || msg.startsWith('drag-end:')) {
      if (Number.isFinite(xy[0]) && Number.isFinite(xy[1])) hostPos = { x: xy[0]!, y: xy[1]! };
    }
    if (msg.startsWith('drag-end')) {
      dragging = false;
      document.body.classList.remove('dragging');
      peekExpanded = true; // 松手瞬间鼠标还在窗上，先展开，移走再收
      savePos();
    }
  });

  // 位置以宿主为准：先问一次（WebView2 的 screenX/Y 在宿主挪窗后不更新）
  postToHost('pos-query');

  // 拖拽移动：按下即交宿主 DragMove 接管（模态循环，松手才返回）——页面只管
  // 发令与事后记位，不自己做 pointermove 追踪（透明窗里命中测试交给宿主最简）。
  // 右键不触发（留给菜单）；宿主侧没有 chrome.webview（普通浏览器调试）时静默。
  // **落在气泡/菜单上不进拖拽**：单击气泡是一次「零位移拖拽」，宿主模态循环
  // 会吞掉这次 click（mouseup 在 NC 拖拽里到不了页面）——open: 时序竞态，
  // 单击时灵时不灵、双击才行（实测）。可点元素上按住也不该挪窗，判据就一条：
  // target 在 bubbles/menu 里 = 手柄之外。
  window.addEventListener('mousedown', (e) => {
    if (e.button !== 0 || menuElement()) return;
    const target = e.target as Element | null;
    if (target?.closest('.bubble')) return; // #bubbles 容器本身 pointer-events:none，命中的必是 .bubble
    dragging = true; // DragMove 模态循环里 updatePeek 暂停挪窗，别跟手打架
    document.body.classList.add('dragging');
    postToHost('drag-start');
  });

  // 偷窥展开/收回：鼠标进窗展开、移走收回。偷窥态下窗大部分在屏外，露出的
  // 窄条本身就是 hover 区——mouseenter/mouseleave 在窗级监听即可。
  document.documentElement.addEventListener('mouseenter', () => {
    peekExpanded = true;
  });
  document.documentElement.addEventListener('mouseleave', () => {
    peekExpanded = false;
  });
}
