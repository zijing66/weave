import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState, type KeyboardEvent } from 'react';
import type { EChartsOption } from 'echarts';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { useTheme } from '@/lib/theme';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Skeleton, SkeletonLines } from '@/components/ui/skeleton';
import { CopyPathButton } from '@/components/ui/copy-button';
import type { ArchitectureCompositionNode } from '@/lib/api';
import { useDebouncedValue } from '@/components/file-browser/useDebouncedQuery';
import { ChartCanvas, ChartLoadingMask, useChartZoomPan, type ChartSize } from '../ChartCanvas';
import { EChart, type EChartClickData, type EChartController } from '../EChart';
import { TreemapChart } from './TreemapChart';
import { compositionNodeIdToMap, compositionNodePath, dependencyMatrixData, flattenComposition, formatMetricValue, mapNodeIdToComposition, toChartNodes } from '../architecture-model';
import { useArchitectureComposition, useArchitectureDependencies } from '../use-architecture-queries';

type ChartTab = 'treemap' | 'sunburst' | 'matrix';
const COMPOSITION_TABS: ChartTab[] = ['treemap', 'sunburst', 'matrix'];

interface ChartTheme {
  text: string;
  muted: string;
  axis: string;
  split: string;
  tooltipBg: string;
  tooltipBorder: string;
  cellBorder: string;
  border: string;
}

type DependencyMatrix = ReturnType<typeof dependencyMatrixData>;

function shortenLabel(value: string, maxChars: number): string {
  return value.length <= maxChars ? value : `${value.slice(0, Math.max(1, maxChars - 1))}…`;
}

function buildMatrixOption(
  matrix: DependencyMatrix,
  theme: 'light' | 'dark',
  chartTheme: ChartTheme,
  size: ChartSize,
): EChartsOption {
  const compact = size.width < 560 || size.height < 340;
  const maxLabel = compact ? 10 : 18;
  const data = matrix.cells.map((c) => [c.col, c.row, c.count]);
  const max = Math.max(1, ...matrix.cells.map((c) => c.count));
  const rowNames = matrix.rows.map((r) => r.name);
  const colNames = matrix.cols.map((c) => c.name);
  return {
    backgroundColor: 'transparent',
    tooltip: {
      position: 'top',
      backgroundColor: chartTheme.tooltipBg,
      borderColor: chartTheme.tooltipBorder,
      textStyle: { color: chartTheme.text },
      formatter: (params: unknown) => {
        const value = (params as { value?: [number, number, number] }).value;
        if (!value) return '';
        const [col, row, count] = value;
        return `${rowNames[row] ?? row} → ${colNames[col] ?? col}: ${count}`;
      },
    },
    grid: {
      left: compact ? 8 : 12,
      right: compact ? 8 : 14,
      top: compact ? 8 : 12,
      bottom: compact ? 42 : 28,
      outerBoundsMode: 'same',
      outerBoundsContain: 'axisLabel',
    },
    xAxis: {
      type: 'category',
      data: colNames,
      axisLabel: {
        rotate: compact ? 60 : 45,
        fontSize: compact ? 9 : 10,
        color: chartTheme.text,
        interval: 0,
        formatter: (value: string) => shortenLabel(value, maxLabel),
      },
      axisLine: { lineStyle: { color: chartTheme.axis } },
      splitLine: { show: false },
    },
    yAxis: {
      type: 'category',
      data: rowNames,
      axisLabel: {
        fontSize: compact ? 9 : 10,
        color: chartTheme.text,
        formatter: (value: string) => shortenLabel(value, compact ? 12 : 22),
      },
      axisLine: { lineStyle: { color: chartTheme.axis } },
      splitLine: { lineStyle: { color: chartTheme.split } },
    },
    dataZoom: [
      {
        type: 'inside',
        xAxisIndex: 0,
        filterMode: 'filter',
        zoomOnMouseWheel: true,
        moveOnMouseMove: true,
        moveOnMouseWheel: false,
        preventDefaultMouseMove: true,
      },
      {
        type: 'inside',
        yAxisIndex: 0,
        filterMode: 'filter',
        zoomOnMouseWheel: true,
        moveOnMouseMove: true,
        moveOnMouseWheel: false,
        preventDefaultMouseMove: true,
      },
    ],
    visualMap: {
      min: 0,
      max,
      calculable: false,
      orient: 'horizontal',
      left: 'center',
      bottom: 0,
      itemHeight: compact ? 70 : 90,
      textStyle: { color: chartTheme.muted, fontSize: compact ? 9 : 10 },
      inRange: { color: theme === 'dark' ? ['#1e293b', '#38bdf8'] : ['#e2e8f0', '#0284c7'] },
    },
    series: [
      {
        type: 'heatmap',
        itemStyle: { borderColor: chartTheme.cellBorder, borderWidth: 1 },
        data,
      },
    ],
  };
}

