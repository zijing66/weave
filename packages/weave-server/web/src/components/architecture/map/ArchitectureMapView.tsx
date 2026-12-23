import { useMemo, useState } from 'react';
import { Controls, ReactFlow, type Edge, type Node } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Skeleton, SkeletonLines } from '@/components/ui/skeleton';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useArchitectureMap } from '../use-architecture-queries';

const RELATIONS = ['', 'imports', 'exports', 'calls', 'references', 'extends', 'implements', 'loads-dynamically'];

export function ArchitectureMapView({
  projectId,
  onOpenComposition,
  selectedId: selectedIdProp,
  onSelect,
}: {
  projectId: number;
  onOpenComposition?: () => void;
  selectedId?: string | null;
  onSelect?: (id: string | null) => void;
}) {
  const t = useT();
  const { layout } = useUiMode();
  const mobile = layout === 'mobile';
  const [relations, setRelations] = useState('');
  const [showTable, setShowTable] = useState(false);
  const [localSelectedId, setLocalSelectedId] = useState<string | null>(null);
  const [focusId, setFocusId] = useState<string | null>(null);
  const selectedId = selectedIdProp !== undefined ? selectedIdProp : localSelectedId;
  const map = useArchitectureMap(projectId, relations, 200, 2);
  const data = map.data;
  const loading = map.isLoading && !data;

  const selectNode = (id: string | null) => {
    if (onSelect) onSelect(id);
    if (selectedIdProp === undefined) setLocalSelectedId(id);
  };

  const activeFocusId = useMemo(() => {
    if (!focusId || !data) return null;
    return data.nodes.some((n) => n.id === focusId) ? focusId : null;
  }, [data, focusId]);

  const visibleNodes = useMemo(() => {
    if (!data) return [];
    if (!activeFocusId) return data.nodes;
    const keep = new Set([activeFocusId]);
    for (const e of data.edges) {
      if (e.from === activeFocusId) keep.add(e.to);
      else if (e.to === activeFocusId) keep.add(e.from);
    }
    return data.nodes.filter((n) => keep.has(n.id));
  }, [data, activeFocusId]);

  const visibleEdges = useMemo(() => {
    if (!data) return [];
    if (!activeFocusId) return data.edges;
    const keep = new Set(visibleNodes.map((n) => n.id));
    return data.edges.filter((e) => keep.has(e.from) && keep.has(e.to));
  }, [data, activeFocusId, visibleNodes]);

  const nodes = useMemo<Node[]>(() => {
    return visibleNodes.map((n, index) => ({
      id: n.id,
      position: { x: (index % 4) * 220, y: Math.floor(index / 4) * 120 },
      data: { label: `${n.name}${n.status ? ` · ${n.status}` : ''}` },
      style: {
        fontSize: 11,
        minWidth: 140,
        borderColor: n.kind === 'module' ? '#38bdf8' : n.kind === 'external' ? '#94a3b8' : '#475569',
        borderWidth: selectedId === n.id ? 2 : 1,
      },
    }));
  }, [visibleNodes, selectedId]);
  const edges = useMemo<Edge[]>(
    () =>
      visibleEdges.map((e, index) => ({
        id: `e-${index}`,
        source: e.from,
        target: e.to,
        label: e.relation,
        style: { opacity: e.resolutionStatus === 'resolved' ? 0.9 : 0.4 },
      })),
    [visibleEdges],
  );
  const selected = data?.nodes.find((n) => n.id === selectedId) ?? null;
  const selectedEdges = selected
    ? data?.edges.filter((e) => e.from === selected.id || e.to === selected.id) ?? []
    : [];
  const useTable = mobile || showTable || (data?.nodes.length ?? 0) > 150;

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
            <Button
              size="sm"
              variant="outline"
              onClick={() => setFocusId(activeFocusId === selected.id ? null : selected.id)}
            >
              {activeFocusId === selected.id ? t('arch.map.clearFocus') : t('arch.map.focus')}
            </Button>
          </div>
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
                <div key={i}>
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

  return (
    <Card>
      <CardHeader className="flex-wrap">
        <CardTitle>{t('arch.map.title')}</CardTitle>
        <div className="ml-auto flex flex-wrap items-center gap-2">
          <Combobox
            value={relations}
            options={RELATIONS.map((r) => ({ value: r, label: r || t('arch.map.allRelations') }))}
            onChange={setRelations}
          />
          <Button size="sm" variant="outline" onClick={() => setShowTable((v) => !v)}>
            {t('arch.map.tableFallback')}
          </Button>
          {onOpenComposition && (
            <Button size="sm" variant="outline" onClick={onOpenComposition}>
              {t('arch.map.toComposition')}
            </Button>
          )}
        </div>
      </CardHeader>
      <CardContent className="space-y-2">
        {loading && (
          <div className={mobile ? 'space-y-2' : 'grid grid-cols-[minmax(0,1fr)_260px] gap-2'}>
            <Skeleton className="h-[420px] w-full rounded-lg" />
            {!mobile && (
              <div className="min-w-0 rounded border border-edge/[0.08] p-2">
                <SkeletonLines lines={6} className="p-0" />
              </div>
            )}
          </div>
        )}
        {data?.truncated && <Badge variant="warning">{t('arch.map.truncated')}</Badge>}
        {(data?.nodes.length ?? 0) > 150 && <Badge variant="warning">{t('arch.map.denseFallback')}</Badge>}
        {activeFocusId && (
          <div className="flex items-center gap-2">
            <Badge variant="default">{t('arch.map.focus')}</Badge>
            <Button size="sm" variant="ghost" onClick={() => setFocusId(null)}>
              {t('arch.map.clearFocus')}
            </Button>
          </div>
        )}
        {map.error && !data && <p className="text-xs text-red-400">{String(map.error)}</p>}
        {data && data.nodes.length === 0 && <p className="text-xs text-neutral-500">{t('arch.workspaces.empty')}</p>}
        {data && data.nodes.length > 0 && !useTable && (
          <div className={mobile ? 'h-[420px] w-full' : 'grid grid-cols-[minmax(0,1fr)_260px] gap-2'}>
            <div className="h-[420px] min-w-0 overflow-hidden rounded border border-edge/[0.08]">
              <ReactFlow
                nodes={nodes}
                edges={edges}
                fitView
                fitViewOptions={{ padding: 0.1 }}
                minZoom={0.2}
                maxZoom={2}
                onlyRenderVisibleElements
                nodesDraggable={false}
                nodesConnectable={false}
                proOptions={{ hideAttribution: true }}
                onNodeClick={(_event, node) => selectNode(node.id)}
              >
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
            {!mobile && inspector}
          </div>
        )}
        {data && data.nodes.length > 0 && useTable && (
          <div className="max-w-full overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Node</TableHead>
                  <TableHead>Kind</TableHead>
                  <TableHead>Edges</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {visibleNodes.map((n) => (
                  <TableRow
                    key={n.id}
                    tabIndex={0}
                    aria-selected={selectedId === n.id}
                    className={selectedId === n.id ? 'cursor-pointer bg-sky-500/10' : 'cursor-pointer'}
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
                      {data.edges.filter((e) => e.from === n.id || e.to === n.id).map((e, i) => (
                        <span key={i} className="mr-1">{e.from === n.id ? `→${e.to}` : `←${e.from}`}({e.relation})</span>
                      ))}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </div>
        )}
        {data && data.nodes.length > 0 && useTable && inspector}
      </CardContent>
    </Card>
  );
}
