import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import { fontScale } from '@/lib/font-scale';
import { useMediaQuery } from '@/lib/use-media-query';

/**
 * 控件提示（替代原生 title）：hover/focus 显示、portal + fixed 定位——
 * overflow 容器裁不掉；滚动/缩放自动收起。触发器自身保持语义（不包按钮），
 * 键盘可达靠 focus。定位两步走：先按偏好侧（上下左右四向）摆，弹层渲染后量
 * 实际尺寸——越界就夹回视口内，偏好侧放不下就地翻侧（偏好侧只是偏好不是硬承诺）。
 */

const GAP = 10;
const MARGIN = 8;

interface TipBox {
  anchor: DOMRect;
  side: 'top' | 'bottom' | 'left' | 'right';
  align: 'center' | 'end';
  /** 量宽后算出的最终位置（首次渲染前 null → 摆屏外防闪）。 */
  pos: { left: number; top: number } | null;
}

export function Tooltip(props: {
  label: ReactNode;
  /** 偏好侧（缺省下侧；贴顶给 top、贴右缘的竖排按钮组给 left——弹层在按钮正左侧）。
   *  放不下时自动翻转。 */
  side?: 'top' | 'bottom' | 'left' | 'right';
  /** 水平对齐（仅上下侧生效）：缺省锚点居中；'end' = 弹层右缘对齐锚点右缘
   *  （右下角控件用，居中会让弹层横到锚点左侧之外、悬在移动路径上）。 */
  align?: 'center' | 'end';
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const [box, setBox] = useState<TipBox | null>(null);
  // 触屏没有 hover：tap 合成的 mouseenter 不会跟着 mouseleave（手指抬起不发它），
  // tooltip 会一直挂着关不掉——coarse 指针干脆不响应 hover/focus 显示。
  const coarse = useMediaQuery('(pointer: coarse)');

  const show = (): void => {
    // label 缺席 = 调用方此刻无话可说（如能力支持时不给理由）：不摆空壳框
    if (props.label == null || props.label === '') return;
    if (coarse) return;
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    // getBoundingClientRect 是视觉 px（被根 zoom 放大）：先除回 CSS 域存账，
    // 定位计算全在 CSS 域做（见下方 useLayoutEffect 的量纲纪律）。
    const z = fontScale() / 100;
    const anchor = {
      left: r.left / z, right: r.right / z,
      top: r.top / z, bottom: r.bottom / z,
      width: r.width / z, height: r.height / z,
    } as DOMRect;
    setBox({ anchor, side: props.side ?? 'bottom', align: props.align ?? 'center', pos: null });
  };
  const hide = (): void => setBox(null);

  // 弹层渲染后量实际尺寸定最终位置（pos 落状态，重渲不会被打回 -9999）：
  // 上下侧先夹水平，再判垂直放不放得下、放不下翻侧；左右侧同理竖向夹取+横向翻侧
  // （翻侧重进本 effect 再量一次）。
  // 量纲纪律（zoom≠100% 时混用即系统性偏移，实测 18.5 视觉 px）：getBoundingClientRect
  // 与 CSS zoom 相乘——是视觉 px；window.innerWidth/innerHeight 是 CSS px（CSS zoom
  // 不改视口尺寸，只改 fixed CSS 值的放大倍率）。故全程单域：测量值先除以当前 zoom
  // 回 CSS 域，夹取/翻转/对齐都在 CSS 域算（MARGIN/GAP 天然 CSS 域），落盘直接用
  // CSS 值——fixed 的 CSS 值会被根 zoom 再乘一次，恰好还原到目标视觉位置。
  // zoom=100% 时与旧算法逐字节等价。
  useLayoutEffect(() => {
    if (!box || box.pos) return;
    const tip = tipRef.current;
    if (!tip) return;
    const z = fontScale() / 100;
    const { anchor } = box;
    const rect = tip.getBoundingClientRect();
    const width = rect.width / z;
    const height = rect.height / z;
    const a = anchor;
    const clampMid = (mid: number, span: number, max: number): number =>
      Math.min(Math.max(mid, span / 2 + MARGIN), max - span / 2 - MARGIN);
    const fits = {
      bottom: a.bottom + GAP + height <= window.innerHeight - MARGIN,
      top: a.top - GAP - height >= MARGIN,
      right: a.right + GAP + width <= window.innerWidth - MARGIN,
      left: a.left - GAP - width >= MARGIN,
    };
    const flip: Record<TipBox['side'], TipBox['side']> = {
      bottom: 'top', top: 'bottom', right: 'left', left: 'right',
    };
    let side = box.side;
    if (!fits[side] && fits[flip[side]]) side = flip[side];
    const alignEnd = box.align === 'end';
    let left: number, top: number;
    if (side === 'top' || side === 'bottom') {
      // 居中/右缘对齐都在这里折算成最终左缘——不用 transform:translateX(-50%)，
      // 那个变换对左右侧（left 已是最终左缘）会再平移半个弹层宽，全局系统性偏移。
      const centerX = alignEnd ? a.right - width / 2 : a.left + a.width / 2;
      left = clampMid(centerX, width, window.innerWidth) - width / 2;
      top = side === 'bottom' ? a.bottom + GAP : a.top - GAP - height;
    } else {
      // clampMid 两个分支都返回夹取后的**中心**，转缘要再减半宽/半高
      const centerY = a.top + a.height / 2;
      top = clampMid(centerY, height, window.innerHeight) - height / 2;
      left = side === 'right' ? a.right + GAP : a.left - GAP - width;
    }
    setBox({ ...box, side, pos: { left, top } });
  }, [box]);

  // 滚动/缩放后 fixed 坐标就错了：一滚就收，下一次悬停再算
  useEffect(() => {
    if (!box) return;
    const onScroll = (): void => setBox(null);
    window.addEventListener('scroll', onScroll, true);
    window.addEventListener('resize', onScroll);
    return () => {
      window.removeEventListener('scroll', onScroll, true);
      window.removeEventListener('resize', onScroll);
    };
  }, [box]);

  return (
    <>
      <span
        ref={ref}
        onMouseEnter={show}
        onFocus={show}
        onMouseLeave={hide}
        onBlur={hide}
        className={cn('inline-flex min-w-0', props.className)}
      >
        {props.children}
      </span>
      {box &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            style={{
              position: 'fixed',
              left: box.pos?.left ?? -9999,
              top: box.pos?.top ?? -9999,
              // fixed + 只给 left 的盒按 shrink-to-fit 定宽（可用宽 = 视口宽 − left）：
              // 贴右缘时 left 很大、可用宽只剩零头，弹层渲染后二次回流被压窄，
              // CJK 逐字换行成竖排（浮球组实测）——钉死 max-content 保住测量宽。
              width: 'max-content',
            }}
            className="pointer-events-none z-[70] max-w-64 rounded-lg border border-edge/[0.12] bg-neutral-900 px-2.5 py-1.5 text-11 leading-4 text-neutral-300 shadow-mac [overflow-wrap:anywhere] break-words"
          >
            {props.label}
          </div>,
          document.body,
        )}
    </>
  );
}
