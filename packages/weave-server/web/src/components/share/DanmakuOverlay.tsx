import { useCallback, useEffect, useRef } from 'react';
import { api, type ShareDanmakuRow } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';
import { theme } from '@/lib/theme';

/**
 * dashboard 全屏弹幕层：所有分享会话的弹幕在整个视口随机轨道从右往左飞。
 * **位移交给合成层**——每条弹幕一个独立元素，Web Animations 只动 transform，
 * 浏览器在合成线程平移缓存纹理，零 JS 每帧、零像素重绘。canvas 版每帧
 * `clearRect` 整面会让显示合成器每帧全屏重光栅，软件渲染管线下帧率被拖到
 * 0.2–12fps（2026-12-01 trace + 活体对照定案），故弃 canvas。
 *
 * 随机大小与颜色（幅度受限）+ 半透明；弹幕生命周期自管理（动画结束即出列），
 * React 只负责「喂新弹幕进层」，不参与逐帧。
 */

const MAX_ON_SCREEN = 120;

/** 本地已弹出偏移量（纪元 + seq）：进 dashboard 只弹比它新的；没有偏移量
 *  （首次/清过本地）时服务端回近 24h 窗口全量。 */
const OFFSET_KEY = 'weave:danmaku-offset';

function readOffset(): { epoch: string; seq: number } | null {
  try {
    const raw = localStorage.getItem(OFFSET_KEY);
    if (!raw) return null;
    const parsed = JSON.parse(raw) as { epoch?: unknown; seq?: unknown };
    if (typeof parsed.epoch === 'string' && typeof parsed.seq === 'number' && Number.isFinite(parsed.seq)) {
      return { epoch: parsed.epoch, seq: parsed.seq };
    }
  } catch {
    // 坏档当没有偏移量
  }
  return null;
}

function writeOffset(epoch: string, seq: number): void {
  try {
    localStorage.setItem(OFFSET_KEY, JSON.stringify({ epoch, seq }));
  } catch {
    // 写不进就只在内存里记
  }
}

/** 随机幅度受限的外观档：字号 12–17px；字色两档随胶囊底反走（style.c 索引，
 *  旧 daemon 行无 style 时哈希兜底）：深色页面 = 浅底胶囊 + 深字；浅色页面 =
 *  深底胶囊 + 亮字。 */
const FONT_SIZES = [12, 13, 14, 15, 16, 17];
/** 浅底胶囊（深色页面用）上的深字。 */
const ON_LIGHT_COLORS = ['#0369a1', '#6d28d9', '#047857', '#b45309', '#be123c', '#4338ca'];
/** 深底胶囊（浅色页面用）上的亮字。 */
const ON_DARK_COLORS = ['#7dd3fc', '#c4b5fd', '#6ee7b7', '#fcd34d', '#fda4af', '#a5b4fc'];
/** 胶囊底：与页面背景反转——深色页面浅底、浅色页面深底。 */
export function danmakuPillBg(light: boolean): string {
  return light ? 'rgba(23,23,23,0.82)' : 'rgba(255,255,255,0.85)';
}
export function danmakuPillBorder(light: boolean): string {
  return light ? '1px solid rgba(255,255,255,0.15)' : '1px solid rgba(0,0,0,0.12)';
}

// 旧行兜底：后端没带 style 时从 seq 哈希导出（与旧随机观感一致）。
export function danmakuHash(seq: number): number {
  return Math.imul(seq, 2654435761) >>> 0;
}
/** 字色（seq 索引 + 主题反走）：主题重涂用，不必造整行。 */
export function danmakuTextColor(seq: number, light: boolean): string {
  const h = danmakuHash(seq);
  const st = { c: h % 6 };
  return (light ? ON_DARK_COLORS : ON_LIGHT_COLORS)[st.c]!;
}
/** 弹幕外观解析：优先后端 style，缺省哈希兜底。返回渲染所需的一切
 *  （color 已随胶囊底反走：light 页面 = 深底胶囊亮字，dark 页面 = 浅底胶囊深字）。 */
