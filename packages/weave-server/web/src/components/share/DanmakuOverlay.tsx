import { useCallback, useEffect, useRef } from 'react';
import { api, type ShareDanmakuRow } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';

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

const POLL_MS = 3_000;
const TRACKS = 9;
const MAX_ON_SCREEN = 120;

/** 随机幅度受限的外观档：字号 12–17px、透明度 0.55–0.8、色相取界面友好的一段。 */
const FONT_SIZES = [12, 13, 14, 15, 16, 17];
const COLORS = ['#7dd3fc', '#c4b5fd', '#6ee7b7', '#fcd34d', '#fda4af', '#a5b4fc', '#e2e8f0'];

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
    const size = FONT_SIZES[d.seq % FONT_SIZES.length]!;
    const el = document.createElement('div');
    el.dataset.seq = String(d.seq);
    el.className = 'absolute left-0 whitespace-nowrap';
    el.style.top = `${8 + (d.seq % TRACKS) * ((h - 24) / TRACKS)}px`;
    el.style.fontSize = `${size}px`;
    el.style.fontFamily = "'Weave Mono', monospace";
    el.style.color = COLORS[d.seq % COLORS.length]!;
    el.style.opacity = String(0.55 + ((d.seq % 6) / 6) * 0.25);
    el.style.background = 'rgba(23,23,23,0.5)';
    el.style.borderRadius = '9999px';
    el.style.padding = '4px 12px';
    el.textContent = `${d.sender}  ${d.text}  ${d.sessionTitle}`;
    layer.appendChild(el);
    const width = el.offsetWidth;
    const speed = w / (9 + (d.seq % 4) * 1.5); // 9–13.5s 走完全屏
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
    (rows: ShareDanmakuRow[]): void => {
      if (rows.length === 0) return;
      const incomingEpoch = rows[0]!.epoch ?? '';
      if (epochRef.current !== '' && incomingEpoch !== '' && incomingEpoch !== epochRef.current) {
        clearAll();
      }
      epochRef.current = incomingEpoch;
      seenRef.current = Math.max(seenRef.current, ...rows.map((d) => d.seq));
      for (const d of rows) {
        if (seqsRef.current.has(d.seq)) continue;
        seqsRef.current.add(d.seq);
        spawn(d);
      }
    },
    [clearAll, spawn],
  );

  useEffect(() => {
    const pull = (): void => {
      void api
        .listDanmaku()
        .then((r) => absorb(r.danmaku.filter((d) => d.seq > seenRef.current)))
        .catch(() => {});
    };
    const off = registerInvalidator('share.danmaku', pull);
    const timer = setInterval(pull, POLL_MS);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [absorb]);

  return (
    <div
      ref={layerRef}
      className="pointer-events-none fixed inset-0 z-40 overflow-hidden"
      aria-hidden
    />
  );
}
