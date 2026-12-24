import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minimize2, Search } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { subscribePush } from '@/lib/sse';
import type { ArchitectureActivityPayload } from '@/lib/api';
import { useUiMode } from '@/lib/ui-mode';
import { cn } from '@/lib/utils';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Input } from '@/components/ui/input';
import { Overlay } from '@/components/ui/overlay';
import { Skeleton, SkeletonLines } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { Tooltip } from '@/components/ui/tooltip';
import { CopyPathButton } from '@/components/ui/copy-button';
import { useDebouncedQuery, useDebouncedValue } from '@/components/file-browser/useDebouncedQuery';
import { ChartLoadingMask } from '../ChartCanvas';
import { useArchitectureGraphBootstrap, useArchitectureSymbolSearch } from '../use-architecture-queries';
import { edgeKey, findGraphNodeForSymbol } from './graph/graph-model';
import type { GraphRenderData } from './graph/graph-renderer';
import { SigmaGraphCanvas } from './graph/SigmaGraphCanvas';

const RELATIONS = ['', 'imports', 'exports', 'calls', 'references', 'extends', 'implements', 'loads-dynamically', 'registers'];
const DEPTHS = ['1', '2', '3', '4', '5', '6'];

export function ArchitectureMapView({
  projectId,
  onOpenComposition,
  onOpenFile,
  selectedId: selectedIdProp,
  onSelect,
}: {
  projectId: number;
  onOpenComposition?: () => void;
  onOpenFile?: (relPath: string) => void;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
}) {
  const t = useT();
  const rootGroupLabel = t('arch.rootGroup');
  const { layout } = useUiMode();
  const mobile = layout === 'mobile';
  const [relations, setRelations] = useState('');
  const [depth, setDepth] = useState(3);
  const [searchQuery, setSearchQuery] = useState('');
  const debouncedSearchQuery = useDebouncedQuery(searchQuery);
  const [showLibrary, setShowLibrary] = useState(false);
  const [graphError, setGraphError] = useState<string | null>(null);
  const [renderedData, setRenderedData] = useState<GraphRenderData | null>(null);
  const [fullscreen, setFullscreen] = useState(false);
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [flashNodes, setFlashNodes] = useState<Record<string, number>>({});
  const [lastActivity, setLastActivity] = useState<
    { kind: 'edit'; filePath: string; nodeName: string } | { kind: 'update'; count: number } | null
  >(null);
  const flashTimersRef = useRef<Map<string, number>>(new Map());
  const selectedId = selectedIdProp !== undefined ? selectedIdProp : localSelectedId;

  const flashNodesFor = useCallback(
    (
      nodeIds: string[],
      notice: { kind: 'edit'; filePath: string; nodeName: string } | { kind: 'update'; count: number },
    ) => {
      if (nodeIds.length === 0) return;
      const timers = flashTimersRef.current;
      setLastActivity(notice);
      setFlashNodes((prev) => {
        const next = { ...prev };
        for (const id of nodeIds) next[id] = Date.now();
        return next;
      });
      for (const nodeId of nodeIds) {
        const existing = timers.get(nodeId);
        if (existing) window.clearTimeout(existing);
        const timer = window.setTimeout(() => {
          timers.delete(nodeId);
          setFlashNodes((prev) => {
            if (!(nodeId in prev)) return prev;
            const next = { ...prev };
            delete next[nodeId];
            return next;
          });
        }, 3000);
        timers.set(nodeId, timer);
      }
    },
    [],
  );

  useEffect(() => {
    const timers = flashTimersRef.current;
    const off = subscribePush<ArchitectureActivityPayload>('architectureActivity', (payload) => {
      if (!payload || payload.projectId !== projectId || !payload.nodeId) return;
      flashNodesFor([payload.nodeId], {
        kind: 'edit',
        filePath: payload.filePath,
        nodeName: payload.nodeName,
      });
    });
    return () => {
      off();
      for (const timer of timers.values()) window.clearTimeout(timer);
      timers.clear();
    };
  }, [projectId, flashNodesFor]);

  const debouncedRelations = useDebouncedValue(relations);
  const debouncedDepth = useDebouncedValue(depth);
  const debouncedShowLibrary = useDebouncedValue(showLibrary);
  const bootstrap = useArchitectureGraphBootstrap(projectId, debouncedRelations, debouncedShowLibrary, debouncedDepth, 2000);
  const symbolSearch = useArchitectureSymbolSearch(projectId, debouncedSearchQuery);
  const searchActive = debouncedSearchQuery.length > 0;
  const bootstrapNodes = bootstrap.data?.nodes;
  const bootstrapEdges = bootstrap.data?.edges;
  const graphData = useMemo(() => {
    const allNodes = bootstrapNodes ?? [];
    const allEdges = bootstrapEdges ?? [];
    const visible = showLibrary
      ? allNodes
      : allNodes.filter((node) => node.kind !== 'external' && node.category !== 'external-library');
    const nodes = visible.map((node) =>
      node.name === '(root)' && node.path === '(root)' ? { ...node, name: rootGroupLabel } : node,
    );
    const keep = new Set(nodes.map((node) => node.id));
    const edges = allEdges.filter((edge) => keep.has(edge.from) && keep.has(edge.to));
    return { nodes, edges, nodeIds: nodes.map((node) => node.id), edgeIds: edges.map((edge) => edgeKey(edge)) };
  }, [bootstrapNodes, bootstrapEdges, showLibrary, rootGroupLabel]);
  const loading = bootstrap.isLoading && !bootstrap.data;

  const selectNode = (id: string | null) => {
    if (onSelect) onSelect(id);
    if (selectedIdProp === undefined) setLocalSelectedId(id);
  };

  useEffect(() => {
    setFocusId((prev) => (prev && !graphData.nodes.some((node) => node.id === prev) ? null : prev));
    if (selectedId && !graphData.nodes.some((node) => node.id === selectedId)) selectNode(null);
  }, [graphData, selectedId, selectedIdProp]);

  const activeFocusId = useMemo(() => {
    if (!focusId || !graphData.nodes.some((node) => node.id === focusId)) return null;
    return focusId;
  }, [graphData, focusId]);

  const searchNodeIds = useMemo(() => {
    if (!searchActive) return null;
    const ids = new Set<string>();
    for (const item of symbolSearch.data?.items ?? []) {
      const node = findGraphNodeForSymbol(graphData.nodes, item);
      if (node) ids.add(node.id);
    }
    const q = debouncedSearchQuery.toLowerCase();
    for (const node of graphData.nodes) {
      if (
        node.name.toLowerCase().includes(q) ||
        (node.path ?? '').toLowerCase().includes(q) ||
        node.id.toLowerCase().includes(q)
      ) {
        ids.add(node.id);
      }
    }
    return ids;
  }, [searchActive, debouncedSearchQuery, symbolSearch.data, graphData.nodes]);

  const visibleNodes = useMemo(() => {
    if (searchNodeIds) return graphData.nodes.filter((node) => searchNodeIds.has(node.id));
    if (!activeFocusId) return graphData.nodes;
    const keep = new Set([activeFocusId]);
    for (const edge of graphData.edges) {
      if (edge.from === activeFocusId) keep.add(edge.to);
      else if (edge.to === activeFocusId) keep.add(edge.from);
    }
    return graphData.nodes.filter((node) => keep.has(node.id));
  }, [graphData, activeFocusId, searchNodeIds]);

  const visibleEdges = useMemo(() => {
    const keep = new Set(visibleNodes.map((node) => node.id));
    return graphData.edges.filter((edge) => keep.has(edge.from) && keep.has(edge.to));
  }, [graphData, visibleNodes]);

  const renderData = useMemo(
    () => ({ nodes: visibleNodes, edges: visibleEdges }),
    [visibleNodes, visibleEdges],
  );
  const chartNeedsRender =
    !graphError && !(searchActive && visibleNodes.length === 0) && renderData.nodes.length > 0;
  const chartPending = chartNeedsRender && renderedData !== renderData;
  const fitKey = useMemo(
    () =>
      `${activeFocusId ?? ''}|${depth}|${relations}|${showLibrary ? 'lib' : 'src'}|${
        searchNodeIds ? [...searchNodeIds].sort().join(',') : ''
      }`,
    [activeFocusId, depth, relations, showLibrary, searchNodeIds],
  );
  const flashNodeIds = useMemo(() => Object.keys(flashNodes), [flashNodes]);

  const incidentEdges = useMemo(() => {
    const map = new Map<string, typeof visibleEdges>();
    for (const edge of visibleEdges) {
      for (const id of [edge.from, edge.to]) {
        const list = map.get(id);
        if (list) list.push(edge);
        else map.set(id, [edge]);
      }
    }
    return map;
  }, [visibleEdges]);

  const selected = graphData.nodes.find((node) => node.id === selectedId) ?? null;
  const selectedEdges = useMemo(
    () => (selected ? graphData.edges.filter((edge) => edge.from === selected.id || edge.to === selected.id) : []),
    [graphData, selected],
  );
  const nodeById = useMemo(() => new Map(graphData.nodes.map((node) => [node.id, node])), [graphData]);
  const truncated = bootstrap.data?.truncated ?? false;
  const snapshotShort = bootstrap.data?.snapshotId?.slice(0, 8) ?? '';
  const hiddenExternalNodes = bootstrap.data?.hiddenExternalNodes ?? 0;

  const inspector = (
    <div className="min-w-0 space-y-2.5 rounded-lg border border-edge/[0.08] bg-neutral-900/30 p-3">
      <h4 className="text-xs font-semibold text-neutral-200">{t('arch.map.inspector')}</h4>
      {!selected ? (
        <p className="text-11 text-neutral-500">{t('arch.map.selectHint')}</p>
      ) : (
        <div className="space-y-3 text-11">
          <div className="min-w-0 space-y-1.5">
            <div className="break-words text-sm font-semibold leading-snug text-neutral-100">{selected.name}</div>
            <div className="flex flex-wrap items-center gap-1">
              <Badge variant="other">{selected.kind}</Badge>
              {selected.category && <Badge variant="other">{selected.category}</Badge>}
              {selected.status && <Badge variant="default">{selected.status}</Badge>}
              {selected.level !== undefined && (
                <Badge variant="default">{t('arch.map.nodeLevel', { level: selected.level })}</Badge>
              )}
            </div>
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
          <div className="flex flex-wrap gap-1">
            {onOpenFile && selected.path && (selected.kind === 'doc' || selected.kind === 'symbol' || selected.kind === 'route') && (
              <Button size="sm" variant="outline" onClick={() => onOpenFile(selected.path!)}>
                {t('arch.map.openFile')}
              </Button>
            )}
            <Button
              size="sm"
              variant="outline"
              onClick={() => setFocusId(activeFocusId === selected.id ? null : selected.id)}
            >
              {activeFocusId === selected.id ? t('arch.map.clearFocus') : t('arch.map.focus')}
            </Button>
          </div>
          {selectedEdges.length > 0 && (
            <div className="space-y-1.5">
              <div className="flex items-center justify-between text-10 font-medium text-neutral-500">
                <span>{t('arch.detail.edges')}</span>
                <span>{selectedEdges.length}</span>
              </div>
              <div className="max-h-48 space-y-1 overflow-y-auto pr-0.5">
                {selectedEdges.slice(0, 20).map((e, i) => {
                  const outgoing = e.from === selected.id;
                  const otherId = outgoing ? e.to : e.from;
                  const otherName = nodeById.get(otherId)?.name ?? otherId;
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
                        <span className="ml-auto shrink-0 text-10 text-neutral-500">
                          {Math.round(e.confidence * 100)}%
                        </span>
                      </div>
                      <div className="mt-1 break-all text-11 text-neutral-200">{otherName}</div>
                      <div className="mt-1 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-10 text-neutral-500">
                        <span>{e.resolutionStatus}</span>
                        {e.count > 1 && <span>×{e.count}</span>}
                        {(e.evidenceRefs?.length ?? 0) > 0 && (
                          <span>
                            {t('arch.map.edgeEvidence')} {e.evidenceRefs!.length}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}
          {(selected.evidenceRefs?.length ?? 0) > 0 && (
            <div className="space-y-1">
              <div className="text-10 font-medium text-neutral-500">{t('arch.map.evidence')}</div>
              <div className="flex flex-wrap gap-1">
                {selected.evidenceRefs!.slice(0, 10).map((id) => (
                  <Tooltip key={id} label={id}>
                    <span className="max-w-full truncate rounded bg-muted px-1.5 py-0.5 font-mono text-10 text-neutral-300">
                      {id.slice(0, 10)}
                    </span>
                  </Tooltip>
                ))}
              </div>
            </div>
          )}
        </div>
      )}
    </div>
  );

  const relationLabel = relations || t('arch.map.allRelations');
  const scopeDescription = (
    <div className="flex shrink-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-md border border-edge/[0.08] bg-neutral-900/40 px-2 py-1 text-10 text-neutral-400">
      <span className="font-medium text-neutral-300">{t('arch.map.scope')}</span>
      <span>{graphError ? t('arch.map.scopeTable') : t('arch.map.scopeGraph')}</span>
      <span>{t('arch.map.scopeRelations', { relations: relationLabel })}</span>
      <span>{t('arch.map.scopeDepth', { depth })}</span>
      <span>{t('arch.map.scopeCounts', { nodes: visibleNodes.length, edges: visibleEdges.length })}</span>
      {activeFocusId && <span>{t('arch.map.scopeFocus', { node: activeFocusId })}</span>}
      {snapshotShort && <span className="font-mono">{t('arch.map.scopeSnapshot', { snapshot: snapshotShort })}</span>}
      {lastActivity && flashNodeIds.length > 0 && (
        <span className="min-w-0 break-all text-amber-400">
          {lastActivity.kind === 'edit'
            ? t('arch.map.editing', { file: lastActivity.filePath, node: lastActivity.nodeName })
            : t('arch.map.updatedNodes', { count: lastActivity.count })}
        </span>
      )}
      {!showLibrary && hiddenExternalNodes > 0 && (
        <Badge variant="other">{t('arch.dependencies.hiddenCount', { count: hiddenExternalNodes })}</Badge>
      )}
      {truncated && <Badge variant="warning">{t('arch.map.truncated')}</Badge>}
    </div>
  );

  const card = (
    <Card
      className={cn(
        'flex flex-col overflow-hidden',
        fullscreen ? 'h-full w-full rounded-none border-0 bg-neutral-950' : 'min-h-0 flex-1',
      )}
    >
      <CardHeader className="flex shrink-0 flex-wrap items-center">
        <CardTitle>{t('arch.map.title')}</CardTitle>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <div className="relative">
            <Search size={13} className="pointer-events-none absolute left-2 top-1/2 -translate-y-1/2 text-neutral-500" />
            <Input
              value={searchQuery}
              onChange={(e) => setSearchQuery(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Escape') setSearchQuery('');
              }}
              placeholder={t('arch.map.search')}
              aria-label={t('arch.map.search')}
              className="w-36 pl-7 sm:w-44"
            />
          </div>
          <Combobox
            value={relations}
            options={RELATIONS.map((r) => ({ value: r, label: r || t('arch.map.allRelations') }))}
            onChange={setRelations}
          />
          <label className="flex items-center gap-1 text-11 text-neutral-500">
            {t('arch.map.depth')}
            <Combobox
              value={String(depth)}
              options={DEPTHS.map((value) => ({ value, label: value }))}
              onChange={(value) => setDepth(Number(value))}
            />
          </label>
          <Button
            size="sm"
            variant={showLibrary ? 'default' : 'outline'}
            aria-pressed={showLibrary}
            onClick={() => setShowLibrary((v) => !v)}
          >
            {t('arch.dependencies.includeLibrary')}
          </Button>
          <Tooltip label={fullscreen ? t('arch.map.exitFullscreen') : t('arch.map.fullscreen')}>
            <Button
              size="sm"
              variant="outline"
              aria-label={fullscreen ? t('arch.map.exitFullscreen') : t('arch.map.fullscreen')}
              onClick={() => setFullscreen((v) => !v)}
            >
              {fullscreen ? <Minimize2 size={14} /> : <Maximize2 size={14} />}
            </Button>
          </Tooltip>
          {onOpenComposition && (
            <Button size="sm" variant="outline" onClick={onOpenComposition}>
              {t('arch.map.toComposition')}
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="relative flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
        {scopeDescription}
        {activeFocusId && (
          <div className="flex shrink-0 items-center gap-2">
            <Badge variant="default">{t('arch.map.focus')}</Badge>
            <Button size="sm" variant="ghost" onClick={() => setFocusId(null)}>
              {t('arch.map.clearFocus')}
            </Button>
          </div>
        )}
        {loading && (
          <div className={cn('min-h-0 flex-1 overflow-hidden', mobile ? 'flex flex-col gap-2' : 'grid grid-cols-[minmax(0,1fr)_280px] gap-2')}>
            <Skeleton className="h-full min-h-[300px] w-full rounded-lg" />
            {!mobile && (
              <div className="min-h-0 rounded border border-edge/[0.08] p-2">
                <SkeletonLines lines={6} className="p-0" />
              </div>
            )}
          </div>
        )}
        {bootstrap.error && !bootstrap.data && (
          <div className="space-y-2 p-2 text-xs">
            <p className="break-all text-red-400">{t('arch.loadFailed')}: {String(bootstrap.error)}</p>
            <Button size="sm" variant="outline" onClick={() => void bootstrap.refetch()}>{t('arch.retry')}</Button>
          </div>
        )}
        {!loading && bootstrap.data && graphData.nodes.length === 0 && (
          <div className="flex min-h-0 flex-1 items-center justify-center">
            <p className="text-xs text-neutral-500">{t('arch.map.empty')}</p>
          </div>
        )}
        {!loading && bootstrap.data && graphData.nodes.length > 0 && (
          <div
            className={cn(
              'min-h-0 flex-1 overflow-hidden',
              mobile
                ? 'flex flex-col gap-2'
                : 'grid grid-cols-[minmax(0,1fr)_280px] gap-2',
            )}
          >
            {graphError ? (
              <div className="flex h-full min-h-0 min-w-0 flex-col gap-1 overflow-hidden">
                <p className="shrink-0 rounded border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-11 text-amber-300">
                  {t('arch.map.fallbackNotice', { error: graphError })}
                </p>
                <div className="min-h-0 min-w-0 flex-1 overflow-auto rounded border border-edge/[0.08]">
                  {visibleNodes.length === 0 && searchActive ? (
                    <p className="p-4 text-xs text-neutral-500">{t('arch.map.searchEmpty')}</p>
                  ) : (
                    <Table>
                      <TableHeader>
                        <TableRow>
                          <TableHead>{t('arch.map.colNode')}</TableHead>
                          <TableHead>{t('arch.map.colKind')}</TableHead>
                          <TableHead>{t('arch.map.colEdges')}</TableHead>
                        </TableRow>
                      </TableHeader>
                      <TableBody>
                        {visibleNodes.map((n) => (
                          <TableRow
                            key={n.id}
                            tabIndex={0}
                            aria-selected={selectedId === n.id}
                            className={cn(
                              'cursor-pointer',
                              selectedId === n.id && 'bg-sky-500/10',
                              flashNodes[n.id] !== undefined && 'animate-pulse bg-amber-500/10',
                            )}
                            onClick={() => selectNode(n.id)}
                            onKeyDown={(e) => {
                              if (e.key === 'Enter' || e.key === ' ') {
                                e.preventDefault();
                                selectNode(n.id);
                              }
                            }}
                          >
                            <TableCell className="break-all text-11">{n.name}</TableCell>
                            <TableCell className="text-11">{n.kind}{n.status ? ` · ${n.status}` : ''}</TableCell>
                            <TableCell className="break-all text-10">
                              {(incidentEdges.get(n.id) ?? []).map((e, i) => (
                                <span key={`${e.from}-${e.to}-${e.relation}-${i}`} className="mr-1">
                                  {e.from === n.id ? `→${e.to}` : `←${e.from}`}({e.relation})
                                </span>
                              ))}
                            </TableCell>
                          </TableRow>
                        ))}
                      </TableBody>
                    </Table>
                  )}
                </div>
              </div>
            ) : visibleNodes.length === 0 && searchActive ? (
              <div className="flex h-full min-h-0 min-w-0 items-center justify-center rounded border border-edge/[0.08]">
                <p className="p-4 text-xs text-neutral-500">{t('arch.map.searchEmpty')}</p>
              </div>
            ) : (
              <div className="h-full min-h-0 min-w-0 overflow-hidden rounded border border-edge/[0.08]">
                <SigmaGraphCanvas
                  data={renderData}
                  selectedId={selectedId}
                  flashIds={flashNodeIds}
                  fitKey={fitKey}
                  onError={setGraphError}
                  onRendered={setRenderedData}
                  onSelect={selectNode}
                />
              </div>
            )}
            {!mobile && <div className="min-h-0 overflow-y-auto">{inspector}</div>}
          </div>
        )}
        {!loading && bootstrap.data && graphData.nodes.length > 0 && mobile && (
          <div className="max-h-[45%] shrink-0 overflow-y-auto">{inspector}</div>
        )}
        <ChartLoadingMask loading={(bootstrap.isFetching && !loading) || chartPending} />
      </CardContent>
    </Card>
  );

  if (!fullscreen) return card;
  return (
    <Overlay
      open
      onClose={() => setFullscreen(false)}
      zIndex={80}
      backdrop={false}
      containerClassName="inset-0 flex"
    >
      {card}
    </Overlay>
  );
}
