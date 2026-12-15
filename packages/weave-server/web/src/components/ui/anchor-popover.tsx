import { useCallback, useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react';
import { createPortal } from 'react-dom';
import { anchorPos } from '@/lib/font-scale';
import { cn } from '@/lib/utils';

interface AnchorPopoverProps {
  /** 触发按钮本体：弹层贴着它摆；点在它上面不收（开合切换归按钮自己的 onClick）。 */
  anchor: HTMLElement;
  onClose: () => void;
  /** 暂停收起手势（弹层里的编辑器 / 确认框开着时由它们自己结算）。 */
  paused?: boolean;
  className?: string;
  children: ReactNode;
}

/**
 * 贴着触发按钮摆的弹层（项目行的终端 / 启动进程弹层共用）：portal 到 body（侧栏的
 * backdrop-filter 会裁剪 fixed 后代），按实测尺寸定位；点外面 / 滚动 / Esc 收起。
 */
export function AnchorPopover({ anchor, onClose, paused = false, className, children }: AnchorPopoverProps) {
  const ref = useRef<HTMLDivElement | null>(null);
  const [pos, setPos] = useState<{ left: number; top: number } | null>(null);

  const place = useCallback(() => {
    const el = ref.current;
    if (!el) return;
    const r = el.getBoundingClientRect();
    const next = anchorPos(anchor.getBoundingClientRect(), r.width, r.height);
    setPos((prev) => (prev && prev.left === next.left && prev.top === next.top ? prev : next));
  }, [anchor]);

  // 首帧量的是真实尺寸；内容后来长高变矮（列表加载、进二级）跟着重摆。
  useLayoutEffect(() => {
    place();
    const ro = new ResizeObserver(place);
    ro.observe(ref.current!);
    window.addEventListener('resize', place);
    return () => {
      ro.disconnect();
      window.removeEventListener('resize', place);
    };
  }, [place]);

  useEffect(() => {
    if (paused) return;
    const close = (e: Event): void => {
      if (e instanceof KeyboardEvent) {
        if (e.key === 'Escape') onClose();
        return;
      }
      const target = e.target as Node;
      if (ref.current?.contains(target) || anchor.contains(target)) return;
      onClose();
    };
    window.addEventListener('pointerdown', close, true);
    window.addEventListener('scroll', close, { capture: true, passive: true });
    window.addEventListener('keydown', close);
    return () => {
      window.removeEventListener('pointerdown', close, true);
      window.removeEventListener('scroll', close, true);
      window.removeEventListener('keydown', close);
    };
  }, [anchor, onClose, paused]);

  return createPortal(
    <div
      ref={ref}
      style={pos ? { left: pos.left, top: pos.top } : { left: 0, top: 0, visibility: 'hidden' }}
      className={cn('fixed z-50 w-72 rounded-lg border border-edge/[0.08] bg-neutral-900 shadow-mac p-1', className)}
    >
      {children}
    </div>,
    document.body,
  );
}
