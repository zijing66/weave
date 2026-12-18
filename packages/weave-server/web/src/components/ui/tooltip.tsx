import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { cn } from '@/lib/utils';
import { cssRect } from '@/lib/font-scale';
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
  anchor: Pick<DOMRect, 'left' | 'top' | 'right' | 'bottom' | 'width' | 'height'>;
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
  /** 可交互（缺省 false = 纯提示、鼠标穿透）：弹层可选中复制，指针移入弹层不收起。 */
  interactive?: boolean;
  /** 触屏点按切换显示（缺省 false = 触屏不显示；桌面仍走 hover/focus）。 */
  tap?: boolean;
  children: ReactNode;
  className?: string;
}) {
  const ref = useRef<HTMLSpanElement>(null);
  const tipRef = useRef<HTMLDivElement>(null);
  const hideTimer = useRef<number | null>(null);
  const [box, setBox] = useState<TipBox | null>(null);
  // 触屏没有 hover：tap 合成的 mouseenter 不会跟着 mouseleave（手指抬起不发它），
  // tooltip 会一直挂着关不掉——coarse 指针干脆不响应 hover/focus 显示。
  const coarse = useMediaQuery('(pointer: coarse)');

  const cancelHide = (): void => {
    if (hideTimer.current != null) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };
  useEffect(() => cancelHide, []);

  const showAt = (): void => {
    // label 缺席 = 调用方此刻无话可说（如能力支持时不给理由）：不摆空壳框
    if (props.label == null || props.label === '') return;
    cancelHide();
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    // 测量值先回 CSS 域存账，定位计算全在 CSS 域做（量纲纪律见 lib/font-scale.ts）。
    const anchor = cssRect(r);
    setBox({ anchor, side: props.side ?? 'bottom', align: props.align ?? 'center', pos: null });
  };
  const show = (): void => {
    if (coarse) return;
    showAt();
  };
  const hideNow = (): void => {
    cancelHide();
    setBox(null);
  };
  const toggleTap = (): void => {
    if (!coarse || !props.tap) return;
    if (box) {
      hideNow();
      return;
    }
    showAt();
  };
  const hide = (): void => {
    if (!props.interactive) {
      setBox(null);
      return;
    }
    cancelHide();
    hideTimer.current = window.setTimeout(() => {
      hideTimer.current = null;
      setBox(null);
    }, 160);
  };

  // 弹层渲染后量实际尺寸定最终位置（pos 落状态，重渲不会被打回 -9999）：
  // 上下侧先夹水平，再判垂直放不放得下、放不下翻侧；左右侧同理竖向夹取+横向翻侧
  // （翻侧重进本 effect 再量一次）。全程 CSS 域（量纲纪律见 lib/font-scale.ts）。
  useLayoutEffect(() => {
    if (!box || box.pos) return;
    const tip = tipRef.current;
    if (!tip) return;
    const { anchor } = box;
    const { width, height } = cssRect(tip.getBoundingClientRect());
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

  // 触屏点按模式：点外面收起（点自身由 toggleTap 开关）
  useEffect(() => {
    if (!box || !coarse || !props.tap) return;
    const onDown = (e: PointerEvent): void => {
      const target = e.target as Node;
      if (ref.current?.contains(target) || tipRef.current?.contains(target)) return;
      setBox(null);
    };
    window.addEventListener('pointerdown', onDown, true);
    return () => window.removeEventListener('pointerdown', onDown, true);
  }, [box, coarse, props.tap]);

  return (
    <>
      <span
        ref={ref}
        onMouseEnter={coarse ? undefined : show}
        onFocus={coarse ? undefined : show}
        onMouseLeave={coarse ? undefined : hide}
        onBlur={coarse ? undefined : hide}
        onClick={props.tap ? toggleTap : undefined}
        className={cn('inline-flex min-w-0', props.className)}
      >
        {props.children}
      </span>
      {box &&
        createPortal(
          <div
            ref={tipRef}
            role="tooltip"
            onMouseEnter={props.interactive ? cancelHide : undefined}
            onMouseLeave={props.interactive ? hideNow : undefined}
            style={{
              position: 'fixed',
              left: box.pos?.left ?? -9999,
              top: box.pos?.top ?? -9999,
              // fixed + 只给 left 的盒按 shrink-to-fit 定宽（可用宽 = 视口宽 − left）：
              // 贴右缘时 left 很大、可用宽只剩零头，弹层渲染后二次回流被压窄，
              // CJK 逐字换行成竖排（浮球组实测）——钉死 max-content 保住测量宽。
              width: 'max-content',
            }}
            className={cn(
              'z-[90] max-w-64 rounded-lg border border-edge/[0.12] bg-neutral-900 px-2.5 py-1.5 text-11 leading-4 text-neutral-300 shadow-mac [overflow-wrap:anywhere] break-words',
              props.interactive ? 'pointer-events-auto select-text' : 'pointer-events-none',
            )}
          >
            {props.label}
          </div>,
          document.body,
        )}
    </>
  );
}
