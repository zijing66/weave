import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTheme } from '@/lib/theme';
import { useCanvasBg, useCanvasTintClass, type CanvasPattern } from '@/components/CanvasBackground';
import { ChartToolbar, chartViewKeyDown } from '../../ChartCanvas';
import { SigmaGraphRenderer } from './sigma-renderer';
import type { GraphRenderData, GraphRenderer } from './graph-renderer';

const LINE_COLOR = 'rgb(var(--w-edge) / 0.12)';
const DOT_COLOR = 'rgb(var(--w-edge) / 0.18)';

function patternStyle(pattern: CanvasPattern): CSSProperties | undefined {
  if (pattern === 'none') return undefined;
  if (pattern === 'dots') {
    return {
      backgroundImage: `radial-gradient(circle, ${DOT_COLOR} 1px, transparent 1px)`,
      backgroundSize: '14px 14px',
    };
  }
  const gap = pattern === 'cross' ? 24 : 16;
  return {
    backgroundImage: `linear-gradient(${LINE_COLOR} 1px, transparent 1px), linear-gradient(90deg, ${LINE_COLOR} 1px, transparent 1px)`,
    backgroundSize: `${gap}px ${gap}px`,
  };
}

interface LayoutResponse {
  requestId: number;
  positions: Record<string, { x: number; y: number }>;
}

export function SigmaGraphCanvas({
  data,
  selectedId,
  flashIds,
  fitKey,
  onError,
  onRendered,
  onSelect,
}: {
  data: GraphRenderData;
  selectedId: string | null;
  flashIds?: string[];
  fitKey?: string;
  onError?: (message: string | null) => void;
  onRendered?: (data: GraphRenderData) => void;
  onSelect: (id: string | null) => void;
}) {
  const theme = useTheme();
  const canvasBg = useCanvasBg();
  const tintClass = useCanvasTintClass();
  const containerRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<GraphRenderer | null>(null);
  const workerRef = useRef<Worker | null>(null);
  const layoutRequestRef = useRef(0);
  const fitKeyRef = useRef(fitKey);
  const pendingFitRef = useRef(false);
  const renderedRafRef = useRef<number | null>(null);
  const onSelectRef = useRef(onSelect);
  const onErrorRef = useRef(onError);
  const onRenderedRef = useRef(onRendered);
  const selectedRef = useRef(selectedId);
  const dataRef = useRef(data);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onSelectRef.current = onSelect;
    onErrorRef.current = onError;
    onRenderedRef.current = onRendered;
    selectedRef.current = selectedId;
    dataRef.current = data;
  });

  const scheduleRendered = (requestId: number, rendered: GraphRenderData): void => {
    if (renderedRafRef.current !== null) window.cancelAnimationFrame(renderedRafRef.current);
    const notify = onRenderedRef.current;
    const step = (remaining: number): void => {
      renderedRafRef.current = window.requestAnimationFrame(() => {
        renderedRafRef.current = null;
        if (layoutRequestRef.current !== requestId) return;
        if (remaining > 1) {
          step(remaining - 1);
          return;
        }
        notify?.(rendered);
      });
    };
    step(2);
  };

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    try {
      const renderer = new SigmaGraphRenderer(container, {
        theme,
        selectedId: selectedRef.current,
        onSelect: (id) => onSelectRef.current(id),
      });
      rendererRef.current = renderer;
      setError(null);
      onErrorRef.current?.(null);
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      setError(message);
      onErrorRef.current?.(message);
    }
    if (typeof Worker !== 'undefined') {
      try {
        const worker = new Worker(new URL('./layout.worker.ts', import.meta.url), { type: 'module' });
        worker.onmessage = (event: MessageEvent<LayoutResponse>) => {
          if (event.data.requestId !== layoutRequestRef.current) return;
          rendererRef.current?.setData(dataRef.current, event.data.positions);
          if (pendingFitRef.current) {
            pendingFitRef.current = false;
            rendererRef.current?.fitView();
          }
          scheduleRendered(event.data.requestId, dataRef.current);
        };
        worker.onerror = () => {
          worker.terminate();
          workerRef.current = null;
          rendererRef.current?.setData(dataRef.current);
          if (pendingFitRef.current) {
            pendingFitRef.current = false;
            rendererRef.current?.fitView();
          }
          scheduleRendered(layoutRequestRef.current, dataRef.current);
        };
        workerRef.current = worker;
      } catch {
        workerRef.current = null;
      }
    }
    const observer = new ResizeObserver(() => rendererRef.current?.resize());
    observer.observe(container);
    return () => {
      observer.disconnect();
      if (renderedRafRef.current !== null) window.cancelAnimationFrame(renderedRafRef.current);
      renderedRafRef.current = null;
      workerRef.current?.terminate();
      workerRef.current = null;
      rendererRef.current?.destroy();
      rendererRef.current = null;
    };
  }, [theme]);

  useEffect(() => {
    if (fitKeyRef.current === fitKey) return;
    fitKeyRef.current = fitKey;
    pendingFitRef.current = true;
  }, [fitKey]);

  useEffect(() => {
    const worker = workerRef.current;
    const requestId = layoutRequestRef.current + 1;
    layoutRequestRef.current = requestId;
    if (worker) {
      worker.postMessage({
        requestId,
        nodes: data.nodes.map((node) => ({ id: node.id, kind: node.kind })),
      });
      return;
    }
    rendererRef.current?.setData(data);
    if (pendingFitRef.current) {
      pendingFitRef.current = false;
      rendererRef.current?.fitView();
    }
    scheduleRendered(requestId, data);
  }, [data, theme]);

  useEffect(() => {
    rendererRef.current?.setSelected(selectedId);
  }, [selectedId, theme]);

  useEffect(() => {
    rendererRef.current?.setFlash(flashIds ?? []);
  }, [flashIds, theme]);

  const zoomIn = (): void => rendererRef.current?.zoomBy(1.4);
  const zoomOut = (): void => rendererRef.current?.zoomBy(1 / 1.4);
  const resetView = (): void => rendererRef.current?.resetView();

  return (
    <div
      className={`relative h-full w-full outline-none focus-visible:ring-1 focus-visible:ring-mac-accent/40 ${tintClass}`}
      style={patternStyle(canvasBg.pattern)}
      tabIndex={0}
      onKeyDown={(event) => chartViewKeyDown(event, { onZoomIn: zoomIn, onZoomOut: zoomOut, onResetView: resetView })}
    >
      <div ref={containerRef} className="h-full w-full" />
      <ChartToolbar onZoomIn={zoomIn} onZoomOut={zoomOut} onResetView={resetView} />
      {error && (
        <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-xs text-red-400">
          {error}
        </div>
      )}
    </div>
  );
}
