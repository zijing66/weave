import { useMemo, useRef, useState, type ReactNode, type RefObject } from 'react';
import { cn } from '@/lib/utils';
import { layoutGeometry, type DropSide, type LayoutNode, type PaneRect } from './core/pane-layout';

export interface PaneLayoutGridProps {
  layout: LayoutNode | null;
  holderRef?: RefObject<HTMLDivElement | null>;
  renderPane: (rect: PaneRect, paneId: string) => ReactNode;
  onAdjustWeights: (path: number[], index: number, delta: number) => void;
  paneProps?: (paneId: string) => React.HTMLAttributes<HTMLDivElement>;
  paneClassName?: (paneId: string) => string | undefined;
  dragPaneId?: string | null;
  dragOver?: { target: string; side: DropSide } | null;
  dragLabel?: string;
  remoteHit?: { target: string; side: DropSide } | null;
  flashPaneId?: string | null;
  empty?: ReactNode;
  overlay?: ReactNode;
  className?: string;
}

export function PaneLayoutGrid({
  layout,
  holderRef,
  renderPane,
  onAdjustWeights,
  paneProps,
  paneClassName,
  dragPaneId,
  dragOver,
  dragLabel,
  remoteHit,
  flashPaneId,
  empty,
  overlay,
  className,
}: PaneLayoutGridProps) {
  const localHolder = useRef<HTMLDivElement | null>(null);
  const holder = holderRef ?? localHolder;
  const [sepDrag, setSepDrag] = useState(false);
  const geo = useMemo(() => (layout ? layoutGeometry(layout) : null), [layout]);

  return (
    <div
      ref={holder}
      className={cn(
        'relative min-h-0 min-w-0 flex-1',
        // 只在拖分隔条/拖 pane 时禁选，平时要让 pane 内文字（对话气泡等）可选可复制
        (sepDrag || !!dragPaneId) && 'select-none',
        className,
      )}
    >
      {geo?.panes.map((rect) => (
        <div
          key={rect.paneId}
          className={cn(
            'absolute flex flex-col overflow-hidden',
            sepDrag ? 'transition-none' : 'transition-[left,top,width,height] duration-150 ease-out',
            dragPaneId === rect.paneId && 'opacity-60',
            flashPaneId === rect.paneId && 'pane-flash ring-2 ring-blue-400/70',
            paneClassName?.(rect.paneId),
          )}
          style={{
            left: `${rect.x * 100}%`,
            top: `${rect.y * 100}%`,
            width: `${rect.w * 100}%`,
            height: `${rect.h * 100}%`,
          }}
          {...paneProps?.(rect.paneId)}
        >
          {renderPane(rect, rect.paneId)}
          {dragOver?.target === rect.paneId && dragOver.side !== 'center' && (
            <div
              className={cn(
                'pointer-events-none absolute z-10 flex items-center justify-center bg-blue-500/15 p-2 ring-1 ring-blue-400/60',
                'transition-[left,top,width,height] duration-150 ease-out',
                dragOver.side === 'left' && 'inset-y-0 left-0 w-1/2',
                dragOver.side === 'right' && 'inset-y-0 right-0 w-1/2',
                dragOver.side === 'top' && 'inset-x-0 top-0 h-1/2',
                dragOver.side === 'bottom' && 'inset-x-0 bottom-0 h-1/2',
              )}
            >
              <span className="max-w-full truncate rounded bg-blue-500/80 px-2 py-0.5 text-10 text-white shadow-mac">
                {dragLabel ?? ''}
              </span>
            </div>
          )}
          {dragOver?.target === rect.paneId && dragOver.side === 'center' && (
            <div className="pointer-events-none absolute inset-2 z-10 flex items-center justify-center rounded ring-2 ring-blue-400/60">
              <span className="max-w-full truncate rounded bg-blue-500/80 px-2 py-0.5 text-10 text-white shadow-mac">
                {dragLabel ?? ''}
              </span>
            </div>
          )}
          {!dragPaneId && remoteHit?.target === rect.paneId && remoteHit.side !== 'center' && (
            <div
              className={cn(
                'pointer-events-none absolute z-10 bg-sky-500/10 outline outline-1 outline-dashed outline-sky-400/50',
                'transition-[left,top,width,height] duration-150 ease-out',
                remoteHit.side === 'left' && 'inset-y-0 left-0 w-1/2',
                remoteHit.side === 'right' && 'inset-y-0 right-0 w-1/2',
                remoteHit.side === 'top' && 'inset-x-0 top-0 h-1/2',
                remoteHit.side === 'bottom' && 'inset-x-0 bottom-0 h-1/2',
              )}
            />
          )}
          {!dragPaneId && remoteHit?.target === rect.paneId && remoteHit.side === 'center' && (
            <div className="pointer-events-none absolute inset-2 z-10 rounded outline outline-1 outline-dashed outline-sky-400/50" />
          )}
        </div>
      ))}
      {geo?.seps.map((sep) => (
        <div
          key={sep.key}
          role="separator"
          className={cn(
            'absolute z-20 touch-none select-none',
            sep.dir === 'row' ? 'w-1.5 cursor-col-resize' : 'h-1.5 cursor-row-resize',
            'bg-transparent transition-colors hover:bg-blue-500/40 active:bg-blue-500/60',
          )}
          style={
            sep.dir === 'row'
              ? { left: `${sep.bx * 100}%`, top: `${sep.y * 100}%`, height: `${sep.h * 100}%`, transform: 'translateX(-50%)' }
              : { top: `${sep.by * 100}%`, left: `${sep.x * 100}%`, width: `${sep.w * 100}%`, transform: 'translateY(-50%)' }
          }
          onPointerDown={(e) => {
            (e.currentTarget as HTMLElement).setPointerCapture(e.pointerId);
            e.stopPropagation();
            (e.currentTarget as HTMLElement).dataset.px = String(sep.dir === 'row' ? e.clientX : e.clientY);
            setSepDrag(true);
          }}
          onPointerMove={(e) => {
            const el = e.currentTarget as HTMLElement;
            if (!el.dataset.px) return;
            const prev = Number(el.dataset.px);
            const now = sep.dir === 'row' ? e.clientX : e.clientY;
            el.dataset.px = String(now);
            const box = holder.current?.getBoundingClientRect();
            if (!box) return;
            const span = sep.dir === 'row' ? box.width : box.height;
            const delta = (now - prev) / span;
            if (delta !== 0) onAdjustWeights(sep.path, sep.index, delta);
          }}
          onPointerUp={(e) => {
            delete (e.currentTarget as HTMLElement).dataset.px;
            setSepDrag(false);
          }}
          onPointerCancel={(e) => {
            delete (e.currentTarget as HTMLElement).dataset.px;
            setSepDrag(false);
          }}
        />
      ))}
      {(!geo || geo.panes.length === 0) && empty}
      {overlay}
    </div>
  );
}
