import { useLayoutEffect, useRef, useState, type CSSProperties, type ReactNode } from 'react';
import { Overlay } from '@/components/ui/overlay';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';

export interface FloatingWindowSize {
  w: number;
  h: number;
}

export interface FloatingWindowPos {
  x: number;
  y: number;
}

const DEFAULT_MIN = { w: 360, h: 260 };
const SNAP_PX = 16;
type ResizeCorner = 'nw' | 'ne' | 'sw' | 'se';

function viewportSize(): { vw: number; vh: number } {
  return {
    vw: typeof window === 'undefined' ? 1280 : window.innerWidth,
    vh: typeof window === 'undefined' ? 800 : window.innerHeight,
  };
}

function effectiveMin(min: FloatingWindowSize): FloatingWindowSize {
  const { vw, vh } = viewportSize();
  const maxW = Math.max(160, vw - 32);
  const maxH = Math.max(160, vh - 32);
  return {
    w: Math.min(min.w, Math.max(160, Math.min(maxW, Math.round(vw * 0.6)))),
    h: Math.min(min.h, Math.max(160, Math.min(maxH, Math.round(vh * 0.5)))),
  };
}

function clampSize(size: FloatingWindowSize, min: FloatingWindowSize): FloatingWindowSize {
  const { vw, vh } = viewportSize();
  const effMin = effectiveMin(min);
  const maxW = Math.max(effMin.w, vw - 32);
  const maxH = Math.max(effMin.h, vh - 32);
  return {
    w: Math.min(Math.max(Math.round(size.w), effMin.w), maxW),
    h: Math.min(Math.max(Math.round(size.h), effMin.h), maxH),
  };
}

/**
 * 可拖动、可缩放、记住几何的非模态浮窗壳（Overlay 门户 + 标题栏拖动贴边贴角 + 四角拖拽）。
 * 移动端 / fullscreen 时退回铺满可视区；几何按视口钳制，换屏不丢窗。
 */