function MatrixCanvas({
  matrix,
  theme,
  chartTheme,
  size,
  onReady,
  onRendered,
}: {
  matrix: DependencyMatrix;
  theme: 'light' | 'dark';
  chartTheme: ChartTheme;
  size: ChartSize;
  onReady: (controller: EChartController | null) => void;
  onRendered?: () => void;
}) {
  const option = useMemo(
    () => buildMatrixOption(matrix, theme, chartTheme, size),
    [matrix, theme, chartTheme, size.width, size.height],
  );
  const [activeCell, setActiveCell] = useState<{ row: number; col: number; count: number; x: number; y: number } | null>(null);

  useEffect(() => {
    setActiveCell(null);
  }, [matrix]);

  const handleClick = (data: EChartClickData) => {
    if (!Array.isArray(data.value) || !data.pixel) return;
    const [col, row, count] = data.value as [number, number, number];
    if (typeof col !== 'number' || typeof row !== 'number') return;
    if (activeCell && activeCell.row === row && activeCell.col === col) {
      setActiveCell(null);
      return;
    }
    setActiveCell({ row, col, count: Number(count) || 0, x: data.pixel.x, y: data.pixel.y });
  };

  const rowName = activeCell ? matrix.rows[activeCell.row]?.name ?? String(activeCell.row) : '';
  const colName = activeCell ? matrix.cols[activeCell.col]?.name ?? String(activeCell.col) : '';

  return (
    <div className="relative h-full w-full">
      <EChart
        option={option}
        className="h-full w-full"
        onClick={handleClick}
        onBackgroundClick={() => setActiveCell(null)}
        onViewportChange={() => setActiveCell(null)}
        onReady={onReady}
        onRendered={onRendered}
        preserveZoom
      />
      {activeCell && (
        <>
          <div className="pointer-events-none absolute inset-y-0 z-[1] w-px bg-sky-400/80" style={{ left: activeCell.x }} />
          <div className="pointer-events-none absolute inset-x-0 z-[1] h-px bg-sky-400/80" style={{ top: activeCell.y }} />
          <div className="pointer-events-none absolute left-2 top-2 z-[2] max-w-[calc(100%-96px)] break-all rounded border border-edge/20 bg-neutral-900/90 px-2 py-1 text-10 text-neutral-100 shadow" role="status">
            {rowName} → {colName}: {activeCell.count}
          </div>
        </>
      )}
    </div>
  );
}

function MatrixChart({
  matrix,
  theme,
  chartTheme,
  onReady,
  onRendered,
}: {
  matrix: DependencyMatrix;
  theme: 'light' | 'dark';
  chartTheme: ChartTheme;
  onReady: (controller: EChartController | null) => void;
  onRendered?: () => void;
}) {
  const controllerRef = useRef<EChartController | null>(null);
  const ready = (controller: EChartController | null) => {
    controllerRef.current = controller;
    onReady(controller);
  };
  return (
    <ChartCanvas
      onZoomIn={() => controllerRef.current?.zoomBy(1.4)}
      onZoomOut={() => controllerRef.current?.zoomBy(1 / 1.4)}
      onResetView={() => controllerRef.current?.resetZoom()}
    >
      {(size) => (
        <MatrixCanvas
          matrix={matrix}
          theme={theme}
          chartTheme={chartTheme}
          size={size}
          onReady={ready}
          onRendered={onRendered}
        />
      )}
    </ChartCanvas>
  );
}

function SunburstChartView({
  option,
  resetKey,
  onClick,
  onDoubleClick,
  onRendered,
}: {
  option: EChartsOption;
  resetKey: unknown;
  onClick: (data: { id?: string; name?: string; value?: unknown }) => void;
  onDoubleClick: (data: { id?: string; name?: string; value?: unknown }) => void;
  onRendered?: () => void;
}) {
  const viewport = useChartZoomPan(resetKey);
  return (
    <ChartCanvas
      onZoomIn={() => viewport.zoomBy(1.4)}
      onZoomOut={() => viewport.zoomBy(1 / 1.4)}
      onResetView={viewport.reset}
    >
      {() => (
        <div
          ref={viewport.hostRef}
          className="h-full min-h-0 w-full overflow-hidden"
          style={{ touchAction: 'none' }}
        >
          <div
            className="h-full w-full"
            style={{
              transform: `translate(${viewport.view.x}px, ${viewport.view.y}px) scale(${viewport.view.scale})`,
              transformOrigin: '0 0',
            }}
          >
            <EChart
              option={option}
              onClick={onClick}
              onDoubleClick={onDoubleClick}
              onRendered={onRendered}
              className="h-full w-full"
            />
          </div>
        </div>
      )}
    </ChartCanvas>
  );
}

