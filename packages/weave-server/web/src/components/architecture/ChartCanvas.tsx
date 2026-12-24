import {
  useCallback,
  useEffect,
  useRef,
  useState,
  type KeyboardEvent,
  type ReactNode,
} from 'react';
import { Loader2, RotateCcw, ZoomIn, ZoomOut } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Tooltip } from '@/components/ui/tooltip';

export interface ChartSize {
  width: number;
  height: number;
}

export interface ChartView {
  scale: number;
  x: number;
  y: number;
}

const MIN_SCALE = 1;
const MAX_SCALE = 8;

function clampScale(scale: number): number {
  return Math.max(MIN_SCALE, Math.min(MAX_SCALE, scale));
}

export function useChartZoomPan(resetKey?: unknown): {
  view: ChartView;
  hostRef: (node: HTMLDivElement | null) => void;
  reset: () => void;
  zoomBy: (factor: number) => void;
  transformed: boolean;
} {
  const [view, setView] = useState<ChartView>({ scale: 1, x: 0, y: 0 });
  const [hostEl, setHostEl] = useState<HTMLDivElement | null>(null);
  const viewRef = useRef(view);
  viewRef.current = view;
  const hostRef = useRef<HTMLDivElement | null>(null);
  const bindHost = useCallback((node: HTMLDivElement | null): void => {
    hostRef.current = node;
    setHostEl(node);
  }, []);
  const pointersRef = useRef(new Map<number, { x: number; y: number }>());
  const pinchRef = useRef<{ distance: number } | null>(null);
  const dragRef = useRef<{ pointerId: number; lastX: number; lastY: number; moved: boolean } | null>(null);
  const draggedRef = useRef(false);

  const clampView = useCallback((next: ChartView): ChartView => {
    const scale = clampScale(next.scale);
    if (scale <= MIN_SCALE + 1e-4) return { scale: 1, x: 0, y: 0 };
    const el = hostRef.current;
    const width = el?.clientWidth ?? 0;
    const height = el?.clientHeight ?? 0;
    const minX = -width * (scale - 1);
    const minY = -height * (scale - 1);
    return {
      scale,
      x: Math.max(minX, Math.min(0, next.x)),
      y: Math.max(minY, Math.min(0, next.y)),
    };
  }, []);

  const apply = useCallback(
    (fn: (prev: ChartView) => ChartView): void => {
      setView((prev) => clampView(fn(prev)));
    },
    [clampView],
  );

  const zoomAt = useCallback(
    (factor: number, anchorX: number, anchorY: number): void => {
      apply((prev) => {
        const scale = clampScale(prev.scale * factor);
        const ratio = scale / prev.scale;
        const x = anchorX - (anchorX - prev.x) * ratio;
        const y = anchorY - (anchorY - prev.y) * ratio;
        return { scale, x, y };
      });
    },
    [apply],
  );

  const reset = useCallback((): void => {
    setView({ scale: 1, x: 0, y: 0 });
  }, []);

  const zoomBy = useCallback(
    (factor: number): void => {
      const el = hostRef.current;
      zoomAt(factor, (el?.clientWidth ?? 0) / 2, (el?.clientHeight ?? 0) / 2);
    },
    [zoomAt],
  );

  useEffect(() => {
    reset();
  }, [resetKey, reset]);

  useEffect(() => {
    if (!hostEl) return;
    const el = hostEl;
    const onWheel = (event: WheelEvent): void => {
      event.preventDefault();
      const rect = el.getBoundingClientRect();
      zoomAt(Math.exp(-event.deltaY * 0.0015), event.clientX - rect.left, event.clientY - rect.top);
    };
    const onClickCapture = (event: MouseEvent): void => {
      if (draggedRef.current) {
        draggedRef.current = false;
        event.preventDefault();
        event.stopPropagation();
      }
    };
    const onPointerDown = (event: PointerEvent): void => {
      if (event.pointerType === 'mouse' && event.button !== 0) return;
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      if (pointersRef.current.size === 1) {
        dragRef.current = { pointerId: event.pointerId, lastX: event.clientX, lastY: event.clientY, moved: false };
      } else if (pointersRef.current.size === 2) {
        const [a, b] = [...pointersRef.current.values()];
        if (a && b) pinchRef.current = { distance: Math.hypot(a.x - b.x, a.y - b.y) };
        dragRef.current = null;
      }
    };
    const onPointerMove = (event: PointerEvent): void => {
      if (!pointersRef.current.has(event.pointerId)) return;
      pointersRef.current.set(event.pointerId, { x: event.clientX, y: event.clientY });
      const rect = el.getBoundingClientRect();
      if (pointersRef.current.size >= 2) {
        const [a, b] = [...pointersRef.current.values()];
        if (a && b) {
          const distance = Math.hypot(a.x - b.x, a.y - b.y);
          const prev = pinchRef.current;
          if (prev && prev.distance > 0) {
            zoomAt(distance / prev.distance, (a.x + b.x) / 2 - rect.left, (a.y + b.y) / 2 - rect.top);
          }
          pinchRef.current = { distance };
        }
        return;
      }
      const drag = dragRef.current;
      if (!drag || drag.pointerId !== event.pointerId) return;
      const dx = event.clientX - drag.lastX;
      const dy = event.clientY - drag.lastY;
      if (!drag.moved && Math.hypot(event.clientX - drag.lastX, event.clientY - drag.lastY) < 3) return;
      if (!drag.moved) {
        drag.moved = true;
        draggedRef.current = true;
        try {
          el.setPointerCapture(event.pointerId);
        } catch {
          /* pointer capture optional */
        }
      }
      drag.lastX = event.clientX;
      drag.lastY = event.clientY;
      if (viewRef.current.scale > MIN_SCALE + 1e-4) {
        event.preventDefault();
        apply((prev) => ({ ...prev, x: prev.x + dx, y: prev.y + dy }));
      }
    };
    const finishPointer = (event: PointerEvent): void => {
      pointersRef.current.delete(event.pointerId);
      if (pointersRef.current.size < 2) pinchRef.current = null;
      const drag = dragRef.current;
      if (drag?.pointerId === event.pointerId) {
        if (drag.moved) {
          window.setTimeout(() => {
            draggedRef.current = false;
          }, 0);
        } else {
          draggedRef.current = false;
        }
        dragRef.current = null;
      }
    };
    el.addEventListener('wheel', onWheel, { passive: false });
    el.addEventListener('click', onClickCapture, true);
    el.addEventListener('pointerdown', onPointerDown);
    el.addEventListener('pointermove', onPointerMove);
    el.addEventListener('pointerup', finishPointer);
    el.addEventListener('pointercancel', finishPointer);
    return () => {
      el.removeEventListener('wheel', onWheel);
      el.removeEventListener('click', onClickCapture, true);
      el.removeEventListener('pointerdown', onPointerDown);
      el.removeEventListener('pointermove', onPointerMove);
      el.removeEventListener('pointerup', finishPointer);
      el.removeEventListener('pointercancel', finishPointer);
    };
  }, [hostEl, zoomAt, apply]);

  return {
    view,
    hostRef: bindHost,
    reset,
    zoomBy,
    transformed: view.scale > MIN_SCALE + 1e-3 || Math.abs(view.x) > 0.5 || Math.abs(view.y) > 0.5,
  };
}

