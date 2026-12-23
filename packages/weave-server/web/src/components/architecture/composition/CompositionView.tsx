import { useDeferredValue, useMemo, useState, type KeyboardEvent } from 'react';
import type { EChartsOption } from 'echarts';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Badge } from '@/components/ui/badge';
import { Skeleton, SkeletonLines } from '@/components/ui/skeleton';
import type { ArchitectureCompositionNode } from '@/lib/api';
import { EChart } from '../EChart';
import { compositionNodeIdToMap, dependencyMatrixData, flattenComposition, mapNodeIdToComposition, toChartNodes } from '../architecture-model';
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
  const mobile = layout === 'mobile';
  const [tab, setTab] = useState<ChartTab>('treemap');
  const [area, setArea] = useState<string>('loc');
  const [color, setColor] = useState<string>('knowledge');
  const [depth, setDepth] = useState(5);
  const [search, setSearch] = useState('');
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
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
  const filtered = useMemo(() => flattenComposition(root, deferredSearch), [root, deferredSearch]);
  const deps = dependencies.data;
  const depsLoading = dependencies.isLoading && !deps;
  const chartData = useMemo(() => toChartNodes(root, color, deferredSearch), [root, color, deferredSearch]);

  const option = useMemo<EChartsOption | null>(() => {
    if (!root) return null;
    if (tab === 'treemap') {
      return {
        tooltip: { formatter: '{b}: {c}' },
        series: [{
          type: 'treemap',
          roam: false,
          nodeClick: false,
          breadcrumb: { show: false },
          label: { fontSize: 11 },
          upperLabel: { show: true, height: 18, fontSize: 11 },
          data: chartData,
        }],
      };
    }
    if (tab === 'sunburst') {
      return {
        tooltip: { formatter: '{b}: {c}' },
        series: [{
          type: 'sunburst',
          radius: [0, '92%'],
          nodeClick: false,
          label: { fontSize: 10, minAngle: 8 },
          data: chartData,
        }],
      };
    }
    return null;
  }, [root, tab, chartData]);

  const matrix = useMemo(() => (deps ? dependencyMatrixData(deps, deferredSearch) : null), [deps, deferredSearch]);
  const matrixOption = useMemo<EChartsOption | null>(() => {
    if (!matrix || matrix.rows.length === 0) return null;
    const data = matrix.cells.map((c) => [c.col, c.row, c.count]);
    const max = Math.max(1, ...matrix.cells.map((c) => c.count));
    return {
      tooltip: { position: 'top' },
      grid: { left: 110, right: 16, top: 16, bottom: 90 },
      xAxis: { type: 'category', data: matrix.cols.map((c) => c.name), axisLabel: { rotate: 45, fontSize: 10 } },
      yAxis: { type: 'category', data: matrix.rows.map((r) => r.name), axisLabel: { fontSize: 10 } },
      visualMap: { min: 0, max, calculable: false, orient: 'horizontal', left: 'center', bottom: 0, inRange: { color: ['#1e293b', '#38bdf8'] } },
      series: [{ type: 'heatmap', data }],
    };
  }, [matrix]);

  const onSelectNode = (data: { id?: string }) => {
    if (data.id) selectNodeId(compositionNodeIdToMap(data.id));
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
    <div className="space-y-3">
      {onOpenMap && (
        <div className="flex justify-end">
          <Button size="sm" variant="outline" onClick={onOpenMap}>{t('arch.map.title')}</Button>
        </div>
      )}
      <div className="flex flex-wrap items-end gap-2" role="tablist" aria-label={t('arch.tab.composition')}>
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
                options={['knowledge', 'complexity', 'health', 'none'].map((v) => ({ value: v, label: t(`arch.composition.color.${v}` as never) }))}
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
        <Button size="sm" variant="ghost" onClick={() => { setSearch(''); selectNodeId(null); }}>
          {t('arch.composition.reset')}
        </Button>
      </div>

      {composition.data?.truncated && <Badge variant="warning">{t('arch.truncated')}</Badge>}
      {deps?.truncated && tab === 'matrix' && <Badge variant="warning">{t('arch.truncated')}</Badge>}

      {tab !== 'matrix' && (
        <div className={mobile ? 'space-y-3' : 'grid grid-cols-[minmax(0,1fr)_280px] gap-3'}>
          <Card className="min-w-0">
            <CardContent className="p-2">
              {compositionLoading ? (
                <Skeleton className="h-[420px] w-full rounded-lg" />
              ) : !root ? (
                <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
              ) : showTable || mobile ? (
                <Table>
                  <TableHeader>
                    <TableRow>
                      <TableHead>{t('arch.composition.node')}</TableHead>
                      <TableHead>{t('arch.composition.kind')}</TableHead>
                      <TableHead>{t('arch.composition.value')}</TableHead>
                    </TableRow>
                  </TableHeader>
                  <TableBody>
                    {filtered.slice(0, 200).map((n) => (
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
              ) : option ? (
                <div className="h-[420px] w-full">
                  <EChart option={option} onClick={onSelectNode} className="h-full w-full" />
                </div>
              ) : null}
            </CardContent>
          </Card>
          {!mobile && inspectorCard}
        </div>
      )}
      {tab !== 'matrix' && mobile && inspectorCard}

      {tab === 'matrix' && (
        <Card>
          <CardContent className="space-y-3 p-2">
            {depsLoading ? (
              <Skeleton className="h-[460px] w-full rounded-lg" />
            ) : !deps || deps.nodes.length === 0 ? (
              <p className="p-4 text-xs text-neutral-500">{t('arch.composition.noData')}</p>
            ) : mobile || !matrixOption || (matrix?.rows.length ?? 0) > 120 || showTable ? (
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
                  {deps.edges.slice(0, 300).map((e, i) => (
                    <TableRow key={`${e.from}-${e.to}-${e.relation}-${i}`}>
                      <TableCell className="break-all">{e.from}</TableCell>
                      <TableCell className="break-all">{e.to}</TableCell>
                      <TableCell>{e.relation}</TableCell>
                      <TableCell>{e.count}</TableCell>
                    </TableRow>
                  ))}
                </TableBody>
              </Table>
            ) : (
              <>
                <div className="flex justify-end">
                  <Button size="sm" variant="ghost" onClick={() => setShowTable(true)}>
                    {t('arch.composition.tableFallback')}
                  </Button>
                </div>
                <div className="h-[460px] w-full">
                  <EChart option={matrixOption} className="h-full w-full" />
                </div>
              </>
            )}
          </CardContent>
        </Card>
      )}
    </div>
  );
}