export function CompositionView({
  projectId,
  onOpenMap,
  selectedId: selectedIdProp,
  onSelect,
}: {
  projectId: number;
  onOpenMap?: () => void;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
}) {
  const t = useT();
  const { layout } = useUiMode();
  const theme = useTheme();
  const mobile = layout === 'mobile';
  const [tab, setTab] = useState<ChartTab>('treemap');
  const [area, setArea] = useState<string>('loc');
  const [color, setColor] = useState<string>('knowledge');
  const [depth, setDepth] = useState(3);
  const [search, setSearch] = useState('');
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const [zoomNodeId, setZoomNodeId] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<'module' | 'package'>('package');
  const [relation, setRelation] = useState('');
  const [direction, setDirection] = useState('both');
  const [showTable, setShowTable] = useState(false);
  const [showLibrary, setShowLibrary] = useState(false);
  const [renderedCompositionKey, setRenderedCompositionKey] = useState<string | null>(null);
  const [renderedDepsKey, setRenderedDepsKey] = useState<string | null>(null);
  const matrixControllerRef = useRef<EChartController | null>(null);
  const deferredSearch = useDeferredValue(search);
  const debouncedArea = useDebouncedValue(area);
  const debouncedColor = useDebouncedValue(color);
  const debouncedDepth = useDebouncedValue(depth);
  const debouncedGroupBy = useDebouncedValue(groupBy);
  const debouncedRelation = useDebouncedValue(relation);
  const debouncedDirection = useDebouncedValue(direction);
  const debouncedShowLibrary = useDebouncedValue(showLibrary);

  const composition = useArchitectureComposition(projectId, debouncedArea, debouncedColor, debouncedDepth, tab !== 'matrix');
  const dependencies = useArchitectureDependencies(
    projectId,
    debouncedGroupBy,
    debouncedRelation,
    debouncedDirection,
    debouncedShowLibrary,
    tab === 'matrix',
  );
  const compositionLoading = composition.isLoading && !composition.data;
  const rawRoot = composition.data?.root ?? null;
  const rootGroupLabel = t('arch.rootGroup');
  const root = useMemo(() => {
    if (!rawRoot) return null;
    const rename = (node: ArchitectureCompositionNode): ArchitectureCompositionNode => {
      const children = node.children?.map(rename);
      const isRootGroup = node.path === '(root)' && node.name === '(root)';
      if (!children && !isRootGroup) return node;
      return {
        ...node,
        ...(isRootGroup ? { name: rootGroupLabel } : {}),
        ...(children ? { children } : {}),
      };
    };
    return rename(rawRoot);
  }, [rawRoot, rootGroupLabel]);
  const selectedId = selectedIdProp !== undefined ? selectedIdProp : localSelectedId;
  const selectedCompositionId = selectedId ? mapNodeIdToComposition(selectedId) : null;
  const selectNodeId = (id: string | null) => {
    if (onSelect) onSelect(id);
    if (selectedIdProp === undefined) setLocalSelectedId(id);
  };
  const allNodes = useMemo(() => flattenComposition(root), [root]);
  const selected = useMemo(
    () => allNodes.find((n) => n.id === selectedCompositionId) ?? null,
    [allNodes, selectedCompositionId],
  );
  const zoomPath = useMemo(
    () => (zoomNodeId ? compositionNodePath(root, zoomNodeId) : []),
    [root, zoomNodeId],
  );
  const zoomNode = useMemo(() => {
    const node = zoomPath[zoomPath.length - 1];
    return node && (node.children?.length ?? 0) > 0 ? node : null;
  }, [zoomPath]);
  const scopeNode = zoomNode ?? root;
  const selectedHasChildren = (selected?.children?.length ?? 0) > 0;
  const zoomIntoNodeId = (id: string) => {
    const node = allNodes.find((n) => n.id === id);
    if (!node?.children?.length) return;
    selectNodeId(compositionNodeIdToMap(node.id));
    setZoomNodeId(node.id);
  };
  const tableNodes = useMemo(() => {
    const nodes = flattenComposition(scopeNode, deferredSearch);
    return scopeNode ? nodes.filter((node) => node.id !== scopeNode.id) : nodes;
  }, [scopeNode, deferredSearch]);
  const deps = dependencies.data;
  const depsLoading = dependencies.isLoading && !deps;
  const depFilter = deferredSearch.trim().toLowerCase();
  const filteredDepsEdges = useMemo(() => {
    if (!deps) return [];
    if (!depFilter) return deps.edges;
    return deps.edges.filter((edge) =>
      edge.from.toLowerCase().includes(depFilter) ||
      edge.to.toLowerCase().includes(depFilter) ||
      edge.relation.toLowerCase().includes(depFilter),
    );
  }, [deps, depFilter]);
  const chartData = useMemo(
    () => toChartNodes(scopeNode, debouncedColor, deferredSearch),
    [scopeNode, debouncedColor, deferredSearch],
  );

  const chartTheme = useMemo<ChartTheme>(() => {
    const dark = theme === 'dark';
    return {
      text: dark ? '#e5e7eb' : '#334155',
      muted: dark ? '#94a3b8' : '#64748b',
      axis: dark ? 'rgba(148,163,184,0.35)' : 'rgba(71,85,105,0.28)',
      split: dark ? 'rgba(148,163,184,0.14)' : 'rgba(71,85,105,0.12)',
      tooltipBg: dark ? '#171717' : '#ffffff',
      tooltipBorder: dark ? 'rgba(148,163,184,0.25)' : 'rgba(71,85,105,0.2)',
      cellBorder: dark ? '#0a0a0a' : '#fafafa',
      border: dark ? 'rgba(248,250,252,0.75)' : 'rgba(15,23,42,0.35)',
    };
  }, [theme]);

  const option = useMemo<EChartsOption | null>(() => {
    if (!root || tab !== 'sunburst') return null;
    return {
      backgroundColor: 'transparent',
      tooltip: {
        formatter: '{b}: {c}',
        backgroundColor: chartTheme.tooltipBg,
        borderColor: chartTheme.tooltipBorder,
        textStyle: { color: chartTheme.text },
      },
      series: [{
        type: 'sunburst',
        radius: [0, '92%'],
        nodeClick: false,
        itemStyle: { borderColor: chartTheme.border, borderWidth: 1 },
        label: {
          fontSize: 10,
          minAngle: 8,
          color: '#f8fafc',
          textBorderColor: 'rgba(15,23,42,0.85)',
          textBorderWidth: 1.5,
        },
        data: chartData,
      }],
    };
  }, [root, tab, chartData, chartTheme]);

  const matrix = useMemo(
    () =>
      deps
        ? dependencyMatrixData(deps, deferredSearch, {
            maxNodes: mobile ? 40 : 96,
            otherLabel: t('arch.composition.other'),
            rootGroupLabel,
          })
        : null,
    [deps, deferredSearch, mobile, t, rootGroupLabel],
  );
  const compositionChartKey = composition.data
    ? `${tab}|${composition.dataUpdatedAt}|${debouncedArea}|${debouncedColor}|${debouncedDepth}`
    : '';
  const compositionChartVisible =
    tab !== 'matrix' &&
    !showTable &&
    root !== null &&
    (tab === 'treemap' ? chartData.length > 0 : option !== null);
  const compositionRenderPending =
    compositionChartVisible &&
    compositionChartKey !== '' &&
    renderedCompositionKey !== compositionChartKey &&
    !composition.isError;
  const depsChartVisible = tab === 'matrix' && !showTable && matrix !== null && matrix.rows.length > 0;
  const depsChartKey = deps
    ? `${dependencies.dataUpdatedAt}|${debouncedGroupBy}|${debouncedRelation}|${debouncedDirection}|${debouncedShowLibrary}`
    : '';
  const depsRenderPending =
    depsChartVisible && depsChartKey !== '' && renderedDepsKey !== depsChartKey && !dependencies.isError;
  const markCompositionRendered = useCallback(
    () => setRenderedCompositionKey(compositionChartKey),
    [compositionChartKey],
  );
  const markDepsRendered = useCallback(() => setRenderedDepsKey(depsChartKey), [depsChartKey]);
  useEffect(() => {
    matrixControllerRef.current?.resetZoom();
  }, [groupBy, relation, direction, deferredSearch, showLibrary]);

  const onSelectNode = (data: { id?: string }) => {
    if (data.id) selectNodeId(compositionNodeIdToMap(data.id));
  };
  const onDoubleClickNode = (data: { id?: string }) => {
    if (data.id) zoomIntoNodeId(data.id);
  };
  const selectNode = (node: ArchitectureCompositionNode) => selectNodeId(compositionNodeIdToMap(node.id));
  const onTabKeyDown = (e: KeyboardEvent<HTMLButtonElement>, index: number) => {
    if (e.key !== 'ArrowRight' && e.key !== 'ArrowLeft' && e.key !== 'Home' && e.key !== 'End') return;
    e.preventDefault();
    const next =
      e.key === 'ArrowRight'
        ? (index + 1) % COMPOSITION_TABS.length
        : e.key === 'ArrowLeft'
          ? (index + COMPOSITION_TABS.length - 1) % COMPOSITION_TABS.length
          : e.key === 'Home'
            ? 0
            : COMPOSITION_TABS.length - 1;
    setTab(COMPOSITION_TABS[next]!);
    const tabs = e.currentTarget.parentElement?.querySelectorAll<HTMLButtonElement>('[role="tab"]');
    tabs?.[next]?.focus();
  };

  const selectedDepId = selectedId?.startsWith('unmapped:')
    ? `${groupBy === 'package' ? 'package' : 'unmapped'}:${selectedId.slice(9)}`
    : selectedId;
  const relatedDeps = useMemo(() => {
    if (!deps || !selectedDepId) return [];
    return deps.edges.filter((e) => e.from === selectedDepId || e.to === selectedDepId);
  }, [deps, selectedDepId]);
  const depNodeName = useMemo(
    () =>
      new Map(
        (deps?.nodes ?? []).map((node) => [
          node.id,
          node.name === '(root)' || node.path === '(root)' ? rootGroupLabel : node.name,
        ]),
      ),
    [deps, rootGroupLabel],
  );

  const inspectorCard = (
    <Card className="min-w-0">
      <CardHeader className="items-center">
        <CardTitle>{t('arch.composition.inspector')}</CardTitle>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setShowTable((v) => !v)}>
          {t('arch.composition.tableFallback')}
        </Button>
      </CardHeader>
      <CardContent className="space-y-3 text-xs">
        {compositionLoading ? (
          <SkeletonLines lines={6} className="p-0" />
        ) : selected ? (
          <>
            <div className="min-w-0 space-y-1.5">
              <div className="break-words text-sm font-semibold leading-snug text-neutral-100">{selected.name}</div>
              <div className="flex flex-wrap items-center gap-1">
                <Badge variant="other">{selected.kind}</Badge>
                {selected.colorLabel && <Badge variant="default">{selected.colorLabel}</Badge>}
              </div>
            </div>
            <div className="grid grid-cols-2 gap-2">
              <div className="rounded-md border border-edge/[0.06] bg-neutral-900/40 px-2 py-1.5">
                <div className="text-10 text-neutral-500">{t('arch.composition.value')}</div>
                <div className="mt-0.5 break-all font-mono text-11 text-neutral-100">
                  {formatMetricValue(selected.value)}
                </div>
              </div>
              {selected.colorLabel && (
                <div className="rounded-md border border-edge/[0.06] bg-neutral-900/40 px-2 py-1.5">
                  <div className="text-10 text-neutral-500">{t('arch.composition.colorValue')}</div>
                  <div className="mt-0.5 break-all text-11 text-neutral-100">{selected.colorLabel}</div>
                </div>
              )}
            </div>
            {selected.path && (
              <div className="rounded-md border border-edge/[0.08] bg-neutral-950/40 px-2 py-1.5">
                <div className="mb-1 text-10 font-medium text-neutral-500">{t('arch.composition.path')}</div>
                <div className="flex items-start gap-1.5">
                  <code className="min-w-0 flex-1 break-all font-mono text-10 leading-relaxed text-neutral-300">
                    {selected.path}
                  </code>
                  <CopyPathButton path={selected.path} label="arch.copyPath" />
                </div>
              </div>
            )}
            {selectedHasChildren && selected.id !== zoomNode?.id && (
              <div className="flex flex-wrap gap-1">
                <Button size="sm" variant="outline" onClick={() => zoomIntoNodeId(selected.id)}>
                  {t('arch.composition.zoomIn')}
                </Button>
              </div>
            )}
            {relatedDeps.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-10 font-medium text-neutral-500">
                  <span>{t('arch.composition.dependencies')}</span>
                  <span>{relatedDeps.length}</span>
                </div>
                <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                  {relatedDeps.slice(0, 30).map((e, i) => {
                    const outgoing = e.from === selectedDepId;
                    const otherId = outgoing ? e.to : e.from;
                    const otherName = depNodeName.get(otherId) ?? otherId;
                    return (
                      <div
                        key={`${e.from}-${e.to}-${e.relation}-${i}`}
                        className="rounded-md border border-edge/[0.06] bg-neutral-900/40 px-2 py-1.5"
                      >
                        <div className="flex flex-wrap items-center gap-1.5">
                          <span className={cn('font-mono text-10', outgoing ? 'text-sky-400' : 'text-violet-400')}>
                            {outgoing ? '→' : '←'}
                          </span>
                          <Badge variant="other">{e.relation}</Badge>
                          {e.count > 1 && (
                            <span className="ml-auto shrink-0 text-10 text-neutral-500">×{e.count}</span>
                          )}
                        </div>
                        <div className="mt-1 break-all text-11 text-neutral-200">{otherName}</div>
                        {(e.evidenceRefs?.length ?? 0) > 0 && (
                          <div className="mt-0.5 text-10 text-neutral-500">
                            {t('arch.map.edgeEvidence')} {e.evidenceRefs!.length}
                          </div>
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </>
        ) : (
          <p className="text-neutral-500">{t('arch.review.select')}</p>
        )}
      </CardContent>
    </Card>
  );

  return (
    <div className="flex min-h-0 flex-1 flex-col gap-3">
      {onOpenMap && (
        <div className="flex shrink-0 justify-end">
          <Button size="sm" variant="outline" onClick={onOpenMap}>{t('arch.map.title')}</Button>
        </div>
      )}
      <div className="flex shrink-0 flex-wrap items-end gap-2" role="tablist" aria-label={t('arch.tab.composition')}>
        {COMPOSITION_TABS.map((key, idx) => (
          <Button
            key={key}
            size="sm"
            role="tab"
            aria-selected={tab === key}
            tabIndex={tab === key ? 0 : -1}
            variant={tab === key ? 'default' : 'outline'}
            onClick={() => setTab(key)}
            onKeyDown={(e) => onTabKeyDown(e, idx)}
          >
            {t(`arch.composition.${key}`)}
          </Button>
        ))}
        {tab !== 'matrix' && (
          <>
            <label className="flex flex-col gap-1 text-11 text-neutral-500">
              {t('arch.composition.area')}
              <Combobox
                value={area}
                options={['loc', 'files', 'symbols', 'dependencies'].map((v) => ({ value: v, label: t(`arch.composition.area.${v}` as never) }))}
                onChange={setArea}
              />
            </label>
            <label className="flex flex-col gap-1 text-11 text-neutral-500">
              {t('arch.composition.color')}
              <Combobox
                value={color}
                options={['knowledge', 'complexity', 'none'].map((v) => ({ value: v, label: t(`arch.composition.color.${v}` as never) }))}
                onChange={setColor}
              />
            </label>
            <label className="flex flex-col gap-1 text-11 text-neutral-500">
              {t('arch.composition.depth')}
              <Combobox
                value={String(depth)}
                options={['1', '2', '3', '4', '5', '6', '8'].map((v) => ({ value: v, label: v }))}
                onChange={(v) => setDepth(Number(v))}
              />
            </label>
          </>
        )}
        {tab === 'matrix' && (
          <>
            <label className="flex flex-col gap-1 text-11 text-neutral-500">
              {t('arch.composition.groupBy')}
              <Combobox
                value={groupBy}
                options={[
                  { value: 'package', label: t('arch.composition.groupBy.package') },
                  { value: 'module', label: t('arch.composition.groupBy.module') },
                ]}
                onChange={(v) => setGroupBy(v as 'module' | 'package')}
              />
            </label>
            <label className="flex flex-col gap-1 text-11 text-neutral-500">
              {t('arch.composition.relation')}
              <Combobox
                value={relation}
                options={[
                  { value: '', label: t('arch.composition.allRelations') },
                  ...['imports', 'exports', 'extends', 'implements', 'loads-dynamically'].map((r) => ({ value: r, label: r })),
                ]}
                onChange={setRelation}
              />
            </label>
            <label className="flex flex-col gap-1 text-11 text-neutral-500">
              direction
              <Combobox
                value={direction}
                options={['both', 'in', 'out'].map((v) => ({ value: v, label: v }))}
                onChange={setDirection}
              />
            </label>
          </>
        )}
        <Input
          className="w-40"
          placeholder={t('arch.composition.search')}
          value={search}
          onChange={(e) => setSearch(e.target.value)}
        />
        <Button size="sm" variant="ghost" onClick={() => { setSearch(''); selectNodeId(null); setZoomNodeId(null); }}>
          {t('arch.composition.reset')}
        </Button>
      </div>
      {tab !== 'matrix' && (
        <nav
          className="flex shrink-0 items-center gap-0.5 overflow-x-auto text-11 text-neutral-400"
          aria-label={t('arch.composition.breadcrumb')}
        >
          <Button
            size="sm"
            variant="ghost"
            className="h-6 shrink-0 px-1.5 text-11"
            onClick={() => setZoomNodeId(null)}
          >
            {t('arch.composition.all')}
          </Button>
          {zoomPath.slice(1).map((node, idx) => {
            const current = idx === zoomPath.length - 2;
            return (
              <span key={node.id} className="flex shrink-0 items-center">
                <span className="px-0.5 text-neutral-600">/</span>
                <Button
                  size="sm"
                  variant="ghost"
                  className={current ? 'h-6 px-1.5 text-11 font-medium text-neutral-100' : 'h-6 px-1.5 text-11'}
                  title={node.path}
                  aria-current={current ? 'page' : undefined}
                  onClick={() => setZoomNodeId(node.id)}
                >
                  <span className="max-w-[200px] truncate">{node.name}</span>
                </Button>
              </span>
            );
          })}
        </nav>
      )}

      {composition.data?.truncated && <Badge variant="warning" className="shrink-0">{t('arch.truncated')}</Badge>}
      {deps?.truncated && tab === 'matrix' && <Badge variant="warning" className="shrink-0">{t('arch.truncated')}</Badge>}

      {tab !== 'matrix' && (
        <div
          className={
            mobile
              ? 'flex min-h-0 flex-1 flex-col gap-3 overflow-hidden'
              : 'grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_280px] gap-3'
          }
        >
          <Card
            className={
              mobile
                ? 'flex min-h-0 min-w-0 flex-1 flex-col'
                : 'flex min-h-[240px] min-w-0 flex-1 flex-col'
            }
          >
            <CardContent className="relative flex min-h-0 flex-1 flex-col overflow-hidden p-0">
              {compositionLoading ? (
                <Skeleton className={mobile ? 'h-full min-h-0 w-full rounded-lg' : 'h-full min-h-[240px] w-full rounded-lg'} />
              ) : composition.error && !composition.data ? (
                <div className="space-y-2 p-4 text-xs">
                  <p className="break-all text-red-400">{t('arch.loadFailed')}: {String(composition.error)}</p>
                  <Button size="sm" variant="outline" onClick={() => void composition.refetch()}>{t('arch.retry')}</Button>
                </div>
              ) : !root ? (
                <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
              ) : showTable ? (
                <div className="h-full min-h-0 overflow-auto p-2">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('arch.composition.node')}</TableHead>
                        <TableHead>{t('arch.composition.kind')}</TableHead>
                        <TableHead>{t('arch.composition.value')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {tableNodes.slice(0, 200).map((n) => (
                        <TableRow
                          key={n.id}
                          tabIndex={0}
                          aria-selected={selected?.id === n.id}
                          className={selected?.id === n.id ? 'cursor-pointer bg-sky-500/10' : 'cursor-pointer'}
                          onClick={() => selectNode(n)}
                          onKeyDown={(e) => {
                            if (e.key === 'Enter' || e.key === ' ') {
                              e.preventDefault();
                              selectNode(n);
                            }
                          }}
                        >
                          <TableCell className="break-all">{n.name}</TableCell>
                          <TableCell>{n.kind}</TableCell>
                          <TableCell>{n.value}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              ) : tab === 'treemap' ? (
                chartData.length === 0 ? (
                  <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
                ) : (
                  <TreemapChart
                    data={chartData}
                    selectedId={selectedCompositionId}
                    onSelect={(id) => selectNodeId(compositionNodeIdToMap(id))}
                    onZoom={zoomIntoNodeId}
                    resetKey={`${scopeNode?.id ?? 'root'}|${deferredSearch}|${debouncedColor}`}
                    onRendered={markCompositionRendered}
                  />
                )
              ) : option ? (
                <SunburstChartView
                  option={option}
                  resetKey={`${scopeNode?.id ?? 'root'}|${deferredSearch}|${debouncedColor}`}
                  onClick={onSelectNode}
                  onDoubleClick={onDoubleClickNode}
                  onRendered={markCompositionRendered}
                />
              ) : null}
              <ChartLoadingMask loading={(composition.isFetching && !compositionLoading) || compositionRenderPending} />
            </CardContent>
          </Card>
          {!mobile && <div className="min-h-0 overflow-y-auto">{inspectorCard}</div>}
          {mobile && (
            <div className="max-h-[45%] min-h-0 shrink-0 overflow-y-auto">{inspectorCard}</div>
          )}
        </div>
      )}

      {tab === 'matrix' && (
        <Card className="flex min-h-[240px] flex-1 flex-col">
          <CardContent className="relative flex min-h-0 flex-1 flex-col gap-2 p-2">
            <div className="flex shrink-0 flex-wrap items-center justify-between gap-2">
              <div className="flex flex-wrap items-center gap-1.5">
                {matrix && matrix.groupedCount > 0 && !showTable && (
                  <Badge variant="default">{t('arch.composition.aggregated', { count: matrix.groupedCount })}</Badge>
                )}
                {!showTable && !showLibrary && deps && (deps.hiddenExternalNodes ?? 0) > 0 && (
                  <Badge variant="other">{t('arch.dependencies.hiddenCount', { count: deps.hiddenExternalNodes ?? 0 })}</Badge>
                )}
                {!showTable && deps && (deps.hiddenUnresolvedNodes ?? 0) > 0 && (
                  <Badge variant="other">
                    {t('arch.dependencies.hiddenUnresolved', { count: deps.hiddenUnresolvedNodes ?? 0 })}
                  </Badge>
                )}
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {!showTable && (
                  <Button
                    size="sm"
                    variant={showLibrary ? 'default' : 'outline'}
                    aria-pressed={showLibrary}
                    onClick={() => setShowLibrary((v) => !v)}
                  >
                    {t('arch.dependencies.includeLibrary')}
                  </Button>
                )}
                <Button size="sm" variant="ghost" onClick={() => setShowTable((v) => !v)}>
                  {showTable ? t('arch.composition.chartView') : t('arch.composition.tableFallback')}
                </Button>
              </div>
            </div>
            {depsLoading ? (
              <Skeleton className="h-full min-h-[240px] w-full rounded-lg" />
            ) : dependencies.error && !deps ? (
              <div className="space-y-2 p-2 text-xs">
                <p className="break-all text-red-400">{t('arch.loadFailed')}: {String(dependencies.error)}</p>
                <Button size="sm" variant="outline" onClick={() => void dependencies.refetch()}>{t('arch.retry')}</Button>
              </div>
            ) : !deps || deps.nodes.length === 0 ? (
              <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
            ) : showTable ? (
              filteredDepsEdges.length === 0 ? (
                <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
              ) : (
                <div className="min-h-0 flex-1 overflow-auto">
                  <Table>
                    <TableHeader>
                      <TableRow>
                        <TableHead>{t('arch.composition.from')}</TableHead>
                        <TableHead>{t('arch.composition.to')}</TableHead>
                        <TableHead>{t('arch.composition.relation')}</TableHead>
                        <TableHead>{t('arch.composition.count')}</TableHead>
                      </TableRow>
                    </TableHeader>
                    <TableBody>
                      {filteredDepsEdges.slice(0, 300).map((e, i) => (
                        <TableRow key={`${e.from}-${e.to}-${e.relation}-${i}`}>
                          <TableCell className="break-all">{e.from}</TableCell>
                          <TableCell className="break-all">{e.to}</TableCell>
                          <TableCell>{e.relation}</TableCell>
                          <TableCell>{e.count}</TableCell>
                        </TableRow>
                      ))}
                    </TableBody>
                  </Table>
                </div>
              )
            ) : !matrix || matrix.rows.length === 0 ? (
              <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
            ) : (
              <MatrixChart
                matrix={matrix}
                theme={theme}
                chartTheme={chartTheme}
                onReady={(controller) => {
                  matrixControllerRef.current = controller;
                }}
                onRendered={markDepsRendered}
              />
            )}
            <ChartLoadingMask loading={(dependencies.isFetching && !depsLoading) || depsRenderPending} />
          </CardContent>
        </Card>
      )}
    </div>
  );
}