export function ChartLoadingMask({
  loading,
  label,
  className,
}: {
  loading: boolean;
  label?: string;
  className?: string;
}) {
  const t = useT();
  if (!loading) return null;
  return (
    <div
      role="status"
      aria-live="polite"
      aria-busy="true"
      className={cn(
        'absolute inset-0 z-20 flex items-center justify-center bg-neutral-950/45 p-2 backdrop-blur-[1px]',
        className,
      )}
    >
      <span className="inline-flex items-center gap-2 rounded-full border border-edge/20 bg-neutral-900/90 px-3 py-1.5 text-11 font-medium text-neutral-100 shadow-lg">
        <Loader2 size={14} className="animate-spin text-sky-400" />
        {label ?? t('arch.loading')}
      </span>
    </div>
  );
}

export function ChartCanvas({
  children,
  onZoomIn,
  onZoomOut,
  onResetView,
  extraToolbar,
  className,
}: {
  children: (size: ChartSize) => ReactNode;
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onResetView?: () => void;
  extraToolbar?: ReactNode;
  className?: string;
}) {
  const hostRef = useRef<HTMLDivElement | null>(null);
  const [size, setSize] = useState<ChartSize>({ width: 0, height: 0 });

  useEffect(() => {
    const el = hostRef.current;
    if (!el) return;
    const update = (width: number, height: number): void => {
      const next = { width: Math.round(width), height: Math.round(height) };
      setSize((prev) => (prev.width === next.width && prev.height === next.height ? prev : next));
    };
    const rect = el.getBoundingClientRect();
    update(rect.width - (parseFloat(getComputedStyle(el).paddingLeft) + parseFloat(getComputedStyle(el).paddingRight)), rect.height - (parseFloat(getComputedStyle(el).paddingTop) + parseFloat(getComputedStyle(el).paddingBottom)));
    const observer = new ResizeObserver((entries) => {
      const entry = entries[0];
      if (entry) update(entry.contentRect.width, entry.contentRect.height);
    });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);

  return (
    <div
      className={cn(
        'relative flex min-h-0 min-w-0 flex-1 overflow-hidden outline-none focus-visible:ring-1 focus-visible:ring-mac-accent/40',
        className,
      )}
      tabIndex={0}
      onKeyDown={(event) => chartViewKeyDown(event, { onZoomIn, onZoomOut, onResetView })}
    >
      <div ref={hostRef} className="relative h-full min-h-0 w-full min-w-0 overflow-hidden p-1.5 md:p-2">
        <div className="relative h-full min-h-0 w-full min-w-0 overflow-hidden">
          {size.width > 0 && size.height > 0 ? children(size) : null}
        </div>
      </div>
      <ChartToolbar
        onZoomIn={onZoomIn}
        onZoomOut={onZoomOut}
        onResetView={onResetView}
        extraToolbar={extraToolbar}
      />
    </div>
  );
}

export function ChartToolbar({
  onZoomIn,
  onZoomOut,
  onResetView,
  extraToolbar,
  className,
}: {
  onZoomIn?: () => void;
  onZoomOut?: () => void;
  onResetView?: () => void;
  extraToolbar?: ReactNode;
  className?: string;
}) {
  const t = useT();
  if (!onZoomIn && !onZoomOut && !onResetView && !extraToolbar) return null;
  return (
    <div
      className={cn(
        'absolute right-2 top-2 z-10 flex items-center gap-1 rounded-lg bg-neutral-900/80 p-0.5 backdrop-blur',
        className,
      )}
    >
      {extraToolbar}
      {onZoomOut && (
        <Tooltip label={t('arch.chart.zoomOut')}>
          <Button
            size="sm"
            variant="outline"
            className="h-7 w-7 border-neutral-700/70 bg-neutral-900/60 px-0"
            aria-label={t('arch.chart.zoomOut')}
            onClick={onZoomOut}
          >
            <ZoomOut size={13} />
          </Button>
        </Tooltip>
      )}
      {onZoomIn && (
        <Tooltip label={t('arch.chart.zoomIn')}>
          <Button
            size="sm"
            variant="outline"
            className="h-7 w-7 border-neutral-700/70 bg-neutral-900/60 px-0"
            aria-label={t('arch.chart.zoomIn')}
            onClick={onZoomIn}
          >
            <ZoomIn size={13} />
          </Button>
        </Tooltip>
      )}
      {onResetView && (
        <Tooltip label={t('arch.chart.resetView')}>
          <Button
            size="sm"
            variant="outline"
            className="h-7 w-7 border-neutral-700/70 bg-neutral-900/60 px-0"
            aria-label={t('arch.chart.resetView')}
            onClick={onResetView}
          >
            <RotateCcw size={13} />
          </Button>
        </Tooltip>
      )}
    </div>
  );
}

export function chartViewKeyDown(
  event: KeyboardEvent<HTMLElement>,
  actions: { onZoomIn?: () => void; onZoomOut?: () => void; onResetView?: () => void },
): void {
  const target = event.target as HTMLElement | null;
  if (target && ['INPUT', 'TEXTAREA', 'SELECT'].includes(target.tagName)) return;
  if (event.key === 'Escape' || event.key === '0') {
    if (actions.onResetView) {
      event.preventDefault();
      actions.onResetView();
    }
  } else if (event.key === '+' || event.key === '=') {
    if (actions.onZoomIn) {
      event.preventDefault();
      actions.onZoomIn();
    }
  } else if (event.key === '-') {
    if (actions.onZoomOut) {
      event.preventDefault();
      actions.onZoomOut();
    }
  }
}
