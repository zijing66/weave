import { useEffect, useMemo, useRef, type MouseEvent } from 'react';
import { formatMetricValue, type ChartNode } from '../architecture-model';
import { ChartCanvas, useChartZoomPan, type ChartView } from '../ChartCanvas';
import { layoutTreemap, type TreemapCell } from './treemap-layout';

function truncateLabel(name: string, maxWidth: number): string {
  const maxChars = Math.max(1, Math.floor(maxWidth / 6.5));
  if (name.length <= maxChars) return name;
  return `${name.slice(0, Math.max(1, maxChars - 1))}…`;
}

function labelColorsFor(fill: string): { fill: string; stroke: string } {
  const m = /^#([0-9a-f]{6})$/i.exec(fill);
  if (m) {
    const n = Number.parseInt(m[1]!, 16);
    const r = (n >> 16) & 255;
    const g = (n >> 8) & 255;
    const b = n & 255;
    const luminance = (0.299 * r + 0.587 * g + 0.114 * b) / 255;
    if (luminance > 0.62) return { fill: '#0f172a', stroke: 'rgba(255,255,255,0.75)' };
  }
  return { fill: '#f8fafc', stroke: 'rgba(15,23,42,0.85)' };
}

function TreemapSvg({
  data,
  selectedId,
  onSelect,
  onZoom,
  size,
  view,
  hostRef,
  onRendered,
}: {
  data: ChartNode[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  onZoom?: (id: string) => void;
  size: { width: number; height: number };
  view: ChartView;
  hostRef: (node: HTMLDivElement | null) => void;
  onRendered?: () => void;
}) {
  const cells = useMemo(
    () => layoutTreemap(data, Math.max(0, size.width - 4), Math.max(0, size.height - 4)),
    [data, size.width, size.height],
  );
  const onRenderedRef = useRef(onRendered);
  onRenderedRef.current = onRendered;

  useEffect(() => {
    const notify = onRenderedRef.current;
    const timer = window.requestAnimationFrame(() => notify?.());
    return () => window.cancelAnimationFrame(timer);
  }, [cells, onRendered]);

  const nodeIdOf = (event: MouseEvent<SVGSVGElement>): string | null => {
    const target = (event.target as Element | null)?.closest('[data-node-id]');
    return target?.getAttribute('data-node-id') ?? null;
  };
  const handleClick = (event: MouseEvent<SVGSVGElement>) => {
    const id = nodeIdOf(event);
    if (id) onSelect?.(id);
  };
  const handleDoubleClick = (event: MouseEvent<SVGSVGElement>) => {
    const id = nodeIdOf(event);
    if (id) onZoom?.(id);
  };
  const selectedCell = selectedId ? cells.find((cell) => cell.node.id === selectedId) ?? null : null;

  const renderCell = (cell: TreemapCell) => {
    const hasChildren = (cell.node.children?.length ?? 0) > 0;
    const fill = cell.node.itemStyle?.color ?? '#475569';
    const labelColors = labelColorsFor(fill);
    const labelProps = {
      fill: labelColors.fill,
      stroke: labelColors.stroke,
      strokeWidth: 1.5,
      paintOrder: 'stroke' as const,
      pointerEvents: 'none' as const,
    };
    const width = Math.max(0, cell.width);
    const height = Math.max(0, cell.height);
    const showHeader = hasChildren && cell.headerHeight >= 10 && width > 24;
    const showLabel = !hasChildren && width > 24 && height > 18;
    return (
      <g key={cell.node.id} data-node-id={cell.node.id}>
        <rect
          x={cell.x}
          y={cell.y}
          width={width}
          height={height}
          fill={fill}
          stroke="rgba(248,250,252,0.85)"
          strokeWidth={1.25}
        />
        {showHeader && (
          <text
            x={cell.x + 4}
            y={cell.y + cell.headerHeight / 2}
            dominantBaseline="middle"
            fontSize={cell.depth === 0 ? 12 : 11}
            fontWeight={cell.depth === 0 ? 600 : 400}
            fontFamily="ui-sans-serif, system-ui, sans-serif"
            {...labelProps}
          >
            {truncateLabel(cell.node.name, width - 8)}
          </text>
        )}
        {showLabel && (
          <text
            x={cell.x + width / 2}
            y={cell.y + height / 2}
            textAnchor="middle"
            dominantBaseline="middle"
            fontSize={11}
            fontFamily="ui-sans-serif, system-ui, sans-serif"
            {...labelProps}
          >
            {truncateLabel(cell.node.name, width - 8)}
          </text>
        )}
        <title>
          {`${cell.node.path || cell.node.name}\n${formatMetricValue(cell.node.value)}`}
        </title>
      </g>
    );
  };

  return (
    <div ref={hostRef} className="h-full min-h-0 w-full overflow-hidden" style={{ touchAction: 'none' }}>
      {cells.length > 0 && (
        <svg
          width={size.width}
          height={size.height}
          className="block select-none"
          onClick={handleClick}
          onDoubleClick={handleDoubleClick}
        >
          <g transform={`translate(${view.x}, ${view.y}) scale(${view.scale})`}>
            <g transform="translate(2, 2)">{cells.map(renderCell)}</g>
            {selectedCell && (
              <g transform="translate(2, 2)">
                <rect
                  x={selectedCell.x}
                  y={selectedCell.y}
                  width={Math.max(0, selectedCell.width)}
                  height={Math.max(0, selectedCell.height)}
                  fill="none"
                  stroke="#38bdf8"
                  strokeWidth={2.5}
                  pointerEvents="none"
                />
              </g>
            )}
          </g>
        </svg>
      )}
    </div>
  );
}

export function TreemapChart({
  data,
  selectedId,
  onSelect,
  onZoom,
  resetKey,
  onRendered,
}: {
  data: ChartNode[];
  selectedId?: string | null;
  onSelect?: (id: string) => void;
  onZoom?: (id: string) => void;
  resetKey?: unknown;
  onRendered?: () => void;
}) {
  const viewport = useChartZoomPan(resetKey);
  return (
    <ChartCanvas
      onZoomIn={() => viewport.zoomBy(1.4)}
      onZoomOut={() => viewport.zoomBy(1 / 1.4)}
      onResetView={viewport.reset}
    >
      {(size) => (
        <TreemapSvg
          data={data}
          selectedId={selectedId}
          onSelect={onSelect}
          onZoom={onZoom}
          size={size}
          view={viewport.view}
          hostRef={viewport.hostRef}
          onRendered={onRendered}
        />
      )}
    </ChartCanvas>
  );
}
