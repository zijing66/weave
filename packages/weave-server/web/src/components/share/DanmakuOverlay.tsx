import { useCallback, useEffect, useRef } from 'react';
import { api, type ShareDanmakuRow } from '@/lib/api';
import { registerInvalidator } from '@/lib/sse';

/**
 * dashboard 全屏弹幕层（B 站式，canvas 绘制）：所有分享会话的弹幕在整个
 * 视口随机轨道从右往左飞。**渲染走 canvas 而非 DOM**——弹幕是「一堆沿直线
 * 匀速移动的文本」，fillText + rAF 每帧只改坐标，零 DOM 零 React 参与，
 * 几百条同屏无 layout/paint 压力（DOM 版每条一个 div，50+ 就开始卡）。
 * 不引 pixi/troika：2D 平移不需要 WebGL/3D 字形运行时。
 *
 * 随机大小与颜色（幅度受限）+ 半透明；DPR 自适应；弹幕生命周期自管理
 * （x < -(宽+余量) 即出列），React 只负责「喂新弹幕进池子」。
 */

const POLL_MS = 3_000;
const TRACKS = 9;
/** 同屏上限（canvas 下几百条也无压力，限它是防刷屏看不清）。 */
const MAX_ON_SCREEN = 120;

/** 随机幅度受限的外观档：字号 12–17px、透明度 0.55–0.8、色相取界面友好的一段。 */
const FONT_SIZES = [12, 13, 14, 15, 16, 17];
const COLORS = ['#7dd3fc', '#c4b5fd', '#6ee7b7', '#fcd34d', '#fda4af', '#a5b4fc', '#e2e8f0'];

interface Flier extends ShareDanmakuRow {
  x: number;
  track: number;
  size: number;
  color: string;
  alpha: number;
  speed: number;
  width: number;
}

export function DanmakuOverlay() {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  // 池挂 ref 不进 state：rAF 循环每帧读写它，走 state 会整树重渲染
  const poolRef = useRef<Flier[]>([]);
  const seenRef = useRef(0);
  // 服务端游标纪元：daemon 重启即换——换纪元 = 旧账作废（seq 从头计数，
  // 拿旧 seenRef 去比会把新弹幕当已见全部丢掉，或反之历史重放刷屏）。
  const epochRef = useRef('');

  const absorb = useCallback((rows: ShareDanmakuRow[]): void => {
    if (rows.length === 0) return;
    const incomingEpoch = rows[0]!.epoch ?? '';
    if (epochRef.current !== '' && incomingEpoch !== '' && incomingEpoch !== epochRef.current) {
      poolRef.current = [];
      seenRef.current = 0;
    }
    epochRef.current = incomingEpoch;
    seenRef.current = Math.max(seenRef.current, ...rows.map((d) => d.seq));
    const canvas = canvasRef.current;
    const w = canvas?.clientWidth ?? window.innerWidth;
    const pool = poolRef.current;
    for (const d of rows) {
      if (pool.some((p) => p.seq === d.seq)) continue;
      pool.push({
        ...d,
        x: w,
        track: d.seq % TRACKS,
        size: FONT_SIZES[d.seq % FONT_SIZES.length]!,
        color: COLORS[d.seq % COLORS.length]!,
        alpha: 0.55 + ((d.seq % 6) / 6) * 0.25,
        speed: w / (9 + (d.seq % 4) * 1.5), // 9–13.5s 走完全屏
        width: 0, // 首帧量出
      });
    }
    if (pool.length > MAX_ON_SCREEN) pool.splice(0, pool.length - MAX_ON_SCREEN);
  }, []);

  useEffect(() => {
    const off = registerInvalidator('share.danmaku', () => {
      void api.listDanmaku().then((r) => absorb(r.danmaku.filter((d) => d.seq > seenRef.current))).catch(() => {});
    });
    const timer = setInterval(() => {
      void api
        .listDanmaku()
        .then((r) => absorb(r.danmaku.filter((d) => d.seq > seenRef.current)))
        .catch(() => {});
    }, POLL_MS);
    return () => {
      off();
      clearInterval(timer);
    };
  }, [absorb]);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;
    let raf = 0;
    let last = performance.now();

    const resize = (): void => {
      const dpr = Math.min(window.devicePixelRatio || 1, 2);
      canvas.width = canvas.clientWidth * dpr;
      canvas.height = canvas.clientHeight * dpr;
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    };
    resize();
    const ro = new ResizeObserver(resize);
    ro.observe(canvas);

    const trackTop = (track: number): number => 8 + track * ((canvas.clientHeight - 24) / TRACKS);

    const frame = (now: number): void => {
      const dt = Math.min((now - last) / 1000, 0.1);
      last = now;
      const w = canvas.clientWidth;
      const h = canvas.clientHeight;
      ctx.clearRect(0, 0, w, h);
      const pool = poolRef.current;
      for (let i = pool.length - 1; i >= 0; i--) {
        const f = pool[i]!;
        if (f.width === 0) {
          ctx.font = `${f.size}px 'Weave Mono', monospace`;
          f.width = ctx.measureText(`${f.sender} ${f.text} ${f.sessionTitle}`).width + 24;
        }
        f.x -= f.speed * dt;
        if (f.x < -f.width - 40) {
          pool.splice(i, 1);
          continue;
        }
        const y = trackTop(f.track) + f.size;
        // 半透明底 pill + 半透明文字（随机档 alpha）
        ctx.globalAlpha = f.alpha;
        ctx.font = `${f.size}px 'Weave Mono', monospace`;
        ctx.fillStyle = 'rgba(23,23,23,0.5)';
        ctx.beginPath();
        ctx.roundRect(f.x, y - f.size - 4, f.width, f.size + 12, (f.size + 12) / 2);
        ctx.fill();
        ctx.fillStyle = f.color;
        ctx.fillText(`${f.sender}  ${f.text}  ${f.sessionTitle}`, f.x + 12, y + 2);
      }
      ctx.globalAlpha = 1;
      raf = requestAnimationFrame(frame);
    };
    raf = requestAnimationFrame(frame);
    return () => {
      cancelAnimationFrame(raf);
      ro.disconnect();
    };
  }, []);

  return <canvas ref={canvasRef} className="pointer-events-none fixed inset-0 z-40 h-full w-full" aria-hidden />;
}
