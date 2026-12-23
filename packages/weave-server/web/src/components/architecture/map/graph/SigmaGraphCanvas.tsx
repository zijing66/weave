import { useEffect, useRef, useState, type CSSProperties } from 'react';
import { useTheme } from '@/lib/theme';
import { useCanvasBg, useCanvasTintClass, type CanvasPattern } from '@/components/CanvasBackground';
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

export function SigmaGraphCanvas({
  data,
  selectedId,
  onSelect,
}: {
  data: GraphRenderData;
  selectedId: string | null;
  onSelect: (id: string | null) => void;
}) {
  const theme = useTheme();
  const canvasBg = useCanvasBg();
  const tintClass = useCanvasTintClass();
  const containerRef = useRef<HTMLDivElement>(null);
  const rendererRef = useRef<GraphRenderer | null>(null);
  const onSelectRef = useRef(onSelect);
  const selectedRef = useRef(selectedId);
  const dataRef = useRef(data);
  const [error, setError] = useState<string | null>(null);

  useEffect(() => {
    onSelectRef.current = onSelect;
    selectedRef.current = selectedId;
    dataRef.current = data;
  });

  useEffect(() => {
    const container = containerRef.current;
    if (!container) return;
    try {
      const renderer = new SigmaGraphRenderer(container, {
        theme,
        selectedId: selectedRef.current,
        onSelect: (id) => onSelectRef.current(id),
      });
      renderer.setData(dataRef.current);
      rendererRef.current = renderer;
      setError(null);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
    const observer = new ResizeObserver(() => rendererRef.current?.resize());
    observer.observe(container);
    return () => {
      observer.disconnect();
      rendererRef.current?.destroy();
      rendererRef.current = null;
    };
  }, [theme]);

  useEffect(() => {
    rendererRef.current?.setData(data);
  }, [data, theme]);

  useEffect(() => {
    rendererRef.current?.setSelected(selectedId);
  }, [selectedId, theme]);

  return (
    <div className={`relative h-full w-full ${tintClass}`} style={patternStyle(canvasBg.pattern)}>
      <div ref={containerRef} className="h-full w-full" />
      {error && (
        <div className="absolute inset-0 flex items-center justify-center p-4 text-center text-xs text-red-400">
          {error}
        </div>
      )}
    </div>
  );
}