export function danmakuStyleOf(
  d: ShareDanmakuRow,
  light: boolean,
): { color: string; fontSize: number; topPct: number; opacity: number; speedIdx: number; pillBg: string; pillBorder: string } {
  const h = danmakuHash(d.seq);
  const st = d.style;
  return {
    color: (light ? ON_DARK_COLORS : ON_LIGHT_COLORS)[(st?.c ?? h) % 6]!,
    fontSize: FONT_SIZES[(st?.s ?? h) % 6]!,
    topPct: Math.min(92, Math.max(8, st?.y ?? 8 + ((h >>> 8) % 85))),
    opacity: Number(((st?.o ?? 55 + ((h >>> 16) % 26)) / 100).toFixed(2)),
    speedIdx: st?.v ?? h % 4,
    pillBg: danmakuPillBg(light),
    pillBorder: danmakuPillBorder(light),
  };
}

export function DanmakuOverlay() {
  const layerRef = useRef<HTMLDivElement | null>(null);
  const seenRef = useRef(0);
  // 在飞 seq：出列时从集合里删（不计历史，历史由 seenRef 挡）
  const seqsRef = useRef(new Set<number>());
  // 服务端游标纪元：daemon 重启即换——换纪元 = 旧账作废（seq 从头计数，
  // 拿旧账去比会把新弹幕当已见全部丢掉，或反之历史重放刷屏）。
  const epochRef = useRef('');

  const clearAll = useCallback((): void => {
    const layer = layerRef.current;
    if (layer) {
      for (const el of Array.from(layer.children)) el.remove();
    }
    seqsRef.current.clear();
    seenRef.current = 0;
  }, []);

  const spawn = useCallback((d: ShareDanmakuRow): void => {
    const layer = layerRef.current;
    if (!layer) return;
    const w = layer.clientWidth;
    const h = layer.clientHeight;
    const light = theme() === 'light';
    // 外观 = 后端广播时随机的 style（各端统一）；纵向位置按**当前视口高度**
    // 百分比落点（style.y），速度档也来自 style。
    const st = danmakuStyleOf(d, light);
    const el = document.createElement('div');
    el.dataset.seq = String(d.seq);
    el.className = 'absolute left-0 whitespace-nowrap';
    el.style.top = `${(st.topPct / 100) * h}px`;
    el.style.fontSize = `${st.fontSize}px`;
    el.style.fontFamily = "'Weave Mono', monospace";
    el.style.color = st.color;
    el.style.opacity = String(st.opacity);
    // 胶囊底与页面背景反转：深色页面浅底、浅色页面深底（描边补边界）
    el.style.background = st.pillBg;
    el.style.border = st.pillBorder;
    el.style.borderRadius = '9999px';
    el.style.padding = '4px 12px';
    // 主框胶囊：tag(会话名) tag(用户名) 内容（无会话名 = 全局弹幕，只挂用户名）。
    // tag 底随胶囊反转再压一档：浅底胶囊内深 tag、深底胶囊内浅 tag。
    if (d.sessionTitle) {
      const s = document.createElement('span');
      s.textContent = d.sessionTitle;
      s.style.cssText = `margin-right:6px;padding:1px 6px;border-radius:6px;font-size:11px;font-weight:500;background:${light ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.1)'}`;
      el.appendChild(s);
    }
    const u = document.createElement('span');
    u.textContent = d.sender;
    u.style.cssText = `margin-right:6px;padding:1px 6px;border-radius:6px;font-size:11px;font-weight:500;background:${light ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)'}`;
    el.appendChild(u);
    el.appendChild(document.createTextNode(d.text));
    layer.appendChild(el);
    const width = el.offsetWidth;
    const speed = w / (9 + st.speedIdx * 1.5); // 9–13.5s 走完全屏
    const anim = el.animate(
      [
        { transform: `translate3d(${w}px, 0, 0)` },
        { transform: `translate3d(${-(width + 40)}px, 0, 0)` },
      ],
      { duration: ((w + width + 40) / speed) * 1000, easing: 'linear' },
    );
    anim.onfinish = () => {
      el.remove();
      seqsRef.current.delete(d.seq);
    };
    while (layer.childElementCount > MAX_ON_SCREEN) {
      const oldest = layer.firstElementChild;
      if (!oldest) break;
      const seq = Number((oldest as HTMLElement).dataset.seq);
      oldest.remove();
      seqsRef.current.delete(seq);
    }
  }, []);

  const absorb = useCallback(
    (rows: ShareDanmakuRow[], incomingEpoch: string): void => {
      if (incomingEpoch && epochRef.current !== '' && incomingEpoch !== epochRef.current) {
        clearAll();
      }
      if (incomingEpoch) epochRef.current = incomingEpoch;
      if (rows.length === 0) {
        if (epochRef.current) writeOffset(epochRef.current, seenRef.current);
        return;
      }
      // 按 seq 升序飞（旧的先飞）；只弹比本地偏移量新的
      const fresh = rows.filter((d) => d.seq > seenRef.current).sort((a, b) => a.seq - b.seq);
      seenRef.current = Math.max(seenRef.current, ...rows.map((d) => d.seq));
      for (const d of fresh) {
        if (seqsRef.current.has(d.seq)) continue;
        seqsRef.current.add(d.seq);
        spawn(d);
      }
      if (epochRef.current) writeOffset(epochRef.current, seenRef.current);
    },
    [clearAll, spawn],
  );

  useEffect(() => {
    // 本地偏移量（纪元 + seq）：重进 dashboard 只弹上次之后的新弹幕；没有偏移量
    // （首次/清过本地/纪元换了）时服务端回近 24h 窗口全量。
    const saved = readOffset();
    if (saved) {
      epochRef.current = saved.epoch;
      seenRef.current = saved.seq;
    }
    // 零轮询：进页拉一拍（补上次离开后的新弹幕），之后只接 invalidate 失效帧
    // 拉增量；本窗自己发的走 POST 响应直出，不靠这拍。
    const pull = (): void => {
      void api
        .listDanmaku({ after: seenRef.current, epoch: epochRef.current })
        .then((r) => absorb(r.danmaku, r.epoch ?? ''))
        .catch(() => {});
    };
    pull();
    return registerInvalidator('share.danmaku', pull);
  }, [absorb]);

  // 主题切换重涂：胶囊是命令式 DOM（生成后不走 React 渲染），主题变了已在飞的
  // 不会自己跟——遍历在飞元素逐项刷底/边/字色/tag 底（内容与动画不动）。
  useEffect(() => {
    const repaint = (): void => {
      const layer = layerRef.current;
      if (!layer) return;
      const light = theme() === 'light';
      const pillBg = danmakuPillBg(light);
      const pillBorder = danmakuPillBorder(light);
      const tagBg = light ? 'rgba(255,255,255,0.16)' : 'rgba(0,0,0,0.1)';
      const userBg = light ? 'rgba(255,255,255,0.12)' : 'rgba(0,0,0,0.08)';
      for (const el of Array.from(layer.children) as HTMLElement[]) {
        el.style.background = pillBg;
        el.style.border = pillBorder;
        const seq = Number(el.dataset.seq ?? 0);
        el.style.color = danmakuTextColor(seq, light);
        const tags = el.querySelectorAll('span');
        if (tags[0]) tags[0].style.background = tagBg;
        if (tags[1]) tags[1].style.background = userBg;
      }
    };
    // theme.ts 模块级 listeners：subscribe 没导出，借 useSyncExternalStore 不可行
    //（组件外）——轮询档：每 2s 对比 data-theme，变了重涂（切换低频，成本可忽略）
    let last = document.documentElement.dataset.theme ?? '';
    const t = setInterval(() => {
      const cur = document.documentElement.dataset.theme ?? '';
      if (cur !== last) {
        last = cur;
        repaint();
      }
    }, 2_000);
    return () => clearInterval(t);
  }, []);

  return (
    <div
      ref={layerRef}
      className="pointer-events-none fixed inset-0 z-40 overflow-hidden"
      aria-hidden
    />
  );
}
