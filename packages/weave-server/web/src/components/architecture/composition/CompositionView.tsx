import { useDeferredValue, useMemo, useState, type KeyboardEvent } from 'react';
import type { EChartsOption } from 'echarts';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { useTheme } from '@/lib/theme';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Skeleton, SkeletonLines } from '@/components/ui/skeleton';
import type { ArchitectureCompositionNode } from '@/lib/api';
import { EChart } from '../EChart';
import { TreemapChart } from './TreemapChart';
import { compositionNodeIdToMap, compositionNodePath, dependencyMatrixData, flattenComposition, mapNodeIdToComposition, toChartNodes } from '../architecture-model';
import { useArchitectureComposition, useArchitectureDependencies } from '../use-architecture-queries';

type ChartTab = 'treemap' | 'sunburst' | 'matrix';
const COMPOSITION_TABS: ChartTab[] = ['treemap', 'sunburst', 'matrix'];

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
  const [depth, setDepth] = useState(8);
  const [search, setSearch] = useState('');
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const [zoomNodeId, setZoomNodeId] = useState<string | null>(null);
  const [groupBy, setGroupBy] = useState<'module' | 'package'>('package');
  const [relation, setRelation] = useState('');
  const [direction, setDirection] = useState('both');
  const [showTable, setShowTable] = useState(false);
  const deferredSearch = useDeferredValue(search);

  const composition = useArchitectureComposition(projectId, area, color, depth, tab !== 'matrix');
  const dependencies = useArchitectureDependencies(projectId, groupBy, relation, direction, tab === 'matrix');
  const compositionLoading = composition.isLoading && !composition.data;
  const root = composition.data?.root ?? null;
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
  const chartData = useMemo(() => toChartNodes(scopeNode, color, deferredSearch), [scopeNode, color, deferredSearch]);

  const chartTheme = useMemo(() => {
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

  const matrix = useMemo(() => (deps ? dependencyMatrixData(deps, deferredSearch) : null), [deps, deferredSearch]);
  const matrixOption = useMemo<EChartsOption | null>(() => {
    if (!matrix || matrix.rows.length === 0) return null;
    const data = matrix.cells.map((c) => [c.col, c.row, c.count]);
    const max = Math.max(1, ...matrix.cells.map((c) => c.count));
    return {
      backgroundColor: 'transparent',
      tooltip: {
        position: 'top',
        backgroundColor: chartTheme.tooltipBg,
        borderColor: chartTheme.tooltipBorder,
        textStyle: { color: chartTheme.text },
      },
      grid: { left: 110, right: 16, top: 16, bottom: 90 },
      xAxis: {
        type: 'category',
        data: matrix.cols.map((c) => c.name),
        axisLabel: { rotate: 45, fontSize: 10, color: chartTheme.text },
        axisLine: { lineStyle: { color: chartTheme.axis } },
        splitLine: { show: false },
      },
      yAxis: {
        type: 'category',
        data: matrix.rows.map((r) => r.name),
        axisLabel: { fontSize: 10, color: chartTheme.text },
        axisLine: { lineStyle: { color: chartTheme.axis } },
        splitLine: { lineStyle: { color: chartTheme.split } },
      },
      visualMap: {
        min: 0,
        max,
        calculable: false,
        orient: 'horizontal',
        left: 'center',
        bottom: 0,
        textStyle: { color: chartTheme.muted },
        inRange: { color: theme === 'dark' ? ['#1e293b', '#38bdf8'] : ['#e2e8f0', '#0284c7'] },
      },
      series: [{
        type: 'heatmap',
        itemStyle: { borderColor: chartTheme.cellBorder, borderWidth: 1 },
        data,
      }],
    };
  }, [matrix, chartTheme, theme]);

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

  const inspectorCard = (
    <Card className="min-w-0">
      <CardHeader className="items-center">
        <CardTitle>{t('arch.composition.inspector')}</CardTitle>
        <Button size="sm" variant="ghost" className="ml-auto" onClick={() => setShowTable((v) => !v)}>
          {t('arch.composition.tableFallback')}
        </Button>
      </CardHeader>
      <CardContent className="space-y-2 text-xs">
        {compositionLoading ? (
          <SkeletonLines lines={6} className="p-0" />
        ) : selected ? (
          <>
            <div>{t('arch.composition.node')}: <span className="break-all text-neutral-100">{selected.name}</span></div>
            <div>{t('arch.composition.kind')}: {selected.kind}</div>
            {selectedHasChildren && selected.id !== zoomNode?.id && (
              <div className="flex flex-wrap gap-1">
                <Button size="sm" variant="outline" onClick={() => zoomIntoNodeId(selected.id)}>
                  {t('arch.composition.zoomIn')}
                </Button>
              </div>
            )}
            <div className="break-all">{t('arch.composition.path')}: {selected.path}</div>
            <div>{t('arch.composition.value')}: {selected.value}</div>
            {selected.colorLabel && <div>{t('arch.composition.colorValue')}: {selected.colorLabel}</div>}
            {relatedDeps.length > 0 && (
              <div className="space-y-1">
                <div className="font-medium">{t('arch.composition.dependencies')}</div>
                {relatedDeps.slice(0, 30).map((e, i) => (
                  <div key={`${e.from}-${e.to}-${e.relation}-${i}`} className="break-all text-11 text-neutral-400">
                    {e.from} → {e.to} ({e.relation}: {e.count}
                    {(e.evidenceRefs?.length ?? 0) > 0 ? `, ${t('arch.map.edgeEvidence')} ${e.evidenceRefs!.length}` : ''})
                  </div>
                ))}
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
              depth
              <Combobox
                value={String(depth)}
                options={['3', '5', '8'].map((v) => ({ value: v, label: v }))}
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
              ? 'flex min-h-0 flex-1 flex-col gap-3'
              : 'grid min-h-0 flex-1 grid-cols-[minmax(0,1fr)_280px] gap-3'
          }
        >
          <Card className="flex min-h-0 min-w-0 flex-col">
            <CardContent className="min-h-0 flex-1 overflow-hidden p-2">
              {compositionLoading ? (
                <Skeleton className="h-full min-h-[300px] w-full rounded-lg" />
              ) : composition.error && !composition.data ? (
                <div className="space-y-2 p-4 text-xs">
                  <p className="break-all text-red-400">{t('arch.loadFailed')}: {String(composition.error)}</p>
                  <Button size="sm" variant="outline" onClick={() => void composition.refetch()}>{t('arch.retry')}</Button>
                </div>
              ) : !root ? (
                <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
              ) : showTable ? (
                <div className="h-full min-h-0 overflow-auto">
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
                <div className="h-full min-h-[300px] w-full">
                  <TreemapChart
                    data={chartData}
                    selectedId={selectedCompositionId}
                    onSelect={(id) => selectNodeId(compositionNodeIdToMap(id))}
                    onZoom={zoomIntoNodeId}
                  />
                </div>
                )
              ) : option ? (
                <div className="h-full min-h-[300px] w-full">
                  <EChart option={option} onClick={onSelectNode} onDoubleClick={onDoubleClickNode} className="h-full w-full" />
                </div>
              ) : null}
            </CardContent>
          </Card>
          {!mobile && <div className="min-h-0 overflow-y-auto">{inspectorCard}</div>}
        </div>
      )}
      {tab !== 'matrix' && mobile && inspectorCard}

      {tab === 'matrix' && (
        <Card className="flex min-h-0 flex-1 flex-col">
          <CardContent className="flex min-h-0 flex-1 flex-col gap-2 p-2">
            <div className="flex shrink-0 justify-end">
              <Button size="sm" variant="ghost" onClick={() => setShowTable((v) => !v)}>
                {showTable ? t('arch.composition.chartView') : t('arch.composition.tableFallback')}
              </Button>
            </div>
            {depsLoading ? (
              <Skeleton className="h-full min-h-[300px] w-full rounded-lg" />
            ) : dependencies.error && !deps ? (
              <div className="space-y-2 p-2 text-xs">
                <p className="break-all text-red-400">{t('arch.loadFailed')}: {String(dependencies.error)}</p>
                <Button size="sm" variant="outline" onClick={() => void dependencies.refetch()}>{t('arch.retry')}</Button>
              </div>
            ) : !deps || deps.nodes.length === 0 ? (
              <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
            ) : !matrixOption || (matrix?.rows.length ?? 0) > 120 || showTable ? (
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
            ) : (
              <div className="min-h-[300px] flex-1 w-full">
                <EChart option={matrixOption} className="h-full w-full" />
              </div>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
