import { useEffect, useRef } from 'react';
import type { EChartsType } from 'echarts/core';
import type { EChartsOption } from 'echarts';

export interface EChartController {
  resetZoom: () => void;
  zoomBy: (factor: number) => void;
}

export interface EChartClickData {
  id?: string;
  name?: string;
  value?: unknown;
  dataIndex?: number;
  seriesIndex?: number;
  pixel?: { x: number; y: number };
}

let echartsPromise: Promise<typeof import('echarts/core')> | null = null;

async function loadECharts() {
  if (!echartsPromise) {
    echartsPromise = (async () => {
      const echarts = await import('echarts/core');
      const charts = await import('echarts/charts');
      const components = await import('echarts/components');
      const renderers = await import('echarts/renderers');
      echarts.use([
        charts.TreemapChart,
        charts.SunburstChart,
        charts.HeatmapChart,
        components.TooltipComponent,
        components.LegendComponent,
        components.GridComponent,
        components.VisualMapComponent,
        components.DataZoomComponent,
        renderers.CanvasRenderer,
      ]);
      return echarts;
    })();
  }
  return echartsPromise;
}

function clamp(value: number, min: number, max: number): number {
  return Math.max(min, Math.min(max, value));
}

function makeController(chart: EChartsType): EChartController {
  return {
    resetZoom: () => {
      chart.dispatchAction({ type: 'dataZoom', start: 0, end: 100 });
    },
    zoomBy: (factor: number) => {
      const option = chart.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> } | undefined;
      const zooms = option?.dataZoom ?? [];
      if (zooms.length === 0) return;
      zooms.forEach((zoom, index) => {
        const start = Number(zoom.start ?? 0);
        const end = Number(zoom.end ?? 100);
        const span = Math.max(1, end - start);
        const center = (start + end) / 2;
        const nextSpan = clamp(span / factor, 4, 100);
        const nextStart = clamp(center - nextSpan / 2, 0, 100 - nextSpan);
        chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: index, start: nextStart, end: nextStart + nextSpan });
      });
    },
  };
}

export function EChart({
  option,
  className,
  onClick,
  onDoubleClick,
  onBackgroundClick,
  onViewportChange,
  onReady,
  onRendered,
  preserveZoom = false,
}: {
  option: EChartsOption;
  className?: string;
  onClick?: (data: EChartClickData) => void;
  onDoubleClick?: (data: { id?: string; name?: string; value?: unknown }) => void;
  onBackgroundClick?: () => void;
  onViewportChange?: () => void;
  onReady?: (controller: EChartController | null) => void;
  onRendered?: () => void;
  preserveZoom?: boolean;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const clickRef = useRef(onClick);
  const doubleClickRef = useRef(onDoubleClick);
  const backgroundRef = useRef(onBackgroundClick);
  const viewportRef = useRef(onViewportChange);
  const readyRef = useRef(onReady);
  const renderedRef = useRef(onRendered);
  const renderedRafRef = useRef<number | null>(null);
  const preserveZoomRef = useRef(preserveZoom);
  const optionRef = useRef(option);
  clickRef.current = onClick;
  doubleClickRef.current = onDoubleClick;
  backgroundRef.current = onBackgroundClick;
  viewportRef.current = onViewportChange;
  readyRef.current = onReady;
  renderedRef.current = onRendered;
  preserveZoomRef.current = preserveZoom;
  optionRef.current = option;

  const scheduleRendered = (): void => {
    const notify = renderedRef.current;
    if (renderedRafRef.current !== null) window.cancelAnimationFrame(renderedRafRef.current);
    renderedRafRef.current = window.requestAnimationFrame(() => {
      renderedRafRef.current = null;
      notify?.();
    });
  };

  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    void loadECharts().then((echarts) => {
      const el = elRef.current;
      if (disposed || !el) return;
      chartRef.current = echarts.init(el, undefined, { renderer: 'canvas', devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2) });
      chartRef.current.setOption({ animation: false, ...optionRef.current });
      scheduleRendered();
      readyRef.current?.(makeController(chartRef.current));
      chartRef.current.on('click', (params: unknown) => {
        const p = params as {
          data?: unknown;
          dataIndex?: number;
          seriesIndex?: number;
          event?: { offsetX?: number; offsetY?: number };
        };
        const pixel =
          typeof p.event?.offsetX === 'number' && typeof p.event?.offsetY === 'number'
            ? { x: p.event.offsetX, y: p.event.offsetY }
            : undefined;
        const raw = p.data;
        const base =
          raw && typeof raw === 'object' && !Array.isArray(raw)
            ? (raw as { id?: string; name?: string; value?: unknown })
            : { value: raw };
        clickRef.current?.({ ...base, dataIndex: p.dataIndex, seriesIndex: p.seriesIndex, ...(pixel ? { pixel } : {}) });
      });
      chartRef.current.on('dblclick', (params: unknown) => {
        const p = params as { data?: { id?: string; name?: string; value?: unknown } };
        doubleClickRef.current?.(p.data ?? {});
      });
      chartRef.current.on('datazoom', () => viewportRef.current?.());
      chartRef.current.getZr().on('click', (event: unknown) => {
        const target = (event as { target?: unknown } | null)?.target;
        if (!target) backgroundRef.current?.();
      });
      observer = new ResizeObserver(() => {
        chartRef.current?.resize();
        viewportRef.current?.();
      });
      observer.observe(el);
    });
    return () => {
      disposed = true;
      if (renderedRafRef.current !== null) window.cancelAnimationFrame(renderedRafRef.current);
      renderedRafRef.current = null;
      observer?.disconnect();
      readyRef.current?.(null);
      chartRef.current?.dispose();
      chartRef.current = null;
    };
    // option updates are handled below without re-creating the chart
  }, []);

  useEffect(() => {
    const chart = chartRef.current;
    if (!chart) return;
    const preserve = preserveZoomRef.current;
    const previous = preserve
      ? (chart.getOption() as { dataZoom?: Array<{ start?: number; end?: number }> } | undefined)
      : undefined;
    chart.setOption({ animation: false, ...option }, { notMerge: true });
    if (preserve && Array.isArray(previous?.dataZoom)) {
      previous.dataZoom.forEach((zoom, index) => {
        if (typeof zoom.start === 'number' && typeof zoom.end === 'number') {
          chart.dispatchAction({ type: 'dataZoom', dataZoomIndex: index, start: zoom.start, end: zoom.end });
        }
      });
    }
    scheduleRendered();
  }, [option]);

  useEffect(() => {
    if (!onRendered || !chartRef.current) return;
    scheduleRendered();
  }, [onRendered]);

  return <div ref={elRef} className={className ?? 'h-full min-h-[280px] w-full'} />;
}