export function FloatingWindow({
  open,
  onClose,
  storageKey,
  header,
  children,
  defaultSize,
  minSize = DEFAULT_MIN,
  fullscreen = false,
  zIndex = 60,
  backdrop = 'bg-black/50',
  modal = false,
  dismissible = false,
  closeOnBackdrop = false,
  opacity = 1,
  className,
}: {
  open: boolean;
  onClose: () => void;
  storageKey: string;
  header: ReactNode | ((controls: { maximized: boolean; toggleMaximize: () => void }) => ReactNode);
  children: ReactNode;
  defaultSize: FloatingWindowSize;
  minSize?: FloatingWindowSize;
  fullscreen?: boolean;
  zIndex?: number;
  backdrop?: boolean | string;
  modal?: boolean;
  dismissible?: boolean;
  closeOnBackdrop?: boolean;
  /** 仅作用于窗口底色（投屏内容自身保持不透明）。 */
  opacity?: number;
  className?: string;
}) {
  const t = useT();
  const sizeKey = `${storageKey}:size`;
  const posKey = `${storageKey}:pos`;
  const [size, setSize] = useState<FloatingWindowSize>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(sizeKey) ?? 'null') as Partial<FloatingWindowSize> | null;
      if (typeof raw?.w === 'number' && typeof raw?.h === 'number') return clampSize({ w: raw.w, h: raw.h }, minSize);
    } catch {
      // 坏值回默认
    }
    return clampSize(defaultSize, minSize);
  });
  const [pos, setPos] = useState<FloatingWindowPos>(() => {
    try {
      const raw = JSON.parse(localStorage.getItem(posKey) ?? 'null') as Partial<FloatingWindowPos> | null;
      if (typeof raw?.x === 'number' && typeof raw?.y === 'number') return { x: raw.x, y: raw.y };
    } catch {
      // 坏值回默认
    }
    return { x: 0, y: 0 };
  });
  const [maximized, setMaximized] = useState(false);
  const effectiveFullscreen = fullscreen || maximized;
  const toggleMaximize = (): void => setMaximized((v) => !v);
  const panelRef = useRef<HTMLDivElement | null>(null);
  const sizeRef = useRef(size);
  const posRef = useRef(pos);
  sizeRef.current = size;
  posRef.current = pos;
  const resizeRef = useRef<{
    corner: ResizeCorner;
    x: number;
    y: number;
    left: number;
    top: number;
    w: number;
    h: number;
  } | null>(null);
  const dragRef = useRef<{ x: number; y: number; px: number; py: number } | null>(null);

  const clampPos = (x: number, y: number, s: FloatingWindowSize): FloatingWindowPos => {
    const { vw, vh } = viewportSize();
    const limX = Math.max(0, (vw - s.w) / 2);
    const limY = Math.max(0, (vh - s.h) / 2);
    return { x: Math.max(-limX, Math.min(limX, x)), y: Math.max(-limY, Math.min(limY, y)) };
  };

  const snapPos = (x: number, y: number, s: FloatingWindowSize): FloatingWindowPos => {
    const { vw, vh } = viewportSize();
    let left = (vw - s.w) / 2 + x;
    let top = (vh - s.h) / 2 + y;
    if (s.w <= vw) {
      if (left <= SNAP_PX) left = 0;
      else if (left + s.w >= vw - SNAP_PX) left = vw - s.w;
    }
    if (s.h <= vh) {
      if (top <= SNAP_PX) top = 0;
      else if (top + s.h >= vh - SNAP_PX) top = vh - s.h;
    }
    return clampPos(left - (vw - s.w) / 2, top - (vh - s.h) / 2, s);
  };

  const persist = (): void => {
    try {
      localStorage.setItem(sizeKey, JSON.stringify(sizeRef.current));
      localStorage.setItem(posKey, JSON.stringify(posRef.current));
    } catch {
      // 隐私模式禁写：本次会话有效
    }
  };

  useLayoutEffect(() => {
    if (effectiveFullscreen || !open) return;
    const clamp = (): void => {
      const next = clampSize(sizeRef.current, minSize);
      sizeRef.current = next;
      setSize(next);
      setPos((p) => clampPos(p.x, p.y, next));
    };
    clamp();
    window.addEventListener('resize', clamp);
    return () => window.removeEventListener('resize', clamp);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [effectiveFullscreen, open]);

  const onDragDown = (e: React.PointerEvent<HTMLDivElement>): void => {
    if (effectiveFullscreen) return;
    if ((e.target as HTMLElement).closest('button, input, select, textarea, a, [data-no-drag]')) return;
    dragRef.current = { x: e.clientX, y: e.clientY, px: pos.x, py: pos.y };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onDragMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const d = dragRef.current;
    if (!d) return;
    const next = snapPos(d.px + (e.clientX - d.x), d.py + (e.clientY - d.y), size);
    posRef.current = next;
    setPos(next);
  };
  const onDragUp = (): void => {
    if (!dragRef.current) return;
    dragRef.current = null;
    persist();
  };

  const onResizeDown = (e: React.PointerEvent<HTMLDivElement>, corner: ResizeCorner): void => {
    if (effectiveFullscreen) return;
    const { vw, vh } = viewportSize();
    const s = sizeRef.current;
    const p = posRef.current;
    resizeRef.current = {
      corner,
      x: e.clientX,
      y: e.clientY,
      left: (vw - s.w) / 2 + p.x,
      top: (vh - s.h) / 2 + p.y,
      w: s.w,
      h: s.h,
    };
    e.currentTarget.setPointerCapture(e.pointerId);
  };
  const onResizeMove = (e: React.PointerEvent<HTMLDivElement>): void => {
    const r = resizeRef.current;
    if (!r) return;
    const { vw, vh } = viewportSize();
    const min = effectiveMin(minSize);
    const east = r.corner.includes('e');
    const south = r.corner.includes('s');
    const right = r.left + r.w;
    const bottom = r.top + r.h;
    let w = east ? r.w + (e.clientX - r.x) : r.w - (e.clientX - r.x);
    let h = south ? r.h + (e.clientY - r.y) : r.h - (e.clientY - r.y);
    const maxW = east ? vw - r.left : right;
    const maxH = south ? vh - r.top : bottom;
    w = Math.min(Math.max(w, min.w), Math.max(min.w, maxW));
    h = Math.min(Math.max(h, min.h), Math.max(min.h, maxH));
    let left = east ? r.left : right - w;
    let top = south ? r.top : bottom - h;
    if (east) {
      if (left + w >= vw - SNAP_PX) w = Math.max(min.w, vw - left);
    } else if (left <= SNAP_PX) {
      w = Math.max(min.w, right);
      left = right - w;
    }
    if (south) {
      if (top + h >= vh - SNAP_PX) h = Math.max(min.h, vh - top);
    } else if (top <= SNAP_PX) {
      h = Math.max(min.h, bottom);
      top = bottom - h;
    }
    const next = { w: Math.round(w), h: Math.round(h) };
    const nextPos = clampPos(left - (vw - next.w) / 2, top - (vh - next.h) / 2, next);
    sizeRef.current = next;
    posRef.current = nextPos;
    setSize(next);
    setPos(nextPos);
  };
  const onResizeUp = (): void => {
    if (!resizeRef.current) return;
    resizeRef.current = null;
    persist();
  };
  const handleClose = (): void => {
    persist();
    onClose();
  };

  return (
    <Overlay
      open={open}
      onClose={handleClose}
      modal={modal}
      dismissible={modal && dismissible}
      closeOnBackdrop={modal && closeOnBackdrop}
      backdrop={modal ? backdrop : false}
      zIndex={zIndex}
      containerClassName={cn(
        effectiveFullscreen
          ? 'inset-0 flex'
          : 'inset-0 flex items-center justify-center p-3 sm:p-6',
        !modal && 'pointer-events-none',
      )}
      className="contents"
    >
      <div
        ref={panelRef}
        style={
          effectiveFullscreen
            ? undefined
            : ({
                width: size.w,
                height: size.h,
                transform: pos.x || pos.y ? `translate(${pos.x}px, ${pos.y}px)` : undefined,
                '--floating-opacity': String(Math.max(0, Math.min(1, opacity))),
                ...(opacity < 1
                  ? {
                      backgroundColor: `rgb(var(--w-neutral-950, 10 10 10) / ${Math.max(0, Math.min(1, opacity))})`,
                    }
                  : {}),
              } as CSSProperties)
        }
        className={cn(
          'relative flex min-h-0 flex-col overflow-hidden border border-edge/[0.08] bg-neutral-950 shadow-mac pointer-events-auto',
          effectiveFullscreen ? 'h-full w-full rounded-none' : 'rounded-xl',
          className,
        )}
      >
        <div
          onPointerDown={onDragDown}
          onPointerMove={onDragMove}
          onPointerUp={onDragUp}
          onPointerCancel={onDragUp}
          onDoubleClick={(e) => {
            if (effectiveFullscreen) return;
            if ((e.target as HTMLElement).closest('button, input, select, textarea, a, [data-no-drag]')) return;
            toggleMaximize();
          }}
          className={cn(
            'flex shrink-0 items-center gap-2 px-3 py-2',
            !effectiveFullscreen && 'cursor-move touch-none',
          )}
        >
          {typeof header === 'function' ? header({ maximized, toggleMaximize }) : header}
        </div>
        <div className="flex min-h-0 flex-1 flex-col">{children}</div>
        {!effectiveFullscreen && (
          <>
            {(
              [
                ['nw', 'left-0 top-0 cursor-nwse-resize', 'left-1 top-1 rounded-tl border-l border-t'],
                ['ne', 'right-0 top-0 cursor-nesw-resize', 'right-1 top-1 rounded-tr border-r border-t'],
                ['sw', 'left-0 bottom-0 cursor-nesw-resize', 'left-1 bottom-1 rounded-bl border-l border-b'],
                ['se', 'right-0 bottom-0 cursor-nwse-resize', 'right-1 bottom-1 rounded-br border-r border-b'],
              ] as const
            ).map(([corner, hitClass, markClass]) => (
              <div
                key={corner}
                role="separator"
                aria-label={t('app.resizeDialog')}
                onPointerDown={(e) => onResizeDown(e, corner)}
                onPointerMove={onResizeMove}
                onPointerUp={onResizeUp}
                onPointerCancel={onResizeUp}
                className={cn(
                  'absolute h-3 w-3 touch-none max-lg:h-5 max-lg:w-5',
                  hitClass,
                )}
              >
                <span
                  className={cn(
                    'pointer-events-none absolute h-2 w-2 border-edge/20',
                    markClass,
                  )}
                />
              </div>
            ))}
          </>
        )}
      </div>
    </Overlay>
  );
}
