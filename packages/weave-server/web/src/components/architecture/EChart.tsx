import { useEffect, useRef } from 'react';
import type { EChartsType } from 'echarts/core';
import type { EChartsOption } from 'echarts';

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
        renderers.CanvasRenderer,
      ]);
      return echarts;
    })();
  }
  return echartsPromise;
}

export function EChart({
  option,
  className,
  onClick,
  onDoubleClick,
}: {
  option: EChartsOption;
  className?: string;
  onClick?: (data: { id?: string; name?: string; value?: unknown }) => void;
  onDoubleClick?: (data: { id?: string; name?: string; value?: unknown }) => void;
}) {
  const elRef = useRef<HTMLDivElement | null>(null);
  const chartRef = useRef<EChartsType | null>(null);
  const clickRef = useRef(onClick);
  const doubleClickRef = useRef(onDoubleClick);
  const optionRef = useRef(option);
  clickRef.current = onClick;
  doubleClickRef.current = onDoubleClick;
  optionRef.current = option;

  useEffect(() => {
    let disposed = false;
    let observer: ResizeObserver | null = null;
    void loadECharts().then((echarts) => {
      const el = elRef.current;
      if (disposed || !el) return;
      chartRef.current = echarts.init(el, undefined, { renderer: 'canvas', devicePixelRatio: Math.min(window.devicePixelRatio || 1, 2) });
      chartRef.current.setOption({ animation: false, ...optionRef.current });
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
