import { useMemo, useState } from 'react';
import { Controls, ReactFlow, type Edge, type Node } from '@xyflow/react';
import '@xyflow/react/dist/style.css';
import { useT } from '@/i18n/I18nProvider';
import { useUiMode } from '@/lib/ui-mode';
import { Button } from '@/components/ui/button';
import { Badge } from '@/components/ui/badge';
import { Card, CardContent, CardHeader, CardTitle } from '@/components/ui/card';
import { Combobox } from '@/components/ui/combobox';
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from '@/components/ui/table';
import { useArchitectureMap } from '../use-architecture-queries';

const RELATIONS = ['', 'imports', 'exports', 'calls', 'references', 'extends', 'implements', 'loads-dynamically'];

export function ArchitectureMapView({
  projectId,
  onOpenComposition,
}: {
  projectId: number;
  onOpenComposition?: () => void;
}) {
  const t = useT();
  const { layout } = useUiMode();
  const mobile = layout === 'mobile';
  const [relations, setRelations] = useState('');
  const [showTable, setShowTable] = useState(false);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const map = useArchitectureMap(projectId, relations, 200, 2);
  const data = map.data;

  const nodes = useMemo<Node[]>(() => {
    const list = data?.nodes ?? [];
    return list.map((n, index) => ({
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
  }, [data, selectedId]);
  const edges = useMemo<Edge[]>(
    () =>
      (data?.edges ?? []).map((e, index) => ({
        id: `e-${index}`,
        source: e.from,
        target: e.to,
        label: e.relation,
        style: { opacity: e.resolutionStatus === 'resolved' ? 0.9 : 0.4 },
      })),
    [data],
  );
  const selected = data?.nodes.find((n) => n.id === selectedId) ?? null;
  const useTable = mobile || showTable;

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
        {data?.truncated && <Badge variant="warning">{t('arch.map.truncated')}</Badge>}
        {map.error && !data && <p className="text-xs text-red-400">{String(map.error)}</p>}
        {data && data.nodes.length === 0 && <p className="text-xs text-neutral-500">{t('arch.workspaces.empty')}</p>}
        {data && data.nodes.length > 0 && !useTable && (
          <div className={mobile ? 'h-[420px] w-full' : 'grid grid-cols-[minmax(0,1fr)_260px] gap-2'}>
            <div className="h-[420px] min-w-0 overflow-hidden rounded border border-edge/[0.08]">
              <ReactFlow
                nodes={nodes}
                edges={edges}
                fitView
                nodesDraggable={false}
                nodesConnectable={false}
                proOptions={{ hideAttribution: true }}
                onNodeClick={(_event, node) => setSelectedId(node.id)}
              >
                <Controls showInteractive={false} />
              </ReactFlow>
            </div>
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
                  <div>
                    {data.edges
                      .filter((e) => e.from === selected.id || e.to === selected.id)
                      .slice(0, 20)
                      .map((e, i) => (
                        <div key={i}>{e.from === selected.id ? '→' : '←'} {e.relation} {e.from === selected.id ? e.to : e.from} ({e.resolutionStatus}, {Math.round(e.confidence * 100)}%)</div>
                      ))}
                  </div>
                </div>
              )}
            </div>
          </div>
        )}
        {data && data.nodes.length > 0 && useTable && (
          <div className="overflow-x-auto">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Node</TableHead>
                  <TableHead>Kind</TableHead>
                  <TableHead>Edges</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {data.nodes.map((n) => (
                  <TableRow key={n.id}>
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
      </CardContent>
    </Card>
  );
}
