import { useCallback, useDeferredValue, useEffect, useMemo, useRef, useState } from 'react';
import { Maximize2, Minimize2, Search } from 'lucide-react';
import { useT } from '@/i18n/I18nProvider';
import { subscribePush } from '@/lib/sse';
import type { ArchitectureActivityPayload, ArchitectureSymbolSearchItem } from '@/lib/api';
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
import {
  subscribeGraphPatchChanges,
  useArchitectureGraphBootstrap,
  useArchitectureGraphExpands,
  useArchitectureSymbolSearch,
} from '../use-architecture-queries';
import { edgeKey, findGraphNodeForSymbol, mergeGraphData } from './graph/graph-model';
import { SigmaGraphCanvas } from './graph/SigmaGraphCanvas';

const RELATIONS = ['', 'imports', 'exports', 'calls', 'references', 'extends', 'implements', 'loads-dynamically', 'registers'];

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
  const { layout } = useUiMode();
  const mobile = layout === 'mobile';
  const [relations, setRelations] = useState('');
  const [searchQuery, setSearchQuery] = useState('');
  const deferredSearchQuery = useDeferredValue(searchQuery);
  const [showTable, setShowTable] = useState(false);
  const [showLibrary, setShowLibrary] = useState(false);
  const [fullscreen, setFullscreen] = useState(false);
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const [expandedNodes, setExpandedNodes] = useState<string[]>([]);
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

  useEffect(() => {
    return subscribeGraphPatchChanges(projectId, (_pid, nodeIds) => {
      flashNodesFor(nodeIds, { kind: 'update', count: nodeIds.length });
    });
  }, [projectId, flashNodesFor]);

  const bootstrap = useArchitectureGraphBootstrap(projectId, relations, showLibrary, 200);
  const expands = useArchitectureGraphExpands(projectId, expandedNodes, relations, showLibrary);
  const symbolSearch = useArchitectureSymbolSearch(projectId, deferredSearchQuery);
  const searchItems = symbolSearch.data?.items ?? [];
  const pages = bootstrap.data?.pages ?? [];
  const expandKey = expands
    .map((q) => `${q.dataUpdatedAt}:${q.data?.edges.length ?? 0}:${q.data?.nodes.length ?? 0}`)
    .join('|');
  const mergedGraphData = useMemo(
    () => mergeGraphData(pages, expands.map((q) => q.data)),
    [pages, expandKey],
  );
  const graphData = useMemo(() => {
    if (showLibrary) return mergedGraphData;
    const nodes = mergedGraphData.nodes.filter((node) => node.kind !== 'external' && node.category !== 'external-library');
    const keep = new Set(nodes.map((node) => node.id));
    const edges = mergedGraphData.edges.filter((edge) => keep.has(edge.from) && keep.has(edge.to));
    return { nodes, edges, nodeIds: nodes.map((node) => node.id), edgeIds: edges.map((edge) => edgeKey(edge)) };
  }, [mergedGraphData, showLibrary]);
  const loading = bootstrap.isLoading && !bootstrap.data;

  const selectNode = (id: string | null) => {
    if (onSelect) onSelect(id);
    if (selectedIdProp === undefined) setLocalSelectedId(id);
  };

  useEffect(() => {
    if (showLibrary) return;
    setFocusId((prev) => (prev && !graphData.nodes.some((node) => node.id === prev) ? null : prev));
    setExpandedNodes((prev) => prev.filter((id) => graphData.nodes.some((node) => node.id === id)));
    if (selectedId && !graphData.nodes.some((node) => node.id === selectedId)) selectNode(null);
  }, [showLibrary, graphData, selectedId, selectedIdProp]);

  const activeFocusId = useMemo(() => {
    if (!focusId || !graphData.nodes.some((n) => n.id === focusId)) return null;
    return focusId;
  }, [graphData, focusId]);

  const visibleNodes = useMemo(() => {
    if (!activeFocusId) return graphData.nodes;
    const keep = new Set([activeFocusId]);
    for (const e of graphData.edges) {
      if (e.from === activeFocusId) keep.add(e.to);
      else if (e.to === activeFocusId) keep.add(e.from);
    }
    return graphData.nodes.filter((n) => keep.has(n.id));
  }, [graphData, activeFocusId]);

  const visibleEdges = useMemo(() => {
    if (!activeFocusId) return graphData.edges;
    const keep = new Set(visibleNodes.map((n) => n.id));
    return graphData.edges.filter((e) => keep.has(e.from) && keep.has(e.to));
  }, [graphData, activeFocusId, visibleNodes]);

  const renderData = useMemo(
    () => ({ nodes: visibleNodes, edges: visibleEdges }),
    [visibleNodes, visibleEdges],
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

  const selected = graphData.nodes.find((n) => n.id === selectedId) ?? null;
  const selectedEdges = useMemo(
    () => (selected ? graphData.edges.filter((e) => e.from === selected.id || e.to === selected.id) : []),
    [graphData, selected],
  );
  const selectedExpandIndex = selected ? expandedNodes.indexOf(selected.id) : -1;
  const selectedExpandQuery = selectedExpandIndex >= 0 ? expands[selectedExpandIndex] : undefined;
  const selectedExpanded = selectedExpandIndex >= 0 && selectedExpandQuery?.isSuccess === true;
  const selectedExpanding =
    selectedExpandIndex >= 0 && selectedExpandQuery?.isLoading === true;
  const selectedExpandError =
    selectedExpandIndex >= 0 && selectedExpandQuery?.isError === true;
  const truncated = pages.some((page) => page.truncated);
  const snapshotShort = pages[0]?.snapshotId?.slice(0, 8) ?? '';

  const expandSelected = () => {
    if (!selected || selectedExpanded) return;
    if (selectedExpandIndex >= 0) {
      void selectedExpandQuery?.refetch();
      return;
    }
    setExpandedNodes((prev) => [...prev, selected.id]);
  };

  const selectSearchItem = (item: ArchitectureSymbolSearchItem) => {
    const node = findGraphNodeForSymbol(graphData.nodes, item);
    if (node) {
      setFocusId(null);
      selectNode(node.id);
    } else if (onOpenFile) {
      onOpenFile(item.filePath);
    }
    setSearchQuery('');
  };

  const inspector = (
    <div className="min-w-0 space-y-1 rounded border border-edge/[0.08] p-2">
      <h4 className="text-xs font-semibold text-neutral-200">{t('arch.map.inspector')}</h4>
      {!selected ? (
        <p className="text-11 text-neutral-500">{t('arch.map.selectHint')}</p>
      ) : (
        <div className="space-y-1 break-all text-11 text-neutral-300">
          <div className="font-medium">{selected.name}</div>
          <div>{selected.kind}</div>
          {selected.status && <div>{selected.status}</div>}
          {selected.path && <div className="font-mono text-10">{selected.path}</div>}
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
            <Button
              size="sm"
              variant="outline"
              disabled={selectedExpanded || selectedExpanding}
              onClick={expandSelected}
            >
              {selectedExpanded
                ? t('arch.map.neighborsLoaded')
                : selectedExpanding
                  ? t('arch.map.loading')
                  : selectedExpandError
                    ? t('arch.map.retryNeighbors')
                    : t('arch.map.loadNeighbors')}
            </Button>
          </div>
          {selectedExpandError && <div className="text-red-400">{t('arch.map.neighborsError')}</div>}
          {(selected.evidenceRefs?.length ?? 0) > 0 && (
            <div className="space-y-1">
              <div className="font-medium">{t('arch.map.evidence')}</div>
              <div className="flex flex-wrap gap-1">
                {selected.evidenceRefs!.slice(0, 10).map((id) => (
                  <code key={id} className="rounded bg-muted px-1 py-0.5 font-mono text-10">
                    {id}
                  </code>
                ))}
              </div>
            </div>
          )}
          {selectedEdges.length > 0 && (
            <div>
              {selectedEdges.slice(0, 20).map((e, i) => (
                <div key={`${e.from}-${e.to}-${e.relation}-${i}`}>
                  {e.from === selected.id ? '→' : '←'} {e.relation} {e.from === selected.id ? e.to : e.from} (
                  {e.resolutionStatus}, {Math.round(e.confidence * 100)}%
                  {(e.evidenceRefs?.length ?? 0) > 0 ? `, ${t('arch.map.edgeEvidence')} ${e.evidenceRefs!.length}` : ''})
                </div>
              ))}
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
      <span>{showTable ? t('arch.map.scopeTable') : t('arch.map.scopeGraph')}</span>
      <span>{t('arch.map.scopeRelations', { relations: relationLabel })}</span>
      <span>{t('arch.map.scopeCounts', { nodes: visibleNodes.length, edges: visibleEdges.length })}</span>
      {activeFocusId && <span>{t('arch.map.scopeFocus', { node: activeFocusId })}</span>}
      <span>
        {t('arch.map.scopeLoaded', { pages: pages.length })}
        {bootstrap.hasNextPage ? ` · ${t('arch.map.scopeMore')}` : ''}
      </span>
      {snapshotShort && <span className="font-mono">{t('arch.map.scopeSnapshot', { snapshot: snapshotShort })}</span>}
      {lastActivity && flashNodeIds.length > 0 && (
        <span className="min-w-0 break-all text-amber-400">
          {lastActivity.kind === 'edit'
            ? t('arch.map.editing', { file: lastActivity.filePath, node: lastActivity.nodeName })
            : t('arch.map.updatedNodes', { count: lastActivity.count })}
        </span>
      )}
      {!showLibrary && (pages[0]?.hiddenExternalNodes ?? 0) > 0 && (
        <Badge variant="other">{t('arch.dependencies.hiddenCount', { count: pages[0]?.hiddenExternalNodes ?? 0 })}</Badge>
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
                else if (e.key === 'Enter' && searchItems[0]) selectSearchItem(searchItems[0]);
              }}
              placeholder={t('arch.map.search')}
              aria-label={t('arch.map.search')}
              className="w-36 pl-7 sm:w-44"
            />
          </div>
          <Combobox
            value={relations}
            options={RELATIONS.map((r) => ({ value: r, label: r || t('arch.map.allRelations') }))}
            onChange={(value) => {
              setRelations(value);
              setExpandedNodes([]);
            }}
          />
          <Button
            size="sm"
            variant={showLibrary ? 'default' : 'outline'}
            aria-pressed={showLibrary}
            onClick={() => setShowLibrary((v) => !v)}
          >
            {t('arch.dependencies.includeLibrary')}
          </Button>
          <Button size="sm" variant="outline" onClick={() => setShowTable((v) => !v)}>
            {showTable ? t('arch.map.graphView') : t('arch.map.tableFallback')}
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
      <CardContent className="flex min-h-0 flex-1 flex-col gap-2 overflow-hidden">
        {scopeDescription}
        {searchQuery.trim() !== '' && (
          <div className="max-h-48 shrink-0 overflow-y-auto rounded border border-edge/[0.08] bg-neutral-900/60">
            {symbolSearch.isLoading && searchItems.length === 0 && (
              <div className="px-2 py-2 text-11 text-neutral-500">{t('arch.map.searchLoading')}</div>
            )}
            {symbolSearch.isError && (
              <div className="px-2 py-2 text-11 text-red-400">{t('arch.map.searchFailed')}</div>
            )}
            {!symbolSearch.isLoading && !symbolSearch.isError && searchItems.length === 0 && (
              <div className="px-2 py-2 text-11 text-neutral-500">{t('arch.map.searchEmpty')}</div>
            )}
            {searchItems.map((item) => {
              const node = findGraphNodeForSymbol(graphData.nodes, item);
              return (
                <div key={item.stableSymbolKey} className="flex items-center gap-2 border-b border-edge/[0.04] px-2 py-1 last:border-b-0">
                  <button
                    type="button"
                    className="min-w-0 flex-1 text-left"
                    onClick={() => selectSearchItem(item)}
                  >
                    <div className="flex min-w-0 flex-wrap items-center gap-1 text-11 text-neutral-200">
                      <span className="break-all font-medium">{item.qualifiedName ?? item.name}</span>
                      <span className="text-10 text-neutral-500">{item.kind}</span>
                      {node ? (
                        <Badge variant="other">{t('arch.map.searchNode', { node: `${node.kind} · ${node.name}` })}</Badge>
                      ) : (
                        <span className="text-10 text-neutral-500">{t('arch.map.searchNoNode')}</span>
                      )}
                    </div>
                    <div className="break-all font-mono text-10 text-neutral-500">
                      {item.filePath}:{item.startLine}
                    </div>
                  </button>
                  {onOpenFile && (
                    <Button size="sm" variant="ghost" onClick={() => onOpenFile(item.filePath)}>
                      {t('arch.map.openFile')}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
        )}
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
            {showTable ? (
              <div className="min-h-0 min-w-0 overflow-auto rounded border border-edge/[0.08]">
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
              </div>
            ) : (
              <div className="h-full min-h-0 min-w-0 overflow-hidden rounded border border-edge/[0.08]">
                <SigmaGraphCanvas data={renderData} selectedId={selectedId} flashIds={flashNodeIds} onSelect={selectNode} />
              </div>
            )}
            {!mobile && <div className="min-h-0 overflow-y-auto">{inspector}</div>}
          </div>
        )}
        {!loading && bootstrap.data && graphData.nodes.length > 0 && mobile && (
          <div className="max-h-[45%] shrink-0 overflow-y-auto">{inspector}</div>
        )}
        {bootstrap.hasNextPage && (
          <div className="flex shrink-0 justify-center">
            <Button
              size="sm"
              variant="outline"
              disabled={bootstrap.isFetchingNextPage}
              onClick={() => void bootstrap.fetchNextPage()}
            >
              {bootstrap.isFetchingNextPage ? t('arch.map.loading') : t('arch.map.loadMore')}
            </Button>
          </div>
        )}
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
