import { useEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { CopyPathButton } from '@/components/ui/copy-button';
import { cssRect } from '@/lib/font-scale';
import { useMediaQuery } from '@/lib/use-media-query';
import { cn } from '@/lib/utils';

/** 消息正文弹层（hover/focus 查看完整正文；与 Tooltip 同定位法——portal+fixed+
 *  渲染后量尺寸夹回视口，量纲纪律 cssRect。与 Tooltip 三点不同：pointer-events
 *  开着（弹层内可滚动/可选中/可点复制）；超长内容 max-h+overflow-y-auto 滚动看；
 *  带复制钮。触屏没有 hover ⇒ coarse 指针改点击切换、点外部关闭（窄屏放下方）。 */
const POP_W = 340;
const POP_GAP = 8;
const POP_MARGIN = 8;

export function MessageBodyPopup({ body, children }: { body: string; children: ReactNode }) {
  const ref = useRef<HTMLSpanElement>(null);
  const boxRef = useRef<HTMLDivElement>(null);
  /** 弹层渲染后才量尺寸：锚点矩形先存 ref，量完算最终位置落 state。 */
  const anchorRef = useRef<{ left: number; top: number; right: number; bottom: number } | null>(null);
  const [open, setOpen] = useState(false);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);
  /** 收起走 150ms 延迟：触发行 → 弹层隔着 GAP，直接收会在路上断掉——
   *  进弹层（或回到触发行）即取消，真离开才落定。 */
  const hideTimer = useRef<number | null>(null);
  // 触屏没有 hover（tap 合成的 mouseenter 不跟 mouseleave）：coarse 指针走点击。
  const coarse = useMediaQuery('(pointer: coarse)');

  useEffect(
    () => () => {
      if (hideTimer.current) window.clearTimeout(hideTimer.current);
    },
    [],
  );

  const cancelHide = (): void => {
    if (hideTimer.current) {
      window.clearTimeout(hideTimer.current);
      hideTimer.current = null;
    }
  };

  const show = (): void => {
    cancelHide();
    const r = ref.current?.getBoundingClientRect();
    if (!r) return;
    anchorRef.current = cssRect(r);
    setPos(null);
    setOpen(true);
  };
  const hide = (): void => {
    cancelHide();
    hideTimer.current = window.setTimeout(() => setOpen(false), 150);
  };
  const toggle = (): void => {
    if (open) {
      cancelHide();
      setOpen(false);
    } else show();
  };

  // 弹层渲染后量实际尺寸定最终位置（pos 落 state，重渲不打回屏外）：
  // 窄屏（手机）放锚点下方、垂直翻侧夹取；宽屏先右后左翻侧、仍放不下贴右缘。
  // 全程 CSS 域量纲。
  useEffect(() => {
    if (!open || pos || !anchorRef.current) return;
    const el = boxRef.current;
    if (!el) return;
    const a = anchorRef.current;
    const { width, height } = cssRect(el.getBoundingClientRect());
    const W = Math.min(width, window.innerWidth - 2 * POP_MARGIN);
    const H = Math.min(height, window.innerHeight - 2 * POP_MARGIN);
    if (window.innerWidth < 480) {
      const left = Math.min(Math.max(a.left, POP_MARGIN), window.innerWidth - POP_MARGIN - W);
      let top = a.bottom + POP_GAP;
      if (top + H > window.innerHeight - POP_MARGIN) top = a.top - POP_GAP - H;
      setPos({ left, top: Math.max(top, POP_MARGIN) });
      return;
    }
    let left = a.right + POP_GAP;
    if (left + W > window.innerWidth - POP_MARGIN) left = a.left - POP_GAP - W;
    if (left < POP_MARGIN) left = window.innerWidth - POP_MARGIN - W;
    const top = Math.min(Math.max(a.top, POP_MARGIN), window.innerHeight - POP_MARGIN - H);
    setPos({ left, top });
  }, [open, pos]);

  // 滚动/缩放后 fixed 坐标就错了：立即收（不等延迟——坐标已失真）；
  // 弹层内部滚动不算（那是看长正文，滚动容器自身在弹层里）。
  useEffect(() => {
    if (!open) return;
    const onHide = (e: Event): void => {
      if (e.type === 'scroll' && boxRef.current?.contains(e.target as Node)) return;
      cancelHide();
      setOpen(false);
    };
    window.addEventListener('scroll', onHide, true);
    window.addEventListener('resize', onHide);
    return () => {
      window.removeEventListener('scroll', onHide, true);
      window.removeEventListener('resize', onHide);
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // 触屏点外部关闭（弹层与触发行内不算）。
  useEffect(() => {
    if (!open || !coarse) return;
    const onDown = (e: PointerEvent): void => {
      const t = e.target as Node | null;
      if (t && (ref.current?.contains(t) || boxRef.current?.contains(t))) return;
      cancelHide();
      setOpen(false);
    };
    document.addEventListener('pointerdown', onDown, true);
    return () => document.removeEventListener('pointerdown', onDown, true);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open, coarse]);

  return (
    <>
      <span
        ref={ref}
        onMouseEnter={coarse ? undefined : show}
        onFocus={coarse ? undefined : show}
        onMouseLeave={coarse ? undefined : hide}
        onBlur={coarse ? undefined : hide}
        onClick={coarse ? toggle : undefined}
        className={cn('inline-flex min-w-0', coarse && 'cursor-pointer')}
      >
        {children}
      </span>
      {open &&
        createPortal(
          <div
            ref={boxRef}
            style={{
              position: 'fixed',
              left: pos?.left ?? -9999,
              top: pos?.top ?? -9999,
              width: POP_W,
              maxWidth: `calc(100vw - ${2 * POP_MARGIN}px)`,
            }}
            className="z-[90] rounded-lg border border-edge/[0.12] bg-neutral-900 shadow-mac"
            onMouseEnter={coarse ? undefined : cancelHide}
            onMouseLeave={coarse ? undefined : hide}
          >
            <div className="flex items-center justify-end border-b border-edge/[0.08] px-1.5 py-1">
              <CopyPathButton path={body} label="tasks.activityCopy" />
            </div>
            <div className="max-h-56 overflow-y-auto whitespace-pre-wrap break-words px-2 py-1.5 text-11 leading-relaxed text-neutral-300">
              {body}
            </div>
          </div>,
          document.body,
        )}
    </>
  );
}
