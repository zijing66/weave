import { useEffect, useRef } from 'react';
import type { EChartsType } from 'echarts/core';
import type { EChartsOption } from 'echarts';

export interface EChartController {
  resetZoom: () => void;
  zoomBy: (factor: number) => void;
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
  onReady,
}: {
  option: EChartsOption;
  className?: string;
  onClick?: (data: { id?: string; name?: string; value?: unknown }) => void;
  onDoubleClick?: (data: { id?: string; name?: string; value?: unknown }) => void;
  onReady?: (controller: EChartController | null) => void;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const clickRef = useRef(onClick);
  const doubleClickRef = useRef(onDoubleClick);
  const readyRef = useRef(onReady);
  const optionRef = useRef(option);
  clickRef.current = onClick;
  doubleClickRef.current = onDoubleClick;
  readyRef.current = onReady;
  optionRef.current = option;

  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    void loadECharts().then((echarts) => {
      const el = elRef.current;
      if (disposed || !el) return;
      chartRef.current = echarts.init(el, undefined, { renderer: 'canvas', devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2) });
      chartRef.current.setOption({ animation: false, ...optionRef.current });
      readyRef.current?.(makeController(chartRef.current));
      chartRef.current.on('click', (params: unknown) => {
        const p = params as { data?: { id?: string; name?: string; value?: unknown } };
        clickRef.current?.(p.data ?? {});
      });
      chartRef.current.on('dblclick', (params: unknown) => {
        const p = params as { data?: { id?: string; name?: string; value?: unknown } };
        doubleClickRef.current?.(p.data ?? {});
      });
      observer = new ResizeObserver(() => chartRef.current?.resize());
      observer.observe(el);
    });
    return () => {
      disposed = true;
      observer?.disconnect();
      readyRef.current?.(null);
      chartRef.current?.dispose();
      chartRef.current = null;
    };
    // option updates are handled below without re-creating the chart
  }, []);

  useEffect(() => {
    chartRef.current?.setOption({ animation: false, ...option }, { notMerge: true });
  }, [option]);

  return <div ref={elRef} className={className ?? 'h-full min-h-[280px] w-full'} />;
}
